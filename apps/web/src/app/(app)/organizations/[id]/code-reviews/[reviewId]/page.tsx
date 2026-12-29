import { dehydrate, HydrationBoundary } from '@tanstack/react-query';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { getServerComponentAuth } from '@/lib/auth/server-component-auth';
import { createReviewDetailQueryClient } from '@/lib/code-reviews/prefetch-review-detail';
import { CodeReviewDetailClient } from '@/app/(app)/code-reviews/[reviewId]/CodeReviewDetailClient';

async function OrgCodeReviewDetailContent({ reviewId }: { reviewId: string }) {
  // Only prefetch after OrganizationByPageLayout authorizes the organization.
  // getServerComponentAuth is request-cached, so this reuses the identity the
  // layout already resolved instead of authenticating again.
  const auth = await getServerComponentAuth();
  const queryClient = await createReviewDetailQueryClient(reviewId, auth);
  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <CodeReviewDetailClient reviewId={reviewId} />
    </HydrationBoundary>
  );
}

export default async function OrgCodeReviewDetailPage({
  params,
}: {
  params: Promise<{ id: string; reviewId: string }>;
}) {
  const { reviewId } = await params;

  return (
    <OrganizationByPageLayout
      params={params}
      render={() => <OrgCodeReviewDetailContent reviewId={reviewId} />}
    />
  );
}
