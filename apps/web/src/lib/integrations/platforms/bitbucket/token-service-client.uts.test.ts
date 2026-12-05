import type * as ServerConfig from '@kilocode/web-shared/lib/config.server';

const mockIssuer = jest.fn<'legacy' | 'enroll' | 'uts', []>();
const mockLiveGrant = jest.fn();
const mockMint = jest.fn();
const mockAuth = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<typeof ServerConfig>('@kilocode/web-shared/lib/config.server'),
  GIT_TOKEN_SERVICE_API_URL: 'https://git-token-service.example.test',
}));
jest.mock('./code-review-grant', () => ({
  bitbucketCodeReviewIssuer: () => mockIssuer(),
  liveBitbucketCodeReviewGrant: (...args: unknown[]) => mockLiveGrant(...args),
}));
jest.mock('../git-forge-grants', () => ({
  mintGitForgeToken: (...args: unknown[]) => mockMint(...args),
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

const operations = [
  {
    path: '/internal/bitbucket/code-review/pull-request',
    scope: 'git-token-service:bitbucket.code-review.pull-request',
    call: () =>
      fetchBitbucketPullRequestFromTokenService({
        botUserId: bot,
        organizationId,
        workspace,
        repository: {
          repositoryUuid: '55555555-5555-4555-8555-555555555555',
          repositoryFullName: 'acme/repo',
        },
        pullRequestId: 7,
      }),
  },
  {
    path: '/internal/bitbucket/code-review/pull-request-summary',
    // The summary read is the same purpose-bound pull-request read, so it
    // reuses the existing grant scope instead of asking for a new consent.
    scope: 'git-token-service:bitbucket.code-review.pull-request',
    call: () =>
      fetchBitbucketCodeReviewSummaryFromTokenService({
        botUserId: bot,
        organizationId,
        workspace,
        repository: {
          repositoryUuid: '55555555-5555-4555-8555-555555555555',
          repositoryFullName: 'acme/repo',
        },
        pullRequestId: 7,
      }),
  },
  {
    path: '/internal/bitbucket/code-review/webhooks/ensure',
    scope: 'git-token-service:bitbucket.code-review.webhooks.ensure',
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
  mockLiveGrant.mockResolvedValue({ grantId });
  mockMint.mockImplementation(async () => ({ kind: 'ok', token: `uts-token-${++tokens}` }));
  fetchSpy = jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json({ success: true }));
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

it.each(['legacy', 'enroll'] as const)(
  'keeps the legacy actor and token, and reads no grant, under the %s issuer',
  async issuer => {
    mockIssuer.mockReturnValue(issuer);
    for (const operation of operations) {
      await operation.call();
    }
    expect(mockLiveGrant).not.toHaveBeenCalled();
    expect(mockMint).not.toHaveBeenCalled();
    expect(
      mockAuth.mock.calls.map(([path, actor, org, , bearer]) => [path, actor, org, bearer])
    ).toEqual(operations.map(operation => [operation.path, bot, organizationId, undefined]));
  }
);

it('mints each operation its own scope from the grant, once per call, as the Code Reviewer bot', async () => {
  mockIssuer.mockReturnValue('uts');
  for (const operation of operations) {
    await operation.call();
    await operation.call();
  }
  expect(mockLiveGrant).toHaveBeenCalledWith(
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
  'refuses $path without a live grant before any mint or request',
  async operation => {
    mockIssuer.mockReturnValue('uts');
    mockLiveGrant.mockResolvedValue(null);
    await expect(operation.call()).resolves.toEqual({
      success: false,
      reason: 'authorization_required',
    });
    expect(mockMint).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  }
);

it.each([
  ['refused', 'authorization_required'],
  ['unavailable', 'temporarily_unavailable'],
] as const)('answers a %s mint with %s and sends nothing', async (kind, reason) => {
  mockIssuer.mockReturnValue('uts');
  mockMint.mockResolvedValue({ kind });
  for (const operation of operations) {
    await expect(operation.call()).resolves.toEqual({ success: false, reason });
  }
  expect(mockAuth).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it.each([401, 403])(
  'treats a %i from the service as final under uts and as unavailable under legacy',
  async status => {
    fetchSpy.mockImplementation(async () => Response.json({ error: 'grant_inactive' }, { status }));
    mockIssuer.mockReturnValue('uts');
    for (const operation of operations) {
      await expect(operation.call()).resolves.toEqual({
        success: false,
        reason: 'authorization_required',
      });
    }
    mockIssuer.mockReturnValue('legacy');
    for (const operation of operations) {
      await expect(operation.call()).resolves.toEqual({
        success: false,
        reason: 'temporarily_unavailable',
      });
    }
    expect(fetchSpy).toHaveBeenCalledTimes(operations.length * 2);
  }
);

it('answers temporarily_unavailable when the grant read fails, with no mint', async () => {
  mockIssuer.mockReturnValue('uts');
  mockLiveGrant.mockRejectedValue(new Error('database unavailable'));
  for (const operation of operations) {
    await expect(operation.call()).resolves.toEqual({
      success: false,
      reason: 'temporarily_unavailable',
    });
  }
  expect(mockMint).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});
