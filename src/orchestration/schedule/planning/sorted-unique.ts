/** Return unique string IDs in deterministic lexical order. */
export function sortedUnique(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort();
}
