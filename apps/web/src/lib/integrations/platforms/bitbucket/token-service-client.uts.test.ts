import type * as ServerConfig from '@kilocode/web-shared/lib/config.server';

const mockResolveGrant = jest.fn();
const mockMint = jest.fn();
const mockAuth = jest.fn();
const mockFallbackEnabled = { value: true };
const mockLogFallback = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<typeof ServerConfig>('@kilocode/web-shared/lib/config.server'),
  GIT_TOKEN_SERVICE_API_URL: 'https://git-token-service.example.test',
}));
jest.mock('./code-review-grant', () => ({
  resolveBitbucketCodeReviewGrant: (...args: unknown[]) => mockResolveGrant(...args),
}));
jest.mock('../git-forge-grants', () => ({
  mintGitForgeToken: (...args: unknown[]) => mockMint(...args),
  isUnenrolledGitForgeFallbackEnabled: () => mockFallbackEnabled.value,
  logUnenrolledGitForgeFallback: (...args: unknown[]) => mockLogFallback(...args),
}));
jest.mock('../git-token-service-auth', () => ({
  gitTokenServiceAuth: (...args: unknown[]) => mockAuth(...args),
}));

import {
  deleteBitbucketWorkspaceWebhooksFromTokenService,
  ensureBitbucketWorkspaceWebhookFromTokenService,
  fetchBitbucketCodeReviewSummaryFromTokenService,
  fetchBitbucketPullRequestFromTokenService,
} from './token-service-client';

const organizationId = '11111111-1111-4111-8111-111111111111';
const workspace = {
  integrationId: '22222222-2222-4222-8222-222222222222',
  workspaceUuid: '33333333-3333-4333-8333-333333333333',
  workspaceSlug: 'acme',
};
const bot = 'bot-code-review-fixture';
const grantId = '44444444-4444-4444-8444-444444444444';
const callbackUrl = `https://app.example.test/api/webhooks/bitbucket/${workspace.integrationId}`;
const repository = {
  repositoryUuid: '55555555-5555-4555-8555-555555555555',
  repositoryFullName: 'acme/repo',
};
const pullRequest = {
  id: 7,
  state: 'OPEN' as const,
  draft: false,
  updatedOn: '2026-01-02T03:04:05.000Z',
  title: 'Fixture pull request',
  author: {
    uuid: '66666666-6666-4666-8666-666666666666',
    displayName: 'Fixture Author',
  },
  source: { ...repository, branch: 'feature/fixture', sha: 'a'.repeat(40) },
  destination: { ...repository, branch: 'main', sha: 'b'.repeat(40) },
  url: 'https://bitbucket.org/acme/repo/pull-requests/7',
};

const operations = [
  {
    path: '/internal/bitbucket/code-review/pull-request',
    scope: 'git-token-service:bitbucket.code-review.pull-request',
    response: () => Response.json({ success: true, pullRequest }),
    expected: { success: true, pullRequest },
    call: () =>
      fetchBitbucketPullRequestFromTokenService({
        botUserId: bot,
        organizationId,
        workspace,
        repository,
        pullRequestId: 7,
      }),
  },
  {
    path: '/internal/bitbucket/code-review/pull-request-summary',
    // The summary read is the same purpose-bound pull-request read, so it
    // reuses the existing grant scope instead of asking for a new consent.
    scope: 'git-token-service:bitbucket.code-review.pull-request',
    response: () => Response.json({ success: true, summary: null }),
    expected: { success: true, summary: null },
    call: () =>
      fetchBitbucketCodeReviewSummaryFromTokenService({
        botUserId: bot,
        organizationId,
        workspace,
        repository,
        pullRequestId: 7,
      }),
  },
  {
    path: '/internal/bitbucket/code-review/webhooks/ensure',
    scope: 'git-token-service:bitbucket.code-review.webhooks.ensure',
    response: () =>
      Response.json({
        success: true,
        webhook: {
          uuid: '77777777-7777-4777-8777-777777777777',
          callbackUrl,
          active: true,
          events: ['pullrequest:created'],
          secretSet: true,
        },
      }),
    expected: {
      success: true,
      webhook: {
        uuid: '77777777-7777-4777-8777-777777777777',
        callbackUrl,
        active: true,
        events: ['pullrequest:created'],
        secretSet: true,
      },
    },
    call: () =>
      ensureBitbucketWorkspaceWebhookFromTokenService({
        managerUserId: bot,
        organizationId,
        workspace,
        callbackUrl,
        secret: 'fixture-webhook-value-for-local-tests-only',
      }),
  },
  {
    path: '/internal/bitbucket/code-review/webhooks/delete',
    scope: 'git-token-service:bitbucket.code-review.webhooks.delete',
    response: () => Response.json({ success: true }),
    expected: { success: true },
    call: () =>
      deleteBitbucketWorkspaceWebhooksFromTokenService({
        managerUserId: bot,
        organizationId,
        workspace,
        callbackUrl,
      }),
  },
] as const;

let fetchSpy: jest.SpyInstance;
let tokens = 0;

beforeEach(() => {
  tokens = 0;
  mockAuth.mockResolvedValue({ headers: { 'x-fixture': 'auth' }, redirect: 'error' });
  mockResolveGrant.mockReset();
  mockResolveGrant.mockResolvedValue({ kind: 'bound', grantId });
  mockFallbackEnabled.value = true;
  mockLogFallback.mockReset();
  mockMint.mockImplementation(async () => ({ kind: 'ok', token: `uts-token-${++tokens}` }));
  fetchSpy = jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json({ success: true }));
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

it('mints each operation its own scope from the grant, once per call, as the Code Reviewer bot', async () => {
  for (const operation of operations) {
    await operation.call();
    await operation.call();
  }
  expect(mockResolveGrant).toHaveBeenCalledWith(
    expect.objectContaining({ organizationId, workspace })
  );
  expect(mockMint.mock.calls.map(([input]) => input)).toEqual(
    operations.flatMap(operation =>
      Array.from({ length: 2 }, () => ({
        grantId,
        scope: operation.scope,
        userId: bot,
        destination: 'https://git-token-service.example.test',
        org: organizationId,
      }))
    )
  );
  // Every request carries the token minted for it, never an earlier one.
  expect(mockAuth.mock.calls.map(([path, actor, , , bearer]) => [path, actor, bearer])).toEqual(
    operations.flatMap((operation, index) => [
      [operation.path, bot, `uts-token-${index * 2 + 1}`],
      [operation.path, bot, `uts-token-${index * 2 + 2}`],
    ])
  );
});

it.each(operations)(
  'refuses $path with a revoked grant before any mint or request',
  async operation => {
    mockResolveGrant.mockResolvedValue({ kind: 'revoked' });
    await expect(operation.call()).resolves.toEqual({
      success: false,
      reason: 'authorization_required',
    });
    expect(mockMint).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  }
);

it.each(operations)(
  'sends $path with the STS and Ed25519 assertion for an unenrolled connection',
  async operation => {
    mockResolveGrant.mockResolvedValue({ kind: 'unenrolled' });
    fetchSpy.mockImplementation(async () => operation.response());

    await expect(operation.call()).resolves.toEqual(operation.expected);

    expect(mockMint).not.toHaveBeenCalled();
    expect(mockLogFallback).toHaveBeenCalledWith({
      platform: 'bitbucket_code_review',
      resourceId: workspace.integrationId,
    });
    expect(mockAuth).toHaveBeenCalledWith(
      operation.path,
      bot,
      organizationId,
      expect.any(String),
      undefined,
      { unenrolledFallback: true }
    );
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      `https://git-token-service.example.test/internal/unenrolled/${operation.path.slice(
        '/internal/'.length
      )}`
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  }
);

it.each(operations)(
  'maps an older worker’s 404 on the $path fallback route to temporary unavailability',
  async operation => {
    mockResolveGrant.mockResolvedValue({ kind: 'unenrolled' });
    fetchSpy.mockImplementation(async () => new Response(null, { status: 404 }));

    await expect(operation.call()).resolves.toEqual({
      success: false,
      reason: 'temporarily_unavailable',
    });
  }
);

it.each(operations)(
  'refuses $path for an unenrolled connection when the fallback switch is off',
  async operation => {
    mockResolveGrant.mockResolvedValue({ kind: 'unenrolled' });
    mockFallbackEnabled.value = false;

    await expect(operation.call()).resolves.toEqual({
      success: false,
      reason: 'authorization_required',
    });
    expect(mockMint).not.toHaveBeenCalled();
    expect(mockAuth).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockLogFallback).not.toHaveBeenCalled();
  }
);

it.each([
  ['refused', 'authorization_required'],
  ['unavailable', 'temporarily_unavailable'],
] as const)('answers a %s mint with %s and sends nothing', async (kind, reason) => {
  mockMint.mockResolvedValue({ kind });
  for (const operation of operations) {
    await expect(operation.call()).resolves.toEqual({ success: false, reason });
  }
  expect(mockAuth).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it.each([401, 403])(
  'treats a %i from the service as a final authorization requirement',
  async status => {
    fetchSpy.mockImplementation(async () => Response.json({ error: 'grant_inactive' }, { status }));
    for (const operation of operations) {
      await expect(operation.call()).resolves.toEqual({
        success: false,
        reason: 'authorization_required',
      });
    }
    expect(fetchSpy).toHaveBeenCalledTimes(operations.length);
  }
);

it('answers temporarily_unavailable when the grant read fails, with no mint', async () => {
  mockResolveGrant.mockRejectedValue(new Error('database unavailable'));
  for (const operation of operations) {
    await expect(operation.call()).resolves.toEqual({
      success: false,
      reason: 'temporarily_unavailable',
    });
  }
  expect(mockMint).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});
