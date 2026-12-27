// harness/runtimes/herdr-tab.test.ts — all herdr calls go through an injected
// fake executor. No real herdr, no real tabs, no real GLM children.

import { test, expect } from '@jest/globals';
import { expectMsg, expectRejectsMatching } from '#tests/support/jest-assert.ts';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createTab, runPinned, closeTab, paneState, buildPinnedArgv, renderPaneCommand, makeTabLabel,
  identityPreamble,
  defaultExecutor,
} from './herdr-tab.ts';
import type { HerdrExecutor, HerdrEnvelope } from './types.ts';
import type { StoreEnv } from '../ports/types.ts';
import { parseEnvelope } from './herdr-cli.ts';

interface Call { args: string[]; }

function fakeExecutor(responses: Record<string, unknown>) {
  const calls: Call[] = [];
  const executor: HerdrExecutor = async (args) => {
    calls.push({ args });
    const key = args.slice(0, 2).join(' ');
    // pane run is fire-and-forget in the real binary: it returns empty stdout,
    // never a pane_run envelope. The double must refuse to fabricate one.
    const raw = responses[key] ?? responses[args.join(' ')];
    if (args[0] === 'pane' && args[1] === 'run') {
      if (typeof raw === 'function') return raw(args);
      return;
    }
    if (raw === undefined) throw new Error(`fakeExecutor: no response for '${key}'`);
    return parseEnvelope(typeof raw === 'function' ? raw(args) : raw);
  };
  return { calls, executor };
}

const PANE_LIST = JSON.stringify({
  id: 'cli:pane:list',
  result: { type: 'pane_list', panes: [{ pane_id: 'p-leaf', tab_id: 't-leaf', agent_status: 'running', cwd: '/repo' }] },
});
const TAB_CREATED = '{"id":"cli:tab:create","result":{"type":"tab_created","tab":{"tab_id":"t-leaf"}}}';

test('buildPinnedArgv: explicit ARRAY with --provider/--model/--thinking, no shell string', () => {
  const argv = buildPinnedArgv({
    cwd: '/repo', provider: 'zai-coding-cn', model: 'glm-5.3-flash',
    thinking: 'low', promptPath: 'tasks/m12b-comms.md',
  });
  // Assert the ARRAY itself.
  expect(Array.isArray(argv)).toBeTruthy();
  expect(argv).toStrictEqual([
    'pi',
    '--provider', 'zai-coding-cn',
    '--model', 'glm-5.3-flash',
    '--thinking', 'low',
    'Read tasks/m12b-comms.md in full and follow it exactly.',
  ]);
  // RAW evidence argv: no quoting artifacts, no active metacharacters.
  for (const a of argv) {
    expectMsg(!/[;&|`$><']/.test(a), `shell artifact in evidence argv element: ${a}`).toBeTruthy();
  }
  // Every pin flag is EXPLICIT — none absent, none left to defaults.
  for (const flag of ['--provider', '--model', '--thinking']) {
    expectMsg(argv.includes(flag), `missing explicit ${flag}`).toBeTruthy();
  }
  // Brief is a short file POINTER, not an inlined multi-line brief.
  const prompt = argv[argv.length - 1];
  if (prompt === undefined) throw new Error('expected pane prompt argument');
  expect(!prompt.includes('\n')).toBeTruthy();
  expect(prompt).toMatch(/^Read \S+ in full and follow it exactly\.$/);
});

// Split a shell command line with the REAL /bin/sh tokenizer (R6-1 evidence
// path). Returns the argv the pane's shell would actually run.
function shSplit(commandLine: string): string[] {
  const out = execFileSync('/bin/sh', [
    '-c',
    'eval "set -- $1"; for a in "$@"; do printf "%s\\n" "$a"; done',
    'sh',
    commandLine,
  ], { encoding: 'utf8' });
  return out.split('\n').filter((t) => t.length > 0);
}

// Reports whether the shell itself rejects the command line (syntax check).
// A syntax error is a vulnerability too: the pane's shell would refuse or
// mis-parse the line the moment an unbalanced quote appears in a value.
function shellRejects(commandLine: string): boolean {
  try {
    execFileSync('/bin/sh', ['-n', '-c', commandLine], { encoding: 'utf8' });
    return false;
  } catch {
    return true;
  }
}

// R6-1 hardening: every VALUE element of the rendered pane command is quoted,
// so a hostile value — space, quote, semicolon, $( ) — cannot escape its
// argument or inject a command. Verified with the REAL /bin/sh tokenizer, not
// by trusting the escaper. The raw (pre-hardening) join demonstrably splits:
// the first assertion proves the test would bite without the rendering step.
test('renderPaneCommand: metacharacter values cannot escape their arguments (real /bin/sh split)', () => {
  const evil = {
    provider: 'z; rm -rf /tmp/x',
    model: "glm'$(whoami)'",
    thinking: 'low && echo pwned',
    promptPath: 'a b\'c $(id)/brief.md',
  };
  const raw = buildPinnedArgv({ ...evil, cwd: '/repo' });
  // Pre-hardening behavior (raw join) IS vulnerable — extra shell tokens:
  const rawLine = raw.join(' ');
  const rawVulnerable = shellRejects(rawLine) || shSplit(rawLine).length > raw.length;
  expectMsg(rawVulnerable,
    'raw join must be vulnerable (token split or shell syntax error); test would not bite otherwise').toBeTruthy();

  const rendered = renderPaneCommand(raw);
  const parsed = shSplit(rendered.join(' '));
  // The shell must see EXACTLY 8 tokens with the EXACT intended values: the
  // metacharacters stay inside their arguments, nothing splits, nothing
  // executes (no extra tokens from `; rm`, `$(whoami)`, `&& echo`).
  expectMsg(parsed.length, `token split! parsed=${JSON.stringify(parsed)}`).toBe(raw.length);
  expectMsg(parsed, 'shell-decoded tokens must be the intended values, with no injection').toStrictEqual([
    'pi', '--provider', evil.provider, '--model', evil.model,
    '--thinking', evil.thinking,
    `Read ${evil.promptPath} in full and follow it exactly.`,
  ]);
});

test('identity preamble is first, recorded as one correctly quoted argv value', () => {
  const identity = { run_id: 'ORCH-1', role: 'orchestrator', pane_id: 'w7:p9J', task_id: 'US014-INLOOP-ORCHESTRATOR' };
  const argv = buildPinnedArgv({ provider: 'anthropic', model: 'claude-opus-5', thinking: 'medium', promptPath: 'brief.md', identity });
  expect(argv[7]).toBe(`${identityPreamble(identity)} Read brief.md in full and follow it exactly.`);
  const rendered = renderPaneCommand(argv);
  expect(shSplit(rendered.join(' '))).toStrictEqual(argv);
  expectMsg(rendered[7]?.startsWith("'"), 'identity/prompt must be quoted as one VALUE').toBe(true);
  expect(argv[7]!).toMatch(/run_id=ORCH-1 role=orchestrator pane_id=w7:p9J task_id=US014-INLOOP-ORCHESTRATOR/);
});

// S15/scheduled-launch-norm gap: a scheduled child with no --protocol-dir has
// no file channel, so it must be told to speak ADMISSION on its own stdout
// (pane-output-source.ts already watches that channel) — otherwise the
// scheduler's admission wait (loop.ts DEFAULT_ADMISSION_TIMEOUT_MS) times out
// on a live, working child for lack of instruction, never lack of channel.
test('identity preamble: leaf with NO protocol output path is told to print ADMISSION on its own output', () => {
  const identity = { run_id: 'LEAF-1', role: 'leaf', pane_id: 'w:p', task_id: 'T42' };
  const preamble = identityPreamble(identity);
  expect(preamble).toMatch(/Print exactly one raw line \(not JSON\) to your own terminal output/);
  expect(preamble).toMatch(/admission example: TASK_ID ADMISSION provider=PROVIDER model=MODEL thinking=THINKING session_id=SESSION_ID run_id=RUN_ID task_id=TASK_ID/);
  expect(preamble).toMatch(/as your first output/);
  expect(preamble).toMatch(/in addition to your existing intercom channel/);
  expect(preamble).not.toMatch(/protocol-dir|Append raw protocol lines/);
  const argv = buildPinnedArgv({ provider: 'p', model: 'm', thinking: 'low', promptPath: 'brief.md', identity });
  expectMsg(shSplit(renderPaneCommand(argv).join(' ')),
    'the admission instruction must remain one shell argument').toStrictEqual(argv);
});

test('runPinned: pane run receives the pinned argv ARRAY (no shell string)', async () => {
  const fake = fakeExecutor({ 'pane list': PANE_LIST });
  const { argv } = await runPinned('p-leaf', {
    cwd: '/repo', provider: 'zai-coding-cn', model: 'glm-5.3-flash',
    thinking: 'low', promptPath: 'brief.md',
  }, { executor: fake.executor });
  const run = fake.calls.find((c) => c.args[0] === 'pane' && c.args[1] === 'run')!;
  expectMsg(run, 'pane run was invoked').toBeTruthy();
  expect(run.args).toStrictEqual(['pane', 'run', 'p-leaf', ...renderPaneCommand(argv)]);
  // Explicit pins present in the transmitted array.
  for (const pair of [['--provider', "'zai-coding-cn'"], ['--model', "'glm-5.3-flash'"], ['--thinking', "'low'"]]) {
    const flag = pair[0];
    const expected = pair[1];
    if (flag === undefined || expected === undefined) throw new Error('invalid pin pair');
    const i = run.args.indexOf(flag);
    const actual = i >= 0 ? run.args[i + 1] : undefined;
    expectMsg(actual === expected, `explicit ${flag} ${expected}`).toBeTruthy();
  }
  expect(run.args.filter((a) => a.includes('&&') || a.includes('exec ')).length).toBe(0);
});

function quoteForCheck(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

test('runPinned: extensionPath configured prefixes ZENER_HOOK_* env assignments before the pi command', async () => {
  const fake = fakeExecutor({ 'pane list': PANE_LIST });
  const { argv } = await runPinned('p-leaf', {
    cwd: '/repo', provider: 'p', model: 'm', thinking: 'low', promptPath: 'brief.md',
    extensionPath: '/ext/report.ts',
    identity: { run_id: 'sched-T1', role: 'leaf', pane_id: 'p-leaf', task_id: 'T1', protocolOutputPath: '/tmp/T1.ndjson' },
  }, { executor: fake.executor });
  const run = fake.calls.find((c) => c.args[0] === 'pane' && c.args[1] === 'run')!;
  expectMsg(run, 'pane run was invoked').toBeTruthy();
  // The env assignments precede the rendered pi command, each KEY=quoted-value.
  const piIndex = run.args.indexOf('pi');
  expectMsg(piIndex > 2, 'pi command must follow env assignments').toBeTruthy();
  const envTokens = run.args.slice(3, piIndex);
  expect(envTokens).toStrictEqual([
    `ZENER_HOOK_RUN_ID=${quoteForCheck('sched-T1')}`,
    `ZENER_HOOK_TASK_ID=${quoteForCheck('T1')}`,
    `ZENER_HOOK_PROTOCOL_OUTPUT_PATH=${quoteForCheck('/tmp/T1.ndjson')}`,
  ]);
  // Real /bin/sh parses env-assignment-prefixed simple commands correctly:
  // the shell strips the assignments and executes `pi ...` with the intended argv.
  const parsed = shSplit(run.args.slice(3).join(' '));
  expect(parsed.slice(3)).toStrictEqual(argv);
  expect(run.args).toStrictEqual(['pane', 'run', 'p-leaf', ...envTokens, ...renderPaneCommand(argv)]);
});

test('runPinned: REFUSES to run when pane cwd mismatches the requested cwd', async () => {
  const fake = fakeExecutor({ 'pane list': PANE_LIST });
  await expectRejectsMatching(() => runPinned('p-leaf', {
    cwd: '/somewhere/else', provider: 'zai-coding-cn', model: 'glm-5.3-flash',
    thinking: 'low', promptPath: 'brief.md',
  }, { executor: fake.executor }), /cwd mismatch/);
  expect(fake.calls.some((c) => c.args[1] === 'run')).toBe(false);
});

test('closeTab: REFUSES a protected tab id (orchestrator/user tabs)', async () => {
  const fake = fakeExecutor({});
  await expectRejectsMatching(
    () => closeTab('orchestrator-tab', ['orchestrator-tab', 'user-tab-1'], { executor: fake.executor }),
    /REFUSED.*protected/,
  );
  await expectRejectsMatching(
    () => closeTab('user-tab-1', ['orchestrator-tab', 'user-tab-1'], { executor: fake.executor }),
    /REFUSED/,
  );
  expectMsg(fake.calls.length, 'no herdr call may happen for protected tabs').toBe(0);
});
