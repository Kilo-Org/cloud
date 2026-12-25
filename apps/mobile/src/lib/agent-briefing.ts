import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { toast } from 'sonner-native';

import { i18n } from '@/i18n';
import { briefingDismissalsGenerationKey } from '@/lib/agent-briefing-mutation-keys';
import { purgeInaccessibleBriefingCache } from '@/lib/agent-briefing-cache';
import {
  briefingAccessDenied,
  canReadBriefingContext,
  currentBriefingRefetchInterval,
  readableBriefingOrganizationIds,
} from '@/lib/agent-briefing-state';
import {
  BRIEFING_DISMISSALS_KEY,
  type BriefingDismissal,
  readBriefingDismissals,
} from '@/lib/agent-briefing-dismissals';
import { useAuth } from '@/lib/auth/auth-context';
import { isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { useOrganizationsList } from '@/lib/hooks/use-organizations-list';
import { dateTimeFormat } from '@/lib/intl-cache';
import { useRouteFocused } from '@/lib/navigation/route-focus';
import { readCacheScope } from '@/lib/persist/cache-scope';
import * as encryptedKv from '@/lib/persist/encrypted-kv';
import { useTRPC } from '@/lib/trpc';

export type BriefingReport = inferRouterOutputs<MobileRouter>['agentBriefing']['get'];
export type BriefingPreferences = inferRouterOutputs<MobileRouter>['agentBriefing']['preferences'];
export const BRIEFING_PATH = '/(app)/agent-briefing' as const;

export function useBriefingAccess() {
  const { hasSession, isSigningOut } = useAuth();
  const memberships = useOrganizationsList();
  const enabled = hasSession && !isSigningOut;
  const organizationIds = briefingAccessDenied(memberships.error)
    ? []
    : readableBriefingOrganizationIds(memberships.data ?? []);
  return {
    enabled,
    canRead: (organizationId: string | null) =>
      canReadBriefingContext(organizationId, enabled, organizationIds),
  };
}

export function useBriefings(organizationId: string | null) {
  const trpc = useTRPC();
  const access = useBriefingAccess();
  const routeFocused = useRouteFocused();
  const query = useQuery({
    ...trpc.agentBriefing.list.queryOptions({
      scope: organizationId === null ? 'personal' : 'organization',
      organizationId: organizationId ?? undefined,
      currentOnly: true,
      limit: 1,
    }),
    enabled: access.canRead(organizationId),
    staleTime: 30_000,
    refetchInterval: currentQuery => {
      const reports =
        briefingAccessDenied(currentQuery.state.error) || !currentQuery.state.data
          ? undefined
          : currentQuery.state.data.reports.filter(report =>
              access.canRead(report.context.organizationId)
            );
      return currentBriefingRefetchInterval(reports, routeFocused);
    },
    refetchIntervalInBackground: false,
  });
  useBriefingInvalidation(query.error);
  return {
    ...query,
    reports: briefingAccessDenied(query.error)
      ? []
      : (query.data?.reports.filter(report => access.canRead(report.context.organizationId)) ?? []),
  };
}

export function useBriefingDismissals() {
  const client = useQueryClient();
  const { userId } = useCurrentUserId();
  const { authEpoch } = useAuth();
  const queryKey = [BRIEFING_DISMISSALS_KEY, userId] as const;
  const generationKey = briefingDismissalsGenerationKey(userId);
  const query = useQuery({
    queryKey,
    enabled: Boolean(userId) && !isSignOutActive(),
    networkMode: 'always',
    staleTime: Infinity,
    queryFn: async () => {
      if (!userId) {
        return [];
      }
      const dismissals = await readBriefingDismissals(userId, authEpoch);
      return dismissals;
    },
  });
  const save = useMutation({
    networkMode: 'always',
    mutationFn: async (items: BriefingDismissal[]) => {
      if (!userId || !isCurrentAuthEpoch(authEpoch) || isSignOutActive()) {
        return;
      }
      await encryptedKv.setItem(
        readCacheScope(userId),
        BRIEFING_DISMISSALS_KEY,
        JSON.stringify(items)
      );
      if (!isCurrentAuthEpoch(authEpoch) || isSignOutActive()) {
        await encryptedKv.removeItem(readCacheScope(userId), BRIEFING_DISMISSALS_KEY);
      }
    },
    onMutate: async items => {
      await client.cancelQueries({ queryKey });
      const generation = nextMutationGeneration(generationKey);
      const previous = client.getQueryData<BriefingDismissal[]>(queryKey);
      client.setQueryData(queryKey, items);
      return { previous, generation };
    },
    onError: (_error, _items, context) => {
      if (context && isLatestMutationGeneration(generationKey, context.generation)) {
        client.setQueryData(queryKey, context.previous);
      }
      toast.error(i18n.t('common.couldNotSaveSetting'));
    },
  });
  return {
    ...query,
    save,
    dismiss: (report: BriefingReport) => {
      save.mutate([
        ...(client.getQueryData<BriefingDismissal[]>(queryKey) ?? []).filter(
          item => item.reportId !== report.id
        ),
        {
          reportId: report.id,
          organizationId: report.context.organizationId,
          expiresAt: new Date(
            Date.parse(report.morningEndAt) + 30 * 24 * 60 * 60 * 1000
          ).toISOString(),
          synced: false,
        },
      ]);
    },
  };
}

export function useBriefingPreferences() {
  const trpc = useTRPC();
  const access = useBriefingAccess();
  const input = {
    timezone: dateTimeFormat(undefined, {}).resolvedOptions().timeZone,
  };
  return useQuery({
    ...trpc.agentBriefing.preferences.queryOptions(input),
    enabled: access.enabled,
    staleTime: 60_000,
  });
}

export function useBriefingInvalidation(error: unknown) {
  const client = useQueryClient();
  const { authEpoch } = useAuth();
  const { userId } = useCurrentUserId();
  const memberships = useOrganizationsList();
  const denied = briefingAccessDenied(error);
  // Only a settled membership list can say which contexts are still readable;
  // an unsettled one would make every organization look inaccessible.
  const membershipsData = memberships.isSuccess ? memberships.data : undefined;
  useEffect(() => {
    if (!denied || !membershipsData || !userId) {
      return;
    }
    const organizationIds = readableBriefingOrganizationIds(membershipsData);
    void (async () => {
      try {
        await purgeInaccessibleBriefingCache(client, { userId, authEpoch }, organizationIds);
      } catch {
        // Best-effort: the denied screen already renders its permission state,
        // and the next membership read runs this prune again.
      }
    })();
  }, [authEpoch, client, denied, membershipsData, userId]);
}
