import { dehydrate, HydrationBoundary } from '@tanstack/react-query';
import { createIntegrationDetailQueryClient } from './integration-detail-server-prefetch';

export type PrefetchedGitLabIntegrationDetailsProps = {
  organizationId?: string;
  success?: boolean;
  error?: string;
  canManage?: boolean;
  connectPath?: string;
  shell?: boolean;
};

export async function PrefetchedGitLabIntegrationDetails(
  props: PrefetchedGitLabIntegrationDetailsProps
) {
  const { organizationId } = props;
  const queryClient = await createIntegrationDetailQueryClient(async (trpc, client) => {
    const input = organizationId ? { organizationId } : undefined;
    await client.query(
      trpc.gitlab.getInstallation.queryOptions(input, { trpc: { abortOnUnmount: true } })
    );
  });

  const { GitLabIntegrationDetails } =
    await import('@/components/integrations/GitLabIntegrationDetails');
  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <GitLabIntegrationDetails {...props} />
    </HydrationBoundary>
  );
}
