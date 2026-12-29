import { useQuery } from '@tanstack/react-query';

import { type ReviewerPlatform } from '@/lib/code-reviewer-config';
import { useTRPC } from '@/lib/trpc';

/**
 * Organization review compute offers. Reads the same Cloud Agent sandbox
 * selection query as the web Code Reviewer settings, filtered to review-ready
 * offers for the requested repository type.
 */
export function useReviewComputeOptions(organizationId: string, platform: ReviewerPlatform) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.cloudAgentNext.getSandboxSelectionOptions.queryOptions({
      organizationId,
      repositoryType: platform,
      capability: 'review',
    })
  );
}
