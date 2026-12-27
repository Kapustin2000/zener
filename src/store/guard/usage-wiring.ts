// harness/events/usage-wiring.ts — US014-T44 (package A6): WIRE the usage
// producer to the launch-only path. Bind a harness launch to the child's Pi
// session and persist REAL `usage_recorded` events — or ONE proven UNKNOWN when
// observation is genuinely impossible. Erasable-types only, Node built-ins only.
//
// WHY THIS EXISTS: harness/events/usage-producer.ts turns a Pi session JSONL
// into schema-valid usage_recorded events, but nothing called it (second
// instance of the IA-005 pattern: a delivered module that was never wired).
// The Store held 44 historical usage_recorded events and ZERO for any launch
// after the producer landed — task-level cost for every dispatched task was
// UNKNOWN by absence, not by measurement. This module is the producer-side
// entry point plus the separately-callable wiring; cli/commands/run.ts is
// owned by US014-T42 and is intentionally NOT edited here (see task report
// for the exact one-line call it needs).
//
// WHAT PI ACTUALLY EXPOSES (verified against real leaf sessions, 2026-09-17):
// - Pi DOES persist provider-reported usage per assistant message (input,
//   output, cacheRead, cacheWrite, reasoning, totalTokens, cost) in the
//   session JSONL under
//   <agentDir>/sessions/--<cwd with / \ : replaced by ->--/<ts>_<sessionId>.jsonl.
//   Per-task token counts are therefore genuinely obtainable for --launch-only
//   children — the child IS a pinned `pi` process (herdr-tab.ts runPinned).
// - Pi does NOT report the child's session id back to the launcher: `herdr
//   pane run` is fire-and-forget, so the launch path never learns <sessionId>.
//   (Session dir also moves if the child overrides it via --session-dir,
//   PI_CODING_AGENT_SESSION_DIR, or settings — pi main.js precedence.)
// BINDING is therefore evidence-based, strongest first, and a failure is
// recorded as a proven UNKNOWN with a named reason — never guessed:
//   1. explicit `piSessionId` (caller learned it out of band);
//   2. the identity-preamble token `run_id=<runId>` required in the child's
//      FIRST user message — the only place identityPreamble legitimately puts
//      it (run.ts/harness scheduler pass the ALREADY-SUPPORTED `identity` to
//      runPinned). A token quoted ANYWHERE ELSE (an orchestrator writing a
//      dispatch brief, a sibling's report, tool output, this module's own
//      caller) is a quote, not a launch: the wave-20260917T181202407Z probe
//      showed the old anywhere-in-file scan binding FOUR unrelated files at
//      once. >1 first-message candidate is REFUSED (ambiguous_binding) —
//      wrong numbers are worse than no numbers;
//   3. the pinned file-pointer prompt `Read <taskCardPath> in full and follow it
//      exactly.` as the EXACT FIRST user message (buildPinnedArgv emits this
//      string as the whole prompt) + session-header cwd match + session start
//      >= `since` — real evidence for launches that predate the preamble
//      wiring; >1 candidate is REFUSED (ambiguous), never guessed.
//
// ACCOUNT-LEVEL QUOTA CAN NEVER BECOME TASK-LEVEL COST — structurally: the
// input surface is a closed allowlist, so quota snapshots, account totals,
// prorated shares, and precomputed costs are REJECTED before anything is read
// or written. No network. Numbers enter ONLY from the child's own session file
// through the producer's classifiers, and cost can only ever be
// APPROXIMATE(pi_rate_table, PRICING_VERSION) or UNKNOWN.
//
// Recording is NOT governing: nothing here feeds a scheduler. Append-only;
// re-running appends a new snapshot (exactly-once is NOT claimed).

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface as readLines } from 'node:readline';
import { produceUsageEvents, unknownUsagePayload, UsageProducerError } from './usage-producer.ts';
import type { StoredEvent, Delivery } from './types.ts';
import type { UnobservableReason, LaunchUsageInput, LaunchUsageResult } from './types.ts';
import { openSessionWriter } from '#src/store/session-writer.ts';
import type { Redactable } from './redaction.ts';

const DELIVERY: Delivery = {
  capability: 'socket_delivered',
  exactly_once: false, // producer re-runs append duplicates — exactly-once NOT claimed
  source_event_id: null,
};

interface ResolvedLaunchUsageInput extends LaunchUsageInput {
  agentId: string;
  hostId: string;
}

// The closed input surface. Anything else — most notably account-level quota
// numbers — is refused BY NAME before any read or write. This is the hard
// boundary for the rule "account-level quota must never become task-level
// cost": there is no field through which such a number could enter.
const LAUNCH_USAGE_INPUT_KEYS: readonly string[] = [
  'runId', 'taskId', 'provider', 'model', 'cwd',
  'sessionId', 'piSessionId', 'taskCardPath', 'since', 'agentId', 'hostId',
  'agentDir', 'piSessionsRoot', 'limit',
];

// Evidence detail strings are bounded like every other Store string (512,
// matching MAX_DECISION_STRING_BYTES) and forced one-line.
const MAX_CONDITION_DETAIL_BYTES = 512;

function boundedOneLine(raw: string, max: number = MAX_CONDITION_DETAIL_BYTES): string {
  const oneLine = raw.replace(/[\r\n]+/g, ' ');
  let bounded = oneLine;
  while (bounded.length > 0 && Buffer.byteLength(bounded, 'utf8') > max) {
    bounded = bounded.slice(0, -1);
  }
  return bounded;
}

function requireBounded(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || /[\r\n]/.test(value)) {
    throw new UsageProducerError(`${field}: required bounded one-line string (<=${max} chars, no newlines)`);
  }
  return value;
}

// Validate + resolve the input contract. Contract violations THROW (programming
// errors must be loud); observation failures do NOT (they record a proven
// UNKNOWN — that is this module's fixed fallback path).
function parseLaunchUsageInput(raw: unknown): ResolvedLaunchUsageInput {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UsageProducerError('input: required object');
  }
  const o = raw as Record<string, unknown>;
  for (const key of Object.keys(o)) {
    if (!LAUNCH_USAGE_INPUT_KEYS.includes(key)) {
      throw new UsageProducerError(
        `input.${key}: unknown field refused (only documented launch fields are accepted; ` +
        'usage numbers must come from the child\'s own session data, never from account-level or prorated inputs)');
    }
  }
  const req = (field: string, max: number): string => requireBounded(o[field], field, max);
  const opt = (field: string, max: number): string | undefined =>
    o[field] === undefined ? undefined : requireBounded(o[field], field, max);
  const resolved: ResolvedLaunchUsageInput = {
    runId: req('runId', 256),
    sessionId: opt('sessionId', 256),
    taskId: req('taskId', 256),
    provider: req('provider', 256),
    model: req('model', 256),
    cwd: req('cwd', 1024),
    piSessionId: opt('piSessionId', 256),
    taskCardPath: opt('taskCardPath', 1024),
    since: opt('since', 64),
    agentId: o.agentId === undefined ? 'harness-cli' : requireBounded(o.agentId, 'agentId', 256),
    hostId: o.hostId === undefined ? 'localhost' : requireBounded(o.hostId, 'hostId', 256),
    agentDir: opt('agentDir', 1024),
    piSessionsRoot: opt('piSessionsRoot', 1024),
  };
  if (o.since !== undefined && Number.isNaN(Date.parse(resolved.since ?? ''))) {
    throw new UsageProducerError('input.since: must be a parseable ISO8601 timestamp');
  }
  if (o.limit !== undefined) {
    if (typeof o.limit !== 'number' || !Number.isInteger(o.limit) || o.limit < 0) {
      throw new UsageProducerError('input.limit: must be a non-negative integer');
    }
    resolved.limit = o.limit;
  }
  return resolved;
}

// --- pi sessions layout (mirrors pi-coding-agent, read-only) -----------------

// pi's default agent dir: $PI_CODING_AGENT_DIR or ~/.pi/agent (config.js
// getAgentDir). The full env name is APP_NAME.toUpperCase() + '_CODING_AGENT_DIR'.
export function defaultAgentDir(): string {
  const env = process.env.PI_CODING_AGENT_DIR;
  return env !== undefined && env.length > 0 ? env : path.join(os.homedir(), '.pi', 'agent');
}

// Mirrors pi's getDefaultSessionDirPath: --<cwd with leading slash stripped and
// / \ : replaced by ->--. Reproduces pi's DEFAULT layout only; a launch that
// overrides its session dir (--session-dir, PI_CODING_AGENT_SESSION_DIR,
// settings) must pass piSessionsRoot explicitly, otherwise binding fails to a
// proven UNKNOWN — never a guess from the wrong directory.
export function piSessionsDirForCwd(agentDir: string, cwd: string): string {
  const resolvedCwd = path.resolve(cwd);
  const safe = `--${resolvedCwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
  return path.join(agentDir, 'sessions', safe);
}

// Newest first. pi names files <ISO-ts with :. → ->_<sessionId>.jsonl, so the
// ISO-ordered prefix makes lexicographic sort chronological. null = the
// directory does not exist (pi persisted nothing here) — absence is evidence,
// not an error to be papered over with an empty match.
function listSessionFiles(root: string): string[] | null {
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  return dirents
    .filter((e) => e.isFile() && e.name.endsWith('.jsonl'))
    .map((e) => path.join(root, e.name))
    .sort()
    .reverse();
}

interface PiSessionHeader {
  id: string;
  timestamp: string | null;
  cwd: string | null;
}

// The session header is the FIRST line; a bounded 4 KiB read is generous.
function readSessionHeader(file: string): PiSessionHeader | null {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(4096);
    const read = fs.readSync(fd, buf, 0, buf.length, 0);
    const firstLine = buf.toString('utf8', 0, read).split('\n', 1)[0];
    let rec: unknown;
    try { rec = JSON.parse(firstLine ?? ''); } catch { return null; }
    if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) return null;
    const o = rec as Record<string, unknown>;
    if (o.type !== 'session') return null;
    return {
      id: typeof o.id === 'string' ? o.id : '',
      timestamp: typeof o.timestamp === 'string' ? o.timestamp : null,
      cwd: typeof o.cwd === 'string' ? o.cwd : null,
    };
  } finally {
    fs.closeSync(fd);
  }
}

// Token containment against the file's FIRST user message — the sibling of
// firstUserMessageIs for the identity-preamble run token. Match the complete
// whitespace-delimited `run_id=...` token, not a prefix: run_id=abc must never
// bind a session carrying run_id=abcdef. The preamble is prepended to the
// pinned prompt, so a genuine launch carries the token there; a transcript
// that merely QUOTES the token in a later message (an orchestrator echoing a
// dispatch, a sibling's report, tool output — the contamination class the
// wave-20260917 probe demonstrated on real sessions) must never bind. Same
// shape as firstUserMessageIs: the first `type:"message"` entry only, and it
// must be the user prompt. An unreadable or oddly-shaped file is non-evidence
// (false), never a match.
function containsWholeToken(text: string, token: string): boolean {
  return text.split(/\s+/).includes(token);
}

async function firstUserMessageContains(file: string, needle: string): Promise<boolean> {
  const rl = readLines({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (line.length === 0 || !line.includes('"message"')) continue;
      let rec: unknown;
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) continue;
      const o = rec as Record<string, unknown>;
      if (o.type !== 'message' || o.message === null || typeof o.message !== 'object' || Array.isArray(o.message)) continue;
      const m = o.message as Record<string, unknown>;
      if (m.role !== 'user') return false; // first message entry was not the user prompt
      const c = m.content;
      const text = typeof c === 'string'
        ? c
        : Array.isArray(c)
          ? (c as unknown[])
            .filter((p): p is Record<string, unknown> =>
              p !== null && typeof p === 'object' && !Array.isArray(p) && (p as Record<string, unknown>).type === 'text')
            .map((p) => (typeof p.text === 'string' ? p.text : ''))
            .join('')
          : '';
      return containsWholeToken(text, needle);
    }
  } catch {
    return false;
  }
  return false;
}

// Streaming exact match against the file's FIRST user message. The pinned
// prompt is, by construction, the first user message of the launched child's
// session (buildPinnedArgv → herdr pane run → pi). Exact equality — never a
// substring search: a session that merely QUOTES the pointer sentence (an
// orchestrator echoing a dispatch, a leaf whose transcript carries tool output
// containing it — a false-positive class observed in this repo's real
// transcripts, 2026-09-17) must never bind. An unreadable or oddly-shaped file
// is non-evidence (false), never a match.
async function firstUserMessageIs(file: string, expected: string): Promise<boolean> {
  const rl = readLines({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (line.length === 0 || !line.includes('"message"')) continue;
      let rec: unknown;
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) continue;
      const o = rec as Record<string, unknown>;
      if (o.type !== 'message' || o.message === null || typeof o.message !== 'object' || Array.isArray(o.message)) continue;
      const m = o.message as Record<string, unknown>;
      if (m.role !== 'user') return false; // first message entry was not the user prompt
      const c = m.content;
      const text = typeof c === 'string'
        ? c
        : Array.isArray(c)
          ? (c as unknown[])
            .filter((p): p is Record<string, unknown> =>
              p !== null && typeof p === 'object' && !Array.isArray(p) && (p as Record<string, unknown>).type === 'text')
            .map((p) => (typeof p.text === 'string' ? p.text : ''))
            .join('')
          : '';
      return text === expected;
    }
  } catch {
    return false;
  }
  return false;
}

type Binding =
  | { kind: 'bound'; files: string[] }
  | { kind: 'unbound'; reason: UnobservableReason; detail: string };

async function bindSessionFiles(args: {
  root: string;
  cwd: string; // resolved
  runId: string;
  piSessionId?: string;
  taskCardPath?: string;
  since?: string;
}): Promise<Binding> {
  const files = listSessionFiles(args.root);
  if (files === null) {
    return {
      kind: 'unbound', reason: 'session_dir_missing',
      detail: `no pi sessions directory for this cwd: ${args.root} ` +
        '(pi persisted nothing here, or the child overrides its session dir)',
    };
  }
  // 1. Explicit session id — caller-supplied, strongest.
  if (args.piSessionId !== undefined) {
    const suffix = `_${args.piSessionId}.jsonl`;
    const matches = files.filter((f) => f.endsWith(suffix));
    if (matches.length === 0) {
      return {
        kind: 'unbound', reason: 'session_not_found',
        detail: `no pi session file named *${suffix} under ${args.root}`,
      };
    }
    return { kind: 'bound', files: matches };
  }
  // 2. Identity-preamble token — run-unique evidence, but ONLY in the child's
  //    FIRST user message (where identityPreamble places it by construction).
  //    An anywhere-in-file scan is contamination: it binds transcripts that
  //    merely quote the token (orchestrator brief, sibling report, tool
  //    output), aggregating other agents' cost into this task. More than one
  //    first-message candidate is ambiguity, not a guess: the honest outcome
  //    is a proven UNKNOWN naming the refusal.
  const runToken = `run_id=${args.runId}`;
  const byRunToken: string[] = [];
  for (const f of files) {
    if (await firstUserMessageContains(f, runToken)) byRunToken.push(f);
  }
  if (byRunToken.length === 1) return { kind: 'bound', files: byRunToken };
  if (byRunToken.length > 1) {
    return {
      kind: 'unbound', reason: 'ambiguous_binding',
      detail: `${byRunToken.length} pi sessions carry ${runToken} in their first user message; ` +
        'refusing to guess which child is which (pass piSessionId, or use a run-unique identity)',
    };
  }
  // 3. Do not use taskCardPath as a fallback binding key when it came from a
  //    persisted Store record. Redaction may have replaced part of that path,
  //    so matching the destroyed value can never identify the child's original
  //    first prompt. A runPinned identity preamble (or explicit piSessionId)
  //    is the durable binding evidence; without it, fail closed.
  //    Keep the legacy plain-path fallback only for direct callers whose input
  //    was not passed through Store redaction. This preserves compatibility
  //    without treating a redaction marker as launch evidence.
  const briefWasRedacted = args.taskCardPath?.includes('[REDACTED:') ?? false;
  if (args.taskCardPath !== undefined && !briefWasRedacted) {
    const prompt = `Read ${args.taskCardPath} in full and follow it exactly.`;
    const sinceMs = args.since === undefined ? null : Date.parse(args.since);
    const candidates: string[] = [];
    for (const f of files) {
      if (!(await firstUserMessageIs(f, prompt))) continue;
      const header = readSessionHeader(f);
      if (header === null) continue; // not a pi session file
      if (header.cwd !== null && header.cwd !== args.cwd) continue;
      if (sinceMs !== null) {
        const tsMs = header.timestamp === null ? Number.NaN : Date.parse(header.timestamp);
        if (Number.isNaN(tsMs) || tsMs < sinceMs) continue; // fail-closed on unusable timestamps
      }
      candidates.push(f);
    }
    if (candidates.length === 1) return { kind: 'bound', files: candidates };
    if (candidates.length > 1) {
      return {
        kind: 'unbound', reason: 'ambiguous_binding',
        detail: `${candidates.length} pi sessions match the brief pointer in the requested window; ` +
          'refusing to guess which child is which (pass piSessionId, or wire the runPinned identity preamble)',
      };
    }
  }
  return {
    kind: 'unbound', reason: 'no_binding_evidence',
    detail: 'no pi session under this cwd carries run_id=<runId> in its first user message ' +
      '(identity preamble) or the pinned brief pointer',
  };
}

// --- the fixed fallback: record ONE proven UNKNOWN + the named reason --------

async function appendUnknownLaunchUsage(
  input: ResolvedLaunchUsageInput,
  sessionFiles: string[],
  reason: UnobservableReason,
  detail: string,
): Promise<LaunchUsageResult> {
  const identity = {
    provider: input.provider, model: input.model,
    task_id: input.taskId, run_id: input.runId,
  };
  // Shard key honours the caller-supplied session id (the key `harness observe usage
  // --session` filters on); default remains the run id.
  const shardKey = input.sessionId ?? input.runId;
  const shard = await openSessionWriter(shardKey);
  const usageEventIds: string[] = [];
  const conditionEventIds: string[] = [];
  try {
    const usage = await shard.append({
      event_type: 'usage_recorded',
      agent_id: input.agentId,
      host_id: input.hostId,
      correlation: { run_id: input.runId, task_id: input.taskId },
      // source names the CHANNEL whose observability was evaluated (the
      // per-message session-file channel), not a file that was read; no
      // source entry was observed, so source_event_id stays null.
      payload: unknownUsagePayload(identity, 'pi_session_jsonl') as unknown as Redactable,
      delivery: DELIVERY,
      run_id: input.runId,
      task_id: input.taskId,
    });
    usageEventIds.push(usage.event_id);
    const condition = await shard.append({
      event_type: 'integrity_condition',
      agent_id: input.agentId,
      host_id: input.hostId,
      correlation: { run_id: input.runId, task_id: input.taskId },
      payload: {
        condition: 'usage_unobservable',
        reason,
        detail: boundedOneLine(detail),
        ...(sessionFiles.length > 0 ? { bound_session_files: sessionFiles.length } : {}),
      },
      delivery: DELIVERY,
      run_id: input.runId,
      task_id: input.taskId,
    });
    conditionEventIds.push(condition.event_id);
  } finally {
    await shard.close();
  }
  return {
    outcome: 'unknown_recorded',
    reason,
    sessionFiles,
    usageEventIds,
    conditionEventIds,
  };
}

// --- THE entry point ----------------------------------------------------------

/**
 * Record usage for ONE launch. Given a finished/running child's identity
 * (session binding, run id, task id, provider, model), bind the child's Pi
 * session file(s) by evidence, emit one schema-valid `usage_recorded` event per
 * assistant usage entry from the child's REAL session data, and append them to
 * the launch shard (via openSessionWriter, keyed by sessionId or runId; pass
 * `sessionId` — e.g. the child's `sess-<task>` — so `harness observe usage --session`
 * can find the events, since it filters on session_id).
 *
 * When observation is impossible (no sessions dir, no binding evidence,
 * ambiguous candidates, or a bound session with no assistant turns yet), the
 * path records ONE well-formed all-UNKNOWN `usage_recorded` payload plus an
 * `integrity_condition` naming the reason — never zeros, never estimates, never
 * account-level quota. Contract violations (unknown input fields, malformed
 * identity strings) THROW before anything is read or written.
 *
 * Call AFTER the launch Recorder released the shard lock (one writer per shard).
 */
export async function recordLaunchUsage(rawInput: unknown): Promise<LaunchUsageResult> {
  const input = parseLaunchUsageInput(rawInput);
  // Shard key honours the caller-supplied session id (the key `harness observe usage
  // --session` filters on); default remains the run id (existing callers).
  const shardKey = input.sessionId ?? input.runId;
  const root = input.piSessionsRoot ?? piSessionsDirForCwd(input.agentDir ?? defaultAgentDir(), input.cwd);
  const binding = await bindSessionFiles({
    root,
    cwd: path.resolve(input.cwd),
    runId: input.runId,
    piSessionId: input.piSessionId,
    taskCardPath: input.taskCardPath,
    since: input.since,
  });
  if (binding.kind === 'unbound') {
    return await appendUnknownLaunchUsage(input, [], binding.reason, binding.detail);
  }
  const identity = {
    provider: input.provider, model: input.model,
    task_id: input.taskId, run_id: input.runId,
  };
  const events: StoredEvent[] = [];
  let entriesObserved = 0;
  for (const sessionPath of binding.files) {
    const produced = await produceUsageEvents({
      sessionPath,
      sessionId: shardKey,
      agent_id: input.agentId,
      host_id: input.hostId,
      identity,
      correlation: { run_id: input.runId, task_id: input.taskId },
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
    entriesObserved += produced.scan.entries.length;
    events.push(...produced.events);
  }
  if (events.length > 0) {
    return {
      outcome: 'recorded',
      sessionFiles: binding.files,
      usageEventIds: events.map((e) => e.event_id),
      conditionEventIds: [],
    };
  }
  // Bound, but nothing emitted (a running child with no assistant turns yet,
  // or an explicit limit cap). A proven UNKNOWN with a fixed path; the reason
  // detail states the scan TRUTH — absence and a caller cap are recorded
  // differently, never collapsed. Re-recording after the child produces turns
  // appends the real observations.
  return await appendUnknownLaunchUsage(
    input, binding.files, 'no_usage_observations',
    entriesObserved === 0
      ? 'bound pi session carries no assistant usage entries yet; re-record after the child produces turns'
      : `bound pi session carries ${entriesObserved} assistant usage entries; emission was capped by input.limit=${input.limit}`,
  );
}
