// src/orchestration/schedule/admission/store-read.ts — the admission
// read seam. Split out of loop.ts (scheduler/ reorg C5): a direct JSONL
// reader on the N7 pending list, owned by the reader lane; kept in loop.ts
// through C1-C4 deliberately, moved last so its N7 ownership could be
// re-pointed independently of the rest of the admission split.

import type { EventReader } from '#src/store/event-store/types.ts';
import { selectStoreReader } from '#src/gateway/reads/store-reader.ts';
import { rethrowStoreUnavailable } from '#src/gateway/reads/postgres-reader.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';

/**
 * Committed Store bytes for admission decisions. Tolerant by design: a
 * truncated tail is integrity tooling's business, not admission's — the
 * committed prefix stays authoritative and unreadable files are skipped.
 *
 * the scan goes through the repository port's
 * read-scoped sync kernel (JsonlSyncEvidenceReader) — the SAME
 * committed-prefix reader the status/usage/census seam (harness/app/
 * queries.ts) and the maintenance seam (harness/app/maintenance.ts) read
 * through. Session enumeration is the reader's listSessions (N7 G4); no locks, no
 * writes, no second writer (the port's append remains the store's only
 * writer). The exported function is the read seam: the byte-identity parity
 * proof in loop.test.ts reads through it.
 * DISCLOSED DELTA vs the former hand-rolled whole-file scan (same class as
 * maintenance.ts, DISCLOSED not silently absorbed):
 * a blank or unparseable COMPLETE line now ENDS the read of that shard, and
 * a final line without its terminating newline is uncommitted and no longer
 * served — both remain observable as tail conditions via the same kernel.
 * Healthy shards (every line complete, newline-terminated, parseable) read
 * byte-identically; parity is proven in loop.test.ts (S21 parity test).
 * Every admission consumer of this function (caps, occupancy census,
 * provider backpressure, the admission gate) now acts on the committed
 * prefix only, which is the store's authoritative committed state; an
 * in-flight/unterminated append is no longer served as if committed.
 * NOT part of this migration: the loop's `recorder.readCommitted()` reads of
 * its OWN in-flight shard — in-flight-capable by design, and the port
 * deliberately never serves uncommitted state, so those reads have no
 * committed-prefix equivalent and stay on the Recorder.
 */
// N7 G4 §1b: sessions come from the ZENER_STORE_AUTHORITY-selected reader
// (EventReader.listSessions), selected per call so every admission decision
// reads a caught-up store; no sessions/ scan here.
//
// ORDERING (found by a test-fixing worker, reproduced by renaming a session):
// `listSessions` returns session ids in LEXICAL order (sorted, Postgres
// repository), not chronological order. Events used to be appended to the
// result in that per-session scan order — i.e. every event of session A
// before every event of session B whenever A < B lexically — regardless of
// which was actually recorded first. A release event living in a
// lexically-LATER session than the claim it frees (e.g. the claim in
// `sess-<task>`/`seed-UB1`, its release in `release-<run>`) was processed
// BEFORE the admission it frees, so closeKey() in census.ts found nothing to
// close and the claim stayed open forever after — the exact class of bug
// orphan-analysis.ts already documented against this function's old
// filename-order reads. (orphan-analysis.ts itself removed 2026-09-25 —
// dead code; — this historical note stays.)
//
// FIX: sort the merged events by `recorded_at` (the recorder's own commit
// timestamp — the only field that reflects real-world order across shards),
// tiebreaking on (session_id, session_seq) for stability when two events
// share a timestamp. This matches the lifecycle semantics every consumer
// already assumes (census.ts, the former orphan-analysis.ts, loop.ts's escalation
// rehydration): a later real-world event must be seen as later, no matter
// which session/shard happened to sort first. Applying releases "after"
// admissions was rejected as a fix: it would silently reorder unrelated
// event kinds (e.g. two admissions, or an admission and an unrelated
// terminal event) and only patches the one symptom this bug report names,
// not the general class every consumer above is exposed to.
export async function readStoreEventsForAdmission(readerArg?: Pick<EventReader, 'listSessions' | 'readCommitted'>, options: { strict?: boolean } = {}): Promise<StoredEvent[]> {
  const reader = readerArg ?? await selectStoreReader();
  let sessionIds: readonly string[];
  try {
    sessionIds = await reader.listSessions();
  } catch (error) {
    rethrowStoreUnavailable(error);
    if (options.strict) throw error;
    return []; // unreadable store: nothing has ever been admitted
  }
  const events: StoredEvent[] = [];
  for (const sessionId of sessionIds) {
    let committed: StoredEvent[];
    try {
      committed = (await reader.readCommitted(sessionId)).events;
    } catch (error) {
      rethrowStoreUnavailable(error);
      if (options.strict) throw error;
      continue; // shard vanished or is unreadable: skip the file, as before
    }
    for (const event of committed) events.push(event);
  }
  events.sort((a, b) => {
    if (a.recorded_at < b.recorded_at) return -1;
    if (a.recorded_at > b.recorded_at) return 1;
    if (a.session_id < b.session_id) return -1;
    if (a.session_id > b.session_id) return 1;
    return a.session_seq - b.session_seq;
  });
  return events;
}
