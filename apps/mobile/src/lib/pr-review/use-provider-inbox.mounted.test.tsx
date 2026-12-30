/* eslint-disable max-lines -- the authorization, revocation, and fetch-state harnesses share one tRPC mock setup */
import { parseTimestampSpy } from './use-provider-inbox.test-helpers';
import { onlineManager, QueryClient } from '@tanstack/react-query';
import { act, createElement, useState } from 'react';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { PrReviewInboxList } from '@/components/pr-review/pr-review-inbox-list';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';
import { useProviderInbox } from './use-provider-inbox';

const mocks = vi.hoisted(() => ({
  authorization: vi.fn(),
  githubPage: vi.fn(),
  providerPage: vi.fn(),
  gitlabConnected: true,
  gitlabStatus: null as Record<string, unknown> | null,
  bitbucketStatus: null as Record<string, unknown> | null,
  gitlabRefetch: vi.fn(),
  bitbucketRefetch: vi.fn(),
  organizationId: null as string | null,
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: mocks.organizationId }),
}));
vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  useGitLabStatus: () => ({
    refetch: mocks.gitlabRefetch,
    ...(mocks.gitlabStatus ?? { data: { connected: mocks.gitlabConnected } }),
  }),
  useBitbucketReadiness: () => ({
    refetch: mocks.bitbucketRefetch,
    ...(mocks.bitbucketStatus ?? { data: { connected: false } }),
  }),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    githubApps: {
      getUserAuthorization: {
        queryOptions: () => ({ queryKey: ['authorization'], queryFn: mocks.authorization }),
      },
    },
    githubPrReview: {
      pathFilter: () => ({ queryKey: ['github-inbox'] }),
      listInbox: {
        infiniteQueryOptions: (_input: unknown, options: object) => ({
          queryKey: ['github-inbox'],
          queryFn: mocks.githubPage,
          initialPageParam: undefined,
          ...options,
        }),
      },
    },
    providerReview: {
      listInbox: {
        infiniteQueryOptions: (input: { platform: string }, options: object) => ({
          queryKey: ['provider-inbox', input],
          queryFn: mocks.providerPage,
          initialPageParam: undefined,
          ...options,
        }),
      },
    },
  }),
}));

const githubItem = {
  owner: 'org',
  repo: 'repo',
  number: 1,
  title: 'GitHub PR',
  isDraft: false,
  updatedAt: '',
};
const gitlabItem = {
  ref: { platform: 'gitlab', projectPath: 'group/repo', mrIid: 1 },
  title: 'GitLab MR',
  draft: false,
  updatedAt: '',
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  mocks.organizationId = null;
  mocks.gitlabConnected = true;
  mocks.gitlabStatus = null;
  mocks.bitbucketStatus = null;
  mocks.authorization.mockResolvedValue({ connected: false });
  mocks.githubPage.mockResolvedValue({ items: [githubItem], nextCursor: null });
  mocks.providerPage.mockResolvedValue({ items: [gitlabItem], nextCursor: null });
});

async function mountInbox(enabled = true, queryClient?: QueryClient) {
  let inbox: ReturnType<typeof useProviderInbox> | undefined = undefined;
  let bump: (() => void) | undefined = undefined;
  function Harness() {
    const [, setTick] = useState(0);
    bump = () => {
      setTick(tick => tick + 1);
    };
    inbox = useProviderInbox(enabled);
    return null;
  }
  const mounted = await renderWithProviders(
    createElement(Harness),
    queryClient ? { queryClient } : {}
  );
  onTestFinished(mounted.unmount);
  return {
    ...mounted,
    inbox: () => {
      if (!inbox) {
        throw new Error('Inbox did not mount');
      }
      return inbox;
    },
    // Harness-local state bump: re-renders the hook with unchanged query data.
    bump: () => {
      if (!bump) {
        throw new Error('Inbox did not mount');
      }
      bump();
    },
  };
}

function hosts(mounted: Awaited<ReturnType<typeof renderWithProviders>>, type: string) {
  return mounted.renderer.root.findAll(node => node.type === type);
}

describe('GitHub inbox authorization', () => {
  it('starts the first page in parallel while authorization is pending', async () => {
    mocks.gitlabConnected = false;
    mocks.authorization.mockReturnValue(Promise.withResolvers().promise);
    const mounted = await mountInbox();
    expect(mounted.inbox().isPending).toBe(true);
    await waitFor(() => mocks.githubPage.mock.calls.length === 1);
    // The speculative page result stays hidden until authorization confirms.
    expect(mounted.inbox().items).toEqual([]);
    expect(mounted.inbox().firstPageErrorState).toBeNull();
    expect(mounted.inbox().laterPageError).toBe(false);
  });

  it.each([true, false])(
    'retries a failed authorization check, GitLab connected=%s',
    async gitlabConnected => {
      mocks.gitlabConnected = gitlabConnected;
      mocks.authorization.mockRejectedValue(new Error('Status unavailable'));
      const mounted = await mountInbox();
      await waitFor(
        () => mounted.inbox().laterPageError || mounted.inbox().firstPageErrorState !== null
      );
      expect(mounted.inbox().isPending).toBe(false);
      mocks.authorization.mockResolvedValue({ connected: true });
      act(() => {
        if (gitlabConnected) {
          mounted.inbox().retryFailedPages();
        } else {
          mounted.inbox().refetch();
        }
      });
      await waitFor(() => mounted.inbox().items.some(row => row.title === 'GitHub PR'));
    }
  );

  it.each([undefined, { connected: false }, { connected: false, revoked: true }])(
    'does not expose or retry GitHub without user authorization (%j)',
    async authorization => {
      if (authorization === undefined) {
        mocks.authorization.mockReturnValue(Promise.withResolvers().promise);
      } else {
        mocks.authorization.mockResolvedValue(authorization);
      }
      const mounted = await mountInbox();
      await waitFor(() => mounted.inbox().items.length > 0);
      expect(mounted.inbox().items.map(row => row.title)).toEqual(['GitLab MR']);
      // A pending cold open may have started the speculative first page, but
      // once status settles (or while still pending) actions must not retry it.
      expect(mocks.githubPage.mock.calls.length).toBeLessThanOrEqual(1);
      mocks.githubPage.mockClear();
      act(() => {
        mounted.inbox().refetch();
        mounted.inbox().fetchNextPage();
        mounted.inbox().retryFailedPages();
      });
      expect(mocks.githubPage).not.toHaveBeenCalled();
      expect(mounted.inbox().laterPageError).toBe(false);
      expect(mounted.inbox().firstPageErrorState).toBeNull();
    }
  );

  it('loads GitHub after authorization resolves, including in organization context', async () => {
    mocks.organizationId = 'org-1';
    const authorization = Promise.withResolvers<{ connected: boolean }>();
    mocks.authorization.mockReturnValue(authorization.promise);
    const mounted = await mountInbox();
    await waitFor(
      () => mocks.githubPage.mock.calls.length === 1 && mounted.inbox().items.length === 1
    );
    expect(mounted.inbox().items.map(row => row.title)).toEqual(['GitLab MR']);
    act(() => {
      authorization.resolve({ connected: true });
    });
    await waitFor(() => mounted.inbox().items.length === 2);
    expect(mocks.githubPage).toHaveBeenCalledTimes(1);
  });

  it('ignores cached GitHub pages after disconnect, including their pagination cursor', async () => {
    mocks.authorization.mockResolvedValue({ connected: true });
    mocks.githubPage.mockResolvedValue({ items: [githubItem], nextCursor: 'page-2' });
    const mounted = await mountInbox();
    await waitFor(() => mounted.inbox().items.length === 2);
    act(() => {
      mounted.queryClient.setQueryData(['authorization'], { connected: false });
    });
    await waitFor(() => mounted.inbox().items.length === 1);
    expect(mounted.inbox().items.map(row => row.title)).toEqual(['GitLab MR']);
    mocks.githubPage.mockClear();
    act(() => {
      mounted.inbox().refetch();
      mounted.inbox().fetchNextPage();
      mounted.inbox().retryFailedPages();
    });
    expect(mocks.githubPage).not.toHaveBeenCalled();
    expect(mounted.inbox().hasNextPage).toBe(false);
  });

  it('keeps connected GitHub rows when a status refetch fails over cache', async () => {
    mocks.authorization.mockResolvedValue({ connected: true });
    const mounted = await mountInbox();
    await waitFor(() => mounted.inbox().items.length === 2);
    mocks.authorization.mockRejectedValue(new Error('Status unavailable'));
    await act(async () => {
      await mounted.queryClient.refetchQueries({ queryKey: ['authorization'] });
    });
    expect(mounted.queryClient.getQueryState(['authorization'])?.status).toBe('error');
    await waitFor(() => mounted.inbox().items.some(row => row.title === 'GitHub PR'));
    expect(mounted.inbox().items).toHaveLength(2);
    expect(mounted.inbox().firstPageErrorState).toBeNull();
    expect(mounted.inbox().laterPageError).toBe(false);
  });

  it('keeps connected GitHub failures retryable without reloading healthy GitLab pages', async () => {
    mocks.authorization.mockResolvedValue({ connected: true });
    mocks.githubPage.mockRejectedValue(new Error('GitHub unavailable'));
    const mounted = await mountInbox();
    await waitFor(() => mounted.inbox().laterPageError);
    expect(mounted.inbox().items.map(row => row.title)).toEqual(['GitLab MR']);
    mocks.githubPage.mockResolvedValue({ items: [githubItem], nextCursor: null });
    mocks.providerPage.mockClear();
    act(() => {
      mounted.inbox().retryFailedPages();
    });
    await waitFor(() => mounted.inbox().items.length === 2);
    expect(mocks.providerPage).not.toHaveBeenCalled();
  });

  it('stays empty without an inbox error when no provider is connected', async () => {
    mocks.gitlabConnected = false;
    const mounted = await mountInbox();
    await waitFor(() => !mounted.inbox().isPending);
    expect(mounted.inbox().items).toEqual([]);
    expect(mounted.inbox().isPending).toBe(false);
    expect(mounted.inbox().firstPageErrorState).toBeNull();
    mocks.githubPage.mockClear();
    act(() => {
      mounted.inbox().refetch();
      mounted.inbox().fetchNextPage();
      mounted.inbox().retryFailedPages();
    });
    expect(mocks.githubPage).not.toHaveBeenCalled();
  });

  it('does not load or manually refetch a disabled inbox', async () => {
    mocks.authorization.mockResolvedValue({ connected: true });
    const mounted = await mountInbox(false);
    act(() => {
      mounted.inbox().refetch();
    });
    expect(mocks.githubPage).not.toHaveBeenCalled();
    expect(mocks.providerPage).not.toHaveBeenCalled();
  });
});

describe('pending connection status', () => {
  it('keeps cached GitLab rows when a status refetch error sits over cached data', async () => {
    mocks.authorization.mockResolvedValue({ connected: false });
    mocks.gitlabStatus = {
      data: { connected: true },
      isError: true,
      error: new Error('Status unavailable'),
    };
    const mounted = await mountInbox();
    await waitFor(() => mounted.inbox().items.length === 1);
    expect(mounted.inbox().items.map(row => row.title)).toEqual(['GitLab MR']);
    expect(mounted.inbox().firstPageErrorState).toBeNull();
    expect(mounted.inbox().laterPageError).toBe(false);
  });

  it('marks speculative first-page reads non-retryable', async () => {
    mocks.authorization.mockReturnValue(Promise.withResolvers().promise);
    mocks.gitlabStatus = { data: undefined, isPending: true, isFetching: true };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: true, gcTime: Infinity, staleTime: Infinity } },
    });
    const mounted = await mountInbox(true, queryClient);
    await waitFor(
      () => mocks.githubPage.mock.calls.length === 1 && mocks.providerPage.mock.calls.length === 1
    );
    const isGitLab = (query: { queryKey: readonly unknown[] }) =>
      (query.queryKey[1] as { platform?: string } | undefined)?.platform === 'gitlab';
    const cache = mounted.queryClient.getQueryCache();
    const githubQuery = cache.find({ queryKey: ['github-inbox'] });
    const gitlabQuery = cache
      .findAll({ queryKey: ['provider-inbox'] })
      .find(query => isGitLab(query));
    expect(githubQuery?.options.retry).toBe(false);
    expect(gitlabQuery?.options.retry).toBe(false);
  });

  it('reports fetching while a speculative first page is in flight', async () => {
    mocks.authorization.mockResolvedValue({ connected: false });
    mocks.gitlabStatus = { data: undefined, isPending: true, isFetching: false };
    const page = Promise.withResolvers<{ items: unknown[]; nextCursor: null }>();
    mocks.providerPage.mockReturnValue(page.promise);
    const mounted = await mountInbox();
    await waitFor(() => mocks.providerPage.mock.calls.length === 1);
    expect(mounted.inbox().isPending).toBe(true);
    expect(mounted.inbox().isFetching).toBe(true);
    page.resolve({ items: [], nextCursor: null });
    await waitFor(() => !mounted.inbox().isFetching);
  });

  it('reports fetching while a pending status read is in flight', async () => {
    mocks.authorization.mockResolvedValue({ connected: false });
    mocks.gitlabStatus = { data: undefined, isPending: true, isFetching: true };
    const mounted = await mountInbox();
    await waitFor(
      () =>
        mounted.queryClient.getQueryState(['provider-inbox', { platform: 'gitlab' }])
          ?.fetchStatus === 'idle'
    );
    expect(mounted.inbox().isPending).toBe(true);
    expect(mounted.inbox().isFetching).toBe(true);
  });

  it('restarts pending connection-status reads from refetch', async () => {
    mocks.authorization.mockResolvedValue({ connected: false });
    mocks.organizationId = 'org-1';
    mocks.gitlabStatus = { data: undefined, isPending: true, isFetching: false };
    mocks.bitbucketStatus = { data: undefined, isPending: true, isFetching: false };
    const mounted = await mountInbox();
    await waitFor(() => mounted.inbox().isPending && !mounted.inbox().isFetching);
    act(() => {
      mounted.inbox().refetch();
    });
    expect(mocks.gitlabRefetch).toHaveBeenCalledTimes(1);
    expect(mocks.bitbucketRefetch).toHaveBeenCalledTimes(1);
  });

  it.each(['gitlab', 'bitbucket'] as const)(
    'reports fetching while retrying a failed %s status check',
    async provider => {
      mocks.organizationId = provider === 'bitbucket' ? 'org-1' : null;
      mocks.gitlabConnected = false;
      const statusError = {
        data: undefined,
        isError: true,
        error: new Error('Status unavailable'),
        isFetching: false,
      };
      if (provider === 'gitlab') {
        mocks.gitlabStatus = statusError;
      } else {
        mocks.bitbucketStatus = statusError;
      }
      const mounted = await mountInbox();
      await waitFor(() => mounted.inbox().firstPageErrorState !== null);
      expect(mounted.inbox().isFetching).toBe(false);
      act(() => {
        mounted.inbox().refetch();
      });
      const refetch =
        provider === 'gitlab'
          ? mocks.gitlabRefetch.mock.calls.length
          : mocks.bitbucketRefetch.mock.calls.length;
      expect(refetch).toBe(1);
      // TanStack Query keeps the failed state while the retry is in flight.
      const retrying = { ...statusError, isFetching: true };
      if (provider === 'gitlab') {
        mocks.gitlabStatus = retrying;
      } else {
        mocks.bitbucketStatus = retrying;
      }
      act(() => {
        mounted.bump();
      });
      expect(mounted.inbox().isFetching).toBe(true);
    }
  );

  it('restarts a failed speculative GitHub first page from refetch while authorization is pending', async () => {
    mocks.gitlabConnected = false;
    const authorization = Promise.withResolvers<{ connected: boolean }>();
    mocks.authorization.mockReturnValue(authorization.promise);
    mocks.githubPage
      .mockRejectedValueOnce(new Error('GitHub unavailable'))
      .mockResolvedValue({ items: [githubItem], nextCursor: null });
    const mounted = await mountInbox();
    await waitFor(() => mounted.queryClient.getQueryState(['github-inbox'])?.status === 'error');
    await act(async () => {
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    });
    expect(mounted.inbox().isPending).toBe(true);
    act(() => {
      mounted.inbox().refetch();
    });
    await waitFor(() => mocks.githubPage.mock.calls.length === 2);
    await waitFor(() => mounted.queryClient.getQueryState(['github-inbox'])?.status === 'success');
    act(() => {
      authorization.resolve({ connected: true });
    });
    await waitFor(() => mounted.inbox().items.some(row => row.title === 'GitHub PR'));
    expect(mounted.inbox().firstPageErrorState).toBeNull();
  });

  it.each(['gitlab', 'bitbucket'] as const)(
    'restarts a failed speculative %s first page from refetch while status is pending',
    async provider => {
      mocks.organizationId = provider === 'bitbucket' ? 'org-1' : null;
      mocks.authorization.mockResolvedValue({ connected: false });
      mocks.gitlabConnected = false;
      if (provider === 'gitlab') {
        mocks.gitlabStatus = { data: undefined, isPending: true, isFetching: false };
      } else {
        mocks.bitbucketStatus = { data: undefined, isPending: true, isFetching: false };
      }
      mocks.providerPage
        .mockRejectedValueOnce(new Error('Provider unavailable'))
        .mockResolvedValue({ items: [gitlabItem], nextCursor: null });
      const queryKey =
        provider === 'gitlab'
          ? ['provider-inbox', { platform: 'gitlab' }]
          : ['provider-inbox', { platform: 'bitbucket', organizationId: 'org-1' }];
      const mounted = await mountInbox();
      await waitFor(() => mounted.queryClient.getQueryState(queryKey)?.status === 'error');
      await act(async () => {
        await new Promise(resolve => {
          setTimeout(resolve, 0);
        });
      });
      expect(mounted.inbox().isPending).toBe(true);
      act(() => {
        mounted.inbox().refetch();
      });
      expect(
        provider === 'gitlab'
          ? mocks.gitlabRefetch.mock.calls.length
          : mocks.bitbucketRefetch.mock.calls.length
      ).toBe(1);
      await waitFor(() => mocks.providerPage.mock.calls.length === 2);
      await waitFor(() => mounted.queryClient.getQueryState(queryKey)?.status === 'success');
    }
  );

  it('restarts a paused GitHub authorization read from refetch', async () => {
    const previousOnline = onlineManager.isOnline();
    onlineManager.setOnline(false);
    try {
      mocks.gitlabConnected = false;
      mocks.authorization.mockResolvedValue({ connected: true });
      const mounted = await mountInbox();
      await waitFor(() => mounted.inbox().isPending && !mounted.inbox().isFetching);
      const authorization = mounted.queryClient
        .getQueryCache()
        .find({ queryKey: ['authorization'] });
      if (!authorization) {
        throw new Error('authorization query did not mount');
      }
      const fetchSpy = vi.spyOn(authorization, 'fetch');
      act(() => {
        mounted.inbox().refetch();
      });
      expect(fetchSpy).toHaveBeenCalled();
    } finally {
      await act(async () => {
        onlineManager.setOnline(previousOnline);
        await new Promise(resolve => {
          setTimeout(resolve, 0);
        });
      });
    }
  });
});

describe('revoked GitHub inbox recovery', () => {
  it('keeps a failed empty GitLab refresh retryable alongside GitHub reconnection', async () => {
    mocks.authorization.mockResolvedValue({ connected: false, revoked: true });
    mocks.providerPage.mockResolvedValue({ items: [], nextCursor: null });
    const mounted = await renderWithProviders(
      createElement(PrReviewInboxList, { header: null, recents: null })
    );
    onTestFinished(mounted.unmount);
    const buttons = () => hosts(mounted, 'Button');
    await waitFor(() => buttons().length === 1);
    mocks.githubPage.mockClear();
    mocks.providerPage.mockRejectedValue(new Error('GitLab unavailable'));
    await act(async () => {
      await mounted.queryClient.refetchQueries({ queryKey: ['provider-inbox'] });
    });
    await waitFor(() => buttons().length === 2);
    const retry = mounted.renderer.root.findByProps({ accessibilityLabel: 'Retry loading more' });
    mocks.providerPage.mockResolvedValue({ items: [gitlabItem], nextCursor: null });
    act(() => {
      (retry.props.onPress as () => void)();
    });
    await waitFor(() => hosts(mounted, 'Row').length === 1);
    expect(buttons()).toHaveLength(1);
    expect(mocks.githubPage).not.toHaveBeenCalled();
  });

  it.each(['disconnected', 'empty', 'rows'] as const)(
    'renders the existing reconnect action and recovers, GitLab=%s',
    async gitlab => {
      mocks.gitlabConnected = gitlab !== 'disconnected';
      const gitlabRowCount = gitlab === 'rows' ? 1 : 0;
      if (gitlab === 'empty') {
        mocks.providerPage.mockResolvedValue({ items: [], nextCursor: null });
      }
      mocks.authorization.mockResolvedValue({ connected: false, revoked: true });
      const mounted = await renderWithProviders(
        createElement(PrReviewInboxList, { header: null, recents: null })
      );
      onTestFinished(mounted.unmount);
      const buttons = () => hosts(mounted, 'Button');
      await waitFor(() => buttons().length > 0);
      expect(buttons()).toHaveLength(1);
      const check = mounted.renderer.root.findByProps({ accessibilityLabel: 'Check connection' });
      expect(hosts(mounted, 'EmptyState')).toHaveLength(0);
      expect(hosts(mounted, 'Row')).toHaveLength(gitlabRowCount);
      mocks.githubPage.mockClear();
      mocks.providerPage.mockClear();
      act(() => {
        (check.props.onPress as () => void)();
      });
      await waitFor(() => mounted.queryClient.isMutating() === 0);
      expect(buttons()).toHaveLength(1);
      expect(mocks.githubPage).not.toHaveBeenCalled();
      mocks.authorization.mockResolvedValue({ connected: true, revoked: false });
      act(() => {
        (check.props.onPress as () => void)();
      });
      await waitFor(() => buttons().length === 0);
      await waitFor(() => hosts(mounted, 'Row').length === gitlabRowCount + 1);
      expect(mocks.githubPage).toHaveBeenCalledTimes(1);
      expect(mocks.providerPage).not.toHaveBeenCalled();
    }
  );
});

it('reuses the merged items array across a re-render with unchanged query data', async () => {
  mocks.authorization.mockResolvedValue({ connected: true });
  const mounted = await mountInbox();
  await waitFor(() => mounted.inbox().items.length === 2);
  // Before the fix the merge ran in the render body, so each render produced a
  // fresh array and re-parsed every row. The memo must reuse both.
  const itemsBefore = mounted.inbox().items;
  const parsesBefore = parseTimestampSpy.mock.calls.length;
  act(() => {
    mounted.bump();
  });
  expect(mounted.inbox().items).toBe(itemsBefore);
  expect(parseTimestampSpy.mock.calls.length).toBe(parsesBefore);
});

it('reuses merged items across fetch-state changes without re-sorting or parsing', async () => {
  mocks.authorization.mockResolvedValue({ connected: true });
  const nextPage = Promise.withResolvers<{ items: unknown[]; nextCursor: null }>();
  let page = 0;
  mocks.providerPage.mockImplementation(() => {
    page += 1;
    if (page === 1) {
      return Promise.resolve({ items: [gitlabItem], nextCursor: 'page-2' });
    }
    return nextPage.promise;
  });
  const mounted = await mountInbox();
  await waitFor(() => mounted.inbox().items.length === 2);
  const itemsBefore = mounted.inbox().items;
  const parsesBefore = parseTimestampSpy.mock.calls.length;
  act(() => {
    mounted.inbox().fetchNextPage();
  });
  await waitFor(() => mounted.inbox().isFetchingNextPage);
  expect(mounted.inbox().items).toBe(itemsBefore);
  expect(parseTimestampSpy.mock.calls.length).toBe(parsesBefore);
  nextPage.resolve({ items: [gitlabItem], nextCursor: null });
  await waitFor(() => !mounted.inbox().isFetchingNextPage);
});

type ProviderPageContext = {
  pageParam: unknown;
  queryKey: readonly unknown[];
};

function providerPagePlatform(context: ProviderPageContext): string | undefined {
  return (context.queryKey[1] as { platform?: string } | undefined)?.platform;
}

function providerPageCall(index = 0): ProviderPageContext {
  const call = mocks.providerPage.mock.calls[index];
  if (call === undefined) {
    throw new Error('providerPage was not called');
  }
  return call[0] as ProviderPageContext;
}

function gitlabItemFor(mrIid: number, title: string) {
  return {
    ...gitlabItem,
    ref: { platform: 'gitlab', projectPath: 'group/repo', mrIid },
    title,
    updatedAt: new Date(Date.UTC(2026, 0, mrIid)).toISOString(),
  };
}

describe('failed refresh retry reconciliation', () => {
  it('retries only page one for a failed refresh over retained pages and replaces them', async () => {
    mocks.authorization.mockResolvedValue({ connected: false });
    const first = gitlabItemFor(1, 'GitLab MR 1');
    const second = gitlabItemFor(2, 'GitLab MR 2');
    mocks.providerPage.mockImplementation((context: ProviderPageContext) => {
      if (context.pageParam === undefined) {
        return Promise.resolve({ items: [first], nextCursor: 'page-2' });
      }
      if (context.pageParam === 'page-2') {
        return Promise.resolve({ items: [second], nextCursor: null });
      }
      return Promise.reject(new Error('unexpected page'));
    });
    const mounted = await mountInbox();
    await waitFor(() => mounted.inbox().items.length === 1);
    act(() => {
      mounted.inbox().fetchNextPage();
    });
    await waitFor(() => mounted.inbox().items.length === 2);
    const queryKey = ['provider-inbox', { platform: 'gitlab' }];

    mocks.providerPage.mockRejectedValue(new Error('refresh failed'));
    await act(async () => {
      await mounted.queryClient.refetchQueries({ queryKey });
    });
    await waitFor(() => mounted.inbox().laterPageError);
    expect(mounted.inbox().items.map(row => row.title)).toEqual(['GitLab MR 2', 'GitLab MR 1']);

    const retry = Promise.withResolvers<{ items: unknown[]; nextCursor: null }>();
    mocks.providerPage.mockClear();
    mocks.providerPage.mockReturnValue(retry.promise);
    act(() => {
      mounted.inbox().retryFailedPages();
    });
    await waitFor(() => mocks.providerPage.mock.calls.length === 1);
    expect(providerPagePlatform(providerPageCall())).toBe('gitlab');
    expect(providerPageCall().pageParam).toBeUndefined();
    // Retained rows stay visible while the page-one retry is in flight.
    expect(mounted.inbox().items.map(row => row.title)).toEqual(['GitLab MR 2', 'GitLab MR 1']);

    retry.reject(new Error('retry failed'));
    await waitFor(
      () =>
        mounted.queryClient.getQueryState(queryKey)?.error?.message === 'retry failed' &&
        mounted.queryClient.getQueryState(queryKey)?.fetchStatus === 'idle'
    );
    // A failed retry keeps the cached pages instead of blanking the list.
    expect(mounted.inbox().items.map(row => row.title)).toEqual(['GitLab MR 2', 'GitLab MR 1']);
    expect(mocks.providerPage).toHaveBeenCalledTimes(1);

    const fresh = gitlabItemFor(3, 'GitLab MR fresh');
    const settled = Promise.withResolvers<{ items: unknown[]; nextCursor: null }>();
    mocks.providerPage.mockClear();
    mocks.providerPage.mockReturnValue(settled.promise);
    act(() => {
      mounted.inbox().retryFailedPages();
    });
    await waitFor(() => mocks.providerPage.mock.calls.length === 1);
    expect(providerPageCall().pageParam).toBeUndefined();
    settled.resolve({ items: [fresh], nextCursor: null });
    await waitFor(
      () =>
        mounted.inbox().items.length === 1 && mounted.inbox().items[0]?.title === 'GitLab MR fresh'
    );
    expect(mocks.providerPage).toHaveBeenCalledTimes(1);
    expect(mounted.inbox().laterPageError).toBe(false);
  });

  it.each(['gitlab', 'bitbucket'] as const)(
    'retries only the failed %s provider page one without touching healthy or sibling queries',
    async failing => {
      mocks.organizationId = 'org-1';
      mocks.authorization.mockResolvedValue({ connected: false });
      mocks.gitlabConnected = true;
      mocks.bitbucketStatus = { data: { connected: true } };
      const gitlabFirst = gitlabItemFor(1, 'GitLab MR 1');
      const gitlabSecond = gitlabItemFor(2, 'GitLab MR 2');
      const bitbucketFirst = gitlabItemFor(3, 'Bitbucket MR 1');
      const bitbucketSecond = gitlabItemFor(4, 'Bitbucket MR 2');
      const pageFor = (platform: string, pageParam: unknown) => {
        if (platform === 'gitlab') {
          return pageParam === undefined
            ? { items: [gitlabFirst], nextCursor: 'gitlab-page-2' }
            : { items: [gitlabSecond], nextCursor: null };
        }
        return pageParam === undefined
          ? { items: [bitbucketFirst], nextCursor: 'bitbucket-page-2' }
          : { items: [bitbucketSecond], nextCursor: null };
      };
      mocks.providerPage.mockImplementation((context: ProviderPageContext) =>
        Promise.resolve(pageFor(providerPagePlatform(context) ?? '', context.pageParam))
      );
      const mounted = await mountInbox();
      await waitFor(() => mounted.inbox().items.length === 2);
      act(() => {
        mounted.inbox().fetchNextPage();
      });
      await waitFor(() => mounted.inbox().items.length === 4);

      const failingPlatformKey =
        failing === 'gitlab'
          ? ['provider-inbox', { platform: 'gitlab', organizationId: 'org-1' }]
          : ['provider-inbox', { platform: 'bitbucket', organizationId: 'org-1' }];
      const siblingKey =
        failing === 'gitlab'
          ? ['provider-inbox', { platform: 'gitlab' }]
          : ['provider-inbox', { platform: 'bitbucket', organizationId: 'other-org' }];
      const siblingData = {
        pages: [{ items: [gitlabFirst], nextCursor: null }],
        pageParams: [undefined],
      };
      mounted.queryClient.setQueryData(siblingKey, siblingData);

      mocks.providerPage.mockImplementation((context: ProviderPageContext) => {
        if (providerPagePlatform(context) === failing) {
          return Promise.reject(new Error('refresh failed'));
        }
        return Promise.resolve(pageFor(providerPagePlatform(context) ?? '', context.pageParam));
      });
      await act(async () => {
        await mounted.queryClient.refetchQueries({ queryKey: failingPlatformKey });
      });
      await waitFor(() => mounted.inbox().laterPageError);
      expect(mounted.inbox().items).toHaveLength(4);

      const fresh = gitlabItemFor(9, `${failing} fresh`);
      mocks.providerPage.mockClear();
      mocks.providerPage.mockImplementation((context: ProviderPageContext) => {
        if (providerPagePlatform(context) === failing) {
          return Promise.resolve({ items: [fresh], nextCursor: null });
        }
        return Promise.reject(new Error('unexpected provider'));
      });
      act(() => {
        mounted.inbox().retryFailedPages();
      });
      await waitFor(() => mounted.inbox().items.some(row => row.title === `${failing} fresh`));
      expect(mocks.providerPage).toHaveBeenCalledTimes(1);
      const context = providerPageCall();
      expect(providerPagePlatform(context)).toBe(failing);
      expect(context.queryKey).toEqual(failingPlatformKey);
      expect(context.pageParam).toBeUndefined();
      expect(mounted.inbox().items).toHaveLength(3);
      expect(mounted.queryClient.getQueryData(siblingKey)).toEqual(siblingData);
    }
  );

  it('advances the cursor with fetchNextPage when a later page fails', async () => {
    mocks.authorization.mockResolvedValue({ connected: false });
    const first = gitlabItemFor(1, 'GitLab MR 1');
    const second = gitlabItemFor(2, 'GitLab MR 2');
    mocks.providerPage
      .mockResolvedValueOnce({ items: [first], nextCursor: 'page-2' })
      .mockRejectedValueOnce(new Error('page 2 failed'));
    const mounted = await mountInbox();
    await waitFor(() => mounted.inbox().items.length === 1);
    act(() => {
      mounted.inbox().fetchNextPage();
    });
    await waitFor(() => mounted.inbox().laterPageError);
    expect(mounted.inbox().items.map(row => row.title)).toEqual(['GitLab MR 1']);

    mocks.providerPage.mockClear();
    mocks.providerPage.mockResolvedValueOnce({ items: [second], nextCursor: null });
    act(() => {
      mounted.inbox().retryFailedPages();
    });
    await waitFor(() => mounted.inbox().items.length === 2);
    expect(mocks.providerPage).toHaveBeenCalledTimes(1);
    expect(providerPageCall().pageParam).toBe('page-2');
  });
});
