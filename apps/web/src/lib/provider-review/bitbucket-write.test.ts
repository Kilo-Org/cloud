import { describe, expect, it, beforeEach, afterEach } from '@jest/globals';
import {
  addComment,
  BITBUCKET_AUTO_MERGE_UNSUPPORTED_REASON,
  BITBUCKET_PR_REVIEW_CAPABILITIES,
  BITBUCKET_REACTIONS_UNSUPPORTED_REASON,
  BITBUCKET_THREAD_RESOLUTION_UNSUPPORTED_REASON,
  mergePullRequest,
  replyToComment,
  resolveThread,
  submitReview,
  unresolveThread,
} from './bitbucket-write';
import { BITBUCKET_STALE_HEAD_REASON, BitbucketReviewError } from './bitbucket-authorization';
import { listDiscussions, resetTaskEvidenceCacheForTest } from './bitbucket-read';
import type * as BitbucketTestHarness from './bitbucket-test-harness';
import {
  ORG_OWNER,
  WORKSPACE,
  captureRejection,
  drainTasks,
  jsonResponse,
  mockGetBitbucketWorkspaceAccessTokenStatus,
  mockReadCachedRepositories,
  waitUntil,
} from './bitbucket-test-harness';

let mockRejectInlineWithNullRemaining = 0;

jest.mock('./bitbucket-read', () => {
  const actual = jest.requireActual('./bitbucket-read') as {
    requestBitbucketJson: (
      access: unknown,
      path: string,
      request?: { method?: string }
    ) => Promise<unknown>;
  };
  return {
    ...actual,
    requestBitbucketJson: (access: unknown, path: string, request?: { method?: string }) => {
      if (
        mockRejectInlineWithNullRemaining > 0 &&
        path.endsWith('/comments') &&
        request?.method === 'POST'
      ) {
        mockRejectInlineWithNullRemaining -= 1;
        if (mockRejectInlineWithNullRemaining === 0) return Promise.reject(null);
      }
      return actual.requestBitbucketJson(access, path, request);
    },
  };
});

jest.mock('@/lib/integrations/platforms/bitbucket/workspace-access-token-repository-cache', () => {
  const { createWorkspaceAccessTokenRepositoryCacheMock } = jest.requireActual(
    './bitbucket-test-harness'
  ) as typeof BitbucketTestHarness;
  return createWorkspaceAccessTokenRepositoryCacheMock();
});

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  GIT_TOKEN_SERVICE_API_URL: 'https://token-service.example.com',
}));

jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateInternalServiceToken: jest.fn(async () => 'svc-mock-token'),
  TOKEN_EXPIRY: { fiveMinutes: 300 },
}));

jest.mock('@/lib/integrations/platforms/git-forge-grants', () => ({
  ...jest.requireActual('@/lib/integrations/platforms/git-forge-grants'),
  mintGitForgeToken: jest.fn(async () => ({ kind: 'ok', token: 'uts-fixture-token' })),
}));

// The release sender carries the UTS browser bearer beside the Web workload proof; the wire
// suite proves that assembly, so this suite stands in for it.
jest.mock('@/lib/integrations/platforms/git-token-service-auth', () => ({
  gitTokenServiceAuth: jest.fn(async () => ({
    headers: { Authorization: 'Bearer svc-mock-token' },
  })),
}));

// The workspace grant read is the authorization layer's one DB lookup; the fixture ids in
// this suite are not UUIDs, so it resolves from a stub row instead of the test database.
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [
            {
              metadata: {
                displayName: 'Fixture',
                workflowGrantId: '12345678-1234-4234-9234-123456789abc',
              },
              createdByUserId: 'user_1',
              member: true,
            },
          ],
        }),
      }),
    }),
  },
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: () => {},
  warnExceptInTest: () => {},
}));

const HEAD_SHA = 'abc123def4567890';

const openPr = {
  id: 12,
  state: 'OPEN',
  source: { commit: { hash: HEAD_SHA } },
};

let fetchMock: jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  mockRejectInlineWithNullRemaining = 0;
  resetTaskEvidenceCacheForTest();
  mockGetBitbucketWorkspaceAccessTokenStatus.mockResolvedValue({
    status: 'connected',
    integrationId: 'intg_1',
    workspace: { ...WORKSPACE, displayName: 'Acme' },
  });
  mockReadCachedRepositories.mockResolvedValue({
    status: 'available',
    repositories: [
      {
        id: '87654321-4321-4321-4321-210987654321',
        workspaceUuid: WORKSPACE.uuid,
        name: 'repo',
        fullName: 'acme/repo',
        private: true,
        defaultBranch: 'main',
      },
    ],
    syncedAt: '2026-09-06T00:00:00.000Z',
  });
  fetchMock = jest.fn();
  fetchMock.mockImplementation(async (url: string | URL) => {
    const parsed = new URL(url.toString());
    if (url.toString().includes('token-service.example.com')) {
      return jsonResponse({
        status: 'available',
        token: 'at-mock-token',
        workspace: WORKSPACE,
      });
    }
    if (parsed.pathname.endsWith('/pullrequests/12')) return jsonResponse(openPr);
    if (parsed.pathname.endsWith('/tasks')) {
      return jsonResponse({
        pagelen: 100,
        values: [{ id: 7, resolved_on: null, comment: { id: 101 } }],
        next: null,
      });
    }
    if (parsed.pathname.endsWith('/comments/101')) {
      // Bitbucket never sends task_count on comments; the write layer must
      // decide from the task collection alone.
      return jsonResponse({ id: 101 });
    }
    return jsonResponse({ pagelen: 50, values: [], next: null });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(() => {
  jest.restoreAllMocks();
});

function bitbucketCalls(): Array<{ url: URL; init: Record<string, unknown> }> {
  return fetchMock.mock.calls
    .map(call => ({
      url: new URL(String(call[0])),
      init: (call[1] ?? {}) as Record<string, unknown>,
    }))
    .filter(call => call.url.hostname === 'api.bitbucket.org');
}

describe('addComment', () => {
  it('posts the raw content to the pull request comments collection', async () => {
    const result = await addComment({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      body: 'A review comment',
    });

    expect(result).toEqual({ done: true, replayed: false });
    const calls = bitbucketCalls();
    const post = calls.find(call => call.init.method === 'POST');
    expect(post?.url.pathname).toBe('/2.0/repositories/acme/repo/pullrequests/12/comments');
    expect(JSON.parse(String(post?.init.body))).toEqual({
      content: { raw: 'A review comment' },
    });
  });

  it('a RIGHT anchor posts an inline comment anchored on the destination line', async () => {
    await addComment({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      body: 'Inline on the new side',
      anchor: { path: 'src/deploy.ts', side: 'RIGHT', line: 42 },
    });

    const post = bitbucketCalls().find(call => call.init.method === 'POST');
    expect(JSON.parse(String(post?.init.body))).toEqual({
      content: { raw: 'Inline on the new side' },
      inline: { path: 'src/deploy.ts', to: 42 },
    });
  });

  it('a LEFT anchor posts an inline comment anchored on the source line', async () => {
    await addComment({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      body: 'Inline on the old side',
      anchor: { path: 'src/deploy.ts', side: 'LEFT', line: 7 },
    });

    const post = bitbucketCalls().find(call => call.init.method === 'POST');
    expect(JSON.parse(String(post?.init.body))).toEqual({
      content: { raw: 'Inline on the old side' },
      inline: { path: 'src/deploy.ts', from: 7 },
    });
  });

  it('a RIGHT startLine range anchors the destination line, never an unrelated source line', async () => {
    await addComment({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      body: 'This block',
      anchor: { path: 'src/deploy.ts', side: 'RIGHT', line: 20, startLine: 10 },
    });

    const post = bitbucketCalls().find(call => call.init.method === 'POST');
    // Bitbucket's from/to are source-side and destination-side line numbers,
    // not a one-sided range: `from: startLine` would anchor an unrelated old
    // line. The range anchors its end line on the tapped (destination) side.
    expect(JSON.parse(String(post?.init.body))).toEqual({
      content: { raw: 'This block' },
      inline: { path: 'src/deploy.ts', to: 20 },
    });
  });

  it('a LEFT startLine range anchors the source line, never an invented new-side line', async () => {
    await addComment({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      body: 'This block',
      anchor: { path: 'src/deploy.ts', side: 'LEFT', line: 20, startLine: 10 },
    });

    const post = bitbucketCalls().find(call => call.init.method === 'POST');
    expect(JSON.parse(String(post?.init.body))).toEqual({
      content: { raw: 'This block' },
      inline: { path: 'src/deploy.ts', from: 20 },
    });
  });

  it('classifies a provider 400 on an anchored comment as bad_request', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      return new Response(null, { status: 400 });
    });

    const error = await captureRejection(
      addComment({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        body: 'x',
        anchor: { path: 'src/deploy.ts', side: 'RIGHT', line: 999_999 },
      })
    );

    expect(error.kind).toBe('bad_request');
    expect(error.retryable).toBe(false);
  });

  it('maps a provider 403 to non-retryable forbidden', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      return new Response(null, { status: 403 });
    });

    const error = await captureRejection(
      addComment({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        body: 'Nope',
      })
    );

    expect(error).toBeInstanceOf(BitbucketReviewError);
    expect(error.kind).toBe('forbidden');
    expect(error.retryable).toBe(false);
  });
});

describe('replyToComment', () => {
  it('posts a reply carrying the parent comment id', async () => {
    const result = await replyToComment({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      commentId: '101',
      body: 'A reply',
    });

    expect(result).toEqual({ done: true, replayed: false });
    const calls = bitbucketCalls();
    const post = calls.find(call => call.init.method === 'POST');
    expect(post?.url.pathname).toBe('/2.0/repositories/acme/repo/pullrequests/12/comments');
    expect(JSON.parse(String(post?.init.body))).toEqual({
      content: { raw: 'A reply' },
      parent: { id: 101 },
    });
  });

  it('refuses a non-numeric comment id as bad_request without any provider call', async () => {
    const error = await captureRejection(
      replyToComment({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        commentId: 'not-a-number',
        body: 'A reply',
      })
    );

    expect(error.kind).toBe('bad_request');
    expect(bitbucketCalls()).toEqual([]);
  });
});

describe('submitReview', () => {
  it('maps approve to the participants state approved for the connected identity', async () => {
    const result = await submitReview({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      event: 'approve',
    });

    expect(result).toEqual({ done: true, replayed: false });
    const put = bitbucketCalls().find(
      call => call.init.method === 'PUT' && call.url.pathname.includes('/participants/')
    );
    // The participant id is the server-derived workspace uuid: a workspace
    // access token cannot resolve an account itself (/2.0/user answers 403).
    expect(put?.url.pathname).toBe(
      `/2.0/repositories/acme/repo/pullrequests/12/participants/${encodeURIComponent(WORKSPACE.uuid)}`
    );
    expect(JSON.parse(String(put?.init.body))).toEqual({ state: 'approved' });
    expect(bitbucketCalls().some(call => call.url.pathname === '/2.0/user')).toBe(false);
  });

  it('maps request_changes to participants state changes_requested', async () => {
    const result = await submitReview({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      event: 'request_changes',
    });

    expect(result).toEqual({ done: true, replayed: false });
    const put = bitbucketCalls().find(
      call => call.init.method === 'PUT' && call.url.pathname.includes('/participants/')
    );
    expect(JSON.parse(String(put?.init.body))).toEqual({
      state: 'changes_requested',
    });
  });

  it('maps comment to clearing the own approval state and posts the body', async () => {
    const result = await submitReview({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      event: 'comment',
      body: 'Read this first',
    });

    expect(result).toEqual({ done: true, replayed: false });
    const put = bitbucketCalls().find(
      call => call.init.method === 'PUT' && call.url.pathname.includes('/participants/')
    );
    expect(JSON.parse(String(put?.init.body))).toEqual({ state: null });
    const post = bitbucketCalls().find(call => call.init.method === 'POST');
    expect(JSON.parse(String(post?.init.body))).toEqual({
      content: { raw: 'Read this first' },
    });
  });

  it('refuses a comment review without a body before any provider call', async () => {
    const error = await captureRejection(
      submitReview({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        event: 'comment',
      })
    );

    expect(error.kind).toBe('bad_request');
    expect(bitbucketCalls()).toEqual([]);
  });

  it('refuses a stale expected head on approve before any write', async () => {
    const error = await captureRejection(
      submitReview({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        event: 'approve',
        body: 'LGTM',
        expectedHeadSha: 'f'.repeat(40),
      })
    );

    expect(error.kind).toBe('stale_head');
    expect(error.retryable).toBe(false);
    expect(bitbucketCalls().some(call => call.init.method === 'PUT')).toBe(false);
    expect(bitbucketCalls().some(call => call.init.method === 'POST')).toBe(false);
  });

  it('reports a closed pull request before a moved head when approving with an expected head', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12')) {
        return jsonResponse({
          ...openPr,
          state: 'DECLINED',
          source: { commit: { hash: 'f'.repeat(40) } },
        });
      }
      return jsonResponse({});
    });

    const error = await captureRejection(
      submitReview({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        event: 'approve',
        expectedHeadSha: HEAD_SHA,
      })
    );

    expect(error.kind).toBe('bad_request');
    expect(error.message).toBe('The pull request is closed.');
    expect(bitbucketCalls().some(call => call.init.method === 'PUT')).toBe(false);
    expect(bitbucketCalls().some(call => call.init.method === 'POST')).toBe(false);
  });

  it('refuses to approve a non-open pull request before any write', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12')) {
        return jsonResponse({ ...openPr, state: 'DECLINED' });
      }
      return jsonResponse({});
    });

    const error = await captureRejection(
      submitReview({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        event: 'approve',
        expectedHeadSha: HEAD_SHA,
      })
    );

    expect(error.kind).toBe('bad_request');
    expect(bitbucketCalls().some(call => call.init.method === 'PUT')).toBe(false);
    expect(bitbucketCalls().some(call => call.init.method === 'POST')).toBe(false);
  });

  it('refuses to approve a non-open pull request without a caller head fence', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12')) {
        return jsonResponse({ ...openPr, state: 'DECLINED' });
      }
      return jsonResponse({});
    });

    const error = await captureRejection(
      submitReview({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        event: 'approve',
      })
    );

    expect(error.kind).toBe('bad_request');
    expect(bitbucketCalls().some(call => call.init.method === 'PUT')).toBe(false);
    expect(bitbucketCalls().some(call => call.init.method === 'POST')).toBe(false);
  });

  it('refuses an approval when the source commit hash is missing', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12')) {
        return jsonResponse({ id: 12, state: 'OPEN' });
      }
      return jsonResponse({});
    });

    const error = await captureRejection(
      submitReview({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        event: 'approve',
      })
    );

    expect(error.kind).toBe('stale_head');
    expect(error.retryable).toBe(false);
    expect(bitbucketCalls().some(call => call.init.method === 'PUT')).toBe(false);
    expect(bitbucketCalls().some(call => call.init.method === 'POST')).toBe(false);
  });

  it('skips the approval and summary when the head moves while inline comments post without a caller fence', async () => {
    let prReads = 0;
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12')) {
        prReads += 1;
        return jsonResponse(
          prReads === 1 ? openPr : { ...openPr, source: { commit: { hash: 'b'.repeat(40) } } }
        );
      }
      if (parsed.pathname.endsWith('/comments')) {
        return jsonResponse({ id: 101 });
      }
      return jsonResponse({});
    });

    const error = await captureRejection(
      submitReview({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        event: 'approve',
        body: 'LGTM',
        comments: [{ path: 'a.ts', side: 'RIGHT', line: 3, body: 'first' }],
      })
    );

    expect(error.kind).toBe('retryable');
    expect(error.retryable).toBe(true);
    const calls = bitbucketCalls();
    expect(calls.some(call => call.init.method === 'PUT')).toBe(false);
    expect(calls.filter(call => call.init.method === 'POST')).toHaveLength(1);
  });

  it('skips the approval when the pull request closes while inline comments post', async () => {
    let prReads = 0;
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12')) {
        prReads += 1;
        return jsonResponse(prReads === 1 ? openPr : { ...openPr, state: 'MERGED' });
      }
      if (parsed.pathname.endsWith('/comments')) {
        return jsonResponse({ id: 101 });
      }
      return jsonResponse({});
    });

    const error = await captureRejection(
      submitReview({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        event: 'approve',
        body: 'LGTM',
        comments: [{ path: 'a.ts', side: 'RIGHT', line: 3, body: 'first' }],
      })
    );

    expect(error.kind).toBe('retryable');
    expect(error.retryable).toBe(true);
    const calls = bitbucketCalls();
    expect(calls.some(call => call.init.method === 'PUT')).toBe(false);
    expect(calls.filter(call => call.init.method === 'POST')).toHaveLength(1);
  });

  it('skips the participant write and summary when the head moves while inline comments post on request_changes', async () => {
    let prReads = 0;
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12')) {
        prReads += 1;
        return jsonResponse(
          prReads === 1 ? openPr : { ...openPr, source: { commit: { hash: 'b'.repeat(40) } } }
        );
      }
      if (parsed.pathname.endsWith('/comments')) {
        return jsonResponse({ id: 101 });
      }
      return jsonResponse({});
    });

    const error = await captureRejection(
      submitReview({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        event: 'request_changes',
        body: 'Please fix',
        expectedHeadSha: HEAD_SHA,
        comments: [{ path: 'a.ts', side: 'RIGHT', line: 3, body: 'first' }],
      })
    );

    expect(error.kind).toBe('retryable');
    expect(error.retryable).toBe(true);
    const calls = bitbucketCalls();
    expect(calls.some(call => call.init.method === 'PUT')).toBe(false);
    expect(calls.filter(call => call.init.method === 'POST')).toHaveLength(1);
  });

  it('skips the approval and summary when the head moves while inline comments post', async () => {
    let prReads = 0;
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12')) {
        prReads += 1;
        return jsonResponse(
          prReads === 1 ? openPr : { ...openPr, source: { commit: { hash: 'b'.repeat(40) } } }
        );
      }
      if (parsed.pathname.endsWith('/comments')) {
        return jsonResponse({ id: 101 });
      }
      return jsonResponse({});
    });

    const error = await captureRejection(
      submitReview({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        event: 'approve',
        body: 'LGTM',
        expectedHeadSha: HEAD_SHA,
        comments: [{ path: 'a.ts', side: 'RIGHT', line: 3, body: 'first' }],
      })
    );

    expect(error.kind).toBe('retryable');
    expect(error.retryable).toBe(true);
    const calls = bitbucketCalls();
    expect(calls.some(call => call.init.method === 'PUT')).toBe(false);
    // Only the inline comment posted; the summary comment never ran.
    expect(calls.filter(call => call.init.method === 'POST')).toHaveLength(1);
  });

  it('posts every inline comment before the review state and the summary comment', async () => {
    const result = await submitReview({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      event: 'approve',
      body: 'LGTM',
      comments: [
        { path: 'a.ts', side: 'RIGHT', line: 3, body: 'first inline' },
        {
          path: 'b.ts',
          side: 'LEFT',
          line: 9,
          startLine: 4,
          body: 'second inline',
        },
      ],
    });

    expect(result).toEqual({ done: true, replayed: false });
    const effects = bitbucketCalls().filter(
      call => call.init.method === 'POST' || call.init.method === 'PUT'
    );
    expect(effects.map(call => `${String(call.init.method)} ${call.url.pathname}`)).toEqual([
      'POST /2.0/repositories/acme/repo/pullrequests/12/comments',
      'POST /2.0/repositories/acme/repo/pullrequests/12/comments',
      `PUT /2.0/repositories/acme/repo/pullrequests/12/participants/${encodeURIComponent(WORKSPACE.uuid)}`,
      'POST /2.0/repositories/acme/repo/pullrequests/12/comments',
    ]);
    expect(JSON.parse(String(effects[0].init.body))).toEqual({
      content: { raw: 'first inline' },
      inline: { path: 'a.ts', to: 3 },
    });
    expect(JSON.parse(String(effects[1].init.body))).toEqual({
      content: { raw: 'second inline' },
      // A LEFT range anchors its end line on the source side.
      inline: { path: 'b.ts', from: 9 },
    });
    expect(JSON.parse(String(effects[3].init.body))).toEqual({
      content: { raw: 'LGTM' },
    });
  });

  it('skips the participant write for a comment-only inline batch when the head moves', async () => {
    let prReads = 0;
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12')) {
        prReads += 1;
        return jsonResponse(
          prReads === 1 ? openPr : { ...openPr, source: { commit: { hash: 'b'.repeat(40) } } }
        );
      }
      if (parsed.pathname.endsWith('/comments')) {
        return jsonResponse({ id: 101 });
      }
      return jsonResponse({});
    });

    const error = await captureRejection(
      submitReview({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        event: 'comment',
        expectedHeadSha: HEAD_SHA,
        comments: [{ path: 'a.ts', side: 'RIGHT', line: 3, body: 'inline only' }],
      })
    );

    expect(error.kind).toBe('retryable');
    expect(error.retryable).toBe(true);
    expect(prReads).toBe(2);
    const calls = bitbucketCalls();
    expect(calls.some(call => call.init.method === 'PUT')).toBe(false);
    expect(calls.filter(call => call.init.method === 'POST')).toHaveLength(1);
  });

  it('a comment event with a batch and no body still posts the inline comments and clears approval', async () => {
    const result = await submitReview({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      event: 'comment',
      comments: [{ path: 'a.ts', side: 'RIGHT', line: 3, body: 'inline only' }],
    });

    expect(result).toEqual({ done: true, replayed: false });
    const effects = bitbucketCalls().filter(
      call => call.init.method === 'POST' || call.init.method === 'PUT'
    );
    expect(effects).toHaveLength(2);
    expect(JSON.parse(String(effects[0].init.body))).toEqual({
      content: { raw: 'inline only' },
      inline: { path: 'a.ts', to: 3 },
    });
    expect(JSON.parse(String(effects[1].init.body))).toEqual({ state: null });
  });

  it('a mid-batch rejection after a committed comment reports the ambiguous retryable kind', async () => {
    let posts = 0;
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12')) return jsonResponse(openPr);
      if (parsed.pathname.endsWith('/comments')) {
        posts += 1;
        return posts === 1
          ? jsonResponse({ id: 101 })
          : jsonResponse({ error: { message: 'inline position invalid' } }, 400);
      }
      return jsonResponse({});
    });

    const error = await captureRejection(
      submitReview({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        event: 'approve',
        body: 'LGTM',
        comments: [
          { path: 'a.ts', side: 'RIGHT', line: 3, body: 'first' },
          { path: 'b.ts', side: 'RIGHT', line: 4, body: 'outside' },
        ],
      })
    );

    // The first inline comment already committed: a deterministic
    // bad_request would settle the ledger row failed, and the client's
    // key-rotating retry would re-post that comment as a duplicate. The
    // retryable kind keeps the row reconcile_pending instead.
    expect(error.kind).toBe('retryable');
    expect(error.retryable).toBe(true);
    // The failure stops the batch: no participants write, no summary comment.
    expect(bitbucketCalls().some(call => call.init.method === 'PUT')).toBe(false);
    expect(posts).toBe(2);
  });

  it('a rejection on the first comment, with nothing committed, keeps the deterministic bad_request', async () => {
    let posts = 0;
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12')) return jsonResponse(openPr);
      if (parsed.pathname.endsWith('/comments')) {
        posts += 1;
        return jsonResponse({ error: { message: 'inline position invalid' } }, 400);
      }
      return jsonResponse({});
    });

    const error = await captureRejection(
      submitReview({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        event: 'approve',
        body: 'LGTM',
        comments: [
          { path: 'a.ts', side: 'RIGHT', line: 999_999, body: 'outside' },
          { path: 'b.ts', side: 'RIGHT', line: 4, body: 'second' },
        ],
      })
    );

    expect(error.kind).toBe('bad_request');
    expect(error.retryable).toBe(false);
    // The batch stops at the refused comment: the second never posts.
    expect(posts).toBe(1);
  });

  it('posts inline comments with bounded concurrency', async () => {
    let started = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    let gateOpen = false;
    const releases: Array<() => void> = [];
    fetchMock.mockImplementation(async (url: string | URL, init?: RequestInit) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12')) return jsonResponse(openPr);
      if (parsed.pathname.endsWith('/comments') && init?.method === 'POST') {
        started += 1;
        const id = started;
        if (id === 1) return jsonResponse({ id });
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (!gateOpen) {
          await new Promise<void>(resolve => releases.push(resolve));
        }
        inFlight -= 1;
        return jsonResponse({ id });
      }
      return jsonResponse({});
    });

    const review = submitReview({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      event: 'approve',
      comments: Array.from({ length: 7 }, (_, index) => ({
        path: 'a.ts',
        side: 'RIGHT' as const,
        line: index + 1,
        body: `inline ${index}`,
      })),
    });

    await waitUntil(() => started >= 6);
    expect(started).toBe(6);
    expect(maxInFlight).toBe(5);
    gateOpen = true;
    for (const release of releases) release();
    await expect(review).resolves.toEqual({ done: true, replayed: false });
    expect(started).toBe(7);
    expect(maxInFlight).toBe(5);
  });

  it('stops scheduling inline comments after a failure and keeps in-flight successes for partial-apply detection', async () => {
    let started = 0;
    const releases: Array<() => void> = [];
    fetchMock.mockImplementation(async (url: string | URL, init?: RequestInit) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12')) return jsonResponse(openPr);
      if (parsed.pathname.endsWith('/comments') && init?.method === 'POST') {
        started += 1;
        const index = started;
        if (index === 1) return jsonResponse({ id: index });
        if (index === 2) {
          return jsonResponse({ error: { message: 'inline position invalid' } }, 400);
        }
        await new Promise<void>(resolve => releases.push(resolve));
        return jsonResponse({ id: index });
      }
      return jsonResponse({});
    });

    const review = submitReview({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      event: 'approve',
      comments: Array.from({ length: 7 }, (_, index) => ({
        path: 'a.ts',
        side: 'RIGHT' as const,
        line: index + 1,
        body: `inline ${index}`,
      })),
    });
    let settled = false;
    void review.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    await waitUntil(() => started === 6);
    await drainTasks();
    expect(settled).toBe(false);
    expect(started).toBe(6);
    for (const release of releases) release();
    const error = await captureRejection(review);

    expect(started).toBe(6);
    expect(error.kind).toBe('retryable');
    expect(error.retryable).toBe(true);
    expect(error.message).toBe(
      'Bitbucket applied part of this review before the request failed. Check the pull request before retrying.'
    );
  });

  it('tracks a null inline rejection as a failure instead of treating it as no error', async () => {
    mockRejectInlineWithNullRemaining = 2;

    const error = await captureRejection(
      submitReview({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        event: 'approve',
        comments: Array.from({ length: 3 }, (_, index) => ({
          path: 'a.ts',
          side: 'RIGHT' as const,
          line: index + 1,
          body: `inline ${index}`,
        })),
      })
    );

    expect(mockRejectInlineWithNullRemaining).toBe(0);
    expect(error.kind).toBe('retryable');
    expect(error.message).toBe(
      'Bitbucket applied part of this review before the request failed. Check the pull request before retrying.'
    );
    const participantsWrite = bitbucketCalls().find(call =>
      call.url.pathname.includes('/participants/')
    );
    expect(participantsWrite).toBeUndefined();
  });

  it('a retryable mid-batch rejection after a committed comment keeps the partial-apply reason', async () => {
    let posts = 0;
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12')) return jsonResponse(openPr);
      if (parsed.pathname.endsWith('/comments')) {
        posts += 1;
        return posts === 1
          ? jsonResponse({ id: 101 })
          : jsonResponse({ error: { message: 'provider unavailable' } }, 503);
      }
      return jsonResponse({});
    });

    const error = await captureRejection(
      submitReview({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        event: 'approve',
        body: 'LGTM',
        comments: [
          { path: 'a.ts', side: 'RIGHT', line: 3, body: 'first' },
          { path: 'b.ts', side: 'RIGHT', line: 4, body: 'second' },
        ],
      })
    );

    expect(error.kind).toBe('retryable');
    expect(error.retryable).toBe(true);
    expect(error.message).toBe(
      'Bitbucket applied part of this review before the request failed. Check the pull request before retrying.'
    );
  });

  it('refuses a summary-only review when the participants write is rejected without posting the comment', async () => {
    let comments = 0;
    fetchMock.mockImplementation(async (url: string | URL, init?: RequestInit) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12')) return jsonResponse(openPr);
      if (parsed.pathname.includes('/participants/') && init?.method === 'PUT') {
        return jsonResponse({ error: { message: 'forbidden' } }, 403);
      }
      if (parsed.pathname.endsWith('/comments') && init?.method === 'POST') {
        comments += 1;
      }
      return jsonResponse({ id: 101 });
    });

    const error = await captureRejection(
      submitReview({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        event: 'approve',
        body: 'LGTM',
      })
    );

    expect(error.kind).toBe('forbidden');
    expect(error.retryable).toBe(false);
    expect(comments).toBe(0);
  });

  it('a participants-write rejection after the whole batch committed is a partial apply too', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12')) return jsonResponse(openPr);
      if (parsed.pathname.includes('/participants/')) {
        return jsonResponse({ error: { message: 'forbidden' } }, 403);
      }
      return jsonResponse({ id: 101 });
    });

    const error = await captureRejection(
      submitReview({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        event: 'approve',
        body: 'LGTM',
        comments: [{ path: 'a.ts', side: 'RIGHT', line: 3, body: 'first' }],
      })
    );

    // The inline comment committed before the review state was refused: a
    // failed settle would let the retry re-post it as a duplicate.
    expect(error.kind).toBe('retryable');
    expect(error.retryable).toBe(true);
    // The summary comment never posts.
    expect(
      bitbucketCalls().filter(call => String(call.url.pathname).endsWith('/comments'))
    ).toHaveLength(1);
  });
});

describe('resolveThread', () => {
  it('resolves the comment task when one exists', async () => {
    const result = await resolveThread({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      threadId: '101',
    });

    expect(result).toEqual({ done: true, replayed: false });
    const put = bitbucketCalls().find(call => call.init.method === 'PUT');
    expect(put?.url.pathname).toBe('/2.0/repositories/acme/repo/pullrequests/12/tasks/7');
    expect(JSON.parse(String(put?.init.body))).toEqual({ state: 'RESOLVED' });
  });

  it('invalidates cached task evidence for the PR when a thread task changes state', async () => {
    await listDiscussions(ORG_OWNER, 'acme', 'repo', 12);
    await listDiscussions(ORG_OWNER, 'acme', 'repo', 12);
    const taskCalls = () =>
      bitbucketCalls().filter(call => call.url.pathname.endsWith('/pullrequests/12/tasks'));
    expect(taskCalls()).toHaveLength(1);

    await resolveThread({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      threadId: '101',
    });
    expect(taskCalls()).toHaveLength(2);

    await listDiscussions(ORG_OWNER, 'acme', 'repo', 12);
    expect(taskCalls()).toHaveLength(3);
  });

  it('resolves the root comment task for a page-split fragment id', async () => {
    // A reply fragment whose root was served on an earlier comments page
    // carries the namespaced id `root:firstReplyId` (bitbucket-read); the
    // action must still resolve the ROOT comment's task, not the reply's.
    const result = await resolveThread({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      threadId: '101:901',
    });

    expect(result).toEqual({ done: true, replayed: false });
    // The existence check and the task walk both key off the root comment.
    expect(bitbucketCalls().some(call => String(call.url.pathname).endsWith('/comments/101'))).toBe(
      true
    );
    const put = bitbucketCalls().find(call => call.init.method === 'PUT');
    expect(put?.url.pathname).toBe('/2.0/repositories/acme/repo/pullrequests/12/tasks/7');
    expect(JSON.parse(String(put?.init.body))).toEqual({ state: 'RESOLVED' });
  });

  it('refuses a thread id that is not a comment id', async () => {
    const error = await captureRejection(
      resolveThread({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        threadId: 'not-a-thread',
      })
    );

    expect(error.kind).toBe('not_found');
    expect(bitbucketCalls().some(call => call.init.method === 'PUT')).toBe(false);
  });

  it('refuses a thread without a task with the capability reason', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/comments/101')) return jsonResponse({ id: 101 });
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const error = await captureRejection(
      resolveThread({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        threadId: '101',
      })
    );

    expect(error.kind).toBe('bad_request');
    expect(error.message).toBe(BITBUCKET_THREAD_RESOLUTION_UNSUPPORTED_REASON);
  });

  it('refuses a thread whose tasks all belong to other comments with the capability reason', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/comments/101')) return jsonResponse({ id: 101 });
      if (parsed.pathname.endsWith('/tasks')) {
        return jsonResponse({
          pagelen: 100,
          values: [{ id: 6, resolved_on: null, comment: { id: 202 } }],
          next: null,
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const error = await captureRejection(
      resolveThread({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        threadId: '101',
      })
    );

    expect(error.kind).toBe('bad_request');
    expect(error.message).toBe(BITBUCKET_THREAD_RESOLUTION_UNSUPPORTED_REASON);
    expect(bitbucketCalls().some(call => call.init.method === 'PUT')).toBe(false);
  });

  it('refuses with the capability reason when the task collection is not exposed', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/comments/101')) return jsonResponse({ id: 101 });
      if (parsed.pathname.endsWith('/tasks')) return new Response(null, { status: 404 });
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const error = await captureRejection(
      resolveThread({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        threadId: '101',
      })
    );

    expect(error.kind).toBe('bad_request');
    expect(error.message).toBe(BITBUCKET_THREAD_RESOLUTION_UNSUPPORTED_REASON);
  });

  it('reports replayed when the task is already resolved', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/comments/101')) return jsonResponse({ id: 101 });
      if (parsed.pathname.endsWith('/tasks')) {
        return jsonResponse({
          pagelen: 100,
          values: [
            {
              id: 7,
              resolved_on: '2026-09-06T00:00:00.000Z',
              comment: { id: 101 },
            },
          ],
          next: null,
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await resolveThread({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      threadId: '101',
    });

    expect(result).toEqual({ done: true, replayed: true });
    expect(bitbucketCalls().some(call => call.init.method === 'PUT')).toBe(false);
  });

  it('overlaps the comment existence check with the first task page and stops when the comment is missing', async () => {
    let commentStarted = false;
    let tasksStarted = false;
    let releaseComment!: () => void;
    let releaseTasks!: () => void;
    const commentGate = new Promise<void>(resolve => {
      releaseComment = resolve;
    });
    const tasksGate = new Promise<void>(resolve => {
      releaseTasks = resolve;
    });
    const taskPageRequests: string[] = [];
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/comments/101')) {
        commentStarted = true;
        await commentGate;
        return new Response(null, { status: 404 });
      }
      if (parsed.pathname.endsWith('/tasks')) {
        tasksStarted = true;
        taskPageRequests.push(parsed.toString());
        await tasksGate;
        return jsonResponse({
          pagelen: 100,
          values: [],
          next: 'https://api.bitbucket.org/2.0/repositories/acme/repo/pullrequests/12/tasks?pagelen=100&page=2',
        });
      }
      return jsonResponse({});
    });

    const pending = resolveThread({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      threadId: '101',
    });
    await waitUntil(() => commentStarted && tasksStarted);
    releaseComment();
    releaseTasks();
    const error = await captureRejection(pending);

    expect(error.kind).toBe('not_found');
    // Only the overlapped first page was fetched; the missing comment stops
    // the walk and the task mutation.
    expect(taskPageRequests).toHaveLength(1);
    expect(bitbucketCalls().some(call => call.init.method === 'PUT')).toBe(false);
  });

  it('follows the paginated task collection and resolves the task on a later page', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/comments/101')) return jsonResponse({ id: 101 });
      if (parsed.pathname.endsWith('/tasks')) {
        return parsed.searchParams.get('page') === '2'
          ? jsonResponse({
              pagelen: 100,
              values: [{ id: 7, resolved_on: null, comment: { id: 101 } }],
              next: null,
            })
          : jsonResponse({
              pagelen: 100,
              values: [{ id: 6, resolved_on: null, comment: { id: 202 } }],
              next: 'https://api.bitbucket.org/2.0/repositories/acme/repo/pullrequests/12/tasks?pagelen=100&page=2',
            });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await resolveThread({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      threadId: '101',
    });

    expect(result).toEqual({ done: true, replayed: false });
    const put = bitbucketCalls().find(call => call.init.method === 'PUT');
    expect(put?.url.pathname).toBe('/2.0/repositories/acme/repo/pullrequests/12/tasks/7');
    expect(JSON.parse(String(put?.init.body))).toEqual({ state: 'RESOLVED' });
    // The collection was followed to page 2 before the task resolved.
    expect(bitbucketCalls().filter(call => call.url.pathname.endsWith('/tasks'))).toHaveLength(2);
  });

  it('concludes replayed only after the whole task collection is exhausted', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/comments/101')) return jsonResponse({ id: 101 });
      if (parsed.pathname.endsWith('/tasks')) {
        return parsed.searchParams.get('page') === '2'
          ? jsonResponse({
              pagelen: 100,
              values: [
                {
                  id: 7,
                  resolved_on: '2026-09-06T00:00:00.000Z',
                  comment: { id: 101 },
                },
              ],
              next: null,
            })
          : jsonResponse({
              pagelen: 100,
              values: [{ id: 6, resolved_on: null, comment: { id: 202 } }],
              next: 'https://api.bitbucket.org/2.0/repositories/acme/repo/pullrequests/12/tasks?pagelen=100&page=2',
            });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await resolveThread({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      threadId: '101',
    });

    expect(result).toEqual({ done: true, replayed: true });
    expect(bitbucketCalls().some(call => call.init.method === 'PUT')).toBe(false);
  });

  it('refuses a non-numeric thread id as not_found without a provider call', async () => {
    const error = await captureRejection(
      resolveThread({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        threadId: 'not-a-number',
      })
    );

    expect(error.kind).toBe('not_found');
    expect(bitbucketCalls()).toEqual([]);
  });

  it('fails retryably with the resolve copy when the task walk never reaches the target state', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/comments/101')) return jsonResponse({ id: 101 });
      // The task belongs to another comment and every page offers another
      // one: the bounded walk ends without ever seeing the comment's task.
      return jsonResponse({
        pagelen: 100,
        values: [{ id: 6, resolved_on: null, comment: { id: 202 } }],
        next: 'https://api.bitbucket.org/2.0/repositories/acme/repo/pullrequests/12/tasks?pagelen=100&page=2',
      });
    });

    const error = await captureRejection(
      resolveThread({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        threadId: '101',
      })
    );

    expect(error.kind).toBe('retryable');
    expect(error.retryable).toBe(true);
    expect(error.message).toBe(
      'The Bitbucket task list is too large to resolve this thread. Try again.'
    );
    expect(bitbucketCalls().some(call => call.init.method === 'PUT')).toBe(false);
    // The walk stops at its page bound instead of crawling the collection.
    expect(bitbucketCalls().filter(call => call.url.pathname.endsWith('/tasks'))).toHaveLength(10);
  });
});

describe('unresolveThread', () => {
  it('reopens the resolved comment task with the provider state field', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/comments/101')) return jsonResponse({ id: 101 });
      if (parsed.pathname.endsWith('/tasks')) {
        return jsonResponse({
          pagelen: 100,
          values: [
            {
              id: 7,
              resolved_on: '2026-09-06T00:00:00.000Z',
              comment: { id: 101 },
            },
          ],
          next: null,
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await unresolveThread({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      threadId: '101',
    });

    expect(result).toEqual({ done: true, replayed: false });
    const put = bitbucketCalls().find(call => call.init.method === 'PUT');
    expect(put?.url.pathname).toBe('/2.0/repositories/acme/repo/pullrequests/12/tasks/7');
    // Bitbucket reads `state`, not a boolean `resolved`: the body must name
    // the enum or the reopen is a silent no-op that still answers 200.
    expect(JSON.parse(String(put?.init.body))).toEqual({ state: 'UNRESOLVED' });
  });

  it('reports replayed when the task is already unresolved', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/comments/101')) return jsonResponse({ id: 101 });
      if (parsed.pathname.endsWith('/tasks')) {
        return jsonResponse({
          pagelen: 100,
          values: [{ id: 7, resolved_on: null, comment: { id: 101 } }],
          next: null,
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await unresolveThread({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      threadId: '101',
    });

    expect(result).toEqual({ done: true, replayed: true });
    expect(bitbucketCalls().some(call => call.init.method === 'PUT')).toBe(false);
  });

  it('fails retryably with the reopen copy when the task walk never reaches the target state', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/comments/101')) return jsonResponse({ id: 101 });
      return jsonResponse({
        pagelen: 100,
        values: [{ id: 6, resolved_on: '2026-09-06T00:00:00.000Z', comment: { id: 202 } }],
        next: 'https://api.bitbucket.org/2.0/repositories/acme/repo/pullrequests/12/tasks?pagelen=100&page=2',
      });
    });

    const error = await captureRejection(
      unresolveThread({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        threadId: '101',
      })
    );

    expect(error.kind).toBe('retryable');
    expect(error.retryable).toBe(true);
    expect(error.message).toBe(
      'The Bitbucket task list is too large to reopen this thread. Try again.'
    );
    expect(bitbucketCalls().some(call => call.init.method === 'PUT')).toBe(false);
    expect(bitbucketCalls().filter(call => call.url.pathname.endsWith('/tasks'))).toHaveLength(10);
  });
});

describe('mergePullRequest', () => {
  it('re-fetches the PR, fences the head, and merges the exact revision', async () => {
    const result = await mergePullRequest({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      expectedHeadSha: HEAD_SHA,
      closeSourceBranch: true,
      commitMessage: 'Merged in feature/retry',
    });

    expect(result).toEqual({ done: true, replayed: false });
    const post = bitbucketCalls().find(call => call.init.method === 'POST');
    expect(post?.url.pathname).toBe('/2.0/repositories/acme/repo/pullrequests/12/merge');
    // Bitbucket's merge endpoint names the commit message `message`
    // (GitHub's `commit_message` field is silently ignored by Bitbucket).
    expect(JSON.parse(String(post?.init.body))).toEqual({
      close_source_branch: true,
      message: 'Merged in feature/retry',
    });
  });

  it('refuses a stale revision with the exact reason and never merges', async () => {
    const error = await captureRejection(
      mergePullRequest({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        expectedHeadSha: 'stale-sha',
      })
    );

    expect(error.kind).toBe('stale_head');
    expect(error.message).toBe(BITBUCKET_STALE_HEAD_REASON);
    expect(bitbucketCalls().some(call => call.url.pathname.endsWith('/merge'))).toBe(false);
  });

  it('surfaces a ref change Bitbucket detects while merging as stale_head', async () => {
    // The preflight read still shows the reviewed head, but the source moved
    // before Bitbucket resolved the merge: its merge endpoint answers 409
    // ("one of the refs involved changed while attempting to merge"). That is
    // the only revision check Bitbucket Cloud offers — it accepts no head
    // field — so the layer must report it as a stale head, never as a merge of
    // the reviewed revision.
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12/merge')) {
        return jsonResponse(
          { type: 'error', error: { message: 'one of the refs involved changed' } },
          409
        );
      }
      if (parsed.pathname.endsWith('/pullrequests/12')) return jsonResponse(openPr);
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const error = await captureRejection(
      mergePullRequest({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        expectedHeadSha: HEAD_SHA,
      })
    );

    expect(error.kind).toBe('stale_head');
    expect(error.message).toBe(BITBUCKET_STALE_HEAD_REASON);
    expect(bitbucketCalls().some(call => call.url.pathname.endsWith('/merge'))).toBe(true);
  });

  it('reports replayed when the PR is already merged', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12')) {
        return jsonResponse({
          id: 12,
          state: 'MERGED',
          source: { commit: { hash: HEAD_SHA } },
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await mergePullRequest({
      owner: ORG_OWNER,
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
      expectedHeadSha: HEAD_SHA,
    });

    expect(result).toEqual({ done: true, replayed: true });
    expect(bitbucketCalls().some(call => call.init.method === 'POST')).toBe(false);
  });

  it('refuses a closed PR with a non-retryable bad_request', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({
          status: 'available',
          token: 'at-mock-token',
          workspace: WORKSPACE,
        });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12')) {
        return jsonResponse({
          id: 12,
          state: 'DECLINED',
          source: { commit: { hash: HEAD_SHA } },
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const error = await captureRejection(
      mergePullRequest({
        owner: ORG_OWNER,
        workspace: 'acme',
        repoSlug: 'repo',
        prId: 12,
        expectedHeadSha: HEAD_SHA,
      })
    );

    expect(error.kind).toBe('bad_request');
    expect(error.retryable).toBe(false);
  });
});

describe('capabilities and reasons', () => {
  it('auto-merge is always unsupported with the provider reason', () => {
    expect(BITBUCKET_PR_REVIEW_CAPABILITIES.autoMerge).toEqual({
      supported: false,
      reason: 'Bitbucket Cloud does not expose auto-merge in its API',
    });
  });

  it('reactions are unsupported with the provider reason', () => {
    expect(BITBUCKET_PR_REVIEW_CAPABILITIES.reactions).toEqual({
      supported: false,
      reason: 'Bitbucket Cloud does not expose reactions on pull request comments',
    });
  });

  it('review events include request_changes', () => {
    expect(BITBUCKET_PR_REVIEW_CAPABILITIES.reviewEvents).toEqual([
      'approve',
      'request_changes',
      'comment',
    ]);
  });

  it('the exported reasons match the shared capability copy', () => {
    expect(BITBUCKET_AUTO_MERGE_UNSUPPORTED_REASON).toBe(
      BITBUCKET_PR_REVIEW_CAPABILITIES.autoMerge.reason
    );
    expect(BITBUCKET_REACTIONS_UNSUPPORTED_REASON).toBe(
      BITBUCKET_PR_REVIEW_CAPABILITIES.reactions.reason
    );
  });
});
