// Types for the record-only task-card linter (US014-BRIEF-LINT; composition-v2 Phase 4C
// item 3 renamed this module from brief-lint — same rules, now framed as applying to task
// cards). See lint.ts for the logic. Spec (committed, read-only; see
//).
//
// Shim inventory (C1 types-split): every exported type of
// this module is declared HERE and re-exported from lint.ts as an erasable
// `export type { … } from './types.ts'` shim, so importers outside the module never
// change. Shims (6): Severity, TaskCardKind, TaskCardFinding, TaskCardLintResult,
// LintOptions, CodeSpan. Sole external importer today:
// packages/cli/commands/planning/task-card-lint.ts (values from lint.ts, types from
// here). Pinned by types-split.test.ts.

export type Severity = 'BLOCKER' | 'MAJOR' | 'NOTE';

export type TaskCardKind = 'brief' | 'reference' | 'orchestrator-runbook';

export interface TaskCardFinding {
  rule_id: string;
  severity: Severity;
  path: string;
  /** 1-based line number of the offending line. */
  line: number;
  /** The offending line, verbatim (trimmed of surrounding whitespace). */
  quote: string;
  fix_hint?: string;
}

export interface TaskCardLintResult {
  path: string;
  classification: TaskCardKind;
  /** Sorted by line, then rule_id — deterministic output. */
  findings: TaskCardFinding[];
}

export interface LintOptions {
  /**
   * Binaries known absent on this machine (R4): `timeout` / `gtimeout`.
   * Extendable by the caller.
   */
  absentBinaries?: readonly string[];
}

export interface CodeSpan {
  /** 1-based line of the span's start (opening fence line for fenced blocks). */
  line: number;
  text: string;
}
