/**
 * The Cloud Agent trigger reads and writes every trigger screen shares.
 *
 * One scope helper decides the input shape: no `organizationId` is the caller's
 * own triggers, and the same string switches every call to an organization's.
 * Every write that changes a row reconciles the list, so the list and the detail
 * screen never disagree about what a trigger is.
 */

import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { encodeWebhookTriggerCursor } from '@kilocode/app-shared/utils';

import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import {
  hasRetentionBudget,
  INFINITE_QUERY_MAX_PAGES,
  reconcileFirstPage,
  withInfiniteRetention,
} from '@/lib/query/infinite-retention';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';

import { TRIGGERS_PAGE_SIZE } from './trigger-list-pages';
import { type CloudTriggerListRow } from './trigger-draft';

export { TRIGGERS_PAGE_SIZE };
const TRIGGERS_PAGE_REQUEST_SIZE = TRIGGERS_PAGE_SIZE + 1;

type TriggerListData = InfiniteData<CloudTriggerListRow[], string | undefined>;

/** The procedures' scope input: an organization, or the caller's own triggers. */
function triggerScope(organizationId: string | undefined): { organizationId?: string } {
  return organizationId === undefined ? {} : { organizationId };
}

/**
 * The list input. The list procedure takes one target type at a time, so the
 * read asks for every target and drops legacy KiloClaw rows client-side; the
 * Cloud Agent and existing-chat targets both belong in this screen. The rows
 * also ask whether this viewer may write each one: the list paints a switch per
 * row, and a row the server would refuse must not offer it.
 */
export function triggerListInput(organizationId: string | undefined) {
  return {
    ...triggerScope(organizationId),
    withEditability: true,
    // The newest triggers stay reachable when the retention bound cuts older
    // pages, unlike an oldest-first window where newer rows would fall off the
    // end.
    order: 'desc' as const,
    limit: TRIGGERS_PAGE_REQUEST_SIZE,
  };
}

function isCloudTriggerRow(row: CloudTriggerListRow): boolean {
  return row.targetType !== 'kiloclaw_chat';
}

export function useCloudTriggers(organizationId: string | undefined, enabled: boolean) {
  const trpc = useTRPC();
  return useInfiniteQuery(
    withInfiniteRetention(
      trpc.webhookTriggers.list.infiniteQueryOptions(triggerListInput(organizationId), {
        enabled,
        // The list returns every target, so legacy KiloClaw rows are dropped
        // client-side while Cloud Agent and existing-chat rows stay visible.
        select: data => ({
          ...data,
          pages: data.pages.map(page => page.filter(row => isCloudTriggerRow(row))),
        }),
        // A cached reopen refreshes page one through `useInfiniteRetentionRefresh`
        // rather than letting React Query re-request every retained page.
        refetchOnMount: false,
        // The lookahead row proves another page exists without adding a `hasMore`
        // field to the procedure's long-standing array response. The cursor
        // carries the last visible row's `(created_at, id)` keyset so deleting
        // that row before the next page does not strand pagination.
        getNextPageParam: (lastPage, pages) => {
          const anchor = lastPage[TRIGGERS_PAGE_SIZE - 1];
          return hasRetentionBudget(pages.length, INFINITE_QUERY_MAX_PAGES) &&
            lastPage.length > TRIGGERS_PAGE_SIZE &&
            anchor !== undefined
            ? encodeWebhookTriggerCursor({ createdAt: anchor.createdAt, id: anchor.id })
            : undefined;
        },
        ...SETTLE_WHILE_OFFLINE,
        // Reconnect is owned by `useInfiniteRetentionRefresh`, which reconciles
        // page one instead of re-requesting every retained page serially.
        refetchOnReconnect: false,
      }),
      INFINITE_QUERY_MAX_PAGES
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
  const listKey = trpc.webhookTriggers.list.infiniteQueryKey(triggerListInput(organizationId));
  // One key per list, so a rollback knows whether a newer toggle has landed since.
  const listGenerationKey = `webhook-triggers-list:${organizationId ?? 'personal'}`;

  const settleList = () => {
    // Reconcile page one instead of invalidating an infinite list: a full
    // invalidation refetches every retained page at its stored cursor, and a
    // delete can remove a page's cursor anchor before the refetch runs.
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
