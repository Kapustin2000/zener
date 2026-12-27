#!/usr/bin/env bash
# Manual verification of the pi-hooks extension.
#
# Runs `pi -e <prototype>` against ONE trivial prompt with a cheap model
# (openai-codex/gpt-5.6-luna, thinking low), with explicit env identity and a
# temp output file. Then imports the EXISTING, UNCHANGED protocolMessages()
# (src/communication/intercom/protocol-channel.ts) via a tiny node script to prove
# the extension's appended lines parse through it.
#
# Zero harness wiring: pi is invoked directly, not through src/ launch code.
# stdin is closed for pi: with a non-tty open stdin, --print waits on it.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PROTOTYPE="$REPO_ROOT/src/runtime/pi-hooks/harness-report.ts"

WORKDIR="$(mktemp -d /tmp/pi-hooks-lane1.XXXXXX)"
TASK_ID="LANE1-VERIFY"
RUN_ID="verify-run-$(date +%s)"
PROTOCOL_FILE="$WORKDIR/${TASK_ID}.ndjson"

# Mirror launch.ts:146 — the real harness pre-creates the per-task file with
# an exclusive create before the child starts. Lane 1 has no launch.ts
# involvement, so this script does the equivalent by hand.
: > "$PROTOCOL_FILE"

echo "== Lane 1 verification =="
echo "workdir:       $WORKDIR"
echo "task_id:       $TASK_ID"
echo "run_id:        $RUN_ID"
echo "protocol file: $PROTOCOL_FILE"
echo

echo "== Running pi -e $PROTOTYPE (print mode, openai-codex/gpt-5.6-luna, thinking low) =="
ZENER_HOOK_TASK_ID="$TASK_ID" \
ZENER_HOOK_RUN_ID="$RUN_ID" \
ZENER_HOOK_PROTOCOL_OUTPUT_PATH="$PROTOCOL_FILE" \
pi -e "$PROTOTYPE" \
   --provider openai-codex --model gpt-5.6-luna --thinking low \
   --no-session \
   --print "Reply with exactly the word: ok" \
  </dev/null 2>&1 | tee "$WORKDIR/pi-stdout.log"

echo
echo "== Raw appended file ($PROTOCOL_FILE) =="
cat "$PROTOCOL_FILE" || true

echo
echo "== Parsing through the EXISTING, UNCHANGED protocolMessages() =="
node "$REPO_ROOT/scripts/test/pi-hooks-parse-check.mjs" "$WORKDIR" "$TASK_ID"
