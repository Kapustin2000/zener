// cli/commands/verify.ts — `harness admin verify`: admission check + test command.
// Implements docs/contracts/CLI-CONTRACT.md `harness admin verify`.
//
// SECURITY-CRITICAL SEMANTICS (src/communication/README.md + CLI-CONTRACT.md):
// - A malformed or unparseable admission message is a TASK-level failure:
//   record `child_failed` (failure_class=marker_mismatch), exit 3. It must
//   NEVER be treated as contact loss — `contact_unknown` is reachable ONLY via
//   a silent-alive signal, and this command never emits it.
// - `--admission` runs parseAdmission + verifyAdmission against the record's
//   PINNED route (provider/model/thinking + task_id/run_id). A mismatch
//   records `child_failed` with failure_class=invalid_launch and NAMES the
//   mismatching field. This control caught two real launches that silently ran
//   anthropic/claude-sonnet-5. session_id is intentionally NOT compared: the
//   child's live pi session id differs by design from the launch shard id.
// - Only after successful verification may the record transition
//   completed|failed -> verified (via transition(); persisted via Recorder).
// - US014-T45: the optional --test-cmd runs under a hard bound (default 120s,
//   override --test-timeout-ms). At the bound the WHOLE process group is
//   killed (TERM, escalated to KILL) and cleanup is verified; the recorded
//   outcome is the distinct `timed_out` — never a pass, never an ordinary
//   fail (failure_class `test_timeout` vs `test_failure`).

// E9-T7: the store reads, the task-state transitions, the Recorder writes and
// the command-evidence bounding live in the application seam
// (src/gateway/reads/queries.ts). Every recorded payload is key-for-key identical to
// the pre-seam code. The read helpers stay re-exported here because logs,
// decisions and the test-suite import them from this module. The bounded test
// runner below is plain Node child-process plumbing and stays in the CLI.

import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  parseAdmission, verifyAdmission, classifyMessage, IntercomParseError,
  type Admission, type AdmissionVerdict,
} from '../../../../src/communication/intercom/intercom.ts';
import type { Command, CommandContext, CommandResult } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import {
  readAllEvents, latestFailureClass, latestRecord, latestTaskViewsByRun,
  boundEvidenceText, recordVerifyCompleted, recordVerifyInvalidLaunch,
  recordVerifyMarkerMismatch, recordVerifyTestFailure, recordVerifyTestTimeout,
} from '../../../../src/gateway/reads/queries.ts';
import type { TaskRecord } from '../../../../src/orchestration/core/types.ts';

export {
  latestFailureClass, latestRecord, readAllEvents,
} from '../../../../src/gateway/reads/queries.ts';
export type { RawEvent } from '../../../../src/gateway/reads/types.ts';

export const VALUE_FLAGS = ['task-id', 'run-id', 'admission', 'protocol-file', 'test-cmd', 'test-timeout-ms'] as const;
export const BOOL_FLAGS = ['json'] as const;

// Fields of the launch contract that the child must echo exactly. session_id
// is deliberately excluded (see header comment).
function expectedAdmission(record: TaskRecord): Admission {
  return {
    task_id: record.task_id,
    run_id: record.run_id,
    session_id: record.session_id, // kept for shape compatibility; not compared below
    provider: record.provider,
    model: record.model,
    thinking: record.thinking,
  };
}


function compareAdmission(expected: Admission, actual: Admission): AdmissionVerdict {
  // verifyAdmission does the strict field-by-field comparison. session_id is
  // environment-assigned (the child's live pi session differs from the launch
  // shard id by design), so it is neutralized before the comparison; every
  // other mismatch fails and names the field (security-critical: this control
  // caught two silent anthropic/claude-sonnet-5 launches).
  return verifyAdmission(
    { ...expected, session_id: actual.session_id },
    actual,
  );
}

// pi-hooks Lane 3. A
// launch-only spawn has no live protocol-routing loop (protocol-routing.ts
// only runs inside the scheduler's blocking `spawn`), so its per-task
// protocol file — when `--protocol-dir` was given at launch — is read here,
// after the fact, instead of streamed. This scans for the LAST
// `HOOK_ADMISSION` line (pi's own resolved model/thinking/session, not the
// child-typed line) and returns it as the admission to verify, exactly the
// struct routeHookAdmission() in protocol-routing.ts would have used. `null`
// means no hook admission line was found (file absent, empty, or no matching
// line) — callers fall back to `--admission` unchanged.
function readHookAdmissionFromProtocolFile(filePath: string): Admission | null {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  let found: Admission | null = null;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const cls = classifyMessage(trimmed);
    if (cls.type === 'hook_admission') found = cls.admission;
  }
  return found;
}

// ---------- US014-T45: bounded, process-group-safe test execution ----------

// Sane default bound for `--test-cmd`; explicit override is `--test-timeout-ms
// <ms>` (positive integer). The bound exists because a leaf's malformed command
// must never hold a critical-path slot indefinitely (US014-T24 hung 3329s on a
// find pipeline feeding every source file to `node --test`).
export const DEFAULT_TEST_TIMEOUT_MS = 120_000;

// After the bound fires the whole process group gets SIGTERM, then this much
// grace before SIGKILL, and at most CLEANUP_DEADLINE_MS to PROVE cleanup.
const TERM_ESCALATION_MS = 1_000;
const CLEANUP_POLL_MS = 50;
const CLEANUP_DEADLINE_MS = 5_000;

export type TestOutcome = 'passed' | 'failed' | 'timed_out';

export interface TestCommandResult {
  outcome: TestOutcome;
  exitCode: number | 'UNKNOWN';   // 'UNKNOWN': killed or unreadable exit (pre-T45 spawnSync semantics)
  signal: string | null;          // signal that terminated the direct child, when known
  elapsedMs: number;              // wall-clock ms the command actually ran
  timedOut: boolean;              // true <=> the bound fired; the command never answered
  groupCleanedUp: boolean | null; // timeout path only: verified no group member survives
  killedBy: 'SIGTERM' | 'SIGKILL' | null; // timeout path only: last signal sent to the group
}

function sleep(ms: number, holdLoop: boolean): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    // holdLoop=false: the settle path must never keep an idle process alive.
    // holdLoop=true: the bounded cleanup loop must finish its verification
    // even when the only remaining group members are orphaned grandchildren.
    if (!holdLoop) t.unref();
  });
}

// Runs `cmd` through the shell in its OWN PROCESS GROUP (detached: true) so a
// timeout can signal the whole tree — shell, test runner, and every runner-
// spawned worker — instead of just the direct child. US014-T24 proved killing
// only the parent leaves orphans holding the orchestrator's slot.
export async function runTestCommand(cmd: string, cwd: string, timeoutMs: number): Promise<TestCommandResult> {
  const startedAt = Date.now();
  let child: ChildProcess;
  try {
    child = spawn(cmd, { shell: true, cwd, detached: true, stdio: 'ignore' });
  } catch (e) {
    // Spawn itself failed; nothing was started, so there is nothing to clean up.
    return {
      outcome: 'failed', exitCode: 'UNKNOWN', signal: null,
      elapsedMs: Date.now() - startedAt, timedOut: false, groupCleanedUp: null, killedBy: null,
    };
  }

  // Negative pid targets EVERY member of the group (detached made the child a
  // group leader). ESRCH means nobody is left to signal — not an error.
  const killGroup = (sig: 'SIGTERM' | 'SIGKILL'): boolean => {
    const pid = child.pid;
    if (pid === undefined) return false;
    try {
      process.kill(-pid, sig);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
      child.kill(sig); // best effort fallback: at least the direct child
      return true;
    }
  };
  // A process group exists exactly while at least one member is alive, so this
  // is the verifiable-cleanup probe: false => nothing of this run lingers.
  const groupAlive = (): boolean => {
    const pid = child.pid;
    if (pid === undefined) return false;
    try {
      process.kill(-pid, 0);
      return true;
    } catch (err) {
      // EPERM: the group EXISTS (we merely lack signal permission) — treat as
      // alive; only ESRCH is proof of cleanup. Never fake verification.
      return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
  };

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', () => resolve({ code: null, signal: null }));
  });

  // Phase 1: wait for the command to answer OR for the bound, whichever first.
  const first = await Promise.race([
    exited.then(({ code, signal }) => ({ kind: 'exit' as const, code, signal })),
    sleep(timeoutMs, false).then(() => ({ kind: 'bound' as const })),
  ]);
  const elapsedMs = Date.now() - startedAt;

  if (first.kind === 'exit') {
    return {
      outcome: first.code === 0 ? 'passed' : 'failed',
      exitCode: first.code === null ? 'UNKNOWN' : first.code,
      signal: first.signal,
      elapsedMs,
      timedOut: false,
      groupCleanedUp: null,
      killedBy: null,
    };
  }

  // ---- timeout path: the command never answered within its bound ----
  // TERM the WHOLE GROUP, escalate to KILL for TERM-ignoring members, and
  // prove cleanup within a hard budget. This loop never waits unboundedly on
  // the direct child's exit — a TERM-ignoring runner must not hang us too.
  killGroup('SIGTERM');
  const timedAt = Date.now();
  const hardDeadline = timedAt + CLEANUP_DEADLINE_MS;
  let killedBy: 'SIGTERM' | 'SIGKILL' = 'SIGTERM';
  let escalated = false;
  let exitSignal: NodeJS.Signals | null = null;
  let groupGone = false;
  for (;;) {
    groupGone = !groupAlive();
    if (groupGone) break; // verified: no member of this run lingers
    const now = Date.now();
    if (now >= hardDeadline) break; // budget exhausted: report unverified, never hang
    if (!escalated && now >= timedAt + TERM_ESCALATION_MS) {
      killGroup('SIGKILL'); // TERM-ignoring members get no further grace
      killedBy = 'SIGKILL';
      escalated = true;
    }
    const slice = Math.max(1, Math.min(CLEANUP_POLL_MS, hardDeadline - now));
    const r = await Promise.race([
      exited.then(({ signal }) => ({ kind: 'exit' as const, signal })),
      sleep(slice, true).then(() => ({ kind: 'tick' as const })),
    ]);
    if (r.kind === 'exit') exitSignal = r.signal;
  }
  return {
    outcome: 'timed_out',
    exitCode: 'UNKNOWN', // killed, never answered with an exit code
    signal: exitSignal ?? killedBy,
    elapsedMs: Date.now() - startedAt,
    timedOut: true,
    groupCleanedUp: groupGone,
    killedBy,
  };
}

export const verify: Command = async (ctx: CommandContext): Promise<CommandResult> => {
  const parsed = parseFlags(ctx.argv, { value: VALUE_FLAGS, boolean: BOOL_FLAGS });
  if ('error' in parsed) {
    ctx.stderr(`harness verify: ${parsed.error}`);
    return { exitCode: 2 };
  }
  const flags = parsed.parsed.flags;
  const taskId = flags.get('task-id');
  const runId = flags.get('run-id');
  if (typeof taskId !== 'string' || taskId.length === 0) {
    ctx.stderr('harness verify: missing required flag --task-id');
    return { exitCode: 2 };
  }
  if (typeof runId === 'string' && runId.length === 0) {
    ctx.stderr('harness verify: --run-id requires a non-empty value');
    return { exitCode: 2 };
  }

  // US014-T70: task ids can have duplicate runs. Match --run-id exactly;
  // without it, refuse to guess and name every candidate.
  const events = await readAllEvents(undefined, ctx.eventReader?.());
  const candidates = latestTaskViewsByRun(events).filter((view) => view.task_id === taskId);
  if (runId !== undefined) {
    const selected = candidates.filter((view) => view.record.run_id === runId);
    if (selected.length !== 1) {
      ctx.stderr(`harness verify: invalid --run-id '${runId}': no record for task ${taskId} with that exact run id`);
      return { exitCode: 2 };
    }
  } else if (candidates.length > 1) {
    ctx.stderr(`harness verify: REFUSED — task ${taskId} resolves to ${candidates.length} runs; ` +
      'refusing to pick one; pass --run-id naming exactly one candidate:');
    for (const candidate of candidates) {
      ctx.stderr(`  task_id=${candidate.task_id} run_id=${candidate.record.run_id} state=${candidate.record.state}`);
    }
    return { exitCode: 3 };
  }

  // US014-T45: the test-command bound. Validate the flag even when no test
  // command is given — a malformed value is a usage error, never a silent
  // fall-back to the default.
  const timeoutFlag = flags.get('test-timeout-ms');
  let testTimeoutMs = DEFAULT_TEST_TIMEOUT_MS;
  if (timeoutFlag !== undefined) {
    const n = Number(timeoutFlag);
    if (typeof timeoutFlag !== 'string' || timeoutFlag.length === 0 || !Number.isInteger(n) || n < 1) {
      ctx.stderr('harness verify: --test-timeout-ms requires a positive integer (milliseconds)');
      return { exitCode: 2 };
    }
    testTimeoutMs = n;
  }

  const record = runId === undefined
    ? latestRecord(events, taskId)
    : candidates.find((view) => view.record.run_id === runId)?.record ?? null;
  if (record === null) {
    if (runId !== undefined) {
      ctx.stderr(`harness verify: invalid --run-id '${runId}': no record for task ${taskId} with that exact run id`);
      return { exitCode: 2 };
    }
    ctx.stderr(`harness verify: no task record found for task_id=${taskId}`);
    return { exitCode: 1 };
  }

  // ---- Step 1: admission verification (security-critical) ----
  let admissionOk = true;
  const admissionFlag = flags.get('admission');
  const protocolFileFlag = flags.get('protocol-file');
  // pi-hooks Lane 3, owner decision 4 (hook wins): when a per-task protocol
  // file is given, its HOOK_ADMISSION line — pi's own resolved
  // model/thinking/session, not the child-typed line — is verified in place
  // of --admission when both are present. Absent a hook line, this falls
  // back to --admission exactly as before the hook existed.
  const hookAdmission = typeof protocolFileFlag === 'string' && protocolFileFlag.length > 0
    ? readHookAdmissionFromProtocolFile(path.resolve(ctx.cwd, protocolFileFlag))
    : null;
  if (hookAdmission !== null || (typeof admissionFlag === 'string' && admissionFlag.length > 0)) {
    let actual: Admission;
    if (hookAdmission !== null) {
      actual = hookAdmission;
    } else {
      let text = admissionFlag as string;
      if (text.startsWith('@')) {
        const p = path.resolve(ctx.cwd, text.slice(1));
        try {
          text = fs.readFileSync(p, 'utf8');
        } catch (e) {
          ctx.stderr(`harness verify: cannot read --admission file: ${e instanceof Error ? e.message : String(e)}`);
          return { exitCode: 2 };
        }
      }

      try {
        actual = parseAdmission(text);
      } catch (e) {
        // MALFORMED ADMISSION => TASK-LEVEL FAILURE, never contact loss.
        const detail = e instanceof IntercomParseError ? `${e.kind}${e.field ? ` (${e.field})` : ''}: ${e.message}` : String(e);
        await recordVerifyMarkerMismatch({}, { record, taskId, detail });
        ctx.stderr(`harness verify: malformed admission (task failure, NOT contact loss): ${detail}`);
        return { exitCode: 3 };
      }
    }

    const verdict = compareAdmission(expectedAdmission(record), actual);
    if ('field' in verdict) {
      // PINNED-ROUTE MISMATCH => invalid_launch. NAME the mismatching field.
      await recordVerifyInvalidLaunch({}, {
        record, taskId,
        mismatch: { field: verdict.field, expected: verdict.expected, actual: verdict.actual },
      });
      ctx.stderr(
        `harness verify: INVALID LAUNCH — pinned field '${verdict.field}' mismatch: ` +
        `expected '${verdict.expected}', got '${verdict.actual}'`,
      );
      return { exitCode: 3 };
    }
    admissionOk = true;
  }

  // ---- Step 2: optional test command ----
  const testCmd = flags.get('test-cmd');
  const testCommandPresent = typeof testCmd === 'string' && testCmd.length > 0;
  const testCommand = testCommandPresent ? boundEvidenceText(testCmd as string) : 'ABSENT';
  let testOk: boolean | 'ABSENT' = 'ABSENT';
  let testExitCode: number | 'UNKNOWN' | 'ABSENT' = 'ABSENT';
  // US014-T45 evidence recorded for EVERY executed command: the distinct
  // outcome, the bound that applied, and the measured wall-clock time. Empty
  // when no command ran, so the T36 absent-command payload bytes are unchanged.
  let testEvidence: Record<string, unknown> = {};
  if (testCommandPresent) {
    const res = await runTestCommand(testCmd as string, ctx.cwd, testTimeoutMs);
    testOk = res.outcome === 'passed';
    testExitCode = res.exitCode;
    testEvidence = {
      test_outcome: res.outcome,
      test_timeout_ms: testTimeoutMs,
      test_elapsed_ms: res.elapsedMs,
    };
    if (res.outcome === 'timed_out') {
      // DISTINCT OUTCOME (US014-T45): the command never answered. This is NOT
      // an ordinary fail — failure_class is 'test_timeout' (not
      // 'test_failure'), test_outcome is 'timed_out', test_timed_out is true.
      // test_ok stays a strict boolean (false); the discriminators a reader
      // uses are test_outcome/failure_class, never test_ok alone.
      await recordVerifyTestTimeout({}, {
        record, taskId,
        testCommand,
        testExitCode: res.exitCode,
        testEvidence,
        testSignal: res.signal,
        testKilledBy: res.killedBy,
        testGroupCleanedUp: res.groupCleanedUp,
        detail: `test command TIMED OUT after ${res.elapsedMs}ms (bound ${testTimeoutMs}ms); process group killed via ${res.killedBy}`,
      });
      ctx.stderr(`harness verify: test command TIMED OUT after ${res.elapsedMs}ms (bound ${testTimeoutMs}ms) — process group killed via ${res.killedBy}`);
      return { exitCode: 1 };
    }
    if (!testOk) {
      await recordVerifyTestFailure({}, {
        record, taskId,
        testCommand,
        testExitCode,
        testEvidence,
        detail: `test command exited ${testExitCode}`,
      });
      ctx.stderr(`harness verify: test command failed with exit code ${testExitCode}`);
      return { exitCode: 1 };
    }
  }

  // ---- Step 3: success => completed|failed -> verified ----
  const outcome = await recordVerifyCompleted({}, {
    record, taskId,
    admissionOk,
    testCommandPresent,
    testCommand,
    testExitCode,
    testOk,
    testEvidence,
  });
  if (outcome.kind === 'transition_refused') {
    ctx.stderr(`harness verify: ${outcome.message}`);
    return { exitCode: 3 };
  }
  if (flags.has('json')) {
    ctx.stdout(JSON.stringify({ task_id: outcome.taskId, state: outcome.state, verified: true }));
  } else {
    ctx.stdout(`task_id=${outcome.taskId} state=${outcome.state}`);
  }
  return { exitCode: 0 };
};
