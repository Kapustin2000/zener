// Shim inventory: index.ts re-exports Database; session-writer.ts re-exports
// SessionWriter and SessionWriterFactory; store-authority.ts re-exports
// StoreAuthorityMode, ComposeEvidenceStoreOptions, and EvidenceStore.
// These exported types are imported by files inside and outside src/store.

import type { DB as Database } from './generated/kysely-types.ts';
import type { Env } from './adapters/postgres-connection.ts';
import type { Db } from './index.ts';
import type { AppendInput } from '#src/store/guard/types.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';

export type { Database };

export interface SessionWriter {
  readonly sessionId: string;
  readonly nextSessionSeq: number;
  /** Commit one event; returns it as persisted. Throws if it was not committed. */
  append(input: AppendInput): Promise<StoredEvent>;
  /** The committed events of this session. */
  readCommitted(): Promise<StoredEvent[]>;
  /** Release the writer's Postgres session lease. Idempotent. */
  close(): Promise<void>;
}

export type SessionWriterFactory = (sessionId: string) => Promise<SessionWriter>;

export type StoreAuthorityMode = 'postgres';

export interface ComposeEvidenceStoreOptions {
  /** RAW ZENER_STORE_AUTHORITY (env.db.storeAuthority at the entry point). */
  storeAuthority: string | undefined;
  /** Env the shared Db resolves its connection from. Only used when a Db is needed. */
  dbEnv: Env;
  /**
   * Evidence schema — the sole isolation identity (store-root removed;
   * TASK remove-store-root). No default: an empty/unset schema must not
   * silently fall through to `public`.
   */
  schema: string;
  /** Diagnostics sink (stderr at the entry points). */
  note?: (line: string) => void;
  /**
   * persistent local cursor cache dir for the reader (see
   * event-store/reader-disk-cache.ts). Unset = the old behaviour (full read + full-table gate per process).
   */
  readerCacheDir?: string;
  /** restrict the reader to these sessions (e.g. ['leaf-reports'] for `leaf-report poll`). Unset = all sessions. */
  readScope?: readonly string[];
  /**
   * hash-chain verification level on reads. 'incremental' (default) = today's behaviour
   * (persistent mode verifies the rows it fetches; otherwise one full-table gate per process). 'off' = no
   * chain verification on the read path (events are still written with their chain). 'full' = on demand:
   * the full-table gate runs regardless of the cache (HARNESS_VERIFY_CHAIN=1).
   */
  chainVerify?: 'off' | 'incremental' | 'full';
  /** persistent reader reuses its snapshot with zero Store queries while younger than this (ms). Read-only observation only. */
  readerTailsTtlMs?: number;
  /** retain only these event types in the reader's memory (persistent reader cache only). */
  readerEventTypes?: ReadonlySet<string>;
}

export interface EvidenceStore {
  readonly mode: StoreAuthorityMode;
  /** The one shared Db for this process: the reader cache's pool. Hand it to report-query etc. */
  readonly db: Db;
  /** Restore the previous writer/reader composition, close open writers and the Db. Must be awaited before process.exit (packages/cli/harness.ts). Idempotent. */
  close(options?: { timeoutMs?: number }): Promise<{ abandoned: number }>;
}
