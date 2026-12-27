// The taskmgr projector: the ONE writer that turns `entity_state_changed` events
// (src/store/guard/types.ts) already durably appended to `event_stream` into the taskmgr
// read-model rows (project/prd/epic/story/task + task_state_events with sourceEventId set).
// "rebuild and
// catch up incrementally are the same code path run over a different input range" — this
// module IS that code path. Every call applies whatever is unapplied, in event_stream order,
// in ONE transaction per batch. Since TDS-PROJECTOR-POISON-20260928-1, a failure on ONE event no
// longer rolls back or wedges the batch: each event is applied inside its own SAVEPOINT and a
// failing event is quarantined (ledger-marked, named on the returned `poisoned` list) — see the
// POISON-EVENT ISOLATION comment on `catchUpProjector` and the mirror precedent in
// src/gateway/executions/projector.ts. Nothing here is applied twice, and nothing is left
// half-applied.
import type { Kysely, QueryCreator, Transaction } from 'kysely';
import { sql } from 'kysely';
import type { Database } from '#src/store/index.ts';
import type { DB } from '#src/store/generated/kysely-types.ts';
import { taskmgrSchema } from '#src/store/repositories/taskmgr/schema.ts';
import { applyEntityAmendedTrx, applyEntityStateChangedTrx } from '#src/store/repositories/taskmgr/apply-event.ts';
import type { EntityAmendedPayload, EntityStateChangedPayload } from '#src/store/guard/types.ts';
import type { ProjectorCatchUpResult } from './types.ts';
export type { ProjectorCatchUpResult } from './types.ts';

const KNOWN_ENTITY_KINDS: ReadonlySet<string> = new Set(['project', 'prd', 'epic', 'story', 'task', 'product']);

/**
 * A CLI mutation's own event was quarantined by the projector: the event is durably appended but
 * did not project. Carries the quarantine reason so the CLI can exit non-zero naming it (never
 * exit 0 over a silently unprojected write).
 */
export class ProjectionQuarantinedError extends Error {
  readonly reasonCode = 'PROJECTION_QUARANTINED';
  readonly eventId: string;
  constructor(eventId: string, reason: string) {
    super(`PROJECTION_QUARANTINED: event ${eventId} was recorded but not projected: ${reason}`);
    this.eventId = eventId;
  }
}

/**
 * Catch the projector up and REFUSE (throw ProjectionQuarantinedError) if `eventId` — the event the
 * calling command just recorded — was quarantined. Loops past a full batch so a backlog cannot
 * hide our event from the check.
 */
export async function catchUpProjectorFor(db: Kysely<Database>, eventId: string): Promise<ProjectorCatchUpResult> {
  const limit = 500;
  for (;;) {
    const result = await catchUpProjector(db, { limit });
    const bad = result.poisoned.find((p) => p.eventId === eventId);
    if (bad) throw new ProjectionQuarantinedError(eventId, bad.message);
    // Full batch AND progress (some row got marked) => more may remain; unmarked future-kind
    // events are re-selected every call, so a batch of only those must end the loop.
    if (result.applied + result.skipped + result.unmarked < limit || result.applied + result.skipped === 0) return result;
  }
}

/**
 * Schema-less table map for the projector's own reads/writes against `event_stream` and its
 * idempotency ledger `projector_applied_events` — same pattern as taskmgr/schema.ts's
 * `taskmgrTrx()` and event-stream.ts's (unexported) `eventStreamTrx()`. The v8 consolidation
 * migration put both tables in the SAME schema as the taskmgr entity tables (single-schema
 * production topology), which is `taskmgrSchema()`'s runtime-configurable value — a disposable
 * one per test. Without this cast, `trx.selectFrom('event_stream')` resolves through Postgres's
 * ordinary `search_path` (the connection's default, i.e. `public`) instead of the schema this
 * transaction is actually scoped to: in a test run that silently reads/writes production
 * `public.event_stream` / `public.projector_applied_events` instead of the disposable schema —
 * the exact bug `production-schema-guard.ts` exists to catch on the write below.
 */
function projectorSourceTrx(trx: Transaction<Database>, schema: string): QueryCreator<Pick<DB, 'event_stream' | 'projector_applied_events'>> {
  return (trx as unknown as QueryCreator<Pick<DB, 'event_stream' | 'projector_applied_events'>>).withSchema(schema);
}

/**
 * Apply up to `limit` unapplied `entity_state_changed` events, oldest first (event_stream's own
 * `streamId` insertion order — the same order the append path assigns it in). "Unapplied" means
 * no row exists yet in `projectorAppliedEvents` for that event id; the ledger insert and every
 * entity mutation it causes happen in the SAME transaction, so a crash mid-batch leaves the
 * ledger and the read-model rows consistent with each other (never one committed without the
 * other).
 */
export async function catchUpProjector(db: Kysely<Database>, opts?: { limit?: number }): Promise<ProjectorCatchUpResult> {
  const limit = opts?.limit ?? 500;
  const schema = taskmgrSchema();
  let applied = 0;
  let skipped = 0;
  let unmarked = 0;
  const poisoned: Array<{ eventId: string; message: string }> = [];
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
      .where('event_stream.eventType', 'in', ['entity_state_changed', 'entity_amended'])
      .where('projector_applied_events.eventId', 'is', null)
      .orderBy('event_stream.streamId')
      .limit(limit)
      // Postgres refuses FOR UPDATE on the nullable side of an outer join (the whole
      // point of the LEFT JOIN above is to find event_stream rows with NO matching
      // projector_applied_events row) — `FOR UPDATE OF event_stream` scopes the lock to
      // the driving table only, which Postgres allows and is all we need: only
      // event_stream rows are read-modify-written by this transaction.
      .forUpdate('event_stream')
      .execute();

    // POISON-EVENT ISOLATION (TASK TDS-PROJECTOR-POISON-20260928-1): one malformed persisted
    // event used to throw out of this whole transaction — and, because the selection is
    // "unapplied only", it threw on EVERY subsequent catch-up forever, wedging the projector
    // and blocking every later create/transition. Now each event's decode+apply runs inside a
    // SAVEPOINT: a failure rolls back only THAT event's writes, the event is still ledger-
    // marked (quarantined: never retried, never blocking), and the failure is named on the
    // returned `poisoned` list. Same raw-SAVEPOINT pattern as
    // src/gateway/executions/projector.ts (`Transaction` has no typed nested transaction in
    // this Kysely version).
    let savepointSeq = 0;
    for (const row of rows) {
      const spName = `sp_taskmgr_proj_${savepointSeq++}`;
      let didApply = false;
      try {
        await sql.raw(`SAVEPOINT ${spName}`).execute(trx);
        const decoded = JSON.parse(Buffer.from(row.rawEventBytes).toString('utf8')) as {
          event_type: string; payload: EntityStateChangedPayload | EntityAmendedPayload;
        };
        if (!KNOWN_ENTITY_KINDS.has(String(decoded.payload?.entity_kind)) || (row.eventType === 'entity_state_changed' && decoded.payload?.entity_kind === 'product')) {
          // A kind this code does not know is a FUTURE event, not a malformed one: quarantine by
          // name but leave NO ledger marker, so a later code upgrade still applies it.
          await sql.raw(`RELEASE SAVEPOINT ${spName}`).execute(trx);
          poisoned.push({ eventId: row.id, message: `UNKNOWN_ENTITY_KIND:${String(decoded.payload?.entity_kind)}` });
          unmarked += 1;
          lastEventId = row.id;
          // Unlike malformed known-kind payloads, this event has no safe terminal marker:
          // preserve stream order and stop at it so the projector checkpoint cannot advance
          // beyond work that this version does not understand.
          break;
        }
        const result = row.eventType === 'entity_amended'
          ? await applyEntityAmendedTrx(trx, schema, { eventId: row.id, recordedAt: row.recordedAt.toISOString(), payload: decoded.payload as EntityAmendedPayload })
          : await applyEntityStateChangedTrx(trx, schema, { eventId: row.id, recordedAt: row.recordedAt.toISOString(), payload: decoded.payload as EntityStateChangedPayload });
        didApply = result.applied;
        await sql.raw(`RELEASE SAVEPOINT ${spName}`).execute(trx);
      } catch (err) {
        await sql.raw(`ROLLBACK TO SAVEPOINT ${spName}`).execute(trx);
        poisoned.push({ eventId: row.id, message: err instanceof Error ? err.message : String(err) });
        didApply = false;
      }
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

  return { applied, skipped, unmarked, poisoned, lastEventId };
}
