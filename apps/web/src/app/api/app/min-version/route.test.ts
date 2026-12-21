import { beforeEach, describe, expect, jest, test } from '@jest/globals';

const mockReadDb = {
  select: jest.fn(),
};
const mockCaptureException = jest.fn();
const mockLimit = jest.fn<() => Promise<unknown>>();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ readDb: mockReadDb }));
jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));

import { FAILURE_BACKOFF_MS } from '@kilocode/web-shared/lib/cached-fetch';

const CACHE_TTL_MS = 5 * 60 * 1000;
const NO_ROW_CACHE_TTL_MS = 30 * 1000;
const minimums = { ios: '1.0.4', android: '1.0.5' };

let now = 1_000_000;
let GET: (request: Request) => Promise<Response>;

function loadRoute(): void {
  jest.resetModules();
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
  GET = require('./route').GET;
}

function callRoute(): Promise<Response> {
  return GET(new Request('https://x/api/app/min-version'));
}

beforeEach(() => {
  jest.clearAllMocks();
  now = 1_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  mockReadDb.select.mockReturnValue({
    from: jest.fn().mockReturnValue({ limit: mockLimit }),
  });
  loadRoute();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('GET /api/app/min-version', () => {
  test('returns configured versions with CDN caching headers', async () => {
    mockLimit.mockResolvedValue([minimums]);

    const response = await callRoute();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(minimums);
    expect(response.headers.get('cache-control')).toBe('public, max-age=300, s-maxage=300');
    expect(mockReadDb.select).toHaveBeenCalledTimes(1);
  });

  test('coalesces sequential and concurrent requests within the TTL window', async () => {
    mockLimit.mockResolvedValue([minimums]);

    const responses = await Promise.all([callRoute(), callRoute(), callRoute()]);
    for (const response of responses) {
      expect(response.status).toBe(200);
    }

    now += CACHE_TTL_MS - 1;
    const sequential = await callRoute();
    expect(sequential.status).toBe(200);

    expect(mockReadDb.select).toHaveBeenCalledTimes(1);
  });

  test('refreshes after the TTL expires and keeps the last known good value on failure', async () => {
    mockLimit.mockResolvedValue([minimums]);
    expect((await callRoute()).status).toBe(200);

    now += CACHE_TTL_MS;
    mockLimit.mockRejectedValue(new Error('database down'));

    const stale = await callRoute();
    expect(stale.status).toBe(200);
    expect(await stale.json()).toEqual(minimums);
    expect(mockReadDb.select).toHaveBeenCalledTimes(2);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
  });

  test('returns 500 without cache headers when no row is configured and caches the miss briefly', async () => {
    mockLimit.mockResolvedValue([]);

    const first = await callRoute();
    expect(first.status).toBe(500);
    expect(await first.json()).toEqual({ error: 'No min version configured' });
    expect(first.headers.get('cache-control')).toBeNull();

    now += NO_ROW_CACHE_TTL_MS - 1;
    expect((await callRoute()).status).toBe(500);
    expect(mockReadDb.select).toHaveBeenCalledTimes(1);

    now += 1;
    expect((await callRoute()).status).toBe(500);
    expect(mockReadDb.select).toHaveBeenCalledTimes(2);
  });

  test('returns 500 on a cold read failure without double-reporting to Sentry', async () => {
    mockLimit.mockRejectedValue(new Error('database down'));

    const first = await callRoute();
    expect(first.status).toBe(500);
    expect(await first.json()).toEqual({ error: 'Internal server error' });
    expect(first.headers.get('cache-control')).toBeNull();
    expect(mockCaptureException).toHaveBeenCalledTimes(1);

    now += FAILURE_BACKOFF_MS - 1;
    const second = await callRoute();
    expect(second.status).toBe(500);
    expect(await second.json()).toEqual({ error: 'Internal server error' });
    expect(mockReadDb.select).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
  });

  test('reports a hung read once and returns 500 without cache headers', async () => {
    jest.useFakeTimers();
    try {
      mockLimit.mockReturnValue(Promise.withResolvers<unknown>().promise);

      const first = callRoute();
      await jest.advanceTimersByTimeAsync(5_000);
      const response = await first;
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'Internal server error' });
      expect(response.headers.get('cache-control')).toBeNull();
      expect(mockCaptureException).toHaveBeenCalledTimes(1);

      const second = await callRoute();
      expect(second.status).toBe(500);
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
