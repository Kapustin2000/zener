// Event-driven capacity refill. Runtime observations are evidence, never completion by silence.
import { ReadyQueue } from '../admission/ready-queue.ts';
import type { QueuedTask } from '../admission/types.ts';
import type {
  PaneClassification,
  PaneObservation,
  ReleasedPane,
  CapacityLoopOptions,
  CapacityFailureStage,
  CapacityPassFailure,
  CapacityRunResult,
} from './types.ts';
import { DEFAULT_LEAF_PROVIDER } from '#src/orchestration/dispatch/routing/policy.ts';

/** The GLM provider id (`zai-coding-cn`) does not contain "glm". */
const isGlmLane = (task: QueuedTask): boolean =>
  task.provider === DEFAULT_LEAF_PROVIDER || (task.provider ?? '').toLowerCase().includes('glm');
// types-split C1 shims: the loop's contract types MOVED to
// ./types.ts (shim inventory there); this re-export keeps importers outside
// src/orchestration/control/capacity/ unchanged.
export type {
  PaneClassification,
  TerminalEvidence,
  PaneObservation,
  ReleasedPane,
  CapacityLoopOptions,
  CapacityFailureStage,
  CapacityPassFailure,
  CapacityRunResult,
} from './types.ts';

export function classifyPane(pane: PaneObservation, now = Date.now(), staleAfterMs = 60_000): PaneClassification {
  if (pane.terminal?.outcome === 'COMPLETE') return 'COMPLETE';
  if (pane.terminal?.outcome === 'FAILED') return 'FAILED';
  const last = pane.lastActivityAt ?? pane.observedAt;
  if (last !== undefined && now - last >= staleAfterMs) return 'STALE';
  return 'IDLE';
}

export function createCapacityLoop(options: CapacityLoopOptions) {
  const now = options.now ?? (() => Date.now());
  const totalCap = options.totalCap ?? 10;
  const glmCap = options.glmCap ?? 7;
  let running = false;
  let pending = false;
  let active = new Set<string>();
  let lastResult: CapacityRunResult = { classifications: [], released: [], dispatched: [], failures: [] };

  async function process(): Promise<CapacityRunResult> {
    if (running) { pending = true; return lastResult; }
    running = true;
    const passFailures: CapacityPassFailure[] = [];
    // Capture one fault for this pass: pass-local list (the pass result) plus
    // lastResult (visible even when a pass aborts mid-flight, e.g. a coalesced
    // pass whose observe() threw), plus the failure sink (R1.2/R1.3).
    async function capture(failure: CapacityPassFailure): Promise<void> {
      passFailures.push(failure);
      lastResult = { ...lastResult, failures: [...lastResult.failures, failure] };
      try { await options.onFailure?.(failure); } catch { /* a sink failure never aborts the pass */ }
    }
    async function captureError(stage: CapacityFailureStage, ids: { paneId?: string; taskId?: string; runId?: string }, error: unknown): Promise<void> {
      const code = (error as { code?: unknown } | null | undefined)?.code;
      await capture({
        stage,
        ...(ids.paneId === undefined ? {} : { paneId: ids.paneId }),
        ...(ids.taskId === undefined ? {} : { taskId: ids.taskId }),
        ...(ids.runId === undefined ? {} : { runId: ids.runId }),
        ...(typeof code === 'string' && code.length > 0 ? { code } : {}),
        message: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      const observations = await options.observe();
      // Reconstruct occupancy from the queue as well as local dispatch history;
      // a loop may be created after another controller already admitted work.
      for (const task of options.queue.all()) {
        if (task.state === 'IN_PROGRESS') active.add(task.taskId);
      }
      const classifications = observations.map((pane) => ({ pane, classification: classifyPane(pane, now(), options.staleAfterMs ?? 60_000) }));
      const released: ReleasedPane[] = [];
      for (const item of classifications) {
        if (item.classification !== 'COMPLETE' && item.classification !== 'FAILED') continue;
        const evidence = item.pane.terminal;
        if (!evidence) continue; // defensive: classification cannot manufacture evidence
        const result: ReleasedPane = { paneId: item.pane.paneId, ...(item.pane.runId === undefined ? {} : { runId: item.pane.runId }), ...(item.pane.taskId === undefined ? {} : { taskId: item.pane.taskId }), classification: item.classification, evidence };
        // R2 (close-then-derive): the queue transition follows CLOSE success —
        // the Store census (the sole occupancy authority) has already freed the
        // slot on pane_reclaimed evidence, so markDone/markFailed merely
        // re-derives control-plane state from the authority. The claim release
        // runs LAST and cannot undo the transition; a refusal there becomes a
        // named captured failure instead of a leaked queue slot (R1.1).
        try {
          await options.closePane(item.pane);
        } catch (e) {
          await captureError('close', { paneId: item.pane.paneId, taskId: item.pane.taskId, runId: item.pane.runId }, e);
          continue; // one poisoned pane must not block other tasks' release
        }
        released.push(result);
        try {
          if (item.pane.taskId !== undefined) {
            if (item.classification === 'COMPLETE') options.queue.markDone(item.pane.taskId);
            else options.queue.markFailed(item.pane.taskId);
            active.delete(item.pane.taskId);
          }
        } catch (e) {
          await captureError('mark', { paneId: item.pane.paneId, taskId: item.pane.taskId, runId: item.pane.runId }, e);
        }
        // A terminal pane without a run claim has nothing to release. This is
        // a structural skip, including for injected release adapters.
        if (item.pane.runId !== undefined) {
          try {
            await options.releaseClaim(item.pane, result);
          } catch (e) {
            await captureError('release', { paneId: item.pane.paneId, taskId: item.pane.taskId, runId: item.pane.runId }, e);
          }
        }
      }
      const dispatched: string[] = [];
      const glmRunning = [...active].map((id) => options.queue.get(id)).filter((t): t is QueuedTask => t !== undefined && isGlmLane(t)).length;
      let glmCount = glmRunning;
      for (const task of options.queue.ready()) {
        if (active.size + dispatched.length >= totalCap) break;
        const isGlm = isGlmLane(task);
        if (isGlm && glmCount >= glmCap) continue;
        try {
          await options.dispatch(task);
          options.queue.markInProgress(task.taskId);
          active.add(task.taskId);
          dispatched.push(task.taskId);
          if (isGlm) glmCount++;
        } catch (e) {
          // Uniform per-stage isolation (R1.1): a dispatch failure is captured
          // and the pass moves on; the task stays READY for a later pass.
          await captureError('dispatch', { taskId: task.taskId }, e);
        }
      }
      lastResult = { classifications, released, dispatched, failures: [...passFailures] };
      return lastResult;
    } finally {
      running = false;
      if (pending) {
        pending = false;
        // R1.2: a coalesced pass must never become an unhandled rejection
        // (process-fatal under Node's default). Its fault is captured through
        // the same path as any other stage failure.
        // captureError never rejects: the sink is awaited inside its own try.
        void process().catch(async (e) => {
          await captureError('observe', {}, e);
        });
      }
    }
  }
  return {
    process,
    wake: process,
    signal: process,
    get lastResult(): CapacityRunResult { return lastResult; },
  };
}
