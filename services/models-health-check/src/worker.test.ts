import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mint = vi.hoisted(() => vi.fn());

vi.mock('@kilocode/service-token-client', () => ({
  workerServiceTokensFor: () => ({ get: mint }),
}));

import { MODELS_HEALTH_OUTCOME_HEADER, STS_WEB_MODELS_HEALTH_READ } from '@kilocode/sts-contracts';
import worker from './worker';

const CANONICAL_ORIGIN = 'https://app.kilo.ai';

function env(WEB_APP_ORIGIN: string) {
  return {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: { mintTokens: vi.fn() },
    MODELS_HEALTH_CHECK_ENABLED: 'true',
    WEB_APP_ORIGIN,
  };
}

const lifetime = () =>
  ({ waitUntil: vi.fn(), passThroughOnException: vi.fn(), props: {} }) as never;

function serveHealthResponse(status: number, verdict: string | null) {
  mint.mockResolvedValue('probe.token');
  const fetch = vi.fn(
    async () =>
      new Response(null, {
        status,
        headers: verdict === null ? {} : { [MODELS_HEALTH_OUTCOME_HEADER]: verdict },
      })
  );
  vi.stubGlobal('fetch', fetch);
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  return { fetch, log };
}

describe('the models health probe', () => {
  beforeEach(() => {
    mint.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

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
    ).rejects.toThrow('Model health probe failed during origin');
    expect(mint).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      { event: 'models_health_probe', outcome: 'failed', stage: 'origin' },
    ]);
  });

  it('mints for the canonical web origin and reads the outcome header', async () => {
    mint.mockResolvedValue('probe.token');
    const fetch = vi.fn(
      async () =>
        new Response(null, {
          status: 200,
          headers: { [MODELS_HEALTH_OUTCOME_HEADER]: 'healthy' },
        })
    );
    vi.stubGlobal('fetch', fetch);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(
      worker.scheduled({} as ScheduledController, env(CANONICAL_ORIGIN), lifetime())
    ).resolves.toBeUndefined();
    expect(mint).toHaveBeenCalledWith(STS_WEB_MODELS_HEALTH_READ, expect.anything());
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['indeterminate on 200', 200, 'indeterminate', 'indeterminate'],
    ['unhealthy on 503', 503, 'unhealthy', 'unhealthy'],
    ['a missing header on 200', 200, null, 'failed'],
    ['an unknown header on 200', 200, 'degraded', 'failed'],
    ['an unhealthy header on 200', 200, 'unhealthy', 'failed'],
    ['a missing header on 503', 503, null, 'failed'],
  ] as const)('classifies %s as %s', async (_case, status, verdict, outcome) => {
    const { fetch, log } = serveHealthResponse(status, verdict);

    await expect(
      worker.scheduled({} as ScheduledController, env(CANONICAL_ORIGIN), lifetime())
    ).rejects.toThrow(`Model health probe: ${outcome}`);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      { event: 'models_health_probe', status, outcome },
    ]);
  });

  it('preserves the mint failure cause and exception name', async () => {
    const error = new TypeError('mint failed');
    mint.mockRejectedValue(error);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(
      worker.scheduled({} as ScheduledController, env(CANONICAL_ORIGIN), lifetime())
    ).rejects.toMatchObject({
      message: 'Model health probe failed during mint',
      cause: error,
    });
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      {
        event: 'models_health_probe',
        outcome: 'failed',
        stage: 'mint',
        exception_name: 'TypeError',
      },
    ]);
  });

  it('preserves the fetch failure cause and exception name', async () => {
    const error = new RangeError('fetch failed');
    mint.mockResolvedValue('probe.token');
    const fetch = vi.fn(async () => {
      throw error;
    });
    vi.stubGlobal('fetch', fetch);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(
      worker.scheduled({} as ScheduledController, env(CANONICAL_ORIGIN), lifetime())
    ).rejects.toMatchObject({
      message: 'Model health probe failed during fetch',
      cause: error,
    });
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      {
        event: 'models_health_probe',
        outcome: 'failed',
        stage: 'fetch',
        exception_name: 'RangeError',
      },
    ]);
  });
});
