// Provider-aware connection check for the PR-review connect gate.
//
// `useCheckGitHubConnection` stays the GitHub arm (it refetches the GitHub
// App user authorization and invalidates `githubPrReview`). GitLab and
// Bitbucket have no per-user GitHub authorization to check — their
// connectivity is the integration status the s4 endpoints expose
// (`getGitLabStatus` personal + org, `getBitbucketReadiness` org), so this
// hook force-refetches that status and reconciles the matching `providerReview`
// queries once the provider answers connected.

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner-native';

import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { useTRPC } from '@/lib/trpc';

type ProviderConnectionPlatform = 'gitlab' | 'bitbucket';

export type ProviderConnectionScope = {
  platform: ProviderConnectionPlatform;
  organizationId: string | null;
};

export type CheckProviderConnectionInput = ProviderConnectionScope;

function normalizedScopeOrganizationId(organizationId: string | null): string | undefined {
  return organizationId === null || organizationId === '' ? undefined : organizationId;
}

function matchesOrganizationId(value: unknown, expected: string | undefined): boolean {
  if (value === null || value === undefined || value === '') {
    return expected === undefined;
  }
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- cached tRPC input records carry unknown organization values at this key boundary.
  return typeof value === 'string' && value === expected;
}

/**
 * Whether a cached `providerReview` query belongs to the given provider and
 * organization scope. Reads the tRPC meta input segment directly instead of
 * parsing every cached entry; `null`, empty, and omitted organization ids all
 * name the personal scope.
 */
export function matchesProviderConnectionScope(
  queryKey: readonly unknown[],
  scope: ProviderConnectionScope
): boolean {
  if (!Array.isArray(queryKey) || queryKey.length < 2) {
    return false;
  }
  const meta = queryKey[1];
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- query keys are heterogeneous arrays of path strings and tRPC meta records, so object-vs-primitive cannot be narrowed statically.
  if (typeof meta !== 'object' || meta === null) {
    return false;
  }
  const input = (meta as { input?: unknown }).input;
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- tRPC input records carry unknown values at this cached-key boundary.
  if (typeof input !== 'object' || input === null) {
    return false;
  }
  const { platform, organizationId } = input as {
    platform?: unknown;
    organizationId?: unknown;
  };
  return (
    platform === scope.platform &&
    matchesOrganizationId(organizationId, normalizedScopeOrganizationId(scope.organizationId))
  );
}

/**
 * What the check learned. `connected` is whether the provider answered a live
 * connection; `instanceUrl` is the GitLab instance that connection serves, so
 * the caller can tell a connection to *another* instance from one that can
 * read the opened merge request — the same comparison the review read makes on
 * the server. Bitbucket Cloud has one host, so its answer never carries one.
 */
export type ProviderConnectionStatus = {
  readonly connected: boolean;
  readonly instanceUrl: string | null;
};

/**
 * Force-fresh provider connection check. Bitbucket Cloud is
 * organization-context only, so a personal scope has nothing to check and
 * the mutation reports not-connected without a call.
 */
export function useCheckProviderConnection() {
  const queryClient = useQueryClient();
  const trpc = useTRPC();

  const fetchProviderStatus = async (
    input: CheckProviderConnectionInput
  ): Promise<ProviderConnectionStatus> => {
    if (input.platform === 'gitlab') {
      if (input.organizationId) {
        const status = await queryClient.query({
          ...trpc.organizations.reviewAgent.getGitLabStatus.queryOptions({
            organizationId: input.organizationId,
          }),
          staleTime: 0,
        });
        return {
          connected: status.connected,
          instanceUrl: status.integration?.instanceUrl ?? null,
        };
      }
      const status = await queryClient.query({
        ...trpc.personalReviewAgent.getGitLabStatus.queryOptions(),
        staleTime: 0,
      });
      return {
        connected: status.connected,
        instanceUrl: status.integration?.instanceUrl ?? null,
      };
    }
    if (!input.organizationId) {
      return { connected: false, instanceUrl: null };
    }
    const status = await queryClient.query({
      ...trpc.organizations.reviewAgent.getBitbucketReadiness.queryOptions({
        organizationId: input.organizationId,
      }),
      staleTime: 0,
    });
    // Bitbucket Cloud is a single host, so there is no instance to name.
    return { connected: status.connected, instanceUrl: null };
  };

  return useMutation({
    mutationFn: async (input: CheckProviderConnectionInput) => {
      const status = await fetchProviderStatus(input);
      if (status.connected) {
        await reconcileFirstPage(queryClient, trpc.providerReview.pathFilter().queryKey, {
          predicate: query => matchesProviderConnectionScope(query.queryKey, input),
        });
      }
      return status;
    },
    onError: error => {
      toast.error(error.message);
    },
  });
}
