// harness/communication/pane-output-source.ts — harness-owned observation of
// protocol messages printed in a child's pane.
//
// This observes what the child PRINTED. It does not prove that the child alone
// authored those bytes: a trusted parent with Herdr access could write into the
// pane. The accepted trust model excludes silent/accidental fabrication, not a
// determined parent.
//
// US014-T48: this module also owns the PROVIDER-FAILURE classification of pane
// output and the bounded LAUNCH-LIVENESS observation. The recorded incidents
// (:140/:142 `429 code 1302 您的账户已达到速率限制`, :110 GLM and :147 codex
// `auth unavailable`) all died INSIDE the pane while the Store recorded the
// task `started` — because nothing classified pane bytes into lifecycle
// telemetry. observeLaunchLiveness is the seam the launch path runs BEFORE a
// child may be recorded `started`; classifyProviderFailure is the pure
// vocabulary both the launch path and the backpressure guard read.

// S-SDK-RUNTIME-GATEWAY STEP 2a: paneRead now goes through the RuntimeGateway
// port instead of importing herdr-cli.ts's paneRead directly. `readPane`
// stays the injectable seam BOTH functions below already had (tests / other
// callers keep working unchanged); a NEW `runtime` option is additive, and
// the default — when neither is supplied — is `new HerdrRuntimeGateway()`
// (module-scope singleton, built with no options) at the SAME place the
// bare `paneRead` import used to serve as the default: behaviour-identical,
// including bin/timeoutMs defaults (HerdrRuntimeGateway with no options
// passes `{bin: undefined, timeoutMs: undefined}` through, which resolves to
// the exact same DEFAULT_HERDR_BIN/DEFAULT_TIMEOUT_MS paneRead used itself).
import type { AgentReadOptions, RuntimeGateway } from '#src/runtime/ports/runtime-gateway.ts';
import { HerdrRuntimeGateway } from '#src/runtime/herdr/herdr-gateway.ts';
import type { IntercomMessage, IntercomSource } from '#src/orchestration/schedule/ports.ts';
import { parseAdmission, parseCompletion, parseProgress } from './intercom.ts';

export const PANE_OUTPUT_POLL_MS = 1_000;

export type PaneReadAdapter = (paneId: string, opts?: AgentReadOptions) => Promise<string>;

// The default RuntimeGateway: built once, with no options, exactly matching
// what a bare `paneRead` import resolved to (DEFAULT_HERDR_BIN,
// DEFAULT_TIMEOUT_MS). Neither function below constructs its own gateway.
const defaultRuntimeGateway: RuntimeGateway = new HerdrRuntimeGateway();

// --- US014-T48: provider-failure telemetry ---------------------------------

/**
 * The named causes a pane death can carry. Provider-level causes feed the
 * T42 backpressure guard DIRECTLY (structured Store fields, not text patterns):
 * a `child_failed` carrying one of these is proof the ROUTE was dead.
 * `early_exit` is the generic cause: the child died (or never spoke) for a
 * reason the pane output does not name.
 */
export const PROVIDER_FAILURE_CAUSES = [
  'provider_rate_limited',
  'provider_auth_unavailable',
] as const;

export type ProviderFailureCause = (typeof PROVIDER_FAILURE_CAUSES)[number];

/** Failure evidence is one bounded line, never a pane dump. */
export const MAX_FAILURE_LINE_BYTES = 256;

// C1 types-split: PaneProviderFailure is declared in types.ts (LaunchLiveness-
// Outcome carries it across the intercom boundary); this shim keeps every
// importer — inside and outside the module — unchanged. Type-only, zero
// runtime change.
export type { PaneProviderFailure } from './types.ts';
import type { PaneProviderFailure } from './types.ts';

const RATE_LIMIT_RE =
  /(?:^|\D)(?:429|1302)(?!\d)|\brate[ _-]?limit(?:ed|s)?\b|\btoo\s+many\s+requests\b|您的账户已达到速率限制/i;
const AUTH_FAILURE_RE =
  /\bauth(?:entication)?\s+(?:unavailable|failed|error)\b|\bunauthori[sz]ed\b|\b401\b(?!\d)|\binvalid\s+(?:api\s+)?key\b|\bnot\s+logged\s+in\b|\blogin\s+required\b/i;

const boundedFailureLine = (raw: string): string => {
  const oneLine = raw.replace(/[\r\n]+/g, ' ').trim();
  return oneLine.length <= MAX_FAILURE_LINE_BYTES ? oneLine : oneLine.slice(0, MAX_FAILURE_LINE_BYTES);
};

const providerCodeOf = (line: string, cause: ProviderFailureCause): string | null => {
  // The provider body code (e.g. GLM's `code 1302`) is the sharper evidence;
  // fall back to the HTTP status token the line itself carries.
  if (cause === 'provider_rate_limited') {
    const body = line.match(/\bcode\s*[:=]?\s*(\d{3,4})\b/i);
    if (body !== null) return body[1]!;
    const http = line.match(/(?<!\d)(429)(?!\d)/);
    return http === null ? null : http[1]!;
  }
  const http = line.match(/(?<!\d)(401)(?!\d)/);
  return http === null ? null : http[1]!;
};

/**
 * Classify pane output for a provider-level death. PURE: no I/O, no Store.
 * Returns the FIRST matching line's classification, or null when nothing in
 * the text names a provider-level failure. Task-level failures ("tests failed
 * after patch") deliberately do not match.
 */
export function classifyProviderFailure(text: string): PaneProviderFailure | null {
  if (typeof text !== 'string' || text.trim().length === 0) return null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (RATE_LIMIT_RE.test(line)) {
      const cause: ProviderFailureCause = 'provider_rate_limited';
      return { cause, provider_code: providerCodeOf(line, cause), line: boundedFailureLine(line) };
    }
    if (AUTH_FAILURE_RE.test(line)) {
      const cause: ProviderFailureCause = 'provider_auth_unavailable';
      return { cause, provider_code: providerCodeOf(line, cause), line: boundedFailureLine(line) };
    }
  }
  return null;
}

/**
 * pi-hooks Lane 3: classify a REAL HTTP status (from pi's
 * `after_provider_response` hook, carried by a `PROVIDER_FAILURE` line) into
 * the same cause vocabulary classifyProviderFailure() infers from pane prose.
 * PURE. 429 is rate limiting; 401/403 are auth failure. Any other status
 * (e.g. a 5xx) names no provider-level cause in this vocabulary and returns
 * null: it is still recorded as evidence, but it is not a route-dead cause.
 */
export function providerFailureCauseOfStatus(status: number): ProviderFailureCause | null {
  if (status === 429) return 'provider_rate_limited';
  if (status === 401 || status === 403) return 'provider_auth_unavailable';
  return null;
}

// --- US014-T48: the launch-liveness observation -----------------------------

export const LAUNCH_LIVENESS_WINDOW_MS = 30_000;
export const LAUNCH_LIVENESS_POLL_MS = 1_000;

/** Hard ceiling for the `--liveness-window-ms` operator input. */
export const LAUNCH_LIVENESS_MAX_WINDOW_MS = 600_000;

export type { LaunchLivenessOutcome } from './types.ts';
import type { LaunchLivenessOutcome } from './types.ts';

export interface LaunchLivenessOptions {
  /** Observation budget in ms; 0 means one read. Default 30_000. */
  windowMs?: number;
  /** Poll cadence; bounded by the remaining window. Default min(1_000, window). */
  pollMs?: number;
  readPane?: PaneReadAdapter;
  /** S-SDK-RUNTIME-GATEWAY: injectable RuntimeGateway; `readPane` wins when both are given. Defaults to `defaultRuntimeGateway`. */
  runtime?: RuntimeGateway;
  /**
   * Live-pane check used ONLY to classify a pane read failure: a failed read
   * plus an absent pane is a dead child; a failed read alone is never death
   * evidence (it may be a transient runtime error).
   */
  paneAlive?: () => Promise<boolean>;
  /** Admission lines for a different task id are not this child's evidence. */
  expectTaskId?: string;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  ms <= 0
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        // NOT unref'd: see the note on the poll timer in createPaneOutputSource.
        const timer = setTimeout(resolve, ms);
        timer.unref?.();
      });

interface ProtocolEvidence {
  message_kind: 'admission' | 'progress' | 'completion';
  task_id: string | null;
}

const isExpectedTask = (task_id: string, expectTaskId?: string): boolean =>
  expectTaskId === undefined || task_id === expectTaskId;

const protocolEvidenceOf = (line: string, expectTaskId?: string): ProtocolEvidence | null => {
  const completion = parseCompletion(line);
  if (completion !== null) {
    return isExpectedTask(completion.task_id, expectTaskId)
      ? { message_kind: 'completion', task_id: completion.task_id }
      : null;
  }
  const progress = parseProgress(line);
  if (progress !== null) {
    return isExpectedTask(progress.task_id, expectTaskId)
      ? { message_kind: 'progress', task_id: progress.task_id }
      : null;
  }
  // Admission parsing is intentionally attempted only on a whole line: a
  // transcript QUOTING an admission marker is not a protocol line.
  if (/^\s*[^\s]+\s+ADMISSION(?:\s|$)/.test(line)) {
    let task_id: string | null = null;
    try {
      task_id = parseAdmission(line).task_id;
    } catch {
      task_id = null; // a malformed admission still proves the child spoke
    }
    if (task_id !== null && !isExpectedTask(task_id, expectTaskId)) return null;
    return { message_kind: 'admission', task_id };
  }
  return null;
};

/**
 * Bounded observation of a freshly launched child's pane. The launch path runs
 * this BEFORE recording `started`: only a protocol line confirms the child is
 * alive (:110/:147 recorded agents that never ran). A provider-failure line is
 * confirmed only when output goes STABLE with it pending — a brief that merely
 * quotes a failure string keeps producing output and is never treated as a
 * death. Zero output at expiry is recorded as exactly that (an honest
 * unknown), never as a completion and never as liveness.
 */
export async function observeLaunchLiveness(
  paneId: string,
  options: LaunchLivenessOptions = {},
): Promise<LaunchLivenessOutcome> {
  if (!paneId) throw new TypeError('observeLaunchLiveness: paneId required');
  const windowMs = options.windowMs ?? LAUNCH_LIVENESS_WINDOW_MS;
  const pollMs = Math.min(options.pollMs ?? LAUNCH_LIVENESS_POLL_MS, windowMs);
  const gateway = options.runtime ?? defaultRuntimeGateway;
  const read: PaneReadAdapter = options.readPane ?? ((paneId, opts) => gateway.readAgentOutput(paneId, opts));
  const clock = options.clock ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const deadline = clock() + windowMs;
  const seen = new Set<string>();
  let observedBytes = 0;
  // A failure candidate awaits confirmation: one more read with NO new line.
  let pending: { failure: PaneProviderFailure; linesSeen: number } | null = null;

  for (;;) {
    let text: string | null = null;
    let readFailed = false;
    try {
      text = await read(paneId, {});
    } catch {
      readFailed = true;
    }
    if (readFailed) {
      if (options.paneAlive !== undefined) {
        let alive = true;
        try {
          alive = await options.paneAlive();
        } catch {
          alive = true; // an unreadable runtime is never evidence of death
        }
        if (!alive) return { kind: 'pane_gone', observed_output_bytes: observedBytes };
      }
      pending = null; // an unreadable cycle cannot confirm output stability
    } else {
      const bytes = Buffer.byteLength(text ?? '', 'utf8');
      observedBytes = Math.max(observedBytes, bytes);
      // Protocol evidence wins inside a batch: a child that has spoken is
      // alive, even if its earlier output contained failure-shaped prose.
      for (const rawLine of (text ?? '').split(/\r?\n/)) {
        if (seen.has(rawLine)) continue;
        seen.add(rawLine);
        const evidence = protocolEvidenceOf(rawLine, options.expectTaskId);
        if (evidence !== null) {
          return {
            kind: 'protocol',
            message_kind: evidence.message_kind,
            task_id: evidence.task_id,
            line: boundedFailureLine(rawLine),
            observed_output_bytes: observedBytes,
          };
        }
      }
      if (pending !== null && seen.size === pending.linesSeen) {
        // No NEW line appeared since the candidate: the output went stable
        // with a provider-failure line in it. Byte-count alone is not a
        // stability signal (different content can be byte-equal); new lines
        // are what prove the child still produces output.
        return { kind: 'provider_failure', failure: pending.failure, observed_output_bytes: observedBytes };
      }
      const failure = classifyProviderFailure(text ?? '');
      pending = failure === null ? null : { failure, linesSeen: seen.size };
    }
    if (clock() >= deadline) {
      return {
        kind: 'unresolved',
        zero_output: observedBytes === 0,
        observed_output_bytes: observedBytes,
        suspected_provider_failure: pending?.failure ?? null,
      };
    }
    await sleep(Math.max(0, Math.min(pollMs, deadline - clock())));
  }
}

export interface PaneOutputSourceOptions {
  pollMs?: number;
  lines?: number;
  source?: string;
  readPane?: PaneReadAdapter;
  /** S-SDK-RUNTIME-GATEWAY: injectable RuntimeGateway; `readPane` wins when both are given. Defaults to `defaultRuntimeGateway`. */
  runtime?: RuntimeGateway;
  now?: () => number;
  /**
   * How long a MARKER-BEARING line that does not PARSE must stay unchanged
   * before it is believed to be genuinely malformed. See SETTLE below.
   */
  settleMs?: number;
}

function protocolLine(text: string): { task_id: string | null } | null {
  const completion = parseCompletion(text);
  if (completion) return { task_id: completion.task_id };
  const progress = parseProgress(text);
  if (progress) return { task_id: progress.task_id };
  // Admission parsing is intentionally attempted only on a whole line. A
  // transcript quoting an admission/completion marker is not a protocol line.
  if (/^\s*[^\s]+\s+ADMISSION(?:\s|$)/.test(text)) {
    try { return { task_id: parseAdmission(text).task_id }; }
    catch { return { task_id: null }; }
  }
  return null;
}

/**
 * Observe a child's pane as an IntercomSource. The adapter is injectable so
 * tests never invoke a real Herdr process. A read error rejects next(); it is
 * never converted into a completion or a silent null. An open pane with no
 * newly observed protocol line returns null after one bounded poll interval.
 */
export function createPaneOutputSource(
  paneId: string,
  options: PaneOutputSourceOptions = {},
): IntercomSource {
  if (!paneId) throw new TypeError('createPaneOutputSource: paneId required');
  const pollMs = options.pollMs ?? PANE_OUTPUT_POLL_MS;
  const gateway = options.runtime ?? defaultRuntimeGateway;
  const read: PaneReadAdapter = options.readPane ?? ((paneId, opts) => gateway.readAgentOutput(paneId, opts));
  const now = options.now ?? Date.now;
  const seen = new Set<string>();
  // S15-T4 (:101): the last segment of a pane snapshot is only a LINE if a
  // newline terminates it. Otherwise the writer is mid-write and the segment
  // is a PARTIAL. Emitting it truncates the child's protocol message, and the
  // parser then blames the CHILD for a reader race: the first live default-path
  // spawn recorded `marker_mismatch: admission: missing field 'task_id'` for
  // the text `" S15-START-PROBE ADMISSION provider=openai-codex model=gpt-5.6-luna"`,
  // cut exactly where the poll caught it. A terminal task failure for a healthy
  // child is the worst possible outcome here.
  //
  // An unterminated tail is therefore held back until it is STABLE across two
  // consecutive polls — the same "confirms on stable output" discipline
  // observeLaunchLiveness already uses below. This costs at most one poll of
  // latency for a final line the pane never terminates.
  //
  // RESIDUAL RISK, stated rather than hidden: a writer that pauses longer than
  // one poll interval MID-LINE still yields a stable partial. That is strictly
  // rarer than the unconditional race it replaces, and it is bounded by pollMs.
  let lastTail: string | null = null;
  // Marker-bearing lines that do not parse yet, and when each was first seen.
  const unparsed = new Map<string, number>();
  // With pollMs 0 (tests) this degrades to "unchanged across two observations",
  // which is the same property expressed on the caller's own clock.
  const settleMs = options.settleMs ?? (pollMs === 0 ? 0 : Math.max(5_000, pollMs * 3));

  return {
    async next(filter?: (m: IntercomMessage) => boolean): Promise<IntercomMessage | null> {
      const output = await read(paneId, {
        lines: options.lines,
        source: options.source,
      });
      const segments = output.split(/\r?\n/);
      // `split` always yields a final element; it is a completed line only when
      // the output ended with a newline (then it is the empty string).
      const tail = segments.pop() ?? '';
      const lines = segments;
      if (tail.length > 0) {
        if (tail === lastTail) lines.push(tail); // stable: the writer stopped
        else lastTail = tail;                    // still growing: hold it back
      } else {
        lastTail = null;
      }
      // PRE-PASS: retire every held fragment that a line in THIS snapshot grew
      // into, before anything is emitted. Pi leaves its mid-write frames in the
      // scrollback, so the prefix and the finished line are visible in the same
      // read — and the prefix comes FIRST. Retiring on encounter would emit the
      // truncated one and fail the task before the whole line is ever reached.
      for (const line of lines) {
        const parsed = protocolLine(line);
        if (parsed === null || parsed.task_id === null) continue;
        for (const held of [...unparsed.keys()]) {
          if (line.startsWith(held)) { unparsed.delete(held); seen.add(held); }
        }
      }
      for (const line of lines) {
        const parsed = protocolLine(line);
        if (!parsed || seen.has(line)) continue;
        if (parsed.task_id === null) {
          // SETTLE: the line carries a protocol MARKER but does not PARSE.
          // That is either a genuinely malformed child line (a TASK-level
          // failure worth reporting) or a line Pi is still STREAMING into the
          // pane token by token. The second live probe proved the difference
          // matters: the same brief produced cut points at 67 and then 131
          // characters on two runs — inconsistent with a fixed pane width
          // (measured: this pane returns a 148-char line unwrapped), and
          // consistent with a streamed line observed mid-flight. Accusing a
          // healthy child of malformed output TERMINALLY fails it and reclaims
          // its pane, so the accusation waits until the text stops changing.
          const firstSeenAt = unparsed.get(line);
          if (firstSeenAt === undefined) { unparsed.set(line, now()); continue; }
          if (now() - firstSeenAt < settleMs) continue;
        }
        seen.add(line);
        const message: IntercomMessage = { task_id: parsed.task_id, text: line, at: now() };
        if (filter === undefined || filter(message)) return message;
      }
      if (pollMs > 0) {
        // This timer must NOT be unref'd. While the scheduler awaits pane
        // output it is the only libuv handle the process holds, and an unref'd
        // timer does not keep the event loop alive: node emptied the loop and
        // exited 0 with the await unsettled, before runScheduler could return
        // or print anything. That is the silent scheduler death recorded as
        // ORCH-20260917T170817613Z:44/:45, root cause :74 -- four waves
        // admitted their children and then vanished, recording no started,
        // verify, usage, child_completed or pane_reclaimed. A process waiting
        // on a child it launched is doing its job; staying alive is correct.
        await new Promise<void>((resolve) => {
          setTimeout(resolve, pollMs);
        });
      }
      return null;
    },
    // A pane observation source has no EOF signal. Silence is bounded pacing,
    // not closure and not evidence that the child has stopped.
    closed: (): boolean => false,
  };
}
