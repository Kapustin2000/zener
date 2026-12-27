// Herdr implementation of the READ-ONLY PaneTextSource port: `herdr pane read`, bounded by
// line count and timeout. Exposes a single read method — no send/keys/text/prompt call exists
// on this object, and none is imported here.
import type { PaneTextSource } from '../ports/runtime-gateway.ts';
import { paneRead } from './herdr-cli.ts';
import type { PaneReadOptions } from './types.ts';

export const PANE_READ_MAX_LINES = 200;
export const PANE_READ_MAX_TIMEOUT_MS = 10_000;

export function createHerdrPaneTextSource(read: (paneId: string, opts: PaneReadOptions) => Promise<string> = paneRead): PaneTextSource {
  const source: PaneTextSource = {
    readTail(agentId: string, opts: { readonly lines: number; readonly timeoutMs: number }): Promise<string> {
      const lines = Math.min(PANE_READ_MAX_LINES, Math.max(1, Math.trunc(opts.lines) || 1));
      const timeoutMs = Math.min(PANE_READ_MAX_TIMEOUT_MS, Math.max(1, Math.trunc(opts.timeoutMs) || 1));
      return read(agentId, { lines, timeoutMs });
    },
  };
  return Object.freeze(source);
}
