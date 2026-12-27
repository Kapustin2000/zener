// TASK W3 (execution <-> taskmgr truth link): when a scheduled/wave attempt reaches a
// terminal outcome, the taskmgr task backing it (public.tasks, via the event-first
// `entity_state_changed` path — transition-task.ts's `transitionTask`, the function behind
// `harness planning task transition`) must move OUT OF `ready` with a named, reason-coded
// transition, idempotent by run_id. This module is that one funnel: every scheduler/dispatch
// call site that learns a terminal outcome for a taskmgr-sourced task calls
// `syncTaskmgrExecutionTruth` exactly once per outcome; it is the ONLY writer of `EXEC_*`
// reason codes into task_state_events.detail.
//
// Identification is by EXISTENCE, not by plumbing a "this came from taskmgr" flag through the
// scheduler: a task id that resolves via `getTaskById` in the taskmgr schema IS taskmgr-sourced
// (the only way a task row exists there is `taskmgr task create` / the wave bridge reading
// `listTaskGraph`, cli/bridges/taskmgr-wave-graph.ts). A scheduled/launch-only task with no
// taskmgr row (e.g. a bare embedder TaskRequest) resolves to `undefined` here and is skipped —
// this module changes nothing for it.
//
// No new event type: this emits ONLY through transitionTask's existing `entity_state_changed`
// path. Idempotency is a real DB read, not a local cache: every call computes a deterministic
// `idempotency_key` from (runId, outcome) — see `idempotencyKeyFor` below — writes it into
// every event this call produces, and re-reads task_state_events first to check whether that
// exact key already exists. A REPLAY of the same terminal event (same run_id, same outcome,
// same attempt for a `failed` outcome) is a no-op. This is deliberately narrower than "any
// EXEC_* event for this run_id": a scheduled task keeps ONE run_id across every retry attempt
// (the attempt counter lives on the TaskRecord, not the run id), so attempt 1's failure must
// not block attempt 2's, and a later `verified` must not be shadowed by an earlier attempt's
// `failed` — each gets its own key.
import type { Kysely } from 'kysely';
import type { ExecutionTerminalOutcome, TaskmgrTruthLinkInput, TaskmgrTruthLinkResult } from './types.ts';
export type { ExecutionTerminalOutcome, TaskmgrTruthLinkInput, TaskmgrTruthLinkResult } from './types.ts';
import type { Database } from '#src/store/index.ts';
import { taskmgrSchema } from '#src/store/repositories/taskmgr/schema.ts';
import { getTaskById } from '#src/store/repositories/taskmgr/task.ts';
import { listTaskStateEventsForEntity } from '#src/store/repositories/taskmgr/task-state-event.ts';
import { transitionTask } from './transition-task.ts';

/** Initial attempt plus two retries — same ceiling as the scheduler's own MAX_SCHEDULER_ATTEMPTS. */
export const MAX_TASKMGR_EXEC_ATTEMPTS = 3;

/**
 * One key per DISTINCT terminal fact: a `verified` or `killed` outcome can only ever happen
 * once for a given run_id, but a `failed` outcome recurs once per attempt (same run_id, a new
 * attempt number each time) — so the attempt number is part of the key for that outcome only.
 */
function idempotencyKeyFor(runId: string, outcome: ExecutionTerminalOutcome): string {
  if (outcome.kind === 'failed') return `failed:${runId}:attempt${outcome.attempt}`;
  return `${outcome.kind}:${runId}`;
}

function alreadyLinked(events: readonly { detail: unknown }[], idempotencyKey: string): boolean {
  return events.some((event) => {
    const detail = event.detail as Record<string, unknown> | null | undefined;
    return detail?.['idempotency_key'] === idempotencyKey;
  });
}

/**
 * Move `args.taskId` (a taskmgr task) out of `ready` to reflect a scheduled/wave attempt's
 * terminal outcome. Safe to call for a non-taskmgr task id (returns `NOT_TASKMGR_SOURCED`) and
 * safe to call twice for the same `(taskId, runId)` (the second call returns
 * `ALREADY_LINKED_FOR_RUN` and performs no write).
 */
export async function syncTaskmgrExecutionTruth(
  db: Kysely<Database>,
  args: TaskmgrTruthLinkInput,
): Promise<TaskmgrTruthLinkResult> {
  const schema = taskmgrSchema();
  const task = await getTaskById(db, schema, args.taskId);
  if (!task) return { skipped: true, reason: 'NOT_TASKMGR_SOURCED' };

  const idempotencyKey = idempotencyKeyFor(args.runId, args.outcome);
  const priorEvents = await listTaskStateEventsForEntity(db, schema, 'task', args.taskId);
  if (alreadyLinked(priorEvents, idempotencyKey)) return { skipped: true, reason: 'ALREADY_LINKED_FOR_RUN' };

  // taskmgr's EDGES has no direct `ready -> completed|failed` edge — only
  // `ready -> [dispatched, blocked, abandoned]`. A task this hook has not touched before is
  // still sitting in `ready` (nothing else in the scheduled path moves a taskmgr task's own
  // status), so hop through `dispatched` first. This plumbing hop carries no `EXEC_*` reason
  // code and no idempotency_key, so it is never itself mistaken for the marker checked above.
  const current = await getTaskById(db, schema, args.taskId);
  if (current?.status === 'ready') {
    await transitionTask(db, {
      'task-id': args.taskId, to: 'dispatched', actor: args.actor,
      detail: JSON.stringify({ reason_code: 'DISPATCHED', run_id: args.runId }),
    });
  }

  if (args.outcome.kind === 'verified') {
    const reasonCode = 'EXEC_VERIFIED';
    await transitionTask(db, {
      'task-id': args.taskId, to: 'completed', actor: args.actor,
      detail: JSON.stringify({ reason_code: reasonCode, run_id: args.runId, idempotency_key: idempotencyKey }),
    });
    return { skipped: false, reasonCode, toStatus: 'completed' };
  }

  if (args.outcome.kind === 'killed') {
    const reasonCode = 'EXEC_KILLED';
    await transitionTask(db, {
      'task-id': args.taskId, to: 'failed', actor: args.actor,
      detail: JSON.stringify({ reason_code: reasonCode, run_id: args.runId, idempotency_key: idempotencyKey }),
    });
    return { skipped: false, reasonCode, toStatus: 'failed' };
  }

  // failed: N=3 rollover. attempt < MAX -> back to `ready` (retryable); attempt >= MAX ->
  // terminal `failed`, reason code carries the last failure_class.
  const isFinal = args.outcome.attempt >= MAX_TASKMGR_EXEC_ATTEMPTS;
  const failedReasonCode = isFinal ? 'EXEC_FAILED_FINAL' : 'EXEC_FAILED_RETRYABLE';
  await transitionTask(db, {
    'task-id': args.taskId, to: 'failed', actor: args.actor,
    detail: JSON.stringify({
      reason_code: failedReasonCode, run_id: args.runId, idempotency_key: idempotencyKey,
      attempt: args.outcome.attempt, failure_class: args.outcome.failureClass,
    }),
  });
  if (isFinal) return { skipped: false, reasonCode: failedReasonCode, toStatus: 'failed' };

  const retryReasonCode = 'EXEC_RETRY';
  await transitionTask(db, {
    'task-id': args.taskId, to: 'ready', actor: args.actor,
    detail: JSON.stringify({
      // Deliberately the SAME idempotency_key as the EXEC_FAILED_RETRYABLE event just above:
      // both belong to the one terminal fact this call is recording (attempt N's failure), so
      // `alreadyLinked` recognizes either row as proof this attempt was already processed.
      reason_code: retryReasonCode, run_id: args.runId, idempotency_key: idempotencyKey,
      attempt: args.outcome.attempt, failure_class: args.outcome.failureClass,
    }),
  });
  return { skipped: false, reasonCode: retryReasonCode, toStatus: 'ready' };
}
