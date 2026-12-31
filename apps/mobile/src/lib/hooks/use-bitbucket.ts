import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { repositoryProviderQueryKey } from '@/lib/cloud-agent-repository-query';
import { isPersonal } from '@/lib/code-reviewer-config';
import {
  organizationBitbucketReadinessQueryOptions,
  providerStatusOrganizationId,
} from '@/lib/hooks/provider-status-query';
import { orgAuditLogQueryKey } from '@/lib/hooks/use-org-billing-queries';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { trpcClient, useTRPC } from '@/lib/trpc';

// Bitbucket is org-only, so unlike the GitHub/GitLab status hooks there is no
// personal-vs-org split here.

type BitbucketTrpc = ReturnType<typeof useTRPC>;

/**
 * Every read an organization's Bitbucket connection change can make stale: the
 * reviewer readiness the code-reviewer screens show, the repository lists the
 * new session form picks from (both the cached and force-fresh keys), the
 * integration status the manage surfaces read, and the hub's setup rows.
 */
export function bitbucketInvalidationKeys(
  trpc: BitbucketTrpc,
  organizationId: string,
  { includeSetupStatus = true }: { includeSetupStatus?: boolean } = {}
) {
  return [
    trpc.organizations.reviewAgent.getBitbucketReadiness.queryKey({ organizationId }),
    repositoryProviderQueryKey({
      trpc,
      provider: 'bitbucket',
      organizationId,
      forceRefresh: false,
    }),
    repositoryProviderQueryKey({
      trpc,
      provider: 'bitbucket',
      organizationId,
      forceRefresh: true,
    }),
    trpc.organizations.bitbucket.getStatus.queryKey({ organizationId }),
    ...(includeSetupStatus
      ? [trpc.platformIntegrations.listSetupStatus.queryKey({ organizationId })]
      : []),
  ];
}

function useBitbucketRefresh(scope: string) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const keys = bitbucketInvalidationKeys(trpc, scope);
  return () => Promise.all(keys.map(queryKey => queryClient.invalidateQueries({ queryKey })));
}

export function useBitbucketReadiness(scope: string, enabled = true) {
  const trpc = useTRPC();
  const organizationId = providerStatusOrganizationId(scope);
  return useQuery({
    ...organizationBitbucketReadinessQueryOptions(trpc, organizationId ?? scope),
    enabled: enabled && organizationId !== null,
  });
}

/**
 * The organization's Bitbucket integration record, for the id a native
 * disconnect names. The hub's setup-status read reports whether a workspace is
 * installed but never the integration row itself.
 */
export function useBitbucketIntegrationStatus(scope: string | undefined, enabled = true) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.organizations.bitbucket.getStatus.queryOptions({ organizationId: scope ?? '' }),
    enabled: enabled && scope !== undefined && !isPersonal(scope),
  });
}

/** Connects a workspace the organization has no integration for yet. */
export function useConnectBitbucket(scope: string) {
  const refresh = useBitbucketRefresh(scope);
  const queryClient = useQueryClient();
  return useMutation({
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    mutationFn: (vars: { accessToken: string }) =>
      trpcClient.organizations.bitbucket.connect.mutate({
        organizationId: scope,
        accessToken: vars.accessToken,
      }),
    // A connect writes an organization audit row, so the log's page one is
    // refreshed for the next open.
    onSuccess: async () => {
      await refresh();
      if (!isPersonal(scope)) {
        await reconcileFirstPage(queryClient, orgAuditLogQueryKey(scope));
      }
    },
  });
}

/**
 * Replaces the token of an existing integration. `connect` refuses a second
 * integration for the same organization, so an integration whose token was
 * rejected or lost a permission is repaired here instead.
 */
export function useReplaceBitbucketToken(scope: string) {
  const refresh = useBitbucketRefresh(scope);
  const queryClient = useQueryClient();
  return useMutation({
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    mutationFn: (vars: { integrationId: string; accessToken: string }) =>
      trpcClient.organizations.bitbucket.replaceToken.mutate({
        organizationId: scope,
        integrationId: vars.integrationId,
        accessToken: vars.accessToken,
      }),
    // A token rotation writes an organization audit row, like the connect.
    onSuccess: async () => {
      await refresh();
      if (!isPersonal(scope)) {
        await reconcileFirstPage(queryClient, orgAuditLogQueryKey(scope));
      }
    },
  });
}

/** Re-reads the workspace's repositories when the saved token still works. */
export function useRefreshBitbucketRepositories(scope: string) {
  const refresh = useBitbucketRefresh(scope);
  return useMutation({
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    mutationFn: (vars: { integrationId: string }) =>
      trpcClient.organizations.bitbucket.refreshRepositories.mutate({
        organizationId: scope,
        integrationId: vars.integrationId,
      }),
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    onSuccess: () => refresh(),
  });
}

/**
 * Chooses the Bitbucket workspace an OAuth authorization will use. Only the
 * organization member who authorized the OAuth connection can select it, which
 * the server enforces; the client names the chosen workspace's uuid and slug.
 */
export function useSelectBitbucketWorkspace(scope: string) {
  const refresh = useBitbucketRefresh(scope);
  return useMutation({
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    mutationFn: (vars: { workspaceUuid: string; workspaceSlug: string }) =>
      trpcClient.organizations.bitbucket.selectWorkspace.mutate({
        organizationId: scope,
        workspaceUuid: vars.workspaceUuid,
        workspaceSlug: vars.workspaceSlug,
      }),
    // A workspace selection changes the integration row without writing an
    // organization audit row, so only the connection reads are refreshed.
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    onSuccess: () => refresh(),
  });
}

/** Disconnects the organization's Bitbucket OAuth connection. */
export function useDisconnectBitbucket(scope: string) {
  const refresh = useBitbucketRefresh(scope);
  return useMutation({
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    mutationFn: (vars: { integrationId: string }) =>
      trpcClient.organizations.bitbucket.disconnect.mutate({
        organizationId: scope,
        integrationId: vars.integrationId,
      }),
    // A disconnect deletes the integration without writing an organization
    // audit row, so only the connection reads are refreshed.
    // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
    onSuccess: () => refresh(),
  });
}
