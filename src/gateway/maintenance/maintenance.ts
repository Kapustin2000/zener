// harness/app/maintenance.ts — the Epic 9 maintenance seam.
//
// E9-T5: the remaining CLI commands (close, void-admission, integrity, decide,
// complete) follow the same boundary `harness/app/local-harness.ts` established
// with `releaseOccupancyClaim`: this module OWNS the Recorder lifecycle, the
// task-state transitions, the tab/pane operations and the store reads; each
// exported function takes plain inputs, returns plain data, and carries the
// operator-facing message WITHOUT the command prefix (the CLI renders and maps
// exit codes). Exit codes never enter this module.
//
// BEHAVIOUR PARITY: every recorded payload below is key-for-key identical to
// the pre-seam CLI code this module was extracted from (snake_case keys
// preserved verbatim at the recording boundary). The commands were moved, not
// redesigned.

import fs from 'node:fs';
import path from 'node:path';
import { Recorder } from '#src/orchestration/core/recorder.ts';
import { transition } from '#src/orchestration/core/task.ts';
import type { TaskRecord } from '#src/orchestration/core/types.ts';
import type { HerdrExecutor, PaneInfo } from '../composition/runtime.ts';
// S-SDK-RUNTIME-GATEWAY:
// closeTab -> stopAgent. `deps.listPanes` STAYS raw `PaneInfo[]`-typed — it
// is the SAME shared `cli/context.ts` `listPanes` seam every CLI command
// reads (unmigrated), not port-specific — while the DEFAULT (no override)
// path uses `gateway.listAgents()`, returning the closed `AgentInfo`.
// `paneIdOf` below reads whichever shape the actual value is. No direct
// herdr-cli/herdr-tab CLOSE import remains in this file (the legacy
// `executor` branch wraps the executor into a one-off HerdrRuntimeGateway
// rather than calling herdr-tab directly).
import type { RuntimeGateway, AgentInfo } from '#src/runtime/ports/runtime-gateway.ts';
import { HerdrRuntimeGateway } from '#src/runtime/herdr/herdr-gateway.ts';
import type { DecisionType, StoredEvent } from '#src/store/guard/types.ts';
import type { EventReader } from '#src/store/event-store/types.ts';
import { selectStoreReader } from '../reads/store-reader.ts';
import { rethrowStoreUnavailable } from '../reads/postgres-reader.ts';
import { resolveCompletionEvidence, resolveLatestLeafReport, LEAF_REPORT_EVIDENCE_PREFIX } from './completion-evidence.ts';
import { recordLaunchUsage } from '#src/store/guard/usage-wiring.ts';
import { closeSpawnArtifacts } from '#src/gateway/spawn/spawn-artifacts.ts';
import type { LaunchUsageInput, LaunchUsageResult } from '#src/store/guard/types.ts';
import type {
  MaintenanceDeps,
  VoidAdmissionOutcome,
  CloseCandidate,
  CloseOutcome,
  OrchestratorEndOutcome,
  RecordIntegrityOutcome,
  RecordDecisionOutcome,
  CompleteTaskOutcome,
  RawStoreEvent,
} from './types.ts';
export type { RawStoreEvent } from './types.ts';

// --- shared plumbing ---------------------------------------------------------

// The default RuntimeGateway: built once, with no options, matching what a
// bare `paneList` import / an unset `executor` resolved to (DEFAULT_HERDR_BIN,
// DEFAULT_TIMEOUT_MS, defaultExecutor). Used only when neither legacy seam
// (`deps.listPanes`, `deps.executor`) nor `deps.runtime` is supplied.
const defaultRuntimeGateway: RuntimeGateway = new HerdrRuntimeGateway();

// Read-only scan of committed shard lines — verbatim line passthrough, same
// discipline as the status command's `readStoreEvents` and verify's
// `readAllEvents` (unparseable tails are skipped; they are the shard writer's
// quarantine concern and are surfaced by the integrity tooling).

// the maintenance store read goes through the
// repository port's read-scoped sync kernel (JsonlSyncEvidenceReader) — the
// SAME committed-prefix reader the status/usage/census seam (harness/app/
// queries.ts) reads through.
// Session enumeration is the reader's listSessions (N7 G4); no locks, no writes, no second
// writer (the port's append remains the store's only writer). Exported
// (additively) as the read seam: the byte-identity parity proof in
// maintenance.test.ts reads through this function.
// DISCLOSED DELTA vs the former hand-rolled whole-file scan (DISCLOSED not
// silently absorbed): a blank or
// unparseable COMPLETE line now ENDS the read of that shard, and a final line
// without its terminating newline is uncommitted and no longer served — both
// remain observable as tail conditions via the same kernel. Healthy shards
// (every line complete, newline-terminated, parseable) read byte-identically;
// parity is proven in maintenance.test.ts (S21 parity test).
// N7 G4 §1b: sessions come from the ZENER_STORE_AUTHORITY-selected reader
// (EventReader.listSessions), selected per call; no sessions/ scan here.
export async function readRawEvents(reader?: EventReader): Promise<RawStoreEvent[]> {
  const r = reader ?? await selectStoreReader();
  let sessionIds: readonly string[];
  try {
    sessionIds = await r.listSessions();
  } catch (error) {
    rethrowStoreUnavailable(error);
    return [];
  }
  const events: RawStoreEvent[] = [];
  for (const session_id of sessionIds) {
    let committed: StoredEvent[];
    try {
      committed = (await r.readCommitted(session_id)).events;
    } catch (error) {
      rethrowStoreUnavailable(error);
      continue; // shard vanished or is unreadable: skip the file, as before
    }
    for (const record of committed) {
      events.push({
        ...record, // verbatim passthrough of every committed field on the line
        session_id,
        session_seq: typeof record['session_seq'] === 'number' ? record['session_seq'] as number : -1,
        recorded_at: typeof record['recorded_at'] === 'string' ? record['recorded_at'] as string : '',
        event_type: typeof record['event_type'] === 'string' ? record['event_type'] as string : '',
        payload: (record['payload'] !== null && typeof record['payload'] === 'object')
          ? record['payload'] as Record<string, unknown>
          : {},
      });
    }
  }
  return events;
}

// Latest task-record view per distinct (task_id, run_id) pair, in committed
// append order (US014-T41): runs sharing a task_id stay DISTINCT — collapsing
// them is how `close --task-id` came within reach of a LIVE pane (IA-003).
interface TaskView {
  record: TaskRecord;
  last_event_at: string;
  last_event_type: string;
}

function latestTaskViewsByRun(events: readonly RawStoreEvent[]): TaskView[] {
  const views = new Map<string, TaskView>();
  for (const ev of events) {
    const rec = ev.payload['record'] as TaskRecord | undefined;
    if (!rec || typeof rec.task_id !== 'string' || typeof rec.state !== 'string') continue;
    views.set(`${rec.task_id}\u0000${rec.run_id}`, {
      record: rec,
      last_event_at: ev.recorded_at,
      last_event_type: ev.event_type,
    });
  }
  return [...views.values()];
}

// Latest TaskRecord for a task, reconstructed from event payloads (`record`).
function latestRecord(events: readonly RawStoreEvent[], taskId: string): TaskRecord | null {
  let best: TaskRecord | null = null;
  // Terminal-source precedence (ALGEBRA.md "Terminal-source precedence" rule
  // 1 / design decision A1): a real completed/failed terminal, emitted by the
  // process itself via child_completed/child_failed, must not be overwritten
  // by a LATER child_killed snapshot for the same attempt — child_killed is
  // teardown evidence from an external observer and may be stale (it can
  // embed a pre-completion record read before the real terminal landed).
  // Kept in sync with src/gateway/reads/queries.ts's latestRecord.
  // Attempt number for which a real child_completed/child_failed terminal has
  // been seen. After it, a same-attempt child_killed may only advance pane
  // lifecycle (verified -> pane_reclaimable, rule 2); any other snapshot it
  // carries is stale and is ignored, even after intervening progression.
  let realTerminalAttempt: number | null = null;
  for (const e of events) {
    if (e['task_id'] !== taskId) continue;
    const rec = e.payload['record'];
    if (rec === null || typeof rec !== 'object') continue;
    const r = rec as TaskRecord;
    if (r.task_id !== taskId || typeof r.state !== 'string') continue;
    // Events arrive in append order; a same-or-newer attempt always wins,
    // except: a same-attempt child_killed must not dethrone a real terminal.
    if (best !== null && r.attempt < best.attempt) continue;
    if (
      e['event_type'] === 'child_killed' && realTerminalAttempt === r.attempt &&
      !(r.state === 'pane_reclaimable' || (r.state === 'verified' && best?.state !== 'pane_reclaimable'))
    ) {
      continue;
    }
    best = { ...r };
    if ((e['event_type'] === 'child_completed' || e['event_type'] === 'child_failed') &&
      (r.state === 'completed' || r.state === 'failed')) realTerminalAttempt = r.attempt;
  }
  return best;
}

// =============================================================================
// void-admission: retire one unbacked orchestrator admission claim
// =============================================================================

interface AdmissionClaim {
  run_id: string;
  task_id: string | null;
  pane_id: string;
  tab_id: string | null;
}

export function eventRunId(event: RawStoreEvent): string | null {
  const top = event['run_id'];
  if (typeof top === 'string') return top;
  const nested = (event['correlation'] as Record<string, unknown> | undefined)?.['run_id'];
  return typeof nested === 'string' ? nested : null;
}

export function eventTaskId(event: RawStoreEvent): string | null {
  const top = event['task_id'];
  if (typeof top === 'string') return top;
  const nested = (event['correlation'] as Record<string, unknown> | undefined)?.['task_id'];
  return typeof nested === 'string' ? nested : null;
}

// TDS-LIFECYCLE-PRODUCT-SCOPE: release-event writers (complete, verify, close,
// void, claim-release) must not strip the product attribution the admission
// carried — otherwise `observe status --product <id>` reads every released
// task as still admitted at its initial pane event while the release bytes sit
// in the excluded-UNKNOWN population. The ONLY accepted source is the run's own
// recorded evidence: events whose exact run_id carries a top-level product_id.
// The product is returned only when exactly ONE distinct value exists; no
// evidence or conflicting evidence yields undefined (a named absence — the
// event stays UNKNOWN, attributable to no product) and it is never inferred
// from cwd, task-id text, or another run's events.
export function productIdForRun(events: readonly RawStoreEvent[], runId: string): string | undefined {
  const found = new Set<string>();
  for (const event of events) {
    if (eventRunId(event) !== runId) continue;
    const pid = event['product_id'];
    if (typeof pid === 'string' && pid.length > 0) found.add(pid);
  }
  return found.size === 1 ? [...found][0] : undefined;
}

function admissionFor(events: readonly RawStoreEvent[], runId: string): AdmissionClaim | null {
  const starts = events.filter((event) => event.event_type === 'run_start' && eventRunId(event) === runId)
    .filter((event) => event.payload['role'] === 'orchestrator');
  if (starts.length === 0) return null;
  const assigned = events.filter((event) => event.event_type === 'pane_lifecycle' && eventRunId(event) === runId)
    .map((event) => event.payload)
    .filter((p) => p['transition'] === 'pane_assigned' && typeof p['pane_id'] === 'string')
    .at(-1);
  if (assigned === undefined) return null;
  const task = starts.at(-1)!['task_id'] ?? eventTaskId(starts.at(-1)!);
  return {
    run_id: runId,
    task_id: typeof task === 'string' ? task : null,
    pane_id: assigned['pane_id'] as string,
    tab_id: typeof assigned['tab_id'] === 'string' ? assigned['tab_id'] as string : null,
  };
}

function isEnded(events: readonly RawStoreEvent[], runId: string): boolean {
  return events.some((event) => eventRunId(event) === runId && event.event_type === 'run_end');
}

export function decisionEvent(events: readonly RawStoreEvent[], decisionId: string): RawStoreEvent | null {
  return events.find((event) => event.event_type === 'decision_recorded' && event.payload['decision_id'] === decisionId) ?? null;
}

// `pane` may come from either source `voidOrchestratorAdmission` reads:
// the legacy `deps.listPanes` (raw herdr PaneInfo, shared with the rest of
// the CLI's cli/context.ts `listPanes` seam) or the default
// `gateway.listAgents()` (the closed, runtime-agnostic `AgentInfo`). Reads
// whichever id field the actual object carries.
export function paneIdOf(pane: PaneInfo | AgentInfo): string | null {
  const agentId = (pane as Partial<AgentInfo>).agentId;
  if (typeof agentId === 'string' && agentId.length > 0) return agentId;
  const record = pane as Record<string, unknown>;
  const legacyId = record['pane_id'] ?? record['id'];
  return typeof legacyId === 'string' && legacyId.length > 0 ? legacyId : null;
}

function liveOrchestrators(events: readonly RawStoreEvent[], panes: readonly (PaneInfo | AgentInfo)[], excludedRunId: string): AdmissionClaim[] {
  const liveIds = new Set(panes.map(paneIdOf).filter((id): id is string => id !== null));
  const runs = new Set(events.filter((event) => event.event_type === 'run_start' && eventRunId(event) !== null &&
    event.payload['role'] === 'orchestrator').map(eventRunId).filter((id): id is string => id !== null));
  return [...runs].filter((runId) => runId !== excludedRunId && !isEnded(events, runId))
    .map((runId) => admissionFor(events, runId))
    .filter((claim): claim is AdmissionClaim => claim !== null && liveIds.has(claim.pane_id));
}

/**
 * The runtime's live pane census, from whichever seam the caller supplied:
 * the legacy `deps.listPanes` (tests) or the RuntimeGateway. A THROW is
 * propagated so each caller fails closed; it is never narrowed to `[]`.
 */
export async function listLivePanes(deps: MaintenanceDeps): Promise<readonly (PaneInfo | AgentInfo)[]> {
  return deps.listPanes !== undefined ? await deps.listPanes() : await (deps.runtime ?? defaultRuntimeGateway).listAgents();
}

export async function voidOrchestratorAdmission(
  deps: MaintenanceDeps,
  input: { runId: string; decisionId: string; callerRunId?: string },
): Promise<VoidAdmissionOutcome> {
  const { runId, decisionId } = input;
  const events = await readRawEvents();
  const claim = admissionFor(events, runId);
  if (claim === null) {
    return {
      kind: 'no_claim',
      message: `REFUSED — run-id '${runId}' does not resolve to exactly one admitted orchestrator run`,
    };
  }
  if (isEnded(events, runId)) {
    return { kind: 'already_ended', message: `REFUSED — run-id '${runId}' is already terminal` };
  }
  if (input.callerRunId !== undefined && input.callerRunId === runId) {
    return { kind: 'self_void', message: `REFUSED — cannot void the caller's own run '${runId}'` };
  }
  const decision = decisionEvent(events, decisionId);
  if (decision === null) {
    return {
      kind: 'decision_unknown',
      message: `REFUSED — decision-id '${decisionId}' is not a recorded decision_recorded event`,
    };
  }

  let panes: readonly (PaneInfo | AgentInfo)[];
  try {
    panes = await listLivePanes(deps);
  } catch (error) {
    return {
      kind: 'pane_list_unreadable',
      message: `REFUSED — cannot read live panes: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (panes.some((pane) => paneIdOf(pane) === claim.pane_id)) {
    return {
      kind: 'pane_live',
      message: `REFUSED — target pane '${claim.pane_id}' is live; no pane may be touched`,
    };
  }

  const superseding = liveOrchestrators(events, panes, claim.run_id)[0];
  const supersedingDetail = superseding === undefined
    ? 'superseding live run is not present in the runtime census'
    : `superseding live run ${superseding.run_id} on pane ${superseding.pane_id}`;
  const now = deps.now ?? (() => new Date());
  const productId = productIdForRun(events, claim.run_id);
  const recorder = await Recorder.open(claim.run_id, {
    agent_id: 'harness-control-plane', host_id: 'localhost', run_id: claim.run_id,
    ...(productId !== undefined ? { productId } : {}),
    correlation: { run_id: claim.run_id, ...(claim.task_id === null ? {} : { task_id: claim.task_id }), refs: [decision['event_id'] as string] },
    now: () => now().toISOString(),
  });
  try {
    await recorder.record({ event_type: 'integrity_condition', ...(claim.task_id === null ? {} : { task_id: claim.task_id }),
      correlation: { run_id: claim.run_id, ...(claim.task_id === null ? {} : { task_id: claim.task_id }), refs: [decision['event_id'] as string] },
      payload: { condition: 'orchestrator_admission_voided', classification: 'OUT_OF_BAND',
        detail: `${claim.run_id} had no live pane; ${supersedingDetail}` } });
    await recorder.runEnd({ outcome: 'voided', reason: 'orchestrator_admission_voided', decision_id: decisionId,
      pane_id: claim.pane_id, ...(claim.task_id === null ? {} : { task_id: claim.task_id }) });
  } finally { await recorder.close(); }

  return { kind: 'completed', runId: claim.run_id, paneId: claim.pane_id };
}

// =============================================================================
// close: reclaim a verified task's pane
// =============================================================================

// Evidence is scoped to one task/run, matching stop's fallback convention.
// A later pane_reclaimed event is a durable proof that the tab is no longer
// ours; it must never be closed a second time.
interface ClosePaneEvidence {
  readonly tab_id: string;
  readonly pane_id: string | null;
  readonly reclaimed_tabs: ReadonlySet<string>;
}

function paneEvidenceForRun(events: readonly RawStoreEvent[], taskId: string, runId: string): ClosePaneEvidence | undefined {
  let tab: string | null = null;
  let pane: string | null = null;
  const reclaimed = new Set<string>();
  for (const ev of events) {
    if (ev.event_type !== 'pane_lifecycle') continue;
    if (eventRunId(ev) !== runId) continue;
    if (eventTaskId(ev) !== taskId) continue;
    const payload = ev.payload;
    if (payload['transition'] === 'pane_reclaimed' && typeof payload['tab_id'] === 'string') {
      reclaimed.add(payload['tab_id']);
      continue;
    }
    if (typeof payload['tab_id'] !== 'string' || payload['tab_id'].length === 0) continue;
    tab = payload['tab_id'];
    pane = typeof payload['pane_id'] === 'string' && payload['pane_id'].length > 0 ? payload['pane_id'] : null;
  }
  return tab === null ? undefined : { tab_id: tab, pane_id: pane, reclaimed_tabs: reclaimed };
}

function describeSelectors(taskId?: string, runId?: string, paneId?: string): string {
  return [taskId === undefined ? undefined : `task ${taskId}`, runId === undefined ? undefined : `run ${runId}`, paneId === undefined ? undefined : `pane ${paneId}`]
    .filter((s): s is string => s !== undefined).join(', ');
}


export async function closeVerifiedTask(
  deps: MaintenanceDeps,
  input: { taskId?: string; runId?: string; paneId?: string; protectedTabIds: readonly string[] },
): Promise<CloseOutcome> {
  const { taskId, runId, paneId } = input;
  const selectors = describeSelectors(taskId, runId, paneId);

  // Selection is ALWAYS per-run (US014-T41): runs sharing a task_id are
  // distinct candidates, never silently collapsed to a latest winner.
  const events = await readRawEvents();
  let candidates = latestTaskViewsByRun(events);
  if (taskId !== undefined) candidates = candidates.filter((v) => v.record.task_id === taskId);
  if (runId !== undefined) candidates = candidates.filter((v) => v.record.run_id === runId);
  if (paneId !== undefined) candidates = candidates.filter((v) =>
    v.record.pane_id === paneId || paneEvidenceForRun(events, v.record.task_id, v.record.run_id)?.pane_id === paneId);

  if (candidates.length === 0) {
    const taskOnly = taskId !== undefined && runId === undefined && paneId === undefined;
    return { kind: 'no_match', taskOnly, ...(taskId !== undefined ? { taskId } : {}), selectors };
  }
  if (candidates.length > 1) {
    const taskOnly = taskId !== undefined && runId === undefined && paneId === undefined;
    const runCount = new Set(candidates.map((v) => v.record.run_id)).size;
    return {
      kind: 'ambiguous', taskOnly, candidateCount: candidates.length, runCount,
      ...(taskId !== undefined ? { taskId } : {}), selectors,
      candidates: candidates.map((v) => ({
        task_id: v.record.task_id,
        run_id: v.record.run_id,
        state: v.record.state,
        tab_id: v.record.tab_id ?? null,
        pane_id: v.record.pane_id ?? null,
        updated_at: v.record.updated_at,
      })),
    };
  }
  const record = candidates[0]!.record;

  if (record.state !== 'verified') {
    return {
      kind: 'refused_state',
      message: `REFUSED — task ${record.task_id} is in state '${record.state}', ` +
        'not \'verified\'; no child is closed before verified',
    };
  }
  const evidence = record.tab_id === null
    ? paneEvidenceForRun(events, record.task_id, record.run_id)
    : undefined;
  if (record.tab_id === null && evidence === undefined) {
    return {
      kind: 'refused_evidence',
      message: `REFUSED — task ${record.task_id} run ${record.run_id} has no pane_lifecycle evidence; no pane was closed`,
    };
  }
  const tabId = record.tab_id ?? evidence!.tab_id;
  const resolvedPaneId = record.pane_id ?? evidence!.pane_id;
  if (evidence !== undefined && evidence.reclaimed_tabs.has(tabId)) {
    return {
      kind: 'refused_evidence',
      message: `REFUSED — task ${record.task_id} pane for tab ${tabId} was already reclaimed (pane_lifecycle); not closed again`,
    };
  }
  if (input.protectedTabIds.includes(tabId)) {
    return {
      kind: 'refused_protected',
      message: `REFUSED — tab '${tabId}' is protected (orchestrator/user tab)`,
    };
  }

  const now = deps.now ?? (() => new Date());
  let paneAlreadyGone = false;
  try {
      // stopAgent takes an agentId (pane id), not a tab id — resolvedPaneId
      // is normally already known (record.pane_id or the pane_lifecycle
      // evidence); the protection check above already refused a protected
      // tabId, so the gateway's own construction-time protectedTabIds is
      // deliberately left empty here (belt-and-suspenders, not relied on).
      const gateway = deps.executor !== undefined
        // Legacy seam: wins over `runtime` when passed. Removed in step 3.
        ? new HerdrRuntimeGateway({ executor: deps.executor })
        : (deps.runtime ?? defaultRuntimeGateway);
      let agentId: string | null = resolvedPaneId;
      if (agentId === null) {
        const agents = await gateway.listAgents();
        const match = agents.find((a) => a.runtimeRef === tabId);
        if (match === undefined) throw new Error(`stopAgent: no pane found for tab ${tabId}`);
        agentId = match.agentId;
      }
      await gateway.stopAgent(agentId);
    } catch (e) {
      // A vanished pane still releases the occupancy claim. Preserve the
      // honest distinction in the pane_lifecycle evidence below; other Herdr
      // failures remain operational failures and release nothing.
      const message = e instanceof Error ? e.message : String(e);
      if (/no pane found for tab/.test(message)) paneAlreadyGone = true;
      else return { kind: 'operational_failure', message: `operational failure: ${message}` };
  }

  const reclaimed = transition(record, 'pane_reclaimable', { at: now().toISOString() });
  if (reclaimed.ok === false) {
    return { kind: 'transition_refused', message: `transition refused: ${reclaimed.code}: ${reclaimed.error}` };
  }
  // Preserve the admitted run's product attribution on the release events
  // (pane_reclaimed, child_killed): exact lookup from the run's own evidence.
  const productId = productIdForRun(events, record.run_id);
  const recorder = await Recorder.open(record.session_id, {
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
    now: () => now().toISOString(),
  });
  try {
    await recorder.record({
      event_type: 'pane_lifecycle',
      task_id: record.task_id,
      run_id: record.run_id,
      payload: {
        transition: 'pane_reclaimed',
        tab_id: tabId,
        pane_id: resolvedPaneId,
        reason: paneAlreadyGone ? 'claim_released_pane_already_gone' : 'claim_released_live_pane_closed',
      },
    });
    // child_killed is the lifecycle kind for pane teardown; the payload carries
    // the post-transition record snapshot (state=pane_reclaimable).
    await recorder.childKilled(record.task_id, {
      record: { ...reclaimed.record, updated_at: now().toISOString() },
      reason: paneAlreadyGone ? 'claim_released_pane_already_gone' : 'pane_reclaimable',
      tab_id: tabId,
      pane_id: resolvedPaneId,
    });
  } finally {
    await recorder.close();
  }

  // composition-v2 Phase 2: a run may have spawn-v2 artifacts on disk
  // (~/.zener/run/artifacts/<run_id>/{system.md,task.md} — src/gateway/spawn/
  // spawn-artifacts.ts), written when the task was launched via `--agent-file`.
  // They are transient delivery state, not evidence (the durable evidence is
  // the sha256 pair recorded on ADMISSION), so close deletes them here.
  // Best-effort and NEVER gates the close outcome: a run launched via the
  // legacy --brief path has no such directory, and `closeSpawnArtifacts` is
  // itself idempotent (a no-op when nothing was ever written there).
  try {
    await closeSpawnArtifacts(record.run_id);
  } catch { /* cleanup is best-effort; the close itself already succeeded */ }

  return { kind: 'completed', taskId: record.task_id, runId: record.run_id, tabId, state: reclaimed.record.state };
}

// =============================================================================
// integrity: record ONE named integrity_condition into a run's shard
// =============================================================================

// =============================================================================
// orchestrator-end: record the orchestrator's own forward terminal evidence
// =============================================================================

/** Record one honest terminal event; this operation never touches panes. */
export async function recordOrchestratorEnd(
  deps: MaintenanceDeps,
  input: { runId: string; evidence: string },
): Promise<OrchestratorEndOutcome> {
  const events = await readRawEvents();
  const starts = events.filter((event) => event.event_type === 'run_start' && eventRunId(event) === input.runId && event.payload['role'] === 'orchestrator');
  if (starts.length === 0) {
    return { kind: 'no_start', message: `REFUSED — run-id '${input.runId}' has no orchestrator run_start` };
  }
  if (isEnded(events, input.runId)) {
    return { kind: 'already_ended', message: `REFUSED — run-id '${input.runId}' is already terminal` };
  }
  const claim = admissionFor(events, input.runId);
  const now = deps.now ?? (() => new Date());
  const productId = productIdForRun(events, input.runId);
  const recorder = await Recorder.open(input.runId, {
    agent_id: 'harness-control-plane', host_id: 'localhost', run_id: input.runId,
    ...(productId !== undefined ? { productId } : {}),
    correlation: { run_id: input.runId, ...(claim?.task_id === null || claim === null ? {} : { task_id: claim.task_id }) }, now: () => now().toISOString(),
  });
  try {
    if (claim === null) {
      await recorder.record({ event_type: 'integrity_condition', payload: {
        condition: 'orchestrator_end_pane_unresolved', classification: 'OUT_OF_BAND',
        detail: `run ${input.runId} has no uniquely resolvable admitted pane; run_end omits pane_id rather than inventing one`,
      } });
    }
    const event = await recorder.runEnd({ outcome: 'completed', reason: input.evidence,
      ...(claim === null ? {} : { pane_id: claim.pane_id }),
    });
    return { kind: 'recorded', eventId: event.event_id, recordedAt: event.recorded_at, runId: input.runId,
      ...(claim === null ? {} : { paneId: claim.pane_id }) };
  } catch (error) {
    return { kind: 'rejected', message: error instanceof Error ? error.message : String(error) };
  } finally { await recorder.close(); }
}

export async function recordIntegrityCondition(
  deps: MaintenanceDeps,
  input: {
    runId: string;
    condition: string;
    detail: string;
    taskId?: string;
    classification?: string;
    productId?: string;
  },
): Promise<RecordIntegrityOutcome> {
  const now = deps.now ?? (() => new Date());
  const recorder = await Recorder.open(input.runId, {
    agent_id: 'harness-control-plane',
    host_id: 'localhost',
    run_id: input.runId,
    ...(input.productId !== undefined ? { productId: input.productId } : {}),
    correlation: { run_id: input.runId, ...(input.taskId === undefined ? {} : { task_id: input.taskId }) },
    now: () => now().toISOString(),
  });
  try {
    // integrity_condition is an existing lifecycle kind; the recorder
    // re-validates before append, and the shard redacts before persistence.
    // Optional keys are recorded only when supplied: absence records no key.
    const event = await recorder.record({
      event_type: 'integrity_condition',
      payload: {
        condition: input.condition,
        detail: input.detail,
        ...(input.classification === undefined ? {} : { classification: input.classification }),
      },
      ...(input.taskId === undefined ? {} : { task_id: input.taskId }),
    });
    return {
      kind: 'recorded',
      eventId: event.event_id,
      recordedAt: event.recorded_at,
      condition: input.condition,
      runId: input.runId,
    };
  } catch (error) {
    // A rejected condition writes no bytes; report the named reason, never a partial success.
    return { kind: 'rejected', message: error instanceof Error ? error.message : String(error) };
  } finally {
    await recorder.close();
  }
}

// =============================================================================
// decide: record an EXPLICIT decision into the admitted run
// =============================================================================

export async function recordDecision(
  deps: MaintenanceDeps,
  input: {
    runId: string;
    decisionId: string;
    type: DecisionType;
    summary: string;
    chosen: string;
    options?: readonly string[];
    rationale?: string;
    expectedAction?: string;
    supersedes?: string;
    taskId?: string;
  },
): Promise<RecordDecisionOutcome> {
  const now = deps.now ?? (() => new Date());
  const recorder = await Recorder.open(input.runId, {
    // The control plane owns the session opened by start-harness. Keep every
    // CLI evidence writer under that established identity so owner-scoped API
    // reads can retrieve decisions and census evidence.
    agent_id: 'harness-control-plane',
    host_id: 'localhost',
    run_id: input.runId,
    correlation: { run_id: input.runId, ...(input.taskId === undefined ? {} : { task_id: input.taskId }) },
    now: () => now().toISOString(),
  });
  try {
    const event = await recorder.decisionRecorded({
      decision_id: input.decisionId,
      decision_type: input.type,
      summary: input.summary,
      chosen: input.chosen,
      ...(input.options === undefined || input.options.length === 0 ? {} : { options_considered: [...input.options] }),
      ...(input.rationale === undefined ? {} : { rationale: input.rationale }),
      ...(input.expectedAction === undefined ? {} : { expected_action: input.expectedAction }),
      ...(input.supersedes === undefined ? {} : { supersedes: input.supersedes }),
    }, { ...(input.taskId === undefined ? {} : { task_id: input.taskId }) });
    return {
      kind: 'recorded',
      eventId: event.event_id,
      recordedAt: event.recorded_at,
      decisionId: input.decisionId,
      runId: input.runId,
    };
  } catch (error) {
    // A rejected decision writes no bytes; report the named reason, never a partial success.
    return { kind: 'rejected', message: error instanceof Error ? error.message : String(error) };
  } finally {
    await recorder.close();
  }
}

// =============================================================================
// complete: record a completion CLAIM (provenance parent_relay)
// =============================================================================

const COMPLETED_WITHOUT_OBSERVED_START = 'COMPLETED_WITHOUT_OBSERVED_START';

// --- US014 usage call-site (S8-T26): launch-only parity of
// --- src/orchestration/dispatch/attempt/completion.ts:105 -------------------------------------

// Evidence detail strings are bounded like every other Store string and
// forced one-line (same discipline as the producer's own detail bounds).
function boundedDetail(raw: string, max: number = 512): string {
  const oneLine = raw.replace(/[\r\n]+/g, ' ');
  let bounded = oneLine;
  while (bounded.length > 0 && Buffer.byteLength(bounded, 'utf8') > max) {
    bounded = bounded.slice(0, -1);
  }
  return bounded;
}

const REDACTED_PREFIX = '[REDACTED:';

/**
 * Record the completed child's REAL Pi-session usage into the launch shard.
 * Called AFTER the terminal child_completed is durable and the Recorder has
 * released the shard lock (the producer appends to the SAME shard, through
 * openSessionWriter for record.session_id — Postgres-authoritative, one
 * writer per session).
 *
 * This is evidence about the run, NEVER a gate on it: the completion verdict
 * is decided and persisted before this runs, and nothing here can un-complete
 * or corrupt it. A producer throw is recorded as a named integrity_condition
 * (never swallowed, never fatal). Binding refusals stay refusals: the
 * producer records a proven UNKNOWN with a reason — never a zero, never a
 * guess, never an account-level number. No backfill: this records the run
 * that just completed, at the completion moment, only.
 */
async function recordCompletionUsage(
  deps: MaintenanceDeps,
  record: TaskRecord,
  taskId: string,
  recordUsage: (input: LaunchUsageInput) => Promise<LaunchUsageResult>,
  productId?: string,
): Promise<void> {
  // The pane-evidenced cwd (tab_created payload, local-harness.ts:613) does
  // not survive the store: every persisted cwd in the recorded corpus is the
  // redacted placeholder. The caller's cwd is the only usable path. A missing
  // or redacted-looking cwd is NEVER fed to the producer — it would derive a
  // bogus pi sessions directory and record a misleading session_dir_missing
  // UNKNOWN for runs whose sessions exist; the honest record is a named
  // refusal stating why no producer call was attempted.
  const cwd = deps.cwd !== undefined && !deps.cwd.startsWith(REDACTED_PREFIX)
    ? deps.cwd
    : undefined;
  if (cwd === undefined) {
    await recordIntegrityCondition(deps, {
      runId: record.run_id,
      taskId,
      condition: 'usage_unrecordable',
      ...(productId !== undefined ? { productId } : {}),
      detail: 'no usable cwd evidence: the caller supplied no cwd and the persisted ' +
        'tab_created cwd is redacted; the usage producer was not called rather than ' +
        'fed a fabricated path',
    });
    return;
  }
  try {
    await recordUsage({
      runId: record.run_id,
      sessionId: record.session_id,
      taskId,
      provider: record.provider,
      model: record.model,
      cwd,
      taskCardPath: record.brief_path,
      since: record.created_at,
    });
  } catch (error) {
    await recordIntegrityCondition(deps, {
      runId: record.run_id,
      taskId,
      condition: 'usage_record_error',
      ...(productId !== undefined ? { productId } : {}),
      detail: boundedDetail(error instanceof Error ? error.message : String(error)),
    });
  }
}

export async function completeTaskClaim(
  deps: MaintenanceDeps,
  input: { taskId: string; evidence?: string; outcome?: 'blocked'; runId?: string; acceptLeafReport?: boolean },
): Promise<CompleteTaskOutcome> {
  const taskId = input.taskId;
  const events = await readRawEvents();
  // zener-t09/ms-t02: the default resolution takes the LATEST record for the
  // task, which silently targets a DUPLICATE later run when one exists. An
  // explicit input.runId resolves THAT run only, and a run that has no record
  // for the task is a named refusal — never silently widened to the latest run.
  let record: TaskRecord | null;
  if (input.runId !== undefined) {
    const runEvents = events.filter((e) => {
      const r = e.payload?.['record'];
      return r !== null && typeof r === 'object' &&
        (r as TaskRecord).task_id === taskId && (r as TaskRecord).run_id === input.runId;
    });
    record = runEvents.length === 0 ? null : latestRecord(runEvents, taskId);
    if (record === null) {
      return {
        kind: 'no_such_run',
        message: `REFUSED — EVIDENCE_UNAVAILABLE/RUN_NOT_FOUND: task_id=${taskId} has no run '${input.runId}'`,
      };
    }
  } else {
    record = latestRecord(events, taskId);
    if (record === null) {
      return {
        kind: 'no_record',
        message: `REFUSED — EVIDENCE_UNAVAILABLE/TASK_NOT_FOUND: no task record for task_id=${taskId}`,
      };
    }
  }
  if (input.outcome === 'blocked') {
    if (record.state === 'completed' || record.state === 'verified' || record.state === 'failed') return { kind: 'refused_state', message: `REFUSED — TASK_NOT_COMPLETABLE: task ${taskId} is already terminal (${record.state})` };
    const resolvedBlocked = await resolveCompletionEvidence(record, input.evidence);
    if (resolvedBlocked.kind !== 'leaf_report') return { kind: 'refused_state', message: `REFUSED — TASK_NOT_COMPLETABLE: ${resolvedBlocked.kind === 'refused' ? `${resolvedBlocked.code}: ${resolvedBlocked.detail}` : 'EVIDENCE_UNRESOLVED: blocked outcome requires leaf-report:<id>'}` };
    const failed = transition(record, 'failed', { at: (deps.now ?? (() => new Date()))().toISOString() });
    if (!failed.ok) return { kind: 'transition_refused', message: `REFUSED — TASK_NOT_COMPLETABLE: ${failed.code}: ${failed.error}` };
    const recorder = await Recorder.open(record.session_id, { agent_id: record.agent_id, host_id: 'localhost', run_id: record.run_id, correlation: { parent_session_id: record.parent_session_id, child_session_id: record.session_id, run_id: record.run_id, task_id: record.task_id }, now: () => (deps.now ?? (() => new Date()))().toISOString() });
    try { await recorder.childFailed(taskId, { stage: 'report', reason: 'leaf_blocked', leaf_report_id: resolvedBlocked.evidence.report_id, record: failed.record }, record.run_id); }
    finally { await recorder.close(); }
    return { kind: 'blocked', taskId, runId: record.run_id, leafReportId: resolvedBlocked.evidence.report_id };
  }
  if (record.state === 'completed') {
    return { kind: 'already_completed', taskId, runId: record.run_id };
  }
  // COMPLETION-FIX: a named leaf-report reference is resolved and checked
  // against the Store in every state; a bad reference is refused, never
  // silently ignored (completion-evidence.ts).
  // S1106: --accept-leaf-report is the explicit opt-in for an admitted task whose start
  // was never observed; it resolves the latest checked leaf-report instead of a named id.
  // HARNESS-AUDIT-S: the same opt-in applies to started/running tasks, which now also
  // require a checked leaf-report (below).
  const resolved = input.acceptLeafReport === true && input.evidence === undefined && (record.state === 'admitted' || record.state === 'started' || record.state === 'running')
    ? await resolveLatestLeafReport(record)
    : await resolveCompletionEvidence(record, input.evidence);
  if (resolved.kind === 'refused') {
    return {
      kind: 'refused_state',
      message: `REFUSED — TASK_NOT_COMPLETABLE: ${resolved.code}: ${resolved.detail}`,
    };
  }
  const leafReport = resolved.kind === 'leaf_report' ? resolved.evidence : undefined;
  // An admitted task whose in-process start observer died (killed `spawn`,
  // launch-only window) completes normally when the child's own durable
  // leaf-report is the evidence: that report is recorded as the inferred start.
  // Without it, admitted -> completed still needs the explicit fallback.
  const inferStart = record.state === 'admitted' && leafReport !== undefined;
  const launchOnly = record.state === 'admitted' && !inferStart;
  if (launchOnly && input.evidence !== COMPLETED_WITHOUT_OBSERVED_START) {
    return {
      kind: 'refused_state',
      message: `REFUSED — TASK_NOT_COMPLETABLE: task ${taskId} is in state 'admitted' without explicit evidence ${COMPLETED_WITHOUT_OBSERVED_START}`,
    };
  }
  if (!launchOnly && !inferStart && record.state !== 'started' && record.state !== 'running') {
    return {
      kind: 'refused_state',
      message: `REFUSED — TASK_NOT_COMPLETABLE: task ${taskId} is in state '${record.state}'`,
    };
  }
  // HARNESS-AUDIT-S: every completion needs the child's own durable leaf-report.
  // The ONLY exception is the admitted-without-observed-start fallback above, which
  // is explicit (COMPLETED_WITHOUT_OBSERVED_START), recorded as completion_reason,
  // and exists because no child ever spoke. started/running no longer complete bare.
  if (!launchOnly && leafReport === undefined) {
    return {
      kind: 'refused_state',
      message: `REFUSED — TASK_NOT_COMPLETABLE: LEAF_REPORT_REQUIRED: task ${taskId} in state '${record.state}' needs a leaf-report; pass --evidence ${LEAF_REPORT_EVIDENCE_PREFIX}<report_id> or --accept-leaf-report`,
    };
  }
  const startedRecord = inferStart
    ? transition(record, 'started', { at: leafReport!.observed_at })
    : { ok: true as const, record };
  if (startedRecord.ok === false) {
    return { kind: 'transition_refused', message: `REFUSED — TASK_NOT_COMPLETABLE: ${startedRecord.code}: ${startedRecord.error}` };
  }
  const running = launchOnly
    ? { ok: true as const, record }
    : startedRecord.record.state === 'started'
      ? transition(startedRecord.record, 'running', inferStart ? { at: leafReport!.observed_at } : undefined)
      : { ok: true as const, record: startedRecord.record };
  if (running.ok === false) {
    return { kind: 'transition_refused', message: `REFUSED — TASK_NOT_COMPLETABLE: ${running.code}: ${running.error}` };
  }
  const now = (deps.now ?? (() => new Date()))();
  const nowIso = now.toISOString();
  const completed = transition(running.record, 'completed', {
    at: nowIso,
    ...(launchOnly ? { completion_reason: COMPLETED_WITHOUT_OBSERVED_START } : {}),
  });
  if (completed.ok === false) {
    return { kind: 'transition_refused', message: `REFUSED — TASK_NOT_COMPLETABLE: ${completed.code}: ${completed.error}` };
  }

  // A child can still claim success it did not earn. Completion is a CLAIM;
  // verification is the CHECK. This command fixes provenance disclosure, not
  // truthfulness, and does not consume stdin/intercom or caller text.
  // TDS-LIFECYCLE-PRODUCT-SCOPE: the completion claim and its usage evidence
  // keep the product the admission carried — exact lookup from this run's own
  // recorded events, never inferred from cwd, task-id text, or another run.
  const productId = productIdForRun(events, record.run_id);
  const recorder = await Recorder.open(record.session_id, {
    agent_id: record.agent_id, host_id: 'localhost', run_id: record.run_id,
    ...(productId !== undefined ? { productId } : {}),
    correlation: { parent_session_id: record.parent_session_id, child_session_id: record.session_id, run_id: record.run_id, task_id: record.task_id },
    now: () => nowIso,
  });
  // IA-005 lesson at the scheduler's own call site: the real wiring is the
  // DEFAULT — a missing injection must never silently disable recording.
  const recordUsage = deps.recordLaunchUsage ?? recordLaunchUsage;
  try {
    if (inferStart) {
      // INFERRED, not observed: no ADMISSION line was seen by any observer.
      // The start fact is the child's own durable leaf-report, disclosed as such.
      await recorder.childStarted(taskId, {
        record: { ...startedRecord.record },
        attempt: record.attempt,
        inferred_from: 'leaf_report',
        report_id: leafReport!.report_id,
        report_event_id: leafReport!.event_id,
        observed_at: leafReport!.observed_at,
      });
    }
    await recorder.childCompleted(taskId, {
      record: completed.record,
      summary: 'completion claim relayed by trusted caller',
      evidence_source: 'parent_relay',
      scope: 'unverified',
      unverified_reason: 'verifier_not_run',
      verification_code: 'verifier_not_run',
      ...(launchOnly ? { completion_reason: COMPLETED_WITHOUT_OBSERVED_START } : {}),
      ...(leafReport === undefined ? {} : { completion_evidence: { ...leafReport } }),
    }, record.run_id);
  } finally { await recorder.close(); }
  // Usage runs strictly AFTER the shard lock is released and strictly AFTER
  // the completion outcome is decided — a cost probe cannot break the claim.
  await recordCompletionUsage(deps, record, taskId, recordUsage, productId);
  return {
    kind: 'completed', taskId, runId: record.run_id,
    ...(launchOnly ? { completionReason: COMPLETED_WITHOUT_OBSERVED_START } : {}),
    ...(leafReport === undefined ? {} : { completionEvidence: `${LEAF_REPORT_EVIDENCE_PREFIX}${leafReport.report_id}` }),
  };
}
