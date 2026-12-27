// Entity content (prd/epic/story/task): free-form `## <section>` blocks. The engine does not
// own content templates (callers keep their own); it only checks
// section names and sizes.
import type { ContentKind, EntityContent } from './types.ts';
export type { ContentKind, EntityContent } from './types.ts';

const SECTION_RE = /^[a-z0-9][a-z0-9-]*$/;
const MAX_SECTION_BYTES = 16384;

/** Split a Markdown file into `## section` blocks; text before the first heading is ignored. */
export function parseContentFile(text: string): EntityContent {
  const out: EntityContent = {}; let current: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const heading = /^##\s+([a-z0-9][a-z0-9-]*)\s*$/i.exec(line)?.[1]?.toLowerCase();
    if (heading) { current = heading; out[current] = ''; continue; }
    if (current) out[current] = out[current] ? `${out[current]}\n${line}` : line;
  }
  return out;
}

export function validateContent(_kind: ContentKind, content: EntityContent): EntityContent {
  for (const [key, value] of Object.entries(content)) {
    if (!SECTION_RE.test(key)) throw new Error(`INVALID_CONTENT_SECTION:${key}`);
    if (Buffer.byteLength(value, 'utf8') > MAX_SECTION_BYTES) throw new Error(`CONTENT_SECTION_TOO_LARGE:${key}`);
  }
  return content;
}
