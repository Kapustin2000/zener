// src/runtime/herdr/herdr-gateway.ts
// S-SDK-RUNTIME-GATEWAY: the production RuntimeGateway adapter. Pane/tab
// vocabulary and semantics live HERE ONLY (D-RG2), translating the
// runtime-agnostic port onto herdr-cli.ts /
// herdr-tab.ts.
//
// BEHAVIOUR-IDENTICAL DELEGATION for prepareAgent/startAgent/listAgents/
// readAgentOutput: each calls the EXISTING herdr-cli.ts / herdr-tab.ts
// function with today's defaults and today's split of which calls honour an
// injected executor (herdr-tab.ts's functions do; herdr-cli.ts's own do
// not — the known test-leak root cause, fixed in commit-sequence step 3,
// not here).
//
// stopAgent and agentStatus are NEW behaviour, not pure delegation — see
// their own comments below for what changed and why.
//
// No parameter properties (not supported for erasable-syntax types).

import {
  createTab as herdrCreateTab,
  runPinned as herdrRunPinned,
  closeTab as herdrCloseTab,
  paneState as herdrPaneState,
  tabIdForPane as herdrTabIdForPane,
} from './herdr-tab.ts';
import {
  paneList as herdrPaneList,
  paneRead as herdrPaneRead,
  workspaceList as herdrWorkspaceList,
} from './herdr-cli.ts';
import type {
  HerdrExecutor,
  LaunchIdentity,
  WorkspaceInfo,
  HerdrRuntimeGatewayOptions,
} from './types.ts';
import type {
  RuntimeGateway,
  AgentInfo,
  AgentTerminal,
  AgentReadOptions,
  AgentLaunchSpec,
  AgentHandle,
  AgentStartInput,
  AgentStartResult,
  AgentStopOutcome,
  AgentStatus,
} from '../ports/runtime-gateway.ts';

export type { HerdrExecutor } from './types.ts';

/** Herdr-specific workspace discovery used at the composition boundary. */
export async function listHerdrWorkspaces(executor?: HerdrExecutor): Promise<readonly WorkspaceInfo[]> {
  if (executor === undefined) return herdrWorkspaceList();
  const envelope = await executor(['workspace', 'list'], { responseMode: 'envelope' });
  if (!envelope) throw new Error('herdr workspace list returned no envelope');
  if (envelope.result.type !== 'workspace_list') {
    throw new Error(`herdr result.type: expected workspace_list, got ${envelope.result.type}`);
  }
  const workspaces = (envelope.result as Record<string, unknown>)['workspaces'];
  if (!Array.isArray(workspaces)) throw new Error('herdr workspace_list.workspaces: required array');
  return workspaces as WorkspaceInfo[];
}

// herdr's own raw `agent_status` vocabulary observed live and in tests:
// 'idle' | 'running' | 'exited', plus anything else (including absence),
// which is the honest 'unknown' — herdr-tab.ts:paneState already used this
// exact fallback before this port existed.
function mapAgentStatus(raw: string): AgentStatus {
  return raw === 'idle' || raw === 'running' || raw === 'exited' ? raw : 'unknown';
}

export class HerdrRuntimeGateway implements RuntimeGateway {
  private readonly bin: string | undefined;
  private readonly timeoutMs: number | undefined;
  private readonly executor: HerdrExecutor | undefined;
  private readonly protectedTabIds: readonly string[];

  constructor(options?: HerdrRuntimeGatewayOptions) {
    this.bin = options?.bin;
    this.timeoutMs = options?.timeoutMs;
    this.executor = options?.executor;
    this.protectedTabIds = options?.protectedTabIds ?? [];
  }

  private get executorOpts(): { executor?: HerdrExecutor; timeoutMs?: number } {
    return { executor: this.executor, timeoutMs: this.timeoutMs };
  }

  private get cliOpts(): { bin?: string; timeoutMs?: number } {
    return { bin: this.bin, timeoutMs: this.timeoutMs };
  }

  async prepareAgent(spec: AgentLaunchSpec): Promise<AgentHandle> {
    const created = await herdrCreateTab(spec, this.executorOpts);
    return { agentId: created.pane_id, runtimeRef: created.tab_id };
  }

  async startAgent(agentId: string, input: AgentStartInput): Promise<AgentStartResult> {
    const identity: LaunchIdentity | undefined = input.identity === undefined ? undefined : {
      run_id: input.identity.run_id,
      role: input.identity.role,
      pane_id: input.identity.agentId,
      ...(input.identity.identityId === undefined ? {} : { agent_id: input.identity.identityId }),
      ...(input.identity.task_id === undefined ? {} : { task_id: input.identity.task_id }),
      ...(input.identity.protocolOutputPath === undefined ? {} : { protocolOutputPath: input.identity.protocolOutputPath }),
      ...(input.identity.identityFile === undefined ? {} : { identityFile: input.identity.identityFile }),
    };
    const result = await herdrRunPinned(agentId, {
      cwd: input.cwd, provider: input.provider, model: input.model, thinking: input.thinking, promptPath: input.promptPath,
      ...(identity === undefined ? {} : { identity }),
      ...(input.extensionPath === undefined ? {} : { extensionPath: input.extensionPath }),
      ...(input.systemPromptPath === undefined ? {} : { systemPromptPath: input.systemPromptPath }),
    }, this.executorOpts);
    return { argv: result.argv };
  }

  /**
   * NEW behaviour, not pure delegation: `agentId` is a pane id; herdr-tab.ts's
   * `closeTab` takes a TAB id. Every tab this codebase creates has exactly
   * one pane (herdr-tab.ts:createTab always creates and returns exactly one),
   * so "close the pane, or the tab when the pane is the tab's only one" (the
   * ruled fallback) always resolves to "close the tab" here. This resolves
   * the owning tab via `tabIdForPane` — the SAME executor-aware pane-list
   * read `closeTab`/`paneState` already use (herdr-cli.ts's own `paneList`
   * does not honour an injected executor; using it here would reintroduce
   * the documented test-leak split for this one new code path) — then
   * delegates to the EXISTING `closeTab` (same protected-tab refusal message
   * shape, same "no pane found for tab" not-found message on a stale pane id
   * — both substrings callers already regex-match) rather than
   * re-implementing the close.
   */
  async stopAgent(agentId: string): Promise<AgentStopOutcome> {
    const tabId = await herdrTabIdForPane(agentId, this.executorOpts);
    if (tabId === undefined) {
      throw new Error(`stopAgent: no pane found for tab (agent '${agentId}' is not present in the live pane list)`);
    }
    await herdrCloseTab(tabId, this.protectedTabIds, this.executorOpts);
  }

  /** Maps herdr's raw pane records onto the closed `AgentInfo` shape — pane_id/id -> agentId, agent_status -> status, label passes through, tab_id -> runtimeRef. Every other raw field (task_id, run_id, terminal, argv, ...) is dropped; see runtime-bridge.ts / orchestrator-admission.ts for the two callers that genuinely need those and stay off this method. */
  async listAgents(): Promise<readonly AgentInfo[]> {
    // Herdr's CLI helpers predate the shared executor seam and spawn their
    // own execFile process. When a gateway executor is injected, use it for
    // pane listing too so a caller cannot accidentally combine fake launch
    // calls with a real Herdr read (the test-isolation leak this gateway is
    // intended to close). Keep HerdrCli's stricter adapter on the production
    // default path.
    const panes = this.executor === undefined
      ? await herdrPaneList(this.cliOpts)
      : await this.listPanesWithExecutor();
    return panes.map((pane): AgentInfo => {
      const record = pane as Record<string, unknown>;
      const idField = record['pane_id'] ?? record['id'];
      const agentId = typeof idField === 'string' ? idField : '';
      const rawStatus = record['agent_status'];
      const labelField = record['label'];
      const tabIdField = record['tab_id'];
      const taskIdField = record['task_id'];
      const runIdField = record['run_id'];
      const observedAtField = record['observed_at'];
      const lastActivityAtField = record['last_activity_at'];
      const commandField = record['command'];
      const cwdField = record['cwd'];
      const workspaceIdField = record['workspace_id'];
      const runtimeNameField = record['agent'];
      const argvField = record['argv'];
      const commandCandidates = [
        ...(typeof commandField === 'string' ? [commandField] : []),
        ...(Array.isArray(argvField) ? argvField.filter((value): value is string => typeof value === 'string') : []),
        ...(['agent', 'prompt'] as const).flatMap((key) => typeof record[key] === 'string' ? [record[key] as string] : []),
      ];
      const command = commandCandidates.length === 0 ? undefined : commandCandidates.join('\n');
      const terminal = neutralTerminal(record['terminal']);
      return {
        agentId,
        status: typeof rawStatus === 'string' ? mapAgentStatus(rawStatus) : 'unknown',
        ...(typeof labelField === 'string' ? { label: labelField } : {}),
        ...(typeof tabIdField === 'string' ? { runtimeRef: tabIdField } : {}),
        ...(typeof taskIdField === 'string' ? { taskId: taskIdField } : {}),
        ...(typeof runIdField === 'string' ? { runId: runIdField } : {}),
        ...(terminal === undefined ? {} : { terminal }),
        ...(typeof observedAtField === 'number' && Number.isFinite(observedAtField) ? { observedAt: observedAtField } : {}),
        ...(typeof lastActivityAtField === 'number' && Number.isFinite(lastActivityAtField) ? { lastActivityAt: lastActivityAtField } : {}),
        ...(command === undefined ? {} : { command }),
        ...(typeof cwdField === 'string' ? { cwd: cwdField } : {}),
        ...(typeof workspaceIdField === 'string' ? { workspaceId: workspaceIdField } : {}),
        ...(typeof runtimeNameField === 'string' ? { runtimeName: runtimeNameField } : {}),
      };
    });
  }

  private async listPanesWithExecutor(): Promise<readonly Record<string, unknown>[]> {
    const executor = this.executor;
    if (executor === undefined) throw new Error('listAgents: injected executor is unavailable');
    const envelope = await executor(['pane', 'list'], {
      timeoutMs: this.timeoutMs,
      responseMode: 'envelope',
    });
    if (!envelope) throw new Error('herdr pane list returned no envelope');
    if (envelope.result.type !== 'pane_list') {
      throw new Error(`herdr result.type: expected pane_list, got ${envelope.result.type}`);
    }
    const panes = (envelope.result as Record<string, unknown>)['panes'];
    if (!Array.isArray(panes)) throw new Error('herdr pane_list.panes: required array');
    return panes as Record<string, unknown>[];
  }

  async readAgentOutput(agentId: string, opts?: AgentReadOptions): Promise<string> {
    return herdrPaneRead(agentId, { ...this.cliOpts, ...opts });
  }

  /** Maps herdr's raw `agent_status` string onto the neutral `AgentStatus`. */
  async agentStatus(agentId: string): Promise<AgentStatus> {
    const raw = await herdrPaneState(agentId, this.executorOpts);
    return mapAgentStatus(raw);
  }
}

function neutralTerminal(value: unknown): AgentTerminal | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record['outcome'] !== 'COMPLETE' && record['outcome'] !== 'FAILED') return undefined;
  return {
    outcome: record['outcome'],
    ...(typeof record['reason'] === 'string' ? { reason: record['reason'] } : {}),
    ...(typeof record['provenance'] === 'string' ? { provenance: record['provenance'] } : {}),
  };
}
