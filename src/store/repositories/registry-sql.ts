import { Client } from 'pg';
import type { Product, ProductRegistry, ProductStatus } from '#src/gateway/registry/types.ts';
import { createProductRegistry, listProducts } from '#src/gateway/registry/product-registry.ts';
import { assertWritableSchema } from '#src/store/production-schema-guard.ts';

export const PRODUCT_REGISTRY_TABLE = 'products';

/** The registry's default namespace when `ZENER_REGISTRY_SCHEMA` is unset: Postgres resolves an unqualified name via the connection's search_path, which is `public` for every documented deployment here. */
export const DEFAULT_REGISTRY_SCHEMA = 'public';

/**
 * Optional isolated namespace; invalid values fail closed rather than falling back to public.
 * Used by BOTH reads and writes — deliberately not guarded here (see
 * production-schema-guard.ts's header): registry-bootstrap.test.ts intentionally reads the
 * real, unqualified (production) registry, read-only. Every WRITE call site in this file
 * calls `assertWritableSchema(registryTargetSchema())` itself, before touching Postgres.
 */
export function productRegistryTable(): string {
  const schema = process.env.ZENER_REGISTRY_SCHEMA;
  if (schema === undefined) return PRODUCT_REGISTRY_TABLE;
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('ZENER_REGISTRY_SCHEMA_INVALID');
  return `"${schema}".${PRODUCT_REGISTRY_TABLE}`;
}

/** The registry schema a write is about to target: the validated override, or `public` when unset (see DEFAULT_REGISTRY_SCHEMA). */
export function registryTargetSchema(): string {
  const schema = process.env.ZENER_REGISTRY_SCHEMA;
  if (schema === undefined) return DEFAULT_REGISTRY_SCHEMA;
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('ZENER_REGISTRY_SCHEMA_INVALID');
  return schema;
}

/**
 * Product ids are owner-assigned slugs. No column has a default: absence is not a product.
 * Columns are camelCase (migration 20260924180000_camelcase_columns) and must stay
 * double-quoted in every raw statement here; Postgres folds an unquoted identifier to lowercase.
 */
export const PRODUCT_REGISTRY_SQL = `
create table if not exists ${PRODUCT_REGISTRY_TABLE} (
  "id" text not null,
  "repositoryPath" text not null,
  remote text not null,
  "stateRoot" text not null,
  status text not null constraint product_registry_status_check check (status in ('active', 'paused', 'disabled')),
  policy jsonb not null,
  "companyId" text,
  constraint products_id_key unique nulls not distinct ("id"),
  constraint products_companyId_fkey foreign key ("companyId") references companies("id") on delete restrict
);
`;

export interface RegistrySqlClient {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: readonly Record<string, unknown>[] }>;
}


export async function ensureProductRegistryTable(client: RegistrySqlClient): Promise<void> {
  assertWritableSchema(registryTargetSchema());
  await client.query(PRODUCT_REGISTRY_SQL.replace(`create table if not exists ${PRODUCT_REGISTRY_TABLE}`, `create table if not exists ${productRegistryTable()}`));
}

/**
 * Insert one row, unvalidated against the `Product` type — used by
 * src/gateway/taskmgr/create-entity.ts (`taskmgr product create`, taskmgr
 * split). This table's own CHECK constraint (see PRODUCT_REGISTRY_SQL above) only allows
 * lowercase 'active'|'paused'|'disabled'; the caller default and `--status` validation were
 * fixed to match (TASK cli-bugs.2) after an uppercase 'ACTIVE' default — inherited from the
 * old harness/application/taskmgr/repository.ts this module replaced — made every
 * `product create` without an explicit `--status` fail this constraint.
 */
export async function insertProductRegistryRow(
  client: RegistrySqlClient,
  row: { productId: string | undefined; repositoryPath: string | undefined; remote: string; stateRoot: string | undefined; status: string; policy: unknown },
): Promise<void> {
  assertWritableSchema(registryTargetSchema());
  await client.query(
    `insert into ${productRegistryTable()}
      ("id", "repositoryPath", remote, "stateRoot", status, policy)
     values ($1, $2, $3, $4, $5, $6::jsonb)`,
    [row.productId, row.repositoryPath, row.remote, row.stateRoot, row.status, JSON.stringify(row.policy)],
  );
}

