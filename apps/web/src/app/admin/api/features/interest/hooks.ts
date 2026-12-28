'use client';

import { useTRPC } from '@/lib/trpc/utils';
import { useQuery } from '@tanstack/react-query';

// Match the server-side cache TTL so range toggles and remounts reuse fresh results.
const FEATURE_INTEREST_STALE_TIME_MS = 5 * 60 * 1000;

export function useFeatureInterest() {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.admin.featureInterest.list.queryOptions(),
    staleTime: FEATURE_INTEREST_STALE_TIME_MS,
  });
}

export function useFeatureInterestTimeline(weeks = 12) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.admin.featureInterest.timeline.queryOptions({ weeks }),
    staleTime: FEATURE_INTEREST_STALE_TIME_MS,
  });
}

export const FEATURE_INTEREST_DETAIL_PAGE_SIZE = 100;

export function useFeatureInterestDetail(
  slug: string,
  featureName?: string | null,
  limit = FEATURE_INTEREST_DETAIL_PAGE_SIZE,
  offset = 0
) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.admin.featureInterest.detail.queryOptions({
      slug,
      name: featureName,
      limit,
      offset,
    }),
    staleTime: FEATURE_INTEREST_STALE_TIME_MS,
    enabled: !!slug,
  });
}
