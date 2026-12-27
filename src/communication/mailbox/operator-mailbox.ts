import { randomUUID } from 'node:crypto';
import { openSessionWriter, type SessionWriter } from '#src/store/session-writer.ts';
import type { StoredEvent, Delivery } from '#src/store/guard/types.ts';
import { redactText } from '#src/store/guard/redaction.ts';
import { MAX_DECISION_STRING_BYTES, MAX_OPERATOR_MESSAGE_BYTES } from '#src/store/guard/schema.ts';
import type { EventReader } from '#src/store/event-store/types.ts';
import { selectStoreReader } from '#src/gateway/reads/store-reader.ts';
import { rethrowStoreUnavailable } from '#src/gateway/reads/postgres-reader.ts';
import { assertedSenderRefused } from '../identity/cutoff.ts';
import type { ResolvedSender } from '../identity/sender.ts';
export type { MessageStatus, MessagePriority, OperatorMessage, DeliveryReceipt, IntercomDeliveryChannel } from './types.ts';
import type { MessageStatus, OperatorMessage, DeliveryReceipt, IntercomDeliveryChannel } from './types.ts';
export interface MailboxDeps { /** Store reader (N7 G8). Default: the one ZENER_STORE_AUTHORITY selects. */ reader?: EventReader; now?: () => Date; agentId?: string; hostId?: string; intercom?: IntercomDeliveryChannel; }
export interface PumpInput { runId: string; piSessionId: string; channel: IntercomDeliveryChannel; }
export interface PumpResult { processed: number; acknowledged: number; pending: number; }
/**
 * A session is addressable for a run when the STORE can show the link, or when
 * the OPERATOR declared it on the message being delivered.
 *
 * The child rule alone cannot reach an ORCHESTRATOR. Measured on the live
 * store: the orchestrator's own shard carries no correlation ids at all (24
 * events, parent and child both null) and its `session_id` is the RUN id, not
 * the Pi session id. The Pi session appears only as `parent_session_id` inside
 * CHILD shards, which this run's committed events never see. So delivery to the
 * orchestrator - the primary use case - was structurally impossible.
 *
 * The second clause is deliberately narrow and is NOT an inference: the
 * operator names the target session explicitly on `message --target pi
 * --pi-session-id`, and that declaration is already persisted on the
 * `operator_message` itself. This refusal exists to stop the harness GUESSING a
 * target, not to overrule an explicit, recorded operator instruction.
 *
 * LIMITATION, recorded rather than hidden: an operator-declared binding is an
 * ASSERTION, not Store-derived proof that the session belongs to the run. The
 * durable fix is to record the Pi session at orchestrator admission; until then
 * a delivery authorised by this clause is only as trustworthy as the operator
 * who addressed it.
 */
async function assertSessionAddressable(deps: MailboxDeps, runId: string, sessionId: string): Promise<void> {
  const events = await readEvents(deps);
  const linkedByStore = events.some((event) =>
    event.correlation.run_id === runId && event.correlation.child_session_id === sessionId);
  if (linkedByStore) return;
  const declaredByOperator = events.some((event) =>
    event.event_type === 'operator_message' &&
    (event.payload as Record<string, unknown>)['run_id'] === runId &&
    (event.payload as Record<string, unknown>)['pi_session_id'] === sessionId);
  if (declaredByOperator) return;
  throw new MailboxError('unaddressable_session', `session ${sessionId} is not addressable for run ${runId}`);
}
export async function pumpOperatorMailbox(deps: MailboxDeps, input: PumpInput): Promise<PumpResult> {
  const runId = bounded(input.runId, 'run_id', MAX_DECISION_STRING_BYTES);
  const sessionId = bounded(input.piSessionId, 'pi_session_id', MAX_DECISION_STRING_BYTES);
  await assertRunOpen(deps, runId);
  await assertSessionAddressable(deps, runId, sessionId);
  let processed = 0; let acknowledged = 0;
  for (const message of (await readPendingMessages(deps, runId)).filter((item) => item.target === 'pi' && item.pi_session_id === sessionId)) {
    processed += 1;
    try {
      const receipt = await input.channel.send({ run_id: runId, session_id: sessionId, text: message.text, message_id: message.message_id });
      const observed = receipt?.received === true || receipt?.injected === true;
      const sourceId = receipt?.source_event_id ?? null;
      const delivery = { capability: observed ? 'socket_delivered' as const : 'unknown' as const, exactly_once: false as const, source_event_id: sourceId };
      await ackOperatorMessage(deps, { runId, messageId: message.message_id, status: observed ? 'applied' : 'delivered_unconfirmed', delivery }); acknowledged += 1;
    } catch (error) {
      if (error instanceof MailboxError) throw error;
      // An unavailable channel means the message remains pending and unacked.
    }
  }
  return { processed, acknowledged, pending: (await readPendingMessages(deps, runId)).filter((item) => item.target === 'pi' && item.pi_session_id === sessionId).length };
}
export class MailboxError extends Error { readonly code: string; constructor(code: string, message: string) { super(`${code}: ${redactText(message)}`); this.name = 'MailboxError'; this.code = code; } }
const SESSION = 'operator-mailbox';
const queued: Delivery = { capability: 'queued', exactly_once: false, source_event_id: null };
function bounded(value: string | undefined, name: string, max: number): string {
  if (value === undefined || value.length === 0) throw new MailboxError(`missing_${name}`, `${name} is required`);
  if (Buffer.byteLength(value, 'utf8') > max) throw new MailboxError(`oversize_${name}`, `${name} exceeds max ${max}`);
  if (/\r|\n/.test(value)) throw new MailboxError(`invalid_${name}`, `${name} must be one line`);
  return value;
}
// N7 G8: every session's committed prefix, through the store-authority-selected
// EventReader instead of a scan of sessions/<id>.jsonl. DISCLOSED DELTA vs the former
// raw line scan (the same class as maintenance.ts and loop.ts): a blank or unparseable
// complete line now ENDS that session's read instead of being skipped, and a final
// line without its newline is uncommitted and no longer served. Healthy shards read
// identically.
async function readEvents(deps: MailboxDeps): Promise<StoredEvent[]> {
  const reader = deps.reader ?? await selectStoreReader();
  const out: StoredEvent[] = [];
  for (const sessionId of await reader.listSessions()) {
    let events: StoredEvent[];
    try { events = (await reader.readCommitted(sessionId)).events; } catch (error) { rethrowStoreUnavailable(error); continue; /* unreadable session: skip */ }
    for (const e of events) out.push(e);
  }
  return out;
}
function payload(e: StoredEvent): Record<string, unknown> { return e.payload as Record<string, unknown>; }
/** Named absence: no `sender` block (all historical bytes) => asserted. An authenticated block must name the event's own agent_id. */
function provenanceOf(e: StoredEvent): { provenance: 'authenticated' | 'asserted'; credential_id?: string } {
  const sender = payload(e).sender as Record<string, unknown> | undefined;
  if (sender !== undefined && sender.provenance === 'authenticated' && typeof sender.credential_id === 'string' && sender.principal === e.agent_id) return { provenance: 'authenticated', credential_id: sender.credential_id };
  return { provenance: 'asserted' };
}
function senderBlock(sender: ResolvedSender): Record<string, string | boolean> {
  return { principal: sender.principal, credential_id: sender.credential_id, provenance: 'authenticated', pane_match: sender.pane_match };
}
async function fold(deps: MailboxDeps, runId?: string): Promise<Map<string, OperatorMessage>> {
  const map = new Map<string, OperatorMessage>();
  for (const e of await readEvents(deps)) { const p = payload(e);
    if (e.event_type === 'operator_message' && (runId === undefined || p.run_id === runId)) map.set(String(p.message_id), { message_id: String(p.message_id), run_id: String(p.run_id), target: String(p.target ?? p.target_orchestrator), target_orchestrator: String(p.target_orchestrator ?? p.target), ...(p.pi_session_id === undefined ? {} : { pi_session_id: String(p.pi_session_id) }), text: String(p.text), priority: String(p.priority), created_at: String(p.created_at), status: 'pending', event_id: e.event_id, author: String(e.agent_id ?? 'unknown'), ...provenanceOf(e) });
    else if (e.event_type === 'message_ack') { const m = map.get(String(p.message_id)); if (m && (runId === undefined || m.run_id === runId)) m.status = p.status as MessageStatus; }
  }
  return map;
}
async function open(deps: MailboxDeps): Promise<SessionWriter> { return await openSessionWriter(SESSION); }
async function assertRunOpen(deps: MailboxDeps, runId: string): Promise<void> { const events = (await readEvents(deps)).filter((e) => e.run_id === runId || payload(e).run_id === runId); if (!events.length) throw new MailboxError('unknown_run', `unknown run ${runId}`); if (events.some((e) => e.event_type === 'run_end')) throw new MailboxError('terminal_run', `run ${runId} is already terminal`); }
export async function sendOperatorMessage(deps: MailboxDeps, input: { runId: string; target: string; text: string; author?: string; sender?: ResolvedSender; priority?: string; piSessionId?: string }): Promise<OperatorMessage> {
  const runId = bounded(input.runId, 'run_id', MAX_DECISION_STRING_BYTES); await assertRunOpen(deps, runId); const target = bounded(input.target, 'target', MAX_DECISION_STRING_BYTES);
  if (target !== 'orchestrator' && target !== 'pi') throw new MailboxError('unknown_target', `unknown target ${target}`);
  const piSessionId = target === 'pi' ? bounded(input.piSessionId, 'pi_session_id', MAX_DECISION_STRING_BYTES) : undefined;
  const text = bounded(input.text, 'text', MAX_OPERATOR_MESSAGE_BYTES); const priority = bounded(input.priority ?? 'normal', 'priority', MAX_DECISION_STRING_BYTES); const now = (deps.now ?? (() => new Date()))(); const created = now.toISOString(); const message_id = randomUUID();
  // P1: a verified sender WINS over any caller-named author. Without one the send is ASSERTED (phase A) until the Q3 cutoff, then refused.
  let author: string; let sender: Record<string, string | boolean>; let provenance: 'authenticated' | 'asserted'; let credentialId: string | undefined;
  if (input.sender !== undefined) { author = input.sender.principal; sender = senderBlock(input.sender); provenance = 'authenticated'; credentialId = input.sender.credential_id; }
  else {
    if (assertedSenderRefused(now)) throw new MailboxError('sender_unauthenticated', 'unauthenticated (--author only) sends are refused from 2026-10-02T00:00Z; present a run or principal credential');
    author = bounded(input.author ?? 'unknown-author', 'author', MAX_DECISION_STRING_BYTES); sender = { principal: author, provenance: 'asserted' }; provenance = 'asserted';
  }
  const shard = await open(deps);
  try {
    const e = await shard.append({ event_type: 'operator_message', agent_id: author, host_id: deps.hostId ?? 'localhost', run_id: runId, payload: { message_id, run_id: runId, target, target_orchestrator: target, ...(piSessionId === undefined ? {} : { pi_session_id: piSessionId }), text, priority, created_at: created, status: 'pending', sender }, delivery: queued });
    if (provenance === 'asserted') await shard.append({ event_type: 'integrity_condition', agent_id: author, host_id: deps.hostId ?? 'localhost', run_id: runId, payload: { condition: 'unauthenticated_sender', classification: 'UNKNOWN', detail: `operator_message ${message_id} author ${author} is caller-asserted (no verified credential)` }, delivery: queued });
    return { message_id, run_id: runId, target, target_orchestrator: target, ...(piSessionId === undefined ? {} : { pi_session_id: piSessionId }), text: String((e.payload as any).text), priority, created_at: created, status: 'pending' as const, event_id: e.event_id, author, provenance, ...(credentialId === undefined ? {} : { credential_id: credentialId }) };
  } finally { await shard.close(); }
}
export async function listOperatorMessages(deps: MailboxDeps, runId: string): Promise<OperatorMessage[]> { return [...(await fold(deps, runId)).values()].sort((a, b) => a.created_at.localeCompare(b.created_at)); }
export async function readPendingMessages(deps: MailboxDeps, runId: string): Promise<OperatorMessage[]> { return (await listOperatorMessages(deps, runId)).filter((m) => m.status === 'pending'); }
/**
 * `sender` (verified) records the principal; `asserted` (phase A, CLI only) records a caller-claimed 'orchestrator' as ASSERTED until the Q3 cutoff, then refuses.
 * Neither => in-process harness code (e.g. pumpOperatorMailbox): legacy `deps.agentId ?? 'orchestrator'`, no sender block.
 */
export async function ackOperatorMessage(deps: MailboxDeps, input: { runId: string; messageId: string; status: Exclude<MessageStatus, 'pending'>; delivery?: Delivery; sender?: ResolvedSender; asserted?: boolean }): Promise<OperatorMessage> {
  const runId = bounded(input.runId, 'run_id', MAX_DECISION_STRING_BYTES); const id = bounded(input.messageId, 'message_id', MAX_DECISION_STRING_BYTES); const current = (await fold(deps, runId)).get(id); if (!current) throw new MailboxError('unknown_message', `unknown message ${id}`); if (current.status === 'applied') throw new MailboxError('already_applied', `message ${id} already applied`);
  let agent = deps.agentId ?? 'orchestrator'; let sender: Record<string, string | boolean> | undefined;
  if (input.sender !== undefined) { agent = input.sender.principal; sender = senderBlock(input.sender); }
  else if (input.asserted === true) {
    if (assertedSenderRefused((deps.now ?? (() => new Date()))())) throw new MailboxError('sender_unauthenticated', 'unauthenticated acks are refused from 2026-10-02T00:00Z; present a run or principal credential');
    sender = { principal: agent, provenance: 'asserted' };
  }
  const shard = await open(deps);
  try {
    await shard.append({ event_type: 'message_ack', agent_id: agent, host_id: deps.hostId ?? 'localhost', run_id: runId, payload: { message_id: id, run_id: runId, status: input.status, ...(sender === undefined ? {} : { sender }) }, delivery: input.delivery ?? queued });
    if (input.sender === undefined && input.asserted === true) await shard.append({ event_type: 'integrity_condition', agent_id: agent, host_id: deps.hostId ?? 'localhost', run_id: runId, payload: { condition: 'unauthenticated_sender', classification: 'UNKNOWN', detail: `message_ack for ${id} by ${agent} is caller-asserted (no verified credential)` }, delivery: queued });
    return { ...current, status: input.status };
  } finally { await shard.close(); }
}
