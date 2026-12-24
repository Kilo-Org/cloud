import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { announcingToast } from '@/lib/a11y/announcing-toast';
import { orgAuditLogQueryKey } from '@/lib/hooks/use-org-billing-queries';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { organizationErrorMessage } from '@/lib/server-error-copy';
import { trpcClient, useTRPC } from '@/lib/trpc';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/** One organization service account as the list procedure returns it. */
export type OrgServiceAccount = RouterOutputs['organizations']['serviceAccounts']['list'][number];

/**
 * The organization's service accounts. `organizations.serviceAccounts.list` is
 * an `organizationAdminProcedure`, so callers enable it only for an owner or
 * admin and the screen renders PermissionDenied for every other role.
 */
export function useOrgServiceAccounts(organizationId: string | null, enabled: boolean) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.serviceAccounts.list.queryOptions(
      { organizationId: organizationId ?? '' },
      { enabled: enabled && organizationId != null }
    )
  );
}

/**
 * Create, update, status and delete for the organization's service accounts.
 * Every write is `organizationAdminMutationProcedure`; serialization is per
 * organization so two accounts of the same organization never race each other's
 * list refresh. Each success invalidates the list and reconciles the audit log
 * first page, and every failure reaches the localized error toast.
 */
export function useOrgServiceAccountMutations(organizationId: string, canManageBilling = false) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const listFilter = trpc.organizations.serviceAccounts.list.queryFilter({ organizationId });
  const scope = { id: `organization-service-accounts:${organizationId}` };
  const onError = (error: unknown) => {
    announcingToast.error(organizationErrorMessage(error, canManageBilling, 'absent'));
  };
  const onSuccess = () => {
    void queryClient.invalidateQueries(listFilter);
    void reconcileFirstPage(queryClient, orgAuditLogQueryKey(organizationId));
  };

  return {
    create: useMutation({
      mutationFn: (input: {
        name: string;
        description: string | null;
        dailyLimitUsd: number | null;
        monthlyLimitUsd: number | null;
      }) =>
        trpcClient.organizations.serviceAccounts.create.mutate({
          organizationId,
          name: input.name,
          description: input.description,
          dailyLimitUsd: input.dailyLimitUsd,
          monthlyLimitUsd: input.monthlyLimitUsd,
        }),
      onSuccess,
      onError,
      scope,
    }),
    update: useMutation({
      mutationFn: (input: {
        serviceAccountId: string;
        name: string;
        description: string | null;
        dailyLimitUsd: number | null;
        monthlyLimitUsd: number | null;
      }) =>
        trpcClient.organizations.serviceAccounts.update.mutate({
          organizationId,
          serviceAccountId: input.serviceAccountId,
          name: input.name,
          description: input.description,
          dailyLimitUsd: input.dailyLimitUsd,
          monthlyLimitUsd: input.monthlyLimitUsd,
        }),
      onSuccess,
      onError,
      scope,
    }),
    setStatus: useMutation({
      mutationFn: (input: { serviceAccountId: string; status: 'active' | 'suspended' }) =>
        trpcClient.organizations.serviceAccounts.setStatus.mutate({
          organizationId,
          serviceAccountId: input.serviceAccountId,
          status: input.status,
        }),
      onSuccess,
      onError,
      scope,
    }),
    remove: useMutation({
      mutationFn: (input: { serviceAccountId: string }) =>
        trpcClient.organizations.serviceAccounts.delete.mutate({
          organizationId,
          serviceAccountId: input.serviceAccountId,
        }),
      onSuccess,
      onError,
      scope,
    }),
  };
}
