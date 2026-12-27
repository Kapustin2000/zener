// The Postgres session writer on its own dedicated backend (E2b, design §3b,
// "Required replacement";).
//
// open() connects one pg.Client (never a pool: a pool silently replaces a broken client and
// would lose the lock) and takes the session-level advisory lock on the same key the append
// transaction locks. Every tail read, append and committed read for the session then runs on
// that backend, where the append's pg_advisory_xact_lock is re-entrant; any other backend blocks
// until close(). PostgreSQL drops session locks with the connection, so a crashed owner never
// leaves a permanent lease. Operations run one at a time in call order; the socket is ref'd only
// while one is in flight, so an idle writer never keeps the process alive.
import pg from 'pg';
import { Kysely, PostgresDialect } from 'kysely';
import type { AppendInput } from '#src/store/guard/types.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';
import { pgClientOptionsFromTarget, resolvePostgresConnection } from '../adapters/postgres-connection.ts';
import type { Database } from '../index.ts';
import {
  acquireSessionLease, appendEvent, assertAppendable, evidenceSchema, releaseSessionLease, sessionRows, sessionTail,
} from '../repositories/event-stream.ts';
import type { AppendEvent } from '../repositories/types.ts';
import type { SessionWriter } from '../session-writer.ts';
import { SessionLeaseLostError } from './errors.ts';
import type { LeasedSessionWriterOptions } from './writer-types.ts';

const DEFAULT_LEASE_TIMEOUT_MS = 5_000;

/** A Kysely view whose every query and transaction runs on the one leased client. */
function pinnedKysely(client: pg.Client): Kysely<Database> {
  const connection = new Proxy(client, {
    get(target, property) {
      if (property === 'release') return () => {};
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const pool = { connect: async () => connection, end: async () => {} };
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool: pool as never }) });
}

/** The client's socket, for ref/unref (pg exposes it only as connection.stream). */
function socketOf(client: pg.Client): { ref(): void; unref(): void } | undefined {
  return (client as unknown as { connection?: { stream?: { ref(): void; unref(): void } } }).connection?.stream;
}

export class LeasedSessionWriter implements SessionWriter {
  readonly sessionId: string;
  private readonly schema: string;
  private readonly client: pg.Client;
  private readonly db: Kysely<Database>;
  private readonly manifestId: () => Promise<number>;
  private readonly onClosed: (() => void) | undefined;
  private next: number;
  private tail: Promise<void> = Promise.resolve();
  private inFlight = 0;
  private closed = false;
  private lost = false;
  /** An append failed with an unknown outcome; re-read the tail before the next one. */
  private unresolved = false;

  private constructor(options: LeasedSessionWriterOptions, client: pg.Client, db: Kysely<Database>, committedTail: number) {
    this.sessionId = options.sessionId;
    this.schema = evidenceSchema(options.schema);
    this.client = client;
    this.db = db;
    this.manifestId = options.manifestId;
    this.onClosed = options.onClosed;
    this.next = committedTail + 1;
    const markLost = () => { if (!this.closed) this.lost = true; };
    client.on('error', markLost);
    client.on('end', markLost);
  }

  /** Connect, acquire the session lease within its bound, then read the committed tail. */
  static async open(options: LeasedSessionWriterOptions): Promise<LeasedSessionWriter> {
    const schema = evidenceSchema(options.schema);
    const client = new pg.Client(pgClientOptionsFromTarget(resolvePostgresConnection(options.dbEnv).target));
    client.on('error', () => {}); // before the writer exists; the writer installs its own handler
    await client.connect();
    try {
      await acquireSessionLease(client, schema, options.sessionId, { timeoutMs: options.leaseTimeoutMs ?? DEFAULT_LEASE_TIMEOUT_MS });
      const db = pinnedKysely(client);
      const writer = new LeasedSessionWriter(options, client, db, await sessionTail(db, schema, options.sessionId));
      socketOf(client)?.unref();
      return writer;
    } catch (error) {
      await client.end().catch(() => undefined);
      throw error;
    }
  }

  /** Exact while the lease is held: no other leased writer can advance this session. */
  get nextSessionSeq(): number {
    if (this.closed) throw new Error('LeasedSessionWriter is closed');
    return this.next;
  }

  append(input: AppendInput): Promise<StoredEvent> {
    return this.serial(async () => {
      this.assertLeased();
      if (this.unresolved) {
        this.next = Math.max(this.next, (await sessionTail(this.db, this.schema, this.sessionId)) + 1);
        this.unresolved = false;
      }
      const event: AppendEvent = { session_id: this.sessionId, ...input } as AppendEvent;
      assertAppendable(event);
      let stored: StoredEvent;
      try {
        stored = await appendEvent(this.db, this.schema, event, await this.manifestId());
      } catch (error) {
        this.unresolved = true;
        throw error;
      }
      this.next = Math.max(this.next, stored.session_seq + 1);
      return stored;
    });
  }

  readCommitted(): Promise<StoredEvent[]> {
    return this.serial(async () => {
      this.assertLeased();
      // Page through the whole session: sessionRows is batched (default 1000) since #85,
      // and readCommitted's contract is the FULL committed session.
      const out: StoredEvent[] = [];
      let from = 1;
      for (;;) {
        const rows = await sessionRows(this.db, this.schema, this.sessionId, from, 1_000);
        for (const r of rows) out.push(JSON.parse(r.raw.toString('utf8')) as StoredEvent);
        if (rows.length < 1_000) break;
        from = rows[rows.length - 1]!.session_seq + 1;
      }
      return out;
    });
  }

  /** Idempotent: drain queued operations, release the lease, end the connection. */
  close(): Promise<void> {
    if (this.closed) return this.tail;
    this.closed = true;
    const done = this.tail.then(async () => {
      socketOf(this.client)?.ref();
      try {
        if (!this.lost) await releaseSessionLease(this.client, this.schema, this.sessionId).catch(() => undefined);
      } finally {
        await this.client.end().catch(() => undefined);
        this.onClosed?.();
      }
    });
    this.tail = done;
    return done;
  }

  private assertLeased(): void {
    if (this.lost) throw new SessionLeaseLostError(this.schema, this.sessionId);
  }

  /** One operation at a time, in call order; the socket stays ref'd while any is in flight. Operations
   *  queued before close() still run; close() drains them first. */
  private serial<T>(op: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('LeasedSessionWriter is closed'));
    const run = this.tail.then(async () => {
      if (this.inFlight++ === 0) socketOf(this.client)?.ref();
      try { return await op(); } finally { if (--this.inFlight === 0) socketOf(this.client)?.unref(); }
    });
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }
}
