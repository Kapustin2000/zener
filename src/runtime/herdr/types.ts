// Types for the typed `herdr` CLI adapter (herdr-cli.ts), the Herdr tab
// runtime (herdr-tab.ts) and the production RuntimeGateway adapter
// (herdr-gateway.ts). See those files for the logic.

import type { StoreEnv } from '../ports/types.ts';

// --- herdr-cli.ts --------------------------------------------------------------

export interface HerdrEnvelope<T = { type: string } & Record<string, unknown>> {
  id: string;
  result: T;
}

export interface HerdrCallOptions {
  bin?: string;
  timeoutMs?: number;
}

export interface PaneInfo { id: string; [k: string]: unknown }

export interface PaneReadOptions extends HerdrCallOptions {
  lines?: number;
  source?: string;
}

export interface WorkspaceInfo { id: string; [k: string]: unknown }

export interface TabCreateOptions extends HerdrCallOptions {
  cwd?: string;
}

// --- herdr-tab.ts ----------------------------------------------------------------

export type HerdrResponseMode = 'envelope' | 'fire-and-forget';

export interface HerdrExecutor {
  (args: string[], opts?: { timeoutMs?: number; responseMode?: HerdrResponseMode }): Promise<HerdrEnvelope | void>;
}

export interface ExecutorOptions {
  executor?: HerdrExecutor;
  timeoutMs?: number;
}

export interface CreateTabInput {
  workspace: string;
  cwd: string;
  label: string; // expected format: `<task_id> · <provider> · <model>`
  /** Isolated Store selection, delivered to the tab's process environment via `herdr tab create --env`. */
  storeEnv?: StoreEnv;
}

export interface CreatedTab {
  tab_id: string;
  pane_id: string;
}

// US014-T23 P0-2: who the launched process IS, stated by the control plane.
// Never inferred by the child from brief prose.
export interface LaunchIdentity {
  run_id: string;
  /** Child identity assigned by the scheduler; distinct from the event writer. */
  agent_id?: string;
  role: string;
  pane_id: string;
  task_id?: string;
  /** Optional append-only file channel for the child's intercom protocol messages. */
  protocolOutputPath?: string;
  /** COMMS C1: path (never the token) of the run's 0600 identity file; delivered as ZENER_RUN_IDENTITY_FILE. Orchestrator launches only. */
  identityFile?: string;
}

export interface RunPinnedInput {
  cwd?: string;
  provider: string;
  model: string;
  thinking: string;
  promptPath: string;
  identity?: LaunchIdentity;
  /**
   * pi extension file loaded with `-e <path>` (pi-hooks, Lane 2 —, design decision
   * 2026-09-24). Scoped to harness-launched CHILDREN by the caller
   * (src/orchestration/dispatch/attempt/launch.ts) — this function does not
   * itself decide who gets it. Undefined (the default) => byte-identical
   * argv/env to before this option existed: no `-e`, and no `ZENER_HOOK_*`
   * vars prefixed onto the pane's shell command.
   */
  extensionPath?: string;
  /**
   * composition-v2 Phase 2 spawn-v2 (owner decision A): when set, `pi` is
   * launched with `--append-system-prompt <systemPromptPath>` and the first
   * message becomes `@<promptPath>` (a file reference) instead of the legacy
   * `Read <promptPath> in full and follow it exactly.` pointer prose.
   * Undefined (the default) => byte-identical argv to before this field
   * existed. See src/gateway/spawn/spawn-argv.ts for the standalone
   * (non-Herdr-pane) equivalent used by tests.
   */
  systemPromptPath?: string;
}

// --- herdr-gateway.ts --------------------------------------------------------------

export interface HerdrRuntimeGatewayOptions {
  /** Passed through to herdr-cli.ts calls only; defaults to DEFAULT_HERDR_BIN. */
  readonly bin?: string;
  /** Passed through to every call; each wrapped function keeps its own default when omitted. */
  readonly timeoutMs?: number;
  /** Passed through to herdr-tab.ts calls only; defaults to defaultExecutor. */
  readonly executor?: HerdrExecutor;
  /**
   * Tab ids `stopAgent` must refuse to close (orchestrator/user tabs).
   * Construction-time policy, not a per-call argument — moved here (from the
   * old per-call `closeTab(tabId, protectedTabs)` parameter) by design decision
   * 2026-09-23: "closeTab's protectedTabs is herdr policy." Defaults to none.
   */
  readonly protectedTabIds?: readonly string[];
}
