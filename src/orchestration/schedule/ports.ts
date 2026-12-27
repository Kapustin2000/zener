// src/orchestration/schedule/ports.ts — the scheduler's injectable
// intercom port. Split out of loop.ts (scheduler/ reorg C4): `IntercomSource`
// is the contract transport's `recording-intercom-source.ts` and
// `pane-output-source.ts` implement/consume, so declaring it here (rather
// than in loop.ts) breaks the two type-only import cycles those modules had
// through loop.ts, without changing the contract itself.

export interface IntercomMessage {
  task_id: string | null; // may be null when the payload is self-identifying
  text: string;
  at: number; // epoch ms (fake clock in tests)
  /** Set only by protocolIntercom when its protocol-file source wins the race. */
  channel?: 'protocol_file';
}

export interface IntercomSource {
  next(filter?: (m: IntercomMessage) => boolean): Promise<IntercomMessage | null>;
  /**
   * Optional: true once the channel can no longer deliver ANY message
   * (e.g. stdin EOF on the process-backed source). A source that cannot
   * report closure omits it; absence reads as "unknown, keep waiting" —
   * never as liveness. Closure is a channel FACT, not a message: it must
   * never be persisted as if a child had spoken.
   */
  closed?(): boolean;
}
