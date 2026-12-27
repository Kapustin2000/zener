// src/runtime/ports/run-agent.ts — the prepareAgent+startAgent convenience
// helper, moved out of runtime-gateway.ts so that file stays pure port types
// (TYPES-SPLIT-ASSESSMENT Phase 1 row 31: "move runAgent out instead").
//
// See runtime-gateway.ts for the RuntimeGateway port and its two-phase-launch
// rationale (D-RG1, 2026-09-23).

import type {
  RuntimeGateway,
  AgentLaunchSpec,
  AgentStartInput,
  AgentIdentity,
  AgentHandle,
  AgentStartResult,
} from './runtime-gateway.ts';

/**
 * Helper (NOT a port method) for a caller with no need for the prepare/start
 * gap: `prepareAgent` then `startAgent`, filling in `launch.identity.agentId`
 * from the handle `prepareAgent` returned (the caller cannot know it in
 * advance). Used by `orchestrator-admission.ts`.
 */
export async function runAgent(
  gateway: RuntimeGateway,
  spec: AgentLaunchSpec,
  launch: Omit<AgentStartInput, 'identity'> & { readonly identity?: Omit<AgentIdentity, 'agentId'> },
): Promise<{ readonly handle: AgentHandle; readonly started: AgentStartResult }> {
  const handle = await gateway.prepareAgent(spec);
  const { identity: launchIdentity, ...rest } = launch;
  const input: AgentStartInput = launchIdentity === undefined
    ? rest
    : { ...rest, identity: { ...launchIdentity, agentId: handle.agentId } };
  const started = await gateway.startAgent(handle.agentId, input);
  return { handle, started };
}
