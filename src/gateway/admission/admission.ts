// harness/app/admission.ts — THE shared admission path (contract §3, rule B5).
//
// ┌─ B5 AMENDMENT (orchestrator ruling, 2026-09-18, recorded in
// │ the contract, §3) ──────────
// │ Rule B4 wins over literal B5 unification: `runScheduler` is UNCHANGED in
// │ this landing, so the scheduler's inline admission block at
// │ harness/scheduler/loop.ts:1427-1593 KEEPS its own copy of the
// │ census/lock/reserve sequence. THIS module is the one shared, fully
// │ dependency-injected implementation, called by the CLI launch-only path
// │ (`harness lifecycle spawn --launch-only`); loop.ts is expected to adopt it in the
// │ Epic 10 code-move WITHOUT behaviour change. The remaining duplication is
// │ DELIBERATE and DATED — do not silently grow a third implementation.
// └──────────────────────────────────────────────────────────────────────────
//
// Design constraints (amendment condition 3): every dependency is injected —
// pane listing, Store event reading, the clock — and the reservation is a
// caller callback executed inside the cross-process admission lock. No CLI
// types, no hidden I/O, no caller-specific parameters: loop.ts could call
// this function unchanged today.

import { readStoreEventsForAdmission } from '#src/orchestration/schedule/admission/store-read.ts';
import {
  occupiedLaunchSlots, readLivePaneIds, type OccupancyCensus,
} from '#src/orchestration/schedule/admission/census.ts';
// Admission-policy dedup: this boundary consults the ONE policy module
// rather than importing
// gates.ts's predicates directly. policy.ts's checkProviderCapacity /
// checkPathConflict / checkProbeUnavailable / evaluateCandidateAdmission are
// the same implementations gates.ts / probe-record-events.ts always provided
// — only the import site moved.
import {
  checkProviderCapacity, checkPathConflict, checkProbeUnavailable, evaluateCandidateAdmission, evaluateProviderLaneAdmission,
  type AdmissionGateVerdict,
} from '#src/orchestration/schedule/admission/policy.ts';
import { withAdmissionLock, AdmissionLockTimeoutError } from '#src/orchestration/schedule/admission/lock.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';
import type { Env } from '#src/store/adapters/postgres-connection.ts';
import { inheritedEnv } from '#src/config/env.ts';
import type { ConcurrencyEvidence, OccupancyEvidence } from '../contract.ts';
import type { AgentInfo } from '#src/runtime/ports/runtime-gateway.ts';
import { powerGuardBlock, type PowerGuardBlock } from '#src/runtime/power/power-guard.ts';
import { liveOrchestratorClaims } from '#src/orchestration/control/admission/scoped-ownership.ts';
import { GLOBAL_CEILING } from '#src/orchestration/control/admission/admission-repository.ts';

export { GLOBAL_CEILING };

export {
  readStoreEventsForAdmission, occupiedLaunchSlots,
  checkProviderCapacity, checkPathConflict, evaluateCandidateAdmission, withAdmissionLock,
  AdmissionLockTimeoutError, readLivePaneIds,
};
// Back-compat aliases: existing external callers/tests referenced these
// names directly off admission.ts. Same functions, policy.ts's names.
export { checkProviderCapacity as providerBackpressureFromEvents };
export { checkPathConflict as ownedPathConflictFromEvents };
export { evaluateCandidateAdmission as evaluateAdmission };

/** Bounded, one-line evidence text (same discipline as the scheduler's own). */
export const boundedOneLine = (raw: string, max: number = 512): string => {
  const oneLine = raw.replace(/[\r\n]+/g, ' ');
  if (Buffer.byteLength(oneLine, 'utf8') <= max) return oneLine;
  let bounded = oneLine;
  while (bounded.length > 0 && Buffer.byteLength(bounded, 'utf8') > max) {
    bounded = bounded.slice(0, -1);
  }
  return bounded;
};

/** Plain-data view over the scheduler census (B1: no OccupancyCensus leaks). */
export const occupancyEvidenceOf = (census: OccupancyCensus, livePaneCount: number): OccupancyEvidence => ({
  backed: census.count - census.unbacked_count,
  stale: census.stale_count,
  unbacked: census.unbacked_count,
  liveRuntimePanes: livePaneCount,
});

export interface AdmissionInputs {
  /** Connection env for the cross-process `pg_advisory_lock` admission lock. Default: inheritedEnv(). */
  readonly dbEnv?: Env;
  /** Validated live-pane reader; a THROW inside is fail-closed, never narrowed. */
  readonly listPanes: () => Promise<unknown[]>;
  /** Committed Store bytes for admission accounting. */
  readonly readEvents: () => readonly StoredEvent[] | Promise<readonly StoredEvent[]>;
  /** Clock, ms. */
  readonly nowMs: () => number;
  /** Task ids already counted as running by the caller (loop adoption hook). */
  readonly excludeTaskIds?: readonly string[];
  /** W42 power guard reader (test seam). Default: the Observer-written state file. */
  readonly powerBlock?: (nowMs: number) => PowerGuardBlock | null;
}

export interface AdmissionCandidate {
  readonly provider: string;
  readonly ownedPaths: readonly string[];
  /** null = the operator supplied nothing (safe default). */
  readonly requested: number | null;
  readonly effective: number;
  readonly source: 'explicit' | 'default' | 'legacy';
  readonly parentRunId?: string;
}

export interface AdmissionOutcome {
  readonly decision: AdmissionGateVerdict;
  /** null when the runtime was unreadable (occupancy UNKNOWN — fail-closed). */
  readonly occupancy: OccupancyEvidence | null;
  readonly runtimeUnreadable: boolean;
  /** True when `reserve` ran inside the lock (the slot is claimed). */
  readonly reserved: boolean;
}

/**
 * ONE admission critical section: census occupancy from Store bytes plus the
 * LIVE runtime, provider backpressure, disjoint ownership, and the cap — the
 * census read AND the slot reservation run inside ONE cross-process admission
 * lock, so a concurrent spawner can never read a stale free-slot count and
 * overshoot the cap. `reserve` (when supplied) runs only on an admitted
 * verdict and receives the occupancy evidence for the reservation payload.
 *
 * Throws `AdmissionLockTimeoutError` on lock contention (operational, fail-closed).
 */
export interface ReservationContext {
  readonly occupancy: OccupancyEvidence;
  /** The admitted verdict's concurrency evidence (requested/effective/occupied/free/source). */
  readonly concurrency: ConcurrencyEvidence;
}

export async function admitOnce(
  inputs: AdmissionInputs,
  candidate: AdmissionCandidate,
  reserve?: (ctx: ReservationContext) => void | Promise<void>,
): Promise<AdmissionOutcome> {
  const inside = await withAdmissionLock(inputs.dbEnv ?? inheritedEnv(), async (): Promise<AdmissionOutcome> => {
    // The runtime is read INSIDE the lock: a snapshot taken before it is
    // already stale for every racer behind it. readLivePaneIds THROWS on an
    // unreadable runtime — classified below, never narrowed into an empty set.
    let livePaneIds: ReadonlySet<string>;
    try {
      // `AdmissionInputs.listPanes` is the legacy application seam and still
      // returns Herdr-shaped pane records. Adapt that closed seam into the
      // RuntimeGateway port here; validate every opaque id before the census
      // so malformed runtime data remains fail-closed.
      const panes = await inputs.listPanes();
      const agents: AgentInfo[] = panes.map((value) => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          throw new Error('runtime pane list: each pane must be an object');
        }
        const record = value as Record<string, unknown>;
        const agentId = record['pane_id'] ?? record['id'];
        if (typeof agentId !== 'string' || agentId.length === 0) {
          throw new Error('runtime pane list: pane_id must be a non-empty string');
        }
        return { agentId, status: 'unknown' };
      });
      livePaneIds = await readLivePaneIds({ listAgents: async () => agents } as unknown as Parameters<typeof readLivePaneIds>[0]);
    } catch (e) {
      return {
        runtimeUnreadable: true,
        reserved: false,
        occupancy: null,
        decision: {
          admitted: false,
          code: 'PANE_UNAVAILABLE',
          detail: boundedOneLine(
            `runtime pane list unreadable; occupancy cannot be established (fail-closed, nothing launched): ${e instanceof Error ? e.message : String(e)}`),
          concurrency: {
            requested: candidate.requested,
            effective: candidate.effective,
            occupied: candidate.effective,
            free: 0,
            source: candidate.source,
          },
        },
      };
    }
    const events = await inputs.readEvents();
    const census = occupiedLaunchSlots(events, {
      livePaneIds,
      ...(inputs.excludeTaskIds === undefined ? {} : { excludeTaskIds: [...inputs.excludeTaskIds] }),
    });
    const occupancy = occupancyEvidenceOf(census, livePaneIds.size);
    const providerBlock = checkProviderCapacity(events, candidate.provider, inputs.nowMs());
    const pathConflict = checkPathConflict(events, candidate.ownedPaths, { livePaneIds });
    const probeBlocked = checkProbeUnavailable(events, candidate.provider);
    const claims = liveOrchestratorClaims(events);
    const claim = candidate.parentRunId === undefined ? undefined : claims.find((item) => item.runId === candidate.parentRunId);
    const runParents = new Map<string, string>();
    for (const event of events) if (event.event_type === 'lineage_link') {
      const payload = event.payload as Record<string, unknown>;
      if (typeof payload['child_run_id'] === 'string' && typeof payload['parent_run_id'] === 'string') runParents.set(payload['child_run_id'], payload['parent_run_id']);
    }
    const occupiedByRun = census.slots.filter((slot) => slot.run_id !== null && runParents.get(slot.run_id) === candidate.parentRunId).length;
    const scopedCeiling = claim?.laneCap ?? candidate.effective;
    const verdict = evaluateCandidateAdmission({
      // zener-t09: the DEFAULT/legacy global cap (10) must not clamp a run whose owner raised its lane cap above it
      // (amend-lane-cap --lane-cap 18 used to be enforced only by the per-run SCOPE_CAP below). An explicit operator
      // --max-concurrency still wins; the host-wide GLOBAL_CEILING (18) is enforced regardless.
      effective: Math.min(candidate.source === 'explicit' ? candidate.effective : Math.max(candidate.effective, claim?.laneCap ?? 0), GLOBAL_CEILING),
      requested: candidate.requested,
      source: candidate.source,
      occupied: census.count,
      providerBlock,
      pathHolders: pathConflict === null ? null : pathConflict.holders,
      probeBlocked,
      powerBlock: (inputs.powerBlock ?? powerGuardBlock)(inputs.nowMs()),
    });
    if (census.count >= GLOBAL_CEILING || (claim?.laneCap !== null && claim?.laneCap !== undefined && occupiedByRun >= scopedCeiling)) {
      const global = census.count >= GLOBAL_CEILING;
      const code = global ? 'GLOBAL_CEILING' : 'SCOPE_CAP';
      const limit = global ? GLOBAL_CEILING : scopedCeiling;
      const occupied = global ? census.count : occupiedByRun;
      const decision: AdmissionGateVerdict = { admitted: false, code, detail: `${code}: occupied=${occupied} cap=${limit}`, concurrency: { requested: candidate.requested, effective: limit, occupied, free: 0, source: candidate.source } };
      return { decision, occupancy, runtimeUnreadable: false, reserved: false };
    }
    if (!verdict.admitted) {
      return { decision: verdict, occupancy, runtimeUnreadable: false, reserved: false };
    }
    // nc-zen-01: LIVE provider-lane cap call site. Slots on the candidate's provider lane are counted from the census
    // (per-slot provider); the cap is the run's owner-amended providerLaneCap (default 7). Only the capped lane
    // (zai-coding-cn) is ever refused; every other provider passes through unchanged.
    const laneOccupied = census.slots.filter((slot) => slot.provider === candidate.provider).length;
    const laneVerdict = evaluateProviderLaneAdmission({
      provider: candidate.provider, laneOccupied, concurrency: verdict.concurrency,
      ...(claim === undefined ? {} : { laneCap: claim.providerLaneCap }),
    });
    if (!laneVerdict.admitted) {
      return { decision: laneVerdict as AdmissionGateVerdict, occupancy, runtimeUnreadable: false, reserved: false };
    }
    if (reserve !== undefined) {
      await reserve({ occupancy, concurrency: { ...verdict.concurrency } });
    }
    return { decision: verdict, occupancy, runtimeUnreadable: false, reserved: true };
  });
  return inside;
}

/** The composed occupancy truth line used in refusal evidence. */
export const refusalEvidenceLine = (
  decision: AdmissionGateVerdict,
  occupancy: OccupancyEvidence | null,
  runtimeUnreadable: boolean,
): string => {
  const conc: ConcurrencyEvidence = decision.concurrency;
  return runtimeUnreadable
    ? `requested=${conc.requested ?? 'default'} effective=${conc.effective} occupied=unknown free=unknown (fail-closed: cap treated as full)`
    : `requested=${conc.requested ?? 'default'} effective=${conc.effective} occupied=${conc.occupied} free=${conc.free}`
      + (occupancy === null ? '' : ` stale=${occupancy.stale} unbacked=${occupancy.unbacked}`);
};
