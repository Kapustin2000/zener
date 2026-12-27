// src/orchestration/observe/follow-resolution.ts — Decision:
// production `observer start` must auto-follow the newest live orchestrator
// run instead of pinning one run id forever. Resolution runs every tick, from
// Store evidence only (no heuristics, no hardcoded names):
//
//   candidate run = an orchestrator run that has BOTH
//     (a) an ADMISSION-verified `run_start` event — the event the admission
//         path (src/gateway/admission/orchestrator-admission.ts) writes via
//         recorder.runStart({ role: 'orchestrator', admission: 'durable', ... })
//         before pane creation — and
//     (b) a `pane_lifecycle` event with transition=pane_assigned, role=orchestrator
//         for the same run (target-resolution.ts's existing evidence source)
//   AND is NOT terminal: no event whose event_type is in RUN_TERMINAL_KINDS
//     (src/runtime/census/pane-census.ts; see idle-redispatch.ts's
//     terminalRunKinds for the existing consumer of the same list).
//
// The newest candidate by admission `recorded_at` wins. No candidates =>
// followed run = none (the tick still runs run-independent work).
import { RUN_TERMINAL_KINDS } from '#src/runtime/census/pane-census.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';

export interface FollowCandidate {
  runId: string;
  admissionEventId: string;
  admissionRecordedAt: string;
  paneAssignedEventId: string;
}

function runIdOf(e: StoredEvent): string | null {
  const r = e.run_id ?? e.correlation?.run_id ?? null;
  return typeof r === 'string' && r.length > 0 ? r : null;
}

/** Earlier-wins per run for admission/pane_assigned lookups — the first (earliest) recorded evidence for a run is its stable identity even if later duplicate events exist. */
function earliestByRun(events: readonly StoredEvent[], predicate: (e: StoredEvent) => boolean): Map<string, StoredEvent> {
  const out = new Map<string, StoredEvent>();
  for (const e of events) {
    if (!predicate(e)) continue;
    const runId = runIdOf(e);
    if (runId === null) continue;
    const existing = out.get(runId);
    if (existing === undefined || e.recorded_at.localeCompare(existing.recorded_at) < 0) out.set(runId, e);
  }
  return out;
}

/**
 * Resolves the followed orchestrator run from a full Store events snapshot.
 * Pure and restart-safe: re-running over the same bytes always yields the
 * same answer, so a restarted Observer needs no separate ledger to recover
 * "which run was I following".
 */
export function resolveFollowedRuns(events: readonly StoredEvent[]): FollowCandidate[] {
  const terminalRuns = new Set<string>();
  for (const e of events) {
    if ((RUN_TERMINAL_KINDS as readonly string[]).includes(e.event_type)) {
      const runId = runIdOf(e);
      if (runId !== null) terminalRuns.add(runId);
    }
  }
  const admissions = earliestByRun(events, (e) => {
    if (e.event_type !== 'run_start') return false;
    const p = e.payload as Record<string, unknown> | null;
    return p?.role === 'orchestrator' && p?.admission === 'durable';
  });
  const paneAssignments = earliestByRun(events, (e) => {
    if (e.event_type !== 'pane_lifecycle') return false;
    const p = e.payload as Record<string, unknown> | null;
    return p?.transition === 'pane_assigned' && p?.role === 'orchestrator';
  });

  const candidates: FollowCandidate[] = [];
  for (const [runId, admission] of admissions) {
    if (terminalRuns.has(runId)) continue;
    const paneAssigned = paneAssignments.get(runId);
    if (paneAssigned === undefined) continue;
    candidates.push({ runId, admissionEventId: admission.event_id, admissionRecordedAt: admission.recorded_at, paneAssignedEventId: paneAssigned.event_id });
  }
  return candidates.sort((a, b) => a.admissionRecordedAt.localeCompare(b.admissionRecordedAt));
}

const NONE_RUN_MARKER = 'none';

export function currentFollowedRunIds(events: readonly StoredEvent[]): Set<string> {
  const active = new Set<string>();
  const changes = events.filter((e) => e.event_type === 'observation_recorded')
    .filter((e) => (e.payload as Record<string, unknown> | null)?.finding === 'follow_run_changed')
    .sort((a, b) => a.recorded_at.localeCompare(b.recorded_at));
  for (const e of changes) {
    try {
      const detail = JSON.parse(String((e.payload as Record<string, unknown>).detail)) as { from_run_id?: unknown; to_run_id?: unknown };
      if (typeof detail.to_run_id !== 'string') continue;
      if (typeof detail.from_run_id === 'string' && detail.from_run_id !== NONE_RUN_MARKER && detail.from_run_id !== detail.to_run_id) {
        active.delete(detail.from_run_id);
      }
      if (detail.to_run_id === NONE_RUN_MARKER) active.delete(runIdOf(e) ?? '');
      else active.add(detail.to_run_id);
    } catch { /* malformed marker is not follow evidence */ }
  }
  return active;
}
