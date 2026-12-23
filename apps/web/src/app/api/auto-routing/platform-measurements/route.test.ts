import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import {
  PlatformMeasurementsResponseSchema,
  type AutoRouter,
  type PlatformMeasurementsResponse,
} from '@kilocode/auto-routing-contracts';
import { getPlatformMeasurements } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { captureException } from '@sentry/nextjs';
import { NextRequest } from 'next/server';
import {
  PLATFORM_MEASUREMENTS_CACHE_MAX_ENTRIES,
  PLATFORM_MEASUREMENTS_CACHE_TTL_MS,
  CustomRouterApiError,
  invalidatePlatformMeasurementsCache,
  platformMeasurements,
} from '@/lib/auto-routing-custom-routers';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client', () => ({
  getCustomRouterStatus: jest.fn(),
  getCustomRouterStatusesBatch: jest.fn(),
  getPlatformMeasurements: jest.fn(),
  lookupCustomRouterBlockedModels: jest.fn(),
  pausePoolBenchmark: jest.fn(),
  registerOwnerBenchmarkProfiles: jest.fn(),
  requestPaidBenchmarkQuote: jest.fn(),
  startPaidBenchmark: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware');
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn(), trpcMiddleware: jest.fn() }));

const mockedGetPlatformMeasurements = jest.mocked(getPlatformMeasurements);
const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedCaptureException = jest.mocked(captureException);

const USER = { id: 'user-1' } as never;

function measurements(baseRouter: AutoRouter): PlatformMeasurementsResponse {
  return {
    baseRouter,
    models: [{ model: 'anthropic/claude-sonnet-4', variants: [null] }],
  };
}

function request(router?: string) {
  return new NextRequest(
    `https://example.test/api/auto-routing/platform-measurements${
      router === undefined ? '' : `?router=${router}`
    }`
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  jest.resetAllMocks();
  invalidatePlatformMeasurementsCache();
  mockedGetUserFromAuth.mockResolvedValue({ user: USER, authFailedResponse: null } as never);
  mockedGetPlatformMeasurements.mockImplementation(async router => ({
    status: 200,
    body: measurements(router),
  }));
});

afterEach(() => {
  invalidatePlatformMeasurementsCache();
  jest.restoreAllMocks();
});

describe('/api/auto-routing/platform-measurements', () => {
  test('serves repeated requests from the cache without re-fetching', async () => {
    const first = await GET(request('efficient'));
    const second = await GET(request('efficient'));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    await expect(first.json()).resolves.toEqual(measurements('efficient'));
    await expect(second.json()).resolves.toEqual(measurements('efficient'));
    expect(mockedGetPlatformMeasurements).toHaveBeenCalledTimes(1);
  });

  test('isolates cached measurements per base router', async () => {
    const efficient = await GET(request('efficient'));
    const frontier = await GET(request('frontier'));

    await expect(efficient.json()).resolves.toEqual(measurements('efficient'));
    await expect(frontier.json()).resolves.toEqual(measurements('frontier'));
    expect(mockedGetPlatformMeasurements).toHaveBeenCalledTimes(2);
    expect(mockedGetPlatformMeasurements.mock.calls.map(([router]) => router)).toEqual([
      'efficient',
      'frontier',
    ]);
  });

  test('expires cached measurements after the bounded TTL', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);

    await platformMeasurements('efficient');
    now.mockReturnValue(1_000 + PLATFORM_MEASUREMENTS_CACHE_TTL_MS - 1);
    await platformMeasurements('efficient');
    expect(mockedGetPlatformMeasurements).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_000 + PLATFORM_MEASUREMENTS_CACHE_TTL_MS);
    await platformMeasurements('efficient');
    expect(mockedGetPlatformMeasurements).toHaveBeenCalledTimes(2);
  });

  test('evicts the oldest cached router when the cache reaches its bound', async () => {
    await platformMeasurements('efficient');
    await platformMeasurements('frontier');
    await platformMeasurements('overflow' as AutoRouter);
    await platformMeasurements('efficient');

    expect(PLATFORM_MEASUREMENTS_CACHE_MAX_ENTRIES).toBe(2);
    expect(mockedGetPlatformMeasurements.mock.calls.map(([router]) => router)).toEqual([
      'efficient',
      'frontier',
      'overflow',
      'efficient',
    ]);
  });

  test('deduplicates concurrent cold lookups for the same router', async () => {
    const pending = deferred<{ status: number; body: PlatformMeasurementsResponse }>();
    mockedGetPlatformMeasurements.mockImplementationOnce(() => pending.promise as never);

    const first = platformMeasurements('efficient');
    const second = platformMeasurements('efficient');
    expect(mockedGetPlatformMeasurements).toHaveBeenCalledTimes(1);

    pending.resolve({ status: 200, body: measurements('efficient') });
    await expect(Promise.all([first, second])).resolves.toEqual([
      measurements('efficient'),
      measurements('efficient'),
    ]);

    await platformMeasurements('efficient');
    expect(mockedGetPlatformMeasurements).toHaveBeenCalledTimes(1);
  });

  test('does not cache non-200 worker responses', async () => {
    mockedGetPlatformMeasurements.mockResolvedValueOnce({
      status: 503,
      body: { error: 'worker unavailable' },
    });

    await expect(platformMeasurements('efficient')).rejects.toBeInstanceOf(CustomRouterApiError);
    expect(mockedCaptureException).toHaveBeenCalledTimes(1);

    await expect(platformMeasurements('efficient')).resolves.toEqual(measurements('efficient'));
    expect(mockedGetPlatformMeasurements).toHaveBeenCalledTimes(2);
  });

  test('does not cache thrown worker errors', async () => {
    mockedGetPlatformMeasurements.mockRejectedValueOnce(new Error('worker down'));

    await expect(platformMeasurements('efficient')).rejects.toMatchObject({
      code: 'internal_error',
      message: 'Could not load platform measurements. Try again.',
    });
    expect(mockedCaptureException).toHaveBeenCalledTimes(1);

    await expect(platformMeasurements('efficient')).resolves.toEqual(measurements('efficient'));
    expect(mockedGetPlatformMeasurements).toHaveBeenCalledTimes(2);
  });

  test('invalidates one router or the whole cache on demand', async () => {
    await platformMeasurements('efficient');
    await platformMeasurements('frontier');
    await platformMeasurements('efficient');
    await platformMeasurements('frontier');
    expect(mockedGetPlatformMeasurements).toHaveBeenCalledTimes(2);

    invalidatePlatformMeasurementsCache('efficient');
    await platformMeasurements('efficient');
    await platformMeasurements('frontier');
    expect(mockedGetPlatformMeasurements).toHaveBeenCalledTimes(3);

    invalidatePlatformMeasurementsCache();
    await platformMeasurements('efficient');
    await platformMeasurements('frontier');
    expect(mockedGetPlatformMeasurements).toHaveBeenCalledTimes(5);
  });

  test('fences an in-flight lookup started before invalidation from writing stale data', async () => {
    const pending = deferred<{ status: number; body: PlatformMeasurementsResponse }>();
    mockedGetPlatformMeasurements.mockImplementationOnce(() => pending.promise as never);

    const stale = platformMeasurements('efficient');
    invalidatePlatformMeasurementsCache('efficient');
    pending.resolve({ status: 200, body: { baseRouter: 'efficient', models: [] } });
    await expect(stale).resolves.toEqual({ baseRouter: 'efficient', models: [] });

    await expect(platformMeasurements('efficient')).resolves.toEqual(measurements('efficient'));
    expect(mockedGetPlatformMeasurements).toHaveBeenCalledTimes(2);
  });

  test('returns the existing HTTP 200/400/500 contract without re-parsing', async () => {
    const parse = jest.spyOn(PlatformMeasurementsResponseSchema, 'parse');

    const ok = await GET(request('efficient'));
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toEqual(measurements('efficient'));
    expect(parse).not.toHaveBeenCalled();

    const invalid = await GET(request('unknown'));
    expect(invalid.status).toBe(400);
    await expect(invalid.json()).resolves.toMatchObject({
      error: { code: 'invalid_request', message: 'router must be efficient or frontier' },
    });

    mockedGetPlatformMeasurements.mockResolvedValueOnce({
      status: 500,
      body: { error: 'worker failed' },
    });
    const failed = await GET(request('frontier'));
    expect(failed.status).toBe(500);
    await expect(failed.json()).resolves.toEqual({
      error: {
        code: 'internal_error',
        message: 'Could not load platform measurements. Try again.',
      },
    });
  });
});
