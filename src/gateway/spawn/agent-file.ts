// The engine does not know which agents exist. A caller (orchestrator, skill, operator) picks an
// agent definition file — normally an AGENT.md — and passes its path;
// this module only reads it and pins its hash for spawn evidence.
import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { AgentDefinition } from './types.ts';

export type { AgentDefinition } from './types.ts';

export class AgentFileError extends Error {
  readonly code = 'AGENT_FILE_INVALID' as const;
  constructor(file: string, reason: string) {
    super(`AGENT_FILE_INVALID: ${file}: ${reason}`);
    this.name = 'AgentFileError';
  }
}

function frontmatterField(body: string, key: string): string | undefined {
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(body)?.[1];
  const value = frontmatter === undefined ? undefined : new RegExp(`^${key}:\\s*(\\S.*?)\\s*$`, 'm').exec(frontmatter)?.[1];
  return value?.replace(/^["']|["']$/g, '');
}

function agentName(file: string, body: string): string {
  const canonical = frontmatterField(body, 'canonical_name');
  if (canonical !== undefined) return canonical;
  const stem = path.basename(file, path.extname(file));
  return stem.toUpperCase() === 'AGENT' ? path.basename(path.dirname(file)) : stem;
}

/** A scheduled task must carry an agent file (its own or the wave default); none is a refusal. */
export function requireAgentFile(taskId: string, file: string | null): string {
  if (file === null || file.trim() === '') {
    throw new AgentFileError(`<task ${taskId}>`, 'no agent file on the task and no wave default (--agent-file)');
  }
  return file;
}

/** Read one agent definition file. Relative paths resolve against `cwd` (default: process cwd). */
export async function readAgentFile(file: string, cwd: string = process.cwd()): Promise<AgentDefinition> {
  const resolved = path.resolve(cwd, file);
  let real: string;
  try {
    real = await realpath(resolved);
  } catch {
    throw new AgentFileError(file, 'does not exist');
  }
  if (!(await stat(real)).isFile()) throw new AgentFileError(file, 'is not a file');
  const bytes = await readFile(real);
  const body = bytes.toString('utf8');
  if (body.trim() === '') throw new AgentFileError(file, 'is empty');
  const agentId = frontmatterField(body, 'agent_id');
  return {
    name: agentName(real, body),
    body,
    definitionHash: createHash('sha256').update(bytes).digest('hex'),
    sourcePath: real,
    ...(agentId === undefined ? {} : { agentId }),
  };
}
