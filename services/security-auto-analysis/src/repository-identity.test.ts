import { STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ, type MintRequest } from '@kilocode/sts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const egressForOrganizationMock = vi.hoisted(() => vi.fn());
vi.mock('./github-egress', () => ({
  gitHubEgressFetchForOrganization: egressForOrganizationMock,
}));

import {
  INTERNAL_AUTH_UNAVAILABLE_REASON,
  isPermanentGitHubTokenFailure,
  MISSING_INTEGRATION_ID_REASON,
  resolveFindingRepository,
  RetryableGitHubRepositoryError,
} from './repository-identity';

const ORGANIZATION = '11111111-1111-4111-8111-11111111111a';
const REPOSITORY_ID = '4242';
const DB = {} as never;

function env(): CloudflareEnv {
  return {
    GIT_TOKEN_SERVICE: {
      getTokenForRepositoryId: vi.fn(async () => ({
        success: true,
        token: 'installation-token',
      })),
    },
  } as unknown as CloudflareEnv;
}

function repositoryResponse(): Response {
  return Response.json({ id: Number(REPOSITORY_ID), full_name: 'o/r' });
}

function forbiddenResponse(body: string): Response {
  return new Response(body, { status: 403 });
}

function lookup() {
  return resolveFindingRepository({
    env: env(),
    db: DB,
    providerRepositoryId: REPOSITORY_ID,
    userId: 'user-1',
    expectedIntegrationId: 'integration-1',
  });
}

let globalFetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  egressForOrganizationMock.mockReset();
  globalFetch = vi.fn(async () => repositoryResponse());
  vi.stubGlobal('fetch', globalFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resolveFindingRepository egress routing', () => {
  it('keeps a user-owned finding on the direct path', async () => {
    egressForOrganizationMock.mockReturnValue(null);

    await expect(
      resolveFindingRepository({
        env: env(),
        db: DB,
        providerRepositoryId: REPOSITORY_ID,
        userId: 'user-1',
        expectedIntegrationId: 'integration-1',
      })
    ).resolves.toEqual({
      status: 'ok',
      fullName: 'o/r',
      token: 'installation-token',
      githubFetch: null,
    });

    expect(egressForOrganizationMock).toHaveBeenCalledWith(expect.anything(), DB, undefined);
    expect(globalFetch).toHaveBeenCalledWith(
      `https://api.github.com/repositories/${REPOSITORY_ID}`,
      expect.anything()
    );
  });

  it('sends an enrolled organization through the egress fetch', async () => {
    const egressFetch = vi.fn(async () => repositoryResponse());
    egressForOrganizationMock.mockReturnValue(egressFetch);

    await expect(
      resolveFindingRepository({
        env: env(),
        db: DB,
        providerRepositoryId: REPOSITORY_ID,
        userId: 'user-1',
        orgId: ORGANIZATION,
        expectedIntegrationId: 'integration-1',
      })
    ).resolves.toEqual({
      status: 'ok',
      fullName: 'o/r',
      token: 'installation-token',
      githubFetch: egressFetch,
    });

    expect(egressForOrganizationMock).toHaveBeenCalledWith(expect.anything(), DB, ORGANIZATION);
    expect(egressFetch).toHaveBeenCalledWith(
      `https://api.github.com/repositories/${REPOSITORY_ID}`,
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer installation-token' }),
      })
    );
    expect(globalFetch).not.toHaveBeenCalled();
  });
});

describe('resolveFindingRepository token failures', () => {
  it.each([
    'no_installation_found',
    'revoked',
    'no_user_authorization',
    'insufficient_user_access',
    'credential_unreadable',
    'refresh_failed',
  ] as const)('preserves the token service failure reason %s', async reason => {
    const environment = {
      GIT_TOKEN_SERVICE: {
        getTokenForRepositoryId: vi.fn(async () => ({ success: false, reason })),
      },
    } as unknown as CloudflareEnv;

    await expect(
      resolveFindingRepository({
        env: environment,
        db: DB,
        providerRepositoryId: REPOSITORY_ID,
        userId: 'user-1',
        expectedIntegrationId: 'integration-1',
      })
    ).resolves.toEqual({ status: 'token_unavailable', reason });
  });

  it('reports a missing platform integration id as token unavailable', async () => {
    const getTokenForRepositoryId = vi.fn();
    const environment = {
      GIT_TOKEN_SERVICE: { getTokenForRepositoryId },
    } as unknown as CloudflareEnv;

    await expect(
      resolveFindingRepository({
        env: environment,
        db: DB,
        providerRepositoryId: REPOSITORY_ID,
        userId: 'user-1',
        expectedIntegrationId: null,
      })
    ).resolves.toEqual({
      status: 'token_unavailable',
      reason: MISSING_INTEGRATION_ID_REASON,
    });
    expect(getTokenForRepositoryId).not.toHaveBeenCalled();
  });

  it('maps unauthenticated RPC admission refusal to transient internal_auth_unavailable when STS minting fails', async () => {
    const getTokenForRepositoryId = vi.fn(async () => ({
      success: false,
      reason: 'no_installation_found',
    }));
    const environment = {
      STS: {
        mintTokens: vi.fn(async () => ({ ok: false, error: 'unavailable' })),
      },
      STS_BROKER_CALLER_HMAC_KEY: 'a'.repeat(64),
      GIT_TOKEN_SERVICE: { getTokenForRepositoryId },
    } as unknown as CloudflareEnv;

    await expect(
      resolveFindingRepository({
        env: environment,
        db: DB,
        providerRepositoryId: REPOSITORY_ID,
        userId: 'user-1',
        expectedIntegrationId: 'integration-1',
      })
    ).resolves.toEqual({
      status: 'token_unavailable',
      reason: INTERNAL_AUTH_UNAVAILABLE_REASON,
    });
    expect(isPermanentGitHubTokenFailure(INTERNAL_AUTH_UNAVAILABLE_REASON)).toBe(false);
  });

  it('keeps no_installation_found permanent after a successful STS mint', async () => {
    const mintTokens = vi.fn(async (request: MintRequest) => ({
      status: 'ok' as const,
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued' as const,
        audience,
        scope,
        token: 'minted-git-token-read',
        jti: 'jti-minted-git-token-read',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    }));
    const sts = { mintTokens };
    const getTokenForRepositoryId = vi.fn(async () => ({
      success: false,
      reason: 'no_installation_found',
    }));
    const environment = {
      STS: sts,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GIT_TOKEN_SERVICE: { getTokenForRepositoryId },
    } as unknown as CloudflareEnv;

    await expect(
      resolveFindingRepository({
        env: environment,
        db: DB,
        providerRepositoryId: REPOSITORY_ID,
        userId: 'user-1',
        expectedIntegrationId: 'integration-1',
      })
    ).resolves.toEqual({
      status: 'token_unavailable',
      reason: 'no_installation_found',
    });
    expect(isPermanentGitHubTokenFailure('no_installation_found')).toBe(true);
    expect(mintTokens).toHaveBeenCalledTimes(1);
    expect(mintTokens).toHaveBeenCalledWith(
      { tokens: [STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ] },
      expect.any(String)
    );
    expect(getTokenForRepositoryId).toHaveBeenCalledTimes(1);
    expect(getTokenForRepositoryId).toHaveBeenCalledWith(
      {
        repositoryId: Number(REPOSITORY_ID),
        userId: 'user-1',
        orgId: undefined,
        expectedIntegrationId: 'integration-1',
      },
      'minted-git-token-read'
    );
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it.each(['no_installation_found'])('classifies %s as owner-wide permanent', reason => {
    expect(isPermanentGitHubTokenFailure(reason)).toBe(true);
  });

  it.each([
    'integration_mismatch',
    'refresh_failed',
    'database_not_configured',
    'repository_not_installed',
    'invalid_repo_format',
    'invalid_org_id',
    MISSING_INTEGRATION_ID_REASON,
    INTERNAL_AUTH_UNAVAILABLE_REASON,
  ])('keeps %s transient/row-scoped', reason => {
    expect(isPermanentGitHubTokenFailure(reason)).toBe(false);
  });
});

describe('resolveFindingRepository 403 rate-limit classification', () => {
  it('treats a primary rate-limit body as retryable without rate-limit headers', async () => {
    globalFetch.mockResolvedValue(
      forbiddenResponse('{"message":"API rate limit exceeded for installation ID 12345."}')
    );

    await expect(lookup()).rejects.toBeInstanceOf(RetryableGitHubRepositoryError);
  });

  it('treats a secondary rate-limit and abuse-detection body as retryable', async () => {
    globalFetch.mockResolvedValue(
      forbiddenResponse(
        '{"message":"You have exceeded a secondary rate limit. Please wait a few minutes before you try again."}'
      )
    );
    await expect(lookup()).rejects.toBeInstanceOf(RetryableGitHubRepositoryError);

    globalFetch.mockResolvedValue(
      forbiddenResponse('{"message":"You have triggered an abuse detection mechanism."}')
    );
    await expect(lookup()).rejects.toBeInstanceOf(RetryableGitHubRepositoryError);
  });

  it('treats a permission-denial body as a missing repository', async () => {
    globalFetch.mockResolvedValue(
      forbiddenResponse('{"message":"Resource not accessible by integration"}')
    );

    await expect(lookup()).resolves.toEqual({ status: 'missing' });
  });
});
