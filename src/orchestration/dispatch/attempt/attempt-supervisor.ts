import { randomUUID } from 'node:crypto';
import { makeTaskRecord, transition } from '#src/orchestration/core/task.ts';
import type { TaskRecord } from '#src/orchestration/core/types.ts';
import type { AttemptEvidenceSource, AttemptLive, SchedulerFailureClass } from './types.ts';
export type { AttemptEvidenceSource, AttemptLive, SchedulerFailureClass } from './types.ts';
import type { Recorder } from '#src/orchestration/core/recorder.ts';
import { closeRecordedTab } from '#src/runtime/telemetry/pane-events.ts';
import type { RuntimeGateway } from '#src/runtime/ports/runtime-gateway.ts';
import type { TaskNode, ReasonCode } from '#src/orchestration/schedule/types.ts';
import { childCorrelation } from './correlation.ts';
import { recordMissingPiSessionBinding } from '#src/communication/delivery/session-binding.ts';
// TASK 5.3 (token-bank probe-and-record): failTask is the ONE funnel every
// attempt failure passes through (AEV-H7), so it is also the classification
// point for the no-credit probe signal. isNoCreditFailureText matches ONLY
// the real, observed credit-exhaustion text (insufficient balance /
// CreditsError, oc-sdk-zen incident 2026-09-14) — never a bare 401/403,
// which is ambiguous. Probe-then-record, never pre-check: this only ever
// records what a real failure already said.
import { isNoCreditFailureText } from '../token-bank/probe-failure-signal.ts';
import { writeProviderProbeObservation } from '../token-bank/probe-record-events.ts';
// TASK W3 (execution <-> taskmgr truth link): failTask is the one funnel every attempt
// failure passes through (AEV-H7 comment above), so it is also the one call site for the
// taskmgr-side terminal-failure transition. Evidence, never a gate: a throw here is recorded
// as an integrity_condition and never alters this failure's own terminal outcome.
import type { TaskmgrTruthLinkInput, TaskmgrTruthLinkResult } from '#src/gateway/taskmgr/execution-truth-link.ts';

/** Initial attempt plus two retries; escalation is task-scoped and has no timeout. */
export const MAX_SCHEDULER_ATTEMPTS = 3;

// US014-T47 D2 (G4) — moved here verbatim from loop.ts by the E9-T10 extraction,
// because this is now the one place the mapping lives. The scheduler's terminal
// failure classes are exactly one per failure mode, mapped at each call site:
//   admission deadline (bounded silence)  -> 'timeout'
//   launch exception / channel EOF        -> 'crash'
//   admission mismatch                    -> 'invalid_launch'
//   malformed protocol message            -> 'marker_mismatch'
// Every class is on retry's RETRYABLE allowlist below. AEV-H7 requires that
// attempt failure, retry eligibility, occupancy release, projection updates and
// evidence recording all pass through this one funnel — do not add a second.

export const RETRYABLE_FAILURE_CLASSES: ReadonlySet<SchedulerFailureClass> = new Set([
  'timeout', 'crash', 'invalid_launch', 'marker_mismatch',
]);
export interface AttemptSupervisorDependencies {
  byId: Map<string, TaskNode>;
  running: Map<string, AttemptLive>;
  failed: string[];
  unverified: string[];
  recorder: Recorder;
  runtime: RuntimeGateway;
  verify: (node: TaskNode, record: TaskRecord) => Promise<boolean> | boolean;
  nowIso: () => string;
  protectedTabs: readonly string[];
  parentSessionId: string;
  promptPath: (task_id: string) => string;
  /** TASK W3: optional taskmgr truth-link hook; absent means legacy behavior (no taskmgr write). */
  taskmgrTruthLink?: (input: TaskmgrTruthLinkInput) => Promise<TaskmgrTruthLinkResult>;
}

export function createAttemptSupervisor(d: AttemptSupervisorDependencies) {
  return async function failTask(
    id: string,
    live: AttemptLive | undefined,
    opts: {
      code: ReasonCode; detail: string; malformed?: boolean;
      failureClass: SchedulerFailureClass;
      unverifiedReason?: 'verifier_rejected' | 'verifier_not_run';
    },
    attemptedRecord?: TaskRecord | null,
  ): Promise<void> {
    const node = d.byId.get(id);
    if (node) {
      const attempt = live?.record.attempt ?? attemptedRecord?.attempt ?? 1;
      node.status = attempt >= MAX_SCHEDULER_ATTEMPTS ? 'awaiting_orchestrator_decision' : 'failed';
      node.blocker = { code: opts.code, detail: opts.detail };
    }
    const failedRecord = live?.record ?? attemptedRecord;
    // TASK 5.3: record the no-credit probe BEFORE anything else observes this
    // failure, so a concurrent admission check sees it as soon as it is
    // durable. A write failure is evidence, never a gate: it is recorded as
    // an integrity_condition and changes nothing about this failure's own
    // terminal outcome.
    if (node !== undefined && isNoCreditFailureText(opts.detail)) {
      try {
        await writeProviderProbeObservation(d.recorder.shard, {
          provider: node.required_provider,
          result: { kind: 'no_credit' },
          ...(failedRecord?.run_id === undefined ? {} : { runId: failedRecord.run_id }),
          taskId: id,
        });
      } catch (e) {
        await d.recorder.integrityCondition({
          scope: 'probe_record_error', task_id: id,
          detail: e instanceof Error ? e.message : String(e),
        });
      }
    }
    const attempt = failedRecord?.attempt ?? 1;
    if (node && attempt >= MAX_SCHEDULER_ATTEMPTS) {
      await d.recorder.integrityCondition({
        scope: 'scheduler_retry_escalation',
        condition: 'awaiting_orchestrator_decision',
        attempt,
        max_attempts: MAX_SCHEDULER_ATTEMPTS,
        failure_class: opts.failureClass,
        code: opts.code,
        detail: opts.detail,
        owned_paths: [...node.owned_paths],
      }, { task_id: id, run_id: failedRecord?.run_id });
    }
    if (live) {
      let record = live.record;
      const event = opts.malformed && (record.state === 'started' || record.state === 'running')
        ? 'malformed_output' as const : 'failed' as const;
      const r = transition(record, event, { at: d.nowIso() });
      if (r.ok) record = r.record;
      const failureEvidence = record.state === 'failed' || record.state === 'admitted' ? record : null;
      let verifiedScope: Record<string, unknown>;
      if (failureEvidence) {
        const passed = (await d.verify(d.byId.get(id)!, failureEvidence)) === true;
        verifiedScope = passed
          ? { scope: 'verified', verified_at: d.nowIso() }
          : { scope: 'unverified', unverified_reason: opts.unverifiedReason ?? 'verifier_rejected' };
      } else {
        verifiedScope = { scope: 'unverified', unverified_reason: opts.unverifiedReason ?? 'verifier_not_run' };
      }
      if (verifiedScope['scope'] !== 'verified' && !d.unverified.includes(id)) d.unverified.push(id);
      const retry = transition(record, 'retry', { at: d.nowIso() });
      if (retry.ok) record = retry.record;
      live.record = record;
      if (opts.malformed) {
        await d.recorder.markerMismatch(id, {
          detail: opts.detail, maps_to: 'task_failure_retryable',
          failure_class: opts.failureClass, record: { ...record },
        }, record.run_id, childCorrelation(record));
      }
      await d.recorder.childFailed(id, {
        reason: opts.malformed ? 'malformed_output' : 'launch_failed',
        code: opts.code, detail: opts.detail, state: record.state,
        failure_class: opts.failureClass,
        retryable: RETRYABLE_FAILURE_CLASSES.has(opts.failureClass),
        evidence_source: live.evidenceSource,
        ...verifiedScope, record: { ...record },
      }, record.run_id, childCorrelation(record));
      await recordMissingPiSessionBinding(d.recorder, { task_id: id, run_id: record.run_id });
      try {
        await closeRecordedTab(d.recorder, {
          task_id: id, run_id: live.record.run_id, session_id: live.record.session_id,
        }, live.tab_id, d.protectedTabs, { runtime: d.runtime });
      } catch (e) {
        await d.recorder.integrityCondition({
          scope: 'pane_reclaim_error', task_id: id,
          detail: e instanceof Error ? e.message : String(e),
        });
      }
    } else {
      if (!d.unverified.includes(id)) d.unverified.push(id);
      const node = d.byId.get(id);
      const attemptRecord = attemptedRecord ?? makeTaskRecord({
        task_id: id, run_id: `sched-${id}`, session_id: `sess-${id.toLowerCase()}`,
        agent_id: `agent-${randomUUID()}`, parent_session_id: d.parentSessionId,
        provider: node?.required_provider ?? 'unknown', model: node?.required_model ?? 'unknown',
        thinking: node?.required_thinking ?? 'unknown',
        // item A3: usage binding now goes through the identity-preamble
        // run_id token (usage-wiring.ts bindSessionFiles step 2), not
        // brief_path matching — brief_path is no longer written on new
        // records. Readers keep accepting it on historical events.
        tab_id: null, pane_id: null, created_at: d.nowIso(),
      });
      const fr = transition(attemptRecord, 'failed', { at: d.nowIso() });
      const record = fr.ok ? fr.record : attemptRecord;
      await d.recorder.childFailed(id, {
        reason: 'launch_failed', code: opts.code, detail: opts.detail, state: record.state,
        failure_class: opts.failureClass, retryable: RETRYABLE_FAILURE_CLASSES.has(opts.failureClass),
        evidence_source: 'parent_relay', scope: 'unverified', unverified_reason: 'verifier_not_run',
        record: { ...record },
      }, record.run_id, childCorrelation(record));
      await recordMissingPiSessionBinding(d.recorder, { task_id: id, run_id: record.run_id });
      if (typeof record.tab_id === 'string') {
        try {
          await closeRecordedTab(d.recorder, {
            task_id: id, run_id: record.run_id, session_id: record.session_id,
          }, record.tab_id, d.protectedTabs, { runtime: d.runtime });
        } catch (e) {
          await d.recorder.integrityCondition({
            scope: 'pane_reclaim_error', task_id: id,
            detail: e instanceof Error ? e.message : String(e),
          });
        }
      }
    }
    if (d.taskmgrTruthLink && failedRecord?.run_id !== undefined) {
      try {
        await d.taskmgrTruthLink({
          taskId: id, runId: failedRecord.run_id, actor: 'scheduler',
          outcome: { kind: 'failed', attempt, failureClass: opts.failureClass },
        });
      } catch (e) {
        await d.recorder.integrityCondition({
          scope: 'taskmgr_truth_link_error', task_id: id,
          detail: e instanceof Error ? e.message : String(e),
        });
      }
    }
    d.running.delete(id);
    if (!d.failed.includes(id)) d.failed.push(id);
  };
}
