/**
 * @jest-environment node
 */
import { TRPCError } from '@trpc/server';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { isControlPlaneReadBudgetExceededError } from '@kilocode/web-shared/lib/trpc/control-plane-budget';
import type { User } from '@kilocode/db/schema';
import {
  INBOX_SEARCH_QUERY,
  githubPrReviewRouter,
  prLedgerResourceKey,
} from './github-pr-review-router';
import {
  CHECKS_MAX_PAGES,
  CHECKS_PAGE_SIZE,
  CONVERSATION_COMMENTS_MAX_BYTES,
  FILE_READ_MAX_BYTES,
  FILE_READ_TOO_LARGE_MESSAGE,
  REVIEW_THREADS_MAX_BYTES,
  REVIEW_THREADS_READ_TIMEOUT_MS,
} from '@/lib/github-pr-review/dtos';

const getGitHubUserAccessToken = jest.fn();

jest.mock('@/lib/integrations/platforms/github/user-token-client', () => ({
  getGitHubUserAccessToken: (...args: unknown[]) => getGitHubUserAccessToken(...args),
}));

// P1-A-08c: the PR operation ledger. The router admits / settles /
// marks-reconcile-pending through `@kilocode/db/operation-ledger`. Both it and
// `@kilocode/web-shared/lib/drizzle` are mocked so the ledger tests can assert admission, settle,
// replay, and reconcile orchestration without a database. The analytics
// identity comes from `ctx.user`, which carries no email here, so it falls
// back to the user id.
const mockAdmitOperation = jest.fn();
const mockSettleOperation = jest.fn();
const mockMarkReconcilePending = jest.fn();
const mockRecordOperationAcceptance = jest.fn();

jest.mock('@kilocode/db/operation-ledger', () => ({
  admitOperation: (...args: unknown[]) => mockAdmitOperation(...args),
  settleOperation: (...args: unknown[]) => mockSettleOperation(...args),
  markReconcilePending: (...args: unknown[]) => mockMarkReconcilePending(...args),
  recordOperationAcceptance: (...args: unknown[]) => mockRecordOperationAcceptance(...args),
}));

// The UGC Terms gate (`assertTermsAccepted`) reads `user_terms_acceptances`
// through `db.select(...).from(...).where(...).limit(1)`. The mock returns a
// single acceptance row by default so every PR write mutation passes the gate;
// tests that assert the missing-terms rejection override it to resolve [].
const mockTermsLookup = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => mockTermsLookup(),
        }),
      }),
    }),
  },
}));

// The retry wrapper invokes `createGitHubPrReviewOctokit(token)` to build the
// Octokit handed to the `call` callback. We mock the factory to capture the
// token and install per-token call/reject behavior, so we can assert that a
// 401 produced a rotate + retry without spinning up a real Octokit.
type OctokitMock = {
  __token: string;
  pulls: {
    merge: jest.Mock;
    createReview: jest.Mock;
    createReviewComment: jest.Mock;
    createReplyForReviewComment: jest.Mock;
    updateReviewComment: jest.Mock;
    deleteReviewComment: jest.Mock;
    getReviewComment: jest.Mock;
    getReview: jest.Mock;
    updateBranch: jest.Mock;
    listFiles: jest.Mock;
    get: jest.Mock;
  };
  git: { deleteRef: jest.Mock };
  issues: {
    createComment: jest.Mock;
    getComment: jest.Mock;
    updateComment: jest.Mock;
    deleteComment: jest.Mock;
  };
  repos: {
    get: jest.Mock;
    getContent: jest.Mock;
    getCombinedStatusForRef: jest.Mock;
  };
  checks: {
    listForRef: jest.Mock;
  };
  users: {
    getAuthenticated: jest.Mock;
  };
  request: jest.Mock;
};

const checkRunsFixture = [
  {
    name: 'ci',
    status: 'completed',
    conclusion: 'success',
    details_url: null,
    html_url: null,
    app: { name: 'CI' },
  },
];

const commitStatusesFixture = [
  {
    context: 'continuous-integration',
    state: 'success',
    target_url: null,
    updated_at: '2026-01-01T00:00:00Z',
  },
];

const tokenOctokits = new Map<string, OctokitMock>();

function buildOctokit(token: string): OctokitMock {
  const existing = tokenOctokits.get(token);
  if (existing) return existing;
  // listChecks reads each listing one page at a time. The defaults answer with
  // a single short page and no Link header, so a leg stops after page 1.
  const checks = {
    listForRef: jest.fn(async () => ({
      headers: {},
      data: { total_count: checkRunsFixture.length, check_runs: checkRunsFixture },
    })),
  };
  const octokit: OctokitMock = {
    __token: token,
    pulls: {
      merge: jest.fn(),
      createReview: jest.fn(),
      createReviewComment: jest.fn(),
      createReplyForReviewComment: jest.fn(),
      updateReviewComment: jest.fn(),
      deleteReviewComment: jest.fn(),
      getReviewComment: jest.fn(),
      getReview: jest.fn(),
      updateBranch: jest.fn(),
      listFiles: jest.fn(),
      get: jest.fn(),
    },
    git: { deleteRef: jest.fn() },
    issues: {
      createComment: jest.fn(),
      getComment: jest.fn(),
      updateComment: jest.fn(),
      deleteComment: jest.fn(),
    },
    repos: {
      get: jest.fn(),
      getContent: jest.fn(),
      getCombinedStatusForRef: jest.fn(async () => ({
        headers: {},
        data: {
          total_count: commitStatusesFixture.length,
          statuses: commitStatusesFixture,
        },
      })),
    },
    checks,
    users: { getAuthenticated: jest.fn() },
    request: jest.fn(),
  };
  tokenOctokits.set(token, octokit);
  return octokit;
}

const SAME_REPO_ID = 101;
const OTHER_REPO_ID = 202;

type PrGetFixture = {
  headRef: string;
  headSha: string;
  headRepoId: number;
  baseRepoId: number;
};

function mockPrGet(octokit: OctokitMock, fixture: PrGetFixture) {
  octokit.pulls.get.mockResolvedValueOnce({
    data: {
      head: { ref: fixture.headRef, sha: fixture.headSha, repo: { id: fixture.headRepoId } },
      base: { ref: 'main', repo: { id: fixture.baseRepoId } },
    },
  });
}

jest.mock('@/lib/github-pr-review/client', () => ({
  createGitHubPrReviewOctokit: (token: string) => buildOctokit(token),
  GITHUB_API_BASE_URL: 'https://api.github.com',
}));

let createCaller: any;

beforeAll(async () => {
  const mod = await import('./github-pr-review-router');
  createCaller = createCallerFactory(mod.githubPrReviewRouter);
});

function connected(token: string, authorizationId: string, credentialVersion: number) {
  return {
    status: 'connected' as const,
    credential: {
      token,
      expiresAtEpochMs: Date.now() + 3_600_000,
      githubLogin: 'octocat',
      authorizationId,
      credentialVersion,
    },
  };
}

const baseMergeInput = {
  owner: 'octocat',
  repo: 'hello',
  number: 1,
  method: 'squash' as const,
  deleteBranch: true,
  expectedHeadSha: 'a'.repeat(40),
  headRef: 'feature/x',
  isCrossRepo: false,
};

beforeEach(() => {
  jest.clearAllMocks();
  tokenOctokits.clear();
  getGitHubUserAccessToken.mockReset();
  mockTermsLookup.mockReset();
  mockTermsLookup.mockResolvedValue([{ id: 'terms-row-1' }]);
});

describe('githubPrReviewRouter.mergePullRequest', () => {
  it('skips the branch delete for a cross-repo head even when deleteBranch=true', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });

    const firstOctokit = buildOctokit('t1');
    // The server now derives same-repo from the fetched PR; this test
    // exercises the legacy `isCrossRepo: true` path which the server must
    // ignore in favor of its derived value. We make the fetched PR same-repo
    // and the `isCrossRepo: true` claim must NOT prevent the delete (see
    // the "legacy fields are accepted and ignored" test). To keep this
    // test's intent intact, we make the fetched PR cross-repo here.
    mockPrGet(firstOctokit, {
      headRef: 'feature/x',
      headSha: 'a'.repeat(40),
      headRepoId: OTHER_REPO_ID,
      baseRepoId: SAME_REPO_ID,
    });
    firstOctokit.pulls.merge.mockResolvedValueOnce({
      data: { merged: true, sha: 'mergedsha', message: 'PR merged' },
    });

    const result = await caller.mergePullRequest({ ...baseMergeInput, isCrossRepo: true });

    expect(result).toEqual({ merged: true, sha: 'mergedsha', branchDeleted: false });
    expect(firstOctokit.pulls.get).toHaveBeenCalledTimes(1);
    expect(firstOctokit.pulls.merge).toHaveBeenCalledTimes(1);
    expect(firstOctokit.git.deleteRef).not.toHaveBeenCalled();
  });

  it('skips the pre-merge PR read and branch delete when deleteBranch=false', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });

    const firstOctokit = buildOctokit('t1');
    firstOctokit.pulls.merge.mockResolvedValueOnce({
      data: { merged: true, sha: 'mergedsha', message: 'PR merged' },
    });

    const result = await caller.mergePullRequest({ ...baseMergeInput, deleteBranch: false });

    expect(result).toEqual({ merged: true, sha: 'mergedsha', branchDeleted: false });
    expect(firstOctokit.pulls.get).not.toHaveBeenCalled();
    expect(firstOctokit.pulls.merge).toHaveBeenCalledTimes(1);
    expect(firstOctokit.git.deleteRef).not.toHaveBeenCalled();
  });

  it('reports merged:false and skips branch delete when GitHub declines the merge', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });

    const firstOctokit = buildOctokit('t1');
    mockPrGet(firstOctokit, {
      headRef: 'feature/x',
      headSha: 'a'.repeat(40),
      headRepoId: SAME_REPO_ID,
      baseRepoId: SAME_REPO_ID,
    });
    firstOctokit.pulls.merge.mockResolvedValueOnce({
      data: { merged: false, sha: 'mergedsha', message: 'PR is not mergeable' },
    });

    const result = await caller.mergePullRequest({ ...baseMergeInput, deleteBranch: true });

    expect(result).toEqual({ merged: false, sha: 'mergedsha', branchDeleted: false });
    expect(firstOctokit.pulls.get).toHaveBeenCalledTimes(1);
    expect(firstOctokit.git.deleteRef).not.toHaveBeenCalled();
  });

  it('reports branchDeleted=true on a successful same-repo delete', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });

    const firstOctokit = buildOctokit('t1');
    mockPrGet(firstOctokit, {
      headRef: 'feature/x',
      headSha: 'a'.repeat(40),
      headRepoId: SAME_REPO_ID,
      baseRepoId: SAME_REPO_ID,
    });
    firstOctokit.pulls.merge.mockResolvedValueOnce({
      data: { merged: true, sha: 'mergedsha', message: 'PR merged' },
    });
    firstOctokit.git.deleteRef.mockResolvedValueOnce({ data: {} });

    const result = await caller.mergePullRequest({ ...baseMergeInput, isCrossRepo: false });

    expect(result).toEqual({ merged: true, sha: 'mergedsha', branchDeleted: true });
    expect(firstOctokit.git.deleteRef).toHaveBeenCalledWith({
      owner: 'octocat',
      repo: 'hello',
      ref: 'heads/feature/x',
    });
  });

  it('reports branchDeleteError but does not throw when deleteRef fails', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });

    const firstOctokit = buildOctokit('t1');
    mockPrGet(firstOctokit, {
      headRef: 'feature/x',
      headSha: 'a'.repeat(40),
      headRepoId: SAME_REPO_ID,
      baseRepoId: SAME_REPO_ID,
    });
    firstOctokit.pulls.merge.mockResolvedValueOnce({
      data: { merged: true, sha: 'mergedsha', message: 'PR merged' },
    });
    firstOctokit.git.deleteRef.mockRejectedValueOnce(
      Object.assign(new Error('Reference does not exist'), { status: 422 })
    );

    const result = await caller.mergePullRequest({ ...baseMergeInput, isCrossRepo: false });

    expect(result.merged).toBe(true);
    expect(result.branchDeleted).toBe(false);
    expect(typeof result.branchDeleteError).toBe('string');
  });
});

describe('githubPrReviewRouter.mergePullRequest P0-D-09 (spoofed headRef + cross-repo + sha fence)', () => {
  // P0-D-09: a caller can no longer pick which ref gets deleted by sending
  // a spoofed `headRef` (e.g. "main"). The server derives the head ref,
  // same-repo identity, and head sha from `octokit.pulls.get` and fences
  // `git.deleteRef` on those server-derived values. The legacy
  // `headRef` / `isCrossRepo` fields are still accepted on the wire for
  // backward compatibility with older shipped clients but have no effect.

  it('deletes the server-derived head ref and ignores a spoofed headRef in the payload', async () => {
    // Baseline-demonstrating assertion: pre-fix, the `headRef: "main"` we
    // send here would have been passed verbatim to `git.deleteRef` and
    // the default branch would have been deleted. Post-fix, the only ref
    // touched is the server-derived `heads/feature/x`.
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });

    const firstOctokit = buildOctokit('t1');
    mockPrGet(firstOctokit, {
      headRef: 'feature/x',
      headSha: 'a'.repeat(40),
      headRepoId: SAME_REPO_ID,
      baseRepoId: SAME_REPO_ID,
    });
    firstOctokit.pulls.merge.mockResolvedValueOnce({
      data: { merged: true, sha: 'mergedsha', message: 'PR merged' },
    });
    firstOctokit.git.deleteRef.mockResolvedValueOnce({ data: {} });

    const result = await caller.mergePullRequest({
      ...baseMergeInput,
      headRef: 'main', // spoofed — must be ignored
    });

    expect(result).toEqual({ merged: true, sha: 'mergedsha', branchDeleted: true });
    expect(firstOctokit.git.deleteRef).toHaveBeenCalledTimes(1);
    expect(firstOctokit.git.deleteRef).toHaveBeenCalledWith({
      owner: 'octocat',
      repo: 'hello',
      ref: 'heads/feature/x',
    });
    // Baseline assertion: the spoofed `main` ref never reaches `deleteRef`.
    expect(firstOctokit.git.deleteRef).not.toHaveBeenCalledWith(
      expect.objectContaining({ ref: 'heads/main' })
    );
  });

  it('does not delete any ref when the fetched PR is cross-repo (head.repo.id !== base.repo.id)', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });

    const firstOctokit = buildOctokit('t1');
    mockPrGet(firstOctokit, {
      headRef: 'feature/fork-branch',
      headSha: 'a'.repeat(40),
      headRepoId: OTHER_REPO_ID,
      baseRepoId: SAME_REPO_ID,
    });
    firstOctokit.pulls.merge.mockResolvedValueOnce({
      data: { merged: true, sha: 'mergedsha', message: 'PR merged' },
    });

    const result = await caller.mergePullRequest({ ...baseMergeInput, isCrossRepo: false });

    expect(result).toEqual({ merged: true, sha: 'mergedsha', branchDeleted: false });
    expect(firstOctokit.git.deleteRef).not.toHaveBeenCalled();
  });

  it('does not delete when the fetched head sha does not match expectedHeadSha', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });

    const firstOctokit = buildOctokit('t1');
    // The PR's real head sha moved since the caller rendered the merge
    // sheet; the caller's `expectedHeadSha` is stale.
    mockPrGet(firstOctokit, {
      headRef: 'feature/x',
      headSha: 'b'.repeat(40),
      headRepoId: SAME_REPO_ID,
      baseRepoId: SAME_REPO_ID,
    });
    firstOctokit.pulls.merge.mockResolvedValueOnce({
      data: { merged: true, sha: 'mergedsha', message: 'PR merged' },
    });

    const result = await caller.mergePullRequest({ ...baseMergeInput });

    expect(result).toEqual({ merged: true, sha: 'mergedsha', branchDeleted: false });
    expect(firstOctokit.git.deleteRef).not.toHaveBeenCalled();
  });

  it('still accepts a request that includes legacy headRef + isCrossRepo (no rejection)', async () => {
    // The schema must TOLERATE the legacy wire fields (older shipped
    // clients still send them). Even when the caller sends
    // `isCrossRepo: true`, the server derives same-repo from the fetched
    // PR and proceeds to delete when the PR is actually same-repo.
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });

    const firstOctokit = buildOctokit('t1');
    mockPrGet(firstOctokit, {
      headRef: 'feature/x',
      headSha: 'a'.repeat(40),
      headRepoId: SAME_REPO_ID,
      baseRepoId: SAME_REPO_ID,
    });
    firstOctokit.pulls.merge.mockResolvedValueOnce({
      data: { merged: true, sha: 'mergedsha', message: 'PR merged' },
    });
    firstOctokit.git.deleteRef.mockResolvedValueOnce({ data: {} });

    const result = await caller.mergePullRequest({
      ...baseMergeInput,
      headRef: 'feature/x',
      isCrossRepo: true, // legacy lie — must be ignored
    });

    // The server-derived same-repo identity wins; the delete proceeds on
    // the server-derived head ref.
    expect(result).toEqual({ merged: true, sha: 'mergedsha', branchDeleted: true });
    expect(firstOctokit.git.deleteRef).toHaveBeenCalledWith({
      owner: 'octocat',
      repo: 'hello',
      ref: 'heads/feature/x',
    });
  });

  it('accepts a request that OMITS the legacy headRef + isCrossRepo fields entirely (new wire)', async () => {
    // The new mobile wire drops `headRef` / `isCrossRepo` entirely. The
    // schema must accept the request and derive everything from the
    // fetched PR.
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });

    const firstOctokit = buildOctokit('t1');
    mockPrGet(firstOctokit, {
      headRef: 'feature/x',
      headSha: 'a'.repeat(40),
      headRepoId: SAME_REPO_ID,
      baseRepoId: SAME_REPO_ID,
    });
    firstOctokit.pulls.merge.mockResolvedValueOnce({
      data: { merged: true, sha: 'mergedsha', message: 'PR merged' },
    });
    firstOctokit.git.deleteRef.mockResolvedValueOnce({ data: {} });

    // Strip the legacy fields.
    const { headRef: _legacyHeadRef, isCrossRepo: _legacyIsCrossRepo, ...newWire } = baseMergeInput;
    void _legacyHeadRef;
    void _legacyIsCrossRepo;

    const result = await caller.mergePullRequest(newWire);

    expect(result).toEqual({ merged: true, sha: 'mergedsha', branchDeleted: true });
    expect(firstOctokit.git.deleteRef).toHaveBeenCalledWith({
      owner: 'octocat',
      repo: 'hello',
      ref: 'heads/feature/x',
    });
  });
});

describe('githubPrReviewRouter infinite-query inputs accept the tRPC direction field', () => {
  // tRPC's useInfiniteQuery integration injects `direction: 'forward'|'backward'`
  // into the procedure input. The inputs are `.strict()`, so without an explicit
  // `direction` field every page 400s (only reproducible end-to-end, since the
  // mobile client — not these unit callers — is what sends `direction`).
  it('listFiles accepts direction: "forward" and returns the page', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    buildOctokit('t1').pulls.listFiles.mockResolvedValueOnce({ data: [] });

    await expect(
      caller.listFiles({ owner: 'octocat', repo: 'hello', number: 1, direction: 'forward' })
    ).resolves.toMatchObject({ files: [] });
  });

  it('listFiles pages on when the REST response carries Link: rel="next"', async () => {
    // GitHub's own pagination signal decides, so a first page holding fewer
    // files than the page size still has a next cursor. The Files tab's
    // partial-load row depends on that cursor.
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    buildOctokit('t1').pulls.listFiles.mockResolvedValueOnce({
      data: [{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0 }],
      headers: {
        link: '<https://api.github.com/repos/octocat/hello/pulls/1/files?per_page=50&page=2>; rel="next"',
      },
    });

    await expect(
      caller.listFiles({ owner: 'octocat', repo: 'hello', number: 1, direction: 'forward' })
    ).resolves.toMatchObject({ nextCursor: 2 });
  });

  it('listReviewThreads accepts direction: "forward"', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    // First page carries both threads and conversation comments in one query.
    buildOctokit('t1').request.mockImplementation(
      async (_path: string, body: { query: string }) => {
        expect(body.query).toContain('@include(if: $includeConversation)');
        expect(body.query).not.toContain('PrReviewConversationComments');
        return {
          data: {
            data: {
              repository: {
                pullRequest: {
                  comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                  reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                },
              },
            },
          },
        };
      }
    );

    await expect(
      caller.listReviewThreads({ owner: 'octocat', repo: 'hello', number: 1, direction: 'forward' })
    ).resolves.toMatchObject({ threads: [], conversation: [], nextCursor: null });
  });

  it('listReviewThreads maps reactionGroups to non-zero DTO reactions only', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    buildOctokit('t1').request.mockImplementation(
      async (_path: string, body: { query: string }) => {
        if (body.query.includes('PrReviewConversationComments')) {
          return {
            data: {
              data: {
                repository: {
                  pullRequest: {
                    comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                  },
                },
              },
            },
          };
        }
        return {
          data: {
            data: {
              repository: {
                pullRequest: {
                  comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: 'PRRT_1',
                        isResolved: false,
                        isOutdated: false,
                        subjectType: 'LINE',
                        path: 'src/foo.ts',
                        line: 4,
                        startLine: null,
                        originalLine: 4,
                        originalStartLine: null,
                        diffSide: 'RIGHT',
                        comments: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [
                            {
                              databaseId: 11,
                              id: 'PRRC_11',
                              body: 'nit',
                              createdAt: '2024-01-01T00:00:00Z',
                              author: { login: 'octocat', avatarUrl: 'https://x/y.png' },
                              // Live schema: all group types present; zero-count filtered out.
                              reactionGroups: [
                                {
                                  content: 'THUMBS_UP',
                                  viewerHasReacted: true,
                                  reactors: { totalCount: 2 },
                                },
                                {
                                  content: 'THUMBS_DOWN',
                                  viewerHasReacted: false,
                                  reactors: { totalCount: 0 },
                                },
                                {
                                  content: 'LAUGH',
                                  viewerHasReacted: false,
                                  reactors: { totalCount: 0 },
                                },
                                {
                                  content: 'HOORAY',
                                  viewerHasReacted: false,
                                  reactors: { totalCount: 0 },
                                },
                                {
                                  content: 'CONFUSED',
                                  viewerHasReacted: false,
                                  reactors: { totalCount: 0 },
                                },
                                {
                                  content: 'HEART',
                                  viewerHasReacted: false,
                                  reactors: { totalCount: 1 },
                                },
                                {
                                  content: 'ROCKET',
                                  viewerHasReacted: false,
                                  reactors: { totalCount: 0 },
                                },
                                {
                                  content: 'EYES',
                                  viewerHasReacted: false,
                                  reactors: { totalCount: 0 },
                                },
                              ],
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
        };
      }
    );

    const result = await caller.listReviewThreads({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      direction: 'forward',
    });

    expect(result.threads).toHaveLength(1);
    expect(result.conversation).toEqual([]);
    expect(result.threads[0]?.comments[0]?.reactions).toEqual([
      { content: 'THUMBS_UP', count: 2, viewerHasReacted: true },
      { content: 'HEART', count: 1, viewerHasReacted: false },
    ]);
  });

  it('listReviewThreads maps first-comment diffHunk onto the thread DTO', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    buildOctokit('t1').request.mockImplementation(
      async (_path: string, body: { query: string }) => {
        if (body.query.includes('PrReviewConversationComments')) {
          return {
            data: {
              data: {
                repository: {
                  pullRequest: {
                    comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                  },
                },
              },
            },
          };
        }
        return {
          data: {
            data: {
              repository: {
                pullRequest: {
                  comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: 'PRRT_with_hunk',
                        isResolved: false,
                        isOutdated: false,
                        subjectType: 'LINE',
                        path: 'src/foo.ts',
                        line: 4,
                        startLine: null,
                        originalLine: 4,
                        originalStartLine: null,
                        diffSide: 'RIGHT',
                        comments: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [
                            {
                              databaseId: 21,
                              id: 'PRRC_21',
                              body: 'nit',
                              diffHunk: '@@ -1,2 +1,3 @@\n+added',
                              createdAt: '2024-01-01T00:00:00Z',
                              author: { login: 'octocat', avatarUrl: 'https://x/y.png' },
                              reactionGroups: [],
                            },
                          ],
                        },
                      },
                      {
                        id: 'PRRT_no_comments',
                        isResolved: false,
                        isOutdated: false,
                        subjectType: 'LINE',
                        path: 'src/bar.ts',
                        line: 1,
                        startLine: null,
                        originalLine: 1,
                        originalStartLine: null,
                        diffSide: 'RIGHT',
                        comments: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [],
                        },
                      },
                      {
                        id: 'PRRT_no_hunk',
                        isResolved: false,
                        isOutdated: false,
                        subjectType: 'LINE',
                        path: 'src/baz.ts',
                        line: 2,
                        startLine: null,
                        originalLine: 2,
                        originalStartLine: null,
                        diffSide: 'RIGHT',
                        comments: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [
                            {
                              databaseId: 22,
                              id: 'PRRC_22',
                              body: 'no hunk',
                              createdAt: '2024-01-01T00:00:00Z',
                              author: { login: 'octocat', avatarUrl: 'https://x/y.png' },
                              reactionGroups: [],
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
        };
      }
    );

    const result = await caller.listReviewThreads({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      direction: 'forward',
    });

    expect(result.threads).toHaveLength(3);
    expect(result.threads[0]?.diffHunk).toBe('@@ -1,2 +1,3 @@\n+added');
    expect(result.threads[1]?.diffHunk).toBeNull();
    expect(result.threads[2]?.diffHunk).toBeNull();
  });
});

describe('githubPrReviewRouter.listReviewThreads conversation comments', () => {
  const emptyThreads = {
    nodes: [] as unknown[],
    pageInfo: { hasNextPage: false, endCursor: null as string | null },
  };

  function conversationNode(overrides: {
    databaseId: number;
    id: string;
    body: string;
    createdAt?: string;
  }) {
    return {
      databaseId: overrides.databaseId,
      id: overrides.id,
      body: overrides.body,
      createdAt: overrides.createdAt ?? '2026-01-01T00:00:00Z',
      author: { login: 'alice', avatarUrl: 'https://avatars.example/alice' },
      reactionGroups: [
        { content: 'THUMBS_UP', viewerHasReacted: false, reactors: { totalCount: 1 } },
        { content: 'HEART', viewerHasReacted: false, reactors: { totalCount: 0 } },
      ],
    };
  }

  function mockGraphqlByOperation(
    octokit: OctokitMock,
    handlers: {
      threads?: (vars: Record<string, unknown>) => unknown;
      conversation?: (vars: Record<string, unknown>) => unknown;
      threadComments?: (vars: Record<string, unknown>) => unknown;
    }
  ) {
    octokit.request.mockImplementation(
      async (_path: string, body: { query: string; variables: Record<string, unknown> }) => {
        if (body.query.includes('query PrReviewConversationComments')) {
          const payload = handlers.conversation?.(body.variables) ?? {
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          };
          return {
            data: {
              data: { repository: { pullRequest: { comments: payload } } },
            },
          };
        }
        if (body.query.includes('query PrReviewThreadComments(')) {
          const payload = handlers.threadComments?.(body.variables) ?? {
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          };
          return {
            data: {
              data: { node: { comments: payload } },
            },
          };
        }
        if (body.query.includes('query PrReviewThreads')) {
          const payload = handlers.threads ? handlers.threads(body.variables) : emptyThreads;
          let comments: unknown = null;
          if (body.variables.includeConversation) {
            comments = handlers.conversation?.(body.variables) ?? {
              nodes: [],
              pageInfo: { hasNextPage: false, endCursor: null },
            };
          }
          return {
            data: {
              data: {
                repository: { pullRequest: { reviewThreads: payload, comments } },
              },
            },
          };
        }
        throw new Error(`unexpected GraphQL operation: ${body.query.slice(0, 80)}`);
      }
    );
  }

  it('returns mapped conversation comments on the first page in a single GraphQL request', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');
    mockGraphqlByOperation(octokit, {
      conversation: () => ({
        nodes: [conversationNode({ databaseId: 42, id: 'IC_42', body: 'top-level' })],
        pageInfo: { hasNextPage: false, endCursor: null },
      }),
    });

    const result = await caller.listReviewThreads({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
    });

    expect(result.conversation).toEqual([
      {
        commentId: 42,
        nodeId: 'IC_42',
        author: { login: 'alice', avatarUrl: 'https://avatars.example/alice' },
        bodyMarkdown: 'top-level',
        createdAt: '2026-01-01T00:00:00Z',
        reactions: [{ content: 'THUMBS_UP', count: 1, viewerHasReacted: false }],
      },
    ]);
    expect(result.threads).toEqual([]);
    expect(octokit.request).toHaveBeenCalledTimes(1);
    const [, requestBody] = octokit.request.mock.calls[0] as [
      string,
      { query: string; variables: Record<string, unknown> },
    ];
    expect(requestBody.query).toContain('@include(if: $includeConversation)');
    expect(requestBody.variables.includeConversation).toBe(true);
  });

  it('returns conversation: [] when the PR has no conversation comments', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    mockGraphqlByOperation(buildOctokit('t1'), {
      conversation: () => ({
        nodes: [],
        pageInfo: { hasNextPage: false, endCursor: null },
      }),
    });

    const result = await caller.listReviewThreads({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
    });

    expect(result.conversation).toEqual([]);
  });

  it('paginates conversation comments to completion across multiple pages', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    let conversationCalls = 0;
    mockGraphqlByOperation(buildOctokit('t1'), {
      conversation: vars => {
        conversationCalls += 1;
        if (vars.after == null) {
          return {
            nodes: [conversationNode({ databaseId: 1, id: 'IC_1', body: 'page-1' })],
            pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
          };
        }
        if (vars.after === 'cursor-1') {
          return {
            nodes: [conversationNode({ databaseId: 2, id: 'IC_2', body: 'page-2' })],
            pageInfo: { hasNextPage: false, endCursor: 'cursor-2' },
          };
        }
        throw new Error(`unexpected after cursor: ${String(vars.after)}`);
      },
    });

    const result = await caller.listReviewThreads({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
    });

    expect(conversationCalls).toBe(2);
    expect(result.conversation.map((c: { commentId: number }) => c.commentId)).toEqual([1, 2]);
  });

  it('truncates conversation comments after CONVERSATION_COMMENTS_MAX_PAGES', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    let conversationCalls = 0;
    mockGraphqlByOperation(buildOctokit('t1'), {
      conversation: () => {
        conversationCalls += 1;
        // Always report another page so the loop hits the hard cap.
        const pageIndex = conversationCalls;
        return {
          nodes: [
            conversationNode({
              databaseId: pageIndex,
              id: `IC_${pageIndex}`,
              body: `page-${pageIndex}`,
            }),
          ],
          pageInfo: {
            hasNextPage: true,
            endCursor: `cursor-${pageIndex}`,
          },
        };
      },
    });

    const result = await caller.listReviewThreads({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
    });

    // Cap is 5 pages (CONVERSATION_COMMENTS_MAX_PAGES); further pages are dropped.
    expect(conversationCalls).toBe(5);
    expect(result.conversation).toHaveLength(5);
    expect(result.conversation.map((c: { commentId: number }) => c.commentId)).toEqual([
      1, 2, 3, 4, 5,
    ]);
    expect(result.truncated).toBe(true);
    expect(result).not.toHaveProperty('threadCommentsTruncated');
  });

  it('marks the result truncated when the cap exhausted the conversation comments', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    let conversationCalls = 0;
    mockGraphqlByOperation(buildOctokit('t1'), {
      conversation: () => {
        conversationCalls += 1;
        // Always report another page so the loop hits the hard cap.
        const pageIndex = conversationCalls;
        return {
          nodes: [
            conversationNode({
              databaseId: pageIndex,
              id: `IC_${pageIndex}`,
              body: `page-${pageIndex}`,
            }),
          ],
          pageInfo: {
            hasNextPage: true,
            endCursor: `cursor-${pageIndex}`,
          },
        };
      },
    });

    const result = await caller.listReviewThreads({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
    });

    expect(conversationCalls).toBe(5);
    expect(result.truncated).toBe(true);
    expect(result).not.toHaveProperty('threadCommentsTruncated');
  });

  it('keeps no truncated key when the conversation completes under the cap', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    mockGraphqlByOperation(buildOctokit('t1'), {
      conversation: () => ({
        nodes: [conversationNode({ databaseId: 1, id: 'IC_1', body: 'only' })],
        pageInfo: { hasNextPage: false, endCursor: null },
      }),
    });

    const result = await caller.listReviewThreads({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
    });

    expect(result.conversation).toHaveLength(1);
    expect('truncated' in result).toBe(false);
    expect('threadCommentsTruncated' in result).toBe(false);
  });

  it('marks threadCommentsTruncated without truncating the conversation when a review thread hits the comment page cap', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    let threadCommentCalls = 0;
    mockGraphqlByOperation(buildOctokit('t1'), {
      threads: () => ({
        nodes: [
          {
            id: 'PRRT_1',
            isResolved: false,
            isOutdated: false,
            subjectType: 'LINE',
            path: 'src/foo.ts',
            line: 1,
            startLine: null,
            originalLine: 1,
            originalStartLine: null,
            diffSide: 'RIGHT',
            comments: {
              nodes: [conversationNode({ databaseId: 10, id: 'PRRC_10', body: 'page-0' })],
              pageInfo: { hasNextPage: true, endCursor: 'cursor-0' },
            },
          },
        ],
        pageInfo: { hasNextPage: false, endCursor: null },
      }),
      threadComments: () => {
        threadCommentCalls += 1;
        const databaseId = 10 + threadCommentCalls;
        return {
          nodes: [
            conversationNode({
              databaseId,
              id: `PRRC_${databaseId}`,
              body: `page-${threadCommentCalls}`,
            }),
          ],
          // Always report another page so the walk hits REVIEW_THREAD_COMMENTS_MAX_PAGES.
          pageInfo: { hasNextPage: true, endCursor: `cursor-${threadCommentCalls}` },
        };
      },
    });

    const result = await caller.listReviewThreads({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
    });

    // Initial page + 4 follow-up pages = REVIEW_THREAD_COMMENTS_MAX_PAGES (5).
    expect(threadCommentCalls).toBe(4);
    expect(result.threads[0]?.comments).toHaveLength(5);
    expect(result.threadCommentsTruncated).toBe(true);
    // Thread-comment truncation must not claim the issue-comment conversation was cut.
    expect('truncated' in result).toBe(false);
  });

  it('returns conversation: [] on a cursored page and does not issue PrReviewConversationComments', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');
    let conversationCalls = 0;
    mockGraphqlByOperation(octokit, {
      conversation: () => {
        conversationCalls += 1;
        return {
          nodes: [conversationNode({ databaseId: 99, id: 'IC_99', body: 'should-not-fetch' })],
          pageInfo: { hasNextPage: false, endCursor: null },
        };
      },
      threads: () => ({
        nodes: [],
        pageInfo: { hasNextPage: false, endCursor: null },
      }),
    });

    const result = await caller.listReviewThreads({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      cursor: 'Y3Vyc29yOnYyOpHOAAAAAA==',
    });

    expect(result.conversation).toEqual([]);
    expect(conversationCalls).toBe(0);
    const queries = octokit.request.mock.calls.map(
      (call: unknown[]) => (call[1] as { query: string }).query
    );
    expect(queries.some((q: string) => q.includes('PrReviewConversationComments'))).toBe(false);
    expect(queries.some((q: string) => q.includes('PrReviewThreads'))).toBe(true);
  });

  it('null-connection return shape includes conversation: [] via the builder', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');
    // Null pullRequest on PrReviewThreads → early null-connection path through the builder.
    octokit.request.mockImplementation(async (_path: string, body: { query: string }) => {
      if (body.query.includes('query PrReviewConversationComments')) {
        return {
          data: {
            data: {
              repository: {
                pullRequest: {
                  comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                },
              },
            },
          },
        };
      }
      if (body.query.includes('query PrReviewThreads')) {
        return {
          data: {
            data: { repository: { pullRequest: null } },
          },
        };
      }
      throw new Error(`unexpected GraphQL operation: ${body.query.slice(0, 80)}`);
    });

    const result = await caller.listReviewThreads({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
    });

    expect(result).toEqual({ threads: [], conversation: [], nextCursor: null });
  });

  it('fetches conversation comment follow-up pages when reviewThreads is null', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');
    let conversationCalls = 0;
    mockGraphqlByOperation(octokit, {
      threads: () => null,
      conversation: vars => {
        conversationCalls += 1;
        if (vars.after == null) {
          return {
            nodes: [conversationNode({ databaseId: 1, id: 'IC_1', body: 'page-1' })],
            pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
          };
        }
        if (vars.after === 'cursor-1') {
          return {
            nodes: [conversationNode({ databaseId: 2, id: 'IC_2', body: 'page-2' })],
            pageInfo: { hasNextPage: false, endCursor: 'cursor-2' },
          };
        }
        throw new Error(`unexpected after cursor: ${String(vars.after)}`);
      },
    });

    const result = await caller.listReviewThreads({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
    });

    expect(conversationCalls).toBe(2);
    expect(result.threads).toEqual([]);
    expect(result.conversation.map((c: { commentId: number }) => c.commentId)).toEqual([1, 2]);
    expect('truncated' in result).toBe(false);
  });
});

describe('githubPrReviewRouter.listReviewThreads review thread comment pagination', () => {
  function threadNode(
    id: string,
    databaseId: number,
    hasNextPage: boolean,
    endCursor: string | null
  ) {
    return {
      id,
      isResolved: false,
      isOutdated: false,
      subjectType: 'LINE',
      path: 'src/foo.ts',
      line: 4,
      startLine: null,
      originalLine: 4,
      originalStartLine: null,
      diffSide: 'RIGHT',
      comments: {
        pageInfo: { hasNextPage, endCursor },
        nodes: [
          {
            databaseId,
            id: `PRRC_${databaseId}`,
            body: `comment ${databaseId}`,
            diffHunk: '@@ -1 +1 @@',
            createdAt: '2024-01-01T00:00:00Z',
            author: { login: 'octocat', avatarUrl: 'https://x/y.png' },
            reactionGroups: [
              { content: 'THUMBS_UP', viewerHasReacted: false, reactors: { totalCount: 1 } },
            ],
          },
        ],
      },
    };
  }

  function followupComment(databaseId: number) {
    return {
      databaseId,
      id: `PRRC_${databaseId}`,
      body: `comment ${databaseId}`,
      createdAt: '2024-01-01T00:00:00Z',
      author: { login: 'octocat', avatarUrl: 'https://x/y.png' },
      reactionGroups: [
        { content: 'THUMBS_UP', viewerHasReacted: false, reactors: { totalCount: 1 } },
      ],
    };
  }

  it('batches overflow thread follow-ups and requests no follow-up for complete threads', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');
    const nodes = [
      threadNode('PRRT_complete', 1, false, null),
      ...Array.from({ length: 12 }, (_, index) =>
        threadNode(`PRRT_${index}`, 10 + index, true, `cursor_${index}`)
      ),
    ];

    octokit.request.mockImplementation(
      async (_path: string, body: { query: string; variables: Record<string, unknown> }) => {
        if (body.query.includes('query PrReviewConversationComments')) {
          return {
            data: {
              data: {
                repository: {
                  pullRequest: {
                    comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                  },
                },
              },
            },
          };
        }
        if (body.query.includes('query PrReviewThreads')) {
          return {
            data: {
              data: {
                repository: {
                  pullRequest: {
                    comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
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
        if (body.query.includes('PrReviewThreadCommentsBatch')) {
          const data: Record<string, unknown> = {};
          for (const key of Object.keys(body.variables)) {
            if (!key.startsWith('id')) continue;
            const aliasIndex = key.slice(2);
            const threadIndex = Number(String(body.variables[key]).replace('PRRT_', ''));
            data[`t${aliasIndex}`] = {
              comments: {
                nodes: [followupComment(1000 + threadIndex)],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            };
          }
          return { data: { data } };
        }
        throw new Error(`unexpected GraphQL operation: ${body.query.slice(0, 80)}`);
      }
    );

    const result = await caller.listReviewThreads({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
    });

    const threadRequests = octokit.request.mock.calls.filter((call: unknown[]) =>
      (call[1] as { query: string }).query.includes('query PrReviewThreads')
    );
    expect(threadRequests).toHaveLength(1);
    expect((threadRequests[0] as [string, { query: string }])[1].query).toContain(
      'comments(first: 10)'
    );

    const batchRequests = octokit.request.mock.calls.filter((call: unknown[]) =>
      (call[1] as { query: string }).query.includes('PrReviewThreadCommentsBatch')
    );
    // 12 overflow threads -> 3 batched requests (5 + 5 + 2), not one per thread.
    expect(batchRequests).toHaveLength(3);
    for (const call of octokit.request.mock.calls) {
      const args = call[1] as { request?: { signal?: unknown } };
      expect(args.request?.signal).toBeInstanceOf(AbortSignal);
    }

    expect(result.threads).toHaveLength(13);
    expect(result.threads[0]?.comments).toHaveLength(1);
    expect(result.threads[1]?.comments.map((c: { commentId: number }) => c.commentId)).toEqual([
      10, 1000,
    ]);
    expect(result.threads[1]?.diffHunk).toBe('@@ -1 +1 @@');
  });

  it('drops review thread comments past REVIEW_THREADS_MAX_BYTES and stops follow-up requests', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');
    let followUpRequests = 0;
    octokit.request.mockImplementation(async (_path: string, body: { query: string }) => {
      if (body.query.includes('query PrReviewConversationComments')) {
        return {
          data: {
            data: {
              repository: {
                pullRequest: {
                  comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                },
              },
            },
          },
        };
      }
      if (body.query.includes('query PrReviewThreadComments(')) {
        followUpRequests += 1;
        throw new Error('follow-up request should not be issued past the byte ceiling');
      }
      if (body.query.includes('query PrReviewThreads')) {
        return {
          data: {
            data: {
              repository: {
                pullRequest: {
                  comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                  reviewThreads: {
                    nodes: [
                      {
                        id: 'PRRT_oversized',
                        isResolved: false,
                        isOutdated: false,
                        subjectType: 'LINE',
                        path: 'src/foo.ts',
                        line: 4,
                        startLine: null,
                        originalLine: 4,
                        originalStartLine: null,
                        diffSide: 'RIGHT',
                        comments: {
                          pageInfo: { hasNextPage: true, endCursor: 'cursor_0' },
                          nodes: [
                            {
                              databaseId: 1,
                              id: 'PRRC_1',
                              body: 'x'.repeat(REVIEW_THREADS_MAX_BYTES),
                              diffHunk: '@@ -1 +1 @@',
                              createdAt: '2026-01-01T00:00:00Z',
                              author: { login: 'octocat', avatarUrl: 'https://x/y.png' },
                              reactionGroups: [],
                            },
                          ],
                        },
                      },
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            },
          },
        };
      }
      throw new Error(`unexpected GraphQL operation: ${body.query.slice(0, 80)}`);
    });

    const result = await caller.listReviewThreads({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
    });

    expect(followUpRequests).toBe(0);
    expect(result.threads).toHaveLength(1);
    expect(result.threads[0]?.comments).toEqual([]);
    expect(result.threadCommentsTruncated).toBe(true);
    expect('threadsTruncated' in result).toBe(false);
    expect('truncated' in result).toBe(false);
  });

  it('bounds a newline-heavy thread comment by its serialized JSON size', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');
    const escapedBody = '\n'.repeat(2_100_000);
    octokit.request.mockImplementation(async (_path: string, body: { query: string }) => {
      if (body.query.includes('query PrReviewConversationComments')) {
        return {
          data: {
            data: {
              repository: {
                pullRequest: {
                  comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                },
              },
            },
          },
        };
      }
      if (body.query.includes('query PrReviewThreads')) {
        return {
          data: {
            data: {
              repository: {
                pullRequest: {
                  comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                  reviewThreads: {
                    nodes: [
                      {
                        id: 'PRRT_escaped',
                        isResolved: false,
                        isOutdated: false,
                        subjectType: 'LINE',
                        path: 'src/foo.ts',
                        line: 4,
                        startLine: null,
                        originalLine: 4,
                        originalStartLine: null,
                        diffSide: 'RIGHT',
                        comments: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [
                            {
                              databaseId: 1,
                              id: 'PRRC_1',
                              body: escapedBody,
                              diffHunk: '@@ -1 +1 @@',
                              createdAt: '2026-01-01T00:00:00Z',
                              author: { login: 'octocat', avatarUrl: 'https://x/y.png' },
                              reactionGroups: [],
                            },
                          ],
                        },
                      },
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            },
          },
        };
      }
      throw new Error(`unexpected GraphQL operation: ${body.query.slice(0, 80)}`);
    });

    const result = await caller.listReviewThreads({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
    });

    expect(result.threads[0]?.comments).toEqual([]);
    expect(result.threadCommentsTruncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(
      REVIEW_THREADS_MAX_BYTES
    );
  });

  it('caps conversation comments at CONVERSATION_COMMENTS_MAX_BYTES and marks conversation truncation', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');
    let conversationCalls = 0;
    octokit.request.mockImplementation(async (_path: string, body: { query: string }) => {
      if (body.query.includes('query PrReviewConversationComments')) {
        throw new Error('conversation follow-up page should not be issued after byte truncation');
      }
      if (body.query.includes('query PrReviewThreads')) {
        conversationCalls += 1;
        return {
          data: {
            data: {
              repository: {
                pullRequest: {
                  comments: {
                    nodes: [
                      {
                        databaseId: 7,
                        id: 'IC_7',
                        body: 'x'.repeat(CONVERSATION_COMMENTS_MAX_BYTES),
                        createdAt: '2026-01-01T00:00:00Z',
                        author: { login: 'alice', avatarUrl: 'https://avatars.example/alice' },
                        reactionGroups: [],
                      },
                    ],
                    pageInfo: { hasNextPage: true, endCursor: 'cursor_1' },
                  },
                  reviewThreads: {
                    nodes: [],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            },
          },
        };
      }
      throw new Error(`unexpected GraphQL operation: ${body.query.slice(0, 80)}`);
    });

    const result = await caller.listReviewThreads({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
    });

    expect(conversationCalls).toBe(1);
    expect(result.conversation).toEqual([]);
    expect(result.truncated).toBe(true);
    expect('threadCommentsTruncated' in result).toBe(false);
  });

  it('shares REVIEW_THREADS_MAX_BYTES across conversation comments, diffHunks, and review comments', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');
    const conversationBody = 'c'.repeat(1_500_000);
    const diffHunk = 'd'.repeat(3_000_000);
    let followUpRequests = 0;
    octokit.request.mockImplementation(async (_path: string, body: { query: string }) => {
      if (body.query.includes('query PrReviewConversationComments')) {
        throw new Error('conversation follow-up should not be issued when page one is complete');
      }
      if (body.query.includes('query PrReviewThreadComments(')) {
        followUpRequests += 1;
        throw new Error('follow-up request should not be issued past the byte ceiling');
      }
      if (body.query.includes('query PrReviewThreads')) {
        return {
          data: {
            data: {
              repository: {
                pullRequest: {
                  comments: {
                    nodes: [
                      {
                        databaseId: 7,
                        id: 'IC_7',
                        body: conversationBody,
                        createdAt: '2026-01-01T00:00:00Z',
                        author: { login: 'alice', avatarUrl: 'https://avatars.example/alice' },
                        reactionGroups: [],
                      },
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                  reviewThreads: {
                    nodes: [
                      {
                        id: 'PRRT_shared',
                        isResolved: false,
                        isOutdated: false,
                        subjectType: 'LINE',
                        path: 'src/foo.ts',
                        line: 4,
                        startLine: null,
                        originalLine: 4,
                        originalStartLine: null,
                        diffSide: 'RIGHT',
                        comments: {
                          pageInfo: { hasNextPage: true, endCursor: 'cursor_0' },
                          nodes: [
                            {
                              databaseId: 1,
                              id: 'PRRC_1',
                              body: 'r'.repeat(500_000),
                              diffHunk,
                              createdAt: '2026-01-01T00:00:00Z',
                              author: { login: 'octocat', avatarUrl: 'https://x/y.png' },
                              reactionGroups: [],
                            },
                          ],
                        },
                      },
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            },
          },
        };
      }
      throw new Error(`unexpected GraphQL operation: ${body.query.slice(0, 80)}`);
    });

    const result = await caller.listReviewThreads({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
    });

    expect(followUpRequests).toBe(0);
    expect(result.conversation).toHaveLength(1);
    expect(result.threads).toHaveLength(1);
    expect(result.threads[0]?.comments).toEqual([]);
    expect(result.threads[0]?.diffHunk?.length).toBeLessThan(diffHunk.length);
    expect(result.threadCommentsTruncated).toBe(true);
    expect(result.threadsTruncated).toBe(true);
    expect('truncated' in result).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(
      REVIEW_THREADS_MAX_BYTES
    );
  });

  it('flags metadata truncation without thread comment truncation when only thread metadata exceeds the byte ceiling', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');
    const oversizedPath = 'p'.repeat(REVIEW_THREADS_MAX_BYTES + 100_000);
    octokit.request.mockImplementation(async (_path: string, body: { query: string }) => {
      if (body.query.includes('query PrReviewConversationComments')) {
        return {
          data: {
            data: {
              repository: {
                pullRequest: {
                  comments: {
                    nodes: [],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            },
          },
        };
      }
      if (body.query.includes('query PrReviewThreads')) {
        return {
          data: {
            data: {
              repository: {
                pullRequest: {
                  comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                  reviewThreads: {
                    nodes: [
                      {
                        id: 'PRRT_metadata',
                        isResolved: false,
                        isOutdated: false,
                        subjectType: 'LINE',
                        path: oversizedPath,
                        line: 4,
                        startLine: null,
                        originalLine: 4,
                        originalStartLine: null,
                        diffSide: 'RIGHT',
                        comments: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [],
                        },
                      },
                      {
                        id: 'PRRT_over_budget',
                        isResolved: false,
                        isOutdated: false,
                        subjectType: 'LINE',
                        path: 'src/other.ts',
                        line: 8,
                        startLine: null,
                        originalLine: 8,
                        originalStartLine: null,
                        diffSide: 'RIGHT',
                        comments: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [],
                        },
                      },
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            },
          },
        };
      }
      throw new Error(`unexpected GraphQL operation: ${body.query.slice(0, 80)}`);
    });

    const result = await caller.listReviewThreads({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
    });

    expect(result.threads).toHaveLength(1);
    expect(result.threads[0]?.comments).toEqual([]);
    expect(result.threads[0]?.path).not.toBe(oversizedPath);
    expect(Buffer.byteLength(result.threads[0]?.path ?? '', 'utf8')).toBeLessThanOrEqual(
      REVIEW_THREADS_MAX_BYTES
    );
    expect(result.threadsTruncated).toBe(true);
    expect('threadCommentsTruncated' in result).toBe(false);
    expect('truncated' in result).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(
      REVIEW_THREADS_MAX_BYTES
    );
  });

  it('answers non-mobile callers with the typed retryable read-budget error at the deadline', async () => {
    jest.useFakeTimers();
    try {
      getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
      const caller = createCaller({ user: { id: 'user-1' } as User });
      const octokit = buildOctokit('t1');
      octokit.request.mockImplementation(() => new Promise(() => {}));

      let caught: unknown;
      const promise = caller
        .listReviewThreads({ owner: 'octocat', repo: 'hello', number: 1 })
        .catch((error: unknown) => {
          caught = error;
        });
      await jest.advanceTimersByTimeAsync(REVIEW_THREADS_READ_TIMEOUT_MS + 1_000);
      await promise;

      expect(isControlPlaneReadBudgetExceededError(caught)).toBe(true);
      expect(caught).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Review threads took too long to load. Try again.',
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('runs conversation and thread-comment follow-up legs concurrently and aborts the sibling on rejection', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');
    let threadFollowUpStarted = false;
    let threadsSignalAborted = false;
    octokit.request.mockImplementation(
      async (_path: string, body: { query: string; request?: { signal?: AbortSignal } }) => {
        if (body.query.includes('query PrReviewThreads')) {
          return {
            data: {
              data: {
                repository: {
                  pullRequest: {
                    comments: {
                      nodes: [],
                      pageInfo: { hasNextPage: true, endCursor: 'conv-cursor' },
                    },
                    reviewThreads: {
                      nodes: [
                        {
                          id: 'PRRT_1',
                          isResolved: false,
                          isOutdated: false,
                          subjectType: 'LINE',
                          path: 'src/foo.ts',
                          line: 1,
                          startLine: null,
                          originalLine: 1,
                          originalStartLine: null,
                          diffSide: 'RIGHT',
                          comments: {
                            nodes: [
                              {
                                databaseId: 10,
                                id: 'PRRC_10',
                                body: 'initial',
                                createdAt: '2026-01-01T00:00:00Z',
                                author: { login: 'octocat', avatarUrl: 'https://x/y.png' },
                                reactionGroups: [],
                              },
                            ],
                            pageInfo: { hasNextPage: true, endCursor: 'thread-cursor' },
                          },
                        },
                      ],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                  },
                },
              },
            },
          };
        }
        if (body.query.includes('query PrReviewConversationComments')) {
          throw new TRPCError({ code: 'BAD_GATEWAY', message: 'conversation failed' });
        }
        if (body.query.includes('query PrReviewThreadComments(')) {
          threadFollowUpStarted = true;
          const signal = body.request?.signal;
          return new Promise((_resolve, reject) => {
            const onAbort = () => {
              threadsSignalAborted = true;
              reject(signal?.reason ?? new Error('aborted'));
            };
            if (signal?.aborted) onAbort();
            else signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
        throw new Error(`unexpected GraphQL operation: ${body.query.slice(0, 80)}`);
      }
    );

    await expect(
      caller.listReviewThreads({ owner: 'octocat', repo: 'hello', number: 1 })
    ).rejects.toMatchObject({ code: 'BAD_GATEWAY', message: 'conversation failed' });
    expect(threadFollowUpStarted).toBe(true);
    expect(threadsSignalAborted).toBe(true);
  });

  it('re-clamps review threads when conversation follow-up pages grow the shared byte budget', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');
    const initialThreadComment = 'r'.repeat(800_000);
    const followUpThreadComment = 's'.repeat(100_000);
    const diffHunk = 'd'.repeat(3_000_000);
    octokit.request.mockImplementation(async (_path: string, body: { query: string }) => {
      if (body.query.includes('query PrReviewThreads')) {
        return {
          data: {
            data: {
              repository: {
                pullRequest: {
                  comments: {
                    nodes: [
                      {
                        databaseId: 7,
                        id: 'IC_7',
                        body: 'top-level',
                        createdAt: '2026-01-01T00:00:00Z',
                        author: { login: 'alice', avatarUrl: 'https://avatars.example/alice' },
                        reactionGroups: [],
                      },
                    ],
                    pageInfo: { hasNextPage: true, endCursor: 'conv-1' },
                  },
                  reviewThreads: {
                    nodes: [
                      {
                        id: 'PRRT_shared',
                        isResolved: false,
                        isOutdated: false,
                        subjectType: 'LINE',
                        path: 'src/foo.ts',
                        line: 4,
                        startLine: null,
                        originalLine: 4,
                        originalStartLine: null,
                        diffSide: 'RIGHT',
                        comments: {
                          pageInfo: { hasNextPage: true, endCursor: 'tc-1' },
                          nodes: [
                            {
                              databaseId: 1,
                              id: 'PRRC_1',
                              body: initialThreadComment,
                              diffHunk,
                              createdAt: '2026-01-01T00:00:00Z',
                              author: { login: 'octocat', avatarUrl: 'https://x/y.png' },
                              reactionGroups: [],
                            },
                          ],
                        },
                      },
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            },
          },
        };
      }
      if (body.query.includes('query PrReviewConversationComments')) {
        return {
          data: {
            data: {
              repository: {
                pullRequest: {
                  comments: {
                    nodes: [
                      {
                        databaseId: 8,
                        id: 'IC_8',
                        body: 'c'.repeat(1_500_000),
                        createdAt: '2026-01-01T00:00:00Z',
                        author: { login: 'alice', avatarUrl: 'https://avatars.example/alice' },
                        reactionGroups: [],
                      },
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            },
          },
        };
      }
      if (body.query.includes('query PrReviewThreadComments(')) {
        return {
          data: {
            data: {
              node: {
                comments: {
                  nodes: [
                    {
                      databaseId: 2,
                      id: 'PRRC_2',
                      body: followUpThreadComment,
                      createdAt: '2026-01-01T00:00:00Z',
                      author: { login: 'octocat', avatarUrl: 'https://x/y.png' },
                      reactionGroups: [],
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        };
      }
      throw new Error(`unexpected GraphQL operation: ${body.query.slice(0, 80)}`);
    });

    const result = await caller.listReviewThreads({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
    });

    expect(result.conversation).toHaveLength(2);
    expect(result.threads).toHaveLength(1);
    expect(result.threads[0]?.diffHunk?.length).toBeLessThan(diffHunk.length);
    expect(result.threads[0]?.comments).toEqual([]);
    expect(result.threadsTruncated).toBe(true);
    expect(result.threadCommentsTruncated).toBe(true);
    expect('truncated' in result).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(
      REVIEW_THREADS_MAX_BYTES
    );
  });

  it('answers a spent mobile budget retryably before asking GitHub', async () => {
    const caller = createCaller({
      user: { id: 'user-1' } as User,
      controlPlaneStartedAt: performance.now() - 9_900,
    });

    await expect(
      caller.listReviewThreads({ owner: 'octocat', repo: 'hello', number: 1 })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Review threads took too long to load. Try again.',
    });

    expect(getGitHubUserAccessToken).not.toHaveBeenCalled();
  });
});

describe('githubPrReviewRouter.listInbox', () => {
  const inboxNode = (overrides: Record<string, unknown> = {}) => ({
    number: 1,
    title: 'Fix the thing',
    isDraft: false,
    updatedAt: '2026-01-01T00:00:00Z',
    author: { login: 'octocat', avatarUrl: 'https://avatars.example/octocat.png' },
    repository: { name: 'hello', owner: { login: 'octocat' } },
    ...overrides,
  });

  function mockSearch(octokit: OctokitMock, search: unknown) {
    octokit.request.mockResolvedValueOnce({
      data: { data: { search } },
    });
  }

  it('answers a spent mobile budget retryably before asking GitHub', async () => {
    const caller = createCaller({
      user: { id: 'user-1' } as User,
      controlPlaneStartedAt: performance.now() - 9_900,
    });
    const octokit = buildOctokit('t1');

    await expect(caller.listInbox({ direction: 'forward' })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Your review inbox took too long to load. Try again.',
    });

    expect(octokit.request).not.toHaveBeenCalled();
    expect(getGitHubUserAccessToken).not.toHaveBeenCalled();
  });

  it('answers a stalled inbox read retryably for a caller with no mobile budget', async () => {
    jest.useFakeTimers();
    try {
      getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
      const caller = createCaller({ user: { id: 'user-1' } as User });
      buildOctokit('t1').request.mockImplementation(() => new Promise(() => {}));

      let caught: unknown;
      void caller.listInbox({ direction: 'forward' }).catch((error: unknown) => {
        caught = error;
      });
      await jest.advanceTimersByTimeAsync(REVIEW_THREADS_READ_TIMEOUT_MS + 1_000);

      expect(isControlPlaneReadBudgetExceededError(caught)).toBe(true);
      expect(caught).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Your review inbox took too long to load. Try again.',
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('maps search nodes to inbox items and returns nextCursor from pageInfo', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    mockSearch(buildOctokit('t1'), {
      pageInfo: { hasNextPage: true, endCursor: 'CURSOR_1' },
      nodes: [inboxNode()],
    });

    const result = await caller.listInbox({ direction: 'forward' });

    expect(result).toEqual({
      items: [
        {
          owner: 'octocat',
          repo: 'hello',
          number: 1,
          title: 'Fix the thing',
          author: { login: 'octocat', avatarUrl: 'https://avatars.example/octocat.png' },
          isDraft: false,
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
      nextCursor: 'CURSOR_1',
    });
  });

  it('returns nextCursor: null when hasNextPage is false', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    mockSearch(buildOctokit('t1'), {
      pageInfo: { hasNextPage: false, endCursor: 'CURSOR_2' },
      nodes: [inboxNode()],
    });

    const result = await caller.listInbox({ direction: 'forward' });

    expect(result.nextCursor).toBeNull();
    expect(result.items).toHaveLength(1);
  });

  it('drops a node missing repository fields instead of throwing', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    mockSearch(buildOctokit('t1'), {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        // A non-PullRequest node: GraphQL returns it as `{}` (no fragment match).
        { number: 1, title: 'orphan' },
        inboxNode(),
        inboxNode({ repository: null }),
      ],
    });

    const result = await caller.listInbox({ direction: 'forward' });

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ owner: 'octocat', repo: 'hello', number: 1 });
  });

  it('drops a null node and a node missing number, returning the rest of the page', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    mockSearch(buildOctokit('t1'), {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        // GitHub types `search.nodes` as `[SearchResultItem]`, so an element
        // can be null; the mapper must drop it, not throw.
        null,
        // A node missing `number` alone has no identity and must be dropped.
        inboxNode({ number: undefined }),
        inboxNode(),
      ],
    });

    const result = await caller.listInbox({ direction: 'forward' });

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ owner: 'octocat', repo: 'hello', number: 1 });
  });

  it('returns { items: [], nextCursor: null } for a null connection', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    mockSearch(buildOctokit('t1'), null);

    const result = await caller.listInbox({ direction: 'forward' });

    expect(result).toEqual({ items: [], nextCursor: null });
  });

  it('passes the server-fixed search string and page size as GraphQL variables', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');
    mockSearch(octokit, { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] });

    await caller.listInbox({ direction: 'forward' });

    const call = octokit.request.mock.calls[0] as unknown[];
    const body = call[1] as {
      query: string;
      variables: { q: string; first: number; after: string | null };
    };
    expect(body.query).toContain('query PrReviewInbox');
    expect(body.variables.q).toBe(INBOX_SEARCH_QUERY);
    expect(body.variables.first).toBe(25);
    expect(body.variables.after).toBeNull();
  });

  it('rejects an extra q field (input is .strict())', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });

    await expect(
      caller.listInbox({ q: 'is:pr author:me', direction: 'forward' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('surfaces a GraphQL errors[] FORBIDDEN as a tRPC FORBIDDEN', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    buildOctokit('t1').request.mockResolvedValueOnce({
      data: { data: null, errors: [{ type: 'FORBIDDEN', message: 'no access' }] },
    });

    await expect(caller.listInbox({ direction: 'forward' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('rotates the credential and retries once on a raw 401', async () => {
    getGitHubUserAccessToken
      .mockResolvedValueOnce(connected('t1', 'auth_1', 1))
      .mockResolvedValueOnce(connected('t2', 'auth_1', 2));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    const t2Octokit = buildOctokit('t2');
    t1Octokit.request.mockRejectedValueOnce({ status: 401, message: 'gone' });
    mockSearch(t2Octokit, { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] });

    const result = await caller.listInbox({ direction: 'forward' });

    expect(result).toEqual({ items: [], nextCursor: null });
    expect(t1Octokit.request).toHaveBeenCalledTimes(1);
    expect(t2Octokit.request).toHaveBeenCalledTimes(1);
    expect(t2Octokit.__token).toBe('t2');
  });
});

describe('githubPrReviewRouter.getPullRequest and listChecks parallel legs (P2-GH-44b)', () => {
  const overviewPrData = {
    number: 1,
    title: 'Fix the thing',
    body: 'body',
    user: { login: 'octocat', avatar_url: 'https://avatars.example/octocat.png' },
    state: 'open',
    draft: false,
    merged: false,
    base: { ref: 'main', repo: { full_name: 'octocat/hello' } },
    head: { ref: 'feature/x', sha: 'a'.repeat(40), repo: { full_name: 'octocat/hello' } },
    node_id: 'PR_1',
    commits: 3,
    changed_files: 2,
    additions: 10,
    deletions: 4,
    mergeable: true,
    mergeable_state: 'clean',
    auto_merge: null,
    created_at: '2026-03-01T12:00:00Z',
    updated_at: '2026-03-02T09:30:00Z',
  };

  const overviewRepoData = {
    allow_merge_commit: true,
    allow_squash_merge: true,
    allow_rebase_merge: false,
    allow_auto_merge: true,
    delete_branch_on_merge: true,
    allow_update_branch: true,
    permissions: { push: true, admin: false, maintain: false },
  };

  const overviewGraphQlData = {
    repository: { pullRequest: { reviewDecision: 'APPROVED' } },
    viewer: { login: 'octocat' },
  };

  function mockOverview(octokit: OctokitMock, graphQl: unknown = overviewGraphQlData) {
    octokit.pulls.get.mockResolvedValueOnce({ data: overviewPrData });
    octokit.repos.get.mockResolvedValueOnce({ data: overviewRepoData });
    octokit.request.mockResolvedValueOnce({ data: { data: graphQl } });
  }

  // Polls an assertion until it passes or the timeout elapses. Used to wait for
  // the async `call` callback (which starts after the token fetch microtask) to
  // have kicked off its legs before asserting ordering.
  async function waitFor(assertion: () => void, timeoutMs = 1000): Promise<void> {
    const start = Date.now();
    for (;;) {
      try {
        assertion();
        return;
      } catch {
        if (Date.now() - start > timeoutMs) {
          assertion();
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
  }

  it('getPullRequest starts repos.get and the GraphQL leg before pulls.get resolves', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');

    let resolvePulls!: (value: unknown) => void;
    octokit.pulls.get.mockReturnValueOnce(
      new Promise(resolve => {
        resolvePulls = resolve;
      })
    );
    octokit.repos.get.mockResolvedValueOnce({ data: overviewRepoData });
    octokit.request.mockResolvedValueOnce({ data: { data: overviewGraphQlData } });

    const resultPromise = caller.getPullRequest({ owner: 'octocat', repo: 'hello', number: 1 });

    await waitFor(() => expect(octokit.pulls.get).toHaveBeenCalledTimes(1));

    // The other two legs were already started before pulls.get resolved.
    expect(octokit.repos.get).toHaveBeenCalledTimes(1);
    expect(octokit.request).toHaveBeenCalledTimes(1);

    resolvePulls({ data: overviewPrData });

    await expect(resultPromise).resolves.toMatchObject({ number: 1, title: 'Fix the thing' });
  });

  it('listChecks starts both listing walks before either first page resolves', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');

    let resolveChecks!: (value: unknown) => void;
    octokit.checks.listForRef.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveChecks = resolve;
        })
    );

    const resultPromise = caller.listChecks({ owner: 'octocat', repo: 'hello', ref: 'heads/main' });

    await waitFor(() => expect(octokit.checks.listForRef).toHaveBeenCalledTimes(1));

    // The commit-status walk asked for its first page before the check-run
    // page resolved.
    expect(octokit.repos.getCombinedStatusForRef).toHaveBeenCalledTimes(1);

    resolveChecks({
      headers: {},
      data: { total_count: checkRunsFixture.length, check_runs: checkRunsFixture },
    });

    await expect(resultPromise).resolves.toMatchObject({
      rollup: { total: 2, success: 2, failure: 0, pending: 0, skipped: 0 },
    });
  });

  it('surfaces the repos.get error when repos.get rejects and the GraphQL leg rejects later (no unhandled rejection)', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');

    octokit.pulls.get.mockResolvedValueOnce({ data: overviewPrData });
    octokit.repos.get.mockRejectedValueOnce({ status: 404, message: 'repo not found' });
    let rejectGraphQl!: (reason: unknown) => void;
    octokit.request.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectGraphQl = reject;
      })
    );

    const resultPromise = caller.getPullRequest({ owner: 'octocat', repo: 'hello', number: 1 });

    await waitFor(() => expect(octokit.repos.get).toHaveBeenCalledTimes(1));

    // The GraphQL leg rejects after repos.get already rejected.
    rejectGraphQl({ status: 401, message: 'gone' });

    await expect(resultPromise).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('rotates the credential and retries once on a raw 401 from pulls.get', async () => {
    getGitHubUserAccessToken
      .mockResolvedValueOnce(connected('t1', 'auth_1', 1))
      .mockResolvedValueOnce(connected('t2', 'auth_1', 2));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    const t2Octokit = buildOctokit('t2');

    t1Octokit.pulls.get.mockRejectedValueOnce({ status: 401, message: 'gone' });
    mockOverview(t2Octokit);

    const result = await caller.getPullRequest({ owner: 'octocat', repo: 'hello', number: 1 });

    expect(result).toMatchObject({ number: 1, title: 'Fix the thing' });
    expect(t1Octokit.pulls.get).toHaveBeenCalledTimes(1);
    expect(t2Octokit.pulls.get).toHaveBeenCalledTimes(1);
    expect(t2Octokit.__token).toBe('t2');
  });

  it('degrades the GraphQL enrichment to a null reviewDecision when the GraphQL leg fails with a non-401 error', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');

    octokit.pulls.get.mockResolvedValueOnce({ data: overviewPrData });
    octokit.repos.get.mockResolvedValueOnce({ data: overviewRepoData });
    octokit.request.mockRejectedValueOnce(new Error('graphql 5xx'));

    const result = await caller.getPullRequest({ owner: 'octocat', repo: 'hello', number: 1 });

    expect(result.reviewDecision).toBeNull();
    expect(result.repo.viewerLogin).toBeNull();
    expect(result.number).toBe(1);
  });
});

describe('githubPrReviewRouter.listChecks page ceiling', () => {
  function filledCheckRun(name: string) {
    return {
      name,
      status: 'completed',
      conclusion: 'success',
      details_url: null,
      html_url: null,
      app: { name: 'CI' },
    };
  }

  function nextPageHeader(page: number) {
    return { link: `<https://api.github.com/...?page=${page + 1}>; rel="next"` };
  }

  function fullCheckRunsPage(page: number) {
    return {
      data: {
        total_count: CHECKS_PAGE_SIZE,
        check_runs: Array.from({ length: CHECKS_PAGE_SIZE }, (_, index) =>
          filledCheckRun(`run-${page}-${index}`)
        ),
      },
      headers: nextPageHeader(page),
    };
  }

  function fullStatusesPage(page: number) {
    return {
      data: {
        total_count: CHECKS_PAGE_SIZE * (CHECKS_MAX_PAGES + 1),
        statuses: Array.from({ length: CHECKS_PAGE_SIZE }, (_, index) => ({
          context: `context-${page}-${index}`,
          state: 'success',
          target_url: null,
          updated_at: '2026-01-01T00:00:00Z',
        })),
      },
      headers: nextPageHeader(page),
    };
  }

  it('caps both listing walks and reports a partial result', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');

    octokit.checks.listForRef.mockImplementation(async params => {
      expect(params.per_page).toBe(CHECKS_PAGE_SIZE);
      return fullCheckRunsPage(params.page);
    });
    octokit.repos.getCombinedStatusForRef.mockImplementation(async params =>
      fullStatusesPage(params.page)
    );

    const result = await caller.listChecks({ owner: 'octocat', repo: 'hello', ref: 'heads/main' });

    expect(octokit.checks.listForRef).toHaveBeenCalledTimes(CHECKS_MAX_PAGES);
    expect(octokit.repos.getCombinedStatusForRef).toHaveBeenCalledTimes(CHECKS_MAX_PAGES);
    const expectedPages = Array.from({ length: CHECKS_MAX_PAGES }, (_, index) => index + 1);
    expect(octokit.checks.listForRef.mock.calls.map(([params]) => params.page)).toEqual(
      expectedPages
    );
    expect(result.truncated).toBe(true);
    expect(result.checkRuns).toHaveLength(CHECKS_PAGE_SIZE * CHECKS_MAX_PAGES * 2);
    expect(result.rollup.total).toBe(CHECKS_PAGE_SIZE * CHECKS_MAX_PAGES * 2);
  });

  it('keeps the frozen result shape for a ref under the ceiling', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');

    octokit.checks.listForRef.mockImplementation(async params => ({
      data: {
        total_count: 3,
        check_runs: Array.from({ length: 3 }, (_, index) =>
          filledCheckRun(`run-${params.page}-${index}`)
        ),
      },
      // A short page with no next link: the listing ends here.
      headers: {},
    }));

    const result = await caller.listChecks({ owner: 'octocat', repo: 'hello', ref: 'heads/main' });

    expect(octokit.checks.listForRef).toHaveBeenCalledTimes(1);
    expect(result.truncated).toBeUndefined();
    expect(Object.keys(result).sort()).toEqual(['checkRuns', 'rollup']);
    expect(result.checkRuns).toHaveLength(4);
  });

  it('uses page length when the response has no next link', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');

    octokit.checks.listForRef.mockImplementation(async params => ({
      data: {
        total_count: CHECKS_PAGE_SIZE,
        check_runs: Array.from({ length: CHECKS_PAGE_SIZE }, (_, index) =>
          filledCheckRun(`run-${params.page}-${index}`)
        ),
      },
      headers: {},
    }));

    const result = await caller.listChecks({ owner: 'octocat', repo: 'hello', ref: 'heads/main' });

    expect(octokit.checks.listForRef).toHaveBeenCalledTimes(CHECKS_MAX_PAGES);
    expect(result.truncated).toBe(true);
  });

  it('continues after a short page that carries a next link', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');

    octokit.checks.listForRef.mockImplementation(async params => ({
      data: {
        total_count: 2,
        check_runs: [filledCheckRun(`run-${params.page}`)],
      },
      headers: params.page === 1 ? nextPageHeader(params.page) : {},
    }));

    const result = await caller.listChecks({ owner: 'octocat', repo: 'hello', ref: 'heads/main' });

    expect(octokit.checks.listForRef.mock.calls.map(([params]) => params.page)).toEqual([1, 2]);
    expect(result.checkRuns).toHaveLength(3);
    expect(result.truncated).toBeUndefined();
  });

  it('marks a partial result when the status listing reaches its page budget', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');

    octokit.repos.getCombinedStatusForRef.mockImplementation(async params =>
      fullStatusesPage(params.page)
    );

    const result = await caller.listChecks({ owner: 'octocat', repo: 'hello', ref: 'heads/main' });

    expect(octokit.checks.listForRef).toHaveBeenCalledTimes(1);
    expect(octokit.repos.getCombinedStatusForRef).toHaveBeenCalledTimes(CHECKS_MAX_PAGES);
    expect(result.truncated).toBe(true);
    expect(result.rollup.total).toBe(1 + CHECKS_PAGE_SIZE * CHECKS_MAX_PAGES);
  });

  it('fetches the advertised remaining check-run pages in parallel and keeps page order', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');
    const pending = new Map<number, () => void>();
    octokit.checks.listForRef.mockImplementation(async params => {
      if (params.page === 1) {
        return {
          data: {
            total_count: CHECKS_PAGE_SIZE * 3,
            check_runs: [filledCheckRun('run-1')],
          },
          headers: {
            link: '<https://api.github.com/...?page=2>; rel="next", <https://api.github.com/...?page=3>; rel="last"',
          },
        };
      }
      return new Promise(resolve => {
        pending.set(params.page, () =>
          resolve({
            data: {
              total_count: CHECKS_PAGE_SIZE * 3,
              check_runs: [filledCheckRun(`run-${params.page}`)],
            },
            headers: {},
          })
        );
      });
    });

    const resultPromise = caller.listChecks({
      owner: 'octocat',
      repo: 'hello',
      ref: 'heads/main',
    });
    for (let attempt = 0; attempt < 100 && pending.size < 2; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    expect([...pending.keys()].sort()).toEqual([2, 3]);

    // Resolve page 3 first; the response still keeps page order.
    pending.get(3)?.();
    pending.get(2)?.();
    const result = await resultPromise;

    expect(octokit.checks.listForRef.mock.calls.map(([params]) => params.page)).toEqual([1, 2, 3]);
    expect(result.checkRuns.slice(0, 3).map((run: { name: string }) => run.name)).toEqual([
      'run-1',
      'run-2',
      'run-3',
    ]);
    expect(result.truncated).toBeUndefined();
  });

  it('falls back to sequential paging when page 1 has no last-page hint', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');

    octokit.checks.listForRef.mockImplementation(async params => {
      if (params.page === 1) {
        return {
          data: { total_count: 1, check_runs: [filledCheckRun('run-1')] },
          headers: nextPageHeader(1),
        };
      }
      if (params.page === 2) {
        return {
          data: { total_count: 1, check_runs: [filledCheckRun('run-2')] },
          headers: {},
        };
      }
      throw new Error(`unexpected page ${params.page}`);
    });

    const result = await caller.listChecks({ owner: 'octocat', repo: 'hello', ref: 'heads/main' });

    expect(octokit.checks.listForRef.mock.calls.map(([params]) => params.page)).toEqual([1, 2]);
    expect(result.truncated).toBeUndefined();
    expect(result.checkRuns.map((run: { name: string }) => run.name)).toEqual([
      'run-1',
      'run-2',
      'continuous-integration',
    ]);
  });

  it('continues sequentially when the advertised last page has a next link', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');

    octokit.checks.listForRef.mockImplementation(async params => {
      if (params.page === 1) {
        return {
          data: {
            total_count: CHECKS_PAGE_SIZE * 3,
            check_runs: [filledCheckRun('run-1')],
          },
          headers: {
            link: '<https://api.github.com/...?page=2>; rel="next", <https://api.github.com/...?page=3>; rel="last"',
          },
        };
      }
      if (params.page === 3) {
        return {
          data: {
            total_count: CHECKS_PAGE_SIZE * 3,
            check_runs: [filledCheckRun('run-3')],
          },
          headers: nextPageHeader(3),
        };
      }
      if (params.page === 4) {
        return {
          data: {
            total_count: CHECKS_PAGE_SIZE * 3,
            check_runs: [filledCheckRun('run-4')],
          },
          headers: {},
        };
      }
      return {
        data: {
          total_count: CHECKS_PAGE_SIZE * 3,
          check_runs: [filledCheckRun(`run-${params.page}`)],
        },
        headers: {},
      };
    });

    const result = await caller.listChecks({ owner: 'octocat', repo: 'hello', ref: 'heads/main' });

    expect(octokit.checks.listForRef.mock.calls.map(([params]) => params.page)).toEqual([
      1, 2, 3, 4,
    ]);
    expect(result.truncated).toBeUndefined();
    expect(result.checkRuns.slice(0, 4).map((run: { name: string }) => run.name)).toEqual([
      'run-1',
      'run-2',
      'run-3',
      'run-4',
    ]);
  });

  it('does not mark truncated when the advertised final page has no next link', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');

    octokit.checks.listForRef.mockImplementation(async params => {
      if (params.page === 1) {
        return {
          data: {
            total_count: CHECKS_PAGE_SIZE * (CHECKS_MAX_PAGES + 1),
            check_runs: [filledCheckRun('run-1')],
          },
          headers: {
            link: `<https://api.github.com/...?page=2>; rel="next", <https://api.github.com/...?page=${CHECKS_MAX_PAGES + 1}>; rel="last"`,
          },
        };
      }
      return {
        data: {
          total_count: CHECKS_PAGE_SIZE * (CHECKS_MAX_PAGES + 1),
          check_runs: [filledCheckRun(`run-${params.page}`)],
        },
        headers: params.page === CHECKS_MAX_PAGES ? {} : nextPageHeader(params.page),
      };
    });

    const result = await caller.listChecks({ owner: 'octocat', repo: 'hello', ref: 'heads/main' });

    expect(octokit.checks.listForRef).toHaveBeenCalledTimes(CHECKS_MAX_PAGES);
    expect(result.truncated).toBeUndefined();
    expect(result.checkRuns).toHaveLength(CHECKS_MAX_PAGES + 1);
  });

  it('marks truncated when the advertised final page still has a next link', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');

    octokit.checks.listForRef.mockImplementation(async params => {
      if (params.page === 1) {
        return {
          data: {
            total_count: CHECKS_PAGE_SIZE * CHECKS_MAX_PAGES,
            check_runs: [filledCheckRun('run-1')],
          },
          headers: nextPageHeader(1),
        };
      }
      return {
        data: {
          total_count: CHECKS_PAGE_SIZE * CHECKS_MAX_PAGES,
          check_runs: [filledCheckRun(`run-${params.page}`)],
        },
        headers: params.page === CHECKS_MAX_PAGES ? nextPageHeader(params.page) : {},
      };
    });

    const result = await caller.listChecks({ owner: 'octocat', repo: 'hello', ref: 'heads/main' });

    expect(octokit.checks.listForRef).toHaveBeenCalledTimes(CHECKS_MAX_PAGES);
    expect(result.truncated).toBe(true);
  });

  it('rethrows the first rejected parallel page in page order without unhandled rejections', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const octokit = buildOctokit('t1');
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      octokit.checks.listForRef.mockImplementation(async params => {
        if (params.page === 1) {
          return {
            data: {
              total_count: CHECKS_PAGE_SIZE * 3,
              check_runs: [filledCheckRun('run-1')],
            },
            headers: {
              link: '<https://api.github.com/...?page=2>; rel="next", <https://api.github.com/...?page=3>; rel="last"',
            },
          };
        }
        if (params.page === 2) {
          await new Promise(resolve => setTimeout(resolve, 10));
          throw { status: 404, message: 'page 2 failed' };
        }
        throw { status: 500, message: 'page 3 failed' };
      });

      await expect(
        caller.listChecks({ owner: 'octocat', repo: 'hello', ref: 'heads/main' })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('githubPrReviewRouter mutations go through withGitHubUserTokenRetry', () => {
  it('rotates the credential and retries on a raw 401', async () => {
    getGitHubUserAccessToken
      .mockResolvedValueOnce(connected('t1', 'auth_1', 1))
      .mockResolvedValueOnce(connected('t2', 'auth_1', 2));
    const caller = createCaller({ user: { id: 'user-1' } as User });

    // Pre-create the two octokits the wrapper will hand to the call callback.
    const t1Octokit = buildOctokit('t1');
    const t2Octokit = buildOctokit('t2');
    t1Octokit.pulls.createReviewComment.mockRejectedValueOnce({ status: 401, message: 'gone' });
    t2Octokit.pulls.createReviewComment.mockResolvedValueOnce({
      data: { id: 77, node_id: 'N_77' },
    });

    const result = await caller.createReviewComment({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      body: 'hi',
      path: 'src/foo.ts',
      line: 4,
      side: 'RIGHT',
      commitSha: '0'.repeat(40),
    });

    expect(result).toEqual({ commentId: 77, nodeId: 'N_77' });
    expect(t1Octokit.pulls.createReviewComment).toHaveBeenCalledTimes(1);
    expect(t2Octokit.pulls.createReviewComment).toHaveBeenCalledTimes(1);
    // The second call uses the rotated token's octokit, confirming the rotate.
    expect(t2Octokit.__token).toBe('t2');
  });

  it('classifies a non-401 raw error as CONFLICT (e.g. 409 stale head)', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });

    const t1Octokit = buildOctokit('t1');
    // The server now fetches the PR first to derive head ref / same-repo /
    // head sha; the actual merge call is the one that 409s here.
    mockPrGet(t1Octokit, {
      headRef: 'feature/x',
      headSha: 'a'.repeat(40),
      headRepoId: SAME_REPO_ID,
      baseRepoId: SAME_REPO_ID,
    });
    t1Octokit.pulls.merge.mockRejectedValueOnce({
      status: 409,
      message: 'Head branch was modified',
    });

    await expect(
      caller.mergePullRequest({ ...baseMergeInput, isCrossRepo: true })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    // Only the initial fetch — no rotate, since the error was not 401.
    expect(getGitHubUserAccessToken).toHaveBeenCalledTimes(1);
  });
});

describe('githubPrReviewRouter.updateComment / deleteComment', () => {
  const updateCommentInput = {
    owner: 'octocat',
    repo: 'hello',
    number: 1,
    commentId: 77,
    kind: 'review' as const,
    body: 'edited',
  };

  /**
   * Stubs the own-comment guard's two reads: the target comment's author and
   * the credential's own viewer identity. `authorLogin` defaults to the viewer,
   * so a test that wants the guard to refuse passes another login.
   */
  function mockCommentOwnership(
    octokit: OctokitMock,
    kind: 'review' | 'conversation',
    options: { authorLogin?: string | null; viewerLogin?: string } = {}
  ) {
    const authorLogin = options.authorLogin === undefined ? 'octocat' : options.authorLogin;
    const comment = {
      data: { id: 77, node_id: 'N_77', user: authorLogin === null ? null : { login: authorLogin } },
    };
    if (kind === 'review') {
      octokit.pulls.getReviewComment.mockResolvedValueOnce(comment);
    } else {
      octokit.issues.getComment.mockResolvedValueOnce(comment);
    }
    octokit.users.getAuthenticated.mockResolvedValueOnce({
      data: { login: options.viewerLogin ?? 'octocat' },
    });
  }

  it('updateComment kind review calls pulls.updateReviewComment with the REST field names', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    mockCommentOwnership(t1Octokit, 'review');
    t1Octokit.pulls.updateReviewComment.mockResolvedValueOnce({
      data: { id: 77, node_id: 'N_77', body: 'edited' },
    });

    const result = await caller.updateComment(updateCommentInput);

    expect(result).toEqual({ commentId: 77, nodeId: 'N_77', body: 'edited' });
    expect(t1Octokit.pulls.updateReviewComment).toHaveBeenCalledWith({
      owner: 'octocat',
      repo: 'hello',
      comment_id: 77,
      body: 'edited',
    });
    expect(t1Octokit.issues.updateComment).not.toHaveBeenCalled();
  });

  it('updateComment kind conversation calls issues.updateComment', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    mockCommentOwnership(t1Octokit, 'conversation');
    t1Octokit.issues.updateComment.mockResolvedValueOnce({
      data: { id: 88, node_id: 'N_88', body: 'edited' },
    });

    const result = await caller.updateComment({ ...updateCommentInput, kind: 'conversation' });

    expect(result).toEqual({ commentId: 88, nodeId: 'N_88', body: 'edited' });
    expect(t1Octokit.issues.updateComment).toHaveBeenCalledWith({
      owner: 'octocat',
      repo: 'hello',
      comment_id: 77,
      body: 'edited',
    });
    expect(t1Octokit.pulls.updateReviewComment).not.toHaveBeenCalled();
  });

  it('deleteComment kind review calls pulls.deleteReviewComment and reports deleted', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    mockCommentOwnership(t1Octokit, 'review');
    t1Octokit.pulls.deleteReviewComment.mockResolvedValueOnce({ data: {} });

    const result = await caller.deleteComment({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      commentId: 77,
      kind: 'review',
    });

    expect(result).toEqual({ commentId: 77, deleted: true });
    expect(t1Octokit.pulls.deleteReviewComment).toHaveBeenCalledWith({
      owner: 'octocat',
      repo: 'hello',
      comment_id: 77,
    });
    expect(t1Octokit.issues.deleteComment).not.toHaveBeenCalled();
  });

  it('deleteComment kind conversation calls issues.deleteComment', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    mockCommentOwnership(t1Octokit, 'conversation');
    t1Octokit.issues.deleteComment.mockResolvedValueOnce({ data: {} });

    const result = await caller.deleteComment({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      commentId: 77,
      kind: 'conversation',
    });

    expect(result).toEqual({ commentId: 77, deleted: true });
    expect(t1Octokit.issues.deleteComment).toHaveBeenCalledWith({
      owner: 'octocat',
      repo: 'hello',
      comment_id: 77,
    });
    expect(t1Octokit.pulls.deleteReviewComment).not.toHaveBeenCalled();
  });

  it('maps a 403 from the provider to FORBIDDEN', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    mockCommentOwnership(t1Octokit, 'review');
    t1Octokit.pulls.updateReviewComment.mockRejectedValueOnce({
      status: 403,
      message: 'Resource not accessible by integration',
    });

    await expect(caller.updateComment(updateCommentInput)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('treats a 404 on delete as success when the PR is still reachable (idempotent delete)', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    // The guard's comment read 404s as well (the comment is already gone).
    // That is not an ownership verdict, so the idempotent-delete path decides.
    t1Octokit.pulls.getReviewComment.mockRejectedValueOnce({ status: 404, message: 'Not Found' });
    t1Octokit.users.getAuthenticated.mockResolvedValueOnce({ data: { login: 'octocat' } });
    t1Octokit.pulls.deleteReviewComment.mockRejectedValueOnce({
      status: 404,
      message: 'Not Found',
    });
    // The 404 only proves the comment is gone once the PR read shows the repo
    // is reachable — GitHub 404s a missing PR / missing App access the same way.
    t1Octokit.pulls.get.mockResolvedValueOnce({ data: { id: 1 } });

    const result = await caller.deleteComment({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      commentId: 77,
      kind: 'review',
    });

    expect(result).toEqual({ commentId: 77, deleted: true });
    expect(t1Octokit.pulls.get).toHaveBeenCalledWith({
      owner: 'octocat',
      repo: 'hello',
      pull_number: 1,
    });
  });

  it('surfaces NOT_FOUND when the delete 404s and the PR is not reachable', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.issues.getComment.mockRejectedValueOnce({ status: 404, message: 'Not Found' });
    t1Octokit.users.getAuthenticated.mockResolvedValueOnce({ data: { login: 'octocat' } });
    t1Octokit.issues.deleteComment.mockRejectedValueOnce({
      status: 404,
      message: 'Not Found',
    });
    // Same provider status for a missing PR / repo the App cannot see: that is
    // a real failure, not an already-deleted comment.
    t1Octokit.pulls.get.mockRejectedValueOnce({ status: 404, message: 'Not Found' });

    await expect(
      caller.deleteComment({
        owner: 'octocat',
        repo: 'hello',
        number: 1,
        commentId: 77,
        kind: 'conversation',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('does not call the PR read when the delete succeeds', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    mockCommentOwnership(t1Octokit, 'conversation');
    t1Octokit.issues.deleteComment.mockResolvedValueOnce({ data: {} });

    await caller.deleteComment({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      commentId: 77,
      kind: 'conversation',
    });

    expect(t1Octokit.pulls.get).not.toHaveBeenCalled();
  });

  // The "own comment" rule is enforced server-side, not only by the mobile
  // row: a caller that skips the app must not write over another author's
  // comment through a bare comment id.
  it('refuses to edit another author’s comment and writes nothing', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    mockCommentOwnership(t1Octokit, 'review', { authorLogin: 'someone-else' });

    await expect(caller.updateComment(updateCommentInput)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'You can only edit or delete your own comments.',
    });

    expect(t1Octokit.users.getAuthenticated).toHaveBeenCalledTimes(1);
    expect(t1Octokit.pulls.updateReviewComment).not.toHaveBeenCalled();
  });

  it('refuses to delete another author’s comment and writes nothing', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    mockCommentOwnership(t1Octokit, 'conversation', { authorLogin: 'someone-else' });

    await expect(
      caller.deleteComment({
        owner: 'octocat',
        repo: 'hello',
        number: 1,
        commentId: 77,
        kind: 'conversation',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(t1Octokit.issues.deleteComment).not.toHaveBeenCalled();
  });

  it('accepts the viewer’s own comment when the login differs only in case', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    mockCommentOwnership(t1Octokit, 'review', { authorLogin: 'OctoCat' });
    t1Octokit.pulls.updateReviewComment.mockResolvedValueOnce({
      data: { id: 77, node_id: 'N_77', body: 'edited' },
    });

    await expect(caller.updateComment(updateCommentInput)).resolves.toEqual({
      commentId: 77,
      nodeId: 'N_77',
      body: 'edited',
    });
  });

  it('refuses a comment whose author account is gone', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    mockCommentOwnership(t1Octokit, 'review', { authorLogin: null });

    await expect(caller.updateComment(updateCommentInput)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });

    expect(t1Octokit.pulls.updateReviewComment).not.toHaveBeenCalled();
  });

  it('lets the edit proceed when the guard read 404s and surfaces the provider NOT_FOUND', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    // A missing comment is not an ownership verdict: the edit still runs and
    // reports the provider 404, which the edit surface renders as terminal.
    t1Octokit.pulls.getReviewComment.mockRejectedValueOnce({ status: 404, message: 'Not Found' });
    t1Octokit.users.getAuthenticated.mockResolvedValueOnce({ data: { login: 'octocat' } });
    t1Octokit.pulls.updateReviewComment.mockRejectedValueOnce({
      status: 404,
      message: 'Not Found',
    });

    await expect(caller.updateComment(updateCommentInput)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    expect(t1Octokit.pulls.updateReviewComment).toHaveBeenCalledTimes(1);
  });
});

// `submitReview` is a representative batch mutation — a quick smoke test that
// the comments[] payload is forwarded verbatim, complementing the builder
// unit tests.
describe('githubPrReviewRouter.submitReview', () => {
  it('forwards the comments[] payload to pulls.createReview', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });

    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.createReview.mockResolvedValueOnce({
      data: { id: 99, node_id: 'N_99', state: 'PENDING' },
    });

    const result = await caller.submitReview({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      event: 'REQUEST_CHANGES',
      body: 'see comments',
      commitSha: '0'.repeat(40),
      comments: [{ path: 'src/foo.ts', line: 5, side: 'RIGHT', body: 'fix me' }],
    });

    expect(result).toEqual({ reviewId: 99, nodeId: 'N_99', state: 'PENDING' });
    expect(t1Octokit.pulls.createReview).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'REQUEST_CHANGES',
        commit_id: '0'.repeat(40),
        comments: [
          expect.objectContaining({ path: 'src/foo.ts', line: 5, side: 'RIGHT', body: 'fix me' }),
        ],
      })
    );
  });
});

describe('githubPrReviewRouter GraphQL mutations', () => {
  it('resolveThread unwraps the { data: { data } } envelope and returns the operation result', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });

    const t1Octokit = buildOctokit('t1');
    t1Octokit.request.mockResolvedValueOnce({
      data: { data: { resolveReviewThread: { thread: { id: 'THREAD_1', isResolved: true } } } },
    });

    const result = await caller.resolveThread({ threadId: 'THREAD_1' });

    expect(result).toEqual({ threadId: 'THREAD_1', isResolved: true });
  });

  it('throws when GitHub returns a null operation payload (no synthesized success)', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });

    const t1Octokit = buildOctokit('t1');
    t1Octokit.request.mockResolvedValueOnce({
      data: { data: { resolveReviewThread: null } },
    });

    await expect(caller.resolveThread({ threadId: 'THREAD_1' })).rejects.toMatchObject({
      code: 'BAD_GATEWAY',
    });
  });

  it('classifies a GraphQL errors[] entry (FORBIDDEN) instead of reporting success', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });

    const t1Octokit = buildOctokit('t1');
    t1Octokit.request.mockResolvedValueOnce({
      data: { data: null, errors: [{ type: 'FORBIDDEN', message: 'no push access' }] },
    });

    await expect(caller.resolveThread({ threadId: 'THREAD_1' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('enableAutoMerge forwards expectedHeadOid and keeps it optional', async () => {
    const expectedHeadOid = 'a'.repeat(40);
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    t1Octokit.request.mockResolvedValueOnce({
      data: { data: { enablePullRequestAutoMerge: { pullRequest: { id: 'PR_1' } } } },
    });

    await expect(
      caller.enableAutoMerge({ prNodeId: 'PR_1', method: 'SQUASH', expectedHeadOid })
    ).resolves.toEqual({ enabled: true, prNodeId: 'PR_1' });
    expect(t1Octokit.request).toHaveBeenCalledWith(
      'POST /graphql',
      expect.objectContaining({
        variables: { input: { pullRequestId: 'PR_1', mergeMethod: 'SQUASH', expectedHeadOid } },
      })
    );

    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    t1Octokit.request.mockResolvedValueOnce({
      data: { data: { enablePullRequestAutoMerge: { pullRequest: { id: 'PR_1' } } } },
    });
    await expect(caller.enableAutoMerge({ prNodeId: 'PR_1' })).resolves.toEqual({
      enabled: true,
      prNodeId: 'PR_1',
    });
    expect(t1Octokit.request).toHaveBeenLastCalledWith(
      'POST /graphql',
      expect.objectContaining({
        variables: { input: { pullRequestId: 'PR_1', mergeMethod: 'MERGE' } },
      })
    );
  });

  it('enableAutoMerge rejects an out-of-bounds expectedHeadOid', async () => {
    const caller = createCaller({ user: { id: 'user-1' } as User });
    await expect(
      caller.enableAutoMerge({ prNodeId: 'PR_1', expectedHeadOid: 'short' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('addReaction returns the confirmed content from the GraphQL payload', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    const caller = createCaller({ user: { id: 'user-1' } as User });

    const t1Octokit = buildOctokit('t1');
    t1Octokit.request.mockResolvedValueOnce({
      data: { data: { addReaction: { reaction: { content: 'HEART' } } } },
    });

    const result = await caller.addReaction({ commentNodeId: 'C_1', content: 'HEART' });
    expect(result).toEqual({ content: 'HEART' });
  });
});

// Touch the TRPCError import so the linter doesn't strip it (the retry
// wrapper surfaces already-classified TRPCError unchanged).
void TRPCError;

// ----- P1-A-08c: PR operation ledger --------------------------------------
//
// With an `operationKey`, the four PR mutations admit a `pr`-domain ledger
// row, run the GitHub effect only after admission, and dedupe / replay /
// reconcile same-key retries. These tests drive the router through the
// mocked ledger helpers and assert admission payloads, settle outcomes,
// CONFLICT markers, replay markers, reconcile decisions, and the
// `pr_operation_settled` outbox payload (no free text, no resource keys).

const PR_AMBIGUOUS_MESSAGE = "Couldn't confirm — check the PR before retrying.";
const PR_REPLAY_FAILED_MESSAGE = 'This action did not complete. Please try again.';
const PR_CONFLICT_MESSAGE = 'GitHub reported a conflict for this PR';
const OPERATION_IN_PROGRESS_MESSAGE = 'operation_in_progress';
const OPERATION_KEY_REUSE_MISMATCH_MESSAGE = 'operation_key_reuse_mismatch';
const PR_LEDGER_SETTLE_FAILED_MESSAGE =
  'The action completed, but we could not record the result. Please try again.';
const PR_LEDGER_PERSISTENCE_FAILED_MESSAGE =
  'We could not record this action. Please try again later.';
const PR_LEDGER_RESULT_UNREADABLE_MESSAGE =
  'We could not read the recorded result of this action. Please try again.';

function ledgerRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ledger-row-1',
    status: 'admitted',
    canonical_result: null,
    intent: 'create_review_comment',
    resource_key: commentResourceKey,
    ...overrides,
  };
}

const ledgerCommentInput = {
  owner: 'octocat',
  repo: 'hello',
  number: 1,
  body: 'ledger comment body',
  path: 'src/foo.ts',
  line: 4,
  side: 'RIGHT',
  commitSha: '0'.repeat(40),
  operationKey: 'key-comment-1',
};

const ledgerMergeInput = {
  ...baseMergeInput,
  operationKey: 'key-merge-1',
};

const noDeleteLedgerMergeInput = {
  ...ledgerMergeInput,
  deleteBranch: false,
};

// The stored ledger identity embeds the deterministic request fingerprint;
// tests build the exact value so the post-admission row comparison matches.
const commentResourceKey = prLedgerResourceKey('create_review_comment', ledgerCommentInput);
const mergeResourceKey = prLedgerResourceKey('merge', ledgerMergeInput);
const noDeleteMergeResourceKey = prLedgerResourceKey('merge', noDeleteLedgerMergeInput);
const replyResourceKey = prLedgerResourceKey('reply_comment', {
  owner: 'octocat',
  repo: 'hello',
  number: 1,
  commentId: 5,
  body: 'thanks',
});
const reviewResourceKey = prLedgerResourceKey('submit_review', {
  owner: 'octocat',
  repo: 'hello',
  number: 1,
  event: 'APPROVE',
  body: 'lgtm!!!',
  commitSha: '0'.repeat(40),
  comments: [{ path: 'src/foo.ts', line: 5, side: 'RIGHT', body: 'fix me' }],
});

const ledgerAddCommentInput = {
  owner: 'octocat',
  repo: 'hello',
  number: 1,
  body: 'conversation comment body',
  operationKey: 'key-add-comment-1',
};
const addCommentResourceKey = prLedgerResourceKey('add_pr_comment', ledgerAddCommentInput);

// The stored `resource_key` is the dedupe identity for up to 30 days. Every
// other ledger test builds both sides with `prLedgerResourceKey`, so a change
// to the fingerprint would pass unnoticed while rotating every in-flight key.
// Pin the exact values instead.
describe('prLedgerResourceKey', () => {
  it('is stable for the comment and merge intents', () => {
    expect(commentResourceKey).toBe('octocat/hello#1::12b5525f2df626e1');
    expect(mergeResourceKey).toBe('octocat/hello#1::bdce24cc30b1ecbf');
  });
});

describe('githubPrReviewRouter PR operation ledger (P1-A-08c)', () => {
  beforeEach(() => {
    mockAdmitOperation.mockReset();
    mockSettleOperation.mockReset();
    mockMarkReconcilePending.mockReset();
    mockRecordOperationAcceptance.mockReset();
    mockRecordOperationAcceptance.mockResolvedValue(ledgerRow());
    mockSettleOperation.mockResolvedValue({ settled: true });
    mockMarkReconcilePending.mockResolvedValue(ledgerRow({ status: 'reconcile_pending' }));
  });

  it('admits createReviewComment under domain pr and settles completed at the effect boundary', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({ admission: 'admitted', row: ledgerRow() });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.createReviewComment.mockResolvedValueOnce({
      data: { id: 42, node_id: 'N_42' },
    });

    const result = await caller.createReviewComment(ledgerCommentInput);

    expect(result).toEqual({ commentId: 42, nodeId: 'N_42' });
    expect(mockAdmitOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        userId: 'user-1',
        domain: 'pr',
        intent: 'create_review_comment',
        operationKey: 'key-comment-1',
        resourceKey: commentResourceKey,
        expectedIdentity: { intent: 'create_review_comment', resourceKey: commentResourceKey },
        taxonomy: 'reconcile-first',
        leaseSeconds: 120,
      })
    );
    expect(mockSettleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: 'ledger-row-1',
        status: 'completed',
        outcomeCode: 'ok',
        canonicalResult: { commentId: 42, nodeId: 'N_42' },
      })
    );
    // The outbox event is the pr_operation_settled catalog schema with
    // enum-only properties: no free text, no resource key.
    const settleCall = mockSettleOperation.mock.calls[0][1] as {
      outboxEvent: { eventName: string; properties: Record<string, unknown> };
    };
    expect(settleCall.outboxEvent.eventName).toBe('pr_operation_settled');
    expect(settleCall.outboxEvent.properties).toEqual(
      expect.objectContaining({
        source: 'web',
        surface: 'pr',
        phase: 'terminal',
        intent: 'create_review_comment',
        outcome: 'completed',
        duration_ms: expect.any(Number),
      })
    );
    const serialized = JSON.stringify(settleCall.outboxEvent.properties);
    expect(serialized).not.toContain('octocat/hello#1');
    expect(serialized).not.toContain('ledger comment body');
  });

  it('admits and settles replyToComment with a commentId canonical result', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'admitted',
      row: ledgerRow({ intent: 'reply_comment', resource_key: replyResourceKey }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.createReplyForReviewComment.mockResolvedValueOnce({
      data: { id: 9, node_id: 'N_9' },
    });

    const result = await caller.replyToComment({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      commentId: 5,
      body: 'thanks',
      operationKey: 'key-reply-1',
    });

    expect(result).toEqual({ commentId: 9, nodeId: 'N_9' });
    expect(mockAdmitOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ intent: 'reply_comment', operationKey: 'key-reply-1' })
    );
    expect(mockSettleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        status: 'completed',
        canonicalResult: { commentId: 9, nodeId: 'N_9' },
      })
    );
  });

  it('admits addIssueComment under domain pr, posts an issue comment, and settles completed', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'admitted',
      row: ledgerRow({ intent: 'add_pr_comment', resource_key: addCommentResourceKey }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.issues.createComment.mockResolvedValueOnce({
      data: { id: 77, node_id: 'N_77' },
    });

    const result = await caller.addIssueComment(ledgerAddCommentInput);

    expect(result).toEqual({ commentId: 77, nodeId: 'N_77' });
    // A REGULAR PR conversation comment targets the issue endpoint, not the
    // review-comment endpoints.
    expect(t1Octokit.issues.createComment).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: 'octocat',
        repo: 'hello',
        issue_number: 1,
        body: 'conversation comment body',
      })
    );
    expect(mockAdmitOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        userId: 'user-1',
        domain: 'pr',
        intent: 'add_pr_comment',
        operationKey: 'key-add-comment-1',
        resourceKey: addCommentResourceKey,
        taxonomy: 'reconcile-first',
        leaseSeconds: 120,
      })
    );
    expect(mockSettleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: 'ledger-row-1',
        status: 'completed',
        outcomeCode: 'ok',
        canonicalResult: { commentId: 77, nodeId: 'N_77' },
      })
    );
    // The comment body never enters the outbox event (enum-only properties).
    const settleCall = mockSettleOperation.mock.calls[0][1] as {
      outboxEvent: { eventName: string; properties: Record<string, unknown> };
    };
    expect(settleCall.outboxEvent.eventName).toBe('pr_operation_settled');
    expect(settleCall.outboxEvent.properties).toEqual(
      expect.objectContaining({
        intent: 'add_pr_comment',
        outcome: 'completed',
      })
    );
    expect(JSON.stringify(settleCall.outboxEvent.properties)).not.toContain(
      'conversation comment body'
    );
  });

  it('replays the canonical addIssueComment result on a same-key retry with a single GitHub write', async () => {
    // Two submissions under one operationKey = one GitHub write: the retry is
    // served from the ledger's canonical result, not by posting again.
    getGitHubUserAccessToken.mockResolvedValue(connected('t1', 'auth_1', 1));
    mockAdmitOperation
      .mockResolvedValueOnce({
        admission: 'admitted',
        row: ledgerRow({ intent: 'add_pr_comment', resource_key: addCommentResourceKey }),
      })
      .mockResolvedValueOnce({
        admission: 'duplicate_settled',
        row: ledgerRow({
          intent: 'add_pr_comment',
          resource_key: addCommentResourceKey,
          status: 'completed',
          canonical_result: { commentId: 77, nodeId: 'N_77' },
        }),
      });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.issues.createComment.mockResolvedValueOnce({
      data: { id: 77, node_id: 'N_77' },
    });

    const first = await caller.addIssueComment(ledgerAddCommentInput);
    const second = await caller.addIssueComment(ledgerAddCommentInput);

    expect(first).toEqual({ commentId: 77, nodeId: 'N_77' });
    expect(second).toEqual({ commentId: 77, nodeId: 'N_77', replayed: true });
    expect(t1Octokit.issues.createComment).toHaveBeenCalledTimes(1);
    expect(mockSettleOperation).toHaveBeenCalledTimes(1);
  });

  it('admits and settles submitReview and keeps free text out of the canonical result', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'admitted',
      row: ledgerRow({ intent: 'submit_review', resource_key: reviewResourceKey }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.createReview.mockResolvedValueOnce({
      data: { id: 99, node_id: 'N_99', state: 'APPROVE' },
    });

    const result = await caller.submitReview({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      event: 'APPROVE',
      body: 'lgtm!!!',
      commitSha: '0'.repeat(40),
      comments: [{ path: 'src/foo.ts', line: 5, side: 'RIGHT', body: 'fix me' }],
      operationKey: 'key-review-1',
    });

    expect(result).toEqual({ reviewId: 99, nodeId: 'N_99', state: 'APPROVE' });
    expect(mockAdmitOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ intent: 'submit_review', operationKey: 'key-review-1' })
    );
    const settleCall = mockSettleOperation.mock.calls[0][1] as {
      canonicalResult: Record<string, unknown>;
      outboxEvent: { properties: Record<string, unknown> };
    };
    // Only opaque provider ids and the confirmed GitHub enum enter the
    // canonical result — the body and the inline comment text never do. The
    // `state` is carried so a replayed submitReview keeps the client's
    // required response shape.
    expect(settleCall.canonicalResult).toEqual({ reviewId: 99, nodeId: 'N_99', state: 'APPROVE' });
    const serialized = JSON.stringify({
      canonical: settleCall.canonicalResult,
      properties: settleCall.outboxEvent.properties,
    });
    expect(serialized).not.toContain('lgtm!!!');
    expect(serialized).not.toContain('fix me');
    expect(serialized).not.toContain('octocat/hello#1');
  });

  it('replays a settled submitReview with the state field the client requires', async () => {
    // The confirmed `state` lives in the canonical result, so a same-key
    // replay returns the exact response shape the client reads on first
    // execution (`{ reviewId, nodeId, state }`), not a state-less receipt.
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: ledgerRow({
        intent: 'submit_review',
        resource_key: reviewResourceKey,
        status: 'completed',
        canonical_result: { reviewId: 99, nodeId: 'N_99', state: 'APPROVE' },
      }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });

    const result = await caller.submitReview({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      event: 'APPROVE',
      body: 'lgtm!!!',
      commitSha: '0'.repeat(40),
      comments: [{ path: 'src/foo.ts', line: 5, side: 'RIGHT', body: 'fix me' }],
      operationKey: 'key-review-1',
    });

    expect(result).toEqual({ reviewId: 99, nodeId: 'N_99', state: 'APPROVE', replayed: true });
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('returns CONFLICT operation_in_progress for a live same-key duplicate without touching GitHub', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'duplicate_in_flight',
      row: ledgerRow(),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');

    await expect(caller.createReviewComment(ledgerCommentInput)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: OPERATION_IN_PROGRESS_MESSAGE,
    });
    expect(t1Octokit.pulls.createReviewComment).not.toHaveBeenCalled();
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('replays the sanitized canonical result marked replayed on a same-key settled duplicate', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: ledgerRow({
        status: 'completed',
        canonical_result: { commentId: 7, nodeId: 'N_7' },
      }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');

    const result = await caller.createReviewComment(ledgerCommentInput);

    expect(result).toEqual({ commentId: 7, nodeId: 'N_7', replayed: true });
    expect(t1Octokit.pulls.createReviewComment).not.toHaveBeenCalled();
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('surfaces an unreadable canonical result instead of replaying a partial success', async () => {
    // A settled row whose stored result lacks the intent's fields cannot be
    // replayed: returning the loose spread would tell the client the comment
    // was posted with an id it never received.
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: ledgerRow({
        status: 'completed',
        canonical_result: { nodeId: 'N_7' },
      }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');

    await expect(caller.createReviewComment(ledgerCommentInput)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: PR_LEDGER_RESULT_UNREADABLE_MESSAGE,
    });
    expect(t1Octokit.pulls.createReviewComment).not.toHaveBeenCalled();
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('rejects a replayed settled-failed row as a non-retryable fresh-intent signal', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: ledgerRow({ status: 'failed' }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });

    await expect(caller.createReviewComment(ledgerCommentInput)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: PR_REPLAY_FAILED_MESSAGE,
    });
  });

  it('rejects cross-intent operation-key reuse with operation_key_reuse_mismatch (no effect, no replay)', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    // The key already exists but belongs to a DIFFERENT intent (a merge row
    // stored under the same operation key). The stored identity must never
    // replay or reconcile the comment request.
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: ledgerRow({ intent: 'merge', resource_key: mergeResourceKey }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');

    await expect(caller.createReviewComment(ledgerCommentInput)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
    });
    expect(t1Octokit.pulls.createReviewComment).not.toHaveBeenCalled();
    expect(mockSettleOperation).not.toHaveBeenCalled();
    expect(mockMarkReconcilePending).not.toHaveBeenCalled();
  });

  it('refuses an admission stored in another organization scope (no effect, no replay)', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({ admission: 'organization_mismatch' });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');

    await expect(caller.createReviewComment(ledgerCommentInput)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
    });
    expect(t1Octokit.pulls.createReviewComment).not.toHaveBeenCalled();
    expect(mockSettleOperation).not.toHaveBeenCalled();
    expect(mockMarkReconcilePending).not.toHaveBeenCalled();
  });

  it('refuses an admission that reports a mismatched identity with no effect', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'identity_mismatch',
      row: ledgerRow({ intent: 'merge', resource_key: mergeResourceKey }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');

    await expect(caller.createReviewComment(ledgerCommentInput)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
    });
    expect(t1Octokit.pulls.createReviewComment).not.toHaveBeenCalled();
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('rejects operation-key reuse for a different request fingerprint under the same intent', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    // Same key, same intent, but the stored row was written for a DIFFERENT
    // request (the client changed an intent input without rotating). The
    // server must not replay the previous request's canonical result.
    const editedResourceKey = prLedgerResourceKey('create_review_comment', {
      ...ledgerCommentInput,
      body: 'edited body',
    });
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'duplicate_settled',
      row: ledgerRow({
        status: 'completed',
        canonical_result: { commentId: 7, nodeId: 'N_7' },
        resource_key: editedResourceKey,
      }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');

    await expect(caller.createReviewComment(ledgerCommentInput)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
    });
    expect(t1Octokit.pulls.createReviewComment).not.toHaveBeenCalled();
    expect(mockSettleOperation).not.toHaveBeenCalled();
    expect(mockMarkReconcilePending).not.toHaveBeenCalled();
  });

  it('settles a deterministic GitHub rejection as failed and rethrows the typed error', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({ admission: 'admitted', row: ledgerRow() });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.createReviewComment.mockRejectedValueOnce({
      status: 422,
      message: 'Line was not part of the diff',
    });

    await expect(caller.createReviewComment(ledgerCommentInput)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockSettleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        status: 'failed',
        outcomeCode: 'bad_request',
        outboxEvent: expect.objectContaining({
          properties: expect.objectContaining({ outcome: 'failed' }),
        }),
      })
    );
    expect(mockMarkReconcilePending).not.toHaveBeenCalled();
  });

  it('records an internal server failure as internal_error, never a client rejection', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({ admission: 'admitted', row: ledgerRow() });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.createReviewComment.mockRejectedValueOnce(
      new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'unexpected server failure' })
    );

    await expect(caller.createReviewComment(ledgerCommentInput)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
    expect(mockSettleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'failed', outcomeCode: 'internal_error' })
    );
    expect(mockMarkReconcilePending).not.toHaveBeenCalled();
  });

  it('marks an ambiguous 5xx outcome reconcile-pending and surfaces the ambiguous CONFLICT', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({ admission: 'admitted', row: ledgerRow() });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.createReviewComment.mockRejectedValueOnce({
      status: 503,
      message: 'Service unavailable',
    });

    await expect(caller.createReviewComment(ledgerCommentInput)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: PR_AMBIGUOUS_MESSAGE,
    });
    expect(mockMarkReconcilePending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: 'ledger-row-1',
        outboxEvent: expect.objectContaining({
          eventName: 'pr_operation_settled',
          properties: expect.objectContaining({
            intent: 'create_review_comment',
            outcome: 'ambiguous',
            reconcile_result: 'unresolved',
          }),
        }),
      })
    );
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('marks an ambiguous network/timeout failure reconcile-pending (no status on the raw error)', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({ admission: 'admitted', row: ledgerRow() });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.createReviewComment.mockRejectedValueOnce(new Error('socket hang up'));

    await expect(caller.createReviewComment(ledgerCommentInput)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: PR_AMBIGUOUS_MESSAGE,
    });
    expect(mockMarkReconcilePending).toHaveBeenCalledTimes(1);
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('never re-executes an unresolved same-key retry when no provider reference was recorded', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    // Takeover: the admitted lease expired but the write response was never
    // persisted, so no provider reference exists to reconcile against.
    mockAdmitOperation.mockResolvedValueOnce({ admission: 'takeover', row: ledgerRow() });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');

    await expect(caller.createReviewComment(ledgerCommentInput)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: PR_AMBIGUOUS_MESSAGE,
    });
    expect(t1Octokit.pulls.createReviewComment).not.toHaveBeenCalled();
    // The unresolved takeover marks the row reconcile-pending (never settles
    // it) so the reconciliation lease is immediately claimable and the
    // ambiguous outbox event is recorded exactly once.
    expect(mockMarkReconcilePending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: 'ledger-row-1',
        outboxEvent: expect.objectContaining({
          eventName: 'pr_operation_settled',
          properties: expect.objectContaining({
            intent: 'create_review_comment',
            outcome: 'ambiguous',
            reconcile_result: 'unresolved',
          }),
        }),
      })
    );
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('reconciles a same-key retry by re-reading the recorded provider reference and replays it', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: ledgerRow({
        status: 'reconcile_pending',
        canonical_result: { commentId: 42, nodeId: 'N_42' },
      }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.getReviewComment.mockResolvedValueOnce({
      data: { id: 42, node_id: 'N_42' },
    });

    const result = await caller.createReviewComment(ledgerCommentInput);

    expect(result).toEqual({ commentId: 42, nodeId: 'N_42', replayed: true });
    expect(t1Octokit.pulls.createReviewComment).not.toHaveBeenCalled();
    expect(mockSettleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        status: 'completed',
        outcomeCode: 'ok',
        canonicalResult: { commentId: 42, nodeId: 'N_42' },
        outboxEvent: expect.objectContaining({
          properties: expect.objectContaining({
            outcome: 'completed',
            reconcile_result: 'confirmed_completed',
          }),
        }),
      })
    );
  });

  it('settles failed as confirmed_absent when the recorded provider reference is gone', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: ledgerRow({
        status: 'reconcile_pending',
        canonical_result: { commentId: 42, nodeId: 'N_42' },
      }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.getReviewComment.mockRejectedValueOnce({ status: 404, message: 'gone' });

    await expect(caller.createReviewComment(ledgerCommentInput)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: PR_AMBIGUOUS_MESSAGE,
    });
    expect(mockSettleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        status: 'failed',
        outcomeCode: 'effect_absent',
        outboxEvent: expect.objectContaining({
          properties: expect.objectContaining({
            outcome: 'failed',
            reconcile_result: 'confirmed_absent',
          }),
        }),
      })
    );
    expect(t1Octokit.pulls.createReviewComment).not.toHaveBeenCalled();
  });

  it('reconciles a same-key merge retry to completed when the PR is merged', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: ledgerRow({
        status: 'reconcile_pending',
        intent: 'merge',
        resource_key: mergeResourceKey,
      }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.get.mockResolvedValueOnce({
      data: {
        state: 'closed',
        merged: true,
        merge_commit_sha: 'm1',
        head: { ref: 'feature/x', sha: 'a'.repeat(40) },
      },
    });

    const result = await caller.mergePullRequest(ledgerMergeInput);

    expect(result).toEqual({ merged: true, sha: 'm1', branchDeleted: false, replayed: true });
    expect(t1Octokit.pulls.merge).not.toHaveBeenCalled();
    expect(mockSettleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        status: 'completed',
        canonicalResult: { merged: true, sha: 'm1', branchDeleted: false },
        outboxEvent: expect.objectContaining({
          properties: expect.objectContaining({
            intent: 'merge',
            outcome: 'completed',
            reconcile_result: 'confirmed_completed',
          }),
        }),
      })
    );
  });

  it('reconciles a same-key merge retry to failed/absent when the PR closed without merging', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: ledgerRow({
        status: 'reconcile_pending',
        intent: 'merge',
        resource_key: mergeResourceKey,
      }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.get.mockResolvedValueOnce({
      data: { state: 'closed', merged: false },
    });

    await expect(caller.mergePullRequest(ledgerMergeInput)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: PR_CONFLICT_MESSAGE,
    });
    expect(mockSettleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'failed', outcomeCode: 'already_closed' })
    );
    expect(t1Octokit.pulls.merge).not.toHaveBeenCalled();
  });

  it('reconciles a same-key merge retry to failed/absent when the expected head moved', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: ledgerRow({
        status: 'reconcile_pending',
        intent: 'merge',
        resource_key: mergeResourceKey,
      }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.get.mockResolvedValueOnce({
      data: { state: 'open', head: { ref: 'feature/x', sha: 'b'.repeat(40) } },
    });

    await expect(caller.mergePullRequest(ledgerMergeInput)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: PR_CONFLICT_MESSAGE,
    });
    expect(mockSettleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'failed', outcomeCode: 'head_moved' })
    );
    expect(t1Octokit.pulls.merge).not.toHaveBeenCalled();
  });

  it('re-executes the merge when the expected head lineage is intact (takeover)', async () => {
    // Two token fetches: one for the reconcile read, one for the re-executed merge.
    getGitHubUserAccessToken
      .mockResolvedValueOnce(connected('t1', 'auth_1', 1))
      .mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'takeover',
      row: ledgerRow({ intent: 'merge', resource_key: mergeResourceKey }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    const prFixture = {
      state: 'open',
      head: { ref: 'feature/x', sha: 'a'.repeat(40), repo: { id: SAME_REPO_ID } },
      base: { ref: 'main', repo: { id: SAME_REPO_ID } },
    };
    // One read for the reconcile, one read inside runMergeWrite.
    t1Octokit.pulls.get.mockResolvedValueOnce({ data: prFixture }).mockResolvedValueOnce({
      data: prFixture,
    });
    t1Octokit.pulls.merge.mockResolvedValueOnce({ data: { merged: true, sha: 'm1' } });
    t1Octokit.git.deleteRef.mockResolvedValueOnce({ data: {} });

    const result = await caller.mergePullRequest(ledgerMergeInput);

    expect(result).toEqual({ merged: true, sha: 'm1', branchDeleted: true });
    expect(t1Octokit.pulls.merge).toHaveBeenCalledTimes(1);
    expect(mockSettleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        status: 'completed',
        canonicalResult: { merged: true, sha: 'm1', branchDeleted: true },
      })
    );
  });

  it('skips the pre-merge PR read and settles a no-delete ledger merge', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'admitted',
      row: ledgerRow({ intent: 'merge', resource_key: noDeleteMergeResourceKey }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.merge.mockResolvedValueOnce({ data: { merged: true, sha: 'm1' } });

    const result = await caller.mergePullRequest(noDeleteLedgerMergeInput);

    expect(result).toEqual({ merged: true, sha: 'm1', branchDeleted: false });
    expect(t1Octokit.pulls.get).not.toHaveBeenCalled();
    expect(t1Octokit.pulls.merge).toHaveBeenCalledTimes(1);
    expect(t1Octokit.git.deleteRef).not.toHaveBeenCalled();
    expect(mockSettleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        status: 'completed',
        canonicalResult: { merged: true, sha: 'm1', branchDeleted: false },
      })
    );
  });

  it('leaves a declined no-delete ledger merge un-settled without a pre-merge PR read', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'admitted',
      row: ledgerRow({ intent: 'merge', resource_key: noDeleteMergeResourceKey }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.merge.mockResolvedValueOnce({ data: { merged: false, sha: 's1' } });

    const result = await caller.mergePullRequest(noDeleteLedgerMergeInput);

    expect(result).toEqual({ merged: false, sha: 's1', branchDeleted: false });
    expect(t1Octokit.pulls.get).not.toHaveBeenCalled();
    expect(t1Octokit.pulls.merge).toHaveBeenCalledTimes(1);
    expect(mockSettleOperation).not.toHaveBeenCalled();
    expect(mockMarkReconcilePending).not.toHaveBeenCalled();
  });

  it('settles a rejected no-delete ledger merge as failed without a pre-merge PR read', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'admitted',
      row: ledgerRow({ intent: 'merge', resource_key: noDeleteMergeResourceKey }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.merge.mockRejectedValueOnce({
      status: 409,
      message: 'Head branch was modified',
    });

    await expect(caller.mergePullRequest(noDeleteLedgerMergeInput)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(t1Octokit.pulls.get).not.toHaveBeenCalled();
    expect(t1Octokit.pulls.merge).toHaveBeenCalledTimes(1);
    expect(mockSettleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'failed' })
    );
  });

  it('settles a no-delete ledger merge 404 as failed instead of reconcile-pending', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'admitted',
      row: ledgerRow({ intent: 'merge', resource_key: noDeleteMergeResourceKey }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.merge.mockRejectedValueOnce({
      status: 404,
      message: 'Not Found',
    });

    await expect(caller.mergePullRequest(noDeleteLedgerMergeInput)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(t1Octokit.pulls.get).not.toHaveBeenCalled();
    expect(t1Octokit.pulls.merge).toHaveBeenCalledTimes(1);
    expect(mockSettleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'failed', outcomeCode: 'not_found' })
    );
    expect(mockMarkReconcilePending).not.toHaveBeenCalled();
  });

  it('re-executes a no-delete ledger merge takeover with only the reconcile PR read', async () => {
    getGitHubUserAccessToken
      .mockResolvedValueOnce(connected('t1', 'auth_1', 1))
      .mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'takeover',
      row: ledgerRow({ intent: 'merge', resource_key: noDeleteMergeResourceKey }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.get.mockResolvedValueOnce({
      data: {
        state: 'open',
        head: { ref: 'feature/x', sha: 'a'.repeat(40), repo: { id: SAME_REPO_ID } },
        base: { ref: 'main', repo: { id: SAME_REPO_ID } },
      },
    });
    t1Octokit.pulls.merge.mockResolvedValueOnce({ data: { merged: true, sha: 'm1' } });

    const result = await caller.mergePullRequest(noDeleteLedgerMergeInput);

    expect(result).toEqual({ merged: true, sha: 'm1', branchDeleted: false });
    expect(t1Octokit.pulls.get).toHaveBeenCalledTimes(1);
    expect(t1Octokit.pulls.merge).toHaveBeenCalledTimes(1);
    expect(t1Octokit.git.deleteRef).not.toHaveBeenCalled();
    expect(mockSettleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        status: 'completed',
        canonicalResult: { merged: true, sha: 'm1', branchDeleted: false },
      })
    );
  });

  it('marks a merge takeover reconcile-pending when the authoritative read fails (unresolved)', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'takeover',
      row: ledgerRow({ intent: 'merge', resource_key: mergeResourceKey }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    // The authoritative PR read fails (network / 5xx): the merge may or may
    // not have committed, so the row must stay reconcile-pending and the
    // merge must never re-execute under this key.
    t1Octokit.pulls.get.mockRejectedValueOnce({ status: 503, message: 'boom' });

    await expect(caller.mergePullRequest(ledgerMergeInput)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: PR_AMBIGUOUS_MESSAGE,
    });
    expect(mockMarkReconcilePending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: 'ledger-row-1',
        outboxEvent: expect.objectContaining({
          eventName: 'pr_operation_settled',
          properties: expect.objectContaining({
            intent: 'merge',
            outcome: 'ambiguous',
            reconcile_result: 'unresolved',
          }),
        }),
      })
    );
    expect(mockSettleOperation).not.toHaveBeenCalled();
    expect(t1Octokit.pulls.merge).not.toHaveBeenCalled();
  });

  it('keeps an admitted merge reconcile-pending when the authoritative read returns NOT_FOUND', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'admitted',
      row: ledgerRow({ intent: 'merge', resource_key: mergeResourceKey }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    // The merge begins with an authoritative PR read; a NOT_FOUND there means
    // the PR state is READ-unavailable, which is ambiguous (the merge may or
    // may not have committed) — the row must never settle absent from a
    // failed read.
    t1Octokit.pulls.get.mockRejectedValueOnce({ status: 404, message: 'not found' });

    await expect(caller.mergePullRequest(ledgerMergeInput)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: PR_AMBIGUOUS_MESSAGE,
    });
    expect(mockMarkReconcilePending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: 'ledger-row-1',
        outboxEvent: expect.objectContaining({
          eventName: 'pr_operation_settled',
          properties: expect.objectContaining({
            intent: 'merge',
            outcome: 'ambiguous',
            reconcile_result: 'unresolved',
          }),
        }),
      })
    );
    expect(mockSettleOperation).not.toHaveBeenCalled();
    expect(t1Octokit.pulls.merge).not.toHaveBeenCalled();
  });

  it('keeps a declined merge un-settled so a later same-key retry reconciles instead of re-merging', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'admitted',
      row: ledgerRow({ intent: 'merge', resource_key: mergeResourceKey }),
    });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.get.mockResolvedValueOnce({
      data: {
        state: 'open',
        head: { ref: 'feature/x', sha: 'a'.repeat(40), repo: { id: SAME_REPO_ID } },
        base: { ref: 'main', repo: { id: SAME_REPO_ID } },
      },
    });
    t1Octokit.pulls.merge.mockResolvedValueOnce({ data: { merged: false, sha: 's1' } });

    const result = await caller.mergePullRequest(ledgerMergeInput);

    expect(result).toEqual({ merged: false, sha: 's1', branchDeleted: false });
    // No settle: the row stays admitted so the next same-key retry can
    // reconcile the authoritative PR state before re-merging.
    expect(mockSettleOperation).not.toHaveBeenCalled();
    expect(mockMarkReconcilePending).not.toHaveBeenCalled();
  });

  it('surfaces the settle failure when settleOperation reports the completed outcome was not settled', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({ admission: 'admitted', row: ledgerRow() });
    mockSettleOperation.mockResolvedValueOnce({ settled: false, row: ledgerRow() });
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.createReviewComment.mockResolvedValueOnce({
      data: { id: 42, node_id: 'N_42' },
    });

    await expect(caller.createReviewComment(ledgerCommentInput)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: PR_LEDGER_SETTLE_FAILED_MESSAGE,
    });
    expect(mockRecordOperationAcceptance).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: 'ledger-row-1',
        providerRef: '42',
        canonicalResult: { commentId: 42, nodeId: 'N_42' },
      })
    );
    expect(mockSettleOperation).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'failed' })
    );
  });

  it('surfaces a retryable server error when the completed settle fails after a committed provider write', async () => {
    // P1-A-08c + final PR finding: the GitHub effect committed but the ledger
    // settle failed. The router must NOT return the success receipt (the row
    // is still `admitted`, so a success would falsely claim a retry-safe
    // replay); it surfaces a retryable INTERNAL_SERVER_ERROR instead so a
    // same-key retry reconciles and settles the row.
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({ admission: 'admitted', row: ledgerRow() });
    mockSettleOperation.mockRejectedValueOnce(new Error('db unavailable'));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.createReviewComment.mockResolvedValueOnce({
      data: { id: 42, node_id: 'N_42' },
    });

    await expect(caller.createReviewComment(ledgerCommentInput)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: PR_LEDGER_SETTLE_FAILED_MESSAGE,
    });
    // The completed settle was attempted with the committed provider outcome…
    expect(mockSettleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        status: 'completed',
        canonicalResult: { commentId: 42, nodeId: 'N_42' },
      })
    );
    // …and the committed write is NEVER settled `failed` from the settle
    // failure (a `failed` row would falsely claim the action did not
    // complete and would drop the reconciliation evidence).
    expect(mockSettleOperation).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'failed' })
    );
    // The canonical evidence is preserved on the non-terminal row so a
    // same-key retry can reconcile by re-reading comment 42 instead of
    // re-executing the write or losing the outcome.
    expect(mockRecordOperationAcceptance).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rowId: 'ledger-row-1',
        providerRef: '42',
        canonicalResult: { commentId: 42, nodeId: 'N_42' },
      })
    );
    // …and no ambiguous/conflict marker leaked from the failure path.
    expect(mockMarkReconcilePending).not.toHaveBeenCalled();
  });

  it('surfaces the distinct non-retryable persistence error when reconcile-pending persistence fails on an ambiguous outcome', async () => {
    // The provider write went ambiguous (5xx) but `markReconcilePending`
    // failed: the row was never marked `reconcile_pending`, so the ambiguous
    // "check the PR before retrying" CONFLICT (which promises same-key
    // dedupe/reconcile) must NOT be surfaced. A distinct persistence error is
    // returned instead so the client cannot blind-retry the same key.
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({ admission: 'admitted', row: ledgerRow() });
    mockMarkReconcilePending.mockRejectedValueOnce(new Error('db unavailable'));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.createReviewComment.mockRejectedValueOnce({
      status: 503,
      message: 'Service unavailable',
    });

    await expect(caller.createReviewComment(ledgerCommentInput)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: PR_LEDGER_PERSISTENCE_FAILED_MESSAGE,
    });
    expect(mockMarkReconcilePending).toHaveBeenCalledTimes(1);
    // The ambiguous CONFLICT must never replace the hidden persistence failure,
    // and the row must never be settled from a failed mark.
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('surfaces the distinct persistence error when markReconcilePending returns no durable reconcile_pending row', async () => {
    // The ambiguous marker promises same-key dedupe/reconcile, which only
    // holds while the row is durably `reconcile_pending`. A null return (row
    // missing) or a no-op return (row not `admitted`) leaves the guarantee
    // unmet, so the distinct non-retryable persistence error is surfaced
    // instead of the ambiguous CONFLICT.
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({ admission: 'admitted', row: ledgerRow() });
    mockMarkReconcilePending.mockResolvedValueOnce(null);
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.createReviewComment.mockRejectedValueOnce({
      status: 503,
      message: 'Service unavailable',
    });

    await expect(caller.createReviewComment(ledgerCommentInput)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: PR_LEDGER_PERSISTENCE_FAILED_MESSAGE,
    });
    expect(mockMarkReconcilePending).toHaveBeenCalledTimes(1);
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('surfaces a retryable server error when a confirmed reconcile cannot settle (never replays an un-recorded row)', async () => {
    // The reconcile re-read confirmed the provider reference exists, but the
    // completed settle failed. A `replayed: true` success here would be a
    // false retry-safe receipt for a row that is still reconcile_pending, so
    // the retryable server error is surfaced instead.
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'duplicate_reconcile_pending',
      row: ledgerRow({
        status: 'reconcile_pending',
        canonical_result: { commentId: 42, nodeId: 'N_42' },
      }),
    });
    mockSettleOperation.mockRejectedValueOnce(new Error('db unavailable'));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.getReviewComment.mockResolvedValueOnce({
      data: { id: 42, node_id: 'N_42' },
    });

    await expect(caller.createReviewComment(ledgerCommentInput)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: PR_LEDGER_SETTLE_FAILED_MESSAGE,
    });
    expect(mockSettleOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        status: 'completed',
        canonicalResult: { commentId: 42, nodeId: 'N_42' },
        outboxEvent: expect.objectContaining({
          properties: expect.objectContaining({ reconcile_result: 'confirmed_completed' }),
        }),
      })
    );
    expect(t1Octokit.pulls.createReviewComment).not.toHaveBeenCalled();
  });

  it('surfaces the distinct persistence error when an unresolved takeover cannot mark reconcile-pending', async () => {
    // Takeover with no recorded provider reference: presence cannot be
    // confirmed, so the row must become `reconcile_pending` before the
    // ambiguous outcome is surfaced. When that persistence fails, the distinct
    // non-retryable persistence error is surfaced instead — never the ambiguous
    // marker and never a re-executed write.
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({ admission: 'takeover', row: ledgerRow() });
    mockMarkReconcilePending.mockRejectedValueOnce(new Error('db unavailable'));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');

    await expect(caller.createReviewComment(ledgerCommentInput)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: PR_LEDGER_PERSISTENCE_FAILED_MESSAGE,
    });
    expect(t1Octokit.pulls.createReviewComment).not.toHaveBeenCalled();
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('surfaces the distinct persistence error when the merge reconcile read is unresolved and the mark fails', async () => {
    // The merge reconcile's authoritative read failed (unresolved), so the row
    // must stay reconcile-pending before the ambiguous outcome is surfaced.
    // When that persistence fails, the distinct non-retryable persistence
    // error is surfaced instead of the ambiguous marker.
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockAdmitOperation.mockResolvedValueOnce({
      admission: 'takeover',
      row: ledgerRow({ intent: 'merge', resource_key: mergeResourceKey }),
    });
    mockMarkReconcilePending.mockRejectedValueOnce(new Error('db unavailable'));
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');
    t1Octokit.pulls.get.mockRejectedValueOnce({ status: 503, message: 'boom' });

    await expect(caller.mergePullRequest(ledgerMergeInput)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: PR_LEDGER_PERSISTENCE_FAILED_MESSAGE,
    });
    expect(t1Octokit.pulls.merge).not.toHaveBeenCalled();
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });
});

describe('githubPrReviewRouter UGC terms gate', () => {
  it('rejects a PR write with PRECONDITION_FAILED terms_required and admits no ledger row when the user has not accepted the current terms', async () => {
    // The gate runs before `admitOperation`, so a missing acceptance must
    // never create a ledger row and never reach the GitHub effect.
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockTermsLookup.mockResolvedValueOnce([]);
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');

    await expect(caller.createReviewComment(ledgerCommentInput)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'terms_required',
    });
    expect(mockAdmitOperation).not.toHaveBeenCalled();
    expect(t1Octokit.pulls.createReviewComment).not.toHaveBeenCalled();
  });

  it('rejects addIssueComment with PRECONDITION_FAILED terms_required before any ledger row or GitHub write', async () => {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockTermsLookup.mockResolvedValueOnce([]);
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');

    await expect(caller.addIssueComment(ledgerAddCommentInput)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'terms_required',
    });
    expect(mockAdmitOperation).not.toHaveBeenCalled();
    expect(t1Octokit.issues.createComment).not.toHaveBeenCalled();
  });

  it('rejects updateComment with PRECONDITION_FAILED terms_required before any GitHub write', async () => {
    // An edit publishes new text, so it goes through the same UGC gate as the
    // comment-creating mutations.
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    mockTermsLookup.mockResolvedValueOnce([]);
    const caller = createCaller({ user: { id: 'user-1' } as User });
    const t1Octokit = buildOctokit('t1');

    await expect(
      caller.updateComment({
        owner: 'octocat',
        repo: 'hello',
        number: 1,
        commentId: 77,
        kind: 'review',
        body: 'edited',
      })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'terms_required',
    });
    expect(t1Octokit.pulls.updateReviewComment).not.toHaveBeenCalled();
    expect(t1Octokit.issues.updateComment).not.toHaveBeenCalled();
  });
});

describe('githubPrReviewRouter.getFileLines', () => {
  const fileLinesInput = {
    owner: 'octocat',
    repo: 'hello',
    ref: 'feature/x',
    path: 'src/app.ts',
    startLine: 2,
    endLine: 3,
  };

  function connectedCaller() {
    getGitHubUserAccessToken.mockResolvedValueOnce(connected('t1', 'auth_1', 1));
    return createCaller({ user: { id: 'user-1' } as User });
  }

  it('serves the window from the inline body of one contents request', async () => {
    const caller = connectedCaller();
    const octokit = buildOctokit('t1');
    const body = 'one\ntwo\nthree\nfour';
    octokit.repos.getContent.mockResolvedValueOnce({
      data: {
        type: 'file',
        size: Buffer.byteLength(body),
        sha: 'blob-sha',
        encoding: 'base64',
        content: Buffer.from(body, 'utf8').toString('base64'),
      },
    });

    const result = await caller.getFileLines(fileLinesInput);

    expect(result).toEqual({ lines: ['two', 'three'], totalLines: 4 });
    expect(octokit.repos.getContent).toHaveBeenCalledTimes(1);
    expect(octokit.repos.getContent).toHaveBeenCalledWith({
      owner: 'octocat',
      repo: 'hello',
      path: 'src/app.ts',
      ref: 'feature/x',
    });
  });

  it('reads the raw body when the metadata leaves it out', async () => {
    const caller = connectedCaller();
    const octokit = buildOctokit('t1');
    octokit.repos.getContent
      .mockResolvedValueOnce({
        data: { type: 'file', size: 17, sha: 'blob-sha', encoding: 'none', content: '' },
      })
      .mockResolvedValueOnce({ data: 'one\ntwo\nthree\nfour' });

    const result = await caller.getFileLines(fileLinesInput);

    expect(result).toEqual({ lines: ['two', 'three'], totalLines: 4 });
    // The metadata `sha` is the blob id, not a commit-ish the contents
    // endpoint accepts as `ref`, so both reads use the caller's ref.
    expect(octokit.repos.getContent).toHaveBeenNthCalledWith(2, {
      owner: 'octocat',
      repo: 'hello',
      path: 'src/app.ts',
      ref: 'feature/x',
      mediaType: { format: 'raw' },
    });
  });

  it('rejects a file above the read budget before the raw download', async () => {
    const caller = connectedCaller();
    const octokit = buildOctokit('t1');
    octokit.repos.getContent.mockResolvedValueOnce({
      data: { type: 'file', size: FILE_READ_MAX_BYTES + 1, sha: 'blob-sha', encoding: 'none' },
    });

    await expect(caller.getFileLines(fileLinesInput)).rejects.toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      message: FILE_READ_TOO_LARGE_MESSAGE,
    });
    expect(octokit.repos.getContent).toHaveBeenCalledTimes(1);
  });

  it('applies the budget to the delivered body when the metadata under-reports its size', async () => {
    const caller = connectedCaller();
    const octokit = buildOctokit('t1');
    octokit.repos.getContent
      .mockResolvedValueOnce({ data: { type: 'file', size: 4, sha: 'blob-sha', encoding: 'none' } })
      .mockResolvedValueOnce({ data: 'x'.repeat(FILE_READ_MAX_BYTES + 1) });

    await expect(caller.getFileLines(fileLinesInput)).rejects.toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      message: FILE_READ_TOO_LARGE_MESSAGE,
    });
  });

  it('keeps a directory answer a BAD_REQUEST not-a-file without a raw download', async () => {
    const caller = connectedCaller();
    const octokit = buildOctokit('t1');
    octokit.repos.getContent.mockResolvedValueOnce({
      data: [{ type: 'file', path: 'src/app.ts' }],
    });

    await expect(caller.getFileLines(fileLinesInput)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Requested path is not a file',
    });
    expect(octokit.repos.getContent).toHaveBeenCalledTimes(1);
  });
});

describe('githubPrReviewRouter personal tenant scope', () => {
  const scopeForbidden = {
    code: 'FORBIDDEN',
    message: 'Organization does not match the credential',
  };

  const procedureInputs: Record<string, unknown> = {
    getPullRequest: { owner: 'octocat', repo: 'hello', number: 1 },
    listChecks: { owner: 'octocat', repo: 'hello', ref: 'main' },
    listFiles: { owner: 'octocat', repo: 'hello', number: 1 },
    getFileLines: {
      owner: 'octocat',
      repo: 'hello',
      ref: 'main',
      path: 'src/app.ts',
      startLine: 1,
      endLine: 2,
    },
    listReviewThreads: { owner: 'octocat', repo: 'hello', number: 1 },
    listInbox: {},
    createReviewComment: {
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      body: 'hi',
      path: 'src/app.ts',
      line: 1,
      side: 'RIGHT',
      commitSha: 'a'.repeat(40),
    },
    replyToComment: { owner: 'octocat', repo: 'hello', number: 1, commentId: 1, body: 'hi' },
    addIssueComment: { owner: 'octocat', repo: 'hello', number: 1, body: 'hi' },
    updateComment: {
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      commentId: 1,
      kind: 'review',
      body: 'hi',
    },
    deleteComment: {
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      commentId: 1,
      kind: 'review',
    },
    submitReview: {
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      event: 'COMMENT',
      commitSha: 'a'.repeat(40),
    },
    resolveThread: { threadId: 'PRRT_1' },
    unresolveThread: { threadId: 'PRRT_1' },
    addReaction: { commentNodeId: 'IC_1', content: 'THUMBS_UP' },
    removeReaction: { commentNodeId: 'IC_1', content: 'THUMBS_UP' },
    mergePullRequest: {
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      method: 'squash',
      deleteBranch: false,
      expectedHeadSha: 'a'.repeat(40),
    },
    updateBranch: {
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      expectedHeadSha: 'a'.repeat(40),
    },
    enableAutoMerge: { prNodeId: 'PR_1' },
    disableAutoMerge: { prNodeId: 'PR_1' },
  };

  const procedureNames = Object.keys(procedureInputs);

  it('covers every procedure the router exposes', () => {
    const routerProcedureNames = Object.keys(githubPrReviewRouter._def.procedures).sort();
    expect([...procedureNames].sort()).toEqual(routerProcedureNames);
  });

  it.each([
    { label: 'legacy HS256 organization claim', claims: { signedOrganizationId: 'org-1' } },
    { label: 'UTS organization claim', claims: { utsSignedOrganizationId: 'org-1' } },
  ])(
    'rejects every procedure carrying a $label before token, terms, or ledger side effects',
    async ({ claims }) => {
      for (const name of procedureNames) {
        const caller = createCaller({ user: { id: 'user-1' } as User, ...claims });
        await expect(caller[name](procedureInputs[name])).rejects.toMatchObject(scopeForbidden);
      }
      expect(getGitHubUserAccessToken).not.toHaveBeenCalled();
      expect(mockTermsLookup).not.toHaveBeenCalled();
      expect(mockAdmitOperation).not.toHaveBeenCalled();
    }
  );

  it.each([
    { label: 'personal caller without organization claim', claims: {} },
    { label: 'personal-only UTS caller', claims: { utsPersonalScopeOnly: true as const } },
  ])('lets every procedure through the scope gate for a $label', async ({ claims }) => {
    getGitHubUserAccessToken.mockRejectedValue(
      new TRPCError({ code: 'UNAUTHORIZED', message: 'no-token-sentinel' })
    );
    for (const name of procedureNames) {
      const caller = createCaller({ user: { id: 'user-1' } as User, ...claims });
      await expect(caller[name](procedureInputs[name])).rejects.toMatchObject({
        message: 'no-token-sentinel',
      });
    }
    expect(getGitHubUserAccessToken).toHaveBeenCalledTimes(procedureNames.length);
  });
});
