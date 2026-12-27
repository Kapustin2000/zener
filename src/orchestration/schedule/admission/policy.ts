// src/orchestration/schedule/admission/policy.ts — the one admission policy
// module. Pure, deterministic re-exports/thin wrappers over the predicates
// that both admission boundaries consult:
//   - tick-time (scheduler): src/orchestration/schedule/loop.ts +
//     planning/decision-tick.ts + planning/planner.ts, wired in
//     src/gateway/composition/local-harness.ts.
//   - launch-moment (gateway): src/gateway/admission/admission.ts.
// for the full audit this
// module implements. Short version: `checkProviderCapacity` and the probe
// check were ALREADY one implementation shared by both boundaries (gates.ts /
// probe-record-events.ts, called directly from both sites); this module does
// not change their behavior, it names them consistently and gives both sites
// one import to depend on. `checkPathConflict` on the launch side is changed
// to use the same `pathsOverlap` primitive the planner uses (previously a
// `Set.has` reimplementation of the identical rule — zero behavior change).
// `checkCap` extracts the cap inequality used by `evaluateAdmission`; the
// scheduler's own batch-slice cap gate (planner.ts) is INTENTIONALLY left
// alone — see README.md beside this file for why.
//
// Import direction: this module lives in orchestration/ and must never
// import from gateway/. Gateway may import this module (and does:
// src/gateway/admission/admission.ts).

import { pathsOverlap } from '../planning/path-overlap.ts';
import {
  providerBackpressureFromEvents,
  evaluateAdmission,
  evaluateProviderLaneAdmission,
  checkCap,
  type ProviderBackpressure,
  type OwnedPathConflict,
  type AdmissionGateInput,
  type AdmissionGateVerdict,
  PROVIDER_BACKPRESSURE_WINDOW_MS,
} from './gates.ts';
import { occupiedLaunchSlots } from './census.ts';
import { providerProbeUnavailableFromEvents } from '#src/orchestration/dispatch/token-bank/probe-record-events.ts';
import { resolveRoute, type RouteResult, type RouteSpec } from '#src/orchestration/dispatch/routing/policy.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';

export { PROVIDER_BACKPRESSURE_WINDOW_MS };
export type { ProviderBackpressure, OwnedPathConflict, AdmissionGateInput, AdmissionGateVerdict };

/**
 * SHARED-PREDICATE (inventory row 1): recent provider-level child failure
 * within the backpressure window. Same function, same call, on both
 * boundaries — see admission.ts and local-harness.ts's `providerUnavailable`
 * wiring. `windowMs` is the one explicit, named parameter for the only
 * legitimate cross-boundary timing difference (how "recent" is scoped); both
 * boundaries pass the same default today (PROVIDER_BACKPRESSURE_WINDOW_MS).
 */
export function checkProviderCapacity(
  events: readonly StoredEvent[],
  provider: string,
  nowMs: number,
  opts?: { windowMs?: number },
): ProviderBackpressure | null {
  return providerBackpressureFromEvents(events, provider, nowMs, opts);
}

/**
 * SHARED-PREDICATE (inventory row 2): whether the latest probe record marks
 * `provider` unavailable. No freshness window — "latest wins" by design
 *.
 */
export function checkProbeUnavailable(events: readonly StoredEvent[], provider: string): boolean {
  return providerProbeUnavailableFromEvents(events, provider);
}

/**
 * Path-conflict check for the launch-moment / event-sourced boundary
 * (inventory row 3a). Reconciles candidate `ownedPaths` against occupied
 * launch slots derived from Store events + live runtime, using the SAME
 * `pathsOverlap` array-overlap primitive the in-tick planner uses (row 3b) —
 * previously this boundary used an independent `Set.has` check; behavior is
 * identical (`wanted.has(x) === pathsOverlap([x], wanted-as-array)` for a
 * singleton), only the implementation is now shared.
 *
 * This is NOT the same evidence as the planner's in-tick check (planner.ts
 * additionally sees same-tick, not-yet-persisted reservations — see
 * README.md); that difference is intentional and this function does not
 * attempt to replicate it.
 */
export function checkPathConflict(
  events: readonly StoredEvent[],
  ownedPaths: readonly string[],
  opts?: { livePaneIds?: ReadonlySet<string> },
): OwnedPathConflict | null {
  const wanted = ownedPaths.filter((p) => typeof p === 'string' && p.length > 0);
  if (wanted.length === 0) return null;
  const holders: OwnedPathConflict['holders'] = [];
  const census = occupiedLaunchSlots(events, opts?.livePaneIds === undefined
    ? {}
    : { livePaneIds: opts.livePaneIds });
  for (const slot of census.slots) {
    for (const path of slot.owned_paths) {
      if (pathsOverlap(wanted, [path])) {
        holders.push({ task_id: slot.task_id, path });
      }
    }
  }
  return holders.length > 0 ? { holders } : null;
}

/**
 * SHARED-PREDICATE (inventory row 4): the cap inequality itself. Used by
 * `evaluateAdmission` below for the single-candidate launch-moment check.
 * The scheduler's own batch cap gate (planner.ts `gatePassed.slice(0, cap)`)
 * applies this SAME inequality per candidate in a sorted batch — that call
 * shape is intentionally not unified here (see README.md); only the
 * arithmetic itself (`occupied >= effective`) is named once.
 */
export { checkCap };

/**
 * THE shared single-candidate admission verdict (launch-moment boundary).
 * Delegates to gates.ts's `evaluateAdmission`, which itself now calls
 * `checkCap` for its cap gate (see gates.ts). Kept here under the policy
 * module's name so both sites import their combining logic from one place.
 */
export function evaluateCandidateAdmission(input: AdmissionGateInput): AdmissionGateVerdict {
  return evaluateAdmission(input);
}

export { evaluateProviderLaneAdmission };
