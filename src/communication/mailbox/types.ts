// C1 shim inventory: operator-mailbox.ts re-exports these declarations for existing importers.
export type MessageStatus = 'pending' | 'acknowledged' | 'surfaced' | 'delivered_unconfirmed' | 'applied';
export type MessagePriority = 'normal' | 'high';
export interface OperatorMessage { message_id: string; run_id: string; target: string; target_orchestrator: string; pi_session_id?: string; text: string; priority: string; created_at: string; status: MessageStatus; event_id: string; author: string;
  /** COMMS C1: 'authenticated' only for a verified-credential sender block; every historical or caller-named author reads 'asserted'. */
  provenance: 'authenticated' | 'asserted'; credential_id?: string; }
export interface DeliveryReceipt { delivered?: boolean; received?: boolean; injected?: boolean; source_event_id?: string | null; receipt_id?: string; }
export interface IntercomDeliveryChannel { send(input: { run_id: string; session_id: string; text: string; message_id: string }): Promise<DeliveryReceipt | null | undefined>; }
