import jwt from 'jsonwebtoken';
import { NextRequest } from 'next/server';
import { eq, inArray } from 'drizzle-orm';
import type { User } from '@kilocode/db/schema';
import { device_sessions, kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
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

function request(token: string) {
  return new NextRequest('https://example.test/api/cloud-agent-next/token', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({}),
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

it('verifies the credential once and rechecks the primary row before issuance', async () => {
  const primaryUserRead = jest.spyOn(db.query.kilocode_users, 'findFirst');

  const response = await POST(request(legacySourceToken()));

  expect(response.status).toBe(200);
  expect(await response.json()).toHaveProperty('token');
  expect(jest.mocked(verifyKiloTokenForPolicy)).toHaveBeenCalledTimes(1);
  expect(primaryUserRead).toHaveBeenCalledTimes(2);
});

it('verifies the credential once and rechecks primary user and device session before issuance', async () => {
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
  expect(primaryUserRead).toHaveBeenCalledTimes(2);
  expect(deviceSessionRead).toHaveBeenCalledTimes(2);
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

  expect(response.status).toBe(401);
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
