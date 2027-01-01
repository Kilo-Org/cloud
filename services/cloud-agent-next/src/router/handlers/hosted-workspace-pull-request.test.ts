import type { CloudAgentWorkspaceSummary } from '@kilocode/session-ingest-contracts';
import { organizations } from '@kilocode/db/schema';
import { clearGitHubEgressRouteCacheForTest } from '@kilocode/worker-utils/github-egress-route';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { TRPCContext } from '../../types.js';
import type * as GitHubEgressModule from '../../scm-broker/github-egress.js';

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  select: vi.fn(),
  resolveAuth: vi.fn(),
}));

const egressMocks = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock('../../db/pg', () => ({ getPgDb: mocks.getDb }));
vi.mock('../../services/git-token-service-client.js', () => ({
  resolveCloudAgentGitHubAuthForRepo: mocks.resolveAuth,
}));
vi.mock('../../scm-broker/github-egress.js', async importOriginal => ({
  ...(await importOriginal<typeof GitHubEgressModule>()),
  createGitHubEgressFetchForOrganization: egressMocks.create,
}));

import { router } from '../auth.js';
import {
  getHostedWorkspacePullRequest,
  getHostedWorkspacePullRequestFile,
  resetHostedWorkspacePullRequestCachesForTest,
} from './hosted-workspace-pull-request.js';

const userId = 'usr_owner';
const workspaceId = 'worktree_11111111-1111-4111-8111-111111111111' as const;
const sessionId = 'workspace_11111111-1111-4111-8111-111111111111';
const headSha = 'b'.repeat(40);
const otherSha = 'c'.repeat(40);
const prUrl = 'https://github.com/Kilo-Org/cloud/pull/145';

function workspace(
  overrides: Partial<CloudAgentWorkspaceSummary> = {}
): CloudAgentWorkspaceSummary {
  return {
    workspaceId,
    userId,
    organizationId: null,
    name: null,
    repositoryProvider: 'github',
    gitUrl: 'https://github.com/Kilo-Org/cloud',
    gitBranch: 'feature/diffs',
    profileId: null,
    deletionState: 'active',
    created: 1_760_000_000_000,
    updated: 1_760_000_001_000,
    lastActivity: 1_760_000_002_000,
    sessions: [
      {
        kiloSessionId: 'ses_11111111111111111111111111',
        cloudAgentSessionId: sessionId,
        workspaceId,
        userId,
        organizationId: null,
        title: null,
        gitUrl: null,
        gitBranch: null,
        profileId: null,
        createdOnPlatform: 'cloud-agent-web',
        created: 1_760_000_000_000,
        updated: 1_760_000_001_000,
      },
    ],
    nextSessionCursor: null,
    ...overrides,
  };
}

function livePullRequest(overrides: Record<string, unknown> = {}) {
  return {
    number: 145,
    html_url: prUrl,
    state: 'open',
    draft: false,
    head: { ref: 'feature/diffs', sha: headSha, repo: { full_name: 'Kilo-Org/cloud' } },
    base: { ref: 'main', sha: 'a'.repeat(40), repo: { full_name: 'Kilo-Org/cloud' } },
    ...overrides,
  };
}

const filesPayload = [
  {
    filename: 'src/app.ts',
    status: 'modified',
    additions: 3,
    deletions: 1,
    patch: '@@ -1 +1 @@\n-old\n+new\n',
  },
  {
    filename: 'src/image.png',
    status: 'added',
    additions: 0,
    deletions: 0,
  },
];

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
}

function fixture(
  options: {
    workspace?: CloudAgentWorkspaceSummary | null;
    rows?: unknown[];
    auth?: unknown;
    userAuth?: unknown;
    egressEnabled?: boolean;
    egressLookupError?: boolean | 'query_failed' | 'wrapped_query_failed' | (() => unknown);
    egressLookupGate?: Promise<void>;
  } = {}
) {
  const getCloudAgentWorkspace = vi.fn(async () =>
    options.workspace === undefined ? workspace() : options.workspace
  );
  const routeLookupError = new DrizzleQueryError(
    'select organizations.settings from organizations where id = $1',
    ['11111111-1111-4111-8111-111111111111'],
    Object.assign(new Error('Hyperdrive connection timeout'), { code: 'ETIMEDOUT' })
  );
  const select = vi.fn(() => {
    let result: unknown[] = options.rows ?? [];
    let failLookup = false;
    let gateLookup = false;
    const builder = {
      from: vi.fn((table: unknown) => {
        if (table === organizations) {
          result = options.egressEnabled === true ? [{ enabled: true }] : [];
          failLookup =
            options.egressLookupError === true ||
            options.egressLookupError === 'query_failed' ||
            options.egressLookupError === 'wrapped_query_failed' ||
            typeof options.egressLookupError === 'function';
          gateLookup = options.egressLookupGate !== undefined;
        } else {
          result = options.rows ?? [];
          failLookup = false;
          gateLookup = false;
        }
        return builder;
      }),
      innerJoin: vi.fn(() => builder),
      where: vi.fn(() => builder),
      orderBy: vi.fn(() => builder),
      limit: vi.fn(async () => {
        if (gateLookup && options.egressLookupGate !== undefined) {
          await options.egressLookupGate;
        }
        if (failLookup) {
          if (typeof options.egressLookupError === 'function') {
            throw options.egressLookupError();
          }
          if (options.egressLookupError === 'query_failed') {
            throw new DrizzleQueryError(
              'select organizations.settings from organizations where id = $1',
              ['11111111-1111-4111-8111-111111111111']
            );
          }
          if (options.egressLookupError === 'wrapped_query_failed') {
            throw new Error('route lookup wrapper', {
              cause: new DrizzleQueryError(
                'select organizations.settings from organizations where id = $1',
                ['11111111-1111-4111-8111-111111111111']
              ),
            });
          }
          throw routeLookupError;
        }
        return result;
      }),
    };
    return builder;
  });
  mocks.getDb.mockReturnValue({ select });
  mocks.resolveAuth.mockImplementation(async (_env, params: { allowUserAuthorization: boolean }) =>
    params.allowUserAuthorization
      ? (options.userAuth ?? {
          success: false,
          error: { reason: 'no_installation_found', message: '' },
        })
      : (options.auth ?? {
          success: true,
          value: {
            githubToken: 'installation-token',
            installationId: '1',
            appType: 'standard',
            accountLogin: 'bot',
            source: 'installation',
            ownedByOrganizationId: null,
          },
        })
  );
  const context = {
    env: {
      SESSION_INGEST: { getCloudAgentWorkspace },
      GIT_TOKEN_SERVICE: {},
    } as never,
    userId,
    authToken: 'test-token',
    request: new Request('https://worker.test/trpc'),
  } satisfies TRPCContext;
  const caller = router({
    getHostedWorkspacePullRequest,
    getHostedWorkspacePullRequestFile,
  }).createCaller(context);
  return { caller, getCloudAgentWorkspace, select };
}

const cachedRow = { pr_number: 145, pr_url: prUrl, pr_head_sha: headSha };

function fetchMock(...responses: Array<Response | Error>) {
  const mock = vi.fn();
  for (const response of responses) {
    if (response instanceof Error) mock.mockRejectedValueOnce(response);
    else mock.mockResolvedValueOnce(response);
  }
  vi.stubGlobal('fetch', mock);
  return mock;
}

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function bulkFiles(page: number, includes?: string) {
  const files = Array.from({ length: 50 }, (_, index) => ({
    filename: `src/page-${page}-${index}.ts`,
    status: 'modified',
    additions: 1,
    deletions: 0,
    patch: `@@ -1 +1 @@\n-page-${page}-${index}\n+updated\n`,
  }));
  if (includes !== undefined) {
    files[0] = {
      filename: includes,
      status: 'modified',
      additions: 1,
      deletions: 0,
      patch: `@@ -1 +1 @@\n-${includes}\n+updated\n`,
    };
  }
  return files;
}

function nextFilesPage(url: string): number {
  return Number(new URL(url).searchParams.get('page'));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  clearGitHubEgressRouteCacheForTest();
  resetHostedWorkspacePullRequestCachesForTest();
});

describe('getHostedWorkspacePullRequest', () => {
  it('serves the verified linked PR and its bounded file list with the installation credential', async () => {
    const test = fixture({ rows: [cachedRow] });
    const fetch = fetchMock(
      jsonResponse(livePullRequest()),
      jsonResponse(filesPayload),
      jsonResponse([]),
      jsonResponse([]),
      jsonResponse(livePullRequest())
    );

    const result = await test.caller.getHostedWorkspacePullRequest({ workspaceId });

    expect(result).toMatchObject({
      status: 'linked',
      workspaceId,
      reason: null,
      truncated: false,
      pullRequest: {
        number: 145,
        url: prUrl,
        state: 'open',
        draft: false,
        headSha,
        baseRef: 'main',
        repository: { path: '', repoFullName: 'Kilo-Org/cloud' },
        cacheStale: false,
      },
      files: [
        {
          path: 'src/app.ts',
          previousPath: null,
          status: 'modified',
          additions: 3,
          deletions: 1,
          patchAvailable: true,
        },
        {
          path: 'src/image.png',
          previousPath: null,
          status: 'added',
          additions: 0,
          deletions: 0,
          patchAvailable: false,
        },
      ],
    });
    expect(fetch).toHaveBeenCalledTimes(5);
    const headers = (fetch.mock.calls[0]?.[1] as RequestInit | undefined)?.headers as Record<
      string,
      string
    >;
    expect(headers.Authorization).toBe('Bearer installation-token');
    const init = fetch.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(mocks.resolveAuth).toHaveBeenCalledWith(
      expect.anything(),
      { githubRepo: 'kilo-org/cloud', userId, allowUserAuthorization: false },
      undefined
    );
  });

  it('reuses the file list for repeated reads at the same head', async () => {
    const test = fixture({ rows: [cachedRow] });
    const fetch = fetchMock(
      jsonResponse(livePullRequest()),
      jsonResponse(filesPayload),
      jsonResponse([]),
      jsonResponse([]),
      jsonResponse(livePullRequest()),
      jsonResponse(livePullRequest())
    );

    await test.caller.getHostedWorkspacePullRequest({ workspaceId });
    expect(fetch).toHaveBeenCalledTimes(5);
    await test.caller.getHostedWorkspacePullRequest({ workspaceId });
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(fetch.mock.calls[5]?.[0]).not.toContain('/files');
  });

  it('surfaces a timed-out GitHub request as unavailable', async () => {
    const test = fixture({ rows: [cachedRow] });
    fetchMock(
      Object.assign(new Error('The operation was aborted due to timeout'), {
        name: 'TimeoutError',
      })
    );

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'unavailable', reason: 'github_unavailable' }
    );
  });

  it('loads pages with bounded concurrency and processes them in ascending order', async () => {
    const test = fixture({ rows: [cachedRow] });
    const pageResponses = new Map<number, Deferred<Response>>();
    let activePages = 0;
    let maxActivePages = 0;
    const pageRequests: number[] = [];
    const fetch = vi.fn((url: string) => {
      if (!url.includes('/files?')) return Promise.resolve(jsonResponse(livePullRequest()));
      const page = nextFilesPage(url);
      pageRequests.push(page);
      activePages += 1;
      maxActivePages = Math.max(maxActivePages, activePages);
      const response = deferred<Response>();
      pageResponses.set(page, response);
      return response.promise.finally(() => {
        activePages -= 1;
      });
    });
    vi.stubGlobal('fetch', fetch);

    const result = test.caller.getHostedWorkspacePullRequest({ workspaceId });
    await new Promise(resolve => setImmediate(resolve));
    expect(pageRequests).toEqual([1, 2, 3]);
    expect(maxActivePages).toBe(3);

    pageResponses.get(3)?.resolve(jsonResponse(bulkFiles(3)));
    await new Promise(resolve => setImmediate(resolve));
    expect(pageRequests).toEqual([1, 2, 3]);

    pageResponses.get(1)?.resolve(jsonResponse(bulkFiles(1)));
    await new Promise(resolve => setImmediate(resolve));
    expect(pageRequests).toEqual([1, 2, 3, 4]);

    pageResponses.get(2)?.resolve(jsonResponse(bulkFiles(2)));
    pageResponses
      .get(4)
      ?.resolve(
        jsonResponse([{ filename: 'src/final.ts', status: 'modified', additions: 1, deletions: 0 }])
      );

    const resolved = await result;
    expect(resolved).toMatchObject({ status: 'linked', truncated: false });
    expect(resolved.files.map(file => file.path)).toEqual([
      ...bulkFiles(1).map(file => file.filename),
      ...bulkFiles(2).map(file => file.filename),
      ...bulkFiles(3).map(file => file.filename),
      'src/final.ts',
    ]);
    expect(maxActivePages).toBe(3);
    const pullRequests = fetch.mock.calls.filter(([url]) => !String(url).includes('/files?'));
    expect(pullRequests).toHaveLength(2);
  });

  it('ignores speculative later-page failures beyond the first terminal page', async () => {
    const test = fixture({ rows: [cachedRow] });
    const pageRequests: number[] = [];
    const fetch = fetchMock();
    fetch.mockImplementation((url: string) => {
      if (!url.includes('/files?')) return Promise.resolve(jsonResponse(livePullRequest()));
      const page = nextFilesPage(url);
      pageRequests.push(page);
      if (page === 1) return Promise.resolve(jsonResponse(filesPayload));
      return Promise.reject(new Error(`unexpected speculative page ${page}`));
    });

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'linked', truncated: false }
    );
    expect(pageRequests).toEqual([1, 2, 3]);
  });

  it('does not publish an index built across a post-fetch head change', async () => {
    const test = fixture({ rows: [cachedRow] });
    const pullRequestShas = [headSha, otherSha, headSha, headSha];
    const filesCalls: number[] = [];
    const fetch = vi.fn((url: string) => {
      if (url.includes('/files?')) {
        filesCalls.push(nextFilesPage(url));
        return Promise.resolve(jsonResponse(filesPayload));
      }
      const sha = pullRequestShas.shift() ?? headSha;
      return Promise.resolve(
        jsonResponse(
          livePullRequest({
            head: { ref: 'feature/diffs', sha, repo: { full_name: 'Kilo-Org/cloud' } },
          })
        )
      );
    });
    vi.stubGlobal('fetch', fetch);

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'stale', reason: 'pull_request_changed' }
    );
    expect(filesCalls).toEqual([1, 2, 3]);

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'linked' }
    );
    expect(filesCalls).toEqual([1, 2, 3, 1, 2, 3]);
  });

  it('flags a stale cache head without rejecting the live publication', async () => {
    const test = fixture({ rows: [{ ...cachedRow, pr_head_sha: otherSha }] });
    fetchMock(
      jsonResponse(livePullRequest()),
      jsonResponse(filesPayload),
      jsonResponse([]),
      jsonResponse([]),
      jsonResponse(livePullRequest())
    );

    const result = await test.caller.getHostedWorkspacePullRequest({ workspaceId });

    expect(result.pullRequest).toMatchObject({ headSha, cacheStale: true });
  });

  it('returns no PR data when the live head ref is not the workspace branch', async () => {
    const test = fixture({ rows: [cachedRow] });
    const fetch = fetchMock(
      jsonResponse(
        livePullRequest({
          head: { ref: 'another-branch', sha: headSha, repo: { full_name: 'Kilo-Org/cloud' } },
        })
      )
    );

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      {
        status: 'unverified',
        reason: 'head_ref_mismatch',
        pullRequest: null,
        files: [],
      }
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('returns no PR data when the live PR belongs to another repository', async () => {
    const test = fixture({ rows: [cachedRow] });
    fetchMock(
      jsonResponse(
        livePullRequest({
          head: { ref: 'feature/diffs', sha: headSha, repo: { full_name: 'fork/cloud' } },
        })
      )
    );

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'unverified', reason: 'repository_mismatch' }
    );
  });

  it('returns not_linked without resolving a credential when the workspace branch has no cached PR', async () => {
    const test = fixture({ rows: [] });
    const fetch = fetchMock();

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'not_linked', reason: 'no_pull_request', files: [] }
    );
    expect(mocks.resolveAuth).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports credential_required when only a connected-user credential would work', async () => {
    const test = fixture({
      rows: [cachedRow],
      auth: { success: false, error: { reason: 'no_installation_found', message: '' } },
      userAuth: {
        success: true,
        value: {
          githubToken: 'connected-user-token',
          installationId: '1',
          appType: 'standard',
          accountLogin: 'user',
          source: 'user',
        },
      },
    });
    const fetch = fetchMock();

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'credential_required', reason: 'connected_user_required' }
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('distinguishes an unauthorized GitHub read from a missing PR', async () => {
    const denied = fixture({ rows: [cachedRow] });
    fetchMock(jsonResponse({ message: 'Resource not accessible' }, { status: 403 }));
    await expect(
      denied.caller.getHostedWorkspacePullRequest({ workspaceId })
    ).resolves.toMatchObject({ status: 'unavailable', reason: 'github_access_denied' });

    const missing = fixture({ rows: [cachedRow] });
    fetchMock(jsonResponse({ message: 'Not Found' }, { status: 404 }));
    await expect(
      missing.caller.getHostedWorkspacePullRequest({ workspaceId })
    ).resolves.toMatchObject({ status: 'unverified', reason: 'pull_request_not_found' });
  });

  it('maps a secondary GitHub rate limit to a retryable rate-limit result', async () => {
    const test = fixture({ rows: [cachedRow] });
    fetchMock(
      jsonResponse(
        { message: 'You have exceeded a secondary rate limit' },
        { status: 403, headers: { 'retry-after': '60' } }
      )
    );

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'unavailable', reason: 'github_rate_limited' }
    );
  });

  it('returns stale instead of mixing a file list with a newer PR head', async () => {
    const test = fixture({ rows: [cachedRow] });
    fetchMock(
      jsonResponse(livePullRequest()),
      jsonResponse(filesPayload),
      jsonResponse([]),
      jsonResponse([]),
      jsonResponse(
        livePullRequest({
          head: { ref: 'feature/diffs', sha: otherSha, repo: { full_name: 'Kilo-Org/cloud' } },
        })
      )
    );

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      {
        status: 'stale',
        reason: 'pull_request_changed',
        pullRequest: null,
        files: [],
      }
    );
  });

  it('reports a non-GitHub workspace without resolving GitHub authority', async () => {
    const test = fixture({
      workspace: workspace({ repositoryProvider: 'gitlab', gitUrl: 'https://gitlab.com/a/b' }),
      rows: [cachedRow],
    });

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'not_github', reason: 'unsupported_repository' }
    );
    expect(mocks.resolveAuth).not.toHaveBeenCalled();
  });
});

describe('getHostedWorkspacePullRequestFile', () => {
  it('returns the exact patch for the requested path and head', async () => {
    const test = fixture({ rows: [cachedRow] });
    fetchMock(
      jsonResponse(livePullRequest()),
      jsonResponse(filesPayload),
      jsonResponse([]),
      jsonResponse([]),
      jsonResponse(livePullRequest())
    );

    await expect(
      test.caller.getHostedWorkspacePullRequestFile({
        workspaceId,
        path: 'src/app.ts',
        expectedHeadSha: headSha,
      })
    ).resolves.toEqual({
      status: 'available',
      path: 'src/app.ts',
      reason: null,
      omissionReason: null,
      headSha,
      patch: '@@ -1 +1 @@\n-old\n+new\n',
    });
  });

  it('fences the patch on the requested head and reports the live head when it moved', async () => {
    const test = fixture({ rows: [cachedRow] });
    const fetch = fetchMock(jsonResponse(livePullRequest()));

    await expect(
      test.caller.getHostedWorkspacePullRequestFile({
        workspaceId,
        path: 'src/app.ts',
        expectedHeadSha: otherSha,
      })
    ).resolves.toMatchObject({ status: 'stale', headSha, patch: null });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects a patch when the PR head moves during the files fetch', async () => {
    const test = fixture({ rows: [cachedRow] });
    fetchMock(
      jsonResponse(livePullRequest()),
      jsonResponse(filesPayload),
      jsonResponse([]),
      jsonResponse([]),
      jsonResponse(
        livePullRequest({
          head: { ref: 'feature/diffs', sha: otherSha, repo: { full_name: 'Kilo-Org/cloud' } },
        })
      )
    );

    await expect(
      test.caller.getHostedWorkspacePullRequestFile({
        workspaceId,
        path: 'src/app.ts',
        expectedHeadSha: headSha,
      })
    ).resolves.toMatchObject({ status: 'stale', headSha: otherSha, patch: null });
  });

  it('uses the cached page index to fetch only the page holding the requested file', async () => {
    const pageOne = Array.from({ length: 50 }, (_, index) => ({
      filename: `src/bulk-${index}.ts`,
      status: 'modified',
      additions: 1,
      deletions: 0,
      patch: '@@ -1 +1 @@\n-first\n+second\n',
    }));
    const pageTwo = [
      {
        filename: 'src/page-two.ts',
        status: 'modified',
        additions: 2,
        deletions: 0,
        patch: '@@ -1 +1 @@\n-a\n+b\n',
      },
    ];
    const test = fixture({ rows: [cachedRow] });
    const fetch = fetchMock(
      jsonResponse(livePullRequest()),
      jsonResponse(pageOne),
      jsonResponse(pageTwo),
      jsonResponse([]),
      jsonResponse([]),
      jsonResponse(livePullRequest())
    );

    await test.caller.getHostedWorkspacePullRequest({ workspaceId });
    expect(fetch).toHaveBeenCalledTimes(6);

    fetch.mockClear();
    fetch.mockResolvedValueOnce(jsonResponse(livePullRequest()));
    fetch.mockResolvedValueOnce(jsonResponse(pageTwo));
    fetch.mockResolvedValueOnce(jsonResponse(livePullRequest()));

    await expect(
      test.caller.getHostedWorkspacePullRequestFile({
        workspaceId,
        path: 'src/page-two.ts',
        expectedHeadSha: headSha,
      })
    ).resolves.toMatchObject({
      status: 'available',
      patch: '@@ -1 +1 @@\n-a\n+b\n',
    });

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(String(fetch.mock.calls[1]?.[0])).toContain('page=2');
  });

  it('keeps a provider-omitted patch explicit', async () => {
    const test = fixture({ rows: [cachedRow] });
    fetchMock(
      jsonResponse(livePullRequest()),
      jsonResponse(filesPayload),
      jsonResponse([]),
      jsonResponse([]),
      jsonResponse(livePullRequest())
    );

    await expect(
      test.caller.getHostedWorkspacePullRequestFile({
        workspaceId,
        path: 'src/image.png',
        expectedHeadSha: headSha,
      })
    ).resolves.toMatchObject({
      status: 'omitted',
      omissionReason: 'provider_omitted',
      patch: null,
      headSha,
    });
  });

  it('stops a single-file scan at the matching page and ignores speculative failures', async () => {
    const test = fixture({ rows: [cachedRow] });
    const pageRequests: number[] = [];
    const fetch = vi.fn((url: string) => {
      if (!url.includes('/files?')) return Promise.resolve(jsonResponse(livePullRequest()));
      const page = nextFilesPage(url);
      pageRequests.push(page);
      if (page === 1) return Promise.resolve(jsonResponse(bulkFiles(1, 'src/app.ts')));
      return Promise.reject(new Error(`unexpected page ${page}`));
    });
    vi.stubGlobal('fetch', fetch);

    await expect(
      test.caller.getHostedWorkspacePullRequestFile({
        workspaceId,
        path: 'src/app.ts',
        expectedHeadSha: headSha,
      })
    ).resolves.toMatchObject({ status: 'available', patch: expect.any(String) });
    expect(pageRequests).toEqual([1, 2, 3]);
    expect(fetch.mock.calls.filter(([url]) => String(url).includes('/files?'))).toHaveLength(3);
  });

  it('does not publish a partial index from an early single-file match', async () => {
    const test = fixture({ rows: [cachedRow] });
    const pageRequests: number[] = [];
    const fetch = vi.fn((url: string) => {
      if (!url.includes('/files?')) return Promise.resolve(jsonResponse(livePullRequest()));
      const page = nextFilesPage(url);
      pageRequests.push(page);
      if (page === 5) {
        return Promise.resolve(
          jsonResponse(
            bulkFiles(5)
              .slice(0, 1)
              .map(() => {
                return {
                  filename: 'src/late.ts',
                  status: 'modified',
                  additions: 1,
                  deletions: 0,
                  patch: '@@ -1 +1 @@\n-late\n+late\n',
                };
              })
          )
        );
      }
      return Promise.resolve(jsonResponse(bulkFiles(page, page === 1 ? 'src/app.ts' : undefined)));
    });
    vi.stubGlobal('fetch', fetch);

    await expect(
      test.caller.getHostedWorkspacePullRequestFile({
        workspaceId,
        path: 'src/app.ts',
        expectedHeadSha: headSha,
      })
    ).resolves.toMatchObject({ status: 'available' });
    expect(pageRequests).toEqual([1, 2, 3]);

    await expect(
      test.caller.getHostedWorkspacePullRequestFile({
        workspaceId,
        path: 'src/late.ts',
        expectedHeadSha: headSha,
      })
    ).resolves.toMatchObject({ status: 'available', patch: '@@ -1 +1 @@\n-late\n+late\n' });
    expect(pageRequests).toEqual([1, 2, 3, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('serves a cached missing-path read with only the initial PR verification', async () => {
    const test = fixture({ rows: [cachedRow] });
    const fetch = fetchMock(
      jsonResponse(livePullRequest()),
      jsonResponse(filesPayload),
      jsonResponse([]),
      jsonResponse([]),
      jsonResponse(livePullRequest())
    );

    await test.caller.getHostedWorkspacePullRequest({ workspaceId });
    fetch.mockClear();
    fetch.mockResolvedValueOnce(jsonResponse(livePullRequest()));

    await expect(
      test.caller.getHostedWorkspacePullRequestFile({
        workspaceId,
        path: 'src/missing.ts',
        expectedHeadSha: headSha,
      })
    ).resolves.toMatchObject({ status: 'not_listed' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).not.toContain('/files?');
  });

  it('rejects a cached-page patch when the PR head moves during the page fetch', async () => {
    const pageOne = bulkFiles(1, 'src/app.ts').slice(0, 2);
    const test = fixture({ rows: [cachedRow] });
    const fetch = fetchMock(
      jsonResponse(livePullRequest()),
      jsonResponse(pageOne),
      jsonResponse([]),
      jsonResponse([]),
      jsonResponse(livePullRequest())
    );

    await test.caller.getHostedWorkspacePullRequest({ workspaceId });
    fetch.mockClear();
    fetch.mockResolvedValueOnce(jsonResponse(livePullRequest()));
    fetch.mockResolvedValueOnce(jsonResponse(pageOne));
    fetch.mockResolvedValueOnce(
      jsonResponse(
        livePullRequest({
          head: { ref: 'feature/diffs', sha: otherSha, repo: { full_name: 'Kilo-Org/cloud' } },
        })
      )
    );

    await expect(
      test.caller.getHostedWorkspacePullRequestFile({
        workspaceId,
        path: 'src/app.ts',
        expectedHeadSha: headSha,
      })
    ).resolves.toMatchObject({ status: 'stale', headSha: otherSha, patch: null });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('reports a path that the PR does not list', async () => {
    const test = fixture({ rows: [cachedRow] });
    fetchMock(
      jsonResponse(livePullRequest()),
      jsonResponse(filesPayload),
      jsonResponse([]),
      jsonResponse([]),
      jsonResponse(livePullRequest())
    );

    await expect(
      test.caller.getHostedWorkspacePullRequestFile({
        workspaceId,
        path: 'src/missing.ts',
        expectedHeadSha: headSha,
      })
    ).resolves.toMatchObject({ status: 'not_listed', headSha });
  });

  it('carries the linked-PR failure through the per-file read', async () => {
    const test = fixture({ rows: [] });
    const fetch = fetchMock();

    await expect(
      test.caller.getHostedWorkspacePullRequestFile({
        workspaceId,
        path: 'src/app.ts',
        expectedHeadSha: headSha,
      })
    ).resolves.toMatchObject({ status: 'not_linked', reason: 'no_pull_request' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('hosted workspace pull request egress route', () => {
  const ORGANIZATION = '11111111-1111-4111-8111-111111111111';
  const enrolledWorkspace = workspace({ organizationId: ORGANIZATION });
  let logSpy: MockInstance<typeof console.log>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  function refusals(): Record<string, unknown>[] {
    return logSpy.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
  }

  function installationAuth(ownedByOrganizationId: string | null | undefined) {
    return {
      success: true,
      value: {
        githubToken: 'installation-token',
        installationId: '1',
        appType: 'standard',
        accountLogin: 'bot',
        source: 'installation',
        ...(ownedByOrganizationId === undefined ? {} : { ownedByOrganizationId }),
      },
    };
  }

  function egressFetchChain() {
    return vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(livePullRequest()))
      .mockResolvedValueOnce(jsonResponse(filesPayload))
      .mockResolvedValueOnce(jsonResponse([]))
      .mockResolvedValueOnce(jsonResponse([]))
      .mockResolvedValueOnce(jsonResponse(livePullRequest()));
  }

  it('routes the enabled workspace organization through the egress', async () => {
    const egressFetch = egressFetchChain();
    egressMocks.create.mockReturnValue(egressFetch);
    const directFetch = fetchMock();
    const test = fixture({
      rows: [cachedRow],
      workspace: enrolledWorkspace,
      egressEnabled: true,
      auth: installationAuth(ORGANIZATION),
    });

    const result = await test.caller.getHostedWorkspacePullRequest({ workspaceId });

    expect(result).toMatchObject({
      status: 'linked',
      pullRequest: { headSha },
    });
    expect(egressMocks.create).toHaveBeenCalledTimes(1);
    expect(egressMocks.create.mock.calls[0]?.[1]).toBe(ORGANIZATION);
    expect(egressFetch).toHaveBeenCalledTimes(5);
    expect(egressFetch.mock.calls[0]?.[0]).toEqual(expect.stringContaining('/pulls/145'));
    expect(directFetch).not.toHaveBeenCalled();
    expect(refusals()).toEqual([]);
  });

  it('keeps a disabled organization on the direct transport', async () => {
    const egressFetch = vi.fn();
    egressMocks.create.mockReturnValue(egressFetch);
    const directFetch = fetchMock(
      jsonResponse(livePullRequest()),
      jsonResponse(filesPayload),
      jsonResponse([]),
      jsonResponse([]),
      jsonResponse(livePullRequest())
    );
    const test = fixture({
      rows: [cachedRow],
      workspace: enrolledWorkspace,
      auth: installationAuth(ORGANIZATION),
    });

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'linked' }
    );
    expect(egressMocks.create).not.toHaveBeenCalled();
    expect(egressFetch).not.toHaveBeenCalled();
    expect(directFetch).toHaveBeenCalledTimes(5);
    expect(refusals()).toEqual([]);
  });

  it.each([null, undefined, '22222222-2222-4222-8222-222222222222'])(
    'does not use a direct installation owned by %s for an organization workspace',
    async owner => {
      const directFetch = fetchMock(
        jsonResponse(livePullRequest()),
        jsonResponse(filesPayload),
        jsonResponse(livePullRequest())
      );
      const test = fixture({
        rows: [cachedRow],
        workspace: enrolledWorkspace,
        auth: installationAuth(owner),
      });

      await expect(
        test.caller.getHostedWorkspacePullRequest({ workspaceId })
      ).resolves.toMatchObject({ status: 'unavailable', reason: 'installation_unavailable' });
      expect(directFetch).not.toHaveBeenCalled();
    }
  );

  it('refuses a personal installation for an enrolled organization', async () => {
    const egressFetch = vi.fn();
    egressMocks.create.mockReturnValue(egressFetch);
    const directFetch = fetchMock();
    const test = fixture({
      rows: [cachedRow],
      workspace: enrolledWorkspace,
      egressEnabled: true,
      auth: installationAuth(null),
      userAuth: installationAuth(ORGANIZATION),
    });

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'unavailable', reason: 'installation_unavailable' }
    );
    expect(egressMocks.create).not.toHaveBeenCalled();
    expect(egressFetch).not.toHaveBeenCalled();
    expect(directFetch).not.toHaveBeenCalled();
    expect(mocks.resolveAuth).toHaveBeenCalledTimes(1);
    expect(refusals()).toEqual([
      {
        event: 'hosted_workspace_pull_request_egress_refused',
        code: 'egress_installation_owner_mismatch',
        caller: 'cloud-agent-next',
      },
    ]);
  });

  it('refuses an enabled organization when the installation owner is missing', async () => {
    const egressFetch = vi.fn();
    egressMocks.create.mockReturnValue(egressFetch);
    const directFetch = fetchMock();
    const test = fixture({
      rows: [cachedRow],
      workspace: enrolledWorkspace,
      egressEnabled: true,
      auth: installationAuth(undefined),
    });

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'unavailable', reason: 'installation_unavailable' }
    );
    expect(egressMocks.create).not.toHaveBeenCalled();
    expect(egressFetch).not.toHaveBeenCalled();
    expect(directFetch).not.toHaveBeenCalled();
    expect(refusals()).toEqual([
      {
        event: 'hosted_workspace_pull_request_egress_refused',
        code: 'egress_installation_owner_mismatch',
        caller: 'cloud-agent-next',
      },
    ]);
  });

  it('refuses an enabled organization when only a user credential exists', async () => {
    const test = fixture({
      rows: [cachedRow],
      workspace: enrolledWorkspace,
      egressEnabled: true,
      auth: { success: false, error: { reason: 'no_installation_found', message: '' } },
      userAuth: {
        success: true,
        value: {
          githubToken: 'connected-user-token',
          installationId: '1',
          appType: 'standard',
          accountLogin: 'user',
          source: 'user',
          ownedByOrganizationId: ORGANIZATION,
        },
      },
    });
    const directFetch = fetchMock();

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'unavailable', reason: 'installation_unavailable' }
    );
    expect(egressMocks.create).not.toHaveBeenCalled();
    expect(directFetch).not.toHaveBeenCalled();
    expect(mocks.resolveAuth).toHaveBeenCalledTimes(1);
    expect(mocks.resolveAuth.mock.calls[0]?.[1]).toMatchObject({ allowUserAuthorization: false });
    expect(refusals()).toEqual([
      {
        event: 'hosted_workspace_pull_request_egress_refused',
        code: 'egress_installation_lookup_failed',
        caller: 'cloud-agent-next',
        reason: 'no_installation_found',
      },
    ]);
  });

  it('refuses an enabled organization when the egress cannot start', async () => {
    egressMocks.create.mockImplementation(() => {
      throw new TypeError('egress configuration unavailable');
    });
    const directFetch = fetchMock();
    const test = fixture({
      rows: [cachedRow],
      workspace: enrolledWorkspace,
      egressEnabled: true,
      auth: installationAuth(ORGANIZATION),
    });

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'unavailable', reason: 'github_unavailable' }
    );
    expect(directFetch).not.toHaveBeenCalled();
    // The egress client already logs an invalid configuration; the handler does not repeat it.
    expect(refusals()).toEqual([]);
  });

  it('does not duplicate the shared egress client log when the STS binding is missing', async () => {
    egressMocks.create.mockImplementation(() => {
      throw new Error('The STS service binding is missing');
    });
    const directFetch = fetchMock();
    const test = fixture({
      rows: [cachedRow],
      workspace: enrolledWorkspace,
      egressEnabled: true,
      auth: installationAuth(ORGANIZATION),
    });

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'unavailable', reason: 'github_unavailable' }
    );
    expect(directFetch).not.toHaveBeenCalled();
    // The shared egress client already emits github_egress_client_failed for the missing binding.
    expect(refusals()).toEqual([]);
  });

  it('fails closed without user fallback when the route lookup times out', async () => {
    const directFetch = fetchMock();
    const test = fixture({
      rows: [cachedRow],
      workspace: enrolledWorkspace,
      egressLookupError: true,
      auth: installationAuth(ORGANIZATION),
      userAuth: installationAuth(ORGANIZATION),
    });

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'unavailable', reason: 'github_unavailable' }
    );
    expect(mocks.resolveAuth).toHaveBeenCalledTimes(1);
    expect(mocks.resolveAuth.mock.calls[0]?.[1]).toMatchObject({ allowUserAuthorization: false });
    expect(directFetch).not.toHaveBeenCalled();
    const logs = refusals();
    expect(logs).toEqual([
      {
        event: 'hosted_workspace_pull_request_egress_refused',
        code: 'egress_route_lookup_failed',
        caller: 'cloud-agent-next',
        reason: 'connection_timeout',
      },
    ]);
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain('select organizations.settings');
    expect(serialized).not.toContain(ORGANIZATION);
  });

  it.each([
    {
      label: 'a timeout with varying driver text and organization details',
      makeError: () =>
        new DrizzleQueryError(
          'select organizations.settings from organizations where id = $1',
          [ORGANIZATION],
          Object.assign(new Error(`connect ETIMEDOUT ${ORGANIZATION} password=secret`), {
            code: 'ETIMEDOUT',
          })
        ),
      reason: 'connection_timeout',
    },
    {
      label: 'a varying driver message and code',
      makeError: () =>
        Object.assign(new Error('select organizations.settings from organizations where id = $1'), {
          code: '08006',
        }),
      reason: 'unknown_error',
    },
    {
      label: 'a varying driver message without a code',
      makeError: () =>
        new Error(`select organizations.settings from organizations where id = ${ORGANIZATION}`),
      reason: 'unknown_error',
    },
    {
      label: 'a non-Error object with timeout details',
      makeError: () => ({ code: 'ETIMEDOUT', message: 'select * from organizations' }),
      reason: 'unknown_error',
    },
    {
      label: 'a non-Error string',
      makeError: () => 'ETIMEDOUT: select organizations.settings',
      reason: 'unknown_error',
    },
    {
      label: 'a timeout beyond the bounded cause depth',
      makeError: () => {
        let current: Error = Object.assign(new Error(`timeout ${ORGANIZATION}`), {
          code: 'ETIMEDOUT',
        });
        for (let depth = 0; depth < 5; depth++) {
          current = new Error('route lookup wrapper', { cause: current });
        }
        return current;
      },
      reason: 'unknown_error',
    },
  ])('bounds the route-lookup refusal reason for $label', async ({ makeError, reason }) => {
    const directFetch = fetchMock();
    const test = fixture({
      rows: [cachedRow],
      workspace: enrolledWorkspace,
      egressLookupError: makeError,
      auth: installationAuth(ORGANIZATION),
      userAuth: installationAuth(ORGANIZATION),
    });

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'unavailable', reason: 'github_unavailable' }
    );
    expect(mocks.resolveAuth).toHaveBeenCalledTimes(1);
    expect(mocks.resolveAuth.mock.calls[0]?.[1]).toMatchObject({ allowUserAuthorization: false });
    expect(directFetch).not.toHaveBeenCalled();
    const logs = refusals();
    expect(logs).toEqual([
      {
        event: 'hosted_workspace_pull_request_egress_refused',
        code: 'egress_route_lookup_failed',
        caller: 'cloud-agent-next',
        reason,
      },
    ]);
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain('select organizations');
    expect(serialized).not.toContain('select * from organizations');
    expect(serialized).not.toContain(ORGANIZATION);
    expect(serialized).not.toContain('ETIMEDOUT');
    expect(serialized).not.toContain('password=secret');
    expect(serialized).not.toContain('08006');
    expect(serialized).not.toContain('route lookup wrapper');
  });

  it('fails closed on a route lookup error during a file read', async () => {
    const directFetch = fetchMock();
    const test = fixture({
      rows: [cachedRow],
      workspace: enrolledWorkspace,
      egressLookupError: () =>
        Object.assign(new Error('select organizations.settings from organizations where id = $1'), {
          code: '08006',
        }),
      auth: installationAuth(ORGANIZATION),
      userAuth: installationAuth(ORGANIZATION),
    });

    await expect(
      test.caller.getHostedWorkspacePullRequestFile({
        workspaceId,
        path: 'src/app.ts',
        expectedHeadSha: headSha,
      })
    ).resolves.toMatchObject({
      status: 'unavailable',
      reason: 'github_unavailable',
    });
    expect(mocks.resolveAuth).toHaveBeenCalledTimes(1);
    expect(mocks.resolveAuth.mock.calls[0]?.[1]).toMatchObject({ allowUserAuthorization: false });
    expect(directFetch).not.toHaveBeenCalled();
    const logs = refusals();
    expect(logs).toEqual([
      {
        event: 'hosted_workspace_pull_request_egress_refused',
        code: 'egress_route_lookup_failed',
        caller: 'cloud-agent-next',
        reason: 'unknown_error',
      },
    ]);
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain('select organizations');
    expect(serialized).not.toContain(ORGANIZATION);
  });

  it('does not leak SQL from a query error without an Error cause', async () => {
    const directFetch = fetchMock();
    const test = fixture({
      rows: [cachedRow],
      workspace: enrolledWorkspace,
      egressLookupError: 'query_failed',
      auth: installationAuth(ORGANIZATION),
      userAuth: installationAuth(ORGANIZATION),
    });

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'unavailable', reason: 'github_unavailable' }
    );
    expect(mocks.resolveAuth).toHaveBeenCalledTimes(1);
    expect(mocks.resolveAuth.mock.calls[0]?.[1]).toMatchObject({ allowUserAuthorization: false });
    expect(directFetch).not.toHaveBeenCalled();
    const logs = refusals();
    expect(logs).toEqual([
      {
        event: 'hosted_workspace_pull_request_egress_refused',
        code: 'egress_route_lookup_failed',
        caller: 'cloud-agent-next',
        reason: 'query_failed',
      },
    ]);
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain('select organizations.settings');
    expect(serialized).not.toContain(ORGANIZATION);
  });

  it('does not leak SQL from a wrapped query error without an Error cause', async () => {
    const directFetch = fetchMock();
    const test = fixture({
      rows: [cachedRow],
      workspace: enrolledWorkspace,
      egressLookupError: 'wrapped_query_failed',
      auth: installationAuth(ORGANIZATION),
      userAuth: installationAuth(ORGANIZATION),
    });

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'unavailable', reason: 'github_unavailable' }
    );
    expect(mocks.resolveAuth).toHaveBeenCalledTimes(1);
    expect(mocks.resolveAuth.mock.calls[0]?.[1]).toMatchObject({ allowUserAuthorization: false });
    expect(directFetch).not.toHaveBeenCalled();
    const logs = refusals();
    expect(logs).toEqual([
      {
        event: 'hosted_workspace_pull_request_egress_refused',
        code: 'egress_route_lookup_failed',
        caller: 'cloud-agent-next',
        reason: 'query_failed',
      },
    ]);
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain('select organizations.settings');
    expect(serialized).not.toContain(ORGANIZATION);
  });

  it('starts the installation credential lookup concurrently with the route lookup', async () => {
    const routeGate = deferred<void>();
    const authGate = deferred<unknown>();
    const directFetch = fetchMock(
      jsonResponse(livePullRequest()),
      jsonResponse(filesPayload),
      jsonResponse([]),
      jsonResponse([]),
      jsonResponse(livePullRequest())
    );
    const test = fixture({
      rows: [cachedRow],
      workspace: enrolledWorkspace,
      egressEnabled: false,
      egressLookupGate: routeGate.promise,
      auth: installationAuth(ORGANIZATION),
    });
    mocks.resolveAuth.mockImplementation(() => authGate.promise);

    const pending = test.caller.getHostedWorkspacePullRequest({ workspaceId });
    await new Promise(resolve => setImmediate(resolve));
    expect(mocks.resolveAuth).toHaveBeenCalledTimes(1);
    expect(mocks.resolveAuth.mock.calls[0]?.[1]).toMatchObject({ allowUserAuthorization: false });
    expect(directFetch).not.toHaveBeenCalled();

    routeGate.resolve();
    authGate.resolve(installationAuth(ORGANIZATION));
    await expect(pending).resolves.toMatchObject({ status: 'linked' });
    expect(directFetch).toHaveBeenCalledTimes(5);
  });

  it('preserves route-failure precedence when the concurrent credential lookup rejects', async () => {
    const test = fixture({
      rows: [cachedRow],
      workspace: enrolledWorkspace,
      egressEnabled: true,
      egressLookupError: true,
      auth: installationAuth(ORGANIZATION),
    });
    mocks.resolveAuth.mockRejectedValue(new Error('credential lookup failed'));

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'unavailable', reason: 'github_unavailable' }
    );
    expect(refusals()).toEqual([
      {
        event: 'hosted_workspace_pull_request_egress_refused',
        code: 'egress_route_lookup_failed',
        caller: 'cloud-agent-next',
        reason: 'connection_timeout',
      },
    ]);
  });

  it('does not repeat a lookup refusal the token-service client already logged', async () => {
    const directFetch = fetchMock();
    const test = fixture({
      rows: [cachedRow],
      workspace: enrolledWorkspace,
      egressEnabled: true,
      auth: { success: false, error: { reason: 'rpc_error', message: '' } },
    });

    await expect(test.caller.getHostedWorkspacePullRequest({ workspaceId })).resolves.toMatchObject(
      { status: 'unavailable', reason: 'installation_unavailable' }
    );
    expect(directFetch).not.toHaveBeenCalled();
    expect(refusals()).toEqual([]);
  });
});
