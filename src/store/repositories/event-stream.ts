// src/store/repositories/event-stream.ts: the event_stream repository (
// item 3, lane A unit A5). Plain Kysely functions, no class, no cache:
//
//   ensureWriterManifestTrx / ensureWriterManifest   the writer's import_manifest provenance row
//   appendEventTrx / appendEvent                     authoritative append (Postgres assigns the seq)
//   sessionTail, sessionTails, sessionRows            committed-state reads
//   verifyChainBySession                              the read-integrity gate (session-linked chain)
//
// `*Trx` functions take a Transaction and compose under one caller-owned
// db.transaction(); their standalone twins come from unwrapTransaction (lane B,
// src/store/kysely/utils/unwrap-transaction.ts). Read functions are single statements and
// take the Kysely instance directly.
//
// Replaces PostgresEvidenceRepository (db/repositories/postgres-repository.ts) and
// db/adapters/chain-checkpoint.ts. Append uses one transaction, pg_advisory_xact_lock on
// sessionAdvisoryLockKey, and seq = max + 1.
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import type { Client } from 'pg';
import { sql, type Insertable, type Kysely, type QueryCreator, type Transaction } from 'kysely';
import { unwrapTransaction } from '../kysely/utils/unwrap-transaction.ts';
import { toJsonb } from '../kysely/utils/jsonb.ts';
import { buildStoredEvent, builtFailure } from '#src/store/guard/build-stored-event.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';
import type { Database } from '../index.ts';
import type {
  AppendEvent, ChainIssue, ChainVerification, EventStreamDB, EventStreamRowValues,
  SessionRawRow, SessionTail, WriterIdentity,
} from './types.ts';
import { SessionLeaseLostError, SessionLeaseTimeoutError } from '../event-store/errors.ts';
import { assertWritableSchema } from '../production-schema-guard.ts';

export const DEFAULT_EVIDENCE_SCHEMA = 'public';

export class PostgresAppendError extends Error {
  constructor(message: string) { super(message); this.name = 'PostgresAppendError'; }
}

/**
 * Fail-closed identifier rule for the evidence schema (default public). Deliberately NOT
 * guarded here: this resolver backs BOTH reads (EventReaderCache, sessionTail/sessionRows,
 * verifyChainBySession) and writes (appendEventTrx, ensureWriterManifestTrx), and several
 * pure-unit suites (src/store/event-store/reader-cache.test.ts,
 * src/gateway/reads/postgres-reader.test.ts, src/store/store-authority.test.ts) legitimately
 * construct a reader against a scripted/fake Kysely driver with the DEFAULT schema — no real
 * Postgres involved, nothing written anywhere. Guarding this resolver would refuse those. The
 * two real WRITE call sites guard themselves instead (see their own doc comments).
 */
export function evidenceSchema(schema: string | undefined): string {
  const s = schema ?? DEFAULT_EVIDENCE_SCHEMA;
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Error(`unsafe schema: ${s}`);
  return s;
}

/**
 * Stable advisory-lock namespace for one evidence session. The transaction-scoped
 * writer lock and the future post-JSONL lifetime lease must use this exact key;
 * keeping it in one helper prevents the two paths from silently diverging.
 */
export function sessionAdvisoryLockKey(schema: string, sessionId: string): string {
  return `${schema}.event_stream:${sessionId}`;
}

/**
 * Acquire the session's transaction-lock key as a session-level lock on the
 * caller-owned dedicated backend. Never pass a pool here: replacing a lost
 * backend would silently discard the lease. The caller retains this Client
 * through all sequence reads and appends, then releases it on close.
 */
export async function acquireSessionLease(
  conn: Pick<Client, 'query'>,
  schema: string,
  sessionId: string,
  options: { timeoutMs?: number } = {},
): Promise<void> {
  const safeSchema = evidenceSchema(schema);
  const timeoutMs = options.timeoutMs ?? 5_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) throw new RangeError('session lease timeoutMs must be a non-negative safe integer');
  const key = sessionAdvisoryLockKey(safeSchema, sessionId);
  const started = Date.now();
  const deadline = started + timeoutMs;
  let delayMs = 10;
  for (;;) {
    const result = await conn.query('select pg_try_advisory_lock(hashtextextended($1, 0)) as acquired', [key]);
    if (result.rows[0]?.acquired === true) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const holderPid = await sessionLeaseHolder(conn, safeSchema, sessionId);
      throw new SessionLeaseTimeoutError(safeSchema, sessionId, holderPid, Date.now() - started);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(delayMs, remaining)));
    delayMs = Math.min(delayMs * 2, 200);
  }
}

/** Release a lease on the same dedicated backend that acquired it. */
export async function releaseSessionLease(conn: Pick<Client, 'query'>, schema: string, sessionId: string): Promise<void> {
  const safeSchema = evidenceSchema(schema);
  const result = await conn.query('select pg_advisory_unlock(hashtextextended($1, 0)) as released', [sessionAdvisoryLockKey(safeSchema, sessionId)]);
  if (result.rows[0]?.released !== true) throw new SessionLeaseLostError(safeSchema, sessionId);
}

/** Backend pid currently holding the lease, if any. The lock is keyed by the same 64-bit hash as acquisition. */
export async function sessionLeaseHolder(conn: Pick<Client, 'query'>, schema: string, sessionId: string): Promise<number | null> {
  const key = sessionAdvisoryLockKey(evidenceSchema(schema), sessionId);
  const result = await conn.query(`
    select activity.pid
      from pg_locks as locks
      join pg_stat_activity as activity on activity.pid = locks.pid
     where locks.locktype = 'advisory'
       and locks.granted
       and locks.objsubid = 1
       and locks.classid::bigint = ((hashtextextended($1, 0) >> 32) & 4294967295)
       and locks.objid::bigint = (hashtextextended($1, 0) & 4294967295)
     limit 1`, [key]);
  return result.rows[0] === undefined ? null : Number(result.rows[0].pid);
}

/** The two casts (see types.ts EventStreamDB): scope the typed builder to the runtime schema. */
function eventStreamTrx(trx: Transaction<Database>, schema: string): QueryCreator<EventStreamDB> {
  return (trx as unknown as QueryCreator<EventStreamDB>).withSchema(evidenceSchema(schema));
}
function eventStreamDb(db: Kysely<Database>, schema: string): QueryCreator<EventStreamDB> {
  return (db as unknown as QueryCreator<EventStreamDB>).withSchema(evidenceSchema(schema));
}

/** This process as a writer (tests pin their own identity). */
export function processWriterIdentity(): WriterIdentity {
  return { pid: process.pid, host: hostname(), started_at: new Date().toISOString() };
}

/**
 * N7 WRITER C3 (design §1a): the ONE computation of an
 * event_stream row from a committed JSONL record and its exact raw bytes.
 * The hash chain is no longer computed on write, so previousEventSha256 and
 * eventSha256 are NULL for every new row (historical rows keep their chain; verifiers tolerate both).
 * rawEventSha256 is still computed: the projectors read it as the event's content digest.
 * Redaction columns are the daemon's historical parity literals false/0/'[]'
 * the true redaction facts live only in rawEventBytes.
 */
export function buildEventStreamRow(value: Record<string, unknown>, raw: Buffer): EventStreamRowValues {
  const eventId = String(value.event_id ?? '');
  const hash = createHash('sha256').update(raw).digest();
  // The one envelope-to-row mapping: the envelope keeps its snake_case JSON keys (they are
  // signed bytes, decision A1); the columns are camelCase.
  return {
    sessionId: String(value.session_id ?? ''), sessionSeq: Number(value.session_seq ?? 1), id: eventId,
    schemaVersion: Number(value.schema_version ?? 1), recordedAt: value.recorded_at as string,
    sourceAt: (value.source_at as string | null) ?? null, eventType: String(value.event_type ?? ''),
    agentId: String(value.agent_id ?? ''), hostId: String(value.host_id ?? ''),
    runId: (value.run_id as string | null) ?? null, taskId: (value.task_id as string | null) ?? null,
    rawEventBytes: raw, rawEventSha256: hash, previousEventSha256: null, eventSha256: null,
    redactionApplied: false, redactionCount: 0, redactionKinds: '[]',
  };
}

/**
 * The writer's provenance row (design §1a, ruling D7): sourceKind 'jsonl' (the only value the
 * CHECK allows) and selectionJson.source = 'live_append'. Idempotent per identity (upsert on
 * entriesSha256). The caller memoizes the id for its lifetime (store-authority's composition does, per process).
 */
export async function ensureWriterManifestTrx(trx: Transaction<Database>, schema: string, identity: WriterIdentity): Promise<number> {
  assertWritableSchema(schema);
  const selection = { source: 'live_append', ...identity };
  const digest = createHash('sha256').update(JSON.stringify(selection)).digest();
  // The generated `Generated<T>` alias is conditional, so Kysely does not see the identity
  // id as optional (same quirk and same one assertion as taskmgr/task-state-event.ts).
  const values = { sourceKind: 'jsonl', selectionJson: toJsonb(selection), entriesSha256: digest, sourceEventCount: '0', sourceByteCount: '0', createdAt: sql<Date>`now()`, status: 'published' };
  const row = await eventStreamTrx(trx, schema)
    .insertInto('import_manifests')
    .values(values as unknown as Insertable<EventStreamDB['import_manifests']>)
    .onConflict((oc) => oc.column('entriesSha256').doUpdateSet({ status: 'published' }))
    .returning('id')
    .executeTakeFirstOrThrow();
  return Number(row.id);
}
export const ensureWriterManifest = unwrapTransaction(ensureWriterManifestTrx);

async function lockSessionTrx(trx: Transaction<Database>, schema: string, sessionId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${sessionAdvisoryLockKey(evidenceSchema(schema), sessionId)}, 0))`.execute(trx);
}

async function insertRowTrx(trx: Transaction<Database>, schema: string, r: EventStreamRowValues, manifestId: number): Promise<void> {
  // streamId is an identity (Generated); same assertion as ensureWriterManifestTrx above.
  const values = { ...r, importManifestId: String(manifestId) };
  const insert = eventStreamTrx(trx, schema).insertInto('event_stream').values(values as unknown as Insertable<EventStreamDB['event_stream']>);
  try { await insert.execute(); }
  catch (error) {
    // Deploy-order guard: this code writes no chain, so it needs migration 20261016120000_event_stream_chain_nullable.
    const e = error as { code?: string; column?: string };
    if (e.code === '23502' && e.column === 'eventSha256') {
      throw new Error('event_stream.eventSha256 is still NOT NULL: apply migration 20261016120000_event_stream_chain_nullable before running chain-free writers', { cause: error });
    }
    throw error;
  }
}

/** Refuse an invalid event before any statement (the same buildStoredEvent validation every store uses). */
export function assertAppendable(input: AppendEvent): void {
  const { session_id, ...rest } = input;
  const probe = builtFailure(buildStoredEvent(session_id, 1, rest));
  if (probe !== null) throw new PostgresAppendError(probe);
}

/**
 * Authoritative append (design §1c): seq = max + 1 under the per-session advisory lock, the
 * event built by buildStoredEvent (so redaction has one call site and rawEventBytes are the
 * canonical line). seq allocation and the lock depend only on the advisory lock key
 * and the unique (sessionId, sessionSeq) index, never on any chain column; no chain is written.
 */
export async function appendEventTrx(trx: Transaction<Database>, schema: string, input: AppendEvent, manifestId: number): Promise<StoredEvent> {
  assertWritableSchema(schema);
  assertAppendable(input);
  const { session_id, ...rest } = input;
  await lockSessionTrx(trx, schema, session_id);
  const last = await eventStreamTrx(trx, schema).selectFrom('event_stream')
    .select(['sessionSeq'])
    .where('sessionId', '=', session_id)
    .orderBy('sessionSeq', 'desc').limit(1)
    .executeTakeFirst();
  const seq = last === undefined ? 1 : Number(last.sessionSeq) + 1;
  const built = buildStoredEvent(session_id, seq, rest);
  const failure = builtFailure(built);
  if (failure !== null) throw new PostgresAppendError(failure);
  const { event, line } = built as { event: StoredEvent; line: string };
  const raw = Buffer.from(line.slice(0, -1), 'utf8');
  await insertRowTrx(trx, schema, buildEventStreamRow(JSON.parse(line) as Record<string, unknown>, raw), manifestId);
  return event;
}
export const appendEvent = unwrapTransaction(appendEventTrx);

/** Highest committed seq of a session (0 when none). */
export async function sessionTail(db: Kysely<Database>, schema: string, sessionId: string): Promise<number> {
  const r = await eventStreamDb(db, schema).selectFrom('event_stream')
    .select((eb) => eb.fn.max('sessionSeq').as('n'))
    .where('sessionId', '=', sessionId)
    .executeTakeFirst();
  return Number(r?.n ?? 0);
}

/** Highest committed seq of every session (or only of `sessions` when given: W42 scoped reads). */
export async function sessionTails(db: Kysely<Database>, schema: string, sessions?: readonly string[]): Promise<SessionTail[]> {
  if (sessions !== undefined && sessions.length === 0) return [];
  let q = eventStreamDb(db, schema).selectFrom('event_stream')
    .select((eb) => ['sessionId', eb.fn.max('sessionSeq').as('n')]);
  if (sessions !== undefined) q = q.where('sessionId', 'in', [...sessions]);
  const rows = await q.groupBy('sessionId').execute();
  return rows.map((x) => ({ session_id: x.sessionId, tail: Number(x.n) }));
}

/** Committed rows of a session with seq >= fromSeq, in seq order, as exact raw bytes. */
export async function sessionRows(
  db: Kysely<Database>, schema: string, sessionId: string, fromSeq: number, limit = 1_000,
): Promise<SessionRawRow[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('sessionRows limit must be a positive safe integer');
  const rows = await eventStreamDb(db, schema).selectFrom('event_stream')
    .select(['sessionSeq', 'rawEventBytes'])
    .where('sessionId', '=', sessionId).where('sessionSeq', '>=', fromSeq)
    .orderBy('sessionSeq').limit(limit)
    .execute();
  return rows.map((x) => ({ session_seq: Number(x.sessionSeq), raw: Buffer.from(x.rawEventBytes) }));
}

/** A committed row with the chain columns, so a reader can verify exactly the rows it fetches. */
/** eventSha is null for rows written after W42 chain-remove (no chain). */
export interface SessionChainRow { session_seq: number; raw: Buffer; id: string; rawSha: string; prevSha: string | null; eventSha: string | null }

/** Like sessionRows, plus the chain columns. */
export async function sessionChainRows(
  db: Kysely<Database>, schema: string, sessionId: string, fromSeq: number, limit = 1_000,
): Promise<SessionChainRow[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('sessionChainRows limit must be a positive safe integer');
  const rows = await eventStreamDb(db, schema).selectFrom('event_stream')
    .select(['sessionSeq', 'rawEventBytes', 'id', 'rawEventSha256', 'previousEventSha256', 'eventSha256'])
    .where('sessionId', '=', sessionId).where('sessionSeq', '>=', fromSeq)
    .orderBy('sessionSeq').limit(limit)
    .execute();
  return rows.map((x) => ({
    session_seq: Number(x.sessionSeq), raw: Buffer.from(x.rawEventBytes), id: String(x.id),
    rawSha: hex(x.rawEventSha256) ?? '', prevSha: hex(x.previousEventSha256), eventSha: hex(x.eventSha256),
  }));
}

/** The same per-row hash recompute verifyChainBySession applies: sha256(prev \x1f id \x1f rawDigest). */
export function recomputeEventSha(prevSha: string | null, eventId: string, rawSha: string): string {
  return sha256(`${prevSha ?? ''}\x1f${eventId}\x1f${rawSha}`);
}

const GENESIS = '';
function sha256(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function hex(value: Uint8Array | Buffer | null | undefined): string | null {
  return value === null || value === undefined ? null : Buffer.from(value).toString('hex');
}

/**
 * The read-integrity gate.
 * Verifies each session's chain independently of physical insertion order; sessionId/
 * sessionSeq is the durable ordering key. N7 WRITER C4: keyed by sessionId
 * alone. Rules per session: the first row is seq 1 with a NULL previous hash; each next row is
 * seq+1 and its previous hash equals the prior row's eventSha256; every eventSha256 recomputes.
 * Only column identifiers changed in the camelCase rename; the recompute formula is name-free.
 * rows with a NULL eventSha256 (written after the chain stopped) are checked for seq
 * contiguity only; the hash link/recompute applies only between rows that carry a chain. Run on demand (HARNESS_VERIFY_CHAIN=1).
 */
export async function verifyChainBySession(db: Kysely<Database>, schema: string = DEFAULT_EVIDENCE_SCHEMA): Promise<ChainVerification> {
  const rows = await eventStreamDb(db, schema).selectFrom('event_stream')
    .select(['streamId', 'sessionId', 'sessionSeq', 'importManifestId', 'id', 'rawEventSha256', 'previousEventSha256', 'eventSha256'])
    .orderBy('sessionId', 'asc').orderBy('sessionSeq', 'asc')
    .execute();
  const issues: ChainIssue[] = [];
  const sessions = new Map<string, { seq: number; hash: string | null }>();
  let head = GENESIS;
  for (const row of rows) {
    const streamId = Number(row.streamId);
    const sessionId = String(row.sessionId);
    const seq = Number(row.sessionSeq);
    const prior = sessions.get(sessionId);
    const storedPrev = hex(row.previousEventSha256);
    const storedHash = hex(row.eventSha256); // null = row written without a chain: not verifiable, not an issue
    const eventId = String(row.id);
    const rawDigest = hex(row.rawEventSha256) ?? '';
    if (prior === undefined) {
      if (seq !== 1 || storedPrev !== null) issues.push({ streamId, problem: `session ${sessionId} does not start at session_seq 1 with a NULL previous_event_sha256 (seq ${seq})` });
    } else if (seq !== prior.seq + 1 || (storedHash !== null && prior.hash !== null && storedPrev !== prior.hash)) {
      issues.push({ streamId, problem: `session ${sessionId} previous_event_sha256/session_seq does not link to prior session event` });
    }
    if (storedHash !== null) {
      const recomputed = sha256(`${storedPrev ?? ''}\x1f${eventId}\x1f${rawDigest}`);
      if (storedHash !== recomputed) issues.push({ streamId, problem: `event_sha256 ${storedHash} != recomputed ${recomputed}` });
      if (streamId >= 0) head = storedHash;
    }
    sessions.set(sessionId, { seq, hash: storedHash });
  }
  return { ok: issues.length === 0, head, issues, rowCount: rows.length };
}
