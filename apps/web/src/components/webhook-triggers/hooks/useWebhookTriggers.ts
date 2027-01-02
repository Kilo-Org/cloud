import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { toast } from 'sonner';
import { useUtsBrowserStatus } from '@/components/auth/uts-browser-status-context';
import { isPeerSignOutNotice } from '@/lib/auth/browser-sign-out';
import {
  isWebhookTriggerListQueryKey,
  scopeWebhookTriggerQueryKey,
  type WebhookTriggerViewerScope,
} from '@/lib/webhook-triggers/query-scope';

function useWebhookTriggerViewer(clearListQueries = false) {
  const queryClient = useQueryClient();
  const uts = useUtsBrowserStatus();
  const viewerId = uts?.viewerUser?.id ?? '';
  const viewerSession = uts?.viewerSession ?? null;
  const identityReset = uts?.identityReset ?? 0;
  const identityScope = useMemo<WebhookTriggerViewerScope>(
    () => ({ viewerId, viewerSession, identityReset }),
    [viewerId, viewerSession, identityReset]
  );
  const identityKey =
    viewerId === '' ? null : `${viewerId}\u0000${viewerSession ?? ''}\u0000${identityReset}`;
  const identityKeyRef = useRef(identityKey);
  identityKeyRef.current = identityKey;
  const [retiredIdentityKey, setRetiredIdentityKey] = useState<string | null>(null);

  useEffect(() => {
    setRetiredIdentityKey(previous =>
      previous !== null && previous !== identityKey ? null : previous
    );
  }, [identityKey]);

  const active =
    uts === null
      ? true
      : uts.status === 'authenticated' &&
        uts.viewerRetained !== false &&
        identityKey !== null &&
        retiredIdentityKey !== identityKey;

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (!isPeerSignOutNotice(event.key, event.newValue)) return;
      const currentIdentityKey = identityKeyRef.current;
      if (currentIdentityKey !== null) {
        setRetiredIdentityKey(currentIdentityKey);
      }
      if (!clearListQueries) return;
      const predicate = (query: { queryKey: readonly unknown[] }) =>
        isWebhookTriggerListQueryKey(query.queryKey);
      void queryClient.cancelQueries({ predicate });
      for (const query of queryClient.getQueryCache().findAll({ predicate })) {
        query.reset();
      }
      queryClient.removeQueries({ predicate });
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [clearListQueries, queryClient]);

  return { active, identityScope, uts };
}

/**
 * Hook for fetching and managing webhook triggers.
 * Handles list query and delete mutation with cache invalidation.
 */
export function useWebhookTriggers(organizationId?: string) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { active, identityScope, uts } = useWebhookTriggerViewer(true);

  const listOptions = trpc.webhookTriggers.list.queryOptions({
    organizationId: organizationId ?? undefined,
    withEditability: true,
  });
  const query = useQuery({
    ...listOptions,
    queryKey: scopeWebhookTriggerQueryKey(listOptions.queryKey, identityScope),
    enabled: active,
  });

  const deleteMutation = useMutation(
    trpc.webhookTriggers.delete.mutationOptions({
      onSuccess: () => {
        toast.success('Trigger deleted successfully');
        void queryClient.invalidateQueries({ queryKey: trpc.webhookTriggers.list.queryKey() });
      },
      onError: err => {
        toast.error(`Failed to delete trigger: ${err.message}`);
      },
    })
  );

  const deleteTrigger = (triggerId: string) => {
    if (!active) return;
    deleteMutation.mutate({
      triggerId,
      organizationId: organizationId ?? undefined,
    });
  };

  const refetch = useCallback(() => {
    if (!active) return Promise.resolve(undefined);
    return query.refetch();
  }, [active, query.refetch]);

  const identityResolving = uts !== null && uts.status !== 'unauthenticated' && !active;

  return {
    triggers: active ? (query.data ?? []) : [],
    isLoading: active ? query.isLoading : identityResolving,
    isError: active ? query.isError : false,
    error: active ? query.error : null,
    refetch,
    deleteTrigger,
    isDeleting: active ? deleteMutation.isPending : false,
  };
}

export function useInvokeWebhookTrigger(organizationId?: string) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { active } = useWebhookTriggerViewer();
  const invocationInFlightRef = useRef(false);
  const [invokingTriggerId, setInvokingTriggerId] = useState<string | null>(null);

  const invokeMutation = useMutation({
    ...trpc.webhookTriggers.invoke.mutationOptions({
      onSuccess: () => {
        toast.success('Run queued');
      },
      onError: error => {
        toast.error(`Failed to queue run: ${error.message}`);
      },
      onSettled: (_data, _error, variables) => {
        invocationInFlightRef.current = false;
        setInvokingTriggerId(null);
        const input = {
          triggerId: variables.triggerId,
          organizationId: variables.organizationId,
        };
        void queryClient.invalidateQueries({
          queryKey: trpc.webhookTriggers.listRequests.queryKey(input),
        });
        void queryClient.invalidateQueries({
          queryKey: trpc.webhookTriggers.listRequestSummaries.queryKey(input),
        });
      },
    }),
    retry: false,
  });

  const invokeTrigger = useCallback(
    async (triggerId: string) => {
      if (!active || invocationInFlightRef.current) return;

      invocationInFlightRef.current = true;
      setInvokingTriggerId(triggerId);
      return await invokeMutation.mutateAsync({
        triggerId,
        organizationId: organizationId ?? undefined,
      });
    },
    [active, invokeMutation, organizationId]
  );

  return {
    invokeTrigger,
    isInvoking: active && invokeMutation.isPending,
    invokingTriggerId: active ? invokingTriggerId : null,
  };
}
