# src/orchestration — decisions and lifecycle

This bucket is separate because the system must decide what runs when and record that decision without embedding child execution or persistence implementation in its state machine.

## Scope
**IS:** DAG planning, admission/control, task lifecycle, recording, watchdog. **NOT:** child execution, storage authority, or transport channels.

## Public API / Contracts
`plan`, task transitions, control queues/capacity, recorder, Store-derived watchdog. Planner ticks are replayable; slots release after verification; malformed protocol is retryable failure.

## Dependencies — both directions
Reverse-import command used: `rg -n --glob "*.ts" --glob "!**/*.test.ts" "from ['\"]([^'\"]+)['\"]" src cli board`. Claims below name real current callers.
It imports evidence, runtime, persistence, application, and transport. `transport/communication/protocol-channel.ts` imports CLI relay/broker sources: a wrong-direction edge surfaced honestly.

## Internal structure
`core/`, `schedule/`, `control/`, `dispatch/`, and `self-watchdog.ts`. `dispatch/` is the execution of the scheduler's decision — one attempt's route/launch/collect/classify/retry/verify plus the dependency-free control-queue transport; see `dispatch/README.md`. `execution/` and `schedule/attempt/` no longer exist — their contents moved into `dispatch/`. `observer/` (see `docs/architecture.md`) is a Store-derived EXTERNAL watcher — same "decisions and lifecycle" scope as `self-watchdog.ts` (it fuses pane/Store evidence and prepares directives), but it never mutates task state and runs as its own leader-elected process rather than inside the orchestrator's loop.

## Usage example
`import { plan } from './src/orchestration/schedule/planning/planner.ts'; const result = plan(nodes)` — `src/orchestration/schedule/planning/planner.ts:105`, used by `src/orchestration/schedule/loop.ts:45`.

## Status / Glossary
Duplicate suppression and live freed-slot refill remain unobserved; `supervise:false` is owner decision. **G8/G9/G15/G15b** layout groups; **DAG** dependency graph; **UNKNOWN** named absence.
