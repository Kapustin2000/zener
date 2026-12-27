# Sender provenance (COMMS C1)

Spec: `docs/architecture.md` section 1. The sender principal of a mailbox send/ack is DERIVED from a verified credential (`resolveSender`), never taken from the caller.

- Run credential: minted at orchestrator admission (inside the admission lock). Token = 32 random bytes in `~/.zener/run/credentials/<run_id>.id` (dir 0700, file 0600). Store holds only `sha256(token)` as 4x16 hex chunks (`run_credential_issued`). The launched pane gets the PATH as `ZENER_RUN_IDENTITY_FILE`, never the token. Records admitted-by session and the run's own session (named absence `unknown_at_admission`) - owner Q7.
- Owner / operator: `harness comms principal enroll`. **The first owner enrolment is trust-on-first-use** (interactive TTY only, `trust: first_use` in the event) - owner Q6. Operators need a verified owner credential.
- Asserted fallback (phase A): a send with only `--author` is recorded `sender.provenance: asserted` + `integrity_condition unauthenticated_sender`, and read back as `author=<x> (asserted)`. From `2026-10-02T00:00Z` (`cutoff.ts`, injectable clock) it is REFUSED `sender_unauthenticated` (exit 3) - owner Q3.
- Credential precedence: `--identity-file`, then `--as <principal>`, then `ZENER_RUN_IDENTITY_FILE`. A presented-but-invalid credential is a refusal, never a downgrade.
- Admission is fail-soft: if the credential cannot be issued, an `integrity_condition run_credential_unavailable` is recorded and the run launches without an identity file.

## Honest limit (owner Q1: same-user OK for v1)

All agents run as one OS user. A malicious process of that user can read another run's 0600 file, so this stops *asserted/mistaken* identity, not a hostile same-user process. OS-level isolation (per-run users, keychain, pane-attested brokering) is a FUTURE HARDENING TASK - to be filed by the orchestrator. `sender.pane_match` (HERDR_PANE_ID vs `pane_assigned`) is recorded only and never refuses (the env var is spoofable).

Not done here (outside owned paths): `orchestrator-end` deleting the credential file / recording `credential_revoked` (CF8); a run_end already invalidates the credential (`sender_run_terminal`).
