'use client';

import type { QueryClient } from '@tanstack/react-query';
import type { useTRPC } from '@/lib/trpc/utils';

function matchesOrganization(queryKey: readonly unknown[], organizationId: string): boolean {
  const options = queryKey[1];
  if (!options || typeof options !== 'object' || Array.isArray(options)) return false;
  if (!('input' in options)) return false;
  const input = options.input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  return 'organizationId' in input && input.organizationId === organizationId;
}

/**
 * Invalidates every query whose result depends on the organization's MCP
 * allow-list entries.
 *
 * `listConnections` includes the server-computed `isOnAllowedList` flag, so it
 * must be refreshed whenever the allow list changes, alongside the allow-list
 * table itself and the registry browse results.
 *
 * Only the allow-list table is awaited so callers can show mutation feedback and
 * close dialogs without waiting on slow connection-audit or catalog refetches.
 * The other invalidations still start immediately in the background.
 */
export async function invalidateMcpAllowListQueries(
  queryClient: QueryClient,
  trpc: ReturnType<typeof useTRPC>,
  organizationId: string
) {
  const predicate = (query: { queryKey: readonly unknown[] }) =>
    matchesOrganization(query.queryKey, organizationId);
  const listInvalidation = queryClient.invalidateQueries({
    queryKey: trpc.organizations.mcpGuardrails.list.queryKey({ organizationId }),
  });
  void queryClient.invalidateQueries({
    queryKey: trpc.organizations.mcpGuardrails.listConnections.pathKey(),
    predicate,
  });
  void queryClient.invalidateQueries({
    queryKey: trpc.organizations.mcpGuardrails.browse.pathKey(),
    predicate,
  });
  await listInvalidation;
}
