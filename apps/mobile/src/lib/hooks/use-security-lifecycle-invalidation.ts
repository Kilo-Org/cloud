import { isPersonalSecurityScope } from '@kilocode/app-shared/security-agent';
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
 * triggers share one invalidation pass (scoped when a security route is
 * focused, full-family otherwise).
 */
export const FULL_INVALIDATION_COALESCE_MS = 1000;

type SecurityRefreshCoordinator = {
  lastFullInvalidationAt: number;
  scopeInvalidatedAt: Map<string, number>;
  focusedScopes: Map<symbol, string>;
};

// One coalescing coordinator per QueryClient: the app-wide recovery
// subscription and every security route foreground hook share the same
// leading-edge window and focused-scope registry. Scoped refreshes coalesce
// per scope; a full-family pass counts as covering every scope.
const coordinators = new WeakMap<QueryClient, SecurityRefreshCoordinator>();

function getCoordinator(queryClient: QueryClient): SecurityRefreshCoordinator {
  let coordinator = coordinators.get(queryClient);
  if (coordinator === undefined) {
    coordinator = {
      lastFullInvalidationAt: Number.NEGATIVE_INFINITY,
      scopeInvalidatedAt: new Map(),
      focusedScopes: new Map(),
    };
    coordinators.set(queryClient, coordinator);
  }
  return coordinator;
}

function invalidatedWithinCoalesceWindow(
  coordinator: SecurityRefreshCoordinator,
  scope: string | undefined,
  now: number
): boolean {
  if (now - coordinator.lastFullInvalidationAt < FULL_INVALIDATION_COALESCE_MS) {
    return true;
  }
  if (scope === undefined) {
    return false;
  }
  const lastScopeInvalidationAt =
    coordinator.scopeInvalidatedAt.get(scope) ?? Number.NEGATIVE_INFINITY;
  return now - lastScopeInvalidationAt < FULL_INVALIDATION_COALESCE_MS;
}

/**
 * Registers a security route as focused for the coordinator, returning an
 * unregister callback for blur/unmount. While any such route is focused,
 * app-wide recovery uses its scope-aware pass instead of invalidating every
 * security family.
 */
export function registerSecurityRouteRefreshScope(
  queryClient: QueryClient,
  scope: string
): () => void {
  const token = Symbol(scope);
  getCoordinator(queryClient).focusedScopes.set(token, scope);
  return () => {
    getCoordinator(queryClient).focusedScopes.delete(token);
  };
}

/**
 * Runs one leading-edge recovery pass (AppState active / reconnect): scoped
 * when a security route is focused, otherwise the full-family invalidation.
 */
export function refreshSecurityLifecycleOnRecovery(deps: SecurityLifecycleInvalidationDeps): void {
  const coordinator = getCoordinator(deps.queryClient);
  const now = Date.now();
  const focusedScopes = new Set(coordinator.focusedScopes.values());
  if (focusedScopes.size === 0) {
    if (invalidatedWithinCoalesceWindow(coordinator, undefined, now)) {
      return;
    }
    coordinator.lastFullInvalidationAt = now;
    coordinator.scopeInvalidatedAt.clear();
    invalidateAllSecurityLifecycleScopes(deps);
    return;
  }
  for (const scope of focusedScopes) {
    if (!invalidatedWithinCoalesceWindow(coordinator, scope, now)) {
      coordinator.scopeInvalidatedAt.set(scope, now);
      invalidateSecurityLifecycleScope(deps, scope);
    }
  }
}

/** Runs one leading-edge foreground refresh for a focused security route. */
export function refreshSecurityRouteForeground(
  deps: SecurityLifecycleInvalidationDeps,
  scope: string
): void {
  const coordinator = getCoordinator(deps.queryClient);
  const now = Date.now();
  if (invalidatedWithinCoalesceWindow(coordinator, scope, now)) {
    return;
  }
  coordinator.scopeInvalidatedAt.set(scope, now);
  invalidateSecurityLifecycleScope(deps, scope);
}

/**
 * Invalidates the security query families for one scope after a
 * `security_lifecycle` push or a route foreground refresh: findings, finding
 * details, analysis, stats, dashboard, sync, repositories, permission, config,
 * and command status. Reuses `invalidateSecurityQueryScopes` for the scope
 * keys, then adds the command-status invalidation on top.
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
    'stats',
    'dashboardStats',
    'lastSyncTime',
    'repositories',
    'permissionStatus',
    'config',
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
 * invalidation. Overlapping foreground, route, and reconnect triggers coalesce
 * into one leading-edge pass within `FULL_INVALIDATION_COALESCE_MS`: scoped
 * when a security route is focused, full-family otherwise.
 */
export function subscribeToSecurityLifecycleInvalidation(
  deps: SecurityLifecycleInvalidationDeps
): () => void {
  const notificationSubscription = Notifications.addNotificationReceivedListener(notification => {
    const data = parseNotificationData(notification.request.content.data);
    if (data?.type !== 'security_lifecycle') {
      return;
    }
    invalidateSecurityLifecycleScope(deps, data.scope);
  });

  const appStateSubscription = AppState.addEventListener('change', nextState => {
    if (nextState === 'active') {
      refreshSecurityLifecycleOnRecovery(deps);
    }
  });

  const unsubscribeOnline = onlineManager.subscribe(online => {
    if (online) {
      refreshSecurityLifecycleOnRecovery(deps);
      return;
    }
    const coordinator = getCoordinator(deps.queryClient);
    coordinator.lastFullInvalidationAt = Number.NEGATIVE_INFINITY;
    coordinator.scopeInvalidatedAt.clear();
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
 * Route-level security freshness: registers the route's recovery prefix during
 * render, keeps the coordinator aware of the focused scope, and refreshes that
 * scope (coalesced with app-wide recovery) on foreground and focus regain.
 */
export function useSecurityRouteForegroundRefresh(scope: string): void {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const navigation = useNavigation();

  const recoveryPrefixes = isPersonalSecurityScope(scope)
    ? [[['securityAgent']]]
    : [[['organizations', 'securityAgent']]];
  setRouteRecoveryScope(navigation, recoveryPrefixes);

  const depsRef = useRef({ trpc, queryClient });
  depsRef.current = { trpc, queryClient };

  const firstFocusRef = useRef(true);
  useFocusEffect(
    useCallback(() => {
      const unregister = registerSecurityRouteRefreshScope(queryClient, scope);
      if (firstFocusRef.current) {
        firstFocusRef.current = false;
        return unregister;
      }
      refreshSecurityRouteForeground(depsRef.current, scope);
      return unregister;
    }, [queryClient, scope])
  );

  useEffect(() => {
    const subscription = AppState.addEventListener('change', nextState => {
      if (nextState !== 'active' || !navigation.isFocused()) {
        return;
      }
      refreshSecurityRouteForeground(depsRef.current, scope);
    });
    return () => {
      subscription.remove();
    };
  }, [navigation, scope]);
}
