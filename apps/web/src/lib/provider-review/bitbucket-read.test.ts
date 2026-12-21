import { describe, expect, it, beforeEach, afterEach } from '@jest/globals';
import crypto from 'node:crypto';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { createSignedToken } from '@/lib/signed-token';
import {
  getMergeRestrictions,
  getPullRequest,
  getReviewStatus,
  getFileLines,
  invalidateTaskEvidenceCache,
  listChangedFiles,
  listChecks,
  listDiscussions,
  listInbox,
  MAX_CACHED_TASK_EVIDENCE_ENTRIES,
  resetTaskEvidenceCacheForTest,
  TASK_EVIDENCE_CACHE_TTL_MS,
  INBOX_CURSOR_MAX_CHARS,
} from './bitbucket-read';
import { BitbucketReviewError } from './bitbucket-authorization';
import { FILE_LINES_MAX, FILE_READ_MAX_BYTES } from '@/lib/github-pr-review/dtos';

const mockGetBitbucketWorkspaceAccessTokenStatus = jest.fn();
const mockReadCachedRepositories = jest.fn();

jest.mock('@/lib/integrations/platforms/bitbucket/workspace-access-token-repository-cache', () => ({
  getBitbucketWorkspaceAccessTokenStatus: (...args: unknown[]) =>
    mockGetBitbucketWorkspaceAccessTokenStatus(...args),
  readCachedBitbucketWorkspaceAccessTokenRepositories: (input: unknown) =>
    mockReadCachedRepositories(input),
  loadBitbucketWorkspaceAuthorizationSnapshot: async (input: {
    expectedWorkspaceSlug?: string;
  }) => {
    const status = await mockGetBitbucketWorkspaceAccessTokenStatus('org_1');
    const grantRow = {
      metadata: {
        displayName: 'Fixture',
        workflowGrantId: '12345678-1234-4234-9234-123456789abc',
      },
      parsedMetadata: {
        displayName: 'Fixture',
        workflowGrantId: '12345678-1234-4234-9234-123456789abc',
      },
      createdByUserId: 'user_1',
      member: true,
      integrationEligible: true,
    };
    if (status.status === 'not_connected') {
      return {
        status: 'not_connected',
        integrationId: null,
        workspace: null,
        repositories: null,
        grantRow: null,
      };
    }
    const workspace = status.workspace
      ? { uuid: status.workspace.uuid, slug: status.workspace.slug }
      : null;
    if (status.status !== 'connected' || !workspace) {
      return {
        status: 'reconnect_required',
        integrationId: status.integrationId ?? null,
        workspace,
        repositories: null,
        grantRow,
      };
    }
    const expected = input.expectedWorkspaceSlug?.toLowerCase();
    const repositories =
      expected === undefined || expected === workspace.slug.toLowerCase()
        ? await mockReadCachedRepositories({
            organizationId: 'org_1',
            expectedIntegrationId: status.integrationId,
          })
        : null;
    return {
      status: 'connected',
      integrationId: status.integrationId,
      workspace,
      repositories,
      grantRow,
    };
  },
}));

jest.mock('@/lib/integrations/platforms/bitbucket/code-review-grant', () => ({
  ...jest.requireActual('@/lib/integrations/platforms/bitbucket/code-review-grant'),
  resolveBitbucketCodeReviewGrant: jest.fn(async () => ({
    kind: 'bound',
    grantId: 'grant-fixture',
  })),
}));

jest.mock('@/lib/integrations/platforms/git-forge-grants', () => ({
  ...jest.requireActual('@/lib/integrations/platforms/git-forge-grants'),
  mintGitForgeToken: jest.fn(async () => ({ kind: 'ok', token: 'uts-fixture-token' })),
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  GIT_TOKEN_SERVICE_API_URL: 'https://token-service.example.com',
}));

// The sender resolution itself is covered by the wire suites; here it only has to admit the
// fixture service origin so the read logic reaches its mocked transport.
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

jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateInternalServiceToken: jest.fn(async () => 'svc-mock-token'),
  TOKEN_EXPIRY: { fiveMinutes: 300 },
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: () => {},
  warnExceptInTest: () => {},
}));

const ORG_OWNER = {
  type: 'organization' as const,
  organizationId: 'org_1',
  userId: 'user_1',
};

const WORKSPACE = { uuid: '12345678-1234-1234-1234-123456789012', slug: 'acme' };

/** Recorded Bitbucket REST payload shapes (structure, not live data). */
const prDetail = {
  id: 12,
  title: 'Add retry fingerprints',
  state: 'OPEN',
  draft: false,
  summary: { raw: 'Adds collision-free retry fingerprints.' },
  task_count: 1,
  merge_state: 'open',
  author: {
    uuid: '{author-uuid}',
    nickname: 'alice',
    display_name: 'Alice',
    links: { avatar: { href: 'https://bitbucket.org/account/alice/avatar/32' } },
  },
  source: {
    branch: { name: 'feature/retry' },
    commit: { hash: 'abc123def4567890' },
    repository: { full_name: 'acme/repo', uuid: '{repo-uuid}' },
  },
  destination: {
    branch: { name: 'main' },
    commit: { hash: 'bd4567890abcdef12' },
    repository: { full_name: 'acme/repo', uuid: '{repo-uuid}' },
  },
  created_on: '2026-09-01T00:00:00.000000+00:00',
  updated_on: '2026-09-03T00:00:00.000000+00:00',
  links: { html: { href: 'https://bitbucket.org/acme/repo/pull-requests/12' } },
  participants: [
    {
      user: { uuid: '{reviewer-uuid}', nickname: 'bob', display_name: 'Bob' },
      role: 'REVIEWER',
      approved: true,
      state: 'approved',
    },
    {
      user: { uuid: '{author-uuid}', nickname: 'alice', display_name: 'Alice' },
      role: 'PARTICIPANT',
      approved: false,
      state: null,
    },
  ],
};

const diffstatPage1 = {
  pagelen: 2,
  values: [
    {
      status: 'modified',
      lines_added: 3,
      lines_removed: 1,
      old: { path: 'src/retry.ts' },
      new: { path: 'src/retry.ts' },
    },
    {
      status: 'added',
      lines_added: 2,
      lines_removed: 0,
      old: null,
      new: { path: 'src/fingerprint.ts' },
    },
  ],
  next: 'https://api.bitbucket.org/2.0/repositories/acme/repo/pullrequests/12/diffstat?pagelen=2&page=2',
};

const diffstatPage2 = {
  pagelen: 2,
  values: [
    {
      status: 'removed',
      lines_added: 0,
      lines_removed: 4,
      old: { path: 'src/old.ts' },
      new: null,
    },
  ],
};

const commentFixture = {
  pagelen: 50,
  values: [
    {
      id: 101,
      content: { raw: 'General remark' },
      created_on: '2026-09-02T10:00:00.000000+00:00',
      user: { uuid: '{reviewer-uuid}', nickname: 'bob', display_name: 'Bob' },
      deleted: false,
    },
    {
      id: 102,
      parent: { id: 101 },
      content: { raw: 'Reply from the author' },
      created_on: '2026-09-02T11:00:00.000000+00:00',
      user: { uuid: '{author-uuid}', nickname: 'alice', display_name: 'Alice' },
      deleted: false,
    },
    {
      id: 103,
      content: { raw: 'Inline note' },
      inline: { path: 'src/retry.ts', from: null, to: 12 },
      created_on: '2026-09-02T12:00:00.000000+00:00',
      user: { uuid: '{reviewer-uuid}', nickname: 'bob', display_name: 'Bob' },
      deleted: false,
    },
    {
      id: 104,
      content: { raw: 'Deleted comment' },
      deleted: true,
    },
  ],
  next: null,
};

const taskFixture = {
  pagelen: 100,
  values: [
    {
      id: 7,
      resolved_on: null,
      comment: { id: 101 },
    },
  ],
  next: null,
};

const buildStatusesFixture = {
  pagelen: 10,
  values: [
    {
      state: 'SUCCESSFUL',
      key: 'pipeline.build',
      name: 'Build and test',
      url: 'https://bitbucket.org/acme/repo/pipelines/results/1',
      links: { status: { href: 'https://bitbucket.org/acme/repo/pipelines/results/1' } },
    },
    {
      state: 'INPROGRESS',
      key: 'pipeline.deploy',
      name: 'Deploy',
      url: 'https://bitbucket.org/acme/repo/pipelines/results/2',
    },
  ],
  next: null,
};

const branchRestrictionsFixture = {
  pagelen: 10,
  values: [
    { kind: 'require_approvals_to_merge', value: 2 },
    { kind: 'require_passing_builds_to_merge', value: null },
    { kind: 'require_tasks_to_be_completed', value: null },
  ],
  next: null,
};

let fetchMock: jest.Mock;

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Await a rejection and return it typed, without a success-branch union. */
async function captureRejection(promise: Promise<unknown>): Promise<BitbucketReviewError> {
  try {
    await promise;
  } catch (reason) {
    return reason as BitbucketReviewError;
  }
  throw new Error('Expected the call to reject.');
}

/** Yield the event loop until a concurrent-call predicate holds. */
async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (predicate()) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  throw new Error('Condition was not met.');
}

beforeEach(() => {
  jest.clearAllMocks();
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
    const full = url.toString();
    const parsed = new URL(full);
    if (full.includes('token-service.example.com')) {
      return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
    }
    if (parsed.pathname.endsWith('/pullrequests/12/diffstat')) {
      return parsed.searchParams.get('page') === '2'
        ? jsonResponse(diffstatPage2)
        : jsonResponse(diffstatPage1);
    }
    if (parsed.pathname.endsWith('/pullrequests/12/comments')) return jsonResponse(commentFixture);
    if (parsed.pathname.endsWith('/pullrequests/12/tasks')) return jsonResponse(taskFixture);
    if (parsed.pathname.endsWith('/commit/abc123def4567890/statuses')) {
      return jsonResponse(buildStatusesFixture);
    }
    if (parsed.pathname.endsWith('/branch-restrictions')) {
      return jsonResponse(branchRestrictionsFixture);
    }
    if (parsed.pathname.endsWith('/pullrequests/12')) return jsonResponse(prDetail);
    if (parsed.pathname.includes('/src/')) {
      if (parsed.searchParams.get('format') === 'meta') {
        return jsonResponse({ path: 'src/retry.ts', size: 24, mimetype: 'text/plain' });
      }
      return new Response('line one\nline two\nline three', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      });
    }
    return jsonResponse({ pagelen: 50, values: [], next: null });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('getPullRequest', () => {
  it('maps the recorded detail into the s1 summary with source.commit.hash as headSha', async () => {
    const summary = await getPullRequest(ORG_OWNER, 'acme', 'repo', 12);

    expect(summary.ref).toEqual({
      platform: 'bitbucket',
      workspace: 'acme',
      repoSlug: 'repo',
      prId: 12,
    });
    expect(summary).toMatchObject({
      title: 'Add retry fingerprints',
      body: 'Adds collision-free retry fingerprints.',
      author: { login: 'alice', avatarUrl: 'https://bitbucket.org/account/alice/avatar/32' },
      state: 'open',
      draft: false,
      headRef: 'feature/retry',
      baseRef: 'main',
      headSha: 'abc123def4567890',
      changedFiles: 3,
      additions: 5,
      deletions: 5,
      webUrl: 'https://bitbucket.org/acme/repo/pull-requests/12',
    });
  });

  it('maps MERGED and DECLINED provider states onto the shared lifecycle', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      if (new URL(full).pathname.endsWith('/pullrequests/12')) {
        return jsonResponse({ ...prDetail, state: 'MERGED' });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const summary = await getPullRequest(ORG_OWNER, 'acme', 'repo', 12);

    expect(summary.state).toBe('merged');
  });

  it('starts the diffstat scan concurrently with the PR detail fetch', async () => {
    let detailStarted = false;
    let diffstatStarted = false;
    let releaseDetail!: () => void;
    let releaseDiffstat!: () => void;
    const detailGate = new Promise<void>(resolve => {
      releaseDetail = resolve;
    });
    const diffstatGate = new Promise<void>(resolve => {
      releaseDiffstat = resolve;
    });
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12/diffstat')) {
        diffstatStarted = true;
        await diffstatGate;
        return jsonResponse({ ...diffstatPage1, next: null });
      }
      if (pathname.endsWith('/pullrequests/12')) {
        detailStarted = true;
        await detailGate;
        return jsonResponse(prDetail);
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const pending = getPullRequest(ORG_OWNER, 'acme', 'repo', 12);
    await waitUntil(() => detailStarted && diffstatStarted);
    releaseDetail();
    releaseDiffstat();
    const summary = await pending;

    expect(summary.changedFiles).toBe(2);
    expect(summary.additions).toBe(5);
  });

  it('checks the PR detail error before the concurrent diffstat error', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12/diffstat')) {
        return new Response(null, { status: 403 });
      }
      if (pathname.endsWith('/pullrequests/12')) {
        return new Response(null, { status: 404 });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const error = await captureRejection(getPullRequest(ORG_OWNER, 'acme', 'repo', 12));

    expect(error.kind).toBe('not_found');
  });

  it('follows a same-origin 302 the diffstat endpoint answers with', async () => {
    const redirectTarget =
      'https://api.bitbucket.org/2.0/repositories/acme/repo/diffstat/acme/repo:abc%0Ddef?pagelen=50&from_pullrequest_id=12&topic=true';
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      if (new URL(full).pathname.endsWith('/pullrequests/12')) {
        return jsonResponse(prDetail);
      }
      if (full === redirectTarget) {
        return jsonResponse(diffstatPage1);
      }
      if (new URL(full).pathname.endsWith('/pullrequests/12/diffstat')) {
        return new Response(null, {
          status: 302,
          headers: { location: redirectTarget },
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await listChangedFiles(ORG_OWNER, 'acme', 'repo', 12);

    expect(result.files).toHaveLength(diffstatPage1.values.length);
    expect(fetchMock).toHaveBeenCalledWith(redirectTarget, expect.anything());
  });

  it('raises the bare status for a redirect that leaves the Bitbucket API origin', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      if (new URL(full).pathname.endsWith('/pullrequests/12')) {
        return jsonResponse(prDetail);
      }
      if (new URL(full).pathname.endsWith('/pullrequests/12/diffstat')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example.com/2.0/steal' },
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const error = await captureRejection(listChangedFiles(ORG_OWNER, 'acme', 'repo', 12));

    expect(error.kind).toBe('retryable');
    expect(error.message).toBe('Bitbucket returned an unexpected error.');
  });

  it('refuses a same-origin 302 that changes the endpoint of a direct API request', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12/diffstat')) {
        return jsonResponse({ ...diffstatPage1, next: null });
      }
      if (pathname.endsWith('/pullrequests/12')) {
        return new Response(null, {
          status: 302,
          headers: {
            location:
              'https://api.bitbucket.org/2.0/repositories/acme/repo/pullrequests/12/comments',
          },
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const error = await captureRejection(getPullRequest(ORG_OWNER, 'acme', 'repo', 12));

    expect(error.kind).toBe('retryable');
  });
});

describe('listChangedFiles — pagination', () => {
  it('maps diffstat entries into the shared file DTO', async () => {
    const result = await listChangedFiles(ORG_OWNER, 'acme', 'repo', 12);

    expect(result.files).toHaveLength(2);
    expect(result.files[0]).toMatchObject({
      path: 'src/retry.ts',
      previousPath: null,
      status: 'modified',
      additions: 3,
      deletions: 1,
    });
    expect(result.files[1]).toMatchObject({ path: 'src/fingerprint.ts', status: 'added' });
    expect(result.nextCursor).not.toBeNull();
  });

  it('follows the encoded provider next URL with a fresh token on page 2', async () => {
    const page1 = await listChangedFiles(ORG_OWNER, 'acme', 'repo', 12);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await listChangedFiles(ORG_OWNER, 'acme', 'repo', 12, page1.nextCursor ?? '');

    expect(page2.files).toHaveLength(1);
    expect(page2.files[0]).toMatchObject({
      path: 'src/old.ts',
      status: 'removed',
      deletions: 4,
    });
    expect(page2.nextCursor).toBeNull();
    // The last request carried the provider next URL against the fixed origin.
    const last = fetchMock.mock.calls[fetchMock.mock.calls.length - 1][0] as string;
    expect(last).toContain('api.bitbucket.org/2.0/repositories/acme/repo/pullrequests/12/diffstat');
    expect(last).toContain('page=2');
  });

  it('ignores a cursor minted for another repository identity (reads page 1)', async () => {
    const otherPr = await listChangedFiles(ORG_OWNER, 'acme', 'repo', 12);
    expect(otherPr.nextCursor).not.toBeNull();

    // A cursor for PR 12 is used against PR 13: the identity check fails and
    // the request restarts from page 1 of PR 13's diffstat.
    const result = await listChangedFiles(ORG_OWNER, 'acme', 'repo', 13, otherPr.nextCursor ?? '');
    const last = fetchMock.mock.calls[fetchMock.mock.calls.length - 1][0] as string;
    expect(last).toContain('/pullrequests/13/diffstat');
    expect(last).not.toContain('page=2');
    expect(result.nextCursor).toBeNull();
  });

  it('ends pagination on a provider next link outside the guarded repository path', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      if (new URL(full).pathname.endsWith('/pullrequests/12/diffstat')) {
        return jsonResponse({
          pagelen: 1,
          values: [
            {
              status: 'modified',
              lines_added: 1,
              lines_removed: 0,
              old: null,
              new: { path: 'src/x.ts' },
            },
          ],
          next: 'https://evil.example.com/2.0/repositories/acme/repo/pullrequests/12/diffstat?page=2',
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await listChangedFiles(ORG_OWNER, 'acme', 'repo', 12);

    expect(result.files).toHaveLength(1);
    expect(result.nextCursor).toBeNull();
  });

  it('ignores forged, tampered, expired, wrong-kind, and foreign-caller page cursors', async () => {
    const page1 = await listChangedFiles(ORG_OWNER, 'acme', 'repo', 12);
    const signed = page1.nextCursor ?? '';
    const [encodedPayload, signature] = signed.split('.');
    const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    const tampered = `${encodedPayload}.${signature.endsWith('A') ? 'B' : 'A'}`;
    const wrongKind = await createSignedToken({ ...payload, kind: 'bitbucket-inbox-cursor' });
    const foreignScope = await createSignedToken({ ...payload, scope: 'foreign-scope' });
    const expiredEncoded = Buffer.from(
      JSON.stringify({
        ...payload,
        iat: Math.floor(Date.now() / 1000) - 2 * 60 * 60,
        nonce: 'expired-nonce',
      })
    ).toString('base64url');
    const expiredSignature = crypto
      .createHmac('sha256', getEnvVariable('NEXTAUTH_SECRET'))
      .update(expiredEncoded)
      .digest('base64url');
    const expired = `${expiredEncoded}.${expiredSignature}`;

    const expectRestartsAtPageOne = async (cursor: string, owner: typeof ORG_OWNER = ORG_OWNER) => {
      fetchMock.mockClear();
      await listChangedFiles(owner, 'acme', 'repo', 12, cursor);
      const diffstatCalls = fetchMock.mock.calls
        .map(call => new URL(String(call[0])))
        .filter(url => url.pathname.endsWith('/pullrequests/12/diffstat'));
      expect(diffstatCalls).toHaveLength(1);
      expect(diffstatCalls[0].searchParams.get('page')).toBeNull();
    };

    await expectRestartsAtPageOne(encodedPayload);
    await expectRestartsAtPageOne(tampered);
    await expectRestartsAtPageOne(expired);
    await expectRestartsAtPageOne(wrongKind);
    await expectRestartsAtPageOne(foreignScope);
    await expectRestartsAtPageOne(signed, {
      type: 'organization',
      organizationId: ORG_OWNER.organizationId,
      userId: 'user_2',
    });
  });

  it.each([
    'https://api.bitbucket.org/2.0/repositories/acme/repo/pullrequests/12/comments',
    'https://api.bitbucket.org/2.0/repositories/acme/other/pullrequests/12/diffstat?page=2',
    'https://api.bitbucket.org/2.0/repositories/acme/repo/pullrequests/12/diffstat/%2e%2e/comments',
    'https://api.bitbucket.org/2.0/repositories/acme/repo/pullrequests/12/diffstat/%252e%252e/comments',
    'https://api.bitbucket.org/2.0/repositories/acme/repo/pullrequests/12/diffstat/spec%2fextra',
    'https://api.bitbucket.org/2.0/repositories/acme/repo/pullrequests/12/diffstat/spec%00',
  ])('ends pagination on an out-of-scope provider next link %s', async next => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      if (new URL(full).pathname.endsWith('/pullrequests/12/diffstat')) {
        return jsonResponse({ pagelen: 1, values: [], next });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await listChangedFiles(ORG_OWNER, 'acme', 'repo', 12);

    expect(result.nextCursor).toBeNull();
  });

  it.each([
    'https://api.bitbucket.org/2.0/repositories/acme/repo/pullrequests/12/comments',
    'https://api.bitbucket.org/2.0/repositories/acme/other/diffstat/spec',
    'https://api.bitbucket.org/2.0/repositories/acme/repo/diffstat/%2e%2e/secret',
    'https://api.bitbucket.org/2.0/repositories/acme/repo/diffstat/spec#fragment',
    'https://user:pass' + '@api.bitbucket.org/2.0/repositories/acme/repo/diffstat/spec',
    'https://api.bitbucket.org:8443/2.0/repositories/acme/repo/diffstat/spec',
  ])('refuses a same-origin diffstat redirect to an out-of-scope target %s', async location => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      if (new URL(full).pathname.endsWith('/pullrequests/12/diffstat')) {
        return new Response(null, { status: 302, headers: { location } });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const error = await captureRejection(listChangedFiles(ORG_OWNER, 'acme', 'repo', 12));

    expect(error.kind).toBe('retryable');
  });
});

describe('getFileLines', () => {
  it('returns the 1-based inclusive line window of the file at the commit', async () => {
    const result = await getFileLines(
      ORG_OWNER,
      'acme',
      'repo',
      'abc123def4567890',
      'src/retry.ts',
      2,
      3
    );

    expect(result.lines).toEqual(['line two', 'line three']);
    expect(result.totalLines).toBe(3);
  });

  it('reads the file metadata before the file body', async () => {
    await getFileLines(ORG_OWNER, 'acme', 'repo', 'abc123def4567890', 'src/retry.ts', 1, 2);

    const sourceCalls = fetchMock.mock.calls
      .map(call => new URL(String(call[0])))
      .filter(url => url.pathname.includes('/src/'));
    expect(sourceCalls.map(url => url.searchParams.get('format'))).toEqual(['meta', null]);
  });

  it('rejects a file above the read budget before the file body is read', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      const parsed = new URL(full);
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      if (parsed.pathname.includes('/src/') && parsed.searchParams.get('format') === 'meta') {
        return jsonResponse({ path: 'src/huge.ts', size: FILE_READ_MAX_BYTES + 1 });
      }
      if (parsed.pathname.includes('/src/')) {
        throw new Error('the file body must not be read for an oversized file');
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const error = await captureRejection(
      getFileLines(ORG_OWNER, 'acme', 'repo', 'abc123def4567890', 'src/huge.ts', 1, 2)
    );

    expect(error).toBeInstanceOf(BitbucketReviewError);
    expect(error.kind).toBe('too_large');
    expect(error.retryable).toBe(false);
  });

  it('applies the budget to the delivered body when the metadata under-reports its size', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      const parsed = new URL(full);
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      if (parsed.pathname.includes('/src/') && parsed.searchParams.get('format') === 'meta') {
        return jsonResponse({ path: 'src/huge.ts', size: 4 });
      }
      if (parsed.pathname.includes('/src/')) {
        return new Response('x'.repeat(FILE_READ_MAX_BYTES + 1), {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const error = await captureRejection(
      getFileLines(ORG_OWNER, 'acme', 'repo', 'abc123def4567890', 'src/huge.ts', 1, 2)
    );

    expect(error.kind).toBe('too_large');
  });

  it('reads the file when the metadata probe fails', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      const parsed = new URL(full);
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      if (parsed.pathname.includes('/src/') && parsed.searchParams.get('format') === 'meta') {
        return jsonResponse({ error: { message: 'unsupported' } }, 500);
      }
      if (parsed.pathname.includes('/src/')) {
        return new Response('line one\nline two', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await getFileLines(
      ORG_OWNER,
      'acme',
      'repo',
      'abc123def4567890',
      'src/retry.ts',
      1,
      2
    );

    expect(result.lines).toEqual(['line one', 'line two']);
  });

  it('applies the read budget to the body when the probe cannot answer', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      const parsed = new URL(full);
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      if (parsed.pathname.includes('/src/') && parsed.searchParams.get('format') === 'meta') {
        return jsonResponse({ error: { message: 'unsupported' } }, 500);
      }
      if (parsed.pathname.includes('/src/')) {
        return new Response('x'.repeat(FILE_READ_MAX_BYTES + 1), {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const error = await captureRejection(
      getFileLines(ORG_OWNER, 'acme', 'repo', 'abc123def4567890', 'src/huge.ts', 1, 2)
    );

    expect(error.kind).toBe('too_large');
    expect(error.retryable).toBe(false);
  });

  it('refuses a non-commit ref before any Bitbucket API request', async () => {
    await expect(
      getFileLines(ORG_OWNER, 'acme', 'repo', '../../etc/passwd', 'src/retry.ts', 1, 2)
    ).rejects.toMatchObject({ kind: 'bad_request' });
    // Only the credential release may have run; no provider request was made.
    expect(
      fetchMock.mock.calls.filter(call => String(call[0]).includes('api.bitbucket.org'))
    ).toEqual([]);
  });

  it('maps a provider 404 to non-retryable not_found', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      if (full.includes('/src/')) return new Response(null, { status: 404 });
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const error = await captureRejection(
      getFileLines(ORG_OWNER, 'acme', 'repo', 'abc123def4567890', 'src/missing.ts', 1, 2)
    );

    expect(error).toBeInstanceOf(BitbucketReviewError);
    expect(error.kind).toBe('not_found');
    expect(error.retryable).toBe(false);
  });

  it('caps the returned window at the shared FILE_LINES_MAX', async () => {
    // 600 lines is well past the cap: the returned slice must stop at the
    // shared limit instead of handing back the whole file as context.
    const content = Array.from({ length: 600 }, (_, index) => `line ${index + 1}`).join('\n');
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      const parsed = new URL(full);
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      if (parsed.pathname.includes('/src/') && parsed.searchParams.get('format') === 'meta') {
        return jsonResponse({ path: 'src/retry.ts', size: content.length });
      }
      if (full.includes('/src/')) {
        return new Response(content, { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await getFileLines(
      ORG_OWNER,
      'acme',
      'repo',
      'abc123def4567890',
      'src/retry.ts',
      1,
      600
    );

    expect(result.totalLines).toBe(600);
    expect(result.lines).toHaveLength(FILE_LINES_MAX);
    expect(result.lines[0]).toBe('line 1');
    expect(result.lines.at(-1)).toBe(`line ${FILE_LINES_MAX}`);
  });
});

describe('listDiscussions', () => {
  it('builds general and inline threads with replies and task-based resolution', async () => {
    const result = await listDiscussions(ORG_OWNER, 'acme', 'repo', 12);

    expect(result.threads).toHaveLength(2);

    const general = result.threads[0];
    expect(general).toMatchObject({
      threadId: '101',
      resolved: false,
      path: null,
      line: null,
      side: null,
      taskCount: 1,
    });
    expect(general.comments.map(comment => comment.body)).toEqual([
      'General remark',
      'Reply from the author',
    ]);

    const inline = result.threads[1];
    expect(inline).toMatchObject({
      threadId: '103',
      path: 'src/retry.ts',
      line: 12,
      side: 'RIGHT',
      resolved: false,
      taskCount: 0,
    });
  });

  it('marks a thread resolved when its only task is resolved', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12/comments')) return jsonResponse(commentFixture);
      if (pathname.endsWith('/pullrequests/12/tasks')) {
        return jsonResponse({
          pagelen: 100,
          values: [
            { id: 7, resolved_on: '2026-09-04T00:00:00.000000+00:00', comment: { id: 101 } },
          ],
          next: null,
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await listDiscussions(ORG_OWNER, 'acme', 'repo', 12);

    expect(result.threads[0]).toMatchObject({ threadId: '101', resolved: true });
  });

  it('derives taskCount from the collected tasks and keeps a partially resolved thread unresolved', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12/comments')) return jsonResponse(commentFixture);
      if (pathname.endsWith('/pullrequests/12/tasks')) {
        return jsonResponse({
          pagelen: 100,
          values: [
            { id: 7, resolved_on: '2026-09-04T00:00:00.000000+00:00', comment: { id: 101 } },
            { id: 8, resolved_on: null, comment: { id: 101 } },
            { id: 9, resolved_on: null, comment: { id: 103 } },
          ],
          next: null,
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await listDiscussions(ORG_OWNER, 'acme', 'repo', 12);

    expect(result.threads[0]).toMatchObject({ threadId: '101', resolved: false, taskCount: 2 });
    expect(result.threads[1]).toMatchObject({ threadId: '103', resolved: false, taskCount: 1 });
  });

  it('keeps threads unreadable-to-resolve when the task collection is not exposed', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12/comments')) return jsonResponse(commentFixture);
      if (pathname.endsWith('/pullrequests/12/tasks')) return new Response(null, { status: 404 });
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await listDiscussions(ORG_OWNER, 'acme', 'repo', 12);

    expect(result.threads).toHaveLength(2);
    expect(result.threads.every(thread => thread.resolved === false)).toBe(true);
  });

  it('keeps a thread unresolved when an unresolved task sits on a later task page', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12/comments'))
        return jsonResponse(commentFixture);
      if (parsed.pathname.endsWith('/pullrequests/12/tasks')) {
        // Page 1 holds a resolved task for comment 101, page 2 an unresolved
        // one: reading only page 1 would claim a resolution the full
        // collection contradicts.
        return parsed.searchParams.get('page') === '2'
          ? jsonResponse({
              pagelen: 100,
              values: [{ id: 8, resolved_on: null, comment: { id: 101 } }],
              next: null,
            })
          : jsonResponse({
              pagelen: 100,
              values: [
                { id: 7, resolved_on: '2026-09-04T00:00:00.000000+00:00', comment: { id: 101 } },
              ],
              next: 'https://api.bitbucket.org/2.0/repositories/acme/repo/pullrequests/12/tasks?pagelen=100&page=2',
            });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await listDiscussions(ORG_OWNER, 'acme', 'repo', 12);

    expect(result.threads[0]).toMatchObject({ threadId: '101', resolved: false, taskCount: 2 });
    // The collection was followed to page 2 before the evidence was folded.
    expect(
      fetchMock.mock.calls.filter(call =>
        new URL(String(call[0])).pathname.endsWith('/pullrequests/12/tasks')
      )
    ).toHaveLength(2);
  });

  it('reports no task evidence when the task collection exceeds the page bound', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12/comments'))
        return jsonResponse(commentFixture);
      if (parsed.pathname.endsWith('/pullrequests/12/tasks')) {
        // Every page resolves comment 101 and points at a further page: past
        // the walk bound the evidence is unverified, so it must not claim a
        // resolution the unread pages could contradict.
        const pageIndex = Number(parsed.searchParams.get('page') ?? '1');
        return jsonResponse({
          pagelen: 100,
          values: [
            {
              id: 100 + pageIndex,
              resolved_on: '2026-09-04T00:00:00.000000+00:00',
              comment: { id: 101 },
            },
          ],
          next: `https://api.bitbucket.org/2.0/repositories/acme/repo/pullrequests/12/tasks?pagelen=100&page=${pageIndex + 1}`,
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await listDiscussions(ORG_OWNER, 'acme', 'repo', 12);

    expect(result.threads[0]).toMatchObject({ threadId: '101', resolved: false, taskCount: 0 });
    expect(result.threads[1]).toMatchObject({ threadId: '103', resolved: false, taskCount: 0 });
    // The walk stops at the bound instead of crawling an unbounded collection.
    expect(
      fetchMock.mock.calls.filter(call =>
        new URL(String(call[0])).pathname.endsWith('/pullrequests/12/tasks')
      )
    ).toHaveLength(10);
  });

  it('degrades to no task evidence when a followed task page answers 404', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12/comments'))
        return jsonResponse(commentFixture);
      if (parsed.pathname.endsWith('/pullrequests/12/tasks')) {
        // Page 1 resolves comment 101 and points at page 2, and the followed
        // page is unreadable. The documented degradation (an unreadable task
        // collection leaves no evidence) must apply on a cursor-followed page
        // too, not only on the first.
        if (parsed.searchParams.get('page') === '2') return new Response(null, { status: 404 });
        return jsonResponse({
          pagelen: 100,
          values: [
            { id: 7, resolved_on: '2026-09-04T00:00:00.000000+00:00', comment: { id: 101 } },
          ],
          next: 'https://api.bitbucket.org/2.0/repositories/acme/repo/pullrequests/12/tasks?pagelen=100&page=2',
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await listDiscussions(ORG_OWNER, 'acme', 'repo', 12);

    expect(result.threads).toHaveLength(2);
    expect(result.threads.every(thread => thread.resolved === false)).toBe(true);
    expect(result.threads.every(thread => thread.taskCount === 0)).toBe(true);
  });

  it('surfaces a reply whose root sits on an earlier comments page', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12/comments')) {
        // The page starts on a reply: its root (900) was served by the
        // previous comments page and is not present in this page.
        return jsonResponse({
          pagelen: 50,
          values: [
            {
              id: 901,
              parent: { id: 900 },
              content: { raw: 'Reply on a root from the previous page' },
              created_on: '2026-09-02T13:00:00.000000+00:00',
              user: { uuid: '{author-uuid}', nickname: 'alice', display_name: 'Alice' },
              deleted: false,
            },
            {
              id: 902,
              content: { raw: 'Second page root' },
              created_on: '2026-09-02T14:00:00.000000+00:00',
              user: { uuid: '{reviewer-uuid}', nickname: 'bob', display_name: 'Bob' },
              deleted: false,
            },
          ],
          next: null,
        });
      }
      if (parsed.pathname.endsWith('/pullrequests/12/tasks'))
        return jsonResponse({ pagelen: 100, values: [], next: null });
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await listDiscussions(ORG_OWNER, 'acme', 'repo', 12);

    // The orphan reply is keyed `root:firstReplyId` — namespaced so it cannot
    // repeat the root thread's id the previous page served — and the root id
    // still leads the id, so a resolve action still targets the root it
    // belongs to.
    const orphan = result.threads.find(thread => thread.threadId === '900:901');
    expect(orphan?.comments.map(comment => comment.body)).toEqual([
      'Reply on a root from the previous page',
    ]);
    const secondRoot = result.threads.find(thread => thread.threadId === '902');
    expect(secondRoot?.comments.map(comment => comment.body)).toEqual(['Second page root']);
    // Every comment on the page is surfaced exactly once.
    const bodies = result.threads
      .flatMap(thread => thread.comments.map(comment => comment.body))
      .sort();
    expect(bodies).toEqual(['Reply on a root from the previous page', 'Second page root']);
  });

  it('never repeats a root thread id on a later comments page', async () => {
    // Root 900 is served on comments page 1; its reply 901 spills onto page
    // 2 (the flat collection is creation-ordered). The continuation page must
    // not emit a thread keyed by the bare root id: consumers key rows and
    // per-thread state by threadId across the whole paginated collection.
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12/comments')) {
        if (parsed.searchParams.get('page') === '2') {
          return jsonResponse({
            pagelen: 50,
            values: [
              {
                id: 901,
                parent: { id: 900 },
                content: { raw: 'Reply continuing the split thread' },
                created_on: '2026-09-02T13:00:00.000000+00:00',
                user: { uuid: '{author-uuid}', nickname: 'alice', display_name: 'Alice' },
                deleted: false,
              },
            ],
            next: null,
          });
        }
        return jsonResponse({
          pagelen: 50,
          values: [
            {
              id: 900,
              content: { raw: 'Root of the split thread' },
              created_on: '2026-09-02T12:00:00.000000+00:00',
              user: { uuid: '{reviewer-uuid}', nickname: 'bob', display_name: 'Bob' },
              deleted: false,
            },
          ],
          next: 'https://api.bitbucket.org/2.0/repositories/acme/repo/pullrequests/12/comments?pagelen=50&page=2',
        });
      }
      if (parsed.pathname.endsWith('/pullrequests/12/tasks'))
        return jsonResponse({ pagelen: 100, values: [], next: null });
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const firstPage = await listDiscussions(ORG_OWNER, 'acme', 'repo', 12);
    expect(firstPage.threads.map(thread => thread.threadId)).toEqual(['900']);

    const secondPage = await listDiscussions(
      ORG_OWNER,
      'acme',
      'repo',
      12,
      firstPage.nextCursor ?? undefined
    );
    const pageIds = [...firstPage.threads, ...secondPage.threads].map(thread => thread.threadId);
    // The fragment keeps its own identity (root:firstReplyId) and never
    // repeats the root thread's id, while still carrying the root id for
    // thread actions.
    expect(new Set(pageIds).size).toBe(pageIds.length);
    expect(secondPage.threads.map(thread => thread.threadId)).toEqual(['900:901']);
  });

  it('overlaps the comments page fetch with the task-evidence walk', async () => {
    let commentsStarted = false;
    let tasksStarted = false;
    let releaseComments!: () => void;
    let releaseTasks!: () => void;
    const commentsGate = new Promise<void>(resolve => {
      releaseComments = resolve;
    });
    const tasksGate = new Promise<void>(resolve => {
      releaseTasks = resolve;
    });
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12/comments')) {
        commentsStarted = true;
        await commentsGate;
        return jsonResponse(commentFixture);
      }
      if (pathname.endsWith('/pullrequests/12/tasks')) {
        tasksStarted = true;
        await tasksGate;
        return jsonResponse(taskFixture);
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const pending = listDiscussions(ORG_OWNER, 'acme', 'repo', 12);
    await waitUntil(() => commentsStarted && tasksStarted);
    releaseComments();
    releaseTasks();
    const result = await pending;

    expect(result.threads).toHaveLength(2);
    expect(result.threads[0]).toMatchObject({ threadId: '101', resolved: false, taskCount: 1 });
  });

  it('checks the comments page error before the concurrent task-evidence error', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12/comments')) {
        return new Response(null, { status: 404 });
      }
      if (pathname.endsWith('/pullrequests/12/tasks')) {
        return new Response(null, { status: 500 });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const error = await captureRejection(listDiscussions(ORG_OWNER, 'acme', 'repo', 12));

    expect(error.kind).toBe('not_found');
  });

  it('reuses cached task evidence across paginated discussion requests', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const parsed = new URL(full);
      if (parsed.pathname.endsWith('/pullrequests/12/comments')) {
        if (parsed.searchParams.get('page') === '2') {
          return jsonResponse({
            pagelen: 50,
            values: [
              {
                id: 201,
                content: { raw: 'Second page root' },
                created_on: '2026-09-02T14:00:00.000000+00:00',
                user: { uuid: '{reviewer-uuid}', nickname: 'bob', display_name: 'Bob' },
                deleted: false,
              },
            ],
            next: null,
          });
        }
        return jsonResponse({
          ...commentFixture,
          next: 'https://api.bitbucket.org/2.0/repositories/acme/repo/pullrequests/12/comments?pagelen=50&page=2',
        });
      }
      if (parsed.pathname.endsWith('/pullrequests/12/tasks')) return jsonResponse(taskFixture);
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const firstPage = await listDiscussions(ORG_OWNER, 'acme', 'repo', 12);
    const secondPage = await listDiscussions(
      ORG_OWNER,
      'acme',
      'repo',
      12,
      firstPage.nextCursor ?? undefined
    );

    expect(firstPage.threads[0]).toMatchObject({
      threadId: '101',
      resolved: false,
      taskCount: 1,
    });
    expect(secondPage.threads[0]).toMatchObject({
      threadId: '201',
      resolved: false,
      taskCount: 0,
    });
    expect(
      fetchMock.mock.calls.filter(call =>
        new URL(String(call[0])).pathname.endsWith('/pullrequests/12/tasks')
      )
    ).toHaveLength(1);
  });

  it('expires cached task evidence after the TTL', async () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);

    await listDiscussions(ORG_OWNER, 'acme', 'repo', 12);
    await listDiscussions(ORG_OWNER, 'acme', 'repo', 12);
    expect(
      fetchMock.mock.calls.filter(call =>
        new URL(String(call[0])).pathname.endsWith('/pullrequests/12/tasks')
      )
    ).toHaveLength(1);

    now += TASK_EVIDENCE_CACHE_TTL_MS + 1;
    await listDiscussions(ORG_OWNER, 'acme', 'repo', 12);
    expect(
      fetchMock.mock.calls.filter(call =>
        new URL(String(call[0])).pathname.endsWith('/pullrequests/12/tasks')
      )
    ).toHaveLength(2);
  });

  it('evicts the oldest cached entry at the size bound', async () => {
    for (let prId = 1; prId <= MAX_CACHED_TASK_EVIDENCE_ENTRIES + 1; prId++) {
      await listDiscussions(ORG_OWNER, 'acme', 'repo', prId);
    }
    const firstPrTaskCalls = () =>
      fetchMock.mock.calls.filter(call =>
        new URL(String(call[0])).pathname.endsWith('/pullrequests/1/tasks')
      );
    expect(firstPrTaskCalls()).toHaveLength(1);

    await listDiscussions(ORG_OWNER, 'acme', 'repo', 1);
    expect(firstPrTaskCalls()).toHaveLength(2);
  });

  it('coalesces concurrent task-evidence walks for the same PR', async () => {
    let commentsStarted = 0;
    let tasksStarted = 0;
    let releaseTasks!: () => void;
    const tasksGate = new Promise<void>(resolve => {
      releaseTasks = resolve;
    });
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12/comments')) {
        commentsStarted += 1;
        return jsonResponse(commentFixture);
      }
      if (pathname.endsWith('/pullrequests/12/tasks')) {
        tasksStarted += 1;
        await tasksGate;
        return jsonResponse(taskFixture);
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const first = listDiscussions(ORG_OWNER, 'acme', 'repo', 12);
    const second = listDiscussions(ORG_OWNER, 'acme', 'repo', 12);
    await waitUntil(() => commentsStarted === 2 && tasksStarted === 1);
    releaseTasks();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(tasksStarted).toBe(1);
    expect(firstResult.threads[0]).toMatchObject({ taskCount: 1 });
    expect(secondResult.threads[0]).toMatchObject({ taskCount: 1 });
  });

  it('does not cache pre-invalidation evidence from an in-flight walk', async () => {
    let taskCalls = 0;
    let releaseFirstTask!: () => void;
    const firstTaskGate = new Promise<void>(resolve => {
      releaseFirstTask = resolve;
    });
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12/comments')) return jsonResponse(commentFixture);
      if (pathname.endsWith('/pullrequests/12/tasks')) {
        taskCalls += 1;
        if (taskCalls === 1) {
          await firstTaskGate;
          return jsonResponse({
            pagelen: 100,
            values: [
              { id: 7, resolved_on: '2026-09-04T00:00:00.000000+00:00', comment: { id: 101 } },
            ],
            next: null,
          });
        }
        return jsonResponse(taskFixture);
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const first = listDiscussions(ORG_OWNER, 'acme', 'repo', 12);
    await waitUntil(() => taskCalls === 1);
    invalidateTaskEvidenceCache(
      {
        accessToken: 'at-mock-token',
        workspace: WORKSPACE,
        owner: ORG_OWNER,
        repository: {
          uuid: '87654321-4321-4321-4321-210987654321',
          slug: 'repo',
          fullName: 'acme/repo',
        },
      },
      12
    );
    releaseFirstTask();
    await first;

    const afterInvalidation = await listDiscussions(ORG_OWNER, 'acme', 'repo', 12);

    expect(taskCalls).toBe(2);
    expect(afterInvalidation.threads[0]).toMatchObject({
      threadId: '101',
      resolved: false,
      taskCount: 1,
    });
  });

  it('does not cache transient task-evidence failures', async () => {
    let taskCalls = 0;
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12/comments')) return jsonResponse(commentFixture);
      if (pathname.endsWith('/pullrequests/12/tasks')) {
        taskCalls += 1;
        if (taskCalls === 1) return new Response(null, { status: 500 });
        return jsonResponse(taskFixture);
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const error = await captureRejection(listDiscussions(ORG_OWNER, 'acme', 'repo', 12));
    expect(error.kind).toBe('retryable');

    const result = await listDiscussions(ORG_OWNER, 'acme', 'repo', 12);
    expect(taskCalls).toBe(2);
    expect(result.threads[0]).toMatchObject({ threadId: '101', taskCount: 1 });
  });

  it('scopes cached task evidence by owner, repository identity, and PR id', async () => {
    const otherOwner = {
      type: 'organization' as const,
      organizationId: 'org_2',
      userId: 'user_2',
    };

    await listDiscussions(ORG_OWNER, 'acme', 'repo', 12);
    await listDiscussions(otherOwner, 'acme', 'repo', 12);
    expect(
      fetchMock.mock.calls.filter(call =>
        new URL(String(call[0])).pathname.endsWith('/pullrequests/12/tasks')
      )
    ).toHaveLength(2);

    mockReadCachedRepositories.mockResolvedValue({
      status: 'available',
      repositories: [
        {
          id: '99999999-9999-4999-8999-999999999999',
          workspaceUuid: WORKSPACE.uuid,
          name: 'repo',
          fullName: 'acme/repo',
          private: true,
          defaultBranch: 'main',
        },
      ],
      syncedAt: '2026-09-06T00:00:00.000Z',
    });
    await listDiscussions(ORG_OWNER, 'acme', 'repo', 12);
    expect(
      fetchMock.mock.calls.filter(call =>
        new URL(String(call[0])).pathname.endsWith('/pullrequests/12/tasks')
      )
    ).toHaveLength(3);

    await listDiscussions(ORG_OWNER, 'acme', 'repo', 13);
    expect(
      fetchMock.mock.calls.filter(call =>
        new URL(String(call[0])).pathname.endsWith('/pullrequests/13/tasks')
      )
    ).toHaveLength(1);
  });
});

describe('listChecks', () => {
  it('maps commit build statuses onto the shared checks DTO', async () => {
    const result = await listChecks(ORG_OWNER, 'acme', 'repo', 12);

    expect(result.checks).toEqual([
      {
        name: 'Build and test',
        status: 'completed',
        conclusion: 'success',
        detailsUrl: 'https://bitbucket.org/acme/repo/pipelines/results/1',
      },
      {
        name: 'Deploy',
        status: 'pending',
        conclusion: null,
        detailsUrl: 'https://bitbucket.org/acme/repo/pipelines/results/2',
      },
    ]);
  });

  it('maps a failed build to conclusion failed', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12')) return jsonResponse(prDetail);
      if (pathname.endsWith('/statuses')) {
        return jsonResponse({
          pagelen: 10,
          values: [{ state: 'FAILED', key: 'pipeline.build', name: 'Build and test', url: null }],
          next: null,
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await listChecks(ORG_OWNER, 'acme', 'repo', 12);

    expect(result.checks[0]).toMatchObject({ status: 'completed', conclusion: 'failed' });
  });

  it('returns no checks when the PR has no source commit', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      if (new URL(full).pathname.endsWith('/pullrequests/12')) {
        return jsonResponse({
          ...prDetail,
          source: { branch: { name: 'feature/retry' }, commit: null },
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await listChecks(ORG_OWNER, 'acme', 'repo', 12);

    expect(result.checks).toEqual([]);
  });
});

describe('listInbox', () => {
  const inboxPr = (id: number, updatedOn: string, fullName = 'acme/repo') => ({
    id,
    title: `PR ${id}`,
    state: 'OPEN',
    draft: false,
    author: { uuid: '{author-uuid}', nickname: 'alice', display_name: 'Alice' },
    updated_on: updatedOn,
    source: { branch: { name: 'feature/retry' }, repository: { full_name: fullName } },
    destination: { branch: { name: 'main' }, repository: { full_name: fullName } },
  });

  type InboxRow = {
    id: number;
    updated_on: string;
    source: { repository: { full_name: string } };
    destination: { repository: { full_name: string } };
  };
  type InboxRequest = { slug: string; query: string | null; page: string | null };

  /** A provider timestamp in milliseconds, including sub-millisecond digits. */
  const inboxTime = (value: string) => {
    const ms = Date.parse(value);
    const fraction = /\.(\d+)/.exec(value)?.[1] ?? '';
    return fraction.length > 3 ? ms + Number(fraction.slice(3)) / 10 ** (fraction.length - 3) : ms;
  };

  /**
   * The workspace inbox as the provider serves it: each repository answers
   * with its rows at or below the requested boundary, newest first, one page.
   */
  const serveInbox = (rowsBySlug: Record<string, InboxRow[]>, requests: InboxRequest[]) => {
    mockReadCachedRepositories.mockResolvedValue({
      status: 'available',
      repositories: Object.keys(rowsBySlug).map((slug, index) => ({
        id: `87654321-4321-4321-4321-${String(index).padStart(12, '0')}`,
        workspaceUuid: WORKSPACE.uuid,
        name: slug,
        fullName: `acme/${slug}`,
        private: true,
        defaultBranch: 'main',
      })),
      syncedAt: '2026-09-06T00:00:00.000Z',
    });
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const parsed = new URL(full);
      const match = parsed.pathname.match(/^\/2\.0\/repositories\/acme\/([^/]+)\/pullrequests$/);
      const rows = match ? rowsBySlug[match[1]] : undefined;
      if (!match || !rows) return jsonResponse({ pagelen: 50, values: [], next: null });
      const query = parsed.searchParams.get('q');
      const page = Number(parsed.searchParams.get('page') ?? '1');
      requests.push({ slug: match[1], query, page: String(page) });
      const boundary = query?.match(/^state="OPEN" AND updated_on <= (.+)$/);
      const boundaryMs = boundary ? inboxTime(boundary[1]) : null;
      const eligible = rows
        .filter(row => boundaryMs === null || inboxTime(row.updated_on) <= boundaryMs)
        .sort((left, right) => inboxTime(right.updated_on) - inboxTime(left.updated_on));
      return jsonResponse({
        pagelen: 50,
        values: eligible.slice((page - 1) * 50, page * 50).map(row => ({
          ...row,
          source: { repository: { full_name: `acme/${match[1]}` } },
          destination: { repository: { full_name: `acme/${match[1]}` } },
        })),
        next: eligible.length > page * 50 ? 'https://api.bitbucket.org/2.0/next?page=2' : null,
      });
    });
  };
  const minutesFixture = (firstId: number, count: number) =>
    Array.from({ length: count }, (_, index) =>
      inboxPr(firstId + index, `2026-09-02T00:${String(index).padStart(2, '0')}:00+00:00`)
    );

  /** The identity a continuation is bound to: the caller plus the repository set. */
  const inboxIdentity = (slugs: string[]) =>
    `bitbucket-inbox:acme:${ORG_OWNER.organizationId}:${ORG_OWNER.userId}:${crypto
      .createHash('sha256')
      .update(
        [...slugs]
          .sort()
          .map(slug => `acme/${slug}`.toLowerCase())
          .join('\0')
      )
      .digest('base64url')}`;

  /** A continuation token in the shape the read layer issues. */
  const inboxCursor = async (
    identity: string,
    ceiling: string,
    pages = Buffer.alloc(2),
    window = 0
  ) =>
    await createSignedToken({
      kind: 'bitbucket-inbox-cursor',
      identity,
      ceiling,
      window,
      pages: pages.toString('base64url'),
    });

  it('fans out over the workspace repositories and carries full identity', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const parsed = new URL(full);
      if (parsed.pathname === '/2.0/repositories/acme/repo/pullrequests') {
        expect(parsed.searchParams.get('q')).toBe('state="OPEN"');
        // The provider listing is pinned to the inbox's own sort key, so the
        // merged windows continue each other across pages.
        expect(parsed.searchParams.get('sort')).toBe('-updated_on');
        return jsonResponse({
          pagelen: 50,
          values: [
            inboxPr(12, '2026-09-02T00:00:00.000000+00:00'),
            inboxPr(15, '2026-09-04T00:00:00.000000+00:00', 'acme/decoy'),
            {
              id: 14,
              title: 'No repository identity',
              state: 'OPEN',
              draft: false,
              updated_on: null,
            },
          ],
          next: null,
        });
      }
      if (parsed.pathname === '/2.0/repositories/acme/empty-repo/pullrequests') {
        return jsonResponse({ pagelen: 50, values: [], next: null });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const result = await listInbox(ORG_OWNER);

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      ref: { platform: 'bitbucket', workspace: 'acme', repoSlug: 'repo', prId: 12 },
      title: 'PR 12',
      author: { login: 'alice' },
      state: 'open',
      draft: false,
    });
    expect(result.nextCursor).toBeNull();
  });

  it('continues one repository from the signed ceiling', async () => {
    // 60 open PRs: the first load serves the newest 50 and hands back a signed
    // continuation; the next load re-reads the first page, skips the rows
    // already served, and reads the second page in the same load.
    const requests: InboxRequest[] = [];
    serveInbox({ repo: minutesFixture(100, 60) }, requests);

    const first = await listInbox(ORG_OWNER);
    expect(first.items).toHaveLength(50);
    expect(first.items[0]?.ref).toMatchObject({ prId: 159 });
    expect(first.nextCursor).toBeTruthy();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ slug: 'repo', query: 'state="OPEN"', page: '1' });

    const second = await listInbox(ORG_OWNER, first.nextCursor!);
    // The first load's page was fully served, so the continuation moves to the
    // second provider page under the first load's ceiling.
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({
      slug: 'repo',
      query: 'state="OPEN" AND updated_on <= 2026-09-02T00:59:00+00:00',
      page: '2',
    });
    expect(second.items).toHaveLength(10);
    expect(second.items[0]?.ref).toMatchObject({ prId: 109 });
    expect(second.nextCursor).toBeNull();

    const served = [...first.items, ...second.items].flatMap(item =>
      item.ref && 'prId' in item.ref ? [item.ref.prId] : []
    );
    expect(new Set(served).size).toBe(60);
  });

  it('keeps the ceiling precise enough for rows inside one millisecond', async () => {
    // 51 rows share a millisecond and differ only below it: the window serves
    // the newest 50, and the continuation must keep the last one, whose
    // provider timestamp sits above a millisecond-truncated ceiling.
    const requests: InboxRequest[] = [];
    serveInbox(
      {
        repo: Array.from({ length: 51 }, (_, index) =>
          inboxPr(
            300 + index,
            `2026-09-02T00:00:02.${String(410101 + index).padStart(6, '0')}+00:00`
          )
        ),
      },
      requests
    );

    const first = await listInbox(ORG_OWNER);
    expect(first.items).toHaveLength(50);
    expect(requests).toHaveLength(1);

    const second = await listInbox(ORG_OWNER, first.nextCursor!);
    expect(first.nextCursor).toBeTruthy();
    expect(requests[1]).toMatchObject({
      query: 'state="OPEN" AND updated_on <= 2026-09-02T00:00:02.410151+00:00',
    });
    expect(
      second.items.map(item => (item.ref && 'prId' in item.ref ? item.ref.prId : null))
    ).toEqual([300]);
    expect(second.nextCursor).toBeNull();
  });

  it('advances past a provider page whose rows are all served', async () => {
    const requests: InboxRequest[] = [];
    const tiedAt = '2026-09-02T00:00:00.000000+00:00';
    serveInbox(
      { repo: Array.from({ length: 51 }, (_, index) => inboxPr(500 + index, tiedAt)) },
      requests
    );

    const first = await listInbox(ORG_OWNER);
    expect(first.items).toHaveLength(50);
    expect(first.nextCursor).toBeTruthy();
    expect(first.nextCursor!.length).toBeLessThanOrEqual(2048);

    const second = await listInbox(ORG_OWNER, first.nextCursor!);
    expect(
      second.items.map(item => (item.ref && 'prId' in item.ref ? item.ref.prId : null))
    ).toEqual([550]);
    expect(second.nextCursor).toBeNull();
    expect(requests.map(request => request.page)).toEqual(['1', '2']);
  });
  it('keeps equal-time rows in a stable order across inbox pages', async () => {
    const requests: InboxRequest[] = [];
    const tiedAt = '2026-09-02T00:00:00.000000+00:00';
    serveInbox(
      {
        'repo-a': Array.from({ length: 40 }, (_, index) =>
          inboxPr(1000 + index, tiedAt, 'acme/repo-a')
        ),
        'repo-b': Array.from({ length: 40 }, (_, index) =>
          inboxPr(2000 + index, tiedAt, 'acme/repo-b')
        ),
        'repo-c': Array.from({ length: 40 }, (_, index) =>
          inboxPr(3000 + index, tiedAt, 'acme/repo-c')
        ),
      },
      requests
    );

    const first = await listInbox(ORG_OWNER);
    const second = await listInbox(ORG_OWNER, first.nextCursor!);
    const third = await listInbox(ORG_OWNER, second.nextCursor!);
    const ids = [...first.items, ...second.items, ...third.items].map(item =>
      item.ref && 'prId' in item.ref ? item.ref.prId : null
    );

    expect(ids).toHaveLength(120);
    expect(new Set(ids).size).toBe(120);
    expect(ids).toEqual([
      ...Array.from({ length: 40 }, (_, index) => 1000 + index),
      ...Array.from({ length: 40 }, (_, index) => 2000 + index),
      ...Array.from({ length: 40 }, (_, index) => 3000 + index),
    ]);
    expect(requests.every(request => request.page === '1')).toBe(true);
    expect(third.nextCursor).toBeNull();
  });

  it('continues several repositories across pages', async () => {
    // repo-a's rows are all older than repo-b's, so the first load serves
    // exactly repo-b's page and the continuation serves repo-a's.
    const requests: InboxRequest[] = [];
    serveInbox(
      {
        'repo-a': minutesFixture(100, 50),
        'repo-b': Array.from({ length: 50 }, (_, index) =>
          inboxPr(200 + index, `2026-09-02T01:${String(index).padStart(2, '0')}:00+00:00`)
        ),
      },
      requests
    );

    const first = await listInbox(ORG_OWNER);
    expect(first.items).toHaveLength(50);
    expect(first.items[0]?.ref).toMatchObject({ prId: 249 });
    expect(first.nextCursor).toBeTruthy();

    const second = await listInbox(ORG_OWNER, first.nextCursor!);
    expect(second.items).toHaveLength(50);
    expect(second.items[0]?.ref).toMatchObject({ prId: 149 });
    expect(second.nextCursor).toBeNull();
    // repo-b has nothing left, so the continuation reads only repo-a.
    expect(requests).toHaveLength(3);
    expect(requests[2]).toMatchObject({
      slug: 'repo-a',
      query: 'state="OPEN" AND updated_on <= 2026-09-02T01:49:00+00:00',
      page: '1',
    });

    const served = [...first.items, ...second.items].flatMap(item =>
      item.ref && 'prId' in item.ref ? [item.ref.prId] : []
    );
    expect(new Set(served).size).toBe(100);
  });

  it('serves every row once when one repository spans provider pages and another is older', async () => {
    // repo-a has 100 rows with distinct times, two provider pages of 50;
    // repo-b has one row older than every repo-a row. Every load reads one
    // provider page per repository, so repo-b's single row must not drag the
    // continuation below repo-a's second page.
    const base = Date.UTC(2026, 8, 2, 0, 0, 0);
    const requests: InboxRequest[] = [];
    serveInbox(
      {
        'repo-a': Array.from({ length: 100 }, (_, index) =>
          inboxPr(100 + index, new Date(base - index * 1000).toISOString())
        ),
        'repo-b': [inboxPr(900, new Date(base - 1000 * 1000).toISOString())],
      },
      requests
    );

    const served: number[] = [];
    let cursor: string | undefined;
    for (let load = 0; load < 10; load += 1) {
      const page = await listInbox(ORG_OWNER, cursor);
      served.push(
        ...page.items.flatMap(item => (item.ref && 'prId' in item.ref ? [item.ref.prId] : []))
      );
      cursor = page.nextCursor ?? undefined;
      if (cursor === undefined) break;
    }

    expect(new Set(served).size).toBe(101);
    expect(served).toHaveLength(101);
  });

  it('serves every tied row when another repository also sits at the boundary', async () => {
    // 60 tied rows in one repository and one tied row in a repository that
    // sorts after it: the later repository's row must not hide the rows that
    // continue onto the first repository's second provider page.
    const requests: InboxRequest[] = [];
    const tiedAt = '2026-09-02T00:00:00.000000+00:00';
    serveInbox(
      {
        'repo-a': Array.from({ length: 60 }, (_, index) =>
          inboxPr(100 + index, tiedAt, 'acme/repo-a')
        ),
        'repo-b': [inboxPr(900, tiedAt, 'acme/repo-b')],
      },
      requests
    );

    const served: number[] = [];
    let cursor: string | undefined;
    for (let load = 0; load < 4; load += 1) {
      const page = await listInbox(ORG_OWNER, cursor);
      served.push(
        ...page.items.flatMap(item => (item.ref && 'prId' in item.ref ? [item.ref.prId] : []))
      );
      cursor = page.nextCursor ?? undefined;
      if (cursor === undefined) break;
    }

    expect(served).toHaveLength(61);
    expect(new Set(served).size).toBe(61);
    expect(served).toEqual([...Array.from({ length: 60 }, (_, index) => 100 + index), 900]);
    expect(requests).toHaveLength(4);
  });

  it('ends a repository whose final provider page omits the next link', async () => {
    // Both repositories share one timestamp. The first has a single extra row
    // on its last page, which Bitbucket answers without a `next` key, while the
    // second keeps paginating: the finished repository must not be asked for a
    // page that does not exist.
    const tiedAt = '2026-09-02T00:00:00.000000+00:00';
    const rowsBySlug: Record<string, InboxRow[]> = {
      'repo-a': Array.from({ length: 51 }, (_, index) =>
        inboxPr(100 + index, tiedAt, 'acme/repo-a')
      ),
      'repo-b': Array.from({ length: 100 }, (_, index) =>
        inboxPr(500 + index, tiedAt, 'acme/repo-b')
      ),
    };
    mockReadCachedRepositories.mockResolvedValue({
      status: 'available',
      repositories: Object.keys(rowsBySlug).map((slug, index) => ({
        id: `87654321-4321-4321-4321-${String(index).padStart(12, '0')}`,
        workspaceUuid: WORKSPACE.uuid,
        name: slug,
        fullName: `acme/${slug}`,
        private: true,
        defaultBranch: 'main',
      })),
      syncedAt: '2026-09-06T00:00:00.000Z',
    });
    const requests: InboxRequest[] = [];
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const parsed = new URL(full);
      const match = parsed.pathname.match(/^\/2\.0\/repositories\/acme\/([^/]+)\/pullrequests$/);
      const rows = match ? rowsBySlug[match[1]] : undefined;
      if (!match || !rows) return jsonResponse({ pagelen: 50, values: [] });
      const page = Number(parsed.searchParams.get('page') ?? '1');
      requests.push({ slug: match[1], query: parsed.searchParams.get('q'), page: String(page) });
      const values = rows.slice((page - 1) * 50, page * 50);
      if (values.length === 0) {
        // What Bitbucket answers for a page past the collection.
        return jsonResponse(
          { type: 'error', error: { message: 'Page number does not exist' } },
          404
        );
      }
      return jsonResponse(
        rows.length > page * 50
          ? { pagelen: 50, values, next: 'https://api.bitbucket.org/2.0/next?page=2' }
          : { pagelen: 50, values }
      );
    });

    const served: number[] = [];
    let cursor: string | undefined;
    for (let load = 0; load < 6; load += 1) {
      const page = await listInbox(ORG_OWNER, cursor);
      served.push(
        ...page.items.flatMap(item => (item.ref && 'prId' in item.ref ? [item.ref.prId] : []))
      );
      cursor = page.nextCursor ?? undefined;
      if (cursor === undefined) break;
    }

    expect(new Set(served).size).toBe(151);
    expect(served).toHaveLength(151);
    expect(cursor).toBeUndefined();
    // A page past either repository's last page answers 404: the walk must
    // never ask for one, so the omitted `next` link — not the provider error —
    // is what ends a repository.
    for (const slug of ['repo-a', 'repo-b']) {
      const pages = requests.filter(request => request.slug === slug).map(request => request.page);
      expect(new Set(pages)).toEqual(new Set(['1', '2']));
    }
  });

  it('serves the rest of the inbox when a cached repository is no longer served', async () => {
    // The cached set can name a repository the provider has deleted since its
    // last sync: its collection answers 404, which ends that repository only.
    const rowsBySlug: Record<string, InboxRow[]> = {
      'repo-a': minutesFixture(100, 2),
    };
    mockReadCachedRepositories.mockResolvedValue({
      status: 'available',
      repositories: ['repo-a', 'repo-gone'].map((slug, index) => ({
        id: `87654321-4321-4321-4321-${String(index).padStart(12, '0')}`,
        workspaceUuid: WORKSPACE.uuid,
        name: slug,
        fullName: `acme/${slug}`,
        private: true,
        defaultBranch: 'main',
      })),
      syncedAt: '2026-09-06T00:00:00.000Z',
    });
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const parsed = new URL(full);
      const match = parsed.pathname.match(/^\/2\.0\/repositories\/acme\/([^/]+)\/pullrequests$/);
      const rows = match ? rowsBySlug[match[1]] : undefined;
      if (!match || !rows) {
        return jsonResponse({ type: 'error', error: { message: 'Repository not found' } }, 404);
      }
      return jsonResponse({
        pagelen: 50,
        values: rows.map(row => ({
          ...row,
          source: { repository: { full_name: `acme/${match[1]}` } },
          destination: { repository: { full_name: `acme/${match[1]}` } },
        })),
        next: null,
      });
    });

    const page = await listInbox(ORG_OWNER);

    expect(page.items.map(item => item.ref && 'prId' in item.ref && item.ref.prId)).toEqual([
      101, 100,
    ]);
    expect(page.nextCursor).toBeNull();
  });

  it('ends a repository whose continuation page no longer exists', async () => {
    // Load one is promised a second page of repo-b. Twenty of repo-b's rows
    // leave the collection before load two, so the page it was promised is now
    // past the end and answers 404: the remaining repositories must still page,
    // and repo-b must not be asked again.
    const rowsBySlug: Record<string, InboxRow[]> = {
      'repo-a': Array.from({ length: 60 }, (_, index) =>
        inboxPr(100 + index, `2026-09-02T00:${String(59 - index).padStart(2, '0')}:00+00:00`)
      ),
      'repo-b': Array.from({ length: 60 }, (_, index) =>
        inboxPr(200 + index, `2026-09-02T01:${String(59 - index).padStart(2, '0')}:00+00:00`)
      ),
    };
    const requests: InboxRequest[] = [];
    mockReadCachedRepositories.mockResolvedValue({
      status: 'available',
      repositories: Object.keys(rowsBySlug).map((slug, index) => ({
        id: `87654321-4321-4321-4321-${String(index).padStart(12, '0')}`,
        workspaceUuid: WORKSPACE.uuid,
        name: slug,
        fullName: `acme/${slug}`,
        private: true,
        defaultBranch: 'main',
      })),
      syncedAt: '2026-09-06T00:00:00.000Z',
    });
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const parsed = new URL(full);
      const match = parsed.pathname.match(/^\/2\.0\/repositories\/acme\/([^/]+)\/pullrequests$/);
      const rows = match ? rowsBySlug[match[1]] : undefined;
      if (!match || !rows) return jsonResponse({ pagelen: 50, values: [], next: null });
      const page = Number(parsed.searchParams.get('page') ?? '1');
      requests.push({ slug: match[1], query: parsed.searchParams.get('q'), page: String(page) });
      const values = rows.slice((page - 1) * 50, page * 50);
      if (values.length === 0) {
        return jsonResponse(
          { type: 'error', error: { message: 'Page number does not exist' } },
          404
        );
      }
      return jsonResponse({
        pagelen: 50,
        values: values.map(row => ({
          ...row,
          source: { repository: { full_name: `acme/${match[1]}` } },
          destination: { repository: { full_name: `acme/${match[1]}` } },
        })),
        next: rows.length > page * 50 ? 'https://api.bitbucket.org/2.0/next?page=2' : null,
      });
    });

    const served: number[] = [];
    let cursor: string | undefined;
    for (let load = 0; load < 5; load += 1) {
      const page = await listInbox(ORG_OWNER, cursor);
      served.push(
        ...page.items.flatMap(item => (item.ref && 'prId' in item.ref ? [item.ref.prId] : []))
      );
      cursor = page.nextCursor ?? undefined;
      if (load === 0) {
        // Load one served repo-b's newest 50 rows and was promised page two.
        expect(served).toHaveLength(50);
        expect(requests.filter(request => request.slug === 'repo-b')).toHaveLength(1);
        rowsBySlug['repo-b'] = rowsBySlug['repo-b'].slice(0, 40);
      }
      if (cursor === undefined) break;
    }

    expect(cursor).toBeUndefined();
    expect(served).toHaveLength(110);
    expect(new Set(served).size).toBe(110);
    expect(served.slice(0, 50)).toEqual(Array.from({ length: 50 }, (_, index) => 200 + index));
    expect(served.slice(50)).toEqual(Array.from({ length: 60 }, (_, index) => 100 + index));
    expect(requests.filter(request => request.slug === 'repo-b')).toHaveLength(2);
  });

  it('leaves a row without a comparable timestamp out of the walk', async () => {
    // The provider can answer a row with no `updated_on`. It has no place in
    // the merged newest-first order and no comparable position for a
    // continuation, so it is left out while every orderable row is served.
    const rows = Array.from({ length: 60 }, (_, index) =>
      inboxPr(100 + index, `2026-09-02T00:${String(59 - index).padStart(2, '0')}:00+00:00`)
    );
    const values = [
      ...rows.slice(0, 50),
      { ...inboxPr(900, ''), updated_on: null },
      ...rows.slice(50),
    ];
    mockReadCachedRepositories.mockResolvedValue({
      status: 'available',
      repositories: [
        {
          id: '87654321-4321-4321-4321-000000000000',
          workspaceUuid: WORKSPACE.uuid,
          name: 'repo',
          fullName: 'acme/repo',
          private: true,
          defaultBranch: 'main',
        },
      ],
      syncedAt: '2026-09-06T00:00:00.000Z',
    });
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const parsed = new URL(full);
      const page = Number(parsed.searchParams.get('page') ?? '1');
      return jsonResponse(
        values.length > page * 50
          ? {
              pagelen: 50,
              values: values.slice((page - 1) * 50, page * 50),
              next: 'https://api.bitbucket.org/2.0/next?page=2',
            }
          : { pagelen: 50, values: values.slice((page - 1) * 50, page * 50) }
      );
    });

    const served: number[] = [];
    let cursor: string | undefined;
    for (let load = 0; load < 4; load += 1) {
      const page = await listInbox(ORG_OWNER, cursor);
      served.push(
        ...page.items.flatMap(item => (item.ref && 'prId' in item.ref ? [item.ref.prId] : []))
      );
      cursor = page.nextCursor ?? undefined;
      if (cursor === undefined) break;
    }

    expect(served).toEqual(Array.from({ length: 60 }, (_, index) => 100 + index));
    expect(cursor).toBeUndefined();
  });

  it('starts each repository window with its own ceiling', async () => {
    // The repository in the second window carries the newest row of the
    // workspace. Its rows were never read under the first window's ceiling, so
    // that ceiling must not filter them out.
    const slugs = Array.from(
      { length: 301 },
      (_, index) => `repo-${String(index).padStart(3, '0')}`
    );
    const rowsBySlug: Record<string, InboxRow[]> = {};
    for (const slug of slugs) {
      rowsBySlug[slug] = [
        inboxPr(
          slugs.indexOf(slug) + 1,
          slug === 'repo-300' ? '2026-09-03T00:00:00+00:00' : '2026-09-02T00:00:00+00:00',
          `acme/${slug}`
        ),
      ];
    }
    const requests: InboxRequest[] = [];
    serveInbox(rowsBySlug, requests);

    const served: number[] = [];
    let cursor: string | undefined;
    for (let load = 0; load < 12; load += 1) {
      const page = await listInbox(ORG_OWNER, cursor);
      served.push(
        ...page.items.flatMap(item => (item.ref && 'prId' in item.ref ? [item.ref.prId] : []))
      );
      cursor = page.nextCursor ?? undefined;
      if (cursor === undefined) break;
    }

    expect(cursor).toBeUndefined();
    expect(new Set(served)).toEqual(new Set(Array.from({ length: 301 }, (_, index) => index + 1)));
    expect(served).toHaveLength(301);
    // The second window is read without the first window's ceiling.
    const secondWindowRequest = requests.at(-1);
    expect(secondWindowRequest).toMatchObject({
      slug: 'repo-300',
      query: 'state="OPEN"',
      page: '1',
    });
  });

  it('hands the walk to the next window when a window serves nothing', async () => {
    // The first window holds repositories the provider no longer serves, so it
    // produces no rows and no ceiling; the repository behind it still has to be
    // read.
    const slugs = Array.from(
      { length: 301 },
      (_, index) => `repo-${String(index).padStart(3, '0')}`
    );
    mockReadCachedRepositories.mockResolvedValue({
      status: 'available',
      repositories: slugs.map((slug, index) => ({
        id: `87654321-4321-4321-4321-${String(index).padStart(12, '0')}`,
        workspaceUuid: WORKSPACE.uuid,
        name: slug,
        fullName: `acme/${slug}`,
        private: true,
        defaultBranch: 'main',
      })),
      syncedAt: '2026-09-06T00:00:00.000Z',
    });
    const requests: InboxRequest[] = [];
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const parsed = new URL(full);
      const match = parsed.pathname.match(/^\/2\.0\/repositories\/acme\/([^/]+)\/pullrequests$/);
      requests.push({
        slug: match?.[1] ?? '',
        query: parsed.searchParams.get('q'),
        page: parsed.searchParams.get('page'),
      });
      if (match?.[1] !== 'repo-300') {
        return jsonResponse({ type: 'error', error: { message: 'Repository not found' } }, 404);
      }
      return jsonResponse({
        pagelen: 1,
        values: [inboxPr(999, '2026-09-02T00:00:00+00:00', 'acme/repo-300')],
        next: null,
      });
    });

    const first = await listInbox(ORG_OWNER);
    expect(first.items).toEqual([]);
    expect(first.nextCursor).toBeTruthy();

    const second = await listInbox(ORG_OWNER, first.nextCursor!);
    expect(second.items).toHaveLength(1);
    expect(second.items[0].ref).toMatchObject({ repoSlug: 'repo-300', prId: 999 });
    expect(second.nextCursor).toBeNull();
    expect(requests.at(-1)).toMatchObject({ slug: 'repo-300', query: 'state="OPEN"' });
  });

  it('continues a window whose pages carry no orderable row', async () => {
    // Pages one and two answer rows without a timestamp and promise another
    // page; page three holds the first orderable row. The walk must continue
    // without a ceiling instead of ending at the first unorderable page.
    mockReadCachedRepositories.mockResolvedValue({
      status: 'available',
      repositories: [
        {
          id: '87654321-4321-4321-4321-000000000000',
          workspaceUuid: WORKSPACE.uuid,
          name: 'repo',
          fullName: 'acme/repo',
          private: true,
          defaultBranch: 'main',
        },
      ],
      syncedAt: '2026-09-06T00:00:00.000Z',
    });
    const requests: InboxRequest[] = [];
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const parsed = new URL(full);
      const page = Number(parsed.searchParams.get('page') ?? '1');
      requests.push({ slug: 'repo', query: parsed.searchParams.get('q'), page: String(page) });
      if (page < 3) {
        return jsonResponse({
          pagelen: 1,
          values: [{ ...inboxPr(900 + page, ''), updated_on: null }],
          next: `https://api.bitbucket.org/2.0/repositories/acme/repo/pullrequests?page=${page + 1}`,
        });
      }
      return jsonResponse({ pagelen: 1, values: [inboxPr(999, '2026-09-02T00:00:00+00:00')] });
    });

    const first = await listInbox(ORG_OWNER);
    expect(first.items).toEqual([]);
    expect(first.nextCursor).toBeTruthy();

    const second = await listInbox(ORG_OWNER, first.nextCursor!);
    expect(second.items.map(item => item.ref)).toEqual([
      { platform: 'bitbucket', workspace: 'acme', repoSlug: 'repo', prId: 999 },
    ]);
    expect(second.nextCursor).toBeNull();
    expect(requests.at(-1)).toMatchObject({ slug: 'repo', query: 'state="OPEN"', page: '3' });
  });

  it('reads one provider page per repository that still has rows', async () => {
    // 12 repositories × 5 open PRs: the first load reads one page per
    // repository, and the continuation reads only the two with rows left.
    const rowsBySlug: Record<string, InboxRow[]> = {};
    for (let repo = 0; repo < 12; repo += 1) {
      rowsBySlug[`repo-${repo}`] = Array.from({ length: 5 }, (_, index) =>
        inboxPr(
          1000 + repo * 10 + index,
          `2026-09-02T00:${String(repo * 5 + index).padStart(2, '0')}:00+00:00`
        )
      );
    }
    const requests: InboxRequest[] = [];
    serveInbox(rowsBySlug, requests);

    const first = await listInbox(ORG_OWNER);
    expect(first.items).toHaveLength(50);
    expect(first.nextCursor).toBeTruthy();
    expect(requests).toHaveLength(12);

    const second = await listInbox(ORG_OWNER, first.nextCursor!);
    expect(requests).toHaveLength(14);
    expect(second.items).toHaveLength(10);
    expect(second.nextCursor).toBeNull();
    expect(requests.every(request => request.page === '1')).toBe(true);
    expect(requests.filter(request => request.query === 'state="OPEN"')).toHaveLength(12);
  });

  it('walks every cached repository across repository windows', async () => {
    // One more repository than a cursor carries: the first window reads the
    // first 300, and the continuation moves to the next window instead of the
    // inbox stopping at the first slice.
    const slugs = Array.from({ length: 301 }, (_, repo) => `repo-${repo}`);
    const rowsBySlug: Record<string, InboxRow[]> = {};
    for (const slug of slugs) {
      rowsBySlug[slug] = [inboxPr(slugs.indexOf(slug) + 1, '2026-09-02T00:00:00+00:00')];
    }
    const requests: InboxRequest[] = [];
    serveInbox(rowsBySlug, requests);

    const first = await listInbox(ORG_OWNER);
    const sorted = [...slugs].sort();
    expect([...new Set(requests.map(request => request.slug))].sort()).toEqual(
      sorted.slice(0, 300)
    );
    expect(first.items).toHaveLength(50);
    expect(first.nextCursor).toBeTruthy();

    const served = first.items.flatMap(item =>
      item.ref && 'prId' in item.ref ? [item.ref.prId] : []
    );
    let cursor: string | undefined = first.nextCursor!;
    for (let load = 0; load < 12 && cursor; load += 1) {
      const page = await listInbox(ORG_OWNER, cursor);
      served.push(
        ...page.items.flatMap(item => (item.ref && 'prId' in item.ref ? [item.ref.prId] : []))
      );
      cursor = page.nextCursor ?? undefined;
    }

    // Every repository is served, including the one past the first window.
    expect(new Set(served)).toEqual(new Set(Array.from({ length: 301 }, (_, index) => index + 1)));
    expect(served).toHaveLength(301);
    expect(new Set(requests.map(request => request.slug))).toEqual(new Set(sorted));
    // One row per repository: every load re-reads page one of the repositories
    // in its window, and no repository is read past its first page.
    expect(requests.every(request => request.page === '1')).toBe(true);
  });

  it('keeps a maximum-size continuation within the receiving wire limit', async () => {
    const slugs = Array.from(
      { length: 300 },
      (_, index) => `repo-${String(index).padStart(3, '0')}`
    );
    const tiedAt = '2026-09-02T00:00:00.000000+00:00';
    const rowsBySlug: Record<string, InboxRow[]> = {};
    for (const slug of slugs) {
      rowsBySlug[slug] = Array.from({ length: 60 }, (_, index) =>
        inboxPr(index + 1, tiedAt, `acme/${slug}`)
      );
    }
    const requests: InboxRequest[] = [];
    serveInbox(rowsBySlug, requests);

    const pages = Buffer.alloc(slugs.length * 2);
    for (let index = 0; index < slugs.length; index += 1) pages.writeUInt16BE(2, index * 2);
    const cursor = await inboxCursor(inboxIdentity(slugs), tiedAt, pages);
    expect(cursor.length).toBeLessThanOrEqual(INBOX_CURSOR_MAX_CHARS);

    const page = await listInbox(ORG_OWNER, cursor);

    expect(requests).toHaveLength(300);
    expect(requests.every(request => request.page === '2')).toBe(true);
    expect(page.nextCursor?.length).toBeLessThanOrEqual(INBOX_CURSOR_MAX_CHARS);
  });

  it('starts again at the first page when continuation state is not valid', async () => {
    const requests: InboxRequest[] = [];
    serveInbox({ repo: minutesFixture(100, 60) }, requests);

    const clientValue = Buffer.from(
      JSON.stringify({ identity: 'bitbucket-inbox:acme', page: 10 })
    ).toString('base64url');
    const page = await listInbox(ORG_OWNER, clientValue);

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ query: 'state="OPEN"', page: '1' });
    expect(page.items).toHaveLength(50);
  });

  it('scopes continuation state to the workspace it was issued for', async () => {
    const requests: InboxRequest[] = [];
    serveInbox({ repo: minutesFixture(100, 60) }, requests);

    const foreign = await createSignedToken({
      kind: 'bitbucket-inbox-cursor',
      identity: 'bitbucket-inbox:evil',
      ceiling: '2026-09-02T00:10:00.000+00:00',
      window: 0,
      pages: Buffer.alloc(2).toString('base64url'),
    });
    const page = await listInbox(ORG_OWNER, foreign);

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ query: 'state="OPEN"' });
    expect(page.items).toHaveLength(50);
  });

  it('accepts continuation state only with a matching signature', async () => {
    const requests: InboxRequest[] = [];
    serveInbox({ repo: minutesFixture(100, 60) }, requests);
    const first = await listInbox(ORG_OWNER);
    const cursor = first.nextCursor!;
    requests.length = 0;

    const invalidSignature = `${cursor.slice(0, -1)}${cursor.endsWith('A') ? 'B' : 'A'}`;
    await listInbox(ORG_OWNER, invalidSignature);

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ query: 'state="OPEN"', page: '1' });
  });

  it('keeps continuation state usable for one hour', async () => {
    const requests: InboxRequest[] = [];
    serveInbox({ repo: minutesFixture(100, 60) }, requests);

    const encoded = Buffer.from(
      JSON.stringify({
        kind: 'bitbucket-inbox-cursor',
        identity: inboxIdentity(['repo']),
        ceiling: '2026-09-02T00:10:00.000+00:00',
        window: 0,
        pages: Buffer.alloc(2).toString('base64url'),
        iat: Math.floor(Date.now() / 1000) - 2 * 60 * 60,
        nonce: 'expired-nonce',
      })
    ).toString('base64url');
    const signature = crypto
      .createHmac('sha256', getEnvVariable('NEXTAUTH_SECRET'))
      .update(encoded)
      .digest('base64url');
    const page = await listInbox(ORG_OWNER, `${encoded}.${signature}`);

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ query: 'state="OPEN"' });
    expect(page.items).toHaveLength(50);
  });

  it('reports a provider permission refusal as a reconnect, never as the caller permission', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      // The workspace repository listing is refused for the released token.
      return jsonResponse({ error: { message: 'Forbidden' } }, 403);
    });

    const error = await captureRejection(listInbox(ORG_OWNER));

    expect(error).toBeInstanceOf(BitbucketReviewError);
    expect(error.kind).toBe('reconnect');
    expect(error.retryable).toBe(false);
    expect(error.message).toMatch(/reconnect/i);
  });
});

describe('getMergeRestrictions', () => {
  it('derives the merge gate from draft state, tasks, approvals, and merge checks', async () => {
    const state = await getMergeRestrictions(ORG_OWNER, 'acme', 'repo', 12);

    expect(state).toMatchObject({
      canMerge: false,
      approvalsRequired: 2,
      pipelineMustSucceed: true,
      conflicts: false,
    });
    const codes = state.blockedReasons.map(reason => reason.code);
    expect(codes).toContain('required_approvals');
    expect(codes).toContain('pending_pipeline');
    // One approved reviewer against a requirement of two: one approval left.
    expect(state.blockedReasons).toContainEqual({
      code: 'required_approvals',
      message: '1 more approval required.',
    });
  });

  it('reads mergeable when the PR is open, reviewed, and its checks pass', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12')) {
        return jsonResponse({ ...prDetail, task_count: 0 });
      }
      if (pathname.endsWith('/statuses')) {
        return jsonResponse({
          pagelen: 10,
          values: [{ state: 'SUCCESSFUL', key: 'pipeline.build', name: 'Build', url: null }],
          next: null,
        });
      }
      if (pathname.endsWith('/branch-restrictions')) {
        return jsonResponse({
          pagelen: 10,
          values: [
            { kind: 'require_approvals_to_merge', value: 1 },
            { kind: 'require_passing_builds_to_merge', value: null },
          ],
          next: null,
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const state = await getMergeRestrictions(ORG_OWNER, 'acme', 'repo', 12);

    expect(state.canMerge).toBe(true);
    expect(state.blockedReasons).toEqual([]);
  });

  it('blocks a draft pull request with the provider wording', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12')) {
        return jsonResponse({ ...prDetail, draft: true, task_count: 0 });
      }
      return jsonResponse({ pagelen: 10, values: [], next: null });
    });

    const state = await getMergeRestrictions(ORG_OWNER, 'acme', 'repo', 12);

    expect(state.blockedReasons).toContainEqual({
      code: 'draft',
      message: 'The pull request is still a draft.',
    });
  });

  it('reports a conflicted pull request from the file-conflicts endpoint', async () => {
    const conflictSpecs: string[] = [];
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12')) {
        return jsonResponse({ ...prDetail, task_count: 0 });
      }
      // The provider's conflict verdict: one page over the PR's
      // source..destination commit range.
      const conflictsMatch = pathname.match(/\/file-conflicts\/([0-9a-f]+\.\.[0-9a-f]+)$/);
      if (conflictsMatch) {
        conflictSpecs.push(decodeURIComponent(conflictsMatch[1]));
        return jsonResponse({
          pagelen: 100,
          values: [
            {
              type: 'conflict',
              path: 'src/retry.ts',
              scenario: 'content',
              message: 'File modified in both source and destination',
            },
          ],
          next: null,
        });
      }
      if (pathname.endsWith('/statuses')) {
        return jsonResponse({
          pagelen: 10,
          values: [{ state: 'SUCCESSFUL', key: 'pipeline.build', name: 'Build', url: null }],
          next: null,
        });
      }
      return jsonResponse({ pagelen: 10, values: [], next: null });
    });

    const state = await getMergeRestrictions(ORG_OWNER, 'acme', 'repo', 12);

    // The range spec is the PR's own source and destination commits.
    expect(conflictSpecs).toEqual(['abc123def4567890..bd4567890abcdef12']);
    expect(state.conflicts).toBe(true);
    expect(state.blockedReasons).toContainEqual({
      code: 'conflicts',
      message: 'The pull request has conflicts that must be resolved.',
    });
    expect(state.canMerge).toBe(false);
  });

  it('reports a conflicted pull request from the provider merge_state', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12')) {
        return jsonResponse({ ...prDetail, merge_state: 'UNCLEAN', task_count: 0 });
      }
      if (pathname.endsWith('/statuses')) {
        return jsonResponse({
          pagelen: 10,
          values: [{ state: 'SUCCESSFUL', key: 'pipeline.build', name: 'Build', url: null }],
          next: null,
        });
      }
      return jsonResponse({ pagelen: 10, values: [], next: null });
    });

    const state = await getMergeRestrictions(ORG_OWNER, 'acme', 'repo', 12);

    expect(state.conflicts).toBe(true);
    expect(state.blockedReasons).toContainEqual({
      code: 'conflicts',
      message: 'The pull request has conflicts that must be resolved.',
    });
    expect(state.canMerge).toBe(false);
  });

  it('reports no conflict when the file-conflicts endpoint answers an empty page', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12')) {
        return jsonResponse({ ...prDetail, task_count: 0 });
      }
      if (pathname.includes('/file-conflicts/')) {
        return jsonResponse({ pagelen: 100, values: [], next: null });
      }
      if (pathname.endsWith('/statuses')) {
        return jsonResponse({
          pagelen: 10,
          values: [{ state: 'SUCCESSFUL', key: 'pipeline.build', name: 'Build', url: null }],
          next: null,
        });
      }
      return jsonResponse({ pagelen: 10, values: [], next: null });
    });

    const state = await getMergeRestrictions(ORG_OWNER, 'acme', 'repo', 12);

    expect(state.conflicts).toBe(false);
  });

  it('keeps merging possible when the file-conflicts endpoint is unreadable', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12')) {
        return jsonResponse({ ...prDetail, task_count: 0 });
      }
      if (pathname.includes('/file-conflicts/')) {
        return new Response(null, { status: 403 });
      }
      if (pathname.endsWith('/statuses')) {
        return jsonResponse({
          pagelen: 10,
          values: [{ state: 'SUCCESSFUL', key: 'pipeline.build', name: 'Build', url: null }],
          next: null,
        });
      }
      if (pathname.endsWith('/branch-restrictions')) {
        return jsonResponse({
          pagelen: 10,
          values: [{ kind: 'require_approvals_to_merge', value: 1 }],
          next: null,
        });
      }
      return jsonResponse({ pagelen: 10, values: [], next: null });
    });

    const state = await getMergeRestrictions(ORG_OWNER, 'acme', 'repo', 12);

    expect(state.conflicts).toBe(false);
    // The unreadable conflict surface must not turn into a bogus block.
    expect(state.canMerge).toBe(true);
  });

  it('blocks merge on unresolved tasks even when the restriction list is unreadable', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      if (new URL(full).pathname.endsWith('/branch-restrictions')) {
        return new Response(null, { status: 403 });
      }
      return jsonResponse({ ...prDetail, task_count: 2 });
    });

    const state = await getMergeRestrictions(ORG_OWNER, 'acme', 'repo', 12);

    expect(state.blockedReasons).toContainEqual({
      code: 'other',
      message: 'Resolve all tasks before merging.',
    });
    expect(state.canMerge).toBe(false);
  });

  it('treats unreadable branch restrictions as no visible merge gate', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      if (new URL(full).pathname.endsWith('/branch-restrictions')) {
        return new Response(null, { status: 403 });
      }
      return jsonResponse({ ...prDetail, task_count: 0 });
    });

    const state = await getMergeRestrictions(ORG_OWNER, 'acme', 'repo', 12);

    expect(state.approvalsRequired).toBe(0);
    expect(state.pipelineMustSucceed).toBe(false);
  });

  it('fetches the PR detail and branch restrictions concurrently', async () => {
    let detailStarted = false;
    let restrictionsStarted = false;
    let releaseDetail!: () => void;
    let releaseRestrictions!: () => void;
    const detailGate = new Promise<void>(resolve => {
      releaseDetail = resolve;
    });
    const restrictionsGate = new Promise<void>(resolve => {
      releaseRestrictions = resolve;
    });
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12')) {
        detailStarted = true;
        await detailGate;
        return jsonResponse({ ...prDetail, task_count: 0 });
      }
      if (pathname.endsWith('/branch-restrictions')) {
        restrictionsStarted = true;
        await restrictionsGate;
        return jsonResponse({ pagelen: 10, values: [], next: null });
      }
      return jsonResponse({ pagelen: 10, values: [], next: null });
    });

    const pending = getMergeRestrictions(ORG_OWNER, 'acme', 'repo', 12);
    await waitUntil(() => detailStarted && restrictionsStarted);
    releaseDetail();
    releaseRestrictions();
    const state = await pending;

    expect(state.canMerge).toBe(true);
  });

  it('overlaps the file-conflicts and conditional build-status checks', async () => {
    let conflictsStarted = false;
    let statusesStarted = false;
    let releaseConflicts!: () => void;
    let releaseStatuses!: () => void;
    const conflictsGate = new Promise<void>(resolve => {
      releaseConflicts = resolve;
    });
    const statusesGate = new Promise<void>(resolve => {
      releaseStatuses = resolve;
    });
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12')) {
        return jsonResponse({ ...prDetail, task_count: 0 });
      }
      if (pathname.endsWith('/branch-restrictions')) {
        return jsonResponse(branchRestrictionsFixture);
      }
      if (pathname.includes('/file-conflicts/')) {
        conflictsStarted = true;
        await conflictsGate;
        return jsonResponse({ pagelen: 100, values: [], next: null });
      }
      if (pathname.endsWith('/statuses')) {
        statusesStarted = true;
        await statusesGate;
        return jsonResponse(buildStatusesFixture);
      }
      return jsonResponse({ pagelen: 10, values: [], next: null });
    });

    const pending = getMergeRestrictions(ORG_OWNER, 'acme', 'repo', 12);
    await waitUntil(() => conflictsStarted && statusesStarted);
    releaseConflicts();
    releaseStatuses();
    const state = await pending;

    expect(state.pipelineMustSucceed).toBe(true);
    expect(state.blockedReasons.map(reason => reason.code)).toContain('pending_pipeline');
  });

  it('short-circuits file-conflicts when merge_state already reports a conflict', async () => {
    let conflictRequests = 0;
    let statusRequests = 0;
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      const pathname = new URL(full).pathname;
      if (pathname.endsWith('/pullrequests/12')) {
        return jsonResponse({ ...prDetail, merge_state: 'UNCLEAN', task_count: 0 });
      }
      if (pathname.endsWith('/branch-restrictions')) {
        return jsonResponse({
          pagelen: 10,
          values: [{ kind: 'require_passing_builds_to_merge', value: null }],
          next: null,
        });
      }
      if (pathname.includes('/file-conflicts/')) {
        conflictRequests += 1;
        return jsonResponse({ pagelen: 100, values: [], next: null });
      }
      if (pathname.endsWith('/statuses')) {
        statusRequests += 1;
        return jsonResponse({
          pagelen: 10,
          values: [{ state: 'SUCCESSFUL', key: 'pipeline.build', name: 'Build', url: null }],
          next: null,
        });
      }
      return jsonResponse({ pagelen: 10, values: [], next: null });
    });

    const state = await getMergeRestrictions(ORG_OWNER, 'acme', 'repo', 12);

    expect(state.conflicts).toBe(true);
    expect(conflictRequests).toBe(0);
    expect(statusRequests).toBe(1);
  });
});

describe('getReviewStatus', () => {
  it('returns participants with approval state and REVIEWER role', async () => {
    const status = await getReviewStatus(ORG_OWNER, 'acme', 'repo', 12);

    expect(status.participants).toEqual([
      {
        login: 'bob',
        avatarUrl: null,
        approved: true,
        reviewer: true,
      },
      {
        login: 'alice',
        avatarUrl: null,
        approved: false,
        reviewer: false,
      },
    ]);
  });

  it('carries the avatar link when the provider supplies one', async () => {
    fetchMock.mockImplementation(async (url: string | URL) => {
      const full = url.toString();
      if (full.includes('token-service.example.com')) {
        return jsonResponse({ status: 'available', token: 'at-mock-token', workspace: WORKSPACE });
      }
      if (new URL(full).pathname.endsWith('/pullrequests/12')) {
        return jsonResponse({
          ...prDetail,
          participants: [
            {
              user: {
                uuid: '{reviewer-uuid}',
                nickname: 'bob',
                display_name: 'Bob',
                links: { avatar: { href: 'https://bitbucket.org/account/bob/avatar/32' } },
              },
              role: 'REVIEWER',
              approved: true,
              state: 'approved',
            },
          ],
        });
      }
      return jsonResponse({ pagelen: 50, values: [], next: null });
    });

    const status = await getReviewStatus(ORG_OWNER, 'acme', 'repo', 12);

    expect(status.participants[0].avatarUrl).toBe('https://bitbucket.org/account/bob/avatar/32');
  });
});
