import type { BrokerProofOptions, MintRequest, MintResult } from '@kilocode/sts-contracts';
import { UTS_ENDPOINTS, UTS_GRANTS_LIVE_PATH } from '@kilocode/uts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env, UtsConfig } from '../../src/env';
import type { MintOptions } from '../../src/http';
import { runWithTraceContext } from '../../src/trace';
import { postWeb, type WebPostCall } from '../../src/web-internal';

const routeState = vi.hoisted(() => ({
  grantsLive: null as null | ((request: Request) => Promise<Response>),
}));

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
}));

vi.mock('../../src/grants/live', () => ({
  handleGrantsLiveRequest: (request: Request) =>
    routeState.grantsLive?.(request) ?? Promise.resolve(new Response(null, { status: 500 })),
  identityStoreGrantsLive: () => async () => {
    throw new Error('unexpected grants live read');
  },
}));

const { handleRequest } = await import('../../src/http');

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'example.test', origins: ['https://example.test'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

const traceEnv = {
  UTS_ENVIRONMENT: 'production',
  DO_JURISDICTION: 'eu',
  PAT_LOOKUP_CONNECTIONS: '32',
  WEBAUTHN_RP_ID: 'example.test',
  WEBAUTHN_ORIGINS: 'https://example.test',
} as unknown as Env;

const executionContext = {
  waitUntil: () => undefined,
  passThroughOnException: () => undefined,
} as unknown as ExecutionContext;

const mintOptions: MintOptions = {
  authorizationHandoff: null,
  signer: null,
  scopes: () => null,
  recordingMailer: null,
  serviceTokens: async () => ({ status: 'missing' }),
  botTokenCallers: async () => ({ status: 'missing' }),
  runtimeDelegationCallers: async () => ({ status: 'missing' }),
  metadataFetcher: async () => {
    throw new Error('unexpected metadata fetch');
  },
  stsCallers: null,
};

const brokerProof: BrokerProofOptions = {
  key: 'synthetic-uts-web-internal-broker-key',
  caller: 'uts',
  environment: 'development',
};

const TRACE_A = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const TRACE_B = '00-11111111111111111111111111111111-2222222222222222-01';
const STATE_A = 'vendor=alpha';
const STATE_B = 'vendor=beta';

function sts(barrier?: Promise<void>): { mintTokens(request: MintRequest): Promise<MintResult> } {
  return {
    mintTokens: async request => {
      await barrier;
      return {
        status: 'ok',
        tokens: request.tokens.map(({ audience, scope }) => ({
          status: 'issued' as const,
          audience,
          scope,
          token: 'synthetic-web-token',
          jti: 'synthetic-jti',
          expiresAt: Math.floor(Date.now() / 1000) + 3_600,
        })),
      };
    },
  };
}

const ctx = { waitUntil: () => undefined };

type Captured = {
  traceparent: string | null;
  tracestate: string | null;
  authorization: string | null;
  contentType: string | null;
  marker: string | null;
};

function captureFetch(): Captured[] {
  const captured: Captured[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    const headers = new Headers(init?.headers);
    captured.push({
      traceparent: headers.get('traceparent'),
      tracestate: headers.get('tracestate'),
      authorization: headers.get('authorization'),
      contentType: headers.get('content-type'),
      marker: headers.get('x-test-marker'),
    });
    return new Response('{}', { status: 200 });
  });
  return captured;
}

function call(overrides: Partial<WebPostCall> = {}): WebPostCall {
  return {
    scope: 'web:operator.read',
    path: '/api/test',
    body: { ok: true },
    brokerProof,
    ...overrides,
  };
}

afterEach(() => vi.restoreAllMocks());

describe('postWeb cancellation', () => {
  it('returns a timeout before minting or fetching when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const binding = sts();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const result = await postWeb(binding, config, ctx, call({ signal: controller.signal }));
    expect(result).toEqual({ status: 'request_failed', reason: 'timeout' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('aborts a pending fetch promptly with a timeout when the caller signal aborts', async () => {
    vi.useFakeTimers();
    try {
      const fetchCalled = Promise.withResolvers<void>();
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
        const signal = init?.signal;
        fetchCalled.resolve();
        return new Promise<Response>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      });
      const controller = new AbortController();
      let result: Awaited<ReturnType<typeof postWeb>> | undefined;
      const pending = postWeb(sts(), config, ctx, call({ signal: controller.signal })).then(
        answer => {
          result = answer;
          return answer;
        }
      );
      await vi.advanceTimersByTimeAsync(10);
      await fetchCalled.promise;
      controller.abort();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toEqual({ status: 'request_failed', reason: 'timeout' });
      await expect(pending).resolves.toEqual({ status: 'request_failed', reason: 'timeout' });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns a timeout immediately without minting or fetching when the deadline is already spent', async () => {
    const binding = sts();
    const mintSpy = vi.spyOn(binding, 'mintTokens');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const result = await postWeb(binding, config, ctx, call({ timeoutMs: 0 }));
    expect(result).toEqual({ status: 'request_failed', reason: 'timeout' });
    expect(mintSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns a timeout without fetching when the STS mint spends the whole deadline', async () => {
    vi.useFakeTimers();
    try {
      const mintStarted = Promise.withResolvers<void>();
      const mintGate = Promise.withResolvers<void>();
      const binding = {
        mintTokens: vi.fn(async (request: MintRequest): Promise<MintResult> => {
          mintStarted.resolve();
          await mintGate.promise;
          return {
            status: 'ok',
            tokens: request.tokens.map(({ audience, scope }) => ({
              status: 'issued' as const,
              audience,
              scope,
              token: 'synthetic-web-token',
              jti: 'synthetic-jti',
              expiresAt: Math.floor(Date.now() / 1000) + 3_600,
            })),
          };
        }),
      };
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const pending = postWeb(binding, config, ctx, call({ timeoutMs: 25 }));
      await vi.advanceTimersByTimeAsync(10);
      await mintStarted.promise;
      await vi.advanceTimersByTimeAsync(20);
      mintGate.resolve();
      await expect(pending).resolves.toEqual({ status: 'request_failed', reason: 'timeout' });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps token-failure classification when a denied STS answer arrives after the deadline', async () => {
    vi.useFakeTimers();
    try {
      const mintStarted = Promise.withResolvers<void>();
      const mintGate = Promise.withResolvers<void>();
      const binding = {
        mintTokens: vi.fn(async (request: MintRequest): Promise<MintResult> => {
          mintStarted.resolve();
          await mintGate.promise;
          return {
            status: 'ok',
            tokens: request.tokens.map(({ audience, scope }) => ({
              status: 'denied' as const,
              audience,
              scope,
              reason: 'scope_not_allowed' as const,
            })),
          };
        }),
      };
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const pending = postWeb(binding, config, ctx, call({ timeoutMs: 25 }));
      await vi.advanceTimersByTimeAsync(10);
      await mintStarted.promise;
      await vi.advanceTimersByTimeAsync(20);
      mintGate.resolve();
      await expect(pending).resolves.toEqual({
        status: 'token_failed',
        reason: 'token_denied',
        deniedReason: 'scope_not_allowed',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('subtracts STS mint time from the fetch timeout budget', async () => {
    vi.useFakeTimers();
    try {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
        const signal = init?.signal;
        return new Promise<Response>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      });
      const mintStarted = Promise.withResolvers<void>();
      const mintGate = Promise.withResolvers<void>();
      const binding = {
        mintTokens: vi.fn(async (request: MintRequest): Promise<MintResult> => {
          mintStarted.resolve();
          await mintGate.promise;
          return {
            status: 'ok',
            tokens: request.tokens.map(({ audience, scope }) => ({
              status: 'issued' as const,
              audience,
              scope,
              token: 'synthetic-web-token',
              jti: 'synthetic-jti',
              expiresAt: Math.floor(Date.now() / 1000) + 3_600,
            })),
          };
        }),
      };
      let settled = false;
      const pending = postWeb(binding, config, ctx, call({ timeoutMs: 100 })).then(result => {
        settled = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(10);
      await mintStarted.promise;
      await vi.advanceTimersByTimeAsync(30);
      mintGate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(59);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      await expect(pending).resolves.toEqual({ status: 'request_failed', reason: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns a timeout promptly without fetching when the signal aborts during the STS mint', async () => {
    vi.useFakeTimers();
    try {
      const mintCalled = Promise.withResolvers<void>();
      const binding = {
        mintTokens: vi.fn(async () => {
          mintCalled.resolve();
          return await new Promise<MintResult>(() => undefined);
        }),
      };
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const controller = new AbortController();
      let result: Awaited<ReturnType<typeof postWeb>> | undefined;
      const pending = postWeb(binding, config, ctx, call({ signal: controller.signal })).then(
        answer => {
          result = answer;
          return answer;
        }
      );
      await vi.advanceTimersByTimeAsync(10);
      await mintCalled.promise;
      controller.abort();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toEqual({ status: 'request_failed', reason: 'timeout' });
      await expect(pending).resolves.toEqual({ status: 'request_failed', reason: 'timeout' });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('postWeb W3C trace context', () => {
  it('propagates ambient traceparent and tracestate', async () => {
    const captured = captureFetch();
    const result = await runWithTraceContext(
      { traceparent: TRACE_A, tracestate: STATE_A, traceId: '4bf92f3577b34da6a3ce929d0e0e4736' },
      () => postWeb(sts(), config, ctx, call())
    );
    expect(result.status).toBe('sent');
    expect(captured[0]).toMatchObject({ traceparent: TRACE_A, tracestate: STATE_A });
  });

  it('propagates explicit valid traceparent and tracestate without ambient fallback', async () => {
    const captured = captureFetch();
    await runWithTraceContext(
      { traceparent: TRACE_B, tracestate: STATE_B, traceId: '11111111111111111111111111111111' },
      () =>
        postWeb(
          sts(),
          config,
          ctx,
          call({ headers: { traceparent: TRACE_A, tracestate: STATE_A } })
        )
    );
    expect(captured[0]).toMatchObject({ traceparent: TRACE_A, tracestate: STATE_A });
  });

  it('propagates traceparent alone when tracestate is absent', async () => {
    const captured = captureFetch();
    await runWithTraceContext(
      { traceparent: TRACE_A, traceId: '4bf92f3577b34da6a3ce929d0e0e4736' },
      () => postWeb(sts(), config, ctx, call())
    );
    expect(captured[0]).toMatchObject({ traceparent: TRACE_A, tracestate: null });
  });

  it('drops malformed explicit traceparent together with tracestate', async () => {
    const captured = captureFetch();
    await postWeb(
      sts(),
      config,
      ctx,
      call({ headers: { traceparent: 'not-a-traceparent', tracestate: STATE_A } })
    );
    expect(captured[0]).toMatchObject({ traceparent: null, tracestate: null });
  });

  it('drops orphaned explicit tracestate without traceparent', async () => {
    const captured = captureFetch();
    await postWeb(sts(), config, ctx, call({ headers: { tracestate: STATE_A } }));
    expect(captured[0]).toMatchObject({ traceparent: null, tracestate: null });
  });

  it('does not fall back to ambient context when explicit tracestate is orphaned', async () => {
    const captured = captureFetch();
    await runWithTraceContext(
      { traceparent: TRACE_B, tracestate: STATE_B, traceId: '11111111111111111111111111111111' },
      () => postWeb(sts(), config, ctx, call({ headers: { tracestate: STATE_A } }))
    );
    expect(captured[0]).toMatchObject({ traceparent: null, tracestate: null });
  });

  it('drops only malformed explicit tracestate while preserving valid traceparent', async () => {
    const captured = captureFetch();
    await postWeb(
      sts(),
      config,
      ctx,
      call({ headers: { traceparent: TRACE_A, tracestate: 'x'.repeat(513) } })
    );
    expect(captured[0]).toMatchObject({ traceparent: TRACE_A, tracestate: null });
  });

  it('uses explicit trace context without mixing ambient tracestate', async () => {
    const captured = captureFetch();
    await runWithTraceContext(
      { traceparent: TRACE_B, tracestate: STATE_B, traceId: '11111111111111111111111111111111' },
      () => postWeb(sts(), config, ctx, call({ headers: { traceparent: TRACE_A } }))
    );
    expect(captured[0]).toMatchObject({ traceparent: TRACE_A, tracestate: null });
  });

  it('does not fall back to ambient context when explicit trace headers are malformed', async () => {
    const captured = captureFetch();
    await runWithTraceContext(
      { traceparent: TRACE_B, tracestate: STATE_B, traceId: '11111111111111111111111111111111' },
      () =>
        postWeb(
          sts(),
          config,
          ctx,
          call({ headers: { traceparent: 'malformed', tracestate: STATE_A } })
        )
    );
    expect(captured[0]).toMatchObject({ traceparent: null, tracestate: null });
  });

  it('sends no trace headers for untraced requests', async () => {
    const captured = captureFetch();
    await postWeb(sts(), config, ctx, call());
    expect(captured[0]).toMatchObject({ traceparent: null, tracestate: null });
  });

  it('isolates an untraced scope nested inside an outer trace context', async () => {
    const captured = captureFetch();
    await runWithTraceContext(
      { traceparent: TRACE_A, tracestate: STATE_A, traceId: '4bf92f3577b34da6a3ce929d0e0e4736' },
      () => runWithTraceContext(undefined, () => postWeb(sts(), config, ctx, call()))
    );
    expect(captured[0]).toMatchObject({ traceparent: null, tracestate: null });
  });

  it('isolates concurrent AsyncLocalStorage trace contexts', async () => {
    const captured = captureFetch();
    let release!: () => void;
    const barrier = new Promise<void>(resolve => {
      release = resolve;
    });
    const pending = [
      runWithTraceContext(
        { traceparent: TRACE_A, tracestate: STATE_A, traceId: '4bf92f3577b34da6a3ce929d0e0e4736' },
        () => postWeb(sts(barrier), config, ctx, call({ headers: { 'x-test-marker': 'a' } }))
      ),
      runWithTraceContext(
        { traceparent: TRACE_B, tracestate: STATE_B, traceId: '11111111111111111111111111111111' },
        () => postWeb(sts(barrier), config, ctx, call({ headers: { 'x-test-marker': 'b' } }))
      ),
    ];
    release();
    await Promise.all(pending);
    const byMarker = new Map(captured.map(entry => [entry.marker, entry]));
    expect(byMarker.get('a')).toMatchObject({ traceparent: TRACE_A, tracestate: STATE_A });
    expect(byMarker.get('b')).toMatchObject({ traceparent: TRACE_B, tracestate: STATE_B });
  });

  it('propagates valid request trace context through handleRequest to postWeb', async () => {
    const captured = captureFetch();
    routeState.grantsLive = async () => {
      const posted = await postWeb(sts(), config, executionContext, call());
      return posted.status === 'sent' ? posted.response : new Response(null, { status: 500 });
    };
    const response = await handleRequest(
      new Request(`${config.endpoints.issuer}${UTS_GRANTS_LIVE_PATH}`, {
        method: 'POST',
        headers: { traceparent: TRACE_A, tracestate: STATE_A },
        body: '{}',
      }),
      traceEnv,
      executionContext,
      mintOptions
    );
    expect(response.status).toBe(200);
    expect(captured[0]).toMatchObject({ traceparent: TRACE_A, tracestate: STATE_A });
  });

  it('drops malformed request trace context in handleRequest', async () => {
    const captured = captureFetch();
    routeState.grantsLive = async () => {
      const posted = await postWeb(sts(), config, executionContext, call());
      return posted.status === 'sent' ? posted.response : new Response(null, { status: 500 });
    };
    await handleRequest(
      new Request(`${config.endpoints.issuer}${UTS_GRANTS_LIVE_PATH}`, {
        method: 'POST',
        headers: { traceparent: 'not-a-traceparent', tracestate: STATE_A },
        body: '{}',
      }),
      traceEnv,
      executionContext,
      mintOptions
    );
    expect(captured[0]).toMatchObject({ traceparent: null, tracestate: null });
  });

  it('drops only malformed request tracestate in handleRequest', async () => {
    const captured = captureFetch();
    routeState.grantsLive = async () => {
      const posted = await postWeb(sts(), config, executionContext, call());
      return posted.status === 'sent' ? posted.response : new Response(null, { status: 500 });
    };
    await handleRequest(
      new Request(`${config.endpoints.issuer}${UTS_GRANTS_LIVE_PATH}`, {
        method: 'POST',
        headers: { traceparent: TRACE_A, tracestate: 'x'.repeat(513) },
        body: '{}',
      }),
      traceEnv,
      executionContext,
      mintOptions
    );
    expect(captured[0]).toMatchObject({ traceparent: TRACE_A, tracestate: null });
  });

  it('sends no trace headers for untraced handleRequest calls', async () => {
    const captured = captureFetch();
    routeState.grantsLive = async () => {
      const posted = await postWeb(sts(), config, executionContext, call());
      return posted.status === 'sent' ? posted.response : new Response(null, { status: 500 });
    };
    await handleRequest(
      new Request(`${config.endpoints.issuer}${UTS_GRANTS_LIVE_PATH}`, {
        method: 'POST',
        body: '{}',
      }),
      traceEnv,
      executionContext,
      mintOptions
    );
    expect(captured[0]).toMatchObject({ traceparent: null, tracestate: null });
  });

  it('isolates concurrent handleRequest trace contexts end to end', async () => {
    const captured = captureFetch();
    let release!: () => void;
    const barrier = new Promise<void>(resolve => {
      release = resolve;
    });
    routeState.grantsLive = async request => {
      const marker = request.headers.get('x-test-marker') ?? undefined;
      const posted = await postWeb(
        sts(barrier),
        config,
        executionContext,
        call(marker === undefined ? {} : { headers: { 'x-test-marker': marker } })
      );
      return posted.status === 'sent' ? posted.response : new Response(null, { status: 500 });
    };
    const dispatch = (headers: Record<string, string>) =>
      handleRequest(
        new Request(`${config.endpoints.issuer}${UTS_GRANTS_LIVE_PATH}`, {
          method: 'POST',
          headers,
          body: '{}',
        }),
        traceEnv,
        executionContext,
        mintOptions
      );
    const pending = [
      dispatch({
        traceparent: TRACE_A,
        tracestate: STATE_A,
        'x-test-marker': 'a',
      }),
      dispatch({
        traceparent: TRACE_B,
        tracestate: STATE_B,
        'x-test-marker': 'b',
      }),
    ];
    release();
    await Promise.all(pending);
    const byMarker = new Map(captured.map(entry => [entry.marker, entry]));
    expect(byMarker.get('a')).toMatchObject({ traceparent: TRACE_A, tracestate: STATE_A });
    expect(byMarker.get('b')).toMatchObject({ traceparent: TRACE_B, tracestate: STATE_B });
  });

  it('keeps authorization and content-type controlled by postWeb', async () => {
    const captured = captureFetch();
    await runWithTraceContext(
      { traceparent: TRACE_A, traceId: '4bf92f3577b34da6a3ce929d0e0e4736' },
      () =>
        postWeb(
          sts(),
          config,
          ctx,
          call({ headers: { authorization: 'Bearer spoofed', 'content-type': 'text/plain' } })
        )
    );
    expect(captured[0]).toMatchObject({
      authorization: 'Bearer synthetic-web-token',
      contentType: 'application/json',
      traceparent: TRACE_A,
    });
  });
});
