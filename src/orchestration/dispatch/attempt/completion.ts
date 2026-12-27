import { transition } from '#src/orchestration/core/task.ts';
import type { TaskRecord } from '#src/orchestration/core/types.ts';
import type { Recorder } from '#src/orchestration/core/recorder.ts';
import { childCorrelation } from './correlation.ts';
import type { LaunchUsageInput, LaunchUsageResult } from '#src/store/guard/types.ts';
import type { VerifyOutcome } from '#src/orchestration/dispatch/runner/index.ts';
import type { TaskNode } from '#src/orchestration/schedule/types.ts';
import type { AttemptLive } from './attempt-supervisor.ts';
import { recordMissingPiSessionBinding } from '#src/communication/delivery/session-binding.ts';
// N7-S5-IDEMPOTENCY paths 1+2: guard before verify using the pure policy.
import { decideLifecycleAction } from '#src/orchestration/control/lifecycle/lifecycle-idempotency.ts';
import type { RecordedLifecycleState } from '#src/orchestration/control/lifecycle/types.ts';
// TASK W3 (execution <-> taskmgr truth link): the ONE call site for a verified taskmgr-sourced
// task's terminal success. Evidence, never a gate: a throw is recorded as an
// integrity_condition and never alters the verified verdict, the reclaim, or the completed list.
import type { TaskmgrTruthLinkInput, TaskmgrTruthLinkResult } from '#src/gateway/taskmgr/execution-truth-link.ts';

type Live = AttemptLive;

export interface CompletionDependencies {
  id: string;
  node: TaskNode;
  live: Live;
  summary: string;
  evidenceSource: 'parent_relay' | 'pane_output' | 'protocol_file';
  recorder: Recorder;
  verify: (node: TaskNode, record: TaskRecord) => Promise<boolean> | boolean;
  verificationOutcome?: (task_id: string) => VerifyOutcome | undefined;
  nowIso: () => string;
  reclaim: () => Promise<void>;
  recordUsage: (input: LaunchUsageInput) => Promise<LaunchUsageResult>;
  cwd: string;
  completed: string[];
  running: Map<string, Live>;
  unverified: string[];
  failTask: (id: string, live: Live, opts: {
    code: 'POLICY_GATE';
    detail: string;
    failureClass: 'marker_mismatch';
    unverifiedReason: 'verifier_not_run' | 'verifier_rejected';
  }) => Promise<void>;
  removePaneBinding: (id: string) => void;
  /** TASK W3: optional taskmgr truth-link hook; absent means legacy behavior (no taskmgr write). */
  taskmgrTruthLink?: (input: TaskmgrTruthLinkInput) => Promise<TaskmgrTruthLinkResult>;
}

export async function handleTerminal(d: CompletionDependencies): Promise<void> {
  const { id, node, live } = d;
  live.evidenceSource = d.evidenceSource;
  // N7-S5-IDEMPOTENCY paths 1+2: guard BEFORE the verify hook runs.
  // If the task is already in a terminal state (e.g. because this delivery
  // is a duplicate from at-least-once delivery), do not re-spawn the verify
  // command and do not re-emit child_completed. The transition() refusals at
  // completion.ts:47,81,83 were previously ignored; this guard makes them
  // actionable BEFORE the external side effect (verify spawn) occurs (M3).
  const completionState: RecordedLifecycleState = {
    taskId: id,
    attempt: live.record.attempt,
    status: (['admitted', 'started'].includes(live.record.state)
      ? 'pending'
      : live.record.state === 'running' ? 'running'
      : live.record.state === 'completed' ? 'completed'
      : live.record.state === 'verified' ? 'verified'
      : live.record.state === 'pane_reclaimable' ? 'pane_reclaimable'
      : 'failed') as RecordedLifecycleState['status'],
  };
  const completionDecision = decideLifecycleAction(completionState, 'complete');
  if (!completionDecision.emitEvidence) {
    // noop or refusal — duplicate delivery on an already-terminal task:
    // do not re-run verify, do not re-emit child_completed evidence.
    return;
  }
  const r1 = transition(live.record, 'completed', { at: d.nowIso() });
  if (r1.ok) live.record = r1.record;
  // Slot is NOT released here — only after `verified`.
  // VERIFY-HOOK: the verifier runs BEFORE any verified claim is persisted.
  // child_completed previously carried scope:'verified' unconditionally
  // BEFORE the hook ran — a verified-because-nothing-said-otherwise record.
  // Only an explicit `true` is a positive verdict; a rejection is recorded
  // as unverified and the task fails (unchanged POLICY_GATE semantics).
  const passed = (await d.verify(node, live.record)) === true;
  const verification = d.verificationOutcome?.(id);
  const unverifiedReason = verification?.code === 'verifier_not_run'
    ? 'verifier_not_run' : 'verifier_rejected';
  // Terminal evidence must carry the child's run id at top level: verify's
  // current event reader drops correlation.run_id (US014-T6 owns that fix).
  // US014-T37 (IA-006): the terminal event also carries per-task
  // correlation and the LATEST TaskRecord snapshot (state 'completed' at
  // this event's moment) — the persisted bytes, not a return value, are
  // what status/stop reconstruct from.
  await d.recorder.childCompleted(id, passed
    ? { summary: d.summary, evidence_source: live.evidenceSource, record: { ...live.record }, scope: 'verified', verified_at: d.nowIso(), verification_code: 'verified' }
    : { summary: d.summary, evidence_source: live.evidenceSource, record: { ...live.record }, scope: 'unverified', unverified_reason: unverifiedReason, verification_code: verification?.code ?? 'verifier_rejected' },
    live.record.run_id, childCorrelation(live.record));
  await recordMissingPiSessionBinding(d.recorder, { task_id: id, run_id: live.record.run_id });
  if (!passed) {
    await d.failTask(id, live, {
      code: 'POLICY_GATE', detail: 'verification failed after completion',
      // D2: the completion CLAIM was falsified by verification — an
      // output-claim failure (the scheduler's marker_mismatch class), not a
      // crash/timeout/launch failure.
      failureClass: 'marker_mismatch',
      unverifiedReason,
    });
    return;
  }
  const r2 = transition(live.record, 'verified', { at: d.nowIso() });
  if (r2.ok) live.record = r2.record;
  if (d.taskmgrTruthLink) {
    try {
      await d.taskmgrTruthLink({ taskId: id, runId: live.record.run_id, actor: 'scheduler', outcome: { kind: 'verified' } });
    } catch (e) {
      await d.recorder.integrityCondition({
        scope: 'taskmgr_truth_link_error', task_id: id,
        detail: e instanceof Error ? e.message : String(e),
      });
    }
  }
  const r3 = transition(live.record, 'pane_reclaimable', { at: d.nowIso() });
  if (r3.ok) live.record = r3.record;
  // Release the slot: reclaim the pane. This is the ONLY release point.
  // PANE-EMIT: successful reclaim emits pane_reclaimed; a REFUSED close is
  // recorded as pane_close_refused, then rethrown into the catch below.
  try {
    await d.reclaim();
  } catch (e) {
    await d.recorder.integrityCondition({
      scope: 'pane_reclaim_error', task_id: id,
      detail: e instanceof Error ? e.message : String(e),
    });
  }
  // US014 usage call-site (usage-gap.md Edit 3): AFTER the verified
  // childCompleted and the reclaim, record the child's REAL Pi-session
  // usage. The child's own session id keys the shard (`harness observe usage
  // --session sess-<task>` filters on session_id) while every event carries
  // the child run id (`sched-<TASK>`) for attribution; `since` is the boot
  // moment so re-launches disambiguate. This is evidence about the run,
  // NEVER a gate on it: a recording failure is recorded honestly below and
  // changes nothing above — the verified verdict, the reclaim, and the
  // terminal outcome all stand. Binding refusals stay refusals: the wiring
  // records a proven UNKNOWN (ambiguous_binding / no_binding_evidence),
  // never a zero, never a guess.
  try {
    await d.recordUsage({
      runId: live.record.run_id,
      sessionId: live.record.session_id,
      taskId: id,
      provider: node.required_provider,
      model: node.required_model,
      cwd: d.cwd,
      taskCardPath: live.record.brief_path,
      since: new Date(live.bootedAt).toISOString(),
    });
  } catch (e) {
    await d.recorder.integrityCondition({
      scope: 'usage_record_error', task_id: id,
      detail: e instanceof Error ? e.message : String(e),
    });
  }
  d.running.delete(id);
  d.removePaneBinding(id);
  node.status = 'done';
  if (!d.completed.includes(id)) d.completed.push(id);
}
