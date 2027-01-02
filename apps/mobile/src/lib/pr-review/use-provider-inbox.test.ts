/* eslint-disable max-lines -- row construction, merge gating, pagination inputs, and retry decisions share one import surface */
// Imported first: the helper registers the partial `@/lib/utils` mock (a
// `parseTimestamp` spy delegating to the real export) before the hook loads.
import { parseTimestampSpy } from './use-provider-inbox.test-helpers';
import { describe, expect, it, vi } from 'vitest';

import { classifyPrReviewQueryState } from './classify-pr-review-query-state';
import {
  buildBitbucketInboxQueryOptions,
  buildGitLabInboxQueryOptions,
  inboxRetryAction,
  mergeProviderInboxRows,
  mergeProviderInboxSources,
  type ProviderInboxSource,
  shouldStartInboxFirstPage,
  toGitHubInboxRows,
  toProviderInboxRows,
} from './use-provider-inbox';

// The hook module reaches the tRPC client, the organization context and the
// connection-status hooks; mock them so the pure exports load under Node.
vi.mock('@/lib/trpc', () => ({ useTRPC: () => ({}) }));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: null }),
}));
vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  useGitLabStatus: () => ({ data: undefined }),
  useBitbucketReadiness: () => ({ data: undefined }),
}));
vi.mock('@/lib/pr-review/use-pr-inbox', () => ({ usePrInbox: () => ({}) }));

type Trpc = Parameters<typeof buildGitLabInboxQueryOptions>[0];

function makeTrpc() {
  const infiniteQueryOptions = vi.fn((input: unknown, opts: Record<string, unknown>) => ({
    input,
    ...opts,
  }));
  return {
    trpc: { providerReview: { listInbox: { infiniteQueryOptions } } } as unknown as Trpc,
    infiniteQueryOptions,
  };
}

function loose(options: unknown) {
  return options as {
    input: Record<string, unknown>;
    enabled: boolean;
    retry?: boolean;
    maxPages: number;
    getNextPageParam: (
      page: { nextCursor: string | null },
      allPages: readonly { nextCursor: string | null }[]
    ) => string | undefined;
  };
}

function source(overrides: Partial<ProviderInboxSource>): ProviderInboxSource {
  return {
    platform: 'github',
    enabled: true,
    rows: [],
    isPending: false,
    hasLoadedPages: true,
    error: null,
    hasNextPage: false,
    isFetchingNextPage: false,
    ...overrides,
  };
}

const githubRows = toGitHubInboxRows([
  {
    owner: 'octocat',
    repo: 'hello',
    number: 7,
    title: 'GitHub PR',
    isDraft: false,
    updatedAt: '2026-01-02T00:00:00Z',
  },
]);

const gitlabRows = toProviderInboxRows([
  {
    ref: { platform: 'gitlab', projectPath: 'group/sub/repo', mrIid: 12 },
    title: 'GitLab MR',
    author: null,
    state: 'open',
    draft: true,
    updatedAt: '2026-01-03T00:00:00Z',
  },
]);

const bitbucketRows = toProviderInboxRows([
  {
    ref: { platform: 'bitbucket', workspace: 'acme', repoSlug: 'api', prId: 42 },
    title: 'Bitbucket PR',
    author: null,
    state: 'open',
    draft: false,
    updatedAt: '2026-01-01T00:00:00Z',
  },
]);

describe('inbox rows', () => {
  it('carries the full ref and the provider draft flag', () => {
    expect(gitlabRows[0]).toMatchObject({
      ref: { platform: 'gitlab', projectPath: 'group/sub/repo', mrIid: 12 },
      title: 'GitLab MR',
      isDraft: true,
    });
    expect(githubRows[0]).toMatchObject({
      ref: { platform: 'github', owner: 'octocat', repo: 'hello', number: 7 },
      isDraft: false,
    });
  });

  it('keys same-named repositories on different providers apart', () => {
    const github = toGitHubInboxRows([
      { owner: 'group', repo: 'repo', number: 5, title: 't', isDraft: false, updatedAt: '' },
    ]);
    const gitlab = toProviderInboxRows([
      {
        ref: { platform: 'gitlab', projectPath: 'group/repo', mrIid: 5 },
        title: 't',
        author: null,
        state: 'open',
        draft: false,
        updatedAt: '',
      },
    ]);
    expect(github[0]?.key).not.toBe(gitlab[0]?.key);
  });
});

describe('mergeProviderInboxSources', () => {
  it('precomputes each row sort key once and merges without re-parsing', () => {
    const spy = vi.mocked(parseTimestampSpy).mockClear();
    const built = [
      ...toGitHubInboxRows([
        {
          owner: 'octocat',
          repo: 'hello',
          number: 7,
          title: 'GitHub PR',
          isDraft: false,
          updatedAt: '2026-01-02T00:00:00Z',
        },
      ]),
      ...toProviderInboxRows([
        {
          ref: { platform: 'gitlab', projectPath: 'group/sub/repo', mrIid: 12 },
          title: 'GitLab MR',
          author: null,
          state: 'open',
          draft: true,
          updatedAt: '2026-01-03T00:00:00Z',
        },
      ]),
    ];
    expect(spy).toHaveBeenCalledTimes(2);
    const [githubRow, gitlabRow] = built;
    if (!githubRow || !gitlabRow) {
      throw new Error('expected rows to be constructed');
    }
    expect(githubRow.updatedAtMs).toBe(Date.parse('2026-01-02T00:00:00Z'));
    expect(gitlabRow.updatedAtMs).toBe(Date.parse('2026-01-03T00:00:00Z'));

    const merged = mergeProviderInboxRows([
      source({ platform: 'github', rows: [githubRow] }),
      source({ platform: 'gitlab', rows: [gitlabRow] }),
    ]);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(merged.map(row => row.title)).toEqual(['GitLab MR', 'GitHub PR']);
  });

  it('falls back to one-pass timestamp parsing for hand-built rows', () => {
    const spy = vi.mocked(parseTimestampSpy).mockClear();
    const [githubRow, gitlabRow] = [githubRows[0], gitlabRows[0]];
    if (!githubRow || !gitlabRow) {
      throw new Error('expected fixture rows');
    }
    const manualGithub = { ...githubRow, updatedAtMs: undefined };
    const manualGitlab = { ...gitlabRow, updatedAtMs: undefined };
    const merged = mergeProviderInboxRows([
      source({ platform: 'github', rows: [manualGithub] }),
      source({ platform: 'gitlab', rows: [manualGitlab] }),
    ]);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(merged.map(row => row.title)).toEqual(['GitLab MR', 'GitHub PR']);
  });

  it('merges every enabled provider newest-first', () => {
    const merged = mergeProviderInboxSources([
      source({ platform: 'github', rows: githubRows }),
      source({ platform: 'gitlab', rows: gitlabRows }),
      source({ platform: 'bitbucket', rows: bitbucketRows }),
    ]);
    expect(merged.items.map(row => row.title)).toEqual(['GitLab MR', 'GitHub PR', 'Bitbucket PR']);
  });

  it('sorts without the ES2023 copy-returning methods Hermes lacks', () => {
    // The device runtime is Hermes: Array.prototype.{toSorted,toReversed,
    // toSpliced,with} do not exist there, so the merge must go through the
    // mutating API. Deleting them in Node reproduces the device crash the
    // inbox shipped with (e12: `undefined is not a function` on `.toSorted`).
    const methods = ['toSorted', 'toReversed', 'toSpliced', 'with'];
    const restored = methods.map(
      method => [method, Object.getOwnPropertyDescriptor(Array.prototype, method)] as const
    );
    for (const method of methods) {
      // oxlint-disable-next-line typescript-eslint/no-dynamic-delete -- the test deletes the ES2023 built-ins to reproduce the Hermes runtime, then restores them below
      delete (Array.prototype as unknown as Record<string, unknown>)[method];
    }
    try {
      const merged = mergeProviderInboxSources([
        source({ platform: 'github', rows: githubRows }),
        source({ platform: 'gitlab', rows: gitlabRows }),
      ]);
      expect(merged.items.map(row => row.title)).toEqual(['GitLab MR', 'GitHub PR']);
    } finally {
      for (const [method, descriptor] of restored) {
        if (descriptor) {
          // oxlint-disable-next-line no-extend-native -- restores exactly the built-ins deleted above, so later tests keep the real Array prototype
          Object.defineProperty(Array.prototype, method, descriptor);
        }
      }
    }
  });

  it('ignores a provider the user has not connected', () => {
    const merged = mergeProviderInboxSources([
      source({ platform: 'github', rows: githubRows }),
      source({ platform: 'gitlab', rows: gitlabRows, enabled: false }),
    ]);
    expect(merged.items.map(row => row.title)).toEqual(['GitHub PR']);
  });

  it('stays pending while any enabled provider still owes its first page', () => {
    const pending = source({ isPending: true, hasLoadedPages: false });
    expect(mergeProviderInboxSources([pending, { ...pending, platform: 'gitlab' }]).isPending).toBe(
      true
    );
    // The GitLab REST inbox answers empty while GitHub's GraphQL one is still
    // in flight: reporting "settled" here would render "No review requests"
    // and then replace it with GitHub's rows.
    expect(
      mergeProviderInboxSources([
        source({ platform: 'github', isPending: true, hasLoadedPages: false }),
        source({ platform: 'gitlab', isPending: false, rows: [] }),
      ]).isPending
    ).toBe(true);
  });

  it('never sends a list that already has rows back to the skeletons', () => {
    // A provider whose connection status resolves late becomes enabled (and
    // pending) after another provider has already painted rows.
    const merged = mergeProviderInboxSources([
      source({ platform: 'github', rows: githubRows }),
      source({ platform: 'gitlab', isPending: true, hasLoadedPages: false }),
    ]);
    expect(merged.isPending).toBe(false);
    expect(merged.items.map(row => row.title)).toEqual(['GitHub PR']);
  });

  it('settles to empty only once every enabled provider has answered', () => {
    expect(
      mergeProviderInboxSources([
        source({ platform: 'github', rows: [] }),
        source({ platform: 'gitlab', rows: [] }),
      ]).isPending
    ).toBe(false);
  });

  it('is empty, not pending, when no provider is enabled', () => {
    const merged = mergeProviderInboxSources([source({ enabled: false })]);
    expect(merged.items).toEqual([]);
    expect(merged.isPending).toBe(false);
    expect(merged.firstPageErrorState).toBeNull();
  });

  it('blanks the list only when every enabled provider failed its first page', () => {
    const error = new Error('boom');
    const merged = mergeProviderInboxSources([
      source({ platform: 'github', error, hasLoadedPages: false }),
      source({ platform: 'gitlab', error, hasLoadedPages: false }),
    ]);
    expect(merged.firstPageErrorState).toEqual(classifyPrReviewQueryState(error));
    // The terminal state belongs to the FIRST failed provider, so the
    // reconnect notice can re-check that provider instead of GitHub.
    expect(merged.firstPageErrorPlatform).toBe('github');
    expect(merged.laterPageError).toBe(false);
    // Only the enabled ones count: a disabled source neither fails nor names.
    expect(
      mergeProviderInboxSources([
        source({ platform: 'gitlab', error: new Error('gitlab down'), hasLoadedPages: false }),
        source({ platform: 'bitbucket', enabled: false }),
      ]).firstPageErrorPlatform
    ).toBe('gitlab');
  });

  it('names no provider when another provider answered', () => {
    const merged = mergeProviderInboxSources([
      source({ platform: 'github', rows: githubRows }),
      source({ platform: 'gitlab', error: new Error('gitlab down'), hasLoadedPages: false }),
    ]);
    expect(merged.firstPageErrorState).toBeNull();
    expect(merged.firstPageErrorPlatform).toBeNull();
    expect(merged.items.map(row => row.title)).toEqual(['GitHub PR']);
    expect(merged.laterPageError).toBe(true);
  });

  it('reports a later-page failure without blanking the loaded rows', () => {
    const merged = mergeProviderInboxSources([
      source({
        platform: 'github',
        rows: githubRows,
        error: new Error('page 2'),
        hasLoadedPages: true,
      }),
    ]);
    expect(merged.firstPageErrorState).toBeNull();
    expect(merged.laterPageError).toBe(true);
    expect(merged.items).toHaveLength(1);
    expect(
      mergeProviderInboxSources([
        source({ platform: 'github' }),
        source({ platform: 'gitlab', hasNextPage: true }),
      ]).hasNextPage
    ).toBe(true);
  });
});

describe('shouldStartInboxFirstPage', () => {
  it('starts in parallel while the connection status is pending', () => {
    expect(shouldStartInboxFirstPage(true, { data: undefined, isPending: true })).toBe(true);
    expect(shouldStartInboxFirstPage(true, { data: undefined })).toBe(true);
  });

  it('starts once the provider is connected', () => {
    expect(shouldStartInboxFirstPage(true, { data: { connected: true } })).toBe(true);
  });

  it('never starts for a disconnected or revoked provider', () => {
    expect(shouldStartInboxFirstPage(true, { data: { connected: false } })).toBe(false);
    expect(
      shouldStartInboxFirstPage(true, {
        data: { connected: false, revoked: true },
        isPending: true,
      })
    ).toBe(false);
  });

  it('never starts for a status-error state or a disabled inbox', () => {
    expect(
      shouldStartInboxFirstPage(true, { isError: true, error: new Error('status failed') })
    ).toBe(false);
    expect(shouldStartInboxFirstPage(true, { error: new Error('status failed') })).toBe(false);
    expect(shouldStartInboxFirstPage(false, { data: { connected: true } })).toBe(false);
  });

  it('trusts a cached status answer over a failed background refetch', () => {
    expect(
      shouldStartInboxFirstPage(true, {
        data: { connected: true },
        isError: true,
        error: new Error('status refetch failed'),
      })
    ).toBe(true);
    expect(
      shouldStartInboxFirstPage(true, {
        data: { connected: false },
        isError: true,
        error: new Error('status refetch failed'),
      })
    ).toBe(false);
  });
});

describe('per-provider pagination inputs', () => {
  it('sends no organization for a personal GitLab inbox and caps at 20 pages', () => {
    const { trpc } = makeTrpc();
    const options = loose(
      buildGitLabInboxQueryOptions(trpc, { enabled: true, organizationId: null })
    );
    expect(options.input).toEqual({ platform: 'gitlab' });
    expect(options.enabled).toBe(true);
    expect(options.maxPages).toBe(20);
    const belowCap = Array.from({ length: 19 }, () => ({ nextCursor: 'prev' }));
    expect(options.getNextPageParam({ nextCursor: 'gl-2' }, belowCap)).toBe('gl-2');
    expect(options.getNextPageParam({ nextCursor: null }, belowCap)).toBeUndefined();
  });

  it('stops both provider inboxes at the 20-page ceiling', () => {
    const { trpc } = makeTrpc();
    const atCap = Array.from({ length: 20 }, () => ({ nextCursor: 'prev' }));
    const gitlab = loose(
      buildGitLabInboxQueryOptions(trpc, { enabled: true, organizationId: null })
    );
    const bitbucket = loose(
      buildBitbucketInboxQueryOptions(trpc, { enabled: true, organizationId: 'org-1' })
    );
    expect(gitlab.getNextPageParam({ nextCursor: 'gl-21' }, atCap)).toBeUndefined();
    expect(bitbucket.getNextPageParam({ nextCursor: 'bb-21' }, atCap)).toBeUndefined();
  });

  it('sends the selected organization for an org GitLab inbox', () => {
    const { trpc } = makeTrpc();
    expect(
      loose(buildGitLabInboxQueryOptions(trpc, { enabled: true, organizationId: 'org-1' })).input
    ).toEqual({ platform: 'gitlab', organizationId: 'org-1' });
  });

  it('never queries Bitbucket without an organization', () => {
    const { trpc } = makeTrpc();
    expect(
      loose(buildBitbucketInboxQueryOptions(trpc, { enabled: true, organizationId: null })).enabled
    ).toBe(false);
    const ready = loose(
      buildBitbucketInboxQueryOptions(trpc, { enabled: true, organizationId: 'org-1' })
    );
    expect(ready.enabled).toBe(true);
    expect(ready.input).toEqual({ platform: 'bitbucket', organizationId: 'org-1' });
  });

  it('keeps each provider on its own cursor', () => {
    const { trpc, infiniteQueryOptions } = makeTrpc();
    buildGitLabInboxQueryOptions(trpc, { enabled: true, organizationId: null });
    buildBitbucketInboxQueryOptions(trpc, { enabled: true, organizationId: 'org-1' });
    const inputs = infiniteQueryOptions.mock.calls.map(call => call[0]);
    expect(inputs).toEqual([
      { platform: 'gitlab' },
      { platform: 'bitbucket', organizationId: 'org-1' },
    ]);
  });

  it('marks only speculative provider reads non-retryable', () => {
    const { trpc } = makeTrpc();
    const gitlab = loose(
      buildGitLabInboxQueryOptions(trpc, {
        enabled: true,
        organizationId: null,
        retry: false,
      })
    );
    const bitbucket = loose(
      buildBitbucketInboxQueryOptions(trpc, {
        enabled: true,
        organizationId: 'org-1',
        retry: false,
      })
    );
    const settled = loose(
      buildGitLabInboxQueryOptions(trpc, { enabled: true, organizationId: null, retry: true })
    );
    expect(gitlab.retry).toBe(false);
    expect(bitbucket.retry).toBe(false);
    expect(settled.retry).toBeUndefined();
  });
});

describe('inboxRetryAction', () => {
  it('leaves a healthy provider alone so its loaded pages are not re-fetched', () => {
    expect(inboxRetryAction(source({ rows: githubRows }))).toBe('none');
  });

  it("advances the failing provider's own cursor when a LATER page failed", () => {
    expect(inboxRetryAction(source({ error: new Error('page 2'), hasLoadedPages: true }))).toBe(
      'fetch-next-page'
    );
  });

  it('refetches the first page when the FIRST page failed', () => {
    // react-query reports `hasNextPage: false` while `data` is undefined, so
    // there is no cursor to advance — `fetchNextPage` would be a dead button.
    expect(inboxRetryAction(source({ error: new Error('boom'), hasLoadedPages: false }))).toBe(
      'refetch'
    );
  });

  it('never touches a provider the user has not connected', () => {
    expect(
      inboxRetryAction(source({ enabled: false, error: new Error('boom'), hasLoadedPages: false }))
    ).toBe('none');
  });

  it('does not stack a second call on an in-flight page', () => {
    expect(
      inboxRetryAction(
        source({ error: new Error('page 2'), hasLoadedPages: true, isFetchingNextPage: true })
      )
    ).toBe('none');
  });
});
