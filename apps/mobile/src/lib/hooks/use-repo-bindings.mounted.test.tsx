import { createElement } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type RepoBindingLike } from '@/components/profiles/repo-bindings-model';
import { useRepoBindings, useRepoOptions } from '@/lib/hooks/use-repo-bindings';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

// ── Hoisted mocks ──────────────────────────────────────────────────────────

const mocks = vi.hoisted(() => ({
  listRepoBindings: vi.fn(),
  inputs: undefined as unknown,
  listGitHubRepositories: vi.fn(),
  listGitLabRepositories: vi.fn(),
  repoCalls: [] as {
    scope: 'personal' | 'organization';
    provider: 'github' | 'gitlab';
    input: unknown;
  }[],
}));

vi.mock('@/lib/trpc', () => {
  const record =
    (
      scope: 'personal' | 'organization',
      provider: 'github' | 'gitlab',
      impl: (input: unknown) => unknown
    ) =>
    (input: unknown) => {
      mocks.repoCalls.push({ scope, provider, input });
      return impl(input);
    };
  const trpcClient = {
    cloudAgentNext: {
      listGitHubRepositories: {
        query: record('personal', 'github', input => mocks.listGitHubRepositories(input)),
      },
      listGitLabRepositories: {
        query: record('personal', 'gitlab', input => mocks.listGitLabRepositories(input)),
      },
    },
    organizations: {
      cloudAgentNext: {
        listGitHubRepositories: {
          query: record('organization', 'github', input => mocks.listGitHubRepositories(input)),
        },
        listGitLabRepositories: {
          query: record('organization', 'gitlab', input => mocks.listGitLabRepositories(input)),
        },
      },
    },
  };
  const queryKey = (name: string) => (input: unknown) => [name, input];
  const trpc = {
    agentProfiles: {
      pathFilter: () => ({ queryKey: ['agentProfiles'] }),
      listRepoBindings: {
        pathFilter: () => ({ queryKey: ['agentProfiles', 'listRepoBindings'] }),
        queryKey: (input: unknown) => ['agentProfiles', 'listRepoBindings', input],
        queryOptions: (input: unknown) => {
          mocks.inputs = input;
          return {
            queryKey: ['agentProfiles', 'listRepoBindings', input],
            queryFn: () => mocks.listRepoBindings(),
          };
        },
      },
      bindToRepo: {
        pathFilter: () => ({ queryKey: ['agentProfiles', 'listRepoBindings'] }),
        mutationOptions: (options: Record<string, unknown>) => ({
          ...options,
          mutationFn: vi.fn(),
        }),
      },
      unbindRepo: {
        pathFilter: () => ({ queryKey: ['agentProfiles', 'listRepoBindings'] }),
        mutationOptions: (options: Record<string, unknown>) => ({
          ...options,
          mutationFn: vi.fn(),
        }),
      },
    },
    cloudAgentNext: {
      listGitHubRepositories: {
        queryKey: queryKey('cloudAgentNext.listGitHubRepositories'),
      },
      listGitLabRepositories: {
        queryKey: queryKey('cloudAgentNext.listGitLabRepositories'),
      },
    },
    organizations: {
      cloudAgentNext: {
        listGitHubRepositories: {
          queryKey: queryKey('organizations.cloudAgentNext.listGitHubRepositories'),
        },
        listGitLabRepositories: {
          queryKey: queryKey('organizations.cloudAgentNext.listGitLabRepositories'),
        },
      },
    },
  };
  return { useTRPC: () => trpc, trpcClient };
});

vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));

// ── Helpers ────────────────────────────────────────────────────────────────

type BindingsResult = ReturnType<typeof useRepoBindings>;
type RepoOptionsResult = ReturnType<typeof useRepoOptions>;

type RepoPage = {
  repositories: { id: number; name: string; fullName: string; private: boolean }[];
  integrationInstalled: boolean;
  syncedAt: null;
  total: number;
  hasMore: boolean;
};

function repoPage(fullNames: string[], hasMore = false): RepoPage {
  return {
    repositories: fullNames.map((fullName, index) => ({
      id: index + 1,
      name: fullName,
      fullName,
      private: false,
    })),
    integrationInstalled: true,
    syncedAt: null,
    total: fullNames.length,
    hasMore,
  };
}

function binding(repoFullName: string): RepoBindingLike {
  return { repoFullName, platform: 'github', profileId: 'profile-1', profileName: 'Backend' };
}

function BindingsProbe({
  holder,
  organizationId,
  profileId,
}: {
  holder: { current: BindingsResult | null };
  organizationId?: string;
  profileId?: string;
}) {
  holder.current = useRepoBindings(organizationId, profileId);
  return null;
}

function current(holder: { current: BindingsResult | null }): BindingsResult {
  const result = holder.current;
  if (!result) {
    throw new Error('probe did not render');
  }
  return result;
}

function currentRepoOptions(holder: { current: RepoOptionsResult | null }): RepoOptionsResult {
  const result = holder.current;
  if (!result) {
    throw new Error('probe did not render');
  }
  return result;
}

function RepoOptionsProbe({
  holder,
  organizationId,
  enabled = true,
  params,
}: {
  holder: { current: RepoOptionsResult | null };
  organizationId?: string;
  enabled?: boolean;
  params?: { search?: string; limit?: number; offset?: number };
}) {
  holder.current = useRepoOptions(organizationId, enabled, params);
  return null;
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('useRepoBindings', () => {
  beforeEach(() => {
    mocks.listRepoBindings.mockReset().mockResolvedValue([]);
    mocks.inputs = undefined;
  });

  it('starts empty on an organization switch instead of keeping the prior rows', async () => {
    const first = Promise.withResolvers<RepoBindingLike[]>();
    const second = Promise.withResolvers<RepoBindingLike[]>();
    mocks.listRepoBindings.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const holder: { current: BindingsResult | null } = { current: null };
    const { renderer, queryClient, unmount } = await renderWithProviders(
      createElement(BindingsProbe, { holder, organizationId: 'org-1' })
    );

    first.resolve([binding('org-1/api')]);
    await waitFor(() => current(holder).bindings.length === 1);

    // Switch context while the new organization's read is still pending. The
    // previous organization's bindings must not render under the new scope,
    // because the unbind mutation now carries the newly selected organization.
    await act(async () => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(BindingsProbe, { holder, organizationId: 'org-2' })
        )
      );
      await Promise.resolve();
    });

    expect(current(holder).bindings).toEqual([]);
    expect(current(holder).isLoading).toBe(true);

    second.resolve([binding('org-2/api')]);
    await waitFor(() => {
      const bindings: readonly RepoBindingLike[] = current(holder).bindings;
      return bindings.map(row => row.repoFullName).join(',') === 'org-2/api';
    });
    unmount();
  });

  it('reads the personal context without an organizationId', async () => {
    const holder: { current: BindingsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(createElement(BindingsProbe, { holder }));

    await waitFor(() => mocks.listRepoBindings.mock.calls.length > 0);
    expect(mocks.inputs).toEqual({});
    unmount();
  });

  it('passes profileId alongside organizationId when filtering by profile', async () => {
    const holder: { current: BindingsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(BindingsProbe, { holder, organizationId: 'org-1', profileId: 'profile-1' })
    );

    await waitFor(() => mocks.listRepoBindings.mock.calls.length > 0);
    expect(mocks.inputs).toEqual({ organizationId: 'org-1', profileId: 'profile-1' });
    unmount();
  });

  it('passes profileId for the personal context without an organizationId', async () => {
    const holder: { current: BindingsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(BindingsProbe, { holder, profileId: 'profile-1' })
    );

    await waitFor(() => mocks.listRepoBindings.mock.calls.length > 0);
    expect(mocks.inputs).toEqual({ profileId: 'profile-1' });
    unmount();
  });
});

describe('useRepoOptions', () => {
  beforeEach(() => {
    mocks.repoCalls.length = 0;
    mocks.listGitHubRepositories.mockReset();
    mocks.listGitLabRepositories.mockReset();
  });

  it('fetches filtered pages for both providers and appends the next page', async () => {
    const githubFirstPage = Array.from({ length: 50 }, (_, index) => `acme/gh-${index}`);
    const gitlabFirstPage = Array.from({ length: 50 }, (_, index) => `acme/gl-${index}`);
    mocks.listGitHubRepositories
      .mockResolvedValueOnce(repoPage(githubFirstPage, true))
      .mockResolvedValueOnce(repoPage(['acme/gh-next'], false));
    mocks.listGitLabRepositories
      .mockResolvedValueOnce(repoPage(gitlabFirstPage, true))
      .mockResolvedValueOnce(repoPage(['acme/gl-next'], false));

    const holder: { current: RepoOptionsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(RepoOptionsProbe, {
        holder,
        params: { search: 'acme', limit: 50, offset: 0 },
      })
    );

    await waitFor(() => currentRepoOptions(holder).repositories.length === 100);
    const firstPage = currentRepoOptions(holder).repositories;
    expect(firstPage[0]?.fullName).toBe('acme/gh-0');
    expect(firstPage[49]?.fullName).toBe('acme/gh-49');
    expect(firstPage[50]?.fullName).toBe('acme/gl-0');
    expect(firstPage[99]?.fullName).toBe('acme/gl-49');
    expect(currentRepoOptions(holder).hasMore).toBe(true);
    expect(mocks.repoCalls).toEqual(
      expect.arrayContaining([
        {
          scope: 'personal',
          provider: 'github',
          input: { forceRefresh: false, search: 'acme', limit: 50, offset: 0 },
        },
        {
          scope: 'personal',
          provider: 'gitlab',
          input: { forceRefresh: false, search: 'acme', limit: 50, offset: 0 },
        },
      ])
    );

    await act(() => {
      currentRepoOptions(holder).handleLoadMore();
    });
    await waitFor(() => currentRepoOptions(holder).repositories.length === 102);
    const loaded = currentRepoOptions(holder).repositories;
    // Appending the next page keeps every row already on screen in place.
    expect(loaded[50]?.fullName).toBe('acme/gl-0');
    expect(loaded[99]?.fullName).toBe('acme/gl-49');
    expect(loaded[100]?.fullName).toBe('acme/gh-next');
    expect(loaded[101]?.fullName).toBe('acme/gl-next');
    expect(currentRepoOptions(holder).hasMore).toBe(false);
    const nextPageCalls = mocks.repoCalls.filter(
      call => (call.input as { offset?: number }).offset === 50
    );
    expect(nextPageCalls).toHaveLength(2);
    unmount();
  });

  it('exposes a failed next page as a footer error and retries only the failed provider', async () => {
    mocks.listGitHubRepositories
      .mockResolvedValueOnce(repoPage(['acme/gh-0', 'acme/gh-1'], true))
      .mockRejectedValueOnce(new Error('next page failed'))
      .mockResolvedValueOnce(repoPage(['acme/gh-next'], false));
    mocks.listGitLabRepositories
      .mockResolvedValueOnce(repoPage(['acme/gl-0'], true))
      .mockResolvedValueOnce(repoPage(['acme/gl-next'], true))
      .mockResolvedValueOnce(repoPage(['acme/gl-next-2'], false));

    const holder: { current: RepoOptionsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(createElement(RepoOptionsProbe, { holder }));

    await waitFor(() => currentRepoOptions(holder).repositories.length === 3);
    const firstPageNames = ['acme/gh-0', 'acme/gh-1', 'acme/gl-0'];
    expect(currentRepoOptions(holder).repositories.map(repo => repo.fullName)).toEqual(
      firstPageNames
    );

    await act(() => {
      currentRepoOptions(holder).handleLoadMore();
    });
    await waitFor(
      () =>
        currentRepoOptions(holder).isFetchNextPageError &&
        currentRepoOptions(holder).repositories.length === 4
    );

    // The failed next page is not a provider failure: cached rows stay, the
    // healthy sibling's page still arrives, and the picker shows its footer
    // Retry instead of the provider banner.
    expect(currentRepoOptions(holder).isError).toBe(false);
    expect(currentRepoOptions(holder).providers.github.isError).toBe(false);
    expect(currentRepoOptions(holder).hasMore).toBe(true);
    expect(currentRepoOptions(holder).repositories.map(repo => repo.fullName)).toEqual([
      ...firstPageNames,
      'acme/gl-next',
    ]);

    const gitlabCallsBeforeRetry = mocks.listGitLabRepositories.mock.calls.length;
    await act(() => {
      currentRepoOptions(holder).handleRetryFailedPage();
    });
    await waitFor(() => currentRepoOptions(holder).repositories.length === 5);
    expect(currentRepoOptions(holder).isFetchNextPageError).toBe(false);
    expect(currentRepoOptions(holder).repositories.map(repo => repo.fullName)).toEqual([
      ...firstPageNames,
      'acme/gl-next',
      'acme/gh-next',
    ]);
    // GitLab still has a next page, but the explicit retry advances only GitHub.
    expect(currentRepoOptions(holder).hasMore).toBe(true);
    expect(mocks.listGitLabRepositories.mock.calls.length).toBe(gitlabCallsBeforeRetry);
    unmount();
  });

  it('keeps paging the healthy provider while the other next page keeps failing', async () => {
    mocks.listGitHubRepositories
      .mockResolvedValueOnce(repoPage(['acme/gh-0'], true))
      .mockRejectedValue(new Error('next page failed'));
    mocks.listGitLabRepositories
      .mockResolvedValueOnce(repoPage(['acme/gl-0'], true))
      .mockResolvedValueOnce(repoPage(['acme/gl-next'], true))
      .mockResolvedValueOnce(repoPage(['acme/gl-next-2'], false));

    const holder: { current: RepoOptionsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(createElement(RepoOptionsProbe, { holder }));

    await waitFor(() => currentRepoOptions(holder).repositories.length === 2);

    await act(() => {
      currentRepoOptions(holder).handleLoadMore();
    });
    await waitFor(
      () =>
        currentRepoOptions(holder).isFetchNextPageError &&
        currentRepoOptions(holder).repositories.length === 3
    );
    expect(currentRepoOptions(holder).repositories.map(repo => repo.fullName)).toEqual([
      'acme/gh-0',
      'acme/gl-0',
      'acme/gl-next',
    ]);

    // The scroll load keeps advancing GitLab while GitHub's failure stands; the
    // failed provider is never retried implicitly.
    await act(() => {
      currentRepoOptions(holder).handleLoadMore();
    });
    await waitFor(() => currentRepoOptions(holder).repositories.length === 4);
    expect(currentRepoOptions(holder).repositories.map(repo => repo.fullName)).toEqual([
      'acme/gh-0',
      'acme/gl-0',
      'acme/gl-next',
      'acme/gl-next-2',
    ]);
    expect(currentRepoOptions(holder).isFetchNextPageError).toBe(true);
    expect(mocks.listGitHubRepositories.mock.calls).toHaveLength(2);
    expect(mocks.listGitLabRepositories.mock.calls).toHaveLength(3);
    unmount();
  });

  it('keeps already rendered rows in place when provider pages arrive asymmetrically', async () => {
    const githubNext = Promise.withResolvers<RepoPage>();
    const gitlabNext = Promise.withResolvers<RepoPage>();
    mocks.listGitHubRepositories
      .mockResolvedValueOnce(repoPage(['acme/gh-0'], true))
      .mockReturnValueOnce(githubNext.promise);
    mocks.listGitLabRepositories
      .mockResolvedValueOnce(repoPage(['acme/gl-0'], true))
      .mockReturnValueOnce(gitlabNext.promise);

    const holder: { current: RepoOptionsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(createElement(RepoOptionsProbe, { holder }));

    await waitFor(() => currentRepoOptions(holder).repositories.length === 2);
    expect(currentRepoOptions(holder).repositories.map(repo => repo.fullName)).toEqual([
      'acme/gh-0',
      'acme/gl-0',
    ]);
    const firstPage = currentRepoOptions(holder).repositories;

    await act(() => {
      currentRepoOptions(holder).handleLoadMore();
    });
    await waitFor(
      () =>
        mocks.listGitHubRepositories.mock.calls.length === 2 &&
        mocks.listGitLabRepositories.mock.calls.length === 2
    );

    // GitLab's next page resolves first and appends to the end.
    gitlabNext.resolve(repoPage(['acme/gl-next'], false));
    await waitFor(() => currentRepoOptions(holder).repositories.length === 3);
    expect(currentRepoOptions(holder).repositories.map(repo => repo.fullName)).toEqual([
      'acme/gh-0',
      'acme/gl-0',
      'acme/gl-next',
    ]);

    // GitHub's late page appends below it instead of inserting above rows that
    // are already on screen.
    githubNext.resolve(repoPage(['acme/gh-next'], false));
    await waitFor(() => currentRepoOptions(holder).repositories.length === 4);
    const loaded = currentRepoOptions(holder).repositories;
    expect(loaded.map(repo => repo.fullName)).toEqual([
      'acme/gh-0',
      'acme/gl-0',
      'acme/gl-next',
      'acme/gh-next',
    ]);
    expect(loaded[0]).toBe(firstPage[0]);
    expect(loaded[1]).toBe(firstPage[1]);
    unmount();
  });

  it('scopes organization provider pages to the organization with default page size and offset', async () => {
    mocks.listGitHubRepositories.mockResolvedValue(repoPage(['acme/api']));
    mocks.listGitLabRepositories.mockResolvedValue(repoPage([]));

    const holder: { current: RepoOptionsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(RepoOptionsProbe, { holder, organizationId: 'org-1' })
    );

    await waitFor(() => currentRepoOptions(holder).repositories.length === 1);
    expect(mocks.repoCalls).toHaveLength(2);
    for (const call of mocks.repoCalls) {
      expect(call.scope).toBe('organization');
      expect(call.input).toEqual({
        organizationId: 'org-1',
        forceRefresh: false,
        limit: 50,
        offset: 0,
      });
    }
    unmount();
  });
});
