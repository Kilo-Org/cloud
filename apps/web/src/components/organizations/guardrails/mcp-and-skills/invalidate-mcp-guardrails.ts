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
  const listInvalidation = queryClient.invalidateQueries({
    queryKey: trpc.organizations.mcpGuardrails.list.queryKey({ organizationId }),
  });
  void queryClient.invalidateQueries({
    queryKey: trpc.organizations.mcpGuardrails.listConnections.pathKey(),
  });
  void queryClient.invalidateQueries({
    queryKey: trpc.organizations.mcpGuardrails.browse.pathKey(),
  });
  await listInvalidation;
}
