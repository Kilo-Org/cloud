import { useQuery } from '@tanstack/react-query';

import { isPersonal } from '@/lib/code-reviewer-config';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';

export type ReviewComputeRepositoryType = 'github' | 'gitlab' | 'bitbucket';

/**
 * Review-ready Cloud Agent compute offers for an organization. Personal scopes
 * never query this org-bound procedure, and review settings read the same
 * capability the save path validates against.
 */
export function useReviewComputeOffers(
  scope: string,
  repositoryType: ReviewComputeRepositoryType,
  enabled = true
) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.organizations.cloudAgentNext.getSandboxSelectionOptions.queryOptions({
      organizationId: scope,
      repositoryType,
      capability: 'review',
    }),
    enabled: enabled && !isPersonal(scope),
    ...SETTLE_WHILE_OFFLINE,
  });
}
