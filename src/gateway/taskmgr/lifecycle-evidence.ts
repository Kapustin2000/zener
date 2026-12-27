// Lifecycle evidence for a task id: the SAME Store events `harness observe status --task-id` folds
// (readStoreEvents -> events whose task_id / correlation.task_id / payload.record.task_id is the
// task). A task run via `lifecycle spawn --launch-only` leaves NO agent_executions row and its
// taskmgr status can stay `proposed`; admission/claim, run (any state), leaf-report and completion
// events are the only trace. Planning's own events (state changes, amendments, decisions) are not
// lifecycle evidence.
import { readStoreEvents } from '#src/gateway/reads/queries.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';

const PLANNING_EVENT_TYPES: ReadonlySet<string> = new Set(['entity_state_changed', 'entity_amended', 'decision_recorded']);

export function lifecycleEvidenceFor(events: readonly StoredEvent[], taskId: string): StoredEvent[] {
  return events.filter((ev) => {
    if (PLANNING_EVENT_TYPES.has(ev.event_type)) return false;
    const record = (ev.payload as { record?: { task_id?: unknown } } | null)?.record;
    return ev.task_id === taskId || ev.correlation?.task_id === taskId || record?.task_id === taskId;
  });
}

export async function taskHasLifecycleEvidence(taskId: string): Promise<boolean> {
  return lifecycleEvidenceFor(await readStoreEvents(), taskId).length > 0;
}
