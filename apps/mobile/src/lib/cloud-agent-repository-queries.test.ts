import { type QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { type useTRPC } from '@/lib/trpc';

import {
  bitbucketRepositoryQueryKey,
  bitbucketRepositoryQueryOptions,
  forceRefreshRepositoryProvider,
  githubRepositoryQueryKey,
  githubRepositoryQueryOptions,
  gitlabRepositoryQueryKey,
  gitlabRepositoryQueryOptions,
  hasOrganizationRepositoryScope,
} from './cloud-agent-repository-queries';

type RepositoryTrpc = ReturnType<typeof useTRPC>;

function procedure(name: string) {
  return {
    queryOptions: (input: unknown, options?: Record<string, unknown>) => ({
      queryKey: [name, input],
      ...options,
    }),
    queryKey: (input: unknown) => [name, input],
  };
}

function fakeTrpc(): RepositoryTrpc {
  return {
    cloudAgentNext: {
      listGitHubRepositories: procedure('github'),
      listGitLabRepositories: procedure('gitlab'),
    },
    organizations: {
      cloudAgentNext: {
        listGitHubRepositories: procedure('org.github'),
        listGitLabRepositories: procedure('org.gitlab'),
        listBitbucketRepositories: procedure('bitbucket'),
      },
    },
  } as unknown as RepositoryTrpc;
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((_resolve, _reject) => {
    resolve = _resolve;
    reject = _reject;
  });
  return { promise, resolve, reject };
}

function fakeQueryClient() {
  const query = vi.fn<(options: unknown) => Promise<unknown>>();
  const setQueryData = vi.fn();
  return {
    query,
    setQueryData,
    client: { query, setQueryData } as unknown as Pick<QueryClient, 'query' | 'setQueryData'>,
  };
}

beforeEach(() => {
  setSignOutActive(false);
  bumpAuthEpoch();
});

describe('repository provider query routing', () => {
  const trpc = fakeTrpc();
  const input = { forceRefresh: false };

  it('routes undefined, blank, whitespace, and personal scopes to personal GitHub/GitLab', () => {
    for (const scope of [undefined, null, '', '   ', 'personal']) {
      expect(hasOrganizationRepositoryScope(scope)).toBe(false);
      expect(githubRepositoryQueryKey(trpc, scope, input)).toEqual([
        'github',
        { forceRefresh: false },
      ]);
      expect(gitlabRepositoryQueryKey(trpc, scope, input)).toEqual([
        'gitlab',
        { forceRefresh: false },
      ]);
      expect(githubRepositoryQueryOptions(trpc, { organizationId: scope, input }).queryKey).toEqual(
        ['github', { forceRefresh: false }]
      );
      expect(gitlabRepositoryQueryOptions(trpc, { organizationId: scope, input }).queryKey).toEqual(
        ['gitlab', { forceRefresh: false }]
      );
    }
  });

  it('routes valid organization scopes to organization GitHub/GitLab reads', () => {
    expect(hasOrganizationRepositoryScope(' org-1 ')).toBe(true);
    expect(githubRepositoryQueryKey(trpc, ' org-1 ', input)).toEqual([
      'org.github',
      { organizationId: 'org-1', forceRefresh: false },
    ]);
    expect(gitlabRepositoryQueryKey(trpc, ' org-1 ', input)).toEqual([
      'org.gitlab',
      { organizationId: 'org-1', forceRefresh: false },
    ]);
  });

  it('builds Bitbucket keys and options from the shared organization helper', () => {
    expect(bitbucketRepositoryQueryKey(trpc, ' org-1 ', input)).toEqual([
      'bitbucket',
      { organizationId: 'org-1', forceRefresh: false },
    ]);
    expect(
      bitbucketRepositoryQueryOptions(trpc, { organizationId: ' org-1 ', input }).queryKey
    ).toEqual(['bitbucket', { organizationId: 'org-1', forceRefresh: false }]);
    expect(bitbucketRepositoryQueryKey(trpc, undefined, input)).toEqual([
      'bitbucket',
      { organizationId: '', forceRefresh: false },
    ]);
  });
});

describe('forceRefreshRepositoryProvider auth fencing', () => {
  const trpc = fakeTrpc();

  it('writes an available Bitbucket refresh into the normal cache key while auth is current', async () => {
    const { query, setQueryData, client } = fakeQueryClient();
    const available = { status: 'available', repositories: [] };
    query.mockResolvedValue(available);

    await forceRefreshRepositoryProvider({
      trpc,
      queryClient: client,
      provider: 'bitbucket',
      organizationId: 'org-1',
    });

    expect(query).toHaveBeenCalledWith({
      queryKey: ['bitbucket', { organizationId: 'org-1', forceRefresh: true }],
      staleTime: 0,
    });
    expect(setQueryData).toHaveBeenCalledWith(
      ['bitbucket', { organizationId: 'org-1', forceRefresh: false }],
      available
    );
  });

  it('rejects a non-available Bitbucket refresh without overwriting the cache', async () => {
    const { query, setQueryData, client } = fakeQueryClient();
    query.mockResolvedValue({ status: 'temporarily_unavailable', repositories: [] });

    await expect(
      forceRefreshRepositoryProvider({
        trpc,
        queryClient: client,
        provider: 'bitbucket',
        organizationId: 'org-1',
      })
    ).rejects.toThrow('Bitbucket repositories are not available');
    expect(setQueryData).not.toHaveBeenCalled();
  });

  it('does not query when sign-out is already active', async () => {
    const { query, setQueryData, client } = fakeQueryClient();
    setSignOutActive(true);

    await forceRefreshRepositoryProvider({
      trpc,
      queryClient: client,
      provider: 'gitlab',
      organizationId: 'org-1',
    });

    expect(query).not.toHaveBeenCalled();
    expect(setQueryData).not.toHaveBeenCalled();
  });

  it('skips the cache write when sign-out starts while a GitLab refresh is in flight', async () => {
    const { query, setQueryData, client } = fakeQueryClient();
    const pending = deferred<unknown>();
    query.mockReturnValue(pending.promise);

    const refresh = forceRefreshRepositoryProvider({
      trpc,
      queryClient: client,
      provider: 'gitlab',
      organizationId: 'org-1',
    });
    setSignOutActive(true);
    pending.resolve({ repositories: [] });

    await expect(refresh).resolves.toBeUndefined();
    expect(setQueryData).not.toHaveBeenCalled();
  });

  it('skips the cache write when the account switches while a Bitbucket refresh is in flight', async () => {
    const { query, setQueryData, client } = fakeQueryClient();
    const pending = deferred<unknown>();
    query.mockReturnValue(pending.promise);

    const refresh = forceRefreshRepositoryProvider({
      trpc,
      queryClient: client,
      provider: 'bitbucket',
      organizationId: 'org-1',
    });
    bumpAuthEpoch();
    pending.resolve({ status: 'available', repositories: [] });

    await expect(refresh).resolves.toBeUndefined();
    expect(setQueryData).not.toHaveBeenCalled();
  });

  it('swallows a stale rejection after an account switch', async () => {
    const { query, setQueryData, client } = fakeQueryClient();
    const pending = deferred<unknown>();
    query.mockReturnValue(pending.promise);

    const refresh = forceRefreshRepositoryProvider({
      trpc,
      queryClient: client,
      provider: 'gitlab',
      organizationId: 'org-1',
    });
    bumpAuthEpoch();
    pending.reject(new Error('network'));

    await expect(refresh).resolves.toBeUndefined();
    expect(setQueryData).not.toHaveBeenCalled();
  });

  it('does not query a personal Bitbucket scope', async () => {
    const { query, setQueryData, client } = fakeQueryClient();

    await forceRefreshRepositoryProvider({
      trpc,
      queryClient: client,
      provider: 'bitbucket',
      organizationId: undefined,
    });

    expect(query).not.toHaveBeenCalled();
    expect(setQueryData).not.toHaveBeenCalled();
  });
});
