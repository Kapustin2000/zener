// src/orchestration/dispatch/runner/index.ts — single public entry point.
//
// The runner module's entire external surface, as measured by real callers
// at HEAD, is TWO symbols from verify-default.ts:
//
//   makeDefaultVerifier  — src/orchestration/schedule/loop.ts:56
//   VerifyOutcome        — src/orchestration/schedule/loop.ts:56
//                          src/orchestration/dispatch/attempt/completion.ts:5
//
// Deliberately NOT part of the public API (and not re-exported here):
//   classify.ts, feedback.ts, retry.ts — runner-internal implementation
//     details with no external callers; they support the verify-default
//     seam only through internal composition, never through direct import
//     by a production caller outside this module.
//   CheckCommand, DeclaredCheck, VerifyOutcomeCode, VerifyDefaultOptions,
//   DefaultVerifier, VerifyDefaultError, DEFAULT_CHECK_TIMEOUT_MS,
//   DEFAULT_CHECK_GRACE_MS, DEFAULT_OUTPUT_BOUND_BYTES — consumed only
//     within verify-default.ts and its test; no external caller imports them.
//
// An index.ts that re-exports the full file list would be a fiction dressed
// as an API (task ruling, ). Only what is genuinely used
// externally is exported.

export { makeDefaultVerifier } from './verify-default.ts';
export type { VerifyOutcome } from './types.ts';
