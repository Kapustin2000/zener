// Disposable real-Postgres event store for tests that spawn a CLI subprocess.
// A child process cannot share the in-memory store, so it runs with production
// composition (ZENER_STORE_AUTHORITY=postgres) against a pid-tagged schema on the
// local docker Postgres (127.0.0.1:15432 by default). The parent composes the
// SAME root+schema through composeEvidenceStore to seed and read events with the
// production writer/reader. drop() closes the composition and drops only the
// schema this helper created. Nothing here touches store.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { resolvePostgresConnection, pgClientOptionsFromTarget } from '#src/store/adapters/postgres-connection.ts';
import { ensureSchema } from '#src/store/adapters/postgres-schema.ts';
import { composeEvidenceStore, type EvidenceStore } from '#src/store/store-authority.ts';
import { selectStoreReader } from '#src/gateway/reads/store-reader.ts';
import { openSessionWriter } from '#src/store/session-writer.ts';
import type { AppendInput } from '#src/store/guard/types.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';

export interface DisposablePostgresStore {
  readonly root: string;
  readonly schema: string;
  /** Env a spawned `node packages/cli/harness.ts` child needs to compose this store. Merge over process.env. */
  readonly childEnv: Record<string, string>;
  /** The parent-side production composition of the same root+schema. */
  readonly store: EvidenceStore;
  /** Every committed event, all sessions, in session order (reads what children committed). */
  events(): Promise<StoredEvent[]>;
  /** Append through the production SessionWriter (seeding). */
  append(sessionId: string, input: AppendInput): Promise<StoredEvent>;
  /** Close the composition, drop the schema, remove the root. Idempotent. */
  drop(): Promise<void>;
}

let serial = 0;

/** True when the local Postgres answers; live suites skip (SKIP_NO_POSTGRES) otherwise. */
export async function postgresReachable(): Promise<boolean> {
  const { target } = resolvePostgresConnection();
  const client = new pg.Client(pgClientOptionsFromTarget(target));
  try { await client.connect(); await client.query('select 1'); return true; } catch { return false; } finally { await client.end().catch(() => undefined); }
}

export async function createDisposablePostgresStore(tag: string, root?: string): Promise<DisposablePostgresStore> {
  const safeTag = tag.toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 20);
  const schema = `gr_${process.pid.toString(36)}_${Date.now().toString(36)}_${(++serial).toString(36)}_${safeTag}`;
  const { target } = resolvePostgresConnection();
  const admin = new pg.Client(pgClientOptionsFromTarget(target));
  await admin.connect();
  try { await ensureSchema(admin, schema); } finally { await admin.end(); }
  // a real directory is no longer needed for store
  // COMPOSITION (schema alone is sufficient isolation identity) — kept ONLY
  // as a `.root` convenience for the handful of callers that still want a
  // real, disposable, per-test filesystem location for their OWN unrelated
  // disk use (e.g. an explicit --pidfile/--log-path base), never passed to
  // composeEvidenceStore any more.
  const storeRoot = root ?? fs.mkdtempSync(path.join(os.tmpdir(), `pg-store-${safeTag}-`));
  const canonical = path.resolve(storeRoot);
  const store = composeEvidenceStore({ storeAuthority: 'postgres', dbEnv: process.env, schema });
  let dropped = false;
  return {
    root: canonical, schema, store,
    childEnv: { ZENER_STORE_AUTHORITY: 'postgres', ZENER_STORE_SCHEMA: schema },
    async events() {
      const reader = await selectStoreReader();
      const out: StoredEvent[] = [];
      for (const sessionId of await reader.listSessions()) out.push(...(await reader.readCommitted(sessionId)).events);
      return out;
    },
    async append(sessionId, input) {
      const writer = await openSessionWriter(sessionId);
      try { return await writer.append(input); } finally { await writer.close(); }
    },
    async drop() {
      if (dropped) return;
      dropped = true;
      await store.close();
      const c = new pg.Client(pgClientOptionsFromTarget(target));
      await c.connect();
      try { await c.query(`drop schema if exists "${schema}" cascade`); } finally { await c.end(); }
      if (root === undefined) fs.rmSync(canonical, { recursive: true, force: true });
    },
  };
}
