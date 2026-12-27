// Event-store exported type inventory (with compatibility shims):
// ./errors.ts: IntegrityCondition; ./writer-types.ts: LeasedSessionWriterOptions.
// The production reader is `EventReaderCache` (./reader-cache.ts), the R-A7
// in-memory cache over the pooled Db; there is no JSONL reader fallback.
import type { Env } from '../adapters/postgres-connection.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';

/** A named integrity observation emitted while inspecting persisted events. */
export interface IntegrityCondition {
  kind: 'truncated_tail_quarantined' | 'uncommitted_tail_observed' | 'stale_lock_takeover';
  detail: string;
  at: string;
  quarantine_path?: string;
  occurrences?: number;
  first_at?: string;
  last_at?: string;
  bytes?: number;
  line_index?: number;
  tail_offset_bytes?: number;
}

/** What a LeasedSessionWriter needs to open one session. */
export interface LeasedSessionWriterOptions {
  readonly sessionId: string;
  /** Evidence schema; validated again by the repository functions. */
  readonly schema: string;
  /** Connection env; the writer builds its own dedicated pg.Client from it, never a pool. */
  readonly dbEnv: Env;
  /** This process's import_manifest id for the schema, created once per process by the composition. */
  readonly manifestId: () => Promise<number>;
  /** Lease acquisition bound in ms; default 5000 (the admission lock budget). */
  readonly leaseTimeoutMs?: number;
  /** Called once after close() released the lease (the composition's open-writer set). */
  readonly onClosed?: () => void;
}

export interface CommittedRead {
  events: StoredEvent[];
  conditions: IntegrityCondition[];
}

/**
 * Read-scoped port over the event store (formerly `SyncEvidenceReader`).
 * Strictly read-scoped: there is deliberately NO write method, so the store
 * keeps a single writer (the SessionWriter seam). Callers depend on this
 * interface, never on a concrete reader, so a backend swap replaces exactly
 * one adapter. R-A0 (plan D1): async, and slimmed to the two reads production
 * uses; history, lineage and rebuild queries go through QueryStore over a
 * StoreSource instead.
 */
export interface EventReader {
  /**
   * Every committed session id in the store, sorted by code unit (plain
   * `Array.prototype.sort`). N7 reader lane R1: the one "list every session"
   * read, so callers stop listing `sessions/` themselves (gates G4/G7/G8). An
   * empty store has no sessions (`[]`); a store that cannot be read rejects,
   * and callers keep their own fail-soft choice.
   */
  listSessions(): Promise<readonly string[]>;
  readCommitted(sessionId: string): Promise<CommittedRead>;
}

/**
 * The registered production reader (postgres-reader.ts): an EventReader over a snapshot that
 * `catchUp()` brings current. The selector catches up once per read operation.
 */
export interface CachedEventReader extends EventReader {
  catchUp(): Promise<void>;
}
