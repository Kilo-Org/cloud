import { createHmac } from 'node:crypto';
import { Hono } from 'hono';
import { signKiloToken } from '@kilocode/worker-utils/kilo-token';
import { AI_ATTRIBUTION_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import type { HonoContext } from '../ai-attribution.worker';
import { stsBinding } from '../test-support/sts';
import {
  authMiddleware,
  createIdentityMiddleware,
  identityMiddleware,
  validateKiloToken,
  type AttributionIdentityCheck,
} from './auth';

const mockGetWorkerDb = jest.fn();
jest.mock('@kilocode/db/client', () => ({
  getWorkerDb: (...args: unknown[]) => mockGetWorkerDb(...args),
}));

const mockFindAttributionIdentityVerdict = jest.fn();
jest.mock('./attribution-identity', () => ({
  findAttributionIdentityVerdict: (...args: unknown[]) =>
    mockFindAttributionIdentityVerdict(...args),
}));

const TEST_SECRET = 'ai-attribution-test-secret';
const USER_ID = 'user-123';
const ORGANIZATION_ID = 'org-123';

function base64Url(value: string): string {
  return Buffer.from(value).toString('base64url');
}

function signPayload(payload: Record<string, unknown>, secret = TEST_SECRET): string {
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64Url(JSON.stringify(payload));
  const signature = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${signature}`;
}

function policyPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    version: 3,
    kiloUserId: USER_ID,
    organizationId: ORGANIZATION_ID,
    organizationRole: 'member',
    iat: now - 60,
    exp: now + 60,
    ...overrides,
  };
}

async function organizationToken(
  options: {
    audience?: string;
    organizationId?: string;
    organizationRole?: 'owner' | 'member' | 'billing_manager';
    expiresInSeconds?: number;
    pepper?: string | null;
  } = {}
): Promise<string> {
  const { token } = await signKiloToken({
    userId: USER_ID,
    pepper: options.pepper ?? null,
    secret: TEST_SECRET,
    expiresInSeconds: options.expiresInSeconds ?? 60,
    audience: options.audience,
    extra: {
      organizationId: options.organizationId ?? ORGANIZATION_ID,
      organizationRole: options.organizationRole ?? 'member',
    },
  });
  return token;
}

function buildApp(checkIdentity?: AttributionIdentityCheck) {
  let downstreamCalls = 0;
  const app = new Hono<HonoContext>();
  app.use('*', authMiddleware);
  app.use('*', checkIdentity ? createIdentityMiddleware(checkIdentity) : identityMiddleware);
  app.get('*', c => {
    downstreamCalls += 1;
    return c.json({
      reached: true,
      userId: c.get('user_id'),
      organizationId: c.get('organization_id'),
      organizationRole: c.get('organization_role'),
      token: c.get('token'),
    });
  });
  return { app, downstreamCalls: () => downstreamCalls };
}

describe('validateKiloToken', () => {
  it('accepts an audience-bound organization token and preserves the bearer token', async () => {
    const token = await organizationToken({ audience: AI_ATTRIBUTION_AUDIENCE });

    await expect(validateKiloToken(`Bearer ${token}`, TEST_SECRET)).resolves.toEqual({
      success: true,
      token,
      kiloUserId: USER_ID,
      organizationId: ORGANIZATION_ID,
      organizationRole: 'member',
      apiTokenPepper: null,
    });
  });

  it('returns the token pepper claim unchanged', async () => {
    const token = await organizationToken({
      audience: AI_ATTRIBUTION_AUDIENCE,
      pepper: 'pepper-current',
    });

    await expect(validateKiloToken(`Bearer ${token}`, TEST_SECRET)).resolves.toMatchObject({
      success: true,
      apiTokenPepper: 'pepper-current',
    });
  });

  it('returns no pepper for a token that carries no claim', async () => {
    const token = signPayload(policyPayload({ aud: AI_ATTRIBUTION_AUDIENCE }));

    await expect(validateKiloToken(`Bearer ${token}`, TEST_SECRET)).resolves.toMatchObject({
      success: true,
      apiTokenPepper: undefined,
    });
  });

  it('accepts a legacy organization token with no audience', async () => {
    const token = await organizationToken();

    await expect(validateKiloToken(`Bearer ${token}`, TEST_SECRET)).resolves.toMatchObject({
      success: true,
      organizationId: ORGANIZATION_ID,
    });
  });

  it('accepts a matching audience in an audience array', async () => {
    const token = signPayload(policyPayload({ aud: ['another-service', AI_ATTRIBUTION_AUDIENCE] }));

    await expect(validateKiloToken(`Bearer ${token}`, TEST_SECRET)).resolves.toMatchObject({
      success: true,
      token,
    });
  });

  it.each([
    ['mismatched audience', policyPayload({ aud: 'another-service' })],
    ['malformed empty audience', policyPayload({ aud: '' })],
    [
      'malformed duplicate audience array',
      policyPayload({ aud: [AI_ATTRIBUTION_AUDIENCE, AI_ATTRIBUTION_AUDIENCE] }),
    ],
    ['missing organization ID', policyPayload({ organizationId: undefined })],
    ['billing-manager organization role', policyPayload({ organizationRole: 'billing_manager' })],
    ['invalid organization role', policyPayload({ organizationRole: 'admin' })],
    ['unsupported token version', policyPayload({ version: 2 })],
    ['expired token', policyPayload({ iat: 1, exp: 2 })],
  ])('rejects a token with %s', async (_name, payload) => {
    const token = signPayload(payload);

    await expect(validateKiloToken(`Bearer ${token}`, TEST_SECRET)).resolves.toEqual({
      success: false,
      error: 'Invalid or expired token',
    });
  });

  it('accepts a legacy token without an audience, issue date, or expiry date', async () => {
    const token = signPayload(policyPayload({ iat: undefined, exp: undefined }));

    await expect(validateKiloToken(`Bearer ${token}`, TEST_SECRET)).resolves.toMatchObject({
      success: true,
      token,
    });
  });

  it('rejects invalid signatures and malformed authorization headers', async () => {
    const token = await organizationToken({ audience: AI_ATTRIBUTION_AUDIENCE });
    const invalidSignature = signPayload(
      policyPayload({ aud: AI_ATTRIBUTION_AUDIENCE }),
      'other-secret'
    );

    await expect(validateKiloToken(`Bearer ${invalidSignature}`, TEST_SECRET)).resolves.toEqual({
      success: false,
      error: 'Invalid or expired token',
    });
    await expect(validateKiloToken(token, TEST_SECRET)).resolves.toEqual({
      success: false,
      error: 'Missing or malformed Authorization header',
    });
  });
});

describe('authMiddleware', () => {
  it('preserves server errors from the secret provider without calling downstream', async () => {
    const { app, downstreamCalls } = buildApp();
    const token = await organizationToken({ audience: AI_ATTRIBUTION_AUDIENCE });
    const binding: Env['STS'] = {
      getBundle: async () => ({ status: 'denied', reason: 'identity_rejected' }),
    };
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: binding,
    } as Env;

    const response = await app.request(
      '/attributions/whoami',
      {
        headers: { Authorization: `Bearer ${token}` },
      },
      env
    );

    expect(response.status).toBe(500);
    expect(downstreamCalls()).toBe(0);
  });

  it('does not call the downstream handler for an invalid audience', async () => {
    const { app, downstreamCalls } = buildApp();
    const token = await organizationToken({ audience: 'another-service' });
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: stsBinding({ NEXTAUTH_SECRET: TEST_SECRET }),
    } as Env;

    const response = await app.request(
      '/attributions/whoami',
      {
        headers: { Authorization: `Bearer ${token}` },
      },
      env
    );

    expect(response.status).toBe(401);
    expect(downstreamCalls()).toBe(0);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'Invalid or expired token',
    });
  });

  it('sets the legacy user and organization contexts, keeping the token role', async () => {
    // The legacy route reports the role the signed token names; the live membership role is only
    // what a UTS token, which names none, reports.
    const { app, downstreamCalls } = buildApp(async () => ({
      admitted: true,
      organizationRole: 'member',
    }));
    const token = await organizationToken({
      audience: AI_ATTRIBUTION_AUDIENCE,
      organizationRole: 'owner',
    });
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: stsBinding({ NEXTAUTH_SECRET: TEST_SECRET }),
    } as Env;

    const response = await app.request(
      '/attributions/whoami',
      {
        headers: { Authorization: `Bearer ${token}` },
      },
      env
    );

    expect(response.status).toBe(200);
    expect(downstreamCalls()).toBe(1);
    await expect(response.json()).resolves.toEqual({
      reached: true,
      userId: USER_ID,
      organizationId: ORGANIZATION_ID,
      organizationRole: 'owner',
      token,
    });
  });

  it.each([
    ['a blocked identity', 'identity_blocked'],
    ['an identity with no account', 'identity_missing'],
    ['an identity that is no longer a member', 'membership_missing'],
  ] as const)('refuses %s with 403 and never reaches the handler', async (_label, refusal) => {
    const checkIdentity = jest.fn(async () => ({ admitted: false as const, refusal }));
    const { app, downstreamCalls } = buildApp(checkIdentity);
    const token = await organizationToken({ audience: AI_ATTRIBUTION_AUDIENCE });
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: stsBinding({ NEXTAUTH_SECRET: TEST_SECRET }),
    } as Env;

    const response = await app.request(
      '/attributions/whoami',
      {
        headers: { Authorization: `Bearer ${token}` },
      },
      env
    );

    expect(checkIdentity).toHaveBeenCalledWith(env, {
      credential: 'legacy',
      kiloUserId: USER_ID,
      organizationId: ORGANIZATION_ID,
      apiTokenPepper: null,
    });
    expect(response.status).toBe(403);
    expect(downstreamCalls()).toBe(0);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'Access denied',
    });
  });

  it('refuses a stale credential with 401 and never reaches the handler', async () => {
    const checkIdentity = jest.fn(async () => ({
      admitted: false as const,
      refusal: 'credential_stale' as const,
    }));
    const { app, downstreamCalls } = buildApp(checkIdentity);
    const token = await organizationToken({
      audience: AI_ATTRIBUTION_AUDIENCE,
      pepper: 'pepper-previous',
    });
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: stsBinding({ NEXTAUTH_SECRET: TEST_SECRET }),
    } as Env;

    const response = await app.request(
      '/attributions/whoami',
      {
        headers: { Authorization: `Bearer ${token}` },
      },
      env
    );

    expect(response.status).toBe(401);
    expect(downstreamCalls()).toBe(0);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'Invalid or expired token',
    });
  });

  it('answers a retryable 503 when the account check cannot run', async () => {
    const checkIdentity = jest.fn(async () => {
      throw new Error('database unavailable');
    });
    const { app, downstreamCalls } = buildApp(checkIdentity);
    const token = await organizationToken({ audience: AI_ATTRIBUTION_AUDIENCE });
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: stsBinding({ NEXTAUTH_SECRET: TEST_SECRET }),
    } as Env;

    const response = await app.request(
      '/attributions/whoami',
      {
        headers: { Authorization: `Bearer ${token}` },
      },
      env
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    expect(downstreamCalls()).toBe(0);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'Account checks are temporarily unavailable',
    });
  });

  it('checks the identity against the database bound to the worker', async () => {
    mockGetWorkerDb.mockImplementation(() => {
      throw new Error('database unavailable');
    });
    const { app, downstreamCalls } = buildApp();
    const token = await organizationToken({ audience: AI_ATTRIBUTION_AUDIENCE });
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: stsBinding({ NEXTAUTH_SECRET: TEST_SECRET }),
      HYPERDRIVE: { connectionString: 'postgres://hyperdrive-connection' },
    } as unknown as Env;

    const response = await app.request(
      '/attributions/whoami',
      {
        headers: { Authorization: `Bearer ${token}` },
      },
      env
    );

    expect(mockGetWorkerDb).toHaveBeenCalledWith(
      'postgres://hyperdrive-connection',
      expect.objectContaining({
        connectionTimeoutMillis: 2_000,
        statement_timeout: 2_000,
      })
    );
    expect(response.status).toBe(503);
    expect(downstreamCalls()).toBe(0);
    mockGetWorkerDb.mockReset();
  });
});

describe('identity database connection', () => {
  const databaseEnv = () =>
    ({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: stsBinding({ NEXTAUTH_SECRET: TEST_SECRET }),
      HYPERDRIVE: { connectionString: 'postgres://hyperdrive-connection' },
    }) as unknown as Env;

  beforeEach(() => {
    mockGetWorkerDb.mockReset();
    mockFindAttributionIdentityVerdict.mockReset();
  });

  it('runs the identity check on one checked-out client and releases it once', async () => {
    const events: string[] = [];
    const release = jest.fn(() => {
      events.push('release');
    });
    const client = { release };
    const pool = {
      $client: {
        connect: jest.fn(async () => {
          events.push('connect');
          return client;
        }),
      },
    };
    mockGetWorkerDb.mockImplementation(() => pool);
    mockFindAttributionIdentityVerdict.mockImplementation(async (db: unknown) => {
      events.push('find');
      expect(db).not.toBe(pool);
      expect(typeof (db as { select?: unknown }).select).toBe('function');
      return { admitted: true, organizationRole: 'member' };
    });
    const { app, downstreamCalls } = buildApp();
    const token = await organizationToken({ audience: AI_ATTRIBUTION_AUDIENCE });

    const response = await app.request(
      '/attributions/whoami',
      { headers: { Authorization: `Bearer ${token}` } },
      databaseEnv()
    );

    expect(response.status).toBe(200);
    expect(downstreamCalls()).toBe(1);
    expect(events).toEqual(['connect', 'find', 'release']);
    expect(release).toHaveBeenCalledTimes(1);
    expect(release.mock.calls[0]).toEqual([]);
  });

  it('releases the client with the failure so a failed statement ends the connection', async () => {
    const events: string[] = [];
    const failure = new Error('statement failed');
    const release = jest.fn((error?: unknown) => {
      events.push(error === failure ? 'release-error' : 'release');
    });
    const client = { release };
    const pool = {
      $client: {
        connect: jest.fn(async () => {
          events.push('connect');
          return client;
        }),
      },
    };
    mockGetWorkerDb.mockImplementation(() => pool);
    mockFindAttributionIdentityVerdict.mockImplementation(async () => {
      events.push('find');
      throw failure;
    });
    const { app, downstreamCalls } = buildApp();
    const token = await organizationToken({ audience: AI_ATTRIBUTION_AUDIENCE });

    const response = await app.request(
      '/attributions/whoami',
      { headers: { Authorization: `Bearer ${token}` } },
      databaseEnv()
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(downstreamCalls()).toBe(0);
    expect(events).toEqual(['connect', 'find', 'release-error']);
    expect(release).toHaveBeenCalledWith(failure);
  });
});
