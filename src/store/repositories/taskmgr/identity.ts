// Byte-identical port of the `identity()` helper from the old
// harness/application/taskmgr/repository.ts: resolves a SUPPLIED identity_value row.
//
// FIX: the original comment here claimed "schema is always the
// fixed `store`", and this file used the raw `Transaction<Database>` builder unscoped
// (no `.withSchema()`) on the theory that `identity_values` lives at a hardcoded location the
// connection's bare search_path always resolves correctly. That stopped being true once the v8
// consolidation migration (20260924200000_v8_phase1_consolidate_public) moved `identity_values`
// into the SAME single physical schema as every other taskmgr/event-store table — a schema that
// is runtime-configurable (`ZENER_TASKMGR_SCHEMA`, a disposable pid-tagged schema in every test,
// `public` only in production) and is never set as the connection pool's own search_path (see
// store-authority.ts's `composePostgres`: `new Db(options.dbEnv)` never touches search_path;
// every reader/writer scopes explicitly per query instead, e.g. event-stream.ts's
// `evidenceSchema()` + `.withSchema()`). An unscoped call here would have resolved against the
// database's default search_path instead of the caller's disposable schema — i.e. production's
// `public.identity_values` — a production-schema-guard hazard, not just a lookup bug. Now scoped
// exactly like every other taskmgr table, through `taskmgrTrx()`/`taskmgrSchema()`.
import type { Transaction } from 'kysely';
import type { Insertable } from 'kysely';
import type { Database } from '#src/store/index.ts';
import { taskmgrSchema, taskmgrTrx } from './schema.ts';
import type { TaskmgrDB } from './types.ts';
import { unwrapTransaction } from '#src/store/kysely/utils/unwrap-transaction.ts';

export async function identityIdTrx(
  trx: Transaction<Database>,
  dimension: string,
  value: string | undefined,
): Promise<string | null> {
  if (!value) return null;
  const schema = taskmgrSchema();
  const row = await taskmgrTrx(trx, schema)
    .selectFrom('identity_values')
    .select('id')
    .where('dimension', '=', dimension)
    .where('presence', '=', 'SUPPLIED')
    .where('value', '=', value)
    .executeTakeFirst();
  return row?.id ?? null;
}

export const identityId = unwrapTransaction(identityIdTrx);

/**
 * Upserts the SUPPLIED identity surrogate row for `(dimension, value)` — the row
 * `identityIdTrx` above resolves parent flags (`--project-id`, `--epic-id`, ...) through. Called
 * from the projector (src/store/repositories/taskmgr/apply-event.ts's `insertCreationRowTrx`)
 * in the SAME transaction as the entity row it materializes, so a create's parent identity
 * becomes resolvable atomically with the entity that owns it — never as a side write from the
 * CLI/gateway layer, keeping the design event-first. `ON CONFLICT DO
 * NOTHING` on the table's own `(dimension, presence, value)` unique constraint makes this
 * idempotent under the projector's at-least-once replay (same idempotency shape as
 * `insertCreationRowTrx`'s own `ON CONFLICT (id) DO NOTHING`). Takes `schema` explicitly
 * (unlike `identityIdTrx` above, which self-derives it via `taskmgrSchema()`) because its one
 * caller, `insertCreationRowTrx`, already has it — re-deriving would just re-run
 * `assertWritableSchema` for no reason.
 */
export async function recordIdentityValueTrx(
  trx: Transaction<Database>,
  schema: string,
  dimension: string,
  value: string,
): Promise<void> {
  await taskmgrTrx(trx, schema)
    .insertInto('identity_values')
    .values({ dimension, presence: 'SUPPLIED', value } as Insertable<TaskmgrDB['identity_values']>)
    .onConflict((oc) => oc.columns(['dimension', 'presence', 'value']).doNothing())
    .execute();
}
