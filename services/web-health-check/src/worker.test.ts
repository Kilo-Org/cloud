import { beforeEach, describe, expect, it, vi } from 'vitest';

const mint = vi.hoisted(() => vi.fn(async (_request: unknown, _ctx?: unknown) => 'unused'));

vi.mock('@kilocode/service-token-client', async importOriginal => ({
  ...(await importOriginal<typeof ServiceTokenClient>()),
  workerServiceTokensFor: () => ({ get: mint }),
}));

import type * as ServiceTokenClient from '@kilocode/service-token-client';
import { ServiceTokenError } from '@kilocode/service-token-client';
import {
  STS_WEB_CODE_REVIEWS_HEALTH_READ,
  STS_WEB_DISPATCH_HEALTH_READ,
  STS_WEB_UPTIME_READ,
  WEB_HEALTH_OUTCOME_HEADER,
} from '@kilocode/sts-contracts';
import worker from './worker';

const CANONICAL_ORIGIN = 'https://app.kilo.ai';

const PROBES = [
  ['uptime', '/api/up', STS_WEB_UPTIME_READ],
  ['code_reviews', '/api/code-reviews/up', STS_WEB_CODE_REVIEWS_HEALTH_READ],
  ['dispatch', '/api/cloud-agent/dispatch-health', STS_WEB_DISPATCH_HEALTH_READ],
] as const;

type ProbeName = (typeof PROBES)[number][0];
/** One endpoint's status and outcome header; a null verdict leaves the header off. */
type ResponseSpec = { readonly status: number; readonly verdict: string | null };

function env(WEB_APP_ORIGIN: string) {
  return {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: { mintTokens: vi.fn() },
    WEB_HEALTH_CHECK_ENABLED: 'true',
    WEB_APP_ORIGIN,
  };
}

const lifetime = () =>
  ({ waitUntil: vi.fn(), passThroughOnException: vi.fn(), props: {} }) as never;

function logged(log: { mock: { calls: unknown[][] } }) {
  return log.mock.calls.map(([line]) => JSON.parse(String(line)));
}

/** Serves each path from its spec; every probe defaults to a completed healthy verdict. */
function serve(overrides: Partial<Record<ProbeName, ResponseSpec>> = {}) {
  const fetch = vi.fn(async (url: URL, _init?: RequestInit) => {
    const entry = PROBES.find(([, path]) => path === url.pathname);
    if (entry === undefined) throw new Error(`unexpected request ${url.pathname}`);
    const spec = overrides[entry[0]] ?? { status: 200, verdict: 'healthy' };
    return new Response(null, {
      status: spec.status,
      headers: spec.verdict === null ? {} : { [WEB_HEALTH_OUTCOME_HEADER]: spec.verdict },
    });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function override(name: ProbeName, spec: ResponseSpec): Partial<Record<ProbeName, ResponseSpec>> {
  return { [name]: spec };
}

beforeEach(() => {
  mint.mockReset();
  mint.mockResolvedValue('probe.token');
  vi.unstubAllGlobals();
});

describe('the web health probe', () => {
  it.each([
    'https://staging-app.kilo.ai',
    'https://app.kilo.ai.evil.test',
    'https://user:pass@app.kilo.ai',
    'http://app.kilo.ai',
    'not a url',
  ])('refuses the non-canonical web origin %s without minting or fetching', async origin => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(
      worker.scheduled({} as ScheduledController, env(origin), lifetime())
    ).rejects.toThrow('Web health probe failed during origin');
    expect(mint).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(logged(log)).toEqual([
      { event: 'web_health_probe', outcome: 'probe_error', stage: 'origin' },
    ]);
  });

  it('mints each scope once and probes every path on the canonical origin', async () => {
    const fetch = serve();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(
      worker.scheduled({} as ScheduledController, env(CANONICAL_ORIGIN), lifetime())
    ).resolves.toBeUndefined();

    expect(mint.mock.calls.map(([request]) => request)).toEqual(PROBES.map(([, , token]) => token));
    expect(fetch.mock.calls.map(([url]) => url.pathname)).toEqual(PROBES.map(([, path]) => path));
    expect(fetch.mock.calls[0][1]).toEqual(
      expect.objectContaining({ headers: { Authorization: 'Bearer probe.token' } })
    );
    for (const [, , token] of PROBES) {
      expect(mint).toHaveBeenCalledWith(token, expect.anything());
    }
    expect(logged(log)).toEqual(
      PROBES.map(([probe]) => ({
        event: 'web_health_probe',
        probe,
        status: 200,
        outcome: 'healthy',
      }))
    );
  });

  it.each(PROBES)(
    'reports the %s endpoint unhealthy on its 503 verdict and still probes the others',
    async (name, path) => {
      const fetch = serve(override(name, { status: 503, verdict: 'unhealthy' }));
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

      await expect(
        worker.scheduled({} as ScheduledController, env(CANONICAL_ORIGIN), lifetime())
      ).rejects.toThrow(`Web health probe: ${name}`);
      expect(fetch).toHaveBeenCalledTimes(PROBES.length);
      expect(logged(log)).toContainEqual({
        event: 'web_health_probe',
        probe: name,
        status: 503,
        outcome: 'unhealthy',
      });
      expect(fetch).toHaveBeenCalledWith(
        expect.objectContaining({ pathname: path }),
        expect.anything()
      );
    }
  );

  it('reports a completed indeterminate verdict without failing the run', async () => {
    serve(override('dispatch', { status: 200, verdict: 'indeterminate' }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(
      worker.scheduled({} as ScheduledController, env(CANONICAL_ORIGIN), lifetime())
    ).resolves.toBeUndefined();
    expect(logged(log)).toContainEqual({
      event: 'web_health_probe',
      probe: 'dispatch',
      status: 200,
      outcome: 'indeterminate',
    });
  });

  it.each([
    ['a 200 without a verdict', { status: 200, verdict: null }],
    ['a 401 answered before the route ran', { status: 401, verdict: null }],
    ['a 503 from the key set', { status: 503, verdict: null }],
  ])('reports %s as probe_error and fails the run', async (_case, spec) => {
    serve(override('dispatch', spec));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(
      worker.scheduled({} as ScheduledController, env(CANONICAL_ORIGIN), lifetime())
    ).rejects.toThrow('Web health probe: dispatch');
    expect(logged(log)).toContainEqual({
      event: 'web_health_probe',
      probe: 'dispatch',
      status: spec.status,
      outcome: 'probe_error',
    });
  });

  it.each([
    [
      'a denied mint',
      () =>
        new ServiceTokenError(
          { reason: 'denied', deniedReason: 'scope_not_allowed' },
          { audience: 'web', scope: 'web:uptime.read' }
        ),
      'sts_denied',
    ],
    [
      'an unavailable mint',
      () =>
        new ServiceTokenError(
          { reason: 'unavailable', retryAfterSeconds: 7 },
          { audience: 'web', scope: 'web:uptime.read' }
        ),
      'sts_unavailable',
    ],
    ['an unexpected failure', () => new Error('transport fixture detail'), 'sts_error'],
  ])('names %s by its fixed reason and never the error text', async (_case, failure, reason) => {
    mint.mockRejectedValue(failure());
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(
      worker.scheduled({} as ScheduledController, env(CANONICAL_ORIGIN), lifetime())
    ).rejects.toThrow('Web health probe: uptime, code_reviews, dispatch');
    expect(fetch).not.toHaveBeenCalled();
    expect(logged(log)).toEqual(
      ['uptime', 'code_reviews', 'dispatch'].map(probe => ({
        event: 'web_health_probe',
        probe,
        outcome: 'probe_error',
        stage: 'mint',
        reason,
      }))
    );
    for (const line of log.mock.calls) {
      expect(String(line[0])).not.toContain('transport fixture detail');
      expect(String(line[0])).not.toContain('web:uptime.read');
    }
  });

  it.each([
    ['a timeout', () => new DOMException('timeout sentinel detail', 'TimeoutError'), 'timeout'],
    ['an abort', () => new DOMException('abort sentinel detail', 'AbortError'), 'timeout'],
    [
      'a non-Error Workers timeout',
      () =>
        Object.assign(Object.create(null), {
          name: 'TimeoutError',
          message: 'worker timeout sentinel detail',
        }),
      'timeout',
    ],
    ['a network rejection', () => new TypeError('network sentinel detail'), 'network_error'],
    ['an unexpected failure', () => new Error('fetch sentinel detail'), 'fetch_error'],
  ])('names %s by its fixed reason and never the error text', async (_case, failure, reason) => {
    const fetchError = failure();
    const fetch = vi.fn(async (url: URL) => {
      if (url.pathname === '/api/up') throw fetchError;
      return new Response(null, {
        status: 200,
        headers: { [WEB_HEALTH_OUTCOME_HEADER]: 'healthy' },
      });
    });
    vi.stubGlobal('fetch', fetch);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(
      worker.scheduled({} as ScheduledController, env(CANONICAL_ORIGIN), lifetime())
    ).rejects.toThrow('Web health probe: uptime');
    expect(fetch).toHaveBeenCalledTimes(PROBES.length);
    expect(logged(log)).toContainEqual({
      event: 'web_health_probe',
      probe: 'uptime',
      outcome: 'probe_error',
      stage: 'fetch',
      reason,
    });
    for (const line of log.mock.calls) {
      expect(String(line[0])).not.toContain(fetchError.message);
    }
  });

  it('clears the probe timeout timer when a fetch fails or an unused body is cancelled', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    try {
      const fetch = vi.fn(async (url: URL) => {
        if (url.pathname === '/api/up') throw new TypeError('network sentinel detail');
        return new Response('unused body', {
          status: 200,
          headers: { [WEB_HEALTH_OUTCOME_HEADER]: 'healthy' },
        });
      });
      vi.stubGlobal('fetch', fetch);
      vi.spyOn(console, 'log').mockImplementation(() => undefined);

      await expect(
        worker.scheduled({} as ScheduledController, env(CANONICAL_ORIGIN), lifetime())
      ).rejects.toThrow('Web health probe: uptime');

      const scheduled = setTimeoutSpy.mock.results.map(result => result.value);
      expect(scheduled.length).toBeGreaterThanOrEqual(PROBES.length);
      const cleared = clearTimeoutSpy.mock.calls.map(([handle]) => handle);
      for (const handle of scheduled) {
        expect(cleared).toContain(handle);
      }
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });
});
