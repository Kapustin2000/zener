// src/orchestration/schedule/planning/planner.test.ts — OWNED BY S2.
import { test, expect } from '@jest/globals';
import { expectMsg } from '#tests/support/jest-assert.ts';
import { plan, DEFAULT_MAX_SAFE_CONCURRENCY } from './planner.ts';
import type { Plan, TaskNode } from '../types.ts';

let seq = 0;
function mk(over: Partial<TaskNode> & { task_id: string }): TaskNode {
  seq += 1;
  return {
    feature_id: 'F',
    dependencies: [],
    contract_dependencies: [],
    owned_paths: [],
    required_provider: 'zai-coding-cn',
    required_model: 'glm-5.3-flash',
    required_thinking: 'low',
    reversibility: 'reversible',
    status: 'ready',
    ...over,
  };
}

function assertEveryBlockedHasReason(p: Plan): void {
  for (const b of p.blocked) {
    expectMsg(b.code, `blocked node ${b.task_id} has no reason code`).toBeTruthy();
    expectMsg(typeof b.detail === 'string' && b.detail.length > 0, `blocked node ${b.task_id} has no detail`).toBeTruthy();
  }
  for (const d of p.decisions) {
    if (!d.admitted) {
      expectMsg(d.code, `non-admitted decision ${d.task_id} has no reason code`).toBeTruthy();
      expectMsg(d.detail && d.detail.length > 0, `non-admitted decision ${d.task_id} has no detail`).toBeTruthy();
    }
  }
  expectMsg(p.decisions.length, 'sanity').toBe(p.decisions.length);
}

function makeNodes(ids: string[]): TaskNode[] {
  return ids.map((id) => mk({ task_id: id }));
}

test('independent nodes => all ready, one parallel group', () => {
  const nodes = makeNodes(['t1', 't2', 't3']);
  const p = plan(nodes);
  expect([...p.ready].sort()).toStrictEqual(['t1', 't2', 't3']);
  expect(p.blocked.length).toBe(0);
  expect(p.parallel_groups.length).toBe(1);
  const group = p.parallel_groups[0];
  if (group === undefined) throw new Error('parallel group missing');
  expect(group.length).toBe(3);
  expect(p.decisions.length).toBe(3);
  expect(p.decisions.every((d) => d.admitted)).toBeTruthy();
  assertEveryBlockedHasReason(p);
});

test('dependency not done => DEP_WAIT; contract dependency => CONTRACT_WAIT', () => {
  const nodes = [
    mk({ task_id: 'pre', status: 'ready' }),
    mk({ task_id: 'dep', dependencies: ['pre'] }),
    mk({ task_id: 'cdep', contract_dependencies: ['pre'] }),
  ];
  const p = plan(nodes);
  const dep = p.blocked.find((b) => b.task_id === 'dep');
  const cdep = p.blocked.find((b) => b.task_id === 'cdep');
  expect(dep?.code).toBe('DEP_WAIT');
  expect(cdep?.code).toBe('CONTRACT_WAIT');
  expect(dep?.code).not.toBe(cdep?.code);
  assertEveryBlockedHasReason(p);
});

test('overlapping owned_paths with a running node => PATH_CONFLICT', () => {
  const nodes = [
    mk({ task_id: 'runner', status: 'running', owned_paths: ['src/a.ts'] }),
    mk({ task_id: 'clash', owned_paths: ['src/a.ts', 'src/b.ts'] }),
  ];
  const p = plan(nodes, { running: ['runner'] });
  const b = p.blocked.find((x) => x.task_id === 'clash');
  expect(b?.code).toBe('PATH_CONFLICT');
  expect(b?.detail ?? '').toMatch(/runner/);
  assertEveryBlockedHasReason(p);
});

test('cap reduces concurrency with CONSERVATIVE_DEFAULT carrying cap value', () => {
  const nodes = makeNodes(['t1', 't2', 't3', 't4', 't5', 't6']);
  const p = plan(nodes, { cap: 4 });
  expect(p.cap).toBe(4);
  // Cap-deferral is a scheduling choice: deferred nodes stay in `ready`,
  // are NOT in `runnable_now`, and are NOT in `blocked`.
  const cappedDecisions = p.decisions.filter((d) => d.code === 'CONSERVATIVE_DEFAULT');
  expect(cappedDecisions.length).toBe(2);
  for (const d of cappedDecisions) {
    expect(d.admitted).toBe(false);
    expectMsg(d.detail ?? '', `detail must carry cap value: ${d.detail}`).toMatch(/4/);
    expectMsg(p.ready.includes(d.task_id), 'cap-deferred node must be in ready').toBeTruthy();
    expectMsg(!p.runnable_now.includes(d.task_id), 'cap-deferred node must not be in runnable_now').toBeTruthy();
    expectMsg(!p.blocked.some((b) => b.task_id === d.task_id), 'cap-deferred node must NOT be in blocked').toBeTruthy();
  }
  expect(p.runnable_now.length).toBe(4);
  expect(p.ready.length).toBe(6);
  expectMsg(!p.blocked.some((b) => b.code === 'CONSERVATIVE_DEFAULT'), 'blocked must not contain cap-deferral').toBeTruthy();
  assertEveryBlockedHasReason(p);
});

test('dependency cycle => CYCLE_REJECTED', () => {
  const nodes = [
    mk({ task_id: 'a', dependencies: ['b'] }),
    mk({ task_id: 'b', dependencies: ['a'] }),
  ];
  const p = plan(nodes);
  expect(p.blocked.length).toBe(2);
  expect(p.blocked.every((b) => b.code === 'CYCLE_REJECTED')).toBeTruthy();
  assertEveryBlockedHasReason(p);
});

test('every blocked node carries a reason code + detail — whole-plan assertion, no exceptions', () => {
  // Kitchen-sink scenario hitting every code at once.
  const nodes: TaskNode[] = [
    mk({ task_id: 'done-a', status: 'done' }),
    mk({ task_id: 'run-now', status: 'running', owned_paths: ['busy.ts'] }),
    mk({ task_id: 'free-1', owned_paths: ['x/1.ts'] }),
    mk({ task_id: 'free-2', owned_paths: ['x/2.ts'] }),
    mk({ task_id: 'free-3', owned_paths: ['x/3.ts'] }),
    mk({ task_id: 'free-4', owned_paths: ['x/4.ts'] }),
    mk({ task_id: 'free-5', owned_paths: ['x/5.ts'] }),
    mk({ task_id: 'dep-blocked', dependencies: ['done-a', 'missing'] }),
    mk({ task_id: 'contract-blocked', contract_dependencies: ['unfrozen'] }),
    mk({ task_id: 'path-blocked', owned_paths: ['busy.ts'] }),
    mk({ task_id: 'irr', reversibility: 'irreversible' }),
    mk({ task_id: 'cyc-1', dependencies: ['cyc-2'] }),
    mk({ task_id: 'cyc-2', dependencies: ['cyc-1'] }),
    mk({ task_id: 'dead', status: 'failed' }),
  ];
  const p = plan(nodes, {
    cap: 4,
    running: ['run-now'],
    routeQuotaExhausted: () => false,
    paneUnavailable: (n) => n.task_id === 'pane-blocked',
  });
  // Add quota/pane cases via dedicated scenario (predicates above are per-node).
  const p2 = plan([mk({ task_id: 'quota-blocked' })], { routeQuotaExhausted: () => true });
  const p3 = plan([mk({ task_id: 'pane-blocked' })], { paneUnavailable: () => true });
  expect(p2.blocked[0]?.code).toBe('PROVIDER_CAPACITY');
  expect(p3.blocked[0]?.code).toBe('PANE_UNAVAILABLE');

  const codes = new Set([
    ...p.blocked.map((b) => b.code),
    ...p2.blocked.map((b) => b.code),
    ...p3.blocked.map((b) => b.code),
  ]);
  // CONSERVATIVE_DEFAULT is a scheduling choice: it lives in decisions, never in blocked.
  const decisionCodes = new Set([p, p2, p3].flatMap((pp) => pp.decisions.map((d) => d.code ?? '')));
  expectMsg(decisionCodes.has('CONSERVATIVE_DEFAULT'), 'missing CONSERVATIVE_DEFAULT decision coverage').toBeTruthy();
  expectMsg(!codes.has('CONSERVATIVE_DEFAULT'), 'CONSERVATIVE_DEFAULT must not appear in blocked').toBeTruthy();
  for (const expected of [
    'DEP_WAIT', 'CONTRACT_WAIT', 'PATH_CONFLICT', 'PROVIDER_CAPACITY',
    'PANE_UNAVAILABLE', 'POLICY_GATE', 'LAUNCH_FAILED', 'CYCLE_REJECTED',
  ]) {
    expectMsg(codes.has(expected as never), `missing coverage for ${expected}`).toBeTruthy();
  }
  assertEveryBlockedHasReason(p);
  assertEveryBlockedHasReason(p2);
  assertEveryBlockedHasReason(p3);
  // Every non-admitted decision across all plans has a code.
  for (const planP of [p, p2, p3]) {
    for (const d of planP.decisions) {
      if (!d.admitted) expectMsg(d.code, `${d.task_id} admitted=false without code`).toBeTruthy();
    }
  }
});

test('determinism: shuffled input yields deep-equal Plan', () => {
  const nodes: TaskNode[] = [
    mk({ task_id: 'a', owned_paths: ['p1'] }),
    mk({ task_id: 'b', dependencies: ['a'] }),
    mk({ task_id: 'c', contract_dependencies: ['a'] }),
    mk({ task_id: 'd', owned_paths: ['p1'] }),
    mk({ task_id: 'e', reversibility: 'irreversible' }),
    mk({ task_id: 'f', status: 'failed' }),
    mk({ task_id: 'g', dependencies: ['g'] }),
  ];
  const opts = { cap: 3, running: [], paneUnavailable: () => false };
  const baseline = plan(nodes, opts);
  let seed = 12345;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  for (let i = 0; i < 20; i += 1) {
    const shuffled = [...nodes];
    for (let j = shuffled.length - 1; j > 0; j -= 1) {
      const k = Math.floor(rnd() * (j + 1));
      const left = shuffled[j];
      const right = shuffled[k];
      if (left === undefined || right === undefined) throw new Error('shuffle index unexpectedly missing');
      shuffled[j] = right;
      shuffled[k] = left;
    }
    expectMsg(plan(shuffled, opts), `mismatch on shuffle ${i}`).toStrictEqual(baseline);
  }
});
