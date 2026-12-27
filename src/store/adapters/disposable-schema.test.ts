import { afterAll, beforeAll, expect, test } from '@jest/globals';
import pg from 'pg';
import { pgClientOptionsFromTarget, resolvePostgresConnection } from './postgres-connection.ts';
import { assertDisposableSchemaName, createDisposableSchema, disposableMigrationSql, dropDisposableSchema } from './disposable-schema.ts';

const schema = `zener_disposable_test_${process.pid.toString(36)}_${Date.now().toString(36)}`;
let client: pg.Client;

beforeAll(async () => {
  client = new pg.Client(pgClientOptionsFromTarget(resolvePostgresConnection().target));
  await client.connect();
  await createDisposableSchema(client, schema);
});
afterAll(async () => {
  await dropDisposableSchema(client, schema);
  await client.end();
});

test('the baseline migration builds the complete schema and leaves public empty', async () => {
  const count = async (name: string) => (await client.query(
    'select count(*)::int as n from information_schema.tables where table_schema = $1', [name])).rows[0].n;
  expect(await count(schema)).toBeGreaterThan(25);
  expect(await count('public')).toBe(0);
});

test('identity rows are append-only', async () => {
  await client.query(`insert into ${schema}.identity_values (dimension, presence, value) values ('agent', 'SUPPLIED', 'a')`);
  await expect(client.query(`update ${schema}.identity_values set value = 'b'`)).rejects.toThrow(/append_only_violation/);
  await expect(client.query(`delete from ${schema}.identity_values`)).rejects.toThrow(/append_only_violation/);
});

test('live schema names and quoted public qualifiers are refused', () => {
  expect(() => assertDisposableSchemaName('public')).toThrow(/DISPOSABLE_SCHEMA_INVALID/);
  expect(() => disposableMigrationSql('alter table "public".tasks add x int', schema)).toThrow(/QUOTED_SCHEMA_IN_MIGRATION/);
  expect(disposableMigrationSql('-- "public" in a comment\nselect * from public.tasks', schema)).toContain(`${schema}.tasks`);
});
