const mockConstructed = jest.fn();
const mockRequest = jest.fn();
const mockListReviewComments = jest.fn();
const mockListReviews = jest.fn();
const mockPullsGet = jest.fn();
const mockGetReviewComment = jest.fn();
const mockCompareCommits = jest.fn();
const mockGetGitHubAppBotUserId = jest.fn(() => '4242');
const mockEgressForInstallation = jest.fn();

jest.mock('@octokit/rest', () => ({
  Octokit: jest.fn().mockImplementation((options: unknown) => {
    mockConstructed(options);
    return {
      request: (...args: unknown[]) => mockRequest(...args),
      pulls: {
        listReviewComments: (...args: unknown[]) => mockListReviewComments(...args),
        listReviews: (...args: unknown[]) => mockListReviews(...args),
        get: (...args: unknown[]) => mockPullsGet(...args),
        getReviewComment: (...args: unknown[]) => mockGetReviewComment(...args),
      },
      repos: {
        compareCommits: (...args: unknown[]) => mockCompareCommits(...args),
      },
    };
  }),
}));

jest.mock('@/lib/integrations/platforms/github/egress', () => ({
  gitHubEgressFetchForInstallation: (...args: unknown[]) => mockEgressForInstallation(...args),
}));

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  generateGitHubRepositoryInstallationToken: jest.fn().mockResolvedValue({
    token: 'installation-token',
    expires_at: '2099-01-01T00:00:00Z',
  }),
  fetchGitHubInstallationDetails: jest.fn().mockResolvedValue({
    permissions: { pull_requests: 'write' },
  }),
}));

jest.mock('@/lib/integrations/platforms/github/app-identity', () => {
  class GitHubAppIdentityError extends Error {
    readonly reason: string;

    constructor(reason: string) {
      super(reason);
      this.name = 'GitHubAppIdentityError';
      this.reason = reason;
    }
  }

  return {
    getGitHubAppBotUserId: () => mockGetGitHubAppBotUserId(),
    GitHubAppIdentityError,
  };
});

import {
  createGitHubThreadResolutionClient,
  readGitHubChangedPaths,
  readGitHubThreadResolutionState,
  recheckGitHubCandidate,
  resolveGitHubThread,
  selectGitHubCandidates,
} from './github-thread-resolution';
import {
  fetchGitHubInstallationDetails,
  generateGitHubRepositoryInstallationToken,
} from '@/lib/integrations/platforms/github/adapter';
import { GitHubAppIdentityError } from '@/lib/integrations/platforms/github/app-identity';

const PREVIOUS = 'a'.repeat(40);
const INTERMEDIATE = 'c'.repeat(40);
const PINNED = 'b'.repeat(40);

function thread(overrides: Record<string, unknown> = {}) {
  return {
    id: 'THREAD_1',
    isResolved: false,
    comments: {
      totalCount: 1,
      nodes: [{ fullDatabaseId: '900' }],
    },
    ...overrides,
  };
}

function comment(overrides: Record<string, unknown> = {}) {
  return {
    id: 900,
    pull_request_review_id: 7,
    path: 'src/a.ts',
    original_path: 'src/a.ts',
    line: 10,
    original_line: 10,
    position: 5,
    original_position: 5,
    updated_at: '2026-01-01T00:00:00Z',
    body: 'The tenant id is ignored.\nMore detail',
    user: { id: 4242, login: 'kilo[bot]', type: 'Bot' },
    ...overrides,
  };
}

function review(overrides: Record<string, unknown> = {}) {
  return { id: 7, state: 'COMMENTED', commit_id: PREVIOUS, ...overrides };
}

function threadPage(nodes: unknown[]) {
  return {
    data: {
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes,
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    },
  };
}

function mockThreads(nodes: unknown[]) {
  mockRequest.mockImplementation((_route: string, options: { query: string }) => {
    if (options.query.includes('PrResolutionReviewThreads')) return threadPage(nodes);
    if (options.query.includes('PrResolutionThreadNode')) {
      return { data: { data: { node: nodes[0] ?? null } } };
    }
    if (options.query.includes('ResolveFixedThread')) {
      return {
        data: {
          data: { resolveReviewThread: { thread: { id: 'THREAD_1', isResolved: true } } },
        },
      };
    }
    throw new Error('unexpected query');
  });
}

async function readState() {
  return readGitHubThreadResolutionState({
    installationId: 'inst-1',
    appType: 'standard',
    repositoryId: 123,
    integrationId: 'int-1',
    purpose: 'workflow',
    owner: 'o',
    repo: 'r',
    prNumber: 1,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockEgressForInstallation.mockReset().mockResolvedValue(null);
  mockPullsGet.mockResolvedValue({
    data: { state: 'open', merged: false, draft: false, head: { sha: PINNED } },
  });
  mockGetReviewComment.mockResolvedValue({ data: comment() });
  mockListReviewComments.mockResolvedValue({ data: [comment()] });
  mockListReviews.mockResolvedValue({ data: [review()] });
  mockThreads([thread()]);
});

describe('GitHub egress routing', () => {
  it('keeps the direct client when the installation has no egress route', async () => {
    await readState();

    expect(mockEgressForInstallation).toHaveBeenCalledWith('inst-1');
    expect(mockConstructed).toHaveBeenCalledWith({
      auth: 'installation-token',
      log: expect.any(Object),
    });
  });

  it('builds an egress client for an enrolled organization and never the plain client', async () => {
    const egress = async () => Response.json({});
    mockEgressForInstallation.mockResolvedValue(egress);

    await readState();

    expect(mockConstructed).toHaveBeenCalledWith({
      auth: 'installation-token',
      request: { fetch: egress },
      log: expect.any(Object),
    });
    expect(mockConstructed).not.toHaveBeenCalledWith({
      auth: 'installation-token',
      log: expect.any(Object),
    });
  });

  it('routes the resolve mutation through the egress client', async () => {
    const egress = async () => Response.json({});
    mockEgressForInstallation.mockResolvedValue(egress);

    await resolveGitHubThread({
      installationId: 'inst-1',
      appType: 'standard',
      repositoryId: 123,
      integrationId: 'int-1',
      purpose: 'workflow',
      threadId: 'THREAD_1',
    });

    expect(mockConstructed).toHaveBeenCalledWith({
      auth: 'installation-token',
      request: { fetch: egress },
      log: expect.any(Object),
    });
  });

  it('resolves the egress route while the installation token is minting', async () => {
    const egress = async () => Response.json({});
    mockEgressForInstallation.mockResolvedValue(egress);
    let resolveToken!: (value: unknown) => void;
    (generateGitHubRepositoryInstallationToken as jest.Mock).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveToken = resolve;
        })
    );

    const pending = createGitHubThreadResolutionClient({
      installationId: 'inst-1',
      appType: 'standard',
      repositoryId: 123,
      integrationId: 'int-1',
      purpose: 'workflow',
    });
    await Promise.resolve();

    expect(mockEgressForInstallation).toHaveBeenCalledWith('inst-1');
    expect(mockConstructed).not.toHaveBeenCalled();

    resolveToken({ token: 'installation-token', expires_at: '2099-01-01T00:00:00Z' });
    await pending;

    expect(mockConstructed).toHaveBeenCalledWith({
      auth: 'installation-token',
      request: { fetch: egress },
      log: expect.any(Object),
    });
  });

  it('binds the repository installation token to the integration and purpose', async () => {
    await createGitHubThreadResolutionClient({
      installationId: 'inst-1',
      appType: 'standard',
      repositoryId: 123,
      integrationId: 'int-1',
      purpose: 'code_review',
    });

    expect(generateGitHubRepositoryInstallationToken).toHaveBeenCalledWith(
      'inst-1',
      123,
      'standard',
      'int-1',
      'code_review'
    );
  });
});

describe('readGitHubThreadResolutionState', () => {
  it('fails closed before any provider call when the app identity is not verified', async () => {
    mockGetGitHubAppBotUserId.mockImplementationOnce(() => {
      throw new GitHubAppIdentityError('app_id_unknown');
    });

    await expect(readState()).rejects.toBeInstanceOf(GitHubAppIdentityError);
    expect(generateGitHubRepositoryInstallationToken).not.toHaveBeenCalled();
    expect(fetchGitHubInstallationDetails).not.toHaveBeenCalled();
    expect(mockRequest).not.toHaveBeenCalled();
  });
});

describe('selectGitHubCandidates', () => {
  it('selects an app-owned unresolved thread from a prior reviewed head', async () => {
    const state = await readState();
    const candidates = selectGitHubCandidates({
      state,
      currentHeadSha: PINNED,
      maxCandidates: 10,
    });

    expect(candidates).toEqual([
      {
        threadId: 'THREAD_1',
        rootCommentId: '900',
        path: 'src/a.ts',
        line: 10,
        issueExcerpt: 'The tenant id is ignored.',
        rootUpdatedAt: '2026-01-01T00:00:00Z',
        reviewedHeadSha: PREVIOUS,
      },
    ]);
  });

  it('selects an outdated thread through its original anchor', async () => {
    mockListReviewComments.mockResolvedValue({
      data: [comment({ position: null, line: null })],
    });
    const state = await readState();
    expect(selectGitHubCandidates({ state, currentHeadSha: PINNED, maxCandidates: 10 })).toEqual([
      expect.objectContaining({ path: 'src/a.ts', line: 10, reviewedHeadSha: PREVIOUS }),
    ]);
  });

  it('selects roots from an older review after an intermediate unfixed push', async () => {
    mockListReviewComments.mockResolvedValue({
      data: [
        comment({ id: 900, pull_request_review_id: 7 }),
        comment({ id: 901, pull_request_review_id: 8 }),
      ],
    });
    mockListReviews.mockResolvedValue({
      data: [review({ id: 7, commit_id: PREVIOUS }), review({ id: 8, commit_id: INTERMEDIATE })],
    });
    mockThreads([
      thread({ id: 'THREAD_1', comments: { totalCount: 1, nodes: [{ fullDatabaseId: '900' }] } }),
      thread({ id: 'THREAD_2', comments: { totalCount: 1, nodes: [{ fullDatabaseId: '901' }] } }),
    ]);

    const state = await readState();
    const candidates = selectGitHubCandidates({
      state,
      currentHeadSha: PINNED,
      maxCandidates: 10,
    });

    expect(candidates.map(candidate => candidate.reviewedHeadSha).sort()).toEqual([
      PREVIOUS,
      INTERMEDIATE,
    ]);
  });

  it('rejects a root from the head under review (concurrent run)', async () => {
    mockListReviews.mockResolvedValue({ data: [review({ commit_id: PINNED })] });
    const state = await readState();
    expect(selectGitHubCandidates({ state, currentHeadSha: PINNED, maxCandidates: 10 })).toEqual(
      []
    );
  });

  it('rejects a comment authored by another user', async () => {
    mockListReviewComments.mockResolvedValue({
      data: [comment({ user: { id: 99, login: 'human', type: 'User' } })],
    });
    const state = await readState();
    expect(selectGitHubCandidates({ state, currentHeadSha: PINNED, maxCandidates: 10 })).toEqual(
      []
    );
  });

  it('rejects a root from another app bot even when the login matches', async () => {
    mockListReviewComments.mockResolvedValue({
      data: [
        comment({
          user: { id: 367816113, login: 'kilo-code-local-dev[bot]', type: 'Bot' },
        }),
      ],
    });
    const state = await readState();
    expect(selectGitHubCandidates({ state, currentHeadSha: PINNED, maxCandidates: 10 })).toEqual(
      []
    );
  });

  it('selects nothing when the installation lacks pull-request write', async () => {
    (fetchGitHubInstallationDetails as jest.Mock).mockResolvedValueOnce({
      permissions: { pull_requests: 'read' },
    });
    const state = await readState();
    expect(state.canResolveThreads).toBe(false);
    expect(selectGitHubCandidates({ state, currentHeadSha: PINNED, maxCandidates: 10 })).toEqual(
      []
    );
  });

  it.each([
    ['resolved', thread({ isResolved: true })],
    [
      'has replies',
      thread({
        comments: { totalCount: 2, nodes: [{ fullDatabaseId: '900' }] },
      }),
    ],
  ])('rejects a thread that is %s', async (_label, node) => {
    mockThreads([node]);
    const state = await readState();
    expect(selectGitHubCandidates({ state, currentHeadSha: PINNED, maxCandidates: 10 })).toEqual(
      []
    );
  });

  it('caps the shortlist', async () => {
    const comments = Array.from({ length: 12 }, (_, index) => ({
      ...comment(),
      id: 900 + index,
    }));
    mockListReviewComments.mockResolvedValue({ data: comments });
    mockThreads(
      Array.from({ length: 12 }, (_, index) =>
        thread({
          id: `THREAD_${index}`,
          comments: { totalCount: 1, nodes: [{ fullDatabaseId: String(900 + index) }] },
        })
      )
    );
    const state = await readState();
    expect(
      selectGitHubCandidates({ state, currentHeadSha: PINNED, maxCandidates: 10 })
    ).toHaveLength(10);
  });
});

describe('recheckGitHubCandidate', () => {
  const candidate = {
    threadId: 'THREAD_1',
    rootCommentId: '900',
    path: 'src/a.ts',
    line: 10,
    issueExcerpt: 'The tenant id is ignored.',
    rootUpdatedAt: '2026-01-01T00:00:00Z',
    reviewedHeadSha: PREVIOUS,
  };

  function recheck(overrides: Record<string, unknown> = {}) {
    return recheckGitHubCandidate({
      installationId: 'inst-1',
      appType: 'standard',
      repositoryId: 123,
      integrationId: 'int-1',
      purpose: 'workflow',
      owner: 'o',
      repo: 'r',
      prNumber: 1,
      pinnedHeadSha: PINNED,
      candidate,
      expectedBotUserId: '4242',
      ...overrides,
    });
  }

  it('passes when the head, thread and root are unchanged', async () => {
    mockGetReviewComment.mockResolvedValue({ data: comment() });
    await expect(recheck()).resolves.toEqual({
      ok: true,
      threadId: 'THREAD_1',
      rootCommentId: '900',
    });
  });

  it('passes when a fix made the anchor outdated', async () => {
    mockGetReviewComment.mockResolvedValue({
      data: comment({ position: null, line: null }),
    });
    await expect(recheck()).resolves.toEqual({
      ok: true,
      threadId: 'THREAD_1',
      rootCommentId: '900',
    });
  });

  it('rejects a moved head', async () => {
    mockPullsGet.mockResolvedValue({
      data: { state: 'open', merged: false, head: { sha: 'd'.repeat(40) } },
    });
    await expect(recheck()).resolves.toEqual({ ok: false, reason: 'head_moved' });
  });

  it('rejects a thread that gained a reply', async () => {
    mockThreads([thread({ comments: { totalCount: 2, nodes: [{ fullDatabaseId: '900' }] } })]);
    await expect(recheck()).resolves.toEqual({ ok: false, reason: 'thread_replied' });
  });

  it('rejects an edited root', async () => {
    mockGetReviewComment.mockResolvedValue({
      data: comment({ updated_at: '2026-02-01T00:00:00Z' }),
    });
    await expect(recheck()).resolves.toEqual({ ok: false, reason: 'root_edited' });
  });

  it('rejects a root with no app ownership', async () => {
    mockGetReviewComment.mockResolvedValue({
      data: comment({ user: { id: 99, login: 'human', type: 'User' } }),
    });
    await expect(recheck()).resolves.toEqual({ ok: false, reason: 'not_app_owned' });
  });

  it('rejects a root written by another app bot with a matching-looking login', async () => {
    mockGetReviewComment.mockResolvedValue({
      data: comment({
        user: { id: 367816113, login: 'kilo-code-local-dev[bot]', type: 'Bot' },
      }),
    });
    await expect(recheck()).resolves.toEqual({ ok: false, reason: 'not_app_owned' });
  });

  it('reads the thread and root comment concurrently', async () => {
    let resolveThread: ((value: unknown) => void) | undefined;
    let resolveComment: ((value: unknown) => void) | undefined;
    mockRequest.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveThread = resolve;
        })
    );
    mockGetReviewComment.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveComment = resolve;
        })
    );

    const pending = recheck();
    for (let i = 0; i < 100 && (!resolveThread || !resolveComment); i += 1) {
      await Promise.resolve();
    }

    expect(resolveThread).toBeDefined();
    expect(resolveComment).toBeDefined();
    resolveThread?.({ data: { data: { node: thread() } } });
    resolveComment?.({ data: comment() });
    await expect(pending).resolves.toEqual({
      ok: true,
      threadId: 'THREAD_1',
      rootCommentId: '900',
    });
  });

  it('returns the thread rejection even when the root comment read fails', async () => {
    mockGetReviewComment.mockRejectedValue(new Error('404'));
    mockThreads([thread({ comments: { totalCount: 2, nodes: [{ fullDatabaseId: '900' }] } })]);

    await expect(recheck()).resolves.toEqual({ ok: false, reason: 'thread_replied' });
  });

  it('reuses a supplied client without minting installation auth', async () => {
    const client = await createGitHubThreadResolutionClient({
      installationId: 'inst-1',
      appType: 'standard',
      repositoryId: 123,
      integrationId: 'int-1',
      purpose: 'workflow',
    });
    (generateGitHubRepositoryInstallationToken as jest.Mock).mockClear();
    mockConstructed.mockClear();
    mockCompareCommits.mockResolvedValue({
      data: { status: 'ahead', files: [{ filename: 'src/a.ts' }] },
    });
    mockGetReviewComment.mockResolvedValue({ data: comment() });
    mockThreads([thread()]);

    await readGitHubChangedPaths({
      installationId: 'inst-1',
      appType: 'standard',
      repositoryId: 123,
      integrationId: 'int-1',
      purpose: 'workflow',
      owner: 'o',
      repo: 'r',
      baseSha: PREVIOUS,
      headSha: PINNED,
      client,
    });
    await expect(recheck({ client })).resolves.toEqual({
      ok: true,
      threadId: 'THREAD_1',
      rootCommentId: '900',
    });
    await resolveGitHubThread({
      installationId: 'inst-1',
      appType: 'standard',
      repositoryId: 123,
      integrationId: 'int-1',
      purpose: 'workflow',
      threadId: 'THREAD_1',
      client,
    });

    expect(generateGitHubRepositoryInstallationToken).not.toHaveBeenCalled();
    expect(mockConstructed).not.toHaveBeenCalled();
  });
});

describe('readGitHubChangedPaths', () => {
  it('returns the changed file set', async () => {
    mockCompareCommits.mockResolvedValue({
      data: {
        status: 'ahead',
        files: [{ filename: 'src/a.ts', previous_filename: 'src/old.ts' }],
      },
    });
    const paths = await readGitHubChangedPaths({
      installationId: 'inst-1',
      appType: 'standard',
      repositoryId: 123,
      integrationId: 'int-1',
      purpose: 'workflow',
      owner: 'o',
      repo: 'r',
      baseSha: PREVIOUS,
      headSha: PINNED,
    });
    expect(paths).toEqual(new Set(['src/a.ts', 'src/old.ts']));
  });

  it('returns null when the reviewed head is not an ancestor (force push)', async () => {
    mockCompareCommits.mockResolvedValue({
      data: {
        status: 'diverged',
        files: [{ filename: 'src/a.ts' }],
      },
    });
    await expect(
      readGitHubChangedPaths({
        installationId: 'inst-1',
        appType: 'standard',
        repositoryId: 123,
        integrationId: 'int-1',
        purpose: 'workflow',
        owner: 'o',
        repo: 'r',
        baseSha: PREVIOUS,
        headSha: PINNED,
      })
    ).resolves.toBeNull();
  });

  it('returns null when the comparison fails', async () => {
    mockCompareCommits.mockRejectedValue(new Error('404'));
    await expect(
      readGitHubChangedPaths({
        installationId: 'inst-1',
        appType: 'standard',
        repositoryId: 123,
        integrationId: 'int-1',
        purpose: 'workflow',
        owner: 'o',
        repo: 'r',
        baseSha: PREVIOUS,
        headSha: PINNED,
      })
    ).resolves.toBeNull();
  });
});

describe('resolveGitHubThread', () => {
  it('throws when GitHub does not confirm the mutation', async () => {
    mockRequest.mockResolvedValue({ data: { data: { resolveReviewThread: null } } });
    await expect(
      resolveGitHubThread({
        installationId: 'inst-1',
        appType: 'standard',
        repositoryId: 123,
        integrationId: 'int-1',
        purpose: 'workflow',
        threadId: 'THREAD_1',
      })
    ).rejects.toThrow('GitHub did not confirm the resolve mutation');
  });
});
