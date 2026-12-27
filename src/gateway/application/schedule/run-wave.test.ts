// Stage 2 of the local-harness split (design B1): the scheduled wave path
// extracted into run-wave.ts gets its own suite. The three scheduled-path
// behaviour tests are moved verbatim from composition/local-harness.test.ts
// (recorded in tests/parity/moves/local-harness-stage2.json) and an
// event-byte-parity check freezes the event corpus this path records.

import { test, expect, afterEach } from '@jest/globals';
import { expectMsg } from '#tests/support/jest-assert.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProductionLocalHarness } from '#src/gateway/composition/production.ts';
import type { HerdrExecutor, HerdrEnvelope } from '#src/runtime/herdr/types.ts';
import type { RunRequest } from '#src/gateway/contract.ts';
import { installMemoryPostgresStore } from '#tests/support/memory-postgres-store.ts';
import type { AgentDefinition } from '#src/gateway/spawn/types.ts';

// item A2: a fixed stand-in resolution result for scheduled-path tests that
// inject `resolveLeafAgent` — these tests exercise the spawn-v2 composition
// itself, not reading the agent file (that is agent-file.test.ts's job).
const stubResolvedAgent: AgentDefinition = {
  name: 'leaf', body: 'You are the leaf agent.', sourcePath: '/agents/leaf/AGENT.md',
  definitionHash: 'a'.repeat(64),
};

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
}

const memoryStores = new Map<string, ReturnType<typeof installMemoryPostgresStore>>();
const fixtureCleanups: Array<() => void> = [];
afterEach(() => { while (fixtureCleanups.length) fixtureCleanups.pop()!(); memoryStores.clear(); });

function setup(): Fixture {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'run-wave-store-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-wave-ws-'));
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
  const memory = installMemoryPostgresStore(store);
  memoryStores.set(path.resolve(store), memory);
  fixtureCleanups.push(() => { memory.close(); fs.rmSync(store, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true }); });
  const harness = createProductionLocalHarness({
    evidenceReaderPort: memory.reader,
    cwd: dir,
    now: () => new Date('2026-09-18T10:00:00Z'),
    runtime: {
      executor,
      listPanes: async () => live.map((p) => ({ pane_id: p, cwd: dir })),
      readPane: async (paneId) => output.get(paneId) ?? '',
    },
  });
  return { store, dir, brief, live, output, executor, executorCalls, harness, memory };
}

function storedEvents(store: string): Record<string, unknown>[] {
  const memory = memoryStores.get(path.resolve(store));
  return (memory?.events() ?? []) as unknown as Record<string, unknown>[];
}

test('scheduled: a single task runs through the UNCHANGED runScheduler and reports the scheduler view', async () => {
  const f = setup();
  const intercom = {
    queue: [
      { task_id: null, text: 'T1 ADMISSION provider=zai-coding-cn model=glm-5.3-flash thinking=low session_id=sess-t1 run_id=sched-T1 task_id=T1', at: 1 },
      { task_id: null, text: 'T1 COMPLETE: ok', at: 2 },
    ],
    async next() { return this.queue.shift() ?? null; },
    closed: (): boolean => false,
  };
  const harness = createProductionLocalHarness({
    evidenceReaderPort: f.memory.reader,
    cwd: f.dir,
    now: () => new Date('2026-09-18T10:00:00Z'),
    runtime: {
      executor: f.executor as Parameters<typeof createProductionLocalHarness>[0]['runtime'] extends infer R ? R extends { executor?: infer E } ? E : never : never,
      listPanes: async () => f.live.map((p) => ({ pane_id: p, cwd: f.dir })),
      readPane: async (paneId) => f.output.get(paneId) ?? '',
    },
    // cast: the injected test double satisfies the structural source
    intercom: intercom as unknown as import('#src/orchestration/schedule/ports.ts').IntercomSource,
    resolveLeafAgent: async () => stubResolvedAgent,
  });
  const outcome = await harness.startRun({
    parentSession: 'psession-1',
    productId: 'school', defaultAgentFile: '/agents/leaf/AGENT.md',
    workspace: 'w7',
    mode: 'scheduled',
    surface: 'spawn',
    tasks: [{
      taskId: 'T1', taskCardPath: f.brief,
      provider: 'zai-coding-cn', model: 'glm-5.3-flash', thinking: 'low',
      ownedPaths: [f.brief],
      verifyCommand: ['node', '-e', 'process.exit(0)'],
    }],
  });
  expectMsg(outcome.kind, JSON.stringify(outcome).slice(0, 300)).toBe('completed');
  if (outcome.kind !== 'completed') return;
  const view = outcome.tasks[0]!.scheduler!;
  expectMsg(view.outcome, JSON.stringify({ result: view.result, events: storedEvents(f.store).map((event) => ({ type: event.event_type, payload: event.payload })) })).toBe('all_terminal');
  expect([...view.failed]).toStrictEqual([]);
  const events = storedEvents(f.store);
  expect(events.filter((event) => event.event_type !== 'usage_recorded' && event.event_type !== 'integrity_condition')
    .every((event) => event.product_id === 'school')).toBeTruthy();
  expect(events[0]!['event_type']).toBe('run_start');
  expectMsg(events.some((e) => e.event_type === 'run_end'), 'run_end closes the run').toBeTruthy();
  expectMsg(events.some((e) => e.event_type === 'child_completed'), 'the child completed').toBeTruthy();
});

test('parity: the scheduled wave path records the frozen event-type sequence and StoredEvent envelope', async () => {
  const f = setup();
  const intercom = {
    queue: [
      { task_id: null, text: 'P ADMISSION provider=zai-coding-cn model=glm-5.3-flash thinking=low session_id=sess-p run_id=sched-P task_id=P', at: 1 },
      { task_id: null, text: 'P COMPLETE: ok', at: 2 },
    ],
    async next() { return this.queue.shift() ?? null; },
    closed: (): boolean => false,
  };
  const harness = createProductionLocalHarness({
    cwd: f.dir,
    evidenceReaderPort: f.memory.reader,
    now: () => new Date('2026-09-18T10:00:00Z'),
    runtime: {
      executor: f.executor as Parameters<typeof createProductionLocalHarness>[0]['runtime'] extends infer R ? R extends { executor?: infer E } ? E : never : never,
      listPanes: async () => f.live.map((p) => ({ pane_id: p, cwd: f.dir })),
      readPane: async (paneId) => f.output.get(paneId) ?? '',
    },
    intercom: intercom as unknown as import('#src/orchestration/schedule/ports.ts').IntercomSource,
    resolveLeafAgent: async () => stubResolvedAgent,
  });
  const outcome = await harness.startRun({
    parentSession: 'psession-1', productId: 'school', defaultAgentFile: '/agents/leaf/AGENT.md', workspace: 'w7', mode: 'scheduled',
    surface: 'spawn',
    tasks: [{ taskId: 'P', taskCardPath: f.brief, provider: 'zai-coding-cn', model: 'glm-5.3-flash', thinking: 'low',
      ownedPaths: [f.brief], verifyCommand: ['node', '-e', 'process.exit(0)'] }],
  });
  expectMsg(outcome.kind, JSON.stringify(outcome).slice(0, 300)).toBe('completed');
  const events = storedEvents(f.store);
  // The exact event-type multiset this path records — any schema/cycle
  // regression on the extracted path shows up here first.
  expectMsg(events.map((e) => e.event_type).sort(), 'the scheduled wave path records exactly this event corpus').toStrictEqual([
    'agent_registered',
    'child_admitted', 'child_admitted',
    'child_completed', 'child_completed',
    'child_pi_session_binding',
    'child_started',
    'integrity_condition', 'integrity_condition',
    'pane_lifecycle', 'pane_lifecycle', 'pane_lifecycle',
    'planner_decision', 'planner_decision', 'planner_decision',
    'run_end',
    'run_start',
    'usage_recorded',
  ]);
  // Every recorded event stays inside the StoredEvent envelope — no key
  // added anywhere on the extracted wave path (`product_id` is optional and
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
  for (const eventType of ['run_start', 'run_end', 'child_admitted', 'child_completed']) {
    const event = events.find((e) => e.event_type === eventType)!;
    const keys = Object.keys(event).sort();
    expectMsg(keys.filter((k) => !coreKeys.includes(k) && !['run_id', 'task_id', 'source_at'].includes(k)),
      `${eventType} carries no envelope key outside the frozen StoredEvent contract`).toStrictEqual([]);
    for (const k of coreKeys) expect(keys).toContain(k);
  }
  const runStart = events.find((e) => e.event_type === 'run_start')!;
  expectMsg((runStart.correlation as Record<string, unknown>)['parent_session_id'], 'run_start keeps the parent session correlation').toBe('psession-1');
  expectMsg((runStart.correlation as Record<string, unknown>)['run_id'], 'run_start names the run in its correlation').toBe(outcome.kind === 'completed' ? outcome.runId : '');
});
