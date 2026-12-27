// Module-local type surface for src/communication/identity/ (C1 placement
// rule, types-split P1, TASK harness-t-types-split-communication-identity):
// every exported type/interface in src/communication/identity/** that is
// imported by ANOTHER file is declared HERE; this file carries types only
// (no runtime declarations — zero runtime change).
//
// SHIM INVENTORY — files that moved types here keep a type-only re-export
// (`export type { X } from './types.ts'`) so importers inside and outside the
// module never change:
//   - credential.ts re-exports IdentityPaths.
//   - sender.ts re-exports ResolvedSender.
// (MintedCredential, ReadCredential, SenderDeps and SenderInput are imported
// by no other file and stay in their logic files; classes/functions/values
// stay in their logic files too. Enforced by review, no placement ratchet in
// this module.)
//
// credential.ts: path options for the credential file builders (homeDir
// override used by runCredentialPath / principalCredentialPath / sender.ts
// SenderDeps).
export interface IdentityPaths { readonly homeDir?: string; }

// sender.ts: the resolved, credential-derived sender principal (CROSS-RUN-COMMS.md
// section 1.5) consumed by mailbox/operator-mailbox.ts, peer/service.ts and the
// comms CLI verbs.
export interface ResolvedSender {
  readonly principal: string;
  readonly credential_id: string;
  readonly provenance: 'authenticated';
  readonly pane_match: boolean | 'UNKNOWN';
}
