import { isResourceTokenIssuanceEnabled } from '@kilocode/web-shared/lib/config.server';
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
import { buildModernKiloTokenPayload } from '@kilocode/worker-utils/kilo-token-policy';
import { NextRequest, NextResponse } from 'next/server';
import { POST as personalResourcePost } from '@/app/api/auth/resource-token/route';
import { POST as organizationResourcePost } from '@/app/api/organizations/[id]/user-tokens/route';
import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';

const shared = { enabled: true };
const mockBearerFamily = jest.fn((_token: string) => 'legacy');
const mockVerifyUts = jest.fn();
const mockResolveSsoPolicy = jest.fn();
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
  isResourceTokenIssuanceEnabled: jest.fn(() => shared.enabled),
}));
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
  shared.enabled = true;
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
  }
) {
  const now = Math.floor(Date.now() / 1000);
  const base = {
    userId: user.id,
    pepper: user.api_token_pepper,
    env: process.env.NODE_ENV,
    audience: 'kilo-api',
    issuedAt: now,
    expiresAt: now + 1800,
    extra: options?.deviceSessionId ? { deviceSessionId: options.deviceSessionId } : undefined,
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
  test.each([true, false])(
    'accepts direct billing_manager membership when shared issuance is %s',
    async enabled => {
      shared.enabled = enabled;
      const current = await user();
      const organization = await organizationFor(current.id);
      await db.insert(organization_memberships).values({
        organization_id: organization.id,
        kilo_user_id: current.id,
        role: 'billing_manager',
      });
      const headers = enabled ? bearer(modernToken(current)) : new Headers();
      if (!enabled) {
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
      if (enabled) {
        expect(claims.organizationId).toBe(organization.id);
      } else {
        expect(claims).not.toHaveProperty('organizationId');
      }
    }
  );

  test.each([
    [true, 'removed'],
    [false, 'removed'],
    [true, 'deleted'],
    [false, 'deleted'],
  ] as const)(
    'denies direct organization access when shared issuance is %s and state is %s',
    async (enabled, state) => {
      shared.enabled = enabled;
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

      const headers = enabled ? bearer(modernToken(current)) : new Headers();
      if (!enabled) {
        jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValue({
          user: current,
          authFailedResponse: null,
        });
      }

      await expect(
        createControlTokenForRequest(current, 'cloud-agent-next', {
          headers,
          organizationId: organization.id,
        })
      ).rejects.toThrow('Unauthorized resource delegation request');
    }
  );

  test('does not widen Cloud Agent control-token organization authorization to an inherited membership', async () => {
    shared.enabled = true;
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
      isModern: true,
      runtimeAdmission: { source: 'user', authorizationUserId: current.id },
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
      isModern: false,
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
      isModern: false,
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

      expect(authority).toMatchObject({ credentialKind: 'human-api', isModern: false });
    }
  );

  test('mints a 30-day legacy control token by default when modern issuance is disabled', async () => {
    shared.enabled = false;
    const current = await user();
    jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValue({
      user: current,
      authFailedResponse: null,
    });
    const result = await createControlTokenForRequest(current, 'cloud-agent-next', {
      headers: new Headers(),
    });
    const claims = jwt.verify(result.token, secret) as jwt.JwtPayload;
    expect(claims.aud).toBeUndefined();
    expect(claims.exp! - claims.iat!).toBe(30 * 24 * 60 * 60);
  });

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

  test('keeps a legitimate legacy session request on the legacy contract when disabled', async () => {
    shared.enabled = false;
    const current = await user();
    jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValue({
      user: current,
      authFailedResponse: null,
    });
    const result = await createControlTokenForRequest(current, 'cloud-agent-next', {
      headers: new Headers(),
      legacyExpiresIn: 60,
    });
    const claims = jwt.verify(result.token, secret) as jwt.JwtPayload;
    expect(claims.aud).toBeUndefined();
    expect(claims.exp! - claims.iat!).toBe(60);
  });

  test('returns migration unavailable for a verified modern user principal when disabled', async () => {
    shared.enabled = false;
    const current = await user();
    await expect(
      createControlTokenForRequest(current, 'cloud-agent-next', {
        headers: bearer(modernToken(current)),
      })
    ).rejects.toMatchObject({ status: 503, delegationCode: 'MIGRATION_UNAVAILABLE' });
  });

  test('continues bounded control issuance for an active modern device after shared rollout rollback', async () => {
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

    const active = await createControlTokenForRequest(current, 'cloud-agent-next', { headers });
    expect(jwt.verify(active.token, secret)).toMatchObject({
      aud: 'cloud-agent-next',
      tokenPurpose: 'device-access',
      credentialExchange: false,
      deviceSessionId: session.id,
      runtimeAdmission: { source: 'user', authorizationUserId: current.id },
    });

    shared.enabled = false;
    const rollback = await createControlTokenForRequest(current, 'cloud-agent-next', { headers });
    const claims = jwt.verify(rollback.token, secret) as jwt.JwtPayload;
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

test('issues request control tokens only while the cloud-agent-next family is enabled', async () => {
  const current = await user();
  jest
    .mocked(getUserFromSessionForCredentialIssuance)
    .mockResolvedValue({ user: current, authFailedResponse: null });

  const enabled = await createControlTokenForRequest(current, 'cloud-agent-next', {
    headers: new Headers(),
  });
  expect(isResourceTokenIssuanceEnabled).toHaveBeenLastCalledWith('cloud-agent-next');
  expect(jwt.decode(enabled.token)).toMatchObject({
    aud: 'cloud-agent-next',
    tokenPurpose: 'human-api',
  });

  shared.enabled = false;
  const disabled = await createControlTokenForRequest(current, 'cloud-agent-next', {
    headers: new Headers(),
  });
  const claims = jwt.decode(disabled.token) as jwt.JwtPayload;
  expect(claims.aud).toBeUndefined();
  expect(claims.tokenPurpose).toBeUndefined();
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
      expect.any(Function)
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
    expect(jwt.decode(issued.token)).toMatchObject({ organizationId: child.id });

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
});
