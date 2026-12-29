import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { useQuery } from '@tanstack/react-query';

import { type ReviewerPlatform } from '@/lib/code-reviewer-config';
import { useTRPC } from '@/lib/trpc';

/**
 * Organization Cloud Agent sandbox offers for a reviewer platform. The
 * Compute selector, the overview row, and the overview notice all call this
 * hook with the same organization and repository type, so they share one
 * query key and one cached request.
 */
export function useReviewComputeOffers({
  organizationId,
  repositoryType,
  enabled = true,
}: {
  organizationId: string | undefined;
  repositoryType: ReviewerPlatform;
  enabled?: boolean;
}) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.organizations.cloudAgentNext.getSandboxSelectionOptions.queryOptions({
      organizationId: organizationId ?? '',
      repositoryType,
      capability: 'review' as const,
    }),
    enabled: enabled && organizationId !== undefined,
  });
}

/**
 * The code-review compute billing rate for the caller (or an organization)
 * and, when supplied, a specific saved allocation.
 */
export function useCodeReviewRate({
  organizationId,
  allocation,
  enabled,
}: {
  organizationId: string | undefined;
  allocation?: SandboxAllocation;
  enabled: boolean;
}) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.computeBilling.codeReviewRate.queryOptions({
      organizationId,
      ...(allocation === undefined ? {} : { allocation }),
    }),
    enabled,
  });
}
