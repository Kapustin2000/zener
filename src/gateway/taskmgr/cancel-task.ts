// `harness planning task cancel` — forward-only, auditable retirement of a task that will never
// run (e.g. superseded). Event-first like transition-task.ts: ONE `entity_state_changed` event
// (to_status `cancelled`, detail.event = 'task_cancelled', detail.reason, event actor + the
// event's recorded_at as timestamp), then one synchronous projector catch-up. No new event type.
//
// Allowed ONLY while the task has never run: status proposed|ready|blocked AND no
// agent_executions row, no history of a `dispatched` transition AND no Store lifecycle events
// carrying the task id (lifecycle-evidence.ts). `cancelled` is terminal:
// it has no outgoing edge in transition-task.ts's EDGES, and `transition --to cancelled` is not
// an edge either, so this is the single door in (the reason is mandatory here).
import type { Kysely } from 'kysely';
import type { Database } from '#src/store/index.ts';
import { taskmgrSchema } from '#src/store/repositories/taskmgr/schema.ts';
import { getTaskById } from '#src/store/repositories/taskmgr/task.ts';
import { taskHasAgentExecution } from '#src/store/repositories/executions/list.ts';
import { listTaskStateEventsForEntity } from '#src/store/repositories/taskmgr/task-state-event.ts';
import { Recorder } from '#src/orchestration/core/recorder.ts';
import { catchUpProjectorFor } from './projector.ts';
import type { EntityStateChangedPayload } from '#src/store/guard/types.ts';
import { taskHasLifecycleEvidence } from './lifecycle-evidence.ts';
import { newTaskmgrEventId } from './ids.ts';
import type { TransitionResult } from './types.ts';

export const CANCELLABLE_TASK_STATUSES: readonly string[] = ['proposed', 'ready', 'blocked'];
const REASON_MAX = 2000;

function policyError(code: string): Error {
  return Object.assign(new Error(code), { policy: true });
}

export async function cancelTask(
  db: Kysely<Database>,
  a: { taskId: string; reason: string | undefined; actor: string },
): Promise<TransitionResult> {
  const schema = taskmgrSchema();
  const reason = (a.reason ?? '').trim();
  if (!reason) throw policyError('CANCEL_REASON_REQUIRED');
  if (reason.length > REASON_MAX) throw policyError('CANCEL_REASON_TOO_LONG');
  const task = await getTaskById(db, schema, a.taskId);
  if (!task) throw policyError('TASK_NOT_FOUND');
  if (!CANCELLABLE_TASK_STATUSES.includes(task.status)) throw policyError('CANCEL_NOT_ALLOWED_FROM_STATUS');

  const execution = await taskHasAgentExecution(db, schema, a.taskId);
  const history = await listTaskStateEventsForEntity(db, schema, 'task', a.taskId);
  if (execution || history.some((e) => e.toStatus === 'dispatched')) throw policyError('CANCEL_TASK_HAS_RUN');
  // A launch-only lifecycle run leaves no agent_executions row and no `dispatched` event: its Store
  // lifecycle events (the ones `observe status --task-id` reads) are the evidence.
  if (await taskHasLifecycleEvidence(a.taskId)) throw policyError('CANCEL_TASK_HAS_RUN');

  const payload: EntityStateChangedPayload = {
    entity_kind: 'task',
    entity_id: a.taskId,
    from_status: task.status,
    to_status: 'cancelled',
    actor: a.actor,
    detail: { event: 'task_cancelled', reason },
  };
  const recorder = await Recorder.open(`taskmgr-task-${a.taskId}-${newTaskmgrEventId()}`, { agent_id: a.actor, host_id: 'taskmgr-cli' });
  let eventId: string;
  try {
    eventId = (await recorder.record({ event_type: 'entity_state_changed', payload })).event_id;
  } finally {
    await recorder.close();
  }
  await catchUpProjectorFor(db, eventId);
  return { event_id: eventId, task: await getTaskById(db, schema, a.taskId) };
}

// `harness planning task uncancel` — the ONLY way back out of `cancelled`: restores a task that was
// cancelled but has lifecycle evidence (it actually ran). Forward-only and auditable: ONE
// `entity_state_changed` event cancelled -> <from_status of the task_cancelled event>, actor + reason,
// detail.event = 'task_uncancelled'. Refused unless status is `cancelled` AND lifecycle evidence exists.
export async function uncancelTask(
  db: Kysely<Database>,
  a: { taskId: string; reason: string | undefined; actor: string },
): Promise<TransitionResult> {
  const schema = taskmgrSchema();
  const reason = (a.reason ?? '').trim();
  if (!reason) throw policyError('UNCANCEL_REASON_REQUIRED');
  if (reason.length > REASON_MAX) throw policyError('UNCANCEL_REASON_TOO_LONG');
  const task = await getTaskById(db, schema, a.taskId);
  if (!task) throw policyError('TASK_NOT_FOUND');
  if (task.status !== 'cancelled') throw policyError('UNCANCEL_NOT_CANCELLED');
  if (!(await taskHasLifecycleEvidence(a.taskId))) throw policyError('UNCANCEL_NO_LIFECYCLE_EVIDENCE');
  const history = await listTaskStateEventsForEntity(db, schema, 'task', a.taskId);
  const cancelEvent = [...history].reverse().find((e) => e.toStatus === 'cancelled');
  const prior = cancelEvent?.fromStatus;
  if (!prior || !CANCELLABLE_TASK_STATUSES.includes(prior)) throw policyError('UNCANCEL_PRIOR_STATUS_UNKNOWN');

  const payload: EntityStateChangedPayload = {
    entity_kind: 'task',
    entity_id: a.taskId,
    from_status: 'cancelled',
    to_status: prior,
    actor: a.actor,
    detail: { event: 'task_uncancelled', reason },
  };
  const recorder = await Recorder.open(`taskmgr-task-${a.taskId}-${newTaskmgrEventId()}`, { agent_id: a.actor, host_id: 'taskmgr-cli' });
  let eventId: string;
  try {
    eventId = (await recorder.record({ event_type: 'entity_state_changed', payload })).event_id;
  } finally {
    await recorder.close();
  }
  await catchUpProjectorFor(db, eventId);
  return { event_id: eventId, task: await getTaskById(db, schema, a.taskId) };
}
