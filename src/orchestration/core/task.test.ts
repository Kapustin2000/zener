// harness/core/task.test.ts — state machine legality, named rejections, malformed-output semantics.

import { test, expect } from '@jest/globals';
import { expectMsg } from '#tests/support/jest-assert.ts';
import { makeTaskRecord, transition, malformedOutput, agentId, sessionId, runId, taskId, hostId } from './task.ts';
import type { TaskRecord } from './types.ts';

const ISO = '2026-09-14T10:00:00.000Z';

function rec(): TaskRecord {
  return makeTaskRecord({
    task_id: 'T1', run_id: 'R1', session_id: 'sess-1', agent_id: 'worker',
    parent_session_id: 'sess-parent', provider: 'zai-coding-cn', model: 'glm-5.3-flash',
    thinking: 'low', brief_path: 'brief.md', created_at: ISO,
  });
}

function legal(from: TaskRecord, event: Parameters<typeof transition>[1], expectedState: string, opts?: object) {
  const r = transition(from, event, opts as never);
  expectMsg(r.ok, `${from.state} -[${event}]-> should be legal`).toBe(true);
  if (r.ok) expect(r.record.state).toBe(expectedState);
  return r;
}
function illegal(from: TaskRecord, event: Parameters<typeof transition>[1], opts?: object) {
  const r = transition(from, event, opts as never);
  expectMsg(r.ok, `${from.state} -[${event}]-> should be ILLEGAL`).toBe(false);
  if (!r.ok) expect(r.code).toBe('ERR_ILLEGAL_TRANSITION');
  return r;
}

test('every legal transition', () => {
  const a = rec();
  legal(a, 'started', 'started');
  const s = transition(a, 'started');
  expect(s.ok).toBeTruthy();
  if (!s.ok) throw new Error('unreachable: started transition failed');
  legal(s.record, 'running', 'running');
  const r = transition(s.record, 'running'); expect(r.ok).toBeTruthy();
  if (!r.ok) throw new Error('unreachable: running transition failed');
  legal(r.record, 'completed', 'completed');
  const c = transition(r.record, 'completed'); expect(c.ok).toBeTruthy();
  if (!c.ok) throw new Error('unreachable: completed transition failed');
  legal(c.record, 'verified', 'verified');
  const v = transition(c.record, 'verified'); expect(v.ok).toBeTruthy();
  if (!v.ok) throw new Error('unreachable: verified transition failed');
  legal(v.record, 'pane_reclaimable', 'pane_reclaimable');

  // started -> failed -> retryable / verified
  const f = transition(s.record, 'failed'); expect(f.ok).toBeTruthy();
  if (!f.ok) throw new Error('unreachable: failed transition failed');
  legal(f.record, 'retry', 'retryable');
  legal(f.record, 'verified', 'verified');

  // launch-only completion is legal only with its explicit, named evidence.
  const launchOnly = transition(a, 'completed', { completion_reason: 'COMPLETED_WITHOUT_OBSERVED_START' });
  expect(launchOnly.ok).toBeTruthy();
  if (launchOnly.ok) expect(launchOnly.record.state).toBe('completed');

  // admitted -> failed -> retryable restores the pre-start failure retry path
  const admittedFailure = transition(a, 'failed'); expect(admittedFailure.ok).toBeTruthy();
  if (!admittedFailure.ok) throw new Error('unreachable: admittedFailure transition failed');
  legal(admittedFailure.record, 'retry', 'retryable');

  // running -> failed also legal
  legal(r.record, 'failed', 'failed');

  // running -> contact_unknown via silent_alive
  legal(r.record, 'contact_lost', 'contact_unknown', { contact_reason: 'silent_alive' });

  // failed -> verified -> pane_reclaimable
  const fv = transition(f.record, 'verified'); expect(fv.ok).toBeTruthy();
  if (!fv.ok) throw new Error('unreachable: fv transition failed');
  legal(fv.record, 'pane_reclaimable', 'pane_reclaimable');
});

test('illegal transitions rejected BY NAME', () => {
  const a = rec();
  const s = transition(a, 'started'); expect(s.ok).toBeTruthy();
  const r = transition(s.record!, 'running'); expect(r.ok).toBeTruthy();
  const c = transition(r.record!, 'completed'); expect(c.ok).toBeTruthy();
  const v = transition(c.record!, 'verified'); expect(v.ok).toBeTruthy();

  // admitted -> verified illegal (headline case)
  illegal(a, 'verified');
  // completed -> running illegal (headline case)
  illegal(r.record!, 'running');
  illegal(r.record!, 'running');
  // terminal states refuse everything
  illegal(v.record!, 'running');
  illegal(v.record!, 'verified');
  const pr = transition(v.record!, 'pane_reclaimable'); expect(pr.ok).toBeTruthy();
  for (const ev of ['started', 'running', 'failed', 'retry', 'verified'] as const) {
    illegal(pr.record!, ev);
  }
  // retryable is terminal pending re-admission as a new attempt
  const f = transition(s.record!, 'failed'); expect(f.ok).toBeTruthy();
  const rt = transition(f.record!, 'retry'); expect(rt.ok).toBeTruthy();
  illegal(rt.record!, 'running');
  illegal(rt.record!, 'retry');
  // contact_unknown is terminal
  const cu = transition(r.record!, 'contact_lost', { contact_reason: 'silent_alive' });
  expect(cu.ok).toBeTruthy();
  illegal(cu.record!, 'retry');
  illegal(cu.record!, 'verified');
  illegal(cu.record!, 'failed');
});

test('contact_unknown ONLY from running and ONLY via silent_alive', () => {
  const a = rec();
  const s = transition(a, 'started'); expect(s.ok).toBeTruthy();
  // from admitted: illegal
  illegal(a, 'contact_lost', { contact_reason: 'silent_alive' });
  // from started: illegal
  illegal(s.record!, 'contact_lost', { contact_reason: 'silent_alive' });
  // from running WITHOUT silent_alive reason: rejected with a named, DIFFERENT error
  const r = transition(s.record!, 'running'); expect(r.ok).toBeTruthy();
  const badReason = transition(r.record!, 'contact_lost', { contact_reason: 'malformed_result' });
  expect(badReason.ok).toBe(false);
  if (!badReason.ok) {
    expect(badReason.code).not.toBe('ERR_ILLEGAL_TRANSITION');
    expect(badReason.code).toBe('ERR_CONTACT_LOST_REQUIRES_SILENT_ALIVE');
  }
  const noReason = transition(r.record!, 'contact_lost');
  expect(noReason.ok).toBe(false);
  if (!noReason.ok) expect(noReason.code).toBe('ERR_CONTACT_LOST_REQUIRES_SILENT_ALIVE');
  // the ONLY legal path
  if (!r.ok) throw new Error('unreachable: r transition failed');
  legal(r.record, 'contact_lost', 'contact_unknown', { contact_reason: 'silent_alive' });
});

test('malformed output => failed + retryable, NEVER contact_unknown', () => {
  const a = rec();
  const s = transition(a, 'started'); expect(s.ok).toBeTruthy();
  const r = transition(s.record!, 'running'); expect(r.ok).toBeTruthy();
  const m = malformedOutput(r.record!);
  expect(m.ok).toBe(true);
  if (m.ok) {
    expectMsg(m.record.state, 'malformed output maps to failed').toBe('failed');
    expect(m.record.state).not.toBe('contact_unknown');
  }
  const rt = transition(m.record!, 'retry');
  expectMsg(rt.ok, 'failed from malformed output is retryable').toBe(true);
  if (rt.ok) expect(rt.record.state).toBe('retryable');

  // malformed from started too
  const m2 = malformedOutput(s.record!);
  expect(m2.ok).toBeTruthy();
  if (m2.ok) expect(m2.record.state).toBe('failed');

  // explicit cross-assertion: no path from malformed_output reaches contact_unknown
  // (state after malformed is failed; contact_lost from failed is illegal)
  illegal(m.record!, 'contact_lost', { contact_reason: 'silent_alive' });
});

test('admitted -> completed is refused without explicit launch-only evidence', () => {
  const refused = transition(rec(), 'completed');
  expect(refused.ok).toBe(false);
  if (!refused.ok) expect(refused.code).toBe('ERR_COMPLETION_REQUIRES_EXPLICIT_EVIDENCE');
});

// Moved from the deleted src/evidence/correlation/ids.test.ts:
// task.ts is now the sole consumer of these id constructors.
const VALID_IDS = ['a', 'session-1', 'x'.repeat(256), 'run:2026-09-14#1'];
