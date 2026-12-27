// harness/communication/freetext-redaction.ts — free-text secret redaction for
// intercom message bodies, applied BEFORE persistence (same rule as the
// structured path in src/store/guard/redaction.ts, which this complements and
// never modifies).
//
// Asymmetry (W2-REDACT brief): a false negative writes a live credential to
// disk permanently; a false positive makes one message less readable. Bias is
// toward redacting — but identifiers that engineering depends on (run ids,
// git SHAs, task ids, paths, URLs) must survive, or the redactor gets switched
// off and protects nothing.
//
// Detector families:
//   1. vendor_token  — recognisable vendor key prefixes (sk-, ghp_, xoxb-,
//                      lin_api_, glpat-, AKIA…, gsk_, AIza…, npm_…).
//   2. keyed_value   — `key=value` / `KEY: value` where the key name signals a
//                      secret (key, token, secret, password, credential,
//                      authorization, …). Only the VALUE is replaced.
//   3. prose_secret  — "the password is X" / "token is X" in plain prose.
//   4. uri_credential — scheme://user:password@host/… — ONLY the userinfo
//                      (user:password) is replaced; scheme, host, port and
//                      path survive so an operator can still see WHICH host
//                      failed. A URI without credentials is never touched.
//   5. basic_auth     — `Basic <base64>` (e.g. Authorization headers). The
//                      base64 blob is treated as a secret IN FULL; a partial
//                      redaction looks handled while leaking.
//
// Properties (tested explicitly):
//   - deterministic: same input → same output;
//   - idempotent:    redactFreeText(redactFreeText(x)) === redactFreeText(x);
//   - replacements are fixed points: `[REDACTED:…]` never re-matches.
//
// Synthetic secrets only in tests. Never log or echo a detected value.

export interface FreetextRedactionResult {
  text: string;
  applied: boolean;
  count: number;
  kinds: string[]; // unique, sorted for determinism
}

const REPLACEMENT = (kind: string) => `[REDACTED:${kind}]`;

// Already-redacted marker — a fixed point for every detector.
const REDACTED_PREFIX = '[REDACTED:';

interface Pattern { kind: string; re: RegExp }

// --- Family 1: recognisable vendor token prefixes -----------------------------
// Order matters only for kind labelling; each pattern is global.
const VENDOR_PATTERNS: Pattern[] = [
  // sk-ant- MUST be tried before the generic sk- pattern, or the label lies.
  { kind: 'anthropic_key', re: /sk-ant-[A-Za-z0-9_-]{16,}/g },
  { kind: 'openai_key', re: /sk-(?:proj-)?(?!ant-)[A-Za-z0-9_-]{16,}/g },
  { kind: 'github_token', re: /gh[pousr]_[A-Za-z0-9]{20,}/g },
  { kind: 'github_pat', re: /github_pat_[A-Za-z0-9_]{20,}/g },
  { kind: 'gitlab_pat', re: /glpat-[A-Za-z0-9_-]{16,}/g },
  { kind: 'slack_token', re: /xox[bpars]-[A-Za-z0-9-]{10,}/g },
  { kind: 'linear_key', re: /lin_api_[A-Za-z0-9_]{16,}/g },
  { kind: 'aws_key', re: /AKIA[0-9A-Z]{16}/g },
  { kind: 'groq_key', re: /gsk_[A-Za-z0-9]{20,}/g },
  { kind: 'google_api_key', re: /AIza[0-9A-Za-z_-]{30,}/g },
  { kind: 'npm_token', re: /npm_[A-Za-z0-9]{30,}/g },
];

// --- Family 2: keyed pairs where the KEY signals a secret ---------------------
// KEY=value or KEY: value; value is a quoted string or a bare run of >= 4
// non-delimiter chars. Longer minimums would leak short secrets (the whole
// point of this redactor); keys NOT in this list (run_id, task_id, session_id,
// commit, sha, path, …) never match, so ordinary identifiers survive.
// `signature` joins the keyed vocabulary for the HEADER form
// (`Signature: <hex>`, `X-Amz-Signature=…`); the query-string form is
// handled with key-name preservation by QUERY_CREDENTIAL_RE above.
const KEYED_RE =
  /(?<![A-Za-z])(api[_-]?key|apikey|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|secret|password|passwd|pwd|credentials?|authorization|auth|signature)(?![A-Za-z])([ \t]*[:=][ \t]*)("[^"\n]{4,}"|'[^'\n]{4,}'|[^\s,;'"`)\]]{4,})/gi;

// --- Family 3: secrets stated in prose ---------------------------------------
// "the db password is swordfish", "token: abc123", etc. Captures only the
// secret value, never the surrounding sentence.
const PROSE_RE =
  /\b(?:(?:the|my|our|db|database|api|root|admin)\s+)*(?:password|passwd|secret|token|api[ _-]?key|credential[s]?)\s+(?:is|was)\s+([^\s.,;!?)"']{4,})/gi;

// --- Family 4: credentials embedded in URIs ----------------------------------
// Matches userinfo ONLY: `scheme://user:password@`. Scheme, host, port, path
// and query are untouched. A userinfo that is already a [REDACTED:*] marker is
// a fixed point and is left exactly as-is (idempotence for adversarial input).
const URI_CREDENTIAL_RE = /([A-Za-z][A-Za-z0-9+.\-]*:\/\/)([^\s\/@:]+):([^\s\/@]+)@/g;

// --- Family 4b: PERCENT-ENCODED userinfo -------------------------------------
// `scheme://user%3Apass@host` — the separator itself is encoded, so the raw
// pattern above sees no `:` and walks past a live credential. Userinfo chars
// here admit %XX escapes; a raw `:` or `/` terminates the match, so an
// already-redacted marker or an ordinary URL is never swallowed.
const URI_ENCODED_CREDENTIAL_RE =
  /([A-Za-z][A-Za-z0-9+.\-]*:\/\/)((?:[^\s\/@:%]|%[0-9A-Fa-f]{2})+)(?:%3A|%3a)((?:[^\s\/@%]|%[0-9A-Fa-f]{2})+)@/g;

// --- Family 5: Basic auth credential blobs -----------------------------------
// The whole base64 blob after `Basic ` is a secret; replace word + blob.
// The replacement marker contains characters outside the base64 charset, so
// the pattern never re-matches its own output.
const BASIC_AUTH_RE = /\bBasic\s+([A-Za-z0-9+/=]{8,})/g;

// --- Family 6a: Bearer tokens -------------------------------------------------
// The SCHEME WORD survives (`Bearer [REDACTED:bearer_token]`) so the log
// still says what kind of auth failed. token68 charset per RFC 6750; the
// marker's `[`/`:` fall outside it, so the output is a fixed point. The
// 8-char minimum keeps prose like "Bearer token" out of the detector.
const BEARER_AUTH_RE = /\b(Bearer)(\s+)([A-Za-z0-9\-._~+/]{8,}=*)/g;

// --- Family 6b: Digest auth credential params --------------------------------
// After a literal `Digest ` followed by a param shape, replace the values of
// the params that ARE credentials/proofs (username, nonce, cnonce, opaque,
// response, userhash) and keep realm/algorithm/qop/nc/uri so the failure
// stays diagnosable. The param-shape requirement means the word "digest" in
// ordinary prose never triggers this.
const DIGEST_HEADER_RE = /\bDigest\s+[^\n]*/g;
const DIGEST_PARAM_RE =
  /\b(username|nonce|cnonce|opaque|response|userhash)(\s*=\s*)("[^"]*"|[^\s,]*)/gi;

// --- Family 7: credentials in a URL query string -----------------------------
// The KEY NAME and the rest of the URL survive; only the value is replaced.
// The value stops at `&` or whitespace, so `?a=1&token=x&b=2` keeps `a=1`
// and `b=2`. Keys NOT in this list (auth_flow, expires, page, …) never
// match. Longest alternates first so `sig` never bites a prefix of
// `signature`.
const QUERY_CREDENTIAL_RE =
  /([?&])(x-amz-signature|x-amz-credential|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|access[_-]?key|api[_-]?key|apikey|signature|passphrase|password|passwd|credential|secret|token|pass|pwd|sig|key)(?![A-Za-z])(=)([^&\s]+)/gi;

// Authorization scheme words that are NOT secrets themselves. The keyed
// family must not consume them as the VALUE of `Authorization:` — they are
// the only thing telling the operator what kind of auth failed, and the
// scheme-specific detectors own their credential part.
const AUTH_SCHEME_WORDS = new Set([
  'basic', 'bearer', 'digest', 'negotiate', 'ntlm', 'oauth', 'aws4-hmac-sha256',
]);

function isFixedPoint(raw: string): boolean {
  return raw.startsWith(REDACTED_PREFIX);
}

class Accum {
  count = 0;
  kinds = new Set<string>();
  add(kind: string): void { this.count++; this.kinds.add(kind); }
}

export function redactFreeText(input: string): FreetextRedactionResult {
  if (typeof input !== 'string') {
    throw new TypeError('redactFreeText: input must be a string');
  }
  const acc = new Accum();

  let out = input;

  // URI credentials BEFORE vendor/keyed families: a token embedded in a URI
  // userinfo is gone entirely once the userinfo is redacted.
  out = out.replace(URI_CREDENTIAL_RE, (m, scheme: string, user: string, pass: string) => {
    if ((user + ':' + pass).includes(REDACTED_PREFIX)) return m;
    acc.add('uri_credential');
    return `${scheme}${REPLACEMENT('uri_credential')}@`;
  });

  // Percent-encoded userinfo (separator `%3A`) — same redaction, same kind:
  // an encoded password is not less secret than a decoded one.
  out = out.replace(
    URI_ENCODED_CREDENTIAL_RE,
    (m, scheme: string, user: string, pass: string) => {
      if ((user + pass).includes(REDACTED_PREFIX)) return m;
      acc.add('uri_credential');
      return `${scheme}${REPLACEMENT('uri_credential')}@`;
    },
  );

  // Basic auth BEFORE keyed pairs: otherwise KEYED_RE consumes just the word
  // `Basic` as the value and leaves the credential blob exposed.
  out = out.replace(BASIC_AUTH_RE, (m, blob: string) => {
    if (blob.startsWith(REDACTED_PREFIX)) return m;
    acc.add('basic_auth');
    return REPLACEMENT('basic_auth');
  });

  // Bearer BEFORE keyed pairs (same reason as Basic): otherwise the keyed
  // family eats the word `Bearer` as the value and leaves the token live.
  // The scheme word is kept on purpose.
  out = out.replace(BEARER_AUTH_RE, (_m, scheme: string, ws: string, tok: string) => {
    if (isFixedPoint(tok)) return _m;
    acc.add('bearer_token');
    return `${scheme}${ws}${REPLACEMENT('bearer_token')}`;
  });

  // Digest BEFORE keyed pairs; only credential-bearing param values go.
  // Process the whole `Digest <params>` region so later params in the same
  // header are covered, not just the first one.
  out = out.replace(DIGEST_HEADER_RE, (m) => {
    if (!m.includes('=')) return m;
    let touched = false;
    const inner = m.replace(DIGEST_PARAM_RE, (pm, key: string, eq: string, val: string) => {
      if (isFixedPoint(val)) return pm;
      touched = true;
      acc.add('digest_auth');
      return `${key}${eq}${REPLACEMENT('digest_auth')}`;
    });
    if (!touched) return m;
    return inner;
  });

  // Query-string credentials BEFORE keyed pairs: KEYED_RE's value class
  // allows `&`, so it would swallow the rest of the query after the first
  // `?token=`. Here the key name and `&…` continuations survive.
  out = out.replace(
    QUERY_CREDENTIAL_RE,
    (_m, lead: string, key: string, eq: string, val: string) => {
      if (isFixedPoint(val)) return _m;
      acc.add('query_credential');
      return `${lead}${key}${eq}${REPLACEMENT('query_credential')}`;
    },
  );
  for (const p of VENDOR_PATTERNS) {
    out = out.replace(p.re, () => { acc.add(p.kind); return REPLACEMENT(p.kind); });
  }

  out = out.replace(KEYED_RE, (_m, _key, sep: string, rawValue: string) => {
    if (isFixedPoint(rawValue)) return _m; // already redacted — no re-count
    if (AUTH_SCHEME_WORDS.has(rawValue.toLowerCase())) return _m;
    acc.add('keyed_value');
    return `${_key}${sep}${REPLACEMENT('keyed_value')}`;
  });

  out = out.replace(PROSE_RE, (m, rawValue: string) => {
    if (isFixedPoint(rawValue)) return m;
    acc.add('prose_secret');
    return m.slice(0, m.length - rawValue.length) + REPLACEMENT('prose_secret');
  });

  return {
    text: out,
    applied: acc.count > 0,
    count: acc.count,
    kinds: [...acc.kinds].sort(),
  };
}
