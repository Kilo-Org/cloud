import { describe, it, expect, vi, afterEach } from 'vitest';
import { SignJWT, decodeProtectedHeader } from 'jose';
import { ORGANIZATION_ROLES } from '@kilocode/app-shared/organizations';
import {
  kiloTokenPayload,
  KILO_TOKEN_MAX_LIFETIME_SECONDS,
  KILO_TOKEN_VERSION,
  signKiloToken,
  verifyKiloToken,
  type SignKiloTokenExtra,
} from './kilo-token.js';
import { RuntimeAdmissionSchema } from './runtime-authorization-contract';

const SECRET = 'test-secret-at-least-32-characters-long';

function encode(secret: string) {
  return new TextEncoder().encode(secret);
}

async function sign(payload: Record<string, unknown>, secret = SECRET, expiresIn = '1h') {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(encode(secret));
}

afterEach(() => {
  vi.useRealTimers();
});

describe('signKiloToken', () => {
  it('round-trips through verifyKiloToken with known extra claims', async () => {
    const { token } = await signKiloToken({
      userId: 'user-123',
      pepper: 'pepper-123',
      secret: SECRET,
      expiresInSeconds: 60,
      env: 'development',
      extra: {
        botId: 'bot-1',
        internalApiUse: true,
      },
    });

    const payload = await verifyKiloToken(token, SECRET);

    expect(payload).toMatchObject({
      kiloUserId: 'user-123',
      apiTokenPepper: 'pepper-123',
      version: KILO_TOKEN_VERSION,
      env: 'development',
      botId: 'bot-1',
      internalApiUse: true,
    });
  });

  it('rejects runtime extras outside the closed schema', async () => {
    await expect(
      signKiloToken({
        userId: 'user-123',
        pepper: null,
        secret: SECRET,
        expiresInSeconds: 60,
        extra: { unknownClaim: true } as unknown as SignKiloTokenExtra,
      })
    ).rejects.toThrow();
  });

  it('refuses a cloudAgentAuthority claim through the shared signer', async () => {
    const authority = {
      version: 1 as const,
      ownerId: 'user-123',
      parentSessionId: 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      organizationId: null,
      authorizationId: '11111111-1111-4111-8111-111111111111',
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    };

    await expect(
      signKiloToken({
        userId: 'user-123',
        pepper: 'pepper-123',
        secret: SECRET,
        expiresInSeconds: 60,
        extra: { cloudAgentAuthority: authority } as unknown as SignKiloTokenExtra,
      })
    ).rejects.toThrow();
  });

  it('refuses relay grant SSO sibling claims through the shared signer', async () => {
    await expect(
      signKiloToken({
        userId: 'user-123',
        pepper: 'pepper-123',
        secret: SECRET,
        expiresInSeconds: 60,
        extra: { relayGrantSsoAuthenticated: true } as unknown as SignKiloTokenExtra,
      })
    ).rejects.toThrow();
    await expect(
      signKiloToken({
        userId: 'user-123',
        pepper: 'pepper-123',
        secret: SECRET,
        expiresInSeconds: 60,
        extra: { relayGrantSsoOrganizationId: 'org_workos_match' } as unknown as SignKiloTokenExtra,
      })
    ).rejects.toThrow();
  });

  it('round-trips relay grant SSO sibling claims outside the strict relay claim', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await sign({
      version: KILO_TOKEN_VERSION,
      kiloUserId: 'user-123',
      relayGrant: {
        sid: '00000000-0000-4000-8000-000000000001',
        issuedAt: now - 1,
        expiresAt: now + 60,
      },
      relayGrantSsoAuthenticated: true,
      relayGrantSsoOrganizationId: 'org_workos_match',
    });
    const payload = await verifyKiloToken(token, SECRET);
    expect(payload).toMatchObject({
      relayGrant: {
        sid: '00000000-0000-4000-8000-000000000001',
        issuedAt: now - 1,
        expiresAt: now + 60,
      },
      relayGrantSsoAuthenticated: true,
      relayGrantSsoOrganizationId: 'org_workos_match',
    });
  });

  it('refuses an ssoOrganizationId claim through the shared signer', async () => {
    await expect(
      signKiloToken({
        userId: 'user-123',
        pepper: 'pepper-123',
        secret: SECRET,
        expiresInSeconds: 60,
        extra: { ssoOrganizationId: 'org_workos_123' } as unknown as SignKiloTokenExtra,
      })
    ).rejects.toThrow();
  });

  it('returns an ISO expiresAt derived from expiresInSeconds', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-10T12:00:00.000Z'));

    const { expiresAt } = await signKiloToken({
      userId: 'user-123',
      pepper: null,
      secret: SECRET,
      expiresInSeconds: 90,
    });

    expect(expiresAt).toBe('2026-03-10T12:01:30.000Z');
  });

  it('signs a lifetime of exactly 30 days', async () => {
    const { token } = await signKiloToken({
      userId: 'user-123',
      pepper: null,
      secret: SECRET,
      expiresInSeconds: KILO_TOKEN_MAX_LIFETIME_SECONDS,
    });
    const payload = await verifyKiloToken(token, SECRET);

    expect(KILO_TOKEN_MAX_LIFETIME_SECONDS).toBe(30 * 24 * 60 * 60);
    expect(payload.exp! - payload.iat!).toBe(KILO_TOKEN_MAX_LIFETIME_SECONDS);
  });

  it.each([KILO_TOKEN_MAX_LIFETIME_SECONDS + 1, 157_680_000, Number.POSITIVE_INFINITY, Number.NaN])(
    'refuses a lifetime above the 30-day cap: %s',
    async expiresInSeconds => {
      await expect(
        signKiloToken({ userId: 'user-123', pepper: null, secret: SECRET, expiresInSeconds })
      ).rejects.toThrow('Kilo token lifetime exceeds the 30-day limit');
    }
  );

  it('includes env when provided and omits it when absent', async () => {
    const withEnv = await signKiloToken({
      userId: 'user-with-env',
      pepper: null,
      secret: SECRET,
      expiresInSeconds: 60,
      env: 'production',
    });
    const withoutEnv = await signKiloToken({
      userId: 'user-no-env',
      pepper: null,
      secret: SECRET,
      expiresInSeconds: 60,
    });

    const payloadWithEnv = await verifyKiloToken(withEnv.token, SECRET);
    const payloadWithoutEnv = await verifyKiloToken(withoutEnv.token, SECRET);

    expect(payloadWithEnv.env).toBe('production');
    expect(payloadWithoutEnv.env).toBeUndefined();
  });

  it('omits the apiTokenPepper claim entirely when pepper is not provided', async () => {
    const { token } = await signKiloToken({
      userId: 'user-internal',
      secret: SECRET,
      expiresInSeconds: 60,
    });

    const payload = await verifyKiloToken(token, SECRET);

    expect('apiTokenPepper' in payload).toBe(false);
  });

  it('sets typ: JWT on the protected header', async () => {
    const { token } = await signKiloToken({
      userId: 'user-header',
      pepper: 'pepper-header',
      secret: SECRET,
      expiresInSeconds: 60,
    });

    const header = decodeProtectedHeader(token);

    expect(header).toEqual({ alg: 'HS256', typ: 'JWT' });
  });

  it('produces payloads accepted by the closed schema', async () => {
    const { token } = await signKiloToken({
      userId: 'user-schema',
      pepper: 'pepper-schema',
      secret: SECRET,
      expiresInSeconds: 60,
      extra: {
        organizationId: 'org-1',
        organizationRole: 'owner',
        tokenSource: 'cloud-agent',
      },
    });

    const payload = await verifyKiloToken(token, SECRET);

    expect(kiloTokenPayload.parse(payload)).toEqual(payload);
  });

  it('accepts admin organization roles and runtime claims', async () => {
    const { token } = await signKiloToken({
      userId: 'user-runtime',
      pepper: 'pepper-runtime',
      secret: SECRET,
      expiresInSeconds: 60,
      extra: {
        organizationRole: 'admin',
        runtimeAdmission: {
          source: 'user',
          authorizationUserId: 'user-runtime',
          authorizationPepper: 'pepper-runtime',
        },
      },
    });

    await expect(verifyKiloToken(token, SECRET)).resolves.toMatchObject({
      organizationRole: 'admin',
      runtimeAdmission: { source: 'user' },
    });
  });

  it('requires the exact name of the Factory grant binding in a runtime admission', () => {
    const admission = {
      source: 'automation',
      authorizationUserId: 'user-runtime',
      authorizationPepper: null,
    };
    const grantId = '11111111-1111-4111-8111-111111111111';

    expect(RuntimeAdmissionSchema.parse({ ...admission, factoryGrantId: grantId })).toEqual({
      ...admission,
      factoryGrantId: grantId,
    });
    expect(
      RuntimeAdmissionSchema.safeParse({ ...admission, factoryGrantID: grantId }).success
    ).toBe(false);
  });

  it('keeps the runtime authorization claim closed on both sides', async () => {
    const claim = {
      id: '11111111-1111-4111-8111-111111111111',
      resourceKind: 'cloud-agent-next' as const,
      resourceId: 'workspace_22222222-2222-4222-8222-222222222222',
    };

    const { token } = await signKiloToken({
      userId: 'user-runtime-claim',
      pepper: null,
      secret: SECRET,
      expiresInSeconds: 60,
      extra: { runtimeAuthorization: claim },
    });
    await expect(verifyKiloToken(token, SECRET)).resolves.toMatchObject({
      runtimeAuthorization: claim,
    });

    await expect(
      signKiloToken({
        userId: 'user-runtime-claim',
        pepper: null,
        secret: SECRET,
        expiresInSeconds: 60,
        extra: {
          runtimeAuthorization: { ...claim, extraKey: true },
        } as unknown as SignKiloTokenExtra,
      })
    ).rejects.toThrow();

    const widened = await sign({
      version: 3,
      kiloUserId: 'user-runtime-claim',
      runtimeAuthorization: { ...claim, extraKey: true },
    });
    await expect(verifyKiloToken(widened, SECRET)).rejects.toThrow();
  });

  it.each(ORGANIZATION_ROLES)('round-trips the %s organization role', async role => {
    const { token } = await signKiloToken({
      userId: 'user-roles',
      pepper: 'pepper-roles',
      secret: SECRET,
      expiresInSeconds: 60,
      extra: {
        organizationId: 'org-roles',
        organizationRole: role,
        orgMemberships: [{ orgId: 'org-roles', role }],
      },
    });

    const payload = await verifyKiloToken(token, SECRET);

    expect(payload.organizationRole).toBe(role);
    expect(payload.orgMemberships?.[0]?.role).toBe(role);
  });
});

describe('verifyKiloToken', () => {
  it('accepts a valid version-3 token', async () => {
    const token = await sign({ version: 3, kiloUserId: 'user-123' });
    const payload = await verifyKiloToken(token, SECRET);
    expect(payload.kiloUserId).toBe('user-123');
    expect(payload.version).toBe(KILO_TOKEN_VERSION);
  });

  it('passthrough preserves extra claims', async () => {
    const token = await sign({
      version: 3,
      kiloUserId: 'user-456',
      apiTokenPepper: 'pepper-abc',
      organizationId: 'org-1',
    });
    const payload = await verifyKiloToken(token, SECRET);
    expect(payload.kiloUserId).toBe('user-456');
    // Extra claims survive the parse
    expect((payload as Record<string, unknown>).apiTokenPepper).toBe('pepper-abc');
    expect((payload as Record<string, unknown>).organizationId).toBe('org-1');
  });

  it('rejects wrong version', async () => {
    const token = await sign({ version: 2, kiloUserId: 'user-123' });
    await expect(verifyKiloToken(token, SECRET)).rejects.toThrow();
  });

  it('rejects token missing kiloUserId', async () => {
    const token = await sign({ version: 3 });
    await expect(verifyKiloToken(token, SECRET)).rejects.toThrow();
  });

  it('rejects empty kiloUserId', async () => {
    const token = await sign({ version: 3, kiloUserId: '' });
    await expect(verifyKiloToken(token, SECRET)).rejects.toThrow();
  });

  it('requires the expected audience when one is specified', async () => {
    const token = await new SignJWT({ version: 3, kiloUserId: 'user-123' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('1h')
      .setAudience('git-token-service:bitbucket-repositories')
      .sign(encode(SECRET));

    await expect(
      verifyKiloToken(token, SECRET, {
        audience: 'git-token-service:bitbucket-repositories',
      })
    ).resolves.toMatchObject({ kiloUserId: 'user-123' });
    await expect(verifyKiloToken(token, SECRET, { audience: 'another-service' })).rejects.toThrow();
    await expect(verifyKiloToken(token, SECRET)).rejects.toThrow();
  });

  it('retains jose audience-array handling for the strict reader', async () => {
    const token = await new SignJWT({
      version: 3,
      kiloUserId: 'user-123',
      aud: ['git-token-service:bitbucket-repositories', 'another-service'],
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(encode(SECRET));

    await expect(
      verifyKiloToken(token, SECRET, { audience: 'git-token-service:bitbucket-repositories' })
    ).resolves.toMatchObject({ kiloUserId: 'user-123' });
    await expect(verifyKiloToken(token, SECRET, { audience: 'other-service' })).rejects.toThrow();
    await expect(verifyKiloToken(token, SECRET)).rejects.toThrow('Unexpected token audience');
  });

  it('rejects wrong secret', async () => {
    const token = await sign({ version: 3, kiloUserId: 'user-123' });
    await expect(
      verifyKiloToken(token, 'wrong-secret-that-is-at-least-32-chars')
    ).rejects.toThrow();
  });

  it('rejects expired token', async () => {
    const token = await sign({ version: 3, kiloUserId: 'user-123' }, SECRET, '0s');
    await expect(verifyKiloToken(token, SECRET)).rejects.toThrow();
  });

  it('rejects a non-JWT string', async () => {
    await expect(verifyKiloToken('not.a.token', SECRET)).rejects.toThrow();
  });
});
