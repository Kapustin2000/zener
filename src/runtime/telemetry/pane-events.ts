// src/runtime/telemetry/pane-events.ts — persist Herdr pane/tab LIFECYCLE
// as Store events.
//
// This module's OWN public surface keeps pane/tab vocabulary on purpose: it
// records PaneLifecycleEvent (`tab_id`/`pane_id`) — historical Store evidence
// field names, exempt from the port's runtime-agnostic ruling (design decision
// 2026-09-23). What changed under that ruling is INTERNAL: this module now
// calls the RuntimeGateway port (`prepareAgent`/`stopAgent`/`agentStatus`)
// instead of herdr-tab.ts's `createTab`/`closeTab`/`paneState` directly.
// EPIC 4.5 has since migrated every production caller (scheduler/loop.ts,
// dispatcher/attempt/launch.ts, dispatcher/attempt/attempt-supervisor.ts,
// control/capacity/runtime-bridge.ts, application/composition/
// local-harness.ts) onto the `runtime` option — none of them import
// herdr-cli.ts/herdr-tab.ts directly any more, and the legacy `opts.executor`
// seam this module used to keep for them has been removed as dead code.
//
// INVARIANTS (design-locked, do not weaken):
//   1. Pane state is LIFECYCLE EVIDENCE ONLY — never the completion protocol.
//      pi-intercom is the completion channel. `observePaneState` records NOTHING:
//      an idle pane is NEVER recorded as a completion.
//   2. Closing is permitted only after verification (the caller owns that gate).
//      A REFUSED close of a protected tab is RECORDED as `pane_close_refused`
//      and then rethrown — a refusal is evidence the guard worked, never dropped.
//   3. Every pane event is correlated to task_id / run_id / session_id.
//   4. The gateway is injected; tests never create a real Herdr tab.

import type { Recorder } from '#src/orchestration/core/recorder.ts';
import type { PaneLifecycleTransition } from '#src/store/guard/types.ts';
import type { RuntimeGateway } from '../ports/runtime-gateway.ts';
import type { AgentHandle } from '../ports/runtime-gateway.ts';
import { HerdrRuntimeGateway } from '../herdr/herdr-gateway.ts';

export type { PaneLifecycleTransition };

// Same shape as herdr-tab.ts's CreateTabInput/CreatedTab — defined locally
// rather than imported, since this module's public surface already owns the
// historical pane/tab vocabulary (see header) and must not import herdr-tab.ts
// directly (that direct-herdr-import boundary is what this module's callers
// were migrated off of).
export interface CreateTabInput {
  workspace: string;
  cwd: string;
  label: string; // expected format: `<task_id> · <provider> · <model>`
}

export interface CreatedTab {
  tab_id: string;
  pane_id: string;
}

// The default RuntimeGateway: built once, with no options, matching what a
// direct herdr-tab.ts call resolved to (DEFAULT_HERDR_BIN, DEFAULT_TIMEOUT_MS,
// defaultExecutor). Used only when no `runtime` is injected.
const defaultRuntimeGateway: RuntimeGateway = new HerdrRuntimeGateway();

export interface RecordedPaneOptions {
  readonly runtime?: RuntimeGateway;
}

export interface PaneEventCorrelation {
  task_id: string;
  run_id?: string;
  session_id?: string; // child pi session occupying the pane, when known
}

export interface PaneLifecycleEvent {
  transition: PaneLifecycleTransition;
  tab_id: string;
  pane_id?: string;
  reason?: string; // for pane_close_refused: why the guard refused
  label?: string;
  workspace?: string;
  cwd?: string;
}

/**
 * Translate the neutral runtime handle into the historical pane lifecycle
 * identifiers. These field names belong to Store evidence, not RuntimeGateway;
 * both identifiers remain opaque and are only copied through.
 */
export function paneLifecycleIds(handle: AgentHandle): Pick<CreatedTab, 'tab_id' | 'pane_id'> {
  return { tab_id: handle.runtimeRef ?? handle.agentId, pane_id: handle.agentId };
}

// Record one pane_lifecycle event with full correlation. The Recorder stamps
// session_id (its own shard) and run_id; task_id and the child session go in
// correlation. Validation happens inside the Recorder BEFORE any bytes land.
export async function recordPaneTransition(
  recorder: Recorder,
  corr: PaneEventCorrelation,
  evt: PaneLifecycleEvent,
): Promise<Awaited<ReturnType<Recorder['record']>>> {
  return await recorder.record({
    event_type: 'pane_lifecycle',
    task_id: corr.task_id,
    correlation: {
      ...(corr.run_id !== undefined ? { run_id: corr.run_id } : {}),
      ...(corr.session_id !== undefined ? { child_session_id: corr.session_id } : {}),
    },
    payload: evt as unknown as Record<string, unknown>,
  });
}

// Create a tab for one leaf child and record tab_created + pane_assigned.
// Behaviour-identical: `runtimeRef` (herdr: the allocated tab id) is always
// present for HerdrRuntimeGateway, so the returned CreatedTab.tab_id is
// exactly what direct herdr-tab.createTab already returned.
export async function createRecordedTab(
  recorder: Recorder,
  corr: PaneEventCorrelation,
  input: CreateTabInput,
  opts?: RecordedPaneOptions,
): Promise<CreatedTab> {
  const handle = await (opts?.runtime ?? defaultRuntimeGateway).prepareAgent(input);
  const created: CreatedTab = paneLifecycleIds(handle);
  await recordPaneTransition(recorder, corr, {
    transition: 'tab_created',
    tab_id: created.tab_id,
    pane_id: created.pane_id,
    label: input.label,
    workspace: input.workspace,
    cwd: input.cwd,
  });
  await recordPaneTransition(recorder, corr, {
    transition: 'pane_assigned',
    tab_id: created.tab_id,
    pane_id: created.pane_id,
  });
  return created;
}

// Resolve the agentId a RuntimeGateway.listAgents() record carries for a
// given tab id — the inverse of HerdrRuntimeGateway.stopAgent's own
// agentId -> tab lookup. closeRecordedTab's PUBLIC parameter stays `tabId`
// (historical evidence vocabulary; unchanged for every existing caller), so
// this bridges to the port's agentId-keyed `stopAgent`.
async function resolveAgentIdForTab(gateway: RuntimeGateway, tabId: string): Promise<string | undefined> {
  const agents = await gateway.listAgents();
  const match = agents.find((a) => a.runtimeRef === tabId);
  return match?.agentId;
}

// Close (reclaim) a tab's pane — callable ONLY after verification (the caller
// holds the admission verdict). A REFUSED close is recorded as
// pane_close_refused, then rethrown; success is recorded as pane_reclaimed.
export async function closeRecordedTab(
  recorder: Recorder,
  corr: PaneEventCorrelation,
  tabId: string,
  // Kept for API compatibility with every existing call site (evidence
  // correlation, positional signature); the port path enforces protection at
  // the gateway (HerdrRuntimeGatewayOptions.protectedTabIds, construction
  // time — same as before this seam removal), not per-call here.
  _protectedTabIds: readonly string[],
  opts?: RecordedPaneOptions,
): Promise<void> {
  try {
    const gateway = opts?.runtime ?? defaultRuntimeGateway;
    const agentId = await resolveAgentIdForTab(gateway, tabId);
    if (agentId === undefined) {
      throw new Error(`closeRecordedTab: no pane found for tab ${tabId}`);
    }
    await gateway.stopAgent(agentId);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes('REFUSED') || msg.includes('protected')) {
      await recordPaneTransition(recorder, corr, {
        transition: 'pane_close_refused',
        tab_id: tabId,
        reason: msg,
      });
    }
    throw e;
  }
  await recordPaneTransition(recorder, corr, {
    transition: 'pane_reclaimed',
    tab_id: tabId,
  });
}

// Non-fatal wrapper for the scheduler loop (PANE-EMIT step 2): a telemetry
// failure (schema rejection, shard IO) is NEVER allowed to abort a launch or a
// reclaim. Returns a discriminated result instead of throwing; the caller may
// log-and-continue. Pane events remain LIFECYCLE EVIDENCE ONLY — losing one is
// never a completion or liveness signal, so dropping it on failure is safe.
export type PaneRecordResult =
  | { ok: true; event_id: string }
  | { ok: false; error: string };

export async function safeRecordPaneTransition(
  recorder: Recorder,
  corr: PaneEventCorrelation,
  evt: PaneLifecycleEvent,
): Promise<PaneRecordResult> {
  try {
    const stored = await recordPaneTransition(recorder, corr, evt);
    return { ok: true, event_id: stored.event_id };
  } catch (e) {
    return {
      ok: false,
      // Error text only — never payload bytes, never env values.
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// Lifecycle inspection ONLY. Records NOTHING — pane state is never the
// completion protocol, so an idle status must not become an event, let alone
// a completion.
export async function observePaneState(
  paneId: string,
  opts?: RecordedPaneOptions,
): Promise<string> {
  return (opts?.runtime ?? defaultRuntimeGateway).agentStatus(paneId);
}
