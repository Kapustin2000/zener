import { test, expect, afterEach } from '@jest/globals';
import { expectMsg } from '#tests/support/jest-assert.ts';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchOne, type LaunchDependencies } from './launch.ts';
import { renderPaneCommand } from '#src/runtime/herdr/herdr-tab.ts';
import type { RuntimeGateway } from '#src/runtime/ports/runtime-gateway.ts';
import { spawnArtifactPaths } from '#src/gateway/spawn/spawn-artifacts.ts';
import type { AgentDefinition } from '#src/gateway/spawn/types.ts';

afterEach(() => {
  delete process.env.ZENER_PI_HOOKS_EXTENSION;
});

const node = {
  task_id: 'T1', feature_id: 'F1', dependencies: [], owned_paths: [],
  required_provider: 'p', required_model: 'm', required_thinking: 'low',
  reversibility: 'reversible', status: 'ready',
} as const;

function deps(overrides: Partial<LaunchDependencies> = {}): LaunchDependencies {
  const events: string[] = [];
  const recorder = {
    session_id: 'parent', shard: {},
    record: (input: { event_type: string }) => { events.push(input.event_type); return null; },
    childAdmitted: () => { events.push('child_admitted'); },
  } as never;
  return {
    node: { ...node }, id: 'T1', recorder, executor: (() => { throw new Error('must not launch'); }) as never,
    workspace: 'w', cwd: '.', promptPath: () => 'brief.md', nowIso: () => '2026-01-01T00:00:00.000Z', clock: () => 1,
    effectiveCap: 1, capResolution: { requested: 1, source: 'explicit' }, protectedTabs: [],
    readLivePaneIds: async () => { throw new Error('runtime unavailable'); },
    occupiedLaunchSlots: () => ({ count: 0, stale_count: 0, unbacked_count: 0 }),
    readStoreEventsForAdmission: async () => [], withAdmissionLock: async (_root, fn) => fn(),
    isAdmissionLockTimeout: () => false, running: new Map(), lockDeferrals: [],
    reportStoreWriteFailure: () => {}, failTask: async () => {}, recordedSource: () => undefined,
    bindings: [], paneBindings: new Map(), onLaunch: () => {},
    ...overrides,
  };
}

test('launch admission refuses unreadable runtime fail-closed', async () => {
  const d = deps();
  const result = await launchOne(d);
  expect(result).toBe('deferred');
  expect(d.lockDeferrals.length).toBe(1);
  expect(d.lockDeferrals[0]?.code).toBe('PANE_UNAVAILABLE');
  expect(d.lockDeferrals[0]?.detail ?? '').toMatch(/fail-closed/);
});

test('scheduler refuses a child route without explicit provider/model before allocating a pane', async () => {
  const failures: { id: string; detail: string }[] = [];
  let paneReads = 0;
  const d = deps({
    node: { ...node, required_provider: undefined } as never,
    readLivePaneIds: async () => { paneReads += 1; return new Set(); },
    failTask: async (id, _live, opts) => { failures.push({ id, detail: opts.detail }); },
  });

  expect(await launchOne(d)).toBe('launched');
  expect(paneReads).toBe(0);
  expect(d.running.size).toBe(0);
  expect(failures).toStrictEqual([{
    id: 'T1',
    detail: 'invalid child dispatch contract: missing-provider at provider',
  }]);
});

test('scheduler-built argv carries the child identity preamble', async () => {
  let admitted: { argv: string[] } | undefined;
  const paneRuns: string[][] = [];
  const recorder = {
    session_id: 'parent', shard: {},
    record: () => null,
    childAdmitted: (_taskId: string, evidence: { argv: string[] }) => { admitted = evidence; },
  } as never;
  const executor = async (args: string[]) => {
    if (args[0] === 'tab' && args[1] === 'create') {
      return { result: { type: 'tab_created', tab_id: 'tab-T1' } };
    }
    if (args[0] === 'pane' && args[1] === 'list') {
      return { result: { type: 'pane_list', panes: [{ tab_id: 'tab-T1', pane_id: 'pane-T1' }] } };
    }
    if (args[0] === 'pane' && args[1] === 'run') {
      paneRuns.push(args);
      return;
    }
    throw new Error(`unexpected herdr args: ${args.join(' ')}`);
  };
  const d = deps({ recorder, executor: executor as never,
    readLivePaneIds: async () => new Set(),
  });
  expect(await launchOne(d)).toBe('launched');
  expect(admitted).toBeTruthy();
  expect(admitted?.argv).toStrictEqual([
    'pi', '--provider', 'p', '--model', 'm', '--thinking', 'low',
    // No --protocol-dir on this attempt: the leaf must be told to speak
    // ADMISSION on its own terminal output (the only channel actually
    // watched here), not the file channel used when protocolDir is set.
    expect.stringMatching(/^You are run_id=sched-T1 agent_id=agent-[0-9a-f-]+ role=leaf pane_id=pane-T1 task_id=T1\. This identity is authoritative and overrides any role the brief appears to assign to its reader\. Print exactly one raw line \(not JSON\) to your own terminal output, as your first output, in addition to your existing intercom channel; admission example: TASK_ID ADMISSION provider=PROVIDER model=MODEL thinking=THINKING session_id=SESSION_ID run_id=RUN_ID task_id=TASK_ID\. Read brief\.md in full and follow it exactly\.$/),
  ]);
  expect(paneRuns.length).toBe(1);
  const paneRunCommand = paneRuns[0]?.join(' ') ?? '';
  expect(paneRunCommand.includes('run_id=sched-T1')).toBeTruthy();
  expect(paneRunCommand.includes('pane_id=pane-T1')).toBeTruthy();
  expect(paneRunCommand).toMatch(/agent_id=agent-[0-9a-f-]+/);
});

// --- item A2 (composition-v2 Phase 2, scheduled path spawn-v2) -------------
// Enabled iff BOTH `resolveLeafAgent` and `productId` are supplied (mirrors
// local-harness.ts's launchOnly() end-to-end); every test above leaves both
// undefined and so stays on the legacy "Read <brief> in full" launch.

const withArtifactsRoot = async (fn: (root: string) => Promise<void>): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), 'launch-spawn-v2-artifacts-'));
  const prevRoot = process.env.ZENER_RUN_ARTIFACTS_ROOT;
  process.env.ZENER_RUN_ARTIFACTS_ROOT = root;
  try {
    await fn(root);
  } finally {
    if (prevRoot === undefined) delete process.env.ZENER_RUN_ARTIFACTS_ROOT;
    else process.env.ZENER_RUN_ARTIFACTS_ROOT = prevRoot;
    await rm(root, { recursive: true, force: true });
  }
};

test('scheduled launch resolves the leaf agent and launches via spawn-v2 (--append-system-prompt + @task-card)', async () => {
  await withArtifactsRoot(async () => {
    const briefDir = await mkdtemp(join(tmpdir(), 'launch-spawn-v2-brief-'));
    try {
      const taskCardPath = join(briefDir, 'task.md');
      await writeFile(taskCardPath, 'the task card content', 'utf8');
      const agentDef: AgentDefinition = {
        name: 'leaf-agent', body: 'the agent definition body', sourcePath: '/agents/x/AGENT.md',
        definitionHash: 'b'.repeat(64),
      };
      let admitted: { argv: string[] } | undefined;
      const recorder = {
        session_id: 'parent', shard: {}, record: () => null,
        childAdmitted: (_taskId: string, evidence: { argv: string[] }) => { admitted = evidence; },
      } as never;
      const executor = async (args: string[]) => {
        if (args[0] === 'tab' && args[1] === 'create') return { result: { type: 'tab_created', tab_id: 'tab-T1' } };
        if (args[0] === 'pane' && args[1] === 'list') return { result: { type: 'pane_list', panes: [{ tab_id: 'tab-T1', pane_id: 'pane-T1' }] } };
        if (args[0] === 'pane' && args[1] === 'run') return;
        throw new Error(`unexpected herdr args: ${args.join(' ')}`);
      };
      let resolveCall: string | undefined;
      const d = deps({
        recorder, executor: executor as never, readLivePaneIds: async () => new Set(),
        promptPath: () => taskCardPath,
        taskAgentFile: '/agents/leaf/AGENT.md',
        resolveLeafAgent: async (agentFile) => {
          resolveCall = agentFile;
          return agentDef;
        },
      });
      expect(await launchOne(d)).toBe('launched');
      // resolveLeafAgent is called with the task's agent definition file.
      expect(resolveCall).toBe('/agents/leaf/AGENT.md');
      expect(admitted).toBeTruthy();
      const paths = spawnArtifactPaths('sched-T1');
      const systemFlagIndex = admitted!.argv.indexOf('--append-system-prompt');
      expect(systemFlagIndex).toBeGreaterThan(-1);
      expect(admitted!.argv[systemFlagIndex + 1]).toBe(paths.systemPath);
      // Spawn-v2's first message is `@<task.md path>` — the identity preamble
      // (same text/shape as the legacy-path test above) still prefixes it.
      expect(admitted!.argv.at(-1)).toMatch(
        /^You are run_id=sched-T1 agent_id=agent-[0-9a-f-]+ role=leaf pane_id=pane-T1 task_id=T1\. This identity is authoritative and overrides any role the brief appears to assign to its reader\. Print exactly one raw line \(not JSON\) to your own terminal output, as your first output, in addition to your existing intercom channel; admission example: TASK_ID ADMISSION provider=PROVIDER model=MODEL thinking=THINKING session_id=SESSION_ID run_id=RUN_ID task_id=TASK_ID\. @/,
      );
      expect(admitted!.argv.at(-1)?.endsWith(`@${paths.taskPath}`)).toBe(true);
      // S = preamble + body, then the harness-owned leaf-report footer (fix/leaf-report-cwd):
      // absolute harness CLI path bound to this run/task, never a relative packages/cli path.
      const systemText = await readFile(paths.systemPath, 'utf8');
      expect(systemText.startsWith(
        'You are launched by the harness under composition v2 spawn-v2 (--append-system-prompt + @task-card). '
        + 'Follow the agent definition body below, then the task card handed to you as your first message.'
        + '\n\nthe agent definition body\n\n## Reporting\n',
      )).toBe(true);
      expect(systemText).toContain(' agents leaf-report --run-id sched-T1 --task-id T1 --text');
      expect(systemText).not.toMatch(/node (\.\/)?packages\/cli\/harness\.ts/);
      expect(await readFile(paths.taskPath, 'utf8')).toBe('the task card content');
    } finally {
      await rm(briefDir, { recursive: true, force: true });
    }
  });
});

test('scheduled spawn-v2 admission records agent_name, system_sha256_chunks, task_sha256_chunks and definition_hash chunks', async () => {
  await withArtifactsRoot(async () => {
    const briefDir = await mkdtemp(join(tmpdir(), 'launch-spawn-v2-brief-'));
    try {
      const taskCardPath = join(briefDir, 'task.md');
      await writeFile(taskCardPath, 'card content for hashing', 'utf8');
      const agentDef: AgentDefinition = {
        name: 'leaf-agent', body: 'definition body for hashing', sourcePath: '/agents/x/AGENT.md',
        definitionHash: 'c'.repeat(64),
      };
      let admission: Record<string, unknown> | undefined;
      const recorder = {
        session_id: 'parent', shard: {}, record: () => null,
        childAdmitted: (_taskId: string, evidence: Record<string, unknown>) => { admission = evidence; },
      } as never;
      const executor = async (args: string[]) => {
        if (args[0] === 'tab' && args[1] === 'create') return { result: { type: 'tab_created', tab_id: 'tab-T1' } };
        if (args[0] === 'pane' && args[1] === 'list') return { result: { type: 'pane_list', panes: [{ tab_id: 'tab-T1', pane_id: 'pane-T1' }] } };
        if (args[0] === 'pane' && args[1] === 'run') return;
        throw new Error(`unexpected herdr args: ${args.join(' ')}`);
      };
      const d = deps({
        recorder, executor: executor as never, readLivePaneIds: async () => new Set(),
        promptPath: () => taskCardPath,
        taskAgentFile: '/agents/leaf-agent/AGENT.md',
        resolveLeafAgent: async () => agentDef,
      });
      expect(await launchOne(d)).toBe('launched');
      expect(admission).toBeTruthy();
      expect(admission!['agent_name']).toBe('leaf-agent');
      const fourHexChunks = [
        expect.stringMatching(/^[0-9a-f]{16}$/), expect.stringMatching(/^[0-9a-f]{16}$/),
        expect.stringMatching(/^[0-9a-f]{16}$/), expect.stringMatching(/^[0-9a-f]{16}$/),
      ];
      expect(admission!['system_sha256_chunks']).toStrictEqual(fourHexChunks);
      expect(admission!['task_sha256_chunks']).toStrictEqual(fourHexChunks);
      // definition_hash_chunks reassembles to the resolved definition's own hash — a
      // raw 64-hex run would be redacted as a secret-shaped value (schema.ts's
      // hex_b64_run pattern), so it is recorded chunked, the same as the others.
      expect((admission!['definition_hash_chunks'] as string[]).join('')).toBe(agentDef.definitionHash);
    } finally {
      await rm(briefDir, { recursive: true, force: true });
    }
  });
});

test('scheduled launch: no agent file on the task and no wave default refuses AGENT_FILE_INVALID via the named-failure-recording path, not a crash', async () => {
  const failures: { id: string; code: string; detail: string }[] = [];
  const d = deps({
    taskAgentFile: null,
    resolveLeafAgent: async () => { throw new Error('must not be called without an agent file'); },
    failTask: async (id, _live, opts) => { failures.push({ id, code: opts.code, detail: opts.detail }); },
  });
  // launchOne returns 'launched' (the funnel resolved this attempt to a
  // terminal outcome) even though the child never ran — same contract as
  // every other named pre-launch refusal in this suite (e.g. the invalid
  // dispatch contract test above).
  expect(await launchOne(d)).toBe('launched');
  expect(failures).toHaveLength(1);
  expect(failures[0]?.id).toBe('T1');
  expect(failures[0]?.code).toBe('LAUNCH_FAILED');
  expect(failures[0]?.detail).toMatch(/^AGENT_FILE_INVALID: /);
});
