import type { BundleBinding } from '@kilocode/secrets-client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyKiloBearerAgainstCurrentPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { createRuntimeAuthorization } from '@kilocode/worker-utils/runtime-authorization';
import { TokenMintingService } from './token-minting-service.js';

const {
  findCreatorAuthorizationForToken,
  findUserForToken,
  organizationExists,
  ensureBotUserForOrg,
} = vi.hoisted(() => ({
  findCreatorAuthorizationForToken: vi.fn(),
  findUserForToken: vi.fn(),
  organizationExists: vi.fn(),
  ensureBotUserForOrg: vi.fn(),
}));

vi.mock('../db/queries.js', () => ({
  getWorkerDb: vi.fn(() => ({})),
  findCreatorAuthorizationForToken,
  findUserForToken,
  organizationExists,
  ensureBotUserForOrg,
}));
vi.mock('cloudflare:workers', () => ({ waitUntil: vi.fn() }));

const secret = 'test-secret-at-least-thirty-two-characters';

function decodeJwt(token: string): Record<string, unknown> {
  const payload = token.split('.')[1];
  if (!payload) throw new Error('JWT payload missing');
  return JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as Record<string, unknown>;
}

/** Production signs with the STS bundle value; its Secrets Store binding stays bound but unread. */
function service() {
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => ({
    status: 'ok',
    workload: 'cloudflare-webhook-agent-ingest',
    environment: 'production',
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: '2026-11-27T00:00:00.000Z',
    secrets: { NEXTAUTH_SECRET: { value: secret, version: 1 } },
    missing: [],
  }));
  return new TokenMintingService({
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    HYPERDRIVE: { connectionString: 'postgres://test' },
    NEXTAUTH_SECRET: {
      get: async () => {
        throw new Error('production never reads the Secrets Store');
      },
    },
    ENVIRONMENT: 'production',
    STS: { getBundle },
  });
}

describe('webhook token minting', () => {
  beforeEach(() => {
    findCreatorAuthorizationForToken.mockReset();
    findUserForToken.mockReset();
    organizationExists.mockReset();
    ensureBotUserForOrg.mockReset();
    findCreatorAuthorizationForToken.mockResolvedValue({
      organizationId: 'org-1',
      user: {
        id: 'user-1',
        api_token_pepper: 'current-pepper',
        blocked_at: null,
        blocked_reason: null,
      },
      isDirectMember: true,
    });
    findUserForToken.mockResolvedValue({
      id: 'user-1',
      api_token_pepper: 'current-pepper',
      blocked_at: null,
      blocked_reason: null,
    });
    organizationExists.mockResolvedValue(true);
    ensureBotUserForOrg.mockResolvedValue({
      id: 'webhook-bot-org-1',
      api_token_pepper: 'bot-pepper',
      blocked_at: null,
      blocked_reason: null,
    });
  });

  it('uses a current-user modern cloud-agent control assertion', async () => {
    const result = await service().mintToken({ userId: 'user-1', triggerId: 'trigger-1' });
    const claims = decodeJwt(result.token);

    expect(claims).toMatchObject({
      aud: 'cloud-agent-next',
      tokenPurpose: 'internal-service',
      credentialExchange: false,
      apiTokenPepper: 'current-pepper',
      runtimeAdmission: {
        source: 'automation',
        authorizationUserId: 'user-1',
        authorizationPepper: 'current-pepper',
      },
    });
    expect(claims).not.toHaveProperty('organizationId');
  });

  it('includes the triggering organization in modern bot control assertions', async () => {
    const organizationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const result = await service().mintToken({ orgId: organizationId, triggerId: 'trigger-1' });
    const claims = decodeJwt(result.token);

    expect(claims).toMatchObject({
      kiloUserId: 'webhook-bot-org-1',
      organizationId,
    });
    expect(claims).not.toMatchObject({
      organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
  });

  it('mints creator assertions with org billing and no bot', async () => {
    const organizationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    findCreatorAuthorizationForToken.mockResolvedValue({
      organizationId,
      user: {
        id: 'oauth/creator',
        api_token_pepper: 'creator-pepper',
        blocked_at: null,
        blocked_reason: null,
      },
      isDirectMember: true,
    });
    const result = await service().mintToken({
      orgId: organizationId,
      executionUserId: 'oauth/creator',
      triggerId: 'trigger-1',
    });

    expect(result).toMatchObject({ userId: 'oauth/creator', isBot: false });
    expect(decodeJwt(result.token)).toMatchObject({
      kiloUserId: 'oauth/creator',
      organizationId,
      apiTokenPepper: 'creator-pepper',
      aud: 'cloud-agent-next',
      runtimeAdmission: {
        source: 'automation',
        authorizationUserId: 'oauth/creator',
        authorizationPepper: 'creator-pepper',
      },
    });
    expect(decodeJwt(result.token)).not.toHaveProperty('botId');
    expect(findCreatorAuthorizationForToken).toHaveBeenCalledWith(
      expect.anything(),
      organizationId,
      'oauth/creator'
    );
    expect(ensureBotUserForOrg).not.toHaveBeenCalled();
  });

  it('revalidates direct membership before every creator token mint without bot fallback', async () => {
    const mintingService = service();
    const input = {
      orgId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      executionUserId: 'user-1',
      triggerId: 'trigger-1',
    };
    await mintingService.mintToken(input);
    findCreatorAuthorizationForToken.mockResolvedValue({
      organizationId: input.orgId,
      user: {
        id: 'user-1',
        api_token_pepper: 'current-pepper',
        blocked_at: null,
        blocked_reason: null,
      },
      isDirectMember: false,
    });

    await expect(mintingService.mintToken(input)).rejects.toThrow(
      'no longer a direct organization member'
    );
    expect(findCreatorAuthorizationForToken).toHaveBeenCalledTimes(2);
    expect(findUserForToken).not.toHaveBeenCalled();
    expect(organizationExists).not.toHaveBeenCalled();
    expect(ensureBotUserForOrg).not.toHaveBeenCalled();
  });

  it.each([
    { blocked_at: '2026-10-21T00:00:00Z', blocked_reason: null },
    { blocked_at: null, blocked_reason: 'account deleted' },
  ])('rejects blocked or soft-deleted creators', async disabled => {
    findCreatorAuthorizationForToken.mockResolvedValue({
      organizationId: 'org-1',
      user: { id: 'user-1', api_token_pepper: 'pepper', ...disabled },
      isDirectMember: true,
    });
    await expect(
      service().mintToken({ orgId: 'org-1', executionUserId: 'user-1', triggerId: 'trigger-1' })
    ).rejects.toThrow('blocked or deleted');
    expect(ensureBotUserForOrg).not.toHaveBeenCalled();
  });

  it('rejects a missing creator or inactive organization without bot fallback', async () => {
    const input = { orgId: 'org-1', executionUserId: 'user-1', triggerId: 'trigger-1' };
    findCreatorAuthorizationForToken.mockResolvedValue({
      organizationId: 'org-1',
      user: null,
      isDirectMember: false,
    });
    await expect(service().mintToken(input)).rejects.toThrow('user not found');
    findCreatorAuthorizationForToken.mockResolvedValue(null);
    await expect(service().mintToken(input)).rejects.toThrow('organization not found or deleted');
    expect(ensureBotUserForOrg).not.toHaveBeenCalled();
  });

  it('rejects creator identity on a personal trigger', async () => {
    await expect(
      service().mintToken({ userId: 'user-1', executionUserId: 'user-1', triggerId: 'trigger-1' })
    ).rejects.toThrow('requires an organization trigger');
    expect(findCreatorAuthorizationForToken).not.toHaveBeenCalled();
    expect(findUserForToken).not.toHaveBeenCalled();
    expect(ensureBotUserForOrg).not.toHaveBeenCalled();
  });

  it.each([
    { blocked_at: new Date(), blocked_reason: null },
    { blocked_at: null, blocked_reason: 'disabled' },
  ])('rejects disabled personal users', async disabled => {
    findUserForToken.mockResolvedValue({
      id: 'user-1',
      api_token_pepper: 'current-pepper',
      ...disabled,
    });

    await expect(service().mintToken({ userId: 'user-1', triggerId: 'trigger-1' })).rejects.toThrow(
      'User is blocked'
    );
  });

  it.each([
    { blocked_at: new Date(), blocked_reason: null },
    { blocked_at: null, blocked_reason: 'disabled' },
  ])('rejects disabled organization bot users', async disabled => {
    ensureBotUserForOrg.mockResolvedValue({
      id: 'webhook-bot-org-1',
      api_token_pepper: 'bot-pepper',
      ...disabled,
    });

    await expect(service().mintToken({ orgId: 'org-1', triggerId: 'trigger-1' })).rejects.toThrow(
      'Webhook bot user is blocked'
    );
  });
});

describe('null-pepper personal webhook compatibility', () => {
  it('preserves null pepper in webhook and runtime tokens', async () => {
    findUserForToken.mockResolvedValue({
      id: 'oauth/personal',
      api_token_pepper: null,
      blocked_at: null,
      blocked_reason: null,
    });
    const { token } = await service().mintToken({
      userId: 'oauth/personal',
      triggerId: 'trigger-1',
    });
    await expect(
      verifyKiloBearerAgainstCurrentPepper({
        token,
        nextAuthSecret: secret,
        connectionString: 'unused',
        resourceAudience: { audience: 'cloud-agent-next', mode: 'allow-legacy' },
        getUserPepper: async () => ({ pepper: null, blocked: false }),
      })
    ).resolves.toEqual({ userId: 'oauth/personal' });
    expect(decodeJwt(token).apiTokenPepper).toBeNull();
    const runtime = await createRuntimeAuthorization({
      token,
      secret,
      connectionString: 'unused',
      resourceKind: 'cloud-agent-next',
      resourceId: 'session-1',
      environment: 'production',
      audienceMode: 'per-destination',
      adapters: {
        getPrincipal: async () => ({
          id: 'oauth/personal',
          apiTokenPepper: null,
          blockedAt: null,
          blockedReason: null,
          isBot: false,
        }),
      },
    });
    for (const audience of ['kilo-api', 'kilo-gateway', 'session-ingest'] as const) {
      expect(decodeJwt(runtime.tokens[audience])).toMatchObject({
        apiTokenPepper: null,
        aud: audience,
        tokenPurpose: 'delegated-workload',
      });
    }
  });
});
