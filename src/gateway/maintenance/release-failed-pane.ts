import { Recorder } from '#src/orchestration/core/recorder.ts';
import { HerdrRuntimeGateway } from '#src/runtime/herdr/herdr-gateway.ts';
import { eventRunId, readRawEvents, listLivePanes, type RawStoreEvent } from './maintenance.ts';
import type { MaintenanceDeps, ReleaseFailedPaneResult } from './types.ts';
export type { ReleaseFailedPaneResult } from './types.ts';
type Dependencies = MaintenanceDeps & { closePane?: (paneId: string) => Promise<void> };
type RecordPayload = Record<string, unknown>;
const recordOf = (event: RawStoreEvent): RecordPayload | null => {
  const record = event.payload['record'];
  return record !== null && typeof record === 'object' ? record as RecordPayload : null;
};

export async function releaseFailedPane(deps: Dependencies, runId: string, paneId: string, orchestratorRunId: string, decisionId: string): Promise<ReleaseFailedPaneResult> {
  const events = await readRawEvents();
  const matching = events.filter((event) => eventRunId(event) === runId);
  if (!matching.length) return { kind: 'refused', reason: 'unknown_run' };
  if (matching.some((event) => event.event_type === 'run_start' && event.payload['role'] === 'orchestrator')) return { kind: 'refused', reason: 'foreign_run' };
  const assignments = events.filter((event) => event.event_type === 'pane_lifecycle' && event.payload['transition'] === 'pane_assigned' && event.payload['pane_id'] === paneId);
  const assignment = assignments.find((event) => eventRunId(event) === runId);
  if (!assignment) return { kind: 'refused', reason: 'wrong_pane' };
  if (!orchestratorRunId || !decisionId) return { kind: 'refused', reason: 'missing_authority' };
  const admission = matching.map(recordOf).find((record) => typeof record?.['parent_session_id'] === 'string');
  if (admission?.['parent_session_id'] !== orchestratorRunId) return { kind: 'refused', reason: 'wrong_owner' };
  if (assignments.some((event) => eventRunId(event) === orchestratorRunId)) return { kind: 'refused', reason: 'caller_pane' };

  const records = matching.map((event) => ({ event, record: recordOf(event) })).filter((pair): pair is { event: RawStoreEvent; record: RecordPayload } => pair.record !== null);
  const latest = records.at(-1);
  if (records.some(({ record }) => record['state'] === 'verified')) return { kind: 'refused', reason: 'verified_run' };
  const taskFailed = latest?.record['state'] === 'failed';
  const verifyFailed = latest?.record['state'] === 'completed' && matching.some((event) => event.event_type === 'child_failed' && event.payload['stage'] === 'verify' && event.payload['test_ok'] === false && recordOf(event)?.['state'] === 'completed');
  const leafBlocked = matching.some((event) => event.event_type === 'child_failed' && event.payload['stage'] === 'report' && event.payload['reason'] === 'leaf_blocked' && recordOf(event)?.['state'] === 'failed');
  if (!taskFailed && !verifyFailed && !leafBlocked) return { kind: 'refused', reason: 'active_run' };

  const priorRelease = matching.some((event) => event.event_type === 'pane_lifecycle' && event.payload['transition'] === 'pane_reclaimed' && event.payload['pane_id'] === paneId);
  if (priorRelease) return { kind: 'already_released', runId, paneId };
  for (const otherAssignment of assignments) {
    const otherRunId = eventRunId(otherAssignment);
    if (!otherRunId || otherRunId === runId) continue;
    const otherEvents = events.filter((event) => eventRunId(event) === otherRunId);
    const otherRecords = otherEvents.map(recordOf).filter((record): record is RecordPayload => record !== null);
    const otherState = otherRecords.at(-1)?.['state'];
    const released = otherEvents.some((event) => event.event_type === 'pane_lifecycle' && event.payload['transition'] === 'pane_reclaimed' && event.payload['pane_id'] === paneId);
    if (!released && !['failed', 'completed', 'verified', 'pane_reclaimable'].includes(String(otherState))) return { kind: 'refused', reason: 'pane_in_use' };
  }

  let panes: Awaited<ReturnType<typeof listLivePanes>>;
  try { panes = await listLivePanes(deps); }
  catch { return { kind: 'refused', reason: 'runtime_listing_unavailable' }; }
  const present = panes.some((pane) => {
    const value = pane as unknown as Record<string, unknown>;
    return value['id'] === paneId || value['pane_id'] === paneId || value['agentId'] === paneId;
  });
  if (present) {
    try {
      if (deps.closePane) await deps.closePane(paneId);
      else if (deps.runtime) await deps.runtime.stopAgent(paneId);
      else await new HerdrRuntimeGateway({ ...(deps.executor ? { executor: deps.executor } : {}) }).stopAgent(paneId);
    } catch { return { kind: 'refused', reason: 'runtime_listing_unavailable' }; }
  }
  const now = deps.now ?? (() => new Date());
  const taskId = assignment.task_id;
  const recorder = await Recorder.open(assignment.session_id, { agent_id: 'harness-cli', host_id: 'localhost', run_id: runId,
    correlation: { run_id: runId, ...(typeof taskId === 'string' ? { task_id: taskId } : {}) }, now: () => now().toISOString() });
  try {
    await recorder.record({ event_type: 'pane_lifecycle', ...(typeof taskId === 'string' ? { task_id: taskId } : {}), run_id: runId,
      payload: { transition: 'pane_reclaimed', pane_id: paneId, reason: 'failed_run_release', decision_id: decisionId } });
  } finally { await recorder.close(); }
  return { kind: 'released', runId, paneId };
}
