import fs from 'node:fs';
import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { openSessionWriter } from '../../../../src/store/session-writer.ts';
import { mintCredential, principalCredentialPath, writeCredentialFile } from '../../../../src/communication/identity/credential.ts';
import { ownerEnrolled, resolveSender } from '../../../../src/communication/identity/sender.ts';

export const VALUES = ['principal', 'identity-file'] as const;
const PRINCIPAL_SESSION = 'principals';
const OPERATOR_RE = /^operator:[A-Za-z0-9._-]+$/;

function value(f: Map<string, string | true>, n: string): string | undefined { const v = f.get(n); return typeof v === 'string' ? v : undefined; }

/**
 * `harness comms principal enroll --principal owner|operator:<name>` (CROSS-RUN-COMMS.md 1.4).
 *
 * TRUST-ON-FIRST-USE, recorded not hidden (owner Q6): the FIRST owner enrolment is accepted on the strength of an
 * interactive TTY alone - there is no earlier credential to check it against. The `principal_enrolled` event says
 * `trust: first_use`. Every later enrolment (operator:<name>) needs a verified owner credential (`trust: owner_credential`).
 * The token is written to ~/.zener/principals/<principal>.id (0600, dir 0700) and is never printed or stored.
 */
export const principal: Command = async (ctx) => {
  const p = parseFlags(ctx.argv, { value: VALUES, boolean: ['json'] });
  if ('error' in p) { ctx.stderr(`harness principal: ${p.error}`); return { exitCode: 2 }; }
  const f = p.parsed.flags; const mode = p.parsed.positionals[0];
  if (mode !== 'enroll') { ctx.stderr('harness principal: usage: principal enroll --principal owner|operator:<name> [--identity-file <owner credential file>]'); return { exitCode: 2 }; }
  const name = value(f, 'principal');
  if (name === undefined || (name !== 'owner' && !OPERATOR_RE.test(name))) { ctx.stderr('harness principal: --principal must be owner | operator:<name>'); return { exitCode: 2 }; }
  const refuse = (code: string, detail: string) => { ctx.stderr(`harness principal: REFUSED: ${code}: ${detail}`); return { exitCode: 3 }; };
  let file = '';
  let wroteFile = false;
  try {
    let enrolledBy: string; let trust: 'first_use' | 'owner_credential';
    if (name === 'owner') {
      const tty = process.stdin.isTTY === true;
      if (!tty) return refuse('interactive_required', 'owner enrolment requires an interactive TTY');
      enrolledBy = 'owner'; trust = 'first_use';
    } else {
      try { const owner = await resolveSender({}, { as: 'owner', ...(value(f, 'identity-file') === undefined ? {} : { identityFile: value(f, 'identity-file')! }) }); if (owner.principal !== 'owner') return refuse('owner_required', 'operator enrolment requires a verified owner credential'); }
      catch (e) { return refuse('owner_required', `operator enrolment requires a verified owner credential (${e instanceof Error ? e.message : String(e)})`); }
      enrolledBy = 'owner'; trust = 'owner_credential';
    }
    file = principalCredentialPath(name);
    // The per-session lease serializes concurrent enrolments: check-then-append happens while it is held.
    const writer = await openSessionWriter(PRINCIPAL_SESSION);
    try {
      if (name === 'owner' && await ownerEnrolled({})) return refuse('owner_already_enrolled', 'an owner is already enrolled; rotation needs the current credential or an owner credential_revoked');
      if (fs.existsSync(file)) return refuse('principal_file_exists', `${file} already exists; revoke it first`);
      const minted = mintCredential();
      writeCredentialFile(file, minted.token); wroteFile = true;
      await writer.append({ event_type: 'principal_enrolled', agent_id: 'harness-control-plane', host_id: 'localhost',
        payload: { principal: name, credential_id: minted.credentialId, verifier_sha256_chunks: [...minted.verifierChunks], enrolled_by: enrolledBy, trust },
        delivery: { capability: 'queued', exactly_once: false, source_event_id: null } });
      wroteFile = false;
      ctx.stdout(f.has('json') ? JSON.stringify({ principal: name, credential_id: minted.credentialId, identity_file: file, trust }) : `principal enrolled: ${name} credential_id=${minted.credentialId} identity-file=${file} trust=${trust}`);
      return { exitCode: 0 };
    } finally {
      await writer.close();
      if (wroteFile) fs.rmSync(file, { force: true }); // an event that did not commit must not leave a usable-looking token file
    }
  } catch (e) {
    ctx.stderr(`harness principal: ${e instanceof Error ? e.message : String(e)}`); return { exitCode: 1 };
  }
};
