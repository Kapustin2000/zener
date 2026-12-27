// src/store/event-store/reader-cache.ts: the event-store reader over the process's pooled Db.
//
// R-A7, a NAMED DEVIATION from "no in-memory copy of the store": the reader keeps
// every committed event in memory and catches it up incrementally, because the cached read is
// load-bearing (8.5 ms cached vs 490-594 ms uncached on the admission hot path). There is no
// JSONL fallback behind it; a read it cannot serve fails closed (postgres-reader.ts).
//
// the I/O is async Kysely over the pooled Db (event-stream.ts sessionTails /
// sessionRows), never the synchronous bridge and never a writer's leased connection. Reads take
// no advisory lock, so a leased writer can never deadlock a reader.
//
// catchUp() is today's algorithm: one tails query, then only the new rows of the sessions that
// grew, keyed by (session, seq). stream_id is never a cursor: identity order is not commit order.
// It is serialized: at most one pull runs, and a call that arrives while one is running gets ONE
// follow-up pull shared with every other caller that arrived meanwhile, so the records map is
// never mutated by two pulls at once and no caller is answered by a pull that began before it.
// listSessions()/readCommitted() only read the snapshot; the selector (postgres-reader.ts)
// catches up once per read operation, not once per method call.
import type { Kysely } from 'kysely';
import { evidenceSchema, recomputeEventSha, sessionChainRows, sessionRows, sessionTails } from '../repositories/event-stream.ts';
import type { ReaderDiskCache } from './reader-disk-cache.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';
import type { Database } from '../index.ts';
import type { CachedEventReader, CommittedRead } from './types.ts';

/** Parse one committed row's exact bytes; malformed bytes fail closed, never coerced. */
export function decodeStoredEvent(raw: Uint8Array | Buffer | string): StoredEvent {
  let value: unknown;
  try { value = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')); }
  catch (error) { throw new Error(`postgres event raw bytes are not valid JSON: ${String(error)}`); }
  if (!value || typeof value !== 'object' || typeof (value as StoredEvent).event_id !== 'string' ||
      typeof (value as StoredEvent).session_id !== 'string' || typeof (value as StoredEvent).session_seq !== 'number') {
    throw new Error('postgres event raw bytes have an invalid StoredEvent shape');
  }
  return value as StoredEvent;
}

/** Real state: the records per session, and the running / queued pull. */
export const EVENT_READER_BATCH_SIZE = 1_000;

/** Raised by the incremental (persistent-cache) gate when a fetched row breaks the chain. */
export class ChainIntegrityError extends Error {
  readonly issues: readonly string[];
  constructor(issues: readonly string[]) {
    super(`postgres_read_integrity_failed: chain verification found ${issues.length} issue(s)`);
    this.name = 'ChainIntegrityError';
    this.issues = issues;
  }
}

/** The cached head no longer links to the Store (Store restored/rewritten): internal, triggers one cold refetch. */
class StaleCacheError extends Error {}

export interface EventReaderCacheOptions {
  /** Persistent cursor cache. When set, pull() also verifies every fetched row, so the full-table gate is not needed. */
  readonly disk?: ReaderDiskCache;
  /** Only these sessions are tracked/fetched/verified. */
  readonly scope?: readonly string[];
  /**
   * false = persistent mode does NOT recompute/verify the hash chain of the rows it fetches
   * (it still tracks seq/head links only to detect a stale cursor cache). Default true.
   */
  readonly verifyRows?: boolean;
  /**
   * persistent mode reuses the local snapshot without ANY Store query while the last full
   * sync is younger than this many ms (0/undefined = always sync). Only for read-only observation.
   */
  readonly tailsTtlMs?: number;
  /**
   * retain in memory ONLY events of these types (persistent mode). Per-session row counts / heads
   * are still tracked for every row, so cursor and chain-link logic is unchanged. For read-only folds (census) that
   * need ~10 of the many event kinds: peak RSS no longer scales with the whole table.
   */
  readonly eventTypes?: ReadonlySet<string>;
}

export class EventReaderCache implements CachedEventReader {
  readonly schema: string;
  private readonly db: Kysely<Database>;
  private readonly records = new Map<string, StoredEvent[]>();
  private readonly heads = new Map<string, string>();
  /** rows seen per session (== records length unless `eventTypes` filters what is retained) */
  private readonly counts = new Map<string, number>();
  private readonly eventTypes: ReadonlySet<string> | undefined;
  private readonly disk: ReaderDiskCache | undefined;
  private readonly scope: readonly string[] | undefined;
  private readonly verifyRows: boolean;
  private readonly tailsTtlMs: number;
  private hydrated = false;
  private running: Promise<void> | null = null;
  private queued: Promise<void> | null = null;

  constructor(db: Kysely<Database>, schema?: string, options: EventReaderCacheOptions = {}) {
    this.db = db;
    this.schema = evidenceSchema(schema);
    this.disk = options.disk;
    this.scope = options.scope;
    this.verifyRows = options.verifyRows !== false;
    this.tailsTtlMs = options.tailsTtlMs ?? 0;
    this.eventTypes = options.disk === undefined ? undefined : options.eventTypes;
  }

  /** True when pull() chain-verifies what it fetches (persistent mode), so the caller may skip the full-table gate. */
  get verifiesOnPull(): boolean { return this.disk !== undefined; }

  /** Catch the snapshot up with everything Postgres had committed when this call was made. */
  catchUp(): Promise<void> {
    if (this.running === null) return this.start();
    this.queued ??= this.running.catch(() => undefined).then(() => { this.queued = null; return this.start(); });
    return this.queued;
  }

  async listSessions(): Promise<string[]> { return [...this.counts.keys()].sort(); }

  async readCommitted(sessionId: string): Promise<CommittedRead> {
    return { events: [...(this.records.get(sessionId) ?? [])], conditions: [] };
  }

  private start(): Promise<void> {
    const run = this.pull().finally(() => { if (this.running === run) this.running = null; });
    this.running = run;
    return run;
  }

  private setHead(sessionId: string, eventSha: string): void {
    if (eventSha === '') this.heads.delete(sessionId); else this.heads.set(sessionId, eventSha);
  }

  private hydrate(): void {
    if (this.hydrated || this.disk === undefined) return;
    this.hydrated = true;
    this.disk.forEachRow((row) => {
      const n = this.counts.get(row.sessionId) ?? 0;
      if (row.seq !== n + 1) return; // duplicate, gap or torn neighbour: refetch covers it
      if (row.rawText === null) { this.counts.set(row.sessionId, n + 1); this.setHead(row.sessionId, row.eventSha); return; } // type filtered out by the disk reader
      let event: StoredEvent;
      try { event = decodeStoredEvent(row.rawText!); } catch { return; }
      if (event.session_id !== row.sessionId) return;
      this.counts.set(row.sessionId, n + 1);
      this.setHead(row.sessionId, row.eventSha); // '' = unchained row: no hash head
      if (this.eventTypes !== undefined && !this.eventTypes.has(event.event_type)) return;
      const have = this.records.get(row.sessionId) ?? [];
      have.push(event);
      this.records.set(row.sessionId, have);
    }, this.scope, this.eventTypes === undefined ? undefined : (t) => this.eventTypes!.has(t));
  }

  private async pull(): Promise<void> {
    if (this.disk === undefined) return this.pullPlain();
    this.hydrate();
    if (this.tailsTtlMs > 0 && this.counts.size > 0) {
      const age = this.disk.syncAgeMs(this.scope);
      if (age !== null && age >= 0 && age < this.tailsTtlMs) return; // snapshot is fresh enough: zero Store queries
    }
    try { await this.pullVerified(); }
    catch (error) {
      if (!(error instanceof StaleCacheError)) throw error;
      // The Store no longer matches the local cursor cache: drop it and refetch from scratch (fully verified).
      this.disk.reset(); this.records.clear(); this.heads.clear(); this.counts.clear();
      await this.pullVerified();
    }
    this.disk.markSynced(this.scope);
  }

  /** Persistent mode: fetch only grown sessions, chain-verify every fetched row, append it to the disk cache. */
  private async pullVerified(): Promise<void> {
    const disk = this.disk!;
    const fresh: { sessionId: string; seq: number; eventSha: string; raw: Buffer }[] = [];
    for (const { session_id, tail } of await sessionTails(this.db, this.schema, this.scope)) {
      const have = this.records.get(session_id) ?? [];
      const n = this.counts.get(session_id) ?? 0;
      if (tail === n) continue;
      if (tail < n) throw new StaleCacheError('store tail is behind the cached cursor');
      const add: StoredEvent[] = [];
      let head = this.heads.get(session_id) ?? null;
      let added = 0;
      let fromSeq = n + 1;
      while (fromSeq <= tail) {
        const page = await sessionChainRows(this.db, this.schema, session_id, fromSeq, EVENT_READER_BATCH_SIZE);
        if (page.length === 0) break;
        for (const row of page) {
          const expectedSeq = n + added + 1;
          // a row without a chain (eventSha null) links by seq only; a chained row also by hash.
          const chained = row.eventSha !== null;
          const linked = row.session_seq === expectedSeq && (!chained || row.prevSha === head);
          if (!linked && n > 0 && added === 0) throw new StaleCacheError('first fetched row does not link to the cached head');
          if (this.verifyRows) {
            const issues: string[] = [];
            if (!linked) issues.push(`session ${session_id} previous_event_sha256/session_seq does not link to prior session event (seq ${row.session_seq})`);
            if (chained && row.eventSha !== recomputeEventSha(row.prevSha, row.id, row.rawSha)) issues.push(`session ${session_id} event_sha256 does not recompute (seq ${row.session_seq})`);
            if (issues.length > 0) throw new ChainIntegrityError(issues);
          }
          const event = decodeStoredEvent(row.raw);
          if (event.session_id !== session_id) throw new Error('postgres event session_id disagrees with row');
          added += 1;
          if (this.eventTypes === undefined || this.eventTypes.has(event.event_type)) add.push(event);
          head = row.eventSha;
          fresh.push({ sessionId: session_id, seq: row.session_seq, eventSha: row.eventSha ?? '', raw: row.raw });
        }
        fromSeq = page[page.length - 1]!.session_seq + 1;
      }
      this.records.set(session_id, [...have, ...add]);
      this.counts.set(session_id, n + added);
      if (head !== null) this.heads.set(session_id, head);
      else this.heads.delete(session_id);
    }
    disk.append(fresh);
  }

  private async pullPlain(): Promise<void> {
    for (const { session_id, tail } of await sessionTails(this.db, this.schema, this.scope)) {
      const have = this.records.get(session_id) ?? [];
      if (tail <= have.length) continue;
      const add: StoredEvent[] = [];
      let fromSeq = have.length + 1;
      while (fromSeq <= tail) {
        const page = await sessionRows(this.db, this.schema, session_id, fromSeq, EVENT_READER_BATCH_SIZE);
        if (page.length === 0) break;
        for (const row of page) {
          const event = decodeStoredEvent(row.raw);
          if (event.session_id !== session_id) throw new Error('postgres event session_id disagrees with row');
          add.push(event);
        }
        fromSeq = page[page.length - 1]!.session_seq + 1;
      }
      this.records.set(session_id, [...have, ...add]);
      this.counts.set(session_id, have.length + add.length);
    }
  }
}
