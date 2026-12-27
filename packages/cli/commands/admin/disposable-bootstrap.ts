// `admin disposable-bootstrap` / `admin disposable-teardown`: a migration-backed Postgres
// sandbox for trying the engine without touching the live schema. Schema selection is
// environment-only, so bootstrap prints the exact exports to use. It creates neither a product
// nor a Herdr workspace.
import { Client } from 'pg';
import type { Command, CommandContext } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { assertDisposableSchemaName, createDisposableSchema, dropDisposableSchema } from '../../../../src/store/adapters/disposable-schema.ts';
import { pgClientOptionsFromTarget, resolvePostgresConnection } from '../../../../src/store/adapters/postgres-connection.ts';

export const DISPOSABLE_BOOTSTRAP_FLAG_SPEC = { value: ['name'], boolean: ['json'] } as const;
export const DISPOSABLE_TEARDOWN_FLAG_SPEC = { value: ['schema'], boolean: ['json'] } as const;

const PREFIX = 'zener_disposable_';
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function schemaNameFor(name: string): string {
  const tag = name.toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 24);
  return `${PREFIX}${tag}_${process.pid.toString(36)}_${Date.now().toString(36)}`;
}

export const disposableBootstrap: Command = async (ctx: CommandContext) => {
  const parsed = parseFlags(ctx.argv, DISPOSABLE_BOOTSTRAP_FLAG_SPEC);
  if ('error' in parsed) { ctx.stderr(`harness admin disposable-bootstrap: ${parsed.error}`); return { exitCode: 2 }; }
  const name = parsed.parsed.flags.get('name');
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(name)) {
    ctx.stderr('harness admin disposable-bootstrap: --name is required (e.g. --name demo); letters/digits/hyphen/underscore only');
    return { exitCode: 2 };
  }
  const schema = schemaNameFor(name);
  const client = new Client(pgClientOptionsFromTarget(resolvePostgresConnection().target));
  try {
    await client.connect();
    await createDisposableSchema(client, schema);
  } catch (error) {
    await dropDisposableSchema(client, schema).catch(() => undefined);
    ctx.stderr(`harness admin disposable-bootstrap: migration failed: ${messageOf(error)}`);
    return { exitCode: 1 };
  } finally {
    await client.end().catch(() => undefined);
  }
  const exports = {
    ZENER_STORE_AUTHORITY: 'postgres',
    ZENER_STORE_SCHEMA: schema,
    ZENER_TASKMGR_SCHEMA: schema,
    ZENER_REGISTRY_SCHEMA: schema,
  };
  if (parsed.parsed.flags.has('json')) {
    ctx.stdout(JSON.stringify({ outcome: 'created', schema, ...exports }));
  } else {
    ctx.stdout('# disposable schema created; export these before running the harness:');
    for (const [key, value] of Object.entries(exports)) ctx.stdout(`export ${key}=${value}`);
    ctx.stdout(`# teardown: node packages/cli/harness.ts admin disposable-teardown --schema ${schema}`);
  }
  return { exitCode: 0 };
};

export const disposableTeardown: Command = async (ctx: CommandContext) => {
  const parsed = parseFlags(ctx.argv, DISPOSABLE_TEARDOWN_FLAG_SPEC);
  if ('error' in parsed) { ctx.stderr(`harness admin disposable-teardown: ${parsed.error}`); return { exitCode: 2 }; }
  const schema = parsed.parsed.flags.get('schema');
  if (typeof schema !== 'string' || !schema.startsWith(PREFIX)) {
    ctx.stderr(`harness admin disposable-teardown: --schema is required (the exact ${PREFIX}* value disposable-bootstrap printed)`);
    return { exitCode: 2 };
  }
  try { assertDisposableSchemaName(schema); } catch (error) {
    ctx.stderr(`harness admin disposable-teardown: ${messageOf(error)}`);
    return { exitCode: 2 };
  }
  const client = new Client(pgClientOptionsFromTarget(resolvePostgresConnection().target));
  try {
    await client.connect();
    await dropDisposableSchema(client, schema);
  } catch (error) {
    ctx.stderr(`harness admin disposable-teardown: ${messageOf(error)}`);
    return { exitCode: 1 };
  } finally {
    await client.end().catch(() => undefined);
  }
  ctx.stdout(parsed.parsed.flags.has('json') ? JSON.stringify({ outcome: 'dropped', schema }) : `dropped schema ${schema}`);
  return { exitCode: 0 };
};
