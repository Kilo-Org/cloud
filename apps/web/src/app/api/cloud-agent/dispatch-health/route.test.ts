import { NextRequest } from 'next/server';
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey } from 'jose';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { JWKS_PATH, STS_ISSUERS, WEB_HEALTH_OUTCOME_HEADER } from '@kilocode/sts-contracts';
import type { resolveAppUrl } from '@kilocode/web-shared/lib/constants';
import type * as DispatchHealthCacheModule from '@/lib/cloud-agent/dispatch-health/cache';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/config.server'),
  STS_URL: jest.requireActual<{ STS_ISSUERS: typeof STS_ISSUERS }>('@kilocode/sts-contracts')
    .STS_ISSUERS.production,
}));

jest.mock('@kilocode/web-shared/lib/constants', () => {
  const actual = jest.requireActual<{ resolveAppUrl: typeof resolveAppUrl }>(
    '@kilocode/web-shared/lib/constants'
  );
  return { ...actual, APP_URL: actual.resolveAppUrl({ nodeEnv: 'production' }) };
});

const mockCaptureException = jest.fn();
const mockEvaluateDispatchHealth = jest.fn();
const mockCacheConsulted = jest.fn();

jest.mock('@/lib/cloud-agent/dispatch-health/cache', () => {
  const actual = jest.requireActual<typeof DispatchHealthCacheModule>(
    '@/lib/cloud-agent/dispatch-health/cache'
  );
  return {
    ...actual,
    getOrCreateDispatchHealthEvaluation: (
      ...args: Parameters<typeof actual.getOrCreateDispatchHealthEvaluation>
    ) => {
      mockCacheConsulted();
      return actual.getOrCreateDispatchHealthEvaluation(...args);
    },
  };
});

jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

jest.mock('@/lib/cloud-agent/dispatch-health/detector', () => {
  const actual = jest.requireActual('@/lib/cloud-agent/dispatch-health/detector');
  return {
    ...actual,
    evaluateDispatchHealth: (...args: unknown[]) => mockEvaluateDispatchHealth(...args),
  };
});

import { db, sql } from '@kilocode/web-shared/lib/drizzle';
import { CLOUD_AGENT_DISPATCH_RUNBOOK_URL } from '@/lib/cloud-agent/dispatch-health/health-response';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  DISPATCH_HEALTH_CACHE_TTL_MS,
  invalidateDispatchHealthCache,
} from '@/lib/cloud-agent/dispatch-health/cache';
import { GET } from './route';

const ENDPOINT_URL = 'http://localhost:3000/api/cloud-agent/dispatch-health';

const STS_ISSUER = STS_ISSUERS.production;
const STS_KID = 'web-health-route-test';

function requestWith(authorization: string | null): NextRequest {
  return new NextRequest(ENDPOINT_URL, {
    method: 'GET',
    headers: authorization === null ? {} : { Authorization: authorization },
  });
}

function makeLegacyKeyRequest(key: string): NextRequest {
  return new NextRequest(`${ENDPOINT_URL}?key=${key}`, { method: 'GET' });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for condition');
}

function flushAsyncWork(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

function healthyTransactionMock() {
  return jest.spyOn(db, 'transaction').mockImplementation(async callback => {
    const execute = jest.fn().mockResolvedValue({ rows: [] });
    return callback({ execute } as never);
  });
}

async function stsBearer(key: CryptoKey, scope: string): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({
    client_id: 'web-health-check',
    req: 'web-health-check',
    env: 'production',
    scope,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: STS_KID })
    .setIssuer(STS_ISSUER)
    .setSubject('service:web-health-check')
    .setAudience('web')
    .setJti(crypto.randomUUID())
    .setIssuedAt(iat)
    .setExpirationTime(iat + 300)
    .sign(key);
  return `Bearer ${token}`;
}

describe('GET /api/cloud-agent/dispatch-health', () => {
  const nativeFetch = globalThis.fetch;
  const savedVercelEnv = process.env.VERCEL_ENV;
  const savedVercelTargetEnv = process.env.VERCEL_TARGET_ENV;
  let signingKey: CryptoKey;

  async function makeAuthorizedRequest(): Promise<NextRequest> {
    return requestWith(await stsBearer(signingKey, 'web:dispatch-health.read'));
  }

  beforeAll(async () => {
    const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
    signingKey = pair.privateKey;
    const jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: STS_KID, alg: 'EdDSA' }] };
    globalThis.fetch = async input => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== `${STS_ISSUER}${JWKS_PATH}`) throw new Error('Unexpected fetch in STS fixture');
      return Response.json(jwks);
    };
  });

  afterAll(() => {
    globalThis.fetch = nativeFetch;
    if (savedVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = savedVercelEnv;
    if (savedVercelTargetEnv === undefined) delete process.env.VERCEL_TARGET_ENV;
    else process.env.VERCEL_TARGET_ENV = savedVercelTargetEnv;
  });

  beforeEach(() => {
    mockCaptureException.mockReset();
    mockEvaluateDispatchHealth.mockReset();
    mockCacheConsulted.mockReset();
    invalidateDispatchHealthCache();
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
  });

  it('rejects requests with no authorization header without querying the database', async () => {
    const transactionSpy = jest.spyOn(db, 'transaction');

    try {
      const response = await GET(requestWith(null));

      expect(response.status).toBe(401);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBeNull();
      expect(transactionSpy).not.toHaveBeenCalled();
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('rejects requests with a wrong bearer token without querying the database', async () => {
    const transactionSpy = jest.spyOn(db, 'transaction');

    try {
      const response = await GET(requestWith('Bearer wrong-token'));

      expect(response.status).toBe(401);
      expect(response.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBeNull();
      expect(transactionSpy).not.toHaveBeenCalled();
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('requires a scoped STS token without reading any legacy secret', async () => {
    const readLegacy = jest.fn(async () => 'unused-legacy-secret');
    installServerSecretRead(readLegacy);
    mockEvaluateDispatchHealth.mockResolvedValue({ tripped: false });
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async callback => {
      const execute = jest.fn().mockResolvedValue({ rows: [] });
      return callback({ execute } as never);
    });

    try {
      const accepted = await GET(await makeAuthorizedRequest());
      expect(accepted.status).toBe(200);
      expect(accepted.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBe('healthy');

      const wrongScope = await GET(requestWith(await stsBearer(signingKey, 'web:uptime.read')));
      expect(wrongScope.status).toBe(403);

      const invalid = await GET(requestWith(`Bearer ${['invalid', 'token', 'value'].join('.')}`));
      expect(invalid.status).toBe(401);
      expect(invalid.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBeNull();

      const mixed = await GET(
        new NextRequest(ENDPOINT_URL, {
          method: 'GET',
          headers: { Authorization: 'Bearer fixture-token', 'x-internal-api-key': 'fixture' },
        })
      );
      expect(mixed.status).toBe(400);
      await expect(mixed.json()).resolves.toEqual({ error: 'invalid_request' });
      expect(readLegacy).not.toHaveBeenCalled();
      expect(transactionSpy).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.__kilocodeServerSecretRead = undefined;
      transactionSpy.mockRestore();
    }
  });

  it('refuses a token supplied only through the query string', async () => {
    const transactionSpy = jest.spyOn(db, 'transaction');

    try {
      const response = await GET(makeLegacyKeyRequest('query-token'));

      expect(response.status).toBe(401);
      expect(transactionSpy).not.toHaveBeenCalled();
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('returns a completed healthy response when the detector is healthy', async () => {
    mockEvaluateDispatchHealth.mockResolvedValue({ tripped: false });
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async callback => {
      const execute = jest.fn().mockResolvedValue({ rows: [] });
      return callback({ execute } as never);
    });

    try {
      const response = await GET(await makeAuthorizedRequest());

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      await expect(response.json()).resolves.toEqual({
        healthy: true,
        alerts: [],
        metadata: {
          timestamp: expect.any(String),
          runbookUrl: CLOUD_AGENT_DISPATCH_RUNBOOK_URL,
          evaluationStatus: 'completed',
          detector: {
            cohortWindowMinutes: 15,
            dispatchGraceMinutes: 5,
            stuckRateThreshold: 0.1,
            minimumAffectedSessions: 3,
          },
        },
      });
      expect(transactionSpy).toHaveBeenCalledTimes(1);
      expect(mockEvaluateDispatchHealth).toHaveBeenCalledTimes(1);
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('sets the 10-second statement timeout before detector SQL', async () => {
    const events: string[] = [];
    const execute = jest.fn().mockImplementation(async () => {
      events.push('execute');
      return { rows: [] };
    });
    mockEvaluateDispatchHealth.mockImplementation(
      async (database: { execute: (query: unknown) => Promise<unknown> }) => {
        events.push('detector');
        await database.execute(sql`SELECT 1`);
        return { tripped: false };
      }
    );
    const transactionSpy = jest
      .spyOn(db, 'transaction')
      .mockImplementation(async callback => callback({ execute } as never));

    try {
      const response = await GET(await makeAuthorizedRequest());

      expect(response.status).toBe(200);
      expect(events).toEqual(['execute', 'detector', 'execute']);
      expect(execute).toHaveBeenCalledTimes(2);
      const timeoutQuery = new PgDialect().sqlToQuery(execute.mock.calls[0][0]).sql;
      expect(timeoutQuery).toBe("SET LOCAL statement_timeout = '10000'");
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('captures transaction failures and fails open without exposing the error', async () => {
    const errorMessage = 'database credentials leaked in error';
    const transactionSpy = jest.spyOn(db, 'transaction').mockRejectedValue(new Error(errorMessage));
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation();

    try {
      const response = await GET(await makeAuthorizedRequest());
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(response.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBe('indeterminate');
      expect(body).toEqual({
        healthy: true,
        alerts: [],
        metadata: {
          timestamp: expect.any(String),
          runbookUrl: CLOUD_AGENT_DISPATCH_RUNBOOK_URL,
          evaluationStatus: 'failed_open',
          detector: {
            cohortWindowMinutes: 15,
            dispatchGraceMinutes: 5,
            stuckRateThreshold: 0.1,
            minimumAffectedSessions: 3,
          },
        },
      });
      expect(JSON.stringify(body)).not.toContain(errorMessage);
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException.mock.calls[0][1]).toEqual({
        tags: {
          endpoint: 'cloud-agent/dispatch-health',
          source: 'cloud_agent_dispatch_health_check',
          detector: 'stuck_dispatch_rate',
        },
      });
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
      transactionSpy.mockRestore();
    }
  });

  it('returns one ticket alert when the detector trips', async () => {
    mockEvaluateDispatchHealth.mockResolvedValue({
      tripped: true,
      details: {
        eligibleRunCount: 30,
        stuckRunCount: 3,
        affectedSessionCount: 3,
        stuckRate: 0.1,
        oldestStuckQueuedAt: '2040-06-10T11:46:00.000Z',
      },
    });
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async callback => {
      const execute = jest.fn().mockResolvedValue({ rows: [] });
      return callback({ execute } as never);
    });
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();

    try {
      const response = await GET(await makeAuthorizedRequest());

      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({
        healthy: false,
        alerts: [
          {
            kind: 'stuck_dispatch_rate',
            label: 'Stuck Dispatch Rate',
            severity: 'ticket',
            eligibleRunCount: 30,
            stuckRunCount: 3,
            affectedSessionCount: 3,
            stuckRate: 0.1,
            oldestStuckQueuedAt: '2040-06-10T11:46:00.000Z',
            runbookUrl: CLOUD_AGENT_DISPATCH_RUNBOOK_URL,
          },
        ],
        metadata: {
          timestamp: expect.any(String),
          runbookUrl: CLOUD_AGENT_DISPATCH_RUNBOOK_URL,
          evaluationStatus: 'completed',
          detector: {
            cohortWindowMinutes: 15,
            dispatchGraceMinutes: 5,
            stuckRateThreshold: 0.1,
            minimumAffectedSessions: 3,
          },
        },
      });
      expect(warnSpy).toHaveBeenCalledWith(
        '[cloud-agent/dispatch-health] returning 503: detector tripped',
        {
          eligibleRunCount: 30,
          stuckRunCount: 3,
          affectedSessionCount: 3,
          stuckRate: 0.1,
          oldestStuckQueuedAt: '2040-06-10T11:46:00.000Z',
        }
      );
    } finally {
      warnSpy.mockRestore();
      transactionSpy.mockRestore();
    }
  });

  it('shares one in-flight evaluation among concurrent authorized misses', async () => {
    const pending = deferred<{ tripped: false }>();
    const transactionSpy = jest.spyOn(db, 'transaction').mockReturnValue(pending.promise as never);
    const firstRequest = await makeAuthorizedRequest();
    const secondRequest = await makeAuthorizedRequest();

    try {
      const first = GET(firstRequest);
      const second = GET(secondRequest);
      await waitFor(
        () => mockCacheConsulted.mock.calls.length === 2 && transactionSpy.mock.calls.length === 1
      );
      await flushAsyncWork();
      expect(mockCacheConsulted).toHaveBeenCalledTimes(2);
      expect(transactionSpy).toHaveBeenCalledTimes(1);

      pending.resolve({ tripped: false });
      const [firstResponse, secondResponse] = await Promise.all([first, second]);
      expect(firstResponse.status).toBe(200);
      expect(secondResponse.status).toBe(200);
      expect(firstResponse).not.toBe(secondResponse);
      expect(firstResponse.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBe('healthy');
      expect(secondResponse.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBe('healthy');
      const [firstBody, secondBody] = await Promise.all([
        firstResponse.json(),
        secondResponse.json(),
      ]);
      expect(firstBody).toMatchObject({
        metadata: { timestamp: expect.any(String) },
      });
      expect(secondBody).toMatchObject({
        metadata: { timestamp: expect.any(String) },
      });
      expect(secondBody.metadata.timestamp).toBe(firstBody.metadata.timestamp);
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('reuses the completed evaluation for sequential hits with the original timestamp', async () => {
    mockEvaluateDispatchHealth.mockResolvedValue({ tripped: false });
    const transactionSpy = healthyTransactionMock();

    try {
      const firstResponse = await GET(await makeAuthorizedRequest());
      const firstBody = await firstResponse.json();
      const secondResponse = await GET(await makeAuthorizedRequest());
      const secondBody = await secondResponse.json();

      expect(transactionSpy).toHaveBeenCalledTimes(1);
      expect(mockEvaluateDispatchHealth).toHaveBeenCalledTimes(1);
      expect(secondResponse.status).toBe(200);
      expect(secondResponse).not.toBe(firstResponse);
      expect(secondResponse.headers.get('Cache-Control')).toBe('no-store');
      expect(secondResponse.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBe('healthy');
      expect(secondBody.metadata.timestamp).toBe(firstBody.metadata.timestamp);
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('expires the cached evaluation after the ttl and picks up a changed verdict', async () => {
    let now = Date.now();
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockEvaluateDispatchHealth.mockResolvedValue({ tripped: false });
    const transactionSpy = healthyTransactionMock();

    try {
      const firstResponse = await GET(await makeAuthorizedRequest());
      const firstBody = await firstResponse.json();
      mockEvaluateDispatchHealth.mockResolvedValue({
        tripped: true,
        details: {
          eligibleRunCount: 30,
          stuckRunCount: 3,
          affectedSessionCount: 3,
          stuckRate: 0.1,
          oldestStuckQueuedAt: '2040-06-10T11:46:00.000Z',
        },
      });

      const cachedResponse = await GET(await makeAuthorizedRequest());
      expect(cachedResponse.status).toBe(200);
      expect(transactionSpy).toHaveBeenCalledTimes(1);

      now += DISPATCH_HEALTH_CACHE_TTL_MS;
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
      try {
        const refreshedResponse = await GET(await makeAuthorizedRequest());
        const refreshedBody = await refreshedResponse.json();

        expect(refreshedResponse.status).toBe(503);
        expect(refreshedResponse.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBe('unhealthy');
        expect(transactionSpy).toHaveBeenCalledTimes(2);
        expect(refreshedBody.metadata.timestamp).not.toBe(firstBody.metadata.timestamp);
      } finally {
        warnSpy.mockRestore();
      }
    } finally {
      transactionSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it('does not cache an evaluation that completes after its ttl has elapsed', async () => {
    let now = Date.now();
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const pending = deferred<{ tripped: false }>();
    mockEvaluateDispatchHealth.mockResolvedValue({ tripped: false });
    const transactionSpy = jest
      .spyOn(db, 'transaction')
      .mockReturnValueOnce(pending.promise as never)
      .mockImplementation(async callback => {
        const execute = jest.fn().mockResolvedValue({ rows: [] });
        return callback({ execute } as never);
      });

    try {
      const first = GET(await makeAuthorizedRequest());
      await waitFor(() => transactionSpy.mock.calls.length === 1);
      now += DISPATCH_HEALTH_CACHE_TTL_MS + 1;
      pending.resolve({ tripped: false });
      const firstResponse = await first;
      expect(firstResponse.status).toBe(200);

      const secondResponse = await GET(await makeAuthorizedRequest());
      expect(secondResponse.status).toBe(200);
      expect(transactionSpy).toHaveBeenCalledTimes(2);
    } finally {
      transactionSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it('enforces authorization before consulting a warm cache', async () => {
    mockEvaluateDispatchHealth.mockResolvedValue({ tripped: false });
    const transactionSpy = healthyTransactionMock();

    try {
      const warm = await GET(await makeAuthorizedRequest());
      expect(warm.status).toBe(200);

      const missing = await GET(requestWith(null));
      expect(missing.status).toBe(401);
      expect(missing.headers.get('Cache-Control')).toBe('no-store');
      expect(missing.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBeNull();

      const invalid = await GET(requestWith('Bearer wrong-token'));
      expect(invalid.status).toBe(401);
      expect(invalid.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBeNull();

      const wrongScope = await GET(requestWith(await stsBearer(signingKey, 'web:uptime.read')));
      expect(wrongScope.status).toBe(403);
      expect(wrongScope.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBeNull();

      expect(transactionSpy).toHaveBeenCalledTimes(1);
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('does not cache failed shared work and retries on the next request', async () => {
    const firstAttempt = deferred<never>();
    mockEvaluateDispatchHealth.mockResolvedValue({ tripped: false });
    const transactionSpy = jest
      .spyOn(db, 'transaction')
      .mockReturnValueOnce(firstAttempt.promise as never)
      .mockImplementation(async callback => {
        const execute = jest.fn().mockResolvedValue({ rows: [] });
        return callback({ execute } as never);
      });

    try {
      const firstRequest = await makeAuthorizedRequest();
      const secondRequest = await makeAuthorizedRequest();
      const first = GET(firstRequest);
      const second = GET(secondRequest);
      await waitFor(
        () => mockCacheConsulted.mock.calls.length === 2 && transactionSpy.mock.calls.length === 1
      );
      await flushAsyncWork();
      expect(mockCacheConsulted).toHaveBeenCalledTimes(2);
      expect(transactionSpy).toHaveBeenCalledTimes(1);

      firstAttempt.reject(new Error('database unavailable'));
      const [firstResponse, secondResponse] = await Promise.all([first, second]);
      expect(firstResponse.status).toBe(200);
      expect(secondResponse.status).toBe(200);
      expect(firstResponse.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBe('indeterminate');
      expect(secondResponse.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBe('indeterminate');
      expect(mockCaptureException).toHaveBeenCalledTimes(2);
      expect(transactionSpy).toHaveBeenCalledTimes(1);

      const retryResponse = await GET(await makeAuthorizedRequest());
      expect(retryResponse.status).toBe(200);
      expect(retryResponse.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBe('healthy');
      expect(transactionSpy).toHaveBeenCalledTimes(2);

      const cachedResponse = await GET(await makeAuthorizedRequest());
      expect(cachedResponse.status).toBe(200);
      expect(cachedResponse.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBe('healthy');
      expect(transactionSpy).toHaveBeenCalledTimes(2);
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('prevents an older in-flight evaluation from repopulating the cache after invalidation', async () => {
    const stale = deferred<{ tripped: false }>();
    const fresh = deferred<{
      tripped: true;
      details: {
        eligibleRunCount: number;
        stuckRunCount: number;
        affectedSessionCount: number;
        stuckRate: number;
        oldestStuckQueuedAt: string;
      };
    }>();
    const transactionSpy = jest
      .spyOn(db, 'transaction')
      .mockReturnValueOnce(stale.promise as never)
      .mockReturnValueOnce(fresh.promise as never);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    const unhealthyEvaluation = {
      tripped: true as const,
      details: {
        eligibleRunCount: 30,
        stuckRunCount: 3,
        affectedSessionCount: 3,
        stuckRate: 0.1,
        oldestStuckQueuedAt: '2040-06-10T11:46:00.000Z',
      },
    };

    try {
      const staleRequest = await makeAuthorizedRequest();
      const staleResponsePromise = GET(staleRequest);
      await waitFor(() => transactionSpy.mock.calls.length === 1);

      invalidateDispatchHealthCache();
      const freshRequest = await makeAuthorizedRequest();
      const freshResponsePromise = GET(freshRequest);
      await waitFor(() => transactionSpy.mock.calls.length === 2);

      fresh.resolve(unhealthyEvaluation);
      const freshResponse = await freshResponsePromise;
      expect(freshResponse.status).toBe(503);
      const freshBody = await freshResponse.json();

      stale.resolve({ tripped: false });
      const staleResponse = await staleResponsePromise;
      expect(staleResponse.status).toBe(200);

      const cachedResponse = await GET(await makeAuthorizedRequest());
      const cachedBody = await cachedResponse.json();
      expect(cachedResponse.status).toBe(503);
      expect(cachedBody.metadata.timestamp).toBe(freshBody.metadata.timestamp);
      expect(transactionSpy).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
      transactionSpy.mockRestore();
    }
  });
});
