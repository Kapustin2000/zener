// One file per table: `taskmgr.prd`. See project.ts's
// header for the `taskmgrTrx`/typed-builder rationale shared by every file in this directory.
import type { Insertable, Transaction } from 'kysely';
import type { Database } from '#src/store/index.ts';
import { taskmgrTrx } from './schema.ts';
import type { TaskmgrDB } from './types.ts';
import { unwrapTransaction } from '#src/store/kysely/utils/unwrap-transaction.ts';
import { listEntityRowsTrx, resolveIdentityFilters, type EntityListFilters } from './list-filters.ts';

export async function listPrdsTrx(trx: Transaction<Database>, schema: string, filters: EntityListFilters, limit: number, ids?: ReadonlySet<string>) {
  // PRDs store their project parent as the numeric identity surrogate, while the CLI accepts
  // the supplied project id. Resolve the filter through the same identity table used by create.
  const resolvedFilters = await resolveIdentityFilters(trx, filters, [['projectId', 'project']]);
  return listEntityRowsTrx(taskmgrTrx(trx, schema).selectFrom('prds').selectAll(), 'prd', 'id', resolvedFilters, limit, ids);
}
export const listPrds = unwrapTransaction(listPrdsTrx);

export async function getPrdByIdTrx(trx: Transaction<Database>, schema: string, prdId: string) {
  return taskmgrTrx(trx, schema).selectFrom('prds').selectAll().where('id', '=', prdId).executeTakeFirst();
}
export const getPrdById = unwrapTransaction(getPrdByIdTrx);
