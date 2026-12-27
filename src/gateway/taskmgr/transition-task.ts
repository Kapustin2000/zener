// The `transition()` service from the old harness/application/taskmgr/repository.ts, split per
// the layering rule: the status-edge policy and the three named errors live
// here, in application/, with **no SQL** — parent-identity/current-status reads go through the
// typed `*Trx` repository functions; the mutation itself is EVENT-FIRST (TASK
// taskmgr-projector.1): one `entity_state_changed` event through Recorder, then one synchronous
// projector catch-up step, matching create-entity.ts. Edge graph, error codes and the returned
// shape are byte-identical to the original.
import type { Kysely } from 'kysely';
import type { TransitionFields, TransitionResult } from './types.ts';
export type { TransitionFields, TransitionResult } from './types.ts';
import type { Database } from '#src/store/index.ts';
import { taskmgrSchema } from '#src/store/repositories/taskmgr/schema.ts';
import { getTaskById } from '#src/store/repositories/taskmgr/task.ts';
import { listDependents } from '#src/store/repositories/taskmgr/task-dependency.ts';
import { Recorder } from '#src/orchestration/core/recorder.ts';
import { catchUpProjectorFor } from './projector.ts';
import type { EntityStateChangedPayload } from '#src/store/guard/types.ts';
import { newTaskmgrEventId } from './ids.ts';

// Decision: `abandoned` is not a forward-
// writable destination. A task that is abandoned going forward becomes `failed` with a
// reason code `ABANDONED_<cause>` (e.g. ABANDONED_WORKSPACE_MISSING) through this same
// event-first path — no new status, no new edge type. Every state that used to have an edge
// to `abandoned` (proposed, ready, blocked, failed) keeps that same reachability, just
// re-pointed at `failed` — `failed` is idempotent-terminal-ish here (self-loop-free, same as
// before), so a task can be marked failed+ABANDONED_<cause> straight from `proposed`/`ready`/
// `blocked` without an artificial `dispatched` hop. `abandoned` stays a valid FROM state only
// because historical/legacy rows may already carry it (see task-graph.ts's read-side
// tolerance); no edge originates there since it is terminal, exactly like `completed`.
const EDGES: Record<string, readonly string[]> = {
  proposed: ['ready', 'blocked', 'failed'],
  ready: ['dispatched', 'blocked', 'failed'],
  dispatched: ['completed', 'failed', 'blocked'],
  blocked: ['ready', 'failed'],
  failed: ['ready'],
  completed: [],
  abandoned: [],
};

function policyError(code: string): Error {
  return Object.assign(new Error(code), { policy: true });
}

// Decision: a task's FAILURE (any cause —
// ABANDONED_*, EXEC_FAILED_FINAL, EXEC_KILLED — this hooks off `to === 'failed'`, not off a
// specific reason code) blocks its DIRECT dependents, each with its own reason code
// `DEP_FAILED_<failedTaskId>`, through this SAME event-first transitionTask path — no new
// status, no new event type. Direct only, not transitive: a dependent that becomes `blocked`
// here is not itself `failed` (`blocked` is not a failure), so the recursive call below never
// re-enters this cascade for it — a transitive dependent (a dependent of the newly-blocked
// dependent) stays exactly as blocked as it already was via its own direct DEP_WAIT/DEP_FAILED
// once ITS direct predecessor is inspected, so nothing is lost, but nothing is walked twice
// either. Idempotent by READ, not by a stored key: a dependent already sitting in `blocked` (or
// any other non-proposed/ready status) is left untouched, so re-running this cascade for the
// same failure (e.g. a replayed EXEC_KILLED) writes nothing new.
async function cascadeDependentsBlocked(db: Kysely<Database>, schema: string, failedTaskId: string, actor: string): Promise<void> {
  const dependents = await listDependents(db, schema, failedTaskId);
  for (const { taskId: dependentId } of dependents) {
    const dependent = await getTaskById(db, schema, dependentId);
    if (!dependent) continue;
    if (dependent.status !== 'proposed' && dependent.status !== 'ready') continue; // already blocked/terminal: untouched
    await transitionTask(db, {
      'task-id': dependentId, to: 'blocked', actor,
      detail: JSON.stringify({ reason_code: `DEP_FAILED_${failedTaskId}` }),
    });
  }
}

export async function transitionTask(db: Kysely<Database>, a: TransitionFields): Promise<TransitionResult> {
  const schema = taskmgrSchema();
  const taskId = a['task-id']!;
  const task = await getTaskById(db, schema, taskId);
  if (!task) throw policyError('TASK_NOT_FOUND');
  if (a.from && a.from !== task.status) throw policyError('FROM_STATUS_MISMATCH');
  if (!(EDGES[task.status] ?? []).includes(a.to!)) throw policyError('ILLEGAL_TRANSITION');

  // Description/text amendments are reserved for the amend command. Refusing this
  // marker here makes transition --detail unable to forge a read-model mutation.
  if (a.detail) {
    let detail: unknown;
    try { detail = JSON.parse(a.detail); } catch { throw policyError('INVALID_DETAIL'); }
    if (detail && typeof detail === 'object' && !Array.isArray(detail) && (detail as Record<string, unknown>).field === 'description') {
      throw policyError('DESCRIPTION_AMENDMENT_REQUIRES_AMEND');
    }
  }

  const payload: EntityStateChangedPayload = {
    entity_kind: 'task',
    entity_id: taskId,
    from_status: task.status,
    to_status: a.to!,
    actor: a.actor!,
    detail: a.detail ? JSON.parse(a.detail) : {},
  };
  const recorder = await Recorder.open(`taskmgr-task-${taskId}-${newTaskmgrEventId()}`, { agent_id: a.actor!, host_id: 'taskmgr-cli' });
  let eventId: string;
  try {
    const stored = await recorder.record({ event_type: 'entity_state_changed', payload });
    eventId = stored.event_id;
  } finally {
    await recorder.close();
  }
  await catchUpProjectorFor(db, eventId);

  // EXEC_FAILED_RETRYABLE is a waypoint: the truth link moves the task straight back to
  // `ready` for another attempt, so its dependents must not be blocked yet.
  const reasonCode = a.detail ? (JSON.parse(a.detail) as { reason_code?: unknown }).reason_code : undefined;
  if (a.to === 'failed' && reasonCode !== 'EXEC_FAILED_RETRYABLE') {
    await cascadeDependentsBlocked(db, schema, taskId, a.actor!);
  }

  return { event_id: eventId, task: await getTaskById(db, schema, taskId) };
}
