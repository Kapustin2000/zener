import { test, expect, afterAll } from '@jest/globals';
import { expectMsg } from '../../tests/support/jest-assert.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from './harness.ts';
import { Recorder } from '../../src/orchestration/core/recorder.ts';
import type { HerdrExecutor, HerdrEnvelope } from '../../src/runtime/herdr/types.ts';
import type { IntercomSource } from '../../src/orchestration/schedule/ports.ts';
import { bootstrapRegistry } from '../../src/gateway/registry/registry-bootstrap.ts';
import pg from 'pg';
import { resolvePostgresConnection, pgClientOptionsFromTarget } from '../../src/store/adapters/postgres-connection.ts';
import { ensureSchema } from '../../src/store/adapters/postgres-schema.ts';
import { inheritedEnv } from '../../src/config/env.ts';
import { composeEvidenceStore } from '../../src/store/store-authority.ts';
import { ensureProductRegistryTable, productRegistryTable } from '../../src/store/repositories/registry-sql.ts';
import type { ProductRegistry } from '../../src/gateway/contract.ts';

const registryGate = bootstrapRegistry();
const registrySkip = registryGate.ok ? false : registryGate.reason;
// node:test's { skip: registrySkip } (a string|undefined) skips only when
// registrySkip is a truthy string; decided once at module scope, per the
// migration rules (a skip must never become a silent pass).
const registryTest = registrySkip
  ? (name: string, _fn: () => Promise<void>) => test(name, () => {
    expect(registrySkip).toMatch(/REGISTRY_POSTGRES_UNAVAILABLE/);
  })
  : test;

const { target } = resolvePostgresConnection();
const evidenceAdmin = new pg.Pool({ ...pgClientOptionsFromTarget(target), max: 3 });
const evidenceSchemas = new Map<string, string>();
const schemaNames: string[] = [];
let schemaSeq = 0;
// `tag` is an opaque per-test label (no filesystem
// meaning) keying a real, disposable Postgres schema — the sole isolation
// identity now (no store root, no ZENER_STORE_CANONICAL_ROOT).
async function withPostgresStore<T>(tag: string, fn: () => Promise<T>): Promise<T> {
  let schema = evidenceSchemas.get(tag);
  if (schema === undefined) {
    schema = `cli_test_${process.pid.toString(36)}_${Date.now().toString(36)}_${(++schemaSeq).toString(36)}`;
    const c = await evidenceAdmin.connect();
    try { await ensureSchema(c, schema); } finally { c.release(); }
    evidenceSchemas.set(tag, schema); schemaNames.push(schema);
  }
  const previous = {
    authority: process.env.ZENER_STORE_AUTHORITY,
    schema: process.env.ZENER_STORE_SCHEMA,
  };
  process.env.ZENER_STORE_AUTHORITY = 'postgres';
  process.env.ZENER_STORE_SCHEMA = schema;
  try { return await fn(); }
  finally {
    if (previous.authority === undefined) delete process.env.ZENER_STORE_AUTHORITY; else process.env.ZENER_STORE_AUTHORITY = previous.authority;
    if (previous.schema === undefined) delete process.env.ZENER_STORE_SCHEMA; else process.env.ZENER_STORE_SCHEMA = previous.schema;
  }
}
afterAll(async () => {
  for (const schema of schemaNames) await evidenceAdmin.query(`drop schema if exists "${schema}" cascade`);
  await evidenceAdmin.end();
  if (artifactsRoot !== undefined) fs.rmSync(artifactsRoot, { recursive: true, force: true });
  if (prevArtifactsRoot === undefined) delete process.env.ZENER_RUN_ARTIFACTS_ROOT;
  else process.env.ZENER_RUN_ARTIFACTS_ROOT = prevArtifactsRoot;
});

// composition-v2 Phase 2 spawn-v2: `harness lifecycle spawn` now
// always reads `--agent-file` (src/gateway/spawn/agent-file.ts) — faked here (any path
// resolves) so this suite needs no agent file fixture. Artifacts still write to a
// REAL tmp dir (writeSpawnArtifacts is not itself fakeable), isolated from ~/.zener/run/artifacts.
const prevArtifactsRoot = process.env.ZENER_RUN_ARTIFACTS_ROOT;
const artifactsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-integration-artifacts-'));
process.env.ZENER_RUN_ARTIFACTS_ROOT = artifactsRoot;
const fakeResolveAgentDefinition = async (agentFile: string) => ({
  name: 'leaf', body: '# @leaf — integration fixture\n', definitionHash: 'a'.repeat(64), sourcePath: agentFile,
});
// `--product` is now mandatory on every spawn (composition-v2 Phase 2 spawn-v2), and
// cli/harness.ts's global guard refuses `--product` without EITHER `--registry` or an injected
// `base.productRegistry` (PRODUCT_REGISTRY_REQUIRED). Tests that don't exercise the real
// `--registry` file path (that one test already supplies `--registry` itself) inject this
// permissive fake instead.
const fakeProductRegistry: ProductRegistry = {
  getProduct: () => ({ id: 'school', repositoryPath: '/tmp', remote: '', stateRoot: '', status: 'active', policy: {} }),
  listProducts: () => [],
};

function fakeExecutor(cwd: string, calls: string[][]): HerdrExecutor {
  return async (args) => {
    calls.push(args);
    const envelope = (result: Record<string, unknown>): HerdrEnvelope =>
      ({ id: 'integration', result: result as HerdrEnvelope['result'] });
    if (args[0] === 'tab' && args[1] === 'create') {
      return envelope({ type: 'tab_created', tab: { tab_id: 'tab-integration' } });
    }
    if (args[0] === 'pane' && args[1] === 'list') {
      return envelope({ type: 'pane_list', panes: [{ tab_id: 'tab-integration', pane_id: 'pane-integration', cwd }] });
    }
    if (args[0] === 'pane' && (args[1] === 'run' || args[1] === 'close')) {
      return envelope({ type: 'pane_run' });
    }
    throw new Error(`unexpected fake herdr args: ${JSON.stringify(args)}`);
  };
}

async function lines(tag: string): Promise<Record<string, any>[]> {
  const schema = evidenceSchemas.get(tag);
  if (schema === undefined) return [];
  const { rows } = await evidenceAdmin.query(`select "rawEventBytes" from "${schema}".event_stream order by "sessionId", "sessionSeq"`);
  return rows.map((row: { rawEventBytes: Buffer }) => JSON.parse(row.rawEventBytes.toString('utf8')));
}

async function recordFor(tag: string, taskId: string): Promise<any> {
  const records = (await lines(tag)).filter((e) => e.task_id === taskId && e.payload?.record);
  return records.at(-1)!.payload.record;
}

test('harness lifecycle spawn records admission before pane launch', async () => {
  const store = 'spawn-control-plane-store';
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'spawn-control-plane-cwd-'));
  fs.writeFileSync(path.join(cwd, 'brief.md'), '# admitted brief\n');
  const calls: string[][] = [];
  const output: string[] = [];
  const code = await withPostgresStore(store, () => main(['lifecycle', 'spawn', '--launch-only', '--task-id', 'SPAWN-ONLY',
    '--agent-file', '/agents/leaf/AGENT.md', '--task-card', path.join(cwd, 'brief.md'), '--product', 'school', '--parent-session', 'parent-admitted', '--workspace', 'w7', '--provider', 'zai-coding-cn',
    '--model', 'glm-5.3-flash', '--thinking', 'low'], {
    cwd, executor: fakeExecutor(cwd, calls), now: () => new Date('2026-09-15T20:00:00Z'),
    stdout: (s) => output.push(s), stderr: () => undefined,
    // Positive observed path: a reader supplies the child's protocol message,
    // so child_started is an honest recorded fact.
    readPane: async () => 'SPAWN-ONLY ADMISSION provider=zai-coding-cn model=glm-5.3-flash thinking=low session_id=child-spawn run_id=spawn-run task_id=SPAWN-ONLY\n',
    resolveAgentDefinition: fakeResolveAgentDefinition, resolveTaskProduct: async () => 'school', productRegistry: fakeProductRegistry,
  }));
  expectMsg(code, output.join('\n')).toBe(0);
  const events = await lines(store);
  expect(events.some((e) => e.event_type === 'agent_registered')).toBeTruthy();
  expect(events.some((e) => e.event_type === 'child_admitted')).toBeTruthy();
  expect(events.some((e) => e.event_type === 'pane_lifecycle'
    && e.payload?.transition === 'pane_assigned')).toBeTruthy();
  expect(events.some((e) => e.event_type === 'child_started')).toBeTruthy();
  expect(calls.some((args) => args[0] === 'pane' && args[1] === 'run')).toBeTruthy();
});

test('harness entry point drives the pinned lifecycle and policy gates', async () => {
  const store = 'm14c-store';
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'm14c-cwd-'));
  fs.writeFileSync(path.join(cwd, 'brief.md'), '# integration brief\n');
  const calls: string[][] = [];
  const out: string[] = [];
  const err: string[] = [];
  const base = {
    cwd, executor: fakeExecutor(cwd, calls), now: () => new Date('2026-09-14T10:00:00Z'),
    stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s),
    resolveAgentDefinition: fakeResolveAgentDefinition, resolveTaskProduct: async () => 'school', productRegistry: fakeProductRegistry,
  };
  const invoke = async (...args: string[]) => {
    out.length = 0; err.length = 0;
    return withPostgresStore(store, () => main(args, base));
  };
  const common = ['--task-id', 'M14C-task', '--agent-file', '/agents/leaf/AGENT.md', '--task-card', path.join(cwd, 'brief.md'), '--product', 'school', '--parent-session', 'parent-1', '--workspace', 'w7', '--launch-only'];

  expect(await invoke('lifecycle', 'spawn', ...common, '--provider', 'anthropic', '--model', 'claude-x', '--dry-run')).toBe(3);
  expect((await lines(store)).length).toBe(0);

  expect(await invoke('lifecycle', 'spawn', ...common, '--provider', 'openai-codex', '--model', 'gpt-6-luna', '--thinking', 'medium', '--json')).toBe(0);
  const admitted = (await lines(store)).find((e) => e.event_type === 'child_admitted')!;
  expect(admitted.payload.record.state).toBe('admitted');
  const record = await recordFor(store, 'M14C-task');
  const runCall = calls.find((args) => args[0] === 'pane' && args[1] === 'run')!;
  expect(Array.isArray(runCall)).toBeTruthy();
  // TRANSPORT seam: `herdr pane run` types a command line into a pane's shell, so
  // values are POSIX-quoted here while the command word and flags stay bare.
  // The RAW pins live on the recorded child_started evidence (ruling R6-1);
  // cli/commands/run.test.ts asserts both seams side by side.
  expect(runCall[runCall.indexOf('--provider') + 1]).toBe(`'openai-codex'`);
  expect(runCall[runCall.indexOf('--model') + 1]).toBe(`'gpt-6-luna'`);
  expect(runCall[runCall.indexOf('--thinking') + 1]).toBe(`'medium'`);

  const unobservedEvents = await lines(store);
  expect(unobservedEvents.some((e) => e.event_type === 'pane_lifecycle'
    && e.task_id === 'M14C-task' && e.payload?.transition === 'pane_assigned')).toBeTruthy();
  expect(unobservedEvents.some((e) => e.event_type === 'integrity_condition'
    && e.task_id === 'M14C-task'
    && e.payload?.classification === 'MATERIALISED_WITHOUT_OBSERVED_START'
    && e.payload?.reason === 'pane_reader_unavailable')).toBeTruthy();
  expect((await recordFor(store, 'M14C-task')).state).toBe('admitted');
  expect(await invoke('observe', 'status', '--task-id', 'M14C-task', '--json')).toBe(0);
  expect(out.join('\n')).toMatch(/admitted/);

  expect(await invoke('lifecycle', 'close', '--task-id', 'M14C-task')).toBe(3);
  expect(err.join('\n')).toMatch(/not 'verified'/);
  expect((await recordFor(store, 'M14C-task')).state).toBe('admitted');

  expect(await invoke('admin', 'verify', '--task-id', 'M14C-task', '--admission', 'M14C ADMISSION malformed')).toBe(3);
  // Without an observed start, malformed verification cannot transition the
  // admitted launch; the named absence remains the honest state.
  expect((await recordFor(store, 'M14C-task')).state).toBe('admitted');
  expect((await recordFor(store, 'M14C-task')).state).not.toBe('contact_unknown');

  const admission = `M14C ADMISSION task_id=M14C-task run_id=${record.run_id} session_id=child-live provider=openai-codex model=wrong thinking=medium`;
  expect(await invoke('admin', 'verify', '--task-id', 'M14C-task', '--admission', admission)).toBe(3);
  expect(err.join('\n')).toMatch(/model/);

  const failed = await recordFor(store, 'M14C-task');
  await withPostgresStore(store, async () => {
    const storeComposition = composeEvidenceStore({ storeAuthority: 'postgres', dbEnv: inheritedEnv(), schema: evidenceSchemas.get(store)! });
    try {
      const recorder = await Recorder.open(failed.session_id, { agent_id: 'integration', host_id: 'localhost', run_id: failed.run_id });
      await recorder.childFailed('M14C-task', { stage: 'integration', failure_class: 'provider_auth', detail: 'seeded non-retryable failure', record: { ...failed, state: 'failed' } });
      await recorder.close();
    } finally { await storeComposition.close(); }
  });
  expect(await invoke('lifecycle', 'retry', '--task-id', 'M14C-task')).toBe(3);

  const matching = `M14C ADMISSION task_id=M14C-task run_id=${record.run_id} session_id=child-live provider=openai-codex model=gpt-6-luna thinking=medium`;
  expect(await invoke('admin', 'verify', '--task-id', 'M14C-task', '--admission', matching)).toBe(0);
  expect((await recordFor(store, 'M14C-task')).state).toBe('verified');
  expect(await invoke('lifecycle', 'close', '--task-id', 'M14C-task')).toBe(0);
  expect((await recordFor(store, 'M14C-task')).state).toBe('pane_reclaimable');
  expect(await invoke('observe', 'logs', '--session', record.session_id)).toBe(0);
  expect(out.join('\n')).toMatch(/showing .* events/);

  expect(await invoke('wat')).toBe(2);
});

test('harness lifecycle <unknown> is a usage error (exit 2) naming the known subverbs', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-b-unknown-sub-cwd-'));
  const err: string[] = [];
  const code = await withPostgresStore('stage-b-unknown-sub', () => main(['lifecycle', 'not-a-real-subverb'], {
    cwd, stdout: () => undefined, stderr: (s) => err.push(s),
  }));
  expect(code).toBe(2);
  expectMsg(err.join('\n'), err.join('\n')).toMatch(/harness lifecycle: unknown subcommand 'not-a-real-subverb'/);
  expectMsg(err.join('\n'), err.join('\n')).toMatch(/spawn/);
});

test('harness --help lists the namespaced groups without deprecated aliases', async () => {
  // main() writes USAGE straight to the real process.stdout for --help/-h/no
  // command (pre-existing, out of scope for Stage B) rather than through the
  // injectable ctx.stdout — so this asserts on the exported USAGE constant
  // itself, which is exactly what main() prints on that path.
  const { USAGE } = await import('./harness.ts');
  const text = USAGE;
  expect(text).toMatch(/Namespaced commands \(canonical/);
  expect(text).toMatch(/^\s*lifecycle$/m);
  expect(text).toMatch(/^\s*observe \(read-only\)$/m);
  expect(text).toMatch(/^\s*agents$/m);
  expect(text).toMatch(/^\s*planning$/m);
  expect(text).toMatch(/^\s*comms$/m);
  expect(text).toMatch(/^\s*admin$/m);
  expect(text).not.toMatch(/Deprecated aliases/);
});
