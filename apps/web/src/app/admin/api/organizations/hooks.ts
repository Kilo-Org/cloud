import type { OrganizationSortableField } from '@/types/admin';
import type { PageSize } from '@kilocode/web-shared/types/pagination';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import type { OrganizationPlan } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { StripeSubscriptionStatusValue } from '@/lib/admin/stripe-subscription-statuses';
import { useEffect } from 'react';

const MAX_TIMEOUT_MS = 2_147_483_647;

export function useClearOrganizationKiloPassPaymentReview() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return useMutation(
    trpc.organizations.admin.clearKiloPassPaymentReview.mutationOptions({
      onSuccess: (_data, variables) =>
        queryClient.invalidateQueries({
          queryKey: trpc.organizations.admin.getKiloPassSummary.queryKey({
            organizationId: variables.organizationId,
          }),
        }),
    })
  );
}

export function useDeleteOrganization() {
  const queryClient = useQueryClient();
  const trpc = useTRPC();

  return useMutation(
    trpc.organizations.admin.delete.mutationOptions({
      onSuccess: (_data, variables) => {
        void queryClient.invalidateQueries({
          queryKey: trpc.organizations.withMembers.queryKey({
            organizationId: variables.organizationId,
          }),
        });
        void queryClient.invalidateQueries({
          queryKey: trpc.organizations.getSummary.queryKey({
            organizationId: variables.organizationId,
          }),
        });
        void queryClient.invalidateQueries({
          queryKey: trpc.organizations.getPaymentSummary.queryKey({
            organizationId: variables.organizationId,
          }),
        });
        void queryClient.invalidateQueries({ queryKey: trpc.organizations.admin.list.pathKey() });
      },
    })
  );
}

export function useInvalidateOrganizationCredits() {
  const queryClient = useQueryClient();
  const trpc = useTRPC();

  return ({ organizationId }: { organizationId: string }) => {
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.withMembers.queryKey({ organizationId }),
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.getSummary.queryKey({ organizationId }),
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.getPaymentSummary.queryKey({ organizationId }),
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.admin.getDetails.queryKey({ organizationId }),
    });
    void queryClient.invalidateQueries({ queryKey: trpc.organizations.admin.list.pathKey() });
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
  };
}

export function useGrantOrganizationCredit() {
  const invalidateCredits = useInvalidateOrganizationCredits();
  const trpc = useTRPC();

  return useMutation(
    trpc.organizations.admin.grantCredit.mutationOptions({
      onSuccess: (_data, variables) => {
        invalidateCredits(variables);
      },
    })
  );
}

export function useUpdateOrganizationCreditExpiry() {
  const invalidateCredits = useInvalidateOrganizationCredits();
  const trpc = useTRPC();

  return useMutation(
    trpc.organizations.admin.updateCreditExpiry.mutationOptions({
      onSuccess: (_data, variables) => {
        invalidateCredits(variables);
      },
    })
  );
}

export function useNullifyOrganizationCredits() {
  const invalidateCredits = useInvalidateOrganizationCredits();
  const trpc = useTRPC();

  return useMutation(
    trpc.organizations.admin.nullifyCredits.mutationOptions({
      onSuccess: (_data, variables) => {
        invalidateCredits(variables);
      },
    })
  );
}

type UseOrganizationsListParams = {
  page: number;
  limit: PageSize;
  sortBy: OrganizationSortableField;
  sortOrder: 'asc' | 'desc';
  search: string;
  mode?: 'paying' | 'trial' | 'all';
  include_deleted?: boolean;
  stripe_status?: string;
  plan?: string;
  has_usage?: boolean;
  has_multiple_users?: boolean;
  trial_ending_in_future?: boolean;
};

export function useOrganizationsList(params: UseOrganizationsListParams) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.admin.list.queryOptions({
      page: params.page,
      limit: params.limit,
      sortBy: params.sortBy,
      sortOrder: params.sortOrder,
      search: params.search,
      mode: params.mode,
      include_deleted: params.include_deleted ?? false,
      stripe_status: params.stripe_status as StripeSubscriptionStatusValue | '' | undefined,
      plan: params.plan as '' | OrganizationPlan | undefined,
      has_usage: params.has_usage ?? false,
      has_multiple_users: params.has_multiple_users ?? false,
      trial_ending_in_future: params.trial_ending_in_future ?? false,
    })
  );
}

export function useSearchParentMembers(organizationId: string, search: string, enabled: boolean) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.admin.searchParentMembers.queryOptions(
      { organizationId, search },
      { enabled: enabled && search.trim().length > 0 }
    )
  );
}

export function useAddMember(organizationId: string) {
  const queryClient = useQueryClient();
  const trpc = useTRPC();

  return useMutation(
    trpc.organizations.admin.addMember.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({
          queryKey: trpc.organizations.withMembers.queryKey({ organizationId }),
        });
      },
    })
  );
}

export function useAdminOrganizationDetails(organizationId: string, enabled = true) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.admin.getDetails.queryOptions(
      {
        organizationId,
      },
      { enabled }
    )
  );
}

export function useAdminOrganizationKiloPassSummary(organizationId: string) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.admin.getKiloPassSummary.queryOptions({
      organizationId,
    })
  );
}

export function useAdminOrganizationServiceFeeExemption(organizationId: string) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.admin.getServiceFeeExemption.queryOptions({
      organizationId,
    })
  );
}

export function useSetOrganizationServiceFeeExemption() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return useMutation(
    trpc.organizations.admin.setServiceFeeExemption.mutationOptions({
      onSuccess: (_data, variables) => {
        void queryClient.invalidateQueries({
          queryKey: trpc.organizations.admin.getServiceFeeExemption.queryKey({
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

export function useAdminOrganizationHierarchy(organizationId: string, enabled: boolean) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.admin.getHierarchy.queryOptions(
      {
        organizationId,
      },
      { enabled }
    )
  );
}

export function useSearchAdminOrganizations(
  search: string,
  limit = 10,
  childOfOrganizationId?: string,
  enabled = true
) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.admin.search.queryOptions(
      {
        search,
        limit,
        childOfOrganizationId,
      },
      { enabled: enabled && search.trim().length > 0 }
    )
  );
}

export function useSetParentOrganization(organizationId: string) {
  const queryClient = useQueryClient();
  const trpc = useTRPC();

  return useMutation(
    trpc.organizations.admin.setParent.mutationOptions({
      onSuccess: (_data, variables) => {
        const hierarchyOrganizationIds = new Set([
          organizationId,
          variables.organizationId,
          ...(variables.parentOrganizationId ? [variables.parentOrganizationId] : []),
        ]);
        for (const id of hierarchyOrganizationIds) {
          void queryClient.invalidateQueries({
            queryKey: trpc.organizations.admin.getHierarchy.queryKey({ organizationId: id }),
          });
          void queryClient.invalidateQueries({
            queryKey: trpc.organizations.withMembers.queryKey({ organizationId: id }),
          });
        }
        void queryClient.invalidateQueries({
          queryKey: trpc.organizations.admin.getDetails.queryKey({
            organizationId: variables.organizationId,
          }),
        });
        void queryClient.invalidateQueries({
          queryKey: trpc.organizations.trialStatus.queryKey({
            organizationId: variables.organizationId,
          }),
        });
        void queryClient.invalidateQueries({
          queryKey: trpc.organizations.admin.getKiloPassSummary.queryKey({
            organizationId: variables.organizationId,
          }),
        });
        void queryClient.invalidateQueries({ queryKey: trpc.organizations.admin.list.pathKey() });
      },
    })
  );
}

function useDirectoryBindingInvalidation(organizationId: string) {
  const queryClient = useQueryClient();
  const trpc = useTRPC();

  return (childOrganizationId: string) => {
    const hierarchyOrganizationIds = new Set([organizationId, childOrganizationId]);
    for (const id of hierarchyOrganizationIds) {
      void queryClient.invalidateQueries({
        queryKey: trpc.organizations.admin.getHierarchy.queryKey({ organizationId: id }),
      });
    }
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.withMembers.queryKey({
        organizationId: childOrganizationId,
      }),
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.organizations.admin.getDetails.queryKey({
        organizationId: childOrganizationId,
      }),
    });
    void queryClient.invalidateQueries({ queryKey: trpc.organizations.admin.list.pathKey() });
  };
}

export function useBindDirectoryGroup(organizationId: string) {
  const invalidateDirectoryBinding = useDirectoryBindingInvalidation(organizationId);
  const trpc = useTRPC();

  return useMutation(
    trpc.organizations.admin.bindDirectoryGroup.mutationOptions({
      onSuccess: (_data, variables) => invalidateDirectoryBinding(variables.organizationId),
    })
  );
}

export function useUnbindDirectoryGroup(organizationId: string) {
  const invalidateDirectoryBinding = useDirectoryBindingInvalidation(organizationId);
  const trpc = useTRPC();

  return useMutation(
    trpc.organizations.admin.unbindDirectoryGroup.mutationOptions({
      onSuccess: (_data, variables) => invalidateDirectoryBinding(variables.organizationId),
    })
  );
}

export function useCreateAdminOrganization(parentOrganizationId?: string) {
  const queryClient = useQueryClient();
  const trpc = useTRPC();

  return useMutation(
    trpc.organizations.admin.create.mutationOptions({
      onSuccess: () => {
        if (parentOrganizationId) {
          void queryClient.invalidateQueries({
            queryKey: trpc.organizations.admin.getHierarchy.queryKey({
              organizationId: parentOrganizationId,
            }),
          });
          void queryClient.invalidateQueries({
            queryKey: trpc.organizations.withMembers.queryKey({
              organizationId: parentOrganizationId,
            }),
          });
        }
        void queryClient.invalidateQueries({ queryKey: trpc.organizations.admin.list.pathKey() });
      },
    })
  );
}

export function useAdminOrganizationCreditTransactions(organizationId: string) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.admin.creditTransactions.queryOptions({
      organizationId,
    })
  );
}

export function useAdminOrganizationNextCreditExpiration(organizationId: string) {
  const trpc = useTRPC();
  const query = useQuery(
    trpc.organizations.admin.nextCreditExpiration.queryOptions({
      organizationId,
    })
  );
  const nextExpirationAt = query.data?.next_credit_expiration_at;
  const refetch = query.refetch;

  useEffect(() => {
    if (!nextExpirationAt) return;

    const expirationTime = new Date(nextExpirationAt).getTime();
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const scheduleRefetch = () => {
      const remainingMs = expirationTime - Date.now();
      if (remainingMs <= 0) {
        void refetch();
        return;
      }

      timeoutId = setTimeout(scheduleRefetch, Math.min(remainingMs + 100, MAX_TIMEOUT_MS));
    };

    scheduleRefetch();
    return () => {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    };
  }, [nextExpirationAt, refetch]);

  return query;
}
