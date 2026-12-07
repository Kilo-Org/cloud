import { describe, expect, it, vi, beforeEach } from 'vitest';

const mint = vi.hoisted(() => vi.fn(async (_request: unknown, _ctx?: unknown) => 'unused'));

vi.mock('@kilocode/service-token-client', () => ({
  workerServiceTokensFor: () => ({ get: mint }),
}));

import {
  STS_WEB_CODE_REVIEWS_HEALTH_READ,
  STS_WEB_DISPATCH_HEALTH_READ,
  STS_WEB_UPTIME_READ,
} from '@kilocode/sts-contracts';
import worker from './worker';

const CANONICAL_ORIGIN = 'https://app.kilo.ai';

const PROBES = [
  ['uptime', '/api/up', STS_WEB_UPTIME_READ],
  ['code_reviews', '/api/code-reviews/up', STS_WEB_CODE_REVIEWS_HEALTH_READ],
  ['dispatch', '/api/cloud-agent/dispatch-health', STS_WEB_DISPATCH_HEALTH_READ],
] as const;

function env(WEB_APP_ORIGIN: string) {
  return { STS: { mintTokens: vi.fn() }, WEB_HEALTH_CHECK_ENABLED: 'true', WEB_APP_ORIGIN };
}

const lifetime = () =>
  ({ waitUntil: vi.fn(), passThroughOnException: vi.fn(), props: {} }) as never;

function logged(log: { mock: { calls: unknown[][] } }) {
  return log.mock.calls.map(([line]) => JSON.parse(String(line)));
}

beforeEach(() => {
  mint.mockReset();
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
      { event: 'web_health_probe', outcome: 'failed', stage: 'origin' },
    ]);
  });

  it('mints each scope once and probes every path on the canonical origin', async () => {
    mint.mockResolvedValue('probe.token');
    const fetch = vi.fn(
      async (_url: URL, _init?: RequestInit) => new Response(null, { status: 200 })
    );
    vi.stubGlobal('fetch', fetch);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(
      worker.scheduled({} as ScheduledController, env(CANONICAL_ORIGIN), lifetime())
    ).resolves.toBeUndefined();

    expect(mint.mock.calls.map(([request]) => request)).toEqual(PROBES.map(([, , token]) => token));
    expect(fetch.mock.calls.map(([url]) => url.toString())).toEqual(
      PROBES.map(([, path]) => `${CANONICAL_ORIGIN}${path}`)
    );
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
    'reports the %s endpoint unhealthy on 503 and still probes the others',
    async (name, path) => {
      mint.mockResolvedValue('probe.token');
      const fetch = vi.fn(async (url: URL) =>
        String(url).endsWith(path)
          ? new Response(null, { status: 503 })
          : new Response(null, { status: 200 })
      );
      vi.stubGlobal('fetch', fetch);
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
    }
  );

  it('reports a refused credential as failed and names the probe', async () => {
    mint.mockRejectedValue(new Error('STS denied the token'));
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
        outcome: 'failed',
        stage: 'mint',
      }))
    );
  });
});
