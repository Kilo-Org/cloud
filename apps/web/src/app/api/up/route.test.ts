import { NextRequest } from 'next/server';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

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
    } finally {
      delete process.env.VERCEL_ENV;
      delete process.env.VERCEL_TARGET_ENV;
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
    expect(mockFindFirst).not.toHaveBeenCalled();
  });

  it('rejects every caller when the credential is not configured', async () => {
    process.env.UPTIME_PROBE_SECRET = '';
    const response = await GET(makeRequest());

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual(UNHEALTHY);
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
