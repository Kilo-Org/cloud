import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { timingMiddleware } from './init';

type TimingOpts = Parameters<typeof timingMiddleware>[0];

const MOBILE_HEADERS = {
  'x-kilo-client': 'mobile',
  'x-kilo-app-platform': 'ios',
  'x-kilo-app-version': '1.2.3',
  'x-kilo-request-id': 'req-123',
};

const EXTENSION_HEADERS = { 'x-kilo-client': 'extension' };

function mobileCtx() {
  return { user: { id: 'u1' }, headersList: new Headers(MOBILE_HEADERS) };
}

function extensionCtx() {
  return { user: { id: 'u1' }, headersList: new Headers(EXTENSION_HEADERS) };
}

function runTiming(
  overrides: {
    path?: string;
    type?: TimingOpts['type'];
    ctx?: unknown;
    next?: () => Promise<{ ok: boolean; error?: unknown }>;
  } = {}
): Promise<{ ok: boolean; error?: unknown }> {
  return timingMiddleware({
    path: overrides.path ?? 'user.getMe',
    type: overrides.type ?? 'query',
    ctx: overrides.ctx ?? mobileCtx(),
    next: overrides.next ?? (async () => ({ ok: true })),
  } as unknown as TimingOpts);
}

let savedLogging: string | undefined;
let savedSampleRate: string | undefined;
let savedFailureSampleRate: string | undefined;
let savedDeploymentId: string | undefined;
let logSpy: jest.SpiedFunction<typeof console.log>;

beforeEach(() => {
  savedLogging = process.env.TRPC_TIMING_LOGGING;
  savedSampleRate = process.env.TRPC_TIMING_SAMPLE_RATE;
  savedFailureSampleRate = process.env.TRPC_TIMING_FAILURE_SAMPLE_RATE;
  savedDeploymentId = process.env.VERCEL_DEPLOYMENT_ID;
  process.env.TRPC_TIMING_LOGGING = '1';
  delete process.env.TRPC_TIMING_SAMPLE_RATE;
  delete process.env.TRPC_TIMING_FAILURE_SAMPLE_RATE;
  delete process.env.VERCEL_DEPLOYMENT_ID;
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  if (savedLogging === undefined) delete process.env.TRPC_TIMING_LOGGING;
  else process.env.TRPC_TIMING_LOGGING = savedLogging;
  if (savedSampleRate === undefined) delete process.env.TRPC_TIMING_SAMPLE_RATE;
  else process.env.TRPC_TIMING_SAMPLE_RATE = savedSampleRate;
  if (savedFailureSampleRate === undefined) delete process.env.TRPC_TIMING_FAILURE_SAMPLE_RATE;
  else process.env.TRPC_TIMING_FAILURE_SAMPLE_RATE = savedFailureSampleRate;
  if (savedDeploymentId === undefined) delete process.env.VERCEL_DEPLOYMENT_ID;
  else process.env.VERCEL_DEPLOYMENT_ID = savedDeploymentId;
  jest.restoreAllMocks();
});

function lines(): Record<string, unknown>[] {
  return logSpy.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
}

describe('timingMiddleware', () => {
  test('logs a mobile line with the client dimensions and userId', async () => {
    const result = await runTiming();

    expect(result).toEqual({ ok: true });
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(lines()[0]).toMatchObject({
      type: 'trpc_timing',
      surface: 'trpc',
      path: 'user.getMe',
      procedureType: 'query',
      ok: true,
      client: 'mobile',
      platform: 'ios',
      version: '1.2.3',
      requestId: 'req-123',
      userId: 'u1',
    });
    expect(lines()[0].durationMs).toEqual(expect.any(Number));
  });

  test('always logs mobile even at rate 0', async () => {
    process.env.TRPC_TIMING_SAMPLE_RATE = '0';

    await runTiming();

    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(lines()[0]).toMatchObject({ client: 'mobile', userId: 'u1' });
  });

  test('logs a verified UTS bearer mobile line without its raw userId', async () => {
    await runTiming({ ctx: { ...mobileCtx(), userBearerFamily: 'uts' } });

    expect(logSpy).toHaveBeenCalledTimes(1);
    const [line] = lines();
    expect(line).toMatchObject({ type: 'trpc_timing', client: 'mobile', path: 'user.getMe' });
    expect(line).not.toHaveProperty('userId');
  });

  test('emits nothing for a non-mobile request at rate 0', async () => {
    process.env.TRPC_TIMING_SAMPLE_RATE = '0';

    await runTiming({ path: 'kiloPass.getState', ctx: extensionCtx() });

    expect(logSpy).not.toHaveBeenCalled();
  });

  test('logs a sampled non-mobile line without userId', async () => {
    process.env.TRPC_TIMING_SAMPLE_RATE = '1';

    await runTiming({ path: 'kiloPass.getState', ctx: extensionCtx() });

    expect(logSpy).toHaveBeenCalledTimes(1);
    const [line] = lines();
    expect(line).toMatchObject({
      type: 'trpc_timing',
      path: 'kiloPass.getState',
      client: 'extension',
    });
    expect(line).not.toHaveProperty('userId');
  });

  test('samples an unrecognized client value at the base rate', async () => {
    process.env.TRPC_TIMING_SAMPLE_RATE = '0';

    await runTiming({
      path: 'kiloPass.getState',
      ctx: { user: null, headersList: new Headers({ 'x-kilo-client': 'mobile2' }) },
    });

    expect(logSpy).not.toHaveBeenCalled();
  });

  test('at rate 0, a FORBIDDEN failure still logs structured fields while a success logs nothing', async () => {
    process.env.TRPC_TIMING_SAMPLE_RATE = '0';
    process.env.VERCEL_DEPLOYMENT_ID = 'dpl_abc123';

    await runTiming({
      path: 'kiloPass.getState',
      ctx: extensionCtx(),
      next: async () => ({
        ok: false,
        error: {
          code: 'FORBIDDEN',
          message: 'denied for alice@example.com',
          data: { reason: 'org_membership_required' },
        },
      }),
    });

    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(lines()[0]).toMatchObject({
      ok: false,
      code: 'FORBIDDEN',
      status: 403,
      reason: 'org_membership_required',
      sampleRate: 1,
      deploymentId: 'dpl_abc123',
    });
    expect(JSON.stringify(lines()[0])).not.toContain('alice@example.com');

    logSpy.mockClear();
    await runTiming({ path: 'kiloPass.getState', ctx: extensionCtx() });
    expect(logSpy).not.toHaveBeenCalled();
  });

  test('does not put a raw error message into reason', async () => {
    process.env.TRPC_TIMING_SAMPLE_RATE = '0';

    await runTiming({
      path: 'kiloPass.getState',
      ctx: extensionCtx(),
      next: async () => ({
        ok: false,
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Database failed for alice@example.com',
          data: { reason: 'Database failed for alice@example.com' },
        },
      }),
    });

    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(lines()[0]).toMatchObject({
      ok: false,
      code: 'INTERNAL_SERVER_ERROR',
      status: 500,
      sampleRate: 1,
    });
    expect(lines()[0]).not.toHaveProperty('reason');
    expect(JSON.stringify(lines()[0])).not.toContain('alice@example.com');
  });

  test('preserves a bounded reason from a server TRPCError cause', async () => {
    process.env.TRPC_TIMING_SAMPLE_RATE = '0';

    await runTiming({
      path: 'kiloPass.getState',
      ctx: extensionCtx(),
      next: async () => ({
        ok: false,
        error: {
          code: 'TOO_MANY_REQUESTS',
          message: 'quota exceeded for alice@example.com',
          cause: { reason: 'quota_exceeded' },
        },
      }),
    });

    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(lines()[0]).toMatchObject({
      ok: false,
      code: 'TOO_MANY_REQUESTS',
      status: 429,
      reason: 'quota_exceeded',
      sampleRate: 1,
    });
    expect(JSON.stringify(lines()[0])).not.toContain('alice@example.com');
  });

  test('emits nothing when TRPC_TIMING_LOGGING is unset', async () => {
    delete process.env.TRPC_TIMING_LOGGING;
    process.env.TRPC_TIMING_SAMPLE_RATE = '1';

    await runTiming();

    expect(logSpy).not.toHaveBeenCalled();
  });
});
