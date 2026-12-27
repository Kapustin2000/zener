// Pure text classifier for the ONE evidenced "no credit / no quota" signal
// in this repo. Real evidence, not a guess:
// - src/orchestration/dispatch/runner/classify.ts's AUTH_PATTERNS
//   comment cites the observed log playground/glm-contact/logs/
//   20260914T080103-oc-sdk-zen-glm-5.3-flash-c1-11163/child-1.err:
//     `401: {"type":"CreditsError","message":"Insufficient balance. ..."}`
// - src/orchestration/dispatch/routing/policy.ts refuses oc-sdk-zen by
//   name citing the same incident: "401 insufficient credits, observed
//   2026-09-14".
//
// Deliberately narrower than classify.ts's AUTH_PATTERNS: a bare 401/403 is
// ambiguous (could be a plain auth failure, not a credit/quota exhaustion)
// and is NOT treated as a credit signal here — only the credit-specific
// text is. Never pre-check what can't be checked; only record what a real
// failure actually said.
const NO_CREDIT_PATTERNS: readonly RegExp[] = [
  /insufficient balance/i,
  /CreditsError/i,
];

/** True when failure detail text is the real, observed no-credit signature. */
export function isNoCreditFailureText(text: string): boolean {
  return NO_CREDIT_PATTERNS.some((pattern) => pattern.test(text));
}
