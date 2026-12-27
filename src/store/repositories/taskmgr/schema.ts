// Byte-identical port of the schema-identifier validation from the old
// harness/application/taskmgr/repository.ts (`taskmgrSchema`/`qschema`), moved here per the
// Layering rule (all taskmgr SQL lives under src/store/repositories/taskmgr/). Same shape as
// evidenceSchema() in ../event-stream.ts: fail closed on an unsafe identifier, never
// fall back silently.
import type { QueryCreator, Transaction } from 'kysely';
import { env } from '#src/config/env.ts';
import type { Database } from '#src/store/index.ts';
import type { TaskmgrDB } from './types.ts';
import { assertWritableSchema } from '../../production-schema-guard.ts';

/**
 * No taskmgr caller reads real production state under test (unlike the registry's
 * registry-bootstrap.test.ts carve-out — see production-schema-guard.ts's header), so this
 * resolver itself is the guard call site: every taskmgr read and write, in a test run,
 * refuses the production default `taskmgr` rather than just writes to it.
 */
export function taskmgrSchema(): string {
  const schema = env.db.taskmgrSchema;
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('INVALID_TASKMGR_SCHEMA');
  assertWritableSchema(schema);
  return schema;
}

/** Double-quoted schema identifier, for callers still building a literal SQL string. */
export const qschema = (): string => `"${taskmgrSchema()}"`;

/**
 * The one cast site (see types.ts's header): turns a `Transaction<Database>` — whose real
 * table keys are schema-qualified to the default `taskmgr` — into a
 * `QueryCreator<TaskmgrDB>` scoped to the caller's runtime `schema` via `.withSchema()`.
 * `Transaction.withSchema()` returns a `QueryCreator`, not another `Transaction` (see
 * node_modules/kysely/dist/query-creator.d.ts) — it drops transaction-control methods
 * (`commit`/`rollback`/nested `transaction()`), which every caller here already doesn't need,
 * since they only ever build `selectFrom`/`insertInto`/`updateTable` queries against a `trx`
 * some outer `db.transaction().execute(...)` already opened.
 */
export function taskmgrTrx(trx: Transaction<Database>, schema: string): QueryCreator<TaskmgrDB> {
  return (trx as unknown as QueryCreator<TaskmgrDB>).withSchema(schema);
}
