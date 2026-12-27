// src/orchestration/observe/leaf-report-wake-wiring.ts — production wiring for
// LeafReportWakeDeps (src/orchestration/observe/leaf-report-wake.ts), used by
// loop.ts as the default when a caller does not inject its own. The workspace
// binding is the Observer process's own cwd — a leaf_report bound to any other
// workspace (e.g. /tmp/out-of-workspace) is refused by name and never wakes.
//
// The wake itself reuses the ADR's poke channel decision exactly: primary
// pi-intercom broker, fallback herdr agentPrompt, addressed to the target
// resolved from Store admission evidence for the report's own run_id
// (target-resolution.ts) — never a hardcoded name.
import { resolveOrchestratorTarget } from './target-resolution.ts';
import { paneGet } from '#src/runtime/herdr/herdr-cli.ts';
import { sendPoke, type PokeChannelDeps } from './poke-channel.ts';
import type { ObserverConfig } from './types.ts';
import type { LeafReportWakeDeps } from './leaf-report-wake.ts';

export function createLeafReportWakeDeps(
  config: ObserverConfig,
  poke: PokeChannelDeps = {},
  resolveTarget: typeof resolveOrchestratorTarget = resolveOrchestratorTarget,
): LeafReportWakeDeps {
  const workspace = process.cwd();
  return {
    workspace,
    debounceMs: 45_000,
    targetWorking: async (runId) => {
      const resolved = await resolveTarget(runId);
      if (!resolved.paneId) return false;
      const pane = await paneGet(resolved.paneId);
      return pane.agent_status === 'working' || pane.agent_status === 'running';
    },
    wake: async (report) => {
      const resolved = await resolveTarget(report.runId);
      const target = {
        ...config.target,
        runId: resolved.ownerRunId,
        ...(resolved.paneId !== null ? { paneId: resolved.paneId } : {}),
      };
      const outcome = await sendPoke(
        poke,
        { target, fakePokeSink: config.fakePokeSink },
        `leaf-report: ${report.reportIds?.length ?? 1} unread — ${(report.taskIds ?? [report.taskId]).join(', ')}. Run: harness agents leaf-report poll --run-id ${report.runId}`,
      );
      return { sent: outcome.sent, channel: outcome.channel, error: outcome.error };
    },
  };
}
