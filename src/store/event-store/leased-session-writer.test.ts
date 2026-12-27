// src/store/event-store/leased-session-writer.test.ts: live proofs for the lease-backed
// session writer (E2b, design §3c; the postgres-only-writer design's
// removal gate). Each test uses its own disposable schema (lsw_<pid36>_<time36>_<n>) and drops
// it in teardown. Nothing here touches public.
import { test, expect, afterAll } from '@jest/globals';
import { spawn } from 'node:child_process';
import * as path from 'node:path';
import pg from 'pg';
import { Kysely, PostgresDialect } from 'kysely';
import { resolvePostgresConnection, pgClientOptionsFromTarget } from '../adapters/postgres-connection.ts';
import { ensureSchema } from '../adapters/postgres-schema.ts';
import type { Database } from '../index.ts';
import type { AppendInput } from '#src/store/guard/types.ts';
import { appendEvent, ensureWriterManifest, verifyChainBySession } from '../repositories/event-stream.ts';
import type { AppendEvent } from '../repositories/types.ts';
import { LeasedSessionWriter } from './leased-session-writer.ts';
import { SessionLeaseTimeoutError } from './errors.ts';
import { Recorder } from '#src/orchestration/core/recorder.ts';

const { target } = resolvePostgresConnection();
const admin = new pg.Pool({ ...pgClientOptionsFromTarget(target), max: 4 });
let reachable = false;
try { await admin.query('select 1'); reachable = true; } catch { /* SKIP_NO_POSTGRES: disposable writer schemas need a reachable Postgres */ }
const liveTest = (name: string, fn: () => Promise<void>, timeout = 60_000) => (reachable ? test : test.skip)(name, fn, timeout);
const kadmin = new Kysely<Database>({ dialect: new PostgresDialect({ pool: admin }) });
afterAll(async () => { await admin.end(); });

const repoRoot = path.resolve(import.meta.dirname, '../../..');
let counter = 0;
const input = (i: number): AppendInput => ({ event_type: 'integrity_condition', agent_id: 'lsw', host_id: 'h', payload: { i }, delivery: { capability: 'queued', exactly_once: false, source_event_id: null } }) as AppendInput;

interface Scratch { schema: string; manifestId: () => Promise<number>; open(sessionId: string, leaseTimeoutMs?: number): Promise<LeasedSessionWriter>; drop(): Promise<void> }

async function scratch(): Promise<Scratch> {
  counter += 1;
  const schema = `lsw_${process.pid.toString(36)}_${Date.now().toString(36)}_${counter}`;
  if (schema === 'public') throw new Error('refusing the production schema');
  const c = await admin.connect();
  try { await ensureSchema(c, schema); } finally { c.release(); }
  let manifest: Promise<number> | null = null;
  const manifestId = () => (manifest ??= ensureWriterManifest(kadmin, schema, { pid: 4243, host: 'test', started_at: '2026-09-24T00:00:00.000Z' }));
  return {
    schema, manifestId,
    open: (sessionId, leaseTimeoutMs) => LeasedSessionWriter.open({ sessionId, schema, dbEnv: process.env, manifestId, ...(leaseTimeoutMs === undefined ? {} : { leaseTimeoutMs }) }),
    async drop() { await admin.query(`drop schema if exists "${schema}" cascade`); },
  };
}

/** A child process that takes the lease and reports it; the parent then kills or releases it. */
function leaseHoldingChild(schema: string, sessionId: string, mode: 'hold' | 'exit-without-close') {
  const script = [
    `import { LeasedSessionWriter } from ${JSON.stringify(path.join(repoRoot, 'src/store/event-store/leased-session-writer.ts'))};`,
    `import { ensureWriterManifest } from ${JSON.stringify(path.join(repoRoot, 'src/store/repositories/event-stream.ts'))};`,
    `import { Db } from ${JSON.stringify(path.join(repoRoot, 'src/store/index.ts'))};`,
    `const db = new Db(process.env);`,
    `const manifestId = () => ensureWriterManifest(db.kyselyDb, ${JSON.stringify(schema)}, { pid: process.pid, host: 'child', started_at: new Date().toISOString() });`,
    `const w = await LeasedSessionWriter.open({ sessionId: ${JSON.stringify(sessionId)}, schema: ${JSON.stringify(schema)}, dbEnv: process.env, manifestId });`,
    `await w.append({ event_type: 'integrity_condition', agent_id: 'child', host_id: 'h', payload: {}, delivery: { capability: 'queued', exactly_once: false, source_event_id: null } });`,
    `await db.close();`,
    `process.stdout.write('LEASED\\n');`,
    mode === 'hold' ? 'setInterval(() => {}, 1000);' : 'process.exit(0);',
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d: string) => { stderr += d; });
  const leased = new Promise<void>((resolve, reject) => {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => { if (d.includes('LEASED')) resolve(); });
    child.once('close', (code) => reject(new Error(`lease child exited ${code} before leasing: ${stderr}`)));
  });
  const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
  return { child, leased, exited };
}

liveTest('a second writer for a held session blocks with SESSION_LEASE_TIMEOUT and never reuses a sequence', async () => {
  const s = await scratch();
  try {
    const a = await s.open('shared');
    expect(a.nextSessionSeq).toBe(1);
    expect((await a.append(input(0))).session_seq).toBe(1);
    let caught: unknown;
    try { await s.open('shared', 200); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(SessionLeaseTimeoutError);
    expect(caught).toMatchObject({ code: 'SESSION_LEASE_TIMEOUT', schema: s.schema, sessionId: 'shared' });
    expect(typeof (caught as SessionLeaseTimeoutError).holderPid).toBe('number');
    expect((await a.append(input(1))).session_seq).toBe(2);
    await a.close();
    const b = await s.open('shared', 2_000);
    expect(b.nextSessionSeq).toBe(3);
    expect((await b.append(input(2))).session_seq).toBe(3);
    expect((await b.readCommitted()).map((e) => e.session_seq)).toStrictEqual([1, 2, 3]);
    await b.close();
    expect((await verifyChainBySession(kadmin, s.schema)).issues).toStrictEqual([]);
  } finally { await s.drop(); }
});

liveTest('the leased tail starts after direct appends; a direct append blocks while leased; the chain verifies', async () => {
  const s = await scratch();
  try {
    const direct = async (i: number) => appendEvent(kadmin, s.schema, { session_id: 'stale', ...input(i) } as AppendEvent, await s.manifestId());
    expect((await direct(0)).session_seq).toBe(1);
    const writer = await s.open('stale');
    expect(writer.nextSessionSeq).toBe(2);
    const recorder = new Recorder(writer, { agent_id: 'lsw', host_id: 'h' });
    const recorded = await recorder.integrityCondition({ condition: 'leased' });
    expect(recorded.session_seq).toBe(2);
    let directDone = false;
    const blocked = direct(1).then((e) => { directDone = true; return e; });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(directDone).toBe(false); // the xact lock waits on the leased session lock
    await recorder.close();
    expect((await blocked).session_seq).toBe(3);
    const seqs = (await admin.query(`select "sessionSeq" from "${s.schema}".event_stream where "sessionId" = 'stale' order by "sessionSeq"`)).rows.map((r) => Number(r.sessionSeq));
    expect(seqs).toStrictEqual([1, 2, 3]);
    expect((await verifyChainBySession(kadmin, s.schema)).issues).toStrictEqual([]);
  } finally { await s.drop(); }
});

liveTest('concurrent appends on one leased writer commit in call order with contiguous seqs', async () => {
  const s = await scratch();
  try {
    const writer = await s.open('order');
    const events = await Promise.all(Array.from({ length: 10 }, (_, i) => writer.append(input(i))));
    expect(events.map((e) => e.session_seq)).toStrictEqual(Array.from({ length: 10 }, (_, i) => i + 1));
    expect(events.map((e) => (e.payload as { i: number }).i)).toStrictEqual(Array.from({ length: 10 }, (_, i) => i));
    await writer.close();
    await writer.close(); // idempotent
    await expect(writer.append(input(99))).rejects.toThrow(/closed/);
    expect((await verifyChainBySession(kadmin, s.schema)).issues).toStrictEqual([]);
  } finally { await s.drop(); }
});
