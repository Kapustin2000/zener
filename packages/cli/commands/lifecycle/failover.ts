// `harness lifecycle failover` — explicit provider-limit failover for leaf runs (T07).
//
//   failover --task-id T [--run-id R] [--to provider/model] [--task-class C] [--parent-run ORCH] [--dry-run]
//   failover --scan [--parent-run ORCH] [--idle-minutes N] [--dry-run]
//   failover --route-for provider/model [--task-class C]      (read-only: the route a NEW spawn should use)
//
// Fallback is allowed ONLY through the explicit policy.ts FALLBACK_TABLE and ONLY through this
// command; every use is recorded as a Store `route_failover` event
// {from, to, reason, task_id, old_run_id, new_run_id}. Never security/payments on GLM.
//
// Single failover, in order (nothing fabricated):
//   1. resolve the old in-flight run for the task (ambiguity is REFUSED naming each run — --run-id picks);
//   2. choose the fallback route (table lookup, or --to which must be a table target for the class);
//      refuse when the fallback provider is itself under cooldown;
//   3. end the old run through the existing `lifecycle stop` path (pane closed, child_killed recorded —
//      NOT a completion). An already-failed/killed latest record skips this step (idempotent retry);
//   4. re-spawn the SAME task card with `lifecycle spawn --launch-only` on the fallback route
//      (new run_id, same task_id; agent file/owned paths/workspace/product/parent from the old admission);
//   5. record `route_failover` with the new run id.
// If the stop succeeded but the spawn failed, the task is left ended-and-unowned: the command says so
// and exits 1; re-running it re-spawns (step 3 is skipped because the old run is already ended).
//
// --scan finds in-flight leaf runs whose pane/reports show limit text, or that are idle/exited without
// a leaf report for > N minutes, AND whose provider is under cooldown (limit text found here writes the
// cooldown first), then fails each over. --dry-run prints the plan and changes nothing.
import fs from 'node:fs';
import type { Command, CommandContext, CommandResult } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { openSessionWriter } from '../../../../src/store/session-writer.ts';
import type { Redactable } from '../../../../src/store/guard/redaction.ts';
import type { StoredEvent } from '../../../../src/store/guard/types.ts';
import { effectiveTaskState, latestTaskViewsByRun, readStoreEvents } from '../../../../src/gateway/reads/queries.ts';
import { validateLeafRunOwner } from '../../../../src/orchestration/control/admission/scoped-ownership.ts';
import { spawnArtifactPaths } from '../../../../src/gateway/spawn/spawn-artifacts.ts';
import { HerdrRuntimeGateway } from '../../../../src/runtime/herdr/herdr-gateway.ts';
import {
  FALLBACK_DEFAULT_TASK_CLASS, FALLBACK_TASK_CLASSES, fallbackTargetsForClass, isFallbackTaskClass,
  lookupFallback, routeForNewSpawn, validateFallbackTarget,
  type FallbackRoute, type FallbackTaskClass,
} from '../../../../src/orchestration/dispatch/routing/policy.ts';
import {
  cooldownUntil, isCoolingDown, type CooldownDeps,
} from '../../../../src/orchestration/dispatch/routing/provider-limit.ts';
import {
  DEFAULT_IDLE_NO_REPORT_MINUTES, IN_FLIGHT_STATES, inspectInFlightLeaves, noteDetectedLimit,
  type LeafInspectIo, type LeafStall,
} from '../../../../src/orchestration/observe/provider-limited.ts';
import { run } from './run.ts';
import { stop } from './stop.ts';

export const VALUE_FLAGS = [
  'task-id', 'run-id', 'to', 'task-class', 'parent-run', 'task-card', 'agent-file', 'reason',
  'idle-minutes', 'route-for', 'workspace', 'product', 'cwd', 'parent-session',
] as const;
export const BOOL_FLAGS = ['scan', 'dry-run', 'json'] as const;

interface SubResult { exitCode: number; out: string[]; err: string[] }

/** Everything the command touches outside pure logic — injectable so tests use a fake spawn. */
export interface FailoverDeps {
  readEvents(): Promise<StoredEvent[]>;
  io: LeafInspectIo;
  /** Runs `lifecycle stop` with this argv. */
  stop(argv: string[]): Promise<SubResult>;
  /** Runs `lifecycle spawn` with this argv. */
  spawn(argv: string[]): Promise<SubResult>;
  /** Appends the `route_failover` Store event. */
  record(payload: Record<string, unknown>, ids: { runId: string; taskId: string; productId?: string }): Promise<void>;
  /** Path of the old run's task card artifact, or null when gone. */
  taskCardPath(oldRunId: string): string | null;
  readCard(path: string): string;
  cooldown: CooldownDeps;
  nowMs(): number;
}

export function defaultFailoverDeps(ctx: CommandContext): FailoverDeps {
  const sub = (cmd: Command) => async (argv: string[]): Promise<SubResult> => {
    const out: string[] = []; const err: string[] = [];
    const r: CommandResult = await cmd({ ...ctx, argv, stdout: (s) => out.push(s), stderr: (s) => err.push(s) });
    return { exitCode: r.exitCode, out, err };
  };
  const gateway = new HerdrRuntimeGateway(ctx.executor === undefined ? {} : { executor: ctx.executor });
  return {
    readEvents: async () => await readStoreEvents(undefined, ctx.eventReader?.()) as unknown as StoredEvent[],
    io: {
      readPane: (paneId) => ctx.readPane !== undefined ? ctx.readPane(paneId, { lines: 80 }) : gateway.readAgentOutput(paneId, { lines: 80 }),
      paneStatus: async (paneId) => (await gateway.listAgents()).find((a) => a.agentId === paneId)?.status ?? null,
    },
    stop: sub(stop),
    spawn: sub(run),
    record: async (payload, ids) => {
      const writer = await openSessionWriter('route-failover');
      try {
        await writer.append({
          event_type: 'route_failover', agent_id: 'harness-cli', host_id: 'localhost',
          run_id: ids.runId, task_id: ids.taskId, ...(ids.productId === undefined ? {} : { product_id: ids.productId }),
          correlation: { run_id: ids.runId, task_id: ids.taskId },
          payload: payload as unknown as Redactable,
          delivery: { capability: 'unknown', exactly_once: false, source_event_id: null },
          recorded_at: (ctx.now?.() ?? new Date()).toISOString(),
        });
      } finally { await writer.close(); }
    },
    taskCardPath: (oldRunId) => { const p = spawnArtifactPaths(oldRunId).taskPath; return fs.existsSync(p) ? p : null; },
    readCard: (p) => fs.readFileSync(p, 'utf8'),
    cooldown: {},
    nowMs: () => (ctx.now?.() ?? new Date()).getTime(),
  };
}

// --- pure helpers --------------------------------------------------------------------------

/** `provider/model` -> parts; null when malformed. */
export function parseRouteSpec(v: string): { provider: string; model: string } | null {
  const i = v.indexOf('/');
  if (i <= 0 || i === v.length - 1) return null;
  return { provider: v.slice(0, i), model: v.slice(i + 1) };
}

/** Task class from a task card line `task_class: security` (or TASK_CLASS=security); null when absent. */
export function taskClassFromCard(card: string): FallbackTaskClass | null {
  const m = /^\s*(?:task[_ -]?class)\s*[:=]\s*([a-z]+)\s*$/im.exec(card);
  return m !== null && isFallbackTaskClass(m[1]!.toLowerCase()) ? m[1]!.toLowerCase() as FallbackTaskClass : null;
}

type Plan =
  | { ok: true; from: FallbackRoute; to: FallbackRoute; taskClass: FallbackTaskClass; classSource: string }
  | { ok: false; error: string };

/** Fallback route for a failed route: table lookup, or `--to` constrained to the class's table targets. */
export function planFallback(
  from: { provider: string; model: string; thinking: string },
  taskClass: FallbackTaskClass, classSource: string, toFlag: string | undefined, cooldown: CooldownDeps,
): Plan {
  const fromRoute = { provider: from.provider, model: from.model, thinking: from.thinking as FallbackRoute['thinking'] };
  let to: FallbackRoute;
  if (toFlag === undefined) {
    const r = lookupFallback(from, taskClass);
    if (!r.ok) return { ok: false, error: r.error };
    to = r.route;
  } else {
    const spec = parseRouteSpec(toFlag);
    if (spec === null) return { ok: false, error: `--to must be provider/model, got ${JSON.stringify(toFlag)}` };
    const listed = fallbackTargetsForClass(taskClass, 'explicit').find((t) => t.provider === spec.provider && t.model === spec.model);
    if (listed === undefined) {
      // GLM-for-security/payments gets its own named refusal even when not listed.
      const g = validateFallbackTarget(taskClass, { provider: spec.provider, model: spec.model, thinking: 'low' }, undefined, 'explicit');
      return { ok: false, error: !g.ok && g.code === 'ERR_FALLBACK_PROVIDER_DENYLISTED' ? g.error
        : `ERR_FALLBACK_NOT_IN_TABLE: --to ${toFlag} is not a fallback target the table lists for class ${taskClass}` };
    }
    const v = validateFallbackTarget(taskClass, listed, undefined, 'explicit');
    if (!v.ok) return { ok: false, error: v.error };
    to = v.route;
  }
  if (to.provider === from.provider && to.model === from.model) return { ok: false, error: 'ERR_FALLBACK_SAME_ROUTE: fallback equals the failed route' };
  if (isCoolingDown(to.provider, cooldown)) {
    const left = cooldownUntil(to.provider, cooldown) - Math.floor((cooldown.nowSec ?? (() => Date.now() / 1000))());
    return { ok: false, error: `ERR_FALLBACK_COOLING: fallback provider ${to.provider} is itself under cooldown (${Math.max(0, Math.round(left))}s left)` };
  }
  return { ok: true, from: fromRoute, to, taskClass, classSource };
}

// --- single failover -----------------------------------------------------------------------

export interface FailoverOneInput {
  taskId: string; runId?: string; to?: string; taskClass?: string; parentRun?: string;
  taskCard?: string; agentFile?: string; reason: string; dryRun: boolean;
  workspace?: string; product?: string; cwd?: string; parentSession?: string;
}
export interface FailoverOneResult {
  ok: boolean; exitCode: number; message: string;
  taskId: string; oldRunId?: string; newRunId?: string;
  from?: FallbackRoute; to?: FallbackRoute; taskClass?: FallbackTaskClass; dryRun: boolean; stopped?: boolean;
}

export async function failoverOne(deps: FailoverDeps, inp: FailoverOneInput): Promise<FailoverOneResult> {
  const fail = (exitCode: number, message: string, extra: Partial<FailoverOneResult> = {}): FailoverOneResult =>
    ({ ok: false, exitCode, message, taskId: inp.taskId, dryRun: inp.dryRun, ...extra });
  const events = await deps.readEvents();
  const views = latestTaskViewsByRun(events).filter((v) => v.task_id === inp.taskId && (inp.runId === undefined || v.record.run_id === inp.runId));
  if (views.length === 0) return fail(1, `no run found for task ${inp.taskId}${inp.runId === undefined ? '' : ` run ${inp.runId}`}`);
  const inFlight = views.filter((v) => IN_FLIGHT_STATES.includes(effectiveTaskState(v)));
  let view: (typeof views)[number];
  if (inFlight.length > 1) {
    return fail(3, `REFUSED — task ${inp.taskId} has ${inFlight.length} in-flight runs (${inFlight.map((v) => v.record.run_id).join(', ')}); name one with --run-id`);
  } else if (inFlight.length === 1) {
    view = inFlight[0]!;
  } else {
    // No in-flight run: accept only a latest run that ended as failed/killed (a previous failover whose
    // spawn failed, or a limit-killed child). A completed/verified task is never failed over.
    view = views[views.length - 1]!;
    if (!['failed', 'killed'].includes(effectiveTaskState(view))) {
      return fail(3, `REFUSED — task ${inp.taskId} run ${view.record.run_id} is state ${effectiveTaskState(view)}; only in-flight or failed/killed runs fail over`);
    }
  }
  const old = view.record;
  const oldState = effectiveTaskState(view);
  const alreadyEnded = !IN_FLIGHT_STATES.includes(oldState);

  // Task class: flag > task card line > most restrictive default (security) — never silently "code".
  const cardPath = inp.taskCard ?? deps.taskCardPath(old.run_id);
  const card = cardPath !== null && fs.existsSync(cardPath) ? deps.readCard(cardPath) : null;
  let taskClass: FallbackTaskClass = FALLBACK_DEFAULT_TASK_CLASS;
  let classSource = `default:${FALLBACK_DEFAULT_TASK_CLASS} (no --task-class and no task_class line in the card)`;
  if (inp.taskClass !== undefined) {
    if (!isFallbackTaskClass(inp.taskClass)) return fail(2, `--task-class must be one of ${FALLBACK_TASK_CLASSES.join('|')}, got ${JSON.stringify(inp.taskClass)}`);
    taskClass = inp.taskClass; classSource = 'flag';
  } else if (card !== null && taskClassFromCard(card) !== null) {
    taskClass = taskClassFromCard(card)!; classSource = 'task-card';
  }

  const plan = planFallback({ provider: old.provider, model: old.model, thinking: old.thinking }, taskClass, classSource, inp.to, deps.cooldown);
  if (!plan.ok) return fail(3, plan.error, { oldRunId: old.run_id });
  const base = { oldRunId: old.run_id, from: plan.from, to: plan.to, taskClass, taskId: inp.taskId } as const;

  if (inp.dryRun) {
    return { ok: true, exitCode: 0, dryRun: true, message: `dry-run: would fail over ${old.provider}/${old.model} -> ${plan.to.provider}/${plan.to.model}:${plan.to.thinking} (class ${taskClass} via ${classSource}; old run ${alreadyEnded ? `already ${oldState}` : 'would be stopped'})`, ...base };
  }

  const owner = validateLeafRunOwner(events, old.run_id, inp.parentRun);
  if (owner !== null) return fail(3, `${owner}: --parent-run does not own run ${old.run_id}`, base);

  // Spawn context from the old admission/pane evidence (explicit flags win).
  const admitted = [...events].reverse().find((e) => e.event_type === 'child_admitted' && ((e.payload as Record<string, unknown>)['record'] as { run_id?: string } | undefined)?.run_id === old.run_id);
  const admitPayload = (admitted?.payload ?? {}) as Record<string, unknown>;
  const spawnEvidence = (admitPayload['spawn_evidence'] ?? {}) as Record<string, unknown>;
  const agentFile = inp.agentFile ?? (typeof spawnEvidence['agent_source_path'] === 'string' ? spawnEvidence['agent_source_path'] as string : undefined);
  const ownedPaths = Array.isArray(admitPayload['owned_paths']) ? (admitPayload['owned_paths'] as unknown[]).filter((p): p is string => typeof p === 'string') : [];
  const tabEvent = [...events].reverse().find((e) => e.event_type === 'pane_lifecycle' && runOf(e) === old.run_id
    && (e.payload as Record<string, unknown>)['transition'] === 'tab_created');
  const tabPayload = (tabEvent?.payload ?? {}) as Record<string, unknown>;
  const lineage = events.find((e) => e.event_type === 'lineage_link' && (e.payload as Record<string, unknown>)['child_run_id'] === old.run_id);
  const parentRun = inp.parentRun ?? (typeof (lineage?.payload as Record<string, unknown> | undefined)?.['parent_run_id'] === 'string' ? (lineage!.payload as Record<string, unknown>)['parent_run_id'] as string : undefined);
  const productId = inp.product ?? (typeof admitted?.product_id === 'string' ? admitted.product_id : undefined);
  const workspace = inp.workspace ?? (typeof tabPayload['workspace'] === 'string' ? tabPayload['workspace'] as string : undefined);
  const cwd = inp.cwd ?? (typeof tabPayload['cwd'] === 'string' ? tabPayload['cwd'] as string : undefined);
  const parentSession = inp.parentSession ?? old.parent_session_id;
  const missing: string[] = [];
  if (agentFile === undefined) missing.push('agent file (old admission has no spawn_evidence.agent_source_path; pass --agent-file)');
  if (cardPath === null) missing.push('task card (artifact gone; pass --task-card)');
  if (productId === undefined) missing.push('--product');
  if (workspace === undefined) missing.push('--workspace');
  if (!parentSession) missing.push('--parent-session');
  if (missing.length > 0) return fail(2, `cannot reconstruct the spawn for run ${old.run_id}: missing ${missing.join(', ')}; nothing stopped`, base);

  // 1) end the old run through the existing stop path (not a completion).
  if (!alreadyEnded) {
    const s = await deps.stop(['--task-id', inp.taskId, '--run-id', old.run_id, ...(parentRun === undefined ? [] : ['--parent-run', parentRun])]);
    if (s.exitCode !== 0) {
      return fail(1, `old run ${old.run_id} could not be stopped (exit ${s.exitCode}): ${[...s.err, ...s.out].join(' | ') || 'no output'} — NOT re-spawned (would duplicate a possibly-live leaf); resolve with lifecycle stop / void-leaf-admission`, base);
    }
  }

  // 2) re-spawn the same task card on the fallback route.
  const spawnArgv = [
    '--task-id', inp.taskId, '--agent-file', agentFile!, '--task-card', cardPath!,
    '--provider', plan.to.provider, '--model', plan.to.model, '--thinking', plan.to.thinking,
    '--parent-session', parentSession, '--workspace', workspace!, '--product', productId!,
    ...(parentRun === undefined ? [] : ['--parent-run', parentRun]),
    ...(cwd === undefined ? [] : ['--cwd', cwd]),
    ...ownedPaths.flatMap((p) => ['--owned-path', p]),
    '--launch-only', '--json',
  ];
  const sp = await deps.spawn(spawnArgv);
  let newRunId: string | undefined;
  for (const line of sp.out) {
    try { const j = JSON.parse(line) as { run_id?: unknown }; if (typeof j.run_id === 'string') newRunId = j.run_id; } catch { /* non-json line */ }
  }
  if (sp.exitCode !== 0 || newRunId === undefined) {
    return fail(1, `old run ${old.run_id} was ${alreadyEnded ? 'already ended' : 'stopped'} but the re-spawn on ${plan.to.provider}/${plan.to.model} failed (exit ${sp.exitCode}): ${[...sp.err, ...sp.out].join(' | ') || 'no output'} — task ${inp.taskId} is now UNOWNED; re-run this command to retry`, { ...base, stopped: !alreadyEnded });
  }

  // 3) the audit event.
  const cd = cooldownUntil(old.provider, deps.cooldown);
  try {
    await deps.record({
      from: plan.from, to: plan.to, reason: inp.reason.replace(/[\r\n]+/g, ' ').slice(0, 1000),
      task_id: inp.taskId, old_run_id: old.run_id, new_run_id: newRunId, task_class: taskClass,
      initiator: inp.parentRun ?? parentRun ?? 'operator', ...(cd > 0 ? { cooldown_until: cd } : {}),
    }, { runId: newRunId, taskId: inp.taskId, ...(productId === undefined ? {} : { productId }) });
  } catch (e) {
    return fail(1, `re-spawned as ${newRunId} but route_failover could not be recorded: ${e instanceof Error ? e.message : String(e)}`, { ...base, newRunId, stopped: !alreadyEnded });
  }
  return { ok: true, exitCode: 0, dryRun: false, message: `failed over ${old.provider}/${old.model} -> ${plan.to.provider}/${plan.to.model}:${plan.to.thinking} (class ${taskClass} via ${classSource})`, ...base, newRunId, stopped: !alreadyEnded };
}

const runOf = (e: StoredEvent): string | undefined => e.run_id ?? e.correlation?.run_id ?? undefined;

// --- scan ------------------------------------------------------------------------------------

export interface ScanOutcome { inspected: number; candidates: FailoverOneResult[]; skipped: { taskId: string; runId: string; why: string }[] }

export async function failoverScan(deps: FailoverDeps, opts: { parentRun?: string; idleMinutes: number; dryRun: boolean; reasonPrefix?: string }): Promise<ScanOutcome> {
  const events = await deps.readEvents();
  const stalls = await inspectInFlightLeaves(events, deps.io, { nowMs: deps.nowMs(), idleMs: opts.idleMinutes * 60_000, ...(opts.parentRun === undefined ? {} : { parentRun: opts.parentRun }) });
  const out: ScanOutcome = { inspected: stalls.length, candidates: [], skipped: [] };
  for (const s of stalls) {
    if (s.detection === null && !s.idleNoReport) continue;
    // Limit text found here IS the cooldown evidence: write it (live runs only), then the cooling test applies.
    if (!opts.dryRun) noteDetectedLimit(s, deps.cooldown);
    const cooling = s.detection !== null && opts.dryRun ? true : isCoolingDown(s.provider, deps.cooldown);
    if (!cooling) { out.skipped.push({ taskId: s.taskId, runId: s.runId, why: 'idle without report but provider is not under cooldown' }); continue; }
    const reason = s.detection !== null
      ? `provider_limit:${s.detection.kind} (${s.detectionSource}) ${s.detection.line}`
      : `idle_no_report>${opts.idleMinutes}m while ${s.provider} under cooldown`;
    out.candidates.push(await failoverOne(deps, {
      taskId: s.taskId, runId: s.runId, reason, dryRun: opts.dryRun,
      ...(s.ownerRunId !== null || opts.parentRun !== undefined ? { parentRun: opts.parentRun ?? s.ownerRunId! } : {}),
    }));
  }
  return out;
}

// --- command ---------------------------------------------------------------------------------

export function createFailover(depsFactory: (ctx: CommandContext) => FailoverDeps = defaultFailoverDeps): Command {
  return async (ctx) => {
    const p = parseFlags(ctx.argv, { value: VALUE_FLAGS, boolean: BOOL_FLAGS });
    if ('error' in p) { ctx.stderr(`harness failover: ${p.error}`); return { exitCode: 2 }; }
    const f = p.parsed.flags;
    const str = (n: string): string | undefined => { const v = f.get(n); return typeof v === 'string' ? v : undefined; };
    for (const n of VALUE_FLAGS) if (f.has(n) && (str(n) ?? '') === '') { ctx.stderr(`harness failover: --${n} requires a non-empty value`); return { exitCode: 2 }; }
    const json = f.has('json');
    const modes = ['task-id', 'scan', 'route-for'].filter((n) => f.has(n));
    if (modes.length !== 1) { ctx.stderr('harness failover: exactly one of --task-id | --scan | --route-for is required'); return { exitCode: 2 }; }
    const deps = depsFactory(ctx);
    const dryRun = f.has('dry-run');

    if (f.has('route-for')) {
      const spec = parseRouteSpec(str('route-for')!);
      if (spec === null) { ctx.stderr('harness failover: --route-for must be provider/model'); return { exitCode: 2 }; }
      const tc = str('task-class') ?? FALLBACK_DEFAULT_TASK_CLASS;
      const primary = { ...spec, thinking: (str('thinking') ?? 'medium') as FallbackRoute['thinking'] };
      const r = routeForNewSpawn(primary, tc, (prov) => isCoolingDown(prov, deps.cooldown));
      const body = { route: `${r.route.provider}/${r.route.model}`, thinking: r.route.thinking, failed_over: r.failedOver, task_class: tc, ...(r.refusal === undefined ? {} : { refusal: r.refusal.error }) };
      ctx.stdout(json ? JSON.stringify(body) : `route=${body.route} thinking=${body.thinking} failed_over=${body.failed_over} task_class=${tc}${r.refusal === undefined ? '' : ` refusal=${r.refusal.error}`}`);
      return { exitCode: 0 };
    }

    if (f.has('scan')) {
      if (f.has('to') || f.has('run-id') || f.has('task-card')) { ctx.stderr('harness failover: --to/--run-id/--task-card apply to --task-id only'); return { exitCode: 2 }; }
      const idleRaw = str('idle-minutes');
      const idleMinutes = idleRaw === undefined ? DEFAULT_IDLE_NO_REPORT_MINUTES : Number(idleRaw);
      if (!Number.isFinite(idleMinutes) || idleMinutes <= 0) { ctx.stderr('harness failover: --idle-minutes must be a positive number'); return { exitCode: 2 }; }
      const outcome = await failoverScan(deps, { idleMinutes, dryRun, ...(str('parent-run') === undefined ? {} : { parentRun: str('parent-run')! }) });
      const failed = outcome.candidates.filter((c) => !c.ok).length;
      if (json) ctx.stdout(JSON.stringify({ dry_run: dryRun, inspected: outcome.inspected, candidates: outcome.candidates, skipped: outcome.skipped }));
      else {
        for (const c of outcome.candidates) ctx.stdout(`${c.ok ? (dryRun ? 'plan' : 'failover') : 'FAILED'} task_id=${c.taskId} old_run_id=${c.oldRunId ?? '-'} new_run_id=${c.newRunId ?? '-'} ${c.message}`);
        for (const s of outcome.skipped) ctx.stdout(`skip task_id=${s.taskId} run_id=${s.runId} ${s.why}`);
        ctx.stdout(`scan inspected=${outcome.inspected} candidates=${outcome.candidates.length} failed=${failed} dry_run=${dryRun}`);
      }
      return { exitCode: failed > 0 ? 1 : 0 };
    }

    const taskId = str('task-id')!;
    const r = await failoverOne(deps, {
      taskId, dryRun, reason: str('reason') ?? 'operator_failover',
      ...(str('run-id') === undefined ? {} : { runId: str('run-id')! }),
      ...(str('to') === undefined ? {} : { to: str('to')! }),
      ...(str('task-class') === undefined ? {} : { taskClass: str('task-class')! }),
      ...(str('parent-run') === undefined ? {} : { parentRun: str('parent-run')! }),
      ...(str('task-card') === undefined ? {} : { taskCard: str('task-card')! }),
      ...(str('agent-file') === undefined ? {} : { agentFile: str('agent-file')! }),
      ...(str('workspace') === undefined ? {} : { workspace: str('workspace')! }),
      ...(str('product') === undefined ? {} : { product: str('product')! }),
      ...(str('cwd') === undefined ? {} : { cwd: str('cwd')! }),
      ...(str('parent-session') === undefined ? {} : { parentSession: str('parent-session')! }),
    });
    if (json) ctx.stdout(JSON.stringify({ ok: r.ok, dry_run: r.dryRun, task_id: r.taskId, old_run_id: r.oldRunId, new_run_id: r.newRunId, from: r.from, to: r.to, task_class: r.taskClass, message: r.message }));
    else if (r.ok) ctx.stdout(`${r.dryRun ? 'plan' : 'failover'} task_id=${r.taskId} old_run_id=${r.oldRunId} new_run_id=${r.newRunId ?? '-'} ${r.message}`);
    else ctx.stderr(`harness failover: ${r.message}`);
    return { exitCode: r.exitCode };
  };
}

export const failover: Command = createFailover();
export type { LeafStall };
