import type { InfiniteData } from '@tanstack/react-query';
import type { WorkspaceSummary } from './hooks/useWorkspaceSummaries';
import { sidebarQueryInput } from './hooks/sidebar-query-scope';

export type WorkspaceSessionCache =
  | { workspaces: WorkspaceSummary[] }
  | InfiniteData<{ workspaces: WorkspaceSummary[] }>;

export function cachedWorkspaceCloudSessionId(
  sessionId: string,
  organizationId: string | null,
  userId: string,
  caches: readonly (readonly [readonly unknown[], WorkspaceSessionCache | undefined])[]
): string | null {
  for (const [key, data] of caches) {
    const input = sidebarQueryInput(key);
    if (!data || !input || input.organizationId !== organizationId || input.userId !== userId)
      continue;
    const workspaces =
      'pages' in data ? data.pages.flatMap(page => page.workspaces) : data.workspaces;
    for (const workspace of workspaces) {
      if (
        (workspace.latestOpenSessionId ?? workspace.latestSessionId) === sessionId &&
        workspace.cloudAgentSessionId
      )
        return workspace.cloudAgentSessionId;
    }
  }
  return null;
}
