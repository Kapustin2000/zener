// src/orchestration/observe/observation-event.ts — writes `observation_recorded`
// Store events. One event per finding/poke/notify (PART 2 step 3): reason
// code, message ids, attempt, channel, evidence refs, no secrets. Validated
// by the closed allow-list in src/store/guard/schema.ts, the same way
// entity_state_changed was added.
import { openSessionWriter } from '#src/store/session-writer.ts';
import type { Redactable } from '#src/store/guard/redaction.ts';

export type { ObservationRecordedPayload } from './types.ts';
import type { ObservationRecordedPayload } from './types.ts';

const SESSION = 'observer';

export async function recordObservation(payload: ObservationRecordedPayload, now?: () => Date): Promise<void> {
  const writer = await openSessionWriter(SESSION);
  try {
    await writer.append({
      event_type: 'observation_recorded',
      agent_id: 'observer',
      host_id: 'localhost',
      run_id: payload.run_id,
      correlation: { run_id: payload.run_id },
      payload: payload as unknown as Redactable,
      delivery: { capability: 'unknown', exactly_once: false, source_event_id: null },
      recorded_at: (now ?? (() => new Date()))().toISOString(),
    });
  } finally {
    await writer.close();
  }
}
