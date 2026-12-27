import { transition } from '#src/orchestration/core/task.ts';
import {
  classifyMessage, parseAdmission, verifyAdmission,
  type Admission,
} from '#src/communication/intercom/intercom.ts';
import { providerFailureCauseOfStatus } from '#src/communication/intercom/pane-output-source.ts';
import type { ProviderFailureReport } from '#src/communication/intercom/types.ts';
import { childCorrelation } from './correlation.ts';
import type { AttemptEvidenceSource } from './attempt-supervisor.ts';
import { recordPiSessionBinding } from '#src/communication/delivery/session-binding.ts';
import { isActionTraceKind } from '#src/orchestration/action-trace.ts';

export type { ProtocolMessage, ProtocolLive, ProtocolRoutingDependencies } from './types.ts';
import type { ProtocolMessage, ProtocolLive, ProtocolRoutingDependencies } from './types.ts';
export type ProtocolEvidenceSource = AttemptEvidenceSource;

/** Route exactly one child message without fabricating protocol milestones. */
export async function routeProtocolMessage(
  msg: ProtocolMessage,
  evidenceSource: ProtocolEvidenceSource,
  d: ProtocolRoutingDependencies,
): Promise<void> {
  const cls = classifyMessage(msg.text);
  if (cls.type === 'hook_admission') {
    await routeHookAdmission(msg, cls.admission, d);
    return;
  }
  if (cls.type === 'provider_failure') {
    await routeProviderFailure(msg, cls.report, d);
    return;
  }
  if (cls.type === 'hook_progress') {
    await routeHookProgress(msg, cls.progress, d);
    return;
  }
  if (cls.type === 'hook_terminal') {
    await routeHookTerminal(msg, cls.terminal, d);
    return;
  }
  if (cls.type === 'task_failure') {
    // A parser failure has no trustworthy identity in its payload. In
    // particular, do not use the loop's sole-running-task fallback here: a
    // stale message from a dead task must not fail an unrelated live task.
    // An envelope identity is authoritative. The canonical task-prefix form
    // is also an explicit identity; unlike the old fallback, it cannot select
    // an arbitrary sole running task. Never mine `task_id=` from malformed
    // text (the stale-message failure mode).
    const prefixMatch = msg.text.match(/^\s*([A-Z0-9][A-Z0-9_-]*)\s+/);
    const prefixedId = prefixMatch?.[1] ?? null;
    const id = msg.task_id ?? (prefixedId !== null && d.running.has(prefixedId) ? prefixedId : null);
    const live = id !== null ? d.running.get(id) : undefined;
    if (id !== null && live) {
      await d.failTask(id, live, {
        code: 'LAUNCH_FAILED', detail: cls.detail, malformed: true,
        failureClass: 'marker_mismatch',
      });
    } else {
      // Keep malformed messages loud and visible without failing a different
      // task. Recorder scope supplies run-level attribution.
      await d.recorder.integrityCondition({
        condition: id === null ? 'unattributable_protocol_message' : 'protocol_message_for_inactive_task',
        detail: cls.detail,
        ...(id === null ? {} : { task_id: id }),
        at: msg.at,
      });
    }
    return;
  }
  if (cls.type === 'session_binding') {
    const live = d.running.get(cls.task_id);
    if (!live || live.record.run_id !== cls.run_id) {
      await d.recorder.integrityCondition({ condition: 'invalid_pi_session_binding', detail: `binding identity mismatch task_id=${cls.task_id} run_id=${cls.run_id}` });
      return;
    }
    live.pi_session_id = cls.pi_session_id;
    await recordPiSessionBinding(d.recorder, cls);
    return;
  }
  const id = d.taskIdOfMessage(msg);
  if (id === null) return;
  const live = d.running.get(id);
  if (!live) return;
  if (cls.type === 'admission') {
    // Owner decision 4 (hook wins): once pi's own session_start hook admitted
    // this attempt, a later child-typed ADMISSION line is a lower-precedence
    // duplicate of the same fact and is not re-verified or re-recorded.
    if (live.admission_source === 'pi_hook') return;
    const actual = parseAdmission(msg.text);
    const expected: Admission = {
      task_id: id,
      run_id: live.record.run_id,
      session_id: live.record.session_id,
      provider: live.record.provider,
      model: live.record.model,
      thinking: live.record.thinking,
    };
    const verdict = verifyAdmission(expected, actual);
    if (verdict.ok === false) {
      await d.failTask(id, live, {
        code: 'POLICY_GATE',
        detail: `admission mismatch ${verdict.field}: expected ${verdict.expected} got ${verdict.actual}`,
        failureClass: 'invalid_launch',
      });
      return;
    }
    live.admission = actual;
    const r = transition(live.record, 'started', { at: d.nowIso() });
    if (r.ok) live.record = r.record;
    await d.recorder.childStarted(id, {
      session_id: actual.session_id,
      record: { ...live.record },
    }, childCorrelation(live.record));
    return;
  }
  if (cls.type === 'progress') {
    if (live.record.state === 'started') {
      const r = transition(live.record, 'running', { at: d.nowIso() });
      if (r.ok) live.record = r.record;
    }
    return;
  }
  if (cls.type === 'completion') {
    if (live.record.state === 'started') {
      const r = transition(live.record, 'running', { at: d.nowIso() });
      if (r.ok) live.record = r.record;
    }
    await d.handleTerminal(id, live, cls.completion.summary, evidenceSource);
  }
}

// --- pi-hooks Lane 3 -------
// Hook lines are ADDITIVE evidence next to the pane/relay protocol lines; they
// replace nothing. They are written by the harness-report pi extension into
// the per-task protocol file (delivery D1), so a hook-grammar line that
// arrives on any other channel is not hook evidence and is quarantined.

async function hookLineOffChannel(msg: ProtocolMessage, kind: string, d: ProtocolRoutingDependencies): Promise<boolean> {
  if (msg.channel === 'protocol_file') return false;
  await d.recorder.integrityCondition({
    condition: 'hook_message_off_protocol_file',
    detail: `${kind} line arrived outside the per-task protocol file: ${msg.text.slice(0, 120)}`,
    at: msg.at,
  });
  return true;
}

/**
 * session_start-sourced admission. The Admission struct comes from pi's own
 * resolved model/thinking/session id instead of child-typed text; the trust
 * check (verifyAdmission against the harness's launch record) is unchanged.
 * Hook wins (owner decision 4): it is verified even when a child-typed
 * ADMISSION already started the attempt, and a mismatch fails the attempt.
 */
async function routeHookAdmission(msg: ProtocolMessage, actual: Admission, d: ProtocolRoutingDependencies): Promise<void> {
  if (await hookLineOffChannel(msg, 'HOOK_ADMISSION', d)) return;
  const id = actual.task_id;
  const live = d.running.get(id);
  if (!live || live.record.run_id !== actual.run_id) {
    await d.recorder.integrityCondition({
      condition: 'invalid_hook_admission',
      detail: `hook admission identity mismatch task_id=${actual.task_id} run_id=${actual.run_id}`,
      at: msg.at,
    });
    return;
  }
  const expected: Admission = {
    task_id: id,
    run_id: live.record.run_id,
    session_id: live.record.session_id,
    provider: live.record.provider,
    model: live.record.model,
    thinking: live.record.thinking,
  };
  const verdict = verifyAdmission(expected, actual);
  if ('field' in verdict) {
    await d.failTask(id, live, {
      code: 'POLICY_GATE',
      detail: `hook admission mismatch ${verdict.field}: expected ${verdict.expected} got ${verdict.actual}`,
      failureClass: 'invalid_launch',
    });
    return;
  }
  const alreadyAdmitted = live.admission !== undefined;
  live.admission = actual;
  live.admission_source = 'pi_hook';
  if (alreadyAdmitted) return;
  const r = transition(live.record, 'started', { at: d.nowIso() });
  if (r.ok) live.record = r.record;
  await d.recorder.childStarted(id, {
    session_id: actual.session_id,
    record: { ...live.record },
    admission_source: 'pi_hook',
  }, childCorrelation(live.record));
}

/**
 * after_provider_response-sourced provider failure: the real HTTP status,
 * classified into the same cause vocabulary the pane-prose classifier uses.
 * Recorded as structured, task-attributed evidence ONLY. It does not fail
 * the attempt: pi auto-retries rate limits and 5xx itself, so one failing
 * response is not proof the child is dead.
 */
async function routeProviderFailure(msg: ProtocolMessage, report: ProviderFailureReport, d: ProtocolRoutingDependencies): Promise<void> {
  if (await hookLineOffChannel(msg, 'PROVIDER_FAILURE', d)) return;
  const live = d.running.get(report.task_id);
  if (!live || live.record.run_id !== report.run_id) {
    await d.recorder.integrityCondition({
      condition: 'invalid_provider_failure_report',
      detail: `provider failure identity mismatch task_id=${report.task_id} run_id=${report.run_id}`,
      at: msg.at,
    });
    return;
  }
  await d.recorder.integrityCondition({
    condition: 'provider_failure_observed',
    source: 'pi_hook',
    cause: providerFailureCauseOfStatus(report.status),
    provider_code: String(report.status),
    status: report.status,
    retry_after: report.retry_after,
    provider: live.record.provider,
    model: live.record.model,
    at: msg.at,
  }, { task_id: report.task_id, run_id: report.run_id, correlation: childCorrelation(live.record) });
}

async function routeHookProgress(msg: ProtocolMessage, report: import('#src/communication/intercom/types.ts').HookProgressReport, d: ProtocolRoutingDependencies): Promise<void> {
  if (await hookLineOffChannel(msg, 'HOOK_PROGRESS', d)) return;
  const live = d.running.get(report.task_id);
  if (!live || live.record.run_id !== report.run_id) {
    await d.recorder.integrityCondition({ condition: 'invalid_hook_progress', detail: `hook progress identity mismatch task_id=${report.task_id} run_id=${report.run_id}`, at: msg.at });
    return;
  }
  await d.recorder.integrityCondition({
    condition: 'hook_progress_observed', source: 'pi_hook', phase: report.phase,
    turn_index: report.turn_index, tool_count: report.tool_count,
    tool_errors: report.tool_errors, tools: report.tools, at: msg.at,
  }, { task_id: report.task_id, run_id: report.run_id, correlation: childCorrelation(live.record) });

  // The Pi hook is the production boundary for spawned leaves. Persist its
  // bounded progress as first-class action events as well as the historical
  // integrity marker. Never copy prompts, tool inputs, or outputs: only names
  // and counts cross this boundary, and the Store redactor remains authoritative.
  const scope = { task_id: report.task_id, run_id: report.run_id, correlation: childCorrelation(live.record) };
  const turnId = `turn-${report.turn_index}`;
  // Keep older embedders with a Recorder-shaped test double operational; the
  // real production Recorder always exposes record().
  if (typeof d.recorder.record !== 'function') return;
  const recordAction = async (event_type: string, payload: Record<string, unknown>): Promise<void> => {
    if (!isActionTraceKind(event_type)) throw new Error(`invalid action trace kind: ${event_type}`);
    await d.recorder.record({ event_type, payload, ...scope });
  };
  if (report.phase === 'turn_start') {
    await recordAction('action_turn_start', { turn_id: turnId });
  } else {
    for (const [index, toolName] of report.tools.entries()) {
      const toolCallId = `${turnId}-tool-${index}`;
      await recordAction('action_tool_start', { tool_call_id: toolCallId, tool_name: toolName, input: { supplied: false, length: null } });
      await recordAction('action_tool_end', { tool_call_id: toolCallId, status: index < report.tool_errors ? 'failed' : 'completed', output: { supplied: false, length: null } });
    }
    await recordAction('action_turn_end', {
      turn_id: turnId,
      status: report.tool_errors > 0 ? 'failed' : 'completed',
    });
  }
}

async function routeHookTerminal(msg: ProtocolMessage, report: import('#src/communication/intercom/types.ts').HookTerminalReport, d: ProtocolRoutingDependencies): Promise<void> {
  if (await hookLineOffChannel(msg, 'HOOK_TERMINAL', d)) return;
  const live = d.running.get(report.task_id);
  if (!live || live.record.run_id !== report.run_id) {
    await d.recorder.integrityCondition({ condition: 'invalid_hook_terminal', detail: `hook terminal identity mismatch task_id=${report.task_id} run_id=${report.run_id}`, at: msg.at });
    return;
  }
  const authoritative = ['completed', 'failed', 'verified', 'pane_reclaimable'].includes(live.record.state);
  await d.recorder.integrityCondition({
    condition: authoritative ? 'hook_terminal_disagrees' : 'hook_terminal_observed',
    source: 'pi_hook', kind: report.kind, reason: report.reason,
    authoritative_state: live.record.state, at: msg.at,
  }, { task_id: report.task_id, run_id: report.run_id, correlation: childCorrelation(live.record) });
}

/** Apply channel EOF semantics: silence is a retryable task failure, not malformed output. */
export async function routeProtocolEof(
  d: ProtocolRoutingDependencies,
): Promise<void> {
  for (const [id, live] of [...d.running]) {
    await d.failTask(id, live, {
      code: 'LAUNCH_FAILED',
      detail: 'intercom input closed before any protocol message',
      failureClass: 'crash',
    });
  }
}
