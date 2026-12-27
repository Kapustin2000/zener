/** Shared owned_paths overlap predicate for planner admission and diagnostics. */
export function pathsOverlap(a: readonly string[], b: readonly string[]): boolean {
  const pathsB = new Set(b);
  return a.some((path) => pathsB.has(path));
}
