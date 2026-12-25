import { useCallback, useEffect, useMemo, useRef } from 'react';
import { AppState } from 'react-native';
import {
  hashKey,
  type QueryCacheNotifyEvent,
  type QueryFunction,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { usePathname, useSegments } from 'expo-router';

import { useUserWebConnection } from '@/components/agents/user-web-connection-provider';
import {
  isLiveAgentsSurfaceSegments,
  useActiveSessionsFloorPoll,
} from '@/lib/active-sessions-floor-poll';
import { ActiveSessionsLiveSync } from '@/lib/active-sessions-live-sync';
import {
  buildActiveSessionsTrayInput,
  type CachedActiveSessionsData,
} from '@/lib/active-sessions-live';
import { useAuth } from '@/lib/auth/auth-context';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { resolveAnsweredRaises } from '@/lib/glanceable/attention-rows';
import {
  readAgentPushPreferenceIfLoaded,
  readNotificationPreviewsIfLoaded,
} from '@/lib/hooks/agent-push-preference';
import { useUserWebConnectionState } from '@/lib/hooks/use-user-web-connection-state';
import {
  applyNeedsInputNotifications,
  type NeedsInputNotificationRow,
  planNeedsInputNotifications,
  reconcileNotifiedAfterApply,
} from '@/lib/needs-input-notification';
import { notificationIdentifierForSession } from '@/lib/needs-input-presentation';
import { useOrganization } from '@/lib/organization-context';
import { useSessionAttentionHydration } from '@/lib/session-attention';
import { useTRPC } from '@/lib/trpc';

/** Holds the socket lease across personal/organization context changes. */
function useActiveSessionsLiveSync(): void {
  const connection = useUserWebConnection();
  const queryClient = useQueryClient();
  const trpc = useTRPC();
  const { organizationId, isLoaded } = useOrganization();
  const { hasSession, isLoading, isSigningOut, authEpoch } = useAuth();
  const enabled = hasSession && !isLoading && !isSigningOut && isLoaded;

  // Each per-context owner also owns and releases its own lease.
  useEffect(() => {
    if (enabled && !isSignOutActive()) {
      return connection.retain();
    }
    return undefined;
  }, [connection, enabled, authEpoch]);

  const input = useMemo(() => buildActiveSessionsTrayInput(organizationId), [organizationId]);
  const queryKey = useMemo(() => trpc.activeSessions.list.queryKey(input), [trpc, input]);
  const queryFn = useMemo(
    () =>
      trpc.activeSessions.list.queryOptions(input)
        .queryFn as QueryFunction<CachedActiveSessionsData>,
    [trpc, input]
  );
  const segments = useSegments();
  const connected = useUserWebConnectionState();
  // The floor poll owns `activeSessions.list` refresh, and only while a route
  // that shows live agents is focused; the query no longer polls on its own.
  useActiveSessionsFloorPoll({
    enabled,
    visible: isLiveAgentsSurfaceSegments(segments),
    connected,
    queryClient,
    queryKey,
    queryFn,
  });
  // An unresolved selection must never attach the default personal context.
  useEffect(() => {
    if (!enabled || isSignOutActive()) {
      return undefined;
    }
    const sync = new ActiveSessionsLiveSync({ connection, queryClient, queryKey, queryFn });
    const detach = sync.attach();
    // One refresh per foreground transition. `change` fires on the transition
    // only, so this rides an existing wakeup instead of adding a poll.
    const appStateSubscription = AppState.addEventListener('change', nextState => {
      if (nextState === 'active' && !isSignOutActive()) {
        sync.scheduleRefresh('foreground');
      }
    });
    return () => {
      appStateSubscription.remove();
      detach();
    };
  }, [connection, enabled, authEpoch, queryClient, queryFn, queryKey]);
}

/**
 * Whether a cache event can change the data the needs-input plan reads. Only
 * state-changing events on the rows or the preferences row are relevant:
 * observer bookkeeping and fetch lifecycle actions never change the data on
 * their own.
 */
function isRelevantNeedsInputCacheEvent(event: QueryCacheNotifyEvent): boolean {
  if (event.type === 'added') {
    return event.query.state.data !== undefined;
  }
  if (event.type === 'removed') {
    return true;
  }
  if (event.type === 'updated') {
    const { action } = event;
    return action.type === 'success' || action.type === 'setState';
  }
  return false;
}

/**
 * Posts (and dismisses) the app-owned needs-input notification from the cached
 * live rows. The rows are the same cache the Agents tab renders, so one
 * subscription covers socket writes and refetches; the rows whose notification
 * is currently posted are the `previous` the next plan diffs against, which is
 * what keeps a re-plan from re-posting a notification that is already on
 * screen and a cleared raise from leaving a stale one behind.
 *
 * The user's `agentAttention` preference is read from the cache the
 * Notifications screen edits and is a plan input, so the app-owned carrier
 * alerts exactly when the server's attention push would. The message-preview
 * choice (`previews`) rides the same row, so the posted copy follows it: the
 * session title only under full previews, the shared generic copy otherwise.
 * The mount subscribes to that query itself, because the Notifications screen
 * may never be visited:
 * without the subscription the cache would stay empty after every restart and
 * the gate would have nothing to read. Until the row loads the plan withholds
 * the post, so the gate never falls back to ON for a user who turned the
 * category off.
 */
function useNeedsInputLocalNotifications(): void {
  const queryClient = useQueryClient();
  const trpc = useTRPC();
  const { organizationId, isLoaded } = useOrganization();
  const { hasSession, isLoading, isSigningOut } = useAuth();
  const pathname = usePathname();
  const input = useMemo(() => buildActiveSessionsTrayInput(organizationId), [organizationId]);
  const queryKey = useMemo(() => trpc.activeSessions.list.queryKey(input), [trpc, input]);
  const queryHash = useMemo(() => hashKey(queryKey), [queryKey]);
  const preferencesQueryKey = useMemo(
    () => trpc.user.getNotificationPreferences.queryOptions().queryKey,
    [trpc]
  );
  const preferencesQueryHash = useMemo(() => hashKey(preferencesQueryKey), [preferencesQueryKey]);
  const enabled = hasSession && !isLoading && !isSigningOut && isLoaded;
  // The ack store answers "not acked" for every raise while it loads, so a plan
  // derived then would post a notification for a raise the person already
  // answered. The phase is a plan input: it sits in `recompute`'s dependency
  // list, and both effects below key on `recompute`, so settling re-plans.
  const attentionHydration = useSessionAttentionHydration();

  useQuery({
    ...trpc.user.getNotificationPreferences.queryOptions(),
    enabled,
  });

  // The route is read through a ref so a route change re-plans without
  // re-subscribing to the query cache.
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  // The full notified set, not the last plan's delta: a plan that publishes
  // nothing (an unchanged raise, a withheld post) would otherwise erase the
  // memory, re-alert on the next recompute, and leave a cleared raise with
  // nothing to dismiss.
  const notified = useRef<NeedsInputNotificationRow[]>([]);

  const recompute = useCallback(() => {
    // Hold the plan while the ack store loads: it answers "not acked" for
    // every raise, so this plan would re-post a raise the person answered
    // (the ack-resolved rows below read that store). Settling re-runs the
    // effects that call this.
    if (attentionHydration === 'loading') {
      return;
    }
    // The plan reads the ack-resolved rows, like every other surface that
    // presents a raise (`mount.tsx`, `widget-actions.ts`,
    // `approve-front-agent`). The session-attention ack is the app's record that
    // the user answered a raise — from this notification, the ongoing card, the
    // widget, or the in-app card. A tray row for an answered raise keeps
    // reading permission/question until the control plane's status sync lands,
    // so planning from the raw rows re-posts the notification the user just
    // answered: an idle session offered again as needs-input, with its Approve
    // action, and a fresh heads-up for a raise that was already answered.
    const next = resolveAnsweredRaises(
      queryClient.getQueryData<CachedActiveSessionsData>(queryKey)?.sessions ?? []
    );
    const previous = notified.current;
    const plan = planNeedsInputNotifications({
      previous,
      next,
      pathname: pathnameRef.current,
      appState: AppState.currentState,
      attentionEnabled: readAgentPushPreferenceIfLoaded(
        queryClient,
        preferencesQueryKey,
        'agentAttention'
      ),
      previews: readNotificationPreviewsIfLoaded(queryClient, preferencesQueryKey),
    });
    if (plan.dismiss.length === 0 && plan.publish.length === 0) {
      return;
    }

    const dismissed = new Set(plan.dismiss);
    // A re-published row REPLACES its previous entry instead of joining it. An
    // append would leave the stale row first in the set, so the next plan's
    // `find` would compare the raise against the shape it had before the
    // re-publish, publish again on every recompute, and grow the set without
    // bound.
    const republished = new Set(plan.publish.map(row => row.sessionId));
    // The rows this plan removes from the memory: a dismissed identifier and
    // the previous entry a re-publish replaces. Kept so a native failure can
    // restore them below.
    const dropped = previous.filter(
      row =>
        dismissed.has(notificationIdentifierForSession(row.sessionId)) ||
        republished.has(row.sessionId)
    );
    // Commit optimistically so an immediate re-plan does not re-post a raise
    // that is already on its way. The applier reports and swallows every native
    // failure; `reconcileNotifiedAfterApply` undoes the operations that never
    // landed, so the next recompute retries them instead of treating a failed
    // post as posted or a failed dismissal as cleared.
    notified.current = [...previous.filter(row => !dropped.includes(row)), ...plan.publish];
    const applyAndCorrect = async (): Promise<void> => {
      const result = await applyNeedsInputNotifications(plan);
      notified.current = reconcileNotifiedAfterApply(notified.current, {
        plan,
        dropped,
        result,
      });
    };
    void applyAndCorrect();
  }, [attentionHydration, queryClient, queryKey, preferencesQueryKey]);

  useEffect(() => {
    if (!enabled || isSignOutActive()) {
      // A sign-out clears the cache without a rows change, so the dismissal
      // must ride the gate flipping rather than a subscription event.
      if (isSignOutActive()) {
        recompute();
      }
      return undefined;
    }
    recompute();
    return queryClient.getQueryCache().subscribe(event => {
      // A rows change re-plans from scratch; a preference change re-plans so
      // turning `agentAttention` off dismisses a raise already on screen.
      if (
        (event.query.queryHash === queryHash || event.query.queryHash === preferencesQueryHash) &&
        isRelevantNeedsInputCacheEvent(event)
      ) {
        recompute();
      }
    });
  }, [enabled, queryClient, queryHash, preferencesQueryHash, recompute]);

  // The route is a plan input, not only a subscription trigger: leaving a
  // waiting session's chat is what turns its raise back into a notification,
  // even though the rows themselves did not change.
  useEffect(() => {
    if (enabled) {
      recompute();
    }
  }, [enabled, pathname, recompute]);
}

export function ActiveSessionsLiveSyncMount(): null {
  useActiveSessionsLiveSync();
  useNeedsInputLocalNotifications();
  return null;
}
