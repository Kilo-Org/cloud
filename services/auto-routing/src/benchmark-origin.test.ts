import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL,
  STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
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
  it('passes the invocation context into the internal-authentication read', async () => {
    const { env, fetch } = benchmarkEnv();
    const res = await forwardClientEval(env, '/v1/eval/plan', { routerId: 'r' }, executionCtx);

    expect(res.status).toBe(200);
    expect(readSecret).toHaveBeenCalledWith(env, 'INTERNAL_API_SECRET', executionCtx);
    expect(fetch).toHaveBeenCalledWith(
      'https://auto-routing-benchmark/v1/eval/plan',
      expect.objectContaining({
        method: 'POST',
        headers: {
          authorization: 'Bearer legacy-internal',
          'content-type': 'application/json',
        },
      })
    );
  });

  it('reads with no context when the caller holds none', async () => {
    const { env } = benchmarkEnv();
    await forwardClientEval(env, '/v1/eval/plan', { routerId: 'r' });

    expect(readSecret).toHaveBeenCalledWith(env, 'INTERNAL_API_SECRET', undefined);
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

function routingTablesEnv(auth: string | undefined, sts = stsBinding()) {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
    Response.json({ table: null, publishedAt: null, winner: null, epoch: 3 })
  );
  return {
    env: {
      BENCHMARK_SERVICE: { fetch } as unknown as Fetcher,
      BENCHMARK_ROUTING_TABLES_SENDER_AUTH: auth,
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

  it.each([undefined, '', 'legacy'])(
    'sends the internal secret and mints nothing while the switch is %j',
    async auth => {
      const { env, fetch, sts } = routingTablesEnv(auth);
      await origin.fetchRoutingTableFromOrigin(env);

      expect(sts.mintTokens).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0]?.[0]).toBe('https://auto-routing-benchmark/admin/routing-table');
      expect(sentAuthorization(fetch)).toBe('Bearer legacy-internal');
    }
  );

  it('sends exactly one routing-tables.read token, and no secret, under sts', async () => {
    const { env, fetch, sts } = routingTablesEnv('sts');
    await origin.fetchRoutingTableFromOrigin(env);

    expect(sts.mintTokens).toHaveBeenCalledTimes(1);
    expect(sts.mintTokens).toHaveBeenCalledWith({
      tokens: [STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ],
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sentAuthorization(fetch)).toBe('Bearer minted-token-1');
    expect(readSecret).not.toHaveBeenCalled();
  });

  it('holds the token across reads: two reads, one mint', async () => {
    const { env, fetch, sts } = routingTablesEnv('sts');
    await origin.fetchRoutingTableFromOrigin(env);
    await origin.fetchClassifierWinnerFromOrigin(env);

    expect(sts.mintTokens).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sentAuthorization(fetch, 1)).toBe('Bearer minted-token-1');
  });

  it("keeps a token per binding: two bindings never share one binding's mint", async () => {
    const first = routingTablesEnv('sts');
    const second = routingTablesEnv('sts');
    await origin.fetchRoutingTableFromOrigin(first.env);
    await origin.fetchRoutingTableFromOrigin(second.env);

    expect(first.sts.mintTokens).toHaveBeenCalledTimes(1);
    expect(second.sts.mintTokens).toHaveBeenCalledTimes(1);
    expect(sentAuthorization(first.fetch)).toBe('Bearer minted-token-1');
    expect(sentAuthorization(second.fetch)).toBe('Bearer minted-token-1');
  });

  it('does not hold a read made with ctx on a token renewal', async () => {
    const { env, fetch, sts } = routingTablesEnv('sts');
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
    const { env, fetch, sts } = routingTablesEnv('sts');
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

  it.each(['STS', 'dual', 'true'])('sends nothing for the switch value %j', async auth => {
    const { env, fetch, sts } = routingTablesEnv(auth);

    await expect(origin.fetchRoutingTableFromOrigin(env)).rejects.toThrow('auth_misconfigured');
    expect(fetch).not.toHaveBeenCalled();
    expect(sts.mintTokens).not.toHaveBeenCalled();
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
    const { env, fetch } = routingTablesEnv('sts', denied);

    await expect(origin.fetchRoutingTableFromOrigin(env)).rejects.toThrow('token_denied');
    // The epoch probe answers "unproven" rather than throw, still without a request.
    await expect(origin.fetchCustomRouterEpoch(env, 'efficient')).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(readSecret).not.toHaveBeenCalled();
  });

  it('keeps the client eval sender on legacy when only routing-table reads select STS', async () => {
    const { env, fetch, sts } = routingTablesEnv('sts');
    await origin.forwardClientEval(env, '/v1/eval/plan', { routerId: 'r' });

    expect(sts.mintTokens).not.toHaveBeenCalled();
    expect(sentAuthorization(fetch)).toBe('Bearer legacy-internal');
  });

  it('pins both edges to STS on a production deployment, ignoring the switches', async () => {
    const { env, fetch, sts } = routingTablesEnv('invalid');
    const production = { ...env, STS_ENVIRONMENT: 'production' };

    await origin.fetchRoutingTableFromOrigin(production);
    await origin.forwardClientEval(production, '/v1/eval/plan', { routerId: 'r' });

    expect(sts.mintTokens).toHaveBeenCalledTimes(2);
    expect(sts.mintTokens).toHaveBeenCalledWith({
      tokens: [STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ],
    });
    expect(sts.mintTokens).toHaveBeenCalledWith({
      tokens: [STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL],
    });
    expect(sentAuthorization(fetch)).toBe('Bearer minted-token-1');
    expect(sentAuthorization(fetch, 1)).toBe('Bearer minted-token-2');
    expect(readSecret).not.toHaveBeenCalled();
  });

  it('fails a production read at the deadline without falling back to the secret', async () => {
    const { env, sts } = routingTablesEnv('legacy');
    const production = { ...env, STS_ENVIRONMENT: 'production' };
    sts.mintTokens.mockImplementation(() => new Promise<MintResult>(() => {}));
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => deadline.signal);

    const read = origin.fetchRoutingTableFromOrigin(production);
    const settled = expect(read).rejects.toThrow('token_deadline');
    deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    await settled;

    expect(readSecret).not.toHaveBeenCalled();
  });

  it('reuses the client eval token across requests without reading the legacy secret', async () => {
    const { env, fetch, sts } = routingTablesEnv(undefined);
    const selected = { ...env, BENCHMARK_CLIENT_EVAL_SENDER_AUTH: 'sts' };
    const response = await origin.forwardClientEval(selected, '/v1/eval/plan', { routerId: 'r' });
    expect(response.status).toBe(200);
    await origin.forwardClientEval(selected, '/v1/eval/case', { routerId: 'r' });
    expect(sts.mintTokens).toHaveBeenCalledTimes(1);
    expect(sts.mintTokens).toHaveBeenCalledWith({
      tokens: [STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL],
    });
    expect(fetch.mock.calls[0]?.[0]).toBe('https://auto-routing-benchmark/v1/eval/plan');
    expect(fetch.mock.calls[1]?.[0]).toBe('https://auto-routing-benchmark/v1/eval/case');
    expect(sentAuthorization(fetch)).toBe('Bearer minted-token-1');
    expect(sentAuthorization(fetch, 1)).toBe('Bearer minted-token-1');
    expect(readSecret).not.toHaveBeenCalled();
  });

  it('sends nothing for an invalid client eval sender setting', async () => {
    const { env, fetch, sts } = routingTablesEnv('sts');
    const selected = { ...env, BENCHMARK_CLIENT_EVAL_SENDER_AUTH: 'invalid' };
    await expect(origin.forwardClientEval(selected, '/v1/eval/plan', {})).rejects.toThrow(
      'auth_misconfigured'
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(sts.mintTokens).not.toHaveBeenCalled();
    expect(readSecret).not.toHaveBeenCalled();
  });
});
