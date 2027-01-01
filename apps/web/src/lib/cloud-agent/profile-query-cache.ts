import type { QueryClient } from '@tanstack/react-query';

/** Whether a query key belongs to the `agentProfiles` tRPC router, regardless of viewer scope. */
export function isAgentProfileQueryKey(queryKey: readonly unknown[]): boolean {
  const root = queryKey[0];
  return Array.isArray(root) && root[0] === 'agentProfiles';
}

/**
 * Cancels in-flight reads and removes every cached cloud agent profile query. Profile queries
 * are scoped to the viewer that fetched them, so none of their cached data may cross an account
 * transition.
 */
export function clearAgentProfileQueries(queryClient: QueryClient): void {
  const predicate = (query: { queryKey: readonly unknown[] }) =>
    isAgentProfileQueryKey(query.queryKey);
  void queryClient.cancelQueries({ predicate });
  queryClient.removeQueries({ predicate });
}
