// Typed Kysely reads for `product_registry`, added for `src/gateway/taskmgr/read-entity.ts`
// (`taskmgr product list`/`show` previously threw NOT_A_TABLE — `product`
// had no branch there at all). registry-sql.ts (raw pg.Client, predates this lane and keeps its
// own style per create-entity.ts's header) owns writes and file/DB reconciliation; this file is
// its Kysely twin for reads only, following the taskmgr/*.ts repository convention (function
// repositories, a `*Trx` twin plus `unwrapTransaction`).
//
// Unlike taskmgr/schema.ts's `taskmgrTrx` (which re-qualifies a schema-PREFIXED generated key,
// "taskmgr.project", to a runtime schema), the generated `Database['product_registry']`
// key is already bare — matching `productRegistryTable()`'s own bare-name default — so no
// key-remapping cast is needed here: `.withSchema(schema)` is applied directly to the caller's
// `Transaction<Database>` when `ZENER_REGISTRY_SCHEMA` is set, and skipped (leaving resolution to
// the connection's search_path) when it is not, exactly matching `productRegistryTable()`.
import type { Transaction } from 'kysely';
import type { Database } from '../index.ts';
import { env } from '#src/config/env.ts';
import { unwrapTransaction } from '../kysely/utils/unwrap-transaction.ts';
import { listEntityRowsTrx, type EntityListFilters } from './taskmgr/list-filters.ts';

/** Same validation as registry-sql.ts's `productRegistryTable()`; undefined leaves the table unqualified. */
export function registrySchema(): string | undefined {
  const schema = env.registry.schema;
  if (schema === undefined) return undefined;
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('ZENER_REGISTRY_SCHEMA_INVALID');
  return schema;
}

function registryTrx(trx: Transaction<Database>) {
  const schema = registrySchema();
  return schema === undefined ? trx : trx.withSchema(schema);
}

export async function listProductRegistryTrx(trx: Transaction<Database>, filters: EntityListFilters, limit: number) {
  return listEntityRowsTrx(registryTrx(trx).selectFrom('products').selectAll(), 'product', 'id', filters, limit);
}
export const listProductRegistry = unwrapTransaction(listProductRegistryTrx);

export async function getProductRegistryByIdTrx(trx: Transaction<Database>, productId: string) {
  return registryTrx(trx).selectFrom('products').selectAll().where('id', '=', productId).executeTakeFirst();
}
export const getProductRegistryById = unwrapTransaction(getProductRegistryByIdTrx);
