import jwt from 'jsonwebtoken';
import { NextRequest } from 'next/server';
import { eq, inArray } from 'drizzle-orm';
import type { User } from '@kilocode/db/schema';
import {
  device_sessions,
  kilocode_users,
  organization_memberships,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { verifyKiloTokenForPolicy } from '@kilocode/worker-utils/kilo-token-policy';
import type * as KiloTokenPolicy from '@kilocode/worker-utils/kilo-token-policy';
import { createControlTokenForRequest } from '@/lib/auth/resource-delegation';
import { POST } from './route';

jest.mock('@kilocode/worker-utils/kilo-token-policy', () => {
  const actual = jest.requireActual<typeof KiloTokenPolicy>(
    '@kilocode/worker-utils/kilo-token-policy'
  );
  return {
    ...actual,
    verifyKiloTokenForPolicy: jest.fn(actual.verifyKiloTokenForPolicy),
  };
});

const secret = 'cloud-agent-reuse-auth-test-secret';
const originalEnv = process.env;
const cleanupUsers: string[] = [];
const cleanupOrganizations: string[] = [];
let user: User;

beforeEach(async () => {
  process.env = { ...originalEnv, NEXTAUTH_SECRET: secret };
  jest.mocked(verifyKiloTokenForPolicy).mockClear();
  user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
  cleanupUsers.push(user.id);
});

afterEach(async () => {
  jest.restoreAllMocks();
  process.env = originalEnv;
  if (cleanupOrganizations.length > 0) {
    await db
      .delete(organization_sso_domains)
      .where(inArray(organization_sso_domains.organization_id, cleanupOrganizations));
    await db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.organization_id, cleanupOrganizations));
    await db.delete(organizations).where(inArray(organizations.id, cleanupOrganizations));
    cleanupOrganizations.length = 0;
  }
  await db.delete(kilocode_users).where(inArray(kilocode_users.id, cleanupUsers));
  cleanupUsers.length = 0;
});

function legacySourceToken() {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      version: 3,
      env: process.env.NODE_ENV,
      kiloUserId: user.id,
      apiTokenPepper: user.api_token_pepper,
      deviceAuthRequestCode: 'synthetic-cli-pairing-code',
      iat: now,
      exp: now + 157_680_000,
    },
    secret,
    { algorithm: 'HS256' }
  );
}

function deviceSourceToken(deviceSessionId: string) {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      version: 3,
      env: process.env.NODE_ENV,
      kiloUserId: user.id,
      apiTokenPepper: user.api_token_pepper,
      aud: 'kilo-api',
      tokenPurpose: 'device-access',
      credentialExchange: false,
      deviceSessionId,
      iat: now,
      exp: now + 1800,
    },
    secret,
    { algorithm: 'HS256' }
  );
}

function request(token: string, body: unknown = {}) {
  return new NextRequest('https://example.test/api/cloud-agent-next/token', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function requestWithBodyHook(token: string, onBody: () => Promise<void>) {
  const req = request(token);
  const parseBody = req.json.bind(req);
  Object.defineProperty(req, 'json', {
    value: async () => {
      await onBody();
      return parseBody();
    },
  });
  return req;
}

it('verifies the credential once and reads the primary row once before issuance', async () => {
  const primaryUserRead = jest.spyOn(db.query.kilocode_users, 'findFirst');

  const response = await POST(request(legacySourceToken()));

  expect(response.status).toBe(200);
  expect(await response.json()).toHaveProperty('token');
  expect(jest.mocked(verifyKiloTokenForPolicy)).toHaveBeenCalledTimes(1);
  expect(primaryUserRead).toHaveBeenCalledTimes(1);
});

it('verifies the credential once and reads primary user and device session once before issuance', async () => {
  const [device] = await db
    .insert(device_sessions)
    .values({ kilo_user_id: user.id, user_agent: 'reuse-auth-test' })
    .returning();
  const primaryUserRead = jest.spyOn(db.query.kilocode_users, 'findFirst');
  const deviceSessionRead = jest.spyOn(db.query.device_sessions, 'findFirst');

  const response = await POST(request(deviceSourceToken(device.id)));

  expect(response.status).toBe(200);
  expect(await response.json()).toHaveProperty('token');
  expect(jest.mocked(verifyKiloTokenForPolicy)).toHaveBeenCalledTimes(1);
  expect(primaryUserRead).toHaveBeenCalledTimes(1);
  expect(deviceSessionRead).toHaveBeenCalledTimes(1);
});

it('returns the authentication refusal before body-validation errors', async () => {
  for (const body of ['{', JSON.stringify({ organizationId: 'invalid-id' })]) {
    const response = await POST(
      new NextRequest('https://example.test/api/cloud-agent-next/token', {
        method: 'POST',
        headers: { authorization: 'Bearer not-a-valid-token', 'content-type': 'application/json' },
        body,
      })
    );
    expect(response.status).toBe(401);
    expect(await response.json()).not.toHaveProperty('token');
  }

  const unauthenticated = await POST(
    new NextRequest('https://example.test/api/cloud-agent-next/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    })
  );
  expect(unauthenticated.status).toBe(401);
});

it('does not read or parse the request body before refusing an unauthenticated or invalid bearer', async () => {
  const headerCases: Record<string, string>[] = [
    { 'content-type': 'application/json' },
    { authorization: 'Bearer not-a-valid-token', 'content-type': 'application/json' },
  ];
  for (const headers of headerCases) {
    const req = new NextRequest('https://example.test/api/cloud-agent-next/token', {
      method: 'POST',
      headers,
      body: JSON.stringify({ organizationId: 'invalid-id' }),
    });
    const parseBody = jest.fn(async () => ({ organizationId: 'invalid-id' }));
    Object.defineProperty(req, 'json', { value: parseBody });

    const response = await POST(req);

    expect(response.status).toBe(401);
    expect(parseBody).not.toHaveBeenCalled();
  }
});

it('rejects an account blocked while the request body is parsed', async () => {
  const response = await POST(
    requestWithBodyHook(legacySourceToken(), async () => {
      await db
        .update(kilocode_users)
        .set({ blocked_at: new Date().toISOString() })
        .where(eq(kilocode_users.id, user.id));
    })
  );

  expect(response.status).toBe(403);
  expect(await response.json()).not.toHaveProperty('token');
});

it('rejects a pepper rotated while the request body is parsed', async () => {
  const response = await POST(
    requestWithBodyHook(legacySourceToken(), async () => {
      await db
        .update(kilocode_users)
        .set({ api_token_pepper: crypto.randomUUID() })
        .where(eq(kilocode_users.id, user.id));
    })
  );

  expect(response.status).toBe(401);
  expect(await response.json()).not.toHaveProperty('token');
});

it('rejects a device session revoked while the request body is parsed', async () => {
  const [device] = await db
    .insert(device_sessions)
    .values({ kilo_user_id: user.id, user_agent: 'reuse-auth-test' })
    .returning();

  const response = await POST(
    requestWithBodyHook(deviceSourceToken(device.id), async () => {
      await db
        .update(device_sessions)
        .set({ revoked_at: new Date().toISOString() })
        .where(eq(device_sessions.id, device.id));
    })
  );

  expect(response.status).toBe(401);
  expect(await response.json()).not.toHaveProperty('token');
});

it('rechecks the primary row before minting a scoped Cloud Agent authority token', async () => {
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + 3600;
  const token = jwt.sign(
    {
      version: 3,
      kiloUserId: user.id,
      apiTokenPepper: user.api_token_pepper,
      env: process.env.NODE_ENV,
      aud: 'kilo-api',
      iat: now,
      exp: expiresAt,
      tokenPurpose: 'delegated-workload',
      credentialExchange: false,
      cloudAgentAuthority: {
        version: 1,
        ownerId: user.id,
        parentSessionId: 'workspace_reuse-auth-test',
        organizationId: null,
        authorizationId: '22222222-2222-4222-8222-222222222222',
        expiresAt,
      },
    },
    secret,
    { algorithm: 'HS256' }
  );
  const verifiedContext = await verifyKiloTokenForPolicy(token, secret, {
    audience: 'kilo-api',
    mode: 'allow-legacy',
  });
  await db
    .update(kilocode_users)
    .set({ blocked_at: new Date().toISOString() })
    .where(eq(kilocode_users.id, user.id));
  const primaryUserRead = jest.spyOn(db.query.kilocode_users, 'findFirst');
  // A pre-verified credential must not bypass the issuance-time primary read.
  const options = {
    headers: new Headers({ authorization: `Bearer ${token}` }),
    expiresIn: 900,
    verifiedBearer: verifiedContext,
  };

  await expect(
    createControlTokenForRequest(user, 'cloud-agent-next', options)
  ).rejects.toMatchObject({ status: 401 });
  expect(primaryUserRead).toHaveBeenCalledTimes(1);
});

it('ignores an unbranded verified credential context and verifies the presented credential', async () => {
  const token = legacySourceToken();
  const forged = {
    type: 'bearer',
    userId: user.id,
    claims: { kiloUserId: user.id, apiTokenPepper: user.api_token_pepper },
    claimNames: [],
  };

  const result = await createControlTokenForRequest(user, 'cloud-agent-next', {
    headers: new Headers({ authorization: `Bearer ${token}` }),
    expiresIn: 900,
    verifiedBearer: forged as never,
  });

  expect(result.token).toEqual(expect.any(String));
  expect(jest.mocked(verifyKiloTokenForPolicy)).toHaveBeenCalledTimes(1);
});

it('rejects an unbranded verified context and checks the primary state fresh', async () => {
  const [device] = await db
    .insert(device_sessions)
    .values({ kilo_user_id: user.id, user_agent: 'reuse-auth-test' })
    .returning();
  const token = deviceSourceToken(device.id);
  const forged = {
    type: 'bearer',
    userId: user.id,
    claims: { kiloUserId: user.id, apiTokenPepper: user.api_token_pepper },
    claimNames: [],
  };
  const primaryUserRead = jest.spyOn(db.query.kilocode_users, 'findFirst');
  const deviceSessionRead = jest.spyOn(db.query.device_sessions, 'findFirst');

  const result = await createControlTokenForRequest(user, 'cloud-agent-next', {
    headers: new Headers({ authorization: `Bearer ${token}` }),
    expiresIn: 900,
    verifiedBearer: forged as never,
  });

  expect(result.token).toEqual(expect.any(String));
  expect(jest.mocked(verifyKiloTokenForPolicy)).toHaveBeenCalledTimes(1);
  expect(primaryUserRead).toHaveBeenCalledTimes(1);
  expect(deviceSessionRead).toHaveBeenCalledTimes(1);
});

it('ignores an unbranded Cloud Agent auth proof on a device bearer and reads primary state fresh', async () => {
  const [device] = await db
    .insert(device_sessions)
    .values({ kilo_user_id: user.id, user_agent: 'reuse-auth-test' })
    .returning();
  const token = deviceSourceToken(device.id);
  const primaryUserRead = jest.spyOn(db.query.kilocode_users, 'findFirst');
  const deviceSessionRead = jest.spyOn(db.query.device_sessions, 'findFirst');

  const result = await createControlTokenForRequest(user, 'cloud-agent-next', {
    headers: new Headers({ authorization: `Bearer ${token}` }),
    expiresIn: 900,
    verifiedCloudAgentAuth: {
      verifiedBearer: {},
      user,
      directOrganizationId: null,
      verifiedDeviceSessionId: device.id,
      bearerDigest: '00',
    } as never,
  });

  expect(result.token).toEqual(expect.any(String));
  expect(jest.mocked(verifyKiloTokenForPolicy)).toHaveBeenCalledTimes(1);
  expect(primaryUserRead).toHaveBeenCalledTimes(1);
  expect(deviceSessionRead).toHaveBeenCalledTimes(1);
});

it('falls back to fresh primary reads when a device bearer proof was minted for another bearer', async () => {
  const [device] = await db
    .insert(device_sessions)
    .values({ kilo_user_id: user.id, user_agent: 'reuse-auth-test' })
    .returning();
  const legacyToken = legacySourceToken();
  const deviceToken = deviceSourceToken(device.id);
  const auth = await getUserFromAuth({
    adminOnly: false,
    requestHeaders: new Headers({ authorization: `Bearer ${legacyToken}` }),
    requestPathname: '/api/cloud-agent-next/token',
    verifyBearerForPolicy: true,
  });
  expect(auth.user).not.toBeNull();
  jest.mocked(verifyKiloTokenForPolicy).mockClear();
  const primaryUserRead = jest.spyOn(db.query.kilocode_users, 'findFirst');
  const deviceSessionRead = jest.spyOn(db.query.device_sessions, 'findFirst');

  const result = await createControlTokenForRequest(user, 'cloud-agent-next', {
    headers: new Headers({ authorization: `Bearer ${deviceToken}` }),
    expiresIn: 900,
    verifiedCloudAgentAuth: auth.user ? auth.verifiedCloudAgentAuth : undefined,
  });

  expect(result.token).toEqual(expect.any(String));
  expect(jest.mocked(verifyKiloTokenForPolicy)).toHaveBeenCalledTimes(1);
  expect(primaryUserRead).toHaveBeenCalledTimes(1);
  expect(deviceSessionRead).toHaveBeenCalledTimes(1);
});

it('still checks direct organization membership when reusing a non-scoped proof', async () => {
  const [organization] = await db
    .insert(organizations)
    .values({
      name: `Cloud Agent reuse auth ${crypto.randomUUID()}`,
      created_by_kilo_user_id: user.id,
      require_seats: false,
    })
    .returning();
  cleanupOrganizations.push(organization.id);
  await db.insert(organization_memberships).values({
    kilo_user_id: user.id,
    organization_id: organization.id,
    role: 'member',
  });

  const memberResponse = await POST(
    request(legacySourceToken(), { organizationId: organization.id })
  );
  expect(memberResponse.status).toBe(200);

  await db
    .delete(organization_memberships)
    .where(eq(organization_memberships.organization_id, organization.id));
  const response = await POST(request(legacySourceToken(), { organizationId: organization.id }));
  expect(response.status).toBe(401);
  expect(await response.json()).not.toHaveProperty('token');
});

it('still enforces organization SSO policy when reusing a non-scoped proof', async () => {
  const [organization] = await db
    .insert(organizations)
    .values({
      name: `Cloud Agent reuse auth SSO ${crypto.randomUUID()}`,
      created_by_kilo_user_id: user.id,
      require_seats: false,
    })
    .returning();
  cleanupOrganizations.push(organization.id);
  await db.insert(organization_memberships).values({
    kilo_user_id: user.id,
    organization_id: organization.id,
    role: 'member',
  });
  await db.insert(organization_sso_domains).values({
    organization_id: organization.id,
    domain: `sso-${crypto.randomUUID().slice(0, 8)}.example.test`,
  });

  const response = await POST(request(legacySourceToken(), { organizationId: organization.id }));

  expect(response.status).toBe(403);
  expect(await response.json()).not.toHaveProperty('token');
});
