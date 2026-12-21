import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
  buildTimingLine,
  extractTimingError,
  isMobileDimensions,
  normalizeTimingReason,
  readClientDimensions,
  shouldLogTiming,
  timingSampleRate,
  withRestTiming,
} from './request-timing';

const MOBILE_HEADERS = {
  'x-kilo-client': 'mobile',
  'x-kilo-app-platform': 'ios',
  'x-kilo-app-version': '1.2.3',
  'x-kilo-request-id': 'req-123',
};

function parseLines(spy: jest.SpiedFunction<typeof console.log>): Record<string, unknown>[] {
  return spy.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
}

let savedSampleRate: string | undefined;
let savedFailureSampleRate: string | undefined;
let savedDeploymentId: string | undefined;
let logSpy: jest.SpiedFunction<typeof console.log>;

beforeEach(() => {
  savedSampleRate = process.env.TRPC_TIMING_SAMPLE_RATE;
  savedFailureSampleRate = process.env.TRPC_TIMING_FAILURE_SAMPLE_RATE;
  savedDeploymentId = process.env.VERCEL_DEPLOYMENT_ID;
  delete process.env.TRPC_TIMING_SAMPLE_RATE;
  delete process.env.TRPC_TIMING_FAILURE_SAMPLE_RATE;
  delete process.env.VERCEL_DEPLOYMENT_ID;
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  if (savedSampleRate === undefined) {
    delete process.env.TRPC_TIMING_SAMPLE_RATE;
  } else {
    process.env.TRPC_TIMING_SAMPLE_RATE = savedSampleRate;
  }
  if (savedFailureSampleRate === undefined) {
    delete process.env.TRPC_TIMING_FAILURE_SAMPLE_RATE;
  } else {
    process.env.TRPC_TIMING_FAILURE_SAMPLE_RATE = savedFailureSampleRate;
  }
  if (savedDeploymentId === undefined) {
    delete process.env.VERCEL_DEPLOYMENT_ID;
  } else {
    process.env.VERCEL_DEPLOYMENT_ID = savedDeploymentId;
  }
  jest.restoreAllMocks();
});

describe('readClientDimensions', () => {
  test('returns null for every dimension when headers are absent', () => {
    expect(readClientDimensions(undefined)).toEqual({
      client: null,
      platform: null,
      version: null,
      requestId: null,
    });
    expect(readClientDimensions(null)).toEqual({
      client: null,
      platform: null,
      version: null,
      requestId: null,
    });
    expect(readClientDimensions(new Headers())).toEqual({
      client: null,
      platform: null,
      version: null,
      requestId: null,
    });
  });

  test('reads the client dimension headers the app sends', () => {
    expect(readClientDimensions(new Headers(MOBILE_HEADERS))).toEqual({
      client: 'mobile',
      platform: 'ios',
      version: '1.2.3',
      requestId: 'req-123',
    });
  });

  test('records an unrecognized client or platform as other', () => {
    expect(
      readClientDimensions(
        new Headers({
          'x-kilo-client': 'mobile-handheld',
          'x-kilo-app-platform': 'windows',
        })
      )
    ).toEqual({
      client: 'other',
      platform: 'other',
      version: null,
      requestId: null,
    });
  });

  test('treats an empty client or platform header as absent', () => {
    expect(
      readClientDimensions(new Headers({ 'x-kilo-client': '', 'x-kilo-app-platform': '' }))
    ).toMatchObject({ client: null, platform: null });
  });

  test('drops a version that is malformed, empty or too long', () => {
    for (const version of ['1.2.3-beta', 'not-a-version', '', '1'.repeat(33)]) {
      expect(
        readClientDimensions(new Headers({ ...MOBILE_HEADERS, 'x-kilo-app-version': version }))
          .version
      ).toBeNull();
    }
    expect(
      readClientDimensions(new Headers({ ...MOBILE_HEADERS, 'x-kilo-app-version': '1.2.3' }))
        .version
    ).toBe('1.2.3');
  });

  test('drops a request id outside the allowed charset or length', () => {
    for (const requestId of ['req 123', 'req/123', 'a'.repeat(65)]) {
      expect(
        readClientDimensions(new Headers({ ...MOBILE_HEADERS, 'x-kilo-request-id': requestId }))
          .requestId
      ).toBeNull();
    }
    expect(
      readClientDimensions(
        new Headers({ ...MOBILE_HEADERS, 'x-kilo-request-id': '2f1c0d3e-4a5b-6789:00.11_a' })
      ).requestId
    ).toBe('2f1c0d3e-4a5b-6789:00.11_a');
  });
});

describe('isMobileDimensions', () => {
  test('is exactly the mobile client test', () => {
    expect(isMobileDimensions('mobile')).toBe(true);
    expect(isMobileDimensions('extension')).toBe(false);
    expect(isMobileDimensions(null)).toBe(false);
    expect(isMobileDimensions(undefined)).toBe(false);
  });
});

describe('shouldLogTiming', () => {
  test('always logs mobile, even at rate 0', () => {
    process.env.TRPC_TIMING_SAMPLE_RATE = '0';
    expect(shouldLogTiming({ client: 'mobile' })).toBe(true);
  });

  test('never logs a non-mobile client at rate 0', () => {
    process.env.TRPC_TIMING_SAMPLE_RATE = '0';
    expect(shouldLogTiming({ client: 'extension' })).toBe(false);
    expect(shouldLogTiming({ client: null })).toBe(false);
  });

  test('logs a non-mobile client at rate 1', () => {
    process.env.TRPC_TIMING_SAMPLE_RATE = '1';
    expect(shouldLogTiming({ client: 'extension' })).toBe(true);
  });

  test('falls back to the 0.01 default for a malformed value', () => {
    process.env.TRPC_TIMING_SAMPLE_RATE = 'not-a-number';
    const random = jest.spyOn(Math, 'random').mockReturnValue(0.005);
    expect(shouldLogTiming({ client: 'extension' })).toBe(true);
    random.mockReturnValue(0.5);
    expect(shouldLogTiming({ client: 'extension' })).toBe(false);
  });

  test('applies the base rate to an unrecognized client value', () => {
    process.env.TRPC_TIMING_SAMPLE_RATE = '0';
    expect(shouldLogTiming({ client: 'mobile2' })).toBe(false);
    expect(shouldLogTiming({ client: 'MOBILE' })).toBe(false);
    expect(shouldLogTiming({ client: 'other' })).toBe(false);
  });

  test('always logs failures at rate 0 while successes stay dropped', () => {
    process.env.TRPC_TIMING_SAMPLE_RATE = '0';
    expect(shouldLogTiming({ client: 'extension', ok: false })).toBe(true);
    expect(shouldLogTiming({ client: 'extension', status: 403 })).toBe(true);
    expect(shouldLogTiming({ client: null, status: 500 })).toBe(true);
    expect(shouldLogTiming({ client: 'extension', ok: true, status: 200 })).toBe(false);
    expect(timingSampleRate({ client: 'extension', ok: false })).toBe(1);
    expect(timingSampleRate({ client: 'extension', status: 403 })).toBe(1);
    expect(timingSampleRate({ client: 'mobile', ok: true })).toBe(1);
    expect(timingSampleRate({ client: 'extension', ok: true })).toBe(0);
  });

  test('TRPC_TIMING_FAILURE_SAMPLE_RATE=0 suppresses failures while the default logs 100%', () => {
    process.env.TRPC_TIMING_SAMPLE_RATE = '0';
    expect(shouldLogTiming({ client: 'extension', ok: false })).toBe(true);
    expect(timingSampleRate({ client: 'extension', ok: false })).toBe(1);

    process.env.TRPC_TIMING_FAILURE_SAMPLE_RATE = '0';
    expect(shouldLogTiming({ client: 'extension', ok: false })).toBe(false);
    expect(shouldLogTiming({ client: 'extension', status: 429 })).toBe(false);
    expect(timingSampleRate({ client: 'extension', ok: false })).toBe(0);
    // Mobile successes are unaffected by the failure knob.
    expect(shouldLogTiming({ client: 'mobile', ok: true })).toBe(true);

    process.env.TRPC_TIMING_FAILURE_SAMPLE_RATE = '0.1';
    expect(timingSampleRate({ client: 'extension', status: 500 })).toBe(0.1);
    const random = jest.spyOn(Math, 'random').mockReturnValue(0.05);
    expect(shouldLogTiming({ client: 'extension', status: 500 })).toBe(true);
    random.mockReturnValue(0.5);
    expect(shouldLogTiming({ client: 'extension', status: 500 })).toBe(false);

    process.env.TRPC_TIMING_FAILURE_SAMPLE_RATE = 'not-a-number';
    expect(timingSampleRate({ client: 'extension', ok: false })).toBe(1);
    process.env.TRPC_TIMING_FAILURE_SAMPLE_RATE = '2';
    expect(timingSampleRate({ client: 'extension', ok: false })).toBe(1);
  });
});

describe('extractTimingError / normalizeTimingReason', () => {
  test('extracts code, mapped status and bounded reason without the message', () => {
    expect(
      extractTimingError({
        code: 'FORBIDDEN',
        message: 'user alice@example.com was denied access to secret',
        data: { reason: 'org_membership_required' },
      })
    ).toEqual({ code: 'FORBIDDEN', status: 403, reason: 'org_membership_required' });
  });

  test('rejects Object.prototype keys as codes', () => {
    expect(extractTimingError({ code: 'constructor' })).toEqual({});
    expect(extractTimingError({ code: 'toString' })).toEqual({});
    expect(extractTimingError({ code: 'hasOwnProperty' })).toEqual({});
  });

  test('maps PAYMENT_REQUIRED to status 402', () => {
    expect(extractTimingError({ code: 'PAYMENT_REQUIRED' })).toEqual({
      code: 'PAYMENT_REQUIRED',
      status: 402,
    });
  });

  test('reads only the bounded reason from a plain-object cause (server TRPCError)', () => {
    expect(
      extractTimingError({
        code: 'TOO_MANY_REQUESTS',
        message: 'quota exceeded for alice@example.com',
        cause: { reason: 'quota_exceeded' },
      })
    ).toEqual({ code: 'TOO_MANY_REQUESTS', status: 429, reason: 'quota_exceeded' });
    // The wrapped cause's status is not the status tRPC returned: status comes
    // from the BAD_REQUEST mapping (400), never the cause's 422.
    expect(
      extractTimingError({
        code: 'BAD_REQUEST',
        cause: { status: 422, reason: 'quota_exceeded' },
      })
    ).toEqual({ code: 'BAD_REQUEST', status: 400, reason: 'quota_exceeded' });
    expect(
      extractTimingError({
        code: 'SERVICE_UNAVAILABLE',
        cause: { httpStatus: 500, status: 500, reason: 'Invalid Input!' },
      })
    ).toEqual({ code: 'SERVICE_UNAVAILABLE', status: 503 });
    // Subclasses that nest the slug under a plain-object `failure` keep it,
    // whether the failure hangs off the cause or the error itself.
    expect(
      extractTimingError({
        code: 'FORBIDDEN',
        cause: { failure: { kind: 'refused', reason: 'insecure_url' } },
      })
    ).toEqual({ code: 'FORBIDDEN', status: 403, reason: 'insecure_url' });
    expect(
      extractTimingError({
        code: 'FORBIDDEN',
        failure: { kind: 'refused', reason: 'insecure_url' },
      })
    ).toEqual({ code: 'FORBIDDEN', status: 403, reason: 'insecure_url' });
  });

  test('prefers data.httpStatus and drops unknown codes and unsafe reasons', () => {
    expect(
      extractTimingError({
        code: 'NOT_A_CODE',
        message: 'boom',
        data: { httpStatus: 429, reason: 'Denied for alice@example.com!' },
      })
    ).toEqual({ status: 429 });
    expect(normalizeTimingReason('Denied for alice@example.com!')).toBeUndefined();
    expect(normalizeTimingReason('a'.repeat(65))).toBeUndefined();
    expect(normalizeTimingReason('rate_limited:burst-1.2')).toBe('rate_limited:burst-1.2');
    expect(normalizeTimingReason(42)).toBeUndefined();
  });
});

describe('buildTimingLine', () => {
  test('includes userId only on a mobile line', () => {
    const mobile = buildTimingLine({
      surface: 'trpc',
      path: 'user.getMe',
      procedureType: 'query',
      durationMs: 12,
      ok: true,
      userId: 'u1',
      dimensions: readClientDimensions(new Headers(MOBILE_HEADERS)),
    });
    expect(mobile).toEqual({
      type: 'trpc_timing',
      surface: 'trpc',
      path: 'user.getMe',
      procedureType: 'query',
      durationMs: 12,
      ok: true,
      sampleRate: 1,
      client: 'mobile',
      platform: 'ios',
      version: '1.2.3',
      requestId: 'req-123',
      userId: 'u1',
    });

    const sampled = buildTimingLine({
      surface: 'trpc',
      path: 'kiloPass.getState',
      procedureType: 'query',
      durationMs: 8,
      ok: true,
      userId: 'u1',
      dimensions: readClientDimensions(new Headers({ 'x-kilo-client': 'extension' })),
    });
    expect(sampled).not.toHaveProperty('userId');
    expect(sampled).toMatchObject({ client: 'extension', type: 'trpc_timing', sampleRate: 0.01 });
  });

  test('attaches status, code, bounded reason, sampleRate and deploymentId', () => {
    process.env.TRPC_TIMING_SAMPLE_RATE = '0';
    process.env.VERCEL_DEPLOYMENT_ID = 'dpl_abc123';
    const line = buildTimingLine({
      surface: 'trpc',
      path: 'user.getMe',
      procedureType: 'query',
      durationMs: 5,
      ok: false,
      code: 'FORBIDDEN',
      reason: 'org_membership_required',
      dimensions: readClientDimensions(new Headers({ 'x-kilo-client': 'extension' })),
    });
    expect(line).toMatchObject({
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      reason: 'org_membership_required',
      sampleRate: 1,
      deploymentId: 'dpl_abc123',
    });
  });

  test('drops a prototype-key code instead of deriving a status from it', () => {
    const line = buildTimingLine({
      surface: 'trpc',
      durationMs: 5,
      ok: false,
      code: 'constructor',
      dimensions: readClientDimensions(new Headers({ 'x-kilo-client': 'extension' })),
    });
    expect(line).not.toHaveProperty('code');
    expect(line).not.toHaveProperty('status');
  });

  test('omits an unsafe reason instead of logging raw error text', () => {
    const line = buildTimingLine({
      surface: 'trpc',
      durationMs: 5,
      ok: false,
      code: 'INTERNAL_SERVER_ERROR',
      reason: 'Database failed for alice@example.com with token abc',
      dimensions: readClientDimensions(new Headers({ 'x-kilo-client': 'extension' })),
    });
    expect(line).not.toHaveProperty('reason');
    expect(JSON.stringify(line)).not.toContain('alice@example.com');
  });
});

describe('withRestTiming', () => {
  // The REST line is sampled like the tRPC line. These cases use requests with
  // no client headers (or mobile headers) and assert unconditional logging, so
  // pin the rate to 100% here; the sampling cases below set their own rate.
  beforeEach(() => {
    process.env.TRPC_TIMING_SAMPLE_RATE = '1';
  });

  test('emits exactly one api_timing line with the exact pattern and client dimensions', async () => {
    const handler = jest.fn<(request: Request, ctx: unknown) => Promise<Response>>(
      async () => new Response('ok', { status: 200 })
    );
    const wrapped = withRestTiming('/api/openrouter/[...path]', handler);
    const request = new Request('https://app.kilo.ai/api/openrouter/chat/completions', {
      method: 'POST',
      headers: MOBILE_HEADERS,
    });
    const ctx = { marker: 'ctx' };

    const response = await wrapped(request, ctx);

    expect(response.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(request, ctx);
    expect(logSpy).toHaveBeenCalledTimes(1);
    const [line] = parseLines(logSpy);
    expect(line).toMatchObject({
      type: 'api_timing',
      surface: 'rest',
      route: '/api/openrouter/[...path]',
      method: 'POST',
      ok: true,
      client: 'mobile',
      platform: 'ios',
      version: '1.2.3',
      requestId: 'req-123',
    });
    expect(line.durationMs).toEqual(expect.any(Number));
    expect(line).not.toHaveProperty('userId');
  });

  test('records an unrecognized client, platform and shape as other or null', async () => {
    const handler = jest.fn(async () => new Response('ok', { status: 200 }));
    const wrapped = withRestTiming('/api/openrouter/[...path]', handler);
    const request = new Request('https://app.kilo.ai/api/openrouter/chat/completions', {
      method: 'POST',
      headers: {
        'x-kilo-client': 'mobile-handheld',
        'x-kilo-app-platform': 'executor',
        'x-kilo-app-version': 'v1.2.3',
        'x-kilo-request-id': 'r'.repeat(300),
      },
    });

    await wrapped(request, undefined);

    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(parseLines(logSpy)[0]).toMatchObject({
      client: 'other',
      platform: 'other',
      version: null,
      requestId: null,
    });
  });

  test('logs and re-throws when the handler throws', async () => {
    const failure = new Error('handler exploded');
    const handler = jest.fn(async () => {
      throw failure;
    });
    const wrapped = withRestTiming('/api/openrouter/[...path]', handler);

    await expect(
      wrapped(new Request('https://app.kilo.ai/api/openrouter/chat/completions'), undefined)
    ).rejects.toBe(failure);

    expect(logSpy).toHaveBeenCalledTimes(1);
    const [line] = parseLines(logSpy);
    expect(line).toMatchObject({ type: 'api_timing', surface: 'rest', ok: false });
  });

  test('stays silent when the pathname is outside its prefix (gateway re-wrap)', async () => {
    const handler = jest.fn(async () => new Response('ok', { status: 200 }));
    const wrapped = withRestTiming('/api/openrouter/[...path]', handler);

    await wrapped(new Request('https://app.kilo.ai/api/other/route'), undefined);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(logSpy).not.toHaveBeenCalled();
  });

  test('checks the static prefix of a dynamic [param] pattern', async () => {
    const handler = jest.fn(async () => new Response('ok', { status: 200 }));
    const wrapped = withRestTiming('/api/sessions/[id]/messages', handler);

    await wrapped(new Request('https://app.kilo.ai/api/sessions/abc/messages'), undefined);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(parseLines(logSpy)[0]).toMatchObject({
      route: '/api/sessions/[id]/messages',
      client: null,
    });

    await wrapped(new Request('https://app.kilo.ai/api/openrouter/chat/completions'), undefined);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(logSpy).toHaveBeenCalledTimes(1);
  });

  test('a malformed header never throws into the request path', async () => {
    const handler = jest.fn(async () => new Response('ok', { status: 200 }));
    const wrapped = withRestTiming('/api/openrouter/[...path]', handler);
    const request = new Request('https://app.kilo.ai/api/openrouter/chat/completions');
    Object.defineProperty(request, 'headers', {
      get() {
        throw new Error('malformed headers');
      },
    });

    const response = await wrapped(request, undefined);

    expect(response.status).toBe(200);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(parseLines(logSpy)[0]).toMatchObject({ client: null, requestId: null });
  });

  test('a throwing console.log never throws into the request path', async () => {
    logSpy.mockImplementation(() => {
      throw new Error('log sink down');
    });
    const handler = jest.fn(async () => new Response('ok', { status: 200 }));
    const wrapped = withRestTiming('/api/openrouter/[...path]', handler);

    const response = await wrapped(
      new Request('https://app.kilo.ai/api/openrouter/chat/completions'),
      undefined
    );

    expect(response.status).toBe(200);
  });

  test('logs a server error status as not ok', async () => {
    const handler = jest.fn(async () => new Response('boom', { status: 503 }));
    const wrapped = withRestTiming('/api/openrouter/[...path]', handler);

    await wrapped(new Request('https://app.kilo.ai/api/openrouter/chat/completions'), undefined);

    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(parseLines(logSpy)[0]).toMatchObject({ ok: false, route: '/api/openrouter/[...path]' });
  });
});

// The extension's model calls land on `/api/gateway/v1/chat/completions` at
// high volume, so a non-mobile REST line is sampled like a tRPC line while
// mobile stays at 100%.
describe('withRestTiming sampling policy', () => {
  const gatewayRequest = (headers?: Record<string, string>) =>
    new Request('https://app.kilo.ai/api/gateway/v1/chat/completions', {
      method: 'POST',
      ...(headers === undefined ? {} : { headers }),
    });

  test('at rate 0, drops extension and no-client lines but logs the mobile line', async () => {
    process.env.TRPC_TIMING_SAMPLE_RATE = '0';
    const wrapped = withRestTiming(
      '/api/gateway/[...path]',
      jest.fn(async () => new Response('ok', { status: 200 }))
    );

    await wrapped(gatewayRequest({ 'x-kilo-client': 'extension' }), undefined);
    expect(logSpy).not.toHaveBeenCalled();

    await wrapped(gatewayRequest(), undefined);
    expect(logSpy).not.toHaveBeenCalled();

    await wrapped(gatewayRequest(MOBILE_HEADERS), undefined);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(parseLines(logSpy)[0]).toMatchObject({
      type: 'api_timing',
      client: 'mobile',
      route: '/api/gateway/[...path]',
    });
  });

  test('at rate 1, logs both the extension line and the no-client line', async () => {
    process.env.TRPC_TIMING_SAMPLE_RATE = '1';
    const wrapped = withRestTiming(
      '/api/gateway/[...path]',
      jest.fn(async () => new Response('ok', { status: 200 }))
    );

    await wrapped(gatewayRequest({ 'x-kilo-client': 'extension' }), undefined);
    await wrapped(gatewayRequest(), undefined);

    expect(logSpy).toHaveBeenCalledTimes(2);
    expect(parseLines(logSpy)).toEqual([
      expect.objectContaining({ type: 'api_timing', client: 'extension' }),
      expect.objectContaining({ type: 'api_timing', client: null }),
    ]);
  });

  test('at rate 0, a 403 failure still logs with sampleRate 1 while a 200 logs nothing', async () => {
    process.env.TRPC_TIMING_SAMPLE_RATE = '0';
    const failing = withRestTiming(
      '/api/gateway/[...path]',
      jest.fn(async () => new Response('denied', { status: 403 }))
    );
    await failing(gatewayRequest({ 'x-kilo-client': 'extension' }), undefined);
    expect(logSpy).toHaveBeenCalledTimes(1);
    // Existing `ok` semantics are preserved (`status < 500`); `status` carries the 4xx.
    expect(parseLines(logSpy)[0]).toMatchObject({
      type: 'api_timing',
      status: 403,
      ok: true,
      sampleRate: 1,
      client: 'extension',
    });

    logSpy.mockClear();
    const succeeding = withRestTiming(
      '/api/gateway/[...path]',
      jest.fn(async () => new Response('ok', { status: 200 }))
    );
    await succeeding(gatewayRequest({ 'x-kilo-client': 'extension' }), undefined);
    expect(logSpy).not.toHaveBeenCalled();
  });

  test('at rate 0, an unrecognized client value is not logged', async () => {
    process.env.TRPC_TIMING_SAMPLE_RATE = '0';
    const wrapped = withRestTiming(
      '/api/gateway/[...path]',
      jest.fn(async () => new Response('ok', { status: 200 }))
    );

    await wrapped(gatewayRequest({ 'x-kilo-client': 'mobile-app' }), undefined);
    await wrapped(gatewayRequest({ 'x-kilo-client': 'MOBILE' }), undefined);

    expect(logSpy).not.toHaveBeenCalled();
  });
});
