// One file per table: `taskmgr.story`. See project.ts's
// header for the `taskmgrTrx`/typed-builder rationale shared by every file in this directory.
import type { Insertable, Transaction } from 'kysely';
import type { Database } from '#src/store/index.ts';
import { taskmgrTrx } from './schema.ts';
import type { TaskmgrDB } from './types.ts';
import { unwrapTransaction } from '#src/store/kysely/utils/unwrap-transaction.ts';
import { listEntityRowsTrx, resolveIdentityFilters, type EntityListFilters } from './list-filters.ts';

export async function listStoriesTrx(trx: Transaction<Database>, schema: string, filters: EntityListFilters, limit: number, ids?: ReadonlySet<string>) {
  const resolvedFilters = await resolveIdentityFilters(trx, filters, [['projectId', 'project'], ['prdId', 'prd'], ['epicId', 'epic']]);
  return listEntityRowsTrx(taskmgrTrx(trx, schema).selectFrom('stories').selectAll(), 'story', 'id', resolvedFilters, limit, ids);
}
export const listStories = unwrapTransaction(listStoriesTrx);

export async function getStoryByIdTrx(trx: Transaction<Database>, schema: string, storyId: string) {
  return taskmgrTrx(trx, schema).selectFrom('stories').selectAll().where('id', '=', storyId).executeTakeFirst();
}
export const getStoryById = unwrapTransaction(getStoryByIdTrx);
