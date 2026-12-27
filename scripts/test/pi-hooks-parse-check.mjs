// Lane 1 verification helper. Imports the EXISTING, UNCHANGED
// protocolMessages() from src/communication/intercom/protocol-channel.ts — this
// file does not modify that module, only calls it.
//
// protocolMessages(dir, taskIds) only returns once every id in `taskIds` has
// emitted a terminal COMPLETE line (see that file's own loop). This Lane 1
// prototype never emits COMPLETE (out of scope — see §6 Lane 4, deferred),
// so we call it with an EMPTY taskIds list: the function's own early-return
// check (`completed.size === taskIds.length`) is then `0 === 0`, true after
// the first pass over the directory, giving one bounded scan of whatever the
// extension already appended. This is calling the real function through its
// real public contract, not a stand-in.
import { protocolMessages } from '#src/communication/intercom/protocol-channel.ts';
import { classifyMessage } from '#src/communication/intercom/intercom.ts';

const [, , dir, taskId] = process.argv;
if (dir === undefined || taskId === undefined) {
  console.error('usage: node parse-check.mjs <dir> <taskId>');
  process.exit(2);
}

const seen = [];
for await (const message of protocolMessages(dir, [])) {
  seen.push(message);
}

console.log(`protocolMessages() yielded ${seen.length} message(s):`);
for (const message of seen) {
  console.log(`  - ${message}`);
}

const sessionBound = seen.filter((m) => m.startsWith('PI_SESSION_BOUND '));
const providerFailure = seen.filter((m) => m.startsWith('PROVIDER_FAILURE '));
const hookAdmission = seen.filter((m) => m.startsWith('HOOK_ADMISSION '));

console.log();
console.log(`PI_SESSION_BOUND lines: ${sessionBound.length}`);
console.log(`PROVIDER_FAILURE lines: ${providerFailure.length}`);
console.log(`HOOK_ADMISSION lines:   ${hookAdmission.length}`);
for (const line of hookAdmission) console.log(`  classifyMessage -> ${JSON.stringify(classifyMessage(line))}`);

if (sessionBound.length > 0) {
  const bound = sessionBound[0];
  const expectedPrefix = `PI_SESSION_BOUND task_id=${taskId} run_id=`;
  console.log(
    bound.startsWith(expectedPrefix)
      ? 'OK: session_start line carries the expected task_id and the grammar classifyMessage() already recognizes.'
      : `WARNING: session_start line does not match expected prefix "${expectedPrefix}"`,
  );
} else {
  console.log('NOTE: no PI_SESSION_BOUND line observed (session_start hook did not fire or did not append).');
}

if (providerFailure.length === 0) {
  console.log('NOTE: no PROVIDER_FAILURE line observed — expected for a trivial prompt with no provider failure; the hook only appends on a failing status (429/401/403/5xx).');
}
