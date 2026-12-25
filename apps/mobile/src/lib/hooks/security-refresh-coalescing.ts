import { isPersonalSecurityScope } from '@kilocode/app-shared/security-agent';
import { type QueryClient } from '@tanstack/react-query';

import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { scheduleCacheMaintenance } from '@/lib/query/schedule-cache-maintenance';
import { type useTRPC } from '@/lib/trpc';

type SecurityRefreshDeps = {
  trpc: ReturnType<typeof useTRPC>;
  queryClient: QueryClient;
};

/**
 * Leading-edge window during which overlapping foreground, reconnect, and
 * route foreground triggers share one invalidation pass.
 */
export const FULL_INVALIDATION_COALESCE_MS = 1000;

type SecurityRefreshState = {
  scopes: Map<string, number>;
  allRefreshedAt: number;
  allExcludedScopes: Set<string>;
  deps?: SecurityRefreshDeps;
};

type RefreshExclusions = { personal: boolean; organizations: ReadonlySet<string> };

const refreshStates = new WeakMap<QueryClient, SecurityRefreshState>();

function getRefreshState(queryClient: QueryClient): SecurityRefreshState {
  let state = refreshStates.get(queryClient);
  if (!state) {
    state = {
      scopes: new Map(),
      allRefreshedAt: Number.NEGATIVE_INFINITY,
      allExcludedScopes: new Set(),
    };
    refreshStates.set(queryClient, state);
  }
  return state;
}

function pruneRefreshState(state: SecurityRefreshState, now: number): void {
  for (const [scope, refreshedAt] of state.scopes) {
    if (now - refreshedAt >= FULL_INVALIDATION_COALESCE_MS) {
      state.scopes.delete(scope);
    }
  }
  if (now - state.allRefreshedAt >= FULL_INVALIDATION_COALESCE_MS) {
    state.allRefreshedAt = Number.NEGATIVE_INFINITY;
    state.allExcludedScopes.clear();
  }
}

/**
 * Keeps the latest tRPC deps for a QueryClient so route-level refreshes can
 * reuse the same scope-aware invalidation helpers as the app-wide lifecycle
 * subscription without importing expo-notifications.
 */
export function registerSecurityRefreshDeps(deps: SecurityRefreshDeps): void {
  getRefreshState(deps.queryClient).deps = deps;
}

/**
 * Removes the registered deps and coalescing window for a QueryClient when the
 * lifecycle subscription unmounts, so a remount or route fallback starts clean.
 */
export function unregisterSecurityRefreshDeps(deps: SecurityRefreshDeps): void {
  const state = refreshStates.get(deps.queryClient);
  if (!state || state.deps !== deps) {
    return;
  }
  refreshStates.delete(deps.queryClient);
}

/**
 * Clears the coalescing window for one QueryClient (used when connectivity goes
 * offline so the next reconnect refreshes immediately).
 */
export function resetSecurityRefreshCoalescing(queryClient: QueryClient): void {
  const state = refreshStates.get(queryClient);
  if (!state) {
    return;
  }
  state.scopes.clear();
  state.allRefreshedAt = Number.NEGATIVE_INFINITY;
  state.allExcludedScopes.clear();
}

function personalMetadataKeys(trpc: ReturnType<typeof useTRPC>): (readonly unknown[])[] {
  const agent = trpc.securityAgent;
  return [
    agent.getFinding.queryKey(),
    agent.getAnalysis.queryKey(),
    agent.getStats.queryKey(),
    agent.getDashboardStats.queryKey(),
    agent.getLastSyncTime.queryKey(),
    agent.getRepositories.queryKey(),
    agent.getRepositoryCount.queryKey(),
    agent.getPermissionStatus.queryKey(),
    agent.getConfig.queryKey(),
    agent.getCommandStatuses.queryKey(),
    agent.getCommandStatus.queryKey(),
    agent.listActiveCommands.queryKey(),
    agent.getOrphanedRepositories.queryKey(),
    agent.getAuditReport.queryKey(),
  ];
}

function organizationMetadataKeys(
  trpc: ReturnType<typeof useTRPC>,
  ownerInput: { organizationId: string }
): (readonly unknown[])[] {
  const agent = trpc.organizations.securityAgent;
  return [
    agent.getFinding.queryKey(ownerInput),
    agent.getAnalysis.queryKey(ownerInput),
    agent.getStats.queryKey(ownerInput),
    agent.getDashboardStats.queryKey(ownerInput),
    agent.getLastSyncTime.queryKey(ownerInput),
    agent.getRepositories.queryKey(ownerInput),
    agent.getRepositoryCount.queryKey(ownerInput),
    agent.getPermissionStatus.queryKey(ownerInput),
    agent.getConfig.queryKey(ownerInput),
    agent.getCommandStatuses.queryKey(ownerInput),
    agent.getCommandStatus.queryKey(ownerInput),
    agent.listActiveCommands.queryKey(ownerInput),
    agent.getOrphanedRepositories.queryKey(ownerInput),
    agent.getAuditReport.queryKey(ownerInput),
  ];
}

function organizationPrefixMetadataKeys(trpc: ReturnType<typeof useTRPC>): (readonly unknown[])[] {
  const agent = trpc.organizations.securityAgent;
  return [
    agent.getFinding.queryKey(),
    agent.getAnalysis.queryKey(),
    agent.getStats.queryKey(),
    agent.getDashboardStats.queryKey(),
    agent.getLastSyncTime.queryKey(),
    agent.getRepositories.queryKey(),
    agent.getRepositoryCount.queryKey(),
    agent.getPermissionStatus.queryKey(),
    agent.getConfig.queryKey(),
    agent.getCommandStatuses.queryKey(),
    agent.getCommandStatus.queryKey(),
    agent.listActiveCommands.queryKey(),
    agent.getOrphanedRepositories.queryKey(),
    agent.getAuditReport.queryKey(),
  ];
}

function invalidateKeys(
  queryClient: QueryClient,
  queryKeys: readonly (readonly unknown[])[],
  predicate?: (query: { queryKey: readonly unknown[] }) => boolean
): void {
  for (const queryKey of queryKeys) {
    void queryClient.invalidateQueries(predicate ? { queryKey, predicate } : { queryKey });
  }
}

function invalidateSecurityScope(deps: SecurityRefreshDeps, scope: string): void {
  const { trpc, queryClient } = deps;
  if (isPersonalSecurityScope(scope)) {
    const findingsKey = trpc.securityAgent.listFindings.queryKey();
    scheduleCacheMaintenance(() => {
      void reconcileFirstPage(queryClient, findingsKey);
    });
    invalidateKeys(queryClient, personalMetadataKeys(trpc));
    return;
  }
  const ownerInput = { organizationId: scope };
  const findingsKey = trpc.organizations.securityAgent.listFindings.queryKey(ownerInput);
  scheduleCacheMaintenance(() => {
    void reconcileFirstPage(queryClient, findingsKey);
  });
  invalidateKeys(queryClient, organizationMetadataKeys(trpc, ownerInput));
}

function keyTargetsExcludedOrganization(
  value: unknown,
  excludedOrganizations: ReadonlySet<string>
): boolean {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- query keys are heterogeneous arrays of path strings and input records, so object-vs-primitive cannot be narrowed statically.
  if (value === null || typeof value !== 'object') {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some(item => keyTargetsExcludedOrganization(item, excludedOrganizations));
  }
  const record = value as Record<string, unknown>;
  if (
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a tRPC input record carries organizationId as an unknown value at this generic walker boundary.
    typeof record.organizationId === 'string' &&
    excludedOrganizations.has(record.organizationId)
  ) {
    return true;
  }
  return Object.values(record).some(item =>
    keyTargetsExcludedOrganization(item, excludedOrganizations)
  );
}

function reconcileOrganizationListExcluding(
  deps: SecurityRefreshDeps,
  prefixKey: readonly unknown[],
  predicate: (query: { queryKey: readonly unknown[] }) => boolean
): void {
  const { queryClient } = deps;
  const queryCache = 'getQueryCache' in queryClient ? queryClient.getQueryCache() : undefined;
  if (!queryCache) {
    return;
  }
  const entries = queryCache.findAll({ queryKey: prefixKey });
  for (const entry of entries) {
    if (predicate({ queryKey: entry.queryKey })) {
      scheduleCacheMaintenance(() => {
        void reconcileFirstPage(queryClient, entry.queryKey, { exact: true });
      });
    }
  }
}

function invalidateAllSecurityScopesInternal(
  deps: SecurityRefreshDeps,
  exclusions?: RefreshExclusions
): void {
  const { trpc, queryClient } = deps;
  if (!exclusions?.personal) {
    const findingsKey = trpc.securityAgent.listFindings.queryKey();
    scheduleCacheMaintenance(() => {
      void reconcileFirstPage(queryClient, findingsKey);
    });
    invalidateKeys(queryClient, personalMetadataKeys(trpc));
  }

  const excludedOrganizations = exclusions?.organizations ?? new Set<string>();
  const orgPrefix = trpc.organizations.securityAgent.listFindings.queryKey();
  if (excludedOrganizations.size === 0) {
    scheduleCacheMaintenance(() => {
      void reconcileFirstPage(queryClient, orgPrefix);
    });
    invalidateKeys(queryClient, organizationPrefixMetadataKeys(trpc));
    return;
  }

  const predicate = (query: { queryKey: readonly unknown[] }) =>
    !keyTargetsExcludedOrganization(query.queryKey, excludedOrganizations);
  reconcileOrganizationListExcluding(deps, orgPrefix, predicate);
  invalidateKeys(queryClient, organizationPrefixMetadataKeys(trpc), predicate);
}

/**
 * Invalidates every security family for every scope without touching the
 * coalescing state. Used by the lifecycle subscription's explicit full pass and
 * exposed for tests.
 */
export function invalidateAllSecurityScopes(deps: SecurityRefreshDeps): void {
  invalidateAllSecurityScopesInternal(deps);
}

function keyTargetsListFindings(queryKey: readonly unknown[]): boolean {
  const first = queryKey[0];
  const path = Array.isArray(first) ? first : queryKey;
  return path.some(segment => segment === 'listFindings');
}

function isScopeRefreshBlocked(state: SecurityRefreshState, scope: string, now: number): boolean {
  if (state.scopes.has(scope)) {
    return true;
  }
  return (
    now - state.allRefreshedAt < FULL_INVALIDATION_COALESCE_MS &&
    !state.allExcludedScopes.has(scope)
  );
}

function fallbackScopeRefresh(queryClient: QueryClient, scope: string): boolean {
  const state = getRefreshState(queryClient);
  const now = Date.now();
  pruneRefreshState(state, now);
  if (isScopeRefreshBlocked(state, scope, now)) {
    return false;
  }
  state.scopes.set(scope, now);
  const scopePrefix = isPersonalSecurityScope(scope)
    ? [['securityAgent']]
    : [['organizations', 'securityAgent']];
  const queryCache = 'getQueryCache' in queryClient ? queryClient.getQueryCache() : undefined;
  if (!queryCache) {
    void queryClient.invalidateQueries({ queryKey: scopePrefix });
    return true;
  }
  for (const entry of queryCache.findAll({ queryKey: scopePrefix })) {
    if (keyTargetsListFindings(entry.queryKey)) {
      scheduleCacheMaintenance(() => {
        void reconcileFirstPage(queryClient, entry.queryKey, { exact: true });
      });
    } else {
      void queryClient.invalidateQueries({ queryKey: entry.queryKey, exact: true });
    }
  }
  return true;
}

/**
 * Refreshes one security scope through the shared per-QueryClient coalescing
 * window. A different scope in the same window is not blocked.
 */
export function refreshSecurityScope(deps: SecurityRefreshDeps, scope: string): boolean {
  const state = getRefreshState(deps.queryClient);
  const now = Date.now();
  pruneRefreshState(state, now);
  if (isScopeRefreshBlocked(state, scope, now)) {
    return false;
  }
  state.scopes.set(scope, now);
  state.deps = deps;
  invalidateSecurityScope(deps, scope);
  return true;
}

/**
 * Refreshes every security scope through the shared coalescing window while
 * skipping scopes another foreground trigger already refreshed in the window.
 */
export function refreshAllSecurityScopes(deps: SecurityRefreshDeps): boolean {
  const state = getRefreshState(deps.queryClient);
  const now = Date.now();
  pruneRefreshState(state, now);
  if (now - state.allRefreshedAt < FULL_INVALIDATION_COALESCE_MS) {
    return false;
  }

  let personal = false;
  const organizations = new Set<string>();
  const excludedScopes = new Set(state.scopes.keys());
  for (const scope of excludedScopes) {
    if (isPersonalSecurityScope(scope)) {
      personal = true;
    } else {
      organizations.add(scope);
    }
  }

  state.allRefreshedAt = now;
  state.allExcludedScopes = excludedScopes;
  state.deps = deps;
  invalidateAllSecurityScopesInternal(deps, { personal, organizations });
  return true;
}

/**
 * Route-level refresh entry point: uses the deps registered by the app-wide
 * lifecycle subscription, with a prefix fallback when no subscription has
 * registered yet.
 */
export function refreshRegisteredSecurityScope(queryClient: QueryClient, scope: string): boolean {
  const deps = getRefreshState(queryClient).deps;
  if (!deps) {
    return fallbackScopeRefresh(queryClient, scope);
  }
  return refreshSecurityScope(deps, scope);
}
