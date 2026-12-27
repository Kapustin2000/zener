// Shim inventory: persistence.ts re-exports IntercomDirection,
// RecordIntercomInput.
// Shared types for src/communication's top-level seams (types-split P1, C1
// placement rule): a type is declared HERE when it
// is exported by a module file AND imported by another file. IntercomDirection
// and RecordIntercomInput (declared in persistence.ts) are imported by
// intercom/recording-intercom-source.ts and persistence.test.ts, so they live
// here and persistence.ts keeps type-only re-export shims — every importer of
// the module, inside and outside, is unchanged. Types with no cross-file
// importers stay in their logic files (IntercomMessageKind,
// RecordedIntercomMessage in persistence.ts; FreetextRedactionResult in
// freetext-redaction.ts). Types only — zero runtime change.

export type IntercomDirection = 'parent_to_child' | 'child_to_parent';

export interface RecordIntercomInput {
  direction: IntercomDirection;
  text: string;                    // the message EXACTLY as observed — never fabricated
  observed_at?: string;            // ISO8601, when this side observed the message
  session_id?: string;             // sending side session id, when known
  peer_session_id?: string;        // remote pane session id, when known
  run_id?: string;                 // run scope, when known
  task_id?: string;                // task scope fallback, when known
  observed_receipt?: {             // ONLY what was actually observed on this side
    delivered: boolean;            // did THIS side observe the send/receive?
    channel: string;               // e.g. 'pi-intercom'
  };
}
