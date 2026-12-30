import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';

import { PrReviewEntryScreen } from '@/components/pr-review/pr-review-entry-screen';
import { useRouteForegroundRefresh } from '@/lib/hooks/use-route-foreground-refresh';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { useTRPC } from '@/lib/trpc';

/**
 * The provider-neutral PR-review inbox. It serves all three providers at once,
 * so it mounts no provider gate: a pasted GitLab or Bitbucket link must work for
 * a reader with no GitHub connection, and the gate on any one connection would
 * lock out the other two. The provider gates belong to each detail route.
 */
export default function PrReviewIndexRoute() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  // Refreshing the route reconciles page one of each inbox instead of
  // invalidating the whole namespace, which would re-request every retained
  // page and every detail query sharing the prefix.
  const refresh = useCallback(async () => {
    await Promise.all([
      reconcileFirstPage(queryClient, trpc.githubPrReview.listInbox.pathFilter().queryKey),
      reconcileFirstPage(queryClient, trpc.providerReview.listInbox.pathFilter().queryKey),
    ]);
  }, [queryClient, trpc]);
  // The keys stay the route's render-recovery scope even with `onRefresh`.
  useRouteForegroundRefresh([[['githubPrReview']], [['providerReview']]], {
    onRefresh: refresh,
  });
  return <PrReviewEntryScreen />;
}
