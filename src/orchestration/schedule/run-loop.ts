import type { Recorder } from '../core/recorder.ts';
import type { Plan, TaskNode, ReasonCode } from './types.ts';

type Live = { bootedAt: number; admission?: unknown; record: { state: string } };
type SourceResult = { message: unknown | null } | null;
type TickResult = {
  plan: Plan;
  launchedThisTick: readonly string[];
  toLaunch: readonly string[];
  failedLaunches: readonly string[];
  recordedPlan: unknown;
};
type Census = {
  count: number;
  unbacked_count: number;
  stale_count: number;
};

export interface RunLoopDependencies {
  nodes: readonly TaskNode[];
  running: Map<string, Live>;
  completed: string[];
  failed: string[];
  unverified: string[];
  recorder: Recorder;
  /**
   * The scheduler run's own correlation run_id (== the owning Recorder's
   * session_id at every admission call site in this codebase — the shard
   * belongs to the run). Used to pick, out of every `pane_assigned` event in
   * the shard, only the one(s) correlated to THIS scheduler run, never a
   * child's. A child's pane_assigned is always correlated under a distinct
   * run_id (`sched-<task_id>`), so an exact match here is never satisfied by
   * a child's claim.
   */
  schedulerRunId: string;
  storeWriteFailures: { count: number };
  capResolution: { requested: number | null; effective: number; source: 'explicit' | 'default' | 'legacy' };
  plans: number;
  launches: number;
  getLaunches?: () => number;
  lockDeferrals: Array<{ id: string; code: ReasonCode; detail: string }>;
  admissionTimeoutMs: number;
  clock: () => number;
  tick: () => Promise<TickResult>;
  observeNext: () => Promise<SourceResult>;
  relayClosed: () => boolean;
  allSourcesClosed: () => boolean;
  routeMessage: (message: unknown) => Promise<void>;
  routeEof: () => Promise<void>;
  failTask: (id: string, live: Live, options: {
    code: string;
    detail: string;
    failureClass: string;
  }) => Promise<void>;
  readDeadlockCensus: () => Promise<Census | null>;
}

export interface RunLoopResult {
  completed: readonly string[];
  failed: readonly string[];
  unverified: readonly string[];
  outcome: 'all_terminal' | 'deadlocked';
  plans: number;
  launches: number;
  store_write_failures: number;
}

/** The scheduler's timing loop: tick, wait, classify EOF, and terminate. */
export async function runLoop(d: RunLoopDependencies): Promise<RunLoopResult> {
  let plans = d.plans;
  const terminalOutcome = (outcome: 'all_terminal' | 'deadlocked'): RunLoopResult => ({
    completed: d.completed,
    failed: d.failed,
    unverified: d.unverified,
    outcome,
    plans,
    launches: d.getLaunches?.() ?? d.launches,
    store_write_failures: d.storeWriteFailures.count,
  });

  // The scheduler run's own pane claim is persisted in the recorder shard by
  // the admission path. Resolve only that recorded claim; never derive a pane
  // id from a task, tab, or runtime position.
  //
  // GATING RULE (design decision D1(b), revising the a889f902 "always report
  // unresolved" default): `scheduler_end_pane_unresolved` fires ONLY when the
  // scheduler SHOULD be resolvable — i.e. its shard holds "scheduler-own
  // evidence" that can't be uniquely resolved into one pane. A scheduler run
  // with NO scheduler-own evidence at all was simply never admitted to a
  // pane (true of every real `harness planning wave`/`harness lifecycle spawn` invocation today —
  // see D2 investigation: `orchestrator-admission.ts` and the wave/run
  // schedulers open independent shards under independent run ids, so a
  // scheduler's own shard normally carries only its children's evidence).
  // That is NORMAL, not a gap, so it records no integrity_condition:
  //   - 0 scheduler-own pane_lifecycle events -> run_end omits pane_id, no warning.
  //   - exactly 1 scheduler-own pane_assigned -> run_end names it (D2(b)).
  //   - scheduler-own evidence present but the pane_assigned count isn't 1
  //     (0 assigned — e.g. only a tab_created/pane_reclaimed — or >1 =
  //     ambiguity) -> the real-problem case: warning (integrity_condition)
  //     AND an unnamed run_end.
  //
  // CORRELATION KEY: "scheduler-own evidence" = any `pane_lifecycle` event
  // with `event.correlation.run_id === d.schedulerRunId` (the D2 filter,
  // reused unchanged). A child's pane_assigned
  // (src/orchestration/dispatch/attempt/launch.ts, via `createRecordedTab`) is
  // ALWAYS correlated under `run_id: sched-<task_id>`
  // (src/orchestration/dispatch/attempt/launch.ts ~line 94) — never the
  // scheduler's own run_id — so it is never scheduler-own evidence. The only
  // production writer of a genuinely scheduler-own-correlated pane_lifecycle
  // event today is `src/gateway/admission/orchestrator-admission.ts`
  // (~lines 220-226: `correlation: { run_id: runId, task_id: req.taskId }`,
  // `role: 'orchestrator'`, using its OWN runId) — no other admission path
  // in this codebase records a second event type for the scheduler's own
  // claim. Top-level `event.run_id` is NOT used: the Recorder stamps it from
  // the recorder's own `opts.run_id` whenever a call site omits it, so EVERY
  // pane_lifecycle event recorded through this scheduler's recorder
  // (including children's) carries the scheduler's run_id at the top level —
  // only `correlation.run_id` is deliberately overridden per child and
  // therefore discriminates.
  const schedulerPaneResolution = async (): Promise<{ paneId: string | null; warn: boolean }> => {
    const readCommitted = (d.recorder as Recorder & { readCommitted?: () => readonly { event_type: string; payload?: unknown; correlation?: unknown }[] }).readCommitted;
    if (typeof readCommitted !== 'function') return { paneId: null, warn: false };
    const ownEvents = (await readCommitted.call(d.recorder))
      .filter((event) => event.event_type === 'pane_lifecycle')
      .filter((event) => {
        const correlation = event.correlation;
        const corrRunId = correlation !== null && typeof correlation === 'object' && !Array.isArray(correlation)
          ? (correlation as Record<string, unknown>).run_id
          : undefined;
        return typeof corrRunId === 'string' && corrRunId === d.schedulerRunId;
      });
    if (ownEvents.length === 0) return { paneId: null, warn: false };
    const assigned = ownEvents
      .map((event) => event.payload)
      .filter((payload): payload is Record<string, unknown> =>
        payload !== null && typeof payload === 'object' && !Array.isArray(payload))
      .filter((payload) => payload.transition === 'pane_assigned' && typeof payload.pane_id === 'string' && payload.pane_id.length > 0);
    // Exactly one scheduler-correlated claim is required to be "uniquely
    // resolvable": zero assigned (own evidence exists but
    // never a pane_assigned) or more than one (ambiguity) are both the
    // real-problem case — warn and fall back to the honest unresolved
    // condition rather than guessing via `.at(-1)`.
    return assigned.length === 1
      ? { paneId: assigned[0]!.pane_id as string, warn: false }
      : { paneId: null, warn: true };
  };

  const recordSchedulerEnd = async (payload: Record<string, unknown>): Promise<void> => {
    const { paneId, warn } = await schedulerPaneResolution();
    if (warn) {
      const record = (d.recorder as Recorder & { record?: (input: Record<string, unknown>) => unknown }).record;
      if (typeof record === 'function') {
        await record.call(d.recorder, { event_type: 'integrity_condition', payload: {
          condition: 'scheduler_end_pane_unresolved', classification: 'OUT_OF_BAND',
          detail: 'scheduler run has scheduler-own pane evidence that is not uniquely resolvable; run_end omits pane_id rather than inventing one',
        } });
      }
    }
    await d.recorder.runEnd({ ...payload, ...(paneId === null ? {} : { pane_id: paneId }) });
  };

  while (true) {
    d.lockDeferrals.length = 0;
    const tick = await d.tick();
    plans += 1;
    const { launchedThisTick, toLaunch, failedLaunches } = tick;
    const terminal = [...d.completed, ...d.failed];
    const incomplete = d.nodes.filter((n) => !terminal.includes(n.task_id));

    if (d.running.size === 0) {
      if (incomplete.length === 0) {
        await recordSchedulerEnd({
          outcome: 'all_terminal', completed: [...d.completed].sort(), failed: [...d.failed].sort(),
          unverified: [...d.unverified].sort(), store_write_failures: d.storeWriteFailures.count,
        });
        return terminalOutcome('all_terminal');
      }
      const gateBlockedNoProgress = launchedThisTick.length === 0
        && failedLaunches.length === 0 && d.lockDeferrals.length > 0;
      if (toLaunch.length === 0 || gateBlockedNoProgress) {
        const deadlockCensus = await d.readDeadlockCensus();
        await recordSchedulerEnd({
          outcome: 'deadlocked', blocked: incomplete.map((n) => n.task_id).sort(),
          unverified: [...d.unverified].sort(), store_write_failures: d.storeWriteFailures.count,
          concurrency: {
            requested: d.capResolution.requested, effective: d.capResolution.effective,
            source: d.capResolution.source,
            ...(deadlockCensus === null ? { runtime_unreadable: true } : {
              occupied: d.lockDeferrals.length > 0 ? deadlockCensus.count : 0,
              free: 0,
              occupancy: {
                backed: deadlockCensus.count - deadlockCensus.unbacked_count,
                stale: deadlockCensus.stale_count, unbacked: deadlockCensus.unbacked_count,
              },
            }),
          },
        });
        return terminalOutcome('deadlocked');
      }
    }

    const observed = await d.observeNext();
    if (observed?.message !== null && observed?.message !== undefined) {
      // N7-S5-IDEMPOTENCY path 3: isolate consumer throws from the dispatch
      // loop. A pane-telemetry hiccup or a malformed-message handler that
      // throws must not kill the scheduler. The error is recorded as a named
      // integrity condition and the loop continues (M17).
      try {
        await d.routeMessage(observed.message);
      } catch (e) {
        await d.recorder.integrityCondition({
          scope: 'dispatch_loop_consumer_error',
          detail: e instanceof Error ? e.message : String(e),
        });
      }
    } else if (d.relayClosed() && d.allSourcesClosed()) {
      await d.routeEof();
    } else {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    for (const [id, live] of [...d.running]) {
      if (live.admission === undefined && d.clock() - live.bootedAt >= d.admissionTimeoutMs) {
        await d.failTask(id, live, {
          code: 'LAUNCH_FAILED',
          detail: `admission deadline exceeded: no protocol message within ${d.admissionTimeoutMs}ms (bounds the admission step; measured boot floor 9.0-11.0s)`,
          failureClass: 'timeout',
        });
      }
    }
  }
}
