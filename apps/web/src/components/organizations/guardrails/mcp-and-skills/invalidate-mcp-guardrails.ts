'use client';

import type { QueryClient } from '@tanstack/react-query';
import type { useTRPC } from '@/lib/trpc/utils';

/**
 * Invalidates every query whose result depends on the organization's MCP
 * allow-list entries.
 *
 * `listConnections` includes the server-computed `isOnAllowedList` flag, so it
 * must be refreshed whenever the allow list changes, alongside the allow-list
 * table itself and the registry browse results.
 */
export async function invalidateMcpAllowListQueries(
  queryClient: QueryClient,
  trpc: ReturnType<typeof useTRPC>,
  organizationId: string
) {
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: trpc.organizations.mcpGuardrails.list.queryKey({ organizationId }),
    }),
    queryClient.invalidateQueries({
      queryKey: trpc.organizations.mcpGuardrails.listConnections.pathKey(),
    }),
    queryClient.invalidateQueries({
      queryKey: trpc.organizations.mcpGuardrails.browse.pathKey(),
    }),
  ]);
}
