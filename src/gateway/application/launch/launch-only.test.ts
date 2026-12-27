// application/launch/launch-only.test.ts — behaviour tests for the extracted
// launch-only path (design B1, stage 3 of the local-harness split; initiative:). The nine
// launch-only behaviour tests are moved verbatim from
// composition/local-harness.test.ts (recorded in tests/parity/moves/
// local-harness-stage3.json) and an event-byte-parity check freezes the
// event corpus this path records. Fake runtime + temp store, exactly like
// the CLI tests: no real Herdr, no real children, never the live store at
// the real production store.

import { test, expect, afterEach } from '@jest/globals';
import { expectMsg } from '#tests/support/jest-assert.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProductionLocalHarness } from '#src/gateway/composition/production.ts';
import { Recorder } from '#src/orchestration/core/recorder.ts';
import type { HerdrExecutor, HerdrEnvelope } from '#src/runtime/herdr/types.ts';
import type { RunRequest } from '#src/gateway/contract.ts';
import { openSessionWriter } from '#src/store/session-writer.ts';
import { installMemoryPostgresStore } from '#tests/support/memory-postgres-store.ts';

interface Fixture {
  store: string;
  dir: string;
  brief: string;
  live: string[];
  output: Map<string, string>;
  executor: (args: string[]) => Promise<unknown>;
  executorCalls: string[][];
  harness: ReturnType<typeof createProductionLocalHarness>;
  memory: ReturnType<typeof installMemoryPostgresStore>;
  stderr: string[];
}

const memoryStores = new Map<string, ReturnType<typeof installMemoryPostgresStore>>();
const fixtureCleanups: Array<() => void> = [];
afterEach(() => { while (fixtureCleanups.length) fixtureCleanups.pop()!(); memoryStores.clear(); });

function setup(storeOverride?: string): Fixture {
  const store = storeOverride ?? fs.mkdtempSync(path.join(os.tmpdir(), 'app-harness-store-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-harness-ws-'));
  const brief = path.join(dir, 'brief.md');
  fs.writeFileSync(brief, '# brief\nDo the thing.\n');
  const live: string[] = [];
  const output = new Map<string, string>();
  const executorCalls: string[][] = [];
  let tabCounter = 0;
  const executor = async (args: string[]): Promise<HerdrEnvelope> => {
    executorCalls.push(args);
    const envelope = (result: Record<string, unknown>): HerdrEnvelope =>
      ({ id: 'test', result: result as { type: string } & Record<string, unknown> });
    if (args[0] === 'tab' && args[1] === 'create') {
      tabCounter += 1;
      const tab_id = `tab-${tabCounter}`;
      const pane_id = `pane-${tabCounter}`;
      live.push(pane_id);
      output.set(pane_id,
        'T1 ADMISSION provider=zai-coding-cn model=glm-5.3-flash thinking=low ' +
        'session_id=s-t1 run_id=r-t1 task_id=T1\n');
      return envelope({ type: 'tab_created', tab: { tab_id } });
    }
    if (args[0] === 'pane' && args[1] === 'list') {
      return envelope({ type: 'pane_list', panes: live.map((p) => ({ tab_id: `tab-${p.split('-')[1]}`, pane_id: p, cwd: dir })) });
    }
    if (args[0] === 'pane' && args[1] === 'run') return envelope({ type: 'pane_run' });
    if (args[0] === 'pane' && args[1] === 'close') {
      const paneId = args[2] ?? '';
      const i = live.indexOf(paneId);
      if (i >= 0) live.splice(i, 1);
      return envelope({ type: 'pane_closed' });
    }
    throw new Error(`fakeExecutor: unexpected args ${JSON.stringify(args)}`);
  };
  const stderr: string[] = [];
  const memory = installMemoryPostgresStore(store);
  memoryStores.set(path.resolve(store), memory);
  fixtureCleanups.push(() => { memory.close(); fs.rmSync(store, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true }); });
  const harness = createProductionLocalHarness({
    evidenceReaderPort: memory.reader,
    cwd: dir,
    now: () => new Date('2026-09-18T10:00:00Z'),
    stderr: (s) => stderr.push(s),
    runtime: {
      executor,
      listPanes: async () => live.map((p) => ({ pane_id: p, cwd: dir })),
      readPane: async (paneId) => output.get(paneId) ?? '',
    },
  });
  return { store, dir, brief, live, output, executor, executorCalls, harness, memory, stderr };
}

const launchRequest = (f: Fixture, extra: Partial<RunRequest> = {}): RunRequest => ({
  parentSession: 'psession-1',
  productId: 'school',
  workspace: 'w7',
  mode: 'launch_only',
  tasks: [{
    taskId: 'T1',
    taskCardPath: f.brief,
    provider: 'zai-coding-cn',
    model: 'glm-5.3-flash',
    thinking: 'low',
    ownedPaths: [f.brief],
    isDefaultLeaf: false,
  }],
  livenessWindowMs: 50,
  ...extra,
});

function storedEvents(store: string): Record<string, unknown>[] {
  const memory = memoryStores.get(path.resolve(store));
  return (memory?.events() ?? []) as unknown as Record<string, unknown>[];
}

test('launch_only: healthy launch completes with a protocol-confirmed start and a snake_case admission payload', async () => {
  const f = setup();
  const outcome = await f.harness.startRun(launchRequest(f));
  expect(outcome.kind).toBe('completed');
  if (outcome.kind !== 'completed') return;
  const task = outcome.tasks[0]!;
  expect(task.taskId).toBe('T1');
  expect(task.tabId ?? '').toMatch(/^tab-/);
  expect(task.paneId ?? '').toMatch(/^pane-/);
  expect(task.liveness?.kind).toBe('protocol');
  // THE recorded payload must keep the ORIGINAL snake_case evidence keys —
  // the internal DTO is camelCase, the persisted corpus is not.
  const admitted = storedEvents(f.store).find((e) => e.event_type === 'child_admitted')!;
  expect(admitted.product_id).toBe('school');
  const occupancy = (admitted.payload as Record<string, unknown>)['occupancy'] as Record<string, unknown>;
  expectMsg([...Object.keys(occupancy)].sort(), 'persisted occupancy evidence keys are byte-compatible with the pre-seam corpus').toStrictEqual(['backed', 'live_runtime_panes', 'stale', 'unbacked']);
  // The pinned child prompt carries the run identity as its first message,
  // giving the usage probe durable binding evidence.
  const paneRun = f.executorCalls.find((args) => args[0] === 'pane' && args[1] === 'run');
  expectMsg(paneRun, 'the child was launched through pane run').toBeTruthy();
  expect(paneRun?.at(-1) ?? '').toMatch(/run_id=.+role=leaf/);
  expect(paneRun?.at(-1) ?? '').toMatch(/task_id=T1/);
  // The pane was created and never reclaimed on a healthy launch.
  expect(f.live.length).toBe(1);
});

test('launch_only: malformed executor pane census remains fail-closed', async () => {
  const f = setup();
  const executor = (async (args: string[]) => {
    if (args[0] === 'pane' && args[1] === 'list') {
      return { id: 'test', result: { type: 'pane_list', panes: [{}] } };
    }
    return f.executor(args);
  }) as unknown as HerdrExecutor;
  const harness = createProductionLocalHarness({
    evidenceReaderPort: f.memory.reader,
    cwd: f.dir,
    now: () => new Date('2026-09-18T10:00:00Z'),
    runtime: { executor, readPane: async (paneId) => f.output.get(paneId) ?? '' },
  });

  const outcome = await harness.startRun(launchRequest(f));
  expect(outcome.kind).toBe('refused');
  if (outcome.kind === 'refused') expect(outcome.evidence.code).toBe('PANE_UNAVAILABLE');
  expect(f.executorCalls.some((args) => args[0] === 'tab' && args[1] === 'create')).toBeFalsy();
});

test('launch_only: a full cap REFUSES with named evidence and no pane', async () => {
  const f = setup();
  // Seed ONE live-backed occupying claim so the cap of 1 is genuinely full.
  const seed = await openSessionWriter('seed-0');
  await seed.append({ event_type: 'child_admitted', agent_id: 'harness-cli', host_id: 'localhost', task_id: 'T0', run_id: 'run-t0',
    correlation: { run_id: 'run-t0', task_id: 'T0' }, payload: { record: { task_id: 'T0', run_id: 'run-t0', provider: 'zai-coding-cn',
      model: 'glm-5.3-flash', thinking: 'low', brief_path: '/x/t0.md',
      tab_id: 'tab-seed', pane_id: 'pane-seed', state: 'started', created_at: '2026-09-17T00:00:00.000Z' } },
    delivery: { capability: 'queued', exactly_once: false, source_event_id: null } });
  await seed.close();
  f.live.push('pane-seed');
  const outcome = await f.harness.startRun(launchRequest(f, { maxConcurrency: '1' }));
  expect(outcome.kind).toBe('refused');
  if (outcome.kind !== 'refused') return;
  expect(outcome.evidence.code).toBe('CONSERVATIVE_DEFAULT');
  expect(outcome.evidence.decisionRecorded).toBe(true);
  const events = storedEvents(f.store);
  expectMsg(events.some((e) => e.event_type === 'decision_recorded'), 'refusal is a recorded policy decision').toBeTruthy();
  expectMsg(!events.some((e) => e.event_type === 'child_admitted' && e.task_id === 'T1'), 'nothing was reserved for the refused task').toBeTruthy();
  expectMsg(f.executorCalls.filter((a) => a[0] === 'tab').length, 'no pane was ever created').toBe(0);
});

test('parity: the launch-only path records the frozen event-type sequence and StoredEvent envelope', async () => {
  const f = setup();
  const outcome = await f.harness.startRun(launchRequest(f));
  expectMsg(outcome.kind, JSON.stringify(outcome).slice(0, 300)).toBe('completed');
  const events = storedEvents(f.store);
  // The exact event-type multiset this path records — any schema/cycle
  // regression on the extracted path shows up here first.
  expectMsg(events.map((e) => e.event_type).sort(), 'the launch-only path records exactly this event corpus').toStrictEqual([
    'agent_registered',
    'child_admitted',
    'child_started',
    'pane_lifecycle', 'pane_lifecycle',
  ]);
  // Every recorded event stays inside the StoredEvent envelope — no key
  // added anywhere on the extracted path (`product_id` is optional and
  // only present on Product-attributed events).
  const envelopeSuperset = [
    'agent_id', 'correlation', 'delivery', 'event_id', 'event_type', 'host_id',
    'payload', 'product_id', 'recorded_at', 'redaction', 'schema_version', 'session_id', 'session_seq',
    'source_at', 'run_id', 'task_id', 'project_id', 'prd_id', 'epic_id', 'story_id',
  ];
  for (const event of events) {
    const unknown = Object.keys(event).filter((k) => !envelopeSuperset.includes(k));
    expectMsg(unknown, `every recorded key of ${String(event.event_type)} stays inside the StoredEvent envelope`).toStrictEqual([]);
  }
  // The run's bookkeeping events keep the core envelope keys frozen
  // byte-for-byte (optional addressing keys — run_id/task_id/source_at —
  // ride on top per event type, exactly as the writer contract allows).
  const coreKeys = [
    'agent_id', 'correlation', 'delivery', 'event_id', 'event_type', 'host_id',
    'payload', 'product_id', 'recorded_at', 'redaction', 'schema_version', 'session_id', 'session_seq',
  ];
  for (const eventType of ['child_admitted', 'child_started']) {
    const event = events.find((e) => e.event_type === eventType)!;
    const keys = Object.keys(event).sort();
    expectMsg(keys.filter((k) => !coreKeys.includes(k) && !['run_id', 'task_id', 'source_at'].includes(k)),
      `${eventType} carries no envelope key outside the frozen StoredEvent contract`).toStrictEqual([]);
    for (const k of coreKeys) expect(keys).toContain(k);
  }
  const admittedEvent = events.find((e) => e.event_type === 'child_admitted')!;
  expectMsg((admittedEvent.correlation as Record<string, unknown>)['parent_session_id'], 'child_admitted keeps the parent session correlation').toBe('psession-1');
  expectMsg((admittedEvent.correlation as Record<string, unknown>)['run_id'], 'child_admitted names the run in its correlation').toBe(outcome.kind === 'completed' ? outcome.runId : '');
  // Correlation/usage/session binding stays intact on the extracted path:
  // every event carries this launch's run id and shard session id.
  for (const event of events) {
    const correlation = event.correlation as Record<string, unknown> | undefined;
    const eventRunId = event.run_id ?? correlation?.['run_id'];
    expectMsg(String(eventRunId), 'every launch-only event names the run (directly or via correlation)').toBe(outcome.kind === 'completed' ? outcome.runId : '');
    expectMsg(String(event.session_id), 'every launch-only event binds the run session id').toBe(outcome.kind === 'completed' ? outcome.tasks[0]!.sessionId : '');
  }
});
