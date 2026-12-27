import type { Command, CommandContext } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { sendOperatorMessage, listOperatorMessages, ackOperatorMessage, pumpOperatorMailbox } from '../../../../src/communication/mailbox/operator-mailbox.ts';
import { createPiIntercomDeliveryChannel } from '../../../../src/communication/intercom/intercom-delivery.ts';
import { createPiIntercomBrokerSenderIfAvailable } from '../../../../src/communication/broker/broker-sender.ts';
import { env } from '../../../../src/config/env.ts';
import { resolveSender, type ResolvedSender } from '../../../../src/communication/identity/sender.ts';
export const VALUES = ['run-id', 'target', 'text', 'message-id', 'status', 'priority', 'pi-session-id', 'author', 'identity-file', 'as'] as const;
function value(f: Map<string, string | true>, n: string): string | undefined { const v = f.get(n); return typeof v === 'string' ? v : undefined; }
/**
 * P1 (CROSS-RUN-COMMS.md 1.2): the sender is DERIVED from a credential. A credential that is presented but
 * does not verify is a REFUSAL (never a silent downgrade to asserted); only the total absence of any credential
 * leaves the caller on the phase-A asserted path (and mailbox refuses that from the Q3 cutoff).
 */
async function senderFrom(f: Map<string, string | true>): Promise<ResolvedSender | undefined> {
  const identityFile = value(f, 'identity-file'); const as = value(f, 'as');
  if (identityFile === undefined && as === undefined && (env.comms.runIdentityFile ?? '').length === 0) return undefined;
  return await resolveSender({}, { ...(identityFile === undefined ? {} : { identityFile }), ...(as === undefined ? {} : { as }) });
}
export const message: Command = async (ctx) => {
  const p = parseFlags(ctx.argv, { value: VALUES, boolean: ['json'] });
  if ('error' in p) { ctx.stderr(`harness message: ${p.error}`); return { exitCode: 2 }; }
  const f = p.parsed.flags; const pos = p.parsed.positionals; const mode = pos[0] ?? 'send';
  const runId = value(f, 'run-id');
  if (runId === undefined) { ctx.stderr('harness message: missing required flag: --run-id'); return { exitCode: 2 }; }
  try {
    const clock = ctx.now === undefined ? {} : { now: ctx.now };
    if (mode === 'pump') {
      const session = value(f, 'pi-session-id');
      let channel = (ctx as CommandContext & { mailboxChannel?: import('../../../../src/communication/mailbox/operator-mailbox.ts').IntercomDeliveryChannel }).mailboxChannel;
      if (session === undefined) { ctx.stderr('harness message: pump requires --pi-session-id'); return { exitCode: 2 }; }
      if (channel === undefined) {
        const sender = await createPiIntercomBrokerSenderIfAvailable();
        if (sender !== undefined) channel = createPiIntercomDeliveryChannel(sender);
      }
      if (channel === undefined) { ctx.stderr('harness message: REFUSED: unavailable_channel: pi-intercom channel unavailable'); return { exitCode: 3 }; }
      const result = await pumpOperatorMailbox({}, { runId, piSessionId: session, channel });
      ctx.stdout(f.has('json') ? JSON.stringify(result) : `mailbox pumped: processed=${result.processed} acknowledged=${result.acknowledged} pending=${result.pending}`);
      return { exitCode: 0 };
    }
    if (mode === 'list' || mode === 'read') {
      const rows = await listOperatorMessages({}, runId);
      ctx.stdout(f.has('json') ? JSON.stringify(rows) : (rows.length ? rows.map((m) => `${m.message_id} author=${m.author}${m.provenance === 'asserted' ? ' (asserted)' : ''} status=${m.status} priority=${m.priority} text=${m.text}`).join('\n') : '(no messages)'));
      return { exitCode: 0 };
    }
    if (mode === 'ack') {
      const id = value(f, 'message-id'); const status = value(f, 'status') as 'acknowledged' | 'surfaced' | 'delivered_unconfirmed' | 'applied' | undefined;
      if (id === undefined || status === undefined) { ctx.stderr('harness message: ack requires --message-id and --status'); return { exitCode: 2 }; }
      if (!['acknowledged', 'surfaced', 'delivered_unconfirmed', 'applied'].includes(String(status))) { ctx.stderr('harness message: --status must be acknowledged | surfaced | delivered_unconfirmed | applied'); return { exitCode: 2 }; }
      const sender = await senderFrom(f);
      const row = await ackOperatorMessage(clock, { runId, messageId: id, status, ...(sender === undefined ? { asserted: true } : { sender }) });
      ctx.stdout(f.has('json') ? JSON.stringify(row) : `message acked: ${row.message_id} status=${row.status}`); return { exitCode: 0 };
    }
    if (mode !== 'send') { ctx.stderr(`harness message: unknown mode ${mode}`); return { exitCode: 2 }; }
    const target = value(f, 'target'); const text = value(f, 'text'); const author = value(f, 'author');
    const sender = await senderFrom(f);
    if (target === undefined || text === undefined || (sender === undefined && author === undefined)) { ctx.stderr('harness message: missing required flag: --target, --text, and a credential (--identity-file | --as | ZENER_RUN_IDENTITY_FILE) or, until 2026-10-02T00:00Z, --author'); return { exitCode: 2 }; }
    if (sender !== undefined && author !== undefined && author !== sender.principal) ctx.stderr(`harness message: --author ${author} ignored; authenticated as ${sender.principal}`);
    if (sender === undefined) ctx.stderr('harness message: WARNING: no credential - recording author as (asserted); unauthenticated sends are refused from 2026-10-02T00:00Z');
    const row = await sendOperatorMessage(clock, { runId, target, text, ...(sender === undefined ? { author } : { sender }), ...(value(f, 'priority') !== undefined ? { priority: value(f, 'priority') } : {}), ...(value(f, 'pi-session-id') !== undefined ? { piSessionId: value(f, 'pi-session-id') } : {}) });
    ctx.stdout(f.has('json') ? JSON.stringify(row) : `message sent: ${row.message_id}`); return { exitCode: 0 };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.startsWith('sender_') || msg.startsWith('unknown_run:') || msg.startsWith('terminal_run:') || msg.startsWith('unknown_target:') || msg.startsWith('oversize_text:') || msg.startsWith('missing_text:')) { ctx.stderr(`harness message: REFUSED: ${msg}`); return { exitCode: 3 }; }
    if (msg.startsWith('already_applied:') || msg.startsWith('unknown_message:') || msg.startsWith('missing_pi_session_id:') || msg.startsWith('unaddressable_session:')) { ctx.stderr(`harness message: REFUSED: ${msg}`); return { exitCode: 3 }; }
    ctx.stderr(`harness message: ${msg}`); return { exitCode: 1 };
  }
};
