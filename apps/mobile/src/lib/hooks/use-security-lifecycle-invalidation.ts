import {
  isPersonalSecurityScope,
  type SecurityQueryScope,
} from '@kilocode/app-shared/security-agent';
import * as Notifications from 'expo-notifications';
import { onlineManager, type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useFocusEffect, useNavigation } from 'expo-router';
import { useCallback, useEffect, useRef } from 'react';
import { AppState } from 'react-native';

import {
  invalidateSecurityAgentCommandObserver,
  invalidateSecurityQueryScopes,
} from '@/lib/hooks/use-security-agent-commands';
import { setRouteRecoveryScope } from '@/lib/navigation/route-recovery-scope';
import { parseNotificationData } from '@/lib/notifications';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { scheduleCacheMaintenance } from '@/lib/query/schedule-cache-maintenance';
import { useTRPC } from '@/lib/trpc';

type SecurityLifecycleInvalidationDeps = {
  trpc: ReturnType<typeof useTRPC>;
  queryClient: QueryClient;
};

/**
 * Leading-edge window during which overlapping foreground and reconnect
 * triggers share one full-family invalidation burst.
 */
export const FULL_INVALIDATION_COALESCE_MS = 1000;

// The query families a focused security route refreshes on foreground: every
// read a dashboard or findings list renders, scoped to that route's owner.
const FOREGROUND_SECURITY_QUERY_SCOPES: readonly SecurityQueryScope[] = [
  'findings',
  'findingDetails',
  'analysis',
  'stats',
  'dashboardStats',
  'lastSyncTime',
  'repositories',
  'permissionStatus',
];

const PERSONAL_SECURITY_ROUTE_QUERY_KEYS = [[['securityAgent']]] as const;
const ORG_SECURITY_ROUTE_QUERY_KEYS = [[['organizations', 'securityAgent']]] as const;

// A mounted security route reports whether it is focused live, so the
// app-wide recovery source can scope its pass to the visible route instead of
// refreshing every organization.
type FocusedSecurityRoute = {
  scope: string;
  isFocused: () => boolean;
};

type SecurityInvalidationCoalescer = {
  lastFullInvalidationAt: number;
  scopeInvalidatedAt: Map<string, number>;
  focusedRoutes: Set<FocusedSecurityRoute>;
};

// Per-scope timestamps are bounded so a long-lived session cannot accumulate
// one entry per organization ever visited.
const MAX_SCOPE_TIMESTAMPS = 32;

const coalescers = new WeakMap<QueryClient, SecurityInvalidationCoalescer>();

function getCoalescer(queryClient: QueryClient): SecurityInvalidationCoalescer {
  let state = coalescers.get(queryClient);
  if (!state) {
    state = {
      lastFullInvalidationAt: Number.NEGATIVE_INFINITY,
      scopeInvalidatedAt: new Map(),
      focusedRoutes: new Set(),
    };
    coalescers.set(queryClient, state);
  }
  return state;
}

function pruneExpiredScopeTimestamps(state: SecurityInvalidationCoalescer, now: number): void {
  for (const [scope, invalidatedAt] of state.scopeInvalidatedAt) {
    if (now - invalidatedAt >= FULL_INVALIDATION_COALESCE_MS) {
      state.scopeInvalidatedAt.delete(scope);
    }
  }
}

/**
 * Resets the coalescing windows for one query client. Called when connectivity
 * goes offline so the next reconnect runs a fresh pass even if it happens
 * inside a previous window.
 */
export function resetSecurityLifecycleCoalescing(queryClient: QueryClient): void {
  const state = getCoalescer(queryClient);
  state.lastFullInvalidationAt = Number.NEGATIVE_INFINITY;
  state.scopeInvalidatedAt.clear();
}

/**
 * Registers a mounted security route so app-wide foreground and reconnect
 * triggers can scope themselves to the focused route. Returns an unregister
 * function.
 */
export function registerFocusedSecurityRoute(
  queryClient: QueryClient,
  route: FocusedSecurityRoute
): () => void {
  const state = getCoalescer(queryClient);
  state.focusedRoutes.add(route);
  return () => {
    state.focusedRoutes.delete(route);
  };
}

function getFocusedSecurityScopes(queryClient: QueryClient): string[] {
  const scopes = new Set<string>();
  for (const route of getCoalescer(queryClient).focusedRoutes) {
    if (route.isFocused()) {
      scopes.add(route.scope);
    }
  }
  return [...scopes];
}

/**
 * Invalidates one scope's security families using owner-scoped keys and a
 * first-page reconciliation of `listFindings`, rather than a broad path
 * prefix that would invalidate other pages and organizations.
 */
function invalidateFocusedSecurityScope(
  deps: SecurityLifecycleInvalidationDeps,
  scope: string
): void {
  const { trpc, queryClient } = deps;

  invalidateSecurityQueryScopes(deps, scope, FOREGROUND_SECURITY_QUERY_SCOPES);
  invalidateSecurityAgentCommandObserver(queryClient, trpc, scope);
}

/**
 * Runs the focused-route foreground pass at most once per scope inside
 * `FULL_INVALIDATION_COALESCE_MS`.
 */
export function invalidateSecurityLifecycleScopeOnForeground(
  deps: SecurityLifecycleInvalidationDeps,
  scope: string
): void {
  const state = getCoalescer(deps.queryClient);
  const now = Date.now();
  pruneExpiredScopeTimestamps(state, now);
  const lastInvalidatedAt = state.scopeInvalidatedAt.get(scope);
  if (lastInvalidatedAt !== undefined && now - lastInvalidatedAt < FULL_INVALIDATION_COALESCE_MS) {
    return;
  }
  state.scopeInvalidatedAt.set(scope, now);
  if (state.scopeInvalidatedAt.size > MAX_SCOPE_TIMESTAMPS) {
    const oldest = state.scopeInvalidatedAt.keys().next().value;
    if (oldest !== undefined) {
      state.scopeInvalidatedAt.delete(oldest);
    }
  }
  invalidateFocusedSecurityScope(deps, scope);
}

/**
 * Runs the app-wide foreground pass at most once inside
 * `FULL_INVALIDATION_COALESCE_MS`.
 */
export function invalidateAllSecurityLifecycleScopesOnForeground(
  deps: SecurityLifecycleInvalidationDeps
): void {
  const state = getCoalescer(deps.queryClient);
  const now = Date.now();
  if (now - state.lastFullInvalidationAt < FULL_INVALIDATION_COALESCE_MS) {
    return;
  }
  state.lastFullInvalidationAt = now;
  invalidateAllSecurityLifecycleScopes(deps);
}

/**
 * Invalidates the findings list, finding details, and command-status queries
 * for one scope after a `security_lifecycle` push changed that scope's state.
 * Reuses `invalidateSecurityQueryScopes` for the findings/finding-details
 * scope keys, then adds the command-status invalidation on top.
 */
export function invalidateSecurityLifecycleScope(
  deps: SecurityLifecycleInvalidationDeps,
  scope: string
): void {
  const { trpc, queryClient } = deps;

  invalidateSecurityQueryScopes({ trpc, queryClient }, scope, [
    'findings',
    'findingDetails',
    'analysis',
  ]);
  invalidateSecurityAgentCommandObserver(queryClient, trpc, scope);
}

/**
 * Invalidates the findings, finding-details, and command-status families for
 * every scope (personal and all organizations) with no scope in hand. Used on
 * AppState return to `active` and on React Query reconnect: a missed push must
 * not leave findings stale, so the whole family refetches from the server.
 */
export function invalidateAllSecurityLifecycleScopes(
  deps: SecurityLifecycleInvalidationDeps
): void {
  const { trpc, queryClient } = deps;

  scheduleCacheMaintenance(() => {
    void reconcileFirstPage(queryClient, trpc.securityAgent.listFindings.queryKey());
  });
  void queryClient.invalidateQueries({ queryKey: trpc.securityAgent.getFinding.queryKey() });
  void queryClient.invalidateQueries({ queryKey: trpc.securityAgent.getAnalysis.queryKey() });
  void queryClient.invalidateQueries({
    queryKey: trpc.securityAgent.getCommandStatuses.queryKey(),
  });
  void queryClient.invalidateQueries({
    queryKey: trpc.securityAgent.listActiveCommands.queryKey(),
  });

  scheduleCacheMaintenance(() => {
    void reconcileFirstPage(queryClient, trpc.organizations.securityAgent.listFindings.queryKey());
  });
  void queryClient.invalidateQueries({
    queryKey: trpc.organizations.securityAgent.getFinding.queryKey(),
  });
  void queryClient.invalidateQueries({
    queryKey: trpc.organizations.securityAgent.getAnalysis.queryKey(),
  });
  void queryClient.invalidateQueries({
    queryKey: trpc.organizations.securityAgent.getCommandStatuses.queryKey(),
  });
  void queryClient.invalidateQueries({
    queryKey: trpc.organizations.securityAgent.listActiveCommands.queryKey(),
  });
}

/**
 * Registers the three recovery sources and returns a single cleanup function:
 * foreground push receipt (scope-specific), AppState return to `active`, and
 * React Query reconnect (both family-wide). The notification data is
 * Zod-parsed first, so an old or unknown event value is dropped without any
 * invalidation. Overlapping foreground and reconnect triggers coalesce into one
 * leading-edge full-family burst within `FULL_INVALIDATION_COALESCE_MS`.
 */
export function subscribeToSecurityLifecycleInvalidation(
  deps: SecurityLifecycleInvalidationDeps
): () => void {
  const invalidateOnRecovery = () => {
    const focusedScopes = getFocusedSecurityScopes(deps.queryClient);
    if (focusedScopes.length > 0) {
      for (const scope of focusedScopes) {
        invalidateSecurityLifecycleScopeOnForeground(deps, scope);
      }
      return;
    }
    invalidateAllSecurityLifecycleScopesOnForeground(deps);
  };

  const notificationSubscription = Notifications.addNotificationReceivedListener(notification => {
    const data = parseNotificationData(notification.request.content.data);
    if (data?.type !== 'security_lifecycle') {
      return;
    }
    invalidateSecurityLifecycleScope(deps, data.scope);
  });

  const appStateSubscription = AppState.addEventListener('change', nextState => {
    if (nextState === 'active') {
      invalidateOnRecovery();
    }
  });

  const unsubscribeOnline = onlineManager.subscribe(online => {
    if (online) {
      invalidateOnRecovery();
      return;
    }
    resetSecurityLifecycleCoalescing(deps.queryClient);
  });

  return () => {
    notificationSubscription.remove();
    appStateSubscription.remove();
    unsubscribeOnline();
  };
}

/**
 * Mounted by the authed app layout. Owns the query client that
 * `notifications.ts` (the display/tap handler) does not have.
 */
export function useSecurityLifecycleInvalidation(): void {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  useEffect(
    () => subscribeToSecurityLifecycleInvalidation({ trpc, queryClient }),
    [trpc, queryClient]
  );
}

/**
 * Foreground freshness for a security route (`DashboardScreen` and
 * `FindingListScreen`): focus regain and AppState return to `active` refresh
 * the route's own scope through the shared coalescer, so they join app-wide
 * foreground/reconnect bursts instead of invalidating the whole security
 * prefix. Records the route's render-recovery scope while rendering so the
 * error boundary can refetch before remounting a poisoned screen.
 */
export function useSecurityRouteForegroundRefresh(scope: string): void {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const navigation = useNavigation();

  const recoveryKeys = isPersonalSecurityScope(scope)
    ? PERSONAL_SECURITY_ROUTE_QUERY_KEYS
    : ORG_SECURITY_ROUTE_QUERY_KEYS;
  setRouteRecoveryScope(navigation, recoveryKeys);

  const firstFocusRef = useRef(true);

  useEffect(
    () =>
      registerFocusedSecurityRoute(queryClient, {
        scope,
        isFocused: () => navigation.isFocused(),
      }),
    [navigation, queryClient, scope]
  );

  useEffect(() => {
    const subscription = AppState.addEventListener('change', nextState => {
      if (nextState !== 'active' || !navigation.isFocused()) {
        return;
      }
      invalidateSecurityLifecycleScopeOnForeground({ trpc, queryClient }, scope);
    });
    return () => {
      subscription.remove();
    };
  }, [navigation, queryClient, scope, trpc]);

  useFocusEffect(
    useCallback(() => {
      if (firstFocusRef.current) {
        firstFocusRef.current = false;
        return;
      }
      invalidateSecurityLifecycleScopeOnForeground({ trpc, queryClient }, scope);
    }, [queryClient, scope, trpc])
  );
}
