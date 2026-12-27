// src/orchestration/observe/poke-channel.ts — poke delivery: primary
// pi-intercom broker, fallback herdr agentPrompt, fake sink for smoke/tests.
import fs from 'node:fs';
import { agentPrompt } from '#src/runtime/herdr/herdr-cli.ts';
import { createPiIntercomBrokerSenderIfAvailable, type BrokerSenderOptions } from '#src/communication/broker/broker-sender.ts';
import type { PiIntercomSender } from '#src/communication/intercom/intercom-delivery.ts';
import type { ObserverConfig, ObserverPokeChannel, ObserverTargetConfig, PokeOutcome } from './types.ts';
export type { PokeChannelDeps } from './types.ts';
import type { PokeChannelDeps } from './types.ts';

function defaultWriteFakeSink(path: string, line: string): void {
  fs.appendFileSync(path, line + '\n', 'utf8');
}

export function pokeText(unreadCount: number, runId: string): string {
  return `${unreadCount} unread directives — run comms message list (run ${runId})`;
}

/**
 * Sends one poke. Channel selection order: fake sink (smoke/test override) >
 * pi-intercom broker (requires a resolved piSessionId — v0 measured fact:
 * this is unresolved unless config supplies an override, see
 * target-resolution.ts) > herdr agentPrompt fallback (pane-addressed,
 * broker-independent, the proven leaf-report --wake-pane channel). The
 * channel actually used is always returned so the caller can record it on
 * the observation event.
 */
export async function sendPoke(deps: PokeChannelDeps, config: Pick<ObserverConfig, 'target' | 'fakePokeSink'>, text: string): Promise<PokeOutcome> {
  const target = config.target;
  const fakeSinkPath = config.fakePokeSink;
  if (fakeSinkPath !== undefined) {
    try {
      (deps.writeFakeSink ?? defaultWriteFakeSink)(fakeSinkPath, JSON.stringify({ at: new Date().toISOString(), channel: 'fake', target, text }));
      return { channel: 'fake', sent: true };
    } catch (error) {
      return { channel: 'fake', sent: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (target.piSessionId !== undefined) {
    const load = deps.loadBroker ?? createPiIntercomBrokerSenderIfAvailable;
    const sender = await load();
    if (sender !== undefined) {
      try {
        const result = await sender.send(target.piSessionId, { text });
        if (result.delivered !== false) return { channel: 'pi_intercom', sent: true };
        return { channel: 'pi_intercom', sent: false, error: 'broker send reported not delivered' };
      } catch (error) {
        // Broker send failed: fall through to the herdr fallback below —
        // this is exactly the "send fails" clause of the ADR's channel decision.
        return await herdrFallback(deps, target, text, error instanceof Error ? error.message : String(error));
      }
    }
  }
  return await herdrFallback(deps, target, text);
}

async function herdrFallback(deps: PokeChannelDeps, target: ObserverTargetConfig, text: string, brokerError?: string): Promise<PokeOutcome> {
  if (target.paneId === undefined || target.paneId === null || target.paneId.length === 0) {
    return { channel: 'herdr_agent_prompt', sent: false, error: `no pane_id resolved for run ${target.runId}${brokerError ? `; broker also failed: ${brokerError}` : ''}` };
  }
  try {
    await (deps.agentPrompt ?? agentPrompt)(target.paneId, text);
    return { channel: 'herdr_agent_prompt', sent: true };
  } catch (error) {
    return { channel: 'herdr_agent_prompt', sent: false, error: error instanceof Error ? error.message : String(error) };
  }
}
