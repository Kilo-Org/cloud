/* eslint-disable max-lines -- provider key screen keeps optimistic toggle tracking, key testing, and removal flows in one component */
import {
  hashKey,
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { toast } from 'sonner-native';

import { type ProviderKey, ProviderKeyRow } from '@/components/account/provider-key-row';
import { EmptyState } from '@/components/empty-state';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Card } from '@/components/ui/card';
import { useConfirmDialog } from '@/components/ui/dialog';
import { IconButton } from '@/components/ui/icon-button';
import { KeyRound, Plus } from '@/components/ui/icons';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  providerKeyAddHref,
  providerKeyNewHref,
  providerKeyPermissions,
  providerKeyScope,
  providerKeyScopeInput,
} from '@/lib/byok/provider-key-scope';
import { announceTestOutcome } from '@/lib/byok/key-test-outcome';
import { providerKeyName } from '@/lib/byok/provider-key-name';
import {
  isListReconciling,
  markListNeedsReconcile,
  reconcileList,
} from '@/lib/hooks/list-reconciliation';
import {
  assertCurrentMutationEpoch,
  isCurrentMutationEpoch,
  settleCurrentMutation,
} from '@/lib/hooks/mutation-auth-fence';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import { isRetryableTrpcError, trpcErrorVariant } from '@/lib/trpc-error';
import { useTRPC } from '@/lib/trpc';

const SKELETON_ROWS = [0, 1];

/**
 * The height the pending band already occupies: two key cards and the gap
 * between them. Every state that is not the key list keeps it, so the list
 * never moves when the skeletons are replaced by the settled state.
 */
const BODY_BAND_CLASS = 'min-h-64 gap-3';

/**
 * Per-row toggle state shared by overlapping setEnabled requests. Each request
 * keeps its own generation, while the track retains the last confirmed row so
 * two failures do not roll back to an intermediate optimistic value.
 */
type ToggleTrack = {
  baseline: ProviderKey | undefined;
  authEpoch: number;
  pending: Set<number>;
  confirmedGeneration: number;
  /**
   * True while the cached row holds an optimistic value that has not been
   * replaced by a confirmed server row or restored to the baseline.
   */
  optimistic: boolean;
  /**
   * Every generation whose server write succeeded while this track was live.
   * Two successes can commit on the server in either order, so once the last
   * request settles the list is invalidated to reconcile instead of trusting
   * the highest client generation alone.
   */
  successfulGenerations: Set<number>;
};

// Keep the epoch beside the original variables, never in the mutation input.
// Weak keys survive a hook render without retaining completed operations.
const operationEpochs = new WeakMap<object, number>();

/**
 * Tracks live per query client so a remounted screen shares pending and
 * confirmed generations with the screen it replaced. The key adds the scope,
 * row id and auth epoch, keeping responses tied to the account that issued them.
 */
const toggleTracksByClient = new WeakMap<QueryClient, Map<string, ToggleTrack>>();

function toggleTracksFor(queryClient: QueryClient): Map<string, ToggleTrack> {
  let tracks = toggleTracksByClient.get(queryClient);
  if (!tracks) {
    tracks = new Map();
    toggleTracksByClient.set(queryClient, tracks);
  }
  return tracks;
}

function dropPendingToggle(
  tracks: Map<string, ToggleTrack>,
  trackKey: string,
  generation: number
): ToggleTrack | undefined {
  const track = tracks.get(trackKey);
  if (!track) {
    return undefined;
  }
  track.pending.delete(generation);
  if (track.pending.size === 0 && tracks.get(trackKey) === track) {
    tracks.delete(trackKey);
  }
  return track;
}

/**
 * The keys of one scope: the caller's own, or an organization's.
 *
 * A key's value is never sent back to the app after it is saved, so no row has
 * an input for it: editing one means entering a new value to replace it, and
 * removing it is the only other way to change it. Enabling and disabling is
 * optimistic — it is one boolean the server echoes, so the switch answers the
 * tap at once and rolls back if the write fails.
 *
 * An organization's keys are readable by every member and writable by a
 * billing role, which is the rule every byok procedure applies; a personal
 * account is always its own owner.
 */
export function ProviderKeysScreen({ organizationId }: Readonly<{ organizationId?: string }>) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const router = useRouter();
  const queryClient = useQueryClient();
  const colors = useThemeColors();
  const { confirm, dialog } = useConfirmDialog();
  const [testingId, setTestingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const scope = providerKeyScope(organizationId);
  // A personal scope ignores the role it resolves; only an organization's
  // membership decides what the caller may do with the keys it reads.
  const { role, org, isResolving } = useOrgBoundary(organizationId);
  const permissions = providerKeyPermissions(scope, role);
  const scopeInput = providerKeyScopeInput(scope);
  const listKey = trpc.byok.list.queryKey(scopeInput);

  const keys = useQuery(trpc.byok.list.queryOptions(scopeInput));
  const listHash = hashKey(listKey);
  const toggleTracks = toggleTracksFor(queryClient);
  const rowMutationKey = (id: string) => `${listHash}:${id}`;
  const toggleTrackKey = (id: string, authEpoch: number) => `${listHash}:${id}:${authEpoch}`;

  /**
   * Cancel turns a paused retryer back to idle, after which the pause is
   * invisible, so callers sample this before cancelling the list read.
   */
  const isListStale = () => {
    const queryState = queryClient.getQueryState(listKey);
    return queryState?.status === 'error' || queryState?.fetchStatus === 'paused';
  };

  const applyConfirmedToggle = async (
    updated: ProviderKey,
    input: Readonly<{ id: string }>,
    context: Readonly<{ authEpoch: number; generation: number; stale: boolean }>
  ): Promise<boolean> => {
    const trackKey = toggleTrackKey(input.id, context.authEpoch);
    const track = toggleTracks.get(trackKey);
    if (
      !track ||
      track.authEpoch !== context.authEpoch ||
      !isCurrentMutationEpoch(context.authEpoch)
    ) {
      return false;
    }
    track.successfulGenerations.add(context.generation);
    if (context.generation > track.confirmedGeneration) {
      track.baseline = updated;
      track.confirmedGeneration = context.generation;
    }
    const superseded = [...track.pending].some(pending => pending > context.generation);
    if (track.confirmedGeneration !== context.generation || superseded) {
      return false;
    }
    const reconciling = isListReconciling(queryClient, listHash);
    const stale = context.stale || reconciling || isListStale();
    if (stale) {
      markListNeedsReconcile(queryClient, listHash);
      return true;
    }
    await queryClient.cancelQueries({ queryKey: listKey });
    if (
      toggleTracks.get(trackKey) !== track ||
      track.confirmedGeneration !== context.generation ||
      [...track.pending].some(pending => pending > context.generation) ||
      !isCurrentMutationEpoch(context.authEpoch)
    ) {
      return false;
    }
    if (isListReconciling(queryClient, listHash) || isListStale()) {
      markListNeedsReconcile(queryClient, listHash);
      return true;
    }
    queryClient.setQueryData<ProviderKey[]>(listKey, rows =>
      rows?.map(row => (row.id === input.id ? updated : row))
    );
    track.optimistic = false;
    return false;
  };

  const rollbackFailedToggle = async (
    input: Readonly<{ id: string }>,
    context: Readonly<{ authEpoch: number; generation: number; stale: boolean }>
  ): Promise<boolean> => {
    const trackKey = toggleTrackKey(input.id, context.authEpoch);
    const track = toggleTracks.get(trackKey);
    if (
      !track ||
      track.authEpoch !== context.authEpoch ||
      !isCurrentMutationEpoch(context.authEpoch) ||
      !isLatestMutationGeneration(rowMutationKey(input.id), context.generation)
    ) {
      return false;
    }
    // Sample staleness before cancellation so a list that turns failed or
    // paused mid-flight still rolls back its optimistic row.
    const reconciling = isListReconciling(queryClient, listHash);
    const wasStale = reconciling || isListStale();
    if (!reconciling) {
      await queryClient.cancelQueries({ queryKey: listKey });
      if (
        toggleTracks.get(trackKey) !== track ||
        track.authEpoch !== context.authEpoch ||
        !isCurrentMutationEpoch(context.authEpoch) ||
        !isLatestMutationGeneration(rowMutationKey(input.id), context.generation)
      ) {
        return false;
      }
    }
    const stale =
      context.stale || wasStale || isListStale() || isListReconciling(queryClient, listHash);
    const baseline = track.baseline;
    if (stale) {
      // Restore the confirmed row whenever this track still holds a pending
      // optimistic write, even if a newer generation started while stale and
      // therefore wrote nothing itself. A paused refresh must not keep the
      // rejected value from an earlier generation.
      if (track.optimistic) {
        if (baseline) {
          queryClient.setQueryData<ProviderKey[]>(listKey, rows =>
            rows?.map(row => (row.id === input.id ? baseline : row))
          );
        }
        track.optimistic = false;
      }
      markListNeedsReconcile(queryClient, listHash);
      return true;
    }
    if (!baseline) {
      track.optimistic = false;
      return false;
    }
    queryClient.setQueryData<ProviderKey[]>(listKey, rows =>
      rows?.map(row => (row.id === input.id ? baseline : row))
    );
    track.optimistic = false;
    return false;
  };

  const setEnabledOptions = trpc.byok.setEnabled.mutationOptions({
    onMutate: async input => {
      const authEpoch = operationEpochs.get(input) ?? currentAuthEpoch();
      operationEpochs.set(input, authEpoch);
      if (!isCurrentMutationEpoch(authEpoch)) {
        return undefined;
      }
      const reconciling = isListReconciling(queryClient, listHash);
      const stale = reconciling || isListStale();
      if (stale) {
        markListNeedsReconcile(queryClient, listHash);
      }
      // Cancelling when another mutation owns a reconciliation read would
      // abort it; this mutation is already on the reconciliation path.
      if (!reconciling) {
        await queryClient.cancelQueries({ queryKey: listKey });
        if (!isCurrentMutationEpoch(authEpoch)) {
          return undefined;
        }
      }
      const staleAfter = stale || isListStale() || isListReconciling(queryClient, listHash);
      if (staleAfter) {
        markListNeedsReconcile(queryClient, listHash);
      }
      const generation = nextMutationGeneration(rowMutationKey(input.id));
      const trackKey = toggleTrackKey(input.id, authEpoch);
      const currentRows = queryClient.getQueryData<ProviderKey[]>(listKey);
      const existing = toggleTracks.get(trackKey);
      const track: ToggleTrack = existing ?? {
        baseline: currentRows?.find(row => row.id === input.id),
        authEpoch,
        pending: new Set<number>(),
        confirmedGeneration: 0,
        optimistic: false,
        successfulGenerations: new Set<number>(),
      };
      track.pending.add(generation);
      toggleTracks.set(trackKey, track);
      // Writing the optimistic row would mark a failed or paused read as
      // successful and clear its notice before any recovery; keep the cached
      // rows untouched and reconcile once the request settles.
      if (!staleAfter) {
        queryClient.setQueryData<ProviderKey[]>(listKey, rows =>
          rows?.map(row => (row.id === input.id ? { ...row, is_enabled: input.is_enabled } : row))
        );
        track.optimistic = currentRows?.some(row => row.id === input.id) ?? false;
      }
      return { previousRow: track.baseline, generation, authEpoch, stale: staleAfter };
    },
    onSuccess: async (updated, input, context) => {
      if (!context) {
        return;
      }
      const trackKey = toggleTrackKey(input.id, context.authEpoch);
      let reconcile = await applyConfirmedToggle(updated, input, context);
      const settled = dropPendingToggle(toggleTracks, trackKey, context.generation);
      if (
        settled?.pending.size === 0 &&
        settled.successfulGenerations.size > 1 &&
        isCurrentMutationEpoch(context.authEpoch)
      ) {
        reconcile = true;
      }
      if (reconcile && isCurrentMutationEpoch(context.authEpoch)) {
        reconcileList(queryClient, listHash, listKey);
      }
    },
    onError: async (error, input, context) => {
      if (context) {
        const trackKey = toggleTrackKey(input.id, context.authEpoch);
        let reconcile = await rollbackFailedToggle(input, context);
        const settled = dropPendingToggle(toggleTracks, trackKey, context.generation);
        if (
          settled?.pending.size === 0 &&
          settled.successfulGenerations.size > 1 &&
          isCurrentMutationEpoch(context.authEpoch)
        ) {
          reconcile = true;
        }
        if (reconcile && isCurrentMutationEpoch(context.authEpoch)) {
          reconcileList(queryClient, listHash, listKey);
        }
      }
      if (isCurrentMutationEpoch(context?.authEpoch ?? operationEpochs.get(input))) {
        toast.error(error.message);
      }
    },
  });

  const setEnabled = useMutation({
    ...setEnabledOptions,
    mutationFn: async (input, context) => {
      const epoch = operationEpochs.get(input);
      assertCurrentMutationEpoch(epoch);
      if (!setEnabledOptions.mutationFn) {
        throw new Error('No mutationFn found');
      }
      const result = await settleCurrentMutation(
        epoch,
        setEnabledOptions.mutationFn(input, context)
      );
      return result;
    },
  });

  const test = useMutation(
    trpc.byok.testApiKey.mutationOptions({
      onSuccess: announceTestOutcome,
      onError: () => announcingToast.error(t('profile.providerKeys.testFailed')),
      onSettled: (_result, _error, input) => {
        setTestingId(current => (current === input.id ? null : current));
      },
    })
  );

  const removeOptions = trpc.byok.delete.mutationOptions({
    onMutate: async input => {
      const authEpoch = operationEpochs.get(input) ?? currentAuthEpoch();
      operationEpochs.set(input, authEpoch);
      if (!isCurrentMutationEpoch(authEpoch)) {
        return undefined;
      }
      const reconciling = isListReconciling(queryClient, listHash);
      const stale = reconciling || isListStale();
      if (stale) {
        markListNeedsReconcile(queryClient, listHash);
      }
      if (!reconciling) {
        await queryClient.cancelQueries({ queryKey: listKey });
        if (!isCurrentMutationEpoch(authEpoch)) {
          return undefined;
        }
      }
      const staleAfter = stale || isListStale() || isListReconciling(queryClient, listHash);
      if (staleAfter) {
        markListNeedsReconcile(queryClient, listHash);
      }
      return { authEpoch, stale: staleAfter };
    },
    onSuccess: async (_result, input, context) => {
      if (context && isCurrentMutationEpoch(context.authEpoch)) {
        const needsReconcile =
          context.stale || isListStale() || isListReconciling(queryClient, listHash);
        if (needsReconcile) {
          reconcileList(queryClient, listHash, listKey);
        } else {
          await queryClient.cancelQueries({ queryKey: listKey });
          if (isCurrentMutationEpoch(context.authEpoch)) {
            if (isListStale() || isListReconciling(queryClient, listHash)) {
              reconcileList(queryClient, listHash, listKey);
            } else {
              queryClient.setQueryData<ProviderKey[]>(listKey, rows =>
                rows?.filter(row => row.id !== input.id)
              );
            }
          }
        }
      }
      if (context && isCurrentMutationEpoch(context.authEpoch)) {
        announcingToast.success(t('profile.providerKeys.removed'));
      }
    },
    onError: (error, input, context) => {
      if (isCurrentMutationEpoch(context?.authEpoch ?? operationEpochs.get(input))) {
        if (context?.stale || isListReconciling(queryClient, listHash)) {
          reconcileList(queryClient, listHash, listKey);
        }
        toast.error(error.message);
      }
    },
    onSettled: (_result, _error, input) => {
      setDeletingId(current => (current === input.id ? null : current));
    },
  });

  const remove = useMutation({
    ...removeOptions,
    mutationFn: async (input, context) => {
      const epoch = operationEpochs.get(input);
      assertCurrentMutationEpoch(epoch);
      if (!removeOptions.mutationFn) {
        throw new Error('No mutationFn found');
      }
      const result = await settleCurrentMutation(epoch, removeOptions.mutationFn(input, context));
      return result;
    },
  });

  const confirmRemove = (providerKey: ProviderKey) => {
    confirm({
      title: t('profile.providerKeys.removeTitle', {
        provider: providerKeyName(providerKey.provider_id, providerKey.provider_name),
      }),
      message: t('profile.providerKeys.removeMessage'),
      confirmLabel: t('common.remove'),
      onConfirm: () => {
        setDeletingId(providerKey.id);
        const input = { ...scopeInput, id: providerKey.id };
        operationEpochs.set(input, currentAuthEpoch());
        remove.mutate(input);
      },
    });
  };

  if (scope.kind === 'organization' && (isResolving || org == null)) {
    // Not resolved, a failed organization list, or an id the viewer is not a
    // member of. The boundary owns all three, so a list that failed to load is
    // retryable instead of reading as a membership this screen cannot verify.
    return (
      <OrganizationBoundary
        title={t('profile.providerKeys.title')}
        organizationIdOverride={organizationId}
      />
    );
  }

  let body: ReactNode = null;
  if (keys.isPending) {
    body = (
      <>
        {SKELETON_ROWS.map(row => (
          <Card key={row}>
            <View className="flex-row items-center gap-3">
              <Skeleton className="h-4 w-32 max-w-full" />
              <View className="flex-1" />
              <Skeleton className="h-6 w-12 rounded-full" />
            </View>
            <Skeleton className="h-8 w-full rounded-md" />
          </Card>
        ))}
      </>
    );
  } else if (keys.isError) {
    // A terminal code (a refusal the server will repeat) gets the state its
    // cause names and no retry; anything else may answer differently next time.
    const retryable = isRetryableTrpcError(keys.error);
    body = (
      <QueryError
        variant={trpcErrorVariant(keys.error)}
        {...(retryable ? { onRetry: () => void keys.refetch(), isRetrying: keys.isFetching } : {})}
      />
    );
  } else if (keys.data.length === 0) {
    // The header's "+" is the screen's one create control, so the empty state
    // carries the title and its hint only.
    body = (
      <EmptyState
        placement="top"
        icon={KeyRound}
        title={t('profile.providerKeys.emptyTitle')}
        description={t('profile.providerKeys.emptyDescription')}
      />
    );
  } else {
    body = (
      <>
        {keys.data.map(providerKey => (
          <ProviderKeyRow
            key={providerKey.id}
            providerKey={providerKey}
            testing={testingId === providerKey.id}
            toggling={setEnabled.isPending && setEnabled.variables.id === providerKey.id}
            deleting={deletingId === providerKey.id}
            canEdit={permissions.canEdit}
            onTest={() => {
              setTestingId(providerKey.id);
              test.mutate({ ...scopeInput, id: providerKey.id });
            }}
            onToggle={enabled => {
              const input = { ...scopeInput, id: providerKey.id, is_enabled: enabled };
              operationEpochs.set(input, currentAuthEpoch());
              setEnabled.mutate(input);
            }}
            onEdit={() => {
              router.push(providerKeyNewHref(scope, providerKey.provider_id, providerKey.id));
            }}
            onDelete={() => {
              confirmRemove(providerKey);
            }}
          />
        ))}
      </>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('profile.providerKeys.title')}
        backFallback={PROFILE_TAB_HREF}
        headerRight={
          permissions.canEdit ? (
            <IconButton
              accessibilityLabel={t('profile.providerKeys.add')}
              onPress={() => {
                router.push(providerKeyAddHref(scope));
              }}
            >
              <Plus size={20} color={colors.foreground} />
            </IconButton>
          ) : undefined
        }
      />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <Text variant="muted">
          {scope.kind === 'organization'
            ? t('profile.providerKeys.orgDescription')
            : t('profile.providerKeys.description')}
        </Text>
        {scope.kind === 'organization' && !permissions.canEdit ? (
          <Text variant="muted">{t('profile.providerKeys.viewOnly')}</Text>
        ) : null}
        <View className={BODY_BAND_CLASS}>{body}</View>
      </TabScreenScrollView>
      {dialog}
    </View>
  );
}
