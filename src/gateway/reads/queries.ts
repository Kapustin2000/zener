// harness/app/queries.ts — the Epic 9 read-side application seam (E9-T7).
//
// Same boundary `harness/app/maintenance.ts` established for the maintenance
// commands, extended to the remaining six read/act CLI commands (status,
// usage, census, stop, retry, verify): this module OWNS the Recorder
// lifecycle, the store reads, the runtime calls (pane census, tab close) and
// the task-state transitions; each exported function takes plain inputs,
// returns plain data, and carries the operator-facing message WITHOUT the
// command prefix (the CLI renders and maps exit codes). Exit codes never
// enter this module.
//
// BEHAVIOUR PARITY: every recorded payload below is key-for-key identical to
// the pre-seam CLI code this module was extracted from (snake_case keys
// preserved verbatim at the recording boundary). The commands were moved, not
// redesigned. The Recorder attaches its fixed nine-key correlation envelope
// (child_session_id, delivery_attempt_id, parent_session_id, recipient_id,
// refs, run_id, sender_id, source_event_id, task_id) exactly as before.
//
// CENSUS FAIL-CLOSED RULE (load-bearing): an unreadable runtime census is
// NEVER narrowed to an empty one. `runPaneCensus` propagates every runtime
// read failure to the caller, and `recordCensusUnavailable` persists the
// `pane_census_unavailable` condition when a run id can name the shard — the
// CLI may then exit 1, but the evidence of the failure is durable.

import { Recorder } from '#src/orchestration/core/recorder.ts';
import { transition, makeTaskRecord } from '#src/orchestration/core/task.ts';
import type { TaskRecord } from '#src/orchestration/core/types.ts';
import type { HerdrExecutor } from '#src/runtime/herdr/herdr-gateway.ts';
import { liveCensus, recordCensus } from '#src/runtime/census/pane-census.ts';
import type { CensusReport } from '#src/runtime/census/types.ts';
// S-SDK-RUNTIME-GATEWAY:
// closeStoppedPane -> gateway.stopAgent (legacy `executor` seam unchanged,
// still wins when passed), reading `.agentId`/`.runtimeRef` off the closed
// `AgentInfo` (no index signature). No direct herdr-tab closeTab import
// remains. Census owns Herdr-specific raw-field interpretation inside
// runtime/census; this consumer supplies the same RuntimeGateway port.
import type { AgentInfo, RuntimeGateway } from '#src/runtime/ports/runtime-gateway.ts';
import { HerdrRuntimeGateway } from '#src/runtime/herdr/herdr-gateway.ts';
import { openSessionWriter } from '#src/store/session-writer.ts';
import { productIdForRun } from '../maintenance/maintenance.ts';
import type { EventReader } from '#src/store/event-store/types.ts';
import { selectStoreReader } from './store-reader.ts';
import { rethrowStoreUnavailable } from './postgres-reader.ts';
import { redactText, type Redactable } from '#src/store/guard/redaction.ts';
import { MAX_DECISION_STRING_BYTES } from '#src/store/guard/schema.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';
import { PRODUCT_UNKNOWN, resolveProductId } from '../registry/product.ts';
import type { ResolvedProductId } from '../registry/types.ts';
import type {
  QueryDeps,
  ScopedReadDisclosure,
  DetailedEventRead,
  RawEvent,
  TaskView,
  UsageVerdictItem,
  StopPaneKillInput,
  RetryOutcome,
  AdmissionShape,
  VerificationOutcome,
} from './types.ts';

// C1 shims (types-split P1): these types moved to ./types.ts; this type-only
// re-export keeps importers of queries.ts unchanged (SHIM INVENTORY in
// ./types.ts; enforced by types-placement.test.ts).
export type {
  QueryDeps,
  ScopedReadDisclosure,
  DetailedEventRead,
  RawEvent,
  TaskView,
  UsageVerdictItem,
  StopPaneKillInput,
  RetryOutcome,
  AdmissionShape,
  VerificationOutcome,
  CensusReport,
} from './types.ts';

// --- shared plumbing ---------------------------------------------------------

// The default RuntimeGateway: built once with Herdr defaults and shared by
// census and close operations when no test/embedding seam is supplied.
const defaultRuntimeGateway: RuntimeGateway = new HerdrRuntimeGateway();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// =============================================================================
// Store reads (shared by status/stop/usage/census/retry/verify)
// =============================================================================

// Read-only scan of committed shard lines. Never opens a lock, never writes.
// (status semantics: StoredEvent-typed parse of every committed line.)
//
// E12-T10: OPTIONAL second parameter, narrowing only. Omitting it (every
// existing caller) returns exactly what this function returned before this
// change — byte-identical. When provided, it is resolved through the SAME
// resolveProductId() the UI/HTTP layers use (never a second convention):
// passing a concrete Product id returns only events that resolve to that id,
// and passing PRODUCT_UNKNOWN returns only events with no product_id at all.
// A Product id is never treated as a wildcard and UNKNOWN events are never
// silently folded into a named Product's result.
export async function readStoreEvents(productId?: ResolvedProductId, reader?: EventReader): Promise<StoredEvent[]> {
  return (await readStoreEventsDetailed(productId, reader)).events;
}

export async function readStoreEventsDetailed(
  productId?: ResolvedProductId,
  // N7 G4 §1b: the ZENER_STORE_AUTHORITY-selected reader, chosen per call. Not quiet:
  // this read has always printed the selector's postgres_read_authority line.
  reader?: EventReader,
): Promise<DetailedEventRead<StoredEvent>> {
  const r = reader ?? await selectStoreReader({ quiet: false });
  let sessionIds: readonly string[];
  try {
    sessionIds = await r.listSessions();
  } catch (error) {
    rethrowStoreUnavailable(error);
    return { events: [], disclosure: productId === undefined ? null : { product_id: productId, excluded_unknown: 0, excluded_other_product: 0 } };
  }
  const events: StoredEvent[] = [];
  let excludedUnknown = 0;
  let excludedOtherProduct = 0;
  for (const sessionId of sessionIds) {
    let committed: StoredEvent[];
    try {
      committed = (await r.readCommitted(sessionId)).events;
    } catch (error) {
      rethrowStoreUnavailable(error);
      continue;
    }
    for (const event of committed) {
      if (productId !== undefined) {
        const resolved = resolveProductId(event);
        if (resolved !== productId) {
          // Named absence vs different attribution: counted SEPARATELY, never
          // collapsed — collapsing them would re-invent the defect in reverse.
          if (resolved === PRODUCT_UNKNOWN) excludedUnknown++; else excludedOtherProduct++;
          continue;
        }
      }
      events.push(event);
    }
  }
  return {
    events,
    disclosure: productId === undefined ? null : { product_id: productId, excluded_unknown: excludedUnknown, excluded_other_product: excludedOtherProduct },
  };
}

// Read committed events from every session the selected store reader lists.
// Pure read: no locks are taken, nothing is written. Lines that do not parse
// are skipped (a truncated tail is the shard writer's quarantine concern).
//
// US014-T6: every field on the line is preserved VERBATIM. Only the fields
// this reader itself derives (session_id from the filename) or has always
// coerced (session_seq/recorded_at/event_type/payload) are set explicitly;
// everything else — correlation, delivery, redaction, source_at, event_id,
// schema_version, agent_id, host_id, and any future field — passes through
// exactly as persisted. Absence is evidence, not a gap to fill: a field
// missing on disk is missing after the read, a null survives as null, and
// nothing is normalised, defaulted, or backfilled. The reader reads and
// returns; it does not validate, repair, or interpret.
// E12-T10: OPTIONAL second parameter, narrowing only — same contract as
// readStoreEvents above. Every field the caller sees passes through exactly
// as before; the ONLY change on the filtered path is which lines are
// admitted into the result at all. Resolution goes through resolveProductId
// (product.ts), so a raw line missing product_id is filtered the same way a
// StoredEvent missing it is: as PRODUCT_UNKNOWN, never as a match for a named
// Product and never silently defaulted to "current".
export async function readAllEvents(productId?: ResolvedProductId, reader?: EventReader, eventTypes?: ReadonlySet<string>): Promise<RawEvent[]> {
  return (await readAllEventsDetailed(productId, reader, eventTypes)).events;
}

// S18-SCOPED-READ-DISCLOSE: detailed variant of readAllEvents — same loop,
// same per-line decisions, plus the ScopedReadDisclosure counters documented
// above. Counts classify the SAME population the events come from, so
// `shown + excluded_unknown + excluded_other_product` equals every parseable
// committed line in the scanned shards.
export async function readAllEventsDetailed(
  productId?: ResolvedProductId,
  // N7 G4 §1b: the ZENER_STORE_AUTHORITY-selected reader, chosen per call. Not quiet:
  // this read has always printed the selector's postgres_read_authority line.
  reader?: EventReader,
  // optional event_type allow-list. Rows of other types are dropped BEFORE they are
  // retained (peak RSS of census-style callers that fold only a few event kinds). Default = all rows.
  eventTypes?: ReadonlySet<string>,
): Promise<DetailedEventRead<RawEvent>> {
  const r = reader ?? await selectStoreReader({ quiet: false });
  let sessionIds: readonly string[];
  try {
    sessionIds = await r.listSessions();
  } catch (error) {
    rethrowStoreUnavailable(error);
    return { events: [], disclosure: productId === undefined ? null : { product_id: productId, excluded_unknown: 0, excluded_other_product: 0 } };
  }
  const events: RawEvent[] = [];
  let excludedUnknown = 0;
  let excludedOtherProduct = 0;
  for (const session_id of sessionIds) {
    let committed: StoredEvent[];
    try {
      committed = (await r.readCommitted(session_id)).events;
    } catch (error) {
      rethrowStoreUnavailable(error);
      continue;
    }
    for (const obj of committed) {
      if (eventTypes !== undefined && !(typeof obj.event_type === 'string' && eventTypes.has(obj.event_type))) continue;
      if (productId !== undefined) {
        const resolved = resolveProductId(obj);
        if (resolved !== productId) {
          if (resolved === PRODUCT_UNKNOWN) excludedUnknown++; else excludedOtherProduct++;
          continue;
        }
      }
      const raw: Record<string, unknown> = {};
      Object.assign(raw, obj);
      raw.session_id = session_id;
      raw.session_seq = typeof obj.session_seq === 'number' ? obj.session_seq : -1;
      raw.recorded_at = typeof obj.recorded_at === 'string' ? obj.recorded_at : '';
      raw.event_type = typeof obj.event_type === 'string' ? obj.event_type : '';
      raw.payload = isRecord(obj.payload) ? obj.payload : {};
      events.push(raw as RawEvent);
    }
  }
  return {
    events,
    disclosure: productId === undefined ? null : { product_id: productId, excluded_unknown: excludedUnknown, excluded_other_product: excludedOtherProduct },
  };
}

// US014-T41 (IA-003): the per-run truth set. One latest view per distinct
// (task_id, run_id) pair, in committed append order. Two runs sharing a
// task_id stay DISTINCT here — collapsing them is how `close --task-id` came
// within reach of reclaiming the LIVE orchestrator pane w7:p9J while the
// duplicate ghost admission ORCH-20260917T110831010Z sat next to it in the
// store (decision D-T23-001; audit finding IA-003).
// zb-t02 ghost rows: the states from which a run_end verdict may still pull
// the displayed state. A record that already reached a terminal state keeps it
// (terminal-source precedence, ALGEBRA.md rule 1) — in a healthy store a void
// pass can never follow a real terminal anyway, because both void writers
// (claim-release.ts, maintenance.ts voidOrchestratorAdmission) refuse an
// already-ended run.
const NON_TERMINAL_STATES: readonly string[] = ['admitted', 'started', 'running', 'retryable', 'contact_unknown'];

// The ONE fold every consumer uses to ask "what state did this run end up in":
// the Store's own run_end / child_killed verdict (run_outcome) governs a view
// whose record snapshot is still non-terminal; otherwise the record state.
// `observe status`, `failover --scan`, `stop` and provider-limited inspection
// all read through this — never raw record.state — so a voided/killed ghost
// row is never treated as live (zener-t11b).
export function effectiveTaskState(view: Pick<TaskView, 'record' | 'run_outcome'>): string {
  return view.run_outcome ?? view.record.state;
}

export function latestTaskViewsByRun(events: readonly (RawEvent | StoredEvent)[]): TaskView[] {
  // Events arrive in committed append order (sessions sorted by id via
  // EventReader.listSessions, lines in seq order), so the LAST event per
  // (task_id, run_id) wins. (Before N7 G4 the sort was by shard FILE name; the
  // two differ only for an id that prefixes another followed by a char below '.'.) Shard `recorded_at`
  // is stamped by the shard writer and is not monotonic across injections.
  const views = new Map<string, TaskView>();
  // Pane assignment is deliberately separate from admission: admission is
  // persisted before a runtime pane exists, while pane_lifecycle carries the
  // later binding without a record snapshot.
  const panes = new Map<string, { tab_id: string | null; pane_id: string | null }>();
  // zb-t02 (ghost admitted rows): run_end is the Store's OWN terminal verdict
  // for a run, and a void pass (claim-release.ts void_leaf, maintenance.ts
  // voidOrchestratorAdmission) commits integrity_condition + run_end(outcome=…)
  // WITHOUT a `record` snapshot. The record-only fold below therefore kept
  // reading the stale admitted snapshot forever, and `observe status` displayed
  // `state=admitted` for runs the Store had already terminated. A run_end
  // names the run and deliberately NOT the task (claim-release.ts: a
  // task-scoped run_end would read as terminating every run sharing that task
  // id), so this index is keyed by run_id and joined onto the per-run views
  // after the scan.
  const runEnds = new Map<string, { outcome: string | null; at: string }>();
  // zb-t02 upper tail: a child_killed whose embedded record snapshot is still
  // non-terminal (e.g. TDS-PROJECTOR-POISON-20260928-1) is likewise terminal
  // evidence — the census fold (terminatedRunIdsFromEvents) counts child_killed,
  // and the executions projector already projects child_killed as state 'killed'
  // ("the record's own state is not what the execution ended as"). Tracked by
  // run so the fold below can surface the same verdict.
  const killedSnapshots = new Map<string, string>();
  for (const ev of events) {
    const payload = ev.payload as Record<string, unknown> | null;
    const rec = payload?.record as TaskRecord | undefined;
    const eventTaskId = ev.task_id ?? ev.correlation?.task_id;
    const eventRunId = ev.run_id ?? ev.correlation?.run_id;

    if (ev.event_type === 'run_end' && typeof eventRunId === 'string') {
      const outcome = payload?.outcome;
      runEnds.set(eventRunId, {
        outcome: typeof outcome === 'string' && outcome.length > 0 ? outcome : null,
        at: ev.recorded_at,
      });
    }

    if (ev.event_type === 'pane_lifecycle' && typeof eventTaskId === 'string' && typeof eventRunId === 'string') {
      const key = `${eventTaskId}\u0000${eventRunId}`;
      const prior = panes.get(key) ?? { tab_id: null, pane_id: null };
      const transition = payload?.transition;
      const next = transition === 'pane_reclaimed'
        ? { tab_id: null, pane_id: null }
        : {
            tab_id: typeof payload?.tab_id === 'string' ? payload.tab_id : prior.tab_id,
            pane_id: typeof payload?.pane_id === 'string' ? payload.pane_id : prior.pane_id,
          };
      panes.set(key, next);
      const view = views.get(key);
      if (view) {
        view.record = { ...view.record, tab_id: next.tab_id, pane_id: next.pane_id };
        view.last_event_at = ev.recorded_at;
        view.last_event_type = ev.event_type;
      }
    }

    if (!rec || typeof rec.task_id !== 'string' || typeof rec.state !== 'string') continue;
    const key = `${rec.task_id}\u0000${rec.run_id}`;
    const pane = panes.get(key);
    const record = pane === undefined ? rec : { ...rec, tab_id: pane.tab_id, pane_id: pane.pane_id };
    views.set(key, {
      task_id: rec.task_id,
      record,
      run_outcome: null,
      last_event_at: ev.recorded_at,
      last_event_type: ev.event_type,
    });
    if (ev.event_type === 'child_killed' && NON_TERMINAL_STATES.includes(rec.state)) {
      killedSnapshots.set(rec.run_id, ev.recorded_at);
    }
  }
  // Fold pass: a run_end verdict governs the DISPLAYED state of a view whose
  // record is still non-terminal, and the run's end is itself the last event —
  // `last_event=pane_lifecycle@…` on an ended run is exactly the stale evidence
  // the state field used to be. An outcome-less run_end is terminal evidence
  // for the census fold but carries no display state of its own: the record
  // state stays and nothing is invented.
  for (const view of views.values()) {
    const killedAt = killedSnapshots.get(view.record.run_id);
    const end = runEnds.get(view.record.run_id);
    // A later run_end verdict outranks an earlier kill snapshot; in a healthy
    // store the two never coexist (both void writers refuse an already-ended
    // run), so this ordering guard is purely defensive.
    if (killedAt !== undefined && (end === undefined || end.at < killedAt)) {
      if (NON_TERMINAL_STATES.includes(view.record.state)) view.run_outcome = 'killed';
      continue;
    }
    if (end === undefined) continue;
    if (end.at >= view.last_event_at) {
      view.last_event_at = end.at;
      view.last_event_type = 'run_end';
    }
    if (end.outcome !== null && NON_TERMINAL_STATES.includes(view.record.state)) {
      view.run_outcome = end.outcome;
    }
  }
  return [...views.values()];
}

// Legacy task-keyed collapse (used by `stop`). BEWARE: when two runs share a
// task_id this maps the task to whichever run committed last — close/status
// must NOT select through it (US014-T41); they use latestTaskViewsByRun.
export function latestTaskViews(events: readonly StoredEvent[]): Map<string, TaskView> {
  const views = new Map<string, TaskView>();
  for (const view of latestTaskViewsByRun(events)) {
    views.set(view.task_id, view);
  }
  return views;
}

// Latest TaskRecord for a task, reconstructed from event payloads (`record`).
// Every lifecycle event that changes a record carries the full record, so the
// store alone is sufficient. Returns null when no record exists.
export function latestRecord(events: RawEvent[], taskId: string): TaskRecord | null {
  let best: TaskRecord | null = null;
  // Terminal-source precedence (ALGEBRA.md "Terminal-source precedence" rule
  // 1 / design decision A1): a real completed/failed terminal, emitted by the
  // process itself via child_completed/child_failed, must not be overwritten
  // by a LATER child_killed snapshot for the same attempt — child_killed is
  // teardown evidence from an external observer and may be stale (it can
  // embed a pre-completion record read before the real terminal landed).
  // Attempt number for which a real child_completed/child_failed terminal has
  // been seen. After it, a same-attempt child_killed may only advance pane
  // lifecycle (verified -> pane_reclaimable, rule 2); any other snapshot it
  // carries is stale and is ignored, even after intervening progression.
  let realTerminalAttempt: number | null = null;
  for (const e of events) {
    if (e.task_id !== taskId) continue;
    const rec = (e.payload as Record<string, unknown>).record;
    if (rec === null || typeof rec !== 'object') continue;
    const r = rec as TaskRecord;
    if (r.task_id !== taskId || typeof r.state !== 'string') continue;
    // Events arrive in append order; a same-or-newer attempt always wins,
    // except: a same-attempt child_killed must not dethrone a real terminal.
    if (best !== null && r.attempt < best.attempt) continue;
    if (
      e.event_type === 'child_killed' && realTerminalAttempt === r.attempt &&
      !(r.state === 'pane_reclaimable' || (r.state === 'verified' && best?.state !== 'pane_reclaimable'))
    ) {
      continue;
    }
    best = { ...r };
    if ((e.event_type === 'child_completed' || e.event_type === 'child_failed') &&
      (r.state === 'completed' || r.state === 'failed')) realTerminalAttempt = r.attempt;
  }
  return best;
}

// Latest recorded failure class for a task (retry policy input).
export function latestFailureClass(events: RawEvent[], taskId: string): string | null {
  let best: { at: string; cls: string | null } | null = null;
  for (const e of events) {
    if (e.task_id !== taskId) continue;
    if (e.event_type !== 'child_failed' && e.event_type !== 'child_killed' && e.event_type !== 'marker_mismatch') continue;
    const cls = (e.payload as Record<string, unknown>).failure_class;
    const entry = {
      at: e.recorded_at,
      cls: typeof cls === 'string' ? cls : null,
    };
    if (best === null || entry.at >= best.at) best = entry;
  }
  return best === null ? null : best.cls;
}

// =============================================================================
// usage: persist the task-scoped budget verdict as quota_snapshot evidence
// =============================================================================

// quota_snapshot is the existing Store evidence kind for a budget/quota
// observation. It is written directly on the session shard because Recorder
// intentionally limits itself to lifecycle kinds; no new event kind or
// scheduler authorization is added. Payload keys are exactly the pre-seam
// ones: condition, scope, metric, limit, aggregate_key, guardrails.
export async function recordQuotaSnapshots(
  input: {
    sessionId: string;
    runId: string;
    metric: string;
    limit: number;
    items: readonly UsageVerdictItem[];
  },
): Promise<string[]> {
  const shard = await openSessionWriter(input.sessionId);
  const recorded: string[] = [];
  try {
    for (const item of input.items) {
      const aggregate = item.aggregate;
      const aggregateKey = aggregate.key;
      const taskId = isRecord(aggregateKey) && typeof aggregateKey.task_id === 'string'
        ? aggregateKey.task_id : undefined;
      const event = await shard.append({
        event_type: 'quota_snapshot', agent_id: 'harness-usage', host_id: 'localhost',
        correlation: { run_id: input.runId, task_id: taskId },
        run_id: input.runId,
        task_id: taskId,
        payload: { condition: 'usage_budget_verdict', scope: 'task', metric: input.metric, limit: input.limit,
          aggregate_key: aggregateKey, guardrails: item.guardrails } as unknown as Redactable,
        delivery: { capability: 'socket_delivered', exactly_once: false, source_event_id: null },
      });
      recorded.push(event.event_id);
    }
  } finally { await shard.close(); }
  return recorded;
}

// =============================================================================
// census: reconcile LIVE runtime panes against ADMITTED panes
// =============================================================================

// FAIL-CLOSED: every runtime failure PROPAGATES. The caller (CLI) records
// pane_census_unavailable and exits 1 — a read failure must never become a
// clean (empty) census report.
export async function runPaneCensus(
  deps: QueryDeps,
  input: {
    events: readonly StoredEvent[];
    scope: { cwd?: string; workspace_id?: string };
    exemptPaneIds: readonly string[];
    viewerRunId?: string;
    observedAt?: string;
  },
): Promise<CensusReport> {
  const runtime = deps.executor !== undefined
    ? new HerdrRuntimeGateway({ executor: deps.executor })
    : (deps.runtime ?? defaultRuntimeGateway);
  return liveCensus(input.events, {
    runtime,
    scope: input.scope,
    exempt_pane_ids: [...input.exemptPaneIds],
    ...(input.viewerRunId === undefined ? {} : { viewer_run_id: input.viewerRunId }),
    ...(input.observedAt === undefined ? {} : { observed_at: input.observedAt }),
    tailObservedAt: input.observedAt,
  });
}

// Persist the census report. Throws when the store cannot be opened or
// written — the CLI maps that to exit 1 so no printed verdict lacks bytes.
export async function recordCensusEvidence(
  deps: QueryDeps,
  input: { runId: string; report: CensusReport; taskId?: string },
): Promise<void> {
  const recorder = await Recorder.open(input.runId, {
    agent_id: 'harness-control-plane', host_id: 'localhost', run_id: input.runId,
    correlation: { run_id: input.runId },
    ...(deps.now === undefined ? {} : { now: () => deps.now!().toISOString() }),
  });
  try {
    await recordCensus(recorder, input.report, { ...(input.taskId === undefined ? {} : { task_id: input.taskId }) });
  } finally {
    await recorder.close();
  }
}

// Record the census READ FAILURE itself when we can: an unreadable runtime is
// itself evidence. Never throws — the primary failure is preserved by the CLI.
export async function recordCensusUnavailable(
  deps: QueryDeps,
  input: { runId: string; detail: string },
): Promise<void> {
  const recorder = await Recorder.open(input.runId, {
    agent_id: 'harness-control-plane', host_id: 'localhost', run_id: input.runId,
    correlation: { run_id: input.runId },
    ...(deps.now === undefined ? {} : { now: () => deps.now!().toISOString() }),
  });
  try {
    await recorder.integrityCondition({ condition: 'pane_census_unavailable', detail: input.detail });
  } catch { /* preserve the primary failure */ } finally { await recorder.close(); }
}

// =============================================================================
// stop: close one pane and record child_killed with terminal stop state
// =============================================================================

// Best-effort pane close + child_killed recording. A stopped in-flight attempt
// is persisted as a retryable failed terminal state.
// Throws when closeTab fails so the CLI can name the failure and continue
// with remaining targets, exactly as before.
export async function closeStoppedPane(deps: QueryDeps, input: StopPaneKillInput): Promise<void> {
  const { record } = input;
  const stopped = transition(record, 'failed');
  if (!stopped.ok) throw new Error(`stop: cannot record terminal state: ${stopped.code}: ${stopped.error}`);
  // stopAgent takes an agentId (pane id); input.paneId is normally already
  // known. The gateway's own construction-time protectedTabIds is
  // deliberately left empty — the CLI's own protected-tab check (`stop`
  // command) already gates this before closeStoppedPane is ever called.
  const gateway = deps.executor !== undefined
    // Legacy seam: wins over `runtime` when passed. Removed in step 3.
    ? new HerdrRuntimeGateway({ executor: deps.executor })
    : (deps.runtime ?? defaultRuntimeGateway);
  let agentId = input.paneId;
  if (agentId === null) {
    const agents = await gateway.listAgents();
    const match = agents.find((a) => a.runtimeRef === input.tabId);
    if (match === undefined) throw new Error(`stopAgent: no pane found for tab ${input.tabId}`);
    agentId = match.agentId;
  }
  await gateway.stopAgent(agentId);
  const r = await Recorder.open(record.session_id, {
    agent_id: 'harness-cli', host_id: 'localhost', run_id: record.run_id,
    correlation: {
      parent_session_id: record.parent_session_id,
      child_session_id: record.session_id,
      run_id: record.run_id,
      task_id: input.taskId,
    },
  });
  try {
    await r.record({
      event_type: 'pane_lifecycle',
      task_id: input.taskId,
      run_id: input.runId,
      payload: {
        transition: 'pane_reclaimed',
        tab_id: input.tabId,
        pane_id: input.paneId,
        reason: 'claim_released_live_pane_closed_by_stop',
      },
      correlation: { run_id: input.runId, task_id: input.taskId },
    });
    await r.childKilled(input.taskId, {
      record: stopped.record,
      reason: 'operator_stop',
      failure_class: 'operator_stop',
      semantics: 'best_effort_pane_close; in-flight child may continue',
      // Name the pane ACTUALLY closed, whatever the record snapshot says.
      tab_id: input.tabId,
      pane_id: input.paneId,
      // Only when the pane came from pane events, not the record: cite that
      // evidence explicitly so the kill is auditable back to its bytes.
      ...(record.tab_id === input.tabId ? {} : {
        evidence: {
          source: 'pane_lifecycle',
          run_id: input.runId,
          tab_id: input.tabId,
          pane_id: input.paneId,
          pane_event_ids: input.evidencePaneEventIds ?? [],
        },
      }),
    });
  } finally { await r.close(); }
}

// =============================================================================
// retry: new attempt for a retryable failure (pinned route, never re-routed)
// =============================================================================

// Failure classes that may NEVER be retried (contract: exit 3).
const NON_RETRYABLE: readonly string[] = ['provider_auth', 'killed_timeout'];

// Explicit allowlist of retryable failure classes. Anything not listed here
// (and not explicitly non-retryable) is refused — default-deny.
const RETRYABLE: readonly string[] = [
  'marker_mismatch',       // malformed output: task-level failure
  'invalid_launch',        // admission mismatch after fix is a legitimate retry
  'test_failure',
  'timeout',
  'nonzero_exit',
  'crash',
  'operator_stop',
];


export async function retryTask(deps: QueryDeps, input: { taskId: string }): Promise<RetryOutcome> {
  const taskId = input.taskId;
  const events = await readAllEvents(undefined, deps.eventReader);
  const record = latestRecord(events, taskId);
  if (record === null) {
    return { kind: 'no_record', message: `no task record found for task_id=${taskId}` };
  }

  // Policy gate: state must be failed.
  if (record.state !== 'failed') {
    return {
      kind: 'not_failed',
      message: `refused: task is in state '${record.state}', only 'failed' tasks can be retried`,
      state: record.state,
    };
  }

  // Policy gate: failure class must be explicitly retryable.
  const cls = latestFailureClass(events, taskId);
  if (cls === null) {
    return { kind: 'no_failure_class', message: 'refused: no classified failure found for this task (default-deny)' };
  }
  if (NON_RETRYABLE.includes(cls)) {
    return { kind: 'non_retryable', message: `refused: failure class '${cls}' is NOT retryable`, failureClass: cls };
  }
  if (!RETRYABLE.includes(cls)) {
    return {
      kind: 'not_allowlisted',
      message: `refused: failure class '${cls}' is not on the retryable allowlist`,
      failureClass: cls,
    };
  }

  // failed -> retryable through the state machine, on the OLD record.
  const t = transition(record, 'retry');
  if (t.ok === false) {
    return { kind: 'transition_refused', message: `transition refused: ${t.code}: ${t.error}` };
  }
  const retryableRecord = { ...t.record, updated_at: new Date().toISOString() };

  // Persist the failed -> retryable transition on the OLD shard.
  const oldRecorder = await Recorder.open(record.session_id, {
    agent_id: 'harness-cli',
    host_id: 'localhost',
    run_id: record.run_id,
    correlation: {
      parent_session_id: record.parent_session_id,
      child_session_id: record.session_id,
      run_id: record.run_id,
      task_id: record.task_id,
    },
  });
  try {
    await oldRecorder.record({
      event_type: 'lineage_link',
      task_id: record.task_id,
      payload: {
        kind: 'retry_marked',
        failure_class: cls,
        record: retryableRecord,
      },
    });
  } finally {
    await oldRecorder.close();
  }

  // New attempt record: SAME task_id, SAME pinned route, attempt+1, NEW ids.
  const now = deps.now ?? (() => new Date());
  const rand = Math.random().toString(36).slice(2, 8);
  const newRunId = `R${now().toISOString().replace(/[-:.]/g, '')}${rand}`;
  let newRecord: TaskRecord;
  try {
    newRecord = makeTaskRecord({
      task_id: record.task_id,
      run_id: newRunId,
      session_id: newRunId,
      agent_id: record.agent_id,
      parent_session_id: record.parent_session_id,
      provider: record.provider, // PINNED — never re-routed
      model: record.model,       // PINNED — never re-routed
      thinking: record.thinking, // PINNED — never re-routed
      brief_path: record.brief_path,
      attempt: record.attempt + 1,
      created_at: now().toISOString(),
    });
  } catch (e) {
    return { kind: 'invalid_record', message: `invalid record input: ${e instanceof Error ? e.message : String(e)}` };
  }

  // Seed the new attempt on its own shard + the lineage link.
  const newRecorder = await Recorder.open(newRecord.session_id, {
    agent_id: 'harness-cli',
    host_id: 'localhost',
    run_id: newRecord.run_id,
    correlation: {
      parent_session_id: newRecord.parent_session_id,
      child_session_id: newRecord.session_id,
      run_id: newRecord.run_id,
      task_id: newRecord.task_id,
    },
  });
  try {
    await newRecorder.childAdmitted(newRecord.task_id, {
      record: newRecord,
      prior_attempt: {
        run_id: record.run_id,
        attempt: record.attempt,
        failure_class: cls,
        state: retryableRecord.state,
      },
    });
    await newRecorder.lineageLink({
      kind: 'retry_lineage',
      task_id: newRecord.task_id,
      from_run_id: record.run_id,
      from_attempt: record.attempt,
      to_run_id: newRecord.run_id,
      to_attempt: newRecord.attempt,
      failure_class: cls,
      // Pinned-route echo so audits can prove retry never re-routed.
      pinned_route: {
        provider: newRecord.provider,
        model: newRecord.model,
        thinking: newRecord.thinking,
      },
    });
  } finally {
    await newRecorder.close();
  }

  return {
    kind: 'completed',
    taskId: newRecord.task_id,
    runId: newRecord.run_id,
    attempt: newRecord.attempt,
    provider: newRecord.provider,
    model: newRecord.model,
    priorRunId: record.run_id,
    failureClass: cls,
  };
}

// =============================================================================
// verify: recording helpers for the admission + test-command verification
// =============================================================================

async function openChildRecorder(deps: QueryDeps, record: TaskRecord): Promise<Recorder> {
  // TDS-LIFECYCLE-PRODUCT-SCOPE: verify's lifecycle events (child_completed/
  // child_failed/marker_mismatch) keep the product the admission carried —
  // exact lookup from this run's own recorded events; absent or conflicting
  // evidence stays an honest UNKNOWN, never an inference.
  const productId = productIdForRun(await readAllEvents(undefined, deps.eventReader), record.run_id);
  return await Recorder.open(record.session_id, {
    agent_id: 'harness-cli',
    host_id: 'localhost',
    run_id: record.run_id,
    ...(productId !== undefined ? { productId } : {}),
    correlation: {
      parent_session_id: record.parent_session_id,
      child_session_id: record.session_id,
      run_id: record.run_id,
      task_id: record.task_id,
    },
  });
}

// Redact before bounding so a secret cannot be exposed by truncation and
// every persisted command remains one-line and within the established
// decision-evidence limit.
export function boundEvidenceText(raw: string): string {
  const oneLine = redactText(raw.replace(/[\r\n]+/g, ' '));
  if (Buffer.byteLength(oneLine, 'utf8') <= MAX_DECISION_STRING_BYTES) return oneLine;
  let bounded = oneLine;
  while (Buffer.byteLength(bounded, 'utf8') > MAX_DECISION_STRING_BYTES) bounded = bounded.slice(0, -1);
  return bounded;
}

// MALFORMED ADMISSION => TASK-LEVEL FAILURE, never contact loss.
export async function recordVerifyMarkerMismatch(
  deps: QueryDeps,
  input: { record: TaskRecord; taskId: string; detail: string },
): Promise<void> {
  const failed = transition(input.record, 'malformed_output');
  const rec = failed.ok ? failed.record : input.record;
  const recorder = await openChildRecorder(deps, input.record);
  try {
    await recorder.markerMismatch(input.taskId, {
      stage: 'verify',
      failure_class: 'marker_mismatch',
      detail: input.detail,
      contact_loss: false, // explicit: this is never a contact-loss condition
      record: { ...rec, updated_at: new Date().toISOString() },
    });
  } finally {
    await recorder.close();
  }
}

// PINNED-ROUTE MISMATCH => invalid_launch. The payload NAMES the mismatching
// field (security-critical: this control caught two silent
// anthropic/claude-sonnet-5 launches).
export async function recordVerifyInvalidLaunch(
  deps: QueryDeps,
  input: {
    record: TaskRecord;
    taskId: string;
    mismatch: { field: string; expected: string; actual: string };
  },
): Promise<void> {
  const failed = transition(input.record, 'failed');
  const rec = failed.ok ? failed.record : input.record;
  const recorder = await openChildRecorder(deps, input.record);
  try {
    await recorder.childFailed(input.taskId, {
      stage: 'verify',
      failure_class: 'invalid_launch',
      mismatch: input.mismatch,
      detail: `admission mismatch on pinned field '${input.mismatch.field}': expected '${input.mismatch.expected}', got '${input.mismatch.actual}'`,
      record: { ...rec, updated_at: new Date().toISOString() },
    });
  } finally {
    await recorder.close();
  }
}

export async function recordVerifyTestTimeout(
  deps: QueryDeps,
  input: {
    record: TaskRecord;
    taskId: string;
    testCommand: string;
    testExitCode: number | 'UNKNOWN';
    testEvidence: Record<string, unknown>;
    testSignal: string | null;
    testKilledBy: 'SIGTERM' | 'SIGKILL' | null;
    testGroupCleanedUp: boolean | null;
    detail: string;
  },
): Promise<void> {
  const recorder = await openChildRecorder(deps, input.record);
  try {
    await recorder.childFailed(input.taskId, {
      stage: 'verify',
      failure_class: 'test_timeout',
      test_cmd_present: true,
      test_cmd: input.testCommand,
      test_exit_code: input.testExitCode,
      test_ok: false,
      ...input.testEvidence,
      test_timed_out: true,
      test_signal: input.testSignal,
      test_killed_by: input.testKilledBy,
      test_group_cleaned_up: input.testGroupCleanedUp,
      detail: input.detail,
      record: { ...input.record, updated_at: new Date().toISOString() },
    });
  } finally {
    await recorder.close();
  }
}

export async function recordVerifyTestFailure(
  deps: QueryDeps,
  input: {
    record: TaskRecord;
    taskId: string;
    testCommand: string;
    testExitCode: number | 'UNKNOWN';
    testEvidence: Record<string, unknown>;
    detail: string;
  },
): Promise<void> {
  const recorder = await openChildRecorder(deps, input.record);
  try {
    await recorder.childFailed(input.taskId, {
      stage: 'verify',
      failure_class: 'test_failure',
      test_cmd_present: true,
      test_cmd: input.testCommand,
      test_exit_code: input.testExitCode,
      test_ok: false,
      ...input.testEvidence,
      detail: input.detail,
      record: { ...input.record, updated_at: new Date().toISOString() },
    });
  } finally {
    await recorder.close();
  }
}

// completed|failed -> verified through the state machine; the verified record
// snapshot is persisted on child_completed. The refused outcome carries the
// transition's named reason (the CLI maps it to exit 3).
export async function recordVerifyCompleted(
  deps: QueryDeps,
  input: {
    record: TaskRecord;
    taskId: string;
    admissionOk: boolean;
    testCommandPresent: boolean;
    testCommand: string;
    testExitCode: number | 'UNKNOWN' | 'ABSENT';
    testOk: boolean | 'ABSENT';
    testEvidence: Record<string, unknown>;
  },
): Promise<VerificationOutcome> {
  const t = transition(input.record, 'verified');
  if (t.ok === false) {
    return { kind: 'transition_refused', message: `cannot verify: ${t.code}: ${t.error}` };
  }
  const verified = { ...t.record, updated_at: new Date().toISOString() };
  const recorder = await openChildRecorder(deps, input.record);
  try {
    await recorder.childCompleted(input.taskId, {
      stage: 'verify',
      verified: true,
      admission_ok: input.admissionOk,
      test_cmd_present: input.testCommandPresent,
      test_cmd: input.testCommand,
      test_exit_code: input.testExitCode,
      test_ok: input.testOk,
      ...input.testEvidence, // US014-T45: outcome + applied bound + elapsed (absent command: unchanged payload)
      record: verified,
    });
  } finally {
    await recorder.close();
  }
  return { kind: 'verified', taskId: verified.task_id, state: verified.state };
}
