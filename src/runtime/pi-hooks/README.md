# pi-hooks

`harness-report.ts` is a `pi` extension: a harness-launched leaf child loads
it with `pi -e src/runtime/pi-hooks/harness-report.ts` (see the file's own
header and `docs/architecture.md`). It runs
**inside pi's own process**, not inside this repo's harness process, so it
must stay dependency-free of the rest of this codebase: a change anywhere
else in `src/` must never be able to break what loads into a running leaf.

## Isolation rule: zero imports from `src/`

Everything under this directory (`src/runtime/pi-hooks/`) may import only:

- Node built-ins (`node:fs`, `node:path`, ...)
- files inside this same directory, by relative import (`./types.ts`)

It may **not** import anything through the `#src/...`, `#cli/...`, or
`#tests/...` aliases, and it may not reach outside this directory with a
relative import (`../...`).

**No exceptions.** `harness-report.ts` reads `ZENER_HOOK_TASK_ID`,
`ZENER_HOOK_RUN_ID` and `ZENER_HOOK_PROTOCOL_OUTPUT_PATH` directly off
`process.env`. It must not import `#src/config/env.ts`: this file executes
inside the leaf's pi process, and env.ts would load the harness host's `.env`
into that foreign process. Launch injects the `ZENER_HOOK_*` values
explicitly, so dotenv is never needed here. `src/config/env-boundary.test.ts`
scopes this directory out as a documented boundary exception; `env.ts`'s
`hook` accessor stays the harness-side reader of the same variables.

## Shared contract with `src/communication/intercom`

This extension and `src/communication/intercom` are the two ends of ONE wire
contract, read by two different readers:

- **This module (writer)** appends NDJSON-wrapped protocol lines
  (`PI_SESSION_BOUND`, `HOOK_ADMISSION`, `PROVIDER_FAILURE`, `HOOK_PROGRESS`,
  `HOOK_TERMINAL`) to the per-task protocol file named by
  `ZENER_HOOK_PROTOCOL_OUTPUT_PATH`.
- **`src/communication/intercom/intercom.ts` (reader)** parses those same
  line grammars via `classifyMessage()`, and
  `src/communication/intercom/protocol-channel.ts`'s `protocolMessages()` /
  `protocolIntercom()` read the file back.

Neither side imports the other. The contract is the line grammar documented
in this module's `harness-report.ts` header comment; keep that comment and
`intercom.ts`'s parsing in sync by hand when either changes.

## Dev-only checks

`parse-check.mjs` and `verify.sh` are **not** part of this module and are
**not** loaded by `pi` at runtime — they are developer verification tooling
and live in `scripts/test/` (`scripts/test/pi-hooks-parse-check.mjs`,
`scripts/test/pi-hooks-verify.sh`). They import from `src/` freely (that's
fine — they run as harness dev tooling, not inside pi's process).
