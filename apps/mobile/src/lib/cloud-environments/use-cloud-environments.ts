/**
 * The cloud environments list read, scoped to the caller's own environments or
 * to an organization's. One helper decides the input shape so personal and
 * organization scopes stay apart.
 */

import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useQuery } from '@tanstack/react-query';

import { useTRPC } from '@/lib/trpc';

/** One row of `cloudEnvironments.listAll`, a v1 or v2 environment summary. */
export type CloudEnvironmentSummaryRow =
  inferRouterOutputs<MobileRouter>['cloudEnvironments']['listAll'][number];

/** The procedures' scope input: an organization, or the caller's own environments. */
function environmentScopeInput(organizationId: string | undefined): {
  organizationId?: string;
} {
  return organizationId === undefined ? {} : { organizationId };
}

/** The repository names of an environment row, for v1 and v2 summaries alike. */
function environmentRepositoryNames(environment: CloudEnvironmentSummaryRow): string[] {
  if ('repositories' in environment) {
    return environment.repositories.map(repository => repository.repoFullName);
  }
  return 'repoFullName' in environment ? [environment.repoFullName] : [];
}

/** One line of repository names for an environment row. */
export function environmentRepositoryLabel(environment: CloudEnvironmentSummaryRow): string {
  return environmentRepositoryNames(environment).join(', ');
}

export function useCloudEnvironments(organizationId: string | undefined, enabled: boolean) {
  const trpc = useTRPC();
  return useQuery(
    trpc.cloudEnvironments.listAll.queryOptions(environmentScopeInput(organizationId), { enabled })
  );
}
