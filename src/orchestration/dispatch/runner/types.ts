

// --- verify-default ----------------------------------------------------------------

/** The declared check command. ARGV ARRAY ONLY — the string form does not exist here. */
export interface CheckCommand {
  /** argv[0] is the executable; the rest are literal arguments. Never a shell string. */
  argv: readonly string[];
  /** Explicit timeout in ms. Required to exist: declared, else DEFAULT_CHECK_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Working directory for the check. NOT inferred from context; absent = inherit. */
  cwd?: string;
}

/** Outcome codes exactly aligned with b2e045e's unverified_reason vocabulary. */
export type VerifyOutcomeCode = 'verified' | 'verifier_rejected' | 'verifier_not_run';

export interface VerifyOutcome {
  code: VerifyOutcomeCode;
  task_id: string;
  at: string; // wall-clock ISO of the verdict (evidence timestamp, not a timing dependency)
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  killed_by: 'SIGTERM' | 'SIGKILL' | null;
  elapsed_ms: number; // from the injectable clock
  stdout: string;     // bounded capture
  stderr: string;     // bounded capture
  stdout_bytes: number;
  stderr_bytes: number;
  /** Why, when the code alone does not say it (no command / spawn error / signal). */
  detail: string | null;
}

// --- Injectable seams -------------------------------------------------------

export interface CheckProcess {
  pid?: number | undefined;
  stdout: { on(event: 'data', cb: (chunk: Buffer | string) => void): unknown };
  stderr: { on(event: 'data', cb: (chunk: Buffer | string) => void): unknown };
  on(event: 'close', cb: (code: number | null, signal: string | null) => void): unknown;
  on(event: 'error', cb: (err: Error) => void): unknown;
  kill(signal?: string): unknown;
}

export interface CheckSpawnOptions {
  cwd?: string;
  /** Fixed shape: piped stdout/stderr, closed stdin. There is deliberately NO `shell` key. */
  stdio: readonly ['ignore', 'pipe', 'pipe'];
}

export type SpawnCheckFn = (
  command: string,
  args: readonly string[],
  opts: CheckSpawnOptions,
) => CheckProcess;

export interface VerifyDefaultOptions {
  /** Injectable spawn (tests use fakes; production uses node:child_process spawn). */
  spawn?: SpawnCheckFn;
  /** Injectable clock (ms) for elapsed_ms. Default Date.now. */
  clock?: () => number;
  /**
   * Injectable watchdog timers — the timeout/gtimeout binaries do NOT exist on
   * this machine, so the watchdog lives here; tests supply manual-fire fakes
   * and never sleep. Both must be provided together.
   */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Per-stream capture bound in bytes. Default 1 MiB. */
  outputBoundBytes?: number;
}

export interface DefaultVerifier {
  /**
   * Hook-shaped for SchedulerOptions.verify (b2e045e): returns the literal
   * `true` ONLY when the declared check command ran and exited 0. Every other
   * outcome — absence, spawn failure, non-zero exit, signal death, timeout,
   * internal error — is `false`. Never throws: a verdict this factory could
   * not obtain is verifier_not_run, never success and never a crash.
   */
  verify: (node: { task_id: string }, record: unknown) => Promise<boolean> | boolean;
  /** The structured verdict for a task, for wiring onto unverified_reason. */
  outcomeOf: (task_id: string) => VerifyOutcome | undefined;
  /** All verdicts seen so far (last per task_id), for run_end / audits. */
  outcomes: () => ReadonlyMap<string, VerifyOutcome>;
}
