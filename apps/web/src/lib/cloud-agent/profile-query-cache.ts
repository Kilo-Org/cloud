import type { QueryClient } from '@tanstack/react-query';

/** The viewer scope appended to every profile query key inside UtsSessionProvider. */
export type AgentProfileQueryScope = {
  viewer: string | null;
  reset: number;
};

/** Whether a query key belongs to the `agentProfiles` tRPC router, regardless of viewer scope. */
export function isAgentProfileQueryKey(queryKey: readonly unknown[]): boolean {
  const root = queryKey[0];
  return Array.isArray(root) && root[0] === 'agentProfiles';
}

function matchesScope(queryKey: readonly unknown[], scope: AgentProfileQueryScope): boolean {
  const last = queryKey[queryKey.length - 1];
  return (
    typeof last === 'object' &&
    last !== null &&
    'viewer' in last &&
    'reset' in last &&
    (last as { viewer?: unknown }).viewer === scope.viewer &&
    (last as { reset?: unknown }).reset === scope.reset
  );
}

export type ClearAgentProfileQueriesOptions = {
  /** Leave entries for this viewer scope in place while clearing all other profile entries. */
  keep?: AgentProfileQueryScope;
};

/**
 * Cancels in-flight reads and removes cached cloud agent profile queries. Profile queries are
 * scoped to the viewer that fetched them, so none of their cached data may cross an account
 * transition. A scope passed as `keep` preserves queries already created for the next viewer.
 */
export function clearAgentProfileQueries(
  queryClient: QueryClient,
  options?: ClearAgentProfileQueriesOptions
): void {
  const predicate = (query: { queryKey: readonly unknown[] }) => {
    if (!isAgentProfileQueryKey(query.queryKey)) return false;
    return options?.keep === undefined || !matchesScope(query.queryKey, options.keep);
  };
  void queryClient.cancelQueries({ predicate });
  // Reset before removing so mounted observers immediately drop their previous result instead of
  // retaining the detached query's data until the next render.
  for (const query of queryClient.getQueryCache().findAll({ predicate })) {
    query.reset();
  }
  queryClient.removeQueries({ predicate });
}
