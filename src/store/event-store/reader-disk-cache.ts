// src/store/event-store/reader-disk-cache.ts — the local cursor cache of the
// event-store reader.
//
// WHY: every cold `harness` CLI process used to re-read the WHOLE evidence table (one query per
// session, ~22.8k queries) plus a full-table chain verification. With ~9 cold processes a minute
// that was ~3,000 TPS and ~30% Store CPU. This cache keeps the committed rows each process has
// already read (and chain-verified when fetched) in a local file, so a cold process asks the
// Store only for the sessions that grew since: one tails query + the new rows.
//
// FORMAT: 256 shard files `<dir>/<key>/<xx>.ndjson`, xx = first byte of sha1(sessionId). One line
// per event: JSON `[sessionId, seq, eventSha256Hex, rawEventUtf8]`. Append-only. A torn / glued /
// duplicate / out-of-order line is simply skipped on load (a line is accepted only when its seq is
// exactly last+1 for its session), so concurrent writers and crashes can only cost a refetch,
// never a wrong event. The cache is derived data: deleting the directory is always safe.
//
// TRUST: rows are chain-verified (seq+1, previous hash links, recompute) when fetched from the
// Store; the cached prefix is trusted afterwards, and the first fetched row after it must link to
// the cached head hash (a mismatch drops the cache for that process and refetches from scratch).
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';

export interface CachedRow { sessionId: string; seq: number; eventSha: string; raw: Buffer }

export function shardOf(sessionId: string): string {
  return createHash('sha1').update(sessionId).digest('hex').slice(0, 2);
}

export function cacheKey(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16);
}

const LINE_HEAD = /^\["([^"\\]*)",(\d+),"([0-9a-f]+)","/;
const ESCAPED_TYPE_KEY = '\\"event_type\\":\\"';

export class ReaderDiskCache {
  readonly dir: string;
  constructor(baseDir: string, key: string) {
    this.dir = path.join(baseDir, key);
  }

  private file(shard: string): string { return path.join(this.dir, `${shard}.ndjson`); }

  /**
   * STREAM rows of the given sessions (all sessions when `sessions` is undefined) one at a time,
   * shard by shard, so memory is one shard file (~2 MB), not the whole table. Never throws on bad content.
   */
  forEachRow(
    fn: (row: { sessionId: string; seq: number; eventSha: string; rawText: string | null }) => void,
    sessions?: readonly string[],
    /** When set: a row whose top-level event_type is NOT accepted is delivered with rawText=null and never JSON-parsed (memory/CPU). */
    acceptType?: (eventType: string) => boolean,
  ): void {
    const shards = sessions === undefined
      ? Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))
      : [...new Set(sessions.map(shardOf))];
    const want = sessions === undefined ? undefined : new Set(sessions);
    // regex captures are V8 SLICED strings that pin the whole shard text: copy what is retained.
    const sids = new Map<string, string>();
    const flat = (x: string): string => Buffer.from(x, 'latin1').toString('latin1');
    const internSid = (x: string): string => { let v = sids.get(x); if (v === undefined) { v = Buffer.from(x, 'utf8').toString('utf8'); sids.set(v, v); } return v; };
    const handle = (line: string): void => {
      if (line.length === 0) return;
      if (acceptType !== undefined) {
        // Line = ["<sid>",<seq>,"<sha>","<escaped raw json>"]. Inside the escaped raw the key reads \"event_type\":\"X\".
        const h = LINE_HEAD.exec(line);
        if (h !== null && (want === undefined || want.has(h[1]!))) {
          const k = line.indexOf(ESCAPED_TYPE_KEY, h[0].length);
          if (k >= 0) {
            const e = line.indexOf('\\"', k + ESCAPED_TYPE_KEY.length);
            const t = e < 0 ? null : line.slice(k + ESCAPED_TYPE_KEY.length, e);
            if (t !== null && !t.includes('\\') && !acceptType(t)) { fn({ sessionId: internSid(h[1]!), seq: Number(h[2]), eventSha: flat(h[3]!), rawText: null }); return; }
          }
        }
      }
      try {
        const v = JSON.parse(line) as unknown;
        if (!Array.isArray(v) || v.length !== 4) return;
        const [sessionId, seq, eventSha, raw] = v as [unknown, unknown, unknown, unknown];
        if (typeof sessionId !== 'string' || typeof seq !== 'number' || typeof eventSha !== 'string' || typeof raw !== 'string') return;
        if (want !== undefined && !want.has(sessionId)) return;
        fn({ sessionId, seq, eventSha, rawText: raw });
      } catch { /* torn or glued line: skip */ }
    };
    const buf = Buffer.allocUnsafe(256 * 1024);
    for (const shard of shards) {
      const f = this.file(shard);
      if (!existsSync(f)) continue;
      // Chunked read (256 KB): the largest shard is ~16 MB; never hold a whole shard as one string.
      let fd: number;
      try { fd = openSync(f, 'r'); } catch { continue; }
      try {
        const dec = new StringDecoder('utf8');
        let carry = '';
        for (;;) {
          let n: number;
          try { n = readSync(fd, buf, 0, buf.length, null); } catch { break; }
          if (n <= 0) { handle(carry + dec.end()); break; }
          const chunk = carry + dec.write(buf.subarray(0, n));
          let start = 0;
          for (let nl = chunk.indexOf('\n', start); nl >= 0; nl = chunk.indexOf('\n', start)) { handle(chunk.slice(start, nl)); start = nl + 1; }
          carry = chunk.slice(start);
        }
      } finally { try { closeSync(fd); } catch { /* ignore */ } }
    }
  }

  /** Load rows of the given sessions (all sessions when `sessions` is undefined). Never throws on bad content. */
  load(sessions?: readonly string[]): CachedRow[] {
    const rows: CachedRow[] = [];
    this.forEachRow((r) => { rows.push({ sessionId: r.sessionId, seq: r.seq, eventSha: r.eventSha, raw: Buffer.from(r.rawText ?? '', 'utf8') }); }, sessions);
    return rows;
  }

  /** Append rows (one write per shard). Best effort: a cache write failure never fails a read. */
  append(rows: readonly CachedRow[]): void {
    if (rows.length === 0) return;
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const byShard = new Map<string, string[]>();
      for (const r of rows) {
        const lines = byShard.get(shardOf(r.sessionId)) ?? [];
        lines.push(JSON.stringify([r.sessionId, r.seq, r.eventSha, r.raw.toString('utf8')]));
        byShard.set(shardOf(r.sessionId), lines);
      }
      for (const [shard, lines] of byShard) appendFileSync(this.file(shard), `${lines.join('\n')}\n`, { mode: 0o600 });
    } catch { /* best effort */ }
  }

  private syncFile(scope?: readonly string[]): string {
    const tag = scope === undefined ? 'all' : createHash('sha1').update([...scope].sort().join('\u0000')).digest('hex').slice(0, 10);
    return path.join(this.dir, `synced-${tag}.txt`);
  }

  /** ms since the last completed full sync of this scope, or null when unknown. Never throws. */
  syncAgeMs(scope?: readonly string[], now: number = Date.now()): number | null {
    try {
      const at = Number(readFileSync(this.syncFile(scope), 'utf8').trim());
      return Number.isFinite(at) ? now - at : null;
    } catch { return null; }
  }

  /** Record that a full sync of this scope completed now. Best effort. */
  markSynced(scope?: readonly string[], now: number = Date.now()): void {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writeFileSync(this.syncFile(scope), String(now), { mode: 0o600 });
    } catch { /* best effort */ }
  }

  /** Drop everything (stale/mismatched cache). */
  reset(): void {
    try { rmSync(this.dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
