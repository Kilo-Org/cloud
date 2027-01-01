import { dehydrate, HydrationBoundary } from '@tanstack/react-query';
import { createIntegrationDetailQueryClient } from './integration-detail-server-prefetch';

export type PrefetchedGitHubIntegrationDetailsProps = {
  organizationId?: string;
  installState?: string;
  fromApp?: boolean;
  success?: boolean;
  userConnectionSuccess?: boolean;
  error?: string;
  pendingApproval?: boolean;
  existingPendingOrg?: string;
  appReturnPath?: string;
  installStartPath?: string;
  onInstallationDetected?: () => void;
};

export async function PrefetchedGitHubIntegrationDetails(
  props: PrefetchedGitHubIntegrationDetailsProps
) {
  const { organizationId, appReturnPath } = props;
  const queryClient = await createIntegrationDetailQueryClient(async (trpc, client) => {
    if (organizationId && !appReturnPath) {
      await client.query(
        trpc.githubApps.listOrganizationInstallations.queryOptions(
          { organizationId },
          { trpc: { abortOnUnmount: true } }
        )
      );
      return;
    }
    const input = {
      ...(organizationId ? { organizationId } : {}),
      includeRepositoriesPreview: true,
    };
    await client.query(
      trpc.githubApps.getInstallation.queryOptions(input, {
        trpc: { abortOnUnmount: true },
      })
    );
  });

  const { GitHubIntegrationDetails } =
    await import('@/components/integrations/GitHubIntegrationDetails');
  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <GitHubIntegrationDetails {...props} />
    </HydrationBoundary>
  );
}
