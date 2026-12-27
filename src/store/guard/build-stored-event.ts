// src/store/guard/build-stored-event.ts — the single, storage-independent
// construction of one persisted event (N7 WRITER C2, design §1e).
//
// Postgres-authoritative writers call this to redact BEFORE persistence, assign
// identity, validate, then enforce the payload and line size limits, so every
// writer keeps exactly one redaction call site and one construction path.
// Historical (pre-N7 flip): this logic was moved verbatim out of the retired
// JSONL shard's append path; the byte-identical construction it required no
// longer applies now that Postgres is the only store. Failures are returned
// rather than thrown, so callers translate them into their own error type.
import { redact, type Redactable } from './redaction.ts';
import {
  SCHEMA_VERSION, MAX_EVENT_BYTES, MAX_LINE_BYTES, validateEvent, makeEventId,
} from './schema.ts';
import type { Delivery, EventType, StoredEvent, Correlation } from './types.ts';
import type { AppendInput, BuiltEvent } from './types.ts';
/** Narrowing helper: the repo typechecks with strict=false, where `!built.ok` does not narrow. */
export function builtFailure(built: BuiltEvent): string | null {
  return built.ok ? null : (built as { message: string }).message;
}

/** `line` is `JSON.stringify(event) + '\n'`: the exact bytes a store persists. */
export function buildStoredEvent(sessionId: string, seq: number, input: AppendInput): BuiltEvent {
  const eventId = makeEventId(sessionId, seq);
  const r = redact(input.payload as Redactable);
  const redactedProductId = input.product_id === undefined
    ? undefined
    : (redact({ product_id: input.product_id }).value as { product_id?: string }).product_id;
  const redactedProjectId = input.project_id === undefined
    ? undefined
    : (redact({ project_id: input.project_id }).value as { project_id?: string }).project_id;
  const redactedPrdId = input.prd_id === undefined
    ? undefined
    : (redact({ prd_id: input.prd_id }).value as { prd_id?: string }).prd_id;
  const redactedEpicId = input.epic_id === undefined
    ? undefined
    : (redact({ epic_id: input.epic_id }).value as { epic_id?: string }).epic_id;
  const redactedStoryId = input.story_id === undefined
    ? undefined
    : (redact({ story_id: input.story_id }).value as { story_id?: string }).story_id;
  const event: StoredEvent = {
    event_id: eventId,
    schema_version: SCHEMA_VERSION,
    recorded_at: input.recorded_at ?? new Date().toISOString(),
    session_seq: seq,
    session_id: sessionId,
    agent_id: input.agent_id,
    host_id: input.host_id,
    event_type: input.event_type,
    correlation: input.correlation ?? {},
    payload: r.value,
    delivery: input.delivery,
    redaction: { applied: r.applied, count: r.count, kinds: r.kinds },
    ...(input.run_id !== undefined ? { run_id: input.run_id } : {}),
    ...(input.task_id !== undefined ? { task_id: input.task_id } : {}),
    ...(redactedProductId !== undefined ? { product_id: redactedProductId } : {}),
    ...(redactedProjectId !== undefined ? { project_id: redactedProjectId } : {}),
    ...(redactedPrdId !== undefined ? { prd_id: redactedPrdId } : {}),
    ...(redactedEpicId !== undefined ? { epic_id: redactedEpicId } : {}),
    ...(redactedStoryId !== undefined ? { story_id: redactedStoryId } : {}),
    ...(input.source_at !== undefined ? { source_at: input.source_at } : {}),
  };
  const v = validateEvent(event);
  if (!v.ok) {
    return { ok: false, message: `invalid event rejected: ${(v as { errors: string[] }).errors.join('; ')}` };
  }
  const payloadBytes = Buffer.byteLength(JSON.stringify(event.payload), 'utf8');
  if (payloadBytes > MAX_EVENT_BYTES) {
    return { ok: false, message: `payload ${payloadBytes} bytes exceeds max ${MAX_EVENT_BYTES}; rejected without truncation` };
  }
  const line = JSON.stringify(event) + '\n';
  const lineBytes = Buffer.byteLength(line, 'utf8');
  if (lineBytes > MAX_LINE_BYTES) {
    return { ok: false, message: `serialized line ${lineBytes} bytes exceeds max ${MAX_LINE_BYTES}` };
  }
  return { ok: true, event, line };
}
