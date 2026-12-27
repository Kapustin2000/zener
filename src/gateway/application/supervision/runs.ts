// application/supervision/runs.ts — the runs read model + run+pane recovery,
// extracted from composition/local-harness.ts (design B1, stage 4 of the
// local-harness split; initiative:).
//
// Owns `getRun` (the plain read model over a recorded run), `queryRuns` with
// its `runViewFromEvents` view shaping, and `cancelRun` (run+pane recovery,
// the historical `wave --recover`). Everything that used to be an instance
// member of LocalHarness arrives through an explicit `RunsContext` (clock,
// committed-prefix evidence read, launch gateway, composition deps). The
// LocalHarness facade keeps its members and delegates here — no behavior,
// event-schema, wire-payload, or CLI change.

import type { TaskRecord } from '#src/orchestration/core/types.ts';
import { makeTaskRecord, transition } from '#src/orchestration/core/task.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';
import type { EvidenceReaderPort } from '#src/gateway/contract.ts';
import { selectStoreReader } from '#src/gateway/reads/store-reader.ts';
import { readStoreEvents } from '#src/store/evidence-read.ts';
// S-SDK-RUNTIME-GATEWAY: the
// recovery-path close (cancelRun) goes through
// `RuntimeGateway.stopAgent(target.pane_id)` — `recoveryTargets` only ever
// admits a target with a non-empty `pane_id`, so no raw herdr-tab `closeTab`
// import lives here.
import type { RuntimeGateway } from '#src/runtime/ports/runtime-gateway.ts';
// (execution <-> taskmgr truth link): wired only for a Product-scoped run —
// see execution-truth-link.ts's header for why a bare/non-taskmgr task id is still
// safe here (getTaskById resolves it to `undefined` and the sync is a no-op).
import { syncTaskmgrExecutionTruth,
  type TaskmgrTruthLinkInput, type TaskmgrTruthLinkResult,
} from '#src/gateway/taskmgr/execution-truth-link.ts';
import { Db } from '#src/store/index.ts';
import type {
  RunView, CancelOptions, CancelOutcome, QueryRunsRequest, QueryRunsOutcome,
} from '../../contract.ts';
import type { LocalHarnessDeps } from '../../composition/types.ts';
import { RunLedger } from '../../composition/run-ledger.ts';
import type { RunsContext } from './types.ts';
export type { RunsContext } from './types.ts';

// Read-only scan of committed shard lines (same discipline as the status
// command). the getRun/cancelRun store read goes
// through the repository port's read-scoped sync kernel
// (JsonlSyncEvidenceReader) — the SAME committed-prefix reader the
// status/usage/census seam (harness/app/queries.ts) and the maintenance seam
// (harness/app/maintenance.ts) read through. Session enumeration is the
// reader's listSessions (N7 G4); no locks, no writes, no second writer (the port's
// append remains the store's only writer).
// DISCLOSED DELTA vs the former hand-rolled whole-file scan (same class as
// maintenance.ts, DISCLOSED not silently absorbed):
// a blank or unparseable COMPLETE line now ENDS the read of that shard, and
// a final line without its terminating newline is uncommitted and no longer
// served — both remain observable as tail conditions via the same kernel.
// Healthy shards (every line complete, newline-terminated, parseable) read
// byte-identically. getRun and cancelRun act on the committed prefix only,
// which is the store's authoritative committed state; an in-flight/unterminated
// append is no longer served as if committed. One fail-soft widening, named:
// a sessions dir that exists but cannot be read (EACCES, or the
// exists/readdir race) previously crashed the caller mid-scan; it now yields
// an empty read exactly like a missing directory (the contract
// maintenance.ts adopted).
// N7 G4 §1b: sessions come from the ZENER_STORE_AUTHORITY-selected reader
// (EventReader.listSessions), selected per call so a Postgres snapshot is
// caught up for every read; no sessions/ directory scan here any more.
export async function readEvidenceEventsOf(deps: LocalHarnessDeps): Promise<StoredEvent[]> {
  if (deps.evidenceReaderPort) {
    return await readStoreEvents(deps.evidenceReaderPort);
  }
  if (deps.evidenceReader) {
    const events = [...deps.evidenceReader()];
    const sessionIds = [...new Set(events.map((event) => event.session_id))].sort();
    const legacyReader: EvidenceReaderPort = {
      listSessions: async () => sessionIds,
      readCommitted: async (sessionId) => ({
        events: events.filter((event) => event.session_id === sessionId),
        conditions: [],
      }),
    };
    return await readStoreEvents(legacyReader);
  }
  // Select on every operation so active-store choice and Postgres catch-up
  // remain per-read properties, rather than being captured at construction.
  return await readStoreEvents(await selectStoreReader());
}

// --- getRun: the plain read model over a recorded run ----------------------

export async function getRun(
  ctx: RunsContext,
  runId: string,
): Promise<RunView | { kind: 'absent'; runId: string }> {
  const events = (await ctx.readEvidenceEvents()).filter((ev) =>
    ev.run_id === runId || ev.correlation?.run_id === runId);
  if (events.length === 0) return { kind: 'absent', runId };
  const byTask = new Map<string, {
    taskId: string | null; runId: string | null; sessionId: string | null;
    lastKind: string; lastRecordedAt: string;
  }>();
  for (const ev of events) {
    const tid = typeof ev.task_id === 'string' ? ev.task_id
      : typeof ev.correlation?.task_id === 'string' ? ev.correlation.task_id : null;
    byTask.set(tid ?? '<run>', {
      taskId: tid,
      runId: typeof ev.run_id === 'string' ? ev.run_id
        : typeof ev.correlation?.run_id === 'string' ? ev.correlation.run_id : null,
      sessionId: typeof ev.session_id === 'string' ? ev.session_id : null,
      lastKind: ev.event_type,
      lastRecordedAt: ev.recorded_at,
    });
  }
  const timestamps = events.map((ev) => ev.recorded_at).sort();
  return {
    runId,
    tasks: [...byTask.values()],
    eventCount: events.length,
    firstRecordedAt: timestamps[0] ?? null,
    lastRecordedAt: timestamps[timestamps.length - 1] ?? null,
  };
}

export async function queryRuns(ctx: RunsContext, req: QueryRunsRequest): Promise<QueryRunsOutcome> {
  const pageSize = Math.min(100, Math.max(1, Math.floor(req.pageSize ?? 50)));
  const start = req.cursor === undefined ? 0 : Number.parseInt(
    Buffer.from(req.cursor, 'base64url').toString('utf8'), 10);
  const offset = Number.isInteger(start) && start >= 0 ? start : 0;
  const events = (await ctx.readEvidenceEvents())
    .filter((event) => req.productId === undefined || event.product_id === req.productId)
    .filter((event) => req.runId === undefined && event.run_id !== undefined || event.run_id === req.runId || event.correlation?.run_id === req.runId);
  const runIds = new Set<string>();
  for (const event of events) {
    const id = event.run_id ?? event.correlation?.run_id;
    if (id !== undefined && id !== null) runIds.add(id);
  }
  const runs = [...runIds].map((runId) => runViewFromEvents(runId, events))
    .sort((a, b) => (a.firstRecordedAt ?? '').localeCompare(b.firstRecordedAt ?? '') || a.runId.localeCompare(b.runId));
  const page = runs.slice(offset, offset + pageSize);
  return { kind: 'completed', runs: page, nextCursor: offset + page.length < runs.length
    ? Buffer.from(String(offset + page.length)).toString('base64url') : null };
}

export function runViewFromEvents(runId: string, events: readonly StoredEvent[]): RunView {
  const matching = events.filter((event) => event.run_id === runId || event.correlation?.run_id === runId);
  const byTask = new Map<string, RunView['tasks'][number]>();
  for (const event of matching) {
    const taskId = event.task_id ?? event.correlation?.task_id ?? null;
    byTask.set(taskId ?? '<run>', { taskId, runId: event.run_id ?? event.correlation?.run_id ?? null,
      sessionId: event.session_id, lastKind: event.event_type, lastRecordedAt: event.recorded_at });
  }
  const timestamps = matching.map((event) => event.recorded_at).sort();
  return { runId, tasks: [...byTask.values()], eventCount: matching.length,
    firstRecordedAt: timestamps[0] ?? null, lastRecordedAt: timestamps[timestamps.length - 1] ?? null };
}

// --- cancelRun: run+pane recovery (the historical `wave --recover`) --------

// --- US014-T37 (IA-006): run+pane recovery target scan -----------------------

interface RecoveryPane {
  task_id: string;
  tab_id: string;
  pane_id: string;
  origin_session: string;
  child_session: string | null;
  created_at: string;
  evidence_event_ids: string[];
}

const MAX_RECOVERY_EVIDENCE_EVENT_IDS = 8;

function recoveryTargets(events: readonly StoredEvent[], runId: string, taskId?: string): {
  targets: RecoveryPane[];
  recordTasks: Set<string>;
} {
  const recordTasks = new Set<string>();
  const panes = new Map<string, RecoveryPane>();
  const reclaimed = new Set<string>();
  for (const ev of events) {
    if (ev.run_id !== runId && ev.correlation?.run_id !== runId) continue;
    const payload = ev.payload as Record<string, unknown> | null;
    const rec = payload?.['record'] as TaskRecord | undefined;
    if (rec && typeof rec.task_id === 'string') recordTasks.add(rec.task_id);
    const top = typeof ev.task_id === 'string' ? ev.task_id : ev.correlation?.task_id;
    if (typeof top !== 'string') continue;
    if (taskId !== undefined && top !== taskId) continue;
    if (ev.event_type === 'pane_lifecycle' && payload?.['transition'] === 'pane_reclaimed' &&
        typeof payload?.['tab_id'] === 'string') {
      reclaimed.add(payload['tab_id'] as string);
      continue;
    }
    const tab = payload?.['tab_id'];
    const pane = payload?.['pane_id'];
    if (typeof tab !== 'string' || tab.length === 0 || typeof pane !== 'string' || pane.length === 0) continue;
    const previous = panes.get(top);
    panes.set(top, {
      task_id: top,
      tab_id: tab,
      pane_id: pane,
      origin_session: ev.session_id,
      child_session: typeof ev.correlation?.child_session_id === 'string' ? ev.correlation.child_session_id : previous?.child_session ?? null,
      created_at: previous?.created_at ?? ev.recorded_at,
      evidence_event_ids: [...(previous?.evidence_event_ids ?? []), ev.event_id].slice(-MAX_RECOVERY_EVIDENCE_EVENT_IDS),
    });
  }
  return {
    targets: [...panes.values()].filter((p) => !reclaimed.has(p.tab_id) && !recordTasks.has(p.task_id)),
    recordTasks,
  };
}

export async function cancelRun(ctx: RunsContext, runId: string, opts: CancelOptions): Promise<CancelOutcome> {
  if (typeof runId !== 'string' || !runId) {
    return { kind: 'invalid', reason: 'run id is required' };
  }
  const taskId = opts.taskId;
  const protectedTabs = [...(opts.protectedTabs ?? [])];
  const now = ctx.now;
  const events = await ctx.readEvidenceEvents();
  const { targets, recordTasks } = recoveryTargets(events, runId, taskId);
  if (taskId !== undefined && recordTasks.has(taskId)) {
    return {
      kind: 'failed', reason: 'task_has_record',
      detail: `task ${taskId} has a record snapshot; use harness lifecycle stop / harness lifecycle close (nothing to recover)`,
    };
  }
  if (targets.length === 0) {
    return {
      kind: 'failed', reason: 'no_targets',
      detail: `no unreclaimed pane without a record snapshot found for run ${runId}`,
    };
  }
  const recoverySession = `recovery-${runId}`;
  const ledger = new RunLedger();
  const recorder = await ledger.open(
    recoverySession,
    () => now().toISOString(),
    {
      agent_id: 'harness-cli', host_id: 'localhost', run_id: runId,
      correlation: {
        parent_session_id: targets[0]!.origin_session,
        child_session_id: recoverySession,
        run_id: runId,
      },
    },
  );
  const recovered: string[] = [];
  const failedClose: Array<{ readonly taskId: string; readonly error: string }> = [];
  // stopAgent takes an agentId (pane id); recoveryTargets only ever admits
  // a target with a non-empty pane_id (see its own filter above), so this
  // is always resolvable without a runtimeRef->agentId lookup. protectedTabs
  // is per-call here (opts.protectedTabs), so it is enforced here rather
  // than baked into the (construction-time, shared) launch gateway
  // instance, per.
  const cancelGateway: Pick<RuntimeGateway, 'stopAgent'> = {
    stopAgent: async (agentId) => {
      const agent = (await ctx.launchGateway().listAgents()).find((entry) => entry.agentId === agentId);
      if (agent?.runtimeRef !== undefined && protectedTabs.includes(agent.runtimeRef)) {
        throw new Error(`stopAgent: REFUSED — agent '${agentId}' is protected`);
      }
      await ctx.launchGateway().stopAgent(agentId);
    },
  };
  try {
    for (const target of targets) {
      try {
        await cancelGateway.stopAgent(target.pane_id);
      } catch (e) {
        failedClose.push({
          taskId: target.task_id,
          error: e instanceof Error ? e.message : String(e),
        });
        continue;
      }
      // Reconstruct the record from persisted pane EVIDENCE. Fields the
      // evidence never carried stay explicitly 'unknown'/empty — never
      // invented, never defaulted from task identity or labels. The terminal
      // state comes from the real state machine (admitted -> failed), never a
      // fabricated state string.
      const childSession = target.child_session ?? `sess-${target.task_id.toLowerCase()}`;
      let record = makeTaskRecord({
        task_id: target.task_id,
        run_id: runId,
        session_id: childSession,
        agent_id: 'scheduler',
        parent_session_id: target.origin_session,
        provider: 'unknown', model: 'unknown', thinking: 'unknown',
        tab_id: target.tab_id,
        pane_id: target.pane_id,
        created_at: target.created_at,
      });
      const terminated = transition(record, 'failed', { at: now().toISOString() });
      if (terminated.ok) record = terminated.record;
      await recorder.childKilled(target.task_id, {
        record: { ...record },
        reason: 'recovery_cleanup',
        semantics: 'run+pane recovery: no task record snapshot was persisted; pane reached by run_id + pane evidence',
        evidence: {
          run_id: runId,
          tab_id: target.tab_id,
          pane_id: target.pane_id,
          pane_event_ids: target.evidence_event_ids,
        },
      }, { run_id: runId, child_session_id: childSession, task_id: target.task_id });
      // killed is a terminal outcome too (design decision 2026-09-25, projector.ts:169
      // — child_killed projects state `killed`). See execution-truth-link.ts's header for why
      // taskmgr records it as `failed`/EXEC_KILLED: the taskmgr status vocabulary has no
      // `killed` edge.
      try {
        const link = ctx.deps.taskmgrTruthLink
          ?? ((input: TaskmgrTruthLinkInput): Promise<TaskmgrTruthLinkResult> =>
            syncTaskmgrExecutionTruth(new Db().kyselyDb, input));
        await link({ taskId: target.task_id, runId, actor: 'scheduler', outcome: { kind: 'killed' } });
      } catch (e) {
        await recorder.integrityCondition({
          scope: 'taskmgr_truth_link_error', task_id: target.task_id,
          detail: e instanceof Error ? e.message : String(e),
        });
      }
      recovered.push(target.task_id);
    }
  } finally {
    await ledger.close();
  }
  return { kind: 'completed', runId, recovered, failedClose };
}
