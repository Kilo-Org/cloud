import { hashKey, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import {
  resumeFollowedSessionsAfterUnlock,
  suspendFollowedSessionsForLock,
  syncFollowedSessionCards,
} from '@/lib/glanceable/session-follow';
import { i18n } from '@/i18n';
import {
  buildActiveSessionsTrayInput,
  type CachedActiveSessionsData,
} from '@/lib/active-sessions-live';
import { useAppUnlock } from '@/lib/app-unlock-context';
import { useAuth } from '@/lib/auth/auth-context';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { useOrganization } from '@/lib/organization-context';
import { subscribeToProtectedDataAvailable } from '@/lib/protected-data';
import {
  getHydrationSnapshot,
  useSessionAttentionHydration,
  useSessionAttentionRevision,
} from '@/lib/session-attention';
import { useTRPC } from '@/lib/trpc';

import { resolveAnsweredRaises } from './attention-rows';
import { writeAppLockedSnapshot } from './cleanup';
import { createGlanceablePublisher } from './create-publisher';
import { getGlanceableFixtureReleases, subscribeGlanceableFixtureReleases } from './fixture-hold';
import { setGlanceableFixtureScope } from './fixture-harness';
import { getLastHomeWidgetData, subscribeHomeWidgetData } from './home-widget-data';
import { restoreNativeHomeWidgetData } from './home-widget-native-response';
import { clearHomeWidgetRefresh, syncHomeWidgetRefresh } from './home-widget-refresh';
import { persistGlanceableSink, restorePersistedGlanceable } from './persist';
import { type GlanceablePublisher } from './publisher';
import { registerGlanceableSink } from './sink-registry';
import { migrateWidgetStoreAccessibility } from './widget-store';

// Register only the persist sink here; platform sinks register themselves from
// files their slices own.
registerGlanceableSink(persistGlanceableSink);

/**
 * React entry point for the glanceable publisher. Subscribes to the
 * `activeSessions.list` tray cache (the same key the live-sync owner writes)
 * and derives snapshots without fetching. A fresh publisher per signed-in
 * context, mirroring `ActiveSessionsLiveSyncMount`.
 */
export function GlanceablePublisherMount(): null {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { organizationId, isLoaded } = useOrganization();
  const { hasSession, isLoading: authLoading, restoreFailed } = useAuth();
  const { status: unlockStatus } = useAppUnlock();
  const { userId } = useCurrentUserId();

  const input = useMemo(() => buildActiveSessionsTrayInput(organizationId), [organizationId]);
  const queryKey = useMemo(() => trpc.activeSessions.list.queryKey(input), [trpc, input]);
  const targetHash = useMemo(() => hashKey(queryKey), [queryKey]);

  // Answering a raise from the needs-input notification writes an ack that the
  // in-app list reads; the counts below must drop it too, so re-derive on every
  // ack revision instead of only on tray events. The store's hydration phase is
  // read beside it: while it loads every raise reads as unanswered, so the
  // ack-derived publish is held until it settles.
  const attentionRevision = useSessionAttentionRevision();
  const attentionHydration = useSessionAttentionHydration();

  const signedIn = hasSession;

  // Dev-only: a released fixture hold rebuilds the publisher below, seeded from
  // the persisted fixture snapshot, so its first live write supersedes the
  // fixture on every surface. Never changes in a release build.
  const fixtureReleases = useSyncExternalStore(
    subscribeGlanceableFixtureReleases,
    getGlanceableFixtureReleases
  );

  // The publisher of the current signed-in context, so an ack revision can
  // re-derive without rebuilding it (a rebuild would reset its activity state).
  const live = useRef<{
    publisher: GlanceablePublisher;
    ctx: { userId: string; organizationId: string | null };
  } | null>(null);

  // Populate the persisted last snapshot once so cleanup/org-fence can see it,
  // and so the publisher below seeds its revision from the persisted value.
  const [restored, setRestored] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const restore = async (): Promise<void> => {
      // Upgrade the items a pre-release wrote WHEN_UNLOCKED before restoring
      // them, so the first run after the update already leaves them readable to
      // a locked device's background push.
      await migrateWidgetStoreAccessibility();
      await restorePersistedGlanceable();
      await restoreNativeHomeWidgetData();
      if (!cancelled) {
        setRestored(true);
      }
    };
    void restore();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    // Nothing may publish while the preference loads or the biometric lock is
    // engaged: the lock surface covers the signed-in tree, and its content must
    // not reach glanceable surfaces or followed session cards.
    if (
      !isLoaded ||
      !signedIn ||
      userId === undefined ||
      !restored ||
      unlockStatus !== 'unlocked'
    ) {
      return undefined;
    }

    const ctx = { userId, organizationId };
    const publisher = createGlanceablePublisher({ context: ctx });
    live.current = { publisher, ctx };
    if (__DEV__) {
      setGlanceableFixtureScope(ctx);
    }
    const derive = (sessions: CachedActiveSessionsData['sessions'], checkedAt: number) => {
      // The followed session cards update first, so the aggregate card below
      // counts a session whose card just finished. They read the raw rows: an
      // answered raise counts as idle until its status syncs, but the session
      // has not finished.
      void resumeFollowedSessionsAfterUnlock(ctx, sessions, checkedAt);
      syncFollowedSessionCards(sessions, checkedAt);
      // Hold the ack-derived publish while the store is still loading: it
      // answers "not acked" for every raise, so a derive now would put back a
      // badge and a count the person already answered. The effect below
      // re-derives from the cache when the phase settles.
      if (getHydrationSnapshot() === 'loading') {
        return;
      }
      publisher.handleSessions(resolveAnsweredRaises(sessions), ctx, checkedAt);
    };

    // Initial state: derive from the existing cache, or mark waiting while the
    // first fetch is in flight.
    const state = queryClient.getQueryState(queryKey);
    const data = queryClient.getQueryData<CachedActiveSessionsData>(queryKey);
    if (data !== undefined && state !== undefined) {
      derive(data.sessions, state.dataUpdatedAt);
    } else if (state?.fetchStatus === 'fetching') {
      publisher.handleFetchStarted(ctx);
    }

    const unsubscribe = queryClient.getQueryCache().subscribe(event => {
      if (event.type !== 'updated' || event.query.queryHash !== targetHash) {
        return;
      }
      if (event.action.type === 'success') {
        const next = queryClient.getQueryData<CachedActiveSessionsData>(queryKey);
        if (next !== undefined) {
          derive(next.sessions, event.query.state.dataUpdatedAt);
        }
      } else if (event.action.type === 'error') {
        publisher.handleFetchError(ctx);
      } else if (event.action.type === 'fetch') {
        publisher.handleFetchStarted(ctx);
      }
    });

    return () => {
      unsubscribe();
      publisher.dispose();
      live.current = null;
      if (__DEV__) {
        setGlanceableFixtureScope(null);
      }
    };
  }, [
    queryClient,
    queryKey,
    targetHash,
    isLoaded,
    signedIn,
    userId,
    organizationId,
    restored,
    fixtureReleases,
    unlockStatus,
  ]);

  useEffect(() => {
    // A held store publishes nothing: it answers "not acked" for every raise,
    // so this republish would restore a count the person already answered.
    // Settling re-runs the effect, which is what re-derives after the hold.
    if (attentionHydration === 'loading') {
      return;
    }
    const current = live.current;
    if (current === null) {
      return;
    }
    const data = queryClient.getQueryData<CachedActiveSessionsData>(queryKey);
    if (data !== undefined) {
      current.publisher.handleSessions(
        resolveAnsweredRaises(data.sessions),
        current.ctx,
        queryClient.getQueryState(queryKey)?.dataUpdatedAt ?? 0
      );
    }
  }, [attentionRevision, attentionHydration, queryClient, queryKey]);

  useEffect(() => {
    if (!restored || !isLoaded || authLoading || restoreFailed) {
      return undefined;
    }
    // Until the preference read settles the switch the last launch stored keeps
    // deciding: neither configure nor clear before the status is known.
    if (unlockStatus === 'preference-loading') {
      return undefined;
    }
    if (!signedIn || userId === undefined) {
      void clearHomeWidgetRefresh();
      return undefined;
    }
    if (unlockStatus === 'locked') {
      // Blank signed-in glanceable surfaces and stop background wakes while
      // locked. Followed session cards are put away separately, keeping the
      // follow records for the next unlock. Signed-out terminal blanks above
      // are left untouched.
      writeAppLockedSnapshot();
      void suspendFollowedSessionsForLock();
      void clearHomeWidgetRefresh();
      return undefined;
    }
    const context = { userId, organizationId };
    const sync = () => {
      const data = getLastHomeWidgetData();
      if (
        data !== null &&
        data.snapshot.status !== 'signed_out' &&
        data.snapshot.status !== 'privacy'
      ) {
        void syncHomeWidgetRefresh(context);
      }
    };
    const unsubscribe = subscribeHomeWidgetData(sync);
    // The foreground fetch may leave the snapshot unchanged, so a locked
    // configure needs the existing protected-data wakeup too.
    const unsubscribeUnlock = subscribeToProtectedDataAvailable(sync);
    i18n.on('languageChanged', sync);
    sync();
    return () => {
      unsubscribe();
      unsubscribeUnlock();
      i18n.off('languageChanged', sync);
    };
  }, [
    restored,
    isLoaded,
    authLoading,
    restoreFailed,
    signedIn,
    userId,
    organizationId,
    fixtureReleases,
    unlockStatus,
  ]);

  return null;
}
