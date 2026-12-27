import type { CachedEventReader } from '#src/store/event-store/types.ts';
import type { Kysely } from 'kysely';
import { verifyChainBySession } from '#src/store/repositories/event-stream.ts';
import type { ChainVerification } from '#src/store/repositories/types.ts';
import type { Database } from '#src/store/index.ts';
import { parseStoreAuthority } from '#src/store/store-authority.ts';
import type { StoreUnavailableReason } from './types.ts';
// C1 shim (types-split P1): the type moved to ./types.ts; this type-only
// re-export keeps importers of postgres-reader.ts unchanged (SHIM INVENTORY
// in ./types.ts; enforced by types-placement.test.ts).
export type { StoreUnavailableReason } from './types.ts';

interface GateVerdict { ok: boolean; issues: readonly unknown[] }
interface Registered {
  schema: string;
  reader: CachedEventReader;
  verify: () => GateVerdict | Promise<GateVerdict>;
  gate: 'pending' | 'ok' | 'failed';
  /** The one verification in flight while the gate is pending (shared by concurrent first reads). */
  verifying: Promise<GateVerdict> | null;
}
let registered: Registered | undefined;

/**
 * Composition only (postgres mode). The Postgres reader serves exactly one schema per
 * process: the one this process composed (store-root removed; TASK remove-store-root —
 * isolation identity is the schema, never a filesystem root). Returns a disposer.
 */
export function registerPostgresReader(schema: string, reader: CachedEventReader, verify: Registered['verify']): () => void {
  const previous = registered;
  registered = { schema, reader, verify, gate: 'pending', verifying: null };
  return () => { registered = previous; };
}

export interface SelectReaderOptions {
  /** Suppress the per-call `postgres_read_authority=...` stderr diagnostic (N7 C25a; for readers called in hot paths). */
  quiet?: boolean;
}

/**
 * the ONE fail-closed read error. The event store could not serve this
 * read (unregistered, failed integrity gate, or Postgres unreachable), and
 * there is no fallback: callers never read it as "no events". `code` is always
 * STORE_UNAVAILABLE; `reason` says why, without parsing text.
 */
export class StoreUnavailableError extends Error {
  readonly code = 'STORE_UNAVAILABLE';
  readonly reason: StoreUnavailableReason;
  constructor(reason: StoreUnavailableReason, message: string, options?: ErrorOptions) {
    super(`${reason.toLowerCase()}: ${message}`, options);
    this.reason = reason;
    this.name = 'StoreUnavailableError';
  }
}

/** Fail-soft per-session read helpers keep tolerating a bad session, never an unavailable store. */
export function rethrowStoreUnavailable(error: unknown): void {
  if (error instanceof StoreUnavailableError) throw error;
}

export async function selectSyncEvidenceReader(options: SelectReaderOptions = {}): Promise<CachedEventReader> {
  const note = options.quiet === true ? () => {} : (line: string) => { process.stderr.write(line); };
  if (registered === undefined) {
    note('postgres_read_authority=unavailable (ZENER_STORE_AUTHORITY is not postgres or Postgres reader is not registered)\n');
    throw new StoreUnavailableError('POSTGRES_READ_UNAVAILABLE', 'no Postgres event-store reader is registered');
  }
  const current = registered;
  if (current.gate === 'pending') {
    try {
      current.verifying ??= (async () => await current.verify())().finally(() => { current.verifying = null; });
      const v = await current.verifying;
      if (current.gate === 'pending') {
        current.gate = v.ok ? 'ok' : 'failed';
        if (!v.ok) note(`postgres_read_integrity_failed: chain verification found ${v.issues.length} issue(s)\n`);
      }
    } catch (error) {
      // Postgres did not answer: not a verdict. Stay pending and retry on the next read.
      note(`postgres_read_unavailable: integrity gate could not run: ${String(error)}\n`);
      throw new StoreUnavailableError('POSTGRES_READ_UNAVAILABLE', 'integrity gate could not reach Postgres', { cause: error });
    }
  }
  if (current.gate === 'failed') {
    throw new StoreUnavailableError('POSTGRES_READ_INTEGRITY_FAILED', 'registered Postgres event-store chain did not verify');
  }
  // Catch up NOW (one tails query + new rows). Never return a stale snapshot on failure.
  try { await current.reader.catchUp(); }
  catch (error) {
    note(`postgres_read_unavailable: ${String(error)}\n`);
    throw new StoreUnavailableError('POSTGRES_READ_UNAVAILABLE', 'Postgres catch-up failed', { cause: error });
  }
  return current.reader;
}
