import { createReadStream } from 'node:fs';
import type { RelayInput } from './types.ts';
export type { RelayInput } from './types.ts';
import { StringDecoder } from 'node:string_decoder';

/**
 * Yield complete newline-delimited messages for `createBrokerSource`.
 *
 * Chunks are accumulated until a newline arrives, so a chunk boundary is never
 * treated as a message boundary. An unterminated tail is deliberately dropped
 * at EOF: only complete lines are broker messages.
 */
export async function* createRelayChannel(input: RelayInput): AsyncIterable<string> {
  const stream = typeof input === 'string' ? createReadStream(input) : input;
  const decoder = new StringDecoder('utf8');
  let pending = '';

  for await (const chunk of stream) {
    pending += decoder.write(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    let newline: number;
    while ((newline = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      yield line.endsWith('\r') ? line.slice(0, -1) : line;
    }
  }

  decoder.end();
}

/** Explicit name for callers wiring the channel into `createBrokerSource`. */
export const createRelayMessageChannel = createRelayChannel;
