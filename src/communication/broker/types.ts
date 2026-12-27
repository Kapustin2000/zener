import type { Readable } from 'node:stream';

/**
 * Exported types moved here from broker module files because they are imported
 * by sibling or external modules. Keep the original-file re-exports as shims.
 * Inventory: BrokerMessageChannel, RelayInput, BrokerSendResult, BrokerClient,
 * BrokerSenderOptions, BrokerWireOptions.
 */
export type BrokerMessageChannel = AsyncIterable<string>;
export type RelayInput = Readable | string;

export interface BrokerSendResult {
  id: string;
  delivered: boolean;
  delivery: 'socket_delivered' | 'queued' | 'failed' | 'unknown';
  outcomeKnown: boolean;
  retryable: boolean;
  reason?: string;
}

export interface BrokerClient {
  connect(session: { cwd: string; model: string; pid: number; startedAt: number; lastActivity: number }, sessionId?: string): Promise<void>;
  send(to: string, options: { text: string; messageId?: string }): Promise<BrokerSendResult>;
  disconnect(): Promise<void>;
}

export interface BrokerSenderOptions {
  client?: BrokerClient;
  loadClient?: () => Promise<BrokerClient>;
  /** Legacy option retained for callers; the wire client is always used. */
  modulePath?: string;
  socketPath?: string;
  timeoutMs?: number;
}

export interface BrokerWireOptions {
  socketPath: string;
  timeoutMs?: number;
}
