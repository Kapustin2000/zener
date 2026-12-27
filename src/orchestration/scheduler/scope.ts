import type { RawStoreEvent } from '#src/gateway/maintenance/types.ts';

export const STANDING_SCOPE_DECISION_ID = 'scheduler-standing-scope-20261003';
export const STANDING_SCOPE = Object.freeze({
  max_parallel: 4,
  providers: ['openai-codex', 'zai-coding-cn'] as const,
  models: ['gpt-6-luna', 'glm-5.3-flash'] as const,
  start_hour: 9,
  end_hour: 23,
  forbidden_anthropic_slots: [1, 2] as const,
  claude_review_slot: 3,
});

/** Scope is active only if the recorded owner policy exists and no later revocation exists. */
export function hasStandingScope(events: readonly RawStoreEvent[]): boolean {
  let granted = false;
  for (const event of events) {
    const payload = event.payload;
    if (event.event_type !== 'decision_recorded' || payload.decision_type !== 'policy') continue;
    if (payload.decision_id === STANDING_SCOPE_DECISION_ID) granted = true;
    if (payload.decision_id === 'scheduler-standing-scope-revoked') granted = false;
  }
  return granted;
}
