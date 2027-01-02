import { dehydrate, HydrationBoundary } from '@tanstack/react-query';
import { createIntegrationDetailQueryClient } from './integration-detail-server-prefetch';

export async function PrefetchedBitbucketIntegrationDetails({
  organizationId,
  error,
}: {
  organizationId: string;
  error?: string;
}) {
  const queryClient = await createIntegrationDetailQueryClient(async (trpc, client) => {
    await client.query(
      trpc.organizations.bitbucket.getStatus.queryOptions(
        { organizationId, includeRepositoriesPreview: true },
        { trpc: { abortOnUnmount: true } }
      )
    );
  });

  const { BitbucketIntegrationDetails } =
    await import('@/components/integrations/BitbucketIntegrationDetails');
  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <BitbucketIntegrationDetails organizationId={organizationId} error={error} />
    </HydrationBoundary>
  );
}
