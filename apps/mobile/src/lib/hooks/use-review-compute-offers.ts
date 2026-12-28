import { useQuery } from '@tanstack/react-query';

import { isPersonal, type ReviewerPlatform } from '@/lib/code-reviewer-config';
import { useTRPC } from '@/lib/trpc';

/**
 * Organization Code Reviewer compute offers. Personal scopes never query
 * sandbox selection offers: the query stays disabled so no request is sent.
 */
export function useReviewComputeOffers(scope: string, platform: ReviewerPlatform) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.organizations.cloudAgentNext.getSandboxSelectionOptions.queryOptions({
      organizationId: scope,
      repositoryType: platform,
      capability: 'review',
    }),
    enabled: !isPersonal(scope),
  });
}
