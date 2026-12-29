import { useQuery } from '@tanstack/react-query';

import { isPersonal, type ReviewerPlatform } from '@/lib/code-reviewer-config';
import { useTRPC } from '@/lib/trpc';

/**
 * Review-ready Cloud Agent compute offers for an organization. Personal
 * scopes never carry compute selection, so their query stays disabled.
 */
export function useReviewerComputeOptions(scope: string, platform: ReviewerPlatform) {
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
