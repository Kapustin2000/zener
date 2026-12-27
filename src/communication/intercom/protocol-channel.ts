import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createRelayMessageChannel } from '../broker/relay-source.ts';
import { createBrokerSource } from '../broker/broker-source.ts';
import type { IntercomMessage, IntercomSource } from '#src/gateway/composition/runtime.ts';

/** Unwrap the only supported JSON transport envelope; all other lines stay raw. */
function normalizeProtocolLine(line: string): string {
  try {
    const value: unknown = JSON.parse(line);
    if (value !== null && typeof value === 'object' && !Array.isArray(value)
      && typeof (value as { message?: unknown }).message === 'string') {
      return (value as { message: string }).message;
    }
  } catch { /* non-JSON protocol lines are the normal transport form */ }
  return line;
}

/** Poll per-task files, handing only newline-terminated bytes to the existing relay. */
export async function* protocolMessages(dir: string, taskIds: readonly string[]): AsyncGenerator<string, void, unknown> {
  const offsets = new Map<string, number>();
  const completed = new Set<string>();
  while (true) {
    let names: string[] = [];
    try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.ndjson')).sort(); } catch { /* launch may not have created the directory yet */ }
    let yielded = false;
    for (const name of names) {
      const file = path.join(dir, name);
      let bytes: Buffer;
      try { bytes = fs.readFileSync(file); } catch { continue; }
      const offset = offsets.get(file) ?? 0;
      const complete = bytes.lastIndexOf(10);
      if (complete < offset) continue;
      const end = complete + 1;
      if (end === offset) continue;
      offsets.set(file, end);
      for await (const message of createRelayMessageChannel(Readable.from([bytes.subarray(offset, end)]))) {
        yielded = true;
        const normalized = normalizeProtocolLine(message);
        // A quiet scan is not run completion: another task's file may be
        // created later. The source closes only after every declared task has
        // supplied its terminal COMPLETE line, which is the run-end signal.
        const task = normalized.match(/^(\S+)\s+COMPLETE(?:\s|:|$)/)?.[1];
        if (task !== undefined && taskIds.includes(task)) completed.add(task);
        yield normalized;
      }
    }
    // Missing or empty per-task files are not EOF. Keep discovering files
    // until all tasks have emitted a terminal protocol line; this explicit
    // run-end condition prevents the source from becoming immortal.
    if (completed.size === taskIds.length) return;
    if (!yielded) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 25);
        timer.unref();
      });
    }
  }
}

export function protocolIntercom(parent: IntercomSource, dir: string, taskIds: readonly string[]): IntercomSource {
  const protocol = createBrokerSource(protocolMessages(dir, taskIds), 25);
  let parentPending: Promise<IntercomMessage | null> | undefined;
  let protocolPending: Promise<IntercomMessage | null> | undefined;
  return {
    next(filter?: (message: IntercomMessage) => boolean): Promise<IntercomMessage | null> {
      parentPending ??= parent.next(filter);
      protocolPending ??= protocol.next(filter);
      return Promise.race([
        parentPending.then((message) => ({ source: 'parent' as const, message })),
        protocolPending.then((message) => ({ source: 'protocol' as const, message })),
      ]).then(({ source, message }) => {
        if (source === 'parent') {
          parentPending = undefined;
          return message;
        }
        protocolPending = undefined;
        // The multiplexer knows the winning source here; carry that fact
        // forward instead of asking the scheduler to infer it from content.
        return message === null ? null : { ...message, channel: 'protocol_file' as const };
      });
    },
    closed: (): boolean => parent.closed?.() === true && protocol.closed?.() === true,
  };
}
