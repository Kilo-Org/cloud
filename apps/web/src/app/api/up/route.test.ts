import { NextRequest } from 'next/server';
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey } from 'jose';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { JWKS_PATH, STS_ISSUERS, WEB_HEALTH_OUTCOME_HEADER } from '@kilocode/sts-contracts';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/config.server'),
  STS_URL: 'http://localhost:8825',
}));

const mockFindFirst = jest.fn();

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const { sql } = jest.requireActual('drizzle-orm');
  const rejectReplicaRead = () => {
    throw new Error('the uptime probe reads the primary so its flags keep their meaning');
  };
  return {
    sql,
    db: {
      query: { microdollar_usage: { findFirst: (...args: unknown[]) => mockFindFirst(...args) } },
    },
    readDb: {
      query: { microdollar_usage: { findFirst: rejectReplicaRead } },
      transaction: rejectReplicaRead,
      execute: rejectReplicaRead,
    },
  };
});

import { captureException } from '@sentry/nextjs';
import { GET } from './route';

function makeRequest(token: string | null = 'test-probe-secret') {
  return new NextRequest('http://localhost:3000/api/up', {
    method: 'GET',
    headers: token === null ? {} : { Authorization: `Bearer ${token}` },
  });
}

const UNHEALTHY = { database: false, recentAIActivity: false };

const STS_ISSUER = STS_ISSUERS.development;
const STS_KID = 'web-health-route-test';

function requestWith(authorization?: string) {
  return new NextRequest('http://localhost:3000/api/up', {
    method: 'GET',
    headers: authorization === undefined ? {} : { Authorization: authorization },
  });
}

async function stsBearer(key: CryptoKey, scope: string): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({
    client_id: 'web-health-check',
    req: 'web-health-check',
    env: 'development',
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

describe('GET /api/up', () => {
  let clock = Date.now();

  beforeEach(() => {
    clock += 61_000;
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    mockFindFirst.mockReset();
    process.env.UPTIME_PROBE_SECRET = 'test-probe-secret';
    jest.mocked(captureException).mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('rejects a caller without the probe credential', async () => {
    const response = await GET(makeRequest(null));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual(UNHEALTHY);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(mockFindFirst).not.toHaveBeenCalled();
  });

  it('keeps the legacy monitor credential in production and refuses both families', async () => {
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    try {
      mockFindFirst.mockResolvedValue({ id: 'usage-1' });
      expect((await GET(makeRequest())).status).toBe(200);

      const mixed = await GET(
        new NextRequest('http://localhost:3000/api/up', {
          method: 'GET',
          headers: { Authorization: 'Bearer test-probe-secret', 'x-internal-api-key': 'fixture' },
        })
      );
      expect(mixed.status).toBe(400);
      await expect(mixed.json()).resolves.toEqual({ error: 'invalid_request' });

      // A retired shared secret keeps the route's own answer, never an STS deployment verdict.
      const stale = await GET(makeRequest('retired-monitor-secret'));
      expect(stale.status).toBe(401);
      await expect(stale.json()).resolves.toEqual(UNHEALTHY);
      expect(stale.headers.get('www-authenticate')).toBe('Bearer');
      expect(stale.headers.get('cache-control')).toBe('no-store');
    } finally {
      delete process.env.VERCEL_ENV;
      delete process.env.VERCEL_TARGET_ENV;
    }
  });

  it('accepts a scoped STS token and states its verdict', async () => {
    const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
    const jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: STS_KID, alg: 'EdDSA' }] };
    const vercel = process.env.VERCEL_ENV;
    const target = process.env.VERCEL_TARGET_ENV;
    const nativeFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      (input instanceof Request ? input.url : String(input)) === `${STS_ISSUER}${JWKS_PATH}`
        ? Response.json(jwks)
        : nativeFetch(input, init)) as typeof fetch;
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    process.env.UPTIME_PROBE_RECEIVER_AUTH = 'dual';

    try {
      mockFindFirst.mockResolvedValue({ id: 'usage-1' });
      const accepted = await GET(requestWith(await stsBearer(pair.privateKey, 'web:uptime.read')));
      expect(accepted.status).toBe(200);
      expect(accepted.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBe('healthy');

      const wrongScope = await GET(
        requestWith(await stsBearer(pair.privateKey, 'web:dispatch-health.read'))
      );
      expect(wrongScope.status).toBe(403);

      const invalid = await GET(requestWith(`Bearer ${['invalid', 'token', 'value'].join('.')}`));
      expect(invalid.status).toBe(401);
      expect(invalid.headers.get(WEB_HEALTH_OUTCOME_HEADER)).toBeNull();
    } finally {
      globalThis.fetch = nativeFetch;
      if (vercel === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = vercel;
      if (target === undefined) delete process.env.VERCEL_TARGET_ENV;
      else process.env.VERCEL_TARGET_ENV = target;
      delete process.env.UPTIME_PROBE_RECEIVER_AUTH;
    }
  });

  it('uses only the installed uptime key when the reader is selected', async () => {
    const read = jest
      .fn<Promise<string>, [string, string]>()
      .mockResolvedValue('installed-probe-key');
    installServerSecretRead(
      Object.assign(read, { fromSts: (name: string) => name === 'UPTIME_PROBE_SECRET' })
    );
    try {
      expect((await GET(makeRequest(null))).status).toBe(401);
      expect(read).not.toHaveBeenCalled();
      expect((await GET(makeRequest())).status).toBe(401);
      expect(mockFindFirst).not.toHaveBeenCalled();
      mockFindFirst.mockResolvedValue({ id: 'usage-1' });
      expect((await GET(makeRequest('installed-probe-key'))).status).toBe(200);
      expect(read).toHaveBeenCalledWith('UPTIME_PROBE_SECRET', '');
      read.mockRejectedValue(new Error('bundle denied'));
      expect((await GET(makeRequest())).status).toBe(401);
      expect(mockFindFirst).toHaveBeenCalledTimes(1);
      read.mockResolvedValue('   ');
      expect((await GET(makeRequest())).status).toBe(401);
      expect(mockFindFirst).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.__kilocodeServerSecretRead = undefined;
    }
  });

  it('rejects a caller with a different credential', async () => {
    const response = await GET(makeRequest('different-secret'));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual(UNHEALTHY);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockFindFirst).not.toHaveBeenCalled();
  });

  it('rejects every caller when the credential is not configured', async () => {
    process.env.UPTIME_PROBE_SECRET = '';
    const response = await GET(makeRequest());

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual(UNHEALTHY);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockFindFirst).not.toHaveBeenCalled();
  });

  it('reports healthy when recent usage is visible', async () => {
    mockFindFirst.mockResolvedValue({ id: 'usage-1' });

    const response = await GET(makeRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ database: true, recentAIActivity: true });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockFindFirst).toHaveBeenCalledTimes(1);
  });

  it('reports 503 when no recent usage is visible', async () => {
    mockFindFirst.mockResolvedValue(undefined);

    const response = await GET(makeRequest());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ database: true, recentAIActivity: false });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('reuses the evaluated result until the interval expires', async () => {
    mockFindFirst.mockResolvedValue({ id: 'usage-1' });
    const first = await GET(makeRequest());
    expect(first.status).toBe(200);

    mockFindFirst.mockResolvedValue(undefined);
    clock += 59_999;
    const retained = await GET(makeRequest());
    expect(retained.status).toBe(200);
    await expect(retained.json()).resolves.toEqual({ database: true, recentAIActivity: true });
    expect(mockFindFirst).toHaveBeenCalledTimes(1);

    clock += 1;
    const refreshed = await GET(makeRequest());
    expect(refreshed.status).toBe(503);
    await expect(refreshed.json()).resolves.toEqual({ database: true, recentAIActivity: false });
    expect(mockFindFirst).toHaveBeenCalledTimes(2);
  });

  it('shares one evaluation between concurrent requests', async () => {
    const { promise, resolve } = Promise.withResolvers<{ id: string } | undefined>();
    mockFindFirst.mockReturnValue(promise);

    const first = GET(makeRequest());
    const second = GET(makeRequest());
    resolve({ id: 'usage-1' });

    const responses = await Promise.all([first, second]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    expect(mockFindFirst).toHaveBeenCalledTimes(1);
  });

  it('reports 503 and captures the error when the read fails', async () => {
    const failure = new Error('connection terminated');
    mockFindFirst.mockRejectedValue(failure);

    const response = await GET(makeRequest());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual(UNHEALTHY);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(captureException).toHaveBeenCalledWith(failure, {
      tags: { endpoint: 'up', source: 'uptime_probe' },
    });
  });

  it('also reuses a failed evaluation until the interval expires', async () => {
    mockFindFirst.mockRejectedValue(new Error('connection terminated'));
    expect((await GET(makeRequest())).status).toBe(503);

    mockFindFirst.mockResolvedValue({ id: 'usage-1' });
    clock += 59_999;
    const retained = await GET(makeRequest());
    expect(retained.status).toBe(503);
    await expect(retained.json()).resolves.toEqual(UNHEALTHY);
    expect(mockFindFirst).toHaveBeenCalledTimes(1);

    clock += 1;
    expect((await GET(makeRequest())).status).toBe(200);
    expect(mockFindFirst).toHaveBeenCalledTimes(2);
  });
});
