import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import { useTRPC } from '@/lib/trpc';
import { buildReviewListQueryKey, reconcileReviewListFirstPage } from './use-code-reviews';

export { reconcileReviewListFirstPage };

export function useReviewListFirstPageRefresh(scope: string): () => Promise<void> {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const listKey = useMemo<readonly unknown[]>(
    () => buildReviewListQueryKey(trpc, scope),
    [trpc, scope]
  );
  return useCallback(
    () => reconcileReviewListFirstPage(queryClient, listKey, scope),
    [queryClient, listKey, scope]
  );
}
