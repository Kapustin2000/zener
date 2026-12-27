import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Command, CommandContext } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { env } from '../../../../src/config/env.ts';

export const CONFIG_SET_FLAG_SPEC = { value: ['key', 'value'], boolean: [] } as const;

/** Persist one environment setting in the explicitly selected env file. */
export const config: Command = async (ctx: CommandContext) => {
  const [action, ...args] = ctx.argv;
  if (action !== 'set') {
    ctx.stderr('harness config: expected `config set --key <name> --value <value>`');
    return { exitCode: 2 };
  }
  const parsed = parseFlags(args, CONFIG_SET_FLAG_SPEC);
  if ('error' in parsed) {
    ctx.stderr(`harness config: ${(parsed as { ok: false; error: string }).error}`);
    return { exitCode: 2 };
  }
  const key = parsed.parsed.flags.get('key');
  const value = parsed.parsed.flags.get('value');
  if (typeof key !== 'string' || typeof value !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(key)) {
    ctx.stderr('harness config: --key and --value are required; --key must be an uppercase environment variable name');
    return { exitCode: 2 };
  }
  if (/[\r\n\0]/.test(value)) {
    ctx.stderr('harness config: --value must be a single line');
    return { exitCode: 2 };
  }

  const envPath = path.resolve(ctx.cwd, env.runtime.envFile ?? '.env');
  let old = '';
  let mode = 0o600;
  try {
    const stat = fs.statSync(envPath);
    if (!stat.isFile()) throw new Error('target is not a regular file');
    old = fs.readFileSync(envPath, 'utf8');
    mode = stat.mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      ctx.stderr(`harness config: cannot read ${envPath}: ${String(error)}`);
      return { exitCode: 1 };
    }
  }

  const lines = old.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const matcher = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
  const replacement = `${key}=${JSON.stringify(value)}`;
  const first = lines.findIndex((line) => matcher.test(line));
  if (first < 0) lines.push(replacement);
  else {
    lines[first] = replacement;
    for (let i = lines.length - 1; i > first; i--) if (matcher.test(lines[i]!)) lines.splice(i, 1);
  }
  const next = `${lines.join('\n')}\n`;
  const tempPath = `${envPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tempPath, next, { encoding: 'utf8', mode, flag: 'wx' });
    fs.renameSync(tempPath, envPath);
  } catch (error) {
    try { fs.unlinkSync(tempPath); } catch { /* absent */ }
    ctx.stderr(`harness config: cannot write ${envPath}: ${String(error)}`);
    return { exitCode: 1 };
  }
  ctx.stdout(`harness config: set ${key} in ${envPath}`);
  return { exitCode: 0 };
};
