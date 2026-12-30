import { useQuery } from '@tanstack/react-query';
import { MISSING_GITHUB_INTEGRATION_MESSAGES } from '@/lib/integrations/core/constants';
import { useTRPC } from '@/lib/trpc/utils';

/**
 * Hook for checking GitHub integration status.
 * Returns whether the integration is missing and any error message.
 */
export function useGitHubIntegration(organizationId?: string) {
  const trpc = useTRPC();

  const query = useQuery(
    trpc.platformIntegrations.listSetupStatus.queryOptions(
      organizationId ? { organizationId } : undefined
    )
  );

  const githubStatus = query.data?.find(status => status.platform === 'github');
  const workflowAvailable =
    githubStatus?.workflowAvailable ??
    Boolean(githubStatus?.installed && githubStatus?.errorMessage === undefined);
  const isIntegrationMissing = !query.isLoading && query.data !== undefined && !workflowAvailable;
  const missingMessage = organizationId
    ? MISSING_GITHUB_INTEGRATION_MESSAGES.org
    : MISSING_GITHUB_INTEGRATION_MESSAGES.user;
  const errorMessage = isIntegrationMissing
    ? (githubStatus?.errorMessage ?? missingMessage)
    : undefined;

  return {
    isLoading: query.isLoading,
    isIntegrationMissing,
    errorMessage,
  };
}
