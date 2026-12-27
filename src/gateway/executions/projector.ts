// composition-v2 Phase 3: the executions projector. The ONE writer that turns committed
// child-lifecycle events (child_admitted/child_started/child_completed/child_failed/
// child_killed, plus pane_lifecycle for tab/pane binding) already durably appended to
// `event_stream` into `public.agent_executions` rows, `sourceEventId`-stamped. Same shape as
// `src/gateway/taskmgr/projector.ts`'s `catchUpProjector`: reads unapplied rows (LEFT JOIN
// against the shared `projector_applied_events` ledger, filtering `eventId IS NULL`), locks them
// `FOR UPDATE OF event_stream`, and applies each — the ledger table is shared with the taskmgr
// projector; its idempotency key is `eventId`, and the two projectors consume disjoint
// event-type sets (`entity_state_changed` vs the lifecycle kinds below), so sharing it is safe.
//
// Row identity: `agent_executions.id` = the event's run_id (one row per run, same run-key rule
// `cli/commands/agents/registry-query.ts`'s `runKeyOf` uses: run_id, else correlation.run_id,
// else session_id). The row is a projection of the LATEST `TaskRecord` snapshot each lifecycle
// event already carries on `payload.record` (the same field `src/gateway/reads/
// queries.ts`'s `latestTaskViewsByRun` reads for `observe status`) — not an event-by-event diff.
//
// POISON-EVENT ISOLATION (2026-09-25 production incident: a real replay against 6,647 committed
// lifecycle events hit agent_executions_role_check and rolled back the ENTIRE batch — no repo
// precedent for a "skip one poison event, mark it seen, keep going" projector pattern was found
// on inspection, so this is a new one, deliberately narrow). Each event's derive+write runs
// inside its own Kysely `trx.transaction()` — Postgres nests this as a SAVEPOINT, so a
// constraint violation on ONE event rolls back only that event's writes, not the whole batch or
// the outer transaction. The event is still marked `applied` in the ledger (so it is never
// retried and can never wedge the projector forever) but produces NO agent_executions row; the
// failure is collected and returned on `ExecutionsProjectorResult.failed` — named, not silently
// dropped (same "never silent, always disclosed" convention as
// src/gateway/reads/queries.ts's ScopedReadDisclosure / session-report.ts's malformed_usage_event_ids).
//
// HONEST-MAPPING RULES (no fabricated values — see the accompanying, NOT-applied migration file
// for the two cases where the constraint itself, not the mapping, is what's wrong):
//  - role: every event this projector consumes is a `child_*` kind. Every producer of a
//    `child_*` event in this codebase (src/orchestration/dispatch/attempt/launch.ts,
//    src/gateway/composition/local-harness.ts, src/orchestration/control/lifecycle/
//    lifecycle-consumer.ts, src/gateway/reads/queries.ts's retry path) is a task-scoped LEAF
//    launch; an orchestrator admission (src/gateway/admission/orchestrator-admission.ts) never
//    calls `recorder.childAdmitted`/`childStarted`/etc — it records `run_start`/`pane_lifecycle`/
//    `integrity_condition` instead. So `role: 'leaf'` here is a STRUCTURAL fact about which event
//    kinds this projector reads, not a guess standing in for a missing per-event field (the
//    payload never carried a role for child_* events even before this incident — see
//    childAdmitted's payload shape in recorder.ts:292-293).
//  - taskId: looked up against the real `tasks` table (agentId is always NULL) and left NULL when no
//    matching row exists — never written unverified. In production today `tasks` has 0 rows (the
//    taskmgr hierarchy and the ad hoc dispatch-loop task ids are two different id spaces), so
//    taskId is null on every row right now; that's an honest "no taskmgr entity known", not a
//    defect in this projector.
//  - attempt: `record.attempt` verbatim when it is a number >= 1; the check constraint
//    (`attempt >= 1`) floors it to 1 otherwise, honest for the (rare/malformed) case of an absent
//    or non-positive attempt — 1 is the minimum a real attempt could be, not an invented one.
//  - modelId / state: `record.model` / `record.state` are written VERBATIM (one exception:
//    child_killed projects state `killed`, see below) —
//    where the live CHECK/FK constraints reject a real, honest value (empty `models` catalog;
//    `state` CHECK enum missing several real `TaskState` members), that is the constraint being
//    wrong for the domain, not the mapping — see the migration file for the fix, not applied here.
//
// Composition v2 Phase 2 (parallel lane) is adding sha256 S/U hashes to ADMISSION evidence.
// `agent_executions` has no column for them yet, so this projector reads the payload defensively
// and simply does not persist anything from that field: their presence or absence never affects
// whether an event applies.
import { sql, type Kysely, type QueryCreator, type Transaction } from 'kysely';
import type { Database } from '#src/store/index.ts';
import type { DB } from '#src/store/generated/kysely-types.ts';
import { executionsSchema } from '#src/store/repositories/executions/schema.ts';
import {
  getExecutionRowTrx, insertExecutionTrx, updateExecutionTrx, updatePaneBindingTrx, type ExecutionSnapshot,
} from '#src/store/repositories/executions/upsert.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';
import type { TaskRecord } from '#src/orchestration/core/types.ts';
import type { ExecutionsProjectorFailure } from './types.ts';
export type { ExecutionsProjectorFailure } from './types.ts';

const LIFECYCLE_KINDS = [
  'child_admitted', 'child_started', 'child_completed', 'child_failed', 'child_killed',
] as const;
const TERMINAL_KINDS = new Set(['child_completed', 'child_failed', 'child_killed']);
const PROJECTED_KINDS = [...LIFECYCLE_KINDS, 'pane_lifecycle'] as const;

// Every `child_*` event in this codebase is a task-scoped leaf launch — see the module header's
// HONEST-MAPPING RULES for the full grep-verified rationale. Never derived per-event.
const CHILD_ROLE = 'leaf';

// ExecutionsProjectorFailure is declared in ./types.ts (C1 placement rule); the
// re-export above is the shim its outside-the-module importer resolves through.

export type ExecutionsProjectorResult = {
  applied: number;
  skipped: number;
  /** Events whose write was isolated by a savepoint and rolled back — ledger-marked seen, never retried, never silently dropped. */
  failed: ExecutionsProjectorFailure[];
  lastEventId: string | null;
};

/** Same schema-less table-map cast as `projectorSourceTrx` in the taskmgr projector — see its header. */
function projectorSourceTrx(trx: Transaction<Database>, schema: string): QueryCreator<Pick<DB, 'event_stream' | 'projector_applied_events'>> {
  return (trx as unknown as QueryCreator<Pick<DB, 'event_stream' | 'projector_applied_events'>>).withSchema(schema);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function runKeyOf(e: StoredEvent): string {
  if (str(e.run_id)) return e.run_id as string;
  const c = str((e.correlation as Record<string, unknown> | undefined)?.run_id);
  if (c) return c;
  return e.session_id;
}

/** A real number >= 1, else the honest floor of 1 (see module header: never an invented attempt). */
function attemptOf(record: TaskRecord): number {
  return typeof record.attempt === 'number' && Number.isFinite(record.attempt) && record.attempt >= 1
    ? record.attempt : 1;
}

/**
 * Builds the snapshot to write for one lifecycle event. `pane_lifecycle` carries no `record`
 * (US014-T41 note in queries.ts: "pane assignment is deliberately separate from admission"), so
 * for that kind the projector only updates tab/pane binding on the caller's existing row — it
 * returns `undefined` when no prior row exists yet (a pane event can never CREATE a run), and
 * ALSO when a `child_*` event's payload has no usable `record` (an old payload shape missing the
 * field entirely) — that is a named, counted skip (`skipped_no_record` in the caller), never a
 * fabricated row.
 */
function deriveSnapshot(
  e: StoredEvent, runId: string, prior: { paneId: string | null; tabId: string | null } | undefined,
): ExecutionSnapshot | undefined {
  const payload = isRecord(e.payload) ? e.payload : {};
  if (e.event_type === 'pane_lifecycle') {
    const transition = payload.transition;
    const next = transition === 'pane_reclaimed'
      ? { paneId: null, tabId: null }
      : {
          paneId: str(payload.pane_id) ?? prior?.paneId ?? null,
          tabId: str(payload.tab_id) ?? prior?.tabId ?? null,
        };
    return {
      runId, taskId: null, agentId: null, modelId: '', role: '', admission: null,
      state: '', attempt: 1, startedAt: e.recorded_at, endedAt: null, outcome: null, reason: null,
      paneId: next.paneId, tabId: next.tabId,
      completionReason: null, evidenceSource: null, unverifiedReason: null,
      failureReason: null, failureCode: null, failureCause: null, killReason: null, killSemantics: null,
      sourceEventId: e.event_id, sourceSessionSeq: e.session_seq, recordedAt: e.recorded_at,
    };
  }

  const record = payload.record as TaskRecord | undefined;
  if (!record || typeof record.state !== 'string') return undefined;

  const admission = payload.argv !== undefined || record.provider !== undefined
    ? JSON.stringify({ provider: record.provider ?? null, thinking: record.thinking ?? null })
    : null;

  return {
    runId,
    taskId: str(record.task_id),
    agentId: null, // resolved against a real `agents` row by the caller (needs DB access) — see resolveKnownRefsTrx
    modelId: record.model ?? '',
    role: CHILD_ROLE,
    admission,
    // child_killed is terminal with reclaim forfeited: the record's own
    // state (often pane_reclaimable) is not what the execution ended as.
    state: e.event_type === 'child_killed' ? 'killed' : record.state,
    attempt: attemptOf(record),
    startedAt: record.created_at ?? e.recorded_at,
    endedAt: TERMINAL_KINDS.has(e.event_type) ? (record.updated_at ?? e.recorded_at) : null,
    outcome: TERMINAL_KINDS.has(e.event_type) ? e.event_type.slice('child_'.length) : null,
    reason: str(payload.reason) ?? str(payload.failure_class),
    paneId: record.pane_id ?? prior?.paneId ?? null,
    tabId: record.tab_id ?? prior?.tabId ?? null,
    completionReason: str(payload.completion_reason),
    evidenceSource: str(payload.evidence_source),
    unverifiedReason: str(payload.unverified_reason),
    failureReason: str(payload.failure_reason) ?? str(payload.failure_class),
    failureCode: str(payload.failure_code),
    failureCause: str(payload.failure_cause),
    killReason: str(payload.kill_reason),
    killSemantics: str(payload.kill_semantics),
    sourceEventId: e.event_id, sourceSessionSeq: e.session_seq, recordedAt: e.recorded_at,
  };
}

/**
 * Nulls out `taskId` unless a real `tasks` row exists to reference — see module header: never
 * an unverified FK value. `agentId` is always NULL (the engine keeps no agent catalog).
 */
async function resolveKnownRefsTrx(
  trx: Transaction<Database>, schema: string, snap: ExecutionSnapshot,
): Promise<ExecutionSnapshot> {
  const scoped = (trx as unknown as QueryCreator<Pick<DB, 'tasks'>>).withSchema(schema);
  let taskId = snap.taskId;
  if (taskId !== null) {
    const row = await scoped.selectFrom('tasks').select('id').where('id', '=', taskId).executeTakeFirst();
    if (!row) taskId = null;
  }
  return { ...snap, taskId };
}

function pgErrorOf(err: unknown): { code: string | null; constraint: string | null; message: string } {
  const e = err as { code?: unknown; constraint?: unknown; message?: unknown } | null;
  return {
    code: typeof e?.code === 'string' ? e.code : null,
    constraint: typeof e?.constraint === 'string' ? e.constraint : null,
    message: e?.message !== undefined ? String(e.message) : String(err),
  };
}

/**
 * Apply up to `limit` unapplied lifecycle events, oldest first (event_stream's own `streamId`
 * insertion order). Same idempotency contract as the taskmgr projector: a re-run over
 * already-applied events (including ones that failed and were isolated) is a no-op. Unlike the
 * taskmgr projector, one event's write failure does NOT roll back the rest of the batch — see
 * the module header's POISON-EVENT ISOLATION note.
 */
export async function catchUpExecutionsProjector(db: Kysely<Database>, opts?: { limit?: number }): Promise<ExecutionsProjectorResult> {
  const limit = opts?.limit ?? 500;
  const schema = executionsSchema();
  let applied = 0;
  let skipped = 0;
  const failed: ExecutionsProjectorFailure[] = [];
  let lastEventId: string | null = null;

  await db.transaction().execute(async (trx) => {
    const source = projectorSourceTrx(trx, schema);
    const rows = await source
      .selectFrom('event_stream')
      .leftJoin('projector_applied_events', 'projector_applied_events.eventId', 'event_stream.id')
      .select([
        'event_stream.streamId as streamId', 'event_stream.id as id', 'event_stream.eventType as eventType',
        'event_stream.recordedAt as recordedAt', 'event_stream.rawEventBytes as rawEventBytes',
        'event_stream.rawEventSha256 as rawEventSha256', 'event_stream.sessionId as sessionId',
        'event_stream.sessionSeq as sessionSeq',
      ])
      .where('event_stream.eventType', 'in', [...PROJECTED_KINDS])
      .where('projector_applied_events.eventId', 'is', null)
      .orderBy('event_stream.streamId')
      .limit(limit)
      .forUpdate('event_stream')
      .execute();

    let savepointSeq = 0;
    for (const row of rows) {
      const decoded = JSON.parse(Buffer.from(row.rawEventBytes).toString('utf8')) as StoredEvent;
      const runId = runKeyOf(decoded);

      // Plain `Transaction<DB>` (from `db.transaction().execute(cb)`) has no nested
      // `.transaction()`/typed `.savepoint()` in this Kysely version (`Transaction.transaction()`
      // is `never` — only `ControlledTransaction`, from `db.startTransaction()`, has named
      // savepoints). Raw SAVEPOINT/ROLLBACK TO/RELEASE commands work on any transaction, so this
      // uses those directly: a failure between SAVEPOINT and RELEASE rolls back only this
      // event's writes, not the outer batch transaction or the ledger insert below (which
      // happens OUTSIDE this block, after it settles either way).
      const spName = `sp_exec_${savepointSeq++}`;
      let didApply = false;
      try {
        await sql.raw(`SAVEPOINT ${spName}`).execute(trx);
        const existing = await getExecutionRowTrx(trx, schema, runId);
        const prior = existing ? await readPaneBinding(trx, schema, runId) : undefined;
        const snap0 = deriveSnapshot(decoded, runId, prior);
        if (snap0 !== undefined) { // else: no record / pane event with no prior row — named skip, not a write
          const snap = decoded.event_type === 'pane_lifecycle' ? snap0 : await resolveKnownRefsTrx(trx, schema, snap0);
          if (!existing) {
            if (decoded.event_type !== 'pane_lifecycle') {
              await insertExecutionTrx(trx, schema, snap);
              didApply = true;
            }
          } else if (decoded.event_type === 'pane_lifecycle') {
            await updatePaneBindingTrx(trx, schema, snap);
            didApply = true;
          } else {
            await updateExecutionTrx(trx, schema, snap, TERMINAL_KINDS.has(decoded.event_type));
            didApply = true;
          }
        }
        await sql.raw(`RELEASE SAVEPOINT ${spName}`).execute(trx);
      } catch (err) {
        await sql.raw(`ROLLBACK TO SAVEPOINT ${spName}`).execute(trx);
        const info = pgErrorOf(err);
        failed.push({ eventId: row.id, runId, eventType: row.eventType, ...info });
        didApply = false;
      }

      // Ledger insert happens in the OUTER transaction, after the (possibly rolled-back) inner
      // savepoint settles — a failed event is marked seen exactly like a successful one, so it
      // is never retried and can never wedge the projector forever.
      await source.insertInto('projector_applied_events').values({
        eventId: row.id,
        rawEventSha256: Buffer.from(row.rawEventSha256).toString('hex'),
        eventType: row.eventType,
        sourceSessionId: row.sessionId,
        sourceSessionSeq: row.sessionSeq,
      }).onConflict((oc) => oc.column('eventId').doNothing()).execute();
      lastEventId = row.id;
      if (didApply) applied += 1; else skipped += 1;
    }
  });

  return { applied, skipped, failed, lastEventId };
}

async function readPaneBinding(
  trx: Transaction<Database>, schema: string, runId: string,
): Promise<{ paneId: string | null; tabId: string | null }> {
  const row = await (trx as unknown as QueryCreator<Pick<DB, 'agent_executions'>>).withSchema(schema)
    .selectFrom('agent_executions').select(['paneId', 'tabId']).where('id', '=', runId).executeTakeFirst();
  return { paneId: row?.paneId ?? null, tabId: row?.tabId ?? null };
}
