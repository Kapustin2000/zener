// Runtime adapter for the event-driven capacity loop.
// Runtime details stay here; capacity-loop only sees its injected shapes.
//
// S19-LIFECYCLE-REMEDIATION R1.3/R2.4 (frozen design):
//   - R1.3 failure sink: the bridge owns named, deduped, NON-FATAL evidence
//     for what its own stages saw — `capacity_pane_close_failed` (close) and
//     `capacity_release_refused` (release, refusal code verbatim) as ordinary
//     integrity_condition events through the Recorder it already holds. Same
//     discipline as safeRecordPaneTransition: validation-before-append,//     swallow-and-count on recorder failure — telemetry never aborts a pass.
//     Zero new events on any success path (JSONL stays the sole authority;
//     no dual writer).
//   - R2.4 structural skip: a terminal pane with no run id has no run claim
//     to release — the default releaseClaim returns instead of throwing.
import { closeRecordedTab } from '#src/runtime/telemetry/pane-events.ts';
import { HerdrRuntimeGateway } from '#src/runtime/herdr/herdr-gateway.ts';
import type { ReleaseOutcome } from '#src/gateway/composition/types.ts';
import { releaseOccupancyClaimProduction } from '#src/gateway/composition/production.ts';
import { createCapacityLoop } from './capacity-loop.ts';
import type { RuntimeBridgeOptions, CapacityPassFailure, PaneObservation } from './types.ts';
// types-split C1 shims: the bridge's options contract MOVED to
// ./types.ts (shim inventory there); this re-export keeps importers outside
// src/orchestration/control/capacity/ unchanged.
export type { RuntimeBridgeOptions } from './types.ts';

/** Bounded one-line detail for condition payloads (same discipline as loop.ts). */
const CONDITION_DETAIL_MAX = 512;
const boundedOneLine = (raw: string, max: number): string => {
  const oneLine = raw.replace(/[\r\n]+/g, ' ').trim();
  return oneLine.length <= max ? oneLine : oneLine.slice(0, max);
};

/** Tag a thrown error with a refusal code so the loop's capture can carry it. */
function withCode(error: Error, code: string): Error {
  (error as { code?: string }).code = code;
  return error;
}

function stringField(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (value !== undefined && value !== null) return typeof value === 'string' ? value : undefined;
  }
  return undefined;
}

function numberField(record: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

function terminalField(record: Record<string, unknown>): PaneObservation['terminal'] {
  const value = record.terminal;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const terminal = value as Record<string, unknown>;
  const outcome = terminal.outcome;
  if (outcome !== 'COMPLETE' && outcome !== 'FAILED') return undefined;
  return {
    outcome,
    ...(typeof terminal.reason === 'string' ? { reason: terminal.reason } : {}),
    ...(typeof terminal.provenance === 'string' ? { provenance: terminal.provenance } : {}),
  };
}

export function observationFromPane(info: unknown): PaneObservation {
  const record = info as Record<string, unknown>;
  const paneId = stringField(record, 'pane_id', 'id', 'agentId');
  if (paneId === undefined || paneId.length === 0) throw new Error('runtime pane has no usable id');
  const tabId = stringField(record, 'tab_id');
  const taskId = stringField(record, 'task_id');
  const runId = stringField(record, 'run_id');
  const terminal = terminalField(record);
  const observedAt = numberField(record, 'observed_at');
  const lastActivityAt = numberField(record, 'last_activity_at');
  return {
    paneId,
    ...(tabId === undefined ? {} : { tabId }),
    ...(taskId === undefined ? {} : { taskId }),
    ...(runId === undefined ? {} : { runId }),
    state: stringField(record, 'state', 'agent_status', 'status') ?? 'unknown',
    ...(terminal === undefined ? {} : { terminal }),
    ...(observedAt === undefined ? {} : { observedAt }),
    ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
  };
}

export function createRuntimeBridge(options: RuntimeBridgeOptions) {
  const runtime = options.runtime ?? new HerdrRuntimeGateway({ executor: options.executor });
  const list: () => Promise<unknown[]> = options.listPanes ?? (async () =>
    (await runtime.listAgents()).map((agent) => ({
      id: agent.agentId,
      tab_id: agent.runtimeRef,
      agent_status: agent.status,
      task_id: agent.taskId,
      run_id: agent.runId,
      terminal: agent.terminal,
      observed_at: agent.observedAt,
      last_activity_at: agent.lastActivityAt,
      command: agent.command,
    })));

  // R1.3: the failure sink. Deduped in-memory per (taskId|paneId, stage, code)
  // so repeated passes over a stuck pane do not spam the shard. Only the two
  // named conditions are recorded; other stages stay in the pass result.
  const emittedConditions = new Set<string>();
  let suppressedConditionCount = 0;
  async function reportCapacityFailure(failure: CapacityPassFailure): Promise<void> {
    if (failure.stage !== 'close' && failure.stage !== 'release') return;
    const recorder = options.recorder;
    if (recorder === undefined) return;
    const dedupKey = `${failure.taskId ?? failure.paneId ?? ''}|${failure.stage}|${failure.code ?? ''}`;
    if (emittedConditions.has(dedupKey)) return;
    try {
      await recorder.record({
        event_type: 'integrity_condition',
        ...(failure.taskId === undefined ? {} : { task_id: failure.taskId }),
        ...(failure.runId === undefined ? {} : { run_id: failure.runId }),
        correlation: {
          ...(failure.runId === undefined ? {} : { run_id: failure.runId }),
          ...(failure.taskId === undefined ? {} : { task_id: failure.taskId }),
        },
        payload: {
          condition: failure.stage === 'close' ? 'capacity_pane_close_failed' : 'capacity_release_refused',
          stage: failure.stage,
          pane_id: failure.paneId,
          ...(failure.taskId === undefined ? {} : { task_id: failure.taskId }),
          ...(failure.runId === undefined ? {} : { run_id: failure.runId }),
          ...(failure.code === undefined ? {} : { code: failure.code }),
          detail: boundedOneLine(failure.message, CONDITION_DETAIL_MAX),
        },
      });
      // Mark only after a successful append: a transient recorder failure is
      // retried on the next pass instead of being silenced forever.
      emittedConditions.add(dedupKey);
    } catch {
      suppressedConditionCount++; // telemetry failure never aborts the pass
    }
  }

  const observe = async (): Promise<readonly PaneObservation[]> => (await list()).map(observationFromPane);
  const closePane = options.closePane ?? (async (pane: PaneObservation): Promise<void> => {
    try {
      if (options.recorder === undefined) throw new Error('runtime bridge close requires recorder');
      if (pane.tabId === undefined) throw new Error(`runtime bridge close requires tab id for pane ${pane.paneId}`);
      // `runtime` (above) already wraps `options.executor` when no runtime
      // was injected, so this always goes through the port — no separate
      // `{ executor }` branch needed (closeRecordedTab's legacy executor
      // seam was removed; see runtime/telemetry/pane-events.ts).
      await closeRecordedTab(options.recorder, {
        task_id: pane.taskId ?? pane.paneId,
        ...(pane.runId === undefined ? {} : { run_id: pane.runId }),
      }, pane.tabId, options.protectedTabIds ?? [], { runtime });
    } catch (e) {
      // R1.3: rethrow; the loop captures the stage and emits the condition
      // exactly once through its failure sink.
      throw e;
    }
  });
  const releaseClaim = options.releaseClaim ?? (async (pane: PaneObservation): Promise<void> => {
    // R2.4 structural skip, not an error: a terminal pane with no run id has
    // no run claim to release — a no-claim pane is not an anomaly.
    if (pane.runId === undefined) return;
    const outcome: ReleaseOutcome = await releaseOccupancyClaimProduction({ listPanes: list }, pane.runId);
    if (outcome.kind !== 'completed') {
      const error = withCode(new Error(outcome.message), outcome.code);
      throw error;
    }
  });
  const loop = createCapacityLoop({
    ...(options.capacity ?? {}),
    queue: options.queue,
    observe,
    closePane,
    releaseClaim,
    dispatch: options.dispatch,
    // The bridge sink is THE failure path for loop-captured stages; it wins
    // over any capacity.onFailure so evidence wiring cannot be dropped.
    onFailure: async (failure) => { await reportCapacityFailure(failure); },
  });
  return {
    ...loop,
    /** Count of condition emissions swallowed because the recorder failed. */
    get suppressedConditions(): number { return suppressedConditionCount; },
  };
}
