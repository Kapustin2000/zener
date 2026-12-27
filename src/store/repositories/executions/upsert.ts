// The executions domain's ONE write path into `public.agent_executions`. Mirrors
// src/store/repositories/taskmgr/apply-event.ts's shape (one function, applies inside the
// caller's own transaction, never opens its own). Unlike taskmgr's `entity_state_changed`
// events, the child-lifecycle events this domain consumes carry a full `TaskRecord` snapshot on
// every event (`payload.record` — the same field `src/gateway/reads/queries.ts`'s
// `latestTaskViewsByRun` already reads for `observe status`), so the row is a projection of the
// LATEST record snapshot, not an event-by-event diff.
//
// Row identity is the run_id (one execution = one run of a definition). `id` is the run_id
// verbatim — same run-key rule `cli/commands/agents/registry-query.ts`'s `runKeyOf` uses
// (run_id, else correlation.run_id, else session_id), kept single-sourced by the caller.
import type { Insertable, Transaction, Updateable } from 'kysely';
import type { Database } from '#src/store/index.ts';
import { executionsTrx } from './schema.ts';
import type { ExecutionsDB, ExecutionSnapshot } from './types.ts';

// Outward shim (C1 types-split — see the shim inventory at the top of types.ts): the type now
// lives in types.ts; this re-export keeps the external importer (src/gateway/executions/
// projector.ts) unchanged.
export type { ExecutionSnapshot } from './types.ts';

/** Reads the current row for a run_id, if one exists. Read-only; no lock. */
export async function getExecutionRowTrx(
  trx: Transaction<Database>, schema: string, runId: string,
): Promise<{ id: string; startSourceEventId: string | null } | undefined> {
  return executionsTrx(trx, schema)
    .selectFrom('agent_executions')
    .select(['id', 'startSourceEventId'])
    .where('id', '=', runId)
    .executeTakeFirst();
}

/**
 * Insert a brand-new execution row (first lifecycle event seen for this run_id). Caller has
 * already confirmed absence via `getExecutionRowTrx`.
 */
export async function insertExecutionTrx(
  trx: Transaction<Database>, schema: string, snap: ExecutionSnapshot,
): Promise<void> {
  await executionsTrx(trx, schema).insertInto('agent_executions').values({
    id: snap.runId, taskId: snap.taskId, projectId: null, agentId: snap.agentId,
    modelId: snap.modelId, role: snap.role, scopeKind: null, scopeId: null, parentExecutionId: null,
    briefPath: null, admission: snap.admission, state: snap.state, attempt: snap.attempt,
    startedAt: snap.startedAt, endedAt: snap.endedAt, outcome: snap.outcome, reason: snap.reason,
    paneId: snap.paneId, tabId: snap.tabId,
    createdAt: snap.recordedAt, updatedAt: snap.recordedAt,
    completionReason: snap.completionReason, evidenceSource: snap.evidenceSource,
    unverifiedReason: snap.unverifiedReason, failureReason: snap.failureReason,
    failureCode: snap.failureCode, failureCause: snap.failureCause,
    killReason: snap.killReason, killSemantics: snap.killSemantics,
    latestSourceEventId: snap.sourceEventId, startSourceEventId: snap.sourceEventId,
    endSourceEventId: null, sourceSessionSeq: snap.sourceSessionSeq,
  } as Insertable<ExecutionsDB['agent_executions']>)
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();
}

/** Update an existing execution row to the latest snapshot. `isTerminal` also stamps endSourceEventId. */
export async function updateExecutionTrx(
  trx: Transaction<Database>, schema: string, snap: ExecutionSnapshot, isTerminal: boolean,
): Promise<void> {
  await executionsTrx(trx, schema).updateTable('agent_executions').set({
    taskId: snap.taskId, agentId: snap.agentId, modelId: snap.modelId, role: snap.role,
    admission: snap.admission, state: snap.state, attempt: snap.attempt,
    endedAt: snap.endedAt, outcome: snap.outcome, reason: snap.reason,
    paneId: snap.paneId, tabId: snap.tabId, updatedAt: snap.recordedAt,
    completionReason: snap.completionReason, evidenceSource: snap.evidenceSource,
    unverifiedReason: snap.unverifiedReason, failureReason: snap.failureReason,
    failureCode: snap.failureCode, failureCause: snap.failureCause,
    killReason: snap.killReason, killSemantics: snap.killSemantics,
    latestSourceEventId: snap.sourceEventId,
    ...(isTerminal ? { endSourceEventId: snap.sourceEventId } : {}),
    sourceSessionSeq: snap.sourceSessionSeq,
  } as Updateable<ExecutionsDB['agent_executions']>)
    .where('id', '=', snap.runId)
    .execute();
}

/**
 * `pane_lifecycle` events carry NO TaskRecord (US014-T41: "pane assignment is deliberately
 * separate from admission") — a `child_*` lifecycle snapshot's role/state/modelId/admission are
 * placeholder empty strings for that event kind (see projector.ts's deriveSnapshot), never real
 * values. `updateExecutionTrx` must never be called with one of those snapshots: it would
 * overwrite a row's real `role`/`state`/`modelId` with the placeholder and fail
 * `agent_executions_role_check`/`_state_check` (or silently corrupt the row, if the constraint
 * happened to allow the placeholder). This is the narrow, pane-binding-only counterpart.
 */
export async function updatePaneBindingTrx(
  trx: Transaction<Database>, schema: string, snap: ExecutionSnapshot,
): Promise<void> {
  await executionsTrx(trx, schema).updateTable('agent_executions').set({
    paneId: snap.paneId, tabId: snap.tabId, updatedAt: snap.recordedAt,
    latestSourceEventId: snap.sourceEventId, sourceSessionSeq: snap.sourceSessionSeq,
  } as Updateable<ExecutionsDB['agent_executions']>)
    .where('id', '=', snap.runId)
    .execute();
}
