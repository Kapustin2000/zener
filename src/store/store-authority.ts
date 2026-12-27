// src/store/store-authority.ts: the ONE composition point for the event store
// (N7 WRITER C8, design §3a/§5; gate G4).
//
// ZENER_STORE_AUTHORITY is parsed exactly once per process, here. Callers pass the
// RAW value (read through env.db.storeAuthority at the entry point) and an explicit
// Db env. This module never reads process.env (design R5: jest gives each test file
// its own copy of process.env, so an implicit read would not see what a caller set).
//
// Postgres is the sole live authority. There is no JSONL or dual mode and no
// root-based backend split; an uncomposed or mismatched store fails closed.
import { Db } from './index.ts';
import { resolvePostgresConnection, describeTarget, type Env } from './adapters/postgres-connection.ts';
import { ChainIntegrityError, EventReaderCache } from './event-store/reader-cache.ts';
import { cacheKey, ReaderDiskCache } from './event-store/reader-disk-cache.ts';
import { LeasedSessionWriter } from './event-store/leased-session-writer.ts';
import { ensureWriterManifest, evidenceSchema, processWriterIdentity, verifyChainBySession } from './repositories/event-stream.ts';
import { setSessionWriterFactory } from './session-writer.ts';
import { registerPostgresReader } from '../gateway/reads/postgres-reader.ts';
import type { ComposeEvidenceStoreOptions, EvidenceStore, StoreAuthorityMode } from './types.ts';
export type { ComposeEvidenceStoreOptions, EvidenceStore, StoreAuthorityMode } from './types.ts';

export class StoreAuthorityError extends Error {
  readonly code: 'STORE_AUTHORITY_UNKNOWN' | 'STORE_AUTHORITY_REMOVED' | 'STORE_DB_ENV_DEFAULTED';
  constructor(code: StoreAuthorityError['code'], message: string) {
    super(`${code}: ${message}`);
    this.name = 'StoreAuthorityError';
    this.code = code;
  }
}

/** Parse the raw ZENER_STORE_AUTHORITY value. Throws StoreAuthorityError for anything unrecognised. */
export function parseStoreAuthority(raw: string | undefined): StoreAuthorityMode {
  if (raw === undefined || raw.trim().toLowerCase() === 'postgres') return 'postgres';
  const v = raw.trim().toLowerCase();
  if (v === '' || v === 'jsonl' || v === 'dual' || ['0', 'false', 'off', 'no'].includes(v)) {
    throw new StoreAuthorityError('STORE_AUTHORITY_REMOVED', `ZENER_STORE_AUTHORITY=${JSON.stringify(raw)} was removed (Postgres is the sole event-store authority)`);
  }
  throw new StoreAuthorityError('STORE_AUTHORITY_UNKNOWN', `unknown ZENER_STORE_AUTHORITY=${JSON.stringify(raw)} (expected postgres)`);
}

export function composeEvidenceStore(options: ComposeEvidenceStoreOptions): EvidenceStore {
  parseStoreAuthority(options.storeAuthority); // fail closed on a non-postgres authority
  const note = options.note ?? (() => {});
  return composePostgres(options, note);
}

/**
 * Guard against the default-connection trap (2026-09-24 followup). resolvePostgresConnection()
 * falls back to the documented local-dev defaults (127.0.0.1:15432, database `zener`) whenever
 * `dbEnv` carries none of ZENER_DATABASE_URL / ZENER_PG_* — and those defaults are not a separate
 * sandbox, they are the SAME coordinates the real deployment's own plist passes (see
 * infrastructure/dev.zener.watchdog-consumer.plist's `--connection postgresql://zener:zener_local_dev@
 * 127.0.0.1:15432/zener`). Isolation on this one shared Postgres instance is by SCHEMA
 * (disposable, pid-tagged schemas; production-schema-guard.ts's assertWritableSchema, which
 * already fails closed on a WRITE reaching a bare production schema name), never by host — so
 * this guard cannot and does not try to duplicate that: `dbEnv: process.env` with no
 * ZENER_DATABASE_URL set is the ordinary, sanctioned way most live-Postgres tests in this repo
 * reach the shared instance, relying on a disposable schema for isolation, and must keep working.
 *
 * What this guard closes is narrower and unconditional (never gated on ZENER_TEST_RUN, and never
 * a resolution-source check): a completely EMPTY `dbEnv` (`{}`, zero keys) is never something a
 * real caller can produce by accident — every real caller passes `inheritedEnv()` (real
 * `process.env`, always non-empty: PATH, HOME, ... at minimum) or a deliberately constructed,
 * non-empty target. `{}` can only be a placeholder a caller reached for meaning "I don't need a
 * real store" — and composeEvidenceStore used to honour that by silently composing against the
 * default target anyway. It now refuses by name instead, so that intent has to be spelled out
 * (e.g. a dbEnv naming an explicit throwaway ZENER_PG_* target) rather than assumed.
 */
function assertNonEmptyDbEnv(dbEnv: Env): void {
  if (Object.keys(dbEnv).length > 0) return;
  const { target } = resolvePostgresConnection(dbEnv);
  throw new StoreAuthorityError(
    'STORE_DB_ENV_DEFAULTED',
    `dbEnv is empty ({}) — refusing to silently compose against the default connection target ` +
      `(${describeTarget(target)}), which is the SAME coordinates the real deployment uses (isolation on ` +
      `this shared instance is by disposable schema, never by host). Pass an explicit, non-empty dbEnv ` +
      `(e.g. inheritedEnv(), or a dbEnv naming a throwaway ZENER_PG_* target).`,
  );
}

/**
 * Postgres-authoritative writes and reads. Each process composes exactly one
 * configured schema (store-root removed; TASK remove-store-root — isolation
 * identity is the schema, never a filesystem root).
 */
function composePostgres(options: ComposeEvidenceStoreOptions, note: (line: string) => void): EvidenceStore {
  assertNonEmptyDbEnv(options.dbEnv);
  const db = new Db(options.dbEnv);
  const schema = evidenceSchema(options.schema);
  const disk = options.readerCacheDir === undefined ? undefined : (() => {
    const { target } = resolvePostgresConnection(options.dbEnv);
    return new ReaderDiskCache(options.readerCacheDir, cacheKey([target.host, String(target.port), target.database, schema]));
  })();
  const reader = new EventReaderCache(db.kyselyDb, options.schema, {
    ...(disk === undefined ? {} : { disk }),
    ...(options.readScope === undefined ? {} : { scope: options.readScope }),
    ...(options.chainVerify === 'off' ? { verifyRows: false } : {}),
    ...(options.readerTailsTtlMs === undefined ? {} : { tailsTtlMs: options.readerTailsTtlMs }),
    ...(options.readerEventTypes === undefined ? {} : { eventTypes: options.readerEventTypes }),
  });
  // Persistent mode: pull() chain-verifies exactly the rows it fetches (everything on a cold cache), so the
  // full-table scan of the gate is replaced by that incremental verification. Otherwise: the original full gate.
  const chainVerify = options.chainVerify ?? 'incremental';
  const verify = chainVerify === 'off'
    // day-to-day reads do not verify the hash chain (no full-table gate, no per-row recompute);
    // the first read still catches up. Writers keep appending the chain; `chainVerify: 'full'` verifies on demand.
    ? async () => ({ ok: true, issues: [] as readonly unknown[] })
    : chainVerify !== 'full' && reader.verifiesOnPull
    ? async () => {
      try { await reader.catchUp(); return { ok: true, issues: [] as readonly unknown[] }; }
      catch (error) { if (error instanceof ChainIntegrityError) return { ok: false, issues: error.issues }; throw error; }
    }
    : async () => await verifyChainBySession(db.kyselyDb, schema);
  const restoreReader = registerPostgresReader(schema, reader, verify);
  // This process's import_manifest id, created once; a failure is not memoized.
  let manifest: Promise<number> | null = null;
  const manifestId = (): Promise<number> => {
    if (manifest === null) {
      manifest = ensureWriterManifest(db.kyselyDb, schema, processWriterIdentity());
      manifest.catch(() => { manifest = null; });
    }
    return manifest;
  };
  const openWriters = new Set<LeasedSessionWriter>();
  const restoreFactory = setSessionWriterFactory(async (sessionId) => {
    const writer: LeasedSessionWriter = await LeasedSessionWriter.open({
      sessionId, schema, dbEnv: options.dbEnv, manifestId, onClosed: () => { openWriters.delete(writer); },
    });
    openWriters.add(writer);
    return writer;
  });
  note(`store_authority=postgres schema=${schema}`);
  return {
    mode: 'postgres', db,
    close: once(async () => {
      restoreFactory(); restoreReader();
      // Writers still open at shutdown are closed here (lease released, connection ended).
      const abandoned = openWriters.size;
      await Promise.all([...openWriters].map((w) => w.close()));
      await db.close().catch(() => undefined);
      return { abandoned };
    }),
  };
}

function once<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  let p: Promise<R> | null = null;
  return (...args: A) => (p ??= fn(...args));
}
