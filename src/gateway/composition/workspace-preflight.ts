import { listHerdrWorkspaces } from '#src/runtime/herdr/herdr-gateway.ts';
import type { HerdrExecutor } from '#src/runtime/herdr/types.ts';

export type WorkspacePreflight =
  | { readonly kind: 'available' }
  | { readonly kind: 'missing'; readonly workspace: string }
  | { readonly kind: 'unavailable'; readonly detail: string };

/** Checks the production runtime before a wave creates any admission evidence. */
export async function preflightWorkspace(workspace: string, executor?: HerdrExecutor): Promise<WorkspacePreflight> {
  try {
    const workspaces = await listHerdrWorkspaces(executor);
    return workspaces.some((candidate) => candidate.id === workspace)
      ? { kind: 'available' }
      : { kind: 'missing', workspace };
  } catch (error) {
    return { kind: 'unavailable', detail: error instanceof Error ? error.message : String(error) };
  }
}
