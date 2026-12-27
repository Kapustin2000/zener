// The sole owner of a Recorder opened for one composed harness operation.

import { Recorder } from '#src/orchestration/core/recorder.ts';
import type { RecorderOptions } from '#src/orchestration/core/types.ts';

export class RunLedger {
  private recorder: Recorder | null = null;

  async open(sessionId: string, nowIso: () => string, recorderOptions: RecorderOptions): Promise<Recorder> {
    this.recorder = await Recorder.open(sessionId, {
      ...recorderOptions,
      now: nowIso,
    });
    return this.recorder;
  }

  async close(): Promise<void> {
    await this.recorder?.close();
    this.recorder = null;
  }
}
