import type { IntercomMessage, IntercomSource } from '#src/gateway/composition/runtime.ts';

import type { BrokerMessageChannel } from './types.ts';
export type { BrokerMessageChannel } from './types.ts';

/** The transport seam for an injected broker message channel. */

export const BROKER_POLL_MS = 1_000;

/** Adapt complete messages from an injected channel to the scheduler source contract. */
export function createBrokerSource(
  channel: BrokerMessageChannel,
  pollMs = BROKER_POLL_MS,
): IntercomSource {
  const iterator = channel[Symbol.asyncIterator]();
  const buffered: string[] = [];
  let ended = false;
  let failure: unknown;
  let pendingRead: Promise<void> | undefined;
  let wake: (() => void) | undefined;

  const beginRead = (): void => {
    if (pendingRead || ended || failure !== undefined) return;
    pendingRead = iterator.next().then((result) => {
      pendingRead = undefined;
      if (result.done) ended = true;
      else buffered.push(result.value);
      wake?.();
      wake = undefined;
    }, (error: unknown) => {
      pendingRead = undefined;
      failure = error;
      wake?.();
      wake = undefined;
    });
  };

  const waitForChange = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      wake = resolve;
      setTimeout(() => {
        if (wake === resolve) wake = undefined;
        resolve();
      }, pollMs);
    });
  };

  const next = async (
    filter?: (message: IntercomMessage) => boolean,
  ): Promise<IntercomMessage | null> => {
    while (true) {
      if (failure !== undefined) throw failure;
      const text = buffered.shift();
      if (text !== undefined) {
        const message: IntercomMessage = { task_id: null, text, at: Date.now() };
        if (filter === undefined || filter(message)) return message;
        continue;
      }
      if (ended) {
        await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
        return null;
      }
      beginRead();
      await waitForChange();
      if (buffered.length === 0 && !ended && failure === undefined) return null;
    }
  };

  return {
    next,
    closed: (): boolean => ended && buffered.length === 0,
  };
}
