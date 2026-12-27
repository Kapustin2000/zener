// Moved from harness/persistence/postgres/postgres-connection.ts (S25/S26 db
// restructure, FILE 6). Target: src/store/adapters/
// (thin technology boundary), matching postgres-schema.ts — this file has no domain
// entity/class shape of its own; it is the connection-resolution primitive
// those adapters (and src/store/pool.ts's DbPool) are built ON TOP OF.
//
// KYSELY CONVERSION DECISION: NOT converted, and not a candidate — converting
// it would be backwards. src/store/pool.ts's DbPool already imports
// resolvePostgresConnection()/pgClientOptionsFromTarget() from this file to
// build the one shared pg.Pool; this file cannot depend on DbPool/Kysely in
// return without a circular dependency. Its one query-ish function,
// connectLiveSchema(), is a self-contained, disposable-schema live-DDL proof
// helper (creates a fresh one-shot pg.Client, applies POSTGRES_SCHEMA_SQL to
// a throwaway namespace, drops it on close()) — not a production query path,
// and routing it through the shared pool would defeat its whole purpose
// (proving the schema DDL from a clean, isolated connection every time).
//
// Live-Postgres connection helper for server-side proof lanes
// (). Production importers now include cli/commands/
// {leaf-consumer,watchdog,watchdog-consumer}.ts, src/store/pool.ts, and
// several src/gateway/* modules (see this commit's importer list).
//
// Credentials: the defaults are the documented NON-SECRET local-dev defaults
// committed in infrastructure/README.md (localhost-only Docker container on
// 127.0.0.1:15432, user/db `zener`). Nothing beyond those public local-dev
// defaults is committed; real deployments must override via ZENER_PG_*.
// describeTarget() never includes the password, so skip reasons, logs and
// reports stay credential-free.
//
// JSONL remains runtime authority: this helper never reads or writes JSONL and
// never mutates anything outside the fresh per-run schema namespace it creates
// (unique name, dropped again on close()).
//
// TIMEOUT UNITS — all MILLISECONDS, and each unit is behaviourally
// sanity-checked by src/store/adapters/postgres-live-schema.test.ts:
// - connectionTimeoutMillis (pg Client option)       -> blackhole-connect test
// - statement_timeout       (Postgres session param) -> pg_sleep-cancel test
// - node:test per-test `timeout` option              -> see the same suite
import { Client } from 'pg';
import type { Env, LiveSchemaHandle } from './types.ts';
export type { Env, LiveSchemaHandle } from './types.ts';
import {
  POSTGRES_SCHEMA_MIN_MAJOR_VERSION,
  POSTGRES_SCHEMA_SQL,
  postgresMajorSatisfiesSchema,
} from './postgres-schema.ts';

/** MILLISECONDS. pg gives up connecting after this long (unit proven in tests). */
export const CONNECT_TIMEOUT_MS = 3000;

/** MILLISECONDS. The server cancels any single statement after this long. */
export const STATEMENT_TIMEOUT_MS = 8000;

export interface LivePostgresTarget {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  connectTimeoutMs: number; // MILLISECONDS
  statementTimeoutMs: number; // MILLISECONDS
  searchPath?: string;
}

function positiveIntFromEnv(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// ---------------------------------------------------------------------------
// UNIFIED Postgres connection resolution ().
//
// Historical defect: the report read path resolved via ZENER_PG_* here while
// the watchdog paths resolved via ZENER_DATABASE_URL (defaulting to the
// hardcoded local-dev string). An operator could repoint one subsystem at a
// different database and silently leave the other on defaults — both looking
// healthy while serving different stores. EVERY consumer must now go through
// resolvePostgresConnection() below; there is no second resolution path.
//
// Documented precedence (single path, both forms accepted):
//   1. ZENER_DATABASE_URL (a postgres:// or postgresql:// URL) supplies each
//      component it contains; components it OMITS fall back exactly like the
//      corresponding ZENER_PG_* variable (same defaults).
//   2. ZENER_PG_HOST / ZENER_PG_PORT / ZENER_PG_USER / ZENER_PG_PASSWORD /
//      ZENER_PG_DATABASE fill the remaining components.
//   3. Anything neither form sets keeps the documented local-dev defaults
//      (127.0.0.1:15432, user/db `zener`, password `zener_local_dev`) —
//      unchanged; this is a consolidation, not a re-configuration.
//   4. If BOTH forms set the SAME component to DIFFERENT values the resolver
//      REFUSES with PostgresTargetConflictError naming both variables — it
//      never silently prefers one. (When they agree the URL form wins, which
//      is indistinguishable in effect.)
// Timeout knobs are not URL-addressable and stay ZENER_PG_*-only.
// The URL is refused outright if it carries query parameters or a fragment:
// silently dropping e.g. ?sslmode=... while rebuilding the wire string would
// recreate the same silent-divergence hazard.
// ---------------------------------------------------------------------------

/** Malformed or unsupported ZENER_DATABASE_URL (named so failures are greppable). */
export class PostgresTargetConfigError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'PostgresTargetConfigError';
  }
}

/** ZENER_DATABASE_URL and an ZENER_PG_* variable set the same component differently. */
export class PostgresTargetConflictError extends PostgresTargetConfigError {
  constructor(message: string) {
    super(message);
    this.name = 'PostgresTargetConflictError';
  }
}

/** Where the resolved settings came from — printed by the watchdog so operators can CHECK. */
export type PostgresTargetSource = 'url' | 'parts' | 'default';

export interface ResolvedPostgresConnection {
  target: LivePostgresTarget;
  /** Canonical wire form for pg: postgresql://user:password@host:port/database */
  connectionString: string;
  source: PostgresTargetSource;
}

interface ParsedDatabaseUrl {
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
}

/** Parse ONLY the coordinate components; anything absent is simply omitted. */
function parseDatabaseUrl(rawUrl: string): ParsedDatabaseUrl {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch (err) {
    throw new PostgresTargetConfigError(
      `ZENER_DATABASE_URL is not a parseable connection URL (expected postgres://user:password@host:port/database); ` +
        `refusing to ignore it — an ignored database setting is how the two-subsystem drift started`,
      err,
    );
  }
  if (!/^postgres(?:ql)?$/.test(url.protocol.replace(':', ''))) {
    throw new PostgresTargetConfigError(
      `ZENER_DATABASE_URL must use the postgres:// or postgresql:// scheme, got "${url.protocol}"`,
    );
  }
  if (url.search !== '' || url.hash !== '') {
    throw new PostgresTargetConfigError(
      `ZENER_DATABASE_URL carries query parameters or a fragment; the unified resolver cannot honour them ` +
        `(they would be silently dropped from the rebuilt connection string) — move them into ZENER_PG_* or remove them`,
    );
  }
  const parsed: ParsedDatabaseUrl = {};
  if (url.hostname !== '') parsed.host = url.hostname;
  if (url.port !== '') {
    const port = Number(url.port);
    if (!Number.isSafeInteger(port) || port <= 0) {
      throw new PostgresTargetConfigError(`ZENER_DATABASE_URL has an invalid port: "${url.port}"`);
    }
    parsed.port = port;
  }
  if (url.username !== '') parsed.user = safeDecode('username', url.username);
  if (url.password !== '') parsed.password = safeDecode('password', url.password);
  const pathname = url.pathname.replace(/^\//, '');
  if (pathname !== '') {
    if (pathname.includes('/')) {
      throw new PostgresTargetConfigError(
        `ZENER_DATABASE_URL database name must be a single path segment, got "${url.pathname}"`,
      );
    }
    parsed.database = safeDecode('database', pathname);
  }
  return parsed;
}

function safeDecode(label: string, value: string): string {
  try {
    return decodeURIComponent(value);
  } catch (err) {
    throw new PostgresTargetConfigError(`ZENER_DATABASE_URL ${label} is not valid percent-encoding`, err);
  }
}

/**
 * THE single Postgres connection resolution path for every consumer (report
 * read path, watchdog sender, live-schema lanes). Throws named config errors
 * rather than silently preferring one convention.
 */
export function resolvePostgresConnection(env: Env = process.env): ResolvedPostgresConnection {
  const rawUrl = env.ZENER_DATABASE_URL;
  const url = rawUrl === undefined || rawUrl === '' ? null : parseDatabaseUrl(rawUrl);

  const partOrUndefined = (value: string | undefined): string | undefined =>
    value === undefined || value === '' ? undefined : value;
  const parts = {
    host: partOrUndefined(env.ZENER_PG_HOST),
    user: partOrUndefined(env.ZENER_PG_USER),
    password: partOrUndefined(env.ZENER_PG_PASSWORD),
    database: partOrUndefined(env.ZENER_PG_DATABASE),
  };
  // NaN = not usefully set (unset or garbage — garbage fails closed to the
  // fallback chain, exactly as positiveIntFromEnv always behaved).
  const partsPort = positiveIntFromEnv(env.ZENER_PG_PORT, Number.NaN);

  if (url !== null) {
    const conflicts: string[] = [];
    if (url.host !== undefined && parts.host !== undefined && url.host !== parts.host) {
      conflicts.push(`ZENER_PG_HOST=${parts.host}`);
    }
    if (url.port !== undefined && !Number.isNaN(partsPort) && url.port !== partsPort) {
      conflicts.push(`ZENER_PG_PORT=${partsPort}`);
    }
    if (url.user !== undefined && parts.user !== undefined && url.user !== parts.user) {
      conflicts.push(`ZENER_PG_USER=${parts.user}`);
    }
    if (url.password !== undefined && parts.password !== undefined && url.password !== parts.password) {
      conflicts.push('ZENER_PG_PASSWORD=<a different password>');
    }
    if (url.database !== undefined && parts.database !== undefined && url.database !== parts.database) {
      conflicts.push(`ZENER_PG_DATABASE=${parts.database}`);
    }
    if (conflicts.length > 0) {
      // Credential-free on BOTH sides (describeTarget never prints a password):
      // the misconfiguration is named loudly, the secret is not.
      throw new PostgresTargetConflictError(
        `Zener database target conflict: ZENER_DATABASE_URL resolves to ${describeTargetFromComponents(url)} ` +
          `but ${conflicts.join(', ')} ${conflicts.length === 1 ? 'says' : 'say'} otherwise — refusing to pick one ` +
          `silently (this is how the watchdog ended up on a different database than the report read path). ` +
          `Fix or unset one of the two conventions; when they agree, ZENER_DATABASE_URL wins.`,
      );
    }
  }

  const target: LivePostgresTarget = {
    host: url?.host ?? parts.host ?? '127.0.0.1',
    port: url?.port ?? (Number.isNaN(partsPort) ? 15432 : partsPort),
    user: url?.user ?? parts.user ?? 'zener',
    password: url?.password ?? parts.password ?? 'zener_local_dev',
    database: url?.database ?? parts.database ?? 'zener',
    connectTimeoutMs: positiveIntFromEnv(env.ZENER_PG_CONNECT_TIMEOUT_MS, CONNECT_TIMEOUT_MS),
    statementTimeoutMs: positiveIntFromEnv(env.ZENER_PG_STATEMENT_TIMEOUT_MS, STATEMENT_TIMEOUT_MS),
    searchPath: env.ZENER_PG_SEARCH_PATH,
  };
  const source: PostgresTargetSource = url !== null ? 'url' : Object.values(parts).some((v) => v !== undefined) || !Number.isNaN(partsPort) ? 'parts' : 'default';
  return { target, connectionString: connectionStringFromTarget(target), source };
}

/** Credential-free description of URL components (no password — same rule as describeTarget). */
function describeTargetFromComponents(components: ParsedDatabaseUrl): string {
  return `postgres://${components.user ?? 'zener'}@${components.host ?? '127.0.0.1'}:${components.port ?? 15432}/${components.database ?? 'zener'}`;
}

/** Canonical wire form for pg. The single place a wire string is built. */
export function connectionStringFromTarget(target: LivePostgresTarget): string {
  // encodeURIComponent covers userinfo special characters; a bare IPv6 host
  // would need brackets, which no documented deployment here uses (fail loudly
  // at connect time rather than guess).
  return `postgresql://${encodeURIComponent(target.user)}:${encodeURIComponent(target.password)}@${target.host}:${target.port}/${target.database}`;
}

/** Connection target from the environment; falls back to the documented local-dev defaults. */
export function livePostgresTargetFromEnv(env: Env = process.env): LivePostgresTarget {
  return resolvePostgresConnection(env).target;
}

/**
 * every harness connection names itself in pg_stat_activity.application_name so the
 * Store's callers can be counted. ZENER_PG_APPLICATION_NAME overrides; otherwise
 * `zener:<entrypoint>[:<verb words>]` from argv (flags and values dropped), max 63 bytes (Postgres limit).
 */
export function harnessApplicationName(argv: readonly string[] = process.argv, env: Env = process.env): string {
  const explicit = env.ZENER_PG_APPLICATION_NAME;
  const clean = (v: string): string => v.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 63);
  if (explicit !== undefined && explicit !== '') return clean(explicit);
  const entry = (argv[1] ?? 'node').split('/').pop()!.replace(/\.[cm]?[jt]s$/, '');
  const words: string[] = [];
  for (const a of argv.slice(2)) {
    if (a.startsWith('-')) break;
    if (!/^[a-z][a-z0-9-]*$/.test(a) || words.length >= 3) break;
    words.push(a);
  }
  // Optional caller tag (e.g. a dispatcher): `...:census:dispatch`. Truncation keeps the verb words first.
  const tag = env.ZENER_PG_APPLICATION_TAG;
  return clean(['zener', entry, ...words, ...(tag !== undefined && tag !== '' ? [tag] : [])].join(':'));
}

/** The exact options handed to pg's Client — the millisecond wiring is asserted in tests. */
export function pgClientOptionsFromTarget(target: LivePostgresTarget): {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  connectionTimeoutMillis: number;
  statement_timeout: number;
  application_name: string;
  options?: string;
} {
  return {
    host: target.host,
    port: target.port,
    user: target.user,
    password: target.password,
    database: target.database,
    connectionTimeoutMillis: target.connectTimeoutMs, // MILLISECONDS (pg Client option)
    statement_timeout: target.statementTimeoutMs, // MILLISECONDS (Postgres session parameter)
    application_name: harnessApplicationName(),
    ...(target.searchPath === undefined ? {} : { options: `-c search_path=${target.searchPath}` }),
  };
}

/** Credential-free target description, safe for skip reasons, logs and reports. */
export function describeTarget(target: LivePostgresTarget): string {
  return `postgres://${target.user}@${target.host}:${target.port}/${target.database}`;
}

/** '15.19 (Debian ...)' -> 15. Anything unparseable -> null (the gate then fails closed). */
export function parseServerMajorVersion(serverVersion: string): number | null {
  const match = /^(\d+)/.exec(serverVersion.trim());
  if (match === null) return null;
  const major = Number(match[1]);
  return Number.isSafeInteger(major) && major >= 0 ? major : null;
}

function quoteIdent(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
    throw new Error(`refusing to quote unsafe identifier: ${JSON.stringify(name)}`);
  }
  return `"${name}"`;
}

let schemaCounter = 0;
function uniqueSchemaName(): string {
  schemaCounter += 1;
  return `s21_live_${process.pid.toString(36)}_${Date.now().toString(36)}_${schemaCounter.toString(36)}`;
}

export class LivePostgresUnreachableError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = 'LivePostgresUnreachableError';
  }
}

export class LivePostgresVersionGateError extends Error {
  serverVersion: string;
  major: number | null;
  constructor(serverVersion: string, major: number | null) {
    super(
      `live Postgres version gate FAILED CLOSED: server_version="${serverVersion}" ` +
        `parsed major=${String(major)} does not satisfy the pinned minimum ` +
        `${POSTGRES_SCHEMA_MIN_MAJOR_VERSION} — POSTGRES_SCHEMA_SQL uses ` +
        `unique nulls not distinct, which pre-15 servers refuse`,
    );
    this.name = 'LivePostgresVersionGateError';
    this.serverVersion = serverVersion;
    this.major = major;
  }
}

/**
 * Connect to the live server, fail closed on the pinned version gate, create a
 * fresh per-run schema namespace, and apply the FULL POSTGRES_SCHEMA_SQL
 * byte-for-byte — never rewritten, never massaged with IF NOT EXISTS.
 */
export async function connectLiveSchema(
  target: LivePostgresTarget = livePostgresTargetFromEnv(),
): Promise<LiveSchemaHandle> {
  const client = new Client(pgClientOptionsFromTarget(target));
  try {
    await client.connect();
  } catch (err) {
    const code = (err as { code?: string }).code;
    throw new LivePostgresUnreachableError(
      `no live Postgres reachable at ${describeTarget(target)}: ${(err as Error).message}` +
        `${code ? ` [${code}]` : ''}`,
      err,
    );
  }
  let schema = '';
  try {
    const versionResult = await client.query('show server_version');
    const serverVersion = String(versionResult.rows[0]?.server_version ?? '');
    const major = parseServerMajorVersion(serverVersion);
    if (!postgresMajorSatisfiesSchema(major ?? Number.NaN)) {
      throw new LivePostgresVersionGateError(serverVersion, major);
    }
    schema = uniqueSchemaName();
    await client.query(`create schema ${quoteIdent(schema)}`);
    await client.query(`set search_path to ${quoteIdent(schema)}`);
    await client.query(POSTGRES_SCHEMA_SQL);
    return {
      client,
      schema,
      serverVersion,
      major,
      async close(): Promise<void> {
        try {
          await client.query(`drop schema ${quoteIdent(schema)} cascade`);
        } catch {
          // best effort: a dropped connection must not mask the original result;
          // a leaked namespace is named in the lane report, never silent.
        }
        try {
          await client.end();
        } catch {
          // already closed
        }
      },
    };
  } catch (err) {
    if (schema !== '') {
      try {
        await client.query(`drop schema ${quoteIdent(schema)} cascade`);
      } catch {
        // best effort
      }
    }
    try {
      await client.end();
    } catch {
      // already closed
    }
    throw err;
  }
}
