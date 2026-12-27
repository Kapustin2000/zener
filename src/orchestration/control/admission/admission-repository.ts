// src/orchestration/control/admission/admission-repository.ts — THE dedicated admission contract.
//
// Implemented from the frozen inventory
// (§2 C1–C9,
// §3 port-side gap, §5 invariants) as task .
//
// ┌─ WHAT THIS IS ───────────────────────────────────────────────────────────
// │ The admission-specific Store contract the repository port lacks
// │ (inventory blocker B2): the census/verdict policy every launch path and
// │ the future dispatcher must share, expressed PURELY over committed Store
// │ bytes, plus the census-read / lock / atomic-reserve contract (C1/C7/C8)
// │ a backend must implement. No production caller is migrated (no Store-
// │ backend runtime rewiring); scheduler/loop.ts and app/admission.ts keep their own
// │ copies until the planned migration deletes one implementation.
// │ The duplication is DELIBERATE, DATED, and differentially guarded by
// │ admission-repository.test.ts — do not silently grow it further, and do
// │ not edit either copy without re-running the differential tests.
// └──────────────────────────────────────────────────────────────────────────
//
// ┌─ WHAT THIS MODULE MUST NEVER BECOME ────────────────────────────────────
// │ A writer. There is NO filesystem, NO network, NO process access here:
// │ Postgres remains the sole runtime Store authority and this module is pure
// │ over injected event lists (a source-token test enforces this). The lock
// │ and reserve capabilities are DECLARED as the port contract only; their
// │ live implementations stay with the runtime until cutover. Runtime pane
// │ liveness is NOT Store truth (inventory §3.5): it enters only as an
// │ injected, caller-validated `livePaneIds` set.
// └──────────────────────────────────────────────────────────────────────────
//
// Shape: every pure function here is synchronous. The port contract is async
// (the whole Store path becomes async; the
// RJSONL-ASYNC-PLAN B2 batch). The 5 s lock budget stays load-bearing
// (inventory §3.4): the lock is held across the awaited census read AND the
// reservation, so an await inside the critical section never opens it.

import type { StoredEvent } from '#src/store/guard/types.ts';
import type {
  ConcurrencyEvidence,
  OccupiedSlot,
  OccupancyCensus,
  OccupancyEvidence,
  ProviderBackpressure,
  OwnedPathConflict,
  AdmissionRefusalCode,
  MaxConcurrencyRefusalCode,
  MaxConcurrencyParse,
  MaxConcurrencyRefusal,
  EffectiveCapResolution,
  EffectiveCapRefusal,
  AdmissionGateInput,
  AdmissionGateVerdict,
  ReservationRoute,
  ReservationOccupancy,
  AdmissionReservationPayload,
  AdmissionReservationAppend,
  AdmissionLockOptions,
  AdmissionRepository,
} from './types.ts';

// ---------------------------------------------------------------------------
// Frozen policy constants (C6/C7). Owner decisions E9-T3 (2026-09-18) and
// US014-T42; identical to harness/scheduler/types.ts and scheduler/loop.ts —
// declared locally because the store layer must not import the scheduler.
// Differential tests pin the equality.
// ---------------------------------------------------------------------------

export const MAX_CONCURRENCY_DEFAULT = 10;
export const MAX_CONCURRENCY_MIN = 1;
export const MAX_CONCURRENCY_MAX = 18;
/** Hard host-wide ceiling shared by every orchestrator and leaf admission. */
export const GLOBAL_CEILING = MAX_CONCURRENCY_MAX;
/** Provider-lane cap (default 7, owner-amendable): single source in ./lane-cap.ts. */
export { MAX_PROVIDER_LANE_CONCURRENCY, CAPPED_PROVIDER_LANE } from './lane-cap.ts';
import { MAX_PROVIDER_LANE_CONCURRENCY, CAPPED_PROVIDER_LANE } from './lane-cap.ts';

/**
 * Backpressure window (C4): a provider-level child failure inside this window
 * puts the provider under backpressure. Bounded so a single stale failure
 * cannot block a provider forever.
 */
export const PROVIDER_BACKPRESSURE_WINDOW_MS = 600_000;

/**
 * US014-T48 structured cause vocabulary the launch telemetry writes into
 * `child_failed` payloads (pane-output-source.ts owns the source list; the
 * value set is mirrored here for the same layering reason as above). These
 * are provider-LEVEL causes: proof the ROUTE was dead. `early_exit` and every
 * other cause are task-level and NEVER trigger backpressure.
 */
export const PROVIDER_FAILURE_CAUSES = [
  'provider_rate_limited',
  'provider_auth_unavailable',
] as const;

const DECIMAL_INTEGER_RE = /^[+-]?\d+$/;

/**
 * Parse an explicit `max_concurrency` input. Absent (undefined) resolves to
 * the policy default 10. EVERYTHING else must
 * be a decimal integer in 1..18 or the input is refused with a named code —
 * fail-closed, never clamped (clamping hides operator error).
 */
export function parseMaxConcurrency(raw: string | number | undefined):
  MaxConcurrencyParse | MaxConcurrencyRefusal {
  if (raw === undefined) {
    return { ok: true, value: MAX_CONCURRENCY_DEFAULT, defaulted: true };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return {
        ok: false, code: 'ERR_MAX_CONCURRENCY_EMPTY',
        detail: 'value is empty; omit the flag for the default or supply an integer 1..18',
      };
    }
    if (!DECIMAL_INTEGER_RE.test(trimmed)) {
      return {
        ok: false, code: 'ERR_MAX_CONCURRENCY_NOT_NUMBER',
        detail: `value ${JSON.stringify(raw)} is not a decimal integer`,
      };
    }
    const n = Number(trimmed);
    if (n < MAX_CONCURRENCY_MIN || n > MAX_CONCURRENCY_MAX) {
      return {
        ok: false, code: 'ERR_MAX_CONCURRENCY_RANGE',
        detail: `value ${trimmed} is outside the allowed range ${MAX_CONCURRENCY_MIN}..${MAX_CONCURRENCY_MAX}`,
      };
    }
    return { ok: true, value: n, defaulted: false };
  }
  if (!Number.isInteger(raw)) {
    return {
      ok: false, code: 'ERR_MAX_CONCURRENCY_NOT_NUMBER',
      detail: `value ${String(raw)} is not an integer`,
    };
  }
  if (raw < MAX_CONCURRENCY_MIN || raw > MAX_CONCURRENCY_MAX) {
    return {
      ok: false, code: 'ERR_MAX_CONCURRENCY_RANGE',
      detail: `value ${String(raw)} is outside the allowed range ${MAX_CONCURRENCY_MIN}..${MAX_CONCURRENCY_MAX}`,
    };
  }
  return { ok: true, value: raw, defaulted: false };
}

/**
 * Resolve the effective cap for a scheduler run. Explicit `maxConcurrency`
 * wins; the legacy `maxSafeConcurrency` option is honoured under the same
 * range contract (marked source 'legacy', requested stays null); with neither
 * supplied the policy default 10 applies.
 */
export function resolveEffectiveCap(input: {
  maxConcurrency?: number;
  maxSafeConcurrency?: number;
}): EffectiveCapResolution | EffectiveCapRefusal {
  if (input.maxConcurrency !== undefined) {
    const parsed = parseMaxConcurrency(input.maxConcurrency);
    if ('code' in parsed) return { ok: false, code: parsed.code, detail: parsed.detail };
    return { ok: true, requested: parsed.value, effective: parsed.value, source: 'explicit' };
  }
  if (input.maxSafeConcurrency !== undefined) {
    const parsed = parseMaxConcurrency(input.maxSafeConcurrency);
    if ('code' in parsed) return { ok: false, code: parsed.code, detail: parsed.detail };
    return { ok: true, requested: null, effective: parsed.value, source: 'legacy' };
  }
  return { ok: true, requested: null, effective: MAX_CONCURRENCY_DEFAULT, source: 'default' };
}

// ---------------------------------------------------------------------------
// C2 — the occupancy census: slot state machine over committed Store bytes.
// ---------------------------------------------------------------------------

function plainRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * Census of OCCUPIED launch slots, rebuilt from Store bytes alone — the same
 * bytes every separately spawned process reads, so both launch paths count
 * the same slots. A slot OPENS at the first child_admitted/child_started (or
 * pane claim) and FREES at child_completed/child_failed/child_killed, a
 * pane_reclaimed, or an explicit occupancy_claim_released. Failed launches
 * that never created anything open nothing. The orchestrator's own
 * supervising pane (role 'orchestrator') is NOT a leaf slot.
 *
 * With `livePaneIds` the open claims are three-way classified (C3): count =
 * backed + unbacked — a STALE claim never occupies, an UNBACKED claim ALWAYS
 * occupies (fail-closed, D-MVP-008). Without it the raw open set is returned
 * verbatim (the caller decides whether to reconcile; both live admission
 * paths fail closed when they cannot read the runtime).
 */
/**
 * Owned-paths derivation for a slot (ruling 1A). Byte-identical copy of
 * census.ts's `ownedPathsFrom` — the store layer must not import the
 * scheduler; differential tests pin the equality.
 */
export function ownedPathsFrom(record: Record<string, unknown> | null, payload: Record<string, unknown>): string[] {
  const fromArray = (v: unknown): string[] | null =>
    Array.isArray(v) && v.every((p) => typeof p === 'string') ? v as string[] : null;
  const recordOwned = record !== null ? fromArray(record['owned_paths']) : null;
  if (recordOwned !== null) return recordOwned;
  const payloadOwned = fromArray(payload['owned_paths']);
  if (payloadOwned !== null) return payloadOwned;
  const legacyRecord = record !== null && typeof record['brief_path'] === 'string' && record['brief_path'].length > 0
    ? [record['brief_path'] as string] : null;
  if (legacyRecord !== null) return legacyRecord;
  const legacyPayload = typeof payload['brief_path'] === 'string' && (payload['brief_path'] as string).length > 0
    ? [payload['brief_path'] as string] : null;
  return legacyPayload ?? [];
}

export function occupiedLaunchSlots(
  events: readonly StoredEvent[],
  opts?: { excludeTaskIds?: readonly string[]; livePaneIds?: ReadonlySet<string> },
): OccupancyCensus {
  interface Slot extends OccupiedSlot { open: boolean; key: string }
  const slots = new Map<string, Slot>();
  const byRun = new Map<string, string>();
  const byTask = new Map<string, string>();
  const byTab = new Map<string, string>();
  const byPane = new Map<string, string>();

  const openSlot = (keys: Array<string | null | undefined>): Slot => {
    // Alias resolution: a task, its run, its tab, and its pane are ONE slot.
    // Any identifier that already maps to a slot must reuse that slot —
    // otherwise the pane claim and the child admission would be counted as
    // two slots and, worse, re-aliasing the maps on merge would orphan the
    // pane claim so a pane_reclaimed could never free it (the exact bug this
    // census shipped with, caught by the T42 cross-path tests).
    for (const k of keys) {
      if (k === null || k === undefined) continue;
      const via = byTask.get(k) ?? byRun.get(k) ?? byTab.get(k) ?? byPane.get(k);
      if (via !== undefined) return slots.get(via)!;
    }
    const fallback = keys.find((k) => k !== null && k !== undefined) ?? 'unknown';
    let slot = slots.get(fallback);
    if (slot === undefined) {
      slot = {
        key: fallback,
        task_id: null, run_id: null, tab_id: null, pane_id: null,
        role: null, owned_paths: [], evidence_event_ids: [], open: true,
      };
      slots.set(fallback, slot);
    }
    return slot;
  };
  const closeKey = (key: string | undefined): void => {
    if (key === undefined) return;
    const slot = slots.get(key);
    if (slot) slot.open = false;
  };

  for (const event of events) {
    const payload = plainRecord(event.payload) ?? {};
    const correlation = plainRecord(event.correlation);
    const taskId = typeof event.task_id === 'string'
      ? event.task_id
      : typeof correlation?.['task_id'] === 'string' ? correlation['task_id'] as string : null;
    const runId = typeof event.run_id === 'string'
      ? event.run_id
      : typeof correlation?.['run_id'] === 'string' ? correlation['run_id'] as string : null;

    if (event.event_type === 'child_admitted' || event.event_type === 'child_started') {
      if (taskId === null && runId === null) continue;
      const slot = openSlot([runId, taskId]);
      // A fresh admission re-opens the task's slot (a retry after a terminal
      // attempt is a NEW occupancy; the terminal freed the old one).
      slot.open = true;
      if (taskId !== null) {
        slot.task_id = taskId;
        byTask.set(taskId, slot.key);
      }
      if (runId !== null) {
        slot.run_id = runId;
        byRun.set(runId, slot.key);
      }
      // The record snapshot carries the pane binding (and ownership input).
      const record = plainRecord(payload['record']);
      if (record !== null) {
        if (typeof record['tab_id'] === 'string') {
          slot.tab_id = record['tab_id'] as string;
          byTab.set(slot.tab_id, slot.key);
        }
        if (typeof record['pane_id'] === 'string') {
          slot.pane_id = record['pane_id'] as string;
          byPane.set(slot.pane_id, slot.key);
        }
      }
      const derivedOwnedPaths = ownedPathsFrom(record, payload);
      if (derivedOwnedPaths.length > 0) slot.owned_paths = derivedOwnedPaths;
      slot.evidence_event_ids.push(event.event_id);
      continue;
    }

    if (event.event_type === 'pane_lifecycle') {
      const transition = payload['transition'];
      const tabId = typeof payload['tab_id'] === 'string' ? payload['tab_id'] as string : null;
      const paneId = typeof payload['pane_id'] === 'string' ? payload['pane_id'] as string : null;
      if (transition === 'pane_reclaimed') {
        closeKey((tabId !== null ? byTab.get(tabId) : undefined) ?? (paneId !== null ? byPane.get(paneId) : undefined));
        continue;
      }
      if (transition === 'tab_created' || transition === 'pane_assigned') {
        const slot = openSlot([taskId, runId, paneId, tabId]);
        if (taskId !== null) {
          slot.task_id = taskId;
          byTask.set(taskId, slot.key);
        }
        if (runId !== null) {
          slot.run_id = runId;
          byRun.set(runId, slot.key);
        }
        if (tabId !== null) {
          slot.tab_id = tabId;
          byTab.set(tabId, slot.key);
        }
        if (paneId !== null) {
          slot.pane_id = paneId;
          byPane.set(paneId, slot.key);
        }
        if (typeof payload['role'] === 'string') slot.role = payload['role'] as string;
        slot.evidence_event_ids.push(event.event_id);
      }
      // pane_close_refused: the claim stays open — the pane was NOT released.
      continue;
    }

    if (event.event_type === 'child_completed' || event.event_type === 'child_failed'
      || event.event_type === 'child_killed') {
      // Free by run first (a retried task_id gets a NEW run), fall back to task.
      const byRunKey = runId !== null ? byRun.get(runId) : undefined;
      closeKey(byRunKey ?? (taskId !== null ? byTask.get(taskId) : undefined));
      continue;
    }

    if (event.event_type === 'integrity_condition'
      && payload['condition'] === 'occupancy_claim_released') {
      // US014-T46 recorded recovery path: an explicit, operator-invoked
      // retirement of ONE claim whose pane the runtime cannot back. The
      // release is itself permanent Store evidence (never a silent drop), and
      // it retires the claim in EVERY future census. A fresh child_admitted
      // for the same run id re-opens a slot: new evidence, new occupancy.
      const relRun = typeof payload['run_id'] === 'string' ? payload['run_id'] as string : null;
      const relTask = typeof payload['task_id'] === 'string' ? payload['task_id'] as string : null;
      const relPane = typeof payload['pane_id'] === 'string' ? payload['pane_id'] as string : null;
      closeKey((relRun !== null ? byRun.get(relRun) : undefined)
        ?? (relTask !== null ? byTask.get(relTask) : undefined)
        ?? (relPane !== null ? byPane.get(relPane) : undefined));
      continue;
    }
    // run_end claims no slot of its own: every scheduler child carries its own
    // terminal child_* event, which is what frees its slot.
  }

  const excluded = new Set(opts?.excludeTaskIds ?? []);
  const open = [...slots.values()].filter((slot) =>
    slot.open
    && slot.role !== 'orchestrator'
    && (slot.task_id === null || !excluded.has(slot.task_id)));
  // US014-T46 (D-MVP-008). Without live reconciliation this count was every
  // non-terminal record ever written: 218 "occupied" slots against 6 live
  // panes deadlocked admission so completely that the fix itself could not be
  // dispatched. A record whose pane the runtime does not have is stale, NOT
  // occupying. `livePaneIds === undefined` means the caller did NOT reconcile,
  // so the pre-hotfix meaning is preserved verbatim for every existing caller.
  // It is NOT an implicit "assume nothing is live": the caller decides, and
  // both admission paths fail closed when they cannot read the runtime.
  const live = opts?.livePaneIds;
  if (live === undefined) {
    return {
      slots: open, count: open.length,
      backed: [], stale: [], unbacked: [],
      stale_count: 0, unbacked_count: 0,
    };
  }
  const backed: OccupiedSlot[] = [];
  const stale: OccupiedSlot[] = [];
  const unbacked: OccupiedSlot[] = [];
  for (const slot of open) {
    // A claim with no pane id cannot be confirmed against the runtime. It is
    // counted as OCCUPIED (fail-closed): an unidentifiable claim must never be
    // the reason a cap is exceeded. It is surfaced separately (unbacked) so
    // the operator can retire it through the recorded recovery path.
    if (slot.pane_id === null) unbacked.push(slot);
    else if (live.has(slot.pane_id)) backed.push(slot);
    else stale.push(slot);
  }
  const occupied = [...backed, ...unbacked];
  return {
    slots: occupied, count: occupied.length,
    backed, stale, unbacked,
    stale_count: stale.length, unbacked_count: unbacked.length,
  };
}

/** Plain-data view over the census for the reservation/seam payloads (camelCase DTO). */
export function occupancyEvidenceOf(census: OccupancyCensus, liveRuntimePanes: number): OccupancyEvidence {
  return {
    backed: census.count - census.unbacked_count,
    stale: census.stale_count,
    unbacked: census.unbacked_count,
    liveRuntimePanes,
  };
}

// ---------------------------------------------------------------------------
// C4 — provider backpressure guard (US014-T42 item 5, structured T48 first).
// ---------------------------------------------------------------------------

const boundedOneLine = (raw: string, max: number): string => {
  const oneLine = raw.replace(/[\r\n]+/g, ' ').trim();
  return oneLine.length <= max ? oneLine : oneLine.slice(0, max);
};

const PROVIDER_LEVEL_FAILURE_CAUSES: ReadonlySet<string> = new Set<string>(PROVIDER_FAILURE_CAUSES);

// Provider-LEVEL failure vocabulary for LEGACY events (no structured cause):
// what a child reported when the ROUTE was dead. Task-level failures (a bad
// patch, a refused edit) must NOT trigger backpressure.
const PROVIDER_FAILURE_PATTERN =
  /(?:auth|authentication)\s+unavailab|unauthori[sz]ed|insufficient\s+credits|\b401\b|quota\s+(?:exhausted|exceeded)|rate\s+limit/i;

/**
 * Provider-capacity / backpressure guard: when a recent child on THIS
 * provider died with a provider-level cause, refuse admission instead of
 * creating another pane doomed to die the same way. Evidence comes from Store
 * bytes alone; the window is bounded. PRIMARY evidence is the structured
 * `child_failed` payload (`cause` in PROVIDER_FAILURE_CAUSES with
 * `provider_code` and `stage`); the legacy text pattern honours only pre-T48
 * events that carry no cause field at all. Scoped to the failed provider;
 * task-level causes never trigger. Returns bounded detail +
 * `evidence_event_ids`.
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

// ---------------------------------------------------------------------------
// C6 — the verdict function (pure). THE shared admission gate.
// ---------------------------------------------------------------------------

/**
 * THE shared admission verdict. Gate precedence mirrors the planner's own
 * (path conflict, then provider capacity, then cap): the same violation is
 * classified with the same named code on both launch paths — and must be
 * REUSED, not re-expressed, by any future dispatcher (inventory §4).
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
  if (input.occupied >= input.effective) {
    return {
      admitted: false, code: 'CONSERVATIVE_DEFAULT', concurrency,
      detail: `cap reached: effective max_concurrency=${input.effective} occupied=${input.occupied} free=0`,
    };
  }
  return { admitted: true, concurrency };
}

/**
 * E9-T3 provider-lane admission: at most MAX_PROVIDER_LANE_CONCURRENCY (7)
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
}): { admitted: true } | { admitted: false; code: AdmissionRefusalCode; detail: string; concurrency: ConcurrencyEvidence } {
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



// ---------------------------------------------------------------------------
// C1 / C7 / C8 — the port contract of record (inventory §3, blocker B2).
//
// DECLARED, NOT IMPLEMENTED: no writer, lock file, or backend lives in
// the store's pure contract. The live implementations remain owned by the
// runtime (scheduler/loop.ts withAdmissionLock, the recorder's single-writer
// append) until the planned migration. The Postgres backend
// implements the same three capabilities with the census read + the
// reservation inside ONE transactional boundary — never two independent
// writers (inventory §3.3; s19-postgres-schema-design §3).
// ---------------------------------------------------------------------------
