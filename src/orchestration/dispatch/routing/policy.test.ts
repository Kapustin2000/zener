// src/orchestration/dispatch/routing/policy.test.ts — refusals, mandatory provider/model, codex luna rule, defaults.

import { test, expect, beforeAll } from '@jest/globals';
import { expectMsg } from '#tests/support/jest-assert.ts';
import {
  resolveRoute, requiresSwitchJustification, SWITCH_REASONS,
  DEFAULT_LEAF_PROVIDER, DEFAULT_LEAF_MODEL, CODEX_MODEL,
  ANTHROPIC_LEAF_MODELS, LEAF_ROUTE_ALLOWLIST, isAllowedLeafRoute,
} from './policy.ts';

beforeAll(() => { process.env.ZENER_PROVIDER_DENYLIST_CONFIG = 'tests/fixtures/provider-denylist-empty.json'; });
const FLASH = { provider: 'zai-coding-cn', model: 'glm-5.3-flash', thinking: 'low' as const };

test('Flash default leaf resolves', () => {
  const r = resolveRoute(FLASH);
  expect(r.ok).toBe(true);
  if (r.ok) {
    expect(r.route.is_default_leaf).toBe(true);
    expect(r.route.switch_justification_required).toBe(false);
  }
});

test('anthropic Opus is REFUSED by name (orchestrator-only)', () => {
  const r = resolveRoute({ provider: 'anthropic', model: 'claude-opus-5', thinking: 'low' });
  expect(r.ok).toBe(false);
  if (r.ok === false) {
    expect(r.code).toBe('ERR_PROVIDER_ORCHESTRATOR_ONLY');
    expectMsg(r.error, 'refusal message must name the model').toMatch(/claude-opus-5/);
  }
});

test('gpt-6-luna at low, medium and high is allowed; xhigh remains invalid', () => {
  expect(CODEX_MODEL).toBe('gpt-6-luna');
  const xhigh = resolveRoute({ provider: 'openai-codex', model: 'gpt-6-luna', thinking: 'xhigh' as never });
  expect(xhigh.ok).toBe(false);
  for (const thinking of ['low', 'medium', 'high'] as const) {
    const r = resolveRoute({ provider: 'openai-codex', model: 'gpt-6-luna', thinking });
    expectMsg(r.ok, `luna at ${thinking} must be allowed`).toBe(true);
    if (r.ok) expect(r.route.switch_justification_required).toBe(true);
  }
});

test('the leaf allowlist is EXACTLY the six owner-ruled pairs (gpt-6-sol is not one of them; haiku-4-5 replaced by haiku-5-5; gpt-6.1-terra added)', () => {
  expect(LEAF_ROUTE_ALLOWLIST.map((r) => `${r.provider}/${r.model}`).sort()).toEqual([
    'anthropic/claude-haiku-5-5', 'anthropic/claude-sonnet-5-5', 'openai-codex/gpt-6-luna', 'openai-codex/gpt-6.1-sol', 'openai-codex/gpt-6.1-terra', 'zai-coding-cn/glm-5.3-flash',
  ]);
  expect(isAllowedLeafRoute('anthropic', 'claude-haiku-4-5')).toBe(false);
  expect(isAllowedLeafRoute('openai-codex', 'gpt-6-sol')).toBe(false);
  expect(isAllowedLeafRoute('anthropic', 'claude-opus-5-5')).toBe(false);
  // resolveRoute agrees with the list, pair by pair
  for (const { provider, model } of LEAF_ROUTE_ALLOWLIST) expect(resolveRoute({ provider, model, thinking: 'low' }).ok).toBe(true);
});

test('MISSING provider is REFUSED by name — no defaulting', () => {
  const r = resolveRoute({ model: DEFAULT_LEAF_MODEL });
  expect(r.ok).toBe(false);
  if (r.ok === false) expect(r.code).toBe('ERR_MISSING_PROVIDER');
});

test('MISSING model is REFUSED by name — no defaulting, no inheritance', () => {
  const r = resolveRoute({ provider: DEFAULT_LEAF_PROVIDER });
  expect(r.ok).toBe(false);
  if (r.ok === false) expect(r.code).toBe('ERR_MISSING_MODEL');
  const r2 = resolveRoute({});
  expect(r2.ok).toBe(false);
  if (r2.ok === false) expect(r2.code).toBe('ERR_MISSING_PROVIDER');
  // even empty strings are refusals, not defaults
  const r3 = resolveRoute({ provider: DEFAULT_LEAF_PROVIDER, model: '' });
  expect(r3.ok).toBe(false);
});

test('non-Flash GLM choice is REFUSED by name (allowlist is Flash only); switch rule still holds', () => {
  const r = resolveRoute({ provider: 'zai-coding-cn', model: 'glm-5.3-air' });
  expect(r.ok).toBe(false);
  if (r.ok === false) { expect(r.code).toBe('ERR_UNKNOWN_MODEL_FOR_PROVIDER'); expect(r.error).toContain('glm-5.3-air'); }
  expect(requiresSwitchJustification(FLASH, { provider: 'zai-coding-cn', model: 'glm-5.3-air' })).toBe(true);
});
