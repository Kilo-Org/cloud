import { NextRequest } from 'next/server';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { resetInternalAuthObservation } from '@kilocode/worker-utils/internal-auth-observation';

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

let mockMonitoredModelsError: Error | null = null;

jest.mock('@kilocode/web-shared/lib/ai-gateway/preferred-models', () => ({
  getMonitoredModels: async () => {
    if (mockMonitoredModelsError) throw mockMonitoredModelsError;
    return ['poolside/laguna-s-2.1:free', 'minimax/minimax-m3', 'minimax/minimax-m3:free'];
  },
}));

import { captureException } from '@sentry/nextjs';
import { GET } from './route';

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

  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      MODELS_HEALTH_SECRET: 'test-models-monitor-secret',
      INTERNAL_AUTH_OBSERVATION_ENABLED: 'true',
      R2_ACCOUNT_ID: 'test-analytics-account',
      CF_ANALYTICS_ENGINE_TOKEN: 'test-analytics-token',
    });
    mockMonitoredModelsError = null;
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      analyticsEngineResponse([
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
      ])
    );
  });

  afterEach(() => {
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
