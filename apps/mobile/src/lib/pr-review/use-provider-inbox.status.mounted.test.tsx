import './use-provider-inbox.test-helpers';
import { act, createElement, useState } from 'react';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { renderWithProviders, waitFor } from '@/test/render-with-providers';
import { useProviderInbox } from './use-provider-inbox';

const mocks = vi.hoisted(() => ({
  authorization: vi.fn(),
  githubPage: vi.fn(),
  providerPage: vi.fn(),
  gitlabConnected: true,
  gitlabPending: false,
  gitlabError: false,
  gitlabFetching: true,
  gitlabRefetch: vi.fn(),
  bitbucketConnected: false,
  bitbucketPending: false,
  bitbucketError: false,
  bitbucketFetching: true,
  bitbucketRefetch: vi.fn(),
  organizationId: null as string | null,
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: mocks.organizationId }),
}));
vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  useGitLabStatus: () => ({
    data:
      mocks.gitlabPending || mocks.gitlabError ? undefined : { connected: mocks.gitlabConnected },
    isPending: mocks.gitlabPending,
    isError: mocks.gitlabError,
    isFetching: mocks.gitlabPending && mocks.gitlabFetching,
    refetch: mocks.gitlabRefetch,
  }),
  useBitbucketReadiness: () => ({
    data:
      mocks.bitbucketPending || mocks.bitbucketError
        ? undefined
        : { connected: mocks.bitbucketConnected },
    isPending: mocks.bitbucketPending,
    isError: mocks.bitbucketError,
    isFetching: mocks.bitbucketPending && mocks.bitbucketFetching,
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

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  mocks.organizationId = null;
  mocks.gitlabConnected = true;
  mocks.gitlabPending = false;
  mocks.gitlabError = false;
  mocks.gitlabFetching = true;
  mocks.bitbucketConnected = false;
  mocks.bitbucketPending = false;
  mocks.bitbucketError = false;
  mocks.bitbucketFetching = true;
  mocks.authorization.mockResolvedValue({ connected: false });
  mocks.githubPage.mockResolvedValue({ items: [githubItem], nextCursor: null });
  mocks.providerPage.mockResolvedValue({ items: [], nextCursor: null });
});

async function mountInbox() {
  let inbox: ReturnType<typeof useProviderInbox> | undefined = undefined;
  let bump: (() => void) | undefined = undefined;
  function Harness() {
    const [, setTick] = useState(0);
    bump = () => {
      setTick(tick => tick + 1);
    };
    inbox = useProviderInbox(true);
    return null;
  }
  const mounted = await renderWithProviders(createElement(Harness));
  onTestFinished(mounted.unmount);
  return {
    ...mounted,
    inbox: () => {
      if (!inbox) {
        throw new Error('Inbox did not mount');
      }
      return inbox;
    },
    bump: () => {
      if (!bump) {
        throw new Error('Inbox did not mount');
      }
      bump();
    },
  };
}

describe('provider status gating', () => {
  it('re-enables a failed speculative GitHub read after authorization recovers in one retry', async () => {
    mocks.gitlabConnected = false;
    mocks.authorization.mockRejectedValue(new Error('Status unavailable'));
    mocks.githubPage.mockRejectedValue(new Error('GitHub unavailable'));
    const mounted = await mountInbox();
    await waitFor(() => mounted.queryClient.getQueryState(['authorization'])?.status === 'error');
    await waitFor(() => mounted.queryClient.getQueryState(['github-inbox'])?.status === 'error');
    await waitFor(() => mounted.inbox().firstPageErrorState !== null);
    expect(mocks.githubPage).toHaveBeenCalledTimes(1);
    mocks.authorization.mockResolvedValue({ connected: true });
    mocks.githubPage.mockResolvedValue({ items: [githubItem], nextCursor: null });
    act(() => {
      mounted.inbox().retryFailedPages();
    });
    await waitFor(() => mounted.inbox().items.some(row => row.title === 'GitHub PR'));
    expect(mocks.githubPage).toHaveBeenCalledTimes(2);
  });

  it.each(['gitlab', 'bitbucket'] as const)(
    'keeps a pending %s status loading, then retries the status instead of the inbox',
    async provider => {
      mocks.organizationId = provider === 'bitbucket' ? 'org-1' : null;
      mocks.gitlabConnected = provider === 'gitlab';
      mocks.gitlabPending = provider === 'gitlab';
      mocks.bitbucketPending = provider === 'bitbucket';
      const mounted = await mountInbox();
      const queryKey =
        provider === 'gitlab'
          ? ['provider-inbox', { platform: 'gitlab' }]
          : ['provider-inbox', { platform: 'bitbucket', organizationId: 'org-1' }];
      await waitFor(
        () => mounted.queryClient.getQueryState(['authorization'])?.status === 'success'
      );
      await waitFor(() => mounted.queryClient.getQueryState(queryKey)?.status === 'success');
      expect(mounted.inbox().isPending).toBe(true);
      expect(mounted.inbox().isFetching).toBe(true);
      if (provider === 'gitlab') {
        mocks.gitlabFetching = false;
      } else {
        mocks.bitbucketFetching = false;
      }
      act(() => {
        mounted.bump();
      });
      expect(mounted.inbox().isFetching).toBe(false);
      mocks.providerPage.mockClear();
      act(() => {
        mounted.inbox().refetch();
      });
      const statusRefetch = provider === 'gitlab' ? mocks.gitlabRefetch : mocks.bitbucketRefetch;
      expect(statusRefetch).toHaveBeenCalledTimes(1);
      expect(mocks.providerPage).not.toHaveBeenCalled();
    }
  );

  it.each(['gitlab', 'bitbucket'] as const)(
    'does not start a speculative %s read after its connection status fails',
    async provider => {
      mocks.gitlabConnected = false;
      if (provider === 'gitlab') {
        mocks.gitlabError = true;
      } else {
        mocks.organizationId = 'org-1';
        mocks.bitbucketError = true;
      }
      const mounted = await mountInbox();
      await waitFor(() => !mounted.inbox().isPending);
      expect(mocks.providerPage).not.toHaveBeenCalled();
    }
  );
});
