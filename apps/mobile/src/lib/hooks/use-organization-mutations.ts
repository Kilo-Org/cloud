/* eslint-disable max-lines -- one hook owns the organization mutation contracts, including company domain updates */
import {
  hashKey,
  type QueryClient,
  type QueryKey,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import { type inferRouterInputs, type MobileRouter } from '@kilocode/trpc/mobile';

import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { orgAuditLogQueryKey } from '@/lib/hooks/use-org-billing-queries';
import {
  type OrgListEntry,
  type OrgRole,
  type OrgWithMembers,
} from '@/lib/hooks/use-organization-queries';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { announceTrialRefusal } from '@/lib/refusal-toast';
import { isTrialExpiredRefusal, organizationErrorMessage } from '@/lib/server-error-copy';
import {
  type TrialRefusalAction,
  useBillingAction,
  useCanManageBilling,
} from '@/lib/trial-refusal';
import { trpcClient, useTRPC } from '@/lib/trpc';

/** The payload the low-balance alert form posts, derived from the server procedure. */
export type UpdateMinimumBalanceAlertInput = Readonly<
  Omit<
    inferRouterInputs<MobileRouter>['organizations']['settings']['updateMinimumBalanceAlert'],
    'organizationId'
  >
>;

/**
 * The toast a failed mutation paints: the reader's own copy for a rejection the
 * app can explain, and the billing step when the refusal is the plan gate and
 * this reader may change the plan.
 */
function onMutationError(
  error: unknown,
  canManageBilling: boolean,
  billingAction: TrialRefusalAction | undefined
) {
  announceTrialRefusal(
    organizationErrorMessage(error, canManageBilling),
    billingAction,
    isTrialExpiredRefusal(error)
  );
}

// Distributive helpers: `OrgWithMembers` is a union of the admin and member
// variants, so a plain `{ ...old, members: ... }` spread loses the variant
// correlation. These preserve it by mapping over `T['members']` for the
// concrete `T`.
function mapMembers<T extends OrgWithMembers>(
  old: T,
  fn: (member: T['members'][number]) => T['members'][number]
): T {
  return { ...old, members: old.members.map(fn) };
}

function filterMembers<T extends OrgWithMembers>(
  old: T,
  fn: (member: T['members'][number]) => boolean
): T {
  return { ...old, members: old.members.filter(fn) };
}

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
function setDataPreservingUpdatedAt<T>(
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

type UseOrganizationMutationsOptions = {
  /**
   * member-limit-sheet renders `updateMember` errors inline (Pattern P2) and
   * owns that mutation's error feedback for its caller. member-row.tsx renders
   * a refused role change on the row and owns a refused removal through the
   * members screen's keyed store, so both member mutations stay silent for
   * that caller — hence per-hook-call rather than a blanket change to the
   * mutations themselves. member-child-orgs-sheet uses the shared mutation
   * toast for its save.
   */
  silenceMemberToast?: boolean;
};

export function useOrganizationMutations(
  organizationId: string,
  { silenceMemberToast }: UseOrganizationMutationsOptions = {}
) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  // The toast's copy and its optional step are the reader's: a role that can
  // change the plan gets the copy that offers the step, and the step itself.
  const canManageBilling = useCanManageBilling(organizationId);
  const billingAction = useBillingAction(organizationId);

  const withMembersKey = trpc.organizations.withMembers.queryKey({ organizationId });
  const listKey = trpc.organizations.list.queryKey();

  const invalidateAll = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: withMembersKey }),
      queryClient.invalidateQueries({ queryKey: listKey }),
      // The audit read is an infinite query, so an invalidation would refetch
      // every retained page. A reconcile re-anchors page one and refetches only
      // it for a mounted list, and removes an unmounted entry so its next mount
      // fetches page one — which is the row this write just added.
      reconcileFirstPage(queryClient, orgAuditLogQueryKey(organizationId)),
    ]);
  };

  const invalidateWithMembers = async () => {
    await queryClient.invalidateQueries({ queryKey: withMembersKey });
  };

  // onError policy: roll back the onMutate snapshot (latest generation only);
  // toast the mapped copy, or the caller renders the error inline when silent.
  function optimistic<TInput>(
    updater: (old: OrgWithMembers, input: TInput) => OrgWithMembers,
    { silent }: { silent?: boolean } = {}
  ) {
    return {
      onMutate: async (input: TInput) => {
        await queryClient.cancelQueries({ queryKey: withMembersKey });
        const generation = nextMutationGeneration(hashKey(withMembersKey));
        const previous = queryClient.getQueryData<OrgWithMembers>(withMembersKey);
        const previousUpdatedAt = queryClient.getQueryState(withMembersKey)?.dataUpdatedAt;
        setDataPreservingUpdatedAt<OrgWithMembers>(queryClient, withMembersKey, {
          update: old => (old ? updater(old, input) : old),
          updatedAt: previousUpdatedAt,
        });
        return { previous, previousUpdatedAt, generation };
      },
      onError: (
        error: unknown,
        _input: TInput,
        context?: { previous?: OrgWithMembers; previousUpdatedAt?: number; generation: number }
      ) => {
        if (
          context?.previous &&
          isLatestMutationGeneration(hashKey(withMembersKey), context.generation)
        ) {
          setDataPreservingUpdatedAt<OrgWithMembers>(queryClient, withMembersKey, {
            update: () => context.previous,
            updatedAt: context.previousUpdatedAt,
          });
        }
        if (!silent) {
          onMutationError(error, canManageBilling, billingAction);
        }
      },
      onSettled: invalidateAll,
    };
  }

  return {
    // onError policy: roll back the onMutate snapshot (latest generation only);
    // the caller renders the error inline (no toast).
    rename: useMutation({
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      mutationFn: (input: { name: string }) =>
        trpcClient.organizations.update.mutate({ organizationId, name: input.name }),
      onMutate: async (input: { name: string }) => {
        await Promise.all([
          queryClient.cancelQueries({ queryKey: withMembersKey }),
          queryClient.cancelQueries({ queryKey: listKey }),
        ]);
        const generation = nextMutationGeneration(hashKey(withMembersKey));
        const previousWithMembers = queryClient.getQueryData<OrgWithMembers>(withMembersKey);
        const previousList = queryClient.getQueryData<OrgListEntry[]>(listKey);
        const previousWithMembersUpdatedAt =
          queryClient.getQueryState(withMembersKey)?.dataUpdatedAt;
        const previousListUpdatedAt = queryClient.getQueryState(listKey)?.dataUpdatedAt;
        setDataPreservingUpdatedAt<OrgWithMembers>(queryClient, withMembersKey, {
          update: old => (old ? { ...old, name: input.name } : old),
          updatedAt: previousWithMembersUpdatedAt,
        });
        setDataPreservingUpdatedAt<OrgListEntry[]>(queryClient, listKey, {
          update: old =>
            old
              ? old.map(entry =>
                  entry.organizationId === organizationId
                    ? { ...entry, organizationName: input.name }
                    : entry
                )
              : old,
          updatedAt: previousListUpdatedAt,
        });
        return {
          previousWithMembers,
          previousList,
          previousWithMembersUpdatedAt,
          previousListUpdatedAt,
          generation,
        };
      },
      // No onMutationError toast here: RenameModal (the only caller) shows
      // the error inline while it stays open (see Pattern P2).
      onError: (
        _error: unknown,
        _input,
        context?: {
          previousWithMembers?: OrgWithMembers;
          previousList?: OrgListEntry[];
          previousWithMembersUpdatedAt?: number;
          previousListUpdatedAt?: number;
          generation: number;
        }
      ) => {
        if (
          context?.previousWithMembers &&
          isLatestMutationGeneration(hashKey(withMembersKey), context.generation)
        ) {
          setDataPreservingUpdatedAt<OrgWithMembers>(queryClient, withMembersKey, {
            update: () => context.previousWithMembers,
            updatedAt: context.previousWithMembersUpdatedAt,
          });
        }
        if (
          context?.previousList &&
          isLatestMutationGeneration(hashKey(withMembersKey), context.generation)
        ) {
          setDataPreservingUpdatedAt<OrgListEntry[]>(queryClient, listKey, {
            update: () => context.previousList,
            updatedAt: context.previousListUpdatedAt,
          });
        }
      },
      onSettled: invalidateAll,
      // Serialize rename against the other optimistic org writes so the
      // network calls land in order; the generation guard orders rollbacks.
      scope: { id: `organization:${organizationId}` },
    }),

    // No onMutationError toast here: invite-member-sheet (the only caller)
    // shows the error inline while it stays open (see Pattern P2).
    invite: useMutation({
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      mutationFn: (input: { email: string; role: OrgRole }) =>
        trpcClient.organizations.members.invite.mutate({ organizationId, ...input }),
      onSuccess: invalidateWithMembers,
      onSettled: invalidateAll,
    }),

    updateMember: useMutation({
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      mutationFn: (input: {
        memberId: string;
        role?: OrgRole;
        dailyUsageLimitUsd?: number | null;
      }) => trpcClient.organizations.members.update.mutate({ organizationId, ...input }),
      ...optimistic<{ memberId: string; role?: OrgRole; dailyUsageLimitUsd?: number | null }>(
        (old, input) =>
          mapMembers(old, member =>
            member.status === 'active' && member.id === input.memberId
              ? {
                  ...member,
                  ...(input.role !== undefined && { role: input.role }),
                  ...(input.dailyUsageLimitUsd !== undefined && {
                    dailyUsageLimitUsd: input.dailyUsageLimitUsd,
                  }),
                }
              : member
          ),
        { silent: silenceMemberToast }
      ),
      scope: { id: `organization:${organizationId}` },
    }),

    removeMember: useMutation({
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      mutationFn: (input: { memberId: string }) =>
        trpcClient.organizations.members.remove.mutate({ organizationId, ...input }),
      ...optimistic<{ memberId: string }>(
        (old, input) =>
          filterMembers(
            old,
            member => !(member.status === 'active' && member.id === input.memberId)
          ),
        { silent: silenceMemberToast }
      ),
      scope: { id: `organization:${organizationId}` },
    }),

    deleteInvite: useMutation({
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      mutationFn: (input: { inviteId: string }) =>
        trpcClient.organizations.members.deleteInvite.mutate({ organizationId, ...input }),
      ...optimistic<{ inviteId: string }>((old, input) =>
        filterMembers(
          old,
          member => !(member.status === 'invited' && member.inviteId === input.inviteId)
        )
      ),
      scope: { id: `organization:${organizationId}` },
    }),

    // No onMutationError toast here: low-balance-alert-screen (the only
    // caller) shows the error inline while it stays open (see Pattern P2).
    // onError policy: roll back the onMutate snapshot (latest generation only);
    // the caller renders the error inline (no toast).
    updateMinimumBalanceAlert: useMutation({
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      mutationFn: (input: UpdateMinimumBalanceAlertInput) =>
        trpcClient.organizations.settings.updateMinimumBalanceAlert.mutate({
          organizationId,
          ...input,
        }),
      ...optimistic<UpdateMinimumBalanceAlertInput>(
        (old, input) => {
          if (input.enabled) {
            return {
              ...old,
              settings: {
                ...old.settings,
                minimum_balance: input.minimum_balance,
                minimum_balance_alert_email: input.minimum_balance_alert_email,
              },
            };
          }
          const {
            minimum_balance: _mb,
            minimum_balance_alert_email: _mbae,
            ...rest
          } = old.settings;
          return { ...old, settings: rest };
        },
        { silent: true }
      ),
      scope: { id: `organization:${organizationId}` },
    }),

    setChildMemberships: useMutation({
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      mutationFn: (input: { memberId: string; childOrganizationIds: string[] }) =>
        trpcClient.organizations.members.setChildMemberships.mutate({
          organizationId,
          ...input,
        }),
      onError: (error: unknown) => {
        onMutationError(error, canManageBilling, billingAction);
      },
      onSettled: invalidateAll,
      scope: { id: `organization:${organizationId}` },
    }),

    // onError policy: roll back the onMutate snapshot (latest generation only);
    // company-domain-sheet renders the error inline while it stays open.
    updateCompanyDomain: useMutation({
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      mutationFn: (input: { company_domain: string | null }) =>
        trpcClient.organizations.updateCompanyDomain.mutate({
          organizationId,
          company_domain: input.company_domain,
        }),
      ...optimistic<{ company_domain: string | null }>(
        (old, input) => ({ ...old, company_domain: input.company_domain }),
        { silent: true }
      ),
      scope: { id: `organization:${organizationId}` },
    }),
  };
}
