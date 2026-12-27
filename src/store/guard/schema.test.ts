import { test, expect, describe } from '@jest/globals';
import { expectMsg } from '#tests/support/jest-assert.ts';
import { createHash } from 'node:crypto';
import {
  SCHEMA_VERSION, MAX_EVENT_BYTES, MAX_LINE_BYTES, MAX_REGISTRATION_STRING_BYTES,
  MAX_HIERARCHY_REFERENCE_STRING_BYTES, validateEvent, makeEventId, EVENT_KINDS,
  SNAPSHOT_HASH_CHUNK_COUNT, SNAPSHOT_HASH_CHUNK_LENGTH, SNAPSHOT_HASH_HEX_LENGTH,
  SNAPSHOT_HASH_UNKNOWN, isSha256Hex, chunkSha256Hex, isValidSnapshotHashChunks,
  joinSnapshotHashChunks, usageMeasurementFromUnknown,
  EVIDENCE_SOURCES, validationErrors,
} from './schema.ts';
import type { StoredEvent, SnapshotHashChunks } from './types.ts';
import { redact, redactText, type Redactable } from './redaction.ts';
import { findDoubleEscapedRegexLiterals, scanRegexEscapeRoots } from '../../../scripts/test/regex-escape-lint.mjs';

// R1: a REAL sha256 — computed by node:crypto, never a synthetic string.
function realSha256(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function baseEvent(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    event_id: 'sess-1:1',
    schema_version: SCHEMA_VERSION,
    recorded_at: '2026-09-14T08:00:00.000Z',
    session_seq: 1,
    session_id: 'sess-1',
    agent_id: 'agent-a',
    host_id: 'host-1',
    event_type: 'agent_start',
    correlation: {},
    payload: { hello: 'world' },
    delivery: { capability: 'unknown', exactly_once: false, source_event_id: null },
    redaction: { applied: false, count: 0, kinds: [] },
    ...over,
  };
}

function modelSwitchEvent(payload: Record<string, unknown>, over: Record<string, unknown> = {}): Record<string, unknown> {
  return baseEvent({
    event_type: 'model_switch',
    run_id: 'run-1',
    task_id: 'task-1',
    correlation: { refs: ['sess-1:2'] },
    payload,
    ...over,
  });
}

const validModelSwitchPayload = {
  switch_id: 'switch-1',
  provider: 'zai-coding-cn',
  model: 'glm-5.3-flash',
  thinking: 'low',
  who_switched: 'orchestrator',
  scope: 'leaf_task',
  reason: 'concurrency_experiment',
  previous_provider: 'UNKNOWN',
  previous_model: 'UNKNOWN',
  previous_thinking: 'UNKNOWN',
  effective_at: 'UNKNOWN',
  decision_id: 'UNKNOWN',
  policy_version: 'UNKNOWN',
  duplicate_of: null,
  evidence_status: 'UNKNOWN',
};

test('valid event passes with event returned', () => {
  const r = validateEvent(baseEvent());
  expect(r.ok).toBeTruthy();
  expect(r.ok && r.event.event_id).toBe('sess-1:1');
});

for (const field of [
  'event_id', 'schema_version', 'recorded_at', 'session_seq', 'session_id', 'agent_id',
  'host_id', 'event_type', 'correlation', 'payload', 'delivery', 'redaction',
] as const) {
  test(`missing ${field} rejected with named error`, () => {
    const e = baseEvent();
    delete e[field];
    const r = validateEvent(e);
    expect(r.ok).toBeFalsy();
    expectMsg(r.ok === false && validationErrors(r).some((msg) => msg.startsWith(field + ':')),
      `expected error naming ${field}, got ${JSON.stringify(r.ok === false ? validationErrors(r) : null)}`).toBeTruthy();
  });
}

test('unknown event_type rejected', () => {
  const r = validateEvent(baseEvent({ event_type: 'tool_start' }));
  expect(!r.ok && validationErrors(r).some((m) => m.includes('event_type'))).toBeTruthy();
});

test('event_id must equal session_id:session_seq', () => {
  const r = validateEvent(baseEvent({ event_id: 'other:9' }));
  expect(!r.ok && validationErrors(r).some((m) => m.includes('event_id'))).toBeTruthy();
});

test('chunkSha256Hex round-trips a REAL sha256 byte-exactly', () => {
  const real = realSha256('zener-r1-roundtrip-evidence');
  expect(real.length).toBe(64);
  expect(isSha256Hex(real)).toBeTruthy();
  const chunks = chunkSha256Hex(real);
  expect(chunks !== null).toBeTruthy();
  expect(chunks!.length).toBe(4);
  for (const c of chunks!) {
    expectMsg(c.length, 'every chunk is exactly 16 chars').toBe(16);
    expectMsg(/^[0-9a-f]+$/.test(c), 'every chunk is hex-only').toBeTruthy();
    expectMsg(c.length < 32, 'every chunk sits below the 32-char redaction threshold').toBeTruthy();
  }
  // Byte-identical reassembly — no normalization, no case folding.
  expect(chunks!.join('')).toBe(real);
  expect(joinSnapshotHashChunks(chunks!)).toBe(real);
});

test('full hash never appears in serialized payload bytes, before or after redaction', () => {
  const real = realSha256('zener-r1-serialized-evidence');
 const chunks = chunkSha256Hex(real) as SnapshotHashChunks;
  const payload = {
    role: 'leaf', responsibility: 'persist me', capabilities: [],
    hierarchy_snapshot_hash_chunks: chunks,
  };
  // In-memory object: the full run never exists as a single value.
  expect(!JSON.stringify(payload).includes(real)).toBeTruthy();
  const serialized = JSON.stringify(payload);
  expectMsg(!serialized.includes(real), 'absent from raw serialized bytes').toBeTruthy();
  // Post-redaction serialization (what persistence would write): still absent.
  const persisted = JSON.stringify(redact(payload as unknown as Redactable).value);
  expectMsg(!persisted.includes(real), 'absent from redacted serialized bytes').toBeTruthy();
  expectMsg(!persisted.includes('[REDACTED'), 'chunks were not damaged by redaction either').toBeTruthy();
  // And the persisted bytes re-parse to the exact original hash.
  expect(joinSnapshotHashChunks(JSON.parse(persisted).hierarchy_snapshot_hash_chunks)).toBe(real);
});

function usageEvent(payload: Record<string, unknown>): Record<string, unknown> {
  return baseEvent({ event_type: 'usage_recorded', payload });
}

const exactZero = { classification: 'EXACT', value: 0 };
const unknownMeasurement = { classification: 'UNKNOWN' };
const usagePayload = {
  provider: 'openai-codex', model: 'gpt-5.6-luna', task_id: 'COST-SCHEMA', run_id: 'run-1',
  input_tokens: { classification: 'EXACT', value: 10 },
  output_tokens: exactZero, cache_read_tokens: unknownMeasurement,
  cache_write_tokens: { classification: 'EXACT', value: 0 }, reasoning_tokens: unknownMeasurement,
  total_tokens: { classification: 'EXACT', value: 10 }, duration: { classification: 'EXACT', value: 25 },
  source: 'pi_session_jsonl',
};

test('usage_recorded is additive and classified values cannot be read apart', () => {
  expect(SCHEMA_VERSION).toBe(1);
  expect(validateEvent(usageEvent(usagePayload)).ok).toBeTruthy();
  expect(usagePayload.output_tokens).not.toStrictEqual(usagePayload.cache_read_tokens);
  expect((usagePayload.output_tokens as { value: number }).value).toBe(0);
  expect((usagePayload.cache_read_tokens as { classification: string }).classification).toBe('UNKNOWN');
});

for (const [name, chunks] of [
  ['non-array', 'not-an-array'],
  ['wrong count (3)', ['a'.repeat(16), 'b'.repeat(16), 'c'.repeat(16)]],
  ['wrong count (5)', ['a'.repeat(16), 'b'.repeat(16), 'c'.repeat(16), 'd'.repeat(16), 'e'.repeat(16)]],
  ['wrong chunk length', ['a'.repeat(15), 'b'.repeat(16), 'c'.repeat(16), 'd'.repeat(16)]],
  ['non-hex chunk', ['g'.repeat(16), 'a'.repeat(16), 'b'.repeat(16), 'c'.repeat(16)]],
  ['non-string chunk', ['a'.repeat(16), null, 'c'.repeat(16), 'd'.repeat(16)]],
] as const) {
}

test('lineage_link records the actual run edge with named fields', () => {
  const r = validateEvent(baseEvent({
    event_type: 'lineage_link',
    payload: { parent_run_id: 'parent-run', child_run_id: 'child-run', child_task_id: 'child-task' },
  }));
  expect(r.ok).toBeTruthy();
});

// --- S21: control_prompt_fallback — journaled last-resort direct pane prompt --

function promptFallbackEvent(payload: Record<string, unknown>, over: Record<string, unknown> = {}): Record<string, unknown> {
  return baseEvent({
    event_type: 'control_prompt_fallback',
    run_id: 'run-1',
    task_id: 'task-1',
    payload,
    ...over,
  });
}

const validFallbackPayload = {
  fallback_id: 'fb-1',
  pane_id: 'pane-7',
  queue_failure: 'queue_timeout',
  queue_detail: 'no ack within 30s heartbeat bound',
  invoked_by: 'orchestrator',
  prompt_status: 'RECORDED',
  prompt_text: 'resume task: rerun the verification suite',
};

// COMMS C1: sender provenance kinds + the operator_message/message_ack `sender` block.
describe('COMMS C1 provenance schema', () => {
  const chunks = chunkSha256Hex(realSha256('verifier'))!;
  const ev = (event_type: string, payload: Record<string, unknown>) => baseEvent({ event_type, payload });
  const errs = (event_type: string, payload: Record<string, unknown>) => validationErrors(validateEvent(ev(event_type, payload)));
  const issued = { principal: 'run:ORCH-1', credential_id: 'c-1', verifier_sha256_chunks: [...chunks], admitted_by: 'owner', admitted_by_session_reason: 'caller_session_unavailable', run_session_reason: 'unknown_at_admission' };
});

// COMMS C2: peer conversation kinds (CROSS-RUN-COMMS.md section 3).
describe('COMMS C2 peer schema', () => {
  const ev = (event_type: string, payload: Record<string, unknown>) => baseEvent({ event_type, payload });
  const errs = (event_type: string, payload: Record<string, unknown>) => validationErrors(validateEvent(ev(event_type, payload)));
  const auth = (principal: string) => ({ principal, credential_id: 'c-1', provenance: 'authenticated', pane_match: 'UNKNOWN' });
  const opened = { conversation_id: 'conv-1', initiator_run: 'A', responder_run: 'B', kind: 'request', purpose_task_ids: ['T-1'], max_turns: 6, expires_at: '2026-10-01T12:30:00.000Z', text: 'yield', sender: auth('run:A'),
    resource: { kind: 'global_lane_ceiling', ask: 'yield:1' } };
});

// T07 provider failover: route_failover audit event.
describe('route_failover event', () => {
  const payload = {
    from: { provider: 'openai-codex', model: 'gpt-6-luna', thinking: 'high' },
    to: { provider: 'anthropic', model: 'claude-sonnet-5-5', thinking: 'medium' },
    reason: 'provider_limit:usage_limit', task_id: 'T1', old_run_id: 'R1', new_run_id: 'R2', task_class: 'security',
  };
  const mk = (p: Record<string, unknown>) => baseEvent({ event_type: 'route_failover', run_id: 'R2', task_id: 'T1', payload: p });
});
