import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const ROOTS = ['src', 'packages'];
const SOURCE = /\.(?:[cm]?js|tsx?)$/;
const REGEX_LITERAL = /\/(?:\\.|[^/\n\\])+\/[dgimsuvy]*/g;
const DOUBLE_ESCAPED = /\\\\[rnsdtw]/;

export function findDoubleEscapedRegexLiterals(source, file = '<source>') {
  const findings = [];
  for (const match of source.matchAll(REGEX_LITERAL)) {
    if (DOUBLE_ESCAPED.test(match[0]) && !match[0].includes('[^"\\\\n]')) {
      findings.push(`${file}: regex literal ${JSON.stringify(match[0])} double-escapes a control/whitespace character`);
    }
  }
  return findings;
}

async function walk(directory) {
  const found = [];
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); } catch (error) {
    if (error.code === 'ENOENT') return found;
    throw error;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...await walk(path));
    else if (entry.isFile() && SOURCE.test(entry.name) && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.test.js')) {
      found.push(...findDoubleEscapedRegexLiterals(await readFile(path, 'utf8'), path));
    }
  }
  return found;
}

export async function scanRegexEscapeRoots(roots = ROOTS) {
  const findings = [];
  for (const root of roots) findings.push(...await walk(root));
  return findings;
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const errors = await scanRegexEscapeRoots();
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  }
}
