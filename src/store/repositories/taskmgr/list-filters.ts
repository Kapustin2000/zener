// Shared internal helper for the five entity list*Trx functions (project/prd/epic/story/task).
// Byte-identical port of the filter-to-column map from the old
// harness/application/taskmgr/repository.ts `list()`: every defined filter key is applied to
// the SAME column name regardless of whether the target table actually has that column — a
// pre-existing gap (e.g. filtering `task` list by `projectId` would fail at the database,
// since `task` has no such column), preserved here rather than fixed, per the
// parity-preserving split. Because that column name (and the order-by column) is genuinely
// dynamic here (computed from `kind`, shared across five differently-shaped tables), this
// helper takes an already-built, per-table-concrete query (`selectFrom('task').selectAll()`
// etc. — each call site is fully typed) and applies WHERE/ORDER BY/LIMIT to it generically,
// using Kysely's documented dynamic-reference pattern for those two columns —
// `.where(sql.ref(column), '=', value)` (see the `where()` doc comment in
// node_modules/kysely/dist/query-builder/select-query-builder.d.ts) — never a raw SQL string.
import { sql, type SelectQueryBuilder, type Transaction } from 'kysely';
import type { Database } from '#src/store/index.ts';
import { identityIdTrx } from './identity.ts';
import type { EntityListFilters } from './types.ts';

export type { EntityListFilters } from './types.ts';

// Same iteration order as the CLI's filter object literal (cli/commands/taskmgr.ts), preserved
// for a stable (if immaterial to correctness) WHERE-clause condition order.
const FILTER_KEYS = ['productId', 'projectId', 'prdId', 'epicId', 'storyId', 'status', 'priority'] as const;

// camelCase column rename (migration 20260924180000_camelcase_columns): an entity's own key
// column is now `id`, so a filter naming the listed entity itself (project list --project-id,
// prd list --prd-id) targets `id` — the column the snake-era `project_id`/`prd_id` filter hit.
// Every other key keeps its pre-rename target column, under its new name.
function filterColumn(kind: string, key: (typeof FILTER_KEYS)[number]): string {
  if (key === 'projectId') return kind === 'project' ? 'id' : 'projectIdentityId';
  if (key === 'prdId') return kind === 'prd' ? 'id' : 'prdIdentityId';
  if (key === 'productId') return kind === 'product' ? 'id' : 'productId';
  if (key === 'epicId') return kind === 'epic' ? 'id' : 'epicIdentityId';
  if (key === 'storyId') return kind === 'story' ? 'id' : 'storyIdentityId';
  return key;
}

/** Resolve supplied parent ids to the bigint identity surrogates stored by child tables. */
export async function resolveIdentityFilters(
  trx: Transaction<Database>,
  filters: EntityListFilters,
  resolutions: ReadonlyArray<readonly [keyof EntityListFilters, string]>,
): Promise<EntityListFilters> {
  const resolved = { ...filters };
  for (const [key, dimension] of resolutions) {
    const value = filters[key];
    if (value === undefined) continue;
    resolved[key] = (await identityIdTrx(trx, dimension, value)) ?? '-1';
  }
  return resolved;
}

/** Applies `where <col> = <value>` per supplied filter, then `order by <orderKey> limit <limit>`. */
export async function listEntityRowsTrx<DB, TB extends keyof DB, O>(
  query: SelectQueryBuilder<DB, TB, O>,
  kind: string,
  orderKey: string,
  filters: EntityListFilters,
  limit: number,
  ids?: ReadonlySet<string>,
): Promise<O[]> {
  // Kysely renders an empty `in` list as `in ()`, which PostgreSQL rejects. An
  // empty product-derived id set is a valid no-match result, so avoid querying.
  if (ids !== undefined && ids.size === 0) return [];
  let q = query;
  if (ids !== undefined) {
    q = q.where(sql.ref('id'), 'in', [...ids]) as typeof q;
  }
  for (const key of FILTER_KEYS) {
    const value = filters[key];
    if (value === undefined) continue;
    q = q.where(sql.ref(filterColumn(kind, key)), '=', value) as typeof q;
  }
  const rows = await q.orderBy(sql.ref(orderKey)).limit(limit).execute();
  return rows;
}
