import { useQuery } from '@tanstack/react-query';

import { isPersonal, type ReviewerPlatform } from '@/lib/code-reviewer-config';
import { useTRPC } from '@/lib/trpc';

/**
 * The organization's review-ready Cloud Agent sandbox offers. Personal scopes
 * never send this organization-only read; the disabled query keeps the hook
 * order stable.
 */
export function useReviewerCompute(scope: string, platform: ReviewerPlatform) {
  const trpc = useTRPC();
  const personal = isPersonal(scope);
  const query = useQuery({
    ...trpc.organizations.cloudAgentNext.getSandboxSelectionOptions.queryOptions({
      organizationId: scope,
      repositoryType: platform,
      capability: 'review',
    }),
    enabled: !personal,
  });
  return {
    ...query,
    capabilities: personal ? undefined : query.data,
  };
}
