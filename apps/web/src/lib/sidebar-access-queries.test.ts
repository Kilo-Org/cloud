import { afterEach, describe, expect, it } from '@jest/globals';
import { QueryClient } from '@tanstack/react-query';
import {
  invalidateSidebarAccessQueries,
  pruneSidebarAccessCache,
  SIDEBAR_ACCESS_MAX_ENTRIES_PER_CHECK,
  sidebarAccessQueryKey,
} from './sidebar-access-queries';

describe('sidebar access query cache', () => {
  let client: QueryClient | undefined;

  afterEach(() => {
    client?.clear();
    client = undefined;
  });

  it('cancels in-flight checks before invalidating so a late reply cannot refresh the old account', async () => {
    const queryClient = new QueryClient();
    client = queryClient;
    const keys = [
      sidebarAccessQueryKey('userExports', { id: 'old', google_user_email: 'old@example.com' }),
      sidebarAccessQueryKey('kfactory', { id: 'old', google_user_email: 'old@example.com' }),
    ] as const;
    const pending = keys.map(() => Promise.withResolvers<{ enabled: boolean; email: string }>());
    const results = keys.map((queryKey, index) =>
      queryClient.fetchQuery({ queryKey, queryFn: () => pending[index].promise }).then(
        data => ({ data }),
        (error: unknown) => ({ error })
      )
    );
    await Promise.resolve();
    for (const queryKey of keys) {
      expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe('fetching');
    }

    invalidateSidebarAccessQueries(queryClient, { refetchType: 'none' });

    for (const queryKey of keys) {
      expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe('idle');
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
    }
    for (const result of results) {
      expect(await result).toHaveProperty('error');
    }

    pending.forEach(({ resolve }, index) =>
      resolve({ enabled: true, email: `old-${index}@example.com` })
    );
    await Promise.resolve();
    for (const queryKey of keys) {
      expect(queryClient.getQueryState(queryKey)?.data).toBeUndefined();
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
    }
  });

  it('prunes the oldest cached check without evicting the fetching query that called it', async () => {
    const queryClient = new QueryClient();
    client = queryClient;
    const base = 1_000_000;
    for (let index = 0; index < SIDEBAR_ACCESS_MAX_ENTRIES_PER_CHECK; index++) {
      const queryKey = sidebarAccessQueryKey('userExports', {
        id: `user-${index}`,
        google_user_email: `user-${index}@example.com`,
      });
      queryClient.setQueryData(
        queryKey,
        { enabled: true, email: `user-${index}@example.com` },
        { updatedAt: base + index }
      );
    }
    const fetchingKey = sidebarAccessQueryKey('userExports', {
      id: 'user-new',
      google_user_email: 'user-new@example.com',
    });
    const result = await queryClient.fetchQuery({
      queryKey: fetchingKey,
      queryFn: async () => {
        pruneSidebarAccessCache(queryClient, 'userExports');
        return { enabled: true, email: 'user-new@example.com' };
      },
    });

    expect(result).toEqual({ enabled: true, email: 'user-new@example.com' });
    expect(queryClient.getQueryState(fetchingKey)?.data).toEqual(result);
    expect(
      queryClient.getQueryState(
        sidebarAccessQueryKey('userExports', {
          id: 'user-0',
          google_user_email: 'user-0@example.com',
        })
      )
    ).toBeUndefined();
    expect(
      queryClient.getQueryCache().findAll({ queryKey: ['userExports', 'uiAccess'] })
    ).toHaveLength(SIDEBAR_ACCESS_MAX_ENTRIES_PER_CHECK);
  });
});

describe('sidebar access workspace partitioning', () => {
  it('keys Personal and organization KFactory access separately and invalidates both', () => {
    const client = new QueryClient();
    const user = { id: 'user-1', google_user_email: 'user@example.com' };
    const personal = sidebarAccessQueryKey('kfactory', user);
    const organization = sidebarAccessQueryKey('kfactory', user, 'org-1');

    expect(personal).toEqual(['kfactory', 'uiAccess', 'user-1', 'user@example.com']);
    expect(organization).toEqual(['kfactory', 'uiAccess', 'user-1', 'user@example.com', 'org-1']);
    client.setQueryData(personal, { enabled: true, email: user.google_user_email });
    client.setQueryData(organization, { enabled: true, email: user.google_user_email });

    invalidateSidebarAccessQueries(client, { refetchType: 'none' });

    expect(client.getQueryState(personal)?.isInvalidated).toBe(true);
    expect(client.getQueryState(organization)?.isInvalidated).toBe(true);
    client.clear();
  });
});
