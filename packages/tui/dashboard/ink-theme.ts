// packages/tui/dashboard/ink-theme.ts — color palette + small presentational primitives
// for the production Ink Explorer UI.
//
// NO JSX anywhere in this Ink app: this repo's runtime model is Node's native TypeScript
// type-stripping ("Erasable types only" — packages/cli/harness.ts's own header comment),
// deliberately zero build step. JSX is a SYNTAX TRANSFORM, not type erasure — Node's
// `--experimental-strip-types` rejects it outright (`SyntaxError: Unexpected token '<'`,
// verified empirically against a trivial `.tsx` file before writing any of this). Every
// component below is `React.createElement(...)` calls instead, which is plain JS/TS with
// only type annotations to erase — runs unmodified via `node file.ts`, same as everywhere
// else in this repo. (zener-tui-ink's throwaway prototype used JSX freely because it ran
// under `bun run app.tsx`, a different runtime with a built-in JSX transform — that
// shortcut isn't available to the production CLI, which runs via plain `node`.)
//
// Palette: same hex values zener-tui-ink's prototype proved out this session (real
// multi-accent design, solid-color bars, colored evidence-class pills) — carried into
// production now that the design experiment is over and Ink won.

import React from 'react';
import { Text, Box } from 'ink';

export const PALETTE = {
  brand: '#22d3ee',
  description: '#38bdf8',
  cost: '#fbbf24',
  liveWork: '#22d3ee',
  children: '#a78bfa',
  dependencies: '#c084fc',
  metadata: '#94a3b8',
  selectedBg: '#155e75',
} as const;

export const KIND_BADGE: Readonly<Record<string, string>> = {
  project: '#6366f1', prd: '#8b5cf6', epic: '#3b82f6', story: '#14b8a6', task: '#64748b',
};

export const PROVIDER_COLORS = ['#22d3ee', '#a78bfa', '#fbbf24', '#34d399', '#f472b6'];
export const CLASS_COLOR: Readonly<Record<string, string>> = { EXACT: '#34d399', APPROXIMATE: '#fbbf24', UNKNOWN: '#f87171' };

// --- status color: the SAME 4-bucket rule the deleted hand-rolled entity-card-render.ts
// used (green=verified, cyan=running, red=blocked, gray=other) — a semantic invariant,
// not a visual-design choice, so it survives the engine swap unchanged. ---
const RUNNING_STATUSES = new Set(['ACTIVE', 'IN_PROGRESS', 'ready', 'dispatched', 'proposed', 'READY']);
const VERIFIED_STATUSES = new Set(['completed', 'DONE']);
const BLOCKED_STATUSES = new Set(['blocked', 'failed', 'abandoned', 'cancelled']);
export function statusColor(status: string): string {
  if (VERIFIED_STATUSES.has(status)) return '#34d399';
  if (RUNNING_STATUSES.has(status)) return '#22d3ee';
  if (BLOCKED_STATUSES.has(status)) return '#f87171';
  return '#64748b';
}

const h = React.createElement;

/** UNKNOWN rendering rule (carried over from the deleted hand-rolled engine, owner-
 * approved design): a missing value is always "no value" in dim italic — never a bare 0,
 * never an empty cell that could be mistaken for a real blank. */
export function NoValue(props: { readonly text?: string }): React.ReactElement {
  return h(Text, { color: 'gray', italic: true }, props.text ?? 'no value');
}

/** Solid-color progress bar (two background-color Text runs) — replaces the ASCII █/░
 * blocks the hand-rolled engine drew; Ink's own `<Box>` background-color fill renders a
 * real two-tone bar instead of characters standing in for one. */
export function Bar(props: { readonly done: number; readonly total: number; readonly width?: number; readonly color?: string }): React.ReactElement {
  const width = props.width ?? 16;
  const color = props.color ?? PALETTE.brand;
  const filled = props.total === 0 ? 0 : Math.min(width, Math.round((props.done / props.total) * width));
  return h(
    Text,
    {},
    h(Text, { backgroundColor: color }, ' '.repeat(filled)),
    h(Text, { backgroundColor: 'gray' }, ' '.repeat(Math.max(0, width - filled))),
  );
}

/** A small colored evidence-class pill (E/A/U initial) — EXACT=green/APPROXIMATE=amber/
 * UNKNOWN=red, replacing the hand-rolled engine's plain letter codes. */
export function ClassPill(props: { readonly cls: string }): React.ReactElement {
  const color = CLASS_COLOR[props.cls] ?? PALETTE.metadata;
  return h(Text, { backgroundColor: color, color: 'black' }, ` ${props.cls.slice(0, 1)} `);
}

/** A bordered stat chip: dim label line + bold colored value line — the top-of-frame
 * summary strip (PROGRESS/TASKS/COST/LIVE) zener-tui-ink introduced, kept in production. */
export function StatChip(props: { readonly label: string; readonly value: string; readonly color: string }): React.ReactElement {
  return h(
    Box,
    { borderStyle: 'round', borderColor: props.color, paddingX: 1, marginRight: 1, flexDirection: 'column', flexShrink: 0 },
    h(Text, { color: 'gray' }, props.label),
    h(Text, { color: props.color, bold: true }, props.value),
  );
}

export { h };
