// src/runtime/ports/types.ts — the module's type surface (C1 placement rule,
// types-split P1): every exported type/interface in src/runtime/ports/** that
// is imported by ANOTHER file is declared HERE; this file carries types only
// (no runtime declarations — zero runtime change).
//
// SHIM INVENTORY — files that moved types here keep a type-only re-export
// (`export type { X } from './types.ts'`) so importers inside and outside the
// module never change:
//   - runtime-gateway.ts re-exports AgentInfo, AgentTerminal, AgentReadOptions,
//     AgentLaunchSpec, AgentHandle, AgentIdentity, AgentStartInput,
//     AgentStartResult, AgentStopOutcome, AgentStatus, RuntimeGateway,
//     PaneTextSource.
// (run-agent.ts declares no cross-file-imported type and carries no shim —
// runAgent is a runtime helper and stays in its logic file;
// runtime-gateway.contract.ts's RuntimeGatewayContractOptions is imported by
// no other file, so it stays put there.)
//
// S-SDK-RUNTIME-GATEWAY port types. See runtime-gateway.ts for the port's
// owner-ruling rationale (runtime-agnostic surface, opaque agentId/runtimeRef,
// D-RG1, two-phase launch) and run-agent.ts for the prepare+start helper.


/**
 * CLOSED — no index signature: a caller of
 * `listAgents` gets exactly these fields and nothing else. The earlier
 * `{ id: string; [k: string]: unknown }` shape let a caller read herdr's
 * `tab_id`/`pane_id`/`agent_status` off the result without any type telling
 * it those are herdr vocabulary — that back door is what this closes.
 */
export interface AgentInfo {
  readonly agentId: string;
  readonly status: AgentStatus;
  readonly label?: string;
  readonly runtimeRef?: string;
  /** Optional, adapter-neutral scheduler attribution and observation fields. */
  readonly taskId?: string;
  readonly runId?: string;
  readonly terminal?: AgentTerminal;
  readonly observedAt?: number;
  readonly lastActivityAt?: number;
  readonly command?: string;
  /** Optional neutral runtime observations used by the census view. */
  readonly cwd?: string;
  readonly workspaceId?: string;
  readonly runtimeName?: string;
}

/** Neutral terminal observation carried by runtimes that expose one. */
export interface AgentTerminal {
  readonly outcome: 'COMPLETE' | 'FAILED';
  readonly reason?: string;
  readonly provenance?: string;
}

export interface AgentReadOptions {
  readonly lines?: number;
  readonly source?: string;
  readonly timeoutMs?: number;
}

export interface AgentLaunchSpec {
  readonly workspace: string;
  readonly cwd: string;
  readonly label: string;
  /** Isolated Store selection for the launched process; applied at tab creation. Absent => default Store. */
  readonly storeEnv?: StoreEnv;
}

export interface AgentHandle {
  readonly agentId: string;
  readonly runtimeRef?: string;
}

/**
 * Who the launched process IS, stated by the control plane — never inferred
 * by the agent from brief prose. `agentId` here is the SAME opaque id
 * `prepareAgent`/`AgentHandle` returned; the adapter is responsible for
 * getting it in front of the running agent however its runtime does that
 * (herdr: embedded in the launched command's first line).
 */
export interface AgentIdentity {
  readonly run_id: string;
  readonly role: string;
  readonly agentId: string;
  /** Optional logical scheduler agent identifier carried as launch evidence. */
  readonly identityId?: string;
  readonly task_id?: string;
  /** Optional append-only file channel for the agent's intercom protocol messages. */
  readonly protocolOutputPath?: string;
  /** COMMS C1: path (never the token) of the run's 0600 identity file; delivered as ZENER_RUN_IDENTITY_FILE. */
  readonly identityFile?: string;
}

/** Non-secret Store selection. No credentials or arbitrary environment names. */
export interface StoreEnv {
  readonly PI_CODING_AGENT_DIR?: string;
  readonly ZENER_STORE_AUTHORITY?: 'postgres';
  readonly ZENER_STORE_SCHEMA?: string;
  readonly ZENER_TASKMGR_SCHEMA?: string;
  readonly ZENER_REGISTRY_SCHEMA?: string;
  /** Absolute path to an operator-owned env file, never its contents. */
  readonly ZENER_ENV_FILE?: string;
}

export interface AgentStartInput {
  readonly cwd?: string;
  readonly provider: string;
  readonly model: string;
  readonly thinking: string;
  readonly promptPath: string;
  readonly identity?: AgentIdentity;
  /**
   * pi extension file loaded with `-e <path>` (pi-hooks, Lane 2 —, design decision
   * 2026-09-24). Adapter-neutral at this port: the herdr adapter passes it
   * straight through to `-e` on the `pi` argv. Callers scope this
   * themselves — only src/orchestration/dispatch/attempt/launch.ts
   * (harness-launched CHILDREN) sets it; orchestrator and direct-run callers
   * never do. Undefined (the default) => byte-identical launch to before
   * this option existed.
   */
  readonly extensionPath?: string;
  /**
   * composition-v2 Phase 2 spawn-v2 (owner decision A): passed straight through to the herdr
   * adapter's `--append-system-prompt`, which also switches the first message from the legacy
   * "Read in full" pointer to a `@<promptPath>` file reference. See
   * src/runtime/herdr/types.ts's RunPinnedInput.systemPromptPath for the full contract.
   */
  readonly systemPromptPath?: string;
}

/** The started command's recorded argv — evidence, not shell text. */
export interface AgentStartResult {
  readonly argv: readonly string[];
}

/** No richer outcome value exists in production yet; widening this is a future, separate, owner-approved step. */
export type AgentStopOutcome = void;

/**
 * Neutral liveness status. Adapters map their own runtime's raw vocabulary
 * onto this set; `'unknown'` is the fallback for anything unrecognized —
 * exactly the honest-absence discipline `herdr-tab.ts:paneState` already
 * used before this port existed. No caller branches on a specific value
 * today (verified: `observePaneState`'s only callers are tests asserting
 * pass-through), so this mapping loses no caller-visible information.
 */
export type AgentStatus = 'unknown' | 'idle' | 'running' | 'exited';

export interface RuntimeGateway {
  /** Allocate a place for an agent to run. Returns before any command starts. */
  prepareAgent(spec: AgentLaunchSpec): Promise<AgentHandle>;
  /** Start the agent's command inside an allocation `prepareAgent` already made. */
  startAgent(agentId: string, input: AgentStartInput): Promise<AgentStartResult>;
  /** Stop/reclaim an agent. Policy on which agents may never be stopped is adapter construction-time config, not a per-call argument. */
  stopAgent(agentId: string): Promise<AgentStopOutcome>;
  listAgents(): Promise<readonly AgentInfo[]>;
  readAgentOutput(agentId: string, opts?: AgentReadOptions): Promise<string>;
  agentStatus(agentId: string): Promise<AgentStatus>;
}

// The `runAgent` prepare+start convenience helper (NOT a port method) lives in
// ./run-agent.ts — this file carries no runtime code.

/**
 * READ-ONLY terminal text port (harness-t-zener-tab-groups-r3). Observation only: the
 * surface has exactly one method and NO send/write/keys/prompt member, by construction.
 * Callers pass only census-admitted live agent ids. Bounded: `lines` and `timeoutMs` are
 * required so a read can neither flood nor hang a poll loop.
 */
export interface PaneTextSource {
  readTail(agentId: string, opts: { readonly lines: number; readonly timeoutMs: number }): Promise<string>;
}
