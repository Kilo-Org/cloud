import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  ALERTING_CONFIG_PATH,
  AlertingConfigResponseSchema,
  TTFB_ALERTING_CONFIG_PATH,
  TtfbAlertingConfigResponseSchema,
} from '@kilocode/app-shared/observability';
import { registerAlertingConfigRoutes } from '../src/alerting/config-routes';
import type { AlertingConfig } from '../src/alerting/config-store';
import type { TtfbAlertingConfig } from '../src/alerting/ttfb-config-store';
import { STS_ENV, o11yBearer, stsOnlyFetch } from './sts-request-auth';

type StoredConfig = AlertingConfig | TtfbAlertingConfig;

const errorRateBody = {
  model: 'openai/gpt-4o-mini',
  enabled: true,
  errorRateSlo: 0.05,
  minRequestsPerWindow: 100,
};

const ttfbBody = {
  model: 'anthropic/claude-sonnet-4',
  enabled: false,
  ttfbThresholdMs: 2000,
  ttfbSlo: 0.95,
  minRequestsPerWindow: 50,
};

function makeStoreEnv() {
  const configs = new Map<string, AlertingConfig>();
  const ttfbConfigs = new Map<string, TtfbAlertingConfig>();
  const byModel = <T extends StoredConfig>(left: T, right: T) =>
    left.model.localeCompare(right.model);
  const stub = {
    list: async () => [...configs.values()].sort(byModel),
    upsert: async (config: AlertingConfig) => {
      configs.set(config.model, config);
    },
    remove: async (model: string) => {
      configs.delete(model);
    },
    listTtfb: async () => [...ttfbConfigs.values()].sort(byModel),
    upsertTtfb: async (config: TtfbAlertingConfig) => {
      ttfbConfigs.set(config.model, config);
    },
    removeTtfb: async (model: string) => {
      ttfbConfigs.delete(model);
    },
  };
  const namespace = {
    idFromName: () => 'global',
    get: () => stub,
  } as unknown as Env['ALERT_CONFIG_DO'];

  return {
    env: { ...STS_ENV, ALERT_CONFIG_DO: namespace } as Env,
    configs,
    ttfbConfigs,
  };
}

const executionCtx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

let readToken: Promise<string>;
let writeToken: Promise<string>;

beforeEach(() => {
  vi.stubGlobal('fetch', stsOnlyFetch);
  readToken = o11yBearer('alertingRead');
  writeToken = o11yBearer('alertingWrite');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeHarness() {
  const store = makeStoreEnv();
  const app = new Hono<{ Bindings: Env }>();
  registerAlertingConfigRoutes(app);

  async function request(
    method: 'GET' | 'PUT' | 'DELETE',
    path: string,
    options: { auth?: 'read' | 'write'; body?: unknown } = {}
  ): Promise<Response> {
    const headers: Record<string, string> = {};
    if (options.auth) {
      headers.authorization = `Bearer ${await (options.auth === 'write' ? writeToken : readToken)}`;
    }
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    return app.request(
      path,
      {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      },
      store.env,
      executionCtx
    );
  }

  return { ...store, app, request };
}

describe.each([
  { name: 'error-rate', path: ALERTING_CONFIG_PATH },
  { name: 'TTFB', path: TTFB_ALERTING_CONFIG_PATH },
])('$name alerting config routes', ({ path }) => {
  it('refuses unauthenticated GET, PUT, and DELETE requests', async () => {
    const { request, configs, ttfbConfigs } = makeHarness();

    expect((await request('GET', path)).status).toBe(401);
    expect((await request('PUT', path, { body: errorRateBody })).status).toBe(401);
    expect((await request('DELETE', path, { body: undefined })).status).toBe(401);
    expect((await request('DELETE', `${path}?model=openai/gpt-4o-mini`)).status).toBe(401);
    expect(configs.size).toBe(0);
    expect(ttfbConfigs.size).toBe(0);
  });

  it('returns 400 when DELETE has no model or a blank model', async () => {
    const { request } = makeHarness();

    for (const url of [path, `${path}?model=`, `${path}?model=%20%20`]) {
      const response = await request('DELETE', url, { auth: 'write' });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ success: false, error: 'model is required' });
    }
  });

  it('rejects a payload meant for the other config path', async () => {
    const { request } = makeHarness();
    const otherBody = path === ALERTING_CONFIG_PATH ? ttfbBody : errorRateBody;

    const response = await request('PUT', path, { auth: 'write', body: otherBody });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ success: false });
  });
});

describe('alerting config route CRUD', () => {
  it('persists error-rate configs with a trimmed model and leaves TTFB configs empty', async () => {
    const { request, configs, ttfbConfigs } = makeHarness();

    const response = await request('PUT', ALERTING_CONFIG_PATH, {
      auth: 'write',
      body: { ...errorRateBody, model: '  openai/gpt-4o-mini  ' },
    });
    expect(response.status).toBe(200);
    const body = AlertingConfigResponseSchema.parse(await response.json());
    expect(body.success).toBe(true);
    expect(body.config).toMatchObject({ ...errorRateBody, model: 'openai/gpt-4o-mini' });
    expect(Date.parse(body.config.updatedAt)).not.toBeNaN();
    expect(configs.get('openai/gpt-4o-mini')).toEqual(body.config);
    expect(ttfbConfigs.size).toBe(0);

    const list = await request('GET', ALERTING_CONFIG_PATH, { auth: 'read' });
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ success: true, configs: [body.config] });

    const ttfbList = await request('GET', TTFB_ALERTING_CONFIG_PATH, { auth: 'read' });
    expect(await ttfbList.json()).toEqual({ success: true, configs: [] });
  });

  it('persists TTFB configs independently from error-rate configs', async () => {
    const { request, configs, ttfbConfigs } = makeHarness();

    const errorRateResponse = await request('PUT', ALERTING_CONFIG_PATH, {
      auth: 'write',
      body: errorRateBody,
    });
    const ttfbResponse = await request('PUT', TTFB_ALERTING_CONFIG_PATH, {
      auth: 'write',
      body: { ...ttfbBody, model: '  anthropic/claude-sonnet-4  ' },
    });
    expect(ttfbResponse.status).toBe(200);
    const ttfb = TtfbAlertingConfigResponseSchema.parse(await ttfbResponse.json());
    expect(ttfb.config).toMatchObject({ ...ttfbBody, model: 'anthropic/claude-sonnet-4' });
    expect(Date.parse(ttfb.config.updatedAt)).not.toBeNaN();
    expect(ttfbConfigs.get('anthropic/claude-sonnet-4')).toEqual(ttfb.config);
    expect([...configs.keys()]).toEqual(['openai/gpt-4o-mini']);

    const errorRate = AlertingConfigResponseSchema.parse(await errorRateResponse.json());
    const errorRateList = await request('GET', ALERTING_CONFIG_PATH, { auth: 'read' });
    expect(await errorRateList.json()).toEqual({ success: true, configs: [errorRate.config] });

    const ttfbList = await request('GET', TTFB_ALERTING_CONFIG_PATH, { auth: 'read' });
    expect(await ttfbList.json()).toEqual({ success: true, configs: [ttfb.config] });
  });

  it('deletes only from the matching store and trims the model query parameter', async () => {
    const { request, configs, ttfbConfigs } = makeHarness();

    await request('PUT', ALERTING_CONFIG_PATH, { auth: 'write', body: errorRateBody });
    await request('PUT', TTFB_ALERTING_CONFIG_PATH, { auth: 'write', body: ttfbBody });

    const first = await request(
      'DELETE',
      `${ALERTING_CONFIG_PATH}?model=${encodeURIComponent('  openai/gpt-4o-mini  ')}`,
      { auth: 'write' }
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ success: true });
    expect(configs.size).toBe(0);
    expect([...ttfbConfigs.keys()]).toEqual(['anthropic/claude-sonnet-4']);

    const second = await request(
      'DELETE',
      `${TTFB_ALERTING_CONFIG_PATH}?model=${encodeURIComponent('  anthropic/claude-sonnet-4  ')}`,
      { auth: 'write' }
    );
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ success: true });
    expect(configs.size).toBe(0);
    expect(ttfbConfigs.size).toBe(0);
  });
});
