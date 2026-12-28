import { NextRequest } from 'next/server';
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey } from 'jose';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { JWKS_PATH, STS_ISSUERS, WEB_HEALTH_OUTCOME_HEADER } from '@kilocode/sts-contracts';
import type { resolveAppUrl } from '@kilocode/web-shared/lib/constants';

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
});
