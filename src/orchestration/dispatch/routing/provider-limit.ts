// src/orchestration/dispatch/routing/provider-limit.ts — provider-LIMIT detection + the
// provider-guard cooldown file (T07 provider failover). Erasable types only.
//
// Two halves, both small and deterministic:
//   1. detectProviderLimit(text): PURE. Recognises 429 / usage limit / limit_reached / quota /
//      rate limit in a pane tail or a leaf lifecycle report and, when the text carries one,
//      parses the reset time (the pi footer `codex 0% ↻ 14m`, `resets in 2h 5m`, ...).
//   2. cooldown IO: the SAME file contract as scripts/orch/provider-guard.sh —
//      var/provider-guard/<glm|codex|anthropic>.cooldown holds the epoch SECOND until which
//      spawning on that provider is paused; events.log gets one audit line per write.
//      Cooldowns only ever EXTEND (a shorter write never shortens a live cooldown).
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from '#src/config/env.ts';

/** Rate limiting and unverified usage-limit text use a short 3-minute backoff. */
export const DEFAULT_RATE_LIMIT_COOLDOWN_SEC = 3 * 60;
/** Safety margin added to a verified usage reset time: the provider's clock is not ours. */
export const RESET_MARGIN_SEC = 30;
/** A parsed reset beyond this is treated as unparseable noise and the default applies. */
export const MAX_PARSED_RESET_SEC = 7 * 24 * 3600;
/** Only the tail of a pane is evidence of a CURRENT stall; older scrollback may be a leaf reading code. */
export const LIMIT_TAIL_LINES = 60;

export type ProviderLimitKind = 'http_429' | 'usage_limit' | 'limit_reached' | 'quota' | 'rate_limit';

export interface ProviderLimitDetection {
  kind: ProviderLimitKind;
  /** The matching line, trimmed and bounded (never a pane dump). */
  line: string;
  /** Seconds until reset named by the provider footer/message, or null when unknown. */
  resetSeconds: number | null;
  /** Evidence source; null means use the explicitly marked cooldown fallback. */
  resetSource: 'provider_footer' | 'limit_message' | null;
}

const MAX_LINE = 240;

// Ordered: the first matching line decides `kind`. Each pattern is deliberately CONTEXTUAL so a
// leaf merely reading code that mentions "quota" or line "429" is not read as a stall.
const PATTERNS: readonly { kind: ProviderLimitKind; re: RegExp }[] = [
  { kind: 'limit_reached', re: /limit[_ -]?reached/i },
  { kind: 'usage_limit', re: /usage[_ -]?limit/i },
  { kind: 'http_429', re: /(?:\b(?:http|status|error|code|response)\b[^\n]{0,24}\b429\b|\b429\b[^\n]{0,40}\b(?:too many|rate|limit|quota|request|error|code))/i },
  { kind: 'quota', re: /(?:\b(?:exceeded|exhausted|insufficient|out of)\b[^\n]{0,24}\bquota\b|\bquota\b[^\n]{0,24}\b(?:exceeded|exhausted|reached|limit|insufficient))/i },
  { kind: 'rate_limit', re: /(?:rate[_ -]?limit|too many requests|速率限制)/i },
];

const UNIT_SECONDS: Record<string, number> = {
  d: 86400, day: 86400, days: 86400,
  h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600,
  m: 60, min: 60, mins: 60, minute: 60, minutes: 60,
  s: 1, sec: 1, secs: 1, second: 1, seconds: 1,
};

// A duration run: `2h 5m`, `14m`, `1 hour 30 minutes`, `45s`.
const DURATION_RUN = '((?:\\d+\\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?=\\d|\\b)[\\s,]*(?:and\\s+)?)+)';
// Reset introducers: the pi footer glyph, "resets in", "try again in", "retry after", "available again in".
const RESET_RE = new RegExp(`(?:↻|resets?\\s+(?:in|after)|try\\s+again\\s+in|retry\\s+(?:in|after)|available\\s+(?:again\\s+)?in|reset\\s*[:=]?)\\s*${DURATION_RUN}`, 'gi');
// Provider-guard's Codex HUD also emits `codex 74% 2h18m` without a reset label.
const CODEX_FOOTER_RE = new RegExp(`\\bcodex\\s+\\d{1,3}%\\s+(?:↻\\s*)?${DURATION_RUN}`, 'gi');

function durationSeconds(run: string): number {
  let total = 0;
  const re = /(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?=\d|\b)/gi;
  for (let m = re.exec(run); m !== null; m = re.exec(run)) {
    total += Number(m[1]) * (UNIT_SECONDS[m[2]!.toLowerCase()] ?? 0);
  }
  return total;
}

function parseResetEvidence(text: string): { seconds: number; source: 'provider_footer' | 'limit_message' } | null {
  let best: { seconds: number; source: 'provider_footer' | 'limit_message'; index: number } | null = null;
  for (const [re, source] of [[CODEX_FOOTER_RE, 'provider_footer'], [RESET_RE, 'limit_message']] as const) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const seconds = durationSeconds(m[1]!);
      const evidenceSource = source === 'limit_message' && m[0]!.startsWith('↻') ? 'provider_footer' : source;
      if (seconds > 0 && seconds <= MAX_PARSED_RESET_SEC && (best === null || m.index >= best.index)) {
        best = { seconds, source: evidenceSource, index: m.index };
      }
    }
  }
  return best === null ? null : { seconds: best.seconds, source: best.source };
}

/** PURE. Null when the text names no provider limit. Scans only the last LIMIT_TAIL_LINES lines. */
export function detectProviderLimit(text: string): ProviderLimitDetection | null {
  if (typeof text !== 'string' || text.trim().length === 0) return null;
  const lines = text.split(/\r?\n/).slice(-LIMIT_TAIL_LINES);
  // Last matching line wins: the freshest evidence in the tail.
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (line.length === 0) continue;
    for (const { kind, re } of PATTERNS) {
      if (re.test(line)) {
        const parsedReset = parseResetEvidence(lines.join('\n'));
        // Rate-limit leaves often display the weekly Codex HUD window. It is not a retry-after;
        // do not let a footer over ten minutes turn a transient rate limit into a weekly stall.
        const reset = (kind === 'http_429' || kind === 'rate_limit') && parsedReset !== null && parsedReset.seconds > 10 * 60
          ? null : parsedReset;
        return { kind, line: line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line, resetSeconds: reset?.seconds ?? null, resetSource: reset?.source ?? null };
      }
    }
  }
  return null;
}

/** Usage-window data is trusted only when the provider usage endpoint explicitly says the limit is reached. */
export interface ProviderUsageLimitStatus { limitReached: boolean; resetAt?: number | null }

function configuredRateLimitCooldown(): number {
  const configured = env.providerPolicy.rateLimitCooldownSeconds;
  return configured !== undefined && Number.isInteger(configured) && configured >= 120 && configured <= 300
    ? configured : DEFAULT_RATE_LIMIT_COOLDOWN_SEC;
}

/**
 * Rate limits/429s always use a short configurable backoff; pane footers often show a weekly
 * window unrelated to the transient error. Usage-limit text is also short unless a trusted
 * usage query explicitly confirms limit_reached and supplies its epoch reset_at.
 */
export function cooldownTtlSeconds(
  d: Pick<ProviderLimitDetection, 'kind' | 'resetSeconds'>,
  usage?: ProviderUsageLimitStatus | null,
  nowSec = Math.floor(Date.now() / 1000),
): number {
  if (d.kind === 'http_429' || d.kind === 'rate_limit') return configuredRateLimitCooldown();
  if (usage?.limitReached === true && Number.isFinite(usage.resetAt) && usage.resetAt! > nowSec) {
    return Math.min(MAX_PARSED_RESET_SEC, Math.floor(usage.resetAt! - nowSec)) + RESET_MARGIN_SEC;
  }
  return configuredRateLimitCooldown();
}

// --- provider-guard cooldown files ----------------------------------------------------------

/** harness provider id -> provider-guard.sh name. Unknown providers have no cooldown file. */
export function guardNameOf(provider: string): 'glm' | 'codex' | 'anthropic' | null {
  switch (provider) {
    case 'zai-coding-cn': return 'glm';
    case 'openai-codex': return 'codex';
    case 'anthropic': return 'anthropic';
    default: return null;
  }
}

/** var/provider-guard under the repo root (same location provider-guard.sh uses). Tests inject `dir`. */
export function providerGuardDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../../../../var/provider-guard');
}

export interface CooldownDeps {
  dir?: string;
  nowSec?: () => number;
  /** Optional injected, trusted result from codex-usage.sh / the provider-equivalent usage probe. */
  usageStatus?: (provider: string) => ProviderUsageLimitStatus | null;
}

const nowSecOf = (d: CooldownDeps): number => (d.nowSec ?? (() => Math.floor(Date.now() / 1000)))();

/** Epoch second until which `provider` is paused; 0 when none (or no file / unreadable). */
export function cooldownUntil(provider: string, deps: CooldownDeps = {}): number {
  const g = guardNameOf(provider);
  if (g === null) return 0;
  try {
    const n = Number(fs.readFileSync(path.join(deps.dir ?? providerGuardDir(), `${g}.cooldown`), 'utf8').trim());
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch { return 0; }
}

export function isCoolingDown(provider: string, deps: CooldownDeps = {}): boolean {
  return cooldownUntil(provider, deps) > nowSecOf(deps);
}

const USAGE_STATUS_CACHE_MS = 30_000;
const usageStatusCache = new Map<string, { checkedAt: number; status: ProviderUsageLimitStatus | null }>();

export function providerUsageLimitStatus(provider: string, deps: CooldownDeps = {}): ProviderUsageLimitStatus | null {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../');
  if (deps.usageStatus !== undefined) {
    try { return deps.usageStatus(provider); } catch { return null; }
  }
  const script = provider === 'openai-codex' ? path.join(root, 'scripts/orch/codex-usage.sh') : null;
  if (script === null || !fs.existsSync(script)) return null;
  const cached = usageStatusCache.get(provider);
  if (cached !== undefined && Date.now() - cached.checkedAt < USAGE_STATUS_CACHE_MS) return cached.status;
  let status: ProviderUsageLimitStatus | null = null;
  try {
    const output = execFileSync('bash', [script], { encoding: 'utf8', timeout: 25_000, stdio: ['ignore', 'pipe', 'ignore'] });
    const limitReached = /\blimit_reached=True\b/.test(output);
    const resetMatch = /\breset_at=(\d+)\b/.exec(output);
    status = { limitReached, resetAt: resetMatch === null ? null : Number(resetMatch[1]) };
  } catch { status = null; }
  usageStatusCache.set(provider, { checkedAt: Date.now(), status });
  return status;
}

export function providerCooldownTtlSeconds(provider: string, detection: ProviderLimitDetection, deps: CooldownDeps = {}): number {
  let usage: ProviderUsageLimitStatus | null = null;
  if (detection.kind === 'usage_limit' || detection.kind === 'limit_reached' || detection.kind === 'quota') {
    usage = providerUsageLimitStatus(provider, deps);
  }
  return cooldownTtlSeconds(detection, usage, nowSecOf(deps));
}

export interface CooldownWrite { guard: string; until: number; ttlSeconds: number; extended: boolean }

/** Writes the cooldown (provider-guard.sh note-error semantics). Never shortens a live cooldown. Null for providers with no guard name. */
export function noteProviderLimit(provider: string, ttlSeconds: number, reason: string, deps: CooldownDeps = {}): CooldownWrite | null {
  const g = guardNameOf(provider);
  if (g === null) return null;
  const dir = deps.dir ?? providerGuardDir();
  const now = nowSecOf(deps);
  const requested = now + Math.max(1, Math.floor(ttlSeconds));
  const current = cooldownUntil(provider, deps);
  const until = Math.max(requested, current);
  fs.mkdirSync(dir, { recursive: true });
  if (until !== current) fs.writeFileSync(path.join(dir, `${g}.cooldown`), `${until}\n`);
  const safeReason = reason.replace(/[\r\n]+/g, ' ').slice(0, 200);
  fs.appendFileSync(path.join(dir, 'events.log'), `${new Date(now * 1000).toISOString().replace(/\.\d+Z$/, 'Z')} ${g} ${safeReason}\n`);
  return { guard: g, until, ttlSeconds: until - now, extended: until !== current };
}
