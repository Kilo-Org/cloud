import { useQuery } from '@tanstack/react-query';

import { isPersonal, type ReviewerPlatform } from '@/lib/code-reviewer-config';
import { useTRPC } from '@/lib/trpc';

/**
 * Review-capable compute offers for an organization's Code Reviewer settings.
 * The query is organization-only and runs only when the caller says the
 * provider is connected and the review config has loaded.
 */
export function useReviewerComputeOffers(
  scope: string,
  platform: ReviewerPlatform,
  { enabled = true }: { enabled?: boolean } = {}
) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.organizations.cloudAgentNext.getSandboxSelectionOptions.queryOptions({
      organizationId: scope,
      repositoryType: platform,
      capability: 'review',
    }),
    enabled: enabled && !isPersonal(scope),
  });
}
