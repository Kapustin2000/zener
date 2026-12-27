// harness/herdr-cli.ts — typed adapter over the `herdr` CLI.
// Invokes herdr via execFile with an ARGUMENT ARRAY (never a shell string),
// parses exactly one JSON envelope {id, result} from stdout, validates
// result.type, and bounds every call with an explicit timeout.
// Stderr is diagnostic, not data.

import { execFile } from 'node:child_process';
import type { HerdrEnvelope, HerdrCallOptions, PaneInfo, PaneReadOptions, WorkspaceInfo, TabCreateOptions } from './types.ts';

export const DEFAULT_HERDR_BIN = 'herdr';
export const DEFAULT_TIMEOUT_MS = 10_000;

export class HerdrCliError extends Error {
  readonly kind: 'timeout' | 'exit' | 'parse' | 'envelope';
  readonly stderrText: string;
  constructor(kind: HerdrCliError['kind'], message: string, stderrText = '') {
    super(message);
    this.name = 'HerdrCliError';
    this.kind = kind;
    this.stderrText = stderrText;
  }
}

// Parse exactly one JSON object from stdout and validate the envelope shape.
// Exported for tests.
export function parseEnvelope(stdout: string): HerdrEnvelope {
  const text = stdout.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HerdrCliError('parse', `stdout is not valid JSON: ${text.slice(0, 200)}`);
  }
  const e = parsed as Record<string, unknown>;
  if (typeof e !== 'object' || e === null || Array.isArray(e)) {
    throw new HerdrCliError('envelope', 'envelope: not a JSON object');
  }
  if (typeof e.id !== 'string' || e.id.length === 0) {
    throw new HerdrCliError('envelope', 'envelope.id: required non-empty string');
  }
  const r = e.result;
  if (typeof r !== 'object' || r === null || Array.isArray(r)) {
    throw new HerdrCliError('envelope', 'envelope.result: required object');
  }
  const resultType = (r as Record<string, unknown>).type;
  if (typeof resultType !== 'string' || resultType.length === 0) {
    throw new HerdrCliError('envelope', 'envelope.result.type: required non-empty string');
  }
  return { id: e.id, result: r as HerdrEnvelope['result'] };
}

function execute(args: string[], opts: HerdrCallOptions,
  onSuccess: (stdout: string) => void): Promise<void> {
  const bin = opts.bin ?? DEFAULT_HERDR_BIN;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) {
    return Promise.reject(new HerdrCliError('envelope', 'args: must be an array of strings'));
  }
  return new Promise((resolve, reject) => {
    execFile(bin, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const stderrText = typeof stderr === 'string' ? stderr : '';
        if (err) {
          const anyErr = err as NodeJS.ErrnoException & { killed?: boolean };
          if (anyErr.killed) {
            reject(new HerdrCliError('timeout', `herdr ${args[0]} timed out after ${timeoutMs}ms`, stderrText));
          } else {
            reject(new HerdrCliError('exit', `herdr ${args.join(' ')} exited with error: ${err.message}`, stderrText));
          }
          return;
        }
        try {
          onSuccess(typeof stdout === 'string' ? stdout : '');
          resolve();
        } catch (e) {
          if (e instanceof HerdrCliError) reject(e);
          else reject(new HerdrCliError('parse', String(e), stderrText));
        }
      });
  });
}

function call(args: string[], opts: HerdrCallOptions): Promise<HerdrEnvelope> {
  let envelope: HerdrEnvelope | undefined;
  return execute(args, opts, (stdout) => { envelope = parseEnvelope(stdout); })
    .then(() => envelope as HerdrEnvelope);
}

function callRaw(args: string[], opts: HerdrCallOptions): Promise<string> {
  let text = '';
  return execute(args, opts, (stdout) => { text = stdout; }).then(() => text);
}

function expectType(env: HerdrEnvelope, type: string): void {
  if (env.result.type !== type) {
    throw new HerdrCliError('envelope', `result.type: expected ${type}, got ${env.result.type}`);
  }
}

export async function paneList(opts?: HerdrCallOptions): Promise<PaneInfo[]> {
  const env = await call(['pane', 'list'], opts ?? {});
  expectType(env, 'pane_list');
  const panes = (env.result as Record<string, unknown>).panes;
  if (!Array.isArray(panes)) throw new HerdrCliError('envelope', 'pane_list.panes: required array');
  return panes as PaneInfo[];
}

export async function paneGet(paneId: string, opts?: HerdrCallOptions): Promise<Record<string, unknown>> {
  // Confirmed against a real herdr binary 2026-09-29: a live pane answers
  // exit 0 `{"result":{"type":"pane_info","pane":{...}}}`; a missing pane exits 1
  // with an error envelope (so `call` rejects with HerdrCliError kind 'exit').
  // Distinguishes zombie panes (present in `pane list` after a server restart,
  // refused here — observed as wB:pP on 2026-09-29) from answerable ones.
  const env = await call(['pane', 'get', paneId], opts ?? {});
  expectType(env, 'pane_info');
  const pane = (env.result as Record<string, unknown>).pane;
  if (!pane || typeof pane !== 'object') throw new HerdrCliError('envelope', 'pane_info.pane: required object');
  return pane as Record<string, unknown>;
}

export async function paneRead(paneId: string, opts?: PaneReadOptions): Promise<string> {
  // `pane read` is the CLI's raw-text exception; --format text makes that contract explicit.
  const args = ['pane', 'read', paneId, '--format', 'text'];
  if (opts?.lines !== undefined) args.push('--lines', String(opts.lines));
  if (opts?.source !== undefined) args.push('--source', opts.source);
  return callRaw(args, opts ?? {});
}

export async function workspaceList(opts?: HerdrCallOptions): Promise<WorkspaceInfo[]> {
  const env = await call(['workspace', 'list'], opts ?? {});
  expectType(env, 'workspace_list');
  const workspaces = (env.result as Record<string, unknown>).workspaces;
  if (!Array.isArray(workspaces)) throw new HerdrCliError('envelope', 'workspace_list.workspaces: required array');
  return workspaces as WorkspaceInfo[];
}

// fire-and-forget push notification, broker-independent.
// `herdr agent prompt <target> <text>` WITHOUT --wait submits the text into the
// target pane and returns immediately; it never awaits the target's lifecycle.
// `target` may be a pane id directly (no agent name required). This function
// deliberately does not validate result.type: herdr's own JSON envelope shape
// is enough evidence of a successful submission for a best-effort wake, and a
// leaf's caller (leaf-report send) must never fail its own durable write over
// an unfamiliar-but-valid envelope shape from a newer herdr version.
export async function agentPrompt(target: string, text: string, opts?: HerdrCallOptions): Promise<void> {
  if (typeof target !== 'string' || target.length === 0) {
    throw new HerdrCliError('envelope', 'agentPrompt: target must be a non-empty string');
  }
  await call(['agent', 'prompt', target, text], { timeoutMs: 5_000, ...(opts ?? {}) });
}
