// harness/app/reconcile.ts — startup reconciliation REPORT (PRD §8 AEV-H6, Epic 14).
//
// ┌─ SCOPE GUARD — READ THIS BEFORE CALLING ────────────────────────────────
// │ This module REPORTS ONLY. It takes persisted events plus a live pane
// │ census and classifies each non-terminal occupancy claim. It MUST NOT —
// │ and structurally cannot — transition any attempt, record any event,
// │ close any pane, mutate the Store, or write anywhere. A LATER,
// │ SEPARATELY REVIEWED task decides what, if anything, acts on this
// │ report. Every mistake in that follow-up invents lifecycle state that
// │ never happened; this module's job is to make such invention impossible
// │ from the report itself: `absent` is produced only from a census that
// │ was READ SUCCESSFULLY, and a failed read yields `unknown` for
// │ everything, with no code path that can collapse it into `absent`.
// └─────────────────────────────────────────────────────────────────────────
//
// Design constraints (mirrors admission.ts): every dependency is injected —
// persisted events come in as a plain array, the live pane census comes in as
// a caller-supplied reader that may return pane ids or THROW. No Recorder, no
// direct Herdr calls, no Store paths in the signature, no CLI types.

import { occupiedLaunchSlots } from '#src/orchestration/schedule/admission/census.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';
import type {
  OccupiedSlot,
  ReconciliationClassification,
  AttemptReconciliation,
  UnmanagedPane,
  UnterminatedReport,
  ReconciliationReport,
  RestartRunClassification,
  RestartRunReconciliation,
  RestartReconciliationReport,
} from './types.ts';

export type { OccupiedSlot };

const runIdentity = (event: StoredEvent): { run_id: string | null; task_id: string | null } => {
  const correlation = event.correlation ?? {};
  return {
    run_id: typeof event.run_id === 'string'
      ? event.run_id : typeof correlation['run_id'] === 'string' ? correlation['run_id'] : null,
    task_id: typeof event.task_id === 'string'
      ? event.task_id : typeof correlation['task_id'] === 'string' ? correlation['task_id'] : null,
  };
};

/** Compose the terminal-coverage view from the existing reconciliation claims. */
export function classifyUnterminated(
  events: readonly StoredEvent[],
  reconciliation: Pick<ReconciliationReport, 'census_ok' | 'attempts'>,
): UnterminatedReport {
  if (!reconciliation.census_ok) {
    return { counts: { UNTERMINATED_LIVE: 0, UNTERMINATED_ABANDONED: 0 }, total: 0 };
  }
  const endedRuns = new Set<string>();
  const endedTasks = new Set<string>();
  for (const event of events) {
    if (event.event_type !== 'run_end') continue;
    const identity = runIdentity(event);
    if (identity.run_id !== null) endedRuns.add(identity.run_id);
    if (identity.task_id !== null) endedTasks.add(identity.task_id);
  }
  let live = 0;
  let abandoned = 0;
  for (const attempt of reconciliation.attempts) {
    if ((attempt.run_id !== null && endedRuns.has(attempt.run_id))
      || (attempt.task_id !== null && endedTasks.has(attempt.task_id))) continue;
    if (attempt.classification === 'live') live += 1;
    else abandoned += 1;
  }
  return {
    counts: { UNTERMINATED_LIVE: live, UNTERMINATED_ABANDONED: abandoned },
    total: live + abandoned,
  };
}

/** Synthesize a report for an UNREADABLE census: all claims unknown, nothing absent. */
const allUnknown = (
  events: readonly StoredEvent[],
  error: string,
): ReconciliationReport => {
  // No livePaneIds: the unreconciled census keeps every open slot so each can
  // be reported `unknown` — none of them may silently disappear.
  const census = occupiedLaunchSlots(events);
  const attempts = census.slots.map((slot) => ({
    classification: 'unknown' as const,
    task_id: slot.task_id,
    run_id: slot.run_id,
    pane_id: slot.pane_id,
    tab_id: slot.tab_id,
    evidence: {
      reason: slot.pane_id === null
        ? ('claim_has_no_pane_id' as const)
        : ('census_unreadable' as const),
      census_error: error,
      live_pane_ids: null,
      event_ids: [...slot.evidence_event_ids],
    },
  }));
  return {
    census_ok: false,
    census_error: error,
    attempts,
    unmanaged_panes: [],
    counts: countBy(attempts),
    unterminated: {
      counts: { UNTERMINATED_LIVE: 0, UNTERMINATED_ABANDONED: 0 }, total: 0,
    },
  };
};

// `unmanaged` never appears as an AttemptReconciliation.classification — an
// unmanaged pane names a live pane with NO persisted claim to be an attempt
// of, so it is reported in `unmanaged_panes`, not `attempts`. countBy must
// take that count separately or `counts.unmanaged` would silently stay 0
// forever, contradicting the very evidence `unmanaged_panes` carries.
const countBy = (
  attempts: readonly AttemptReconciliation[],
  unmanagedCount = 0,
): Record<ReconciliationClassification, number> => {
  const counts: Record<ReconciliationClassification, number> = {
    live: 0, absent: 0, unmanaged: unmanagedCount, unknown: 0,
  };
  for (const a of attempts) counts[a.classification] += 1;
  return counts;
};

/**
 * ONE reconciliation report over persisted events plus the LIVE runtime.
 *
 * `readCensus` must return the live pane ids, or THROW on any failure to read
 * the runtime. A throw is fail-closed: every non-terminal attempt is reported
 * `unknown`, nothing is `absent`, and no unmanaged pane is named. This is the
 * same fail-closed discipline as `admitOnce` and `releaseOccupancyClaim`.
 *
 * Reuses `occupiedLaunchSlots` (the scheduler's own census machinery, alias
 * resolution included) to derive the open, non-terminal claims — no second
 * claim parser is introduced here.
 */
export async function reconcileAttempts(
  events: readonly StoredEvent[],
  readCensus: () => Promise<readonly string[]> | readonly string[],
): Promise<ReconciliationReport> {
  let livePaneIds: ReadonlySet<string>;
  let paneOrder: readonly string[];
  try {
    paneOrder = await readCensus();
    if (!Array.isArray(paneOrder)) {
      return allUnknown(events, 'census reader returned a non-array pane list');
    }
    livePaneIds = new Set(paneOrder);
  } catch (e) {
    return allUnknown(events, e instanceof Error ? e.message : String(e));
  }

  const census = occupiedLaunchSlots(events, { livePaneIds });
  const attempts: AttemptReconciliation[] = [];
  const claimedPanes = new Set<string>();
  // occupiedLaunchSlots keeps pane-absent ("stale") open claims OUT of its
  // occupying `slots` (they must not consume launch capacity) — but for
  // restart reconciliation a proven-absent claim is exactly what we must
  // REPORT, so the stale set is folded back in here as `absent` entries.
  const slots = [...census.slots, ...census.stale];
  for (const slot of slots) {
    if (slot.pane_id !== null) claimedPanes.add(slot.pane_id);
    attempts.push({
      classification: slot.pane_id === null
        ? 'unknown' // no pane to check: liveness cannot be proven either way
        : livePaneIds.has(slot.pane_id) ? 'live' : 'absent',
      task_id: slot.task_id,
      run_id: slot.run_id,
      pane_id: slot.pane_id,
      tab_id: slot.tab_id,
      evidence: {
        reason: slot.pane_id === null
          ? 'claim_has_no_pane_id'
          : livePaneIds.has(slot.pane_id)
            ? 'pane_in_census'
            : 'census_read_ok_pane_absent',
        census_error: null,
        live_pane_ids: paneOrder,
        event_ids: [...slot.evidence_event_ids],
      },
    });
  }

  // Unmanaged: every live pane the census names that no OPEN LEAF claim
  // backs. A pane whose only persisted claims are terminal belongs here too —
  // nobody currently admits it, whatever started it.
  //
  // EXCLUDED, deliberately: any pane a `pane_lifecycle` event ever named
  // role='orchestrator'. `occupiedLaunchSlots` (this module's only claim
  // source) filters `slot.role !== 'orchestrator'` OUT of `open` before the
  // live/absent split even runs — the orchestrator's own supervising pane is
  // NOT a leaf occupancy slot BY DESIGN, so it can never appear in `attempts`
  // here either way. Without this exclusion the SAME filtering produced a
  // false positive: a live, genuinely-admitted orchestrator pane fell out of
  // `claimedPanes` (built only from `open` slots) and was reported
  // `unmanaged` with evidence `all_persisted_claims_for_pane_are_terminal` —
  // which was FALSE; no terminal event existed at all. This is out of scope
  // for a leaf-Attempt report, not orphaned, and must be named as neither.
  const claimedByAnyEvent = new Set<string>();
  const orchestratorPaneIds = new Set<string>();
  for (const ev of events) {
    if (ev.event_type === 'pane_lifecycle') {
      const p = ev.payload;
      if (p !== null && typeof p === 'object') {
        const rec = p as Record<string, unknown>;
        if (rec['role'] === 'orchestrator' && typeof rec['pane_id'] === 'string') {
          orchestratorPaneIds.add(rec['pane_id'] as string);
        }
      }
    }
    if (ev.event_type !== 'pane_lifecycle' && ev.event_type !== 'child_admitted'
      && ev.event_type !== 'child_started') continue;
    const p = ev.payload;
    const paneId = p !== null && typeof p === 'object'
      ? (() => {
          const rec = (p as Record<string, unknown>)['record'];
          if (typeof (p as Record<string, unknown>)['pane_id'] === 'string') {
            return (p as Record<string, unknown>)['pane_id'] as string;
          }
          return rec !== null && typeof rec === 'object'
            && typeof (rec as Record<string, unknown>)['pane_id'] === 'string'
            ? (rec as Record<string, unknown>)['pane_id'] as string : null;
        })()
      : null;
    if (paneId !== null) claimedByAnyEvent.add(paneId);
  }
  const unmanaged_panes = paneOrder
    .filter((p) => !claimedPanes.has(p) && !orchestratorPaneIds.has(p))
    .map((pane_id): UnmanagedPane => ({
      pane_id,
      evidence: claimedByAnyEvent.has(pane_id)
        ? 'all_persisted_claims_for_pane_are_terminal'
        : 'no_persisted_claim',
    }));

  const result = {
    census_ok: true as const,
    census_error: null,
    attempts,
    unmanaged_panes,
    counts: countBy(attempts, unmanaged_panes.length),
    unterminated: {
      counts: { UNTERMINATED_LIVE: 0, UNTERMINATED_ABANDONED: 0 }, total: 0,
    },
  };
  result.unterminated = classifyUnterminated(events, result);
  return result;
}

// --- Durable restart reconciliation (PRD §8.12 item 3, AEV-H6) -------------
//
// ┌─ SCOPE GUARD — READ THIS BEFORE CALLING ────────────────────────────────
// │ `reconcileAttempts` above is the LIVE half of reconciliation: it needs a
// │ readable runtime census, and a failed read degrades every claim to
// │ `unknown`. Across a process restart there IS no live runtime to probe,
// │ so that half cannot name anything. THIS function is the DURABLE half:
// │ it classifies interrupted runs from RECORDED EVENTS ALONE — pure, sync,
// │ no filesystem, no runtime, no writes, no transitions. It is a REPORT in
// │ exactly the same sense as everything above this line: it must never be
// │ used to mark a run completed, dead, or retried. What it names is what
// │ the bytes prove — nothing more.
// │
// │ THE CENTRAL HONESTY RULE: with no live census, `absent` is NOT
// │ derivable and is never emitted. `interrupted` means ONLY "the store
// │ recorded an admission and a materialised pane, and never recorded an
// │ end" — it does NOT mean the pane is alive, and it does NOT mean the
// │ child is dead. Liveness after a restart still belongs exclusively to
// │ `reconcileAttempts` once a runtime is reachable again.
// └─────────────────────────────────────────────────────────────────────────

/**
 * The restart classifications, derived from recorded events ONLY.
 *
 * - `interrupted`                  an OPEN occupancy claim whose pane
 *                                  materialisation was RECORDED
 *                                  (`pane_lifecycle` `tab_created`/
 *                                  `pane_assigned` aliasing the claim) and
 *                                  which carries no recorded terminal event:
 *                                  the supervising process ended without ever
 *                                  recording an end for this child. Named, not
 *                                  guessed — and never read as complete/dead.
 * - `interrupted_no_pane_evidence` an OPEN claim that recorded a pane/tab
 *                                  identity but whose materialisation was
 *                                  NEVER recorded (no pane_lifecycle event
 *                                  aliases it): the store admits the claim,
 *                                  not the pane. Named as such rather than
 *                                  assumed to have had one.
 * - `unknown`                      an OPEN claim with NO pane identity at all
 *                                  (`claim_has_no_pane_id` — same fail-closed
 *                                  vocabulary as `reconcileAttempts` and the
 *                                  D-MVP-008 `unbacked` class): there is
 *                                  nothing to check evidence against, so the
 *                                  claim is named UNKNOWN with that reason,
 *                                  never assumed complete and never assumed
 *                                  dead.
 *
 * A genuinely completed run NEVER appears in this report: its recorded
 * terminal event closed the claim before the restart, and a recorded release
 * (`pane_reclaimed` / `occupancy_claim_released`) closes it too. Absence from
 * `runs` is the proof a run was not interrupted.
 */
const MATERIALISING_TRANSITIONS: ReadonlySet<string> = new Set([
  'tab_created', 'pane_assigned',
]);

/** The four identity fields a slot and a pane_lifecycle event can share. */
interface SlotIdentity {
  readonly task_id: string | null;
  readonly run_id: string | null;
  readonly pane_id: string | null;
  readonly tab_id: string | null;
}

/**
 * Every recorded `pane_lifecycle` materialisation event (`tab_created` or
 * `pane_assigned` — the two transitions `createRecordedTab` writes when a
 * pane is actually created), with the identities it was correlated under.
 * Reading task/run from the top-level fields OR the correlation object
 * mirrors `occupiedLaunchSlots`' own identity extraction — no new
 * interpretation is introduced.
 */
const recordedMaterialisations = (
  events: readonly StoredEvent[],
): Array<SlotIdentity & { readonly event_id: string }> => {
  const found: Array<SlotIdentity & { event_id: string }> = [];
  for (const event of events) {
    if (event.event_type !== 'pane_lifecycle') continue;
    const payload = event.payload;
    if (payload === null || typeof payload !== 'object') continue;
    const rec = payload as Record<string, unknown>;
    if (typeof rec['transition'] !== 'string'
      || !MATERIALISING_TRANSITIONS.has(rec['transition'])) continue;
    const correlation = event.correlation ?? {};
    found.push({
      event_id: event.event_id,
      task_id: typeof event.task_id === 'string'
        ? event.task_id
        : typeof correlation['task_id'] === 'string' ? correlation['task_id'] as string : null,
      run_id: typeof event.run_id === 'string'
        ? event.run_id
        : typeof correlation['run_id'] === 'string' ? correlation['run_id'] as string : null,
      pane_id: typeof rec['pane_id'] === 'string' ? rec['pane_id'] as string : null,
      tab_id: typeof rec['tab_id'] === 'string' ? rec['tab_id'] as string : null,
    });
  }
  return found;
};

const sharesIdentity = (a: SlotIdentity, b: SlotIdentity): boolean =>
  (a.task_id !== null && a.task_id === b.task_id)
  || (a.run_id !== null && a.run_id === b.run_id)
  || (a.pane_id !== null && a.pane_id === b.pane_id)
  || (a.tab_id !== null && a.tab_id === b.tab_id);

/**
 * DURABLE reconciliation across a process restart, from recorded events
 * ALONE. A fresh process reads the store and asks of every claim that never
 * recorded an end: what do the bytes say happened?
 *
 * Claim derivation REUSES `occupiedLaunchSlots` (no livePaneIds — after a
 * restart there is no live set, and the unreconciled open set is exactly
 * "claims whose end the recording never closed"). The result is a REPORT and
 * must never be used as an occupancy count: admission still goes through the
 * live-reconciled gate (`reconcileAttempts` / the census), which alone can
 * prove `absent`. Materialisation evidence is matched by shared identity
 * (task/run/pane/tab — the same keys `occupiedLaunchSlots` aliases these
 * events under), so a run whose pane was genuinely created carries its
 * `tab_created`/`pane_assigned` event ids in the report; a run with none is
 * NAMED as having none; a claim with no pane identity at all is UNKNOWN with
 * that named reason (fail-closed, mirroring `reconcileAttempts`' handling of
 * unbacked claims).
 */
export function reconcileAfterRestart(
  events: readonly StoredEvent[],
): RestartReconciliationReport {
  const materialisations = recordedMaterialisations(events);
  // Unreconciled open set, orchestrator exclusion and alias resolution
  // included — the same claim derivation every other consumer uses.
  const census = occupiedLaunchSlots(events);
  const runs: RestartRunReconciliation[] = [];
  for (const slot of census.slots) {
    const matIds = materialisations
      .filter((m) => sharesIdentity(slot, m))
      .map((m) => m.event_id);
    const classification: RestartRunClassification = matIds.length > 0
      ? 'interrupted'
      : (slot.pane_id !== null || slot.tab_id !== null)
        ? 'interrupted_no_pane_evidence'
        : 'unknown';
    runs.push({
      classification,
      task_id: slot.task_id,
      run_id: slot.run_id,
      pane_id: slot.pane_id,
      tab_id: slot.tab_id,
      evidence: {
        reason: matIds.length > 0
          ? 'pane_materialisation_recorded'
          : classification === 'interrupted_no_pane_evidence'
            ? 'no_pane_materialisation_event'
            : 'claim_has_no_pane_id',
        materialisation_event_ids: matIds,
        claim_event_ids: [...slot.evidence_event_ids],
      },
    });
  }
  const counts: Record<RestartRunClassification, number> = {
    interrupted: 0,
    interrupted_no_pane_evidence: 0,
    unknown: 0,
  };
  for (const run of runs) counts[run.classification] += 1;
  return { source: 'recorded_events_only', runs, counts };
}
