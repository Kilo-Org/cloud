import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import {
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';

import { announcingToast } from '@/lib/a11y/announcing-toast';
import { orgAuditLogQueryKey } from '@/lib/hooks/use-org-billing-queries';
import { reconcileFirstPage, withInfiniteRetention } from '@/lib/query/infinite-retention';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { organizationErrorMessage } from '@/lib/server-error-copy';
import { trpcClient, useTRPC } from '@/lib/trpc';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

type OrgGroupList = RouterOutputs['organizations']['groups']['list'];
type OrgGroupMemberSearchPage = RouterOutputs['organizations']['groups']['searchMembers'];

/** A group as a manager sees it: its metadata, policies and member ids. */
export type OrgGroup = Extract<OrgGroupList, { access: 'manager' }>['groups'][number];

/**
 * One group, as the update and delete procedures take it. `get` answers the same
 * manager record the list's manager branch carries, so the edit screen resolves a
 * group from it without depending on that branch.
 */
export function useOrgGroup(
  organizationId: string | null,
  groupId: string | null,
  enabled: boolean
) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const listKey = trpc.organizations.groups.list.queryKey({
    organizationId: organizationId ?? '',
  });
  const listQuery = queryClient.getQueryCache().find({ queryKey: listKey, exact: true });
  const listData = listQuery?.state.data as OrgGroupList | undefined;
  // A stale or invalidated list snapshot can differ from the server's current
  // group, and the form initializes its fields once from the seeded record, so
  // seed only from a fresh snapshot; otherwise let `groups.get` answer.
  const listFresh =
    listQuery !== undefined && !listQuery.state.isInvalidated && !listQuery.isStale();
  const seededGroup =
    groupId != null && listFresh && listData?.access === 'manager'
      ? listData.groups.find(group => group.id === groupId)
      : undefined;
  return useQuery(
    trpc.organizations.groups.get.queryOptions(
      { organizationId: organizationId ?? '', groupId: groupId ?? '' },
      {
        enabled: enabled && organizationId != null && groupId != null,
        ...(seededGroup !== undefined
          ? {
              initialData: { group: seededGroup },
              initialDataUpdatedAt: listQuery?.state.dataUpdatedAt ?? 0,
            }
          : {}),
      }
    )
  );
}

/**
 * Seeds the edit read's cache entry from the groups list payload when opening a
 * group. The list's manager branch carries the exact record `groups.get`
 * answers, so a fresh open needs no second read. A non-positive timestamp is
 * ignored, an entry newer than the list snapshot is never downgraded, and an
 * equal or older entry that was invalidated keeps its invalidation so the
 * required refetch still runs.
 */
export function seedOrgGroupFromList(
  queryClient: Pick<QueryClient, 'getQueryState' | 'setQueryData' | 'invalidateQueries'>,
  trpc: ReturnType<typeof useTRPC>,
  input: { organizationId: string; group: OrgGroup; updatedAt: number }
) {
  if (input.updatedAt <= 0) {
    return;
  }
  const getKey = trpc.organizations.groups.get.queryKey({
    organizationId: input.organizationId,
    groupId: input.group.id,
  });
  const existing = queryClient.getQueryState(getKey);
  if (existing !== undefined) {
    if (existing.dataUpdatedAt > input.updatedAt) {
      return;
    }
    if (!existing.isInvalidated && existing.dataUpdatedAt >= input.updatedAt) {
      return;
    }
  }
  queryClient.setQueryData(getKey, { group: input.group }, { updatedAt: input.updatedAt });
  if (existing?.isInvalidated) {
    // `setQueryData` writes a success state and clears `isInvalidated`; restore
    // it without firing a refetch so the open form still reads fresh data.
    void queryClient.invalidateQueries({ queryKey: getKey, exact: true, refetchType: 'none' });
  }
}

/**
 * The organization's groups. The procedure answers a manager shape (every
 * group, with its members and policies) to an owner or admin — the roles the
 * group writes admit — and the same shape with `canEdit: false` to a billing
 * manager, so an admin can open every group it may change. Everyone else gets
 * the member shape (the caller's own groups), and the screen renders whichever
 * arrived.
 */
export function useOrgGroups(organizationId: string | null, enabled: boolean) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.groups.list.queryOptions(
      { organizationId: organizationId ?? '' },
      { enabled: enabled && organizationId != null }
    )
  );
}

/**
 * Build the member-search infinite-query options. Kept as a pure builder so the
 * offset paging, retention bound and offline settling are testable without
 * mounting the hook. Deliberately not tRPC's `infiniteQueryOptions`: it injects
 * `{ cursor }`, which this offset-based schema does not read.
 */
export function buildOrgGroupMemberSearchQueryOptions(
  trpc: ReturnType<typeof useTRPC>,
  input: { organizationId: string | null; query: string; enabled: boolean }
) {
  return withInfiniteRetention({
    queryKey: trpc.organizations.groups.searchMembers.queryKey({
      organizationId: input.organizationId ?? '',
      query: input.query,
    }),
    initialPageParam: 0,
    queryFn: ({
      pageParam,
      signal,
    }: {
      pageParam: number;
      signal?: AbortSignal;
    }): Promise<OrgGroupMemberSearchPage> =>
      trpcClient.organizations.groups.searchMembers.query(
        {
          organizationId: input.organizationId ?? '',
          query: input.query,
          offset: pageParam,
        },
        { signal }
      ),
    // Derive the next offset from the last page's own offset, not by summing
    // the retained pages: once `maxPages` trims page 0, summing `pages`
    // undercounts and would repeat the same offset forever.
    getNextPageParam: (
      lastPage: OrgGroupMemberSearchPage,
      _pages: OrgGroupMemberSearchPage[],
      lastPageParam: number
    ) => (lastPage.hasMore ? lastPageParam + lastPage.members.length : undefined),
    enabled: input.enabled && input.organizationId != null,
    // A paused first read leaves the member picker on skeletons with no retry.
    ...SETTLE_WHILE_OFFLINE,
  });
}

export function useOrgGroupMemberSearch(input: {
  organizationId: string | null;
  query: string;
  enabled: boolean;
}) {
  const trpc = useTRPC();
  return useInfiniteQuery(buildOrgGroupMemberSearchQueryOptions(trpc, input));
}

/**
 * Create, update and delete for the organization's groups. Every one of these is
 * `organizationAdminMutationProcedure`, so the screens show them to an owner or
 * admin only and the server refuses anyone else. The toast carries no billing
 * step of its own, so a money role reads the refusal copy that names the
 * destination instead of one that claims an owner must act.
 */
export function useOrgGroupMutations(organizationId: string, canManageBilling = false) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const groupsFilter = trpc.organizations.groups.pathFilter();
  const scope = { id: `organization-groups:${organizationId}` };
  const onError = (error: unknown) => {
    announcingToast.error(organizationErrorMessage(error, canManageBilling, 'absent'));
  };
  const onSuccess = () => {
    void queryClient.invalidateQueries(groupsFilter);
    void reconcileFirstPage(queryClient, orgAuditLogQueryKey(organizationId));
  };

  return {
    create: useMutation({
      mutationFn: (input: { name: string; description: string | null }) =>
        trpcClient.organizations.groups.create.mutate({
          organizationId,
          name: input.name,
          description: input.description,
          policies: [],
        }),
      onSuccess,
      onError,
      scope,
    }),
    updateDetails: useMutation({
      mutationFn: (input: {
        groupId: string;
        name: string;
        description: string | null;
        userIds: readonly string[];
      }) =>
        trpcClient.organizations.groups.updateDetails.mutate({
          organizationId,
          groupId: input.groupId,
          name: input.name,
          description: input.description,
          userIds: [...input.userIds],
        }),
      onSuccess,
      onError,
      scope,
    }),
    remove: useMutation({
      mutationFn: (input: { groupId: string }) =>
        trpcClient.organizations.groups.delete.mutate({ organizationId, groupId: input.groupId }),
      onSuccess,
      onError,
      scope,
    }),
  };
}
