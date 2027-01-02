import { testSts } from '../sts-test-fixture';
import { Hono } from 'hono';
import { SignJWT, decodeProtectedHeader } from 'jose';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createUtsFixture,
  FIXTURE_REVOKED_SESSION,
  type UtsFixture,
} from '@kilocode/worker-uts-auth/testing';
import type { UtsFeedBinding } from '@kilocode/worker-uts-auth';
import type * as OrganizationSsoModule from '@kilocode/worker-utils/organization-sso';
import type * as WorkerUtilsModule from '@kilocode/worker-utils';
import type * as KiloUserPepper from '../services/kilo-user-pepper';
import {
  clearSecretCacheForTest,
  signKiloToken,
  signModernKiloToken,
} from '@kilocode/worker-utils';
import {
  SESSION_INGEST_AUDIENCE,
  SESSION_INGEST_USER_DELETION_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import { SESSION_INGEST_ACTIVE_SESSIONS_READ_SCOPE } from '@kilocode/uts-contracts';
import {
  issueRuntimeProxyAttestation,
  RUNTIME_PROXY_ATTESTATION_HEADER,
} from '@kilocode/worker-utils/runtime-proxy-attestation';
import {
  USER_AUTH_OBSERVATION_EVENT,
  resetUserAuthObservation,
} from '@kilocode/worker-utils/user-auth-observation';

import { signConnectionTicket } from '../dos/connection-ticket';
import {
  invalidateLegacyOrgAccessCache,
  kiloJwtAuthMiddleware,
  selectUtsActiveSessionsRoute,
  selectUtsCliRoute,
  selectUtsDiffRoute,
  selectUtsUserRoute,
  type KiloJwtAuthVariables,
} from './kilo-jwt-auth';

const TEST_JWT_SECRET = 'test-secret-that-is-long-enough-for-hs256';

const userRowByUserId = vi.hoisted(
  () => new Map<string, { pepper?: string | null; blockedReason: string | null }>()
);

const dbState = vi.hoisted(() => ({
  fails: false,
  deviceFails: false,
  deviceActive: true,
  deviceQueryGate: null as Promise<void> | null,
  queries: 0,
  downstreamCalls: 0,
  accountInFlight: false,
  accountFailures: [] as unknown[],
  onDeviceQuery: null as (() => void) | null,
}));
const getWorkerDbMock = vi.hoisted(() => vi.fn());
const readInteractiveOrganizationAccess = vi.hoisted(() => vi.fn());
const hasEffectiveOrganizationAccess = vi.hoisted(() => vi.fn());

vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSsoModule>()),
  readInteractiveOrganizationAccess,
}));

vi.mock('@kilocode/worker-utils', async importOriginal => ({
  ...(await importOriginal<typeof WorkerUtilsModule>()),
  hasEffectiveOrganizationAccess,
}));

// Production caches active account rows per isolate; these tests expect every
// request to observe the row their setup just installed.
vi.mock('../services/kilo-user-pepper', async importOriginal => {
  const actual = await importOriginal<typeof KiloUserPepper>();
  return {
    ...actual,
    readKiloUserPepper: (...args: Parameters<typeof actual.readKiloUserPepper>) => {
      actual.invalidateKiloUserPepperCache();
      return actual.readKiloUserPepper(...args);
    },
  };
});

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: getWorkerDbMock.mockImplementation(() => ({
    select: (fields?: Record<string, unknown>) => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            dbState.queries++;
            if (fields && 'id' in fields) {
              dbState.onDeviceQuery?.();
              if (dbState.deviceQueryGate) await dbState.deviceQueryGate;
              if (dbState.deviceFails) throw new Error('connection refused');
              return dbState.deviceActive ? [{ id: 'device-session-id' }] : [];
            }
            dbState.accountInFlight = true;
            try {
              await Promise.resolve();
              const accountFailure = dbState.accountFailures.shift();
              if (accountFailure !== undefined) throw accountFailure;
              if (dbState.fails) throw new Error('connection refused');
              const withDevice = fields !== undefined && 'device_session_active' in fields;
              if (withDevice) {
                dbState.onDeviceQuery?.();
                if (dbState.deviceFails) throw new Error('connection refused');
              }
              const row = userRowByUserId.get('usr_123');
              if (!row) return [];
              return [
                {
                  api_token_pepper: row.pepper,
                  blocked_reason: row.blockedReason,
                  ...(withDevice ? { device_session_active: dbState.deviceActive } : {}),
                },
              ];
            } finally {
              dbState.accountInFlight = false;
            }
          },
        }),
      }),
    }),
  })),
}));

/** A failure shaped like Drizzle's wrapper, so the SQL and parameters are in the message. */
function failedAccountQuery(cause: unknown): Error {
  return Object.assign(
    new Error(
      'Failed query: select "api_token_pepper", "blocked_at" from "kilocode_users" where "id" = $1\nparams: usr_123'
    ),
    { name: 'DrizzleQueryError', cause }
  );
}

type TicketSession = { sub: string; sid: string; issuedAt: number; expiresAt: number };
type StoredTicket = {
  tenant: 'account';
  userId: string;
  expiresAt: number;
  secret: string;
  session?: TicketSession;
  deviceSessionId?: string;
};

type TicketStore = {
  tickets: Map<string, StoredTicket>;
  mint: (
    userId: string,
    expiresAt: number,
    session?: TicketSession | string,
    deviceSessionId?: string
  ) => Promise<string>;
  namespace: {
    idFromString: (id: string) => string;
    get: (id: string) => {
      consume: (secret: string) => Promise<{
        userId: string;
        tenant: 'account';
        session?: TicketSession;
        deviceSessionId?: string;
      } | null>;
    };
  };
};

const OBJECT_ID_PATTERN = /^[0-9a-f]{64}$/;

function makeTicketStore(): TicketStore {
  const tickets = new Map<string, StoredTicket>();
  return {
    tickets,
    async mint(
      userId: string,
      expiresAt: number,
      session?: TicketSession | string,
      deviceSessionId?: string
    ): Promise<string> {
      const objectId = crypto.randomUUID().replaceAll('-', '').repeat(2);
      const secret = crypto.randomUUID();
      const ticketSession = typeof session === 'string' ? undefined : session;
      const ticketDeviceSessionId = typeof session === 'string' ? session : deviceSessionId;
      tickets.set(objectId, {
        tenant: 'account',
        userId,
        expiresAt,
        secret,
        ...(ticketDeviceSessionId ? { deviceSessionId: ticketDeviceSessionId } : {}),
        ...(ticketSession ? { session: ticketSession } : {}),
      });
      return `${await signConnectionTicket(TEST_JWT_SECRET, objectId, expiresAt)}.${secret}`;
    },
    namespace: {
      idFromString: (id: string) => {
        if (!OBJECT_ID_PATTERN.test(id)) throw new TypeError('Invalid Durable Object ID');
        return id;
      },
      get: (id: string) => ({
        consume: async (secret: string) => {
          const entry = tickets.get(id);
          tickets.delete(id);
          if (!entry || entry.expiresAt <= Date.now() || entry.secret !== secret) {
            return null;
          }
          return {
            userId: entry.userId,
            tenant: entry.tenant,
            ...(entry.deviceSessionId ? { deviceSessionId: entry.deviceSessionId } : {}),
            ...(entry.session ? { session: entry.session } : {}),
          };
        },
      }),
    },
  };
}

type TestEnv = {
  STS: ReturnType<typeof testSts>;
  STS_BROKER_CALLER_HMAC_KEY?: string;
  HYPERDRIVE: {
    connectionString: string;
  };
  CONNECTION_TICKET_DO: TicketStore['namespace'];
  WORKER_ENV?: string;
  UTS_FEED?: UtsFeedBinding;
  NEXTAUTH_SECRET_PROD?: { get: () => Promise<string | null> };
};

function makeEnv(secret: string | null, ticketStore: TicketStore = makeTicketStore()): TestEnv {
  return {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: testSts(secret === null ? {} : { NEXTAUTH_SECRET: secret }),
    HYPERDRIVE: { connectionString: 'postgres://test' },
    CONNECTION_TICKET_DO: ticketStore.namespace,
  };
}

function makeApp() {
  const app = new Hono<{ Bindings: TestEnv; Variables: KiloJwtAuthVariables }>();
  app.on('GET', '/api/me', selectUtsUserRoute('read'));
  app.on('GET', '/api/session/:sessionId/diff', selectUtsUserRoute('read'), selectUtsDiffRoute());
  app.on(
    'POST',
    ['/api/user/web-ticket', '/api/user/web-subscription-ticket'],
    selectUtsUserRoute('connect')
  );
  app.on('GET', '/api/instances/active', selectUtsUserRoute('instances'));
  app.on('POST', '/api/session/:sessionId/ingest', selectUtsUserRoute('ingest'));
  app.on('GET', '/api/sessions/active', selectUtsActiveSessionsRoute());
  app.on('GET', '/api/user/cli', selectUtsCliRoute());
  app.use('/api/*', kiloJwtAuthMiddleware);
  app.get('/api/me', c => {
    dbState.downstreamCalls++;
    return c.json({
      user_id: c.get('user_id'),
      device_session_id: c.get('device_session_id'),
    });
  });
  app.on('POST', ['/api/user/web-ticket', '/api/user/web-subscription-ticket'], c =>
    c.json({
      user_id: c.get('user_id'),
      utsSession: c.get('utsSession') ?? null,
      ...(c.get('grantSsoAuthenticated') === true && { grantSsoAuthenticated: true }),
      ...(c.get('grantSsoOrganizationId') !== undefined && {
        grantSsoOrganizationId: c.get('grantSsoOrganizationId'),
      }),
    })
  );
  app.get('/api/instances/active', c => {
    dbState.downstreamCalls++;
    return c.json({ user_id: c.get('user_id'), instances: [] });
  });
  app.get('/api/sessions/active', c => c.json({ user_id: c.get('user_id') }));
  app.post('/api/session/:sessionId/ingest', c => {
    dbState.downstreamCalls++;
    return c.json({
      user_id: c.get('user_id'),
      organizationId: c.get('utsUploadOrganizationId') ?? null,
    });
  });
  app.get('/api/session/:sessionId/diff', c => {
    dbState.downstreamCalls++;
    return c.json({ user_id: c.get('user_id'), userBearer: c.get('userBearer') ?? null });
  });
  app.get('/api/user/cli', c => {
    dbState.downstreamCalls++;
    return c.json({
      user_id: c.get('user_id'),
      device_session_id: c.get('device_session_id'),
      cliRelayGrant: c.get('cliRelayGrant'),
    });
  });
  app.get('/api/user/web', c => {
    dbState.downstreamCalls++;
    return c.json({
      user_id: c.get('user_id'),
      device_session_id: c.get('device_session_id'),
    });
  });
  app.delete('/api/session/:sessionId', c =>
    c.json({ user_id: c.get('user_id'), deletionAudience: c.get('deletionAudience') === true })
  );
  return app;
}

async function signUserToken(pepper: string): Promise<string> {
  const { token } = await signKiloToken({
    userId: 'usr_123',
    pepper,
    secret: TEST_JWT_SECRET,
    expiresInSeconds: 3600,
    env: 'production',
    extra: { tokenSource: 'kilo-chat' },
  });
  return token;
}

async function signDeviceUserToken(
  pepper: string,
  deviceSessionId = '11111111-1111-4111-8111-111111111111'
): Promise<string> {
  const { token } = await signKiloToken({
    userId: 'usr_123',
    pepper,
    secret: TEST_JWT_SECRET,
    expiresInSeconds: 3600,
    env: 'production',
    extra: { tokenSource: 'kilo-chat', deviceSessionId },
  });
  return token;
}

async function signInternalToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ version: 3, kiloUserId: 'usr_123' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(new TextEncoder().encode(TEST_JWT_SECRET));
}

async function signModernInternalToken(audience: string): Promise<string> {
  const { token } = await signModernKiloToken({
    userId: 'usr_123',
    secret: TEST_JWT_SECRET,
    expiresInSeconds: audience === SESSION_INGEST_USER_DELETION_AUDIENCE ? 300 : 3600,
    audience,
    tokenPurpose: 'internal-service',
    credentialExchange: false,
  });
  return token;
}

async function signCloudAgentRuntimeToken(): Promise<string> {
  const { token } = await signModernKiloToken({
    userId: 'usr_123',
    pepper: 'pepper-current',
    secret: TEST_JWT_SECRET,
    expiresInSeconds: 3600,
    audience: SESSION_INGEST_AUDIENCE,
    tokenPurpose: 'delegated-workload',
    credentialExchange: false,
    extra: {
      runtimeAuthorization: {
        id: '11111111-1111-4111-8111-111111111111',
        resourceKind: 'cloud-agent-next',
        resourceId: 'agent_123',
      },
    },
  });
  return token;
}

async function signClaims(
  claims: Record<string, unknown>,
  secret = TEST_JWT_SECRET
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(new TextEncoder().encode(secret));
}

async function signAudienceToken(
  aud: unknown,
  options: { pepper?: string | null; env?: string } = {}
) {
  return signClaims({
    version: 3,
    kiloUserId: 'usr_123',
    apiTokenPepper: 'pepper' in options ? options.pepper : 'pepper-current',
    ...('env' in options ? { env: options.env } : { env: 'production' }),
    aud,
  });
}

function request(
  token: string | null,
  options: {
    path?: string;
    method?: string;
    websocket?: boolean;
    query?: string;
    ticketStore?: TicketStore;
    secret?: string | null;
    runtimeProxyAttestation?: string;
    env?: TestEnv;
  } = {}
) {
  const app = makeApp();
  const url = `http://local${options.path ?? '/api/me'}${options.query ?? ''}`;
  const headers = new Headers();
  if (token !== null) headers.set('Authorization', `Bearer ${token}`);
  if (options.runtimeProxyAttestation) {
    headers.set(RUNTIME_PROXY_ATTESTATION_HEADER, options.runtimeProxyAttestation);
  }
  if (options.websocket) headers.set('Upgrade', 'websocket');
  return {
    response: app.fetch(
      new Request(url, { method: options.method, headers }),
      options.env ??
        makeEnv(
          'secret' in options ? (options.secret ?? null) : TEST_JWT_SECRET,
          options.ticketStore
        )
    ),
  };
}

describe('kiloJwtAuthMiddleware', () => {
  beforeEach(() => {
    clearSecretCacheForTest();
    userRowByUserId.clear();
    dbState.fails = false;
    dbState.deviceFails = false;
    dbState.deviceActive = true;
    dbState.deviceQueryGate = null;
    dbState.queries = 0;
    dbState.downstreamCalls = 0;
    dbState.accountInFlight = false;
    dbState.accountFailures = [];
    dbState.onDeviceQuery = null;
    getWorkerDbMock.mockClear();
    invalidateLegacyOrgAccessCache();
    readInteractiveOrganizationAccess.mockReset().mockResolvedValue('admitted');
    hasEffectiveOrganizationAccess.mockReset().mockResolvedValue(true);
  });

  it('keeps the legacy verifier for a legacy bearer on the active-sessions read', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const env: TestEnv = {
      ...makeEnv(TEST_JWT_SECRET),
      UTS_FEED: {} as unknown as UtsFeedBinding,
    };
    const response = await request(await signUserToken('pepper-current'), { env }).response;
    expect(response.status).toBe(200);
    expect(dbState.queries).toBe(1);
  });

  it('enforces the organization SSO policy on an interactive organization legacy bearer', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    readInteractiveOrganizationAccess.mockResolvedValue('sso_required');
    const token = await signClaims({
      version: 3,
      kiloUserId: 'usr_123',
      apiTokenPepper: 'pepper-current',
      env: 'production',
      tokenSource: 'kilo-chat',
      organizationId,
    });

    const response = await request(token).response;
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ success: false, error: 'sso_required' });
    expect(readInteractiveOrganizationAccess).toHaveBeenLastCalledWith(expect.anything(), {
      kiloUserId: 'usr_123',
      organizationId,
      amr: undefined,
      tokenOrganizationId: organizationId,
    });
  });

  it('caches admitted legacy organization access until the TTL expires', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const token = await signClaims({
      version: 3,
      kiloUserId: 'usr_123',
      apiTokenPepper: 'pepper-current',
      env: 'production',
      tokenSource: 'kilo-chat',
      organizationId,
    });
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      expect((await request(token).response).status).toBe(200);
      now += 1_999;
      expect((await request(token).response).status).toBe(200);
      expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(1);

      now += 1;
      expect((await request(token).response).status).toBe(200);
      expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('separates legacy organization access entries across authorization contexts', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const otherOrganizationId = '22222222-2222-4222-8222-222222222222';
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const nonInteractive = await signClaims({
      version: 3,
      kiloUserId: 'usr_123',
      apiTokenPepper: 'pepper-current',
      env: 'production',
      tokenSource: 'webhook-trigger',
      organizationId,
    });
    const interactive = await signClaims({
      version: 3,
      kiloUserId: 'usr_123',
      apiTokenPepper: 'pepper-current',
      env: 'production',
      tokenSource: 'kilo-chat',
      organizationId,
    });
    const interactiveOtherOrganization = await signClaims({
      version: 3,
      kiloUserId: 'usr_123',
      apiTokenPepper: 'pepper-current',
      env: 'production',
      tokenSource: 'kilo-chat',
      organizationId: otherOrganizationId,
    });
    const interactiveSso = await signClaims({
      version: 3,
      kiloUserId: 'usr_123',
      apiTokenPepper: 'pepper-current',
      env: 'production',
      aud: SESSION_INGEST_AUDIENCE,
      tokenPurpose: 'human-api',
      credentialExchange: false,
      organizationId,
      ssoOrganizationId: 'org_workos_alpha',
    });
    const interactiveOtherSso = await signClaims({
      version: 3,
      kiloUserId: 'usr_123',
      apiTokenPepper: 'pepper-current',
      env: 'production',
      aud: SESSION_INGEST_AUDIENCE,
      tokenPurpose: 'human-api',
      credentialExchange: false,
      organizationId,
      ssoOrganizationId: 'org_workos_beta',
    });

    expect((await request(nonInteractive).response).status).toBe(200);
    expect((await request(nonInteractive).response).status).toBe(200);
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledTimes(1);

    expect((await request(interactive).response).status).toBe(200);
    expect((await request(interactive).response).status).toBe(200);
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(1);

    expect((await request(interactiveOtherOrganization).response).status).toBe(200);
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(2);

    const otherConnection = {
      ...makeEnv(TEST_JWT_SECRET),
      HYPERDRIVE: { connectionString: 'postgres://other-test' },
    };
    expect((await request(interactive, { env: otherConnection }).response).status).toBe(200);
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(3);

    expect((await request(interactiveSso).response).status).toBe(200);
    expect(readInteractiveOrganizationAccess).toHaveBeenLastCalledWith(expect.anything(), {
      kiloUserId: 'usr_123',
      organizationId,
      amr: ['sso'],
      tokenOrganizationId: organizationId,
      ssoOrganizationId: 'org_workos_alpha',
    });
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(4);

    expect((await request(interactiveOtherSso).response).status).toBe(200);
    expect(readInteractiveOrganizationAccess).toHaveBeenLastCalledWith(expect.anything(), {
      kiloUserId: 'usr_123',
      organizationId,
      amr: ['sso'],
      tokenOrganizationId: organizationId,
      ssoOrganizationId: 'org_workos_beta',
    });
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(5);
  });

  it('never caches legacy organization access denials or database failures', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const interactive = await signClaims({
      version: 3,
      kiloUserId: 'usr_123',
      apiTokenPepper: 'pepper-current',
      env: 'production',
      tokenSource: 'kilo-chat',
      organizationId,
    });
    const nonInteractive = await signClaims({
      version: 3,
      kiloUserId: 'usr_123',
      apiTokenPepper: 'pepper-current',
      env: 'production',
      tokenSource: 'webhook-trigger',
      organizationId,
    });

    readInteractiveOrganizationAccess.mockResolvedValue('sso_required');
    expect((await request(interactive).response).status).toBe(403);
    expect((await request(interactive).response).status).toBe(403);
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(2);

    readInteractiveOrganizationAccess.mockResolvedValue('not_member');
    expect((await request(interactive).response).status).toBe(403);
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(3);

    hasEffectiveOrganizationAccess.mockResolvedValue(false);
    expect((await request(nonInteractive).response).status).toBe(403);
    expect((await request(nonInteractive).response).status).toBe(403);
    expect(hasEffectiveOrganizationAccess).toHaveBeenCalledTimes(2);

    const failure = new Error('connection refused');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      readInteractiveOrganizationAccess.mockResolvedValue('admitted');
      readInteractiveOrganizationAccess.mockRejectedValueOnce(failure);
      expect((await request(interactive).response).status).toBe(503);
      expect((await request(interactive).response).status).toBe(200);
      expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(5);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('invalidates legacy organization access by user, organization, and globally', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const token = await signClaims({
      version: 3,
      kiloUserId: 'usr_123',
      apiTokenPepper: 'pepper-current',
      env: 'production',
      tokenSource: 'kilo-chat',
      organizationId,
    });

    expect((await request(token).response).status).toBe(200);
    expect((await request(token).response).status).toBe(200);
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(1);

    invalidateLegacyOrgAccessCache('other-user');
    expect((await request(token).response).status).toBe(200);
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(1);

    invalidateLegacyOrgAccessCache('usr_123', '22222222-2222-4222-8222-222222222222');
    expect((await request(token).response).status).toBe(200);
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(1);

    invalidateLegacyOrgAccessCache('usr_123', organizationId);
    expect((await request(token).response).status).toBe(200);
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(2);

    invalidateLegacyOrgAccessCache('usr_123');
    expect((await request(token).response).status).toBe(200);
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(3);

    invalidateLegacyOrgAccessCache();
    expect((await request(token).response).status).toBe(200);
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(4);
  });

  it('does not cache a legacy organization decision that finishes after invalidation', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const token = await signClaims({
      version: 3,
      kiloUserId: 'usr_123',
      apiTokenPepper: 'pepper-current',
      env: 'production',
      tokenSource: 'kilo-chat',
      organizationId,
    });
    let signalStarted!: () => void;
    const started = new Promise<void>(resolve => {
      signalStarted = resolve;
    });
    let resolveAccess!: (value: 'admitted') => void;
    readInteractiveOrganizationAccess.mockImplementationOnce(() => {
      signalStarted();
      return new Promise<'admitted'>(resolve => {
        resolveAccess = resolve;
      });
    });

    const pending = request(token).response;
    await started;
    invalidateLegacyOrgAccessCache('usr_123', organizationId);
    resolveAccess('admitted');
    expect((await pending).status).toBe(200);

    expect((await request(token).response).status).toBe(200);
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledTimes(2);
  });

  it('refuses an unattested legacy bearer carrying a bot id', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const token = await signClaims({
      version: 3,
      kiloUserId: 'usr_123',
      apiTokenPepper: 'pepper-current',
      env: 'production',
      tokenSource: 'kilo-chat',
      botId: 'bot_123',
    });

    const response = await request(token).response;
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ success: false, error: 'Forbidden' });
  });

  it('refuses an organization-bound deletion credential', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const token = await signClaims({
      version: 3,
      kiloUserId: 'usr_123',
      apiTokenPepper: 'pepper-current',
      env: 'production',
      aud: SESSION_INGEST_USER_DELETION_AUDIENCE,
      organizationId,
    });

    const response = await request(token, {
      method: 'DELETE',
      path: '/api/session/ses_abc',
    }).response;
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ success: false, error: 'Forbidden' });
  });

  it('refuses an organization-bound legacy bearer on account-wide routes', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const token = await signClaims({
      version: 3,
      kiloUserId: 'usr_123',
      apiTokenPepper: 'pepper-current',
      env: 'production',
      tokenSource: 'kilo-chat',
      organizationId,
    });

    const response = await request(token, { path: '/api/instances/active' }).response;
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ success: false, error: 'Forbidden' });

    const head = await request(token, {
      method: 'HEAD',
      path: '/api/sessions/active',
    }).response;
    expect(head.status).toBe(403);
    const cliHead = await request(token, {
      method: 'HEAD',
      path: '/api/user/cli',
      websocket: true,
    }).response;
    expect(cliHead.status).toBe(403);
  });

  // One production fixture for the whole isolate: the gate binds the first feed it reads.
  let connectFixture: Promise<UtsFixture> | undefined;
  let developmentFixture: Promise<UtsFixture> | undefined;

  it('serves the native diff scope on the diff path alone', async () => {
    // Production, and shared with the relay-ticket tests below: the gate holds one verifier per
    // environment for the whole isolate, so every production token in this file must come from
    // one fixture.
    const fixture = await (connectFixture ??= createUtsFixture('production'));
    const env: TestEnv = {
      ...makeEnv(null),
      NEXTAUTH_SECRET_PROD: { get: async () => TEST_JWT_SECRET },
      WORKER_ENV: 'production',
      UTS_FEED: fixture.feed,
    };
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const claims = {
      aud: SESSION_INGEST_AUDIENCE,
      sub: 'usr_123',
      scope: 'session-ingest:sessions.diff',
      client_id: 'kilo-mobile',
    };
    const diffToken = await fixture.mint(claims);
    const diffPath = '/api/session/ses_abc/diff';

    const diff = await request(diffToken, { env, path: diffPath }).response;
    expect(diff.status).toBe(200);
    expect(await diff.json()).toEqual({ user_id: 'usr_123', userBearer: 'uts' });

    // The diff scope opens the diff and no other read: the transcript stays behind the read scope.
    expect((await request(diffToken, { env }).response).status).toBe(403);

    // A read credential keeps the diff access it had before the diff scope existed.
    const readToken = await fixture.mint({
      ...claims,
      scope: 'session-ingest:sessions.read',
      client_id: 'kilo-cli',
    });
    expect((await request(readToken, { env, path: diffPath }).response).status).toBe(200);

    // Another client cannot hold the diff scope, whatever its token says.
    const foreign = await fixture.mint({ ...claims, client_id: 'kilo-web' });
    expect((await request(foreign, { env, path: diffPath }).response).status).toBe(403);
  });

  it('uses one signed UTS bootstrap, verifies warm locally and never falls back to legacy', async () => {
    const fixture = await (developmentFixture ??= createUtsFixture());
    const legacySecret = vi.fn(async () => {
      throw new Error('UTS must not reach the legacy verifier');
    });
    const env = {
      ...makeEnv(null),
      STS: testSts({ NEXTAUTH_SECRET: legacySecret }),
      WORKER_ENV: 'development',
      UTS_FEED: fixture.feed,
    };
    const claims = {
      aud: SESSION_INGEST_AUDIENCE,
      sub: 'usr_123',
      scope: 'session-ingest:sessions.read',
    };
    const token = await fixture.mint(claims);
    userRowByUserId.set('usr_123', { pepper: 'an-unrelated-legacy-pepper', blockedReason: null });

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await request(token, { env }).response;
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ user_id: 'usr_123' });
    }
    expect(fixture.calls).toEqual({ bootstrap: 1, jwks: 0, head: 0, list: 0 });
    expect(dbState.queries).toBe(2);

    for (const [expected, denied] of [
      [403, { scope: 'session-ingest:sessions.write' }],
      [403, { aud: 'kilo-chat' }],
      [401, { env: 'production' }],
      [403, { org: '11111111-1111-4111-8111-111111111111' }],
      [401, { sid: FIXTURE_REVOKED_SESSION }],
    ] as const) {
      const response = await request(await fixture.mint({ ...claims, ...denied }), { env })
        .response;
      expect(response.status).toBe(expected);
    }
    expect(dbState.queries).toBe(2);

    // The account-wide roster is its own route scope: only the web BFF's client may hold it,
    // it reads no single session, and a live-connection token never reads the roster.
    const cliInstances = await fixture.mint({
      aud: SESSION_INGEST_AUDIENCE,
      sub: 'usr_123',
      scope: 'session-ingest:instances.read',
    });
    expect(
      (await request(cliInstances, { env, path: '/api/instances/active' }).response).status
    ).toBe(403);
    const instances = await fixture.mint({
      aud: SESSION_INGEST_AUDIENCE,
      sub: 'usr_123',
      client_id: 'kilo-web',
      scope: 'session-ingest:instances.read',
    });
    const roster = await request(instances, { env, path: '/api/instances/active' }).response;
    expect(roster.status).toBe(200);
    expect(await roster.json()).toEqual({ user_id: 'usr_123', instances: [] });
    const relayExpirySeconds = Math.floor(Date.now() / 1000) + 60;
    const liveConnect = await fixture.mint({
      aud: SESSION_INGEST_AUDIENCE,
      sub: 'usr_123',
      scope: 'session-ingest:live.connect',
      exp: relayExpirySeconds,
    });
    expect(
      (await request(liveConnect, { env, path: '/api/instances/active' }).response).status
    ).toBe(403);
    expect((await request(instances, { env, path: '/api/me' }).response).status).toBe(403);
    // The roster read is one more user-pepper lookup; the two refusals stop at the gate.
    expect(dbState.queries).toBe(3);

    // The relay socket admits the deployed CLI scope, and the local fixture scope beside it.
    const cliPath = '/api/user/cli';
    const relay = await request(liveConnect, { env, path: cliPath, websocket: true }).response;
    expect(relay.status).toBe(200);
    expect(await relay.json()).toMatchObject({
      user_id: 'usr_123',
      cliRelayGrant: {
        kid: decodeProtectedHeader(liveConnect).kid,
        expiresAt: relayExpirySeconds,
      },
    });
    const fixtureConnection = await fixture.mint({
      ...claims,
      scope: 'session-ingest:dev-connections.manage',
    });
    const connected = await request(fixtureConnection, { env, path: cliPath, websocket: true })
      .response;
    expect(connected.status).toBe(200);
    expect(await connected.json()).toMatchObject({ user_id: 'usr_123' });
    expect(dbState.downstreamCalls).toBe(5);

    userRowByUserId.set('usr_123', { blockedReason: 'disabled' });
    expect((await request(token, { env }).response).status).toBe(401);
    dbState.fails = true;
    const unavailable = await request(token, { env }).response;
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get('Retry-After')).toBe('5');
    expect(dbState.downstreamCalls).toBe(5);
    expect(legacySecret).not.toHaveBeenCalled();
  });

  it('enforces the organization SSO policy on an interactive organization token', async () => {
    const fixture = await (connectFixture ??= createUtsFixture('production'));
    const env: TestEnv = {
      ...makeEnv(null),
      NEXTAUTH_SECRET_PROD: { get: async () => TEST_JWT_SECRET },
      WORKER_ENV: 'production',
      UTS_FEED: fixture.feed,
    };
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const claims = {
      aud: SESSION_INGEST_AUDIENCE,
      sub: 'usr_123',
      scope: SESSION_INGEST_ACTIVE_SESSIONS_READ_SCOPE,
      client_id: 'kilo-web',
      org: organizationId,
    };
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });

    readInteractiveOrganizationAccess.mockResolvedValue('sso_required');
    const refused = await request(await fixture.mint(claims), {
      env,
      path: '/api/sessions/active',
    }).response;
    expect(refused.status).toBe(403);
    expect(refused.headers.get('cache-control')).toBe('no-store');
    expect(await refused.json()).toEqual({ success: false, error: 'sso_required' });
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: 'usr_123',
      organizationId,
      amr: undefined,
      tokenOrganizationId: organizationId,
    });

    readInteractiveOrganizationAccess.mockResolvedValue('admitted');
    const admitted = await request(await fixture.mint({ ...claims, amr: ['sso'] }), {
      env,
      path: '/api/sessions/active',
    }).response;
    expect(admitted.status).toBe(200);
    expect(readInteractiveOrganizationAccess).toHaveBeenLastCalledWith(expect.anything(), {
      kiloUserId: 'usr_123',
      organizationId,
      amr: ['sso'],
      tokenOrganizationId: organizationId,
    });
  });

  it('overlaps the organization SSO check with the account read', async () => {
    const fixture = await (connectFixture ??= createUtsFixture('production'));
    const env: TestEnv = {
      ...makeEnv(null),
      NEXTAUTH_SECRET_PROD: { get: async () => TEST_JWT_SECRET },
      WORKER_ENV: 'production',
      UTS_FEED: fixture.feed,
    };
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const claims = {
      aud: SESSION_INGEST_AUDIENCE,
      sub: 'usr_123',
      scope: SESSION_INGEST_ACTIVE_SESSIONS_READ_SCOPE,
      client_id: 'kilo-web',
      org: organizationId,
    };
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    let sawAccountInFlight = false;
    readInteractiveOrganizationAccess.mockImplementation(async () => {
      sawAccountInFlight = dbState.accountInFlight;
      return 'admitted';
    });

    const res = await request(await fixture.mint(claims), {
      env,
      path: '/api/sessions/active',
    }).response;

    expect(res.status).toBe(200);
    expect(sawAccountInFlight).toBe(true);
  });

  it('keeps an account refusal ahead of an SSO lookup failure', async () => {
    const fixture = await (connectFixture ??= createUtsFixture('production'));
    const env: TestEnv = {
      ...makeEnv(null),
      NEXTAUTH_SECRET_PROD: { get: async () => TEST_JWT_SECRET },
      WORKER_ENV: 'production',
      UTS_FEED: fixture.feed,
    };
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const claims = {
      aud: SESSION_INGEST_AUDIENCE,
      sub: 'usr_123',
      scope: SESSION_INGEST_ACTIVE_SESSIONS_READ_SCOPE,
      client_id: 'kilo-web',
      org: organizationId,
    };
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: 'blocked' });
    readInteractiveOrganizationAccess.mockRejectedValue(new Error('sso unavailable'));

    const res = await request(await fixture.mint(claims), {
      env,
      path: '/api/sessions/active',
    }).response;

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ success: false, error: 'Invalid or expired token' });
  });

  it('refuses an organization token without live membership', async () => {
    const fixture = await (connectFixture ??= createUtsFixture('production'));
    const env: TestEnv = {
      ...makeEnv(null),
      NEXTAUTH_SECRET_PROD: { get: async () => TEST_JWT_SECRET },
      WORKER_ENV: 'production',
      UTS_FEED: fixture.feed,
    };
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const claims = {
      aud: SESSION_INGEST_AUDIENCE,
      sub: 'usr_123',
      scope: SESSION_INGEST_ACTIVE_SESSIONS_READ_SCOPE,
      client_id: 'kilo-web',
      org: organizationId,
      amr: ['sso'],
    };
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    readInteractiveOrganizationAccess.mockResolvedValue('not_member');

    const res = await request(await fixture.mint(claims), {
      env,
      path: '/api/sessions/active',
    }).response;

    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ success: false, error: 'Forbidden' });
  });

  it('leaves an ingest membership refusal to the session access check', async () => {
    const fixture = await (connectFixture ??= createUtsFixture('production'));
    const env: TestEnv = {
      ...makeEnv(null),
      NEXTAUTH_SECRET_PROD: { get: async () => TEST_JWT_SECRET },
      WORKER_ENV: 'production',
      UTS_FEED: fixture.feed,
    };
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const claims = {
      aud: SESSION_INGEST_AUDIENCE,
      sub: 'usr_123',
      scope: 'session-ingest:sessions.write',
      client_id: 'kilo-cli',
      org: organizationId,
      amr: ['sso'],
    };
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    readInteractiveOrganizationAccess.mockResolvedValue('not_member');

    const res = await request(await fixture.mint(claims), {
      env,
      method: 'POST',
      path: '/api/session/ses_12345678901234567890123456/ingest',
    }).response;

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user_id: 'usr_123', organizationId });
  });

  it('refuses a token at its exact expiry boundary', async () => {
    const fixture = await (connectFixture ??= createUtsFixture('production'));
    const env: TestEnv = {
      ...makeEnv(null),
      NEXTAUTH_SECRET_PROD: { get: async () => TEST_JWT_SECRET },
      WORKER_ENV: 'production',
      UTS_FEED: fixture.feed,
    };
    const now = Math.floor(Date.now() / 1000);
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const claims = {
      aud: SESSION_INGEST_AUDIENCE,
      sub: 'usr_123',
      scope: SESSION_INGEST_ACTIVE_SESSIONS_READ_SCOPE,
      client_id: 'kilo-web',
      org: organizationId,
      iat: now - 10,
      exp: now,
    };
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });

    const res = await request(await fixture.mint(claims), {
      env,
      path: '/api/sessions/active',
    }).response;

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ success: false, error: 'Invalid or expired token' });
    expect(dbState.queries).toBe(0);
    expect(readInteractiveOrganizationAccess).not.toHaveBeenCalled();
  });

  it('binds sso_org on the ordinary API route: a mismatched signer is refused, matching and legacy admitted', async () => {
    const fixture = await (connectFixture ??= createUtsFixture('production'));
    const env: TestEnv = {
      ...makeEnv(null),
      NEXTAUTH_SECRET_PROD: { get: async () => TEST_JWT_SECRET },
      WORKER_ENV: 'production',
      UTS_FEED: fixture.feed,
    };
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const claims = {
      aud: SESSION_INGEST_AUDIENCE,
      sub: 'usr_123',
      scope: SESSION_INGEST_ACTIVE_SESSIONS_READ_SCOPE,
      client_id: 'kilo-web',
      org: organizationId,
      amr: ['sso'],
    };
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    readInteractiveOrganizationAccess.mockImplementation(
      async (_db: unknown, params: { ssoOrganizationId?: string }) =>
        params.ssoOrganizationId === undefined || params.ssoOrganizationId === 'org_target'
          ? 'admitted'
          : 'sso_required'
    );

    const mismatched = await request(await fixture.mint({ ...claims, sso_org: 'org_other' }), {
      env,
      path: '/api/sessions/active',
    }).response;
    expect(mismatched.status).toBe(403);
    expect(await mismatched.json()).toEqual({ success: false, error: 'sso_required' });
    expect(readInteractiveOrganizationAccess).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: 'usr_123',
      organizationId,
      amr: ['sso'],
      tokenOrganizationId: organizationId,
      ssoOrganizationId: 'org_other',
    });

    const matching = await request(await fixture.mint({ ...claims, sso_org: 'org_target' }), {
      env,
      path: '/api/sessions/active',
    }).response;
    expect(matching.status).toBe(200);

    const legacy = await request(await fixture.mint(claims), {
      env,
      path: '/api/sessions/active',
    }).response;
    expect(legacy.status).toBe(200);
    expect(readInteractiveOrganizationAccess).toHaveBeenLastCalledWith(expect.anything(), {
      kiloUserId: 'usr_123',
      organizationId,
      amr: ['sso'],
      tokenOrganizationId: organizationId,
    });
  });

  it.each(['/api/user/web-ticket', '/api/user/web-subscription-ticket'])(
    'admits the right live.connect client at the %s relay ticket mint and preserves legacy tickets',
    async path => {
      const fixture = await (connectFixture ??= createUtsFixture('production'));
      const env = {
        ...makeEnv(TEST_JWT_SECRET),
        WORKER_ENV: 'production',
        UTS_FEED: fixture.feed,
      };
      userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });

      const liveConnect = await fixture.mint({
        aud: SESSION_INGEST_AUDIENCE,
        sub: 'usr_123',
        client_id: 'kilo-web',
        scope: 'session-ingest:live.connect',
      });
      const minted = await request(liveConnect, {
        env,
        path,
        method: 'POST',
      }).response;
      expect(minted.status).toBe(200);
      expect(await minted.json()).toMatchObject({
        user_id: 'usr_123',
        utsSession: { sid: expect.any(String) },
      });

      const cliConnect = await fixture.mint({
        aud: SESSION_INGEST_AUDIENCE,
        sub: 'usr_123',
        scope: 'session-ingest:live.connect',
      });
      const cliSocket = await request(null, {
        env,
        path: '/api/user/cli',
        websocket: true,
        query: `?token=${cliConnect}`,
      }).response;
      expect(cliSocket.status).toBe(200);
      expect(await cliSocket.json()).toMatchObject({ user_id: 'usr_123' });

      const cliTicket = await request(cliConnect, {
        env,
        path,
        method: 'POST',
      }).response;
      expect(cliTicket.status).toBe(403);

      // Another session-ingest scope is not this route, and a legacy bearer keeps its arm.
      const other = await fixture.mint({
        aud: SESSION_INGEST_AUDIENCE,
        sub: 'usr_123',
        client_id: 'kilo-web',
        scope: 'session-ingest:sessions.read',
      });
      const wrongScope = await request(other, { env, path, method: 'POST' }).response;
      expect(wrongScope.status).toBe(403);
      const legacy = await signUserToken('pepper-current');
      const legacyTicket = await request(legacy, {
        env,
        path,
        method: 'POST',
      }).response;
      expect(legacyTicket.status).toBe(200);
    }
  );

  it('records interactive SSO proof on a live.connect ticket mint only with SSO amr', async () => {
    const fixture = await (connectFixture ??= createUtsFixture('production'));
    const env = {
      ...makeEnv(TEST_JWT_SECRET),
      WORKER_ENV: 'production',
      UTS_FEED: fixture.feed,
    };
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const baseClaims = {
      aud: SESSION_INGEST_AUDIENCE,
      sub: 'usr_123',
      client_id: 'kilo-web',
      scope: 'session-ingest:live.connect',
    };

    const authenticated = await request(
      await fixture.mint({ ...baseClaims, amr: ['sso'], sso_org: 'org_workos_match' }),
      { env, path: '/api/user/web-ticket', method: 'POST' }
    ).response;
    expect(authenticated.status).toBe(200);
    expect(await authenticated.json()).toMatchObject({
      grantSsoAuthenticated: true,
      grantSsoOrganizationId: 'org_workos_match',
    });

    const plain = await request(await fixture.mint(baseClaims), {
      env,
      path: '/api/user/web-ticket',
      method: 'POST',
    }).response;
    const plainBody = (await plain.json()) as Record<string, unknown>;
    expect(plainBody).not.toHaveProperty('grantSsoAuthenticated');
    expect(plainBody).not.toHaveProperty('grantSsoOrganizationId');

    const withoutSso = await request(
      await fixture.mint({ ...baseClaims, amr: ['pwd'], sso_org: 'org_workos_other' }),
      { env, path: '/api/user/web-ticket', method: 'POST' }
    ).response;
    const withoutSsoBody = (await withoutSso.json()) as Record<string, unknown>;
    expect(withoutSsoBody).not.toHaveProperty('grantSsoAuthenticated');
    expect(withoutSsoBody).not.toHaveProperty('grantSsoOrganizationId');

    const legacyAmr = await request(await fixture.mint({ ...baseClaims, amr: ['sso'] }), {
      env,
      path: '/api/user/web-ticket',
      method: 'POST',
    }).response;
    expect(legacyAmr.status).toBe(200);
    const legacyAmrBody = (await legacyAmr.json()) as Record<string, unknown>;
    expect(legacyAmrBody).toMatchObject({ grantSsoAuthenticated: true });
    expect(legacyAmrBody).not.toHaveProperty('grantSsoOrganizationId');

    const malformedOrg = await request(
      await fixture.mint({ ...baseClaims, amr: ['sso'], sso_org: ' org_workos_match ' }),
      { env, path: '/api/user/web-ticket', method: 'POST' }
    ).response;
    expect(malformedOrg.status).toBe(401);
    expect(malformedOrg.headers.get('cache-control')).toBe('no-store');
  });

  it('records relay grant SSO sibling claims on an internal-service mint credential', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const now = Math.floor(Date.now() / 1000);
    const relayGrant = { sid: crypto.randomUUID(), issuedAt: now - 5, expiresAt: now + 300 };
    const { token } = await signModernKiloToken({
      userId: 'usr_123',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 300,
      audience: SESSION_INGEST_AUDIENCE,
      tokenPurpose: 'internal-service',
      credentialExchange: false,
      extra: {
        relayGrant,
        relayGrantKid: 'uts-token-00-fixture',
        relayGrantSsoAuthenticated: true,
        relayGrantSsoOrganizationId: 'org_workos_match',
      },
    });
    const minted = await request(token, {
      path: '/api/user/web-ticket',
      method: 'POST',
    }).response;
    expect(minted.status).toBe(200);
    expect(await minted.json()).toMatchObject({
      utsSession: { ...relayGrant, kid: 'uts-token-00-fixture' },
      grantSsoAuthenticated: true,
      grantSsoOrganizationId: 'org_workos_match',
    });

    const misplacedOrg = await new SignJWT({
      version: 3,
      kiloUserId: 'usr_123',
      aud: SESSION_INGEST_AUDIENCE,
      tokenPurpose: 'internal-service',
      credentialExchange: false,
      relayGrant,
      relayGrantSsoOrganizationId: 'org_workos_match',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(new TextEncoder().encode(TEST_JWT_SECRET));
    expect(
      (
        await request(misplacedOrg, {
          path: '/api/user/web-ticket',
          method: 'POST',
        }).response
      ).status
    ).toBe(401);

    const nonInternal = await new SignJWT({
      version: 3,
      kiloUserId: 'usr_123',
      relayGrantSsoAuthenticated: true,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(new TextEncoder().encode(TEST_JWT_SECRET));
    expect(
      (
        await request(nonInternal, {
          path: '/api/user/web-ticket',
          method: 'POST',
        }).response
      ).status
    ).toBe(401);
  });

  it.each(['/api/user/web-ticket', '/api/user/web-subscription-ticket'])(
    'records the verified grant a signed Web mint credential names on %s, and refuses one without that purpose',
    async path => {
      userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
      const now = Math.floor(Date.now() / 1000);
      const relayGrant = { sid: crypto.randomUUID(), issuedAt: now - 5, expiresAt: now + 300 };
      const relayGrantKid = 'uts-token-00-fixture';
      const { token } = await signModernKiloToken({
        userId: 'usr_123',
        secret: TEST_JWT_SECRET,
        expiresInSeconds: 300,
        audience: SESSION_INGEST_AUDIENCE,
        tokenPurpose: 'internal-service',
        credentialExchange: false,
        extra: { relayGrant, relayGrantKid },
      });
      const minted = await request(token, { path, method: 'POST' }).response;
      expect(minted.status).toBe(200);
      expect(await minted.json()).toEqual({
        user_id: 'usr_123',
        utsSession: { ...relayGrant, kid: relayGrantKid },
      });

      // A grant claim on a credential that is not Web's internal mint credential is refused.
      const unscoped = await new SignJWT({ version: 3, kiloUserId: 'usr_123', relayGrant })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt(now)
        .setExpirationTime(now + 300)
        .sign(new TextEncoder().encode(TEST_JWT_SECRET));
      expect((await request(unscoped, { path, method: 'POST' }).response).status).toBe(401);

      // An internal credential without a grant keeps the bare legacy ticket arm.
      const bare = await request(await signModernInternalToken(SESSION_INGEST_AUDIENCE), {
        path,
        method: 'POST',
      }).response;
      expect(await bare.json()).toEqual({ user_id: 'usr_123', utsSession: null });
    }
  );

  it('keeps the legacy internal-service bearer on the instances route', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const env = makeEnv(TEST_JWT_SECRET);
    const legacy = await signUserToken('pepper-current');
    const legacyRoster = await request(legacy, { env, path: '/api/instances/active' }).response;
    expect(legacyRoster.status).toBe(200);
    expect(await legacyRoster.json()).toEqual({ user_id: 'usr_123', instances: [] });
  });

  it('returns a retryable 503 when the STS read fails', async () => {
    const token = await signUserToken('pepper-current');
    const env = makeEnv(TEST_JWT_SECRET);
    env.STS = { getBundle: async () => ({ status: 'denied', reason: 'identity_rejected' }) };

    const res = await makeApp().fetch(
      new Request('http://local/api/me', { headers: { Authorization: `Bearer ${token}` } }),
      env
    );

    expect(res.status).toBe(503);
  });

  it('returns a retryable 503 when the database fails', async () => {
    dbState.fails = true;
    const token = await signUserToken('pepper-current');

    const res = await makeApp().fetch(
      new Request('http://local/api/me', { headers: { Authorization: `Bearer ${token}` } }),
      makeEnv(TEST_JWT_SECRET)
    );

    expect(res.status).toBe(503);
    // A plain driver error is not a retryable transport fault.
    expect(dbState.queries).toBe(1);
  });

  it('repeats a terminated connection on the account read instead of answering 503', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    // The driver reports a dropped socket as a message only.
    dbState.accountFailures.push(new Error('Connection terminated unexpectedly'));
    const token = await signUserToken('pepper-current');

    const res = await makeApp().fetch(
      new Request('http://local/api/me', { headers: { Authorization: `Bearer ${token}` } }),
      makeEnv(TEST_JWT_SECRET)
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user_id: 'usr_123' });
    expect(dbState.queries).toBe(2);
  });

  it('repeats a terminated connection on the signed-token account read', async () => {
    const fixture = await (developmentFixture ??= createUtsFixture());
    const env: TestEnv = {
      ...makeEnv(null),
      WORKER_ENV: 'development',
      UTS_FEED: fixture.feed,
    };
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    dbState.accountFailures.push(new Error('Connection terminated unexpectedly'));
    const token = await fixture.mint({
      aud: SESSION_INGEST_AUDIENCE,
      sub: 'usr_123',
      scope: 'session-ingest:sessions.read',
    });

    const res = await request(token, { env }).response;

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user_id: 'usr_123' });
    expect(dbState.queries).toBe(2);
  });

  it('keeps the 503 without a repeat when the account read fails with a query fault', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    dbState.accountFailures.push(
      failedAccountQuery(
        Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })
      )
    );
    const token = await signUserToken('pepper-current');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const res = await makeApp().fetch(
        new Request('http://local/api/me', { headers: { Authorization: `Bearer ${token}` } }),
        makeEnv(TEST_JWT_SECRET)
      );

      expect(res.status).toBe(503);
      expect(dbState.queries).toBe(1);
      // The database read reports itself with safe fields. The legacy catch does not repeat it,
      // so the Drizzle message, which quotes SQL and bound parameters, never reaches the log.
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith({
        event: 'db_operation_failed',
        operation: 'kilo_user_pepper_read',
        attempt: 1,
        errorClass: 'DrizzleQueryError',
        sqlState: '57014',
        reason: 'statement_timeout',
      });
      const logged = JSON.stringify(log.mock.calls);
      expect(logged).not.toContain('api_token_pepper');
      expect(logged).not.toContain('usr_123');
      expect(logged).not.toContain('Auth infrastructure failure');
    } finally {
      log.mockRestore();
    }
  });

  it('rejects missing Authorization header', async () => {
    const res = await makeApp().fetch(new Request('http://local/api/me'), makeEnv(TEST_JWT_SECRET));
    expect(res.status).toBe(401);
  });

  it('accepts a token with the current pepper for an active account', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const token = await signUserToken('pepper-current');

    const res = await makeApp().fetch(
      new Request('http://local/api/me', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      makeEnv(TEST_JWT_SECRET)
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user_id: 'usr_123' });
  });

  it('accepts a device token only while its device session is active', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const token = await signDeviceUserToken('pepper-current');

    const res = await makeApp().fetch(
      new Request('http://local/api/me', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      makeEnv(TEST_JWT_SECRET)
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      user_id: 'usr_123',
      device_session_id: '11111111-1111-4111-8111-111111111111',
    });
    // The account row and the device session share one connection and one query.
    expect(getWorkerDbMock).toHaveBeenCalledTimes(1);
    expect(dbState.queries).toBe(1);
  });

  it('repeats a device bearer read once after a dropped connection', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    dbState.accountFailures.push(failedAccountQuery({ code: 'ECONNRESET' }));
    const token = await signDeviceUserToken('pepper-current');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = await makeApp().fetch(
        new Request('http://local/api/me', {
          headers: { Authorization: `Bearer ${token}` },
        }),
        makeEnv(TEST_JWT_SECRET)
      );

      expect(res.status).toBe(200);
      expect(getWorkerDbMock).toHaveBeenCalledTimes(2);
      expect(dbState.queries).toBe(2);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'db_operation_retry', operation: 'kilo_user_pepper_read' })
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('rejects a device token after its device session is revoked', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    dbState.deviceActive = false;
    const token = await signDeviceUserToken('pepper-current');

    const res = await makeApp().fetch(
      new Request('http://local/api/me', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      makeEnv(TEST_JWT_SECRET)
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ success: false, error: 'Invalid or expired token' });
    expect(dbState.downstreamCalls).toBe(0);
  });

  it('returns a retryable 503 when the device-session lookup fails', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    dbState.deviceFails = true;
    const token = await signDeviceUserToken('pepper-current');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await makeApp().fetch(
        new Request('http://local/api/me', {
          headers: { Authorization: `Bearer ${token}` },
        }),
        makeEnv(TEST_JWT_SECRET)
      );

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        success: false,
        error: 'Service temporarily unavailable',
      });
      expect(log).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'device_session_check_failed',
          receiver: 'session-ingest',
          stage: 'legacy_auth',
        })
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain('Auth infrastructure failure');
    } finally {
      log.mockRestore();
    }
  });

  it('forwards the device session from a web ticket to the request context', async () => {
    const ticketStore = makeTicketStore();
    const deviceSessionId = '22222222-2222-4222-8222-222222222222';
    const ticket = await ticketStore.mint('usr_123', Date.now() + 60_000, deviceSessionId);

    const res = await makeApp().fetch(
      new Request(`http://local/api/user/web?ticket=${ticket}`, {
        headers: { Upgrade: 'websocket' },
      }),
      makeEnv(TEST_JWT_SECRET, ticketStore)
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      user_id: 'usr_123',
      device_session_id: deviceSessionId,
    });
  });

  it('logs a temporary device lookup failure as a retryable refusal', async () => {
    const tickets = makeTicketStore();
    const ticket = await tickets.mint(
      'usr_123',
      Date.now() + 60_000,
      '22222222-2222-4222-8222-222222222222'
    );
    const connect = () =>
      makeApp().fetch(
        new Request(`http://local/api/user/web?ticket=${ticket}`, {
          headers: { Upgrade: 'websocket' },
        }),
        makeEnv(TEST_JWT_SECRET, tickets)
      );

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      dbState.deviceFails = true;
      expect((await connect()).status).toBe(503);
      expect(dbState.downstreamCalls).toBe(0);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'device_session_check_failed',
          receiver: 'session-ingest',
          stage: 'ticket_redeem',
        })
      );
    } finally {
      log.mockRestore();
    }
  });

  it('refuses and consumes a web ticket for an inactive device session', async () => {
    const tickets = makeTicketStore();
    const ticket = await tickets.mint(
      'usr_123',
      Date.now() + 60_000,
      '22222222-2222-4222-8222-222222222222'
    );
    const connect = () =>
      makeApp().fetch(
        new Request(`http://local/api/user/web?ticket=${ticket}`, {
          headers: { Upgrade: 'websocket' },
        }),
        makeEnv(TEST_JWT_SECRET, tickets)
      );
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    dbState.deviceActive = false;
    try {
      expect((await connect()).status).toBe(401);
      expect(log).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'device_session_revoked',
          receiver: 'session-ingest',
          stage: 'ticket_redeem',
        })
      );
    } finally {
      log.mockRestore();
    }
    dbState.deviceActive = true;
    expect((await connect()).status).toBe(401);
    expect(dbState.downstreamCalls).toBe(0);
  });

  it('requires a proxy attestation for a cloud-agent-next runtime bearer after pepper validation', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const token = await signCloudAgentRuntimeToken();

    const missingProof = await request(token).response;
    expect(missingProof.status).toBe(401);
    await expect(missingProof.json()).resolves.toEqual({
      success: false,
      error: 'Invalid runtime proxy attestation',
    });
    const proof = await issueRuntimeProxyAttestation({
      secret: TEST_JWT_SECRET,
      audience: SESSION_INGEST_AUDIENCE,
      userId: 'usr_123',
      authorizationId: '11111111-1111-4111-8111-111111111111',
      resourceId: 'agent_123',
      bearer: token,
    });
    expect((await request(token, { runtimeProxyAttestation: proof }).response).status).toBe(200);
  });

  it.each([
    [
      'rejects',
      async (env: TestEnv) => {
        env.STS = { getBundle: async () => ({ status: 'denied', reason: 'identity_rejected' }) };
      },
    ],
    [
      'returns no secret',
      async (env: TestEnv) => {
        env.STS = testSts({});
      },
    ],
  ])(
    'returns sanitized retryable 503 when the runtime attestation secret lookup %s',
    async (_name, alter) => {
      userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
      const env = makeEnv(TEST_JWT_SECRET);
      await alter(env);

      const response = await request(await signCloudAgentRuntimeToken(), { env }).response;

      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({
        success: false,
        error: 'Service temporarily unavailable',
      });
    }
  );

  it('rejects a stale pepper even when the user exists', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const token = await signUserToken('pepper-stale');

    const res = await makeApp().fetch(
      new Request('http://local/api/me', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      makeEnv(TEST_JWT_SECRET)
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ success: false, error: 'Invalid or expired token' });
  });

  it('rejects a blocked account', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: 'manual block' });
    const token = await signUserToken('pepper-current');

    const res = await makeApp().fetch(
      new Request('http://local/api/me', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      makeEnv(TEST_JWT_SECRET)
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ success: false, error: 'Invalid or expired token' });
  });

  it('accepts an internal token (no pepper) for an active account', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const token = await signInternalToken();

    const res = await makeApp().fetch(
      new Request('http://local/api/me', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      makeEnv(TEST_JWT_SECRET)
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user_id: 'usr_123' });
  });

  it('rejects a long-lived token without a pepper claim after a pepper rotation', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-rotated', blockedReason: null });
    const { token } = await signKiloToken({
      userId: 'usr_123',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 30 * 24 * 60 * 60,
    });

    const res = await makeApp().fetch(
      new Request('http://local/api/me', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      makeEnv(TEST_JWT_SECRET)
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ success: false, error: 'Invalid or expired token' });
  });

  it('rejects an internal token (no pepper) for a blocked account', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: 'manual block' });
    const token = await signInternalToken();

    const res = await makeApp().fetch(
      new Request('http://local/api/me', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      makeEnv(TEST_JWT_SECRET)
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ success: false, error: 'Invalid or expired token' });
  });

  it('reads ?token= on a websocket upgrade to /api/user/cli', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const token = await signUserToken('pepper-current');

    const res = await makeApp().fetch(
      new Request(`http://local/api/user/cli?token=${token}`, {
        headers: { Upgrade: 'websocket' },
      }),
      makeEnv(TEST_JWT_SECRET)
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user_id: 'usr_123' });
  });

  it('does not read ?token= on a websocket upgrade to /api/user/web', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const token = await signUserToken('pepper-current');

    const res = await makeApp().fetch(
      new Request(`http://local/api/user/web?token=${token}`, {
        headers: { Upgrade: 'websocket' },
      }),
      makeEnv(TEST_JWT_SECRET)
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      success: false,
      error: 'Missing or invalid ticket',
    });
  });

  it('rejects a raw bearer on a websocket upgrade to /api/user/web', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const token = await signUserToken('pepper-current');

    const res = await makeApp().fetch(
      new Request('http://local/api/user/web', {
        headers: { Upgrade: 'websocket', Authorization: `Bearer ${token}` },
      }),
      makeEnv(TEST_JWT_SECRET)
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      success: false,
      error: 'Missing or invalid ticket',
    });
  });

  it('accepts a fresh ticket on a websocket upgrade to /api/user/web', async () => {
    const ticketStore = makeTicketStore();
    const ticket = await ticketStore.mint('usr_123', Date.now() + 60_000);

    const res = await makeApp().fetch(
      new Request(`http://local/api/user/web?ticket=${ticket}`, {
        headers: { Upgrade: 'websocket' },
      }),
      makeEnv(TEST_JWT_SECRET, ticketStore)
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user_id: 'usr_123' });
  });

  it('rechecks a UTS-bound ticket grant against the live feed at redemption', async () => {
    const fixture = await (developmentFixture ??= createUtsFixture());
    const ticketStore = makeTicketStore();
    const env = {
      ...makeEnv(TEST_JWT_SECRET, ticketStore),
      WORKER_ENV: 'development',
      UTS_FEED: fixture.feed,
    };
    const session = {
      sub: 'usr_123',
      sid: crypto.randomUUID(),
      issuedAt: Math.floor(Date.now() / 1000) - 60,
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    };
    const ticket = await ticketStore.mint('usr_123', Date.now() + 60_000, session);

    const res = await makeApp().fetch(
      new Request(`http://local/api/user/web?ticket=${ticket}`, {
        headers: { Upgrade: 'websocket' },
      }),
      env
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user_id: 'usr_123' });
  });

  it('rechecks a UTS-bound ticket and its device session concurrently', async () => {
    const fixture = await (developmentFixture ??= createUtsFixture());
    const ticketStore = makeTicketStore();
    const deviceSessionId = '22222222-2222-4222-8222-222222222222';
    let deviceStarted = false;
    let feedSawDeviceStarted = false;
    dbState.onDeviceQuery = () => {
      deviceStarted = true;
    };
    const feed: UtsFeedBinding = {
      head: async () => {
        feedSawDeviceStarted ||= deviceStarted;
        return fixture.feed.head();
      },
      list: async hash => {
        feedSawDeviceStarted ||= deviceStarted;
        return fixture.feed.list(hash);
      },
      bootstrap: async () => {
        feedSawDeviceStarted ||= deviceStarted;
        return fixture.feed.bootstrap();
      },
      jwks: async () => {
        feedSawDeviceStarted ||= deviceStarted;
        return fixture.feed.jwks();
      },
    };
    const env = {
      ...makeEnv(TEST_JWT_SECRET, ticketStore),
      WORKER_ENV: 'development',
      UTS_FEED: feed,
    };
    const session = {
      sub: 'usr_123',
      sid: crypto.randomUUID(),
      issuedAt: Math.floor(Date.now() / 1000) - 60,
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    };
    const ticket = await ticketStore.mint('usr_123', Date.now() + 60_000, session, deviceSessionId);

    const res = await makeApp().fetch(
      new Request(`http://local/api/user/web?ticket=${ticket}`, {
        headers: { Upgrade: 'websocket' },
      }),
      env
    );

    expect(res.status).toBe(200);
    expect(feedSawDeviceStarted).toBe(true);
  });

  it('keeps a UTS feed refusal ahead of a failing device-session check', async () => {
    const fixture = await (developmentFixture ??= createUtsFixture());
    const ticketStore = makeTicketStore();
    const deviceSessionId = '22222222-2222-4222-8222-222222222222';
    const env = {
      ...makeEnv(TEST_JWT_SECRET, ticketStore),
      WORKER_ENV: 'development',
      UTS_FEED: fixture.feed,
    };
    const ticket = await ticketStore.mint(
      'usr_123',
      Date.now() + 60_000,
      {
        sub: 'usr_123',
        sid: FIXTURE_REVOKED_SESSION,
        issuedAt: Math.floor(Date.now() / 1000) - 60,
        expiresAt: Math.floor(Date.now() / 1000) + 600,
      },
      deviceSessionId
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pending: Promise<unknown>[] = [];
    const executionCtx = {
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    dbState.deviceFails = true;
    try {
      const res = await makeApp().fetch(
        new Request(`http://local/api/user/web?ticket=${ticket}`, {
          headers: { Upgrade: 'websocket' },
        }),
        env,
        executionCtx
      );
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ success: false, error: 'Invalid or expired ticket' });
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'session_ingest_relay_ticket_refused' })
      );
      expect(pending.length).toBeGreaterThan(0);
      await Promise.all(pending);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'device_session_check_failed',
          receiver: 'session-ingest',
          stage: 'ticket_redeem',
        })
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain('connection refused');
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it('attributes a device-session lookup that fails after a UTS feed refusal', async () => {
    const fixture = await (developmentFixture ??= createUtsFixture());
    const ticketStore = makeTicketStore();
    const deviceSessionId = '22222222-2222-4222-8222-222222222222';
    const env = {
      ...makeEnv(TEST_JWT_SECRET, ticketStore),
      WORKER_ENV: 'development',
      UTS_FEED: fixture.feed,
    };
    const ticket = await ticketStore.mint(
      'usr_123',
      Date.now() + 60_000,
      {
        sub: 'usr_123',
        sid: FIXTURE_REVOKED_SESSION,
        issuedAt: Math.floor(Date.now() / 1000) - 60,
        expiresAt: Math.floor(Date.now() / 1000) + 600,
      },
      deviceSessionId
    );
    let releaseDeviceQuery!: () => void;
    dbState.deviceQueryGate = new Promise<void>(resolve => {
      releaseDeviceQuery = resolve;
    });
    dbState.deviceFails = true;
    const pending: Promise<unknown>[] = [];
    const executionCtx = {
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = await makeApp().fetch(
        new Request(`http://local/api/user/web?ticket=${ticket}`, {
          headers: { Upgrade: 'websocket' },
        }),
        env,
        executionCtx
      );
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ success: false, error: 'Invalid or expired ticket' });
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'session_ingest_relay_ticket_refused' })
      );
      expect(log).not.toHaveBeenCalled();
      releaseDeviceQuery();
      await Promise.all(pending);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'device_session_check_failed',
          receiver: 'session-ingest',
          stage: 'ticket_redeem',
        })
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain('connection refused');
    } finally {
      releaseDeviceQuery();
      log.mockRestore();
      warn.mockRestore();
      dbState.deviceQueryGate = null;
    }
  });

  it('refuses a UTS-bound ticket whose grant the feed revoked before redemption', async () => {
    const fixture = await (developmentFixture ??= createUtsFixture());
    const ticketStore = makeTicketStore();
    const env = {
      ...makeEnv(TEST_JWT_SECRET, ticketStore),
      WORKER_ENV: 'development',
      UTS_FEED: fixture.feed,
    };
    const ticket = await ticketStore.mint('usr_123', Date.now() + 60_000, {
      sub: 'usr_123',
      sid: FIXTURE_REVOKED_SESSION,
      issuedAt: Math.floor(Date.now() / 1000) - 60,
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    });

    const res = await makeApp().fetch(
      new Request(`http://local/api/user/web?ticket=${ticket}`, {
        headers: { Upgrade: 'websocket' },
      }),
      env
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ success: false, error: 'Invalid or expired ticket' });
  });

  it('redeems a fresh keyed ticket and refuses one after its signing key is revoked', async () => {
    const fixture = await (developmentFixture ??= createUtsFixture());
    const ticketStore = makeTicketStore();
    const env = {
      ...makeEnv(TEST_JWT_SECRET, ticketStore),
      WORKER_ENV: fixture.environment,
      UTS_FEED: fixture.feed,
    };
    const { kid } = decodeProtectedHeader(
      await fixture.mint({ aud: 'session-ingest', scope: 'session-ingest:live.connect' })
    );
    const now = Math.floor(Date.now() / 1000);
    const session = {
      sub: 'usr_123',
      sid: crypto.randomUUID(),
      issuedAt: now,
      expiresAt: now + 60,
      kid,
    };
    const redeem = async () => {
      const ticket = await ticketStore.mint(session.sub, Date.now() + 60_000, session);
      return makeApp().fetch(
        new Request('http://local/api/user/web?ticket=' + ticket, {
          headers: { Upgrade: 'websocket' },
        }),
        env
      );
    };
    if (!kid) throw new Error('Missing fixture signing key');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    try {
      expect((await redeem()).status).toBe(200);
      await fixture.setRevokedKids([kid]);
      clock.mockReturnValue((now + 1) * 1000);
      const refused = await redeem();
      expect(refused.status).toBe(401);
      expect(await refused.json()).toEqual({ success: false, error: 'Invalid or expired ticket' });
    } finally {
      clock.mockRestore();
      await fixture.setRevokedKids([]);
    }
  });

  it('never reads the UTS feed for a legacy ticket', async () => {
    const ticketStore = makeTicketStore();
    const env: TestEnv = {
      ...makeEnv(TEST_JWT_SECRET, ticketStore),
      get UTS_FEED(): UtsFeedBinding {
        throw new Error('a legacy ticket has no grant to recheck');
      },
    };
    const ticket = await ticketStore.mint('usr_123', Date.now() + 60_000);

    const res = await makeApp().fetch(
      new Request(`http://local/api/user/web?ticket=${ticket}`, {
        headers: { Upgrade: 'websocket' },
      }),
      env
    );

    expect(res.status).toBe(200);
  });

  it('rejects a replay of the same ticket on /api/user/web', async () => {
    const ticketStore = makeTicketStore();
    const ticket = await ticketStore.mint('usr_123', Date.now() + 60_000);

    const first = await makeApp().fetch(
      new Request(`http://local/api/user/web?ticket=${ticket}`, {
        headers: { Upgrade: 'websocket' },
      }),
      makeEnv(TEST_JWT_SECRET, ticketStore)
    );
    expect(first.status).toBe(200);

    const replay = await makeApp().fetch(
      new Request(`http://local/api/user/web?ticket=${ticket}`, {
        headers: { Upgrade: 'websocket' },
      }),
      makeEnv(TEST_JWT_SECRET, ticketStore)
    );

    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({
      success: false,
      error: 'Invalid or expired ticket',
    });
  });

  it('rejects an expired ticket on /api/user/web', async () => {
    const ticketStore = makeTicketStore();
    const ticket = await ticketStore.mint('usr_123', Date.now() - 1);
    const env = makeEnv(TEST_JWT_SECRET, ticketStore);
    env.STS = {
      getBundle: async () => {
        throw new Error('STS must not be read for an expired ticket');
      },
    };

    const res = await makeApp().fetch(
      new Request(`http://local/api/user/web?ticket=${ticket}`, {
        headers: { Upgrade: 'websocket' },
      }),
      env
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      success: false,
      error: 'Invalid or expired ticket',
    });
  });

  it('rejects a ticket with the wrong secret and burns it on /api/user/web', async () => {
    const ticketStore = makeTicketStore();
    const ticket = await ticketStore.mint('usr_123', Date.now() + 60_000);
    const [prefix] = ticket.split('.');

    const forged = await makeApp().fetch(
      new Request(`http://local/api/user/web?ticket=${prefix}.${crypto.randomUUID()}`, {
        headers: { Upgrade: 'websocket' },
      }),
      makeEnv(TEST_JWT_SECRET, ticketStore)
    );
    const original = await makeApp().fetch(
      new Request(`http://local/api/user/web?ticket=${ticket}`, {
        headers: { Upgrade: 'websocket' },
      }),
      makeEnv(TEST_JWT_SECRET, ticketStore)
    );

    expect(forged.status).toBe(401);
    expect(original.status).toBe(401);
  });

  it('rejects a forged-MAC ticket without touching the connection ticket object', async () => {
    const ticketStore = makeTicketStore();
    const idFromString = vi.fn(ticketStore.namespace.idFromString);
    const get = vi.spyOn(ticketStore.namespace, 'get');
    const env = makeEnv(TEST_JWT_SECRET, ticketStore);
    env.CONNECTION_TICKET_DO = { ...ticketStore.namespace, idFromString, get };

    const res = await makeApp().fetch(
      new Request(
        `http://local/api/user/web?ticket=${await signConnectionTicket(
          'wrong-secret',
          'a'.repeat(64),
          Date.now() + 60_000
        )}.${crypto.randomUUID()}`,
        { headers: { Upgrade: 'websocket' } }
      ),
      env
    );

    expect(res.status).toBe(401);
    expect(idFromString).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it('rejects a malformed ticket before reading STS secrets', async () => {
    const ticketStore = makeTicketStore();
    const idFromString = vi.fn(ticketStore.namespace.idFromString);
    const env = makeEnv(TEST_JWT_SECRET, ticketStore);
    env.CONNECTION_TICKET_DO = { ...ticketStore.namespace, idFromString };
    env.STS = {
      getBundle: async () => {
        throw new Error('STS must not be read for a malformed ticket');
      },
    };

    const res = await makeApp().fetch(
      new Request(`http://local/api/user/web?ticket=${'a'.repeat(64)}.secret`, {
        headers: { Upgrade: 'websocket' },
      }),
      env
    );

    expect(res.status).toBe(401);
    expect(idFromString).not.toHaveBeenCalled();
  });

  it('answers retryable without touching the connection ticket object when the signing secret is unavailable', async () => {
    const ticketStore = makeTicketStore();
    const ticket = await ticketStore.mint('usr_123', Date.now() + 60_000);
    const idFromString = vi.fn(ticketStore.namespace.idFromString);
    const get = vi.spyOn(ticketStore.namespace, 'get');
    const env = makeEnv(TEST_JWT_SECRET, ticketStore);
    env.CONNECTION_TICKET_DO = { ...ticketStore.namespace, idFromString, get };
    env.STS = {
      getBundle: async () => ({ status: 'denied', reason: 'identity_rejected' }),
    };

    const res = await makeApp().fetch(
      new Request(`http://local/api/user/web?ticket=${ticket}`, {
        headers: { Upgrade: 'websocket' },
      }),
      env
    );

    expect(res.status).toBe(503);
    expect(idFromString).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  // Guard coverage for the ticket format lives in connection-ticket.test.ts.
  // This case only checks that a legacy UUID ticket from a pre-deploy mint
  // still gets the middleware's 401.
  it('rejects a legacy UUID ticket on /api/user/web', async () => {
    const res = await makeApp().fetch(
      new Request(`http://local/api/user/web?ticket=${crypto.randomUUID()}`, {
        headers: { Upgrade: 'websocket' },
      }),
      makeEnv(TEST_JWT_SECRET)
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      success: false,
      error: 'Invalid or expired ticket',
    });
  });

  it('rejects session-ingest user-deletion audience tokens on non-delete routes', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: 'deleted' });
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ version: 3, kiloUserId: 'usr_123' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .setAudience(SESSION_INGEST_USER_DELETION_AUDIENCE)
      .sign(new TextEncoder().encode(TEST_JWT_SECRET));

    const res = await makeApp().fetch(
      new Request('http://local/api/me', { headers: { Authorization: `Bearer ${token}` } }),
      makeEnv(TEST_JWT_SECRET)
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      success: false,
      error: 'Deletion token cannot be used for this request',
    });
  });

  it('accepts session-ingest user-deletion audience tokens on leaf session DELETE', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: 'deleted' });
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ version: 3, kiloUserId: 'usr_123' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .setAudience(SESSION_INGEST_USER_DELETION_AUDIENCE)
      .sign(new TextEncoder().encode(TEST_JWT_SECRET));

    const res = await makeApp().fetch(
      new Request('http://local/api/session/ses_abc', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      }),
      makeEnv(TEST_JWT_SECRET)
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user_id: 'usr_123', deletionAudience: true });
  });

  it('accepts modern internal-service assertions only for their allowed account state and route', async () => {
    const generic = await signModernInternalToken(SESSION_INGEST_AUDIENCE);
    const deletion = await signModernInternalToken(SESSION_INGEST_USER_DELETION_AUDIENCE);

    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const genericResponse = await request(generic, {
      path: '/api/session/ses_abc',
      method: 'DELETE',
    }).response;
    expect(genericResponse.status).toBe(200);
    expect(await genericResponse.json()).toEqual({ user_id: 'usr_123', deletionAudience: false });

    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: 'deleted' });
    expect((await request(generic).response).status).toBe(401);

    const deletionResponse = await request(deletion, {
      path: '/api/session/ses_abc',
      method: 'DELETE',
    }).response;
    expect(deletionResponse.status).toBe(200);
    expect(await deletionResponse.json()).toEqual({ user_id: 'usr_123', deletionAudience: true });
  });

  it('rejects a token bound to a different audience', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      version: 3,
      kiloUserId: 'usr_123',
      apiTokenPepper: 'pepper-current',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .setAudience('user-data-export')
      .sign(new TextEncoder().encode(TEST_JWT_SECRET));

    const res = await makeApp().fetch(
      new Request('http://local/api/me', { headers: { Authorization: `Bearer ${token}` } }),
      makeEnv(TEST_JWT_SECRET)
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ success: false, error: 'Invalid or expired token' });
  });

  it.each([
    ['a matching string audience', () => signAudienceToken(SESSION_INGEST_AUDIENCE)],
    ['a matching array audience', () => signAudienceToken([SESSION_INGEST_AUDIENCE, 'other'])],
    [
      'a legacy app-builder token without an environment',
      () =>
        signClaims({
          version: 3,
          kiloUserId: 'usr_123',
          apiTokenPepper: 'pepper-current',
          tokenSource: 'app-builder',
        }),
    ],
    [
      'a legacy cloud-agent token',
      () => signClaims({ version: 3, kiloUserId: 'usr_123', tokenSource: 'cloud-agent' }),
    ],
    ['a legacy internal token without audience', signInternalToken],
    [
      'a resource token with a nonmatching environment',
      () => signAudienceToken(SESSION_INGEST_AUDIENCE, { env: 'development' }),
    ],
  ])('accepts %s through the generic resource branch', async (_name, createToken) => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const { response } = request(await createToken());

    expect((await response).status).toBe(200);
    expect(dbState.queries).toBe(1);
    expect(dbState.downstreamCalls).toBe(1);
  });

  it.each([
    ['foreign audience', () => signAudienceToken('other-service')],
    ['explicit null audience', () => signAudienceToken(null)],
    ['blank audience', () => signAudienceToken('')],
    [
      'duplicate audience array',
      () => signAudienceToken([SESSION_INGEST_AUDIENCE, SESSION_INGEST_AUDIENCE]),
    ],
    ['non-string audience array', () => signAudienceToken([SESSION_INGEST_AUDIENCE, 1])],
    ['empty audience array', () => signAudienceToken([])],
    ['malformed JWT', async () => 'not-a-jwt'],
    [
      'wrong signature',
      () => signAudienceToken(SESSION_INGEST_AUDIENCE).then(token => `${token}x`),
    ],
    [
      'expired JWT',
      () =>
        new SignJWT({ version: 3, kiloUserId: 'usr_123', apiTokenPepper: 'pepper-current' })
          .setProtectedHeader({ alg: 'HS256' })
          .setIssuedAt(Math.floor(Date.now() / 1000) - 120)
          .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
          .setAudience(SESSION_INGEST_AUDIENCE)
          .sign(new TextEncoder().encode(TEST_JWT_SECRET)),
    ],
    [
      'invalid token schema',
      () => signClaims({ version: 2, kiloUserId: 'usr_123', aud: SESSION_INGEST_AUDIENCE }),
    ],
  ])('rejects %s before database or downstream access', async (_name, createToken) => {
    const { response } = request(await createToken());

    expect((await response).status).toBe(401);
    expect(getWorkerDbMock).not.toHaveBeenCalled();
    expect(dbState.queries).toBe(0);
    expect(dbState.downstreamCalls).toBe(0);
  });

  it.each([
    ['current string pepper', 'pepper-current', 'pepper-current', 200],
    ['stale string pepper', 'pepper-stale', 'pepper-current', 401],
    ['null claim against a null current pepper', null, null, 200],
    ['null claim against an absent current pepper', null, undefined, 200],
    ['null claim against a current pepper', null, 'pepper-current', 401],
  ] as const)('enforces %s exactly', async (_name, tokenPepper, currentPepper, status) => {
    userRowByUserId.set('usr_123', { pepper: currentPepper, blockedReason: null });
    const { response } = request(
      await signAudienceToken(SESSION_INGEST_AUDIENCE, { pepper: tokenPepper })
    );

    expect((await response).status).toBe(status);
  });

  it('accepts an absent pepper claim, but rejects missing users and blocked resource users', async () => {
    const internal = await signClaims({
      version: 3,
      kiloUserId: 'usr_123',
      aud: SESSION_INGEST_AUDIENCE,
    });
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    expect((await request(internal).response).status).toBe(200);

    userRowByUserId.clear();
    expect((await request(internal).response).status).toBe(401);
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: 'blocked' });
    expect((await request(internal).response).status).toBe(401);
  });

  it('uses identical resource policy for bearer and CLI websocket query tokens', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const token = await signAudienceToken(SESSION_INGEST_AUDIENCE);

    expect((await request(token).response).status).toBe(200);
    expect(
      (
        await request(null, { path: '/api/user/cli', websocket: true, query: `?token=${token}` })
          .response
      ).status
    ).toBe(200);
    expect(
      (await request(null, { path: '/api/user/cli', query: `?token=${token}` }).response).status
    ).toBe(401);
  });

  // A CLI websocket upgrade closes with 4401 only for a credential that can never
  // become valid. These failures keep their HTTP status so the CLI keeps retrying.
  it.each([
    [
      'the STS read fails',
      (env: TestEnv) => {
        env.STS = { getBundle: async () => ({ status: 'denied', reason: 'identity_rejected' }) };
      },
    ],
    [
      'the secret is missing',
      (env: TestEnv) => {
        env.STS = testSts({});
      },
    ],
    [
      'the database fails',
      () => {
        dbState.fails = true;
      },
    ],
  ])('keeps a retryable 503 on a CLI websocket upgrade when %s', async (_name, alter) => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const env = makeEnv(TEST_JWT_SECRET);
    alter(env);
    const token = await signAudienceToken(SESSION_INGEST_AUDIENCE);

    const response = await request(null, {
      path: '/api/user/cli',
      websocket: true,
      query: `?token=${token}`,
      env,
    }).response;

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'Service temporarily unavailable',
    });
  });

  it('keeps the 403 for a deletion-audience token on a CLI websocket upgrade', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const token = await signModernInternalToken(SESSION_INGEST_USER_DELETION_AUDIENCE);

    const response = await request(null, {
      path: '/api/user/cli',
      websocket: true,
      query: `?token=${token}`,
    }).response;

    expect(response.status).toBe(403);
    expect(dbState.downstreamCalls).toBe(0);
  });

  it('keeps the 401 for a runtime bearer without attestation on a CLI websocket upgrade', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const token = await signCloudAgentRuntimeToken();

    const response = await request(null, {
      path: '/api/user/cli',
      websocket: true,
      query: `?token=${token}`,
    }).response;

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'Invalid runtime proxy attestation',
    });
    expect(dbState.downstreamCalls).toBe(0);
  });

  it('keeps web websocket tickets opaque and cannot fall back to JWT credentials', async () => {
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const jwt = await signAudienceToken(SESSION_INGEST_AUDIENCE);
    const tickets = makeTicketStore();
    const ticket = await tickets.mint('usr_123', Date.now() + 60_000);

    expect(
      (
        await request('not-a-jwt', {
          path: '/api/user/web',
          websocket: true,
          query: `?ticket=${ticket}`,
          ticketStore: tickets,
        }).response
      ).status
    ).toBe(200);
    expect(dbState.queries).toBe(0);
    expect(
      (
        await request(jwt, { path: '/api/user/web', websocket: true, ticketStore: tickets })
          .response
      ).status
    ).toBe(401);
    expect(
      (
        await request(jwt, {
          path: '/api/user/web',
          websocket: true,
          query: '?ticket=invalid',
          ticketStore: tickets,
        }).response
      ).status
    ).toBe(401);
    expect(dbState.queries).toBe(0);
  });

  it.each([null, ''] as const)('maps a %s secret result to 503', async secret => {
    const token = await signAudienceToken(SESSION_INGEST_AUDIENCE);
    const { response } = request(token, { secret });
    expect((await response).status).toBe(503);
  });

  it.each([null, 'deleted'])(
    'keeps deletion validation first for a mixed-audience token when blockedReason is %s',
    async blockedReason => {
      const deletion = await signClaims({
        version: 3,
        kiloUserId: 'usr_123',
        apiTokenPepper: 'pepper-current',
        aud: [SESSION_INGEST_AUDIENCE, SESSION_INGEST_USER_DELETION_AUDIENCE],
      });
      userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason });

      expect((await request(deletion, { path: '/api/me' }).response).status).toBe(403);
      expect((await request(deletion, { path: '/api/session/ses_abc' }).response).status).toBe(403);
      const cleanup = await request(deletion, { path: '/api/session/ses_abc', method: 'DELETE' })
        .response;
      expect(cleanup.status).toBe(200);
      expect(await cleanup.json()).toEqual({ user_id: 'usr_123', deletionAudience: true });
      expect(
        (await request(deletion, { path: '/api/session/ses_abc/child', method: 'DELETE' }).response)
          .status
      ).toBe(403);
    }
  );

  it('allows only active resource or legacy DELETE users and preserves deletion assertion checks', async () => {
    const resource = await signAudienceToken(SESSION_INGEST_AUDIENCE);
    const legacy = await signUserToken('pepper-current');
    const deletion = await signClaims({
      version: 3,
      kiloUserId: 'usr_123',
      apiTokenPepper: 'pepper-current',
      aud: SESSION_INGEST_USER_DELETION_AUDIENCE,
    });

    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });
    const resourceResponse = await request(resource, {
      path: '/api/session/ses_abc',
      method: 'DELETE',
    }).response;
    expect(resourceResponse.status).toBe(200);
    expect(await resourceResponse.json()).toEqual({ user_id: 'usr_123', deletionAudience: false });
    const legacyResponse = await request(legacy, { path: '/api/session/ses_abc', method: 'DELETE' })
      .response;
    expect(legacyResponse.status).toBe(200);
    expect(await legacyResponse.json()).toEqual({ user_id: 'usr_123', deletionAudience: false });
    userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: 'blocked' });
    expect(
      (await request(resource, { path: '/api/session/ses_abc', method: 'DELETE' }).response).status
    ).toBe(401);
    userRowByUserId.clear();
    expect(
      (await request(deletion, { path: '/api/session/ses_abc', method: 'DELETE' }).response).status
    ).toBe(401);
    userRowByUserId.set('usr_123', { pepper: 'pepper-stale', blockedReason: 'deleted' });
    expect(
      (await request(deletion, { path: '/api/session/ses_abc', method: 'DELETE' }).response).status
    ).toBe(401);
  });

  it('observes verified UTS and legacy user bearers only, never internal assertions or invalid legacy bearers', async () => {
    resetUserAuthObservation();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const observed = () =>
      info.mock.calls
        .map(call => {
          if (typeof call[0] !== 'string') return null;
          try {
            return JSON.parse(call[0]) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter(line => line?.event === USER_AUTH_OBSERVATION_EVENT);
    try {
      const fixture = await (connectFixture ??= createUtsFixture('production'));
      const env: TestEnv = {
        ...makeEnv(TEST_JWT_SECRET),
        WORKER_ENV: 'production',
        UTS_FEED: fixture.feed,
      };
      userRowByUserId.set('usr_123', { pepper: 'pepper-current', blockedReason: null });

      const invalidLegacy = await signUserToken('pepper-stale');
      expect((await request(invalidLegacy, { env }).response).status).toBe(401);
      const internalAssertion = await signModernInternalToken(SESSION_INGEST_AUDIENCE);
      expect((await request(internalAssertion, { env }).response).status).toBe(200);
      const legacyInternalAssertion = await signInternalToken();
      expect((await request(legacyInternalAssertion, { env }).response).status).toBe(200);
      expect(observed()).toEqual([]);

      const utsToken = await fixture.mint({
        aud: SESSION_INGEST_AUDIENCE,
        sub: 'usr_123',
        scope: 'session-ingest:sessions.diff',
        client_id: 'kilo-mobile',
      });
      expect(
        (await request(utsToken, { env, path: '/api/session/ses_abc/diff' }).response).status
      ).toBe(200);

      const legacyUser = await signUserToken('pepper-current');
      expect((await request(legacyUser, { env }).response).status).toBe(200);

      expect(observed()).toEqual([
        expect.objectContaining({
          event: USER_AUTH_OBSERVATION_EVENT,
          v: 1,
          receiver: 'session-ingest',
          route: 'diff',
          kind: 'uts',
          count: 1,
        }),
        expect.objectContaining({
          event: USER_AUTH_OBSERVATION_EVENT,
          v: 1,
          receiver: 'session-ingest',
          route: 'read',
          kind: 'legacy',
          count: 1,
        }),
      ]);
    } finally {
      info.mockRestore();
      resetUserAuthObservation();
    }
  });
});
