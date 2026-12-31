import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import {
  activeSessionsQueryKey,
  clearSessionHistoryCache,
  cliInstancesQueryKey,
  getAuthValidationQueryKey,
  getGatewayModelsQueryKey,
  getModelPreferencesQueryKey,
  getOrganizationsQueryKey,
  getTabListQueryKey,
  removeAccountScopedAgentsQueries,
  removeAccountScopedSidePanelQueries,
  sessionHistoryQueryKey,
  sessionRepositoriesQueryKey,
  sessionSearchQueryKey,
} from './side-panel-query-options';

const personalFirst = { organizationId: null, token: 'token-a' };
const personalSecond = { organizationId: null, token: 'token-b' };

describe('side panel query cache', () => {
  it('drops only the matching scoped history cache entries', () => {
    const queryClient = new QueryClient();
    const targetKey = sessionHistoryQueryKey(personalFirst);
    const otherTokenKey = sessionHistoryQueryKey(personalSecond);
    const otherOrgKey = sessionHistoryQueryKey({ organizationId: 'org-123', token: 'token-a' });
    const activeKey = activeSessionsQueryKey(personalFirst);
    for (const key of [targetKey, otherTokenKey, otherOrgKey, activeKey]) {
      queryClient.setQueryData(key, { pages: [] });
    }

    clearSessionHistoryCache(queryClient, personalFirst);

    expect(queryClient.getQueryData(targetKey)).toBeUndefined();
    expect(queryClient.getQueryData(otherTokenKey)).toStrictEqual({ pages: [] });
    expect(queryClient.getQueryData(otherOrgKey)).toStrictEqual({ pages: [] });
    expect(queryClient.getQueryData(activeKey)).toStrictEqual({ pages: [] });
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
