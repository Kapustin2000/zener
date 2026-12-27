// src/gateway/maintenance/claim-release.ts — release ONE stale pane claim
// that the census reports but no other command can close.
//
// Two census gaps, two operations, one guard set:
//
//   void_leaf       an `admitted_pane_missing` claim held by a LEAF/child run
//                   (void-admission covers orchestrator runs only). Records an
//                   integrity_condition + a run_end that NAMES the pane — the
//                   same release shape void-admission writes.
//   reclaim_absent  a `reclaim_unrecorded` claim: the run ended, the pane is
//                   gone, and no pane_reclaimed was ever recorded. Records ONE
//                   pane_lifecycle pane_reclaimed with reason
//                   `claim_released_pane_already_gone`. It never reads or
//                   changes task state: `close` stays the verified-task path.
//
// Neither operation closes, stops or touches a pane. Both refuse when the
// runtime lists the pane (or cannot be read, or lists nothing at all), when
// the claim or pane has Store evidence inside the quiet window, and without a
// recorded decision. The claim is selected by its census identity — exact
// (run_id, pane_id) over `admittedPanesFromEvents` — never by task id.
//
// The release is appended to the END of the claim's own session (the session
// holding the pane's latest pane_assigned). The census reducer reads sessions
// in reader order and events in session order, and lets only a later
// pane_assigned re-claim a pane; appending after the latest assignment is
// therefore always read AFTER it, so the release is honoured by construction.

import type { StoredEvent } from '#src/store/guard/types.ts';
import { Recorder } from '#src/orchestration/core/recorder.ts';
import { admittedPanesFromEvents, terminatedRunIdsFromEvents } from '#src/runtime/census/pane-census.ts';
import {
  decisionEvent, eventRunId, listLivePanes, paneIdOf, productIdForRun, readRawEvents,
  type RawStoreEvent,
} from './maintenance.ts';
import type { MaintenanceDeps } from './types.ts';
import type { ClaimReleaseInput, ClaimReleaseMode, ClaimReleaseOutcome, ClaimReleaseRefusal } from './types.ts';

const HOUR_MS = 60 * 60 * 1000;

function refused(reason: ClaimReleaseRefusal, message: string): ClaimReleaseOutcome {
  return { kind: 'refused', reason, message: `REFUSED — ${message}` };
}

function asStored(events: readonly RawStoreEvent[]): StoredEvent[] {
  // The raw read is a verbatim passthrough of committed StoredEvents (the
  // census command reads the same population with the same cast).
  return events as unknown as StoredEvent[];
}

function paneOf(event: RawStoreEvent): string | null {
  const pane = event.payload['pane_id'];
  return typeof pane === 'string' && pane.length > 0 ? pane : null;
}

// The session holding the claim: the pane's latest pane_assigned, or — for a
// claim the census built from a tab_created alone — its latest pane_lifecycle.
function claimSession(events: readonly RawStoreEvent[], paneId: string): string | null {
  let assigned: string | null = null;
  let any: string | null = null;
  for (const event of events) {
    if (event.event_type !== 'pane_lifecycle' || paneOf(event) !== paneId) continue;
    any = event.session_id;
    if (event.payload['transition'] === 'pane_assigned') assigned = event.session_id;
  }
  return assigned ?? any;
}

// Newest Store evidence for this claim: any event correlated to the run, or
// any pane_lifecycle event naming the pane (a fresh re-use of the pane id).
// null when no timestamp is readable — quiet cannot then be proven.
function newestEvidenceMs(events: readonly RawStoreEvent[], runId: string, paneId: string): number | null {
  let newest: number | null = null;
  for (const event of events) {
    const relevant = eventRunId(event) === runId || (event.event_type === 'pane_lifecycle' && paneOf(event) === paneId);
    if (!relevant) continue;
    const at = Date.parse(event.recorded_at);
    if (Number.isNaN(at)) continue;
    if (newest === null || at > newest) newest = at;
  }
  return newest;
}

async function releaseClaim(deps: MaintenanceDeps, mode: ClaimReleaseMode, input: ClaimReleaseInput): Promise<ClaimReleaseOutcome> {
  const { runId, paneId, decisionId } = input;
  if (!Number.isFinite(input.quietHours) || input.quietHours <= 0) {
    return refused('recent_evidence', `quiet window must be a positive number of hours (got ${input.quietHours})`);
  }
  const events = await readRawEvents();
  const claim = admittedPanesFromEvents(asStored(events)).find((pane) => pane.pane_id === paneId);
  if (claim === undefined || claim.run_id !== runId) {
    return refused('no_claim', `pane '${paneId}' is not claimed by run '${runId}' in the Store census view`);
  }
  if (claim.reclaimed || claim.voided === true) {
    return refused('already_released', `claim of run '${runId}' on pane '${paneId}' is already ${claim.reclaimed ? 'reclaimed' : 'voided'}`);
  }
  const ended = terminatedRunIdsFromEvents(asStored(events)).has(runId);
  if (mode === 'void_leaf') {
    const orchestrator = events.some((event) => event.event_type === 'run_start' && eventRunId(event) === runId &&
      event.payload['role'] === 'orchestrator');
    if (orchestrator) return refused('orchestrator_run', `run '${runId}' is an orchestrator run; use lifecycle void-admission`);
    if (ended) return refused('run_ended', `run '${runId}' already ended; its absent pane is a reclaim gap — use lifecycle reclaim-record`);
  } else if (!ended) {
    return refused('run_not_ended', `run '${runId}' never ended; an un-ended claim needs a decision-backed void (lifecycle void-leaf-admission / lifecycle void-admission)`);
  }
  if (input.callerRunId !== undefined && input.callerRunId === runId) {
    return refused('self_release', `cannot release the caller's own run '${runId}'`);
  }
  const decision = decisionEvent(events, decisionId);
  if (decision === null) {
    return refused('decision_unknown', `decision-id '${decisionId}' is not a recorded decision_recorded event`);
  }

  const now = deps.now ?? (() => new Date());
  const nowMs = now().getTime();
  const newest = newestEvidenceMs(events, runId, paneId);
  if (newest === null) {
    return refused('recent_evidence', `run '${runId}' / pane '${paneId}' carry no readable timestamp; quiet cannot be proven`);
  }
  if (nowMs - newest < input.quietHours * HOUR_MS) {
    return refused('recent_evidence', `run '${runId}' / pane '${paneId}' have evidence at ${new Date(newest).toISOString()}, ` +
      `inside the ${input.quietHours}h quiet window`);
  }

  let panes: Awaited<ReturnType<typeof listLivePanes>>;
  try {
    panes = await listLivePanes(deps);
  } catch (error) {
    return refused('pane_list_unreadable', `cannot read live panes: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (panes.length === 0) {
    return refused('pane_list_empty', 'the runtime listed no panes at all; an empty census cannot prove a pane is gone');
  }
  if (panes.some((pane) => paneIdOf(pane) === paneId)) {
    return refused('pane_live', `target pane '${paneId}' is live; no live claim may be released`);
  }

  // A claim always has a pane_lifecycle event naming its pane, so this is
  // non-null whenever `claim` resolved; the check only narrows the type.
  const sessionId = claimSession(events, paneId);
  if (sessionId === null) return refused('no_claim', `pane '${paneId}' has no pane_lifecycle evidence`);

  const decisionRef = decision['event_id'] as string;
  const taskScope = claim.task_id === null ? {} : { task_id: claim.task_id };
  // TDS-LIFECYCLE-PRODUCT-SCOPE: the release events keep the product the
  // admission carried — exact lookup from this run's own recorded evidence.
  const productId = productIdForRun(events, runId);
  const recorder = await Recorder.open(sessionId, {
    agent_id: 'harness-control-plane', host_id: 'localhost', run_id: runId,
    ...(productId !== undefined ? { productId } : {}),
    // No task_id on the base correlation: a run_end carrying a task id would
    // read as terminating every run that shares that task id.
    correlation: { run_id: runId, refs: [decisionRef] },
    now: () => now().toISOString(),
  });
  try {
    if (mode === 'void_leaf') {
      await recorder.record({ event_type: 'integrity_condition', ...taskScope,
        correlation: { run_id: runId, ...taskScope, refs: [decisionRef] },
        payload: { condition: 'leaf_admission_voided', classification: 'OUT_OF_BAND',
          detail: `${runId} claim on pane ${paneId} had no live pane and no evidence in the last ${input.quietHours}h; voided by decision ${decisionId}` } });
      await recorder.runEnd({ outcome: 'voided', reason: 'leaf_admission_voided', decision_id: decisionId, pane_id: paneId, ...(input.actor === undefined ? {} : { actor: input.actor }) });
    } else {
      await recorder.record({ event_type: 'pane_lifecycle', ...taskScope, run_id: runId,
        correlation: { run_id: runId, ...taskScope, refs: [decisionRef] },
        payload: { transition: 'pane_reclaimed', ...(claim.tab_id === null ? {} : { tab_id: claim.tab_id }), pane_id: paneId,
          reason: 'claim_released_pane_already_gone', decision_id: decisionId } });
    }
  } finally { await recorder.close(); }

  return {
    kind: 'completed', state: mode === 'void_leaf' ? 'voided' : 'reclaimed',
    runId, paneId, tabId: claim.tab_id, taskId: claim.task_id, sessionId,
  };
}

/** Void one unbacked LEAF admission (`admitted_pane_missing`) by exact run and pane. */
export function voidLeafAdmission(deps: MaintenanceDeps, input: ClaimReleaseInput): Promise<ClaimReleaseOutcome> {
  return releaseClaim(deps, 'void_leaf', input);
}

/** Record the missing reclaim of an ENDED run's absent pane (`reclaim_unrecorded`). */
export function recordAbsentPaneReclaim(deps: MaintenanceDeps, input: ClaimReleaseInput): Promise<ClaimReleaseOutcome> {
  return releaseClaim(deps, 'reclaim_absent', input);
}
