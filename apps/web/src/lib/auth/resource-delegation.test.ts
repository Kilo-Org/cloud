import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { afterEach, describe, expect, test } from '@jest/globals';
import {
  device_sessions,
  kilocode_users,
  organization_memberships,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import type * as OrganizationSsoPolicy from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { eq, inArray } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import {
  buildModernKiloTokenPayload,
  verifyKiloTokenForPolicy,
} from '@kilocode/worker-utils/kilo-token-policy';
import type * as KiloTokenPolicy from '@kilocode/worker-utils/kilo-token-policy';
import { NextRequest, NextResponse } from 'next/server';
import { POST as personalResourcePost } from '@/app/api/auth/resource-token/route';
import { POST as organizationResourcePost } from '@/app/api/organizations/[id]/user-tokens/route';
import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';

const mockBearerFamily = jest.fn((_token: string) => 'legacy');
const mockVerifyUts = jest.fn();
const mockResolveSsoPolicy = jest.fn();
const mockNextHeaders = jest.fn<Promise<Headers>, []>();
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => {
  const actual = jest.requireActual(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  );
  return {
    ...actual,
    resolveEffectiveOrganizationSsoPolicy: (...args: unknown[]) => mockResolveSsoPolicy(...args),
  };
});
jest.mock('@kilocode/web-shared/lib/user/kilo-api-bearer-family', () => ({
  kiloApiBearerFamily: (token: string) => mockBearerFamily(token),
}));
jest.mock('@kilocode/web-shared/lib/user/kilo-api-uts-transport', () => ({
  kiloApiUserVerifier: () => ({ status: 'ready', verifier: {} }),
  verifyKiloApiUtsBearer: (...args: unknown[]) => mockVerifyUts(...args),
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_URL: 'https://example.test',
}));
jest.mock('@kilocode/worker-utils/kilo-token-policy', () => {
  const actual = jest.requireActual<typeof KiloTokenPolicy>(
    '@kilocode/worker-utils/kilo-token-policy'
  );
  return {
    ...actual,
    verifyKiloTokenForPolicy: jest.fn(actual.verifyKiloTokenForPolicy),
  };
});
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
  getUserFromAuth: jest.fn(),
}));
jest.mock('@/lib/organizations/organization-auth', () => ({ getAuthorizedOrgContext: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  mintFromRequestSession: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-audit-logs', () => ({
  createAuditLog: jest.fn(),
}));
jest.mock('@/lib/auth/kilo-token-signing', () => {
  const actual = jest.requireActual('@/lib/auth/kilo-token-signing');
  return {
    ...actual,
    generateApiToken: jest.fn((...args: Parameters<typeof actual.generateApiToken>) =>
      actual.generateApiToken(...args)
    ),
  };
});
jest.mock('../../../../../services/ai-attribution/src/util/logger', () => ({ logger: {} }));
jest.mock('next/headers', () => ({ headers: () => mockNextHeaders() }));

import {
  createControlTokenForRequest,
  getResourceDelegationAuthority,
} from './resource-delegation';
import * as kiloTokenSigning from '@/lib/auth/kilo-token-signing';
import { mintFromRequestSession } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { fixtureBrowserMintClaims } from '@kilocode/web-shared/tests/helpers/uts-kilo-web.helper';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  getUserFromAuth,
  getUserFromSessionForCredentialIssuance,
} from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

const secret = 'resource-delegation-test-secret';
const originalEnv = process.env;
const cleanups: string[] = [];
const cleanupOrgs: string[] = [];

test.each(['owner', 'member', 'admin', 'billing_manager'] as const)(
  'organization UTS attribution issuance for role %s',
  async role => {
    process.env.VERCEL_ENV = 'development';
    delete process.env.VERCEL;
    delete process.env.VERCEL_TARGET_ENV;
    const current = await user();
    const organization = await organizationFor(current.id);
    await db
      .insert(organization_memberships)
      .values({ organization_id: organization.id, kilo_user_id: current.id, role });
    jest.mocked(getUserFromAuth).mockResolvedValue({ user: current, authFailedResponse: null });
    jest
      .mocked(getUserFromSessionForCredentialIssuance)
      .mockResolvedValue({ user: current, authFailedResponse: null });
    jest.mocked(getAuthorizedOrgContext).mockResolvedValue({
      success: true,
      data: {
        user: { ...current, role },
        organization,
        access: { kind: 'member', role },
        webSessionId: 'session-1',
        browserSessionFamily: 'uts',
        membershipSso: { status: 'not_required' },
      },
    });
    jest.mocked(mintFromRequestSession).mockResolvedValue({
      kind: 'issued',
      token: 'uts-token',
      expiresAt: 'expiry',
      claims: fixtureBrowserMintClaims(),
    });
    const legacyRequest = () =>
      new NextRequest('https://example.test/api/auth/resource-token', {
        method: 'POST',
        headers: { origin: 'https://example.test' },
        body: JSON.stringify({ resource: 'attribution' }),
      });
    const scopedRequest = () =>
      new NextRequest('https://example.test/api/auth/resource-token', {
        method: 'POST',
        headers: { origin: 'https://example.test' },
        body: JSON.stringify({ scope: 'ai-attribution:identity.read' }),
      });
    const personal = await personalResourcePost(legacyRequest());
    expect(personal.status).toBe(400);
    expect(await personal.json()).toMatchObject({ error: 'scope_required' });
    const legacyOrg = await organizationResourcePost(legacyRequest(), {
      params: Promise.resolve({ id: organization.id }),
    });
    expect(legacyOrg.status).toBe(400);
    expect(await legacyOrg.json()).toMatchObject({ error: 'scope_required' });
    const response = await organizationResourcePost(scopedRequest(), {
      params: Promise.resolve({ id: organization.id }),
    });
    if (role === 'admin' || role === 'billing_manager') {
      expect(response.status).toBe(403);
      expect(await response.json()).not.toHaveProperty('token');
      expect(mintFromRequestSession).not.toHaveBeenCalled();
      return;
    }
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      token: 'uts-token',
      expiresAt: 'expiry',
      organizationId: organization.id,
      scope: 'ai-attribution:identity.read',
    });
    expect(mintFromRequestSession).toHaveBeenCalledWith(
      expect.objectContaining({
        webSessionId: 'session-1',
        target: expect.objectContaining({
          scope: 'ai-attribution:identity.read',
          org: organization.id,
        }),
      })
    );
    jest.mocked(mintFromRequestSession).mockResolvedValue({
      kind: 'refused',
      reason: 'unavailable',
      error: 'resource_token_unavailable',
    });
    expect(
      (
        await organizationResourcePost(scopedRequest(), {
          params: Promise.resolve({ id: organization.id }),
        })
      ).status
    ).toBe(503);
  }
);

test('rejects the retired html-deploy resource on both issuance routes', async () => {
  const current = await user();
  const organization = await organizationFor(current.id);
  jest.mocked(getAuthorizedOrgContext).mockResolvedValue({
    success: true,
    data: {
      user: { ...current, role: 'owner' },
      organization,
      access: { kind: 'member', role: 'owner' },
    },
  });
  const request = () =>
    new NextRequest('https://example.test/api/auth/resource-token', {
      method: 'POST',
      headers: { origin: 'https://example.test' },
      body: JSON.stringify({ resource: 'html-deploy' }),
    });
  const [personal, organizationResponse] = [
    await personalResourcePost(request()),
    await organizationResourcePost(request(), {
      params: Promise.resolve({ id: organization.id }),
    }),
  ];
  expect(personal.status).toBe(400);
  expect(await personal.json()).toMatchObject({ error: 'scope_required' });
  expect(organizationResponse.status).toBe(400);
  expect(await organizationResponse.json()).toMatchObject({ error: 'scope_required' });
});

beforeEach(() => {
  process.env = { ...originalEnv, NEXTAUTH_SECRET: secret };
  mockBearerFamily.mockReturnValue('legacy');
  mockNextHeaders.mockResolvedValue(new Headers());
  const actualSsoPolicy = jest.requireActual<typeof OrganizationSsoPolicy>(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  );
  mockResolveSsoPolicy.mockImplementation((organizationId: string) =>
    actualSsoPolicy.resolveEffectiveOrganizationSsoPolicy(organizationId)
  );
});

afterEach(async () => {
  process.env = originalEnv;
  if (cleanupOrgs.length) {
    await db
      .delete(organization_sso_domains)
      .where(inArray(organization_sso_domains.organization_id, cleanupOrgs));
    cleanupOrgs.length = 0;
  }
  if (cleanups.length) {
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, cleanups));
    cleanups.length = 0;
  }
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

async function user() {
  const row = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
  cleanups.push(row.id);
  return row;
}

async function organizationFor(userId: string, options?: { externalOrgId?: string }) {
  const [organization] = await db
    .insert(organizations)
    .values({
      name: `Resource delegation ${crypto.randomUUID()}`,
      created_by_kilo_user_id: userId,
      require_seats: false,
      ...(options?.externalOrgId ? { external_org_id: options.externalOrgId } : {}),
    })
    .returning();
  cleanupOrgs.push(organization.id);
  return organization;
}

async function requireSsoForOrganization(organizationId: string) {
  const domain = `sso-${crypto.randomUUID().slice(0, 8)}.example.test`;
  await db.insert(organization_sso_domains).values({
    organization_id: organizationId,
    domain,
  });
  return domain;
}

function bearer(token: string) {
  return new Headers({ authorization: `Bearer ${token}` });
}

function modernToken(
  user: { id: string; api_token_pepper: string | null },
  options?: {
    purpose?: 'human-api' | 'device-access';
    exchange?: boolean;
    deviceSessionId?: string;
    audience?: string | string[];
    deviceAuthRequestCode?: string;
  }
) {
  const now = Math.floor(Date.now() / 1000);
  const extra =
    options?.deviceSessionId || options?.deviceAuthRequestCode
      ? {
          ...(options?.deviceSessionId ? { deviceSessionId: options.deviceSessionId } : {}),
          ...(options?.deviceAuthRequestCode
            ? { deviceAuthRequestCode: options.deviceAuthRequestCode }
            : {}),
        }
      : undefined;
  const base = {
    userId: user.id,
    pepper: user.api_token_pepper,
    env: process.env.NODE_ENV,
    audience: options?.audience ?? 'kilo-api',
    issuedAt: now,
    expiresAt: now + 1800,
    extra,
  };
  const payload =
    options?.purpose === 'device-access'
      ? buildModernKiloTokenPayload({
          ...base,
          tokenPurpose: 'device-access',
          credentialExchange: false,
        })
      : buildModernKiloTokenPayload({
          ...base,
          tokenPurpose: 'human-api',
          credentialExchange: options?.exchange ?? true,
        });
  return jwt.sign(payload, secret, { algorithm: 'HS256' });
}

describe('resource delegation authority', () => {
  test.each(['bearer', 'session'] as const)(
    'accepts direct billing_manager membership without issuing a role claim from a %s',
    async source => {
      const current = await user();
      const organization = await organizationFor(current.id);
      await db.insert(organization_memberships).values({
        organization_id: organization.id,
        kilo_user_id: current.id,
        role: 'billing_manager',
      });
      const headers = source === 'bearer' ? bearer(modernToken(current)) : new Headers();
      if (source === 'session') {
        jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValue({
          user: current,
          authFailedResponse: null,
        });
      }

      const result = await createControlTokenForRequest(current, 'cloud-agent-next', {
        headers,
        organizationId: organization.id,
      });
      const claims = jwt.decode(result.token) as jwt.JwtPayload;
      expect(claims).not.toHaveProperty('organizationRole');
      expect(claims.organizationId).toBe(organization.id);
    }
  );

  test.each(['removed', 'deleted'] as const)(
    'denies direct organization access when organization state is %s',
    async state => {
      const current = await user();
      const organization = await organizationFor(current.id);
      await db.insert(organization_memberships).values({
        organization_id: organization.id,
        kilo_user_id: current.id,
        role: 'billing_manager',
      });
      if (state === 'removed') {
        await db
          .delete(organization_memberships)
          .where(eq(organization_memberships.organization_id, organization.id));
      } else {
        await db
          .update(organizations)
          .set({ deleted_at: new Date().toISOString() })
          .where(eq(organizations.id, organization.id));
      }

      const headers = bearer(modernToken(current));

      await expect(
        createControlTokenForRequest(current, 'cloud-agent-next', {
          headers,
          organizationId: organization.id,
        })
      ).rejects.toThrow('Unauthorized resource delegation request');
    }
  );

  test('does not widen Cloud Agent control-token organization authorization to an inherited membership', async () => {
    const current = await user();
    const organization = await organizationFor(current.id);
    const parent = await organizationFor(current.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, organization.id));
    await db.insert(organization_memberships).values({
      organization_id: parent.id,
      kilo_user_id: current.id,
      role: 'owner',
    });

    await expect(
      createControlTokenForRequest(current, 'cloud-agent-next', {
        headers: bearer(
          await kiloTokenSigning.generateApiToken(current, undefined, {
            expiresIn: 30 * 24 * 60 * 60,
          })
        ),
        organizationId: organization.id,
      })
    ).rejects.toThrow('Unauthorized resource delegation request');
  });

  test('accepts an exchangeable modern human API credential and preserves its provenance', async () => {
    const current = await user();
    const authority = await getResourceDelegationAuthority(current, {
      headers: bearer(modernToken(current)),
    });

    expect(authority).toMatchObject({
      credentialKind: 'human-api',
      runtimeAdmission: { source: 'user', authorizationUserId: current.id },
    });
  });

  test('accepts an exchangeable modern human API credential with a singleton audience array and device authorization request code', async () => {
    const current = await user();
    const authority = await getResourceDelegationAuthority(current, {
      headers: bearer(
        modernToken(current, {
          audience: ['kilo-api'],
          deviceAuthRequestCode: 'ABC123',
        })
      ),
    });

    expect(authority).toMatchObject({ credentialKind: 'human-api' });
  });

  test('rejects an exchangeable modern human API credential carrying a device session', async () => {
    const current = await user();
    const claims = jwt.decode(modernToken(current));
    if (!claims || typeof claims === 'string') throw new Error('Expected JWT claims');
    const token = jwt.sign(
      { ...claims, deviceSessionId: '00000000-0000-4000-8000-000000000002' },
      secret,
      { algorithm: 'HS256' }
    );

    await expect(
      getResourceDelegationAuthority(current, { headers: bearer(token) })
    ).rejects.toMatchObject({ status: 403, delegationCode: 'FORBIDDEN' });
  });
  test('rejects a non-exchangeable modern human API credential with a singleton audience array and device authorization request code', async () => {
    const current = await user();

    await expect(
      getResourceDelegationAuthority(current, {
        headers: bearer(
          modernToken(current, {
            exchange: false,
            audience: ['kilo-api'],
            deviceAuthRequestCode: 'ABC123',
          })
        ),
      })
    ).rejects.toMatchObject({
      status: 403,
      delegationCode: 'FORBIDDEN',
      message: 'Delegated credentials cannot mint resource control tokens',
    });
  });

  test('rejects an exchangeable modern human API credential carrying a device session with a singleton audience array and device authorization request code', async () => {
    const current = await user();
    const claims = jwt.decode(
      modernToken(current, {
        audience: ['kilo-api'],
        deviceAuthRequestCode: 'ABC123',
      })
    );
    if (!claims || typeof claims === 'string') throw new Error('Expected JWT claims');
    const token = jwt.sign(
      { ...claims, deviceSessionId: '00000000-0000-4000-8000-000000000002' },
      secret,
      { algorithm: 'HS256' }
    );

    await expect(
      getResourceDelegationAuthority(current, { headers: bearer(token) })
    ).rejects.toMatchObject({
      status: 403,
      delegationCode: 'FORBIDDEN',
      message: 'Delegated credentials cannot mint resource control tokens',
    });
  });

  test('preserves verified legacy device sid for separately scoped widget issuance', async () => {
    const current = await user();
    const [session] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: current.id, user_agent: 'widget-delegation-test' })
      .returning({ id: device_sessions.id });
    const token = jwt.sign(
      {
        version: 3,
        kiloUserId: current.id,
        apiTokenPepper: current.api_token_pepper,
        env: process.env.NODE_ENV,
        deviceSessionId: session.id,
      },
      secret,
      { algorithm: 'HS256', expiresIn: 60 * 60 }
    );
    const authority = await getResourceDelegationAuthority(current, { headers: bearer(token) });
    expect(authority).toMatchObject({
      credentialKind: 'device-access',
      deviceSessionId: session.id,
    });
  });

  test('accepts a device credential with the fixed legacy lifetime', async () => {
    const current = await user();
    const [session] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: current.id, user_agent: 'legacy-lifetime-test' })
      .returning({ id: device_sessions.id });
    const token = jwt.sign(
      {
        version: 3,
        kiloUserId: current.id,
        apiTokenPepper: current.api_token_pepper,
        env: process.env.NODE_ENV,
        deviceSessionId: session.id,
      },
      secret,
      { algorithm: 'HS256', expiresIn: 5 * 365 * 24 * 60 * 60 }
    );

    const authority = await getResourceDelegationAuthority(current, { headers: bearer(token) });

    expect(authority).toMatchObject({
      credentialKind: 'device-access',
      deviceSessionId: session.id,
    });
  });

  test('accepts a device credential with the 30-day lifetime', async () => {
    const current = await user();
    const [session] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: current.id, user_agent: 'thirty-day-lifetime-test' })
      .returning({ id: device_sessions.id });
    const token = jwt.sign(
      {
        version: 3,
        kiloUserId: current.id,
        apiTokenPepper: current.api_token_pepper,
        env: process.env.NODE_ENV,
        deviceSessionId: session.id,
      },
      secret,
      { algorithm: 'HS256', expiresIn: 30 * 24 * 60 * 60 }
    );

    const authority = await getResourceDelegationAuthority(current, { headers: bearer(token) });

    expect(authority).toMatchObject({
      credentialKind: 'device-access',
      deviceSessionId: session.id,
    });
  });

  test.each([30 * 24 * 60 * 60, 157_680_000])(
    'accepts a legacy API credential with a %i second lifetime',
    async expiresIn => {
      const current = await user();
      const token = jwt.sign(
        {
          version: 3,
          kiloUserId: current.id,
          apiTokenPepper: current.api_token_pepper,
          env: process.env.NODE_ENV,
          deviceAuthRequestCode: 'ABC123',
        },
        secret,
        { algorithm: 'HS256', expiresIn }
      );

      const authority = await getResourceDelegationAuthority(current, { headers: bearer(token) });

      expect(authority).toMatchObject({ credentialKind: 'human-api' });
    }
  );

  test('rejects a device credential with an unapproved lifetime', async () => {
    const current = await user();
    const [session] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: current.id, user_agent: 'other-lifetime-test' })
      .returning({ id: device_sessions.id });
    const token = jwt.sign(
      {
        version: 3,
        kiloUserId: current.id,
        apiTokenPepper: current.api_token_pepper,
        env: process.env.NODE_ENV,
        deviceSessionId: session.id,
      },
      secret,
      { algorithm: 'HS256', expiresIn: 2 * 60 * 60 }
    );

    await expect(
      getResourceDelegationAuthority(current, { headers: bearer(token) })
    ).rejects.toThrow('Unsupported legacy credential context');
  });

  test('rejects a device credential after its session is revoked', async () => {
    const current = await user();
    const [session] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: current.id, user_agent: 'revoked-session-test' })
      .returning({ id: device_sessions.id });
    const token = jwt.sign(
      {
        version: 3,
        kiloUserId: current.id,
        apiTokenPepper: current.api_token_pepper,
        env: process.env.NODE_ENV,
        deviceSessionId: session.id,
      },
      secret,
      { algorithm: 'HS256', expiresIn: 5 * 365 * 24 * 60 * 60 }
    );
    await db
      .update(device_sessions)
      .set({ revoked_at: new Date().toISOString(), revoked_reason: 'logout' })
      .where(eq(device_sessions.id, session.id));

    await expect(
      getResourceDelegationAuthority(current, { headers: bearer(token) })
    ).rejects.toThrow('Unauthorized resource delegation request');
  });

  test('requires an active owned device session for a modern device credential', async () => {
    const current = await user();
    const [session] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: current.id, user_agent: 'resource-delegation-test' })
      .returning({ id: device_sessions.id });

    const authority = await getResourceDelegationAuthority(current, {
      headers: bearer(
        modernToken(current, {
          purpose: 'device-access',
          exchange: false,
          deviceSessionId: session.id,
        })
      ),
    });
    expect(authority.credentialKind).toBe('device-access');
  });

  test('accepts a modern device credential with a singleton audience array', async () => {
    const current = await user();
    const [session] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: current.id, user_agent: 'singleton-audience-test' })
      .returning({ id: device_sessions.id });

    const authority = await getResourceDelegationAuthority(current, {
      headers: bearer(
        modernToken(current, {
          purpose: 'device-access',
          exchange: false,
          audience: ['kilo-api'],
          deviceSessionId: session.id,
        })
      ),
    });
    expect(authority).toMatchObject({
      credentialKind: 'device-access',
      deviceSessionId: session.id,
    });
  });

  test('rejects restricted modern principals rather than projecting away their source claim', async () => {
    const current = await user();
    const claims = jwt.decode(modernToken(current));
    if (!claims || typeof claims === 'string') throw new Error('Expected JWT claims');
    const token = jwt.sign({ ...claims, tokenSource: 'cloud-agent' }, secret, {
      algorithm: 'HS256',
    });
    await expect(
      getResourceDelegationAuthority(current, { headers: bearer(token) })
    ).rejects.toThrow('Unauthorized resource delegation request');
  });

  test('does not fall back to ambient cookies for malformed supplied authorization', async () => {
    const current = await user();
    jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValue({
      user: current,
      authFailedResponse: null,
    });
    await expect(
      getResourceDelegationAuthority(current, {
        headers: new Headers({ authorization: 'Basic bad' }),
      })
    ).rejects.toThrow('Unauthorized resource delegation request');
  });

  test('refuses a modern human-api token that is not credential-exchange eligible', async () => {
    const current = await user();
    await expect(
      getResourceDelegationAuthority(current, {
        headers: bearer(modernToken(current, { exchange: false })),
      })
    ).rejects.toMatchObject({ status: 403, delegationCode: 'FORBIDDEN' });
  });

  test('verifies a non-scoped bearer once during control-token issuance and once for a direct authority lookup', async () => {
    const current = await user();
    const token = modernToken(current);
    jest.mocked(verifyKiloTokenForPolicy).mockClear();

    await createControlTokenForRequest(current, 'cloud-agent-next', { headers: bearer(token) });
    expect(jest.mocked(verifyKiloTokenForPolicy)).toHaveBeenCalledTimes(1);

    jest.mocked(verifyKiloTokenForPolicy).mockClear();
    await getResourceDelegationAuthority(current, { headers: bearer(token) });
    expect(jest.mocked(verifyKiloTokenForPolicy)).toHaveBeenCalledTimes(1);
  });

  test('mints a bounded single-audience control token from a verified authority', async () => {
    const current = await user();
    const result = await createControlTokenForRequest(current, 'cloud-agent-next', {
      headers: bearer(modernToken(current)),
      expiresIn: 7200,
    });
    const claims = jwt.verify(result.token, secret) as jwt.JwtPayload;
    expect(claims).toMatchObject({
      aud: 'cloud-agent-next',
      tokenPurpose: 'human-api',
      credentialExchange: false,
      runtimeAdmission: { source: 'user', authorizationUserId: current.id },
    });
    expect(claims.exp! - claims.iat!).toBeLessThanOrEqual(3600);
  });

  test('bounds control issuance to active modern device credentials', async () => {
    const current = await user();
    const [session] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: current.id, user_agent: 'resource-delegation-test' })
      .returning({ id: device_sessions.id });
    const headers = bearer(
      modernToken(current, {
        purpose: 'device-access',
        exchange: false,
        deviceSessionId: session.id,
      })
    );

    const result = await createControlTokenForRequest(current, 'cloud-agent-next', { headers });
    const claims = jwt.verify(result.token, secret) as jwt.JwtPayload;
    expect(claims).toMatchObject({
      aud: 'cloud-agent-next',
      tokenPurpose: 'device-access',
      credentialExchange: false,
      deviceSessionId: session.id,
      runtimeAdmission: { source: 'user', authorizationUserId: current.id },
    });
    expect(claims.exp! - claims.iat!).toBeLessThanOrEqual(1800);

    const rotatedPepper = crypto.randomUUID();
    await db
      .update(kilocode_users)
      .set({ api_token_pepper: rotatedPepper })
      .where(eq(kilocode_users.id, current.id));
    await expect(
      createControlTokenForRequest(current, 'cloud-agent-next', { headers })
    ).rejects.toThrow('Unauthorized resource delegation request');
    await db
      .update(kilocode_users)
      .set({ api_token_pepper: current.api_token_pepper })
      .where(eq(kilocode_users.id, current.id));

    await db
      .update(device_sessions)
      .set({ revoked_at: new Date().toISOString(), revoked_reason: 'test' })
      .where(eq(device_sessions.id, session.id));
    await expect(
      createControlTokenForRequest(current, 'cloud-agent-next', { headers })
    ).rejects.toThrow('Unauthorized resource delegation request');
  });
});

describe('UTS Cloud Agent control tokens', () => {
  function utsBearer(claims: Record<string, unknown>): string {
    return jwt.sign(claims, secret);
  }

  function verifiedCaller(
    subject: string,
    org: string | null,
    exp: number,
    claimOverrides?: { amr?: string[]; sso_org?: string }
  ) {
    return {
      ok: true as const,
      credential: 'access_token' as const,
      issuerKind: 'uts' as const,
      claims: { exp, ...claimOverrides },
      caller: {
        kind: 'user' as const,
        subject,
        clientId: 'kilo-extension',
        org,
        sessionId: crypto.randomUUID(),
        actor: null,
      },
    };
  }

  test('forwards the verified bearer unchanged and never mints a legacy API token', async () => {
    const current = await user();
    const organization = await organizationFor(current.id);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: current.id,
      role: 'member',
    });
    const callerExp = Math.floor(Date.now() / 1000) + 600;
    const token = utsBearer({
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      exp: callerExp,
      org: organization.id,
    });
    mockBearerFamily.mockReturnValue('uts');
    mockVerifyUts.mockResolvedValue(verifiedCaller(current.id, organization.id, callerExp));

    const forwarded = await createControlTokenForRequest(current, 'cloud-agent-next', {
      headers: bearer(token),
      organizationId: organization.id,
      tokenSource: 'cloud-agent',
    });

    expect(jest.mocked(kiloTokenSigning.generateApiToken)).not.toHaveBeenCalled();
    expect(forwarded.token).toBe(token);
    expect(forwarded.expiresAt).toBe(new Date(callerExp * 1000).toISOString());
    expect(mockVerifyUts).toHaveBeenCalledWith(
      expect.anything(),
      `Bearer ${token}`,
      { scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead, requiresSession: true },
      expect.any(Function),
      null
    );
  });

  test('a personal grant reaches a server-named organization only through a real membership', async () => {
    const current = await user();
    const organization = await organizationFor(current.id);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: current.id,
      role: 'member',
    });
    const callerExp = Math.floor(Date.now() / 1000) + 600;
    const token = utsBearer({ scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead, exp: callerExp });
    mockBearerFamily.mockReturnValue('uts');
    mockVerifyUts.mockResolvedValue(verifiedCaller(current.id, null, callerExp));

    const forwarded = await createControlTokenForRequest(current, 'cloud-agent-next', {
      headers: bearer(token),
      organizationId: organization.id,
    });

    expect(forwarded.token).toBe(token);
    expect(jest.mocked(kiloTokenSigning.generateApiToken)).not.toHaveBeenCalled();
  });

  test.each(['removed', 'deleted'] as const)(
    'denies an org-scoped UTS bearer when organization state is %s',
    async state => {
      const current = await user();
      const organization = await organizationFor(current.id);
      await db.insert(organization_memberships).values({
        organization_id: organization.id,
        kilo_user_id: current.id,
        role: 'member',
      });
      if (state === 'removed') {
        await db
          .delete(organization_memberships)
          .where(eq(organization_memberships.organization_id, organization.id));
      } else {
        await db
          .update(organizations)
          .set({ deleted_at: new Date().toISOString() })
          .where(eq(organizations.id, organization.id));
      }
      const callerExp = Math.floor(Date.now() / 1000) + 600;
      const token = utsBearer({
        scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
        exp: callerExp,
        org: organization.id,
      });
      mockBearerFamily.mockReturnValue('uts');
      mockVerifyUts.mockResolvedValue(verifiedCaller(current.id, organization.id, callerExp));

      await expect(
        createControlTokenForRequest(current, 'cloud-agent-next', {
          headers: bearer(token),
          organizationId: organization.id,
        })
      ).rejects.toMatchObject({ status: 401, delegationCode: 'UNAUTHORIZED' });
    }
  );

  test('refuses a signed organization that does not match the target', async () => {
    const current = await user();
    const callerExp = Math.floor(Date.now() / 1000) + 600;
    const token = utsBearer({ scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, exp: callerExp });
    mockBearerFamily.mockReturnValue('uts');
    mockVerifyUts.mockResolvedValue(verifiedCaller(current.id, crypto.randomUUID(), callerExp));

    await expect(
      createControlTokenForRequest(current, 'cloud-agent-next', {
        headers: bearer(token),
        organizationId: crypto.randomUUID(),
      })
    ).rejects.toMatchObject({ status: 403 });
  });

  test('forwards the same write bearer to every Cloud Agent call of one request', async () => {
    const current = await user();
    const callerExp = Math.floor(Date.now() / 1000) + 600;
    const token = utsBearer({ scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, exp: callerExp });
    mockBearerFamily.mockReturnValue('uts');
    mockVerifyUts.mockResolvedValue(verifiedCaller(current.id, null, callerExp));

    const first = await createControlTokenForRequest(current, 'cloud-agent-next', {
      headers: bearer(token),
    });
    // `sendMessage` reads the session before it writes, and both calls share the one grant.
    const second = await createControlTokenForRequest(current, 'cloud-agent-next', {
      headers: bearer(token),
    });

    expect(first.token).toBe(token);
    expect(second.token).toBe(token);
  });

  test('refuses a UTS bearer without a Cloud Agent session scope before verification', async () => {
    const current = await user();
    const token = utsBearer({
      scope: KILO_API_UTS_SCOPES.profileRead,
      exp: Math.floor(Date.now() / 1000) + 600,
    });
    mockBearerFamily.mockReturnValue('uts');

    await expect(
      createControlTokenForRequest(current, 'cloud-agent-next', { headers: bearer(token) })
    ).rejects.toMatchObject({ status: 401 });
    expect(mockVerifyUts).not.toHaveBeenCalled();
  });

  test('enforces live SSO policy for UTS personal and org-scoped bearers targeting an SSO-required org', async () => {
    const current = await user();
    const workosOrgId = `org_workos_${crypto.randomUUID().slice(0, 8)}`;
    const organization = await organizationFor(current.id, { externalOrgId: workosOrgId });
    await requireSsoForOrganization(organization.id);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: current.id,
      role: 'member',
    });
    const callerExp = Math.floor(Date.now() / 1000) + 600;
    const token = utsBearer({ scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead, exp: callerExp });
    mockBearerFamily.mockReturnValue('uts');

    // Personal UTS bearer with SSO amr and omitted sso_org (pre-cutover) succeeds, including uppercase org ID.
    mockVerifyUts.mockResolvedValueOnce(
      verifiedCaller(current.id, null, callerExp, { amr: ['sso'] })
    );
    await expect(
      createControlTokenForRequest(current, 'cloud-agent-next', {
        headers: bearer(token),
        organizationId: organization.id.toUpperCase(),
      })
    ).resolves.toMatchObject({ token });

    // Personal UTS bearer with matching sso_org succeeds.
    mockVerifyUts.mockResolvedValueOnce(
      verifiedCaller(current.id, null, callerExp, { amr: ['sso'], sso_org: workosOrgId })
    );
    await expect(
      createControlTokenForRequest(current, 'cloud-agent-next', {
        headers: bearer(token),
        organizationId: organization.id,
      })
    ).resolves.toMatchObject({ token });

    // Personal UTS bearer with foreign sso_org is forbidden (403).
    mockVerifyUts.mockResolvedValueOnce(
      verifiedCaller(current.id, null, callerExp, { amr: ['sso'], sso_org: 'org_workos_foreign' })
    );
    await expect(
      createControlTokenForRequest(current, 'cloud-agent-next', {
        headers: bearer(token),
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ status: 403, delegationCode: 'FORBIDDEN' });

    // Personal UTS bearer without SSO amr is forbidden (403).
    mockVerifyUts.mockResolvedValueOnce(
      verifiedCaller(current.id, null, callerExp, { amr: ['oauth'] })
    );
    await expect(
      createControlTokenForRequest(current, 'cloud-agent-next', {
        headers: bearer(token),
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ status: 403, delegationCode: 'FORBIDDEN' });

    // Org-scoped interactive UTS bearer without SSO amr is forbidden (403), with SSO amr succeeds.
    mockVerifyUts.mockResolvedValueOnce(
      verifiedCaller(current.id, organization.id, callerExp, { amr: ['oauth'] })
    );
    await expect(
      createControlTokenForRequest(current, 'cloud-agent-next', {
        headers: bearer(token),
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ status: 403, delegationCode: 'FORBIDDEN' });

    mockVerifyUts.mockResolvedValueOnce(
      verifiedCaller(current.id, organization.id, callerExp, { amr: ['sso'], sso_org: workosOrgId })
    );
    await expect(
      createControlTokenForRequest(current, 'cloud-agent-next', {
        headers: bearer(token),
        organizationId: organization.id,
      })
    ).resolves.toMatchObject({ token });

    // Policy read error maps to retryable 503.
    mockVerifyUts.mockResolvedValueOnce(
      verifiedCaller(current.id, null, callerExp, { amr: ['sso'] })
    );
    mockResolveSsoPolicy.mockRejectedValueOnce(new Error('db unavailable'));
    await expect(
      createControlTokenForRequest(current, 'cloud-agent-next', {
        headers: bearer(token),
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ status: 503 });
  });
});

describe('SSO enforcement per credential family in getResourceDelegationAuthority', () => {
  test('admits WorkOS-bound UTS browser sessions and rejects legacy NextAuth, non-SSO, or foreign sessions with 403', async () => {
    const current = await user();
    const workosOrgId = `org_workos_${crypto.randomUUID().slice(0, 8)}`;
    const parent = await organizationFor(current.id, { externalOrgId: workosOrgId });
    await requireSsoForOrganization(parent.id);
    const child = await organizationFor(current.id);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    await db.insert(organization_memberships).values([
      { organization_id: parent.id, kilo_user_id: current.id, role: 'member' },
      { organization_id: child.id, kilo_user_id: current.id, role: 'member' },
    ]);

    // UTS browser session carrying matching WorkOS org admits inherited child org with uppercase UUID
    // input and signs canonical lowercase organizationId into modern control tokens.
    jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValueOnce({
      user: current,
      authFailedResponse: null,
      browserSessionFamily: 'uts',
      browserSessionSsoOrganization: workosOrgId,
    });
    const issued = await createControlTokenForRequest(current, 'cloud-agent-next', {
      headers: new Headers(),
      organizationId: child.id.toUpperCase(),
    });
    expect(jwt.decode(issued.token)).toMatchObject({
      organizationId: child.id,
      ssoOrganizationId: workosOrgId,
      tokenPurpose: 'human-api',
      credentialExchange: false,
    });

    // Unbound (personal) control tokens from an SSO UTS browser session also carry verified
    // WorkOS provenance so downstream org session reads can re-check live policy.
    jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValueOnce({
      user: current,
      authFailedResponse: null,
      browserSessionFamily: 'uts',
      browserSessionSsoOrganization: workosOrgId,
    });
    const personalIssued = await createControlTokenForRequest(current, 'cloud-agent-next', {
      headers: new Headers(),
    });
    const personalDecoded = jwt.decode(personalIssued.token);
    expect(personalDecoded).toMatchObject({
      ssoOrganizationId: workosOrgId,
      tokenPurpose: 'human-api',
      credentialExchange: false,
    });
    expect(personalDecoded).not.toHaveProperty('organizationId');

    // Non-SSO browser sessions never stamp ssoOrganizationId.
    jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValueOnce({
      user: current,
      authFailedResponse: null,
      browserSessionFamily: 'uts',
    });
    const nonSsoIssued = await createControlTokenForRequest(current, 'cloud-agent-next', {
      headers: new Headers(),
    });
    expect(jwt.decode(nonSsoIssued.token)).not.toHaveProperty('ssoOrganizationId');

    // A minted control token carrying ssoOrganizationId cannot be replayed as a delegation bearer.
    await expect(
      createControlTokenForRequest(current, 'cloud-agent-next', {
        headers: bearer(issued.token),
        organizationId: child.id,
      })
    ).rejects.toMatchObject({ status: 401 });

    // UTS browser session carrying WorkOS org admits direct SSO org even without ssoSourceOrganizationId.
    jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValueOnce({
      user: current,
      authFailedResponse: null,
      browserSessionFamily: 'uts',
      browserSessionSsoOrganization: workosOrgId,
    });
    await expect(
      getResourceDelegationAuthority(current, {
        headers: new Headers(),
        organizationId: parent.id,
      })
    ).resolves.toMatchObject({ credentialKind: 'human-api', user: { id: current.id } });

    // Legacy NextAuth browser session carrying only Kilo UUID (no WorkOS org provenance) is refused (403).
    jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValueOnce({
      user: current,
      authFailedResponse: null,
      ssoSourceOrganizationId: parent.id,
    });
    await expect(
      getResourceDelegationAuthority(current, {
        headers: new Headers(),
        organizationId: parent.id,
      })
    ).rejects.toMatchObject({ status: 403, delegationCode: 'FORBIDDEN' });

    // Non-SSO browser session is forbidden (403).
    jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValueOnce({
      user: current,
      authFailedResponse: null,
    });
    await expect(
      getResourceDelegationAuthority(current, {
        headers: new Headers(),
        organizationId: parent.id,
      })
    ).rejects.toMatchObject({ status: 403, delegationCode: 'FORBIDDEN' });

    // Browser session with foreign WorkOS org is forbidden (403).
    jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValueOnce({
      user: current,
      authFailedResponse: null,
      browserSessionFamily: 'uts',
      browserSessionSsoOrganization: 'org_workos_other',
    });
    await expect(
      getResourceDelegationAuthority(current, {
        headers: new Headers(),
        organizationId: parent.id,
      })
    ).rejects.toMatchObject({ status: 403, delegationCode: 'FORBIDDEN' });

    // Browser session check outage returns retryable 503.
    jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValueOnce({
      user: null,
      authFailedResponse: NextResponse.json(
        { success: false as const, error: 'unavailable' },
        { status: 503 }
      ),
      sessionCheckUnavailable: { retryAfterSeconds: 5 },
    });

    await expect(
      getResourceDelegationAuthority(current, {
        headers: new Headers(),
        organizationId: parent.id,
      })
    ).rejects.toMatchObject({ status: 503 });

    // Policy read error maps to retryable 503.
    jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValueOnce({
      user: current,
      authFailedResponse: null,
      browserSessionFamily: 'uts',
      browserSessionSsoOrganization: workosOrgId,
    });
    mockResolveSsoPolicy.mockRejectedValueOnce(new Error('db unavailable'));
    await expect(
      getResourceDelegationAuthority(current, {
        headers: new Headers(),
        organizationId: parent.id,
      })
    ).rejects.toMatchObject({ status: 503 });
  });

  test('refuses modern and legacy HS256 bearers for SSO-required organizations with 403 and maps policy errors to 503', async () => {
    const current = await user();
    const organization = await organizationFor(current.id, {
      externalOrgId: `org_workos_${crypto.randomUUID().slice(0, 8)}`,
    });
    await requireSsoForOrganization(organization.id);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: current.id,
      role: 'member',
    });

    const modern = modernToken(current);
    const now = Math.floor(Date.now() / 1000);
    const legacy = jwt.sign(
      {
        version: 3,
        kiloUserId: current.id,
        apiTokenPepper: current.api_token_pepper,
        env: process.env.NODE_ENV,
        iat: now,
        exp: now + 157_680_000,
      },
      secret,
      { algorithm: 'HS256' }
    );

    await expect(
      getResourceDelegationAuthority(current, {
        headers: bearer(modern),
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ status: 403, delegationCode: 'FORBIDDEN' });

    await expect(
      getResourceDelegationAuthority(current, {
        headers: bearer(legacy),
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ status: 403, delegationCode: 'FORBIDDEN' });

    mockResolveSsoPolicy.mockRejectedValueOnce(new Error('db unavailable'));
    await expect(
      getResourceDelegationAuthority(current, {
        headers: bearer(modern),
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ status: 503 });
  });

  test('memoizes SSO policy with resolved request headers when headers are omitted', async () => {
    const current = await user();
    const membership = (organizationId: string) =>
      db.insert(organization_memberships).values({
        organization_id: organizationId,
        kilo_user_id: current.id,
        role: 'member',
      });

    const modernOrganization = await organizationFor(current.id);
    await membership(modernOrganization.id);
    mockNextHeaders.mockResolvedValue(bearer(modernToken(current)));
    await getResourceDelegationAuthority(current, { organizationId: modernOrganization.id });
    await getResourceDelegationAuthority(current, { organizationId: modernOrganization.id });
    expect(mockResolveSsoPolicy).toHaveBeenCalledTimes(1);
    expect(mockResolveSsoPolicy).toHaveBeenCalledWith(modernOrganization.id);

    const legacyOrganization = await organizationFor(current.id);
    await membership(legacyOrganization.id);
    const now = Math.floor(Date.now() / 1000);
    const legacy = jwt.sign(
      {
        version: 3,
        kiloUserId: current.id,
        apiTokenPepper: current.api_token_pepper,
        env: process.env.NODE_ENV,
        iat: now,
        exp: now + 157_680_000,
      },
      secret,
      { algorithm: 'HS256' }
    );
    mockResolveSsoPolicy.mockClear();
    mockNextHeaders.mockResolvedValue(bearer(legacy));
    await getResourceDelegationAuthority(current, { organizationId: legacyOrganization.id });
    await getResourceDelegationAuthority(current, { organizationId: legacyOrganization.id });
    expect(mockResolveSsoPolicy).toHaveBeenCalledTimes(1);
    expect(mockResolveSsoPolicy).toHaveBeenCalledWith(legacyOrganization.id);

    const sessionOrganization = await organizationFor(current.id);
    await membership(sessionOrganization.id);
    mockResolveSsoPolicy.mockClear();
    mockNextHeaders.mockResolvedValue(new Headers());
    jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValue({
      user: current,
      authFailedResponse: null,
      browserSessionFamily: 'uts',
    });
    await getResourceDelegationAuthority(current, { organizationId: sessionOrganization.id });
    await getResourceDelegationAuthority(current, { organizationId: sessionOrganization.id });
    expect(mockResolveSsoPolicy).toHaveBeenCalledTimes(1);
    expect(mockResolveSsoPolicy).toHaveBeenCalledWith(sessionOrganization.id);
  });
});

describe('parallel identity reads in getResourceDelegationAuthority', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  async function waitFor(condition: () => boolean, message: string) {
    const deadline = Date.now() + 2_000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(message);
      await new Promise<void>(resolve => setTimeout(resolve, 5));
    }
  }

  test('browser session path runs membership, session, and SSO policy reads concurrently without a user lookup', async () => {
    const current = await user();
    const organization = await organizationFor(current.id);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: current.id,
      role: 'member',
    });
    const actualSsoPolicy = jest.requireActual<typeof OrganizationSsoPolicy>(
      '@kilocode/web-shared/lib/organizations/organization-sso-policy'
    );
    const policy = await actualSsoPolicy.resolveEffectiveOrganizationSsoPolicy(organization.id);
    const sessionDeferred =
      deferred<Awaited<ReturnType<typeof getUserFromSessionForCredentialIssuance>>>();
    const policyDeferred = deferred<typeof policy>();
    jest
      .mocked(getUserFromSessionForCredentialIssuance)
      .mockReturnValueOnce(sessionDeferred.promise);
    mockResolveSsoPolicy.mockReturnValueOnce(policyDeferred.promise);
    const userLookup = jest.spyOn(db.query.kilocode_users, 'findFirst');

    const authorityPromise = getResourceDelegationAuthority(current, {
      headers: new Headers(),
      organizationId: organization.id,
    });
    await waitFor(
      () =>
        jest.mocked(getUserFromSessionForCredentialIssuance).mock.calls.length > 0 &&
        mockResolveSsoPolicy.mock.calls.length > 0,
      'session and SSO policy reads did not start concurrently'
    );
    expect(mockResolveSsoPolicy).toHaveBeenCalledWith(organization.id);
    expect(userLookup).not.toHaveBeenCalled();

    sessionDeferred.resolve({
      user: current,
      authFailedResponse: null,
      browserSessionFamily: 'uts',
    });
    policyDeferred.resolve(policy);
    await expect(authorityPromise).resolves.toMatchObject({
      credentialKind: 'human-api',
      user: { id: current.id },
    });
    expect(userLookup).not.toHaveBeenCalled();
  });

  test('fails closed on non-Bearer Authorization before membership, session, or policy I/O', async () => {
    const current = await user();
    const organization = await organizationFor(current.id);
    jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValue({
      user: current,
      authFailedResponse: null,
    });
    const userLookup = jest.spyOn(db.query.kilocode_users, 'findFirst');

    await expect(
      getResourceDelegationAuthority(current, {
        headers: new Headers({ authorization: 'Basic bad' }),
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ status: 401, delegationCode: 'UNAUTHORIZED' });
    expect(userLookup).not.toHaveBeenCalled();
    expect(getUserFromSessionForCredentialIssuance).not.toHaveBeenCalled();
    expect(mockResolveSsoPolicy).not.toHaveBeenCalled();
  });

  test('HS256 bearer path starts user, membership, device-session, and SSO reads concurrently', async () => {
    const current = await user();
    const organization = await organizationFor(current.id);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: current.id,
      role: 'member',
    });
    const [session] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: current.id, user_agent: 'parallel-reads-test' })
      .returning();
    const actualSsoPolicy = jest.requireActual<typeof OrganizationSsoPolicy>(
      '@kilocode/web-shared/lib/organizations/organization-sso-policy'
    );
    const policy = await actualSsoPolicy.resolveEffectiveOrganizationSsoPolicy(organization.id);
    const userDeferred = deferred<typeof current>();
    const deviceDeferred = deferred<typeof session>();
    const policyDeferred = deferred<typeof policy>();
    const userLookup = jest
      .spyOn(db.query.kilocode_users, 'findFirst')
      .mockImplementationOnce(() => userDeferred.promise as never);
    const deviceLookup = jest
      .spyOn(db.query.device_sessions, 'findFirst')
      .mockImplementationOnce(() => deviceDeferred.promise as never);
    mockResolveSsoPolicy.mockReturnValueOnce(policyDeferred.promise);
    const token = modernToken(current, {
      purpose: 'device-access',
      exchange: false,
      deviceSessionId: session.id,
    });

    const authorityPromise = getResourceDelegationAuthority(current, {
      headers: bearer(token),
      organizationId: organization.id,
    });
    await waitFor(
      () =>
        userLookup.mock.calls.length > 0 &&
        deviceLookup.mock.calls.length > 0 &&
        mockResolveSsoPolicy.mock.calls.length > 0,
      'user, device-session, and SSO policy reads did not start concurrently'
    );
    expect(userLookup).toHaveBeenCalledTimes(1);
    expect(deviceLookup).toHaveBeenCalledTimes(1);
    expect(mockResolveSsoPolicy).toHaveBeenCalledWith(organization.id);

    userDeferred.resolve(current);
    deviceDeferred.resolve(session);
    policyDeferred.resolve(policy);
    await expect(authorityPromise).resolves.toMatchObject({
      credentialKind: 'device-access',
      deviceSessionId: session.id,
    });
  });

  test('invalid HS256 claims skip device-session and SSO policy reads', async () => {
    const current = await user();
    const organization = await organizationFor(current.id);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: current.id,
      role: 'member',
    });
    const [session] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: current.id, user_agent: 'invalid-claims-test' })
      .returning();
    const decoded = jwt.decode(
      modernToken(current, {
        purpose: 'device-access',
        exchange: false,
        deviceSessionId: session.id,
      })
    );
    if (!decoded || typeof decoded === 'string') throw new Error('Expected JWT claims');
    const token = jwt.sign({ ...decoded, tokenSource: 'cloud-agent' }, secret, {
      algorithm: 'HS256',
    });
    const deviceLookup = jest.spyOn(db.query.device_sessions, 'findFirst');

    await expect(
      getResourceDelegationAuthority(current, {
        headers: bearer(token),
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ status: 401, delegationCode: 'UNAUTHORIZED' });
    expect(deviceLookup).not.toHaveBeenCalled();
    expect(mockResolveSsoPolicy).not.toHaveBeenCalled();
  });

  test('malformed or wrong-subject HS256 bearers fail before database I/O', async () => {
    const current = await user();
    const organization = await organizationFor(current.id);
    const userLookup = jest.spyOn(db.query.kilocode_users, 'findFirst');

    await expect(
      getResourceDelegationAuthority(current, {
        headers: bearer('not-a-jwt'),
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ status: 401, delegationCode: 'UNAUTHORIZED' });

    const foreign = modernToken({ id: crypto.randomUUID(), api_token_pepper: null });
    await expect(
      getResourceDelegationAuthority(current, {
        headers: bearer(foreign),
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ status: 401, delegationCode: 'UNAUTHORIZED' });
    expect(userLookup).not.toHaveBeenCalled();
    expect(mockResolveSsoPolicy).not.toHaveBeenCalled();
  });

  test('device-session failure takes precedence over SSO policy failure on the bearer path', async () => {
    const current = await user();
    const organization = await organizationFor(current.id, {
      externalOrgId: `org_workos_${crypto.randomUUID().slice(0, 8)}`,
    });
    await requireSsoForOrganization(organization.id);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: current.id,
      role: 'member',
    });
    const token = modernToken(current, {
      purpose: 'device-access',
      exchange: false,
      deviceSessionId: crypto.randomUUID(),
    });

    await expect(
      getResourceDelegationAuthority(current, {
        headers: bearer(token),
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ status: 401, delegationCode: 'UNAUTHORIZED' });
  });

  test('membership failure takes precedence over a browser session outage', async () => {
    const current = await user();
    const organization = await organizationFor(current.id);
    jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValueOnce({
      user: null,
      authFailedResponse: NextResponse.json(
        { success: false as const, error: 'unavailable' },
        { status: 503 }
      ),
      sessionCheckUnavailable: { retryAfterSeconds: 5 },
    });

    await expect(
      getResourceDelegationAuthority(current, {
        headers: new Headers(),
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ status: 401, delegationCode: 'UNAUTHORIZED' });
  });
});
