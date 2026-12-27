import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { PiIntercomSender } from '../intercom/intercom-delivery.ts';
import { createBrokerWireClient } from './broker-wire.ts';

import type { BrokerClient, BrokerSendResult, BrokerSenderOptions } from './types.ts';
export type { BrokerClient, BrokerSendResult, BrokerSenderOptions } from './types.ts';

function defaultAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR
    ? path.resolve(process.cwd(), process.env.PI_CODING_AGENT_DIR)
    : path.join(os.homedir(), '.pi', 'agent');
}
export function defaultSocketPath(): string {
  return path.join(defaultAgentDir(), 'intercom', 'broker.sock');
}

/** A single bounded broker connection; absence or failure is an unavailable channel. */
export function createPiIntercomBrokerSender(options: BrokerSenderOptions = {}): PiIntercomSender {
  return {
    async send(to, sendOptions) {
      const client = options.client ?? await (options.loadClient
        ? options.loadClient()
        : createBrokerWireClient({ socketPath: options.socketPath ?? defaultSocketPath(), timeoutMs: options.timeoutMs }));
      const senderSessionId = `harness-${randomUUID()}`;
      try {
        // isSessionRegistration (broker/protocol.ts) requires FIVE fields:
        // cwd, model, pid, startedAt AND lastActivity. Omitting lastActivity
        // fails validation, so the broker throws "Invalid register message"
        // and ends the connection — the measured "broker connection ended".
        const startedAt = Date.now();
        await client.connect({ cwd: process.cwd(), model: 'harness', pid: process.pid, startedAt, lastActivity: startedAt }, senderSessionId);
        return await client.send(to, sendOptions);
      } finally {
        await client.disconnect().catch(() => undefined);
      }
    },
  };
}

export async function createPiIntercomBrokerSenderIfAvailable(options: BrokerSenderOptions = {}): Promise<PiIntercomSender | undefined> {
  try {
    if (!options.client && !options.loadClient) {
      if (options.modulePath !== undefined && !fs.existsSync(options.modulePath)) return undefined;
      if (process.platform !== 'win32' && !fs.existsSync(options.socketPath ?? defaultSocketPath())) return undefined;
    }
    return createPiIntercomBrokerSender(options);
  } catch {
    return undefined;
  }
}
