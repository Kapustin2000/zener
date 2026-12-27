// Product registry bootstrap. Postgres is the sole runtime authority after S21 cutover.
// This synchronous bridge exists because the CLI command boundary is synchronous;
// registry persistence and migration use pg in db/repositories/registry-sql.ts.

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolvePostgresConnection, describeTarget } from '#src/store/adapters/postgres-connection.ts';
import { productRegistryTable } from '#src/store/repositories/registry-sql.ts';
import { createProductRegistry } from './product-registry.ts';
import type { Product, ProductRegistry, ProductStatus, RegistryBootstrapResult } from './types.ts';
export type { RegistryBootstrapSuccess, RegistryPostgresRefusal, RegistryBootstrapResult } from './types.ts';

export class RegistryPostgresUnavailableError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'RegistryPostgresUnavailableError';
  }
}

function decodeRows(raw: string): ProductRegistry {
  const rows: unknown = JSON.parse(raw.trim() || '[]');
  if (!Array.isArray(rows)) throw new Error('result is not an array');
  const products: Product[] = rows.map((row: unknown) => {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) throw new Error('row is not an object');
    const value = row as Record<string, unknown>;
    const status = value.status;
    if (typeof value.id !== 'string' || typeof value.repositoryPath !== 'string' ||
        typeof value.remote !== 'string' || typeof value.stateRoot !== 'string' ||
        (status !== 'active' && status !== 'paused' && status !== 'disabled') ||
        typeof value.policy !== 'object' || value.policy === null || Array.isArray(value.policy)) {
      throw new Error('row does not match Product');
    }
    return { id: value.id, repositoryPath: value.repositoryPath, remote: value.remote,
      stateRoot: value.stateRoot, status: status as ProductStatus, policy: value.policy as Product['policy'] };
  });
  return createProductRegistry(products);
}

/** Load Postgres and refuse loudly on every database or decoding failure. */
export function bootstrapRegistry(_legacyFilePath?: string): RegistryBootstrapResult {
  let resolved;
  try {
    resolved = resolvePostgresConnection();
    const query = `select coalesce(jsonb_agg(to_jsonb(r) order by "id"), '[]'::jsonb) as registry from (select "id", "repositoryPath", remote, "stateRoot", status, policy from ${productRegistryTable()}) r`;
    const script = `import { Client } from 'pg';\nconst c = new Client(JSON.parse(process.env.ZENER_REGISTRY_TARGET));\ntry { await c.connect(); const r = await c.query(process.env.ZENER_REGISTRY_QUERY); process.stdout.write(JSON.stringify(r.rows[0]?.registry ?? [])); } finally { await c.end(); }`;
    // `import 'pg'` inside --eval resolves from the child's cwd. Pin cwd to the harness root so the
    // registry bootstrap works from any project directory (e.g. core), not only the harness checkout.
    const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: fileURLToPath(new URL('../../../', import.meta.url)), encoding: 'utf8', env: { ...process.env, ZENER_REGISTRY_TARGET: JSON.stringify({ ...resolved.target, connectionTimeoutMillis: resolved.target.connectTimeoutMs, statement_timeout: resolved.target.statementTimeoutMs }), ZENER_REGISTRY_QUERY: query }, timeout: resolved.target.connectTimeoutMs + resolved.target.statementTimeoutMs,
    });
    return { ok: true, value: decodeRows(output) };
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    const target = resolved === undefined ? 'unresolved Postgres target' : describeTarget(resolved.target);
    return { ok: false, code: 'REGISTRY_POSTGRES_UNAVAILABLE',
      reason: `REGISTRY_POSTGRES_UNAVAILABLE: Product registry bootstrap refused at ${target}: ${reason}` };
  }
}
