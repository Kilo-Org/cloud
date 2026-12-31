// Wiring tests for the provider-connection check behind the PR-review
// connect gate. Each platform arm must query its own status procedure with
// the organization the caller already selected, a Bitbucket personal scope has
// nothing to check, and a connected answer reconciles page one of only the
// checked provider's cached review queries.
/* eslint-disable max-lines -- connection wiring and provider-scoped reconciliation cases share one hook harness. */
import { InfiniteQueryObserver, QueryClient, QueryObserver } from '@tanstack/react-query';
import type * as TanStackQuery from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/* eslint-disable import/first -- the module under test resolves the mocks below */
import {
  type CheckProviderConnectionInput,
  useCheckProviderConnection,
} from './use-check-provider-connection';
/* eslint-enable import/first */

type MutationOptions = {
  mutationFn?: (input: CheckProviderConnectionInput) => Promise<unknown>;
  onError?: (error: Error) => void;
};

let captured: MutationOptions | null = null;
let activeClient = new QueryClient();
const toastError = vi.fn();

const status = vi.hoisted(() => ({
  orgGitlab: vi.fn<() => Promise<unknown>>(),
  orgBitbucket: vi.fn<() => Promise<unknown>>(),
  personalGitlab: vi.fn<() => Promise<unknown>>(),
}));

function statusQueryOptions(kind: string, input: unknown, queryFn: () => Promise<unknown>) {
  return {
    queryKey: input === undefined ? [kind] : [kind, input],
    queryFn,
  };
}

vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<typeof TanStackQuery>();
  return {
    ...actual,
    useMutation: (options: MutationOptions) => {
      captured = options;
      return { mutate: vi.fn(), mutateAsync: vi.fn() };
    },
    useQueryClient: () => activeClient,
  };
});

vi.mock('sonner-native', () => ({
  toast: { error: (message: string) => toastError(message) },
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      reviewAgent: {
        getGitLabStatus: {
          queryOptions: ({ organizationId }: { organizationId: string }) =>
            statusQueryOptions('org-gitlab', organizationId, status.orgGitlab),
        },
        getBitbucketReadiness: {
          queryOptions: ({ organizationId }: { organizationId: string }) =>
            statusQueryOptions('bitbucket-readiness', organizationId, status.orgBitbucket),
        },
      },
    },
    personalReviewAgent: {
      getGitLabStatus: {
        queryOptions: () => statusQueryOptions('personal-gitlab', undefined, status.personalGitlab),
      },
    },
    providerReview: {
      pathFilter: () => ({ queryKey: [['providerReview']] }),
    },
  }),
}));

function capturedMutationFn(): (input: CheckProviderConnectionInput) => Promise<unknown> {
  const fn = captured?.mutationFn;
  if (!fn) {
    throw new Error('the hook did not register a mutationFn');
  }
  return fn;
}

type Page = { items: { id: string }[] };

const page = (pageParam: number): Page => ({ items: [{ id: `p${pageParam}` }] });

function providerKey(
  procedure: string,
  platform: 'gitlab' | 'bitbucket',
  type: 'query' | 'infinite' = 'infinite'
) {
  return [
    ['providerReview', procedure],
    {
      input: { platform, organizationId: platform === 'bitbucket' ? 'org-1' : undefined },
      type,
    },
  ];
}

function makeInfiniteObserver(
  client: QueryClient,
  queryKey: readonly unknown[],
  fetchPage: (pageParam: number) => Promise<Page>
) {
  return new InfiniteQueryObserver(client, {
    queryKey,
    queryFn: ({ pageParam }: { pageParam: number }) => fetchPage(pageParam),
    initialPageParam: 0,
    getNextPageParam: (_lastPage: Page, _pages: Page[], lastPageParam: number) => lastPageParam + 1,
    staleTime: Infinity,
  });
}

function retainedInfiniteObserver(
  client: QueryClient,
  queryKey: readonly unknown[],
  fetchPage: (pageParam: number) => Promise<Page>
) {
  const observer = makeInfiniteObserver(client, queryKey, fetchPage);
  client.setQueryData(queryKey, {
    pages: [page(0), page(1), page(2)],
    pageParams: [0, 1, 2],
  });
  const unsubscribe = observer.subscribe(vi.fn<() => void>());
  return { observer, unsubscribe };
}

function connectedGitlab() {
  status.orgGitlab.mockResolvedValueOnce({
    connected: true,
    integration: { instanceUrl: 'https://gitlab.example.com' },
  });
}

beforeEach(() => {
  captured = null;
  activeClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  status.orgGitlab.mockReset().mockResolvedValue({ connected: false, integration: null });
  status.orgBitbucket.mockReset().mockResolvedValue({ connected: false });
  status.personalGitlab.mockReset().mockResolvedValue({ connected: false, integration: null });
  toastError.mockReset();
  useCheckProviderConnection();
});

afterEach(() => {
  activeClient.clear();
  vi.clearAllMocks();
});

describe('useCheckProviderConnection', () => {
  it('reports a Bitbucket personal scope as not connected without a query', async () => {
    await expect(
      capturedMutationFn()({ platform: 'bitbucket', organizationId: null })
    ).resolves.toEqual({
      connected: false,
      instanceUrl: null,
    });
    expect(status.orgBitbucket).not.toHaveBeenCalled();
    expect(activeClient.getQueryCache().getAll()).toHaveLength(0);
  });

  it('treats an empty Bitbucket organization as the personal scope', async () => {
    await expect(
      capturedMutationFn()({ platform: 'bitbucket', organizationId: '' })
    ).resolves.toEqual({
      connected: false,
      instanceUrl: null,
    });
    expect(status.orgBitbucket).not.toHaveBeenCalled();
  });

  it('checks the Bitbucket readiness of the selected organization', async () => {
    status.orgBitbucket.mockResolvedValueOnce({ connected: true });

    await expect(
      capturedMutationFn()({ platform: 'bitbucket', organizationId: 'org-7' })
    ).resolves.toEqual({ connected: true, instanceUrl: null });
    expect(status.orgBitbucket).toHaveBeenCalledOnce();
    expect(
      activeClient.getQueryCache().find({ queryKey: ['bitbucket-readiness', 'org-7'] })
    ).toBeDefined();
  });

  it('does not reconcile cached queries when Bitbucket reports disconnected', async () => {
    const key = providerKey('listInbox', 'bitbucket');
    const calls: number[] = [];
    const { observer, unsubscribe } = retainedInfiniteObserver(activeClient, key, pageParam => {
      calls.push(pageParam);
      return Promise.resolve(page(pageParam));
    });

    await expect(
      capturedMutationFn()({ platform: 'bitbucket', organizationId: 'org-7' })
    ).resolves.toEqual({ connected: false, instanceUrl: null });

    expect(calls).toEqual([]);
    expect(activeClient.getQueryState(key)?.isInvalidated).not.toBe(true);
    expect(observer.getCurrentResult().data?.pages).toHaveLength(3);
    unsubscribe();
  });

  it('checks the personal GitLab status when no organization is selected', async () => {
    await expect(
      capturedMutationFn()({ platform: 'gitlab', organizationId: null })
    ).resolves.toEqual({
      connected: false,
      instanceUrl: null,
    });
    expect(status.personalGitlab).toHaveBeenCalledOnce();
    expect(status.orgGitlab).not.toHaveBeenCalled();
  });

  it('checks the personal GitLab status when the organization is blank', async () => {
    await expect(capturedMutationFn()({ platform: 'gitlab', organizationId: '' })).resolves.toEqual(
      {
        connected: false,
        instanceUrl: null,
      }
    );
    expect(status.personalGitlab).toHaveBeenCalledOnce();
    expect(status.orgGitlab).not.toHaveBeenCalled();
  });

  it('reconciles only page one of the checked provider and leaves the other provider untouched', async () => {
    const gitlabKey = providerKey('listInbox', 'gitlab');
    const bitbucketKey = providerKey('listInbox', 'bitbucket');
    const bitbucketDetailKey = providerKey('getPullRequest', 'bitbucket', 'query');
    const inactiveBitbucketKey = providerKey('listFiles', 'bitbucket');
    const gitlabCalls: number[] = [];
    const bitbucketCalls: number[] = [];
    const bitbucketDetail = vi.fn(() => Promise.resolve('detail'));

    const gitlab = retainedInfiniteObserver(activeClient, gitlabKey, pageParam => {
      gitlabCalls.push(pageParam);
      return Promise.resolve(page(pageParam));
    });
    const bitbucket = retainedInfiniteObserver(activeClient, bitbucketKey, pageParam => {
      bitbucketCalls.push(pageParam);
      return Promise.resolve(page(pageParam));
    });
    const detailObserver = new QueryObserver(activeClient, {
      queryKey: bitbucketDetailKey,
      queryFn: bitbucketDetail,
      staleTime: Infinity,
    });
    activeClient.setQueryData(bitbucketDetailKey, 'cached');
    const detailUnsubscribe = detailObserver.subscribe(vi.fn<() => void>());

    const inactiveObserver = makeInfiniteObserver(activeClient, inactiveBitbucketKey, pageParam =>
      Promise.resolve(page(pageParam))
    );
    const inactiveRetained = {
      pages: [page(0), page(1)],
      pageParams: [0, 1],
    };
    activeClient.setQueryData(inactiveBitbucketKey, inactiveRetained);

    connectedGitlab();
    await expect(
      capturedMutationFn()({ platform: 'gitlab', organizationId: 'org-9' })
    ).resolves.toEqual({
      connected: true,
      instanceUrl: 'https://gitlab.example.com',
    });

    expect(gitlabCalls).toEqual([0]);
    expect(gitlab.observer.getCurrentResult().data).toEqual({
      pages: [page(0)],
      pageParams: [0],
    });
    expect(bitbucketCalls).toEqual([]);
    expect(bitbucketDetail).not.toHaveBeenCalled();
    expect(activeClient.getQueryState(bitbucketKey)?.isInvalidated).not.toBe(true);
    expect(bitbucket.observer.getCurrentResult().data?.pages).toHaveLength(3);
    expect(activeClient.getQueryState(bitbucketDetailKey)?.isInvalidated).not.toBe(true);
    expect(activeClient.getQueryData(bitbucketDetailKey)).toBe('cached');
    expect(activeClient.getQueryState(inactiveBitbucketKey)?.isInvalidated).not.toBe(true);
    expect(activeClient.getQueryData(inactiveBitbucketKey)).toEqual(inactiveRetained);

    gitlab.unsubscribe();
    bitbucket.unsubscribe();
    detailUnsubscribe();
    inactiveObserver.destroy();
  });

  it('refetches active finite reads for the checked provider and waits for them to settle', async () => {
    const detailKey = providerKey('getPullRequest', 'gitlab', 'query');
    const deferred = Promise.withResolvers<string>();
    const detail = vi.fn(() => deferred.promise);
    const observer = new QueryObserver(activeClient, {
      queryKey: detailKey,
      queryFn: detail,
      staleTime: Infinity,
    });
    activeClient.setQueryData(detailKey, 'cached');
    const unsubscribe = observer.subscribe(vi.fn<() => void>());

    connectedGitlab();
    const mutation = capturedMutationFn()({ platform: 'gitlab', organizationId: 'org-9' });
    await vi.waitFor(() => {
      expect(detail).toHaveBeenCalledOnce();
    });
    let settled = false;
    void (async () => {
      await mutation;
      settled = true;
    })();
    await Promise.resolve();
    expect(settled).toBe(false);

    deferred.resolve('fresh');
    await expect(mutation).resolves.toEqual({
      connected: true,
      instanceUrl: 'https://gitlab.example.com',
    });
    expect(activeClient.getQueryData(detailKey)).toBe('fresh');
    unsubscribe();
  });

  it('keeps retained rows visible while page one is in flight', async () => {
    const inboxKey = providerKey('listInbox', 'gitlab');
    const deferred = Promise.withResolvers<Page>();
    const calls: number[] = [];
    const observer = makeInfiniteObserver(activeClient, inboxKey, pageParam => {
      calls.push(pageParam);
      return deferred.promise;
    });
    activeClient.setQueryData(inboxKey, {
      pages: [page(0), page(1), page(2)],
      pageParams: [0, 1, 2],
    });
    const unsubscribe = observer.subscribe(vi.fn<() => void>());

    connectedGitlab();
    const mutation = capturedMutationFn()({ platform: 'gitlab', organizationId: 'org-9' });
    await vi.waitFor(() => {
      expect(calls).toEqual([0]);
    });
    expect(observer.getCurrentResult().data?.pages).toHaveLength(3);

    deferred.resolve(page(0));
    await expect(mutation).resolves.toEqual({
      connected: true,
      instanceUrl: 'https://gitlab.example.com',
    });
    expect(observer.getCurrentResult().data?.pages).toHaveLength(1);
    unsubscribe();
  });

  it('keeps retained rows when page one fails and still settles the check', async () => {
    const inboxKey = providerKey('listInbox', 'gitlab');
    const calls: number[] = [];
    const observer = makeInfiniteObserver(activeClient, inboxKey, pageParam => {
      calls.push(pageParam);
      return Promise.reject(new Error('page refresh failed'));
    });
    activeClient.setQueryData(inboxKey, {
      pages: [page(0), page(1), page(2)],
      pageParams: [0, 1, 2],
    });
    const unsubscribe = observer.subscribe(vi.fn<() => void>());

    connectedGitlab();
    await expect(
      capturedMutationFn()({ platform: 'gitlab', organizationId: 'org-9' })
    ).resolves.toEqual({
      connected: true,
      instanceUrl: 'https://gitlab.example.com',
    });
    expect(calls).toEqual([0]);
    expect(observer.getCurrentResult().data?.pages).toHaveLength(3);
    unsubscribe();
  });

  it('removes inactive retained infinite queries for the checked provider', async () => {
    const filesKey = providerKey('listFiles', 'gitlab');
    const observer = makeInfiniteObserver(activeClient, filesKey, pageParam =>
      Promise.resolve(page(pageParam))
    );
    activeClient.setQueryData(filesKey, {
      pages: [page(0), page(1)],
      pageParams: [0, 1],
    });

    connectedGitlab();
    await capturedMutationFn()({ platform: 'gitlab', organizationId: 'org-9' });

    expect(activeClient.getQueryState(filesKey)).toBeUndefined();
    expect(activeClient.getQueryData(filesKey)).toBeUndefined();
    observer.destroy();
  });

  it('reports the instance a personal connection serves', async () => {
    status.personalGitlab.mockResolvedValueOnce({
      connected: true,
      integration: { instanceUrl: 'https://gitlab.com' },
    });

    await expect(
      capturedMutationFn()({ platform: 'gitlab', organizationId: null })
    ).resolves.toEqual({ connected: true, instanceUrl: 'https://gitlab.com' });
  });

  it('toasts the failure message', () => {
    captured?.onError?.(new Error('bitbucket is down'));
    expect(toastError).toHaveBeenCalledWith('bitbucket is down');
  });
});
