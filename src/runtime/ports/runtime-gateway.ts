// src/runtime/ports/runtime-gateway.ts
// S-SDK-RUNTIME-GATEWAY. Decision: 
// the port's PUBLIC SURFACE (method names, type names, field names) carries
// NO pane/tab vocabulary. A future Docker/subprocess/k8s adapter must be
// able to implement this interface without any concept of a pane or tab.
// Pane/tab semantics live ONLY inside src/runtime/herdr/ (the adapter).
//
// `agentId` is an OPAQUE runtime handle. For `HerdrRuntimeGateway` it equals
// the herdr pane id — so admitted-agent ids already recorded in Store events
// (pane_lifecycle payload `pane_id`, an EXEMPT historical field name) keep
// matching. Callers must treat it as opaque; they may persist it as evidence
// but must not parse or interpret it.
//
// `AgentHandle.runtimeRef` is an OPAQUE, adapter-defined, OPTIONAL extra
// reference a caller may carry forward into evidence it already records
// (e.g. the historical `tab_id` field) but must never interpret or pass to
// any method other than round-tripping it into its own evidence payloads.
// For `HerdrRuntimeGateway` it is the herdr tab id.
//
// D-RG1 (ii), 2026-09-23: `agentStatus` and `stopAgent` stay on this port
//. `promptAgent` was REMOVED — it moves to `DeliveryGateway`;
// `cli/commands/leaf-report.ts` stays a direct herdr caller until then.
//
// TWO-PHASE LAUNCH (ruled 2026-09-23, superseding the earlier one-shot
// `createTab`+`runPinned` design): `src/gateway/composition/
// local-harness.ts:716-782` genuinely needs to observe and record the
// intermediate "allocated but not yet started" state (it persists
// `pane_lifecycle` tab_created/pane_assigned evidence, and classifies a
// later launch failure's STAGE by whether an allocation was ever made) — a
// single opaque call would erase that distinction. `prepareAgent` allocates
// a place for the agent to run (herdr: `createTab`); `startAgent` starts its
// command inside that allocation (herdr: `runPinned`). `runAgent()` in
// ./run-agent.ts is a plain helper — NOT a port method — for callers (e.g.
// `orchestrator-admission.ts`) that have no need for the gap.

// C1 types-split P1: every exported type imported by ANOTHER file is declared
// in ./types.ts (verbatim moves, zero runtime change); this file keeps the
// type-only re-export shims so importers inside and outside the module never
// change. SHIM INVENTORY lives atop ./types.ts.
export type {
  AgentInfo,
  AgentTerminal,
  AgentReadOptions,
  AgentLaunchSpec,
  AgentHandle,
  AgentIdentity,
  AgentStartInput,
  AgentStartResult,
  AgentStopOutcome,
  AgentStatus,
  RuntimeGateway,
  PaneTextSource,
} from './types.ts';
