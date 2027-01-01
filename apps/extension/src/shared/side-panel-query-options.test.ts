/* eslint-disable max-lines, vitest/prefer-describe-function-title -- cohesive query-key and cache-lifecycle coverage shares these fixtures and assertions. */
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import {
  activeSessionsQueryKey,
  cliInstancesQueryKey,
  createSidePanelQueryClient,
  getAuthValidationQueryKey,
  getGatewayModelsQueryKey,
  getModelPreferencesQueryKey,
  getOrganizationsQueryKey,
  getTabListQueryKey,
  removeAccountScopedAgentsQueries,
  removeAccountScopedSidePanelQueries,
  resetSessionHistoryQuery,
  sessionHistoryQueryKey,
  sessionRepositoriesQueryKey,
  sessionSearchQueryKey,
  SIDE_PANEL_DEFAULT_STALE_TIME_MS,
} from './side-panel-query-options';

describe('side panel query keys', () => {
  it('separates cache entries by auth and selected organization', () => {
    expect(getAuthValidationQueryKey('token-a')).not.toStrictEqual(
      getAuthValidationQueryKey('token-b')
    );
    expect(getOrganizationsQueryKey('token-a')).not.toStrictEqual(
      getOrganizationsQueryKey('token-b')
    );
    expect(
      getGatewayModelsQueryKey({ organizationId: undefined, token: 'token-a' })
    ).not.toStrictEqual(getGatewayModelsQueryKey({ organizationId: 'org-1', token: 'token-a' }));
    expect(
      getModelPreferencesQueryKey({ organizationId: undefined, token: 'token-a' })
    ).not.toStrictEqual(getModelPreferencesQueryKey({ organizationId: 'org-1', token: 'token-a' }));
  });

  it('builds model-preferences keys for personal and org scopes', () => {
    expect(
      getModelPreferencesQueryKey({ organizationId: undefined, token: 'token-a' })
    ).toStrictEqual(['side-panel', 'model-preferences', 'token-a', 'personal']);
    expect(
      getModelPreferencesQueryKey({ organizationId: 'org-1', token: 'token-a' })
    ).toStrictEqual(['side-panel', 'model-preferences', 'token-a', 'org-1']);
  });

  it('uses one tab-list cache entry for the extension runtime', () => {
    expect(getTabListQueryKey()).toStrictEqual(['side-panel', 'tabs']);
  });
});

const personalFirst = { organizationId: null, token: 'token-a' };
const personalSecond = { organizationId: null, token: 'token-b' };

describe('agents query keys', () => {
  it('keys the active session list by token and organization', () => {
    expect(activeSessionsQueryKey(personalFirst)).toStrictEqual([
      'agents',
      'active-sessions',
      'token-a',
      null,
    ]);
    expect(activeSessionsQueryKey({ organizationId: 'org-123', token: 'token-a' })).toStrictEqual([
      'agents',
      'active-sessions',
      'token-a',
      'org-123',
    ]);
  });

  it('keys history, search, repositories and instances by token', () => {
    expect(sessionHistoryQueryKey(personalFirst)).toStrictEqual([
      'agents',
      'session-history',
      'token-a',
      null,
    ]);
    expect(sessionSearchQueryKey(personalFirst, 'fix login')).toStrictEqual([
      'agents',
      'session-search',
      'token-a',
      null,
      'fix login',
    ]);
    expect(sessionRepositoriesQueryKey(personalFirst)).toStrictEqual([
      'agents-new-session',
      'repos',
      'token-a',
      null,
    ]);
    expect(cliInstancesQueryKey(personalFirst)).toStrictEqual([
      'agents-new-session',
      'instances',
      'token-a',
    ]);
  });

  it('keys each signed-in session separately in the personal organization', () => {
    expect(activeSessionsQueryKey(personalFirst)).not.toStrictEqual(
      activeSessionsQueryKey(personalSecond)
    );
    expect(sessionHistoryQueryKey(personalFirst)).not.toStrictEqual(
      sessionHistoryQueryKey(personalSecond)
    );
    expect(sessionSearchQueryKey(personalFirst, 'q')).not.toStrictEqual(
      sessionSearchQueryKey(personalSecond, 'q')
    );
    expect(sessionRepositoriesQueryKey(personalFirst)).not.toStrictEqual(
      sessionRepositoriesQueryKey(personalSecond)
    );
    expect(cliInstancesQueryKey(personalFirst)).not.toStrictEqual(
      cliInstancesQueryKey(personalSecond)
    );
  });

  it('clears the agents namespaces and keeps unrelated cache entries', () => {
    const queryClient = new QueryClient();
    const agentsKeys = [
      activeSessionsQueryKey(personalFirst),
      sessionHistoryQueryKey(personalSecond),
      sessionSearchQueryKey(personalFirst, 'q'),
      sessionRepositoriesQueryKey(personalSecond),
      cliInstancesQueryKey(personalFirst),
    ];
    const unrelatedKey = ['side-panel', 'auth-validation', 'token-a'];

    for (const key of agentsKeys) {
      queryClient.setQueryData(key, { sessions: [] });
    }
    queryClient.setQueryData(unrelatedKey, { status: 'signedIn' });

    removeAccountScopedAgentsQueries(queryClient);

    for (const key of agentsKeys) {
      expect(queryClient.getQueryData(key)).toBeUndefined();
    }
    expect(queryClient.getQueryData(unrelatedKey)).toStrictEqual({ status: 'signedIn' });
  });

  it('resets only the session history cache for the targeted account scope', async () => {
    const queryClient = new QueryClient();
    const targetKey = sessionHistoryQueryKey(personalFirst);
    const otherTokenKey = sessionHistoryQueryKey(personalSecond);
    const otherOrganizationKey = sessionHistoryQueryKey({
      organizationId: 'org-1',
      token: 'token-a',
    });
    const multiPageHistory = {
      pageParams: [undefined, 'cursor-2'],
      pages: [
        { cliSessions: [{ id: 's-1' }], nextCursor: 'cursor-2' },
        { cliSessions: [{ id: 's-2' }], nextCursor: null },
      ],
    };

    queryClient.setQueryData(targetKey, multiPageHistory);
    queryClient.setQueryData(otherTokenKey, multiPageHistory);
    queryClient.setQueryData(otherOrganizationKey, multiPageHistory);

    await resetSessionHistoryQuery(queryClient, personalFirst);

    expect(queryClient.getQueryData(targetKey)).toBeUndefined();
    expect(queryClient.getQueryData(otherTokenKey)).toBe(multiPageHistory);
    expect(queryClient.getQueryData(otherOrganizationKey)).toBe(multiPageHistory);
  });

  it('clears account-scoped side panel queries while keeping the tab list', () => {
    const queryClient = new QueryClient();
    const accountKeys = [
      activeSessionsQueryKey(personalFirst),
      getAuthValidationQueryKey('token-a'),
      getGatewayModelsQueryKey({ organizationId: 'org-1', token: 'token-a' }),
      getModelPreferencesQueryKey({ organizationId: 'org-1', token: 'token-a' }),
      getOrganizationsQueryKey('token-a'),
      ['side-panel', 'agent-conversations'] as const,
    ];
    for (const key of accountKeys) {
      queryClient.setQueryData(key, { stale: true });
    }
    queryClient.setQueryData(getTabListQueryKey(), [{ id: 1 }]);

    removeAccountScopedSidePanelQueries(queryClient);

    for (const key of accountKeys) {
      expect(queryClient.getQueryData(key)).toBeUndefined();
    }
    expect(queryClient.getQueryData(getTabListQueryKey())).toStrictEqual([{ id: 1 }]);
  });
});

const waitForQuerySettled = async (
  queryClient: QueryClient,
  queryKey: readonly unknown[]
): Promise<void> => {
  await vi.waitFor(() => {
    const state = queryClient.getQueryState(queryKey);
    if (!state || state.fetchStatus !== 'idle' || state.status !== 'success') {
      throw new Error('query not settled');
    }
  });
};

const mountObserver = async (
  queryClient: QueryClient,
  options: {
    readonly queryFn: () => Promise<unknown>;
    readonly queryKey: readonly unknown[];
    readonly staleTime?: number;
  }
): Promise<void> => {
  const observer = new QueryObserver(queryClient, options);
  const unsubscribe = observer.subscribe(() => {});
  await waitForQuerySettled(queryClient, options.queryKey);
  unsubscribe();
};

const BASE_TIME_MS = 1_000_000;

describe('createSidePanelQueryClient', () => {
  it('sets bounded default query options', () => {
    const queryClient = createSidePanelQueryClient();
    expect(queryClient.getDefaultOptions().queries).toMatchObject({
      refetchOnWindowFocus: false,
      retry: false,
      staleTime: SIDE_PANEL_DEFAULT_STALE_TIME_MS,
    });
    expect(SIDE_PANEL_DEFAULT_STALE_TIME_MS).toBe(30_000);
  });

  it('reuses cached data across repeated observer mounts within staleTime', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME_MS);
    try {
      const queryClient = createSidePanelQueryClient();
      const queryKey = getOrganizationsQueryKey('token-a');
      const queryFn = vi.fn(() => Promise.resolve({ organizations: [{ id: 'org-1' }] }));

      await mountObserver(queryClient, { queryFn, queryKey });
      await mountObserver(queryClient, { queryFn, queryKey });
      await mountObserver(queryClient, { queryFn, queryKey });
      // eslint-disable-next-line vitest/prefer-called-once -- exact call counts document cache hits and refetches.
      expect(queryFn).toHaveBeenCalledTimes(1);

      clock.mockReturnValue(BASE_TIME_MS + SIDE_PANEL_DEFAULT_STALE_TIME_MS - 1);
      await mountObserver(queryClient, { queryFn, queryKey });
      // eslint-disable-next-line vitest/prefer-called-once -- exact call counts document cache hits and refetches.
      expect(queryFn).toHaveBeenCalledTimes(1);

      clock.mockReturnValue(BASE_TIME_MS + SIDE_PANEL_DEFAULT_STALE_TIME_MS);
      await mountObserver(queryClient, { queryFn, queryKey });
      expect(queryFn).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps explicit invalidation and manual refetch working despite staleTime', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME_MS);
    try {
      const queryClient = createSidePanelQueryClient();
      const queryKey = getGatewayModelsQueryKey({ organizationId: 'org-1', token: 'token-a' });
      const queryFn = vi.fn(() => Promise.resolve({ models: ['model-a'] }));

      const observer = new QueryObserver(queryClient, { queryFn, queryKey });
      const unsubscribe = observer.subscribe(() => {});
      await waitForQuerySettled(queryClient, queryKey);
      // eslint-disable-next-line vitest/prefer-called-once -- exact call counts document cache hits and refetches.
      expect(queryFn).toHaveBeenCalledTimes(1);

      await queryClient.invalidateQueries({ queryKey });
      await vi.waitFor(() => {
        expect(queryFn).toHaveBeenCalledTimes(2);
      });
      await waitForQuerySettled(queryClient, queryKey);

      await observer.refetch();
      expect(queryFn).toHaveBeenCalledTimes(3);
      unsubscribe();
    } finally {
      clock.mockRestore();
    }
  });

  it('honors per-query staleTime overrides', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME_MS);
    try {
      const queryClient = createSidePanelQueryClient();
      const queryKey = getModelPreferencesQueryKey({ organizationId: undefined, token: 'token-a' });
      const queryFn = vi.fn(() => Promise.resolve({ preferredModel: 'model-a' }));
      const override = { staleTime: 5 * 60_000 };

      await mountObserver(queryClient, { queryFn, queryKey, staleTime: override.staleTime });
      clock.mockReturnValue(BASE_TIME_MS + SIDE_PANEL_DEFAULT_STALE_TIME_MS);
      await mountObserver(queryClient, { queryFn, queryKey, staleTime: override.staleTime });
      // eslint-disable-next-line vitest/prefer-called-once -- exact call counts document cache hits and refetches.
      expect(queryFn).toHaveBeenCalledTimes(1);

      clock.mockReturnValue(BASE_TIME_MS + override.staleTime);
      await mountObserver(queryClient, { queryFn, queryKey, staleTime: override.staleTime });
      expect(queryFn).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('clears account-scoped agents entries on sign-out and key changes', async () => {
    const queryClient = createSidePanelQueryClient();
    const queryFn = vi.fn(() => Promise.resolve({ sessions: [] }));
    const personalKey = activeSessionsQueryKey({ organizationId: null, token: 'token-a' });
    const orgKey = activeSessionsQueryKey({ organizationId: 'org-1', token: 'token-a' });

    await mountObserver(queryClient, { queryFn, queryKey: personalKey });
    await mountObserver(queryClient, { queryFn, queryKey: orgKey });
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryData(personalKey)).toStrictEqual({ sessions: [] });

    removeAccountScopedAgentsQueries(queryClient);
    expect(queryClient.getQueryData(personalKey)).toBeUndefined();
    expect(queryClient.getQueryData(orgKey)).toBeUndefined();

    await mountObserver(queryClient, { queryFn, queryKey: personalKey });
    expect(queryFn).toHaveBeenCalledTimes(3);
  });
});
