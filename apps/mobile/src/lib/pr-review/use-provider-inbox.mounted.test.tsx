import { parseTimestampSpy } from './use-provider-inbox.test-helpers';
import { act, createElement, useState } from 'react';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { PrReviewInboxList } from '@/components/pr-review/pr-review-inbox-list';
import { createTestQueryClient, renderWithProviders, waitFor } from '@/test/render-with-providers';
import { useProviderInbox } from './use-provider-inbox';

const mocks = vi.hoisted(() => ({
  authorization: vi.fn(),
  githubPage: vi.fn(),
  providerPage: vi.fn(),
  gitlabConnected: true,
  gitlabPending: false,
  gitlabRefetch: vi.fn(),
  bitbucketConnected: false,
  bitbucketPending: false,
  bitbucketRefetch: vi.fn(),
  organizationId: null as string | null,
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: mocks.organizationId }),
}));
vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  useGitLabStatus: () => ({
    data: mocks.gitlabPending ? undefined : { connected: mocks.gitlabConnected },
    isPending: mocks.gitlabPending,
    isError: false,
    isFetching: mocks.gitlabPending,
    refetch: mocks.gitlabRefetch,
  }),
  useBitbucketReadiness: () => ({
    data: mocks.bitbucketPending ? undefined : { connected: mocks.bitbucketConnected },
    isPending: mocks.bitbucketPending,
    isError: false,
    isFetching: mocks.bitbucketPending,
    refetch: mocks.bitbucketRefetch,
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
          queryFn: () => mocks.providerPage(input),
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
const bitbucketItem = {
  ref: { platform: 'bitbucket', workspace: 'acme', repoSlug: 'repo', prId: 1 },
  title: 'Bitbucket PR',
  draft: false,
  updatedAt: '',
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  mocks.organizationId = null;
  mocks.gitlabConnected = true;
  mocks.gitlabPending = false;
  mocks.bitbucketConnected = false;
  mocks.bitbucketPending = false;
  mocks.authorization.mockResolvedValue({ connected: false });
  mocks.githubPage.mockResolvedValue({ items: [githubItem], nextCursor: null });
  mocks.providerPage.mockResolvedValue({ items: [gitlabItem], nextCursor: null });
});

async function mountInbox(enabled = true, queryClient?: ReturnType<typeof createTestQueryClient>) {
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
  const mounted = await renderWithProviders(createElement(Harness), { queryClient });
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
  it('starts the GitHub first page while authorization is pending and stays pending', async () => {
    mocks.gitlabConnected = false;
    mocks.authorization.mockReturnValue(Promise.withResolvers().promise);
    const mounted = await mountInbox();
    await waitFor(() => mocks.githubPage.mock.calls.length === 1);
    expect(mounted.inbox().isPending).toBe(true);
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
      expect(mocks.githubPage).toHaveBeenCalledTimes(1);
      mocks.authorization.mockResolvedValue({ connected: true });
      act(() => {
        if (gitlabConnected) {
          mounted.inbox().retryFailedPages();
        } else {
          mounted.inbox().refetch();
        }
      });
      await waitFor(() => mounted.inbox().items.some(row => row.title === 'GitHub PR'));
      expect(mocks.githubPage).toHaveBeenCalledTimes(1);
    }
  );

  it.each([undefined, { connected: false }, { connected: false, revoked: true }])(
    'does not retry or paginate GitHub after authorization settles without access (%j)',
    async authorization => {
      if (authorization === undefined) {
        mocks.authorization.mockReturnValue(Promise.withResolvers().promise);
      } else {
        mocks.authorization.mockResolvedValue(authorization);
      }
      const mounted = await mountInbox();
      await waitFor(() => mounted.inbox().items.length > 0);
      if (authorization !== undefined) {
        await waitFor(
          () => mounted.queryClient.getQueryState(['authorization'])?.status === 'success'
        );
      }
      await waitFor(() => mocks.githubPage.mock.calls.length === 1);
      expect(mounted.inbox().items.map(row => row.title)).toEqual(['GitLab MR']);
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

  it('starts the GitHub first page while authorization is pending, then exposes it on connect', async () => {
    mocks.organizationId = 'org-1';
    const authorization = Promise.withResolvers<{ connected: boolean }>();
    mocks.authorization.mockReturnValue(authorization.promise);
    const mounted = await mountInbox();
    await waitFor(() => mocks.githubPage.mock.calls.length === 1);
    await waitFor(() => mounted.inbox().items.length === 1);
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
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(['authorization'], { connected: false });
    const mounted = await mountInbox(true, queryClient);
    await waitFor(() => !mounted.inbox().isPending);
    expect(mounted.inbox().items).toEqual([]);
    expect(mounted.inbox().isPending).toBe(false);
    expect(mounted.inbox().firstPageErrorState).toBeNull();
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

  it('starts org GitLab and Bitbucket first pages while statuses and authorization are pending', async () => {
    mocks.organizationId = 'org-1';
    mocks.gitlabPending = true;
    mocks.bitbucketPending = true;
    mocks.authorization.mockReturnValue(Promise.withResolvers().promise);
    const mounted = await mountInbox();
    await waitFor(() => mocks.providerPage.mock.calls.length === 2);
    expect(mocks.providerPage.mock.calls.map(call => call[0])).toEqual(
      expect.arrayContaining([
        { platform: 'gitlab', organizationId: 'org-1' },
        { platform: 'bitbucket', organizationId: 'org-1' },
      ])
    );
    await waitFor(() => mocks.githubPage.mock.calls.length === 1);
    expect(mounted.inbox().isPending).toBe(true);
  });

  it('keeps a failed speculative GitHub first page pending while authorization is pending', async () => {
    mocks.gitlabConnected = false;
    mocks.authorization.mockReturnValue(Promise.withResolvers().promise);
    mocks.githubPage.mockRejectedValue(new Error('GitHub unavailable'));
    const mounted = await mountInbox();
    await waitFor(() => mounted.queryClient.getQueryState(['github-inbox'])?.status === 'error');
    expect(mounted.inbox().isPending).toBe(true);
    expect(mounted.inbox().firstPageErrorState).toBeNull();
    expect(mounted.inbox().laterPageError).toBe(false);
  });

  it.each(['github', 'gitlab', 'bitbucket'] as const)(
    'suppresses a speculative %s error while its connection status is pending with cached pages',
    async provider => {
      const queryClient = createTestQueryClient();
      const cachedPage: {
        pages: { items: unknown[]; nextCursor: string | null }[];
        pageParams: (string | undefined)[];
      } = { pages: [{ items: [], nextCursor: null }], pageParams: [undefined] };
      const queryKey = (
        {
          github: ['github-inbox'],
          gitlab: ['provider-inbox', { platform: 'gitlab' }],
          bitbucket: ['provider-inbox', { platform: 'bitbucket', organizationId: 'org-1' }],
        } as const
      )[provider];
      if (provider === 'github') {
        mocks.gitlabConnected = false;
        mocks.authorization.mockReturnValue(Promise.withResolvers().promise);
        cachedPage.pages[0]?.items.push(githubItem);
      } else if (provider === 'gitlab') {
        mocks.gitlabPending = true;
        queryClient.setQueryData(['authorization'], { connected: false });
        cachedPage.pages[0]?.items.push(gitlabItem);
      } else {
        mocks.organizationId = 'org-1';
        mocks.gitlabConnected = false;
        mocks.bitbucketPending = true;
        queryClient.setQueryData(['authorization'], { connected: false });
        cachedPage.pages[0]?.items.push(bitbucketItem);
      }
      queryClient.setQueryData(queryKey, cachedPage);
      const pageMock = provider === 'github' ? mocks.githubPage : mocks.providerPage;
      pageMock.mockRejectedValue(new Error('Unauthorized'));
      const mounted = await mountInbox(true, queryClient);
      await act(async () => {
        await queryClient.refetchQueries({ queryKey, exact: true });
      });
      await waitFor(() => queryClient.getQueryState(queryKey)?.status === 'error');
      expect(mounted.inbox().isPending).toBe(true);
      expect(mounted.inbox().firstPageErrorState).toBeNull();
      expect(mounted.inbox().laterPageError).toBe(false);
      expect(mounted.inbox().items).toEqual([]);
      pageMock.mockClear();
      act(() => {
        mounted.inbox().retryFailedPages();
      });
      expect(pageMock).not.toHaveBeenCalled();
    }
  );

  it('keeps the merged items array and parse count stable while fetching the next page', async () => {
    mocks.authorization.mockResolvedValue({ connected: false });
    const nextPage = Promise.withResolvers<{
      items: (typeof gitlabItem)[];
      nextCursor: string | null;
    }>();
    mocks.providerPage
      .mockResolvedValueOnce({ items: [gitlabItem], nextCursor: 'page-2' })
      .mockReturnValueOnce(nextPage.promise);
    const mounted = await mountInbox();
    await waitFor(() => mounted.inbox().items.length === 1);
    const itemsBefore = mounted.inbox().items;
    const parsesBefore = parseTimestampSpy.mock.calls.length;
    act(() => {
      mounted.inbox().fetchNextPage();
    });
    await waitFor(() => mounted.inbox().isFetchingNextPage);
    expect(mounted.inbox().items).toBe(itemsBefore);
    expect(parseTimestampSpy.mock.calls.length).toBe(parsesBefore);
    nextPage.resolve({ items: [], nextCursor: null });
    await waitFor(() => !mounted.inbox().isFetchingNextPage);
  });
});

describe('revoked GitHub inbox recovery', () => {
  it('keeps a failed empty GitLab refresh retryable alongside GitHub reconnection', async () => {
    mocks.authorization.mockResolvedValue({ connected: false, revoked: true });
    mocks.providerPage.mockResolvedValue({ items: [], nextCursor: null });
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(['authorization'], { connected: false, revoked: true });
    const mounted = await renderWithProviders(
      createElement(PrReviewInboxList, { header: null, recents: null }),
      { queryClient }
    );
    onTestFinished(mounted.unmount);
    const buttons = () => hosts(mounted, 'Button');
    await waitFor(() => buttons().length === 1);
    expect(mocks.githubPage).not.toHaveBeenCalled();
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
      const queryClient = createTestQueryClient();
      queryClient.setQueryData(['authorization'], { connected: false, revoked: true });
      const mounted = await renderWithProviders(
        createElement(PrReviewInboxList, { header: null, recents: null }),
        { queryClient }
      );
      onTestFinished(mounted.unmount);
      const buttons = () => hosts(mounted, 'Button');
      await waitFor(() => buttons().length > 0);
      expect(buttons()).toHaveLength(1);
      const check = mounted.renderer.root.findByProps({ accessibilityLabel: 'Check connection' });
      expect(hosts(mounted, 'EmptyState')).toHaveLength(0);
      expect(hosts(mounted, 'Row')).toHaveLength(gitlabRowCount);
      expect(mocks.githubPage).not.toHaveBeenCalled();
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
  // eslint-disable-next-line no-console -- the PR proof quotes this measured parse count
  console.log(
    `[inbox] parses load=${parsesBefore} rerender=${parseTimestampSpy.mock.calls.length}`
  );
  expect(mounted.inbox().items).toBe(itemsBefore);
  expect(parseTimestampSpy.mock.calls.length).toBe(parsesBefore);
});
