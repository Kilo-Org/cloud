import { dehydrate, HydrationBoundary } from '@tanstack/react-query';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { createReviewDetailQueryClient } from '@/lib/code-reviews/prefetch-review-detail';
import { CodeReviewDetailClient } from '@/app/(app)/code-reviews/[reviewId]/CodeReviewDetailClient';

async function OrgCodeReviewDetailContent({ reviewId }: { reviewId: string }) {
  // Only prefetch after OrganizationByPageLayout authorizes the organization.
  const queryClient = await createReviewDetailQueryClient(reviewId);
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
