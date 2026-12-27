// src/orchestration/schedule/admission/cap.ts — US014-T42 concurrency cap
// parsing and resolution. Split out of loop.ts (scheduler/ reorg C1): pure
// input validation, no Store/runtime I/O, no cycle back to loop.ts.
//
// Honesty constraint: invalid input is REFUSED fail-closed with a named code.
// Never clamped: clamping hides operator error (0 must not become 1; 16 must
// not become 15; "four" must not become 4).

import {
  MAX_CONCURRENCY_DEFAULT, MAX_CONCURRENCY_MIN, MAX_CONCURRENCY_MAX,
  type MaxConcurrencyRefusalCode,
  type MaxConcurrencyParse, type MaxConcurrencyRefusal,
  type EffectiveCapResolution, type EffectiveCapRefusal,
} from '../types.ts';
// C1 types-split: the parse/resolution result types moved to ../types.ts
// (shim below; inventory there).
export type {
  MaxConcurrencyParse, MaxConcurrencyRefusal, EffectiveCapResolution, EffectiveCapRefusal,
} from '../types.ts';

// (MaxConcurrencyParse / MaxConcurrencyRefusal moved to ../types.ts — C1
// types-split, shim above.)

const DECIMAL_INTEGER_RE = /^[+-]?\d+$/;

/**
 * Parse an explicit `max_concurrency` input. Absent (undefined) resolves to
 * the policy default 10. EVERYTHING else must
 * be a decimal integer in 1..18 or
 * the input is refused with a named code — fail-closed, never clamped.
 */
export function parseMaxConcurrency(raw: string | number | undefined):
  MaxConcurrencyParse | MaxConcurrencyRefusal {
  if (raw === undefined) {
    return { ok: true, value: MAX_CONCURRENCY_DEFAULT, defaulted: true };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return {
        ok: false, code: 'ERR_MAX_CONCURRENCY_EMPTY',
        detail: 'value is empty; omit the flag for the default or supply an integer 1..18',
      };
    }
    if (!DECIMAL_INTEGER_RE.test(trimmed)) {
      return {
        ok: false, code: 'ERR_MAX_CONCURRENCY_NOT_NUMBER',
        detail: `value ${JSON.stringify(raw)} is not a decimal integer`,
      };
    }
    const n = Number(trimmed);
    if (n < MAX_CONCURRENCY_MIN || n > MAX_CONCURRENCY_MAX) {
      return {
        ok: false, code: 'ERR_MAX_CONCURRENCY_RANGE',
        detail: `value ${trimmed} is outside the allowed range ${MAX_CONCURRENCY_MIN}..${MAX_CONCURRENCY_MAX}`,
      };
    }
    return { ok: true, value: n, defaulted: false };
  }
  if (!Number.isInteger(raw)) {
    return {
      ok: false, code: 'ERR_MAX_CONCURRENCY_NOT_NUMBER',
      detail: `value ${String(raw)} is not an integer`,
    };
  }
  if (raw < MAX_CONCURRENCY_MIN || raw > MAX_CONCURRENCY_MAX) {
    return {
      ok: false, code: 'ERR_MAX_CONCURRENCY_RANGE',
      detail: `value ${String(raw)} is outside the allowed range ${MAX_CONCURRENCY_MIN}..${MAX_CONCURRENCY_MAX}`,
    };
  }
  return { ok: true, value: raw, defaulted: false };
}

// (EffectiveCapResolution / EffectiveCapRefusal moved to ../types.ts — C1
// types-split, shim above.)

/**
 * Resolve the effective cap for a scheduler run. Explicit `maxConcurrency`
 * wins; the legacy `maxSafeConcurrency` option is honoured under the same
 * range contract (marked source 'legacy', requested stays null); with neither
 * supplied the policy default 10 applies.
 */
export function resolveEffectiveCap(input: {
  maxConcurrency?: number;
  maxSafeConcurrency?: number;
}): EffectiveCapResolution | EffectiveCapRefusal {
  if (input.maxConcurrency !== undefined) {
    const parsed = parseMaxConcurrency(input.maxConcurrency);
    if (parsed.ok === false) return { ok: false, code: parsed.code, detail: parsed.detail };
    return { ok: true, requested: parsed.value, effective: parsed.value, source: 'explicit' };
  }
  if (input.maxSafeConcurrency !== undefined) {
    const parsed = parseMaxConcurrency(input.maxSafeConcurrency);
    if (parsed.ok === false) return { ok: false, code: parsed.code, detail: parsed.detail };
    return { ok: true, requested: null, effective: parsed.value, source: 'legacy' };
  }
  return { ok: true, requested: null, effective: MAX_CONCURRENCY_DEFAULT, source: 'default' };
}
