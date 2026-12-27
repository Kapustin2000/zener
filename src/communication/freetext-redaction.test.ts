// harness/communication/freetext-redaction.test.ts — W2-REDACT.
// Synthetic secrets ONLY. No real credential value ever appears here, in a
// test name, or in an assertion message.

import { test, expect } from '@jest/globals';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Recorder } from '../orchestration/core/recorder.ts';
import { recordIntercomMessage } from './persistence.ts';
import { redactFreeText } from './freetext-redaction.ts';
import { expectMsg } from '#tests/support/jest-assert.ts';
import { installMemoryPostgresStore } from '#tests/support/memory-postgres-store.ts';

// --- synthetic fixtures (never real values) -----------------------------------
const SYNTH_OPENAI = 'sk-' + 'a1B2c3D4e5F6g7H8i9J0';
const SYNTH_GH = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2';
const SYNTH_SLACK = 'xoxb-' + '123456789-abcdefghij';
const SYNTH_LINEAR = 'lin_api_' + 'Ab12Cd34Ef56Gh78Ij90';
const SYNTH_LONGHEX = 'a'.repeat(40);

// --- Family 1: vendor tokens ---------------------------------------------------
test('vendor prefix: openai-style key is redacted', () => {
  const r = redactFreeText(`use this key ${SYNTH_OPENAI} for auth`);
  expect(r.applied).toBe(true);
  expect(!r.text.includes(SYNTH_OPENAI)).toBeTruthy();
  expect(r.text.includes('[REDACTED:openai_key]')).toBeTruthy();
  expect(r.kinds).toStrictEqual(['openai_key']);
});

// --- Family 2: keyed pairs -----------------------------------------------------
test('keyed pair: credentials=hunter2 (from the finding) is redacted', () => {
  const r = redactFreeText('credentials=hunter2');
  expect(r.text).toBe('credentials=[REDACTED:keyed_value]');
});

// --- Family 4: URI-embedded credentials (FIX-2) --------------------------------
test('uri credential: postgres connection string redacts userinfo ONLY (FIX-2)', () => {
  const input = 'postgres://app:Sup3rSecret@db.internal:5432/app';
  const r = redactFreeText(input);
  expect(r.applied).toBe(true);
  expect(r.kinds).toStrictEqual(['uri_credential']);
  expectMsg(!r.text.includes('Sup3rSecret'), 'password survived').toBeTruthy();
  expectMsg(!r.text.includes('app:'), 'userinfo survived').toBeTruthy();
  expect(r.text).toBe('postgres://[REDACTED:uri_credential]@db.internal:5432/app');
});

// --- Family 5: Basic auth (FIX-2) ----------------------------------------------
test('basic auth: Authorization header is redacted COMPLETELY (FIX-2)', () => {
  const blob = Buffer.from('syntheticuser:syntheticpass').toString('base64');
  const input = `Authorization: Basic ${blob}`;
  const r = redactFreeText(input);
  expect(r.applied).toBe(true);
  expect(r.kinds).toStrictEqual(['basic_auth']);
  expectMsg(!r.text.includes(blob), 'base64 blob survived').toBeTruthy();
  expectMsg(!r.text.includes('Basic'), 'partial redaction: the word Basic survived with blob').toBeTruthy();
  expect(r.text).toBe('Authorization: [REDACTED:basic_auth]');
});

// --- Family 6a: Bearer tokens (REDACT-3) ---------------------------------------
test('bearer: token is redacted, the scheme word survives (REDACT-3)', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const input = `Authorization: Bearer ${jwt}`;
  const r = redactFreeText(input);
  expect(r.applied).toBe(true);
  expect(r.kinds).toStrictEqual(['bearer_token']);
  expectMsg(!r.text.includes(jwt), 'JWT survived').toBeTruthy();
  expectMsg(r.text.includes('Bearer'), 'scheme word must survive').toBeTruthy();
  expect(r.text).toBe('Authorization: Bearer [REDACTED:bearer_token]');
});

// --- NEGATIVE direction: identifiers and engineering chatter MUST survive ------
test('preserves run_id, task_id, session_id, git SHA, paths, URLs', () => {
  const t = 'run_id=c6-18305 task_id=W2-REDACT session_id=01a09fe5 ' +
            'commit 0123456789abcdef0123456789abcdef01234567 ' +
            'see harness/db/jsonl/redaction.ts and https://example.com/x?auth_flow=redirect';
  const r = redactFreeText(t);
  expect(r.applied).toBe(false);
  expect(r.text).toBe(t);
});

// --- Persistence seam wiring ---------------------------------------------------
test('persistence seam: free-text secrets are redacted BEFORE the event is built', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'w2-redact-'));
  const mem = installMemoryPostgresStore(dir);
  const rec = await Recorder.open('parent-sess-0', {
    agent_id: 'agent-x', host_id: 'host-1',
    correlation: { parent_session_id: 'parent-sess-0' },
    now: () => '2026-09-14T12:00:00.000Z',
  });
  try {
    const { event } = await recordIntercomMessage(rec, {
      direction: 'child_to_parent',
      text: `W2-REDACT BLOCKED: leaked while debugging, credentials=${SYNTH_LONGHEX}`,
      observed_at: '2026-09-14T12:00:01.000Z',
      session_id: 'child-sess-1',
      peer_session_id: 'parent-sess-0',
      task_id: 'W2-REDACT',
    });
    const payload = event.payload as { text: string; blocker: { note: string } };
    expectMsg(!JSON.stringify(event).includes(SYNTH_LONGHEX), 'secret reached the event').toBeTruthy();
    expect(payload.text.includes('[REDACTED:keyed_value]')).toBeTruthy();
    expect(payload.blocker.note.includes('[REDACTED:keyed_value]')).toBeTruthy();
  } finally {
    await rec.close();
    mem.close();
  }
});

test('idempotent: redact twice === redact once (incl. REDACT-3 families)', () => {
  const input = `db password is ${SYNTH_LONGHEX}, token=${SYNTH_GH} ` +
    'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig_part_xx ' +
    'Digest nonce="0123456789abcdef" ' +
    'see https://api.example.com/v1?token=abc123def456 ' +
    'and postgres://appuser%3Asyntheticpass@db.internal:5432/app';
  const once = redactFreeText(input);
  const twice = redactFreeText(once.text);
  expect(twice.text).toBe(once.text);
  expect(twice.applied).toBe(false);
});
