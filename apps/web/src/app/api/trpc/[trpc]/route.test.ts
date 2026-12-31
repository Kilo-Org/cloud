import { afterEach, expect, it, jest } from '@jest/globals';
import { initTRPC, TRPCError } from '@trpc/server';
import {
  SessionCheckUnavailableError,
  type SessionCheckUnavailableError as SessionCheckUnavailableErrorClass,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

const mockCreateTRPCContext = jest.fn<() => Promise<object>>(async () => ({}));

jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: () => mockCreateTRPCContext(),
  // No context here refuses, so nothing is ever one.
  UtsBrowserSessionRefusal: class UtsBrowserSessionRefusal {},
}));

jest.mock('@/routers/root-router', () => {
  const { SessionCheckUnavailableError } = jest.requireActual<{
    SessionCheckUnavailableError: typeof SessionCheckUnavailableErrorClass;
  }>('@kilocode/web-shared/lib/uts-bff/browser-session-config');
  const t = initTRPC.create();
  const unavailable = (retryAfterSeconds: number | null) =>
    t.procedure.query(() => {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        cause: new SessionCheckUnavailableError(retryAfterSeconds),
      });
    });
  return {
    rootRouter: t.router({
      ok: t.procedure.query(() => 'ok'),
      echo: t.procedure
        .input((value: unknown) => value)
        .mutation(({ input }) => JSON.stringify(input).length),
      fail: t.procedure.query(() => {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'SYNTHETIC_SENSITIVE_TOKEN',
        });
      }),
      unavailable: unavailable(7),
      unavailableWithoutHint: unavailable(null),
      autoRoutingAnalytics: t.router({
        getDailySavings: t.procedure.query(() => ({ baselines: [] })),
        getSavingsBreakdown: t.procedure.query(() => ({ baselines: [] })),
        getSavings: t.procedure.query(() => ({ baselines: [] })),
        getSummary: t.procedure.query(() => ({})),
      }),
      kfactory: t.router({ uiAccess: t.procedure.query(() => true) }),
    }),
  };
});

afterEach(() => {
  jest.restoreAllMocks();
  mockCreateTRPCContext.mockReset();
  mockCreateTRPCContext.mockResolvedValue({});
});

it.each(['development', 'production', 'test'] as const)(
  'logs only safe batch error fields in development, with NODE_ENV=%s',
  async nodeEnv => {
    jest.replaceProperty(process, 'env', { ...process.env, NODE_ENV: nodeEnv });
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { GET } = await import('./route');

    const response = await GET(new Request('http://localhost/api/trpc/ok,fail?batch=1'));

    expect(response.status).toBe(207);
    if (nodeEnv === 'development') {
      expect(log.mock.calls).toEqual([['[trpc] query fail failed: BAD_REQUEST']]);
    } else {
      expect(log).not.toHaveBeenCalled();
    }
  }
);

it('bounds a chunked body before authenticating and still runs one within the bound', async () => {
  const { POST } = await import('./route');
  const chunked = (chunks: number) => {
    let sent = 0;
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      duplex: 'half',
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          sent += 1;
          if (sent === 1) controller.enqueue(new TextEncoder().encode('"'));
          else if (sent <= chunks + 1) controller.enqueue(new Uint8Array(1024 * 1024).fill(0x61));
          else {
            controller.enqueue(new TextEncoder().encode('"'));
            controller.close();
          }
        },
      }),
    };
    return POST(new Request('http://localhost/api/trpc/echo', init));
  };

  const oversized = await chunked(5);
  expect(oversized.status).toBe(413);
  await expect(oversized.json()).resolves.toMatchObject({
    error: { data: { code: 'PAYLOAD_TOO_LARGE' } },
  });
  expect(mockCreateTRPCContext).not.toHaveBeenCalled();

  const admitted = await chunked(1);
  expect(admitted.status).toBe(200);
  await expect(admitted.json()).resolves.toEqual({ result: { data: 1024 * 1024 + 2 } });
});

it('a context that could not check the credential answers 503 for JSONL and plain JSON', async () => {
  mockCreateTRPCContext.mockRejectedValue(
    new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'The credential could not be checked; retry later',
      cause: new SessionCheckUnavailableError(60),
    })
  );
  const { GET } = await import('./route');

  const jsonlHeaderSets: Record<string, string>[] = [
    { 'trpc-accept': 'application/jsonl' },
    { accept: 'application/jsonl' },
  ];
  for (const headers of jsonlHeaderSets) {
    const response = await GET(new Request('http://localhost/api/trpc/ok?batch=1', { headers }));
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('60');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const parsed: unknown = JSON.parse(await response.text());
    expect(Array.isArray(parsed)).toBe(false);
    const shape = parsed as { error: { message: string; data: { code: string } } };
    expect(shape.error.data.code).toBe('SERVICE_UNAVAILABLE');
    expect(shape.error.message).toBe('The credential could not be checked; retry later');
  }

  const plain = await GET(new Request('http://localhost/api/trpc/ok?batch=1'));
  expect(plain.status).toBe(503);
  expect(plain.headers.get('retry-after')).toBe('60');
  expect(plain.headers.get('cache-control')).toBe('no-store');
  expect(await plain.text()).toContain('SERVICE_UNAVAILABLE');
});

it('an unchecked UTS browser session answers 503 with its Retry-After; nothing else carries one', async () => {
  const { GET } = await import('./route');

  const unavailable = await GET(new Request('http://localhost/api/trpc/unavailable'));
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get('Retry-After')).toBe('7');

  const batched = await GET(new Request('http://localhost/api/trpc/ok,unavailable?batch=1'));
  expect(batched.status).toBe(207);
  expect(batched.headers.get('Retry-After')).toBe('7');

  const withoutHint = await GET(new Request('http://localhost/api/trpc/unavailableWithoutHint'));
  expect(withoutHint.status).toBe(503);
  expect(withoutHint.headers.get('Retry-After')).toBeNull();

  const other = await GET(new Request('http://localhost/api/trpc/ok,fail?batch=1'));
  expect(other.status).toBe(207);
  expect(other.headers.get('Retry-After')).toBeNull();
});

it('marks single and batched requests with a savings read private, no-store; others are unchanged', async () => {
  const { GET } = await import('./route');
  const cacheControl = async (url: string, headers?: Record<string, string>) => {
    const response = await GET(new Request(`http://localhost/api/trpc/${url}`, { headers }));
    expect(response.ok).toBe(true);
    // tRPC streams JSONL as chunked application/json.
    if (headers) expect(response.headers.get('transfer-encoding')).toBe('chunked');
    await response.text();
    return response.headers.get('cache-control');
  };

  expect(await cacheControl('autoRoutingAnalytics.getDailySavings')).toBe('private, no-store');
  expect(await cacheControl('ok,autoRoutingAnalytics.getDailySavings?batch=1')).toBe(
    'private, no-store'
  );
  // httpBatchStreamLink asks for JSONL with trpc-accept; tRPC also honours accept.
  expect(
    await cacheControl('autoRoutingAnalytics.getDailySavings,ok?batch=1', {
      'trpc-accept': 'application/jsonl',
    })
  ).toBe('private, no-store');
  expect(
    await cacheControl('autoRoutingAnalytics.getDailySavings,ok?batch=1', {
      accept: 'application/jsonl',
    })
  ).toBe('private, no-store');
  expect(await cacheControl('kfactory.uiAccess')).toBe('private, no-store');
  expect(await cacheControl('ok,kfactory.uiAccess?batch=1')).toBe('private, no-store');
  expect(await cacheControl('autoRoutingAnalytics.getSavingsBreakdown')).toBe('private, no-store');
  expect(await cacheControl('ok,autoRoutingAnalytics.getSavingsBreakdown?batch=1')).toBe(
    'private, no-store'
  );
  expect(await cacheControl('autoRoutingAnalytics.getSavings')).toBe('private, no-store');
  expect(await cacheControl('ok,autoRoutingAnalytics.getSavings?batch=1')).toBe(
    'private, no-store'
  );

  expect(await cacheControl('ok')).toBeNull();
  expect(await cacheControl('autoRoutingAnalytics.getSummary')).toBeNull();
  expect(await cacheControl('ok,autoRoutingAnalytics.getSummary?batch=1')).toBeNull();
});
