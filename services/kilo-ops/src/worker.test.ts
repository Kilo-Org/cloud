import { afterEach, describe, expect, it, vi } from 'vitest';
import { Container, type State } from '@cloudflare/containers';
import {
  AE_PROXY_HOST,
  GRAFANA_AUTH_PROXY_HEADER,
  GRAFANA_CONTAINER_LISTEN_PORT,
} from './container-config';
import {
  GRAFANA_PROXY_SECRET_HEADER,
  deriveGrafanaProxySecret,
  fingerprintGrafanaProxySecret,
} from './proxy-secret';
import app, {
  GRAFANA_CONTAINER_SECRET_FINGERPRINT_KEY,
  GrafanaContainer,
  STRIPPED_REQUEST_HEADERS,
} from './worker';

const readSecretStateMock = vi.hoisted(() => vi.fn());

vi.mock('./secrets', () => ({ readSecretState: readSecretStateMock }));

vi.mock('./cf-access.middleware', () => ({
  withCloudflareAccess:
    () => async (c: { set: (key: string, value: string) => void }, next: () => Promise<void>) => {
      c.set('userIdentity', 'operator@example.test');
      await next();
    },
}));

vi.mock('@cloudflare/containers', () => {
  class Container {
    defaultPort?: number;
    sleepAfter?: string;
    envVars?: Record<string, string>;
    protected readonly ctx: unknown;
    protected readonly env: unknown;

    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }

    async fetch(_request: Request): Promise<Response> {
      return new Response('ok');
    }

    async getState(): Promise<{ status: string; lastChange: number }> {
      return { status: 'stopped', lastChange: 0 };
    }

    async stop(): Promise<void> {}
  }

  return { Container, ContainerProxy: class {} };
});

afterEach(() => {
  vi.restoreAllMocks();
  readSecretStateMock.mockReset();
});

function setup(options: {
  status?: State['status'] | 'starting' | 'unknown';
  storedFingerprint?: string;
  secretKey: string;
}) {
  const storage = new Map<string, unknown>();
  if (options.storedFingerprint !== undefined) {
    storage.set(GRAFANA_CONTAINER_SECRET_FINGERPRINT_KEY, options.storedFingerprint);
  }
  const storageApi = {
    get: async (key: string) => storage.get(key),
    put: async (key: string, value: unknown) => {
      storage.set(key, value);
    },
  };

  const forwarded: Request[] = [];
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async request => {
    forwarded.push(request);
    return new Response('ok');
  });
  vi.spyOn(Container.prototype, 'getState').mockResolvedValue({
    // Also allows exercising transitional states beyond the State['status'] union.
    status: (options.status ?? 'healthy') as State['status'],
    lastChange: 0,
  });
  const stop = vi.spyOn(Container.prototype, 'stop').mockResolvedValue(undefined);
  readSecretStateMock.mockResolvedValue({ state: 'value', value: options.secretKey });

  const container = new GrafanaContainer(
    { storage: storageApi } as never,
    { CF_ACCOUNT_ID: 'synthetic-account' } as never
  );

  return { container, storage, forwarded, stop };
}

describe('GrafanaContainer configuration', () => {
  it('exposes the shared container listen port and passes the proxy contract to the container', async () => {
    const { container } = setup({ status: 'stopped', secretKey: 'new-key' });

    expect(container.defaultPort).toBe(GRAFANA_CONTAINER_LISTEN_PORT);
    expect(container.defaultPort).toBe(3000);

    await container.fetch(new Request('http://container/api/search'));

    const envVars = (container as unknown as { envVars?: Record<string, string> }).envVars;
    expect(envVars).toMatchObject({
      CF_CLICKHOUSE_URL: `http://${AE_PROXY_HOST}/client/v4/accounts/synthetic-account/analytics_engine/sql`,
      CF_ACCOUNT_ID: 'synthetic-account',
      GF_SECURITY_SECRET_KEY: 'new-key',
      GF_SERVER_HTTP_ADDR: '127.0.0.1',
      GF_SERVER_HTTP_PORT: '3001',
      GF_AUTH_PROXY_HEADER_NAME: 'X-WEBAUTH-USER',
      GF_AUTH_PROXY_WHITELIST: '127.0.0.2/32',
      GF_SECURITY_DATA_SOURCE_PROXY_WHITELIST: 'cf-ae:80',
      KILO_OPS_LISTEN_PORT: '3000',
      KILO_OPS_GRAFANA_HTTP_ADDR: '127.0.0.1',
      KILO_OPS_GRAFANA_HTTP_PORT: '3001',
      KILO_OPS_PROXY_BIND_ADDRESS: '127.0.0.2',
      KILO_OPS_PROXY_SECRET: await deriveGrafanaProxySecret('new-key'),
      KILO_OPS_PROXY_SECRET_HEADER: GRAFANA_PROXY_SECRET_HEADER,
    });
    expect(envVars?.CF_CLICKHOUSE_URL).toContain(`http://${AE_PROXY_HOST}/`);
    expect(GrafanaContainer.outboundByHost?.[AE_PROXY_HOST]).toBeTypeOf('function');
  });

  it('strips and forwards the same auth identity header Grafana is configured to trust', async () => {
    expect(GRAFANA_AUTH_PROXY_HEADER).toBe('X-WEBAUTH-USER');
    expect(STRIPPED_REQUEST_HEADERS.has(GRAFANA_AUTH_PROXY_HEADER.toLowerCase())).toBe(true);
  });
});

describe('GrafanaContainer start secret tracking', () => {
  it('restarts a running container whose stored start key differs', async () => {
    const { container, storage, forwarded, stop } = setup({
      status: 'healthy',
      storedFingerprint: await fingerprintGrafanaProxySecret('previous-key'),
      secretKey: 'current-key',
    });

    const response = await container.fetch(new Request('http://container/api/search'));

    expect(response.status).toBe(200);
    expect(stop).toHaveBeenCalledOnce();
    expect(storage.get(GRAFANA_CONTAINER_SECRET_FINGERPRINT_KEY)).toBe(
      await fingerprintGrafanaProxySecret('current-key')
    );
    expect(
      (container as unknown as { envVars?: Record<string, string> }).envVars?.GF_SECURITY_SECRET_KEY
    ).toBe('current-key');
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]!.headers.get(GRAFANA_PROXY_SECRET_HEADER)).toBe(
      await deriveGrafanaProxySecret('current-key')
    );
  });

  it('restarts a running container whose stored start secret is unknown', async () => {
    const { container, storage, stop } = setup({ status: 'running', secretKey: 'synthetic-key' });

    const response = await container.fetch(new Request('http://container/api/search'));

    expect(response.status).toBe(200);
    expect(stop).toHaveBeenCalledOnce();
    expect(storage.get(GRAFANA_CONTAINER_SECRET_FINGERPRINT_KEY)).toBe(
      await fingerprintGrafanaProxySecret('synthetic-key')
    );
  });

  it('keeps a running container when its stored start secret matches', async () => {
    const { container, forwarded, stop } = setup({
      status: 'healthy',
      storedFingerprint: await fingerprintGrafanaProxySecret('same-key'),
      secretKey: 'same-key',
    });

    await container.fetch(new Request('http://container/api/search'));

    expect(stop).not.toHaveBeenCalled();
    expect(forwarded[0]!.headers.get(GRAFANA_PROXY_SECRET_HEADER)).toBe(
      await deriveGrafanaProxySecret('same-key')
    );
  });

  it('starts a stopped container with the current secret and records it', async () => {
    const { container, storage, stop } = setup({ status: 'stopped', secretKey: 'new-key' });

    await container.fetch(new Request('http://container/api/search'));

    expect(stop).not.toHaveBeenCalled();
    expect(storage.get(GRAFANA_CONTAINER_SECRET_FINGERPRINT_KEY)).toBe(
      await fingerprintGrafanaProxySecret('new-key')
    );
  });

  it('updates the start key for a container that exited with a code without stopping it', async () => {
    const { container, storage, stop } = setup({
      status: 'stopped_with_code',
      storedFingerprint: await fingerprintGrafanaProxySecret('previous-key'),
      secretKey: 'current-key',
    });

    await container.fetch(new Request('http://container/api/search'));

    expect(stop).not.toHaveBeenCalled();
    expect(storage.get(GRAFANA_CONTAINER_SECRET_FINGERPRINT_KEY)).toBe(
      await fingerprintGrafanaProxySecret('current-key')
    );
    expect(
      (container as unknown as { envVars?: Record<string, string> }).envVars?.GF_SECURITY_SECRET_KEY
    ).toBe('current-key');
  });

  it('updates the start key for a stopping container without signalling it again', async () => {
    const { container, storage, stop } = setup({
      status: 'stopping',
      storedFingerprint: await fingerprintGrafanaProxySecret('previous-key'),
      secretKey: 'current-key',
    });

    await container.fetch(new Request('http://container/api/search'));

    expect(stop).not.toHaveBeenCalled();
    expect(storage.get(GRAFANA_CONTAINER_SECRET_FINGERPRINT_KEY)).toBe(
      await fingerprintGrafanaProxySecret('current-key')
    );
    expect(
      (container as unknown as { envVars?: Record<string, string> }).envVars?.GF_SECURITY_SECRET_KEY
    ).toBe('current-key');
  });

  it.each(['starting', 'unknown'] as const)(
    'restarts a %s container whose stored start key differs',
    async status => {
      const { container, storage, stop } = setup({
        status,
        storedFingerprint: await fingerprintGrafanaProxySecret('previous-key'),
        secretKey: 'current-key',
      });

      await container.fetch(new Request('http://container/api/search'));

      expect(stop).toHaveBeenCalledOnce();
      expect(storage.get(GRAFANA_CONTAINER_SECRET_FINGERPRINT_KEY)).toBe(
        await fingerprintGrafanaProxySecret('current-key')
      );
      expect(
        (container as unknown as { envVars?: Record<string, string> }).envVars
          ?.GF_SECURITY_SECRET_KEY
      ).toBe('current-key');
    }
  );

  it('restarts the container when the secret changes while the instance stays alive', async () => {
    const { container, storage, forwarded, stop } = setup({
      status: 'healthy',
      secretKey: 'first-key',
    });

    await container.fetch(new Request('http://container/api/search'));
    expect(stop).toHaveBeenCalledOnce();

    readSecretStateMock.mockResolvedValue({ state: 'value', value: 'second-key' });
    await container.fetch(new Request('http://container/api/search'));

    expect(stop).toHaveBeenCalledTimes(2);
    expect(storage.get(GRAFANA_CONTAINER_SECRET_FINGERPRINT_KEY)).toBe(
      await fingerprintGrafanaProxySecret('second-key')
    );
    expect(forwarded[1]!.headers.get(GRAFANA_PROXY_SECRET_HEADER)).toBe(
      await deriveGrafanaProxySecret('second-key')
    );
  });
});

describe('inbound request sanitization', () => {
  it('strips the canonical Grafana proxy-secret header before forwarding to the container', async () => {
    const forwarded: Request[] = [];
    const env = {
      GRAFANA_CONTAINER: {
        idFromName: (name: string) => name,
        get: () => ({
          fetch: async (request: Request) => {
            forwarded.push(request);
            return new Response('ok');
          },
        }),
      },
    };

    const response = await app.fetch(
      new Request('https://example.test/api/search', {
        headers: {
          [GRAFANA_PROXY_SECRET_HEADER]: 'spoofed-secret',
          'x-webauth-user': 'attacker',
          authorization: 'Bearer attacker',
        },
      }),
      env as never
    );

    expect(response.status).toBe(200);
    expect(forwarded).toHaveLength(1);
    expect(STRIPPED_REQUEST_HEADERS.has(GRAFANA_PROXY_SECRET_HEADER.toLowerCase())).toBe(true);
    expect(forwarded[0]!.headers.get(GRAFANA_PROXY_SECRET_HEADER)).toBeNull();
    expect(forwarded[0]!.headers.get(GRAFANA_AUTH_PROXY_HEADER.toLowerCase())).toBe(
      'operator@example.test'
    );
    expect(forwarded[0]!.headers.get('authorization')).toBeNull();
  });
});

describe('cross-origin request protection', () => {
  function setupAppEnv() {
    const forwarded: Request[] = [];
    const env = {
      GRAFANA_CONTAINER: {
        idFromName: (name: string) => name,
        get: () => ({
          fetch: async (request: Request) => {
            forwarded.push(request);
            return new Response('ok');
          },
        }),
      },
    };
    return { forwarded, env };
  }

  it.each(['POST', 'PUT', 'DELETE'] as const)(
    'rejects cross-site %s requests before forwarding to Grafana',
    async method => {
      const { forwarded, env } = setupAppEnv();

      const response = await app.fetch(
        new Request('https://example.test/api/admin', {
          method,
          headers: {
            origin: 'https://attacker.test',
            'sec-fetch-site': 'cross-site',
          },
        }),
        env as never
      );

      expect(response.status).toBe(403);
      expect(forwarded).toHaveLength(0);
    }
  );

  it.each([
    { label: 'missing Origin', headers: { 'sec-fetch-site': 'same-origin' } },
    { label: 'null Origin', headers: { origin: 'null' } },
    {
      label: 'non-same-origin Sec-Fetch-Site',
      headers: { origin: 'https://example.test', 'sec-fetch-site': 'cross-site' },
    },
  ])('rejects POST with $label', async ({ headers }) => {
    const { forwarded, env } = setupAppEnv();

    const response = await app.fetch(
      new Request('https://example.test/api/admin', {
        method: 'POST',
        headers: headers as Record<string, string>,
      }),
      env as never
    );

    expect(response.status).toBe(403);
    expect(forwarded).toHaveLength(0);
  });

  it('forwards same-origin POST requests', async () => {
    const { forwarded, env } = setupAppEnv();

    const response = await app.fetch(
      new Request('https://example.test/api/admin', {
        method: 'POST',
        headers: {
          origin: 'https://example.test',
          'sec-fetch-site': 'same-origin',
        },
      }),
      env as never
    );

    expect(response.status).toBe(200);
    expect(forwarded).toHaveLength(1);
  });

  it('rejects cross-origin WebSocket upgrades and forwards same-origin upgrades', async () => {
    const { forwarded, env } = setupAppEnv();
    const upgradeHeaders = { upgrade: 'websocket', connection: 'upgrade' };

    const rejected = await app.fetch(
      new Request('https://example.test/api/live/ws', {
        headers: { ...upgradeHeaders, origin: 'https://attacker.test' },
      }),
      env as never
    );
    expect(rejected.status).toBe(403);
    expect(forwarded).toHaveLength(0);

    const allowed = await app.fetch(
      new Request('https://example.test/api/live/ws', {
        headers: {
          ...upgradeHeaders,
          origin: 'https://example.test',
          'sec-fetch-site': 'same-origin',
        },
      }),
      env as never
    );
    expect(allowed.status).toBe(200);
    expect(forwarded).toHaveLength(1);
  });

  it('rejects cross-origin GET subresource requests', async () => {
    const { forwarded, env } = setupAppEnv();

    const cases: Record<string, string>[] = [
      { origin: 'https://attacker.test' },
      { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' },
      { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' },
    ];
    for (const headers of cases) {
      const response = await app.fetch(
        new Request('https://example.test/api/search', { headers }),
        env as never
      );
      expect(response.status).toBe(403);
    }
    expect(forwarded).toHaveLength(0);
  });

  it('allows top-level GET document navigations without an Origin header', async () => {
    const { forwarded, env } = setupAppEnv();

    for (const site of ['same-site', 'cross-site'] as const) {
      const response = await app.fetch(
        new Request('https://example.test/d/dashboard', {
          headers: {
            'sec-fetch-site': site,
            'sec-fetch-mode': 'navigate',
            'sec-fetch-dest': 'document',
          },
        }),
        env as never
      );
      expect(response.status).toBe(200);
    }
    expect(forwarded).toHaveLength(2);
  });

  it('rejects navigations that carry a foreign Origin header', async () => {
    const { forwarded, env } = setupAppEnv();

    const response = await app.fetch(
      new Request('https://example.test/d/dashboard', {
        headers: {
          origin: 'https://attacker.test',
          'sec-fetch-site': 'cross-site',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-dest': 'document',
        },
      }),
      env as never
    );

    expect(response.status).toBe(403);
    expect(forwarded).toHaveLength(0);
  });
});
