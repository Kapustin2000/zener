// Disposable, migration-backed schema: the real src/prisma/migrations chain applied to a
// throwaway schema instead of `public`. Used by `admin disposable-bootstrap` and by tests.
//
// Migrations write unquoted `public.` qualifiers only. The rewrite below retargets exactly that
// form, so a quoted `"public"` or a bare `'public'` literal is refused: it would otherwise reach
// the live schema silently.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRODUCTION_SCHEMAS } from '../production-schema-guard.ts';
import type { SchemaQueryable } from './types.ts';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../prisma/migrations', import.meta.url));

/** Migration directory names in apply order. */
export function migrationNames(): string[] {
  return readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/** Refuses an unsafe identifier or a live schema name as a disposable target. */
export function assertDisposableSchemaName(name: string): void {
  if (!/^[a-z_][a-z0-9_]*$/.test(name) || PRODUCTION_SCHEMAS.has(name)) {
    throw new Error(`DISPOSABLE_SCHEMA_INVALID: "${name}" is not a safe, non-production schema name`);
  }
}

/** One migration's SQL retargeted from `public` to `schema`. */
export function disposableMigrationSql(sql: string, schema: string): string {
  assertDisposableSchemaName(schema);
  const executable = sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  if (/["']public["']/i.test(executable)) {
    throw new Error('QUOTED_SCHEMA_IN_MIGRATION: use the unquoted public. qualifier; a quoted one would reach the live schema');
  }
  return executable.replace(/\bpublic\./g, `${schema}.`);
}

/** Create `schema` and apply every migration to it. Refuses if the schema already exists. */
export async function createDisposableSchema(client: SchemaQueryable, schema: string): Promise<void> {
  assertDisposableSchemaName(schema);
  await client.query(`create schema "${schema}"`);
  for (const name of migrationNames()) {
    await client.query(disposableMigrationSql(readFileSync(join(MIGRATIONS_DIR, name, 'migration.sql'), 'utf8'), schema));
  }
}

export async function dropDisposableSchema(client: SchemaQueryable, schema: string): Promise<void> {
  assertDisposableSchemaName(schema);
  await client.query(`drop schema if exists "${schema}" cascade`);
}
