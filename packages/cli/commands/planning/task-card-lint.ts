// cli/commands/planning/task-card-lint.ts — `harness planning task-card-lint`
// (US014-BRIEF-LINT-WIRE; composition-v2 Phase 4C item 3 renamed the surface
// from `brief-lint` — same rules, now framed as applying to task cards).
//
// Wires the committed linter `src/gateway/task-card-lint/lint.ts` into the
// production CLI. That module was PURE, tested, and invoked by nothing — the
// exact test-only dead-code shape counted
// 24 of. This command is its production caller. The linter itself is imported,
// never modified.
//
// READ-ONLY by contract: the command reads task card files and prints findings.
// It NEVER rewrites a task card (the file an agent was given is evidence of what
// was actually asked), and it has no --write/--fix flag to make rewriting
// reachable. Node built-ins only.
//
// Exit codes (docs/contracts/CLI-CONTRACT.md: 0 ok · 1 operational failure · 2
// usage error · 3 policy refusal):
//   0  lint ran; the UNFILTERED finding set has no BLOCKER and no MAJOR
//      (NOTE-only passes — task-card-lint spec §5: "NOTE reports only").
//   3  policy refusal: the UNFILTERED set contains a BLOCKER or MAJOR
//      finding. Reasoned choice: findings are not an operational failure
//      (nothing failed to run, so exit 1 would misreport them), and both the
//      spec (§5: "exit non-zero on BLOCKER/MAJOR") and the linter's own
//      contract (hasBlockingFindings: "BLOCKER/MAJOR refuse; NOTE reports
//      only") use refusal language — refusal is exit 3 in this CLI (same
//      convention as run route refusals, close's not-verified refusal, stop's
//      ambiguity refusal, census OUT_OF_BAND).
//   2  usage/validation error: unknown flag, missing/empty flag value,
//      invalid --min-severity, or a --path that does not exist (the caller
//      asked to lint something that is not there — a caller error, named as
//      such, never an operational failure).
//   1  operational failure: a path that exists cannot be read (permissions,
//      I/O, or a file that vanished mid-walk — the corpus is edited
//      concurrently in this repo). A mid-walk disappearance must not silently
//      shrink the audit.
//
// --min-severity <note|major|blocker> is a REPORTING filter only: it narrows
// what is printed, never the exit decision. A display flag that could turn
// exit 3 into exit 0 would make the task-card gate defeatable by its own output
// flag; the summary states the visible AND hidden counts so the narrowing is
// never silent, and --json carries both total_findings (unfiltered) and the
// filtered findings array.

import fs from 'node:fs';
import path from 'node:path';
import {
  hasBlockingFindings,
  lintTaskCard,
} from '../../../../src/gateway/task-card-lint/lint.ts';
import type { TaskCardFinding, Severity } from '../../../../src/gateway/task-card-lint/types.ts';
import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';

const SEVERITY_NAMES = ['note', 'major', 'blocker'] as const;
type MinSeverity = (typeof SEVERITY_NAMES)[number];

const MIN_TO_SEVERITY: Record<MinSeverity, Severity> = {
  note: 'NOTE',
  major: 'MAJOR',
  blocker: 'BLOCKER',
};

const SEVERITY_RANK: Record<Severity, number> = { NOTE: 0, MAJOR: 1, BLOCKER: 2 };

// A directory sweep never descends into these; nothing else is excluded.
const SKIP_DIRS = new Set(['node_modules', '.git']);

/** One sweep's tallies. Counts are over every scanned file, before filtering. */
interface Sweep {
  scanned: number; // files read and linted
  briefs: number; // classification 'brief'
  skipped: number; // classification reference / orchestrator-runbook (no findings by design)
  non_md: number; // entries seen in a directory walk but not linted (not *.md)
  total: number; // findings BEFORE the --min-severity filter — drives the exit code
  count: Record<Severity, number>;
  visible: TaskCardFinding[]; // findings AFTER the filter — what gets printed
  blocking: boolean; // the unfiltered set has a BLOCKER or MAJOR (hasBlockingFindings)
}

function errorCode(e: unknown): string {
  if (typeof e === 'object' && e !== null && 'code' in e) return String((e as { code: unknown }).code);
  return '';
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Recursive *.md collection for a directory target, deterministic order.
 * Symlinks are never followed and never counted — a corpus sweep must not
 * reach outside the tree it was given.
 */
function collectMarkdownFiles(root: string): { files: string[]; nonMd: number } {
  const files: string[] = [];
  let nonMd = 0;
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name.toLowerCase().endsWith('.md')) files.push(full);
      else nonMd += 1;
    }
  }
  files.sort();
  return { files, nonMd };
}

export const TASK_CARD_LINT_FLAG_SPEC = { boolean: ['json'], value: ['path', 'min-severity'] } as const;

export const taskCardLint: Command = async (ctx) => {
  const parsed = parseFlags(ctx.argv, TASK_CARD_LINT_FLAG_SPEC);
  if ('error' in parsed) {
    ctx.stderr(`harness task-card-lint: usage error: ${parsed.error}`);
    return { exitCode: 2 };
  }
  const flags = parsed.parsed.flags;

  let minSeverity: MinSeverity = 'note';
  const sevArg = flags.get('min-severity');
  if (typeof sevArg === 'string') {
    const normalized = sevArg.trim().toLowerCase();
    if (!(SEVERITY_NAMES as readonly string[]).includes(normalized)) {
      ctx.stderr(
        `harness task-card-lint: usage error: --min-severity must be one of ` +
          `${SEVERITY_NAMES.join('|')} (got "${sevArg}")`,
      );
      return { exitCode: 2 };
    }
    minSeverity = normalized as MinSeverity;
  }

  const targetArg = flags.get('path');
  if (targetArg === '' || typeof targetArg !== 'string') {
    ctx.stderr('harness task-card-lint: usage error: --path is required');
    return { exitCode: 2 };
  }
  const targetDisplay = targetArg;
  const target = path.resolve(ctx.cwd, targetDisplay);

  let stats: fs.Stats;
  try {
    stats = fs.statSync(target);
  } catch (e) {
    if (errorCode(e) === 'ENOENT') {
      ctx.stderr(`harness task-card-lint: usage error: --path does not exist: ${targetDisplay}`);
      return { exitCode: 2 };
    }
    ctx.stderr(`harness task-card-lint: cannot stat ${targetDisplay}: ${messageOf(e)}`);
    return { exitCode: 1 };
  }

  // Finding paths stay relative to the caller's cwd when the target lives
  // inside it — file:line must be greppable exactly as the caller typed it.
  const displayPath = (abs: string): string => {
    const rel = path.relative(ctx.cwd, abs);
    return rel === '' || rel.startsWith('..') ? abs : rel;
  };

  const sweep: Sweep = {
    scanned: 0,
    briefs: 0,
    skipped: 0,
    non_md: 0,
    total: 0,
    count: { NOTE: 0, MAJOR: 0, BLOCKER: 0 },
    visible: [],
    blocking: false,
  };
  const minRank = SEVERITY_RANK[MIN_TO_SEVERITY[minSeverity]];

  const lintFile = (file: string): void => {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      // Exists but unreadable (permissions, or vanished between the walk and
      // this read) — operational failure, never a silent skip.
      throw new Error(`cannot read ${displayPath(file)}: ${messageOf(e)}`);
    }
    const result = lintTaskCard(text, displayPath(file));
    sweep.scanned += 1;
    if (result.classification === 'brief') sweep.briefs += 1;
    else sweep.skipped += 1;
    sweep.total += result.findings.length;
    if (hasBlockingFindings(result)) sweep.blocking = true;
    for (const fd of result.findings) {
      sweep.count[fd.severity] += 1;
      if (SEVERITY_RANK[fd.severity] >= minRank) sweep.visible.push(fd);
    }
  };

  try {
    if (stats.isDirectory()) {
      const { files, nonMd } = collectMarkdownFiles(target);
      sweep.non_md = nonMd;
      for (const file of files) lintFile(file);
    } else {
      // An explicitly named file is linted whatever its extension — the
      // caller named it, so it is in scope even if it is not *.md.
      lintFile(target);
    }
  } catch (e) {
    ctx.stderr(`harness task-card-lint: ${messageOf(e)}`);
    return { exitCode: 1 };
  }

  const hidden = sweep.total - sweep.visible.length;

  if (flags.has('json')) {
    ctx.stdout(
      JSON.stringify({
        target: targetDisplay,
        scanned: sweep.scanned,
        briefs: sweep.briefs,
        skipped: sweep.skipped,
        non_md: sweep.non_md,
        min_severity: minSeverity,
        total_findings: sweep.total,
        blocking: sweep.blocking,
        findings: sweep.visible, // after the filter; total_findings is unfiltered
      }),
    );
    return { exitCode: sweep.blocking ? 3 : 0 };
  }

  ctx.stdout(
    `task-card-lint: target=${targetDisplay} scanned=${sweep.scanned} briefs=${sweep.briefs} ` +
      `skipped=${sweep.skipped}${stats.isDirectory() ? ` non_md=${sweep.non_md}` : ''}`,
  );
  for (const fd of sweep.visible) {
    ctx.stdout(`${fd.path}:${fd.line}: ${fd.severity} ${fd.rule_id}`);
    ctx.stdout(`    quote: ${fd.quote}`);
    ctx.stdout(`    fix: ${fd.fix_hint ?? '-'}`);
  }
  ctx.stdout(
    `task-card-lint: findings total=${sweep.total} blocker=${sweep.count.BLOCKER} ` +
      `major=${sweep.count.MAJOR} note=${sweep.count.NOTE} (visible=${sweep.visible.length})`,
  );
  if (hidden > 0) {
    ctx.stdout(
      `task-card-lint: ${hidden} finding(s) hidden by --min-severity ${minSeverity} — display-only: ` +
        `the exit decision uses ALL ${sweep.total} finding(s)`,
    );
  }
  ctx.stdout(
    sweep.blocking
      ? 'task-card-lint: exit 3 — BLOCKER/MAJOR refuse (spec §5); NOTE reports only'
      : 'task-card-lint: exit 0 — pass (no BLOCKER/MAJOR findings)',
  );
  return { exitCode: sweep.blocking ? 3 : 0 };
};
