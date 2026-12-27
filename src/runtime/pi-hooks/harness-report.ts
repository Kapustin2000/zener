// harness-report: the pi extension a harness-launched leaf child loads with
// `pi -e <this file>`. Built in Lane 1, loaded by
// Lane 2's launch wiring, consumed by Lane 3's protocol routing.
//
// PRODUCTION HOME (Lane 3 decision): this file stays where it is and is
// referenced by ABSOLUTE REPO PATH through ZENER_PI_HOOKS_EXTENSION
// (src/config/env.ts `env.hook.extensionPath`). The note rules only how it is
// loaded — an explicit `-e <path>` scoped to harness-launched children
// (decision 1b) — and rejects both auto-discovered homes: project-local
// `.pi/extensions/` (1a: also loads into a human's own `pi` in this cwd,
// gated by project_trust) and global `~/.pi/agent/extensions/` (1c: every pi
// process on the host). It names no other directory, so nothing is moved.
// ZENER_PI_HOOKS_EXTENSION is unset by default and is never set by the repo's
// .env or launchd config; an operator opts in explicitly.
//
// Scope (decision 5, Lane 3): admission + provider failure only.
//   - hooks: session_start and after_provider_response, nothing else.
//   - identity arrives via env vars (decision 2), never prompt text.
//   - delivery is D1: append-only per-task protocol file, one line per event,
//     in the envelope `protocolMessages()`
//     (src/communication/intercom/protocol-channel.ts) already unwraps:
//     `{"message": "<raw protocol line>"}\n`.
//
// Env vars read at extension load (mirrors env.ts `hook`, the harness-side accessor):
//   ZENER_HOOK_TASK_ID              — harness-assigned task_id
//   ZENER_HOOK_RUN_ID               — harness-assigned run_id
//   ZENER_HOOK_PROTOCOL_OUTPUT_PATH — append-only file path (D1 sink)
//
// Wire lines (parsed by classifyMessage() in src/communication/intercom/intercom.ts,
// routed by src/orchestration/schedule/attempt/protocol-routing.ts):
//
//   session_start ->
//     PI_SESSION_BOUND task_id=<task> run_id=<run> pi_session_id=<sid>
//     HOOK_ADMISSION task_id=<task> run_id=<run> session_id=<sid>
//       provider=<ctx.model.provider> model=<ctx.model.id> thinking=<level>
//     The admission line carries pi's OWN resolved model and thinking level,
//     not values echoed from the harness, so verifyAdmission() still compares
//     something the child did not simply copy from its launch record. It is
//     omitted when pi has no current model at session_start; the child-typed
//     ADMISSION line then remains the only admission evidence.
//
//   after_provider_response (only for a failing status) ->
//     PROVIDER_FAILURE task_id=<task> run_id=<run> status=<code> retry_after=<value|->
//
// Zero pi.exec, zero network. Direct node:fs append.

import { appendFileSync } from 'node:fs';
import type { HarnessReportPi } from './types.ts';

// Direct process.env reads, NOT #src/config/env.ts: this file runs inside the
// leaf's pi process, and importing env.ts would load the harness host's .env
// into that foreign process. The ZENER_HOOK_* values are injected explicitly by
// launch, so no dotenv is needed. src/config/env-boundary.test.ts scopes this
// directory out as a documented boundary exception.
function hookEnv(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === '' ? undefined : value;
}

function appendProtocolLine(outputPath: string | undefined, rawLine: string): void {
  if (outputPath === undefined) return;
  const envelope = JSON.stringify({ message: rawLine }) + '\n';
  try {
    appendFileSync(outputPath, envelope);
  } catch {
    // Never crash the child's pi session over a report write. A missing hook
    // line degrades to today's pane/relay evidence, which stays in place.
  }
}

function appendSessionEntry(pi: HarnessReportPi, customType: string, data: Record<string, unknown>): void {
  try { pi.appendEntry(customType, data); } catch { /* telemetry must not kill the child */ }
}

// A response is a provider FAILURE, not just a response, for these classes:
// rate limiting (429), auth failure (401/403), and any 5xx. The harness
// classifies the status itself (providerFailureCauseOfStatus).
function isFailureStatus(status: number): boolean {
  return status === 429 || status === 401 || status === 403 || status >= 500;
}

// A wire value must be one whitespace-free token.
function token(value: string | undefined): string | undefined {
  return value === undefined || value.length === 0 || /\s/.test(value) ? undefined : value;
}

export default function (pi: HarnessReportPi): void {
  const taskId = hookEnv('ZENER_HOOK_TASK_ID');
  const runId = hookEnv('ZENER_HOOK_RUN_ID');
  const outputPath = hookEnv('ZENER_HOOK_PROTOCOL_OUTPUT_PATH');

  pi.on('session_start', async (_event, ctx) => {
    if (taskId === undefined || runId === undefined) return;
    const sessionId = ctx.sessionManager.getSessionId();
    appendProtocolLine(
      outputPath,
      `PI_SESSION_BOUND task_id=${taskId} run_id=${runId} pi_session_id=${sessionId}`,
    );
    const provider = token(ctx.model?.provider);
    const model = token(ctx.model?.id);
    const thinking = token(ctx.thinkingLevel ?? pi.getThinkingLevel());
    if (provider === undefined || model === undefined || thinking === undefined) return;
    appendProtocolLine(
      outputPath,
      `HOOK_ADMISSION task_id=${taskId} run_id=${runId} session_id=${sessionId} provider=${provider} model=${model} thinking=${thinking}`,
    );
  });

  pi.on('after_provider_response', (event) => {
    if (taskId === undefined || runId === undefined) return;
    if (!isFailureStatus(event.status)) return;
    const retryAfter = token(event.headers['retry-after']) ?? '-';
    appendProtocolLine(
      outputPath,
      `PROVIDER_FAILURE task_id=${taskId} run_id=${runId} status=${event.status} retry_after=${retryAfter}`,
    );
  });

  pi.on('turn_start', (event) => {
    if (taskId === undefined || runId === undefined) return;
    const report = { task_id: taskId, run_id: runId, phase: 'turn_start' as const, turn_index: event.turnIndex, tool_count: 0, tool_errors: 0, tools: [] as string[] };
    appendSessionEntry(pi, 'zener_hook_progress', report);
    appendProtocolLine(outputPath, `HOOK_PROGRESS task_id=${taskId} run_id=${runId} phase=turn_start turn_index=${event.turnIndex} tool_count=0 tool_errors=0 tools=-`);
  });

  pi.on('turn_end', (event) => {
    if (taskId === undefined || runId === undefined) return;
    const tools = event.toolResults.map((result) => token(result.toolName) ?? 'unknown');
    const toolErrors = event.toolResults.filter((result) => result.isError === true).length;
    const report = { task_id: taskId, run_id: runId, phase: 'turn_end' as const, turn_index: event.turnIndex, tool_count: tools.length, tool_errors: toolErrors, tools };
    appendSessionEntry(pi, 'zener_hook_progress', report);
    appendProtocolLine(outputPath, `HOOK_PROGRESS task_id=${taskId} run_id=${runId} phase=turn_end turn_index=${event.turnIndex} tool_count=${tools.length} tool_errors=${toolErrors} tools=${tools.length === 0 ? '-' : tools.join(',')}`);
  });

  pi.on('agent_end', (event) => {
    if (taskId === undefined || runId === undefined) return;
    const report = { task_id: taskId, run_id: runId, kind: 'agent_end' as const, reason: 'agent_end', message_count: event.messages.length };
    appendSessionEntry(pi, 'zener_hook_terminal', report);
    appendProtocolLine(outputPath, `HOOK_TERMINAL task_id=${taskId} run_id=${runId} kind=agent_end reason=agent_end`);
  });

  pi.on('session_shutdown', (event) => {
    if (taskId === undefined || runId === undefined) return;
    const reason = token(event.reason) ?? 'unknown';
    const report = { task_id: taskId, run_id: runId, kind: 'session_shutdown' as const, reason };
    appendSessionEntry(pi, 'zener_hook_terminal', report);
    appendProtocolLine(outputPath, `HOOK_TERMINAL task_id=${taskId} run_id=${runId} kind=session_shutdown reason=${reason}`);
  });
}
