/**
 * US014-BRIEF-LINT — a record-only linter for agent-facing task cards (composition-v2
 * Phase 4C item 3 renamed this module and its CLI verb from brief-lint; same rules,
 * now framed as applying to task cards — the spec id and rule ids below are historical
 * and unchanged).
 *
 * Spec (committed, read-only;) — rule ids per its
 * §8 mapping, levels/enforcement per §4, findings shape per §5. Evidence basis:
 * ORCH-20260917T110658565Z events :54, :152, :155, :156, :159, :162.
 *
 * PURE and RECORD-ONLY: task card text in → findings out. It NEVER rewrites a task
 * card — the file an agent was given is evidence of what was actually asked. Node
 * built-ins only; no filesystem access (the CLI lane owns reading files, printing
 * findings, and exit codes; override handling lives there too).
 *
 * Implemented here:
 *   Rule 0  classifier — brief vs reference doc vs orchestrator runbook (spec §2)
 *   R1a/R1b dispatch_precondition_in_body (BLOCKER/MAJOR; incident :152)
 *   R2      missing_exact_verification_command (BLOCKER; incident :54)
 *   R2b     verification_requires_composition (MAJOR)
 *   R3      ambiguous_ownership_grant (BLOCKER/MAJOR; incidents :155/:156)
 *   R4      nonexistent_binary_in_verification (MAJOR; incident :159)
 *   R5      unbounded_or_heavy_verification (MAJOR; incident :162)
 *   R8      missing_decisions_section (MAJOR; nc-zen-05b — code/deploy card without
 *           a `## decisions` section; haiku stops to ask when decisions are unstated)
 *
 * NOT implemented here (stated, not silent): R6 owned_path_granted_to_multiple_
 * task_cards needs cross-file, scheduler-aware active-set input (spec §4 R6) — task
 * card text alone cannot see live occupancy, so it belongs to the admission path.
 */

import type {
  Severity,
  TaskCardKind,
  TaskCardFinding,
  TaskCardLintResult,
  LintOptions,
  CodeSpan,
} from './types.ts';

// C1 types-split shims (types live beside their module): types live in types.ts; these
// erasable re-exports keep `import type { X } from …/task-card-lint/lint.ts`
// working for any importer outside the module. Inventory: types.ts header.
export type {
  Severity,
  TaskCardKind,
  TaskCardFinding,
  TaskCardLintResult,
  LintOptions,
  CodeSpan,
} from './types.ts';

export const RULE_IDS = {
  R1A: 'R1a:dispatch_precondition_in_body',
  R1B: 'R1b:dispatch_precondition_in_body',
  R2: 'R2:missing_exact_verification_command',
  R2B: 'R2b:verification_requires_composition',
  R3: 'R3:ambiguous_ownership_grant',
  R4: 'R4:nonexistent_binary_in_verification',
  R5: 'R5:unbounded_or_heavy_verification',
  R8: 'R8:missing_decisions_section',
} as const;

export const DEFAULT_ABSENT_BINARIES: readonly string[] = ['timeout', 'gtimeout'];

// ---------------------------------------------------------------------------
// Rule 0 — the brief classifier (spec §2)
// ---------------------------------------------------------------------------

const DISPATCHED_AGENT_PHRASE = 'You are the dispatched agent';

/** Orchestrator runbook: `owner: …orchestrator` (spec §2; e.g. us014-t9-gate-wave). */
const RUNBOOK_OWNER_RE = /\bowner\s*:\s*[^.\n]*orchestrator/i;

/** Task-id-shaped H1: `# US014-T46 …`, `# M8B …`, `# COST-RESEARCH …`. */
const TASK_ID_H1_RE = /^#[ \t]+[A-Z0-9][A-Z0-9-]+(?=[\s—-]|$)/;

/** Ownership-section headings named by spec §2 (superset spelling-safe). */
const OWNERSHIP_HEADING_RE =
  /^#{1,6}\s.*\b(?:you\s+own|owned[ _]?paths|owned\s+files)\b/i;

const INTERCOM_RE = /\bintercom\b/i;

function required<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`${label} missing`);
  return value;
}

/**
 * A file is an agent-facing task card iff (a) it carries the literal
 * "You are the dispatched agent" contract line, or (b) it has a task-id-shaped
 * H1 AND an ownership section AND a report-via-intercom protocol. Files failing
 * both are reference documents (skipped by the lint); an orchestrator runbook
 * (`owner: …orchestrator`) is exempt outright.
 */
export function classifyTaskCard(text: string): TaskCardKind {
  if (RUNBOOK_OWNER_RE.test(text)) return 'orchestrator-runbook';
  if (text.includes(DISPATCHED_AGENT_PHRASE)) return 'brief';
  const lines = text.split('\n');
  const h1 = lines.find((l) => /^#\s/.test(l));
  if (
    h1 !== undefined &&
    TASK_ID_H1_RE.test(h1) &&
    lines.some((l) => OWNERSHIP_HEADING_RE.test(l)) &&
    INTERCOM_RE.test(text)
  ) {
    return 'brief';
  }
  return 'reference';
}

// ---------------------------------------------------------------------------
// Code-span extraction (R2's extractor — shared by R2/R2b/R4/R5)
// ---------------------------------------------------------------------------

/** Inline backtick spans plus ```-fenced blocks. */
function extractCodeSpans(lines: readonly string[]): CodeSpan[] {
  const spans: CodeSpan[] = [];
  let fence: { line: number; buf: string[] } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = required(lines[i], 'task card line');
    if (/^\s*```/.test(raw)) {
      if (fence === null) {
        fence = { line: i + 1, buf: [] };
      } else {
        spans.push({ line: fence.line, text: fence.buf.join('\n') });
        fence = null;
      }
      continue;
    }
    if (fence !== null) {
      fence.buf.push(raw);
      continue;
    }
    for (const m of raw.matchAll(/`([^`]+)`/g)) {
      spans.push({ line: i + 1, text: required(m[1], 'code span') });
    }
  }
  if (fence !== null) spans.push({ line: fence.line, text: fence.buf.join('\n') });
  return spans;
}

/**
 * Command-shaped string per spec §4 R2 enforcement: a span containing one of
 * `node |bash |sh |test |python3 |git |diff |wc |grep `. Case-sensitive:
 * commands are lowercase in this corpus; case-insensitivity would let prose
 * like `Test file` masquerade as a command.
 */
const COMMAND_TOKEN_RE = /\b(?:node|bash|sh|test|python3|git|diff|wc|grep)\s/;

function isCommandShaped(span: CodeSpan): boolean {
  return COMMAND_TOKEN_RE.test(span.text);
}

// ---------------------------------------------------------------------------
// R1 — dispatch_precondition_in_body (spec §4 R1; incident :152)
// ---------------------------------------------------------------------------

interface Pattern {
  re: RegExp;
  what: string;
}

const R1A_PATTERNS: readonly Pattern[] = [
  {
    re: /\bdo\s+not\s+(?:dispatch|start|begin)\s+(?:until|while|before)\b/i,
    what: 'imperative gating "do not dispatch/start/begin until/while/before"',
  },
  { re: /\bdispatch\s+only\b/i, what: 'imperative gating "dispatch only"' },
  { re: /\bnot\s+dispatched\b/i, what: 'dispatch-state metadata "not dispatched"' },
  { re: /\bhold\s+until\b/i, what: 'imperative gating "hold until"' },
  {
    re: /\bwait\s+until\b[^.\n]*(?:\bdrain|\bland|\bclose|\bexist)\b/i,
    what: 'imperative gating "wait until … drains/lands/closes/exists"',
  },
];

const R1B_PATTERNS: readonly Pattern[] = [
  {
    re: /\bstatus\s*:\s*[*_`~#\s]*(?:QUEUED|STAGED|HOLD)\b/i,
    what: 'dispatch-state metadata "Status: QUEUED/STAGED/HOLD"',
  },
  { re: /\bpost[- ]mvp\b/i, what: 'dispatch-state metadata "post-MVP"' },
  { re: /\bnot\s+dispatched\b/i, what: 'dispatch-state metadata "not dispatched"' },
];

/**
 * The mitigation header (spec §4 R1b): "…the orchestrator has already decided to
 * run you. Do not evaluate whether you should have been dispatched…". Matched
 * across line wraps (\s+ spans newlines) — the real header is prose-wrapped.
 */
const MITIGATION_HEADER_RES: readonly RegExp[] = [
  /should\s+have\s+been\s+dispatched/i,
  /\bdecided\s+to\s+(?:run|launch)\s+you\b/i,
];

const padTo = (s: string): string => ' '.repeat(s.length);

/**
 * Quoted-phrase false-positive guard (spec §4 R1 honesty note + §8): evidence
 * QUOTES of gating phrases — backtick code spans, "double-quoted", ‘single/curly’
 * — never fire R1; the bare phrase must sit in the task card's own imperative voice.
 * A single quote opens a span only when preceded by whitespace/start (so
 * possessives like `orchestrator's` and contractions like `don't` never open one).
 */
function maskQuotedSpans(line: string): string {
  let out = line.replace(/`[^`]*`/g, padTo);
  out = out.replace(/“[^”]*”/g, padTo);
  out = out.replace(/"[^"]*"/g, padTo);
  out = out.replace(
    /(^|[\s(])‘[^’]*’(?=$|[\s.,;:!?)\]])/g,
    (m, pre: string) => pre + padTo(m.slice(pre.length)),
  );
  out = out.replace(
    /(^|[\s(])'[^']*'(?=$|[\s.,;:!?)\]])/g,
    (m, pre: string) => pre + padTo(m.slice(pre.length)),
  );
  return out;
}

function finding(
  rule_id: string,
  severity: Severity,
  path: string,
  line: number,
  rawLine: string,
  fix_hint: string,
): TaskCardFinding {
  return { rule_id, severity, path, line, quote: rawLine.trim(), fix_hint };
}

function checkR1(text: string, lines: readonly string[], path: string): TaskCardFinding[] {
  const findings: TaskCardFinding[] = [];
  const masked = lines.map(maskQuotedSpans);
  const schedulingLines: number[] = [];

  for (let i = 0; i < lines.length; i++) {
    const n = i + 1;
    for (const p of R1A_PATTERNS) {
      if (p.re.test(required(masked[i], 'masked task card line'))) {
        schedulingLines.push(n);
        findings.push(
          finding(
            RULE_IDS.R1A,
            'BLOCKER',
            path,
            n,
            required(lines[i], 'task card line'),
            `R1a (${p.what}): scheduling gates are dispatcher metadata and must not sit ` +
              'in agent-facing text — the agent reads the whole document as its orders ' +
              '(incident :152). Move the gate scheduler-side.',
          ),
        );
        break; // one R1a finding per line; first pattern wins for the label
      }
    }
    for (const p of R1B_PATTERNS) {
      if (p.re.test(required(masked[i], 'masked task card line'))) {
        schedulingLines.push(n);
        findings.push(
          finding(
            RULE_IDS.R1B,
            'MAJOR', // finalized below (pass-with-note when the header precedes)
            path,
            n,
            required(lines[i], 'task card line'),
            `R1b (${p.what}): dispatch-state metadata in an agent-facing task card ` +
              '(incident :152).',
          ),
        );
        break;
      }
    }
  }

  // Header-order check: the mitigation header defuses R1b metadata ONLY when it
  // appears BEFORE any scheduling text in document order (spec §4 R1b; the
  // us014-resume-session.md defect is exactly this ordering inverted).
  let headerLine: number | null = null;
  for (const re of MITIGATION_HEADER_RES) {
    const m = re.exec(text);
    if (m) {
      const l = text.slice(0, m.index).split('\n').length;
      if (headerLine === null || l < headerLine) headerLine = l;
    }
  }
  const defused =
    headerLine !== null &&
    schedulingLines.length > 0 &&
    headerLine < Math.min(...schedulingLines);

  for (const f of findings) {
    if (f.rule_id === RULE_IDS.R1B) {
      if (defused) {
        f.severity = 'NOTE';
        f.fix_hint =
          'R1b pass-with-note: mitigation header precedes the scheduling text, so the ' +
          'metadata is defused today; recommended to move scheduler-side in v2 (spec §4 R1b).';
      } else {
        f.fix_hint =
          (f.fix_hint ?? '') +
          ' No mitigation header before the first scheduling line — a literal reader ' +
          'hits the gate first. Refuse unless the dispatcher records an override with reason.';
      }
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// R2 / R2b — missing_exact_verification_command (spec §4 R2; incident :54)
// ---------------------------------------------------------------------------

/** Unfilled placeholders the agent must complete (spec §4 R2b). */
const R2B_PLACEHOLDER_RE = /<[\w ./-]+>|\byour test file\b|…/;

/** find-substitution in a command: passes, but the spec prefers explicit lists. */
const FIND_SUBSTITUTION_RE = /\bfind\s/;

function checkR2(
  lines: readonly string[],
  spans: readonly CodeSpan[],
  path: string,
): TaskCardFinding[] {
  const findings: TaskCardFinding[] = [];
  const commandSpans = spans.filter(isCommandShaped);

  if (commandSpans.length === 0) {
    // Key on command PRESENCE, not heading text (spec §4 R2 boundary note:
    // a7/GATE4-*.md pass under "## Step 2 — verification command", not the usual
    // heading). Report against a verification/acceptance heading if one exists,
    // else against the document head.
    const headingLine = lines.findIndex((l) => /^#{1,6}\s.*\b(verif|accept)\b/i.test(l));
    findings.push(
      finding(
        RULE_IDS.R2,
        'BLOCKER',
        path,
        headingLine === -1 ? 1 : headingLine + 1,
        headingLine === -1 ? lines[0] ?? '' : lines[headingLine] ?? '',
        'R2: no exact, copy-pasteable verification command (inline backticks or fenced ' +
          'block). "Run the tests" is an outcome, not a command; an agent left to compose ' +
          'one will compose a bad one and hold a slot (incident :54, 3329s hang).',
      ),
    );
    return findings;
  }

  // R2b — placeholders inside a command span.
  for (const span of commandSpans) {
    if (R2B_PLACEHOLDER_RE.test(span.text)) {
      findings.push(
        finding(
          RULE_IDS.R2B,
          'MAJOR',
          path,
          span.line,
          span.text.split('\n')[0] ?? '',
          'R2b: the verification command contains an unfilled placeholder the agent must ' +
            'complete — that is composition, not verification (spec §4 R2b).',
        ),
      );
    }
  }

  // Wide finds PASS, with a NOTE: prefer an explicit test-file list over
  // find-substitution (spec §4 R2; three leaves under-counted with a shortened
  // find, and :54 was a mis-composed find).
  const wideFind = commandSpans.find((s) => FIND_SUBSTITUTION_RE.test(s.text));
  if (wideFind !== undefined) {
    findings.push(
      finding(
        RULE_IDS.R2,
        'NOTE',
        path,
        wideFind.line,
        wideFind.text.split('\n')[0] ?? '',
        'R2 note: exact but find-substituted; prefer an explicit test-file list — ' +
          'find precedence has already burned a slot once (incident :54).',
      ),
    );
  }
  return findings;
}

// ---------------------------------------------------------------------------
// R4 — nonexistent_binary_in_verification (spec §4 R4; incident :159)
// ---------------------------------------------------------------------------

function checkR4(
  spans: readonly CodeSpan[],
  path: string,
  absentBinaries: readonly string[],
): TaskCardFinding[] {
  const findings: TaskCardFinding[] = [];
  for (const span of spans.filter(isCommandShaped)) {
    const firstToken = /^\s*(\S+)/.exec(span.text)?.[1];
    if (firstToken !== undefined && absentBinaries.includes(firstToken)) {
      findings.push(
        finding(
          RULE_IDS.R4,
          'MAJOR',
          path,
          span.line,
          span.text.split('\n')[0] ?? '',
          `R4: verification invokes "${firstToken}", absent on this machine — an agent ` +
            'following the task card literally sees command-not-found and may read it as ' +
            'task failure (incident :159).',
        ),
      );
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// R5 — unbounded_or_heavy_verification (spec §4 R5; incident :162)
// ---------------------------------------------------------------------------

/**
 * Scanned over ALL code spans (not only command-shaped ones): the corpus's
 * puppeteer violation is a bare `require('…/puppeteer-core')` span.
 */
const HEAVY_VERIFICATION_RE =
  /\bnuxt\s+(?:build|dev|prepare|generate)\b|\bnuxi\s|\bnpm\s+run\s+(?:build|dev)\b|puppeteer|rm\s+-rf\s+\.output/;

/** Explicit exemption marker (spec §4 R5) — available, currently unused in corpus. */
const R5_EXEMPTION_RE = /verification_class\s*:\s*build\b/;

function checkR5(spans: readonly CodeSpan[], text: string, path: string): TaskCardFinding[] {
  if (R5_EXEMPTION_RE.test(text)) return [];
  const seen = new Set<number>();
  const findings: TaskCardFinding[] = [];
  for (const span of spans) {
    if (seen.has(span.line)) continue;
    if (HEAVY_VERIFICATION_RE.test(span.text)) {
      seen.add(span.line);
      findings.push(
        finding(
          RULE_IDS.R5,
          'MAJOR',
          path,
          span.line,
          span.text.split('\n')[0] ?? '',
          'R5: heavy/unbounded work in the verification path (frontend build, SSR boot, ' +
            'puppeteer, rm -rf .output). A slow verification command is a defect signal, ' +
            'not a timeout-sizing problem (incident :162). Belongs in a separately ' +
            'dispatched task, or declare `verification_class: build`.',
        ),
      );
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// R3 — ambiguous_ownership_grant (spec §4 R3; incidents :155/:156)
// ---------------------------------------------------------------------------

const AMBIGUOUS_GRANT_RE =
  /\bits\s+tests?\b|\btheir\s+tests?\b|\+\s*tests?\b|\band\s+its\s+test\b|\bnew\s+(?:files|command\s+files)\s*\+\s*tests?\b|\btests\s+for\s+the\s+above\b/i;

/**
 * Grant sections only (spec §4 R3: "within ownership/deliverables sections only").
 * Includes deliverable-enumeration "## Steps (intercom after each)" sections,
 * which the spec's own evidence tables treat as grant sections. Read-only
 * sections ("Review targets", reading lists, "## Do") stay out of scope — that
 * is what keeps the spec's adjudicated NOT-violations clean.
 */
const GRANT_SECTION_HEADING_RE =
  /^#{1,6}\s.*\b(?:you\s+own|owned[ _]?paths|owned\s+files|file\s+ownership|deliverables?|steps)\b/i;

const CODE_EXT_RE = /\.(?:ts|tsx|js|mjs|vue)$/i;
const TEST_FILE_RE = /\.test\.(?:ts|tsx|js|mjs)$/i;
const TEST_DIR_RE = /(?:^|\/)(?:tests?|__tests__)(?:\/|$)/i;

/**
 * BLOCKER when the granted line also names a literal non-test source file the
 * possessive could attach to (the :155 shape: "`sessions/[id].vue` + its tests" is
 * how two lanes wrote one shared test file); MAJOR for test-only/glob grants.
 */
function grantsLiteralSourcePath(line: string): boolean {
  const candidates = new Set<string>();
  for (const m of line.matchAll(/`([^`]+)`/g)) candidates.add(required(m[1], 'code span'));
  for (const m of line.matchAll(/[A-Za-z0-9_.[\]/-]+\.(?:ts|tsx|js|mjs|vue)\b/g)) {
    candidates.add(required(m[0], 'source path'));
  }
  for (const c of candidates) {
    if (CODE_EXT_RE.test(c) && !TEST_FILE_RE.test(c) && !TEST_DIR_RE.test(c)) return true;
  }
  return false;
}

function checkR3(lines: readonly string[], path: string): TaskCardFinding[] {
  const findings: TaskCardFinding[] = [];
  let inGrantSection = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = required(lines[i], 'task card line');
    if (/^#{1,6}\s/.test(raw)) inGrantSection = GRANT_SECTION_HEADING_RE.test(raw);
    if (!inGrantSection) continue;
    if (!AMBIGUOUS_GRANT_RE.test(raw)) continue;
    findings.push(
      finding(
        RULE_IDS.R3,
        grantsLiteralSourcePath(raw) ? 'BLOCKER' : 'MAJOR',
        path,
        i + 1,
        raw,
        'R3: every granted path must be an enumerated literal path — the reader, not ' +
          'the writer, resolves "its/their tests", and two readers resolving differently ' +
          'write the same file (incidents :155/:156). Name the test files and the ' +
          'exclusions; running a test file grants nothing.',
      ),
    );
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// R8 — missing_decisions_section (nc-zen-05b; owner: fewer haiku stops)
// ---------------------------------------------------------------------------

const DECISIONS_HEADING_RE = /^#{1,6}\s+decisions\b/i;
const VERIFICATION_CLASS_CODE_RE = /verification_class\s*:\s*(?:build|deploy|code)\b/;
const CODE_PATH_RE =
  /(?:\.(?:ts|tsx|js|mjs|cjs|jsx|sh|py|vue|go|rs|sql|ya?ml)\b|(?:^|[\s`/])(?:src|packages)\/)/;
const R8_OWNED_HEADING_RE = /^#{1,6}\s.*\b(?:you\s+own|owned[-_ ]?paths|owned\s+files)\b/i;
const ANY_HEADING_RE = /^#{1,6}\s/;

/** A card is a code/deploy task iff it declares a code-ish verification_class or owns a code path. */
function codeTaskLine(lines: readonly string[]): number | null {
  const vc = lines.findIndex((l) => VERIFICATION_CLASS_CODE_RE.test(l));
  if (vc !== -1) return vc + 1;
  for (let i = 0; i < lines.length; i++) {
    if (!R8_OWNED_HEADING_RE.test(required(lines[i], 'task card line'))) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const l = required(lines[j], 'task card line');
      if (ANY_HEADING_RE.test(l)) break;
      if (CODE_PATH_RE.test(l)) return j + 1;
    }
  }
  return null;
}

function checkR8(lines: readonly string[], path: string): TaskCardFinding[] {
  if (lines.some((l) => DECISIONS_HEADING_RE.test(l))) return [];
  const line = codeTaskLine(lines);
  if (line === null) return [];
  return [
    finding(
      RULE_IDS.R8,
      'MAJOR',
      path,
      line,
      (lines[line - 1] ?? '').trim(),
      'R8: code/deploy task card has no `## decisions` section — an agent facing an ' +
        'unstated choice stops to ask (haiku stops). Add `## decisions` with the ' +
        'pre-made decisions, or `none: decide within scope, do not stop to ask`.',
    ),
  ];
}

/**
 * Lint one document. Reference docs and orchestrator runbooks are skipped by the
 * classifier — the linter must never cry wolf on documents that are not task cards
 * (spec §2), or it gets muted within a week.
 */
export function lintTaskCard(
  text: string,
  path: string,
  opts: LintOptions = {},
): TaskCardLintResult {
  const classification = classifyTaskCard(text);
  const findings: TaskCardFinding[] = [];
  if (classification === 'brief') {
    const lines = text.split('\n');
    const spans = extractCodeSpans(lines);
    findings.push(...checkR1(text, lines, path));
    findings.push(...checkR2(lines, spans, path));
    findings.push(...checkR4(spans, path, opts.absentBinaries ?? DEFAULT_ABSENT_BINARIES));
    findings.push(...checkR5(spans, text, path));
    findings.push(...checkR3(lines, path));
    findings.push(...checkR8(lines, path));
  }
  findings.sort((a, b) => a.line - b.line || a.rule_id.localeCompare(b.rule_id));
  return { path, classification, findings };
}

/** CLI exit-code semantics (spec §5): BLOCKER/MAJOR refuse; NOTE reports only. */
export function hasBlockingFindings(result: TaskCardLintResult): boolean {
  return result.findings.some((f) => f.severity !== 'NOTE');
}
