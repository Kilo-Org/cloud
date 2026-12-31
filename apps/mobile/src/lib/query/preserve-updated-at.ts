import { type QueryClient, type QueryKey } from '@tanstack/react-query';

/**
 * Writes an optimistic patch or rollback without advancing `dataUpdatedAt`.
 *
 * `setQueryData` stamps the cache entry as if it had just been fetched, but
 * these mutation writes only change member/settings fields and leave the
 * organization's parent link untouched. `useOrgParentLink` compares the list
 * and membership `dataUpdatedAt` to pick the fresher parent link, so stamping
 * an unrelated write could make a stale cached parent id look newer than a
 * fresher real fetch in the other cache entry.
 */
export function setDataPreservingUpdatedAt<T>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  {
    update,
    updatedAt,
  }: {
    update: (old: T | undefined) => T | undefined;
    updatedAt: number | undefined;
  }
) {
  if (updatedAt === undefined) {
    queryClient.setQueryData<T>(queryKey, update);
    return;
  }
  queryClient.setQueryData<T>(queryKey, update, { updatedAt });
}
