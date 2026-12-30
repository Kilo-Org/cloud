import { Suspense } from 'react';
import { dehydrate, HydrationBoundary } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { PageContainer } from '@/components/layouts/PageContainer';
import { OrganizationByPageLayout } from '@/components/organizations/OrganizationByPageLayout';
import { getServerComponentAuth } from '@/lib/auth/server-component-auth';
import { createReviewDetailQueryClient } from '@/lib/code-reviews/prefetch-review-detail';
import { CodeReviewDetailClient } from '@/app/(app)/code-reviews/[reviewId]/CodeReviewDetailClient';

async function OrgCodeReviewDetailContent({ reviewId }: { reviewId: string }) {
  // Only prefetch after OrganizationByPageLayout authorizes the organization.
  // The layout already resolved request auth, so reuse the React-cached lookup.
  const auth = await getServerComponentAuth();
  const queryClient = await createReviewDetailQueryClient(reviewId, { resolvedAuth: auth });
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
      render={() => (
        <Suspense
          fallback={
            <PageContainer>
              <div
                className="flex items-center justify-center py-20"
                aria-busy="true"
                aria-label="Loading code review"
              >
                <Loader2 className="text-muted-foreground h-8 w-8 animate-spin" />
              </div>
            </PageContainer>
          }
        >
          <OrgCodeReviewDetailContent reviewId={reviewId} />
        </Suspense>
      )}
    />
  );
}
