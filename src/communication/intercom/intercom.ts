// harness/communication/intercom.ts — pure parsing/validation for the
// pi-intercom completion channel. NO I/O here so every function is unit-testable.
//
// Standing semantics (see src/communication/README.md; verified against live traffic):
//   - A malformed or unparseable message is a TASK-level failure
//     (`marker_mismatch`-style), NEVER contact loss.
//   - Contact loss is a SEPARATE condition: the pane process is alive AND no
//     message has arrived for N ms. Detection only — no heartbeat/lease/token
//     infrastructure (zero silent-alive events in 19 recorded runs).

import type { HookProgressReport, HookTerminalReport, ProviderFailureReport } from './types.ts';

export type { Admission } from './types.ts';
import type { Admission } from './types.ts';

export class IntercomParseError extends Error {
  readonly kind: 'no_marker' | 'missing_field' | 'empty_value';
  readonly field?: string;
  constructor(kind: IntercomParseError['kind'], message: string, field?: string) {
    super(message);
    this.name = 'IntercomParseError';
    this.kind = kind;
    this.field = field;
  }
}

const REQUIRED_ADMISSION_FIELDS = [
  'task_id', 'run_id', 'session_id', 'provider', 'model', 'thinking',
] as const;

function hasAdmissionMarker(text: string): boolean {
  return /(^|\s)ADMISSION(\s|$)/.test(text);
}

// Parse the real wire format:
//   `M9A ADMISSION provider=zai-coding-cn model=glm-5.3-flash thinking=low
//    session_id=... run_id=... task_id=...`
// Field order is NOT assumed; extra/missing whitespace is tolerated.
export function parseAdmission(text: string): Admission {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new IntercomParseError('no_marker', 'admission: empty message');
  }
  if (!hasAdmissionMarker(text)) {
    throw new IntercomParseError('no_marker', 'admission: no `ADMISSION` marker found');
  }
  return readAdmissionFields(text, 'admission');
}

// Shared `key=value` token reader for the two admission grammars (the
// child-typed `ADMISSION` line and the pi-hook `HOOK_ADMISSION` line).
// Field order is not assumed; the first occurrence of a key wins.
function readAdmissionFields(text: string, label: string): Admission {
  const fields = new Map<string, string>();
  for (const token of text.trim().split(/\s+/)) {
    const eq = token.indexOf('=');
    if (eq <= 0) continue;
    const key = token.slice(0, eq);
    const value = token.slice(eq + 1);
    if (!REQUIRED_ADMISSION_FIELDS.includes(key as (typeof REQUIRED_ADMISSION_FIELDS)[number])) continue;
    if (fields.has(key)) continue;
    fields.set(key, value);
  }
  for (const key of REQUIRED_ADMISSION_FIELDS) {
    const value = fields.get(key);
    if (value === undefined) {
      throw new IntercomParseError('missing_field', `${label}: missing field '${key}'`, key);
    }
    if (value.length === 0) {
      throw new IntercomParseError('empty_value', `${label}: empty field '${key}'`, key);
    }
  }
  return {
    task_id: fields.get('task_id')!,
    run_id: fields.get('run_id')!,
    session_id: fields.get('session_id')!,
    provider: fields.get('provider')!,
    model: fields.get('model')!,
    thinking: fields.get('thinking')!,
  };
}

// Shared contract, two readers: this parser and the writer at
// src/runtime/pi-hooks/harness-report.ts (see that module's README.md
// "Shared contract with src/communication/intercom") agree on ONE line
// grammar for the lines below. Neither imports the other; keep them in sync
// by hand.
//
// pi-hooks Lane 3: the
// session_start hook's admission line, written by the harness-report pi
// extension from pi's OWN resolved model/thinking and session id:
//   `HOOK_ADMISSION task_id=... run_id=... session_id=<pi session id>
//    provider=... model=... thinking=...`
// Same six fields as `ADMISSION`, so verifyAdmission() compares it against
// the launch record unchanged. Only the population of the struct differs.
const HOOK_ADMISSION_MARKER = /^\s*HOOK_ADMISSION(\s|$)/;

export function parseHookAdmission(text: string): Admission {
  if (typeof text !== 'string' || !HOOK_ADMISSION_MARKER.test(text)) {
    throw new IntercomParseError('no_marker', 'hook_admission: no `HOOK_ADMISSION` marker found');
  }
  return readAdmissionFields(text, 'hook_admission');
}

// pi-hooks Lane 3: the after_provider_response hook's failure line (grammar
// proposed by Lane 1, adopted here unchanged):
//   `PROVIDER_FAILURE task_id=... run_id=... status=<HTTP code> retry_after=<value|->`
// `-` is the extension's spelling of "no retry-after header".
const PROVIDER_FAILURE_MARKER = /^\s*PROVIDER_FAILURE(\s|$)/;
const PROVIDER_FAILURE_LINE =
  /^\s*PROVIDER_FAILURE\s+task_id=(\S+)\s+run_id=(\S+)\s+status=(\d{3})\s+retry_after=(\S+)\s*$/;

export function parseProviderFailureReport(text: string): ProviderFailureReport | null {
  if (typeof text !== 'string') return null;
  const m = text.match(PROVIDER_FAILURE_LINE);
  if (!m) return null;
  return {
    task_id: m[1]!,
    run_id: m[2]!,
    status: Number(m[3]),
    retry_after: m[4] === '-' ? null : m[4]!,
  };
}

const HOOK_PROGRESS_MARKER = /^\s*HOOK_PROGRESS(\s|$)/;
const HOOK_PROGRESS_LINE =
  /^\s*HOOK_PROGRESS\s+task_id=(\S+)\s+run_id=(\S+)\s+phase=(turn_start|turn_end)\s+turn_index=(\d+)\s+tool_count=(\d+)\s+tool_errors=(\d+)\s+tools=(\S+)\s*$/;

export function parseHookProgress(text: string): HookProgressReport | null {
  if (typeof text !== 'string') return null;
  const m = text.match(HOOK_PROGRESS_LINE);
  if (!m) return null;
  const turnIndex = Number(m[4]);
  const toolCount = Number(m[5]);
  const toolErrors = Number(m[6]);
  if (![turnIndex, toolCount, toolErrors].every(Number.isSafeInteger) || turnIndex < 0 || toolCount < 0 || toolErrors < 0 || toolErrors > toolCount) return null;
  return {
    task_id: m[1]!, run_id: m[2]!, phase: m[3] as HookProgressReport['phase'],
    turn_index: turnIndex, tool_count: toolCount, tool_errors: toolErrors,
    tools: m[7] === '-' ? [] : m[7]!.split(',').filter(Boolean),
  };
}

const HOOK_TERMINAL_MARKER = /^\s*HOOK_TERMINAL(\s|$)/;
const HOOK_TERMINAL_LINE =
  /^\s*HOOK_TERMINAL\s+task_id=(\S+)\s+run_id=(\S+)\s+kind=(agent_end|session_shutdown)\s+reason=(\S+)\s*$/;

export function parseHookTerminal(text: string): HookTerminalReport | null {
  if (typeof text !== 'string') return null;
  const m = text.match(HOOK_TERMINAL_LINE);
  if (!m) return null;
  return { task_id: m[1]!, run_id: m[2]!, kind: m[3] as HookTerminalReport['kind'], reason: m[4]! };
}

// C1 types-split: AdmissionVerdict is declared in types.ts (imported by
// packages/cli/commands/admin/verify.ts across the module boundary); this
// shim keeps that importer unchanged. Type-only, zero runtime change.
export type { AdmissionVerdict } from './types.ts';
import type { AdmissionVerdict } from './types.ts';

// Compare an admission message against the assigned launch contract.
// ANY field mismatch fails; in particular a provider or model mismatch MUST
// fail the launch — this control caught two real violations where a child ran
// `anthropic/claude-sonnet-5` against an explicit request. Security-critical.
// The child creates its own Pi session, so session_id is learned from the
// admission and must not be compared with the scheduler's placeholder.
const PINNED_ADMISSION_FIELDS = [
  'task_id', 'run_id', 'provider', 'model', 'thinking',
] as const;

export function verifyAdmission(expected: Admission, actual: Admission): AdmissionVerdict {
  for (const field of PINNED_ADMISSION_FIELDS) {
    const e = expected[field];
    const a = actual[field];
    if (e !== a) return { ok: false, field, expected: e, actual: a };
  }
  return { ok: true };
}

export interface Progress {
  task_id: string;
  step: number;
  total: number;
  note: string;
}

// Recognizes the progress wire format:
//   `<TASK_ID> step N/M done: note`
// Returns null for anything else (unrelated chatter is ignored, not an error).
export function parseProgress(text: string): Progress | null {
  if (typeof text !== 'string') return null;
  const m = text.match(/^\s*([A-Za-z0-9][A-Za-z0-9_-]*)\s+step\s+(\d+)\/(\d+)\s+done:\s?(.*)$/);
  if (!m) return null;
  if (m[1] === undefined || m[2] === undefined || m[3] === undefined || m[4] === undefined) return null;
  const step = Number(m[2]);
  const total = Number(m[3]);
  if (!Number.isFinite(step) || !Number.isFinite(total) || total < 1 || step < 0 || step > total) {
    return null;
  }
  return { task_id: m[1], step, total, note: m[4].trim() };
}

export interface Completion {
  task_id: string;
  summary: string;
}

// Completion is recognized ONLY by a `<TASK_ID> COMPLETE:` prefix.
// Returns null for anything else.
export function parseCompletion(text: string): Completion | null {
  if (typeof text !== 'string') return null;
  const m = text.match(/^\s*([A-Za-z0-9][A-Za-z0-9_-]*)\s+COMPLETE:\s?([\s\S]*)$/);
  if (!m) return null;
  if (m[1] === undefined || m[2] === undefined) return null;
  return { task_id: m[1], summary: m[2].trim() };
}

export type MessageClassification =
  | { type: 'session_binding'; task_id: string; run_id: string; pi_session_id: string }
  | { type: 'admission' }
  | { type: 'hook_admission'; admission: Admission }
  | { type: 'provider_failure'; report: ProviderFailureReport }
  | { type: 'hook_progress'; progress: HookProgressReport }
  | { type: 'hook_terminal'; terminal: HookTerminalReport }
  | { type: 'progress'; progress: Progress }
  | { type: 'completion'; completion: Completion }
  // Malformed / unparseable => TASK-level failure. NEVER contact loss.
  | { type: 'task_failure'; reason: 'marker_mismatch'; detail: string };

// Classify one intercom message. An unparseable message classifies as a
// task_failure with reason 'marker_mismatch' — the caller records it as a
// task-level failure and keeps the channel open. Contact loss is decided
// solely by isContactLost(), never by message content.
export function classifyMessage(text: string): MessageClassification {
  const binding = text.match(/^\s*PI_SESSION_BOUND\s+task_id=([^\s]+)\s+run_id=([^\s]+)\s+pi_session_id=([^\s]+)\s*$/);
  if (binding) return { type: 'session_binding', task_id: binding[1]!, run_id: binding[2]!, pi_session_id: binding[3]! };
  if (HOOK_ADMISSION_MARKER.test(text)) {
    try {
      return { type: 'hook_admission', admission: parseHookAdmission(text) };
    } catch (e) {
      const detail = e instanceof IntercomParseError ? e.message : String(e);
      return { type: 'task_failure', reason: 'marker_mismatch', detail };
    }
  }
  if (PROVIDER_FAILURE_MARKER.test(text)) {
    const report = parseProviderFailureReport(text);
    if (report !== null) return { type: 'provider_failure', report };
    return { type: 'task_failure', reason: 'marker_mismatch', detail: `provider_failure: malformed line: ${text.slice(0, 120)}` };
  }
  if (HOOK_PROGRESS_MARKER.test(text)) {
    const progress = parseHookProgress(text);
    if (progress !== null) return { type: 'hook_progress', progress };
    return { type: 'task_failure', reason: 'marker_mismatch', detail: `hook_progress: malformed line: ${text.slice(0, 120)}` };
  }
  if (HOOK_TERMINAL_MARKER.test(text)) {
    const terminal = parseHookTerminal(text);
    if (terminal !== null) return { type: 'hook_terminal', terminal };
    return { type: 'task_failure', reason: 'marker_mismatch', detail: `hook_terminal: malformed line: ${text.slice(0, 120)}` };
  }
  if (/(^|\s)ADMISSION(\s|$)/.test(text)) {
    try {
      parseAdmission(text);
      return { type: 'admission' };
    } catch (e) {
      const detail = e instanceof IntercomParseError ? e.message : String(e);
      return { type: 'task_failure', reason: 'marker_mismatch', detail };
    }
  }
  const progress = parseProgress(text);
  if (progress) return { type: 'progress', progress };
  const completion = parseCompletion(text);
  if (completion) return { type: 'completion', completion };
  return {
    type: 'task_failure',
    reason: 'marker_mismatch',
    detail: `unrecognized message: ${text.slice(0, 120)}`,
  };
}

export interface ContactLossInput {
  alive: boolean;            // pane process alive?
  lastMessageAt: number;     // epoch ms of last intercom message (NaN if none)
  now: number;               // epoch ms
  silenceThresholdMs: number;
}

// Contact loss = process alive AND silent for the threshold. Detection only.
// A malformed message updates lastMessageAt (contact exists) and yields a
// task failure — it can never produce contact loss.
export function isContactLost(input: ContactLossInput): boolean {
  if (!input.alive) return false;
  const last = Number.isFinite(input.lastMessageAt) ? input.lastMessageAt : -Infinity;
  return input.now - last > input.silenceThresholdMs;
}
