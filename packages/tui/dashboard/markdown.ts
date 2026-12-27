// packages/tui/dashboard/markdown.ts — small internal Markdown → Ink renderer for
// description text (issue #1). Deliberately minimal (no dependency): headings (bold),
// lists (bullet + hanging indent), **bold**, *em*, `code`, [text](url) (text + dim url),
// fenced code (dim block). Anything unrecognised passes through as plain text.
import React from 'react';
import { Text, Box } from 'ink';
import { h } from './ink-theme.ts';

export interface InlineSeg { text: string; bold?: true; italic?: true; code?: true; link?: string }
export type Block =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; marker: string; indent: number; text: string }
  | { kind: 'code'; text: string };

const INLINE = /\[([^\]\n]+)\]\(([^)\s]+)\)|`([^`\n]+)`|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\s][^*\n]*?)\*|(?<![\w])_([^_\s][^_\n]*?)_(?![\w])/g;

export function parseInline(src: string): InlineSeg[] {
  const out: InlineSeg[] = [];
  let last = 0;
  for (const m of src.matchAll(INLINE)) {
    const at = m.index ?? 0;
    if (at > last) out.push({ text: src.slice(last, at) });
    if (m[1] !== undefined) out.push({ text: m[1], link: m[2]! });
    else if (m[3] !== undefined) out.push({ text: m[3], code: true });
    else if (m[4] !== undefined || m[5] !== undefined) out.push({ text: (m[4] ?? m[5])!, bold: true });
    else out.push({ text: (m[6] ?? m[7])!, italic: true });
    last = at + m[0].length;
  }
  if (last < src.length) out.push({ text: src.slice(last) });
  return out;
}

export function parseBlocks(src: string): Block[] {
  const blocks: Block[] = [];
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  let para: string[] = [];
  const flush = (): void => {
    if (para.length > 0) blocks.push({ kind: 'paragraph', text: para.join('\n') });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*(```|~~~)/.test(line)) {
      flush();
      const body: string[] = [];
      for (i++; i < lines.length && !/^\s*(```|~~~)\s*$/.test(lines[i]!); i++) body.push(lines[i]!);
      blocks.push({ kind: 'code', text: body.join('\n') });
      continue;
    }
    const hd = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (hd) { flush(); blocks.push({ kind: 'heading', level: hd[1]!.length, text: hd[2]! }); continue; }
    const li = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (li) {
      flush();
      const marker = /\d/.test(li[2]!) ? li[2]! : '•';
      blocks.push({ kind: 'list', marker, indent: Math.floor(li[1]!.replace(/\t/g, '  ').length / 2), text: li[3]! });
      continue;
    }
    if (line.trim().length === 0) { flush(); continue; }
    para.push(line.trim());
  }
  flush();
  return blocks;
}

function inline(src: string): React.ReactElement[] {
  return parseInline(src).map((s, i) => {
    if (s.link !== undefined) {
      return h(Text, { key: i }, h(Text, { underline: true }, s.text), h(Text, { dimColor: true }, ` (${s.link})`));
    }
    if (s.code) return h(Text, { key: i, color: 'yellow' }, s.text);
    return h(Text, { key: i, bold: s.bold, italic: s.italic }, s.text);
  });
}

export function MarkdownText(props: { readonly text: string }): React.ReactElement {
  const blocks = parseBlocks(props.text);
  return h(
    Box,
    { flexDirection: 'column' },
    ...blocks.map((b, i) => {
      switch (b.kind) {
        case 'heading':
          return h(Text, { key: i, bold: true }, ...inline(b.text));
        case 'list':
          return h(
            Box,
            { key: i, paddingLeft: b.indent * 2 },
            h(Box, { flexShrink: 0, marginRight: 1 }, h(Text, {}, b.marker)),
            h(Box, { flexGrow: 1, flexShrink: 1 }, h(Text, {}, ...inline(b.text))),
          );
        case 'code':
          return h(Box, { key: i, paddingLeft: 2 }, h(Text, { dimColor: true }, b.text));
        default:
          return h(Text, { key: i }, ...inline(b.text));
      }
    }),
  );
}
