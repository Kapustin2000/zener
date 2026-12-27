// harness/communication/persistence.ts — record parsed intercom traffic as
// Store events through the existing Recorder.
//
// Rules honored here (src/communication/README.md + IP1 brief):
//   - Reuses existing event kinds ONLY: child_admitted / child_started /
//     child_completed / child_failed / marker_mismatch. No new kinds.
//   - A malformed or unparseable message is a TASK-level failure
//     (marker_mismatch), NEVER contact loss. This is asserted explicitly.
//   - Never fabricates a message; never infers delivery that was not observed.
//     Exactly-once is NOT claimed (Pi has no stable source event id). Delivery
//     capability/uncertainty is recorded, never asserted delivery.
//   - parseAdmission/parseProgress/parseCompletion/classifyMessage are used
//     READ-ONLY from intercom.ts. Redaction/validation happen in the Recorder
//     and shard writer; nothing here bypasses them.

import {
  classifyMessage,
  parseAdmission,
  type Admission,
} from './intercom/intercom.ts';
import { redactFreeText } from './freetext-redaction.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';
import type { Recorder } from '../orchestration/core/recorder.ts';

// C1 shims (types-split P1): IntercomDirection and RecordIntercomInput moved
// to ./types.ts (both are imported by another file:
// intercom/recording-intercom-source.ts, persistence.test.ts); these type-only
// re-exports keep every importer of persistence.ts unchanged (SHIM INVENTORY
// in ./types.ts).
export type { IntercomDirection, RecordIntercomInput } from './types.ts';
import type { IntercomDirection, RecordIntercomInput } from './types.ts';

export type IntercomMessageKind =

  | 'admission'
  | 'progress'
  | 'completion'
  | 'blocker'
  | 'task_failure'; // malformed/unparseable — TASK-level, never contact loss

// Recognizes the blocker wire format: `<TASK_ID> BLOCKED: ...`
export function parseBlocker(text: string): { task_id: string; note: string } | null {
  if (typeof text !== 'string') return null;
  const m = text.match(/^\s*([A-Z0-9][A-Z0-9_-]*)\s+BLOCKED:\s?([\s\S]*)$/);
  if (!m) return null;
  if (m[1] === undefined || m[2] === undefined) return null;
  return { task_id: m[1], note: m[2].trim() };
}

export interface RecordedIntercomMessage {
  event: StoredEvent;
  kind: IntercomMessageKind;
  task_id: string | null;
  parsed: unknown; // Admission | Progress | Completion | blocker | null for task_failure
}

function kindFor(input: {
  admission?: Admission;
  progress: boolean;
  completion: boolean;
  blocker: boolean;
  failure: boolean;
}): { kind: IntercomMessageKind; event_type: 'child_admitted' | 'child_started' | 'child_completed' | 'child_failed' | 'marker_mismatch' } {
  if (input.failure) return { kind: 'task_failure', event_type: 'marker_mismatch' };
  if (input.admission) return { kind: 'admission', event_type: 'child_admitted' };
  if (input.progress) return { kind: 'progress', event_type: 'child_started' };
  if (input.completion) return { kind: 'completion', event_type: 'child_completed' };
  if (input.blocker) return { kind: 'blocker', event_type: 'child_failed' };
  // Unreachable given classification, but keep it explicit and safe:
  return { kind: 'task_failure', event_type: 'marker_mismatch' };
}

// Classify (read-only reuse of intercom.ts) and persist ONE observed intercom
// message as a Store event. Throws on invalid events BEFORE anything is
// written (Recorder + shard validate before the single fsync'd write).
export async function recordIntercomMessage(
  recorder: Recorder,
  input: RecordIntercomInput,
): Promise<RecordedIntercomMessage> {
  if (typeof input.text !== 'string') {
    throw new TypeError('recordIntercomMessage: text must be a string (messages are never fabricated)');
  }
  if (input.direction !== 'parent_to_child' && input.direction !== 'child_to_parent') {
    throw new TypeError(`recordIntercomMessage: invalid direction ${JSON.stringify(input.direction)}`);
  }

  // Free-text redaction happens HERE, at the persistence seam, BEFORE any
  // parsing or classification — same rule as the structured path: nothing
  // unredacted may reach JSONL, indexes, quarantine, or error strings. All
  // downstream code sees only the redacted text.
  const redacted = redactFreeText(input.text);
  const text = redacted.text;

  const classification = classifyMessage(text);
  // A well-formed `<TASK_ID> BLOCKED:` message is a blocker, not a malformed
  // message — classifyMessage does not know the blocker format, so detect it
  // before treating a classification failure as malformed.
  const blocker = parseBlocker(text);
  const isMalformed = classification.type === 'task_failure' && blocker === null;

  let admission: Admission | undefined;
  if (classification.type === 'admission') {
    admission = parseAdmission(text); // reuse the shared parser, not a copy
  }

  const resolved = kindFor({
    admission,
    progress: classification.type === 'progress',
    completion: classification.type === 'completion',
    blocker: blocker !== null,
    failure: isMalformed,
  });

  // Task scope: parsed from the message when present, else caller-supplied
  // task_id. Never invented.
  const taskIdOut: string | undefined =
    admission?.task_id ??
    (classification.type === 'progress' ? classification.progress.task_id : undefined) ??
    (classification.type === 'completion' ? classification.completion.task_id : undefined) ??
    blocker?.task_id ??
    input.task_id;

  // Run scope: parsed from admission when present, else caller-supplied.
  const runId = admission?.run_id ?? input.run_id;

  // Invariant, asserted explicitly: a malformed message is a TASK-level
  // failure recorded as marker_mismatch — the channel stays open and this can
  // NEVER be surfaced as contact loss.
  if (resolved.kind === 'task_failure') {
    if (resolved.event_type !== 'marker_mismatch') {
      throw new Error('invariant violated: task_failure must persist as marker_mismatch, never contact loss');
    }
  }

  const payload: Record<string, unknown> = {
    direction: input.direction,
    message_kind: resolved.kind,
    text, // free-text redacted above; structured redaction happens in the shard writer
    // Delivery capability/uncertainty ONLY. Exactly-once is NOT claimed; Pi
    // supplies no stable source event id, so delivery is recorded as what this
    // side observed — never as an inferred delivery.
    delivery_observation: {
      observed: input.observed_receipt?.delivered === true,
      channel: input.observed_receipt?.channel ?? 'pi-intercom',
      exactly_once_claimed: false,
      source_event_id: null,
    },
    ...(classification.type === 'progress' ? { progress: classification.progress } : {}),
    ...(classification.type === 'completion' ? { completion: classification.completion } : {}),
    ...(admission !== undefined ? { admission } : {}),
    ...(blocker !== null ? { blocker: { task_id: blocker.task_id, note: blocker.note } } : {}),
    ...(isMalformed
      ? { failure: { reason: classification.reason, detail: classification.detail } }
      : {}),
  };

  // session_id = the sending side, peer_session_id = the receiving side.
  const sender = input.session_id;
  const recipient = input.peer_session_id;
  const parentSession = input.direction === 'parent_to_child' ? sender : recipient;
  const childSession = input.direction === 'parent_to_child' ? recipient : sender;

  const event = await recorder.record({
    event_type: resolved.event_type,
    payload,
    task_id: taskIdOut,
    source_at: input.observed_at,
    correlation: {
      ...(runId !== undefined ? { run_id: runId } : {}),
      ...(taskIdOut !== undefined ? { task_id: taskIdOut } : {}),
      ...(sender !== undefined ? { sender_id: sender } : {}),
      ...(recipient !== undefined ? { recipient_id: recipient } : {}),
      ...(parentSession !== undefined ? { parent_session_id: parentSession } : {}),
      ...(childSession !== undefined ? { child_session_id: childSession } : {}),
    },
  });

  return { event, kind: resolved.kind, task_id: taskIdOut ?? null, parsed: admission ?? null };
}
