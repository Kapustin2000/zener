// src/store/guard/redaction.ts — deterministic, idempotent deep redaction before persistence.
// Secrets must never reach JSONL, quarantine, or error strings.
//
// REDACTION-HARDEN added exactly three pattern
// classes — URI credentials, URI query-parameter credentials, and completed
// `Authorization: Basic` handling — and nothing beyond that fence. Free-text
// heuristics were explicitly NOT approved; do not add them here
//.

// Type compatibility shim; shared public types live in types.ts.
export type { Redactable, RedactionResult } from './types.ts';
import type { Redactable, RedactionResult } from './types.ts';

// Sensitive object keys — the VALUE is redacted recursively at any depth.
const SENSITIVE_KEYS = new Set([
  'api_key', 'apiKey', 'token', 'password', 'secret', 'authorization',
]);

// Sensitive URL query/fragment parameter names (REDACTION-HARDEN). Same
// sensibility as SENSITIVE_KEYS: an enumerated list of well-known sensitive
// names, matched exactly (after a `?`, `&` or `#` boundary) and
// case-insensitively — so `access_token` also covers `accessToken`, `apikey`
// covers `apiKey`, and the compound cloud names match any case. Chosen by
// extension of the object-key set with URL-conventional variants:
//   - OAuth2 token family: token, access_token, refresh_token, id_token,
//     auth_token
//   - API-key spellings: api_key, apikey, api-key
//   - secret family: secret, client_secret, password, pwd
//   - request-signing credentials: signature, sig (Azure SAS),
//     x-amz-signature (AWS SigV4 presigned), x-goog-signature (GCS signed
//     URLs), x-amz-security-token (AWS temporary credentials)
//   - authorization (parity with the object-key set)
// Deliberately NOT included (false-positive fences, rationale in the report):
// bare `key` (lookup/pagination/```?sort=key``` meanings), bare `auth`
// (mode selectors like `?auth=none`), `code`/`state` (overloaded non-credential
// meanings), `session`/`sid`.
const SENSITIVE_QUERY_KEYS = [
  'token', 'access_token', 'refresh_token', 'id_token', 'auth_token',
  'api_key', 'apikey', 'api-key',
  'password', 'pwd',
  'secret', 'client_secret',
  'signature', 'sig', 'x-amz-signature', 'x-goog-signature',
  'x-amz-security-token',
  'authorization',
];

const REPLACEMENT = (kind: string) => `[REDACTED:${kind}]`;

// --- regex pattern classes for string values ---
// Ordered; first match kind wins per scan position. All use global flags.
// The catch-all hex_b64_run is LAST so the precise classes above label and
// absorb their matches first (a 40-char query token is uri_query_credentials,
// not hex_b64_run).
//
// Optional `repl` receives the capture groups (without the full match) and
// returns the replacement text, or null to leave the match untouched (nothing
// counted). Patterns without `repl` replace the whole match with the marker.
//
// Idempotence by construction: every replacement marker is `[REDACTED:...]`,
// and every password/value/blob character class below excludes `[`, so a
// marker can never re-match its own pattern. redact(redact(x)) === redact(x).
interface Pattern { kind: string; re: RegExp; repl?: (groups: string[], offset: number, whole: string) => string | null }

// A `Basic` blob is a credential iff it decodes to printable ASCII containing
// the RFC 7617-mandatory `user-id ":" password` separator. This is what lets
// us catch 12-char blobs (`dXNlcjpwYXNz` = "user:pass") that hex_b64_run's
// >=32 rule misses, while refusing prose like "Basic English" or "Basic 101".
// Deterministic, pure, no I/O.
function isBasicCredential(b64: string): boolean {
  const decoded = Buffer.from(b64, 'base64').toString('utf8');
  return decoded.includes(':') && /^[\x20-\x7E]+$/.test(decoded);
}

// PATH-SHAPED FALSE-POSITIVE FENCE (harness-t-redaction-path-fp, 2026-09-29).
// This REMOVES no detection class and adds none: it narrows the existing
// hex_b64_run catch-all so long repository paths survive byte-exact (the
// 2026-09-29 template backfill found real paths rewritten to
// [REDACTED:hex_b64_run]; fixtures in redaction.test.ts). The fence is STRICT,
// because any run it exempts is an unredacted-secret bypass. A run (already
// restricted by the regex to [A-Za-z0-9+/]) is path-shaped ONLY if ALL hold:
//   1. no `+` or `=` (base64 symbols);
//   2. >= 2 `/` separators and every segment is 1-31 chars (a leading empty
//      segment (absolute path) and a trailing one (`dir/**`) are the only empty ones allowed;
//      a >=32-char segment would itself be secret-length);
//   3. every segment is word-shaped: digits only; a run id
//      (`R<8 digits>T<9 digits>Z<alnum>`); or `^[A-Z]?[a-z][a-z0-9]*$`
//      (lowercase word, at most one leading capital, digits after a letter).
//      Random base64 fails this: mixed case/digits-first segments are rare
//      to pass, and a whole run of them is ~never all word-shaped;
//   4. one of the first two non-empty segments is a known repo/dir root
//      (PATH_ANCHORS). Word-shape alone would exempt random lowercase-base36
//      secrets that contain slashes; the anchor makes that require an exact
//      dir word at the start (probability ~1e-6 per secret).
// Hex runs contain no `/`, so they can never be path-shaped. The structured
// classes above (bearer, basic_auth, uri_*) and the sensitive-key map still
// redact keyed or embedded secrets regardless of shape. Measured FN rates:
// see redaction.test.ts ("measured: ...").
const PATH_ANCHORS = new Set([
  'src', 'packages', 'docs', 'apps', 'tests', 'test', 'lib', 'dist', 'node_modules',
  'run', 'artifacts', 'server', 'routes', 'modules', 'scripts', 'tools', 'kit',
  'tech', 'Users', 'home', 'tmp', 'var', 'etc', 'usr', 'opt', 'cores', 'ideas', 'history',
]);
const RUN_ID_SEGMENT = /^R\d{8}T\d{9}Z[A-Za-z0-9]+$/;
const WORD_SEGMENT = /^[A-Z]?[a-z][a-z0-9]*$/;
function isPathSegment(seg: string): boolean {
  if (seg.length < 1 || seg.length > 31) return false;
  return /^\d+$/.test(seg) || RUN_ID_SEGMENT.test(seg) || WORD_SEGMENT.test(seg);
}
function isPathShapedRun(run: string): boolean {
  if (run.includes('+') || run.includes('=')) return false;
  const segments = run.split('/');
  if (segments.length < 3) return false;
  if (segments[0] === '') segments.shift(); // absolute path
  if (segments[segments.length - 1] === '') segments.pop(); // trailing `/` (glob `dir/**` split)
  if (segments.length < 2) return false;
  if (!segments.every(isPathSegment)) return false;
  return PATH_ANCHORS.has(segments[0] as string) || PATH_ANCHORS.has(segments[1] as string);
}

// Evidence payloads also contain slash-joined prose lists (for example,
// Funding/Correspondence/Processor/...); unlike repository paths they need no
// known root. Keep the fence conservative: every segment must be a normal
// word, at least three segments must be present, and there must be a
// capitalised word. This does not match random base64 runs in the measured
// coverage set, while handling the human-authored lists that are persisted.
const PROSE_SEGMENT = /^[A-Z]?[a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*$/;
function isSlashWordList(value: string): boolean {
  if (value.includes('+') || value.includes('=') || /[\s_[\]{}]/.test(value)) return false;
  const segments = value.split('/');
  return segments.length >= 3 && segments.every((segment) => segment.length <= 31 && PROSE_SEGMENT.test(segment))
    && segments.some((segment) => /^[A-Z]/.test(segment));
}

// Some repository-owned filenames begin with an uppercase, underscore-joined
// title rather than a conventional lowercase path. A long title component can
// look exactly like a credential to hex_b64_run; preserve only the filename
// shape (words, separators, and a known text extension).
const UPPERCASE_REPO_FILE = /^[A-Z][A-Za-z0-9]*(?:_[A-Za-z][A-Za-z0-9]*){3,}\.(?:md|mdx|txt|json|ya?ml)$/;
function isUppercaseRepoFile(value: string): boolean {
  const segments = value.split('/');
  const filename = segments.pop() ?? '';
  if (!UPPERCASE_REPO_FILE.test(filename)) return false;
  const stem = filename.slice(0, filename.lastIndexOf('.'));
  if (!stem.split('_').every((part) => /^[A-Za-z][A-Za-z0-9]*$/.test(part))) return false;
  return segments.every((segment) => isPathSegment(segment));
}

// Glob syntax is outside hex_b64_run's alphabet, so a long brace alternative
// can otherwise be scanned as an independent secret run inside an otherwise
// valid repository path. This whole-value fence is narrower than the run
// fence: it requires a rooted, slash-separated path and explicit glob syntax.
const GLOB_SEGMENT = /^(?:\*|\*\*|\{[A-Za-z0-9_,.-]{1,127}\})$/;
const GLOB_PATH_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,30}$/;
// Word-shape check for a glob segment / brace alternative: split on the
// filename punctuation the segment charset allows, then every part must pass
// the same rule as plain paths (digits, run id, or word). Brace alternatives
// may exceed 31 chars in total (a 40-char all-lowercase word is not secret-like).
function isWordShapedGlobPart(text: string, maxLen: number): boolean {
  if (text.length < 1 || text.length > maxLen) return false;
  return text.split(/[._-]/).every((part) => part === '' || /^\d+$/.test(part) || RUN_ID_SEGMENT.test(part) || WORD_SEGMENT.test(part));
}
function isGlobSegmentWordShaped(segment: string): boolean {
  if (segment === '*' || segment === '**') return true;
  if (segment.startsWith('{')) {
    return segment.slice(1, -1).split(',').every((alt) => isWordShapedGlobPart(alt, 127));
  }
  return isWordShapedGlobPart(segment, 31);
}
function isGlobPath(value: string): boolean {
  if (value.includes('+') || value.includes('=') || /\s/.test(value)) return false;
  const segments = value.split('/');
  if (segments[0] === '') segments.shift();
  if (segments[segments.length - 1] === '') segments.pop();
  if (segments.length < 3 || !segments.some((segment) => GLOB_SEGMENT.test(segment))) return false;
  if (!segments.every((segment) => GLOB_SEGMENT.test(segment) || GLOB_PATH_SEGMENT.test(segment))) return false;
  if (!segments.every(isGlobSegmentWordShaped)) return false;
  const first = segments[0] ?? '';
  const second = segments[1] ?? '';
  return [first, second].some((segment) => {
    if (PATH_ANCHORS.has(segment)) return true;
    return PATH_ANCHORS.has(segment.split('-')[0] ?? '');
  });
}

// TOKEN-LEVEL FENCE (harness-t-redaction-fp3-r2). hex_b64_run matches a
// sub-run of a larger token that `_ . - ,` split (`ZENER_Foo_..._Analysis/programs/
// CORRESPONDENCE` inside `ZENER_Foo_.../programs/CORRESPONDENCE_INDEX.md`), so the
// run-level fences above only see a fragment. The fence is therefore evaluated on
// the enclosing whitespace/comma-delimited token (surrounding brackets/quotes and
// trailing punctuation stripped). The whole token must be benign, so a secret
// glued to prose or underscore words (`word_<secret>_word`) is never exempt.
const LOWER_WORD_SEGMENT = /^[a-z]{2,}(?:-[a-z]{2,})*$/;
function isLowerWordSlashList(token: string): boolean {
  const segments = token.split('/');
  return segments.length >= 3 && segments.every((seg) => seg.length <= 31 && LOWER_WORD_SEGMENT.test(seg));
}
const TITLE_PART = /^(?:[A-Z]+[0-9]*|[A-Z]?[a-z][a-z0-9]*|\d+)$/;
const TEXT_EXT = /\.(?:md|mdx|txt|json|ya?ml)$/;
function isTitledRepoPath(token: string): boolean {
  if (!TEXT_EXT.test(token)) return false;
  const segments = token.split('/');
  if (segments[0] === '') segments.shift();
  if (segments.length < 3) return false;
  return segments.every((seg) => seg.split(/[_.-]/).every((part) => part.length >= 1 && part.length <= 24 && TITLE_PART.test(part)));
}
function isBenignToken(token: string): boolean {
  return isPathShapedRun(token) || isSlashWordList(token) || isLowerWordSlashList(token)
    || isUppercaseRepoFile(token) || isTitledRepoPath(token) || isGlobPath(token);
}
function enclosingToken(whole: string, offset: number, length: number): string {
  let start = offset;
  let end = offset + length;
  while (start > 0 && !/[\s,]/.test(whole[start - 1] as string)) start--;
  while (end < whole.length && !/[\s,]/.test(whole[end] as string)) end++;
  return whole.slice(start, end).replace(/^[{([<"']+/, '').replace(/[})\]>"'.;:!?]+$/, '');
}

const STRING_PATTERNS: Pattern[] = [
  { kind: 'openai_key', re: /sk-[A-Za-z0-9_-]{16,}/g },
  { kind: 'github_token', re: /ghp_[A-Za-z0-9]{20,}/g },
  { kind: 'aws_key', re: /AKIA[0-9A-Z]{16}/g },
  { kind: 'bearer', re: /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g },
  // scheme://user:password@host — the password never reaches disk; scheme and
  // username are preserved for debuggability. The colon separator is REQUIRED,
  // so a bare username ("https://git@github.com/...") and host:port URLs
  // ("https://host:8443/p") — where the only `:` is a port — cannot match.
  {
    kind: 'uri_credentials',
    re: /([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\s/:@]*):([^\s/[\]"'&@]+)@/g,
    repl: (g) => `${g[0]}${g[1]}:${REPLACEMENT('uri_credentials')}@`,
  },
  // Authorization: Basic <base64> (and the bare header-value form). The blob
  // may be far shorter than 32 chars, which is why hex_b64_run cannot catch it.
  // Decode-gated by isBasicCredential; a non-credential blob falls through
  // (returns null) and remains covered by the unchanged later patterns.
  {
    kind: 'basic_auth',
    re: /(Basic\s+)([A-Za-z0-9+/]{4,}={0,2})/g,
    repl: (g) => {
      const encoded = g[1];
      return encoded !== undefined && isBasicCredential(encoded) ? `${g[0]}${REPLACEMENT('basic_auth')}` : null;
    },
  },
  // ?key=value / &key=value / #key=value for SENSITIVE_QUERY_KEYS (the `#`
  // boundary also covers OAuth implicit-flow fragments: "#access_token=...").
  {
    kind: 'uri_query_credentials',
    re: new RegExp(`([?&#])(${SENSITIVE_QUERY_KEYS.join('|')})=([^\\s&#\\[\\]"']+)`, 'gi'),
    repl: (g) => `${g[0]}${g[1]}=${REPLACEMENT('uri_query_credentials')}`,
  },
  {
    kind: 'hex_b64_run',
    // One capture group wrapping the whole alternation: `repl` receives
    // capture groups only (never the full match), so g[0] is the run.
    re: /([A-Fa-f0-9]{32,}|[A-Za-z0-9+/]{32,}={0,2})/g,
    // Path-shaped runs (see isPathShapedRun) are left untouched and uncounted.
    repl: (g, offset, whole) => {
      const run = g[0];
      if (run === undefined) return REPLACEMENT('hex_b64_run');
      if (isPathShapedRun(run) || isBenignToken(enclosingToken(whole, offset, run.length))) return null;
      return REPLACEMENT('hex_b64_run');
    },
  },
];

// A standalone token that is ENTIRELY a base64/hex run of >= 32 chars.
const FULL_RUN_RE = /^([A-Fa-f0-9]{32,}|[A-Za-z0-9+/]{32,}={0,2})$/;

function redactString(s: string, acc: Accum): string {
  // Preserve human-authored slash lists and uppercase repository filenames;
  // keyed values are handled by deep() before this function is reached.
  if (isSlashWordList(s) || isUppercaseRepoFile(s)) return s;
  // Preserve a complete repository glob before scanning its brace alternative.
  if (isGlobPath(s)) return s;
  // Whole-string secret forms (e.g. a key stored as a bare value).
  if (/^sk-[A-Za-z0-9_-]{16,}$/.test(s)) { acc.add('openai_key'); return REPLACEMENT('openai_key'); }
  if (/^ghp_[A-Za-z0-9]{20,}$/.test(s)) { acc.add('github_token'); return REPLACEMENT('github_token'); }
  if (/^AKIA[0-9A-Z]{16}$/.test(s)) { acc.add('aws_key'); return REPLACEMENT('aws_key'); }
  // Same path-shaped fence as the inline hex_b64_run pattern: a whole value
  // that is a multi-segment repo path (e.g. an ownedPaths entry) survives.
  if (FULL_RUN_RE.test(s) && !isPathShapedRun(s)) { acc.add('hex_b64_run'); return REPLACEMENT('hex_b64_run'); }

  let out = s;
  for (const p of STRING_PATTERNS) {
    out = out.replace(p.re, (...args: unknown[]) => {
      const groups = args.slice(1, args.length - 2) as string[];
      const custom = p.repl ? p.repl(groups, args[args.length - 2] as number, args[args.length - 1] as string) : REPLACEMENT(p.kind);
      if (custom === null) return args[0] as string;
      acc.add(p.kind);
      return custom;
    });
  }
  return out;
}

class Accum {
  count = 0;
  kinds = new Set<string>();
  add(kind: string): void { this.count++; this.kinds.add(kind); }
}

function deep(v: Redactable, key: string | null, acc: Accum): Redactable {
  if (v === undefined || v === null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    if (key !== null && SENSITIVE_KEYS.has(key)) {
      // Idempotence: an already-redacted value is a fixed point; do not re-count.
      if (v === REPLACEMENT('keyed_value')) return v;
      acc.add('keyed_value');
      return REPLACEMENT('keyed_value');
    }
    return redactString(v, acc);
  }
  if (Array.isArray(v)) return v.map((x) => deep(x, null, acc));
  if (typeof v !== 'object') return v;
  const object = v as { readonly [k: string]: Redactable };
  const out: { [k: string]: Redactable } = {};
  for (const k of Object.keys(object)) out[k] = deep(object[k], k, acc);
  return out;
}

// Deterministic and idempotent: redact(redact(x)) === redact(x), because every
// replacement marker's character classes exclude `[`, so no marker can
// re-match any pattern (see the Pattern interface note above).
export function redact<T extends Redactable>(value: T): RedactionResult<T> {
  const acc = new Accum();
  const out = deep(value, null, acc) as T;
  return {
    value: out,
    applied: acc.count > 0,
    count: acc.count,
    kinds: [...acc.kinds].sort(),
  };
}

// Guard used before any secret text (e.g. error messages) is persisted or thrown
// into logs: strips known secret shapes.
export function redactText(s: string): string {
  const acc = new Accum();
  return redactString(s, acc);
}
