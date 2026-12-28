import { useQuery } from '@tanstack/react-query';

import { isPersonal } from '@/lib/code-reviewer-config';
import { useTRPC } from '@/lib/trpc';

/**
 * Review-ready compute allocations for an organization's Code Reviewer.
 *
 * The offers come from the same organization-bound Cloud Agent procedure the
 * web picker reads, with `capability: 'review'` so eligibility (BYOC
 * enrollment, provider review tools) has one server owner. Personal scopes
 * never send the request: compute selection is organization-only.
 */
export function useReviewerComputeOptions(scope: string) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.organizations.cloudAgentNext.getSandboxSelectionOptions.queryOptions({
      organizationId: scope,
      capability: 'review',
    }),
    enabled: !isPersonal(scope),
  });
}
