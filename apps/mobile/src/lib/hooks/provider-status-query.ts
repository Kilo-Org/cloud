// Single source for provider status query construction and scope routing.
//
// GitLab status reads exist for both the personal and organization scopes;
// Bitbucket readiness is organization-only. A scope that names no organization
// (null, undefined, blank, or the personal marker) must route the same way on
// every surface: personal GitLab, no Bitbucket readiness read.

import { PERSONAL_SCOPE } from '@/lib/code-reviewer-config';
import { type useTRPC } from '@/lib/trpc';

type ProviderStatusTrpc = ReturnType<typeof useTRPC>;

/**
 * The organization a provider status read addresses, or null when the scope is
 * personal/no-organization. Blank ids normalize to null so they never enable an
 * organization query with an invalid id.
 */
export function providerStatusOrganizationId(scope: string | null | undefined): string | null {
  if (scope === null || scope === undefined) {
    return null;
  }
  const trimmed = scope.trim();
  if (trimmed === '' || trimmed === PERSONAL_SCOPE) {
    return null;
  }
  return trimmed;
}

export function personalGitLabStatusQueryOptions(trpc: ProviderStatusTrpc) {
  return trpc.personalReviewAgent.getGitLabStatus.queryOptions();
}

export function organizationGitLabStatusQueryOptions(
  trpc: ProviderStatusTrpc,
  organizationId: string
) {
  return trpc.organizations.reviewAgent.getGitLabStatus.queryOptions({ organizationId });
}

export function organizationBitbucketReadinessQueryOptions(
  trpc: ProviderStatusTrpc,
  organizationId: string
) {
  return trpc.organizations.reviewAgent.getBitbucketReadiness.queryOptions({ organizationId });
}
