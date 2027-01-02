import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { announcingToast } from '@/lib/a11y/announcing-toast';
import { orgAuditLogQueryKey } from '@/lib/hooks/use-org-billing-queries';
import { reconcileFirstPage, withInfiniteRetention } from '@/lib/query/infinite-retention';
import { MUTATE_WHILE_OFFLINE, SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { type ModelAccessPolicy } from '@/lib/organization/group-model-access-policy';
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
  return useQuery(
    trpc.organizations.groups.get.queryOptions(
      { organizationId: organizationId ?? '', groupId: groupId ?? '' },
      { enabled: enabled && organizationId != null && groupId != null }
    )
  );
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

/** The organization's default group policy settings, including its model-access policy. */
export function useOrgGroupPolicySettings(organizationId: string | null, enabled: boolean) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.groups.getPolicySettings.queryOptions(
      { organizationId: organizationId ?? '' },
      { enabled: enabled && organizationId != null, ...SETTLE_WHILE_OFFLINE }
    )
  );
}

/** The model and provider catalog the group model-access policy editor selects from. */
export function useOrgGroupPolicyEditorData(organizationId: string | null, enabled: boolean) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.groups.getPolicyEditorData.queryOptions(
      { organizationId: organizationId ?? '', policyType: 'model_access' },
      { enabled: enabled && organizationId != null, ...SETTLE_WHILE_OFFLINE }
    )
  );
}

/**
 * Set and remove model-access policies for one group or for the organization's
 * defaults. Every procedure is an `organizationAdminMutationProcedure`, so the
 * policy screen enables these for an owner or admin only.
 */
export function useOrgGroupPolicyMutations(organizationId: string, canManageBilling = false) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const groupsFilter = trpc.organizations.groups.pathFilter();
  const modelsFilter = trpc.models.pathFilter();
  const availableModelsFilter = trpc.organizations.settings.listAvailableModels.pathFilter();
  const scope = { id: `organization-group-policy:${organizationId}` };
  const onError = (error: unknown) => {
    announcingToast.error(organizationErrorMessage(error, canManageBilling, 'absent'));
  };
  const onSuccess = () => {
    void queryClient.invalidateQueries(groupsFilter);
    void queryClient.invalidateQueries(modelsFilter);
    void queryClient.invalidateQueries(availableModelsFilter);
    void queryClient.invalidateQueries({
      queryKey: ['available-models', organizationId],
    });
    void reconcileFirstPage(queryClient, orgAuditLogQueryKey(organizationId));
  };

  return {
    setPolicy: useMutation({
      mutationFn: (input: { groupId: string; policy: ModelAccessPolicy }) =>
        trpcClient.organizations.groups.setPolicy.mutate({
          organizationId,
          groupId: input.groupId,
          policy: input.policy,
        }),
      ...MUTATE_WHILE_OFFLINE,
      onSuccess,
      onError,
      scope,
    }),
    removePolicy: useMutation({
      mutationFn: (input: { groupId: string }) =>
        trpcClient.organizations.groups.removePolicy.mutate({
          organizationId,
          groupId: input.groupId,
          policyType: 'model_access',
        }),
      ...MUTATE_WHILE_OFFLINE,
      onSuccess,
      onError,
      scope,
    }),
    setDefaultPolicy: useMutation({
      mutationFn: (input: { policy: ModelAccessPolicy }) =>
        trpcClient.organizations.groups.setDefaultPolicy.mutate({
          organizationId,
          policy: input.policy,
        }),
      ...MUTATE_WHILE_OFFLINE,
      onSuccess,
      onError,
      scope,
    }),
    removeDefaultPolicy: useMutation({
      mutationFn: () =>
        trpcClient.organizations.groups.removeDefaultPolicy.mutate({
          organizationId,
          policyType: 'model_access',
        }),
      ...MUTATE_WHILE_OFFLINE,
      onSuccess,
      onError,
      scope,
    }),
  };
}
