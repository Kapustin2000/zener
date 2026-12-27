// Shim inventory: start-harness.ts re-exports EngineProbeResult and ProbeEngine.
// Lifecycle command-local types live here so consumers retain the command module's
// existing public import path through that shim.

export type EngineProbeResult = { ok: true; version?: string } | { ok: false; reason: string };
/** Probes `pi --version`; injectable for tests. */
export type ProbeEngine = () => Promise<EngineProbeResult>;
