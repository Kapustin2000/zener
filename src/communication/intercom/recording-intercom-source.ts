// harness/communication/recording-intercom-source.ts — THE MISSING CALLER for
// harness/communication/persistence.ts.
//
// COMMS-PERSIST diagnosis: the writer (recordIntercomMessage) and its tests
// already existed, but NO live path called it — the scheduler loop classified
// messages and the CLI read them from stdin, and both then dropped them on the
// floor. Nothing ever reached the Recorder shards, so the served corpus had no
// `message_kind` events and the Comms screen honestly reported an empty
// corpus. This module supplies the caller seam: a decorator over ANY
// `IntercomSource` (src/orchestration/schedule/ports.ts contract) that persists every
// message this side OBSERVES before handing it to the consumer.
//
// Rules honored (src/communication/README.md + self-logging contract):
//   - Records ONLY what THIS side observed. Delivery is never inferred: the
//     persisted `delivery_observation.observed` is true only when the caller
//     explicitly declares it observed a send receipt. A message being handed
//     to the local consumer is a local observation, not a peer delivery
//     receipt — recorded as such (observed: false unless declared).
//   - Exactly-once is NOT claimed (pi events carry no stable source id);
//     `source_event_id` stays null; no dedupe on any fabricated key.
//   - Redaction happens inside recordIntercomMessage BEFORE persistence, so a
//     secret in a message body never reaches JSONL, indexes, or errors.
//   - A malformed message persists as marker_mismatch (TASK-level failure),
//     NEVER as contact loss. A persistence error is thrown to the consumer —
//     a task-level signal — and never reinterpreted as the channel dying.
//   - NO heartbeat, lease, token, or liveness signal. `next()` is a pure
//     pass-through for control flow; silence on the channel is not contact
//     loss and this wrapper does not invent any signal saying otherwise.

import type { IntercomMessage, IntercomSource } from '#src/orchestration/schedule/ports.ts';
import {
  recordIntercomMessage,
  type IntercomDirection,
} from '../persistence.ts';
import type { Recorder } from '#src/orchestration/core/recorder.ts';

export interface RecordingIntercomSourceOptions {
  /** Direction as observed from THIS side of the channel. */
  direction: IntercomDirection;
  /** This side's session id, when known. */
  session_id?: string;
  /** Remote pane session id, when known. */
  peer_session_id?: string;
  /** Task scope fallback for messages that do not self-identify. */
  task_id?: string;
  /** Run scope, when known. */
  run_id?: string;
  /**
   * Declare an OBSERVED delivery/receipt. Left undefined (the default) means
   * this side observed the message but witnessed NO delivery receipt — the
   * record carries observed: false and never infers delivery.
   */
  observed_receipt?: { delivered: boolean; channel: string };
}

export function recordingIntercomSource(
  inner: IntercomSource,
  recorder: Recorder,
  opts: RecordingIntercomSourceOptions,
): IntercomSource {
  if (!inner || typeof inner.next !== 'function') {
    throw new TypeError('recordingIntercomSource: inner IntercomSource required');
  }
  return {
    async next(filter?: (m: IntercomMessage) => boolean): Promise<IntercomMessage | null> {
      const msg = await inner.next(filter);
      if (msg === null) return null;
      if (typeof msg.text !== 'string' || msg.text.length === 0) return msg;
      // Persist FIRST, then deliver. If persistence throws, the consumer sees
      // a task-level failure; we do NOT swallow it into silence and we do NOT
      // relabel it as contact loss.
      await recordIntercomMessage(recorder, {
        direction: opts.direction,
        text: msg.text,
        observed_at: new Date(msg.at).toISOString(),
        session_id: opts.session_id,
        peer_session_id: opts.peer_session_id,
        run_id: opts.run_id,
        task_id: msg.task_id ?? opts.task_id,
        ...(opts.observed_receipt !== undefined
          ? { observed_receipt: opts.observed_receipt }
          : {}),
      });
      return msg;
    },
  };
}
