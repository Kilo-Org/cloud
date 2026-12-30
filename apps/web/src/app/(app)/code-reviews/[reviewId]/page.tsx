import { dehydrate, HydrationBoundary } from '@tanstack/react-query';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import { createReviewDetailQueryClient } from '@/lib/code-reviews/prefetch-review-detail';
import { CodeReviewDetailClient } from './CodeReviewDetailClient';

export default async function CodeReviewDetailPage({
  params,
}: {
  params: Promise<{ reviewId: string }>;
}) {
  const { reviewId } = await params;
  const { auth } = await getServerComponentUserOrRedirect(
    `/users/sign_in?callbackPath=/code-reviews/${reviewId}`
  );
  // Seed the detail and stream metadata queries so the review and stream render
  // on first paint instead of after chained client round trips. A failed or slow
  // prefetch is non-fatal: the client queries still fetch and retry.
  const queryClient = await createReviewDetailQueryClient(reviewId, { resolvedAuth: auth });

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <CodeReviewDetailClient reviewId={reviewId} />
    </HydrationBoundary>
  );
}
