// packages/cli/types.ts — shared command interface for the harness CLI (M14A).
// Shim inventory: packages/cli/context.ts re-exports these types for existing importers.
// Frozen shape from docs/contracts/CLI-CONTRACT.md. Do NOT change without the
// orchestrator: M14B (logs/verify/retry) codes against this file concurrently.
//
// Erasable types only. Dependency-free.

import type {
  HerdrExecutor, PaneInfo, PaneReadOptions, IntercomSource,
} from '../../src/gateway/composition/runtime.ts';
import type { ProductRegistry } from '../../src/gateway/contract.ts';
import type { EventReader } from '../../src/store/event-store/types.ts';

export interface CommandContext {
  argv: readonly string[];          // args AFTER the command name
  cwd: string;
  productRegistry?: ProductRegistry;
  /** Explicit reader factory for tests/embedders; production CLI leaves this unset. */
  eventReader?: () => EventReader;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  executor?: HerdrExecutor;         // injectable for tests; defaults to defaultExecutor
  intercom?: IntercomSource;        // injectable for tests; defaults to the process source
  // US014-T23: live pane reader for the orchestrator singleton guard.
  // Injectable for tests; defaults to the real `herdr pane list`. A THROW here
  // is fail-closed at the call site — never degraded into an empty pane set.
  listPanes?: () => Promise<PaneInfo[]>;
  // US014-T48: pane OUTPUT reader for the launch-liveness handshake (`harness
  // run --launch-only` records `started` only after the child speaks, and
  // provider-failure pane bytes become structured child_failed telemetry).
  // Injectable for tests; when absent, `run` reads the pane through the real
  // `herdr pane read` ONLY when no executor was injected (the bare CLI path —
  // an embedder that fakes the runtime must fake this seam too, otherwise the
  // launch records an UNCONFIRMED started instead of guessing).
  readPane?: (paneId: string, opts?: PaneReadOptions) => Promise<string>;
  callerRunId?: string;             // current run identity for self-void protection
  now?: () => Date;                 // injectable clock
  // Termination signal for long-running commands (e.g. `logs --follow`). The
  // CLI entry (cli/harness.ts main(), the single dispatch point) always
  // supplies this, wired to real process SIGINT; tests inject their own
  // AbortController and call .abort() instead of signalling the real
  // process. Optional on the shared interface (not every command needs one),
  // but a command that requires it (logs --follow) refuses outright rather
  // than falling back to reading process signals itself.
  abortSignal?: AbortSignal;
  // `harness spawn`/`start-harness` read `--agent-file` with readAgentFile
  // (src/gateway/spawn/agent-file.ts) — production's ONLY path. Injectable so a test can fake a
  // definition without a real file; rejects with AgentFileError the same way the reader does.
  resolveAgentDefinition?: (agentFile: string) => Promise<import('../../src/gateway/spawn/types.ts').AgentDefinition>;
  /** Read the task-manager product binding before a leaf spawn is admitted. */
  resolveTaskProduct?: (taskId: string) => Promise<string | undefined>;
}

export interface CommandResult { exitCode: number; }

export type Command = (ctx: CommandContext) => Promise<CommandResult>;
