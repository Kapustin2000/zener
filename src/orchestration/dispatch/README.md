# `src/orchestration/dispatch` — executing one attempt

Carries out the scheduler's decision for a single child attempt. Deciding *what* to run lives in
`src/orchestration/schedule/` and `src/orchestration/control/admission/`.

## Layout

- `attempt/` — the live child-attempt path: `launch.ts` (compose spawn-v2 artifacts from the task's
  agent file, open the Herdr tab, launch pi), `attempt-supervisor.ts` (the single failure funnel),
  `protocol-routing.ts` (route ADMISSION / progress / completion / pi-hook lines), `completion.ts`,
  `correlation.ts`.
- `routing/` — provider/model policy (`policy.ts`: explicit provider and model, the leaf allowlist,
  `FALLBACK_TABLE`), provider limits and cooldowns (`provider-limit.ts`), model-switch governance.
- `runner/` — `verify-default.ts`: the default verifier for a task's declared check command
  (`makeDefaultVerifier`, used by `schedule/loop.ts`).
- `token-bank/` — provider probe-then-record availability (`probe-record.ts`,
  `probe-record-events.ts`), the no-credit failure classifier (`probe-failure-signal.ts`), and the
  explicit dispatch contract check (`dispatch-contract.ts`).

## Rules

- Provider and model are always explicit; nothing is inherited from the parent.
- Retryable outcomes: marker mismatch, provider rate limit, provider error. Auth and timeout are not
  retryable.
