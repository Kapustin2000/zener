import { test, expect } from '@jest/globals';
import { expectMsg } from '#tests/support/jest-assert.ts';
import type { Recorder } from '../core/recorder.ts';
import { runLoop } from './run-loop.ts';

const node = (task_id: string) => ({ task_id, status: 'ready' } as never);
const tick = (toLaunch: readonly string[] = []) => ({
  plan: {}, launchedThisTick: toLaunch, toLaunch, failedLaunches: [], recordedPlan: {},
});

function harness(overrides: Record<string, unknown> = {}) {
  const ends: unknown[] = [];
  const integrity: unknown[] = [];
  const recorder = {
    runEnd: (payload: unknown) => { ends.push(payload); },
    record: (event: unknown) => { integrity.push(event); },
  } as unknown as Recorder;
  const running = new Map<string, { bootedAt: number; record: { state: string }; admission?: unknown }>();
  const d = {
    nodes: [node('A')], running, completed: [], failed: [], unverified: [], recorder,
    schedulerRunId: 'RUN-scheduler-own',
    storeWriteFailures: { count: 0 }, capResolution: { requested: null, effective: 7, source: 'default' as const },
    plans: 0, launches: 0, lockDeferrals: [], admissionTimeoutMs: 120_000, clock: () => 0,
    tick: async () => tick(), observeNext: async () => ({ message: null }), relayClosed: () => false,
    allSourcesClosed: () => false, routeMessage: async () => {}, routeEof: async () => {},
    failTask: async () => {}, readDeadlockCensus: async () => null, ...overrides,
  };
  return { d, ends, integrity, running };
}

test('deadlocked graph records outcome and terminates', async () => {
  const { d, ends } = harness();
  const result = await runLoop(d as never);
  expect(result.outcome).toBe('deadlocked');
  expect(ends.length).toBe(1);
  expect((ends[0] as { outcome: string }).outcome).toBe('deadlocked');
});

test('source EOF ends loop without inventing a task failure', async () => {
  let failed = 0;
  let started = false;
  const { d, running, ends } = harness({
    tick: async () => { if (!started) { started = true; running.set('A', { bootedAt: 0, record: { state: 'admitted' }, admission: true }); return tick(['A']); } return tick(); },
    relayClosed: () => true, allSourcesClosed: () => true,
    routeEof: async () => { running.clear(); },
    failTask: async () => { failed += 1; },
  });
  await runLoop(d as never);
  expect(failed).toBe(0);
  expect(ends.length).toBe(1);
});

test('run_end is emitted exactly once with stable outcome keys', async () => {
  const { d, ends } = harness({ nodes: [] });
  const result = await runLoop(d as never);
  expect(result.outcome).toBe('all_terminal');
  expect(ends.length).toBe(1);
  expect(Object.keys(ends[0] as object).sort()).toStrictEqual(['completed', 'failed', 'outcome', 'store_write_failures', 'unverified']);
});

// --- N7-S5-IDEMPOTENCY path 3: error isolation around routeMessage ---

test('P3: routeMessage throw is isolated — dispatch loop survives and records integrity condition', async () => {
  // RED (witnessed above): without the try/catch, the throw escaped runLoop.
  // With the fix, the loop absorbs the error and continues to termination.
  let throwCount = 0;
  let threw = false;
  let iteration = 0;
  const ends: unknown[] = [];
  const integrity: unknown[] = [];
  const completed: string[] = [];
  const recorder = {
    runEnd: (p: unknown) => { ends.push(p); },
    record: (e: unknown) => { integrity.push(e); },
    integrityCondition: (p: unknown, o?: unknown) => { integrity.push({ type: 'integrity_condition', payload: p, opts: o }); return {}; },
    readCommitted: () => [],
  } as never;
  const running = new Map<string, { bootedAt: number; record: { state: string }; admission?: unknown }>();
  const d = {
    // One node that is not yet complete — this prevents the loop from
    // short-circuiting before reaching observeNext on the first tick.
    nodes: [node('A')], running, completed, failed: [], unverified: [], recorder,
    storeWriteFailures: { count: 0 }, capResolution: { requested: null, effective: 7, source: 'default' as const },
    plans: 0, launches: 0, lockDeferrals: [], admissionTimeoutMs: 120_000, clock: () => 0,
    tick: async () => {
      iteration++;
      if (iteration >= 2) {
        // After the bad message, mark A complete so the loop terminates.
        if (!completed.includes('A')) completed.push('A');
      }
      // First tick: toLaunch=['A'] but nothing launched yet — running is empty
      // so we fall through to observeNext (not deadlocked because toLaunch > 0).
      return { plan: {}, launchedThisTick: [] as string[], toLaunch: ['A'], failedLaunches: [], recordedPlan: {} };
    },
    observeNext: async () => {
      if (!threw) return { message: 'bad-message' };
      return { message: null };
    },
    relayClosed: () => threw,
    allSourcesClosed: () => threw,
    routeMessage: async (_msg: unknown) => {
      throwCount += 1;
      threw = true;
      throw new Error('consumer exploded');
    },
    routeEof: async () => {},
    failTask: async () => {},
    readDeadlockCensus: async () => null,
  };
  // Without the fix this would throw. With the fix it terminates normally.
  const result = await runLoop(d as never);
  expectMsg(throwCount, 'routeMessage was called once').toBe(1);
  expectMsg(result.outcome, 'loop must terminate, not throw').toBe('all_terminal');
  // The integrity condition must be recorded for the named consumer error
  const hasIntegrity = integrity.some((e) => {
    const ie = e as { payload?: { scope?: string } };
    return ie.payload?.scope === 'dispatch_loop_consumer_error';
  });
  expectMsg(hasIntegrity, 'consumer error must surface as named integrity_condition').toBeTruthy();
});
