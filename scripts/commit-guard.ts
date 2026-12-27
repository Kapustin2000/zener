import { execFileSync } from 'node:child_process';

export type StagedEntry = { status: string; paths: string[] };

/** Parse `git status --porcelain=v1 -z` without losing rename/copy paths. */
export function parseStatus(output: string): StagedEntry[] {
  const fields = output.split('\0');
  const entries: StagedEntry[] = [];
  for (let i = 0; i < fields.length;) {
    const record = fields[i++];
    if (!record) continue;
    const status = record.slice(0, 2);
    const path = record.slice(3);
    const paths = [path];
    if (status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') {
      const next = fields[i++];
      if (next !== undefined) paths.push(next);
    }
    entries.push({ status, paths });
  }
  return entries;
}

export function foreignStagedPaths(statusOutput: string, explicitPaths: Iterable<string>): string[] {
  const allowed = new Set(explicitPaths);
  return [...new Set(parseStatus(statusOutput).flatMap((entry) => entry.paths).filter((p) => !allowed.has(p)))];
}

export function guardMessage(foreign: string[]): string {
  return `commit-guard: refusing unscoped commit; staged paths not in explicit pathspec:\n${foreign.map((p) => `  ${p}`).join('\n')}\nUse scripts/commit-guard.ts commit -- <paths>, or ZENER_COMMIT_GUARD_BYPASS=1 for orchestrator repairs.`;
}

function runHook(): never {
  if (process.env.ZENER_COMMIT_GUARD_BYPASS === '1') process.exit(0);
  const explicit = (process.env.ZENER_COMMIT_PATHSPEC ?? '').split('\n').filter(Boolean);
  if (explicit.length === 0) {
    console.error('commit-guard: refusing commit without explicit pathspec. Use scripts/commit-guard.ts commit -- <paths>.');
    process.exit(1);
  }
  const status = execFileSync('git', ['status', '--porcelain=v1', '-z'], { encoding: 'utf8' });
  const foreign = foreignStagedPaths(status, explicit);
  if (foreign.length) { console.error(guardMessage(foreign)); process.exit(1); }
  process.exit(0);
}

if (process.argv[2] === 'hook') runHook();

if (process.argv[2] === 'commit') {
  const separator = process.argv.indexOf('--');
  const paths = separator < 0 ? [] : process.argv.slice(separator + 1);
  if (!paths.length) { console.error('usage: node scripts/commit-guard.ts commit -m "message" -- <paths>'); process.exit(2); }
  const args = separator < 0 ? process.argv.slice(3) : process.argv.slice(3, separator);
  // Environment variables cannot contain NUL bytes. Newlines preserve the
  // path list for the hook while remaining valid env data.
  const env = { ...process.env, ZENER_COMMIT_PATHSPEC: paths.join('\n') };
  execFileSync('git', ['commit', ...args, '--', ...paths], { stdio: 'inherit', env });
}
