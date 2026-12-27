// harness/runner/verify-default.ts — the DEFAULT verifier the verify-hook
// wiring (b2e045e) was built to receive. VERIFY-DEFAULT, design decision
// 2026-09-15:
//
//   - Default verification = the DECLARED CHECK COMMAND from the task contract.
//   - Exit 0                       -> verified.
//   - Not declared, or not run     -> verifier_not_run. NOT verified.
//   - Any non-zero exit            -> verifier_rejected.
//
// THE CLAUSE THAT CARRIES THE WEIGHT: ABSENCE MUST NEVER YIELD VERIFIED.
// The original defect (removed in b2e045e) was a hook returning true by
// default — silence counting as success. This module makes that impossible,
// not merely unlikely, by construction: `verify` returns the literal `true`
// ONLY when a declared command actually ran and exited 0. Every other path —
// no command declared, spawn failure, non-zero exit, timeout, internal error —
// returns `false` and records WHY, using the two codes b2e045e already emits
// on the scheduler side (verifier_not_run / verifier_rejected).
//
// "The checker did not run" and "the check failed" are DIFFERENT facts:
//   - verifier_not_run: no check_command declared, or the command could not be
//     spawned (missing binary, EACCES, spawn error) — the checker produced no
//     evidence either way.
//   - verifier_rejected: the checker RAN and did not exit 0 (non-zero exit,
//     death by signal, or killed by the watchdog after the declared timeout —
//     a timed-out checker ran; requirement names ONLY spawn failure/missing
//     binary as not_run).
//
// Security posture: the check command is attacker-adjacent the moment a task
// contract is not hand-written. Therefore:
//   - The command is ALWAYS an argv array. There is no string form, no shell,
//     no shell:true, no interpolation — spawn receives (argv[0], argv[1..])
//     literally. A contract declaring a string command is rejected at
//     construction with a named error.
//   - An EXPLICIT timeout always bounds the run (declared, else the default),
//     enforced by a Node watchdog (timeout/gtimeout binaries do not exist on
//     this machine): SIGTERM, escalating to SIGKILL after a grace period.
//   - Captured stdout/stderr are bounded (default 1 MiB per stream).
//   - No policy is invented: no retry, no partial credit, no inferring a
//     command from context. The command comes ONLY from the declared map.
//     The TaskRecord hook argument is part of the hook shape, never a source
//     of policy.
//
// Injectable: spawn, clock, and the watchdog timers. No real sleeps in tests.
// Erasable types only. INERT until wired — wiring is a SEPARATE task.

import { spawn } from 'node:child_process';
import type {
  CheckCommand,
  VerifyOutcome,
  CheckProcess,
  CheckSpawnOptions,
  SpawnCheckFn,
  VerifyDefaultOptions,
  DefaultVerifier,
} from './types.ts';

/** Default wall-clock bound for one check command (explicit, contract may override). */
export const DEFAULT_CHECK_TIMEOUT_MS = 60_000;
/** SIGTERM -> SIGKILL grace period between the two kill signals. */
export const DEFAULT_CHECK_GRACE_MS = 5_000;
/** Capture bound per stream. */
export const DEFAULT_OUTPUT_BOUND_BYTES = 1 << 20; // 1 MiB

export class VerifyDefaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VerifyDefaultError';
  }
}

const defaultSpawn: SpawnCheckFn = (command, args, opts) => {
  const child = spawn(command, args, {
    cwd: opts.cwd,
    // ARGUMENT ARRAY, piped capture, stdin closed. NO `shell` key exists —
    // the command can never reach a shell by construction.
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (child.stdout === null || child.stderr === null) {
    throw new VerifyDefaultError('default spawn did not provide piped output streams');
  }
  return {
    pid: child.pid,
    stdout: { on: (_event: 'data', cb: (chunk: Buffer | string) => void): unknown => child.stdout?.on('data', cb) },
    stderr: { on: (_event: 'data', cb: (chunk: Buffer | string) => void): unknown => child.stderr?.on('data', cb) },
    on: (event: 'close' | 'error', cb: ((code: number | null, signal: string | null) => void) | ((err: Error) => void)): unknown => {
      if (event === 'close') return child.on('close', cb as (code: number | null, signal: NodeJS.Signals | null) => void);
      return child.on('error', cb as (err: Error) => void);
    },
    kill: (signal?: string): unknown => signal === undefined ? child.kill() : child.kill(signal as NodeJS.Signals),
  };
};

const defaultSetTimer = (fn: () => void, ms: number): unknown => setTimeout(fn, ms);
const defaultClearTimer = (handle: unknown): void => clearTimeout(handle as NodeJS.Timeout);

// --- Construction-time validation (named, loud — a malformed declaration is
// a contract bug, not a runtime fact) ---------------------------------------

function validateCheckCommand(task_id: string, cc: CheckCommand): void {
  // The string form does not exist in the type; guard it at runtime anyway
  // because strip-types erases types for untyped callers — and because the
  // whole point is that a check command must never become a shell string.
  if (typeof (cc as { argv?: unknown }).argv === 'string' || typeof cc.argv !== 'object' || cc.argv === null || !Array.isArray(cc.argv)) {
    throw new VerifyDefaultError(
      `${task_id}: check_command.argv must be an argument ARRAY of strings — shell strings are not accepted`,
    );
  }
  if (cc.argv.length === 0) {
    throw new VerifyDefaultError(`${task_id}: check_command.argv must be a non-empty array`);
  }
  for (const part of cc.argv) {
    if (typeof part !== 'string') {
      throw new VerifyDefaultError(`${task_id}: check_command.argv elements must all be strings (got ${typeof part})`);
    }
  }
  if (cc.timeoutMs !== undefined && (typeof cc.timeoutMs !== 'number' || !Number.isFinite(cc.timeoutMs) || cc.timeoutMs <= 0)) {
    throw new VerifyDefaultError(`${task_id}: check_command.timeoutMs must be a positive finite number of ms`);
  }
  if (cc.cwd !== undefined && typeof cc.cwd !== 'string') {
    throw new VerifyDefaultError(`${task_id}: check_command.cwd must be a string path when present`);
  }
}

// --- The factory ------------------------------------------------------------

/**
 * Build the default verifier from the task contracts' DECLARED check commands.
 * Absence of a declaration is a legitimate fact and yields verifier_not_run,
 * NEVER verified.
 */
export function makeDefaultVerifier(
  declared: ReadonlyMap<string, CheckCommand | undefined>,
  opts: VerifyDefaultOptions = {},
): DefaultVerifier {
  if (declared === undefined || declared === null) {
    throw new VerifyDefaultError('makeDefaultVerifier: declared check-command map is required');
  }
  if ((opts.setTimer === undefined) !== (opts.clearTimer === undefined)) {
    throw new VerifyDefaultError('makeDefaultVerifier: setTimer and clearTimer must be provided together');
  }
  const spawnCheck = opts.spawn ?? defaultSpawn;
  const clock = opts.clock ?? Date.now;
  const setTimer = opts.setTimer ?? defaultSetTimer;
  const clearTimer = opts.clearTimer ?? defaultClearTimer;
  const outputBoundBytes = opts.outputBoundBytes ?? DEFAULT_OUTPUT_BOUND_BYTES;

  for (const [task_id, cc] of declared) {
    if (cc !== undefined) validateCheckCommand(task_id, cc);
  }

  const outcomes = new Map<string, VerifyOutcome>();

  const runDeclared = async (task_id: string, cc: CheckCommand): Promise<VerifyOutcome> => {
    const startedAt = clock();
    return await new Promise<VerifyOutcome>((resolve) => {
      const timeoutMs = cc.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
      const emptyOutcome = {
        task_id, at: new Date().toISOString(), exit_code: null, signal: null,
        timed_out: false, killed_by: null as 'SIGTERM' | 'SIGKILL' | null,
        elapsed_ms: 0, stdout: '', stderr: '', stdout_bytes: 0, stderr_bytes: 0,
      };
      let child: CheckProcess;
      try {
        // ARGUMENT ARRAY ONLY. argv[0] is the executable, argv[1..] are literal
        // arguments. The options object carries NO `shell` key, so the command
        // cannot reach a shell by construction.
        child = spawnCheck(cc.argv[0]!, cc.argv.slice(1), {
          cwd: cc.cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        // Spawn threw synchronously (injected doubles may; real spawn reports
        // via 'error'): the checker did not run.
        resolve({
          ...emptyOutcome,
          code: 'verifier_not_run',
          detail: `spawn failed: ${err instanceof Error ? err.message : String(err)}`,
          elapsed_ms: clock() - startedAt,
        });
        return;
      }

      let settled = false;
      let timedOut = false;
      let killedBy: 'SIGTERM' | 'SIGKILL' | null = null;
      let watchdog: unknown = null;
      let escalator: unknown = null;

      const bound = { out: '', err: '', outBytes: 0, errBytes: 0 };
      const capture = (which: 'out' | 'err') => (chunk: Buffer | string): void => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        bound[which === 'out' ? 'outBytes' : 'errBytes'] += buf.length;
        const key = which === 'out' ? 'out' : 'err';
        if (bound[key].length < outputBoundBytes) {
          bound[key] += buf.toString('utf8', 0, Math.max(0, outputBoundBytes - bound[key].length));
        }
      };
      child.stdout.on('data', capture('out'));
      child.stderr.on('data', capture('err'));

      const settle = (code: number | null, signal: string | null, spawnError: Error | null): void => {
        if (settled) return; // exactly one verdict: first of error/close wins
        settled = true;
        if (watchdog !== null) clearTimer(watchdog);
        if (escalator !== null) clearTimer(escalator);
        const elapsed_ms = clock() - startedAt;
        const base = {
          task_id, at: new Date().toISOString(), exit_code: code, signal,
          timed_out: timedOut, killed_by: killedBy, elapsed_ms,
          stdout: bound.out, stderr: bound.err,
          stdout_bytes: bound.outBytes, stderr_bytes: bound.errBytes,
        };
        if (spawnError !== null) {
          // Missing binary, EACCES, ... : the checker did NOT run.
          resolve({ ...base, code: 'verifier_not_run', detail: `spawn failed: ${spawnError.message}` });
          return;
        }
        if (timedOut) {
          // The checker RAN and did not deliver a passing verdict inside the
          // declared bound — that is a rejected check, not an unrun one.
          // (Requirement names ONLY spawn failure/missing binary as not_run.)
          resolve({
            ...base,
            code: 'verifier_rejected',
            detail: `check command exceeded declared timeout ${timeoutMs}ms (killed by ${killedBy ?? 'SIGTERM'})`,
          });
          return;
        }
        if (signal !== null) {
          // Ran, died by a signal that was not ours: did not exit 0.
          resolve({ ...base, code: 'verifier_rejected', detail: `check command killed by signal ${signal}` });
          return;
        }
        if (code === 0) {
          resolve({ ...base, code: 'verified', detail: null });
          return;
        }
        resolve({ ...base, code: 'verifier_rejected', detail: `check command exited ${code}` });
      };

      child.on('error', (err: Error) => settle(null, null, err));
      child.on('close', (code: number | null, signal: string | null) => settle(code, signal, null));

      // Node watchdog (no timeout/gtimeout on this machine): SIGTERM, then
      // SIGKILL after the grace period. Injectable timers; cleared on settle.
      watchdog = setTimer(() => {
        timedOut = true;
        killedBy = 'SIGTERM';
        try { child.kill('SIGTERM'); } catch { /* already gone */ }
        escalator = setTimer(() => {
          killedBy = 'SIGKILL';
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
        }, DEFAULT_CHECK_GRACE_MS);
      }, timeoutMs);
    });
  };

  const verify = async (node: { task_id: string }, _record: unknown): Promise<boolean> => {
    // No policy is read from the record or the environment. The command comes
    // ONLY from the declared map. Any internal error is ABSENCE of a verdict
    // (verifier_not_run) — never success, and never a thrown hook.
    try {
      const task_id = node.task_id;
      const cc = declared.get(task_id);
      if (cc === undefined) {
        // THE CLAUSE: absence must never yield verified.
        outcomes.set(task_id, {
          code: 'verifier_not_run', task_id, at: new Date().toISOString(),
          exit_code: null, signal: null, timed_out: false, killed_by: null,
          elapsed_ms: 0, stdout: '', stderr: '', stdout_bytes: 0, stderr_bytes: 0,
          detail: 'no check_command declared for task',
        });
        return false;
      }
      const outcome = await runDeclared(task_id, cc);
      outcomes.set(task_id, outcome);
      return outcome.code === 'verified'; // literal true ONLY on a passing run
    } catch (err) {
      const task_id = node.task_id;
      outcomes.set(task_id, {
        code: 'verifier_not_run', task_id, at: new Date().toISOString(),
        exit_code: null, signal: null, timed_out: false, killed_by: null,
        elapsed_ms: 0, stdout: '', stderr: '', stdout_bytes: 0, stderr_bytes: 0,
        detail: `verifier internal error (no verdict obtained): ${err instanceof Error ? err.message : String(err)}`,
      });
      return false;
    }
  };

  return {
    verify,
    outcomeOf: (task_id: string): VerifyOutcome | undefined => outcomes.get(task_id),
    outcomes: (): ReadonlyMap<string, VerifyOutcome> => outcomes,
  };
}
