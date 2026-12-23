import { useQuery } from '@tanstack/react-query';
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
  const isIntegrationMissing =
    !query.isLoading && query.data !== undefined && !githubStatus?.installed;

  return {
    isLoading: query.isLoading,
    isIntegrationMissing,
    errorMessage: undefined as string | undefined,
  };
}
