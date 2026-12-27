// harness/app/runtime.ts — type re-exports the CLI consumes through the seam.
// B2: cli/context.ts and cli/bridges/intercom-source.ts must not reach into
// harness/runtimes/, harness/herdr-cli.ts, or harness/scheduler/ directly;
// the seam re-exports the (identical) types so the frozen CommandContext
// shape is unchanged. Pure type/value pass-through — no new semantics.
/** Legacy CLI injection seam re-exported through the runtime adapter boundary. */
export type { HerdrExecutor } from '#src/runtime/herdr/herdr-gateway.ts';
// C1 shims (types-split P1): PaneInfo and PaneReadOptions moved to
// ./types.ts; these type-only re-exports keep every importer of runtime.ts
// (packages/cli/context.ts, gateway/maintenance/*) unchanged (SHIM INVENTORY
// in ./types.ts; enforced by types-placement.test.ts).
export type { PaneInfo, PaneReadOptions } from './types.ts';
export type { IntercomMessage, IntercomSource } from '#src/orchestration/schedule/ports.ts';
// Plain constants the CLI validates against (re-exported so the CLI never
// imports harness/scheduler or harness/communication directly).
export { MAX_CONCURRENCY_MIN, MAX_CONCURRENCY_MAX } from '#src/orchestration/schedule/types.ts';
export {
  LAUNCH_LIVENESS_WINDOW_MS, LAUNCH_LIVENESS_MAX_WINDOW_MS,
} from '#src/communication/intercom/pane-output-source.ts';

/** Live Herdr panes through the default runtime gateway (for CLI commands with no injected listPanes). */
export async function listLivePanes(): Promise<import('./types.ts').PaneInfo[]> {
  const { HerdrRuntimeGateway } = await import('#src/runtime/herdr/herdr-gateway.ts');
  return (await new HerdrRuntimeGateway().listAgents()).map((agent) => ({ id: agent.agentId, pane_id: agent.agentId }));
}
