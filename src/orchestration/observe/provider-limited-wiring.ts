// src/orchestration/observe/provider-limited-wiring.ts — production wiring for ProviderLimitedDeps
// (provider-limited.ts), used by loop.ts as the default. Config `providerFailover`:
//   'poke' (default) — tell the owning orchestrator ONE line (poke channel, same as the other passes);
//   'auto'           — run `lifecycle failover --scan --parent-run <owner>` as a CLI subprocess (this
//                      layer never imports packages/cli);
//   'off'            — the pass does nothing.
// Pane evidence comes from `herdr pane read` through the RuntimeGateway; unreadable panes are skipped.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HerdrRuntimeGateway } from '#src/runtime/herdr/herdr-gateway.ts';
import { resolveOrchestratorTarget } from './target-resolution.ts';
import { sendPoke, type PokeChannelDeps } from './poke-channel.ts';
import { inspectInFlightLeaves, type LeafInspectIo, type ProviderLimitedDeps } from './provider-limited.ts';
import type { ObserverConfig } from './types.ts';

const PANE_TAIL_LINES = 80;
const MAX_PANES_PER_TICK = 40;
const AUTO_TIMEOUT_MS = 180_000;

export function createGatewayLeafInspectIo(gateway: HerdrRuntimeGateway = new HerdrRuntimeGateway()): LeafInspectIo {
  let statuses: Promise<Map<string, string>> | undefined;
  return {
    readPane: (paneId) => gateway.readAgentOutput(paneId, { lines: PANE_TAIL_LINES }),
    paneStatus: async (paneId) => {
      statuses ??= gateway.listAgents().then((agents) => new Map(agents.map((a) => [a.agentId, a.status as string])), () => new Map<string, string>());
      return (await statuses).get(paneId) ?? null;
    },
  };
}

export type AutoFailoverRunner = (ownerRunId: string) => Promise<{ ok: boolean; detail: string }>;

export function defaultAutoFailoverRunner(): AutoFailoverRunner {
  const harness = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../packages/cli/harness.ts');
  return (ownerRunId) => new Promise((resolve) => {
    execFile(process.execPath, [harness, 'lifecycle', 'failover', '--scan', '--parent-run', ownerRunId],
      { timeout: AUTO_TIMEOUT_MS, maxBuffer: 1 << 20 }, (error, stdout, stderr) => {
        const tail = `${stdout}${stderr}`.trim().split('\n').slice(-3).join(' | ');
        resolve({ ok: error === null, detail: tail });
      });
  });
}

export function createProviderLimitedDeps(
  config: ObserverConfig,
  poke: PokeChannelDeps = {},
  resolveTarget: typeof resolveOrchestratorTarget = resolveOrchestratorTarget,
  io: LeafInspectIo = createGatewayLeafInspectIo(),
  auto: AutoFailoverRunner = defaultAutoFailoverRunner(),
): ProviderLimitedDeps {
  return {
    mode: config.providerFailover ?? 'poke',
    source: (events) => inspectInFlightLeaves(events, io, { nowMs: Date.now(), maxPanes: MAX_PANES_PER_TICK }),
    notify: async (ownerRunId, text) => {
      const resolved = await resolveTarget(ownerRunId);
      const target = { ...config.target, runId: ownerRunId, ...(resolved.paneId !== null ? { paneId: resolved.paneId } : {}) };
      const outcome = await sendPoke(poke, { target, fakePokeSink: config.fakePokeSink }, text);
      return { sent: outcome.sent, channel: outcome.channel, error: outcome.error };
    },
    autoFailover: auto,
  };
}
