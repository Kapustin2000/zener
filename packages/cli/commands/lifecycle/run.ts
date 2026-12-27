// cli/commands/run.ts — `harness lifecycle spawn`: launch a pinned leaf child.
// THIN ADAPTER (Epic 9 seam): parse flags → build a RunRequest → call the
// application seam (harness/app) → render → map the outcome to an exit code.
// ALL launch behaviour (admission, Recorder lifecycle, tab create/launch, the
// US014-T48 liveness handshake, scheduler invocation) lives behind the seam;
// this file owns flags, route resolution, rendering, and exit codes (B3).
//
// Exit codes: 0 ok · 1 operational failure · 2 usage/validation · 3 policy
// refusal (docs/contracts/CLI-CONTRACT.md; lifecycle-trace-baseline §4).
// Budget guard: provider and model are REQUIRED; missing => 2 BEFORE any
// routing. A routing refusal => 3. NO defaulting, NO implicit fallback (the only fallback is the
// explicit policy.ts FALLBACK_TABLE, applied by `lifecycle failover`).

import fs from 'node:fs';
import path from 'node:path';
import { resolveRoute, glmSpawnDenial, OWNER_EXCEPTION_REFUSAL } from '../../../../src/orchestration/dispatch/routing/policy.ts';
import { leafModelSwitch } from '../../../../src/orchestration/dispatch/routing/model-switch.ts';
import type { Command, CommandContext, CommandResult } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { createRunLifetimeIntercom } from '#cli/bridges/intercom-source.ts';
import { createPaneOutputSource } from '../../../../src/communication/intercom/pane-output-source.ts';
import {
  buildPinnedArgv, parseMaxConcurrency, resolveEffectiveCap, makeRunId,
} from '../../../../src/gateway/composition/local-harness.ts';
import {
  createProductionLocalHarness, releaseOccupancyClaimProduction,
} from '../../../../src/gateway/composition/production.ts';
import { Db } from '../../../../src/store/index.ts';
import { AgentFileError, readAgentFile, type AgentDefinition } from '../../../../src/gateway/spawn/agent-file.ts';
import { writeSpawnArtifacts, SpawnArtifactTooLargeError } from '../../../../src/gateway/spawn/spawn-artifacts.ts';
import { composeSystemPart, HARNESS_SPAWN_V2_PREAMBLE } from '../../../../src/gateway/spawn/spawn-argv.ts';
import { finalizeLeafSystemPart, harnessCliAbsolutePath, renderLeafReportFooter } from '../../../../src/gateway/spawn/leaf-report-footer.ts';
import {
  MAX_CONCURRENCY_MIN, MAX_CONCURRENCY_MAX, LAUNCH_LIVENESS_MAX_WINDOW_MS,
} from '../../../../src/gateway/composition/runtime.ts';
import type { Clock, RunOutcome, TaskOutcome } from '../../../../src/gateway/contract.ts';
import type { ProductRegistry } from '../../../../src/gateway/contract.ts';
import { inheritedEnv } from '../../../../src/config/env.ts';
import { protocolIntercom } from '../../../../src/communication/intercom/protocol-channel.ts';
import { taskmgrSchema } from '../../../../src/store/repositories/taskmgr/schema.ts';
import { readStoreEvents } from '../../../../src/gateway/reads/queries.ts';
import { validateParentScope } from '../../../../src/orchestration/control/admission/scoped-ownership.ts';
import { resolveOrchestratorTarget } from '../../../../src/orchestration/observe/target-resolution.ts';

// Z2 (zener-spawn-cwd) helpers. The product repositoryPath anchors --cwd containment and the
// relative --task-card base; realpath comparison makes symlink escapes visible.
function safeRealpath(p: string): string {
  try { return fs.realpathSync(p); } catch { return p; }
}

function isInsideDir(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** The product's repositoryPath (realpath), from the injected registry port or, absent one, the Store. */
async function resolveProductRepositoryPath(ctx: CommandContext, productId: string): Promise<string | undefined> {
  const registry = (ctx as CommandContext & { productRegistry?: ProductRegistry }).productRegistry;
  if (registry !== undefined) {
    const repositoryPath = registry.getProduct(productId)?.repositoryPath;
    return repositoryPath === undefined ? undefined : safeRealpath(repositoryPath);
  }
  const db = new Db();
  try {
    const row = await db.kyselyDb.withSchema(taskmgrSchema()).selectFrom('products')
      .select('repositoryPath').where('id', '=', productId).executeTakeFirst();
    return row === undefined ? undefined : safeRealpath(row.repositoryPath);
  } catch {
    return undefined;
  } finally {
    await db.close();
  }
}

export const VALUE_FLAGS = [
  'task-id', 'provider', 'model', 'thinking', 'owner-exception',
  // composition-v2 Phase 2 spawn-v2 (owner decision A). `harness spawn` takes an agent NAME +
  // task card ONLY — `--brief` is REMOVED from spawn (an unknown flag here, refused exit 2 by
  // parseFlags). Phase 4 (ruling 6) removed the legacy --brief/cli/briefs//compose-brief.sh
  // surface everywhere else too — start-harness now takes the same --agent-file
  // + --task-card shape. `--agent-file <path>` (an AGENT.md, typically from
  // an AGENT.md) is read and composes S; `--task-card <path>` supplies U. Both are required.
  'agent-file', 'task-card',
  'parent-session', 'parent-run', 'workspace', 'product', 'check-command-json',
  'hierarchy-agent-id', 'hierarchy-snapshot-id', 'hierarchy-snapshot-hash',
  'max-concurrency', 'cwd', 'protocol-dir',
  // US014-T48: launch-liveness observation budget (ms). Launch-only only.
  'liveness-window-ms',
  // US014-T46 recorded recovery path: retire ONE stale/unbacked occupancy
  // claim by exact run id (never launches).
  'release-occupancy-claim',
  // Ruling 1A (composition-v2 Phase 4): repeatable, declared ownership for the
  // path-conflict gate. `parseFlags` keeps only the last occurrence in its
  // Map, so the full repeated set is collected separately from raw argv (see
  // `collectOwnedPaths` below). Registered here only so parseFlags accepts
  // the flag name instead of refusing it as unknown.
  'owned-path',
] as const;
export const BOOL_FLAGS = ['dry-run', 'json', 'launch-only',
  // S15-T4: retained compatibility switch for the scheduled pane reader.
  // The reader is now enabled by default; exact protocol-dir delivery still
  // takes precedence over pane observation.
  'observe-pane'] as const;

// Formatted occupancy classification for stdout rendering: the truth (how
// many claims are stale / unbacked) stays visible everywhere an occupied
// count appears, so a stale record is never silently dropped.
const occupancyLine = (o: { backed: number; stale: number; unbacked: number; liveRuntimePanes: number }): string =>
  `occupancy: backed=${o.backed} stale=${o.stale} unbacked=${o.unbacked} live_runtime_panes=${o.liveRuntimePanes}`;

const occupancyJson = (o: { backed: number; stale: number; unbacked: number; liveRuntimePanes: number }): Record<string, unknown> => ({
  backed: o.backed, stale: o.stale, unbacked: o.unbacked, live_runtime_panes: o.liveRuntimePanes,
});

/**
 * US014-T46 recorded recovery path: retire ONE stale/unbacked occupancy claim
 * by exact `--release-occupancy-claim <run_id>`. The recorded release itself
 * lives behind the seam; this adapter renders and maps exit codes
 * (3 refusal / 0 success).
 */
const runReleaseOccupancyClaim = async (
  ctx: CommandContext,
  claimRunId: string,
  opts: { json: boolean },
): Promise<CommandResult> => {
  const harnessDeps = {
    ...(ctx.listPanes !== undefined ? { listPanes: ctx.listPanes } : {}),
  };
  const outcome = await releaseOccupancyClaimProduction(harnessDeps, claimRunId);
  if (outcome.kind === 'refused') {
    ctx.stderr(`harness run: release refused: ${outcome.code}: ${outcome.message}`);
    return { exitCode: 3 };
  }
  const evidence = outcome.occupancy;
  if (opts.json) {
    ctx.stdout(JSON.stringify({
      released: outcome.released,
      classification: outcome.classification,
      occupancy: occupancyJson(evidence),
    }));
  } else {
    ctx.stdout(`released run_id=${outcome.released} classification=${outcome.classification}`);
    ctx.stdout(occupancyLine(evidence));
  }
  return { exitCode: 0 };
};

// Render the launch-only outcome (exit 0/1/3 per the exit-code matrix).
const renderLaunchOnly = (ctx: CommandContext, outcome: RunOutcome, json: boolean): CommandResult => {
  if (outcome.kind === 'refused') {
    const evidence = outcome.evidence;
    ctx.stderr(`harness run: admission refused: ${evidence.code}: ${evidence.detail} (${evidence.evidenceLine})`);
    return { exitCode: 3 };
  }
  if (outcome.kind === 'invalid') {
    ctx.stderr(`harness run: ${outcome.reason}`);
    return { exitCode: 2 };
  }
  if (outcome.kind === 'failed') {
    const runFailure = outcome.failure;
    const task: TaskOutcome | undefined = outcome.tasks[0];
    const f = task?.failure ?? runFailure;
    if (runFailure?.reason === 'admission_lock_timeout') {
      ctx.stderr(`harness run: admission lock timeout: ${runFailure.detail}`);
      return { exitCode: 1 };
    }
    if (f?.reason === 'liveness_unresolved') {
      ctx.stderr(`harness run: launch liveness unresolved: ${f.detail}`);
      return { exitCode: 1 };
    }
    if (f?.reason === 'provider_failure') {
      ctx.stderr(`harness run: child failed before confirmation: ${f.cause}`
        + `${f.providerCode == null ? '' : ` (code ${f.providerCode})`}`
        + ` at stage ${f.stage}: ${f.detail}`);
      return { exitCode: 1 };
    }
    if (f?.reason === 'pane_gone') {
      ctx.stderr(`harness run: child failed before confirmation: early_exit (pane gone) at stage ${f.stage}`);
      return { exitCode: 1 };
    }
    if (f?.reason === 'launch_failed') {
      ctx.stderr(`harness run: leaf launch failed: ${f.detail}`);
      return { exitCode: 1 };
    }
    if (f?.reason === 'transition_refused') {
      ctx.stderr(`harness run: transition refused: ${f.detail}`);
      return { exitCode: 1 };
    }
    ctx.stderr(`harness run: launch failed: ${f?.detail ?? 'unknown failure'}`);
    return { exitCode: 1 };
  }

  // completed
  const task = outcome.tasks[0]!;
  if (json) {
    ctx.stdout(JSON.stringify({
      task_id: task.taskId, run_id: task.runId,
      session_id: task.sessionId,
      tab_id: task.tabId, pane_id: task.paneId,
      // US014-T42: requested vs effective vs occupied/free slots.
      concurrency: task.concurrency,
      // US014-T46: the stale/unbacked classification stays visible.
      ...(task.occupancy === undefined || task.occupancy === null
        ? {}
        : { occupancy: occupancyJson(task.occupancy) }),
      // US014-T48: the handshake outcome.
      liveness: task.liveness?.kind === 'unobserved'
        ? { confirmed: false, reason: 'pane_reader_unavailable' }
        : task.liveness,
    }));
  } else {
    ctx.stdout(`task_id=${task.taskId}`);
    ctx.stdout(`run_id=${task.runId}`);
    ctx.stdout(`session_id=${task.sessionId}`);
    ctx.stdout(`tab_id=${task.tabId}`);
    ctx.stdout(`pane_id=${task.paneId}`);
    const conc = task.concurrency;
    if (conc !== undefined) {
      ctx.stdout(`max_concurrency: requested=${conc.requested ?? 'default'} effective=${conc.effective} occupied=${conc.occupied} free=${conc.free} source=${conc.source}`);
    }
    if (task.occupancy !== undefined && task.occupancy !== null) {
      ctx.stdout(occupancyLine(task.occupancy));
    }
    ctx.stdout(`store_write_failures=${task.storeWriteFailures ?? 0}`);
    ctx.stdout(`outcome=completed task_id=${task.taskId} run_id=${task.runId}`);
  }
  return { exitCode: 0 };
};

/**
 * Ruling 1A: repeatable `--owned-path <path>` (or `--owned-path=<path>`),
 * default []. `parseFlags` only keeps the last occurrence per flag name, so
 * the full repeated set is collected directly from argv here instead.
 */
function collectOwnedPaths(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--owned-path') {
      const v = argv[i + 1];
      if (typeof v === 'string' && !v.startsWith('--')) {
        out.push(v);
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('--owned-path=')) {
      out.push(arg.slice('--owned-path='.length));
    }
  }
  return out;
}

export const run: Command =
  async (ctx) => {
    const parsed = parseFlags(ctx.argv, { value: VALUE_FLAGS, boolean: BOOL_FLAGS });
    if ('error' in parsed) {
      ctx.stderr(`harness run: ${parsed.error}`);
      return { exitCode: 2 };
    }
    const flags = parsed.parsed.flags;

    const req = (name: string): string => {
      const v = flags.get(name);
      return typeof v === 'string' && v.length > 0 ? v : '';
    };

    const taskId = req('task-id');
    const agentFile = req('agent-file');
    const taskCard = req('task-card');
    const provider = req('provider'); // REQUIRED — no default ever
    const model = req('model');       // REQUIRED — no default ever

    // US014-T46 recorded recovery path: MAINTENANCE mode, not a launch.
    if (flags.has('release-occupancy-claim')) {
      const claimRunId = flags.get('release-occupancy-claim');
      if (typeof claimRunId !== 'string' || claimRunId.length === 0) {
        ctx.stderr('harness run: --release-occupancy-claim requires a non-empty run id');
        return { exitCode: 2 };
      }
      return runReleaseOccupancyClaim(ctx, claimRunId, { json: flags.has('json') });
    }
    const parentSession = req('parent-session');
    const parentRunId = flags.has('parent-run') ? req('parent-run') : undefined;
    if (flags.has('parent-run') && parentRunId === '') {
      ctx.stderr('harness run: --parent-run requires a non-empty run id');
      return { exitCode: 2 };
    }
    const productId = req('product');
    const thinking = flags.has('thinking') ? req('thinking') : 'low';
    // Leaf routing is the fixed owner allowlist; an owner exception can relax nothing
    // (Opus is never a leaf), so the flag is refused explicitly, not ignored.
    if (flags.has('owner-exception')) {
      ctx.stderr(`harness run: route refused: ${OWNER_EXCEPTION_REFUSAL}`);
      return { exitCode: 3 };
    }
    // An explicit leaf cwd is resolved against the operator's command cwd.
    // Omission preserves the historical launch cwd byte-for-byte.
    let launchCwd = ctx.cwd;
    if (flags.has('cwd')) {
      const requestedCwd = flags.get('cwd');
      if (typeof requestedCwd !== 'string' || requestedCwd.length === 0) {
        ctx.stderr('harness run: --cwd requires a non-empty path');
        return { exitCode: 2 };
      }
      launchCwd = path.resolve(ctx.cwd, requestedCwd);
      let cwdStat: fs.Stats;
      try {
        cwdStat = fs.statSync(launchCwd);
      } catch {
        ctx.stderr(`harness run: --cwd does not exist or is not a directory: ${requestedCwd}`);
        return { exitCode: 2 };
      }
      if (!cwdStat.isDirectory()) {
        ctx.stderr(`harness run: --cwd is not a directory: ${requestedCwd}`);
        return { exitCode: 2 };
      }
      try {
        launchCwd = fs.realpathSync(launchCwd);
      } catch {
        ctx.stderr(`harness run: --cwd does not exist or is not a directory: ${requestedCwd}`);
        return { exitCode: 2 };
      }
    }
    // A filesystem cwd is not a Herdr workspace identifier. Do not silently
    // substitute it: Herdr requires an explicit workspace id (for example w7).
    const workspace = req('workspace');
    let checkCommand: readonly string[] | undefined;
    const checkJson = flags.get('check-command-json');
    if (checkJson !== undefined) {
      try {
        const parsedCheck: unknown = JSON.parse(String(checkJson));
        if (!Array.isArray(parsedCheck) || parsedCheck.length === 0 || parsedCheck.some((part) => typeof part !== 'string')) {
          throw new Error('must be a non-empty JSON array of strings');
        }
        checkCommand = parsedCheck as string[];
      } catch (error) {
        ctx.stderr(`harness run: invalid --check-command-json: ${error instanceof Error ? error.message : String(error)}`);
        return { exitCode: 2 };
      }
    }

    // Optional hierarchy references (HIER-PRODUCER): provenance metadata only,
    // never identity, never a grant. Absence stays FREE.
    const opt = (name: string): string | undefined => {
      const v = flags.get(name);
      return typeof v === 'string' && v.length > 0 ? v : undefined;
    };
    const hierarchyAgentId = opt('hierarchy-agent-id');
    const hierarchySnapshotId = opt('hierarchy-snapshot-id');
    const hierarchySnapshotHash = opt('hierarchy-snapshot-hash');

    // Usage validation first (exit 2). provider/model missing => 2, never a default.
    const missing: string[] = [];
    if (!taskId) missing.push('--task-id');
    // --agent-file + --task-card are the ONLY spawn surface — always required, never a --brief fallback.
    if (!agentFile) missing.push('--agent-file');
    if (!taskCard) missing.push('--task-card');
    if (!productId) missing.push('--product');
    if (!provider) missing.push('--provider');
    if (!model) missing.push('--model');
    if (!parentSession) missing.push('--parent-session');
    if (!workspace) missing.push('--workspace');
    if (missing.length > 0) {
      ctx.stderr(`harness run: missing required flag(s): ${missing.join(', ')}`);
      return { exitCode: 2 };
    }

    // A task id is a task-manager identity, not an operator-supplied label. Verify
    // its product binding before resolving agents, writing spawn artifacts, or
    // entering admission; otherwise --product can launch a task under the wrong
    // product's policy and evidence stream.
    let taskProduct: string | undefined;
    try {
      if (ctx.resolveTaskProduct !== undefined) {
        taskProduct = await ctx.resolveTaskProduct(taskId);
      } else {
        const db = new Db();
        try {
          taskProduct = (await db.kyselyDb.withSchema(taskmgrSchema())
            .selectFrom('tasks').select('productId').where('id', '=', taskId).executeTakeFirst())?.productId;
        } finally {
          await db.close();
        }
      }
    } catch (error) {
      ctx.stderr(`harness run: task product lookup failed: ${error instanceof Error ? error.message : String(error)}`);
      return { exitCode: 1 };
    }
    if (taskProduct === undefined) {
      ctx.stderr(`harness run: spawn refused: TASK_NOT_FOUND: task '${taskId}' is not registered`);
      return { exitCode: 3 };
    }
    if (taskProduct !== productId) {
      ctx.stderr(`harness run: spawn refused: TASK_PRODUCT_MISMATCH: task '${taskId}' belongs to product '${taskProduct}', not '${productId}'`);
      return { exitCode: 3 };
    }
    // Z2: --cwd must resolve (symlinks included) inside the product's repositoryPath. Refused
    // by policy before any artifact, route or admission side effect.
    const productRepositoryPath = await resolveProductRepositoryPath(ctx, productId);
    const cwdRealpath = safeRealpath(launchCwd);
    if (flags.has('cwd')) {
      if (productRepositoryPath === undefined) {
        ctx.stderr(`harness run: spawn refused: POLICY: --cwd needs a registered repositoryPath for product '${productId}'`);
        return { exitCode: 3 };
      }
      if (!isInsideDir(cwdRealpath, productRepositoryPath)) {
        ctx.stderr(`harness run: spawn refused: POLICY: --cwd ${cwdRealpath} is outside product '${productId}' repositoryPath ${productRepositoryPath}`);
        return { exitCode: 3 };
      }
    }
    const cwdModule = productRepositoryPath !== undefined && isInsideDir(cwdRealpath, productRepositoryPath)
      ? (path.relative(productRepositoryPath, cwdRealpath) || '.')
      : undefined;
    const parentScopeError = validateParentScope(await readStoreEvents(undefined, ctx.eventReader?.()), parentRunId, productId);
    if (parentScopeError !== null) {
      ctx.stderr(`harness run: spawn refused: ${parentScopeError}`);
      return { exitCode: 3 };
    }

    // US014-T42: the explicit max_concurrency input. Validated fail-closed
    // BEFORE anything is recorded, routed, or executed — never clamped.
    const maxConcurrencyRaw = flags.has('max-concurrency')
      ? flags.get('max-concurrency')
      : undefined;
    const capParsed = parseMaxConcurrency(
      maxConcurrencyRaw === undefined ? undefined : String(maxConcurrencyRaw),
    );
    if ('code' in capParsed) {
      ctx.stderr(`harness run: --max-concurrency refused: ${capParsed.code}: ${capParsed.detail} ` +
        `(allowed ${MAX_CONCURRENCY_MIN}..${MAX_CONCURRENCY_MAX}; no clamping)`);
      return { exitCode: 2 };
    }
    const capResolution = resolveEffectiveCap({
      maxConcurrency: capParsed.defaulted ? undefined : capParsed.value,
    });
    if ('code' in capResolution) { // unreachable after parseMaxConcurrency; kept fail-closed
      ctx.stderr(`harness run: --max-concurrency refused: ${capResolution.code}: ${capResolution.detail}`);
      return { exitCode: 2 };
    }
    const admissionRequested = capResolution.requested;
    const admissionEffective = capResolution.effective;
    const admissionSource = capResolution.source;

    // US014-T48: the launch-liveness observation budget. Validated fail-closed.
    const livenessWindowRaw = flags.has('liveness-window-ms')
      ? flags.get('liveness-window-ms')
      : undefined;
    let livenessWindowMs: number | undefined; // undefined => module default
    if (typeof livenessWindowRaw === 'string') {
      if (!/^\d+$/.test(livenessWindowRaw) || Number(livenessWindowRaw) > LAUNCH_LIVENESS_MAX_WINDOW_MS) {
        ctx.stderr(`harness run: --liveness-window-ms refused: must be an integer 0..${LAUNCH_LIVENESS_MAX_WINDOW_MS} (ms), got ${JSON.stringify(livenessWindowRaw)}`);
        return { exitCode: 2 };
      }
      livenessWindowMs = Number(livenessWindowRaw);
    }

    // composition-v2 Phase 2 spawn-v2 (owner decision A): `--agent-file <path>` is read and
    // composes S (harness preamble + body); `--task-card <path>` supplies U.
    // Both are written to ~/.zener/run/artifacts/<run_id>/ (writeSpawnArtifacts) so `pi` reads
    // them as files (`--append-system-prompt`, `@<task.md>`) rather than pane-typed prose
    // (composition-v2-preflight.md §4 truncation blocker). Legacy `--brief` is unchanged below.
    // Z2: a relative --task-card resolves against --cwd when given, else the product
    // repositoryPath, never the operator cwd. An absolute path is used as-is.
    const taskCardBase = flags.has('cwd') ? cwdRealpath : productRepositoryPath;
    if (!path.isAbsolute(taskCard) && taskCardBase === undefined) {
      ctx.stderr(`harness run: --task-card ${taskCard} is relative and product '${productId}' has no repositoryPath to resolve it against (pass --cwd or an absolute path)`);
      return { exitCode: 2 };
    }
    const taskCardPath = path.isAbsolute(taskCard) ? taskCard : path.resolve(taskCardBase!, taskCard);
    if (!fs.existsSync(taskCardPath) || !fs.statSync(taskCardPath).isFile()) {
      ctx.stderr(`harness run: --task-card does not exist or is not a file: ${taskCard}`);
      return { exitCode: 2 };
    }
    // Ruling 1A: the task-card path is no longer an ownership key. Declared
    // ownership comes ONLY from repeatable --owned-path; default [] claims
    // nothing.
    const ownedPaths = collectOwnedPaths(ctx.argv);
    let definition: AgentDefinition;
    try {
      definition = ctx.resolveAgentDefinition !== undefined
        ? await ctx.resolveAgentDefinition(agentFile)
        : await readAgentFile(agentFile, ctx.cwd);
    } catch (error) {
      if (error instanceof AgentFileError) {
        ctx.stderr(`harness run: agent refused: ${error.message}`);
        return { exitCode: 3 };
      }
      ctx.stderr(`harness run: agent resolution failed: ${error instanceof Error ? error.message : String(error)}`);
      return { exitCode: 1 };
    }
    const spawnV2RunId = makeRunId(ctx.now !== undefined ? ctx.now() : new Date());
    // Harness-owned reporting footer + absolute harness CLI path (fix/leaf-report-cwd): the leaf's
    // cwd may be a product repo with no packages/cli, so the leaf-report command must be absolute.
    const systemContent = finalizeLeafSystemPart({
      system: composeSystemPart(HARNESS_SPAWN_V2_PREAMBLE, definition.body),
      runId: spawnV2RunId, taskId, cliPath: harnessCliAbsolutePath(),
    });
    const agentName = definition.name;
    let taskContent = fs.readFileSync(taskCardPath, 'utf8');
    // Fill the reporting route from Store admission evidence when the caller's
    // parent is an orchestrator run. A task-card value remains authoritative;
    // absent evidence stays absent rather than guessing a pane.
    if (parentRunId !== undefined && /^ORCH-/i.test(parentRunId) && !/^ORCHESTRATOR_PANE_ID=/m.test(taskContent)) {
      try {
        const target = await resolveOrchestratorTarget(parentRunId);
        if (target.paneId !== null) taskContent += `\n## Orchestrator reporting pane (Store-resolved)\nORCHESTRATOR_PANE_ID=${target.paneId}\n`;
      } catch (error) {
        ctx.stderr(`harness run: could not resolve orchestrator pane for ${parentRunId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    let written: Awaited<ReturnType<typeof writeSpawnArtifacts>>;
    try {
      written = await writeSpawnArtifacts(spawnV2RunId, systemContent, taskContent);
    } catch (error) {
      if (error instanceof SpawnArtifactTooLargeError) {
        ctx.stderr(`harness run: spawn refused: ${error.message}`);
        return { exitCode: 2 };
      }
      throw error;
    }
    const spawnedTaskCardPath = written.taskPath;
    const systemPromptPath = written.systemPath;
    const systemPromptHash = written.systemHash;
    const taskCardHash = written.taskHash;

    // Route resolution (exit 3 on refusal; NO implicit fallback, NO default — see policy.ts FALLBACK_TABLE).
    const routeResult = resolveRoute({ provider, model, thinking });
    if ('error' in routeResult) {
      ctx.stderr(`harness run: route refused: ${routeResult.code}: ${routeResult.error}`);
      return { exitCode: 3 };
    }
    const route = routeResult.route;
    // W42 incident guard: GLM is never spawned for an explicitly security/payments/migration card.
    const glmDenied = glmSpawnDenial(route.provider, taskContent, route.model);
    if (glmDenied !== null) {
      ctx.stderr(`harness run: route refused: ${glmDenied}`);
      return { exitCode: 3 };
    }
    // Govern the spawn decision explicitly before any launch side effect. The
    // orchestration seam (Recorder/SessionWriter) remains the sole Store writer;
    // this gate prevents a route producer from bypassing model governance.
    const switchDecision = leafModelSwitch(route.provider, route.model, route.thinking ?? 'low');
    if ('reason' in switchDecision) {
      ctx.stderr(`harness run: model switch refused: ${switchDecision.code}: ${switchDecision.reason}`);
      return { exitCode: 3 };
    }

    const argvPinned = buildPinnedArgv({
      provider: route.provider,
      model: route.model,
      thinking: route.thinking ?? 'low',
      promptPath: spawnedTaskCardPath,
      systemPromptPath,
    });

    const now = ctx.now ?? (() => new Date());
    const clock: Clock = { now };
    // Z2 admission evidence (Store child_admitted.spawn_evidence).
    const spawnEvidence = {
      ...(cwdModule === undefined ? {} : { module: cwdModule }),
      cwdRealpath,
      agentSourcePath: definition.sourcePath,
      ...(definition.agentId === undefined ? {} : { agentId: definition.agentId }),
      definitionHash: definition.definitionHash,
      ...(parentRunId === undefined ? {} : { parentRun: parentRunId }),
    };

    if (flags.has('dry-run')) {
      // Records NOTHING. Prints the resolved route + argv.
      ctx.stdout(`dry-run route: provider=${route.provider} model=${route.model} thinking=${route.thinking ?? 'low'} is_default_leaf=${route.is_default_leaf}`);
      ctx.stdout(`dry-run cwd: ${launchCwd}`);
      ctx.stdout(`dry-run task-card: ${taskCardPath}`);
      ctx.stdout(`dry-run agent source: ${definition.sourcePath}`);
      ctx.stdout(`dry-run agent id: ${definition.agentId ?? "-"}`);
      ctx.stdout(`dry-run agent definition_hash: ${definition.definitionHash}`);
      ctx.stdout(`dry-run leaf-report footer:\n${renderLeafReportFooter({ runId: spawnV2RunId, taskId, cliPath: harnessCliAbsolutePath() })}`);
      if (parentRunId !== undefined) ctx.stdout(`dry-run parent_run_id: ${parentRunId}`);
      ctx.stdout(`dry-run argv: ${JSON.stringify(argvPinned)}`);
      ctx.stdout(`dry-run max_concurrency: requested=${admissionRequested ?? 'default'} effective=${admissionEffective} source=${admissionSource}`);
      return { exitCode: 0 };
    }

    const launchOnly = flags.has('launch-only');
    const protocolDirFlag = flags.get('protocol-dir');
    const protocolDir = typeof protocolDirFlag === 'string' && protocolDirFlag.length > 0
      ? path.resolve(ctx.cwd, protocolDirFlag) : undefined;
    if (protocolDir !== undefined) {
      try {
        fs.mkdirSync(protocolDir, { recursive: true });
        const probe = path.join(protocolDir, `.protocol-probe-${process.pid}-${Date.now()}`);
        fs.writeFileSync(probe, '');
        fs.unlinkSync(probe);
      } catch (error) {
        ctx.stderr(`harness run: --protocol-dir refused: ${protocolDir}: ${error instanceof Error ? error.message : String(error)}`);
        return { exitCode: 3 };
      }
    }
    const registry = (ctx as CommandContext & { productRegistry?: ProductRegistry }).productRegistry;
    // a Product no longer resolves a store root (no
    // filesystem root exists to resolve, and isolation is by Postgres schema
    // regardless of Product). A resolvable productId still refuses when it
    // names an unregistered Product — that check protects against launching
    // under an unknown id, independent of any store-path concept.
    if (productId && registry !== undefined && registry.getProduct(productId) === undefined) {
      ctx.stderr(`harness run: store refused: PRODUCT_NOT_FOUND: Product id '${productId}' is not registered`);
      return { exitCode: 3 };
    }
    const runRelay = launchOnly || ctx.intercom !== undefined
      ? undefined : createRunLifetimeIntercom();

    const harness = createProductionLocalHarness({
      dbEnv: inheritedEnv(),
      ...(ctx.eventReader === undefined ? {} : { evidenceReaderPort: ctx.eventReader() }),
      cwd: launchCwd,
      runtime: {
        ...(ctx.executor !== undefined ? { executor: ctx.executor } : {}),
        ...(ctx.listPanes !== undefined ? { listPanes: ctx.listPanes } : {}),
        ...(ctx.readPane !== undefined ? { readPane: ctx.readPane } : {}),
      },
      // Launch-only has no relay, but it still uses the broker lifecycle lane.
      // The scheduled default uses a relay that remains open when parent stdin reaches EOF during process startup.
      // Exact protocol bytes win over pane observation. LIMITATION: the
      // scheduler's existing evidence vocabulary records this multiplexed
      // source as parent_relay; it cannot distinguish protocol files yet.
      ...(launchOnly ? {} : { intercom: protocolDir === undefined
        ? (ctx.intercom ?? runRelay!.source)
        : protocolIntercom(ctx.intercom ?? runRelay!.source, protocolDir, [taskId]) }),
      // S15-T4: observe the child through its OWN pane, as `wave` does. The
      // parent relay carries the PARENT's stdin, so without this nothing
      // carries a child's protocol messages back to the scheduler.
      //
      // The pane reader is the default child-output channel for scheduled
      // spawn. The parent relay above carries the parent's stdin; leaving the
      // pane source opt-in made a normal child permanently unobservable and
      // caused START-EOF/timeout failures before child_started. An exact
      // protocol directory remains authoritative when supplied, and an
      // explicitly injected intercom remains the caller-owned transport.
      // `--observe-pane` is retained as a compatibility flag, but no longer
      // gates the production reader. The reader still holds partial lines and
      // settles malformed marker lines, so a mid-write pane snapshot cannot be
      // turned into a fabricated task failure.
      ...(!launchOnly && protocolDir === undefined && ctx.intercom === undefined
        ? { paneOutputSource: (paneId: string) => createPaneOutputSource(paneId,
            ctx.readPane === undefined ? {} : { readPane: ctx.readPane }) }
        : {}),
      clock,
      stderr: ctx.stderr,
    });

    let outcome: RunOutcome;
    try {
      outcome = await harness.startRun({
        parentSession,
        ...(parentRunId === undefined ? {} : { parentRunId }),
        ...(productId ? { productId } : {}),
        // composition-v2 Phase 2 spawn-v2: the CLI already picked run_id (it had to, to know
        // where to write the artifact files before this call) — pin the seam to that SAME id
        // rather than letting it mint a second one the artifacts would never match.
        runId: spawnV2RunId,
        workspace,
        mode: launchOnly ? 'launch_only' : 'scheduled',
        surface: 'spawn',
        ...(maxConcurrencyRaw !== undefined ? { maxConcurrency: String(maxConcurrencyRaw) } : {}),
        ...(livenessWindowMs !== undefined ? { livenessWindowMs } : {}),
        // Launch-only still gets protocolDir: the per-task protocol output
        // path is what lets the pi-hooks extension write HOOK_ADMISSION /
        // progress / terminal lines for a launch-only child. It does NOT
        // reintroduce waiting: launch-only's `intercom` stays omitted above
        // (no reader is attached here), so the parent never blocks on this
        // file; only a later `lifecycle complete`/`admin verify` reads it.
        ...(protocolDir === undefined ? {} : { protocolDir }),
        tasks: [{
          taskId,
          taskCardPath: spawnedTaskCardPath,
          provider: route.provider,
          model: route.model,
          thinking: route.thinking ?? 'low',
          // Ruling 1A: declared ownership from --owned-path ONLY; [] claims
          // nothing. The task-card path is no longer implicitly an ownership
          // key — see the matching comment in local-harness.ts's launchOnly().
          ownedPaths,
          ...(checkCommand === undefined ? {} : { verifyCommand: checkCommand }),
          isDefaultLeaf: route.is_default_leaf,
          systemPromptPath, systemPromptHash, taskCardHash, agentName, spawnEvidence,
          ...((hierarchyAgentId !== undefined || hierarchySnapshotId !== undefined || hierarchySnapshotHash !== undefined)
            ? {
                hierarchy: {
                  ...(hierarchyAgentId !== undefined ? { agentId: hierarchyAgentId } : {}),
                  ...(hierarchySnapshotId !== undefined ? { snapshotId: hierarchySnapshotId } : {}),
                  ...(hierarchySnapshotHash !== undefined ? { snapshotHash: hierarchySnapshotHash } : {}),
                },
              }
            : {}),
        }],
      });
    } catch (e) {
      ctx.stderr(`harness run: operational failure: ${e instanceof Error ? e.message : String(e)}`);
      return { exitCode: 1 };
    } finally {
      runRelay?.close();
    }

    try {
      if (launchOnly) return renderLaunchOnly(ctx, outcome, flags.has('json'));

      // Scheduler path rendering.
      if (outcome.kind === 'invalid') {
        ctx.stderr(`harness run: ${outcome.reason}`);
        return { exitCode: 2 };
      }
      if (outcome.kind === 'refused') {
        ctx.stderr(`harness run: admission refused: ${outcome.evidence.code}: ${outcome.evidence.detail}`);
        return { exitCode: 3 };
      }
      const task = outcome.tasks[0];
      const view = task?.scheduler;
      if (view === undefined) {
        ctx.stderr(`harness run: operational failure: scheduler returned no result`);
        return { exitCode: 1 };
      }
      if (flags.has('json')) ctx.stdout(JSON.stringify({
        task_id: task!.taskId, run_id: `sched-${task!.taskId}`,
        session_id: `sess-${task!.taskId.toLowerCase()}`, scheduler: view.result,
        // US014-T42: UI data — the cap this run enforced.
        max_concurrency: { requested: admissionRequested, effective: admissionEffective, source: admissionSource },
      }));
      else {
        ctx.stdout(`task_id=${task!.taskId}`);
        ctx.stdout(`run_id=sched-${task!.taskId}`);
        ctx.stdout(`session_id=sess-${task!.taskId.toLowerCase()}`);
        ctx.stdout(`scheduler_outcome=${view.outcome}`);
        ctx.stdout(`store_write_failures=${view.storeWriteFailures}`);
        ctx.stdout(`outcome=${outcome.kind} task_id=${task!.taskId} run_id=sched-${task!.taskId}`);
      }
      return outcome.kind === 'completed' ? { exitCode: 0 } : { exitCode: 1 };
    } catch (e) {
      ctx.stderr(`harness run: operational failure: ${e instanceof Error ? e.message : String(e)}`);
      return { exitCode: 1 };
    }
  };
