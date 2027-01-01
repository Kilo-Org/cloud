import { afterEach, describe, expect, it } from '@jest/globals';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { clearAgentProfileQueries, type AgentProfileQueryScope } from './profile-query-cache';

const scope = (viewer: string | null, reset: number): AgentProfileQueryScope => ({
  viewer,
  reset,
});

const profileKey = (router: string, currentScope: AgentProfileQueryScope) =>
  [['agentProfiles', router], { input: {}, type: 'query' }, currentScope] as const;

describe('clearAgentProfileQueries', () => {
  let queryClient: QueryClient;

  afterEach(() => {
    queryClient.clear();
  });

  it('keeps the current viewer scope while clearing previous and unscoped entries', () => {
    queryClient = new QueryClient();
    const previousKey = profileKey('vars', scope('viewer-1', 0));
    const currentKey = profileKey('vars', scope('viewer-2', 1));
    const unscopedKey = [['agentProfiles', 'vars'], { input: {}, type: 'query' }] as const;
    const otherKey = [['cloudAgentSettings', 'get'], { input: {}, type: 'query' }] as const;
    queryClient.setQueryData(previousKey, ['previous']);
    queryClient.setQueryData(currentKey, ['current']);
    queryClient.setQueryData(unscopedKey, ['unscoped']);
    queryClient.setQueryData(otherKey, ['settings']);

    clearAgentProfileQueries(queryClient, { keep: scope('viewer-2', 1) });

    expect(queryClient.getQueryData(previousKey)).toBeUndefined();
    expect(queryClient.getQueryData(unscopedKey)).toBeUndefined();
    expect(queryClient.getQueryData(currentKey)).toEqual(['current']);
    expect(queryClient.getQueryData(otherKey)).toEqual(['settings']);
  });

  it('resets active observers before removing their cached entries', () => {
    queryClient = new QueryClient();
    const key = profileKey('vars', scope('viewer-1', 0));
    let fetches = 0;
    queryClient.setQueryData(key, ['previous']);
    const observer = new QueryObserver(queryClient, {
      queryKey: key,
      queryFn: () => {
        fetches += 1;
        return ['fetched'];
      },
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => {});
    expect(observer.getCurrentResult().data).toEqual(['previous']);

    clearAgentProfileQueries(queryClient);

    expect(observer.getCurrentResult().data).toBeUndefined();
    expect(queryClient.getQueryData(key)).toBeUndefined();
    expect(fetches).toBe(0);
    unsubscribe();
  });
});
