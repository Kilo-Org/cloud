import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { toast } from 'sonner-native';

import { orgAuditLogQueryKey } from '@/lib/hooks/use-org-billing-queries';
import { type McpConnection, type OrgMcpConnectDecision } from '@/lib/organization/mcp-guardrails';
import {
  hasRetentionBudget,
  reconcileFirstPage,
  withInfiniteRetention,
} from '@/lib/query/infinite-retention';
import { MUTATE_WHILE_OFFLINE, SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';

/** The decision and client filters a connections list and its user sheet share. */
export type McpConnectionQueryFilters = Readonly<{
  decision?: OrgMcpConnectDecision;
  client?: string;
}>;

function connectionFilterInput(filters: McpConnectionQueryFilters) {
  return {
    ...(filters.decision === undefined ? {} : { decision: filters.decision }),
    ...(filters.client === undefined ? {} : { client: filters.client }),
  };
}

/** One organization's MCP and skill guardrail configuration and allow list. */
export function useOrgMcpGuardrails(organizationId: string | null, enabled: boolean) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.mcpGuardrails.list.queryOptions(
      { organizationId: organizationId ?? '' },
      { enabled: enabled && organizationId != null, ...SETTLE_WHILE_OFFLINE }
    )
  );
}

/** Refreshes the guardrails list, the page-one connection audit and the audit log. */
function useInvalidateOrgMcpGuardrails(organizationId: string | null) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return async ({ connections }: { connections: boolean }) => {
    if (organizationId == null) {
      return;
    }
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: trpc.organizations.mcpGuardrails.list.queryKey({ organizationId }),
      }),
      ...(connections
        ? [
            reconcileFirstPage(
              queryClient,
              trpc.organizations.mcpGuardrails.listConnections.pathKey()
            ),
          ]
        : []),
      reconcileFirstPage(queryClient, orgAuditLogQueryKey(organizationId)),
    ]);
  };
}

/** Saves an MCP enforcement mode or the skill guardrail toggles. */
export function useSetOrgMcpGuardrailEnforcement(organizationId: string | null) {
  const trpc = useTRPC();
  const invalidate = useInvalidateOrgMcpGuardrails(organizationId);
  return useMutation(
    trpc.organizations.mcpGuardrails.setEnforcement.mutationOptions({
      ...MUTATE_WHILE_OFFLINE,
      onSuccess: async () => {
        await invalidate({ connections: false });
      },
      onError: error => {
        toast.error(error.message);
      },
    })
  );
}

/** Removes one MCP server from the organization's allow list. */
export function useDeleteOrgMcpGuardrail(organizationId: string | null) {
  const trpc = useTRPC();
  const invalidate = useInvalidateOrgMcpGuardrails(organizationId);
  return useMutation(
    trpc.organizations.mcpGuardrails.delete.mutationOptions({
      ...MUTATE_WHILE_OFFLINE,
      onSuccess: async () => {
        await invalidate({ connections: true });
      },
      onError: error => {
        toast.error(error.message);
      },
    })
  );
}

/** Approves a denied MCP server onto the organization's allow list. */
export function useApproveOrgMcpConnection(organizationId: string | null) {
  const trpc = useTRPC();
  const invalidate = useInvalidateOrgMcpGuardrails(organizationId);
  return useMutation(
    trpc.organizations.mcpGuardrails.approveConnection.mutationOptions({
      ...MUTATE_WHILE_OFFLINE,
      onSuccess: async () => {
        await invalidate({ connections: true });
      },
      onError: error => {
        toast.error(error.message);
      },
    })
  );
}

/**
 * Paginated organization MCP connections, newest first. The procedure pages by
 * numeric offset (`nextCursor`), which tRPC's infinite helper passes as the
 * `cursor` input field.
 */
export function useOrgMcpConnections(
  organizationId: string | null,
  filters: McpConnectionQueryFilters,
  enabled: boolean
) {
  const trpc = useTRPC();
  const query = useInfiniteQuery({
    ...withInfiniteRetention(
      trpc.organizations.mcpGuardrails.listConnections.infiniteQueryOptions(
        { organizationId: organizationId ?? '', ...connectionFilterInput(filters) },
        {
          getNextPageParam: (lastPage, pages) =>
            lastPage.nextCursor != null && hasRetentionBudget(pages.length)
              ? lastPage.nextCursor
              : undefined,
          ...SETTLE_WHILE_OFFLINE,
        }
      )
    ),
    enabled: enabled && organizationId != null,
  });
  const pages = query.data?.pages;
  const connections = useMemo<McpConnection[]>(
    () => (pages ?? []).flatMap(page => page.connections),
    [pages]
  );
  return { query, connections, hasMore: query.hasNextPage };
}

/** The members who connected to one MCP server, filtered like its list row. */
export function useOrgMcpConnectionUsers({
  organizationId,
  identityKey,
  filters,
  enabled,
}: Readonly<{
  organizationId: string | null;
  identityKey: string | null;
  filters: McpConnectionQueryFilters;
  enabled: boolean;
}>) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.mcpGuardrails.connectionUsers.queryOptions(
      {
        organizationId: organizationId ?? '',
        identityKey: identityKey ?? '',
        ...connectionFilterInput(filters),
      },
      {
        enabled: enabled && organizationId != null && identityKey != null,
        ...SETTLE_WHILE_OFFLINE,
      }
    )
  );
}
