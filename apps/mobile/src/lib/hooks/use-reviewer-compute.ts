import { useQuery } from '@tanstack/react-query';

import { isPersonal, type ReviewerPlatform } from '@/lib/code-reviewer-config';
import { useTRPC } from '@/lib/trpc';

/**
 * The organization's review-ready compute offers. Personal scopes never have
 * compute selection, so their query stays disabled and sends no request.
 */
export function useReviewerCompute(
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
