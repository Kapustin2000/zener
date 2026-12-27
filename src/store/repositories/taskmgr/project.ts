// One file per table: `taskmgr.project`. Split out of the
// old harness/application/taskmgr/repository.ts `list`/`show`/`create('project', ...)` paths,
// byte-identical statement text/order. Runs through the typed Kysely builder via
// `taskmgrTrx()` (schema.ts) — see types.ts's header for why a schema-less `TaskmgrDB` map and
// a single cast site exist (the generated `Database` type's table keys are qualified to the
// fixed default schema name, but ZENER_TASKMGR_SCHEMA is runtime-configurable).
import type { Insertable, Transaction } from 'kysely';
import type { Database } from '#src/store/index.ts';
import { taskmgrTrx } from './schema.ts';
import type { TaskmgrDB } from './types.ts';
import { unwrapTransaction } from '#src/store/kysely/utils/unwrap-transaction.ts';
import { listEntityRowsTrx, type EntityListFilters } from './list-filters.ts';

export async function listProjectsTrx(trx: Transaction<Database>, schema: string, filters: EntityListFilters, limit: number) {
  return listEntityRowsTrx(taskmgrTrx(trx, schema).selectFrom('projects').selectAll().where('deletedAt', 'is', null), 'project', 'id', filters, limit);
}
export const listProjects = unwrapTransaction(listProjectsTrx);

export async function getProjectByIdTrx(trx: Transaction<Database>, schema: string, projectId: string) {
  return taskmgrTrx(trx, schema).selectFrom('projects').selectAll().where('id', '=', projectId).where('deletedAt', 'is', null).executeTakeFirst();
}
export const getProjectById = unwrapTransaction(getProjectByIdTrx);
