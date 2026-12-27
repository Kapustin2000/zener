import { createInterface, type Interface } from 'node:readline';
import { PassThrough } from 'node:stream';
import type { Readable } from 'node:stream';
import type { IntercomMessage, IntercomSource } from '../../../src/gateway/composition/runtime.ts';

/**
 * Poll granularity: how long ONE next() call may block waiting for a line
 * before it yields control back to the consumer with `null`. This is pacing,
 * NOT the protocol deadline — the launch->admission bound lives in the
 * scheduler loop (`admissionTimeoutMs`), sized against the measured real
 * child-boot floor (DOGFOOD-REAL: +9.0s / +9.3s / +11.0s on this machine).
 *
 * TIMING-BOUNDS: the 5s default that used to live here was the whole silence
 * budget, and it was tuned against test doubles that answer instantly — the
 * double was more capable than the real dependency, so every real child was
 * failed as `malformed_output` before it could speak. The source no longer
 * owns the deadline at all, and it NEVER synthesizes a message: bounded
 * silence returns `null` with the channel left open, and EOF is reported via
 * `closed()` — never as a fake line. A local condition therefore cannot be
 * persisted as if a child had spoken (defect D4: one timeout text persisted
 * twice under two directions, one mislabelled child_to_parent).
 */
export const INTERCOM_POLL_MS = 1_000;

export interface RunLifetimeIntercom {
  source: IntercomSource;
  close: () => void;
}

/**
 * Keep the parent relay open for the lifetime of one scheduled run.
 *
 * `pipe()` normally propagates stdin EOF to its destination. That is exactly
 * the wrong lifecycle for a plain CLI invocation: stdin may already be closed
 * before the child has had a chance to send its protocol messages. The relay
 * deliberately disables end propagation and is closed by the run composition
 * after the scheduler has consumed the run.
 */
export function createRunLifetimeIntercom(
  input: Readable = process.stdin,
  pollMs = INTERCOM_POLL_MS,
): RunLifetimeIntercom {
  const relay = new PassThrough();
  input.pipe(relay, { end: false });
  return {
    source: createProcessIntercomSource(pollMs, relay),
    close: () => { relay.end(); },
  };
}

export function createProcessIntercomSource(
  pollMs = INTERCOM_POLL_MS,
  input: Readable = process.stdin,
): IntercomSource {
  const lines: string[] = [];
  let ended = input.readableEnded;
  let wake: (() => void) | undefined;
  let reader: Interface | undefined;
  if (!ended) {
    reader = createInterface({ input, crlfDelay: Infinity });
    reader.on('line', (line) => { lines.push(line); wake?.(); wake = undefined; });
    reader.on('close', () => { ended = true; wake?.(); wake = undefined; });
  }

  const pacedNull = async (): Promise<IntercomMessage | null> => {
    // EOF with a drained buffer: nothing more can ever arrive. Pace the
    // caller so it does not spin; it observes closed() and acts on it.
    // NOT unref'd (root cause ORCH-20260917T170817613Z:74): while the
    // scheduler awaits this source the timer can be the process's only libuv
    // handle, and an unref'd timer lets node empty the event loop and exit 0
    // with the await unsettled -- the silent scheduler death :44/:45.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, pollMs);
    });
    return null;
  };

  const next = async (): Promise<IntercomMessage | null> => {
    if (lines.length > 0) return { task_id: null, text: lines.shift()!, at: Date.now() };
    if (ended) return pacedNull();
    // NOT unref'd -- same reason as pacedNull above (:74).
    await new Promise<void>((resolve) => {
      wake = resolve;
      setTimeout(() => { if (wake === resolve) wake = undefined; resolve(); }, pollMs);
    });
    if (lines.length > 0) return { task_id: null, text: lines.shift()!, at: Date.now() };
    // Bounded silence on an OPEN channel: report absence, keep listening.
    // The silence policy (admission deadline) is the scheduler loop's call.
    return null;
  };

  return {
    next,
    /** True once the relay channel can no longer deliver any message. */
    closed: (): boolean => ended && lines.length === 0,
  };
}
