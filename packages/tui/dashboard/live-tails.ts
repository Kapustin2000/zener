// Fills Mission Control lanes with the LIVE terminal tail of each census-admitted pane.
// Read-only: only PaneTextSource.readTail is ever called. Lanes come from buildMissionSnapshot,
// which only emits lanes whose pane is present in the recorded census live_panes.
import type { PaneTextSource } from '../../../src/runtime/ports/runtime-gateway.ts';
import { redactText } from '../../../src/store/guard/redaction.ts';
import type { MissionLane, MissionSnapshot } from './mission-control.ts';

export const LIVE_TAIL_LINES = 4;
export const LIVE_TAIL_TIMEOUT_MS = 2_000;

export async function withLiveTails(snapshot: MissionSnapshot, source: PaneTextSource, opts: { readonly lines?: number; readonly timeoutMs?: number } = {}): Promise<MissionSnapshot> {
  const lines = opts.lines ?? LIVE_TAIL_LINES, timeoutMs = opts.timeoutMs ?? LIVE_TAIL_TIMEOUT_MS;
  const lanes: MissionLane[] = await Promise.all(snapshot.lanes.map(async (lane) => {
    try {
      const text = await source.readTail(lane.pane, { lines: lines + 4, timeoutMs });
      const tail = text.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim().length > 0).slice(-lines).map((l) => redactText(l).slice(0, 200));
      return { ...lane, step: 'live tail', tail: tail.length ? tail : ['UNKNOWN (live terminal empty)'] };
    } catch (error) {
      // Named absence: keep the recorded census tail, say the live read failed.
      return { ...lane, step: `recorded tail (live read failed: ${error instanceof Error ? error.message.slice(0, 60) : 'error'})` };
    }
  }));
  return { ...snapshot, lanes };
}
