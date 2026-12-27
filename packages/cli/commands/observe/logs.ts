// cli/commands/logs.ts — `harness observe logs`: read committed events from the store.
// Implements docs/contracts/CLI-CONTRACT.md `harness observe logs`.
//
// - Read-only: no locks taken, nothing written, no backfill.
// - SURFACES integrity gaps (missing session_seq within a shard) in the
//   output — never hides or repairs them.
// - `--limit` bounds: default 100, min 1, max 1000; out-of-range => exit 2.
// - `--follow` polls committed Store events and exits cleanly when
//   ctx.abortSignal aborts (SIGINT, wired by the CLI entry point); required —
//   refused with exit 1 if absent.
// - `--json` emits raw events (same objects the store persists).

import type { Command, CommandContext, CommandResult } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { readAllEvents, readAllEventsDetailed } from '../../../../src/gateway/reads/queries.ts';
import type { RawEvent, ScopedReadDisclosure } from '../../../../src/gateway/reads/types.ts';
import { queryActionTrace } from '../../../../src/orchestration/action-trace.ts';
import { StoreUnavailableError } from '../../../../src/gateway/reads/postgres-reader.ts';

export const VALUE_FLAGS = ['task-id', 'session', 'limit', 'product'] as const;
const FOLLOW_MIN_DELAY_MS = 250;
const FOLLOW_MAX_DELAY_MS = 5_000;
export const BOOL_FLAGS = ['json', 'follow', 'action-trace'] as const;

const DEFAULT_LIMIT = 100;
const MIN_LIMIT = 1;
const MAX_LIMIT = 1000;

export interface SeqGap {
  session_id: string;
  missing_from: number;
  missing_to: number;
}

// Detect missing session_seq values within each shard's committed events.
// Surfaces gaps; NEVER backfills or renumbers.
export function detectSeqGaps(events: RawEvent[]): SeqGap[] {
  const bySession = new Map<string, Set<number>>();
  for (const e of events) {
    if (e.session_seq < 1) continue; // unparseable/malformed rows are surfaced separately
    let set = bySession.get(e.session_id);
    if (set === undefined) {
      set = new Set();
      bySession.set(e.session_id, set);
    }
    set.add(e.session_seq);
  }
  const gaps: SeqGap[] = [];
  for (const [session_id, seqs] of bySession) {
    const sorted = [...seqs].sort((a, b) => a - b);
    const min = sorted[0]!;
    const max = sorted[sorted.length - 1]!;
    for (let s = min; s <= max; s++) {
      if (!seqs.has(s)) {
        const last = gaps[gaps.length - 1];
        if (last && last.session_id === session_id && last.missing_to === s - 1) {
          last.missing_to = s; // extend the contiguous run
        } else {
          gaps.push({ session_id, missing_from: s, missing_to: s });
        }
      }
    }
  }
  return gaps;
}

export const logs: Command = async (ctx: CommandContext): Promise<CommandResult> => {
  const parsed = parseFlags(ctx.argv, { value: VALUE_FLAGS, boolean: BOOL_FLAGS });
  if ('error' in parsed) {
    ctx.stderr(`harness logs: ${parsed.error}`);
    return { exitCode: 2 };
  }
  const flags = parsed.parsed.flags;

  // limit bounds: default 100, min 1, max 1000. Out-of-range => usage error.
  let limit = DEFAULT_LIMIT;
  const limitFlag = flags.get('limit');
  if (limitFlag !== undefined) {
    const n = Number(typeof limitFlag === 'string' ? limitFlag : NaN);
    if (!Number.isInteger(n) || n < MIN_LIMIT || n > MAX_LIMIT) {
      ctx.stderr(`harness logs: --limit must be an integer between ${MIN_LIMIT} and ${MAX_LIMIT}`);
      return { exitCode: 2 };
    }
    limit = n;
  }

  const taskId = typeof flags.get('task-id') === 'string' ? (flags.get('task-id') as string) : undefined;
  const sessionId = typeof flags.get('session') === 'string' ? (flags.get('session') as string) : undefined;
  const productId = typeof flags.get('product') === 'string' ? (flags.get('product') as string) : undefined;
  if (productId === '') {
    ctx.stderr('harness logs: --product requires a non-empty value');
    return { exitCode: 2 };
  }
  if (productId !== undefined) {
    if (ctx.productRegistry === undefined) {
      ctx.stderr('harness logs: PRODUCT_REGISTRY_REQUIRED: Product isolation requires --registry <path>; the existing unscoped-store fallback is refused');
      return { exitCode: 3 };
    }
    if (ctx.productRegistry.getProduct(productId) === undefined) {
      ctx.stderr(`harness logs: PRODUCT_NOT_FOUND: Product id '${productId}' is not registered`);
      return { exitCode: 3 };
    }
  }

  // S18-SCOPED-READ-DISCLOSE: same events readAllEvents returned, plus a
  // disclosure of what the product scope withheld and why. Filtering
  // semantics are unchanged; the exclusion is surfaced instead of silenced.
  let scopedRead: Awaited<ReturnType<typeof readAllEventsDetailed>>;
  try {
    scopedRead = await readAllEventsDetailed(productId, ctx.eventReader?.());
  } catch (error) {
    if (!(error instanceof StoreUnavailableError)) throw error;
    ctx.stderr(`harness logs: STORE_READ_FAILED: ${error.message}`);
    return { exitCode: 1 };
  }
  const allEvents = scopedRead.events;
  const disclosure = scopedRead.disclosure;
  // A filtered event list is not a valid integrity scope: untagged events from
  // the same shard would look like missing sequence numbers. Keep the complete
  // shard(s) for gap detection, then apply the display filter.
  const relevantSessions = new Set(
    allEvents
      .filter((e) =>
        (taskId === undefined || e.task_id === taskId || e.correlation?.task_id === taskId) &&
        (sessionId === undefined || e.session_id === sessionId),
      )
      .map((e) => e.session_id),
  );
  const integrityScope = allEvents.filter((e) =>
    relevantSessions.has(e.session_id) &&
    (sessionId === undefined || e.session_id === sessionId),
  );
  let events = allEvents;
  if (taskId !== undefined) events = events.filter((e) => e.task_id === taskId);
  if (sessionId !== undefined) events = events.filter((e) => e.session_id === sessionId);
  const actionTrace = flags.has('action-trace');
  const traceQuery = actionTrace ? queryActionTrace(events as unknown as import('../../../../src/store/guard/types.ts').StoredEvent[], { session_id: sessionId, task_id: taskId }) : undefined;
  const traceAbsence = traceQuery?.absence;
  if (traceQuery !== undefined) events = [...traceQuery.events] as unknown as RawEvent[];

  // Sort chronologically: by recorded_at, then session, then seq.
  events.sort((a, b) =>
    a.recorded_at.localeCompare(b.recorded_at) ||
    a.session_id.localeCompare(b.session_id) ||
    a.session_seq - b.session_seq,
  );

  // Integrity gaps are computed over complete relevant shards and surfaced
  // regardless of the limit — the tail must not hide a gap.
  const gaps = detectSeqGaps(integrityScope);

  const page = events.slice(-limit); // tail: most recent `limit` events

  // One self-describing line: 'no product_id' (product UNKNOWN — attributable
  // to no product, the queried one included) is distinct from 'a different
  // product'. Unknown is never inferred to belong to the queried product.
  const productScopeLine = (d: ScopedReadDisclosure): string =>
    `PRODUCT_SCOPE product_id=${d.product_id} excluded_unknown=${d.excluded_unknown} ` +
    `(events with no product_id — product UNKNOWN, attributable to no product) ` +
    `excluded_other_product=${d.excluded_other_product} ` +
    '(events belonging to a different product); neither is shown';

  const emitPage = (items: RawEvent[], initial: boolean): void => {
    if (flags.has('json')) ctx.stdout(JSON.stringify({
      count: items.length,
      total_matching: events.length,
      integrity_gaps: gaps,
      ...(traceAbsence !== undefined ? { trace_absence: traceAbsence } : {}),
      // Scope disclosure travels with the snapshot it describes (initial page).
      ...(initial && disclosure !== null ? { product_scope: disclosure } : {}),
      events: items,
    }));
    else for (const e of items) ctx.stdout(`${e.recorded_at} seq=${e.session_seq} session=${e.session_id} ${e.event_type}${e.task_id ? ` task=${e.task_id}` : ''}`);
  };
  if (flags.has('follow')) {
    // --follow's termination is driven entirely by ctx.abortSignal — no
    // process.once('SIGINT') fallback here. The CLI entry (cli/harness.ts
    // main(), the single dispatch point) always supplies one, wired to real
    // SIGINT; an embedder calling logs() directly must supply its own. This
    // is refused up front, before any output, rather than silently hanging
    // with no way to stop.
    if (ctx.abortSignal === undefined) {
      ctx.stderr('harness logs: --follow requires ctx.abortSignal (supplied by the CLI entry point; an embedder calling logs() directly must provide its own AbortSignal)');
      return { exitCode: 1 };
    }
    const signal = ctx.abortSignal;
    emitPage(page, true);
    if (!flags.has('json') && disclosure !== null) ctx.stdout(productScopeLine(disclosure));
    // Non-interactive callers receive a deterministic snapshot; an interactive
    // terminal stays attached until stopped.
    // A pipe is a perfectly reasonable place to stream: non-TTY callers get
    // the same live tail as an interactive terminal, not a silent one-shot.
    let seen = events.length;
    // exponential backoff 250 ms -> 5 s while nothing new arrives (was a fixed 250 ms = 4 Store
    // round-trips/s per follower, each a full tails scan); any new event resets it to 250 ms.
    let delayMs = FOLLOW_MIN_DELAY_MS;
    while (!signal.aborted) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      // S18: follow reads the SAME scoped read the snapshot came from — it
      // previously re-read UNSCOPED, silently ignoring --product entirely
      // (same silent-scope defect class, opposite sign).
      const latest = (await readAllEvents(productId, ctx.eventReader?.())).filter((e) => (!taskId || e.task_id === taskId) && (!sessionId || e.session_id === sessionId));
      latest.sort((a,b) => a.recorded_at.localeCompare(b.recorded_at) || a.session_id.localeCompare(b.session_id) || a.session_seq - b.session_seq);
      if (latest.length > seen) { emitPage(latest.slice(seen), false); seen = latest.length; delayMs = FOLLOW_MIN_DELAY_MS; }
      else delayMs = Math.min(delayMs * 2, FOLLOW_MAX_DELAY_MS);
    }
    return { exitCode: 0 };
  }

  if (flags.has('json')) {
    ctx.stdout(JSON.stringify({
      count: page.length,
      total_matching: events.length,
      // S18-SCOPED-READ-DISCLOSE: structured disclosure of the withheld
      // remainder, absent only when the read was not product-scoped.
      ...(disclosure !== null ? { product_scope: disclosure } : {}),
      ...(gaps.length > 0 ? { integrity_gaps: gaps } : { integrity_gaps: [] }),
      ...(traceAbsence !== undefined ? { trace_absence: traceAbsence } : {}),
      events: page,
    }));
  } else {
    for (const gap of gaps) {
      ctx.stdout(
        `INTEGRITY_GAP session=${gap.session_id} missing_seq=${gap.missing_from}..${gap.missing_to}`,
      );
    }
    for (const e of page) {
      const scope = e.task_id !== undefined ? ` task=${e.task_id}` : '';
      ctx.stdout(
        `${e.recorded_at} seq=${e.session_seq} session=${e.session_id} ${e.event_type}${scope}`,
      );
    }
    ctx.stdout(`showing ${page.length} of ${events.length} events${gaps.length > 0 ? ` (${gaps.length} integrity gap(s) surfaced)` : ''}`);
    if (disclosure !== null) ctx.stdout(productScopeLine(disclosure));
  }
  return { exitCode: 0 };
};
