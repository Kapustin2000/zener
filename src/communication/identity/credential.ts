// COMMS C1 credential primitives (CROSS-RUN-COMMS.md section 1.3/1.4).
// The token (32 random bytes, hex in the file) is NEVER stored in the Store, argv or a log:
// only the sha256 verifier, split into 4x16 hex chunks (a raw 64-hex run is redacted by
// the store guard, schema.ts chunkSha256Hex), is recorded.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { env } from '#src/config/env.ts';
import { chunkSha256Hex, isValidSnapshotHashChunks } from '#src/store/guard/schema.ts';
// C1 shim (types-split P1): IdentityPaths moved to ./types.ts; this type-only
// re-export keeps every importer of credential.ts unchanged (SHIM INVENTORY in
// ./types.ts).
export type { IdentityPaths } from './types.ts';
import type { IdentityPaths } from './types.ts';

export const TOKEN_BYTES = 32;
const TOKEN_FILE_RE = /^[0-9a-f]{64}$/;
const SAFE_NAME_RE = /^[A-Za-z0-9._:-]+$/;

export interface MintedCredential { readonly token: Buffer; readonly credentialId: string; readonly verifierChunks: readonly [string, string, string, string]; }

export function verifierChunksOf(token: Buffer): readonly [string, string, string, string] {
  const chunks = chunkSha256Hex(createHash('sha256').update(token).digest('hex'));
  if (chunks === null) throw new Error('verifier_unchunkable');
  return chunks as readonly [string, string, string, string];
}

export function mintCredential(): MintedCredential {
  const token = randomBytes(TOKEN_BYTES);
  return { token, credentialId: randomUUID(), verifierChunks: verifierChunksOf(token) };
}

/** sha256 digest bytes encoded by a stored verifier, or null when the chunks are malformed. */
export function verifierDigest(chunks: unknown): Buffer | null {
  return isValidSnapshotHashChunks(chunks) ? Buffer.from((chunks as readonly string[]).join(''), 'hex') : null;
}

export function digestOf(token: Buffer): Buffer { return createHash('sha256').update(token).digest(); }

// process.env.HOME first: os.homedir() reads the OS-level env, which a test's (copied) process.env cannot redirect.
function base(opts: IdentityPaths): string { return path.join(opts.homeDir ?? (env.comms.home ?? os.homedir()), '.zener'); }
function safe(name: string, what: string): string {
  if (!SAFE_NAME_RE.test(name) || name === '.' || name === '..') throw new Error(`invalid_${what}: ${what} must match ${SAFE_NAME_RE}`);
  return name;
}
export function runCredentialPath(runId: string, opts: IdentityPaths = {}): string {
  return path.join(base(opts), 'run', 'credentials', `${safe(runId, 'run_id')}.id`);
}
export function principalCredentialPath(principal: string, opts: IdentityPaths = {}): string {
  return path.join(base(opts), 'principals', `${safe(principal, 'principal')}.id`);
}

/** Write the token: directory 0700, file 0600 (exclusive create; never overwrites). */
export function writeCredentialFile(file: string, token: Buffer): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  fs.writeFileSync(file, `${token.toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
  fs.chmodSync(file, 0o600); // umask-proof
}

export type ReadCredential = { readonly ok: true; readonly token: Buffer } | { readonly ok: false; readonly reason: string };

/** CF1: missing / unreadable / not-0600 / not a regular file / malformed => refusal reason (never throws, never echoes bytes). */
export function readCredentialFile(file: string): ReadCredential {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return { ok: false, reason: 'identity file is not a regular file' };
    if ((st.mode & 0o077) !== 0) return { ok: false, reason: 'identity file must be mode 0600' };
    const text = fs.readFileSync(file, 'utf8').trim();
    if (!TOKEN_FILE_RE.test(text)) return { ok: false, reason: 'identity file is malformed' };
    return { ok: true, token: Buffer.from(text, 'hex') };
  } catch (error) {
    return { ok: false, reason: `identity file unreadable (${(error as NodeJS.ErrnoException).code ?? 'error'})` };
  }
}
