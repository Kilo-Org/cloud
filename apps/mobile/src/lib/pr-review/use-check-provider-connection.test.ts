// Behavior tests for the provider-connection check behind the PR-review
// connect gate. Each platform arm queries its own status procedure with the
// organization the caller selected, and a connected check reconciles only the
// matching provider/organization queries, refreshing page one of mounted
// infinite queries and never replaying retained pages.
import type * as ReactQuery from '@tanstack/react-query';
import { InfiniteQueryObserver, QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/* eslint-disable import/first -- the module under test resolves the mocks below */
import {
  type CheckProviderConnectionInput,
  matchesProviderConnectionScope,
  useCheckProviderConnection,
} from './use-check-provider-connection';
/* eslint-enable import/first */

type MutationOptions = {
  mutationFn?: (input: CheckProviderConnectionInput) => Promise<unknown>;
  onError?: (error: Error) => void;
};

let captured: MutationOptions | null = null;
let currentClient: QueryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
let statusAnswer: Record<string, unknown> = { connected: false };
const toastError = vi.fn();

function statusQueryOptions(kind: string, input?: unknown) {
  return {
    queryKey: input === undefined ? [kind] : [kind, input],
    queryFn: vi.fn(() => Promise.resolve(statusAnswer)),
  };
}

vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<typeof ReactQuery>();
  return {
    ...actual,
    useMutation: (options: MutationOptions) => {
      captured = options;
      return { mutate: vi.fn(), mutateAsync: vi.fn() };
    },
    useQueryClient: () => currentClient,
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
            statusQueryOptions('org-gitlab', organizationId),
        },
        getBitbucketReadiness: {
          queryOptions: ({ organizationId }: { organizationId: string }) =>
            statusQueryOptions('bitbucket-readiness', organizationId),
        },
      },
    },
    personalReviewAgent: {
      getGitLabStatus: {
        queryOptions: () => statusQueryOptions('personal-gitlab'),
      },
    },
    providerReview: {
      pathFilter: () => ({ queryKey: [['providerReview']] }),
    },
  }),
}));

type Platform = 'gitlab' | 'bitbucket';
type MetaInput = { platform: Platform; organizationId?: string | null; name: string };

function providerKey(name: string, input: MetaInput): readonly unknown[] {
  return [['providerReview', name], { input, type: 'query' }];
}

function capturedMutationFn(): (input: CheckProviderConnectionInput) => Promise<unknown> {
  const fn = captured?.mutationFn;
  if (!fn) {
    throw new Error('the hook did not register a mutationFn');
  }
  return fn;
}

type Page = { items: { id: string }[] };

function mountInfinite(client: QueryClient, queryKey: readonly unknown[]) {
  const calls: number[] = [];
  const observer = new InfiniteQueryObserver(client, {
    queryKey,
    queryFn: ({ pageParam }: { pageParam: number }): Promise<Page> => {
      calls.push(pageParam);
      return Promise.resolve({ items: [{ id: `p${pageParam}` }] });
    },
    initialPageParam: 0,
    getNextPageParam: (_lastPage: Page, _pages: Page[], lastPageParam: number) => lastPageParam + 1,
  });
  // eslint-disable-next-line no-empty-function -- a listener activates the observer.
  const unsubscribe = observer.subscribe(() => {});
  return { observer, calls, unsubscribe };
}

function mountFinite(
  client: QueryClient,
  queryKey: readonly unknown[],
  options: { initialStatus?: 'success' | 'error' } = {}
) {
  const calls: number[] = [];
  const fail = options.initialStatus === 'error';
  const observer = new QueryObserver(client, {
    queryKey,
    queryFn: () => {
      calls.push(1);
      return Promise.resolve(fail ? Promise.reject(new Error('unavailable')) : { ok: true });
    },
    staleTime: Infinity,
  });
  // eslint-disable-next-line no-empty-function -- a listener activates the observer.
  const unsubscribe = observer.subscribe(() => {});
  return { observer, calls, unsubscribe };
}

async function loadTwoPages(
  client: QueryClient,
  queryKey: readonly unknown[]
): Promise<ReturnType<typeof mountInfinite>> {
  const mounted = mountInfinite(client, queryKey);
  await mounted.observer.refetch();
  await mounted.observer.fetchNextPage();
  expect(mounted.observer.getCurrentResult().data?.pages).toHaveLength(2);
  mounted.calls.length = 0;
  return mounted;
}

beforeEach(() => {
  captured = null;
  statusAnswer = { connected: false };
  currentClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  toastError.mockReset();
  useCheckProviderConnection();
});

afterEach(() => {
  currentClient.clear();
  vi.clearAllMocks();
});

describe('matchesProviderConnectionScope', () => {
  it('matches platform and normalized organization ids', () => {
    expect(
      matchesProviderConnectionScope(
        providerKey('listFiles', {
          platform: 'gitlab',
          organizationId: 'org-a',
          name: 'listFiles',
        }),
        { platform: 'gitlab', organizationId: 'org-a' }
      )
    ).toBe(true);
    for (const organizationId of [undefined, null, '']) {
      expect(
        matchesProviderConnectionScope(
          providerKey('listInbox', {
            platform: 'gitlab',
            ...(organizationId === undefined ? {} : { organizationId }),
            name: 'listInbox',
          }),
          { platform: 'gitlab', organizationId: null }
        )
      ).toBe(true);
    }
    expect(
      matchesProviderConnectionScope(
        providerKey('listFiles', {
          platform: 'bitbucket',
          organizationId: 'org-a',
          name: 'listFiles',
        }),
        { platform: 'gitlab', organizationId: 'org-a' }
      )
    ).toBe(false);
    expect(
      matchesProviderConnectionScope(
        providerKey('listFiles', {
          platform: 'gitlab',
          organizationId: 'org-b',
          name: 'listFiles',
        }),
        { platform: 'gitlab', organizationId: 'org-a' }
      )
    ).toBe(false);
  });
});

describe('useCheckProviderConnection', () => {
  it('reports a Bitbucket personal scope as not connected without a query', async () => {
    statusAnswer = { connected: true };

    await expect(
      capturedMutationFn()({ platform: 'bitbucket', organizationId: null })
    ).resolves.toEqual({
      connected: false,
      instanceUrl: null,
    });
    expect(currentClient.getQueryCache().getAll()).toHaveLength(0);
  });

  it('treats an empty Bitbucket organization as the personal scope', async () => {
    await expect(
      capturedMutationFn()({ platform: 'bitbucket', organizationId: '' })
    ).resolves.toEqual({
      connected: false,
      instanceUrl: null,
    });
    expect(currentClient.getQueryCache().getAll()).toHaveLength(0);
  });

  it('checks the Bitbucket readiness of the selected organization', async () => {
    statusAnswer = { connected: true };

    await expect(
      capturedMutationFn()({ platform: 'bitbucket', organizationId: 'org-7' })
    ).resolves.toEqual({ connected: true, instanceUrl: null });
    expect(currentClient.getQueryData(['bitbucket-readiness', 'org-7'])).toEqual({
      connected: true,
    });
  });

  it('keeps the Bitbucket reconciliation off a disconnected readiness answer', async () => {
    statusAnswer = { connected: false };
    const key = providerKey('listChecks', {
      platform: 'bitbucket',
      organizationId: 'org-7',
      name: 'listChecks',
    });
    const finite = mountFinite(currentClient, key);
    await finite.observer.refetch();
    finite.calls.length = 0;

    await expect(
      capturedMutationFn()({ platform: 'bitbucket', organizationId: 'org-7' })
    ).resolves.toEqual({ connected: false, instanceUrl: null });
    expect(finite.calls).toEqual([]);
    expect(currentClient.getQueryState(key)?.isInvalidated).toBe(false);
  });

  it('checks the personal GitLab status when no organization is selected', async () => {
    statusAnswer = { connected: false, integration: null };

    await expect(
      capturedMutationFn()({ platform: 'gitlab', organizationId: null })
    ).resolves.toEqual({
      connected: false,
      instanceUrl: null,
    });
    expect(currentClient.getQueryData(['personal-gitlab'])).toEqual({
      connected: false,
      integration: null,
    });
  });

  it('checks the organization GitLab status and reconciles the provider queries', async () => {
    statusAnswer = { connected: true, integration: { instanceUrl: 'https://gitlab.example.com' } };
    const key = providerKey('listChecks', {
      platform: 'gitlab',
      organizationId: 'org-9',
      name: 'listChecks',
    });
    const finite = mountFinite(currentClient, key);
    await finite.observer.refetch();
    finite.calls.length = 0;

    await expect(
      capturedMutationFn()({ platform: 'gitlab', organizationId: 'org-9' })
    ).resolves.toEqual({
      connected: true,
      instanceUrl: 'https://gitlab.example.com',
    });
    expect(currentClient.getQueryData(['org-gitlab', 'org-9'])).toEqual(statusAnswer);
    expect(finite.calls).toEqual([1]);
  });

  it('reconciles only matching provider and organization queries, fetching page one', async () => {
    statusAnswer = { connected: true, integration: { instanceUrl: 'https://gitlab.com' } };
    const matchingOrg = [
      'listFiles',
      { platform: 'gitlab', organizationId: 'org-a', name: 'listFiles' },
    ] as const;
    const matchingPersonal = ['listInbox', { platform: 'gitlab', name: 'listInbox' }] as const;
    const otherOrg = [
      'listFiles',
      { platform: 'gitlab', organizationId: 'org-b', name: 'listFiles' },
    ] as const;
    const otherProvider = [
      'listFiles',
      { platform: 'bitbucket', organizationId: 'org-a', name: 'listFiles' },
    ] as const;

    const matchingOrgKey = providerKey(...matchingOrg);
    const matchingPersonalKey = providerKey(...matchingPersonal);
    const otherOrgKey = providerKey(...otherOrg);
    const otherProviderKey = providerKey(...otherProvider);
    const unmountedKey = providerKey('listDiscussions', {
      platform: 'gitlab',
      organizationId: 'org-a',
      name: 'listDiscussions',
    });

    const matchingOrgInfinite = await loadTwoPages(currentClient, matchingOrgKey);
    const matchingPersonalInfinite = await loadTwoPages(currentClient, matchingPersonalKey);
    const otherOrgInfinite = await loadTwoPages(currentClient, otherOrgKey);
    const otherProviderInfinite = await loadTwoPages(currentClient, otherProviderKey);

    const unmounted = await loadTwoPages(currentClient, unmountedKey);
    unmounted.unsubscribe();

    const matchingFiniteKey = providerKey('getPullRequest', {
      platform: 'gitlab',
      organizationId: 'org-a',
      name: 'getPullRequest',
    });
    const otherFiniteKey = providerKey('getPullRequest', {
      platform: 'gitlab',
      organizationId: 'org-b',
      name: 'getPullRequest',
    });
    const errorFiniteKey = providerKey('getMergeState', {
      platform: 'gitlab',
      organizationId: 'org-a',
      name: 'getMergeState',
    });
    const matchingFinite = mountFinite(currentClient, matchingFiniteKey);
    const otherFinite = mountFinite(currentClient, otherFiniteKey);
    const errorFinite = mountFinite(currentClient, errorFiniteKey, { initialStatus: 'error' });
    await matchingFinite.observer.refetch();
    await otherFinite.observer.refetch();
    await errorFinite.observer.refetch();
    matchingFinite.calls.length = 0;
    otherFinite.calls.length = 0;
    errorFinite.calls.length = 0;

    await expect(
      capturedMutationFn()({ platform: 'gitlab', organizationId: 'org-a' })
    ).resolves.toEqual({ connected: true, instanceUrl: 'https://gitlab.com' });

    // Matching mounted infinite queries fetch only page one.
    expect(matchingOrgInfinite.calls).toEqual([0]);
    expect(matchingOrgInfinite.observer.getCurrentResult().data?.pages).toHaveLength(1);
    // Unmounted infinite queries are evicted instead of replaying retained pages.
    expect(
      currentClient.getQueryCache().find({ queryKey: unmountedKey, exact: true })
    ).toBeUndefined();
    expect(unmounted.calls).toEqual([]);
    // Matching finite queries refetch once, including error-state reads.
    expect(matchingFinite.calls).toEqual([1]);
    expect(errorFinite.calls).toEqual([1]);
    // Other organizations and providers are neither refetched nor invalidated.
    for (const untouched of [matchingPersonalInfinite, otherOrgInfinite, otherProviderInfinite]) {
      expect(untouched.calls).toEqual([]);
      expect(untouched.observer.getCurrentResult().data?.pages).toHaveLength(2);
    }
    expect(otherFinite.calls).toEqual([]);
    for (const untouchedKey of [
      matchingPersonalKey,
      otherOrgKey,
      otherProviderKey,
      otherFiniteKey,
    ]) {
      expect(currentClient.getQueryState(untouchedKey)?.isInvalidated).toBe(false);
    }

    matchingOrgInfinite.unsubscribe();
    matchingPersonalInfinite.unsubscribe();
    otherOrgInfinite.unsubscribe();
    otherProviderInfinite.unsubscribe();
    matchingFinite.unsubscribe();
    otherFinite.unsubscribe();
    errorFinite.unsubscribe();
  });

  it('reconciles only the Bitbucket organization scope', async () => {
    statusAnswer = { connected: true };
    const bitbucketKey = providerKey('listFiles', {
      platform: 'bitbucket',
      organizationId: 'org-a',
      name: 'listFiles',
    });
    const gitlabKey = providerKey('listFiles', {
      platform: 'gitlab',
      organizationId: 'org-a',
      name: 'listFiles',
    });
    const bitbucketInfinite = await loadTwoPages(currentClient, bitbucketKey);
    const gitlabInfinite = await loadTwoPages(currentClient, gitlabKey);

    await capturedMutationFn()({ platform: 'bitbucket', organizationId: 'org-a' });

    expect(bitbucketInfinite.calls).toEqual([0]);
    expect(bitbucketInfinite.observer.getCurrentResult().data?.pages).toHaveLength(1);
    expect(gitlabInfinite.calls).toEqual([]);
    expect(gitlabInfinite.observer.getCurrentResult().data?.pages).toHaveLength(2);
    expect(currentClient.getQueryState(gitlabKey)?.isInvalidated).toBe(false);

    bitbucketInfinite.unsubscribe();
    gitlabInfinite.unsubscribe();
  });

  it('reports the instance a personal connection serves', async () => {
    statusAnswer = { connected: true, integration: { instanceUrl: 'https://gitlab.com' } };

    await expect(
      capturedMutationFn()({ platform: 'gitlab', organizationId: null })
    ).resolves.toEqual({ connected: true, instanceUrl: 'https://gitlab.com' });
  });

  it('toasts the failure message', () => {
    captured?.onError?.(new Error('bitbucket is down'));
    expect(toastError).toHaveBeenCalledWith('bitbucket is down');
  });
});
