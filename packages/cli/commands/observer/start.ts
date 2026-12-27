import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { loadObserverConfig, ObserverConfigError } from '../../../../src/orchestration/observe/config.ts';
import { runObserverLoop } from '../../../../src/orchestration/observe/loop.ts';
import { describeTarget, PostgresTargetConfigError, resolvePostgresConnection } from '../../../../src/store/adapters/postgres-connection.ts';
import { inheritedEnv } from '../../../../src/config/env.ts';
import { readAllEvents, runPaneCensus } from '../../../../src/gateway/reads/queries.ts';
import { idleLeafRecord, leafActivity, type IdleLeafCensusRecord } from '../../../../src/orchestration/observe/idle-redispatch.ts';
import { createHerdrIdleDeps } from '../../../../src/orchestration/observe/herdr-idle.ts';
import { paneGet } from '../../../../src/runtime/herdr/herdr-cli.ts';
import type { StoredEvent } from '../../../../src/store/guard/types.ts';
import { createPaneTerminalSource, type PaneTerminalSource } from '../../../../src/orchestration/observe/pane-terminal.ts';
import { createDeadLeafSource, hasLeafReport, orchestratorRunIds, type DeadLeafDeps } from '../../../../src/orchestration/observe/dead-leaf.ts';
import { Db } from '../../../../src/store/index.ts';
import { showEntity } from '../../../../src/gateway/taskmgr/read-entity.ts';

export const VALUES = ['run-id', 'config', 'interval-ms', 'deadline-ms'] as const;
export const BOOLEANS = ['json'] as const;

/** lineage_link projection: leaf run -> owning orchestrator run (latest link wins). */
export function ownerRunFromEvents(events: readonly StoredEvent[], runId: string): string | null {
  let owner: string | null = null;
  for (const e of events) {
    if (e.event_type !== 'lineage_link') continue;
    const p = e.payload as Record<string, unknown> | null;
    if (p !== null && p.child_run_id === runId && typeof p.parent_run_id === 'string') owner = p.parent_run_id;
  }
  return owner;
}

/**
 * The real PaneTerminalSource (composition seam for the pane_terminal
 * backstop): live admitted panes from the census module x task state from the
 * taskmgr Postgres read model x owner run from lineage_link. `io` overrides
 * exist for tests only.
 */
export function buildPaneTerminalSource(
  ctx: Pick<Parameters<Command>[0], 'executor' | 'cwd' | 'now'>,
  io: { readEvents?: () => Promise<readonly StoredEvent[]>; taskStatus?: (taskId: string) => Promise<string | null> } = {},
): PaneTerminalSource {
  const readEvents = io.readEvents ?? (async () => (await readAllEvents()) as unknown as StoredEvent[]);
  const taskStatus = io.taskStatus ?? (async (taskId: string) => {
    const db = new Db();
    try {
      const row = await showEntity(db.kyselyDb, 'task', taskId);
      return typeof row?.status === 'string' ? row.status : null;
    } finally { await db.close(); }
  });
  let events: readonly StoredEvent[] = [];
  return createPaneTerminalSource({
    livePanes: async () => {
      events = await readEvents();
      const observedAt = (ctx.now?.() ?? new Date()).toISOString();
      const report = await runPaneCensus({ executor: ctx.executor }, { events, scope: { cwd: ctx.cwd }, exemptPaneIds: [], observedAt });
      return report.findings.filter((f) => f.kind === 'admitted_live');
    },
    taskStatus,
    ownerRunOf: (runId) => ownerRunFromEvents(events, runId),
  });
}

/** Real DeadLeafSource: census (admitted live + admitted_pane_missing) x herdr `pane get` x Store activity. */
export function buildDeadLeafSource(
  ctx: Pick<Parameters<Command>[0], 'executor' | 'cwd' | 'now'>,
  io: { readEvents?: () => Promise<readonly StoredEvent[]>; paneGet?: (id: string) => Promise<{ agentStatus: string | null }> } = {},
): DeadLeafDeps['source'] {
  const readEvents = io.readEvents ?? (async () => (await readAllEvents()) as unknown as StoredEvent[]);
  let events: readonly StoredEvent[] = [];
  return createDeadLeafSource({
    admittedLeaves: async () => {
      events = await readEvents();
      const observedAt = (ctx.now?.() ?? new Date()).toISOString();
      const report = await runPaneCensus({ executor: ctx.executor }, { events, scope: { cwd: ctx.cwd }, exemptPaneIds: [], observedAt });
      return report.findings
        .filter((f) => f.kind === 'admitted_live' || f.kind === 'admitted_pane_missing')
        .map((f) => ({ pane_id: f.pane_id, run_id: f.run_id, task_id: f.task_id, live: f.kind === 'admitted_live', agentStatus: null }));
    },
    paneGet: io.paneGet ?? (async (id) => {
      const rec = await paneGet(id) as Record<string, unknown>;
      return { agentStatus: typeof rec.agent_status === 'string' ? rec.agent_status : null };
    }),
    activity: (runId, taskId) => leafActivity(events, runId, taskId),
    reported: (runId) => hasLeafReport(events, runId),
    isOrchestrator: (runId) => orchestratorRunIds(events).has(runId),
    ownerRunOf: (runId) => ownerRunFromEvents(events, runId),
  });
}

export interface ObserverStartDeps {
  buildDeadLeafSource?: typeof buildDeadLeafSource;
  runLoop?: typeof runObserverLoop;
  buildPaneTerminalSource?: typeof buildPaneTerminalSource;
}

export const createObserverStart = (deps: ObserverStartDeps = {}): Command => async (ctx) => {
  const parsed = parseFlags(ctx.argv, { value: VALUES, boolean: BOOLEANS });
  if ('error' in parsed) { ctx.stderr(`harness observer start: ${parsed.error}`); return { exitCode: 2 }; }
  const flags = parsed.parsed.flags;
  // FOLLOW MODE (production default, Decision: ): omit --run-id
  // and the Observer re-resolves the newest admitted+assigned, non-terminal
  // orchestrator run every tick (see follow-resolution.ts). PINNED MODE
  // (debugging): pass --run-id to lock onto exactly one run, unchanged v0
  // behavior.
  const runId = typeof flags.get('run-id') === 'string' ? flags.get('run-id') as string : undefined;
  const configPath = typeof flags.get('config') === 'string' ? flags.get('config') as string : undefined;

  let config;
  try { config = loadObserverConfig(configPath, runId); }
  catch (error) {
    if (error instanceof ObserverConfigError) { ctx.stderr(`harness observer start: ${error.message}`); return { exitCode: 2 }; }
    throw error;
  }
  if (typeof flags.get('interval-ms') === 'string') {
    const intervalMs = Number(flags.get('interval-ms'));
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) { ctx.stderr('harness observer start: --interval-ms must be a positive integer'); return { exitCode: 2 }; }
    config = { ...config, thresholds: { ...config.thresholds, intervalMs } };
  }
  const deadlineRaw = flags.get('deadline-ms');
  const deadlineMs = typeof deadlineRaw === 'string' ? Number(deadlineRaw) : undefined;

  let connection: ReturnType<typeof resolvePostgresConnection>;
  try { connection = resolvePostgresConnection(inheritedEnv()); }
  catch (error) {
    if (error instanceof PostgresTargetConfigError) { ctx.stderr(`harness observer start: ${error.message}`); return { exitCode: 2 }; }
    throw error;
  }
  ctx.stdout(`observer target=${describeTarget(connection.target)} source=${connection.source} mode=${runId === undefined ? 'follow' : 'pinned'} run_id=${runId ?? '(follow)'} interval_ms=${config.thresholds.intervalMs} pokes_before_notify=${config.thresholds.pokesBeforeNotify}`);

  const idleAfterMs = config.thresholds.orchestratorSilenceMs;
  const result = await (deps.runLoop ?? runObserverLoop)(config, {
    dbEnv: inheritedEnv(),
    now: () => (ctx.now?.() ?? new Date()).getTime(),
    log: (line) => ctx.stdout(line),
    idleRedispatch: {
      idleAfterMs,
      // PRIMARY idle signal: herdr agent_status (orchestrator + all workspace panes); Store events secondary.
      herdr: createHerdrIdleDeps(idleAfterMs),
      // Ported from the retired watchdog.ts's census closure: runPaneCensus
      // finds admitted+live leaf panes, leafActivity cross-references their
      // events for terminal/freshness, "working" = non-terminal + fresh.
      census: async (): Promise<readonly IdleLeafCensusRecord[]> => {
        const events = (await readAllEvents()) as unknown as StoredEvent[];
        const observedAt = (ctx.now?.() ?? new Date()).getTime();
        const report = await runPaneCensus({ executor: ctx.executor }, { events, scope: { cwd: ctx.cwd }, exemptPaneIds: [], observedAt: new Date(observedAt).toISOString() });
        // pane get probes run in parallel: normal answers are fast; the probe is
        // what separates an answerable pane from a zombie (see idleLeafRecord).
        const liveFindings = report.findings.filter((f) => f.kind === 'admitted_live');
        const probed = await Promise.all(liveFindings.map(async (f) => {
          try { await paneGet(f.pane_id); return { finding: f, paneAnswers: true }; } catch { return { finding: f, paneAnswers: false }; }
        }));
        return probed.map(({ finding: f, paneAnswers }) => {
          const activity = leafActivity(events, f.run_id, f.task_id);
          return idleLeafRecord({ pane_id: f.pane_id, run_id: f.run_id, task_id: f.task_id }, activity, { idleAfterMs, now: observedAt, paneAnswers });
        });
      },
    },
    paneTerminal: { source: (deps.buildPaneTerminalSource ?? buildPaneTerminalSource)(ctx) },
    deadLeaf: { source: (deps.buildDeadLeafSource ?? buildDeadLeafSource)(ctx), deadAfterMs: idleAfterMs },
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
  });
  ctx.stdout(flags.has('json')
    ? JSON.stringify({ stopped: result.stoppedReason, ticks: result.ticks.length })
    : `observer stopped reason=${result.stoppedReason} ticks=${result.ticks.length}`);
  return { exitCode: 0 };
};

export const observerStart: Command = createObserverStart();
