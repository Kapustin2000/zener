import { test, expect } from '@jest/globals';
import { expectMsg } from '#tests/support/jest-assert.ts';
import { redact, redactText } from './redaction.ts';
import { buildStoredEvent } from './build-stored-event.ts';
import type { AppendInput } from './types.ts';

// --- pre-existing coverage (kept verbatim; none weakened) ----------------------

test('openai-style key sk-... redacted', () => {
  const r = redact({ msg: 'key sk-abcdefghijklmnopqrstuv here' });
  expect(r.applied && r.kinds.includes('openai_key')).toBeTruthy();
  expect(r.value.msg).toBe('key [REDACTED:openai_key] here');
});

test('long hex run redacted', () => {
  const hex = 'a'.repeat(40);
  const r = redact({ hash: hex });
  expect(r.value.hash).toBe('[REDACTED:hex_b64_run]');
});

test('sensitive object keys redact value at any depth', () => {
  const r = redact({
    api_key: 'abc',
    nested: { deeper: { token: 't', ok: 'fine' } },
    arr: [{ password: 'pw', keep: 1 }],
  });
  const v = r.value as any;
  expect(v.api_key).toBe('[REDACTED:keyed_value]');
  expect(v.nested.deeper.token).toBe('[REDACTED:keyed_value]');
  expect(v.arr[0].password).toBe('[REDACTED:keyed_value]');
  expect(v.nested.deeper.ok).toBe('fine');
  expect(v.arr[0].keep).toBe(1);
  expect(r.applied && r.count === 3 && r.kinds.includes('keyed_value')).toBeTruthy();
});

test('idempotent: redacting twice yields same output', () => {
  const first = redact({ key: 'sk-abcdefghijklmnopqrst', password: 'x', mix: 'Bearer aaaaaaaabbbbbbbb' });
  const second = redact(first.value);
  expect(second.value).toStrictEqual(first.value);
  expect(second.applied).toBe(false);
  expect(second.count).toBe(0);
});

// --- REDACTION-HARDEN: URI credentials (approved scope 1) ----------------------

test('uri credentials: password in scheme://user:pass@host redacted, scheme+user kept', () => {
  const r = redact({ url: 'postgres://admin:hunter2@db.internal:5432/app' });
  expect(r.value.url).toBe('postgres://admin:[REDACTED:uri_credentials]@db.internal:5432/app');
  expect(r.kinds.includes('uri_credentials')).toBeTruthy();
  expect(!JSON.stringify(r.value).includes('hunter2')).toBeTruthy();
});

// --- REDACTION-HARDEN: URI query-parameter credentials (approved scope 2) ------

test('uri query: ?token= redacted, neighbouring param intact', () => {
  const r = redact({ url: 'https://api.example.com/v1/data?token=tok_abc123&page=2' });
  expect(r.value.url).toBe('https://api.example.com/v1/data?token=[REDACTED:uri_query_credentials]&page=2');
  expect(!String(r.value.url).includes('tok_abc123')).toBeTruthy();
});

// --- REDACTION-HARDEN: Authorization Basic (approved scope 3) ------------------

test('basic auth: 12-char blob redacted — shorter than hex_b64_run reach (the named gap)', () => {
  const r = redact({ h: 'Authorization: Basic dXNlcjpwYXNz' });
  expect(r.value.h).toBe('Authorization: Basic [REDACTED:basic_auth]');
  expect(r.kinds.includes('basic_auth')).toBeTruthy();
  expect(!String(r.value.h).includes('dXNlcjpwYXNz')).toBeTruthy();
});

// --- harness-t-redaction-path-fp: path-shaped runs survive, secrets still die --

// Fixtures are the exact plain values the 2026-09-29 template backfill found
// destroyed by hex_b64_run at Store WRITE time (backfill evidence
// 02-applied.md: ten values rewritten into brace-glob form, six ownedPaths
// arrays left corrupted as "[REDACTED:hex_b64_run]"). The path-survival tests
// below were witnessed RED on the pre-fix code; the secret-coverage tests were
// witnessed GREEN before and after (they guard against coverage reduction).

const BACKFILL_PLAIN_PATHS = [
  'src/orchestration/dispatch/dispatcher-admission.ts',
  'kit-v021/server/routes/auth/callback.get.ts',
  'tech-dev/src/modules/identity/oidc/password/**',
  '.zener/run/artifacts/R20260929T095230347Ziqq2ms/backfill/**',
  'src/orchestration/dispatch/routing/**',
  'tech-dev/src/modules/identity/service-auth/service-signing-keys.ts',
];

const BACKFILL_PLAIN_RUNS = [
  'src/orchestration/dispatch/dispatcher',
  'v021/server/routes/auth/callback',
  'dev/src/modules/identity/oidc/password',
  'zener/run/artifacts/R20260929T095230347Ziqq2ms/backfill',
  'src/orchestration/dispatch/routing',
  'dev/src/modules/identity/service',
];

test('mixed payload: path byte-exact AND secret redacted in one pass, exact count', () => {
  const payload = {
    owned_paths: ['tech-dev/src/modules/identity/oidc/refresh/rotation/families'],
    note: 'failed with token sk-abcdefghijklmnopqrstuv',
  };
  const r = redact(payload);
  const v = r.value as { owned_paths: string[]; note: string };
  expect(v.owned_paths[0]).toBe(payload.owned_paths[0]);
  expect(v.note).toBe('failed with token [REDACTED:openai_key]');
  expect(r.count).toBe(1);
  expect(r.kinds).toStrictEqual(['openai_key']);
});

// --- measured secret-coverage guarantees (deterministic, seeded) ---------------
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
function gen(rand: () => number, alphabet: string, len: number, slashP = 0): string {
  let out = '';
  for (let i = 0; i < len; i++) out += slashP > 0 && rand() < slashP ? '/' : alphabet[Math.floor(rand() * alphabet.length)];
  return out;
}
function slashCount(s: string): number { return s.split('/').length - 1; }
const isRedacted = (s: string): boolean => redactText(s) !== s;

// --- glob fence hardening (harness-t-redaction-glob-fp-r2) ---------------------
// A glob-shaped value must not launder a secret: every plain segment and every
// brace alternative has to be word-shaped, else the value is scanned as usual.
function chunk(s: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out;
}
