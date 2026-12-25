import jwt from 'jsonwebtoken';
import { NextRequest } from 'next/server';
import { inArray } from 'drizzle-orm';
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

it('reuses the verified bearer and primary user row during token exchange', async () => {
  const primaryUserRead = jest.spyOn(db.query.kilocode_users, 'findFirst');

  const response = await POST(request(legacySourceToken()));

  expect(response.status).toBe(200);
  expect(await response.json()).toHaveProperty('token');
  expect(jest.mocked(verifyKiloTokenForPolicy)).toHaveBeenCalledTimes(1);
  expect(primaryUserRead).toHaveBeenCalledTimes(1);
});

it('reuses the primary device-session check during device token exchange', async () => {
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

it('ignores an unbranded verified bearer context and verifies the presented credential', async () => {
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

it('does not reuse primary user or device-session state with an unbranded verified context', async () => {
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
    primaryUser: user,
    verifiedDeviceSessionId: device.id,
  });

  expect(result.token).toEqual(expect.any(String));
  expect(jest.mocked(verifyKiloTokenForPolicy)).toHaveBeenCalledTimes(1);
  expect(primaryUserRead).toHaveBeenCalledTimes(1);
  expect(deviceSessionRead).toHaveBeenCalledTimes(1);
});
