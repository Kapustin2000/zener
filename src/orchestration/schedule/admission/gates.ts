// src/orchestration/schedule/admission/gates.ts — the admission gates
// (US014-T42 items 5/6, the shared verdict, and E9-T3 provider-lane cap).
// Split out of loop.ts (scheduler/ reorg C1). Depends on census.ts for the
// occupancy census; no cycle back to loop.ts.

import type { StoredEvent } from '#src/store/guard/types.ts';
// US014-T48: the structured provider-failure cause vocabulary (single source
// of truth shared with the launch telemetry in pane-output-source.ts).
import { PROVIDER_FAILURE_CAUSES } from '#src/communication/intercom/pane-output-source.ts';
import type { ReasonCode, ConcurrencyEvidence } from '../types.ts';
// C1 types-split: the gate input/verdict/backpressure/conflict types moved to
// ../types.ts (shim below; inventory there).
import type {
  ProviderBackpressure, OwnedPathConflict, AdmissionGateInput, AdmissionGateVerdict,
} from '../types.ts';
export type { ProviderBackpressure, OwnedPathConflict, AdmissionGateInput, AdmissionGateVerdict } from '../types.ts';
import { boundedOneLine } from '../text.ts';
import {
  MAX_PROVIDER_LANE_CONCURRENCY, CAPPED_PROVIDER_LANE,
} from '../types.ts';
import { occupiedLaunchSlots, plainRecord } from './census.ts';
import { pathsOverlap } from '../planning/path-overlap.ts';

// --- US014-T42: admission control (shared by BOTH launch paths) ------------
//
// The concurrency cap used to exist only inside the scheduler loop, while
// `spawn --launch-only` never entered that loop: the observed "4 concurrent"
// was operator discipline, not enforcement (MVP-GATE D-MVP-003 `:108`). The
// functions below are THE one admission gate; run.ts's launch-only path calls
// the same exported functions the loop calls, so a cap cannot exist on one
// path and not the other.
//
// Honesty constraints:
//   - Invalid input is REFUSED fail-closed with a named code. Never clamped:
//     clamping hides operator error (0 must not become 1; 16 must not become
//     15; "four" must not become 4).
//   - Occupancy is derived from Store bytes alone (child admissions + pane
//     claims, freed by terminal events or pane reclaims), so separately
//     spawned processes see one shared slot count.
//   - Provider capacity / backpressure is evidence-based: recent child
//     failures naming provider-level causes (auth unavailable, quota,
//     credits, rate limits) put that provider under backpressure, so the
//     harness refuses to create another pane that would die the same way
//     (the observed T40/T41 shape: pane created, marked started, no agent
//     ever ran).

/**
 * Backpressure window: a provider-level child failure inside this window
 * puts the provider under backpressure (admission refused/deferred). Bounded
 * so a single stale failure cannot block a provider forever, and recent
 * enough that repeated deaths are honoured.
 */
export const PROVIDER_BACKPRESSURE_WINDOW_MS = 600_000;

// US014-T48: the STRUCTURED cause vocabulary the launch telemetry writes into
// `child_failed` payloads (pane-output-source.ts classifies the pane bytes;
// run.ts persists the named cause). These events REACH the Store by
// construction — the exact thing the incident proofs showed was missing: the
// 429 burst (:140/:142) existed ONLY in the orchestrator's own integrity
// event, so the T42 text matcher was structurally blind to the most common
// real failure. The guard now reads the structured cause FIRST and keeps the
// legacy text pattern ONLY for pre-T48 events that carry no cause field.
const PROVIDER_LEVEL_FAILURE_CAUSES: ReadonlySet<string> = new Set<string>(PROVIDER_FAILURE_CAUSES);

// Provider-LEVEL failure vocabulary for LEGACY events (no structured cause):
// what a child reported when the ROUTE was dead. Task-level failures (a bad
// patch, a refused edit) must NOT trigger backpressure.
const PROVIDER_FAILURE_PATTERN =
  /(?:auth|authentication)\s+unavailab|unauthori[sz]ed|insufficient\s+credits|\b401\b|quota\s+(?:exhausted|exceeded)|rate\s+limit/i;

// (ProviderBackpressure moved to ../types.ts — C1 types-split, shim above.)

/**
 * Provider-capacity / backpressure guard (US014-T42 item 5): when a recent
 * child on THIS provider died with a provider-level cause, refuse admission
 * instead of creating another pane doomed to die with `auth unavailable`.
 * Evidence comes from Store bytes alone; the window is bounded.
 *
 * US014-T48: the PRIMARY evidence is the structured `child_failed` payload
 * written by the launch telemetry — `cause: provider_rate_limited |
 * provider_auth_unavailable` with `provider_code` (e.g. `1302`) and the
 * `stage` of death. A generic `early_exit` cause (or any structured event
 * without a provider-level cause) NEVER triggers backpressure, so quoted
 * failure prose inside a detail line cannot misclassify a task-level death.
 * The legacy text pattern still honours pre-T48 events that carry no cause
 * field at all.
 */
export function providerBackpressureFromEvents(
  events: readonly StoredEvent[],
  provider: string,
  nowMs: number,
  opts?: { windowMs?: number },
): ProviderBackpressure | null {
  const windowMs = opts?.windowMs ?? PROVIDER_BACKPRESSURE_WINDOW_MS;
  const evidence: string[] = [];
  let newestAt = Number.NEGATIVE_INFINITY;
  let newestDetail = '';
  for (const event of events) {
    if (event.event_type !== 'child_failed') continue;
    const payload = plainRecord(event.payload) ?? {};
    const record = plainRecord(payload['record']);
    const eventProvider = record !== null && typeof record['provider'] === 'string'
      ? record['provider'] as string
      : typeof payload['provider'] === 'string' ? payload['provider'] as string : null;
    if (eventProvider !== provider) continue; // scope backpressure to the failed provider
    const cause = typeof payload['cause'] === 'string' ? payload['cause'] as string : null;
    const providerCode = typeof payload['provider_code'] === 'string' ? payload['provider_code'] as string : null;
    const providerLevel = cause !== null
      ? PROVIDER_LEVEL_FAILURE_CAUSES.has(cause)
      : PROVIDER_FAILURE_PATTERN.test(`${String(payload['detail'] ?? '')} ${String(payload['reason'] ?? '')}`);
    if (!providerLevel) continue;
    const recordedAt = Date.parse(typeof event.recorded_at === 'string' ? event.recorded_at : '');
    if (!Number.isFinite(recordedAt)) continue;
    if (nowMs - recordedAt > windowMs) continue;
    evidence.push(event.event_id);
    if (recordedAt > newestAt) {
      newestAt = recordedAt;
      newestDetail = cause === null
        ? String(payload['detail'] ?? '')
        : boundedOneLine(`${cause}${providerCode === null ? '' : ` (code ${providerCode})`}: ${String(payload['detail'] ?? '')}`, 384);
    }
  }
  if (evidence.length === 0) return null;
  return {
    provider,
    detail: boundedOneLine(
      `recent provider-level child failure within ${Math.round(windowMs / 1000)}s: ${newestDetail}`,
      512),
    newest_at: new Date(newestAt).toISOString(),
    evidence_event_ids: evidence.slice(-8),
  };
}

// (AdmissionGateInput moved to ../types.ts — C1 types-split, shim above.)

/**
 * The cap inequality itself, named so both callers of the arithmetic (this
 * module's `evaluateAdmission` and, via re-export, policy.ts) reference one
 * definition.
 */
export function checkCap(occupied: number, effective: number): boolean {
  return occupied >= effective;
}

// (AdmissionGateVerdict moved to ../types.ts — C1 types-split, shim above.)

/**
 * THE shared admission verdict. Gate precedence mirrors the planner's own
 * (path conflict, then provider capacity, then cap): the same violation is
 * classified with the same named ReasonCode on both launch paths.
 */
export function evaluateAdmission(input: AdmissionGateInput): AdmissionGateVerdict {
  const concurrency: ConcurrencyEvidence = {
    requested: input.requested,
    effective: input.effective,
    occupied: input.occupied,
    free: Math.max(0, input.effective - input.occupied),
    source: input.source,
  };
  if (input.powerBlock !== undefined && input.powerBlock !== null) {
    return {
      admitted: false, code: 'POWER_GUARD_ON_BATTERY_LOW', concurrency,
      detail: boundedOneLine(`POWER_GUARD_ON_BATTERY_LOW: ${input.powerBlock.detail}`, 512),
    };
  }
  if (input.pathHolders !== undefined && input.pathHolders !== null && input.pathHolders.length > 0) {
    return {
      admitted: false, code: 'PATH_CONFLICT', concurrency,
      detail: boundedOneLine(
        `owned_paths overlap occupied task(s): ${
          input.pathHolders.map((h) => `${h.task_id ?? 'unknown'} (${h.path})`).join(', ')}`, 512),
    };
  }
  if (input.providerBlock !== undefined && input.providerBlock !== null) {
    return {
      admitted: false, code: 'PROVIDER_CAPACITY', concurrency,
      detail: boundedOneLine(
        `provider ${input.providerBlock.provider} under backpressure: ${input.providerBlock.detail}`, 512),
    };
  }
  if (input.probeBlocked === true) {
    return {
      admitted: false, code: 'PROBE_UNAVAILABLE', concurrency,
      detail: 'provider marked unavailable by the latest probe record (no_credit/unavailable); skipped without re-checking',
    };
  }
  if (checkCap(input.occupied, input.effective)) {
    return {
      admitted: false, code: 'CONSERVATIVE_DEFAULT', concurrency,
      detail: `cap reached: effective max_concurrency=${input.effective} occupied=${input.occupied} free=0`,
    };
  }
  return { admitted: true, concurrency };
}

/**
 * E9-T3 (owner decision 2026-09-18; code amended same day after orchestrator
 * review): provider-lane admission. At most MAX_PROVIDER_LANE_CONCURRENCY (7)
 * concurrent slots may run on the zai-coding-cn (GLM) lane, even when the
 * global effective cap is higher. This is OUR OWN policy cap, not provider
 * push-back, so it emits the distinct LANE_CAP_REACHED code — never
 * PROVIDER_CAPACITY (which is reserved for real route-quota/backpressure
 * signals, classified ONLY by the planner per SCHEDULER-CONTRACT RULING 2).
 * Not a new event kind — the same decision records as any other refusal.
 */
export function evaluateProviderLaneAdmission(input: {
  provider: string;
  /** Concurrent slots currently occupied on this provider's lane. */
  laneOccupied: number;
  concurrency: ConcurrencyEvidence;
  /** Owner-amended per-run provider-lane cap (OrchestratorClaim.providerLaneCap); default 7. */
  laneCap?: number;
}): { admitted: true } | { admitted: false; code: ReasonCode; detail: string; concurrency: ConcurrencyEvidence } {
  if (input.provider !== CAPPED_PROVIDER_LANE) return { admitted: true };
  const laneCap = input.laneCap ?? MAX_PROVIDER_LANE_CONCURRENCY;
  if (input.laneOccupied >= laneCap) {
    return {
      admitted: false, code: 'LANE_CAP_REACHED', concurrency: input.concurrency,
      detail: boundedOneLine(
        `provider lane cap reached: ${input.provider} lane occupied=${input.laneOccupied} ` +
        `lane_cap=${laneCap} (global cap not reached)`, 512),
    };
  }
  return { admitted: true };
}
