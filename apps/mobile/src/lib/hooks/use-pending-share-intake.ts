import { useShareIntentContext } from 'expo-share-intent';
import * as Sentry from '@sentry/react-native';
import { useCallback, useEffect, useRef, useState } from 'react';

import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import {
  isPendingShareIntentExpired,
  resolveSupersededPendingShareId,
  shouldIngestShareIntent,
  shouldResetShareIntentOnAccountChange,
} from '@/lib/pending-share-navigation';
import {
  applyRestoredSharePayloads,
  clearAccountStagedSharePayloads,
  clearSharePayload,
  discardUnstoredSharePayload,
  getShareAccountScopeRevision,
  getSharePersistUserId,
  loadShareColdStartDrafts,
  normalizeShareIntent,
  peekSharePayload,
  persistPendingShareIdDraft,
  putSharePayload,
  setSharePersistUserId,
  type ShareId,
  type SharePayload,
  subscribeAccountStagedShareClear,
} from '@/lib/share-payload';
import { applyRestoredShareNavigation } from '@/lib/share-navigation';

/**
 * Owns the pending-share slot: the in-memory id the share gate opens on, and
 * the durable pending-share draft it restores from after process death. The
 * root layout keeps navigation (it opens the gate) and the shell-readiness
 * signal; this hook reads `useShareIntentContext` itself so share intake has
 * exactly one owner. The draft key lives in `@/lib/share-payload`, which also
 * owns the draft's value shape and flush.
 */
/** The pending-share slot and the release the layout's gate consume calls. */
export type PendingShareIntake = {
  readonly pendingShareId: ShareId | null;
  /** Bumps the epoch and clears the slot: the gate consumed this share. */
  readonly releasePendingShare: () => void;
};

export function usePendingShareIntake(input: {
  readonly userId: string | undefined;
  readonly hasSession: boolean;
  readonly isShellReady: boolean;
}): PendingShareIntake {
  const userId = input.userId;
  const hasSession = input.hasSession;
  const isShellReady = input.isShellReady;

  const {
    hasShareIntent,
    shareIntent,
    resetShareIntent,
    error: shareIntentError,
  } = useShareIntentContext();
  // expo-share-intent rebuilds resetShareIntent every render; keep it out of
  // the ingest/error effect deps via ref (same pattern as share-prefill.ts).
  const resetShareIntentRef = useRef(resetShareIntent);
  resetShareIntentRef.current = resetShareIntent;
  // Account-exit cleanup runs in an effect that only keys on the account, so
  // read the latest intent through refs instead of widening those deps.
  const shareIntentRef = useRef(shareIntent);
  shareIntentRef.current = shareIntent;
  const hasShareIntentRef = useRef(hasShareIntent);
  hasShareIntentRef.current = hasShareIntent;
  const [pendingShareId, setPendingShareId] = useState<ShareId | null>(null);
  // Mirror pendingShareId so the ingest effect can release a superseded share
  // without reading stale state or adding the id to effect deps.
  const pendingShareIdRef = useRef(pendingShareId);
  pendingShareIdRef.current = pendingShareId;
  // Bumped by the ingest arm and the gate consume so the cold-start restore can
  // detect any live arm/consume during its async reads and skip the fill.
  const pendingShareIdEpochRef = useRef(0);

  // Staged share deliveries belong to the account that staged them. The shared
  // account boundary drops them and names the dropped ids, so this
  // subscription resets the pending slot only when that slot names one of
  // them: the slot then always describes a staged share that exists, and a
  // share staged before an account resolves keeps its slot for a same-process
  // sign-in (DEC-01). The epoch bump also abandons a cold-start restore that is
  // in flight.
  useEffect(
    () =>
      subscribeAccountStagedShareClear(droppedIds => {
        const pendingId = pendingShareIdRef.current;
        if (pendingId === null || !droppedIds.includes(pendingId)) {
          return;
        }
        pendingShareIdEpochRef.current += 1;
        setPendingShareId(null);
      }),
    []
  );

  // Scope share persistence to the account that owns this intake (DEC-01):
  // null while signed out, so a share captured signed out never persists
  // (in-memory only, and a same-process sign-in can still open the gate). This
  // runs before restore and ingest so both see the same owner.
  useEffect(() => {
    setSharePersistUserId(userId && userId !== '' ? userId : null);
  }, [userId]);

  // The provider keeps an uningested intent across backgrounding so a
  // signed-out share can survive OAuth sign-in, but it must not survive an
  // account exit. Record the discarded reference so the ingest effect cannot
  // re-ingest the same intent before the provider's reset reaches context.
  const previousAccountRef = useRef({ userId, hasSession });
  const discardedShareIntentRef = useRef<typeof shareIntent | null>(null);
  useEffect(() => {
    const previous = previousAccountRef.current;
    previousAccountRef.current = { userId, hasSession };
    if (
      !shouldResetShareIntentOnAccountChange({
        previousUserId: previous.userId,
        previousHasSession: previous.hasSession,
        nextUserId: userId,
        nextHasSession: hasSession,
      })
    ) {
      return;
    }
    resetShareIntentRef.current();
    if (hasShareIntentRef.current) {
      discardedShareIntentRef.current = shareIntentRef.current;
    }
    // Also release any pending slot or staged share that landed after the
    // boundary's synchronous clear while this hook still saw the departing
    // account, before the next account can open the gate on it.
    pendingShareIdEpochRef.current += 1;
    setPendingShareId(null);
    clearAccountStagedSharePayloads();
  }, [userId, hasSession]);

  // Track when the current uningested share intent was first observed so a
  // stale intent can be dropped instead of handed to a later account.
  const observedShareIntentRef = useRef<{ intent: typeof shareIntent; observedAt: number } | null>(
    null
  );
  useEffect(() => {
    if (!hasShareIntent) {
      observedShareIntentRef.current = null;
      return;
    }
    const observed = observedShareIntentRef.current;
    if (observed === null || observed.intent !== shareIntent) {
      observedShareIntentRef.current = { intent: shareIntent, observedAt: Date.now() };
    }
  }, [hasShareIntent, shareIntent]);

  // Cold-start share restore. The pending-share hint is read first: it is the
  // only thing that re-opens the gate after process death, so both restores
  // select the entry it names before anything else. Payloads still restore
  // before the navigation queue, because deliveries point at restored payloads.
  // The gate arms only when the hinted payload still exists; a restored id with
  // an empty map is the existing stale-share empty path.
  useEffect(() => {
    let cancelled = false;

    async function restoreShare() {
      const startEpoch = pendingShareIdEpochRef.current;
      const startScopeRevision = getShareAccountScopeRevision();
      if (!userId) {
        return;
      }
      const {
        pendingShareId: pendingId,
        payloads,
        navigation,
      } = await loadShareColdStartDrafts(userId);
      // `cancelled` is set by the cleanup below, and the restore spans several
      // awaits; each check also compares the epoch and account scope revision
      // captured when this restore started.
      const restoreStale = () =>
        // oxlint-disable-next-line typescript-eslint/no-unnecessary-condition
        cancelled ||
        pendingShareIdEpochRef.current !== startEpoch ||
        getShareAccountScopeRevision() !== startScopeRevision;
      if (restoreStale()) {
        return;
      }
      // Apply the batched reads in their existing order: pending hint first,
      // then staged shares, then the navigation queue that may point at them.
      applyRestoredSharePayloads(userId, pendingId, payloads, startScopeRevision);
      if (restoreStale()) {
        return;
      }
      applyRestoredShareNavigation(userId, pendingId, navigation, startScopeRevision);
      if (restoreStale()) {
        return;
      }
      if (
        pendingId !== null &&
        peekSharePayload(pendingId) !== null &&
        pendingShareIdRef.current === null
      ) {
        // Fill only an empty slot: a live ingest that armed a newer pending id
        // during this restore must win, so never overwrite a non-null slot.
        setPendingShareId(pendingId);
      }
    }

    void restoreShare();

    return () => {
      cancelled = true;
    };
  }, [userId]);

  useEffect(() => {
    if (shareIntentError) {
      Sentry.captureException(new Error('Share intent provider error'), {
        tags: {
          'error.subsystem': 'share-intent',
          'error.operation': 'read_native_payload',
        },
        fingerprint: ['share-intent-provider-error'],
      });
      announcingToast.error(i18n.t('share.couldNotReadContent'));
      resetShareIntentRef.current();
    }
  }, [shareIntentError]);

  // Keyed per shareIntent identity so a newer intent cancels and supersedes
  // an in-flight ingest. Success/failure reset for the happy path lives here
  // (gate must never reset); the shareIntentError effect also resets on the
  // error path. Calls go through resetShareIntentRef so the unstable context
  // function stays out of the deps.
  useEffect(() => {
    if (!hasShareIntent) {
      // The provider replaced the discarded intent with an empty one; allow the
      // next share reference to ingest.
      if (
        discardedShareIntentRef.current !== null &&
        shareIntent !== discardedShareIntentRef.current
      ) {
        discardedShareIntentRef.current = null;
      }
      return undefined;
    }
    if (shareIntent === discardedShareIntentRef.current) {
      // This intent was abandoned on account exit; wait for a new share.
      return undefined;
    }
    if (discardedShareIntentRef.current !== null) {
      discardedShareIntentRef.current = null;
    }
    const observed = observedShareIntentRef.current;
    if (
      observed !== null &&
      isPendingShareIntentExpired({ observedAt: observed.observedAt, now: Date.now() })
    ) {
      discardedShareIntentRef.current = shareIntent;
      resetShareIntentRef.current();
      return undefined;
    }
    // Copy the shared files only once the shell can open the gate and an
    // account owns the share. The provider keeps the intent across a
    // backgrounding (SHARE_INTENT_OPTIONS) so a sign-in that leaves the app
    // cannot drop the deferred share.
    if (!shouldIngestShareIntent({ hasShareIntent, isShellReady, userId })) {
      return undefined;
    }

    let cancelled = false;

    const ingestShareIntent = async () => {
      try {
        const scopeRevision = getShareAccountScopeRevision();
        const payload: SharePayload = await normalizeShareIntent(shareIntent);
        if (cancelled) {
          // Superseded mid-copy: never stored, so no lifecycle path can clean it.
          discardUnstoredSharePayload(payload);
          return;
        }
        if (
          getShareAccountScopeRevision() !== scopeRevision ||
          getSharePersistUserId() !== userId
        ) {
          // An account boundary or account change landed while the files were
          // being copied; the share has no valid owner, so drop it instead of
          // staging it into the new scope.
          discardUnstoredSharePayload(payload);
          return;
        }
        const shareId = putSharePayload(payload);
        resetShareIntentRef.current();
        // Latest-wins: a superseded pending share is released — never silently orphaned.
        const superseded = resolveSupersededPendingShareId(pendingShareIdRef.current, shareId);
        if (superseded !== null) {
          clearSharePayload(superseded);
        }
        pendingShareIdEpochRef.current += 1;
        setPendingShareId(shareId);
        // Persist the pending id so a process death before the gate opens still
        // restores it; skipped while the account has not resolved (signed out).
        if (userId) {
          void persistPendingShareIdDraft(userId, shareId);
        }
      } catch (error) {
        if (cancelled) {
          return;
        }
        Sentry.captureException(error, {
          tags: { 'error.subsystem': 'share-intent', 'error.operation': 'normalize_payload' },
        });
        announcingToast.error(i18n.t('share.couldNotReadContent'));
        resetShareIntentRef.current();
      }
    };

    void ingestShareIntent();

    return () => {
      cancelled = true;
    };
  }, [hasShareIntent, shareIntent, hasSession, isShellReady, userId]);

  // Consume the pending share so the gate never re-opens on it: the layout's
  // gate effect navigates first, then releases the slot.
  const releasePendingShare = useCallback(() => {
    pendingShareIdEpochRef.current += 1;
    setPendingShareId(null);
  }, []);

  return { pendingShareId, releasePendingShare };
}
