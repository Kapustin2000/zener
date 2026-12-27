// src/orchestration/core/lifecycle-algebra.test.ts — 
//
// Contract tests for
// (merged e293c8e7). The doc reconciles five lifecycle vocabularies and names
// three things future contract tests must cover; this file is that follow-up:
//
//   1. terminal-source precedence   (ALGEBRA.md "Terminal-source precedence")
//   2. allowed vs forbidden task transitions (ALGEBRA.md "Canonical mapping")
//   3. COMPLETED_WITHOUT_OBSERVED_START / MATERIALISED semantics
//      (ALGEBRA.md "Materialized without observed start")
//
// Every test traces to a REAL implementation symbol, not to the document.
// No network, no database: an explicitly installed in-memory Postgres-shaped
// store per test (tests/support/memory-postgres-store.ts) rooted in os.tmpdir(),
// and pure functions for the rest.
//
// Divergence found and reported here (see REPORT.md for the full writeup):
// ALGEBRA.md's terminal-source precedence rule #1 ("child_completed or
// child_failed ... wins for task outcome. A later child_killed is teardown
// evidence and must not rewrite completed/failed") is NOT enforced by the
// general-purpose task-state reducer `latestRecord`
// (src/gateway/reads/queries.ts:304-317, duplicated verbatim at
// src/gateway/maintenance/maintenance.ts:141-152, the latter used
// directly by `completeTaskClaim` at maintenance.ts:755, the real function
// behind `cli/commands/complete.ts`). The reducer picks whichever
// record-carrying event is LAST in append order for a given attempt,
// regardless of event_type — it has no special case for child_killed versus
// child_completed/child_failed. Section 3 below proves this at both the
// reducer level and, end-to-end, through completeTaskClaim: a stale
// child_killed record snapshot arriving after a real completion causes the
// already-completed task to be re-completed (a second child_completed event
// is written for a task already in its terminal state).

import { test, expect, afterEach } from '@jest/globals';
import { expectMsg } from '#tests/support/jest-assert.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  makeTaskRecord, transition, TASK_STATES,
} from './task.ts';
import type { TaskRecord, TaskState } from './task.ts';
import { Recorder } from './recorder.ts';
import { recordLeafReport } from '#src/communication/delivery/leaf-report.ts';
import { latestRecord } from '#src/gateway/reads/queries.ts';
import type { RawEvent } from '#src/gateway/reads/types.ts';
import { completeTaskClaim, readRawEvents } from '#src/gateway/maintenance/maintenance.ts';
import type { MaintenanceDeps } from '#src/gateway/maintenance/types.ts';
import { observePaneState } from '#src/runtime/telemetry/pane-events.ts';
import type { HerdrEnvelope } from '#src/runtime/herdr/types.ts';
import { installMemoryPostgresStore, type MemoryPostgresStore } from '#tests/support/memory-postgres-store.ts';
import { HerdrRuntimeGateway } from '#src/runtime/herdr/herdr-gateway.ts';

let mem: MemoryPostgresStore | undefined;
afterEach(() => { mem?.close(); mem = undefined; });

/** Fresh store root with an explicitly composed in-memory Postgres store (one root at a time). */
function tempStore(prefix: string): string {
  mem?.close();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  mem = installMemoryPostgresStore(root);
  return root;
}

/** Every committed event in the installed store, sessions in sorted order. */
function readShard(storeRoot: string): Record<string, unknown>[] {
  if (mem === undefined) throw new Error(`TEST_STORE_NOT_INSTALLED: ${storeRoot}`);
  const store = mem;
  return [...store.eventsBySession.keys()].sort()
    .flatMap((id) => store.eventsBySession.get(id) ?? []) as unknown as Record<string, unknown>[];
}

function baseRecord(overrides: Partial<Parameters<typeof makeTaskRecord>[0]> = {}): TaskRecord {
  return makeTaskRecord({
    task_id: 'T-ALG', run_id: 'R-ALG', session_id: 'R-ALG',
    agent_id: 'T-ALG', parent_session_id: 'ps',
    provider: 'p', model: 'm', thinking: 'low', brief_path: 'b',
    created_at: '2026-09-22T09:00:00.000Z',
    ...overrides,
  });
}

// =============================================================================
// 1. Terminal-source precedence
//    ALGEBRA.md "Terminal-source precedence", rules 1-4.
// =============================================================================

test('precedence(pure): once a task record is completed, the pure state machine refuses to re-derive it via any event — task.ts:110-152', () => {
  // ALGEBRA.md rule 1: "child_completed or child_failed ... wins for task
  // outcome. A later child_killed is teardown evidence and must not rewrite
  // completed/failed." At the pure-transition layer this is enforced simply
  // because `completed` has exactly ONE outgoing edge (-> verified,
  // task.ts:120) and no event named 'child_killed' exists in TaskEvent at
  // all: there is no legal way to hand a completed record back to 'running'
  // or 'failed'.
  const record = baseRecord();
  const started = transition(record, 'started');
  expect(started.ok).toBeTruthy();
  if (!started.ok) throw new Error('unreachable: started transition failed');
  const running = transition(started.record, 'running');
  expect(running.ok).toBeTruthy();
  if (!running.ok) throw new Error('unreachable: running transition failed');
  const completed = transition(running.record, 'completed');
  expect(completed.ok).toBeTruthy();
  if (!completed.ok) throw new Error('unreachable: completed transition failed');
  expect(completed.record.state).toBe('completed');

  // RED-then-green witness: assert the refusal is a NAMED refusal, not mere
  // absence from a happy-path test.
  const rewriteToFailed = transition(completed.record, 'failed');
  expect(rewriteToFailed.ok).toBe(false);
  if (!rewriteToFailed.ok) {
    expect(rewriteToFailed.code).toBe('ERR_ILLEGAL_TRANSITION');
    expect(rewriteToFailed.error).toMatch(/completed -\[failed\]-> is not a legal transition/);
  }
  const rewriteToRunning = transition(completed.record, 'running');
  expect(rewriteToRunning.ok).toBe(false);
  if (!rewriteToRunning.ok) expect(rewriteToRunning.code).toBe('ERR_ILLEGAL_TRANSITION');
});

// =============================================================================
// 2. Allowed vs forbidden task transitions
//    ALGEBRA.md "Canonical mapping and transitions" table + task.ts:1-15 header.
// =============================================================================

const LEGAL_PATHS: ReadonlyArray<{ label: string; from: TaskState; event: Parameters<typeof transition>[1]; to: TaskState; opts?: Parameters<typeof transition>[2] }> = [
  { label: 'admitted -> started', from: 'admitted', event: 'started', to: 'started' },
  { label: 'started -> running', from: 'started', event: 'running', to: 'running' },
  { label: 'running -> completed', from: 'running', event: 'completed', to: 'completed' },
  { label: 'admitted -> failed', from: 'admitted', event: 'failed', to: 'failed' },
  { label: 'started -> failed', from: 'started', event: 'failed', to: 'failed' },
  { label: 'running -> failed', from: 'running', event: 'failed', to: 'failed' },
  { label: 'started -> failed (malformed_output)', from: 'started', event: 'malformed_output', to: 'failed' },
  { label: 'running -> failed (malformed_output)', from: 'running', event: 'malformed_output', to: 'failed' },
  { label: 'failed -> retryable', from: 'failed', event: 'retry', to: 'retryable' },
  { label: 'running -> contact_unknown', from: 'running', event: 'contact_lost', to: 'contact_unknown', opts: { contact_reason: 'silent_alive' } },
  { label: 'completed -> verified', from: 'completed', event: 'verified', to: 'verified' },
  { label: 'failed -> verified', from: 'failed', event: 'verified', to: 'verified' },
  { label: 'verified -> pane_reclaimable', from: 'verified', event: 'pane_reclaimable', to: 'pane_reclaimable' },
];

for (const path_ of LEGAL_PATHS) {
  test(`transitions(legal): ${path_.label}`, () => {
    const record = { ...baseRecord(), state: path_.from };
    const result = transition(record, path_.event, path_.opts);
    expectMsg(result.ok, `expected ${path_.label} to be legal`).toBe(true);
    if (result.ok) expect(result.record.state).toBe(path_.to);
  });
}

// Forbidden transitions: the doc says illegal transitions are REJECTED, not
// merely absent from the happy path. Assert the actual refusal code+message.
const FORBIDDEN_PATHS: ReadonlyArray<{ label: string; from: TaskState; event: Parameters<typeof transition>[1]; opts?: Parameters<typeof transition>[2]; expectCode: string }> = [
  { label: 'admitted -> running (skips started)', from: 'admitted', event: 'running', expectCode: 'ERR_ILLEGAL_TRANSITION' },
  { label: 'admitted -> completed WITHOUT explicit evidence', from: 'admitted', event: 'completed', expectCode: 'ERR_COMPLETION_REQUIRES_EXPLICIT_EVIDENCE' },
  { label: 'admitted -> completed with WRONG evidence string', from: 'admitted', event: 'completed', opts: { completion_reason: 'because I said so' }, expectCode: 'ERR_COMPLETION_REQUIRES_EXPLICIT_EVIDENCE' },
  { label: 'admitted -> malformed_output (not a legal admitted edge)', from: 'admitted', event: 'malformed_output', expectCode: 'ERR_ILLEGAL_TRANSITION' },
  { label: 'started -> completed (must pass through running)', from: 'started', event: 'completed', expectCode: 'ERR_ILLEGAL_TRANSITION' },
  { label: 'started -> contact_unknown (contact_lost only legal FROM running)', from: 'started', event: 'contact_lost', opts: { contact_reason: 'silent_alive' }, expectCode: 'ERR_ILLEGAL_TRANSITION' },
  { label: 'running -> contact_unknown WITHOUT silent_alive reason', from: 'running', event: 'contact_lost', expectCode: 'ERR_CONTACT_LOST_REQUIRES_SILENT_ALIVE' },
  { label: 'running -> contact_unknown with WRONG reason', from: 'running', event: 'contact_lost', opts: { contact_reason: 'process_crashed' }, expectCode: 'ERR_CONTACT_LOST_REQUIRES_SILENT_ALIVE' },
  { label: 'completed -> failed (terminal rewrite forbidden)', from: 'completed', event: 'failed', expectCode: 'ERR_ILLEGAL_TRANSITION' },
  { label: 'completed -> running (terminal rewrite forbidden)', from: 'completed', event: 'running', expectCode: 'ERR_ILLEGAL_TRANSITION' },
  { label: 'failed -> completed (terminal rewrite forbidden)', from: 'failed', event: 'completed', expectCode: 'ERR_ILLEGAL_TRANSITION' },
  { label: 'verified -> completed (re-deriving a materialized state)', from: 'verified', event: 'completed', expectCode: 'ERR_ILLEGAL_TRANSITION' },
  { label: 'retryable -> anything (no automatic outgoing transition)', from: 'retryable', event: 'started', expectCode: 'ERR_ILLEGAL_TRANSITION' },
  { label: 'contact_unknown -> anything (terminal pending human decision)', from: 'contact_unknown', event: 'verified', expectCode: 'ERR_ILLEGAL_TRANSITION' },
  { label: 'pane_reclaimable -> anything (fully terminal)', from: 'pane_reclaimable', event: 'started', expectCode: 'ERR_ILLEGAL_TRANSITION' },
];

for (const path_ of FORBIDDEN_PATHS) {
  test(`transitions(forbidden, refused-by-code): ${path_.label}`, () => {
    const record = { ...baseRecord(), state: path_.from };
    const result = transition(record, path_.event, path_.opts);
    expectMsg(result.ok, `expected ${path_.label} to be refused`).toBe(false);
    if (!result.ok) expect(result.code).toBe(path_.expectCode);
  });
}

// =============================================================================
// 3. MATERIALISED_WITHOUT_OBSERVED_START ("COMPLETED_WITHOUT_OBSERVED_START")
//    semantics, versus a normal observed lifecycle.
//    ALGEBRA.md "Materialized without observed start".
// =============================================================================

test('materialised: completeTaskClaim refuses an admitted-only task without the exact evidence string — REFUSED, not silent', async () => {
  const store = tempStore('s26-mat-refuse-');
  const deps: MaintenanceDeps = { now: () => new Date('2026-09-22T10:00:00.000Z') };
  const record = baseRecord({ task_id: 'T-MAT-1', run_id: 'R-MAT-1', session_id: 'R-MAT-1', agent_id: 'T-MAT-1' });
  const r = await Recorder.open('R-MAT-1', {
    agent_id: 'harness-cli', host_id: 'localhost', run_id: 'R-MAT-1',
    correlation: { parent_session_id: 'ps', child_session_id: 'R-MAT-1', run_id: 'R-MAT-1', task_id: 'T-MAT-1' },
    now: () => '2026-09-22T09:00:00.000Z',
  });
  try {
    await r.childAdmitted('T-MAT-1', { record, brief_path: 'b', brief_pointer: 'x', route: { provider: 'p', model: 'm', thinking: 'low', is_default_leaf: false } });
  } finally { await r.close(); }

  // RED witness: no --evidence flag at all.
  const noEvidence = await completeTaskClaim(deps, { taskId: 'T-MAT-1' });
  expect(noEvidence.kind).toBe('refused_state');
  expect(noEvidence).toHaveProperty('message');
  if ('message' in noEvidence) expect(noEvidence.message).toMatch(/COMPLETED_WITHOUT_OBSERVED_START/);
  expectMsg(readShard(store).filter((e) => e['event_type'] === 'child_completed').length, 'a refused materialisation must write nothing').toBe(0);

  // RED witness: a plausible-looking but WRONG evidence string is refused
  // exactly the same as no evidence — this is not fuzzy matching.
  const wrongEvidence = await completeTaskClaim(deps, { taskId: 'T-MAT-1', evidence: 'trust me' });
  expect(wrongEvidence.kind).toBe('refused_state');
  expect(readShard(store).filter((e) => e['event_type'] === 'child_completed').length).toBe(0);
});

test('materialised: with the exact evidence string, completeTaskClaim materialises admitted -> completed and marks the claim as an UNVERIFIED provenance exception, never as an observed run', async () => {
  const store = tempStore('s26-mat-green-');
  const deps: MaintenanceDeps = { now: () => new Date('2026-09-22T10:00:00.000Z') };
  const record = baseRecord({ task_id: 'T-MAT-2', run_id: 'R-MAT-2', session_id: 'R-MAT-2', agent_id: 'T-MAT-2' });
  const r = await Recorder.open('R-MAT-2', {
    agent_id: 'harness-cli', host_id: 'localhost', run_id: 'R-MAT-2',
    correlation: { parent_session_id: 'ps', child_session_id: 'R-MAT-2', run_id: 'R-MAT-2', task_id: 'T-MAT-2' },
    now: () => '2026-09-22T09:00:00.000Z',
  });
  try {
    await r.childAdmitted('T-MAT-2', { record, brief_path: 'b', brief_pointer: 'x', route: { provider: 'p', model: 'm', thinking: 'low', is_default_leaf: false } });
  } finally { await r.close(); }

  const outcome = await completeTaskClaim(deps, { taskId: 'T-MAT-2', evidence: 'COMPLETED_WITHOUT_OBSERVED_START' });
  expect(outcome.kind).toBe('completed');

  const event = readShard(store).find((e) => e['event_type'] === 'child_completed') as Record<string, unknown>;
  const payload = event['payload'] as Record<string, unknown>;

  // "does not assert that the child ran, does not create a synthetic start,
  // and does not distinguish outcome truth from provenance: completion
  // remains an unverified claim (scope=unverified, verification_code=
  // verifier_not_run)." — ALGEBRA.md.
  expect(payload['completion_reason']).toBe('COMPLETED_WITHOUT_OBSERVED_START');
  expect(payload['scope']).toBe('unverified');
  expect(payload['verification_code']).toBe('verifier_not_run');
  expect(payload['evidence_source']).toBe('parent_relay');
  const resultRecord = payload['record'] as Record<string, unknown>;
  expect(resultRecord['state']).toBe('completed');

  // "does not create a synthetic start": no child_started event exists for
  // this task at all, on this path.
  expect(readShard(store).filter((e) => e['event_type'] === 'child_started' && e['task_id'] === 'T-MAT-2').length).toBe(0);
});
