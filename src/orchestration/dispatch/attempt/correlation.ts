import type { TaskRecord, CorrelationInput } from '#src/orchestration/core/types.ts';

export function childCorrelation(record: TaskRecord): CorrelationInput {
  return {
    run_id: record.run_id,
    child_session_id: record.session_id,
    task_id: record.task_id,
  };
}
