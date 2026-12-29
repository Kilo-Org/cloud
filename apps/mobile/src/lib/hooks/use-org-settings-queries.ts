import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { toast } from 'sonner-native';

import { orgAuditLogQueryKey } from '@/lib/hooks/use-org-billing-queries';
import { type OrgWithMembers } from '@/lib/hooks/use-organization-queries';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { organizationErrorMessage } from '@/lib/server-error-copy';
import { useTRPC } from '@/lib/trpc';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/**
 * One organization's AI guardrail configuration and the save that replaces it.
 *
 * `enabled` must be the screen's own resolved permission: both procedures are
 * `organizationAdmin` ones, so a member's read would be refused rather than
 * answered emptily.
 */
export function useOrgGuardrails(organizationId: string | null, enabled: boolean) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.guardrails.get.queryOptions(
      { organizationId: organizationId ?? '' },
      { enabled: enabled && organizationId != null, ...SETTLE_WHILE_OFFLINE }
    )
  );
}

/**
 * Saves the organization's AI guardrail configuration. The write is an
 * organizationAdmin procedure, so a refusal lands on a reader the screen
 * already gated by role; this module renders no billing step under the toast,
 * so the refusal copy itself names the destination to a money role instead of
 * claiming an owner must act.
 */
export function useSaveOrgGuardrails(organizationId: string | null, canManageBilling = false) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return useMutation(
    trpc.organizations.guardrails.update.mutationOptions({
      networkMode: 'always',
      onSuccess: async result => {
        if (organizationId != null) {
          queryClient.setQueryData(
            trpc.organizations.guardrails.get.queryKey({ organizationId }),
            result
          );
        }
        await queryClient.invalidateQueries({
          queryKey: trpc.organizations.withMembers.queryKey({
            organizationId: organizationId ?? '',
          }),
        });
        if (organizationId != null) {
          await reconcileFirstPage(queryClient, orgAuditLogQueryKey(organizationId));
        }
      },
      onError: error => {
        toast.error(organizationErrorMessage(error, canManageBilling, 'absent'));
      },
    })
  );
}

/** The model catalog this organization may use, as the member audience sees it. */
export function useOrgAvailableModels(organizationId: string | null, enabled: boolean) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.settings.listAvailableModels.queryOptions(
      { organizationId: organizationId ?? '', audience: 'member' },
      { enabled: enabled && organizationId != null, ...SETTLE_WHILE_OFFLINE }
    )
  );
}

/**
 * The gateway's whole catalog, before the organization's policy filters it.
 * `useOrgAvailableModels` omits denied models, so the editor needs this
 * one to show the models it blocks and let an admin allow them again — the same
 * unfiltered source the web editor's Models tab reads.
 */
export function useOrgModelCatalog(enabled: boolean) {
  const trpc = useTRPC();
  return useQuery(trpc.models.list.queryOptions(undefined, { enabled, ...SETTLE_WHILE_OFFLINE }));
}

/**
 * The gateway's display name for each inference provider, by the slug the
 * organization's own lists store. An empty answer means the gateway has no
 * snapshot stored, so every caller falls back to the slug it already holds.
 */
export function useProviderDisplayNames(enabled: boolean) {
  const trpc = useTRPC();
  return useQuery(
    trpc.models.providerNames.queryOptions(undefined, { enabled, ...SETTLE_WHILE_OFFLINE })
  );
}

/** The gateway's own two settings; `available` says whether the organization may change them. */
export function useOrgGatewaySettings(organizationId: string | null, enabled: boolean) {
  const trpc = useTRPC();
  return useQuery(
    trpc.organizations.settings.getGatewaySettings.queryOptions(
      { organizationId: organizationId ?? '' },
      { enabled: enabled && organizationId != null, ...SETTLE_WHILE_OFFLINE }
    )
  );
}

/** The gateway settings payload both the query and the screen's props name. */
export type OrgGatewaySettings = RouterOutputs['organizations']['settings']['getGatewaySettings'];

/**
 * Saves provider access and explicit model changes in one policy update.
 */
export function useSaveOrgModelAccess(organizationId: string | null, canManageBilling = false) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return useMutation(
    trpc.organizations.settings.updateAllowLists.mutationOptions({
      networkMode: 'always',
      onSuccess: async () => {
        if (organizationId != null) {
          await Promise.all([
            queryClient.invalidateQueries({
              queryKey: trpc.organizations.withMembers.queryKey({ organizationId }),
            }),
            queryClient.invalidateQueries({
              queryKey: trpc.organizations.list.queryKey(),
            }),
            queryClient.invalidateQueries({
              queryKey: trpc.organizations.settings.listAvailableModels.queryKey({
                organizationId,
                audience: 'member',
              }),
            }),
            reconcileFirstPage(queryClient, orgAuditLogQueryKey(organizationId)),
          ]);
        }
      },
      onError: error => {
        toast.error(organizationErrorMessage(error, canManageBilling, 'absent'));
      },
    })
  );
}

export function useSaveOrgGatewaySettings(organizationId: string | null, canManageBilling = false) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return useMutation(
    trpc.organizations.settings.updateGatewaySettings.mutationOptions({
      networkMode: 'always',
      onSuccess: async () => {
        if (organizationId != null) {
          await queryClient.invalidateQueries({
            queryKey: trpc.organizations.settings.getGatewaySettings.queryKey({ organizationId }),
          });
          await reconcileFirstPage(queryClient, orgAuditLogQueryKey(organizationId));
        }
      },
      onError: error => {
        toast.error(organizationErrorMessage(error, canManageBilling, 'absent'));
      },
    })
  );
}

/** Saves the organization's browser access policy and refreshes its settings reads. */
export function useSaveOrgBrowserControl(organizationId: string | null, canManageBilling = false) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return useMutation(
    trpc.organizations.settings.updateBrowserControl.mutationOptions({
      networkMode: 'always',
      onSuccess: async (result, input) => {
        if (organizationId == null) {
          return;
        }
        const key = trpc.organizations.withMembers.queryKey({
          organizationId: input.organizationId,
        });
        queryClient.setQueryData<OrgWithMembers>(key, org => {
          if (!org) {
            return org;
          }
          const updated: OrgWithMembers = {
            ...org,
            settings: {
              ...org.settings,
              browserControl: result.browserControl,
              browserAllowedOrigins: result.browserAllowedOrigins,
            },
          };
          return updated;
        });
        await queryClient.invalidateQueries({ queryKey: key });
        await reconcileFirstPage(queryClient, orgAuditLogQueryKey(organizationId));
      },
      onError: error => {
        toast.error(organizationErrorMessage(error, canManageBilling, 'absent'));
      },
    })
  );
}

/** Saves the organization's local session sync policy and refreshes its settings reads. */
export function useSaveOrgLocalSessionSync(
  organizationId: string | null,
  canManageBilling = false
) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return useMutation(
    trpc.organizations.settings.updateLocalSessionSync.mutationOptions({
      networkMode: 'always',
      onSuccess: async (result, input) => {
        if (organizationId == null) {
          return;
        }
        const key = trpc.organizations.withMembers.queryKey({
          organizationId: input.organizationId,
        });
        queryClient.setQueryData<OrgWithMembers>(key, org => {
          if (!org) {
            return org;
          }
          const updated: OrgWithMembers = {
            ...org,
            settings: { ...org.settings, localSessionSync: result.localSessionSync },
          };
          return updated;
        });
        await queryClient.invalidateQueries({ queryKey: key });
        await reconcileFirstPage(queryClient, orgAuditLogQueryKey(organizationId));
      },
      onError: error => {
        toast.error(organizationErrorMessage(error, canManageBilling, 'absent'));
      },
    })
  );
}
