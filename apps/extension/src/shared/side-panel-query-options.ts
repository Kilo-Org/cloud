import { QueryClient } from '@tanstack/react-query';

export const SIDE_PANEL_DEFAULT_STALE_TIME_MS = 30_000;

/**
 * Shared sidepanel QueryClient: keeps loaded catalogs and preferences fresh
 * across view transitions without refetching on every observer mount, while
 * still bounding cache freshness. Explicit invalidation, manual refetch,
 * polling, key changes and sign-out cleanup are unaffected by staleTime.
 */
export const createSidePanelQueryClient = (): QueryClient =>
  new QueryClient({
    defaultOptions: {
      queries: {
        refetchOnWindowFocus: false,
        retry: false,
        staleTime: SIDE_PANEL_DEFAULT_STALE_TIME_MS,
      },
    },
  });

export const getAuthValidationQueryKey = (token: string): readonly string[] => [
  'side-panel',
  'auth-validation',
  token,
];

export const getGatewayModelsQueryKey = ({
  organizationId,
  token,
}: {
  readonly organizationId: string | undefined;
  readonly token: string;
}): readonly string[] => ['side-panel', 'gateway-models', token, organizationId ?? 'personal'];

export const MODEL_PREFERENCES_QUERY_ROOT = ['side-panel', 'model-preferences'] as const;

export const getModelPreferencesQueryKey = ({
  organizationId,
  token,
}: {
  readonly organizationId: string | undefined;
  readonly token: string;
}): readonly string[] => [...MODEL_PREFERENCES_QUERY_ROOT, token, organizationId ?? 'personal'];

export const getOrganizationsQueryKey = (token: string): readonly string[] => [
  'side-panel',
  'organizations',
  token,
];

export const getTabListQueryKey = (): readonly string[] => ['side-panel', 'tabs'];

/**
 * Session identity for agents cache keys: the stored session token scopes
 * every agents entry next to the selected organization.
 */
export interface AgentsQueryScope {
  readonly organizationId: string | null;
  readonly token: string;
}

const AGENTS_QUERY_ROOT = 'agents';
const AGENTS_NEW_SESSION_QUERY_ROOT = 'agents-new-session';

export const activeSessionsQueryKey = ({ organizationId, token }: AgentsQueryScope) =>
  [AGENTS_QUERY_ROOT, 'active-sessions', token, organizationId] as const;

export const sessionHistoryQueryKey = ({ organizationId, token }: AgentsQueryScope) =>
  [AGENTS_QUERY_ROOT, 'session-history', token, organizationId] as const;

export const sessionSearchQueryKey = ({ organizationId, token }: AgentsQueryScope, query: string) =>
  [AGENTS_QUERY_ROOT, 'session-search', token, organizationId, query] as const;

export const sessionRepositoriesQueryKey = ({ organizationId, token }: AgentsQueryScope) =>
  [AGENTS_NEW_SESSION_QUERY_ROOT, 'repos', token, organizationId] as const;

export const cliInstancesQueryKey = ({ token }: Pick<AgentsQueryScope, 'token'>) =>
  [AGENTS_NEW_SESSION_QUERY_ROOT, 'instances', token] as const;

/**
 * Drops cached History pages for one account scope so the next History mount
 * starts from the first page instead of replaying every previously loaded
 * page when the query is invalidated while unmounted.
 */
export const resetSessionHistoryQuery = (
  queryClient: Pick<QueryClient, 'resetQueries'>,
  scope: AgentsQueryScope
): Promise<void> => queryClient.resetQueries({ queryKey: sessionHistoryQueryKey(scope) });

/** Clears the agents cache namespaces when the identity changes. */
export const removeAccountScopedAgentsQueries = (
  queryClient: Pick<QueryClient, 'removeQueries'>
): void => {
  queryClient.removeQueries({ queryKey: [AGENTS_QUERY_ROOT] });
  queryClient.removeQueries({ queryKey: [AGENTS_NEW_SESSION_QUERY_ROOT] });
};

/**
 * Clears every account-scoped cache namespace while preserving runtime-owned
 * queries such as the extension tab list.
 */
export const removeAccountScopedSidePanelQueries = (
  queryClient: Pick<QueryClient, 'removeQueries'>
): void => {
  removeAccountScopedAgentsQueries(queryClient);
  queryClient.removeQueries({
    predicate: query => query.queryKey[0] === 'side-panel' && query.queryKey[1] !== 'tabs',
  });
};
