// harness/runtimes/herdr-tab.ts — Herdr tab runtime for leaf agents.
// Wraps the primitives exported by harness/herdr-cli.ts (parseEnvelope,
// DEFAULT_HERDR_BIN, DEFAULT_TIMEOUT_MS) with the SAME call discipline:
// execFile with ARGUMENT ARRAYS (never a shell string), exactly one JSON
// envelope, explicit timeouts. Every herdr call goes through an injectable
// executor so tests never spawn real herdr or real children.
//
// Semantics:
//   - runPinned builds the `pi` argv with EXPLICIT --provider/--model/--thinking.
//     Never a shell string, never inherited defaults.
//   - The brief is delivered as a short FILE-POINTER prompt: long multi-line
//     briefs typed into a TUI input silently truncate (DESIGN-LOG 2026-09-05).
//   - closeTab REFUSES protected tab ids (orchestrator / user-owned tabs).
//   - paneState is lifecycle inspection/debugging only — NOT the completion
//     protocol (pi-intercom is).

import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { validateStoreEnv } from '../../config/env.ts';
import {
  parseEnvelope, DEFAULT_HERDR_BIN, DEFAULT_TIMEOUT_MS,
} from './herdr-cli.ts';
import { identityPreamble } from './identity-preamble.ts';
import { buildPiArgv, PI_BARE_TOKENS } from './pi.ts';
import type { HerdrEnvelope, HerdrExecutor, ExecutorOptions, CreateTabInput, CreatedTab, LaunchIdentity, RunPinnedInput } from './types.ts';

// Default executor: same discipline as herdr-cli.ts — argument array, bounded
// timeout, and an explicit response mode. No shell string anywhere.
export const defaultExecutor: HerdrExecutor = (args, opts) =>
  new Promise((resolve, reject) => {
    execFile(DEFAULT_HERDR_BIN, args,
      { encoding: 'utf8', timeout: opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`herdr ${args.join(' ')} failed: ${err.message} ${typeof stderr === 'string' ? stderr : ''}`));
          return;
        }
        if (opts?.responseMode === 'fire-and-forget') {
          resolve();
          return;
        }
        try {
          resolve(parseEnvelope(stdout));
        } catch (e) {
          reject(e instanceof Error ? e : new Error(String(e)));
        }
      });
  });

function execEnvelope(args: string[], opts?: ExecutorOptions): Promise<HerdrEnvelope> {
  return (opts?.executor ?? defaultExecutor)(args, {
    timeoutMs: opts?.timeoutMs,
    responseMode: 'envelope',
  }).then((env) => {
    if (!env) throw new Error(`herdr ${args.join(' ')} returned no envelope`);
    return env;
  });
}

function execFireAndForget(args: string[], opts?: ExecutorOptions): Promise<void> {
  return (opts?.executor ?? defaultExecutor)(args, {
    timeoutMs: opts?.timeoutMs,
    responseMode: 'fire-and-forget',
  }).then(() => undefined);
}

function expectType(env: HerdrEnvelope, type: string): void {
  if (env.result.type !== type) {
    throw new Error(`herdr result.type: expected ${type}, got ${env.result.type}`);
  }
}

export function makeTabLabel(taskId: string, provider: string, model: string): string {
  return `${taskId} · ${provider} · ${model}`;
}

// Resolve tab_id / pane_id from the tab_created result. The CLI shape varies
// between herdr versions; accept the observed variants:
//   {tab:{tab_id}} | {tab:{id}} | {tab_id} and an optional direct pane_id.
function idsFromTabCreated(result: Record<string, unknown>): { tab_id: string } {
  const direct = result.tab_id;
  if (typeof direct === 'string' && direct.length > 0) return { tab_id: direct };
  const tab = result.tab;
  if (typeof tab === 'object' && tab !== null) {
    const t = tab as Record<string, unknown>;
    for (const key of ['tab_id', 'id']) {
      const v = t[key];
      if (typeof v === 'string' && v.length > 0) return { tab_id: v };
    }
  }
  throw new Error('tab_created result: no tab id found');
}

function paneIdFromPane(p: unknown): string {
  if (typeof p === 'object' && p !== null) {
    const rec = p as Record<string, unknown>;
    for (const key of ['pane_id', 'id']) {
      const v = rec[key];
      if (typeof v === 'string' && v.length > 0) return v;
    }
  }
  return '';
}

async function firstPaneIdForTab(tabId: string, opts?: ExecutorOptions): Promise<string> {
  const env = await execEnvelope(['pane', 'list'], opts);
  expectType(env, 'pane_list');
  const panes = (env.result as Record<string, unknown>).panes;
  if (!Array.isArray(panes)) throw new Error('pane_list result: panes must be an array');
  for (const p of panes) {
    const rec = p as Record<string, unknown>;
    const tab = rec.tab_id;
    const id = paneIdFromPane(p);
    if (tab === tabId && id.length > 0) return id;
  }
  throw new Error(`pane_list: no pane found for tab ${tabId}`);
}

// Create a dedicated, non-focus-stealing tab for one leaf child and find its
// pane. One long-running child per tab; the orchestrator/user tabs are never
// touched (no `--focus`).
// Store selection (isolated Store runs) travels as per-tab `--env` at creation,
// NOT as a pane-command prefix: the pane command is typed into a fresh tty and
// macOS canonical input truncates at 1024 bytes (MAX_CANON), which a prefix
// pushed long launches past (observed live 2026-10-02: command never ran).
export async function createTab(input: CreateTabInput, opts?: ExecutorOptions): Promise<CreatedTab> {
  if (input.storeEnv !== undefined) validateStoreEnv(input.storeEnv);
  const args = [
    'tab', 'create',
    '--workspace', input.workspace,
    '--cwd', input.cwd,
    '--label', input.label,
    ...Object.entries(input.storeEnv ?? {}).flatMap(([name, value]) => ['--env', `${name}=${value}`]),
    '--no-focus',
  ];
  const env = await execEnvelope(args, opts);
  expectType(env, 'tab_created');
  const { tab_id } = idsFromTabCreated(env.result as Record<string, unknown>);
  const pane_id = await firstPaneIdForTab(tab_id, opts);
  return { tab_id, pane_id };
}

export { identityPreamble };

// Build the pinned `pi` command argv — RAW values, no quoting. This array is
// the EVIDENCE and pinning surface: it is recorded in child_admitted and read
// by auditors, and must stay legible (no shell artifacts). Quoting happens
// ONLY at the shell boundary; see renderPaneCommand (R6-1). The prompt is a
// short FILE POINTER — long multi-line briefs truncate in a TUI input
// (DESIGN-LOG 2026-09-05).
export function buildPinnedArgv(input: RunPinnedInput): string[] {
  return buildPiArgv(input);
}

// pi-hooks identity delivery (Lane 2, owner decision 2): env vars, never
// prompt text. Produced ONLY when the caller configured an extension path —
// otherwise runPinned never calls this and the pane command carries no
// ZENER_HOOK_* prefix at all (byte-identical to before this option existed).
// Names are the FINAL contract in src/config/env.ts's `hook` group, matching
// src/runtime/pi-hooks/harness-report.ts's reader unchanged.
function hookEnvAssignments(identity: LaunchIdentity | undefined): string[] {
  if (identity === undefined) return [];
  const pairs: Array<[string, string]> = [['ZENER_HOOK_RUN_ID', identity.run_id]];
  if (identity.task_id !== undefined) pairs.push(['ZENER_HOOK_TASK_ID', identity.task_id]);
  if (identity.protocolOutputPath !== undefined) {
    pairs.push(['ZENER_HOOK_PROTOCOL_OUTPUT_PATH', identity.protocolOutputPath]);
  }
  return pairs.map(([key, value]) => `${key}=${quoteForPaneCommand(value)}`);
}

// COMMS C1 (CROSS-RUN-COMMS.md 1.3 step 4): the PATH of the run's 0600 identity file, never the
// token. Unlike hook env this is NOT gated on extensionPath: an orchestrator launch carries no
// extension but must still be authenticatable. Absent identityFile => nothing is added
// (byte-identical to before).
export const RUN_IDENTITY_ENV_NAME = 'ZENER_RUN_IDENTITY_FILE';
function identityFileAssignments(identity: LaunchIdentity | undefined): string[] {
  return identity?.identityFile === undefined ? [] : [`${RUN_IDENTITY_ENV_NAME}=${quoteForPaneCommand(identity.identityFile)}`];
}

function quoteForPaneCommand(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

// Herdr reports the pane's physical cwd. On macOS, for example, an operator
// can request /tmp/x while Herdr reports the equivalent /private/tmp/x. Use
// the filesystem's canonical spelling for the integrity comparison whenever
// both paths are resolvable. If either lookup fails, retain the raw spelling
// so the existing fail-closed mismatch behavior is preserved.
function comparableCwd(cwd: string): string {
  try {
    return realpathSync.native(cwd);
  } catch {
    return cwd;
  }
}

// Render a raw argv into the shell text `herdr pane run` types into a pane's
// interactive shell. This is THE shell boundary (R6-1): every VALUE element is
// POSIX-single-quoted via quoteForPaneCommand, so no value — space, quote,
// semicolon, $( ) — can escape its argument. Literal flag tokens matching
// /^--[a-z-]+$/ stay bare: they cannot carry metacharacters by construction,
// and quoting them would rot the legibility of the pane command line; `pi` is
// the command word and stays bare too. The rule is uniform for all values — a
// future caller sourcing a model name from a config file inherits quoting.
export function renderPaneCommand(argv: readonly string[]): string[] {
  const bare = PI_BARE_TOKENS;
  return argv.map((a) => (bare.has(a) || /^--[a-z-]+$/.test(a) ? a : quoteForPaneCommand(a)));
}

// Launch the pinned pi child into an existing pane via `herdr pane run`.
// The outer herdr call uses an argument array. The pane command is the RENDERED
// shell text (renderPaneCommand): raw evidence argv in, quoted shell text out —
// quoting exists only at the shell boundary, never in recorded evidence. The
// pane keeps
// the cwd fixed at tab creation; the input cwd is
// asserted to match so a mismatch is caught instead of silently ignored.
export async function runPinned(paneId: string, input: RunPinnedInput, opts?: ExecutorOptions): Promise<{ argv: string[] }> {
  if (typeof paneId !== 'string' || paneId.length === 0) {
    throw new Error('runPinned: pane_id required');
  }
  const argv = buildPinnedArgv(input);
  // Optional integrity check against the pane's recorded cwd, when herdr
  // exposes one; a mismatch aborts rather than running in the wrong directory.
  const env = await execEnvelope(['pane', 'list'], opts);
  expectType(env, 'pane_list');
  const panes = (env.result as Record<string, unknown>).panes;
  if (input.cwd !== undefined && Array.isArray(panes)) {
    const pane = panes.find((p) => paneIdFromPane(p) === paneId) as Record<string, unknown> | undefined;
    const paneCwd = pane?.cwd;
    if (typeof paneCwd === 'string' && paneCwd.length > 0 && comparableCwd(paneCwd) !== comparableCwd(input.cwd)) {
      throw new Error(`runPinned: cwd mismatch for pane ${paneId}: pane=${paneCwd} requested=${input.cwd}`);
    }
  }
  // pi-hooks env delivery (Lane 2, owner decision 2): only when the caller
  // configured an extension path — otherwise no ZENER_HOOK_* prefix at all,
  // so an unconfigured launch stays byte-identical to before this option
  // existed.
  const envAssignments = [...identityFileAssignments(input.identity), ...(input.extensionPath === undefined ? [] : hookEnvAssignments(input.identity))];
  await execFireAndForget(['pane', 'run', paneId, ...envAssignments, ...renderPaneCommand(argv)], opts);
  return { argv };
}

// Close (reclaim) a tab's pane. REFUSES protected tab ids — orchestrator and
// user-owned tabs are passed explicitly and never closed. Callable only after
// verification (the caller holds the admission verdict; see intercom.ts).
export async function closeTab(
  tabId: string,
  protectedTabIds: readonly string[],
  opts?: ExecutorOptions,
): Promise<void> {
  if (protectedTabIds.includes(tabId)) {
    throw new Error(`closeTab: REFUSED — tab '${tabId}' is protected (orchestrator/user tab)`);
  }
  // Resolve the pane for this tab, then close that pane.
  const env = await execEnvelope(['pane', 'list'], opts);
  expectType(env, 'pane_list');
  const panes = (env.result as Record<string, unknown>).panes;
  if (!Array.isArray(panes)) throw new Error('pane_list result: panes must be an array');
  for (const p of panes) {
    if ((p as Record<string, unknown>).tab_id === tabId) {
      const paneId = paneIdFromPane(p);
      if (paneId.length > 0) {
        await execEnvelope(['pane', 'close', paneId], opts);
        return;
      }
    }
  }
  throw new Error(`closeTab: no pane found for tab ${tabId}`);
}

// Lifecycle inspection / debugging ONLY — not the completion protocol.
export async function paneState(paneId: string, opts?: ExecutorOptions): Promise<string> {
  const env = await execEnvelope(['pane', 'list'], opts);
  expectType(env, 'pane_list');
  const panes = (env.result as Record<string, unknown>).panes;
  if (!Array.isArray(panes)) throw new Error('pane_list result: panes must be an array');
  const pane = panes.find((p) => paneIdFromPane(p) === paneId) as Record<string, unknown> | undefined;
  if (!pane) throw new Error(`pane_list: no pane ${paneId}`);
  const status = pane.agent_status;
  return typeof status === 'string' ? status : 'unknown';
}

// S-SDK-RUNTIME-GATEWAY: the tab id owning a given pane, via the SAME
// executor-aware pane-list read paneState/closeTab already use (herdr-cli.ts's
// own paneList does NOT honour an injected executor — the documented
// test-leak split). Used by HerdrRuntimeGateway.stopAgent to resolve an
// agentId (pane id) to the tab closeTab needs, without falling into that
// split. Returns undefined when the pane is not currently live.
export async function tabIdForPane(paneId: string, opts?: ExecutorOptions): Promise<string | undefined> {
  const env = await execEnvelope(['pane', 'list'], opts);
  expectType(env, 'pane_list');
  const panes = (env.result as Record<string, unknown>).panes;
  if (!Array.isArray(panes)) throw new Error('pane_list result: panes must be an array');
  const pane = panes.find((p) => paneIdFromPane(p) === paneId) as Record<string, unknown> | undefined;
  const tabId = pane?.tab_id;
  return typeof tabId === 'string' && tabId.length > 0 ? tabId : undefined;
}
