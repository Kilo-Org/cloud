import { NextRequest } from 'next/server';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { resetInternalAuthObservation } from '@kilocode/worker-utils/internal-auth-observation';

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

const DEFAULT_MONITORED_MODELS = [
  'poolside/laguna-s-2.1:free',
  'minimax/minimax-m3',
  'minimax/minimax-m3:free',
];
let mockMonitoredModelsError: Error | null = null;
let mockMonitoredModels = [...DEFAULT_MONITORED_MODELS];

jest.mock('@kilocode/web-shared/lib/ai-gateway/preferred-models', () => ({
  getMonitoredModels: async () => {
    if (mockMonitoredModelsError) throw mockMonitoredModelsError;
    return mockMonitoredModels;
  },
}));

import { captureException } from '@sentry/nextjs';
import { GET } from './route';
import {
  MODEL_HEALTH_CACHE_MAX_ENTRIES,
  getModelHealthCacheSizeForTests,
  resetModelHealthCacheForTests,
} from './model-health-cache';

const LIVE_BUCKET_MS = 10_000;
const NOW_MS = 1_700_000_000_000;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushPending() {
  await new Promise(resolve => setImmediate(resolve));
}

function healthyRows() {
  return [
    {
      model: 'poolside/laguna-s-2.1',
      bucket: 'current',
      requests: 120,
      unique_users: 40,
    },
    {
      model: 'minimax/minimax-m3',
      bucket: 'current',
      requests: 80,
      unique_users: 30,
    },
  ];
}

function makeRequest(token: string | null = 'test-models-monitor-secret', query = '') {
  return new NextRequest(`http://localhost:3000/api/models/up${query}`, {
    method: 'GET',
    headers: token === null ? {} : { Authorization: `Bearer ${token}` },
  });
}

function analyticsEngineResponse(data: unknown[]) {
  return new Response(JSON.stringify({ data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('GET /api/models/up', () => {
  let fetchSpy: jest.SpyInstance;
  let nowMs: number;

  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      MODELS_HEALTH_SECRET: 'test-models-monitor-secret',
      INTERNAL_AUTH_OBSERVATION_ENABLED: 'true',
      R2_ACCOUNT_ID: 'test-analytics-account',
      CF_ANALYTICS_ENGINE_TOKEN: 'test-analytics-token',
    });
    mockMonitoredModelsError = null;
    mockMonitoredModels = [...DEFAULT_MONITORED_MODELS];
    nowMs = NOW_MS;
    jest.spyOn(Date, 'now').mockImplementation(() => nowMs);
    resetModelHealthCacheForTests();
    fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () => analyticsEngineResponse(healthyRows()));
  });

  afterEach(() => {
    resetModelHealthCacheForTests();
    jest.restoreAllMocks();
    resetInternalAuthObservation();
  });

  it('reports monitored models under their normalized Analytics Engine IDs', async () => {
    const response = await GET(makeRequest());

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('x-kilo-models-health-outcome')).toBe('healthy');
    const body = await response.json();
    expect(Object.keys(body.models).sort()).toEqual([
      'minimax/minimax-m3',
      'poolside/laguna-s-2.1',
    ]);
    expect(body.models['poolside/laguna-s-2.1']).toMatchObject({
      healthy: true,
      currentRequests: 120,
      uniqueUsersCurrent: 40,
    });
    expect(body.models['minimax/minimax-m3']).toMatchObject({
      healthy: true,
      currentRequests: 80,
    });
  });

  it('accepts the selected models probe key instead of the environment key', async () => {
    const prior = globalThis.__kilocodeServerSecretRead;
    installServerSecretRead(
      Object.assign(
        async (name: string, fallback: string) =>
          name === 'MODELS_HEALTH_SECRET' ? 'selected-models-key' : fallback,
        { fromSts: (name: string) => name === 'MODELS_HEALTH_SECRET' }
      )
    );
    try {
      expect((await GET(makeRequest())).status).toBe(401);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect((await GET(makeRequest('selected-models-key'))).status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.__kilocodeServerSecretRead = prior;
    }
  });

  it('fails closed without querying when the monitored model list is unavailable', async () => {
    const error = new Error('No monitored models');
    mockMonitoredModelsError = error;
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    const response = await GET(makeRequest());

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ healthy: false, error: 'No monitored models' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledWith(error, expect.anything());
    consoleError.mockRestore();
  });

  it('keeps the legacy response on an indeterminate evaluation', async () => {
    fetchSpy.mockRejectedValueOnce(new Error('fixture Analytics Engine unavailable'));

    const response = await GET(makeRequest());

    expect(response.status).toBe(200);
    expect(response.headers.get('x-kilo-models-health-outcome')).toBe('indeterminate');
    expect(await response.json()).toMatchObject({
      healthy: true,
      models: {},
      metadata: { queryExecutionTimeMs: -1 },
    });
  });

  it('reports an evaluated model outage separately from a query failure', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    fetchSpy.mockResolvedValueOnce(
      analyticsEngineResponse([
        { model: 'minimax/minimax-m3', bucket: 'baseline', requests: 2400, unique_users: 30 },
      ])
    );

    const response = await GET(makeRequest());

    expect(response.status).toBe(503);
    expect(response.headers.get('x-kilo-models-health-outcome')).toBe('unhealthy');
  });

  it('queries each normalized model ID once', async () => {
    await GET(makeRequest());

    const query = String(fetchSpy.mock.calls[0][1].body);
    expect(query).toContain('FROM o11y_api_metrics');
    expect(query).toContain("blob2 IN ('poolside/laguna-s-2.1', 'minimax/minimax-m3')");
  });

  describe('live probe caching', () => {
    it('reuses a successful live probe result within the same bucket', async () => {
      const first = await GET(makeRequest());
      const second = await GET(makeRequest());

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const firstBody = await first.json();
      const secondBody = await second.json();
      expect(secondBody.models).toEqual(firstBody.models);
      expect(firstBody.metadata.timestamp).toBe(new Date(NOW_MS).toISOString());
      expect(secondBody.metadata.timestamp).toBe(new Date(NOW_MS).toISOString());
    });

    it('coalesces overlapping live probes into a single query', async () => {
      const pending = deferred<Response>();
      fetchSpy.mockImplementationOnce(() => pending.promise);

      const first = GET(makeRequest());
      const second = GET(makeRequest());
      await flushPending();

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      pending.resolve(analyticsEngineResponse(healthyRows()));
      const [firstResponse, secondResponse] = await Promise.all([first, second]);
      expect(firstResponse.status).toBe(200);
      expect(secondResponse.status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('reuses entries for reordered model sets and retries when the set changes', async () => {
      const first = await GET(makeRequest());
      expect(Object.keys((await first.json()).models)).toEqual([
        'poolside/laguna-s-2.1',
        'minimax/minimax-m3',
      ]);

      mockMonitoredModels = ['minimax/minimax-m3:free', 'poolside/laguna-s-2.1:free'];
      const reordered = await GET(makeRequest());
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(Object.keys((await reordered.json()).models)).toEqual([
        'minimax/minimax-m3',
        'poolside/laguna-s-2.1',
      ]);

      mockMonitoredModels = ['minimax/minimax-m3'];
      await GET(makeRequest());
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(String(fetchSpy.mock.calls[1][1].body)).toContain("blob2 IN ('minimax/minimax-m3')");
    });

    it('rolls over at the ten-second bucket boundary and expires prior entries', async () => {
      const first = await GET(makeRequest());
      expect((await first.json()).metadata.timestamp).toBe(new Date(NOW_MS).toISOString());
      expect(String(fetchSpy.mock.calls[0][1].body)).toContain(
        `timestamp <= toDateTime(${Math.floor(NOW_MS / 1000)})`
      );

      nowMs = NOW_MS + LIVE_BUCKET_MS - 1;
      await GET(makeRequest());
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      nowMs = NOW_MS + LIVE_BUCKET_MS;
      const rolled = await GET(makeRequest());
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect((await rolled.json()).metadata.timestamp).toBe(
        new Date(NOW_MS + LIVE_BUCKET_MS).toISOString()
      );
      expect(String(fetchSpy.mock.calls[1][1].body)).toContain(
        `timestamp <= toDateTime(${Math.floor((NOW_MS + LIVE_BUCKET_MS) / 1000)})`
      );
    });

    it('prunes expired entries and keeps the cache within its capacity bound', async () => {
      expect(MODEL_HEALTH_CACHE_MAX_ENTRIES).toBe(64);
      const totalBuckets = MODEL_HEALTH_CACHE_MAX_ENTRIES + 10;
      // Walk backwards across unexpired buckets so entries coexist and exceed capacity.
      for (let index = 0; index < totalBuckets; index++) {
        nowMs = NOW_MS + (totalBuckets - index) * LIVE_BUCKET_MS;
        const response = await GET(makeRequest());
        expect(response.status).toBe(200);
        expect(getModelHealthCacheSizeForTests()).toBe(
          Math.min(index + 1, MODEL_HEALTH_CACHE_MAX_ENTRIES)
        );
      }
      expect(fetchSpy).toHaveBeenCalledTimes(totalBuckets);

      // Once expired, entries are pruned before caching resumes.
      nowMs = NOW_MS + (totalBuckets + 2) * LIVE_BUCKET_MS;
      await GET(makeRequest());
      expect(getModelHealthCacheSizeForTests()).toBe(1);
      expect(fetchSpy).toHaveBeenCalledTimes(totalBuckets + 1);
    });

    it('ignores a stale successful completion after its entry was replaced', async () => {
      const stale = deferred<Response>();
      fetchSpy.mockImplementationOnce(() => stale.promise);
      mockMonitoredModels = ['poolside/laguna-s-2.1:free'];
      const staleRequest = GET(makeRequest());
      await flushPending();

      mockMonitoredModels = ['minimax/minimax-m3:free'];
      await GET(makeRequest());

      mockMonitoredModels = ['poolside/laguna-s-2.1:free'];
      const fresh = await GET(makeRequest());
      const freshBody = await fresh.json();
      expect(fetchSpy).toHaveBeenCalledTimes(3);

      stale.resolve(
        analyticsEngineResponse([
          {
            model: 'poolside/laguna-s-2.1',
            bucket: 'current',
            requests: 999,
            unique_users: 40,
          },
        ])
      );
      const staleResponse = await staleRequest;
      expect((await staleResponse.json()).models['poolside/laguna-s-2.1'].currentRequests).toBe(
        999
      );

      const reused = await GET(makeRequest());
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect((await reused.json()).models).toEqual(freshBody.models);
    });

    it('ignores a stale failed completion after its entry was replaced', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const stale = deferred<Response>();
      fetchSpy.mockImplementationOnce(() => stale.promise);
      mockMonitoredModels = ['poolside/laguna-s-2.1:free'];
      const staleRequest = GET(makeRequest());
      await flushPending();

      mockMonitoredModels = ['minimax/minimax-m3:free'];
      await GET(makeRequest());

      mockMonitoredModels = ['poolside/laguna-s-2.1:free'];
      const fresh = await GET(makeRequest());
      expect(fetchSpy).toHaveBeenCalledTimes(3);

      stale.reject(new Error('fixture Analytics Engine unavailable'));
      const staleResponse = await staleRequest;
      expect(staleResponse.status).toBe(200);
      expect(staleResponse.headers.get('x-kilo-models-health-outcome')).toBe('indeterminate');

      const reused = await GET(makeRequest());
      expect(reused.status).toBe(200);
      expect(reused.headers.get('x-kilo-models-health-outcome')).toBe('healthy');
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect((await reused.json()).models).toEqual((await fresh.json()).models);
    });

    it('retries a live query after a failure instead of caching it', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      fetchSpy.mockRejectedValueOnce(new Error('fixture Analytics Engine unavailable'));
      fetchSpy.mockResolvedValueOnce(analyticsEngineResponse(healthyRows()));

      const failed = await GET(makeRequest());
      expect(failed.headers.get('x-kilo-models-health-outcome')).toBe('indeterminate');
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      const retried = await GET(makeRequest());
      expect(retried.status).toBe(200);
      expect(retried.headers.get('x-kilo-models-health-outcome')).toBe('healthy');
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      const reused = await GET(makeRequest());
      expect(reused.status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('authenticates requests before consulting cached results', async () => {
      await GET(makeRequest());
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      const refused = await GET(makeRequest('not-the-monitor-secret'));
      expect(refused.status).toBe(401);
      expect(await refused.json()).toEqual({ healthy: false });
      expect(refused.headers.get('Cache-Control')).toBe('no-store');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('bypasses the cache for explicit historical anchors and keeps their exact timestamp', async () => {
      await GET(makeRequest());
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      const anchor = new Date(NOW_MS - 3_601_234).toISOString();
      const query = `?at=${encodeURIComponent(anchor)}`;
      const first = await GET(makeRequest(undefined, query));
      const second = await GET(makeRequest(undefined, query));

      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect((await first.json()).metadata.timestamp).toBe(anchor);
      expect((await second.json()).metadata.timestamp).toBe(anchor);
    });
  });

  describe('credential handling', () => {
    it('records only accepted legacy requests with an allowlisted caller label', async () => {
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      const refused = makeRequest('not-the-monitor-secret');
      refused.headers.set('x-kilo-caller', 'models-health-check');
      expect((await GET(refused)).status).toBe(401);
      expect(log).not.toHaveBeenCalled();

      const accepted = makeRequest();
      accepted.headers.set('x-kilo-caller', 'fixture-unknown-caller');
      expect((await GET(accepted)).status).toBe(200);
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining(
          '"route":"models_health","auth":"legacy_shared_secret","caller":"unknown"'
        )
      );
    });

    it('rejects a request without an authorization header', async () => {
      const response = await GET(makeRequest(null));

      expect(response.status).toBe(401);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toEqual({ healthy: false });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('rejects a request with the wrong bearer token', async () => {
      const response = await GET(makeRequest('not-the-monitor-secret'));

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ healthy: false });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('rejects every caller when no secret is configured', async () => {
      process.env.MODELS_HEALTH_SECRET = '';

      const response = await GET(makeRequest('any-presented-token'));

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ healthy: false });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('ignores a credential supplied as a query parameter', async () => {
      const response = await GET(makeRequest(null, '?key=test-models-monitor-secret'));

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ healthy: false });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('keeps the anchored window for an authorized caller', async () => {
      const anchor = new Date(Date.now() - 60 * 60 * 1000).toISOString();

      const response = await GET(makeRequest(undefined, `?at=${encodeURIComponent(anchor)}`));

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.metadata.timestamp).toBe(anchor);
    });
  });
});
