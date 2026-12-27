# `src/communication` — message transport, protocol, and delivery seams

Communication is separate because protocol parsing, transport adaptation, durable mailbox/report delivery, and operator paging are communication concerns; scheduling and runtime mechanics remain in their own buckets.

## Scope

**IS:** broker and relay adapters; pane/protocol intercom parsing and observation; intercom persistence and redaction; operator mailbox; leaf reports; session-binding records.

**IS NOT:** scheduling policy, task admission or execution, Herdr process/pane lifecycle, the Store/event schema or SQL adapters, or the CLI command implementations that compose these seams. Communication uses those lower-level contracts but does not own them.

## Public API / Contracts

- `intercom/intercom.ts` parses `ADMISSION`, progress, completion, and `PI_SESSION_BOUND` messages, plus the pi-hook `HOOK_ADMISSION`, `PROVIDER_FAILURE`, `HOOK_PROGRESS`, and `HOOK_TERMINAL` lines the harness-report extension (`src/runtime/pi-hooks/`) writes into the per-task protocol file, verifies pinned admission fields, classifies malformed text as task failure, and detects contact loss only from an alive pane plus silence. Hook progress and terminal lines are additive integrity evidence: neither creates a lifecycle completion or failure. Terminal authority remains `routeProtocolEof`, leaf-report, and the existing `complete --evidence` path. `intercom/pane-output-source.ts` and `intercom/protocol-channel.ts` adapt pane/file observations into `IntercomSource` messages; `recording-intercom-source.ts` persists observed messages before handing them to a consumer.
- `broker/broker-source.ts` adapts an `AsyncIterable<string>` to `IntercomSource`; `broker/relay-source.ts` yields complete newline-delimited messages; `broker/broker-wire.ts` implements the bounded length-prefixed JSON socket client; `broker-sender.ts` exposes `BrokerClient`/`BrokerSendResult` and the optional broker sender.
- `mailbox/operator-mailbox.ts` exposes `sendOperatorMessage`, `listOperatorMessages`, `readPendingMessages`, `ackOperatorMessage`, and `pumpOperatorMailbox`, with `MailboxError`, message status/priority types, and delivery-channel contracts. Operator message text is one line and bounded to 4096 UTF-8 bytes; decision and peer-message summary limits remain separate.
- `delivery/leaf-report.ts` provides write-before-deliver leaf reports, delivery acknowledgements, polling, listing, and consumption. `delivery/session-binding.ts` parses and records or records absence of Pi session bindings.
- Top-level `persistence.ts` records parsed intercom traffic as existing lifecycle event kinds; `freetext-redaction.ts` redacts credentials from free text. (`event-emitter.ts` removed 2026-09-25 — dead code;.)

## Dependencies — both directions

Communication imports the application/orchestration ports and types (`IntercomSource`, `IntercomMessage`, `RuntimeGateway`, `Recorder`), persistence/session-writer and event-reader APIs, evidence schemas/redaction/correlation types, runtime Herdr gateway, configuration, and Node filesystem/network/process APIs. It does not own those Store, evidence, runtime, orchestration, or adapter implementations.

Reverse-import search used: `rg -n --glob '*.ts' --glob '!**/*.test.ts' "from ['\"]...communication/" src cli later`.

Real callers include `cli/commands/run.ts`, `cli/commands/wave.ts`, `cli/commands/verify.ts`, `cli/commands/message.ts`, `cli/commands/leaf-report.ts`, and the CLI broker/relay re-exports. Within the harness, callers include `src/gateway/composition/local-harness.ts`, `leaf-report-delivery-gateway.ts`, and `runtime.ts`; scheduler loop, admission, attempt completion/supervision, and protocol routing modules; and `src/orchestration/control/lifecycle`. Tests and `src/store/store-composition.test.ts` also import these contracts.

The principal lower-level dependencies are explicit in source: mailbox and leaf reports use `openSessionWriter`/event readers; intercom persistence uses `Recorder` and evidence validation/redaction; pane observation uses `RuntimeGateway`/`HerdrRuntimeGateway`.

## Internal structure

- `broker/` contains injected-channel, relay, socket-wire, and broker-sender adapters.
- `mailbox/` contains the Store-backed operator mailbox.
- `intercom/` contains protocol parsing/classification, pane observation, protocol-file multiplexing, delivery over Pi intercom, and recording decorators.
- `delivery/` contains durable leaf reports, Pi session-binding evidence, operator paging, and outage/recovery policy.
- Top-level `persistence.ts` is the observed intercom-to-Recorder bridge; `freetext-redaction.ts` is the free-text redactor. There is no communication barrel/index file; callers import the relevant module directly.

## Status / Glossary

Store-backed operator mailbox remains the runtime authority. Leaf reports (and leaf lifecycle reports) are broker-independent and durable before delivery. Delivery and contact-loss outcomes are named observations; this bucket does not infer delivery from local consumption or from silence.
