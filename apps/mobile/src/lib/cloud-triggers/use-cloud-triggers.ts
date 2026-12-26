/**
 * The Cloud Agent trigger reads and writes every trigger screen shares.
 *
 * One scope helper decides the input shape: no `organizationId` is the caller's
 * own triggers, and the same string switches every call to an organization's.
 * The list key is invalidated by every write that changes a row, so the list and
 * the detail screen never disagree about what a trigger is.
 */

import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useMemo } from 'react';
import { toast } from 'sonner-native';

import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import {
  hasRetentionBudget,
  reconcileFirstPage,
  stoppedAtRetentionBound,
  withInfiniteRetention,
} from '@/lib/query/infinite-retention';
import { trpcClient, useTRPC } from '@/lib/trpc';

import { type CloudTriggerListRow } from './trigger-draft';
import {
  flattenTriggerListPages,
  nextTriggerListOffset,
  TRIGGERS_LIST_PAGE_SIZE,
  TRIGGERS_LIST_REQUEST_SIZE,
} from './trigger-list-pagination';

export { TRIGGERS_LIST_PAGE_SIZE, TRIGGERS_LIST_REQUEST_SIZE };

/** Retained pages bound the cached list and the fan-out of a full refetch. */
export const TRIGGERS_LIST_MAX_PAGES = 20;

type TriggerListPage = CloudTriggerListRow[];
type TriggerListData = InfiniteData<TriggerListPage, number>;

/** The procedures' scope input: an organization, or the caller's own triggers. */
function triggerScope(organizationId: string | undefined): { organizationId?: string } {
  return organizationId === undefined ? {} : { organizationId };
}

/**
 * The list input. Every screen here manages the Cloud Agent target only, so a
 * legacy KiloClaw trigger is never listed as a row this form cannot save. The
 * rows also ask whether this viewer may write each one: the list paints a
 * switch per row, and a row the server would refuse must not offer it.
 */
function triggerListInput(organizationId: string | undefined) {
  return {
    ...triggerScope(organizationId),
    targetType: 'cloud_agent' as const,
    withEditability: true,
  };
}

/**
 * Build the offset-paged infinite-query options for the triggers list. Kept as
 * a pure builder so the paging contract is testable without mounting the hook.
 *
 * Deliberately not tRPC's `infiniteQueryOptions`: it injects `{ cursor }`, which
 * this `limit`/`offset` schema does not read, and its infinite key helpers only
 * exist for cursor procedures. The procedure's query key still sits under the
 * list path, so mutations and route refreshes invalidate the list by path.
 *
 * The server accepts up to 101 rows per request. Asking for one past the page
 * size tells the next-page calculation whether more rows exist without adding a
 * total or cursor to the response.
 */
export function buildTriggerListQueryOptions(
  trpc: ReturnType<typeof useTRPC>,
  organizationId: string | undefined,
  enabled: boolean
) {
  const input = triggerListInput(organizationId);
  return withInfiniteRetention(
    {
      queryKey: trpc.webhookTriggers.list.queryKey(input),
      initialPageParam: 0,
      enabled,
      queryFn: ({
        pageParam,
        signal,
      }: {
        pageParam: number;
        signal?: AbortSignal;
      }): Promise<TriggerListPage> =>
        trpcClient.webhookTriggers.list.query(
          {
            ...input,
            limit: TRIGGERS_LIST_REQUEST_SIZE,
            offset: pageParam,
          },
          { signal }
        ),
      getNextPageParam: (
        lastPage: TriggerListPage,
        pages: TriggerListPage[],
        lastPageParam: number
      ) =>
        hasRetentionBudget(pages.length, TRIGGERS_LIST_MAX_PAGES)
          ? nextTriggerListOffset(lastPage, lastPageParam)
          : undefined,
    },
    TRIGGERS_LIST_MAX_PAGES
  );
}

/**
 * Whether the retention bound stopped the list while the server still had more
 * rows: the last loaded page explains the probe row it still carried.
 */
export function isTriggerListRetentionLimited(pages: readonly TriggerListPage[]): boolean {
  const lastPage = pages.at(-1);
  return (
    lastPage !== undefined &&
    stoppedAtRetentionBound(
      pages.length,
      lastPage.length > TRIGGERS_LIST_PAGE_SIZE,
      TRIGGERS_LIST_MAX_PAGES
    )
  );
}

export function useCloudTriggers(organizationId: string | undefined, enabled: boolean) {
  const trpc = useTRPC();
  const query = useInfiniteQuery(buildTriggerListQueryOptions(trpc, organizationId, enabled));
  const pages = query.data?.pages;
  const data = useMemo(
    () => (pages === undefined ? undefined : flattenTriggerListPages(pages)),
    [pages]
  );
  const isRetentionLimited = pages !== undefined && isTriggerListRetentionLimited(pages);
  return { ...query, data, isRetentionLimited };
}

export function useCloudTrigger(
  triggerId: string,
  organizationId: string | undefined,
  enabled: boolean
) {
  const trpc = useTRPC();
  return useQuery(
    trpc.webhookTriggers.get.queryOptions(
      { triggerId, ...triggerScope(organizationId) },
      // A trigger whose configuration the worker answers 404 for has no retry
      // that helps: the screen shows its own not-found state instead.
      { enabled, retry: false }
    )
  );
}

export function useTriggerDeliveries(
  triggerId: string,
  organizationId: string | undefined,
  enabled: boolean
) {
  const trpc = useTRPC();
  return useQuery(
    trpc.webhookTriggers.listRequests.queryOptions(
      { triggerId, limit: 20, ...triggerScope(organizationId) },
      { enabled }
    )
  );
}

/**
 * The writes. Each mutation settles the list so a changed row is the one the
 * server holds, and the delete also drops the detail read so a deleted trigger
 * cannot render from cache when its screen is revisited.
 *
 * `update` is optimistic on the list only for the active switch: that is one
 * boolean the server echoes, so the switch answers the tap at once and rolls
 * back when the write fails. Every other edit reloads the row from the server.
 */
export function useTriggerMutations(triggerId: string | null, organizationId: string | undefined) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const scope = triggerScope(organizationId);
  const listKey = trpc.webhookTriggers.list.queryKey(triggerListInput(organizationId));
  // One key per list, so a rollback knows whether a newer toggle has landed since.
  const listGenerationKey = `webhook-triggers-list:${organizationId ?? 'personal'}`;

  const settleList = () => {
    void reconcileFirstPage(queryClient, trpc.webhookTriggers.list.pathFilter().queryKey);
  };

  const setActive = useMutation(
    trpc.webhookTriggers.update.mutationOptions({
      onMutate: async input => {
        await queryClient.cancelQueries({ queryKey: listKey });
        const generation = nextMutationGeneration(listGenerationKey);
        const previous = queryClient.getQueryData<TriggerListData>(listKey);
        queryClient.setQueryData<TriggerListData>(listKey, data =>
          data === undefined
            ? data
            : {
                ...data,
                pages: data.pages.map(page =>
                  page.map(row =>
                    row.triggerId === input.triggerId
                      ? { ...row, isActive: input.isActive ?? row.isActive }
                      : row
                  )
                ),
              }
        );
        return { generation, previous };
      },
      // A failed toggle restores only the snapshot it took: a newer toggle's own
      // write stays in the cache instead of being rolled back to an older list.
      onError: (error, _input, context) => {
        if (
          context &&
          isLatestMutationGeneration(listGenerationKey, context.generation) &&
          context.previous !== undefined
        ) {
          queryClient.setQueryData<TriggerListData>(listKey, context.previous);
        }
        toast.error(error.message);
      },
      onSettled: settleList,
    })
  );

  const remove = useMutation(
    trpc.webhookTriggers.delete.mutationOptions({
      onSuccess: () => {
        if (triggerId !== null) {
          queryClient.removeQueries({
            queryKey: trpc.webhookTriggers.get.queryKey({ triggerId, ...scope }),
          });
        }
        void queryClient.invalidateQueries(trpc.webhookTriggers.listRequests.pathFilter());
        settleList();
      },
      onError: error => toast.error(error.message),
    })
  );

  const invoke = useMutation(
    trpc.webhookTriggers.invoke.mutationOptions({
      onSuccess: () => {
        announcingToast.success(i18n.t('cloudAgent.triggers.runStarted'));
        void queryClient.invalidateQueries(trpc.webhookTriggers.listRequests.pathFilter());
      },
      onError: error => toast.error(error.message),
    })
  );

  return { setActive, remove, invoke };
}
