import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL,
  STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import {
  BENCHMARK_CLASSIFIER_WINNER_PATH,
  CUSTOM_ROUTER_EPOCH_PATH,
  CUSTOM_ROUTER_TABLE_PATH,
  CUSTOM_ROUTER_TABLE_VERSION_PATH,
} from '@kilocode/auto-routing-contracts';
import type * as AutoRoutingContracts from '@kilocode/auto-routing-contracts';
import { forwardClientEval } from './benchmark-origin';
import type * as BenchmarkOrigin from './benchmark-origin';
import { INTERNAL_TOKEN_WAIT_MS } from './internal-authorization';
import type * as SecretsModule from './secrets';
import type { AutoRoutingSecretName, AutoRoutingSecretsEnv } from './secrets';

/**
 * The eval routes are the one place this Worker forwards a client request to the benchmark Worker
 * with an invocation context in hand. Proving the context reaches the secret read keeps
 * `fetchBenchmark`'s trailing parameter load-bearing: a bundle revalidation the read abandons is
 * handed to that invocation's `waitUntil` (packages/secrets-client/src/client.ts `currentBundle`).
 */
const readSecret = vi.hoisted(() => vi.fn());

vi.mock('./secrets', async importOriginal => {
  const actual = await importOriginal<typeof SecretsModule>();
  return {
    ...actual,
    readAutoRoutingSecret: async (
      env: AutoRoutingSecretsEnv,
      name: AutoRoutingSecretName,
      ctx?: SecretsExecutionContext
    ): Promise<string> => {
      readSecret(env, name, ctx);
      return actual.readAutoRoutingSecret(env, name, ctx);
    },
  };
});

function benchmarkEnv() {
  const fetch = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
  return {
    env: {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      BENCHMARK_SERVICE: { fetch } as unknown as Fetcher,
      STS: stsBinding(),
    },
    fetch,
  };
}

const executionCtx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

describe('forwardClientEval', () => {
  it('mints the client-eval token instead of reading the shared secret', async () => {
    const { env, fetch } = benchmarkEnv();
    const res = await forwardClientEval(env, '/v1/eval/plan', { routerId: 'r' }, executionCtx);

    expect(res.status).toBe(200);
    expect(readSecret).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith(
      'https://auto-routing-benchmark/v1/eval/plan',
      expect.objectContaining({
        method: 'POST',
        headers: {
          authorization: 'Bearer minted-token-1',
          'content-type': 'application/json',
        },
      })
    );
  });

  it('sends the same scoped token with no invocation context', async () => {
    const { env, fetch } = benchmarkEnv();
    await forwardClientEval(env, '/v1/eval/plan', { routerId: 'r' });

    expect(readSecret).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: 'Bearer minted-token-1',
        }),
      })
    );
  });
});

/**
 * A fake `STS` binding: it issues a fresh token per mint, or answers `answer`, and serves the one
 * bundle secret the legacy bearer reads.
 */
function stsBinding(answer?: () => MintResult) {
  let minted = 0;
  return {
    getBundle: async () => ({
      status: 'ok' as const,
      workload: 'auto-routing',
      environment: 'production' as const,
      etag: '"auto-routing-fixture"',
      stale: false,
      fetchedAt: '2026-12-02T00:00:00.000Z',
      secrets: { INTERNAL_API_SECRET: { value: 'legacy-internal', version: 1 } },
      missing: [],
    }),
    mintTokens: vi.fn(async (request: MintRequest): Promise<MintResult> => {
      if (answer) return answer();
      minted += 1;
      return {
        status: 'ok',
        tokens: request.tokens.map(({ audience, scope }) => ({
          status: 'issued' as const,
          audience,
          scope,
          token: `minted-token-${minted}`,
          jti: `jti-${minted}`,
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        })),
      };
    }),
  };
}

function routingTablesEnv(sts = stsBinding()) {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
    Response.json({ table: null, publishedAt: null, winner: null, epoch: 3 })
  );
  return {
    env: {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      BENCHMARK_SERVICE: { fetch } as unknown as Fetcher,
      STS: sts,
    },
    fetch,
    sts,
  };
}

function sentAuthorization(fetch: ReturnType<typeof routingTablesEnv>['fetch'], index = 0) {
  return new Headers(fetch.mock.calls[index]?.[1]?.headers).get('authorization');
}

function invocation() {
  return { waitUntil: vi.fn((_promise: Promise<unknown>) => {}) };
}

describe('routing-table reads over BENCHMARK_SERVICE', () => {
  // A fresh module per test: the isolate keeps one token client for every request.
  let origin: typeof BenchmarkOrigin;

  beforeEach(async () => {
    vi.resetModules();
    origin = await import('./benchmark-origin');
    readSecret.mockClear();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sends exactly one routing-tables.read token, and no secret', async () => {
    const { env, fetch, sts } = routingTablesEnv();
    await origin.fetchRoutingTableFromOrigin(env);

    expect(sts.mintTokens).toHaveBeenCalledTimes(1);
    expect(sts.mintTokens).toHaveBeenCalledWith(
      {
        tokens: [STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ],
      },
      expect.any(String)
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sentAuthorization(fetch)).toBe('Bearer minted-token-1');
    expect(readSecret).not.toHaveBeenCalled();
  });

  it('calls the benchmark admin read routes at their exact paths', async () => {
    const { env, fetch } = routingTablesEnv();
    await origin.fetchRoutingTableFromOrigin(env);
    await origin.fetchRoutingTableFromOrigin(env, 'frontier');
    await origin.fetchClassifierWinnerFromOrigin(env);

    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://auto-routing-benchmark/admin/routing-table',
      'https://auto-routing-benchmark/admin/routing-table?router=frontier',
      'https://auto-routing-benchmark/admin/classifier-winner',
    ]);
  });

  it('follows the shared contract paths for both admin reads', async () => {
    const actual = await vi.importActual<typeof AutoRoutingContracts>(
      '@kilocode/auto-routing-contracts'
    );
    vi.doMock('@kilocode/auto-routing-contracts', () => ({
      ...actual,
      BENCHMARK_ROUTING_TABLE_PATH: '/admin/shared-routing-table',
      BENCHMARK_CLASSIFIER_WINNER_PATH: '/admin/shared-classifier-winner',
    }));
    try {
      vi.resetModules();
      const mockedOrigin = await import('./benchmark-origin');
      const { env, fetch } = routingTablesEnv();
      await mockedOrigin.fetchRoutingTableFromOrigin(env);
      await mockedOrigin.fetchRoutingTableFromOrigin(env, 'frontier');
      await mockedOrigin.fetchClassifierWinnerFromOrigin(env);

      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        'https://auto-routing-benchmark/admin/shared-routing-table',
        'https://auto-routing-benchmark/admin/shared-routing-table?router=frontier',
        'https://auto-routing-benchmark/admin/shared-classifier-winner',
      ]);
    } finally {
      vi.doUnmock('@kilocode/auto-routing-contracts');
      vi.resetModules();
    }
  });

  it('holds the token across reads: two reads, one mint', async () => {
    const { env, fetch, sts } = routingTablesEnv();
    await origin.fetchRoutingTableFromOrigin(env);
    await origin.fetchClassifierWinnerFromOrigin(env);

    expect(sts.mintTokens).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sentAuthorization(fetch, 1)).toBe('Bearer minted-token-1');
  });

  it("keeps a token per binding: two bindings never share one binding's mint", async () => {
    const first = routingTablesEnv();
    const second = routingTablesEnv();
    await origin.fetchRoutingTableFromOrigin(first.env);
    await origin.fetchRoutingTableFromOrigin(second.env);

    expect(first.sts.mintTokens).toHaveBeenCalledTimes(1);
    expect(second.sts.mintTokens).toHaveBeenCalledTimes(1);
    expect(sentAuthorization(first.fetch)).toBe('Bearer minted-token-1');
    expect(sentAuthorization(second.fetch)).toBe('Bearer minted-token-1');
  });

  it('does not hold a read made with ctx on a token renewal', async () => {
    const { env, fetch, sts } = routingTablesEnv();
    await origin.fetchRoutingTableFromOrigin(env);
    // Past the 80% renewal point (240 s of a 300 s token) with the token still usable, and an STS
    // that never answers the renewal.
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 250_000);
    sts.mintTokens.mockImplementation(() => new Promise<MintResult>(() => {}));
    const ctx = invocation();

    const startedAt = performance.now();
    await origin.fetchRoutingTableFromOrigin(env, 'efficient', ctx);

    expect(performance.now() - startedAt).toBeLessThan(INTERNAL_TOKEN_WAIT_MS);
    // The renewal starts behind the read, under `waitUntil`, and never answers.
    await vi.waitFor(() => expect(sts.mintTokens).toHaveBeenCalledTimes(2));
    expect(ctx.waitUntil).toHaveBeenCalled();
    expect(sentAuthorization(fetch, 1)).toBe('Bearer minted-token-1');
  });

  it('stops waiting for a cold mint at the deadline and sends nothing', async () => {
    const { env, fetch, sts } = routingTablesEnv();
    sts.mintTokens.mockImplementation(() => new Promise<MintResult>(() => {}));
    const ctx = invocation();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      expect(ms).toBe(INTERNAL_TOKEN_WAIT_MS);
      return deadline.signal;
    });

    const read = origin.fetchRoutingTableFromOrigin(env, 'efficient', ctx);
    const settled = expect(read).rejects.toThrow('token_deadline');
    deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    await settled;

    expect(timeout).toHaveBeenCalledWith(INTERNAL_TOKEN_WAIT_MS);
    expect(ctx.waitUntil).toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(readSecret).not.toHaveBeenCalled();
  });

  it('fails the read, and never sends the secret, when STS refuses the token', async () => {
    const denied = stsBinding(() => ({
      status: 'ok',
      tokens: [
        {
          status: 'denied',
          ...STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ,
          reason: 'unknown_scope',
        },
      ],
    }));
    const { env, fetch } = routingTablesEnv(denied);

    await expect(origin.fetchRoutingTableFromOrigin(env)).rejects.toThrow('token_denied');
    // The epoch probe answers "unproven" rather than throw, still without a request.
    await expect(origin.fetchCustomRouterEpoch(env, 'efficient')).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(readSecret).not.toHaveBeenCalled();
  });

  it('sends each edge its own scoped STS token and never the shared secret', async () => {
    const { env, fetch, sts } = routingTablesEnv();

    await origin.fetchRoutingTableFromOrigin(env);
    await origin.forwardClientEval(env, '/v1/eval/plan', { routerId: 'r' });

    expect(sts.mintTokens).toHaveBeenCalledTimes(2);
    expect(sts.mintTokens).toHaveBeenCalledWith(
      {
        tokens: [STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ],
      },
      expect.any(String)
    );
    expect(sts.mintTokens).toHaveBeenCalledWith(
      {
        tokens: [STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL],
      },
      expect.any(String)
    );
    expect(sentAuthorization(fetch)).toBe('Bearer minted-token-1');
    expect(sentAuthorization(fetch, 1)).toBe('Bearer minted-token-2');
    expect(readSecret).not.toHaveBeenCalled();
  });

  it('fails a read at the deadline without falling back to the secret', async () => {
    const { env, sts } = routingTablesEnv();
    sts.mintTokens.mockImplementation(() => new Promise<MintResult>(() => {}));
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => deadline.signal);

    const read = origin.fetchRoutingTableFromOrigin(env);
    const settled = expect(read).rejects.toThrow('token_deadline');
    deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    await settled;

    expect(readSecret).not.toHaveBeenCalled();
  });

  it('reuses the client eval token across requests without reading the legacy secret', async () => {
    const { env, fetch, sts } = routingTablesEnv();
    const response = await origin.forwardClientEval(env, '/v1/eval/plan', { routerId: 'r' });
    expect(response.status).toBe(200);
    await origin.forwardClientEval(env, '/v1/eval/case', { routerId: 'r' });
    expect(sts.mintTokens).toHaveBeenCalledTimes(1);
    expect(sts.mintTokens).toHaveBeenCalledWith(
      {
        tokens: [STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL],
      },
      expect.any(String)
    );
    expect(fetch.mock.calls[0]?.[0]).toBe('https://auto-routing-benchmark/v1/eval/plan');
    expect(fetch.mock.calls[1]?.[0]).toBe('https://auto-routing-benchmark/v1/eval/case');
    expect(sentAuthorization(fetch)).toBe('Bearer minted-token-1');
    expect(sentAuthorization(fetch, 1)).toBe('Bearer minted-token-1');
    expect(readSecret).not.toHaveBeenCalled();
  });

  const probeContext: AutoRoutingContracts.CustomRouterBenchmarkContext = {
    ownerType: 'user',
    ownerId: 'synthetic-owner-context-value',
    baseRouter: 'efficient',
    entries: [{ kind: 'gateway', model: 'anthropic/claude-sonnet-4.6' }],
    clientEvalEntryKeys: [],
  };

  async function invokeProbe(
    target: typeof BenchmarkOrigin,
    env: ReturnType<typeof routingTablesEnv>['env'],
    probe: 'epoch' | 'table_version'
  ): Promise<number | string | null> {
    return probe === 'epoch'
      ? target.fetchCustomRouterEpoch(env, 'efficient', executionCtx)
      : target.fetchCustomRouterTableVersion(env, probeContext, executionCtx);
  }

  function probeWarnings() {
    return vi.mocked(console.warn).mock.calls.map(([line]) => ({
      raw: String(line),
      parsed: JSON.parse(String(line)) as Record<string, unknown>,
    }));
  }

  it.each(['epoch', 'table_version'] as const)(
    'treats a 404 %s probe as an absent endpoint without warning',
    async probe => {
      const { env, fetch } = routingTablesEnv();
      const response = new Response('not found', { status: 404 });
      const cancel = vi.spyOn(response.body!, 'cancel');
      fetch.mockResolvedValue(response);

      await expect(invokeProbe(origin, env, probe)).resolves.toBeNull();

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalled();
      expect(probeWarnings()).toEqual([]);
    }
  );

  it.each([
    ['epoch', { epoch: 7 }, 7],
    ['table_version', { readinessVersion: 'readiness-7' }, 'readiness-7'],
  ] as const)('returns the %s probe value without warning', async (probe, body, expected) => {
    const { env, fetch } = routingTablesEnv();
    fetch.mockResolvedValue(Response.json(body));

    await expect(invokeProbe(origin, env, probe)).resolves.toBe(expected);

    expect(probeWarnings()).toEqual([]);
  });

  it.each(['epoch', 'table_version'] as const)(
    'warns with the HTTP status when the %s probe fails',
    async probe => {
      const { env, fetch } = routingTablesEnv();
      const response = new Response('synthetic-sensitive-response-body', { status: 503 });
      const cancel = vi.spyOn(response.body!, 'cancel');
      fetch.mockResolvedValue(response);

      await expect(invokeProbe(origin, env, probe)).resolves.toBeNull();

      expect(cancel).toHaveBeenCalled();
      const warnings = probeWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.parsed).toEqual({
        event: 'auto_routing_custom_router_probe_failed',
        probe,
        reason: 'http_status',
        status: 503,
      });
      expect(warnings[0]?.raw).not.toContain('synthetic-sensitive-response-body');
      expect(warnings[0]?.raw).not.toContain('minted-token-1');
      expect(warnings[0]?.raw).not.toContain(probeContext.ownerId);
    }
  );

  it.each(['epoch', 'table_version'] as const)(
    'attributes a rejected %s probe request without logging its error message',
    async probe => {
      const { env, fetch } = routingTablesEnv();
      fetch.mockRejectedValue(new Error('synthetic-upstream-failure-detail'));

      await expect(invokeProbe(origin, env, probe)).resolves.toBeNull();

      const warnings = probeWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.parsed).toEqual({
        event: 'auto_routing_custom_router_probe_failed',
        probe,
        reason: 'request_failed',
      });
      expect(warnings[0]?.raw).not.toContain('synthetic-upstream-failure-detail');
    }
  );

  it.each(['epoch', 'table_version'] as const)(
    'attributes invalid JSON from a successful %s probe response',
    async probe => {
      const { env, fetch } = routingTablesEnv();
      fetch.mockResolvedValue(new Response('synthetic-invalid-json-body', { status: 200 }));

      await expect(invokeProbe(origin, env, probe)).resolves.toBeNull();

      const warnings = probeWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.parsed).toEqual({
        event: 'auto_routing_custom_router_probe_failed',
        probe,
        reason: 'invalid_json',
      });
      expect(warnings[0]?.raw).not.toContain('synthetic-invalid-json-body');
    }
  );

  it.each(['epoch', 'table_version'] as const)(
    'attributes a schema-invalid %s probe response',
    async probe => {
      const { env, fetch } = routingTablesEnv();
      fetch.mockResolvedValue(
        Response.json({
          epoch: 'not-a-number',
          readinessVersion: '',
          secret: 'synthetic-schema-invalid-value',
        })
      );

      await expect(invokeProbe(origin, env, probe)).resolves.toBeNull();

      const warnings = probeWarnings();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.parsed).toEqual({
        event: 'auto_routing_custom_router_probe_failed',
        probe,
        reason: 'invalid_schema',
      });
      expect(warnings[0]?.raw).not.toContain('synthetic-schema-invalid-value');
    }
  );

  it('propagates the ambient trace context on every BENCHMARK_SERVICE hop', async () => {
    const { env, fetch } = routingTablesEnv();
    fetch.mockImplementation(async (url: string) => {
      if (new URL(url).pathname === CUSTOM_ROUTER_TABLE_PATH) {
        return Response.json({
          table: null,
          servingPins: {},
          servingFallback: [],
        });
      }
      if (url.includes(CUSTOM_ROUTER_EPOCH_PATH)) return Response.json({ epoch: 3 });
      if (url.includes(CUSTOM_ROUTER_TABLE_VERSION_PATH)) {
        return Response.json({ readinessVersion: 'readiness-7' });
      }
      if (url.includes(BENCHMARK_CLASSIFIER_WINNER_PATH)) {
        return Response.json({ winner: null });
      }
      return Response.json({ table: null, publishedAt: null });
    });
    const { parseTraceContext, runWithTraceContext } = await import('./trace');
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const tracestate = 'congo=t61rcWkgMzE';
    const context = parseTraceContext(new Headers({ traceparent, tracestate }));
    expect(context).toBeDefined();

    await runWithTraceContext(context, async () => {
      await origin.fetchRoutingTableFromOrigin(env);
      await origin.fetchClassifierWinnerFromOrigin(env);
      await origin.fetchCustomRouterEpoch(env, 'efficient');
      await origin.fetchCustomRouterTableVersion(env, probeContext);
      await origin.fetchCustomRouterTable(env, probeContext);
      await origin.forwardClientEval(env, '/v1/eval/plan', { routerId: 'r' });
    });

    expect(fetch).toHaveBeenCalledTimes(6);
    for (const [, init] of fetch.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get('traceparent')).toBe(traceparent);
      expect(headers.get('tracestate')).toBe(tracestate);
      expect(headers.get('authorization')).toMatch(/^Bearer /);
    }
    expect(new Headers(fetch.mock.calls[4]?.[1]?.headers).get('content-type')).toBe(
      'application/json'
    );
  });

  it('omits trace headers when no trace context is active', async () => {
    const { env, fetch } = routingTablesEnv();
    await origin.fetchRoutingTableFromOrigin(env);

    const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get('traceparent')).toBeNull();
    expect(headers.get('tracestate')).toBeNull();
  });
});
