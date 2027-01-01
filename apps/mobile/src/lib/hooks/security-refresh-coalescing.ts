/* eslint-disable max-lines -- keeps the coalescing keys and invalidation routing together. */
import {
  isPersonalSecurityScope,
  type SecurityQueryScope,
} from '@kilocode/app-shared/security-agent';
import { type QueryClient } from '@tanstack/react-query';

import { invalidateSecurityQueryScopes } from '@/lib/hooks/use-security-agent-commands';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { scheduleCacheMaintenance } from '@/lib/query/schedule-cache-maintenance';
import { type useTRPC } from '@/lib/trpc';

const SECURITY_SCOPE_QUERY_SCOPES = [
  'findings',
  'findingDetails',
  'analysis',
  'stats',
  'dashboardStats',
  'lastSyncTime',
  'repositories',
  'permissionStatus',
  'config',
] as const satisfies readonly SecurityQueryScope[];

const VOLATILE_SECURITY_QUERY_SCOPES = ['findings', 'findingDetails', 'analysis'] as const;

type SecurityRefreshDeps = {
  trpc: ReturnType<typeof useTRPC>;
  queryClient: QueryClient;
};

/** Leading-edge window during which overlapping recovery triggers share one pass. */
export const FULL_INVALIDATION_COALESCE_MS = 1000;

type SecurityRefreshState = {
  scopes: Map<string, number>;
  allRefreshedAt: number;
  deps?: SecurityRefreshDeps;
};

type RefreshExclusions = {
  personal: boolean;
  organizations: ReadonlySet<string>;
  volatileOnly?: boolean;
};

const refreshStates = new WeakMap<QueryClient, SecurityRefreshState>();

function getRefreshState(queryClient: QueryClient): SecurityRefreshState {
  const existing = refreshStates.get(queryClient);
  if (existing) {
    return existing;
  }
  const state: SecurityRefreshState = {
    scopes: new Map(),
    allRefreshedAt: Number.NEGATIVE_INFINITY,
  };
  refreshStates.set(queryClient, state);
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
  }
}

/** Keeps the latest tRPC deps for a QueryClient without importing expo-notifications. */
export function registerSecurityRefreshDeps(deps: SecurityRefreshDeps): void {
  getRefreshState(deps.queryClient).deps = deps;
}

/** Removes the deps and coalescing window when the lifecycle subscription unmounts. */
export function unregisterSecurityRefreshDeps(deps: SecurityRefreshDeps): void {
  const state = refreshStates.get(deps.queryClient);
  if (!state || state.deps !== deps) {
    return;
  }
  refreshStates.delete(deps.queryClient);
}

/** Clears the coalescing window when connectivity goes offline. */
export function resetSecurityRefreshCoalescing(queryClient: QueryClient): void {
  const state = refreshStates.get(queryClient);
  if (!state) {
    return;
  }
  state.scopes.clear();
  state.allRefreshedAt = Number.NEGATIVE_INFINITY;
}

function personalCommandMetadataKeys(trpc: ReturnType<typeof useTRPC>): (readonly unknown[])[] {
  return [
    trpc.securityAgent.getCommandStatuses.queryKey(),
    trpc.securityAgent.getCommandStatus.queryKey(),
    trpc.securityAgent.listActiveCommands.queryKey(),
  ];
}

function personalRecoveryMetadataKeys(trpc: ReturnType<typeof useTRPC>): (readonly unknown[])[] {
  return [
    ...personalCommandMetadataKeys(trpc),
    trpc.securityAgent.getOrphanedRepositories.queryKey(),
    trpc.securityAgent.getAuditReport.queryKey(),
    trpc.securityAgent.getAuditReportSummary.queryKey(),
  ];
}

function organizationRecoveryMetadataKeys(
  trpc: ReturnType<typeof useTRPC>,
  ownerInput: { organizationId: string }
): (readonly unknown[])[] {
  const agent = trpc.organizations.securityAgent;
  return [
    agent.getCommandStatuses.queryKey(ownerInput),
    agent.getCommandStatus.queryKey(ownerInput),
    agent.listActiveCommands.queryKey(ownerInput),
    agent.getOrphanedRepositories.queryKey(ownerInput),
    agent.getAuditReport.queryKey(ownerInput),
    agent.getAuditReportSummary.queryKey(ownerInput),
  ];
}

function organizationVolatilePrefixKeys(trpc: ReturnType<typeof useTRPC>): (readonly unknown[])[] {
  const agent = trpc.organizations.securityAgent;
  return [
    agent.getFinding.queryKey(),
    agent.getAnalysis.queryKey(),
    agent.getAnalysisCapacity.queryKey(),
    agent.getCommandStatuses.queryKey(),
    agent.getCommandStatus.queryKey(),
    agent.listActiveCommands.queryKey(),
  ];
}

function organizationPrefixMetadataKeys(
  trpc: ReturnType<typeof useTRPC>,
  volatileOnly = false
): (readonly unknown[])[] {
  const volatileKeys = organizationVolatilePrefixKeys(trpc);
  if (volatileOnly) {
    return volatileKeys;
  }
  const agent = trpc.organizations.securityAgent;
  return [
    ...volatileKeys,
    agent.getStats.queryKey(),
    agent.getDashboardStats.queryKey(),
    agent.getLastSyncTime.queryKey(),
    agent.getRepositories.queryKey(),
    agent.getRepositoryCount.queryKey(),
    agent.getPermissionStatus.queryKey(),
    agent.getConfig.queryKey(),
    agent.getOrphanedRepositories.queryKey(),
    agent.getAuditReport.queryKey(),
    agent.getAuditReportSummary.queryKey(),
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

function reconcileFirstPageScheduled(queryClient: QueryClient, queryKey: readonly unknown[]): void {
  scheduleCacheMaintenance(() => {
    void reconcileFirstPage(queryClient, queryKey);
  });
}

function invalidateSecurityScope(deps: SecurityRefreshDeps, scope: string): void {
  const { trpc, queryClient } = deps;
  void invalidateSecurityQueryScopes(deps, scope, SECURITY_SCOPE_QUERY_SCOPES);
  if (isPersonalSecurityScope(scope)) {
    invalidateKeys(queryClient, personalRecoveryMetadataKeys(trpc));
    reconcileFirstPageScheduled(
      queryClient,
      trpc.securityAgent.listAuditReportFindingEvents.pathKey()
    );
    return;
  }
  const ownerInput = { organizationId: scope };
  invalidateKeys(queryClient, organizationRecoveryMetadataKeys(trpc, ownerInput));
  reconcileFirstPageScheduled(
    queryClient,
    trpc.organizations.securityAgent.listAuditReportFindingEvents.infiniteQueryKey(ownerInput)
  );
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
  const volatileOnly = exclusions?.volatileOnly === true;
  if (!exclusions?.personal) {
    const scopes = volatileOnly ? VOLATILE_SECURITY_QUERY_SCOPES : SECURITY_SCOPE_QUERY_SCOPES;
    void invalidateSecurityQueryScopes(deps, 'personal', scopes);
    const keys = volatileOnly
      ? personalCommandMetadataKeys(trpc)
      : personalRecoveryMetadataKeys(trpc);
    invalidateKeys(queryClient, keys);
    reconcileFirstPageScheduled(
      queryClient,
      trpc.securityAgent.listAuditReportFindingEvents.pathKey()
    );
  }

  const excludedOrganizations = exclusions?.organizations ?? new Set<string>();
  const orgKeys = organizationPrefixMetadataKeys(trpc, volatileOnly);
  const orgPrefix = trpc.organizations.securityAgent.listFindings.queryKey();
  const orgEventPrefix = trpc.organizations.securityAgent.listAuditReportFindingEvents.pathKey();
  if (excludedOrganizations.size === 0) {
    scheduleCacheMaintenance(() => {
      void reconcileFirstPage(queryClient, orgPrefix);
      void reconcileFirstPage(queryClient, orgEventPrefix);
    });
    invalidateKeys(queryClient, orgKeys);
    return;
  }

  const predicate = (query: { queryKey: readonly unknown[] }) =>
    !keyTargetsExcludedOrganization(query.queryKey, excludedOrganizations);
  reconcileOrganizationListExcluding(deps, orgPrefix, predicate);
  reconcileOrganizationListExcluding(deps, orgEventPrefix, predicate);
  invalidateKeys(queryClient, orgKeys, predicate);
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
  return path.some(
    segment => segment === 'listFindings' || segment === 'listAuditReportFindingEvents'
  );
}

function isScopeRefreshBlocked(state: SecurityRefreshState, scope: string): boolean {
  return state.scopes.has(scope);
}

function fallbackScopeRefresh(queryClient: QueryClient, scope: string): boolean {
  const state = getRefreshState(queryClient);
  const now = Date.now();
  pruneRefreshState(state, now);
  if (isScopeRefreshBlocked(state, scope)) {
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
  if (isScopeRefreshBlocked(state, scope)) {
    return false;
  }
  state.scopes.set(scope, now);
  state.deps = deps;
  invalidateSecurityScope(deps, scope);
  return true;
}

/**
 * Refreshes the volatile security families for every scope through the shared
 * coalescing window while skipping scopes another foreground trigger already
 * refreshed in the window. Low-churn and aggregate families stay owned by
 * their mutations, pull-to-refresh, and single-scope route focus refreshes.
 */
export function refreshAllSecurityScopes(deps: SecurityRefreshDeps): boolean {
  const state = getRefreshState(deps.queryClient);
  const now = Date.now();
  pruneRefreshState(state, now);
  if (now - state.allRefreshedAt < FULL_INVALIDATION_COALESCE_MS) {
    return false;
  }

  const refreshedScopes = [...state.scopes.keys()];
  const personal = refreshedScopes.some(scope => isPersonalSecurityScope(scope));
  const organizations = new Set(refreshedScopes.filter(scope => !isPersonalSecurityScope(scope)));

  state.allRefreshedAt = now;
  state.deps = deps;
  invalidateAllSecurityScopesInternal(deps, { personal, organizations, volatileOnly: true });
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
