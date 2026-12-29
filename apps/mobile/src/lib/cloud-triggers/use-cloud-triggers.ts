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

import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { hasRetentionBudget, withInfiniteRetention } from '@/lib/query/infinite-retention';
import { trpcClient, useTRPC } from '@/lib/trpc';

import { type CloudTriggerListRow } from './trigger-draft';

/** The procedures' scope input: an organization, or the caller's own triggers. */
function triggerScope(organizationId: string | undefined): { organizationId?: string } {
  return organizationId === undefined ? {} : { organizationId };
}

/** Rows requested per page; the server accepts the same bound. */
export const CLOUD_TRIGGER_LIST_PAGE_SIZE = 50;

/** Retained pages; the bound refuses the next page rather than dropping the newest. */
const CLOUD_TRIGGER_LIST_MAX_PAGES = 5;

/**
 * The list input. Every screen here manages the Cloud Agent target only, so a
 * legacy KiloClaw trigger is never listed as a row this form cannot save. The
 * rows also ask whether this viewer may write each one: the list paints a
 * switch per row, and a row the server would refuse must not offer it.
 */
export function cloudTriggerListInput(organizationId: string | undefined, offset: number) {
  return {
    ...triggerScope(organizationId),
    targetType: 'cloud_agent' as const,
    withEditability: true,
    limit: CLOUD_TRIGGER_LIST_PAGE_SIZE,
    offset,
  };
}

export function useCloudTriggers(organizationId: string | undefined, enabled: boolean) {
  const trpc = useTRPC();
  // The procedure pages by offset, so the query is built explicitly rather than
  // through `infiniteQueryOptions`, which injects a `cursor` input this schema
  // does not read. The key keeps the `webhookTriggers.list` prefix so writes
  // that invalidate the path still settle every retained page.
  return useInfiniteQuery(
    withInfiniteRetention(
      {
        queryKey: trpc.webhookTriggers.list.queryKey(cloudTriggerListInput(organizationId, 0)),
        initialPageParam: 0,
        queryFn: ({ pageParam, signal }: { pageParam: number; signal: AbortSignal }) =>
          trpcClient.webhookTriggers.list.query(cloudTriggerListInput(organizationId, pageParam), {
            signal,
          }),
        // The list reaches its retention bound by refusing the next page, so
        // every loaded page stays cached and the starting page remains reachable.
        getNextPageParam: (
          lastPage: CloudTriggerListRow[],
          pages: CloudTriggerListRow[][],
          lastPageParam: number
        ) =>
          hasRetentionBudget(pages.length, CLOUD_TRIGGER_LIST_MAX_PAGES) &&
          lastPage.length >= CLOUD_TRIGGER_LIST_PAGE_SIZE
            ? lastPageParam + lastPage.length
            : undefined,
        // A page-one reconcile owns remount and reconnect; React Query's own
        // refetch would request every retained page instead.
        refetchOnMount: false,
        refetchOnReconnect: false,
        enabled,
      },
      CLOUD_TRIGGER_LIST_MAX_PAGES
    )
  );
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
  const listKey = trpc.webhookTriggers.list.queryKey(cloudTriggerListInput(organizationId, 0));
  // One key per list, so a rollback knows whether a newer toggle has landed since.
  const listGenerationKey = `webhook-triggers-list:${organizationId ?? 'personal'}`;

  const settleList = () => {
    void queryClient.invalidateQueries(trpc.webhookTriggers.list.pathFilter());
  };

  const setActive = useMutation(
    trpc.webhookTriggers.update.mutationOptions({
      onMutate: async input => {
        await queryClient.cancelQueries({ queryKey: listKey });
        const generation = nextMutationGeneration(listGenerationKey);
        const previousRow = queryClient
          .getQueryData<InfiniteData<CloudTriggerListRow[]>>(listKey)
          ?.pages.flat()
          .find(row => row.triggerId === input.triggerId);
        queryClient.setQueryData<InfiniteData<CloudTriggerListRow[]>>(listKey, data =>
          data === undefined
            ? undefined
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
        return { generation, previousIsActive: previousRow?.isActive };
      },
      // A failed toggle restores only the toggled row's previous value in the
      // current pages: a newer toggle's own write and pages fetched while the
      // toggle was in flight both survive the rollback.
      onError: (error, input, context) => {
        if (
          context &&
          isLatestMutationGeneration(listGenerationKey, context.generation) &&
          context.previousIsActive !== undefined
        ) {
          const previousIsActive = context.previousIsActive;
          queryClient.setQueryData<InfiniteData<CloudTriggerListRow[]>>(listKey, data =>
            data === undefined
              ? undefined
              : {
                  ...data,
                  pages: data.pages.map(page =>
                    page.map(row =>
                      row.triggerId === input.triggerId
                        ? { ...row, isActive: previousIsActive }
                        : row
                    )
                  ),
                }
          );
        }
        announcingToast.error(error.message);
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
      onError: error => announcingToast.error(error.message),
    })
  );

  const invoke = useMutation(
    trpc.webhookTriggers.invoke.mutationOptions({
      onSuccess: () => {
        announcingToast.success(i18n.t('cloudAgent.triggers.runStarted'));
        void queryClient.invalidateQueries(trpc.webhookTriggers.listRequests.pathFilter());
      },
      onError: error => announcingToast.error(error.message),
    })
  );

  return { setActive, remove, invoke };
}
