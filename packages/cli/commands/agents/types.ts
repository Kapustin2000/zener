// Shim inventory: registry-query.ts re-exports AgentStatus and AgentRecord
// for importers outside this module.

export interface AgentStatus {
  state: string;
  from_event_id: string;
}

export interface AgentRecord {
  run_id: string;
  session_id: string;
  task_id: string | null;
  provider: string | null;
  model: string | null;
  thinking: string | null;
  status: AgentStatus | null;
  status_as_of: string | null;
  last_event_at: string;
}
