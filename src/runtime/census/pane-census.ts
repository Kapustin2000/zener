// harness/runtimes/pane-census.ts — reconcile RUNTIME panes against ADMITTED panes.
//
// Self-hosting invariant 2 says a direct `pi`/`herdr`/shell child is `OUT_OF_BAND`
// and cannot satisfy an MVP gate. Prompt text cannot enforce that; only a runtime
// census can. This module answers two questions with evidence:
//
//   1. Which LIVE agent panes have NO admission record?   -> OUT_OF_BAND
//   2. Which ADMITTED panes are NOT live?                 -> admitted_pane_missing
//
// Both answers are recorded as durable `integrity_condition` events, so a gap is a
// NAMED condition rather than an empty success state.
//
// Honesty constraints (design-locked):
//   - A pane outside the census scope is reported `out_of_scope`, NOT out-of-band:
//     this control plane does not own other projects' panes and must not claim them.
//   - A pane with no detected agent is `non_agent_pane`: a plain shell is not a
//     smuggled child, and calling it one would manufacture false evidence.
//   - A reclaimed pane that is absent is EXPECTED, never a missing-pane finding.
//   - A pane whose claim was closed by a recorded `run_end` that NAMES the pane
//     (`void-admission` writes exactly that shape: outcome=voided + pane_id) is
//     also EXPECTED-absent. Calling it `reclaim_unrecorded` would assert "the
//     reclaim was never recorded" about a claim the Store says was VOIDED BY
//     DECISION — the census would be counting positive release evidence as a
//     gap forever (2 of the 110 were exactly this).
//   - An absent pane belonging to a run that already ENDED is `reclaim_unrecorded`:
//     a real evidence gap (the reclaim was never recorded), but NOT the same
//     condition as a live admission claiming a pane that never existed. Grading
//     them identically would bury the severe case under historical noise.
//   - The census reports what it observed at one instant. It is a snapshot, not a
//     proof that no out-of-band child ever existed.

import type { Recorder } from '#src/orchestration/core/recorder.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';
import { HerdrRuntimeGateway } from '../herdr/herdr-gateway.ts';
import type { HerdrRuntimeGatewayOptions } from '../herdr/types.ts';
import type { RuntimeGateway } from '../ports/runtime-gateway.ts';
import { redactText } from '../../store/guard/redaction.ts';
import type {
  CensusFindingKind,
  LivePane,
  AdmittedPane,
  CensusFinding,
  CensusReport,
  CensusScope,
  ReconcileOptions,
  LiveCensusOptions,
} from './types.ts';
export type { LiveCensusOptions } from './types.ts';

// Event kinds that end a run's claim on a pane. After one of these, an absent
// pane is a recording gap rather than an unbacked live admission.
export const RUN_TERMINAL_KINDS = [
  'run_end', 'child_completed', 'child_failed', 'child_killed',
] as const;

// --- Admitted set, rebuilt from Store bytes alone ---------------------------

// A pane is admitted when a `pane_lifecycle` event assigned it to a run. A later
// `pane_reclaimed` for the same pane marks it reclaimed (absence then expected).
// Events are read in recorded order; re-running this function over the same bytes
// must yield the same set.
export function admittedPanesFromEvents(events: readonly StoredEvent[]): AdmittedPane[] {
  const byPane = new Map<string, AdmittedPane>();
  for (const event of events) {
    // A run_end that NAMES a pane in its payload is the Store's positive
    // release evidence for that pane's claim (the only writer is
    // `void-admission`). Events are processed in recorded order — the same
    // contract as reclaim/re-assignment — so a pane_assigned AFTER the void
    // re-claims the pane, and the void only ever marks an existing claim.
    if (event.event_type === 'run_end') {
      const payload = event.payload as Record<string, unknown> | null;
      const paneId = payload !== null && typeof payload === 'object' ? payload.pane_id : undefined;
      if (typeof paneId === 'string' && paneId.length > 0) {
        const entry = byPane.get(paneId);
        if (entry !== undefined) entry.voided = true;
      }
      continue;
    }
    if (event.event_type !== 'pane_lifecycle') continue;
    const payload = event.payload as Record<string, unknown> | null;
    if (payload === null || typeof payload !== 'object') continue;
    const paneId = payload.pane_id;
    if (typeof paneId !== 'string' || paneId.length === 0) continue;
    const transition = payload.transition;
    const existing = byPane.get(paneId);
    const entry: AdmittedPane = existing ?? {
      pane_id: paneId,
      tab_id: typeof payload.tab_id === 'string' ? payload.tab_id : null,
      run_id: event.run_id ?? event.correlation?.run_id ?? null,
      task_id: event.task_id ?? event.correlation?.task_id ?? null,
      role: typeof payload.role === 'string' ? payload.role : null,
      reclaimed: false,
      voided: false,
      assigned_at: null,
    };
    if (typeof payload.workspace === 'string' && payload.workspace.length > 0) entry.workspace_id = payload.workspace;
    if (transition === 'pane_reclaimed') entry.reclaimed = true;
    // A re-assignment after a reclaim or a void means the pane is live again:
    // the newest pane_assigned always wins, whatever it follows.
    if (transition === 'pane_assigned') {
      entry.reclaimed = false;
      entry.voided = false;
      entry.assigned_at = typeof event.recorded_at === 'string' && event.recorded_at.length > 0
        ? event.recorded_at
        : null;
    }
    byPane.set(paneId, entry);
  }
  return [...byPane.values()];
}

// Runs that reached a terminal event. Rebuilt from Store bytes alone; a run with
// no terminal event is treated as still claiming its pane.
export function terminatedRunIdsFromEvents(events: readonly StoredEvent[]): Set<string> {
  const terminated = new Set<string>();
  for (const event of events) {
    const runId = event.run_id ?? event.correlation?.run_id ?? null;
    if (runId === null) continue;
    if ((RUN_TERMINAL_KINDS as readonly string[]).includes(event.event_type)) {
      terminated.add(runId);
      continue;
    }
    // A launch that failed never held a pane, so its claim is closed too.
    if (event.event_type === 'integrity_condition') {
      const condition = (event.payload as Record<string, unknown> | null)?.condition;
      if (condition === 'orchestrator_launch_failed') terminated.add(runId);
    }
  }
  return terminated;
}

// --- Pure reconciliation ----------------------------------------------------

function inScope(pane: LivePane, scope: CensusScope): boolean {
  if (scope.cwd !== undefined && pane.cwd !== scope.cwd) return false;
  if (scope.workspace_id !== undefined && pane.workspace_id !== scope.workspace_id) return false;
  return true;
}

export function reconcilePanes(
  live: readonly LivePane[],
  admitted: readonly AdmittedPane[],
  options: ReconcileOptions = {},
): CensusReport {
  const scope = options.scope ?? {};
  const exempt = new Set(options.exempt_pane_ids ?? []);
  const admittedById = new Map(admitted.map((a) => [a.pane_id, a]));
  const liveById = new Map(live.map((p) => [p.pane_id, p]));
  // Unknown panes in a different workspace are not this Store's business.
  // Include ALL current-Store admission workspaces, not just the viewer's:
  // same-Store disjoint scope attribution and orphan detection stay intact.
  // Unknown workspace evidence fails closed (the existing scope rule applies).
  const workspaceFromId = (id: string): string | undefined => /^([^:]+):/.exec(id)?.[1];
  const ownedWorkspaces = new Set(admitted.flatMap((record) => {
    const workspace = record.workspace_id ?? liveById.get(record.pane_id)?.workspace_id ?? workspaceFromId(record.pane_id);
    return workspace === undefined ? [] : [workspace];
  }));
  if (scope.workspace_id !== undefined) ownedWorkspaces.add(scope.workspace_id);
  const findings: CensusFinding[] = [];
  const terminated = options.terminated_run_ids ?? new Set<string>();

  for (const pane of live) {
    const record = admittedById.get(pane.pane_id);
    const base = {
      pane_id: pane.pane_id,
      tab_id: pane.tab_id ?? record?.tab_id ?? null,
      run_id: record?.run_id ?? null,
      task_id: record?.task_id ?? null,
      agent: pane.agent ?? null,
    };
    // A live pane's admission record only backs `admitted_live` when the claim
    // is still actually held: not reclaimed, not voided (positive release
    // evidence), and not carried by a run that already ended. A stale claim on
    // an open pane falls through to the agent-detection path below, so it is
    // judged by what is really running there instead of by a claim the Store
    // itself has already closed.
    const runEnded = record?.run_id !== null && record?.run_id !== undefined && terminated.has(record.run_id);
    // Store admission evidence is authoritative for pane ownership even when a
    // leaf was launched with --cwd in another checkout. Runtime scope still
    // applies to panes without a currently-held admission claim, preserving the
    // OUT_OF_BAND verdict for genuinely unadmitted panes.
    const paneWorkspace = pane.workspace_id ?? workspaceFromId(pane.pane_id);
    const foreignWorkspace = ownedWorkspaces.size > 0 && paneWorkspace !== undefined && !ownedWorkspaces.has(paneWorkspace);
    if ((!inScope(pane, scope) || foreignWorkspace) && !(record !== undefined && !record.reclaimed && !record.voided && !runEnded)) {
      findings.push({ ...base, kind: 'out_of_scope', detail: 'pane is outside the census scope and is not claimed by this control plane' });
      continue;
    }
    if (record !== undefined && !record.reclaimed && !record.voided && !runEnded) {
      const parentRun = record.run_id === null ? undefined : record.role === 'orchestrator'
        ? record.run_id
        : options.parent_run_by_run?.get(record.run_id);
      if (record.role !== 'orchestrator' && parentRun !== undefined && terminated.has(parentRun)) {
        findings.push({ ...base, kind: 'orphaned_leaf', detail: `orphaned leaf: owner_run=${parentRun} is terminal` });
      } else if (options.viewer_run_id !== undefined && parentRun !== undefined && parentRun !== options.viewer_run_id
        && options.claims?.has(parentRun)) {
        findings.push({ ...base, kind: 'foreign_scope', detail: `owned by run=${parentRun} scope=${(options.claims.get(parentRun) ?? []).join(',')}` });
      } else if (options.viewer_run_id !== undefined && parentRun === undefined
        && options.claims !== undefined && options.claims.size > 0) {
        findings.push({ ...base, kind: 'admitted_live', detail: 'admitted pane is live; owner_run=UNKNOWN' });
      } else {
        findings.push({ ...base, kind: 'admitted_live', detail: `admitted pane is live (role=${record.role ?? 'unknown'})` });
      }
      continue;
    }
    if (pane.agent === undefined || pane.agent === null || pane.agent === '') {
      findings.push({ ...base, kind: 'non_agent_pane', detail: 'no agent detected in pane; not treated as a smuggled child' });
      continue;
    }
    if (exempt.has(pane.pane_id)) {
      findings.push({ ...base, kind: 'admitted_live', detail: `explicitly exempt pane (agent=${pane.agent}); exemption is operator-declared, not an admission` });
      continue;
    }
    findings.push({
      ...base,
      kind: 'out_of_band_agent_pane',
      detail: `live ${pane.agent} pane has no admission record; OUT_OF_BAND and cannot close an MVP gate`,
    });
  }

  for (const record of admitted) {
    if (liveById.has(record.pane_id)) continue;
    const ownerRun = record.role === 'orchestrator' ? record.run_id
      : (record.run_id === null ? undefined : options.parent_run_by_run?.get(record.run_id));
    if (options.viewer_run_id !== undefined && ownerRun !== undefined && ownerRun !== options.viewer_run_id) continue;
    if (record.reclaimed) continue; // an absent reclaimed pane is the expected state
    // An absent pane whose claim a recorded run_end NAMED (void-admission) is
    // also expected state: the claim was closed with a decision reference, so
    // there is no reclaim to record and reporting one would be a gap that no
    // evidence can ever close.
    if (record.voided) continue;
    const ended = record.run_id !== null && terminated.has(record.run_id);
    findings.push({
      kind: ended ? 'reclaim_unrecorded' : 'admitted_pane_missing',
      pane_id: record.pane_id,
      tab_id: record.tab_id,
      run_id: record.run_id,
      task_id: record.task_id,
      agent: null,
      assigned_at: record.assigned_at ?? null,
      detail: ended
        ? 'run ended but no pane_reclaimed was recorded; reclaim evidence is missing for a closed claim'
        : 'Store claims an assigned pane the runtime does not have and the run never ended; admission evidence is unbacked',
    });
  }

  const out_of_band = findings.filter((f) => f.kind === 'out_of_band_agent_pane');
  const missing = findings.filter((f) => f.kind === 'admitted_pane_missing');
  const reclaim_unrecorded = findings.filter((f) => f.kind === 'reclaim_unrecorded');
  const unattributed = findings.filter((f) => f.kind === 'admitted_live' && f.detail.includes('owner_run=UNKNOWN'));
  return {
    observed_at: options.observed_at ?? new Date().toISOString(),
    scope,
    live_pane_count: live.length,
    admitted_pane_count: admitted.length,
    findings,
    out_of_band,
    missing,
    reclaim_unrecorded,
    ...(options.viewer_run_id === undefined ? {} : { unattributed, viewer_run_id: options.viewer_run_id }),
    clean: out_of_band.length === 0 && missing.length === 0 && !findings.some((f) => f.kind === 'orphaned_leaf'),
  };
}

// --- Durable recording ------------------------------------------------------

// A census must not be able to flood the Store. Per-finding events are capped;
// the overflow is reported as a COUNT in the summary rather than dropped
// silently, so the operator sees that detail was truncated and by how much.
export const MAX_CENSUS_FINDING_EVENTS = 25;

// Persist the census. Every run records a `pane_census` summary condition so an
// absence of findings is itself evidence the census ran; each integrity finding
// additionally records its own named condition with a bounded payload, up to the
// cap. Out-of-band panes are emitted FIRST: a live violation must never be the
// item truncated away by historical noise.
export async function recordCensus(recorder: Recorder, report: CensusReport, opts?: { task_id?: string }): Promise<StoredEvent[]> {
  const written: StoredEvent[] = [];
  const orphaned = report.findings.filter((finding) => finding.kind === 'orphaned_leaf');
  const prioritized = [...report.out_of_band, ...report.missing, ...orphaned];
  const emitted = prioritized.slice(0, MAX_CENSUS_FINDING_EVENTS);
  const truncated = prioritized.length - emitted.length;
  const boundedTail = (line: string): string => {
    const clean = line.replace(/[\r\n]+/g, ' ');
    let result = '';
    for (const char of clean) {
      if (Buffer.byteLength(result + char, 'utf8') > 200) break;
      result += char;
    }
    return result;
  };
  const livePanes = report.findings.filter((f) => f.kind === 'admitted_live').map((f) => ({
    pane_id: f.pane_id, task_id: typeof f.task_id === 'string' ? f.task_id : null, run_id: typeof f.run_id === 'string' ? f.run_id : null,
    tail: (Array.isArray(f.tail) ? f.tail : []).filter((line): line is string => typeof line === 'string').slice(-3).map(boundedTail).filter((line) => line.length > 0 && Buffer.byteLength(line, 'utf8') <= 200 && !/[\r\n]/.test(line)).slice(0, 3), tail_observed_at: f.tail_observed_at ?? null,
  }));
  written.push(await recorder.integrityCondition({
    condition: 'pane_census',
    observed_at: report.observed_at,
    live_pane_count: report.live_pane_count,
    admitted_pane_count: report.admitted_pane_count,
    out_of_band_count: report.out_of_band.length,
    missing_pane_count: report.missing.length,
    reclaim_unrecorded_count: report.reclaim_unrecorded.length,
    ...(report.viewer_run_id === undefined || (!report.findings.some((finding) => finding.kind === 'foreign_scope')
      && (report.unattributed?.length ?? 0) === 0) ? {} : {
      viewer_run_id: report.viewer_run_id,
      foreign_scope_count: report.findings.filter((finding) => finding.kind === 'foreign_scope').length,
    }),
    finding_events_emitted: emitted.length,
    finding_events_truncated: truncated,
    clean: report.clean,
    ...(livePanes.length > 0 ? { live_panes: livePanes } : {}),
  }, opts?.task_id === undefined ? undefined : { task_id: opts.task_id }));
  for (const finding of emitted) {
    // US014-S18: `claimed_run_id`/`claimed_task_id` stay in the payload —
    // they name what the AUDITED admission record claimed, which is
    // precisely NOT verified (that's why this finding exists at all: the
    // claim didn't match live reality). That is a distinct concept from a
    // verified correlation and is kept. In ADDITION, the finding's own
    // task_id (the task this finding is ABOUT, which pane-census already
    // computed) is now also routed into the canonical task_id/correlation
    // field via the wrapper's new opts, so the finding itself is queryable
    // by task without discarding the "unverified claim" provenance.
    written.push(await recorder.integrityCondition({
      condition: finding.kind === 'out_of_band_agent_pane' ? 'pane_out_of_band'
        : finding.kind === 'orphaned_leaf' ? 'orphaned_leaf' : 'admitted_pane_missing',
      classification: finding.kind === 'orphaned_leaf' ? 'ORPHANED' : 'OUT_OF_BAND',
      observed_at: report.observed_at,
      pane_id: finding.pane_id,
      tab_id: finding.tab_id,
      claimed_run_id: finding.run_id,
      claimed_task_id: finding.task_id,
      agent: finding.agent,
      detail: finding.detail,
    }, finding.task_id === null ? undefined : { task_id: finding.task_id, correlation: { task_id: finding.task_id } }));
  }
  return written;
}

// --- Live census ------------------------------------------------------------

// Runtime pane records are UNTRUSTED INPUT: their strings flow into persisted
// census payloads, and the Store rejects oversize events outright (shard append
// throws "rejected without truncation" past MAX_EVENT_BYTES). A record whose
// fields are overlong, mistyped, or id-less is not usable evidence: it is
// REFUSED at this seam (surfacing as a runtime read failure: exit 1 plus a
// recorded pane_census_unavailable) instead of crashing the census command or
// silently truncating or dropping a live pane. 4096 = PATH_MAX-1; real pane
// fields are tiny.
export const MAX_PANE_FIELD_BYTES = 4096;

// One runtime string field, bounded. Overlong values are rejected — never
// truncated (a truncated agent name or pane id is fabricated evidence) and
// never coerced (a numeric id is a runtime contract violation, not an id).
function paneString(record: Record<string, unknown>, key: string): string | undefined {
  const v = record[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') {
    throw new Error(`pane record field '${key}': expected string, got ${typeof v}`);
  }
  if (Buffer.byteLength(v, 'utf8') > MAX_PANE_FIELD_BYTES) {
    throw new Error(`pane record field '${key}': exceeds max ${MAX_PANE_FIELD_BYTES} bytes`);
  }
  return v;
}

function toLivePane(info: unknown): LivePane {
  if (info === null || typeof info !== 'object' || Array.isArray(info)) {
    throw new Error('pane record: not an object; runtime output is not usable evidence');
  }
  const record = info as Record<string, unknown>;
  const pane_id = paneString(record, 'pane_id') ?? paneString(record, 'id');
  if (pane_id === undefined || pane_id.length === 0) {
    throw new Error('pane record: no usable pane_id; a live pane must never be silently dropped from the census');
  }
  const tab_id = paneString(record, 'tab_id');
  const agent = paneString(record, 'agent');
  const agent_status = paneString(record, 'agent_status');
  const cwd = paneString(record, 'cwd');
  const workspace_id = paneString(record, 'workspace_id');
  return {
    pane_id,
    ...(tab_id === undefined ? {} : { tab_id }),
    ...(agent === undefined ? {} : { agent }),
    ...(agent_status === undefined ? {} : { agent_status }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(workspace_id === undefined ? {} : { workspace_id }),
  };
}

// Read live panes from the runtime and reconcile them against admitted events.
// A runtime read failure is NOT a clean census: it propagates so the caller
// records an explicit failure rather than an empty, falsely-clean report. The
// same holds for a runtime record that cannot be used as evidence (overlong,
// mistyped, or id-less fields): the read is refused, never silently narrowed.
export async function liveCensus(
  admittedEvents: readonly StoredEvent[],
  options: LiveCensusOptions = {},
): Promise<CensusReport> {
  // Byte-identical to the pre-migration raw `paneList` default: the port's
  // HerdrRuntimeGateway wraps the same herdr CLI call and maps every field
  // this census reads (pane_id, tab_id, agent, agent_status, cwd,
  // workspace_id) straight through. `options.herdr` (bin/timeoutMs) still
  // threads to the adapter exactly as it did to `paneList` directly.
  const list = options.listPanes ?? (async () => {
    const runtime = options.runtime ?? new HerdrRuntimeGateway(options.herdr);
    return (await runtime.listAgents()).map((agent) => ({
      pane_id: agent.agentId,
      tab_id: agent.runtimeRef,
      agent: agent.runtimeName,
      agent_status: agent.status,
      cwd: agent.cwd,
      workspace_id: agent.workspaceId,
    }));
  });
  const panes = (await list(options.herdr)).map(toLivePane);
  const admitted = admittedPanesFromEvents(admittedEvents);
  const terminatedRuns = options.terminated_run_ids ?? terminatedRunIdsFromEvents(admittedEvents);
  const claims = new Map<string, readonly string[]>();
  for (const event of admittedEvents) {
    if (event.event_type !== 'orchestrator_scope_claimed') continue;
    const runId = event.run_id ?? event.correlation?.run_id;
    const payload = event.payload as Record<string, unknown> | null;
    const productScope = payload !== null && Array.isArray(payload.product_scope)
      ? payload.product_scope.filter((value): value is string => typeof value === 'string') : ['*'];
    if (typeof runId === 'string') claims.set(runId, productScope);
  }
  const parentRunByRun = new Map<string, string>();
  for (const event of admittedEvents) {
    if (event.event_type !== 'lineage_link') continue;
    const payload = event.payload as Record<string, unknown> | null;
    if (payload === null) continue;
    const parent = payload.parent_run_id;
    const child = payload.child_run_id;
    if (typeof parent === 'string' && typeof child === 'string') parentRunByRun.set(child, parent);
  }
  const heldOrchestratorRuns = new Set(admitted.filter((pane) => pane.role === 'orchestrator'
    && pane.run_id !== null && !pane.reclaimed && !pane.voided && !terminatedRuns.has(pane.run_id)).map((pane) => pane.run_id!));
  // Pre-L1 runs have no claim event and fail closed as the legacy all-products scope.
  for (const runId of heldOrchestratorRuns) if (!claims.has(runId)) claims.set(runId, ['*']);
  for (const runId of [...claims.keys()]) if (!heldOrchestratorRuns.has(runId)) claims.delete(runId);
  const admittedIds = new Set(admitted.filter((a) => !a.reclaimed && !a.voided).map((a) => a.pane_id));
  const readTail = options.readPaneOutput ?? (typeof options.runtime?.readAgentOutput === 'function'
    ? (paneId: string) => options.runtime!.readAgentOutput!(paneId, { lines: 3 })
    : undefined);
  if (readTail !== undefined) {
    await Promise.all(panes.filter((p) => admittedIds.has(p.pane_id)).map(async (pane) => {
      try {
        const lines = (await readTail(pane.pane_id)).split(/\r?\n/)
          .map((line) => line.trim()).filter((line) => line.length > 0).slice(-3)
          .map((line) => redactText(line).slice(0, 200));
        (pane as { tail?: readonly string[]; tail_observed_at?: string }).tail = lines;
        (pane as { tail_observed_at?: string }).tail_observed_at = options.tailObservedAt ?? options.observed_at ?? new Date().toISOString();
      } catch { /* tail is named absence; pane liveness remains valid evidence */ }
    }));
  }
  const report = reconcilePanes(panes, admitted, {
    ...options,
    terminated_run_ids: terminatedRuns,
    claims,
    parent_run_by_run: parentRunByRun,
  });
  for (const finding of report.findings) {
    const pane = panes.find((p) => p.pane_id === finding.pane_id);
    if (pane?.tail !== undefined) { finding.tail = pane.tail; finding.tail_observed_at = pane.tail_observed_at; }
  }
  return report;
}
