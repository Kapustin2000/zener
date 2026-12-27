// One file per table: `taskmgr.epic`. See project.ts's
// header for the `taskmgrTrx`/typed-builder rationale shared by every file in this directory.
import type { Insertable, Transaction } from 'kysely';
import type { Database } from '#src/store/index.ts';
import { taskmgrTrx } from './schema.ts';
import type { TaskmgrDB } from './types.ts';
import { unwrapTransaction } from '#src/store/kysely/utils/unwrap-transaction.ts';
import { listEntityRowsTrx, resolveIdentityFilters, type EntityListFilters } from './list-filters.ts';

export async function listEpicsTrx(trx: Transaction<Database>, schema: string, filters: EntityListFilters, limit: number, ids?: ReadonlySet<string>) {
  const resolvedFilters = await resolveIdentityFilters(trx, filters, [['projectId', 'project'], ['prdId', 'prd']]);
  return listEntityRowsTrx(taskmgrTrx(trx, schema).selectFrom('epics').selectAll(), 'epic', 'id', resolvedFilters, limit, ids);
}
export const listEpics = unwrapTransaction(listEpicsTrx);

export async function getEpicByIdTrx(trx: Transaction<Database>, schema: string, epicId: string) {
  return taskmgrTrx(trx, schema).selectFrom('epics').selectAll().where('id', '=', epicId).executeTakeFirst();
}
export const getEpicById = unwrapTransaction(getEpicByIdTrx);
