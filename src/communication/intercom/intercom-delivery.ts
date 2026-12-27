import type { DeliveryReceipt, IntercomDeliveryChannel } from '../mailbox/operator-mailbox.ts';

export type DeliveryOutcome =
  | { kind: 'delivered'; retryable: false; id: string; outcomeKnown: true }
  | { kind: 'queued'; retryable: boolean; id: string; outcomeKnown: true }
  | { kind: 'failed'; retryable: boolean; id: string; outcomeKnown: true; reason?: string }
  | { kind: 'unknown'; retryable: boolean; id: string; outcomeKnown: false };

export class BrokerDeliveryError extends Error {
  readonly code = 'broker_delivery_failed';
  readonly reason: string;
  constructor(reason: string) {
    super(`broker_delivery_failed: ${reason}`);
    this.name = 'BrokerDeliveryError';
    this.reason = reason;
  }
}

/** The send surface of the real pi-intercom IntercomClient. */
export type { PiIntercomSender } from './types.ts';
import type { PiIntercomSender } from './types.ts';

/**
 * Operator-mailbox delivery over the existing pi-intercom broker connection.
 * The sender is injected so tests never open a broker connection; production
 * callers pass their live IntercomClient instance.
 */
export class PiIntercomDeliveryChannel implements IntercomDeliveryChannel {
  private readonly sender: PiIntercomSender;

  constructor(sender: PiIntercomSender) {
    this.sender = sender;
  }

  async send(input: { run_id: string; session_id: string; text: string; message_id: string }): Promise<DeliveryReceipt | null> {
    // run_id is mailbox correlation metadata, not a second transport target.
    void input.run_id;
    const result = await this.sender.send(input.session_id, {
      text: input.text,
      messageId: input.message_id,
    });
    const outcome = this.interpretOutcome(result);
    if (outcome.kind === 'failed' || (outcome.kind === 'unknown' && !result.delivered)) return null;

    // Broker ids are receipts; Pi has no stable source event id. A queued or
    // unknown broker outcome must not be represented as confirmed receipt data.
    return {
      delivered: true,
      ...(outcome.kind === 'delivered' ? { received: true } : {}),
      source_event_id: null,
      ...(outcome.id ? { receipt_id: outcome.id } : {}),
    };
  }

  private interpretOutcome(result: Awaited<ReturnType<PiIntercomSender['send']>>): DeliveryOutcome {
    if (typeof result.id !== 'string' || typeof result.delivered !== 'boolean'
      || (result.outcomeKnown !== undefined && typeof result.outcomeKnown !== 'boolean')
      || (result.retryable !== undefined && typeof result.retryable !== 'boolean')) {
      throw new BrokerDeliveryError('malformed broker delivery response');
    }
    const retryable = result.retryable ?? false;
    if (result.outcomeKnown === false || result.delivery === 'unknown') {
      return { kind: 'unknown', retryable, id: result.id, outcomeKnown: false };
    }
    if (result.delivery === 'failed' || !result.delivered) {
      return { kind: 'failed', retryable, id: result.id, outcomeKnown: true, ...(result.reason ? { reason: result.reason } : {}) };
    }
    if (result.delivery === 'queued') return { kind: 'queued', retryable, id: result.id, outcomeKnown: true };
    if (result.delivery === 'socket_delivered' && result.outcomeKnown === true) {
      return { kind: 'delivered', retryable: false, id: result.id, outcomeKnown: true };
    }
    if (result.delivery === undefined && result.outcomeKnown === undefined) {
      return { kind: 'unknown', retryable, id: result.id, outcomeKnown: false };
    }
    throw new BrokerDeliveryError('unrecognized broker delivery response');
  }
}

export function createPiIntercomDeliveryChannel(sender: PiIntercomSender): IntercomDeliveryChannel {
  return new PiIntercomDeliveryChannel(sender);
}
