import net from 'node:net';
import type { BrokerClient, BrokerSendResult, BrokerWireOptions } from './types.ts';
export type { BrokerWireOptions } from './types.ts';

export const BROKER_MAX_FRAME = 1024 * 1024;
export const BROKER_DEFAULT_TIMEOUT_MS = 5_000;

type Session = { cwd: string; model: string; pid: number; startedAt: number; lastActivity: number };
type Socket = net.Socket;

type BrokerFrame = Record<string, unknown>;

function frame(value: BrokerFrame): Buffer {
  const payload = Buffer.from(JSON.stringify(value), 'utf8');
  if (payload.length > BROKER_MAX_FRAME) throw new Error('broker frame too large');
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function validObject(value: unknown): value is BrokerFrame {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Minimal, bounded client for the broker's length-prefixed JSON socket protocol. */
export class BrokerWireClient implements BrokerClient {
  private socket: Socket | undefined;
  private readonly timeoutMs: number;
  private readonly options: BrokerWireOptions;

  constructor(options: BrokerWireOptions) {
    this.options = options;
    this.timeoutMs = options.timeoutMs ?? BROKER_DEFAULT_TIMEOUT_MS;
  }

  async connect(session: Session, sessionId?: string): Promise<void> {
    if (this.socket) throw new Error('broker client already connected');
    const socket = await this.open();
    this.socket = socket;
    try {
      await this.write(socket, { type: 'register', session, ...(sessionId ? { sessionId } : {}) });
      const response = await this.read(socket);
      if (response.type !== 'registered' || typeof response.sessionId !== 'string') {
        throw new Error('broker protocol mismatch: register');
      }
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async send(to: string, options: { text: string; messageId?: string }): Promise<BrokerSendResult> {
    const socket = this.socket;
    if (!socket) throw new Error('broker client is not connected');
    const messageId = options.messageId;
    if (typeof messageId !== 'string' || messageId.length === 0) {
      throw new Error('broker message id is required');
    }
    try {
      await this.write(socket, {
        type: 'send',
        to,
        // isMessage (broker/protocol.ts) requires the body under `content`,
        // not a top-level `text`. A top-level text is rejected with
        // E_INVALID_MESSAGE and the broker cannot echo an id it never parsed,
        // which is why the failure came back as messageId "unknown".
        message: { id: messageId, timestamp: Date.now(), content: { text: options.text } },
      });
      const response = await this.read(socket);
      return this.mapResponse(response, messageId);
    } finally {
      // A send is deliberately one-shot: no socket, timer, or listener survives it.
      await this.unregisterAndClose(socket);
    }
  }

  async disconnect(): Promise<void> {
    await this.close();
  }

  private mapResponse(response: BrokerFrame, messageId: string): BrokerSendResult {
    if (response.type === 'delivered') {
      if (response.messageId !== messageId
        || (response.delivery !== undefined && response.delivery !== 'socket_delivered' && response.delivery !== 'queued')
        || (response.retryable !== undefined && typeof response.retryable !== 'boolean')
        || (response.outcomeKnown !== undefined && typeof response.outcomeKnown !== 'boolean')) {
        throw new Error('broker protocol mismatch: delivered');
      }
      return {
        id: messageId,
        delivered: true,
        delivery: (response.delivery as 'socket_delivered' | 'queued' | undefined) ?? 'socket_delivered',
        retryable: (response.retryable as boolean | undefined) ?? false,
        outcomeKnown: (response.outcomeKnown as boolean | undefined) ?? true,
      };
    }
    if (response.type === 'delivery_failed') {
      // A rejected frame yields messageId "unknown": the broker could not read
      // the id it is being asked to report on. That is a real delivery failure,
      // not a protocol mismatch, and it must stay reportable.
      if ((response.messageId !== messageId && response.messageId !== 'unknown') || typeof response.reason !== 'string'
        || (response.delivery !== undefined && response.delivery !== 'failed' && response.delivery !== 'unknown')
        || (response.retryable !== undefined && typeof response.retryable !== 'boolean')
        || (response.outcomeKnown !== undefined && typeof response.outcomeKnown !== 'boolean')) {
        throw new Error('broker protocol mismatch: delivery_failed');
      }
      return {
        id: messageId,
        delivered: false,
        delivery: (response.delivery as 'failed' | 'unknown' | undefined) ?? 'failed',
        reason: response.reason,
        retryable: (response.retryable as boolean | undefined) ?? false,
        outcomeKnown: (response.outcomeKnown as boolean | undefined) ?? true,
      };
    }
    throw new Error('broker protocol mismatch: response type');
  }

  private open(): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(this.options.socketPath);
      const onError = (error: Error) => { cleanup(); reject(error); };
      const onConnect = () => { cleanup(); resolve(socket); };
      const cleanup = () => { socket.off('error', onError); socket.off('connect', onConnect); };
      socket.once('error', onError);
      socket.once('connect', onConnect);
    });
  }

  private write(socket: Socket, value: BrokerFrame): Promise<void> {
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined = setTimeout(() => { timer = undefined; reject(new Error('broker timeout')); }, this.timeoutMs);
      socket.write(frame(value), () => {
        if (timer) clearTimeout(timer);
        timer = undefined;
        resolve();
      });
    });
  }

  private read(socket: Socket): Promise<BrokerFrame> {
    return new Promise((resolve, reject) => {
      let buffer = Buffer.alloc(0);
      const timer = setTimeout(() => finish(new Error('broker timeout')), this.timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        socket.off('data', onData);
        socket.off('error', onError);
        socket.off('close', onClose);
        socket.off('end', onEnd);
      };
      const finish = (error?: Error, value?: BrokerFrame) => {
        cleanup();
        if (error) reject(error); else resolve(value!);
      };
      const onError = (error: Error) => finish(error);
      const onClose = () => finish(new Error('broker connection closed'));
      const onEnd = () => finish(new Error('broker connection ended'));
      const onData = (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length >= 4) {
          const length = buffer.readUInt32BE(0);
          if (length > BROKER_MAX_FRAME) return finish(new Error('broker frame too large'));
          if (buffer.length >= length + 4) {
            const payload = buffer.subarray(4, length + 4).toString('utf8');
            try {
              const parsed: unknown = JSON.parse(payload);
              if (!validObject(parsed)) throw new Error('invalid broker frame');
              finish(undefined, parsed);
            } catch { finish(new Error('broker frame parse failed')); }
          }
        }
      };
      socket.on('data', onData);
      socket.once('error', onError);
      socket.once('close', onClose);
      socket.once('end', onEnd);
    });
  }

  private async unregisterAndClose(socket: Socket): Promise<void> {
    try { socket.write(frame({ type: 'unregister' })); } catch { /* close below */ }
    await this.close(socket);
  }

  private async close(expected: Socket | undefined = this.socket): Promise<void> {
    if (!expected) return;
    if (this.socket === expected) this.socket = undefined;
    if (expected.destroyed) return;
    await new Promise<void>((resolve) => {
      const done = () => { expected.off('close', done); resolve(); };
      expected.once('close', done);
      expected.destroy();
    });
  }
}

export function createBrokerWireClient(options: BrokerWireOptions): BrokerClient {
  return new BrokerWireClient(options);
}
