# executions

`projector.ts` materializes `public.agent_executions` (one row per `run_id`) from the
`child_*` lifecycle events and `pane_lifecycle` in `event_stream`. `observe executions` reads it
after a synchronous catch-up.

## Reusable pattern: one poison event must not wedge a projector

Use this for every new projector:

1. Each event's write runs inside its own `SAVEPOINT` in the batch transaction. On error:
   `ROLLBACK TO SAVEPOINT`; on success: `RELEASE SAVEPOINT`.
2. The failing event is still ledger-marked in `projector_applied_events`. It is seen, never
   retried, and never blocks the events after it.
3. The failure is returned by name (`ExecutionsProjectorResult.failed`: event id, type, SQLSTATE,
   message). It is never silently skipped.
4. Honest skips (an event with no usable `payload.record`) are counted separately from failures.

## Mapping rules

- `role` is always `leaf`: only leaf launches write `child_*` events.
- `child_killed` projects `state = 'killed'`: terminal, reclaim forfeited (design decision
  2026-09-25). Every other state is `record.state` verbatim.
- `taskId` / `agentId` are set only when a real `tasks` / `agents` row exists; otherwise NULL.
- `pane_lifecycle` updates the pane/tab columns only.
