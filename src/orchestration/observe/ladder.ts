// src/orchestration/observe/ladder.ts — pure poke-ladder state derivation.
//
// All state is re-derived from `observation_recorded` events already in the
// Store on every tick: a restarted Observer replays this fold and loses
// nothing (ADR invariant). No in-memory-only ladder state exists anywhere.
import type { ObservationRecordedPayload } from './observation-event.ts';
import type { PokeLadderState } from './types.ts';

/** Folds this run's `observation_recorded` history into per-message ladder state. */
export function deriveLadderState(
  events: readonly { event_type: string; recorded_at: string; payload: unknown }[],
  runId: string,
): Map<string, PokeLadderState> {
  const rows = events
    .filter((e) => e.event_type === 'observation_recorded')
    .map((e) => ({ recorded_at: e.recorded_at, payload: e.payload as ObservationRecordedPayload }))
    // MAILBOX_UNACKED and ORCHESTRATOR_SILENT both use the same durable
    // attempt/backoff/escalation ladder. DELIVERY_DEAD_LETTER is its terminal
    // finding; ORCHESTRATOR_SILENT notify_operator is terminal as well.
    .filter((e) => e.payload?.run_id === runId && (e.payload?.reason === 'MAILBOX_UNACKED' || e.payload?.reason === 'ORCHESTRATOR_SILENT' || e.payload?.reason === 'DELIVERY_DEAD_LETTER'))
    .sort((a, b) => a.recorded_at.localeCompare(b.recorded_at));
  const state = new Map<string, PokeLadderState>();
  for (const row of rows) {
    for (const messageId of row.payload.message_ids) {
      const current = state.get(messageId) ?? { messageId, attempts: 0, lastPokeAt: null, notified: false, firstSeenObserved: false, resolved: false };
      if (row.payload.finding === 'poke') {
        current.attempts += 1;
        current.lastPokeAt = Date.parse(row.recorded_at);
      } else if (row.payload.finding === 'notify_operator') {
        current.notified = true;
      } else if (row.payload.finding === 'observation') {
        current.firstSeenObserved = true;
      } else if (row.payload.finding === 'resolved') {
        current.resolved = true;
      }
      state.set(messageId, current);
    }
  }
  return state;
}

/** Backoff: poke again after `intervalMs * 2^attempt` since the last poke. attempt=0 (never poked) is always due. */
export function isPokeDue(ladder: PokeLadderState | undefined, nowMs: number, intervalMs: number): boolean {
  if (ladder === undefined || ladder.lastPokeAt === null) return true;
  const backoffMs = intervalMs * 2 ** ladder.attempts;
  return nowMs - ladder.lastPokeAt >= backoffMs;
}

/** True once a message has reached K unacked pokes and has not yet been notified. */
export function shouldNotify(ladder: PokeLadderState | undefined, pokesBeforeNotify: number): boolean {
  return ladder !== undefined && ladder.attempts >= pokesBeforeNotify && !ladder.notified;
}
