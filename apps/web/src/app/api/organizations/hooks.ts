import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { adminFetch } from '@/lib/admin/admin-fetch';
import { roundAIAdoptionDateRange } from '@/lib/organizations/ai-adoption-date-range';
import type { Organization } from '@kilocode/db/schema';
import type { OrganizationTrialDisplayStatus } from '@kilocode/web-shared/lib/organizations/trial-utils';
import type { TimePeriod } from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  OrganizationDefaultsResponseSchema,
  type OrganizationDefaultsResponse,
} from '@kilocode/app-shared/organizations';
import { PRIMARY_DEFAULT_MODEL } from '@kilocode/web-shared/lib/ai-gateway/models';
import type { SubscriptionWithPeriod } from '@/components/organizations/subscription/types';
import type { SubOrganizationPeopleFilters } from '@/lib/organizations/sub-organizations/people-filters';
import {
  accountQueryRetryDelay,
  retryTransientAccountQuery,
} from '@/components/profile/account-query-retry';
import { useOrganizationTrialStatusHydrated } from '@/components/organizations/organization-trial-status-hydration';

export function useOrganizationWithMembers(id: string, options?: { enabled?: boolean }) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.withMembers.queryOptions(
      { organizationId: id },
      {
        ...options,
        trpc: {
          context: {
            skipBatch: true,
          },
        },
      }
    )
  );
}

export function useOrganizationSummary(
  id: string,
  options?: {
    enabled?: boolean;
    initialData?: Pick<Organization, 'id' | 'name' | 'plan' | 'settings'>;
    initialDataUpdatedAt?: number;
  }
) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.getSummary.queryOptions(
      { organizationId: id },
      {
        ...options,
        trpc: {
          context: {
            skipBatch: true,
          },
        },
      }
    )
  );
}

export function useOrganizationPaymentSummary(id: string, options?: { enabled?: boolean }) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.getPaymentSummary.queryOptions(
      { organizationId: id },
      {
        ...options,
        trpc: {
          context: {
            skipBatch: true,
          },
        },
      }
    )
  );
}

export function useOrganizationPublicMembers(id: string, options?: { enabled?: boolean }) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.members.listPublic.queryOptions(
      { organizationId: id },
      {
        ...options,
        trpc: {
          context: {
            skipBatch: true,
          },
        },
      }
    )
  );
}

export { useSubOrganizationUsage } from '@/components/usage-analytics/hooks';

export function useSubOrganizationOverview(id: string, options?: { enabled?: boolean }) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.subOrganizations.overview.queryOptions(
      { organizationId: id },
      {
        ...options,
        trpc: {
          context: {
            skipBatch: true,
          },
        },
      }
    )
  );
}

export function useSubOrganizationPeople(
  id: string,
  filters: SubOrganizationPeopleFilters,
  options?: { enabled?: boolean }
) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.subOrganizations.people.queryOptions(
      { organizationId: id, ...filters },
      { ...options, trpc: { context: { skipBatch: true } } }
    )
  );
}

export function useSubOrganizationCredits(id: string, options?: { enabled?: boolean }) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.subOrganizations.credits.queryOptions(
      { organizationId: id },
      { ...options, trpc: { context: { skipBatch: true } } }
    )
  );
}

export function useSubOrganizationModelPolicy(id: string, options?: { enabled?: boolean }) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.subOrganizations.modelPolicy.queryOptions(
      { organizationId: id },
      { ...options, trpc: { context: { skipBatch: true } } }
    )
  );
}

export function useSubOrganizationPermissions(id: string, options?: { enabled?: boolean }) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.subOrganizations.permissions.queryOptions(
      { organizationId: id },
      { ...options, trpc: { context: { skipBatch: true } } }
    )
  );
}

export function useOrganizationChildBalances(id: string) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.funds.childBalances.queryOptions(
      { organizationId: id },
      {
        trpc: {
          context: {
            skipBatch: true,
          },
        },
      }
    )
  );
}

export function useDistributeFundsToChildren() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return useMutation(
    trpc.organizations.funds.distribute.mutationOptions({
      onSuccess: async () => {
        // Balances change on both the parent and the children, so refresh all
        // organization-scoped queries.
        await queryClient.invalidateQueries({ queryKey: trpc.organizations.pathKey() });
      },
    })
  );
}

const useInvalidateOrganizationAndMembers = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return function (_: unknown, { organizationId }: { organizationId: Organization['id'] }) {
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.withMembers.queryKey({ organizationId }),
    });
    void queryClient.invalidateQueries({ queryKey: trpc.organizations.list.queryKey() });
    void queryClient.invalidateQueries({ queryKey: trpc.organizations.listSidebar.queryKey() });
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.getSummary.queryKey({ organizationId }),
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.getPaymentSummary.queryKey({ organizationId }),
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.members.listPublic.queryKey({ organizationId }),
    });
  };
};

export const useInvalidateAllOrganizationData = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return async function () {
    await queryClient.invalidateQueries({
      queryKey: trpc.organizations.pathKey(),
    });
  };
};

const useInvalidateAdminOrganizationFields = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return function ({
    organizationId,
    invalidateTrialStatus = false,
    invalidateCredits = false,
  }: {
    organizationId: Organization['id'];
    invalidateTrialStatus?: boolean;
    invalidateCredits?: boolean;
  }) {
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.withMembers.queryKey({ organizationId }),
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.getSummary.queryKey({ organizationId }),
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.getPaymentSummary.queryKey({ organizationId }),
    });
    void queryClient.invalidateQueries({ queryKey: trpc.organizations.admin.list.pathKey() });
    if (invalidateTrialStatus) {
      void queryClient.invalidateQueries({
        queryKey: trpc.organizations.trialStatus.queryKey({ organizationId }),
      });
    }
    if (invalidateCredits) {
      void queryClient.invalidateQueries({
        queryKey: trpc.organizations.admin.getDetails.queryKey({ organizationId }),
      });
      void queryClient.invalidateQueries({
        queryKey: trpc.organizations.admin.creditTransactions.queryKey({ organizationId }),
      });
      void queryClient.invalidateQueries({
        queryKey: trpc.organizations.admin.nextCreditExpiration.queryKey({ organizationId }),
      });
      void queryClient.invalidateQueries({
        queryKey: trpc.organizations.getExpiringCredits.queryKey({ organizationId }),
      });
      void queryClient.invalidateQueries({
        queryKey: trpc.organizations.getCreditBlocks.queryKey({ organizationId }),
      });
      void queryClient.invalidateQueries({
        queryKey: trpc.organizations.creditTransactions.queryKey({ organizationId }),
      });
    }
  };
};

export function useOrganizationCreditTransactions(organizationId: string) {
  const trpc = useTRPC();
  return useQuery(trpc.organizations.creditTransactions.queryOptions({ organizationId }));
}

export function useOrganizationUsageStats(organizationId: string) {
  const trpc = useTRPC();
  return useQuery(trpc.organizations.usageStats.queryOptions({ organizationId }));
}

export function useOrganizationInvoicesPage(
  organizationId: string,
  timePeriod: TimePeriod = 'year',
  cursor?: string
) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.invoicesPage.queryOptions({
      organizationId,
      period: timePeriod,
      ...(cursor === undefined ? {} : { cursor }),
    })
  );
}

/// MUTATIONS ///
export function useUpdateMemberRole() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateOrganizationAndMembers();
  return useMutation(
    trpc.organizations.members.update.mutationOptions({
      onSuccess,
    })
  );
}

export function useRemoveMember() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateAllOrganizationData();
  return useMutation(
    trpc.organizations.members.remove.mutationOptions({
      onSuccess,
    })
  );
}

export function useDeleteOrganizationInvitation() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateAllOrganizationData();
  return useMutation(
    trpc.organizations.members.deleteInvite.mutationOptions({
      onSuccess,
    })
  );
}

export function useInviteMember() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateAllOrganizationData();
  return useMutation(
    trpc.organizations.members.invite.mutationOptions({
      onSuccess,
    })
  );
}

export function useSetChildMemberships() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateOrganizationAndMembers();
  return useMutation(
    trpc.organizations.members.setChildMemberships.mutationOptions({
      onSuccess,
    })
  );
}

export function useUpdateOrganizationName() {
  const trpc = useTRPC();
  const invalidateOrganizationAndMembers = useInvalidateOrganizationAndMembers();
  const queryClient = useQueryClient();
  return useMutation(
    trpc.organizations.update.mutationOptions({
      onSuccess: (result, variables) => {
        invalidateOrganizationAndMembers(result, variables);
        void queryClient.invalidateQueries({
          queryKey: trpc.githubApps.listOrganizationInstallations.queryKey({
            organizationId: variables.organizationId,
          }),
        });
        void queryClient.invalidateQueries({
          queryKey: trpc.organizations.admin.getDetails.queryKey({
            organizationId: variables.organizationId,
          }),
        });
      },
    })
  );
}

export function useUpdateCompanyDomain() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateOrganizationAndMembers();
  return useMutation(
    trpc.organizations.updateCompanyDomain.mutationOptions({
      onSuccess,
    })
  );
}

const useInvalidateOrganizationDataAndDefaults = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return function (_: unknown, { organizationId }: { organizationId: Organization['id'] }) {
    void queryClient.invalidateQueries({ queryKey: trpc.organizations.pathKey() });
    void queryClient.invalidateQueries({ queryKey: ['organization-defaults', organizationId] });
    void queryClient.invalidateQueries({ queryKey: trpc.models.selectorList.pathKey() });
    // Reset, because invalidating keeps a first request that is still reading the old settings.
    void queryClient.resetQueries({
      queryKey: trpc.autoRouting.getClassifierBlock.pathKey(),
    });
  };
};

export function useUpdateOrganizationSettings() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateOrganizationDataAndDefaults();

  return useMutation(
    trpc.organizations.settings.updateAllowLists.mutationOptions({
      onSuccess,
    })
  );
}

export function useUpdateOrganizationDataCollection() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return useMutation(
    trpc.organizations.settings.updateDataCollection.mutationOptions({
      onSuccess: async (_, { organizationId }) => {
        // Denying data collection also hides models, so refresh the model lists and default model.
        void queryClient.invalidateQueries({
          queryKey: trpc.organizations.settings.listAvailableModels.pathKey(),
        });
        void queryClient.invalidateQueries({
          queryKey: trpc.organizations.settings.getProvidersAndModelsSummary.pathKey(),
        });
        void queryClient.invalidateQueries({ queryKey: trpc.models.selectorList.pathKey() });
        void queryClient.invalidateQueries({ queryKey: ['organization-defaults', organizationId] });
        await queryClient.invalidateQueries({
          queryKey: trpc.organizations.withMembers.queryKey({ organizationId }),
        });
        await queryClient.invalidateQueries({
          queryKey: trpc.organizations.getSummary.queryKey({ organizationId }),
        });
        await queryClient.invalidateQueries({
          queryKey: trpc.organizations.getPaymentSummary.queryKey({ organizationId }),
        });
      },
    })
  );
}

export function useUpdateDefaultModel() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateOrganizationDataAndDefaults();

  return useMutation(
    trpc.organizations.settings.updateDefaultModel.mutationOptions({
      onSuccess,
    })
  );
}

export function useConfigureOrganizationDefaultBehavior() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateOrganizationDataAndDefaults();
  return useMutation(
    trpc.organizations.settings.configureOrganizationDefaultBehavior.mutationOptions({
      onSuccess,
    })
  );
}

export function useSetOrganizationAutoRoute() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateOrganizationDataAndDefaults();
  return useMutation(
    trpc.organizations.settings.setOrganizationAutoRoute.mutationOptions({
      onSuccess,
    })
  );
}

export function useClearOrganizationAutoRoute() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateOrganizationDataAndDefaults();
  return useMutation(
    trpc.organizations.settings.clearOrganizationAutoRoute.mutationOptions({
      onSuccess,
    })
  );
}

export function useUpdateOrganizationSeatsRequired() {
  const trpc = useTRPC();
  const invalidate = useInvalidateAdminOrganizationFields();
  return useMutation(
    trpc.organizations.updateSeatsRequired.mutationOptions({
      onSuccess: (_, { organizationId }) => {
        invalidate({ organizationId, invalidateTrialStatus: true });
      },
    })
  );
}

export function useUpdateOrganizationPlan() {
  const trpc = useTRPC();
  const invalidate = useInvalidateAdminOrganizationFields();
  return useMutation(
    trpc.organizations.updatePlan.mutationOptions({
      onSuccess: (_, { organizationId }) => {
        invalidate({ organizationId, invalidateTrialStatus: true });
      },
    })
  );
}

export function useUpdateOrganizationFreeTrialEndAt() {
  const trpc = useTRPC();
  const invalidate = useInvalidateAdminOrganizationFields();
  return useMutation(
    trpc.organizations.admin.updateFreeTrialEndAt.mutationOptions({
      onSuccess: (_, { organizationId }) => {
        invalidate({ organizationId, invalidateTrialStatus: true });
      },
    })
  );
}

export function useUpdateSuppressTrialMessaging() {
  const trpc = useTRPC();
  const invalidate = useInvalidateAdminOrganizationFields();
  return useMutation(
    trpc.organizations.admin.updateSuppressTrialMessaging.mutationOptions({
      onSuccess: (_, { organizationId }) => {
        invalidate({ organizationId, invalidateTrialStatus: true });
      },
    })
  );
}

export function useUpdateKiloEncrypt() {
  const trpc = useTRPC();
  const invalidate = useInvalidateAdminOrganizationFields();
  return useMutation(
    trpc.organizations.admin.updateKiloEncrypt.mutationOptions({
      onSuccess: (_, { organizationId }) => {
        invalidate({ organizationId });
      },
    })
  );
}

export function useUpdateGitHubEgressEnabled() {
  const trpc = useTRPC();
  const invalidate = useInvalidateAdminOrganizationFields();
  const queryClient = useQueryClient();
  return useMutation(
    trpc.organizations.admin.updateGitHubEgressEnabled.mutationOptions({
      onSuccess: (_, { organizationId }) => {
        void queryClient.invalidateQueries({
          queryKey: trpc.githubApps.listOrganizationInstallations.queryKey({ organizationId }),
        });
        invalidate({ organizationId });
      },
    })
  );
}

export function useUpdateAllowNonSsoSignInMethods() {
  const trpc = useTRPC();
  const invalidate = useInvalidateAdminOrganizationFields();
  return useMutation(
    trpc.organizations.admin.updateAllowNonSsoSignInMethods.mutationOptions({
      onSuccess: (_, { organizationId }) => {
        invalidate({ organizationId });
      },
    })
  );
}

export function useUpdateMinimumBalanceAlert() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  return useMutation(
    trpc.organizations.settings.updateMinimumBalanceAlert.mutationOptions({
      onSuccess: () => {
        // Invalidate organization data to refresh settings
        void queryClient.invalidateQueries({ queryKey: trpc.organizations.pathKey() });
      },
    })
  );
}

export function useUpdateRecommendationsDigest() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  return useMutation(
    trpc.organizations.settings.updateRecommendationsDigest.mutationOptions({
      onSuccess: () => {
        // Invalidate organization data to refresh settings (shared with the
        // spending-alerts surface, so both stay in sync).
        void queryClient.invalidateQueries({ queryKey: trpc.organizations.pathKey() });
      },
    })
  );
}

export function useUpdateOrganizationBrowserControl() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  return useMutation(
    trpc.organizations.settings.updateBrowserControl.mutationOptions({
      onSuccess: ({ browserControl, browserAllowedOrigins }, { organizationId }) => {
        queryClient.setQueryData(trpc.organizations.withMembers.queryKey({ organizationId }), org =>
          org
            ? {
                ...org,
                settings: { ...org.settings, browserControl, browserAllowedOrigins },
              }
            : org
        );
        queryClient.setQueryData(trpc.organizations.getSummary.queryKey({ organizationId }), org =>
          org
            ? {
                ...org,
                settings: { ...org.settings, browserControl, browserAllowedOrigins },
              }
            : org
        );
        queryClient.setQueryData(
          trpc.organizations.getPaymentSummary.queryKey({ organizationId }),
          org =>
            org
              ? {
                  ...org,
                  settings: { ...org.settings, browserControl, browserAllowedOrigins },
                }
              : org
        );
      },
    })
  );
}

export function useUpdateOrganizationLocalSessionSync() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  return useMutation(
    trpc.organizations.settings.updateLocalSessionSync.mutationOptions({
      onSuccess: ({ localSessionSync }, { organizationId }) => {
        const membersKey = trpc.organizations.withMembers.queryKey({ organizationId });
        const summaryKey = trpc.organizations.getSummary.queryKey({ organizationId });
        const paymentSummaryKey = trpc.organizations.getPaymentSummary.queryKey({
          organizationId,
        });
        queryClient.setQueryData(membersKey, org =>
          org ? { ...org, settings: { ...org.settings, localSessionSync } } : org
        );
        queryClient.setQueryData(summaryKey, org =>
          org ? { ...org, settings: { ...org.settings, localSessionSync } } : org
        );
        queryClient.setQueryData(paymentSummaryKey, org =>
          org ? { ...org, settings: { ...org.settings, localSessionSync } } : org
        );
        return Promise.all([
          queryClient.invalidateQueries({ queryKey: membersKey }),
          queryClient.invalidateQueries({ queryKey: summaryKey }),
          queryClient.invalidateQueries({ queryKey: paymentSummaryKey }),
        ]);
      },
    })
  );
}

export function useEnableOssSponsorship() {
  const trpc = useTRPC();
  const invalidate = useInvalidateAdminOrganizationFields();
  const queryClient = useQueryClient();
  return useMutation(
    trpc.admin.ossSponsorship.addExistingOrgToOss.mutationOptions({
      onSuccess: (_, { organizationId, addInitialGrant }) => {
        void queryClient.invalidateQueries({
          queryKey: trpc.admin.ossSponsorship.listOssSponsorships.queryKey(),
        });
        invalidate({
          organizationId,
          invalidateTrialStatus: true,
          invalidateCredits: addInitialGrant,
        });
      },
    })
  );
}

export function useUpdateDailyUsageLimitUsd() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateOrganizationAndMembers();

  return useMutation(
    trpc.organizations.members.update.mutationOptions({
      onSuccess,
    })
  );
}

export function useCreateOrganization() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  return useMutation(
    trpc.organizations.create.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: trpc.organizations.pathKey() });
      },
    })
  );
}

export function useCreateChildOrganization() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  return useMutation(
    trpc.organizations.createChild.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: trpc.organizations.pathKey() });
      },
    })
  );
}

export function useOrganizationSeatUsage(organizationId: string, options?: { enabled?: boolean }) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.seats.queryOptions(
      { organizationId },
      {
        enabled: options?.enabled ?? true,
        trpc: {
          context: {
            skipBatch: true,
          },
        },
      }
    )
  );
}

/// SUBSCRIPTION HOOKS ///

export function useOrganizationSubscription(organizationId: string) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.subscription.get.queryOptions(
      { organizationId },
      {
        enabled: !!organizationId,
        trpc: {
          context: {
            skipBatch: true,
          },
        },
        // The API returns the Stripe subscription itself, but the generated
        // client declaration cannot reproduce Stripe's recursive account graph,
        // so its inferred type is not assignable to the view the cards read.
        select: data =>
          data && {
            ...data,
            subscription: data.subscription as SubscriptionWithPeriod | null,
          },
      }
    )
  );
}

export function useResubscribeDefaults(organizationId: string) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.subscription.getResubscribeDefaults.queryOptions(
      { organizationId },
      {
        enabled: !!organizationId,
      }
    )
  );
}

export function useOrganizationSubscriptionLink() {
  const trpc = useTRPC();
  return useMutation(trpc.organizations.subscription.getSubscriptionStripeUrl.mutationOptions());
}
export function useCancelOrganizationSubscription() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateAllOrganizationData();

  return useMutation(
    trpc.organizations.subscription.cancel.mutationOptions({
      onSuccess,
    })
  );
}

export function useStopOrganizationSubscriptionCancellation() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateAllOrganizationData();

  return useMutation(
    trpc.organizations.subscription.stopCancellation.mutationOptions({
      onSuccess,
    })
  );
}

export function useChangeBillingCycle() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateAllOrganizationData();
  return useMutation(
    trpc.organizations.subscription.changeBillingCycle.mutationOptions({
      onSuccess,
    })
  );
}

export function useCancelBillingCycleChange() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateAllOrganizationData();
  return useMutation(
    trpc.organizations.subscription.cancelBillingCycleChange.mutationOptions({
      onSuccess,
    })
  );
}

export function useUpdateOrganizationSeatCount() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateAllOrganizationData();
  return useMutation(
    trpc.organizations.subscription.updateSeatCount.mutationOptions({
      onSuccess,
    })
  );
}

export function useGetCustomerPortalUrl() {
  const trpc = useTRPC();
  return useMutation(trpc.organizations.subscription.getCustomerPortalUrl.mutationOptions());
}

/// SSO DOMAIN HOOKS ///

export function useAddOrganizationSsoDomain() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateOrganizationAndMembers();
  return useMutation(
    trpc.organizations.sso.addSsoDomain.mutationOptions({
      onSuccess,
    })
  );
}

export function useRemoveOrganizationSsoDomain() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateOrganizationAndMembers();
  return useMutation(
    trpc.organizations.sso.removeSsoDomain.mutationOptions({
      onSuccess,
    })
  );
}

export function useOrganizationAvailableModels(
  organizationId: string,
  options?: { enabled?: boolean }
) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.settings.listAvailableModels.queryOptions(
      { organizationId, scopeProvidersToMember: true },
      options
    )
  );
}

export function useOrganizationProvidersAndModelsSummary(
  organizationId: string,
  options?: { enabled?: boolean }
) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.settings.getProvidersAndModelsSummary.queryOptions(
      { organizationId },
      {
        ...options,
        trpc: { context: { skipBatch: true } },
        retry: retryTransientAccountQuery,
        retryDelay: accountQueryRetryDelay,
      }
    )
  );
}

/// CUSTOM MODES HOOKS ///

export function useOrganizationModes(organizationId: string) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.modes.list.queryOptions(
      { organizationId },
      {
        trpc: { context: { skipBatch: true } },
        retry: retryTransientAccountQuery,
        retryDelay: accountQueryRetryDelay,
      }
    )
  );
}

export function useOrganizationModeById(organizationId: string, modeId: string) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.modes.getById.queryOptions({ organizationId, modeId }, { enabled: !!modeId })
  );
}

function useInvalidateOrganizationModes() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return async (_: unknown, variables: { organizationId: Organization['id']; modeId?: string }) => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: trpc.organizations.modes.list.queryKey({
          organizationId: variables.organizationId,
        }),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.organizations.withMembers.queryKey({
          organizationId: variables.organizationId,
        }),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.organizations.getSummary.queryKey({
          organizationId: variables.organizationId,
        }),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.organizations.getPaymentSummary.queryKey({
          organizationId: variables.organizationId,
        }),
      }),
      ...(variables.modeId
        ? [
            queryClient.invalidateQueries({
              queryKey: trpc.organizations.modes.getById.queryKey({
                organizationId: variables.organizationId,
                modeId: variables.modeId,
              }),
            }),
          ]
        : []),
    ]);
  };
}

export function useCreateOrganizationMode() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateOrganizationModes();
  return useMutation(
    trpc.organizations.modes.create.mutationOptions({
      onSuccess,
    })
  );
}

export function useUpdateOrganizationMode() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateOrganizationModes();
  return useMutation(
    trpc.organizations.modes.update.mutationOptions({
      onSuccess,
    })
  );
}

export function useDeleteOrganizationMode() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateOrganizationModes();
  return useMutation(
    trpc.organizations.modes.delete.mutationOptions({
      onSuccess,
    })
  );
}

export type OrganizationAIAdoptionProps = Partial<
  ReturnType<typeof useOrganizationAIAdoptionTimeseries>
>;

// The server caches the result for an hour and the scan behind it is expensive, so a score
// that is a few minutes old is worth more than a fresh read on every mount.
const AI_ADOPTION_STALE_TIME_MS = 20 * 60 * 1000;
// The server does not cache the degraded result, so the client must not hold it either: a short
// stale time lets the next mount or focus retry the replica.
const AI_ADOPTION_UNAVAILABLE_STALE_TIME_MS = 60 * 1000;

export function useOrganizationAIAdoptionTimeseries(
  organizationId: string,
  startDate: string,
  endDate: string
) {
  const trpc = useTRPC();
  // Rounded here, not in the shared date hook, so other usage dashboards keep their exact ranges.
  const range = roundAIAdoptionDateRange({ startDate, endDate });
  const { data, error, isLoading } = useQuery(
    // we previously conditionally enabled this query based on whether or not the
    // user was a kilo admin. We no longer do that, but I'm going to leave the
    // Object.assign and enabled: true here in case we need to add it back.
    Object.assign(
      trpc.organizations.usageDetails.getAIAdoptionTimeseries.queryOptions(
        {
          organizationId,
          startDate: range.startDate,
          endDate: range.endDate,
        },
        {
          staleTime: query =>
            query.state.data?.unavailable
              ? AI_ADOPTION_UNAVAILABLE_STALE_TIME_MS
              : AI_ADOPTION_STALE_TIME_MS,
          trpc: {
            context: {
              skipBatch: true,
            },
          },
        }
      ),
      {
        enabled: true,
      }
    )
  );

  return { ...data, error, isLoading };
}

export function useOrganizationTrial(organizationId: string, options?: { enabled?: boolean }) {
  const trpc = useTRPC();
  const trialStatusHydrated = useOrganizationTrialStatusHydrated();
  return useQuery(
    trpc.organizations.trialStatus.queryOptions(
      { organizationId },
      {
        enabled: trialStatusHydrated && (options?.enabled ?? true),
        trpc: {
          context: {
            skipBatch: true,
          },
        },
      }
    )
  );
}

export function useOrganizationTrialStatus(
  organizationId: string,
  options?: { enabled?: boolean }
): OrganizationTrialDisplayStatus | 'loading' | 'error' {
  const trial = useOrganizationTrial(organizationId, options);
  if (trial.isError) return 'error';
  return trial.data?.status ?? 'loading';
}

export function useOrganizationDefaults(organizationId?: string) {
  return useQuery<OrganizationDefaultsResponse>({
    queryKey: ['organization-defaults', organizationId],
    queryFn: async (): Promise<OrganizationDefaultsResponse> => {
      if (!organizationId) {
        return { defaultModel: PRIMARY_DEFAULT_MODEL };
      }

      const response = await adminFetch(`/api/organizations/${organizationId}/defaults`);
      if (!response.ok) {
        throw new Error(`Failed to fetch defaults: ${response.status} ${response.statusText}`);
      }
      const body = await response.json();
      return OrganizationDefaultsResponseSchema.parse(body);
    },
    enabled: true,
  });
}

export function useOrganizationBillingDetails(organizationId: string) {
  const trpc = useTRPC();
  return useQuery(trpc.organizations.billingDetails.get.queryOptions({ organizationId }));
}

const useInvalidateOrganizationBillingDetails = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return function (_: unknown, { organizationId }: { organizationId: string }) {
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.billingDetails.get.queryKey({ organizationId }),
    });
  };
};

export function useUpdateOrganizationBillingCustomer() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateOrganizationBillingDetails();
  return useMutation(
    trpc.organizations.billingDetails.updateCustomer.mutationOptions({ onSuccess })
  );
}

export function useAddOrganizationTaxId() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateOrganizationBillingDetails();
  return useMutation(trpc.organizations.billingDetails.addTaxId.mutationOptions({ onSuccess }));
}

export function useDeleteOrganizationTaxId() {
  const trpc = useTRPC();
  const onSuccess = useInvalidateOrganizationBillingDetails();
  return useMutation(trpc.organizations.billingDetails.deleteTaxId.mutationOptions({ onSuccess }));
}
