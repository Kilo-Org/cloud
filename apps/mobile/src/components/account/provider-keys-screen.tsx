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

import { ByokKiloCreditsFallbackCard } from '@/components/account/byok-kilo-credits-fallback-card';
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
  canEditKiloCreditsFallback,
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

function catalogModeConfirmation(serveCatalogModels: boolean, isOrganization: boolean) {
  if (serveCatalogModels) {
    return {
      titleKey: 'profile.providerKeys.catalogMode.confirmEnableTitle',
      messageKey: isOrganization
        ? 'profile.providerKeys.catalogMode.confirmEnableMessageOrganization'
        : 'profile.providerKeys.catalogMode.confirmEnableMessage',
      confirmLabelKey: 'profile.providerKeys.catalogMode.confirmEnableLabel',
    };
  }
  return {
    titleKey: 'profile.providerKeys.catalogMode.confirmDisableTitle',
    messageKey: isOrganization
      ? 'profile.providerKeys.catalogMode.confirmDisableMessageOrganization'
      : 'profile.providerKeys.catalogMode.confirmDisableMessage',
    confirmLabelKey: 'profile.providerKeys.catalogMode.confirmDisableLabel',
  };
}

type ToggleField = 'is_enabled' | 'serve_catalog_models';

/** The row a generation wrote optimistically, tied to its cache snapshot. */
type OptimisticToggle = {
  generation: number;
  row: ProviderKey;
};

/**
 * Per-row toggle state shared by overlapping requests for one field. Each
 * request keeps its own generation, while the track retains the last confirmed
 * row so two failures do not roll back to an intermediate optimistic value.
 */
type ToggleTrack = {
  listHash: string;
  rowId: string;
  field: ToggleField;
  baseline: ProviderKey | undefined;
  authEpoch: number;
  pending: Set<number>;
  confirmedGeneration: number;
  /**
   * Present while the cached row still holds an unconfirmed optimistic write
   * that has not been replaced by a confirmed server row or restored to the
   * baseline.
   */
  optimistic: OptimisticToggle | undefined;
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
const trackReadWatchersByClient = new WeakMap<QueryClient, () => void>();

function toggleTracksFor(queryClient: QueryClient): Map<string, ToggleTrack> {
  let tracks = toggleTracksByClient.get(queryClient);
  if (!tracks) {
    tracks = new Map();
    toggleTracksByClient.set(queryClient, tracks);
  }
  return tracks;
}

/**
 * A settled server read replaces the cached rows, so any optimistic snapshot
 * captured before it no longer describes the cache even when structural
 * sharing keeps the same row object reference. Refresh each track's baseline
 * from that read so a later generation on the same pending track rolls back to
 * the confirmed row instead of the pre-read snapshot.
 */
function ensureTrackReadWatcher(queryClient: QueryClient): void {
  if (trackReadWatchersByClient.has(queryClient)) {
    return;
  }
  const unsubscribe = queryClient.getQueryCache().subscribe(event => {
    if (event.type !== 'updated') {
      return;
    }
    const action = event.action;
    if (action.type !== 'success' || action.manual) {
      return;
    }
    const tracks = toggleTracksByClient.get(queryClient);
    if (!tracks) {
      return;
    }
    const eventQueryKey: readonly unknown[] = event.query.queryKey;
    const readHash = hashKey(eventQueryKey);
    const readRows = queryClient.getQueryData<ProviderKey[]>(eventQueryKey);
    for (const track of tracks.values()) {
      if (track.listHash === readHash) {
        track.optimistic = undefined;
        if (readRows) {
          const freshRow = readRows.find(row => row.id === track.rowId);
          if (freshRow) {
            track.baseline = freshRow;
          }
        }
      }
    }
  });
  trackReadWatchersByClient.set(queryClient, unsubscribe);
}

function releaseTrackReadWatcherIfIdle(
  queryClient: QueryClient,
  tracks: Map<string, ToggleTrack>
): void {
  if (tracks.size > 0) {
    return;
  }
  const unsubscribe = trackReadWatchersByClient.get(queryClient);
  if (unsubscribe) {
    unsubscribe();
    trackReadWatchersByClient.delete(queryClient);
  }
}

function dropPendingToggle(
  queryClient: QueryClient,
  tracks: Map<string, ToggleTrack>,
  settled: Readonly<{ trackKey: string; generation: number }>
): ToggleTrack | undefined {
  const track = tracks.get(settled.trackKey);
  if (!track) {
    return undefined;
  }
  track.pending.delete(settled.generation);
  if (track.pending.size === 0 && tracks.get(settled.trackKey) === track) {
    tracks.delete(settled.trackKey);
    releaseTrackReadWatcherIfIdle(queryClient, tracks);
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
  const rowMutationKey = (id: string, field: ToggleField) => `${listHash}:${id}:${field}`;
  const toggleTrackKey = (id: string, field: ToggleField, authEpoch: number) =>
    `${listHash}:${id}:${field}:${authEpoch}`;

  /**
   * Cancel turns a paused retryer back to idle, after which the pause is
   * invisible, so callers sample this before cancelling the list read.
   */
  const isListStale = () => {
    const queryState = queryClient.getQueryState(listKey);
    return queryState?.status === 'error' || queryState?.fetchStatus === 'paused';
  };

  /**
   * Keep every pending track's optimistic snapshot pointing at the row this
   * screen just wrote, so a later failure on one field still rolls back after
   * another field of the same row changed concurrently. Rows written outside
   * the screen's mutation handlers keep their old identity and are therefore
   * never rolled back by a stale failure.
   */
  const adoptWrittenRow = (id: string, row: ProviderKey) => {
    const tracks = toggleTracksByClient.get(queryClient);
    if (!tracks) {
      return;
    }
    for (const candidate of tracks.values()) {
      if (
        candidate.listHash === listHash &&
        candidate.rowId === id &&
        candidate.optimistic &&
        candidate.optimistic.row[candidate.field] === row[candidate.field]
      ) {
        candidate.optimistic.row = row;
      }
    }
  };

  const writeRow = (id: string, build: (row: ProviderKey) => ProviderKey) => {
    queryClient.setQueryData<ProviderKey[]>(listKey, rows => {
      if (!rows) {
        return rows;
      }
      const nextRows = rows.map(row => {
        if (row.id !== id) {
          return row;
        }
        const nextRow = build(row);
        adoptWrittenRow(id, nextRow);
        return nextRow;
      });
      return nextRows;
    });
  };

  const pendingToggleValue = (id: string, field: ToggleField) => {
    const tracks = toggleTracksByClient.get(queryClient);
    if (!tracks) {
      return undefined;
    }
    let value: boolean | undefined = undefined;
    for (const candidate of tracks.values()) {
      if (
        candidate.listHash === listHash &&
        candidate.rowId === id &&
        candidate.field === field &&
        candidate.optimistic
      ) {
        value = candidate.optimistic.row[field];
      }
    }
    return value;
  };

  const withCurrentCatalogMode = (nextRow: ProviderKey, currentRow: ProviderKey) => {
    const current =
      pendingToggleValue(currentRow.id, 'serve_catalog_models') ?? currentRow.serve_catalog_models;
    if (nextRow.serve_catalog_models === current) {
      return nextRow;
    }
    return { ...nextRow, serve_catalog_models: current };
  };

  const cachedOptimisticRow = (track: ToggleTrack, id: string) => {
    const optimistic = track.optimistic;
    if (!optimistic) {
      return undefined;
    }
    const cachedRow = queryClient.getQueryData<ProviderKey[]>(listKey)?.find(row => row.id === id);
    return cachedRow === optimistic.row ? optimistic : undefined;
  };

  /**
   * Put the last confirmed row back while the cache still holds an
   * unconfirmed optimistic write. An older optimistic generation can still be
   * cached after a newer stale generation succeeded, so restore it for any
   * generation that has not written past the confirmed baseline.
   */
  const restoreOptimisticRow = (track: ToggleTrack, id: string, generation: number) => {
    const optimistic = track.optimistic;
    if (!optimistic || optimistic.generation > generation) {
      return;
    }
    const cachedOptimistic = cachedOptimisticRow(track, id);
    const baseline = track.baseline;
    if (cachedOptimistic && baseline) {
      writeRow(id, row =>
        track.field === 'serve_catalog_models'
          ? { ...row, serve_catalog_models: baseline.serve_catalog_models }
          : withCurrentCatalogMode(baseline, row)
      );
    }
    track.optimistic = undefined;
  };

  const applyConfirmedToggle = async ({
    updated,
    input,
    context,
    field,
  }: {
    updated: ProviderKey;
    input: Readonly<{ id: string }>;
    context: Readonly<{ authEpoch: number; generation: number; stale: boolean }>;
    field: ToggleField;
  }): Promise<boolean> => {
    const trackKey = toggleTrackKey(input.id, field, context.authEpoch);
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
      restoreOptimisticRow(track, input.id, context.generation);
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
      restoreOptimisticRow(track, input.id, context.generation);
      markListNeedsReconcile(queryClient, listHash);
      return true;
    }
    writeRow(input.id, () => {
      if (field === 'serve_catalog_models') {
        const pendingEnabled = pendingToggleValue(input.id, 'is_enabled');
        return pendingEnabled === undefined ? updated : { ...updated, is_enabled: pendingEnabled };
      }
      const pendingCatalogMode = pendingToggleValue(input.id, 'serve_catalog_models');
      return pendingCatalogMode === undefined
        ? updated
        : { ...updated, serve_catalog_models: pendingCatalogMode };
    });
    track.optimistic = undefined;
    return false;
  };

  const rollbackFailedToggle = async (
    input: Readonly<{ id: string }>,
    context: Readonly<{ authEpoch: number; generation: number; stale: boolean }>,
    field: ToggleField
  ): Promise<boolean> => {
    const trackKey = toggleTrackKey(input.id, field, context.authEpoch);
    const track = toggleTracks.get(trackKey);
    if (
      !track ||
      track.authEpoch !== context.authEpoch ||
      !isCurrentMutationEpoch(context.authEpoch)
    ) {
      return false;
    }
    // A newer request for this row still owns the cached row. When that newer
    // request already settled stale, an older failure must still restore the
    // baseline while this track holds an unconfirmed write.
    if ([...track.pending].some(pending => pending > context.generation)) {
      return false;
    }
    const latest = isLatestMutationGeneration(rowMutationKey(input.id, field), context.generation);
    if (!latest && !cachedOptimisticRow(track, input.id)) {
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
        [...track.pending].some(pending => pending > context.generation) ||
        (latest && !isLatestMutationGeneration(rowMutationKey(input.id, field), context.generation))
      ) {
        return false;
      }
    }
    const stale =
      context.stale || wasStale || isListStale() || isListReconciling(queryClient, listHash);
    restoreOptimisticRow(track, input.id, context.generation);
    if (stale) {
      markListNeedsReconcile(queryClient, listHash);
      return true;
    }
    return false;
  };

  const beginToggleMutation = async (
    input: Readonly<{ id: string }>,
    field: ToggleField,
    value: boolean
  ) => {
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
    // Cancelling when another mutation owns a reconciliation read would abort
    // it; this mutation is already on the reconciliation path.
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
    const generation = nextMutationGeneration(rowMutationKey(input.id, field));
    const trackKey = toggleTrackKey(input.id, field, authEpoch);
    const currentRows = queryClient.getQueryData<ProviderKey[]>(listKey);
    const existing = toggleTracks.get(trackKey);
    const track: ToggleTrack = existing ?? {
      listHash,
      rowId: input.id,
      field,
      baseline: currentRows?.find(row => row.id === input.id),
      authEpoch,
      pending: new Set<number>(),
      confirmedGeneration: 0,
      optimistic: undefined,
      successfulGenerations: new Set<number>(),
    };
    track.pending.add(generation);
    toggleTracks.set(trackKey, track);
    ensureTrackReadWatcher(queryClient);
    // Writing the optimistic row would mark a failed or paused read as
    // successful and clear its notice before any recovery; keep the cached
    // rows untouched and reconcile once the request settles.
    if (!staleAfter) {
      const optimisticRow = currentRows?.find(row => row.id === input.id);
      if (optimisticRow) {
        const nextRow =
          field === 'serve_catalog_models'
            ? { ...optimisticRow, serve_catalog_models: value }
            : { ...optimisticRow, is_enabled: value };
        writeRow(input.id, () => nextRow);
        track.optimistic = { generation, row: nextRow };
      } else {
        track.optimistic = undefined;
      }
    }
    return { previousRow: track.baseline, generation, authEpoch, stale: staleAfter };
  };

  const setEnabledOptions = trpc.byok.setEnabled.mutationOptions({
    onMutate: input => beginToggleMutation(input, 'is_enabled', input.is_enabled),
    onSuccess: async (updated, input, context) => {
      if (!context) {
        return;
      }
      const trackKey = toggleTrackKey(input.id, 'is_enabled', context.authEpoch);
      let reconcile = await applyConfirmedToggle({
        updated,
        input,
        context,
        field: 'is_enabled',
      });
      const settled = dropPendingToggle(queryClient, toggleTracks, {
        trackKey,
        generation: context.generation,
      });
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
        const trackKey = toggleTrackKey(input.id, 'is_enabled', context.authEpoch);
        let reconcile = await rollbackFailedToggle(input, context, 'is_enabled');
        const settled = dropPendingToggle(queryClient, toggleTracks, {
          trackKey,
          generation: context.generation,
        });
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

  const setCatalogModeOptions = trpc.byok.setCatalogMode.mutationOptions({
    onMutate: input =>
      beginToggleMutation(input, 'serve_catalog_models', input.serve_catalog_models),
    onSuccess: async (updated, input, context) => {
      if (!context) {
        return;
      }
      const trackKey = toggleTrackKey(input.id, 'serve_catalog_models', context.authEpoch);
      let reconcile = await applyConfirmedToggle({
        updated,
        input,
        context,
        field: 'serve_catalog_models',
      });
      const settled = dropPendingToggle(queryClient, toggleTracks, {
        trackKey,
        generation: context.generation,
      });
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
      if (isCurrentMutationEpoch(context.authEpoch)) {
        announcingToast.success(
          t(
            updated.serve_catalog_models
              ? 'profile.providerKeys.catalogMode.enabled'
              : 'profile.providerKeys.catalogMode.disabled',
            { provider: providerKeyName(updated.provider_id, updated.provider_name) }
          )
        );
      }
    },
    onError: async (error, input, context) => {
      if (context) {
        const trackKey = toggleTrackKey(input.id, 'serve_catalog_models', context.authEpoch);
        let reconcile = await rollbackFailedToggle(input, context, 'serve_catalog_models');
        const settled = dropPendingToggle(queryClient, toggleTracks, {
          trackKey,
          generation: context.generation,
        });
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

  const setCatalogMode = useMutation({
    ...setCatalogModeOptions,
    mutationFn: async (input, context) => {
      const epoch = operationEpochs.get(input);
      assertCurrentMutationEpoch(epoch);
      if (!setCatalogModeOptions.mutationFn) {
        throw new Error('No mutationFn found');
      }
      const result = await settleCurrentMutation(
        epoch,
        setCatalogModeOptions.mutationFn(input, context)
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

  const confirmCatalogMode = (providerKey: ProviderKey, serveCatalogModels: boolean) => {
    const provider = providerKeyName(providerKey.provider_id, providerKey.provider_name);
    const isOrganization = scope.kind === 'organization';
    const confirmation = catalogModeConfirmation(serveCatalogModels, isOrganization);
    confirm({
      title: t(confirmation.titleKey, { provider }),
      message: t(confirmation.messageKey, { prefix: `${providerKey.provider_id}/` }),
      confirmLabel: t(confirmation.confirmLabelKey),
      onConfirm: () => {
        const input = {
          ...scopeInput,
          id: providerKey.id,
          serve_catalog_models: serveCatalogModels,
        };
        operationEpochs.set(input, currentAuthEpoch());
        setCatalogMode.mutate(input);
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
            catalogModePending={
              setCatalogMode.isPending && setCatalogMode.variables.id === providerKey.id
            }
            canEdit={permissions.canEdit}
            isOrganization={scope.kind === 'organization'}
            onTest={() => {
              setTestingId(providerKey.id);
              test.mutate({ ...scopeInput, id: providerKey.id });
            }}
            onToggle={enabled => {
              const input = { ...scopeInput, id: providerKey.id, is_enabled: enabled };
              operationEpochs.set(input, currentAuthEpoch());
              setEnabled.mutate(input);
            }}
            onToggleCatalogMode={serveCatalogModels => {
              confirmCatalogMode(providerKey, serveCatalogModels);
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
        <ByokKiloCreditsFallbackCard
          {...(scope.kind === 'organization' ? { organizationId: scope.organizationId } : {})}
          canEdit={scope.kind === 'organization' ? canEditKiloCreditsFallback(role) : true}
        />
      </TabScreenScrollView>
      {dialog}
    </View>
  );
}
