import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
  LOCAL_STS_ISSUER,
  type WebInternalAuthEnv,
} from '@kilocode/worker-utils/web-internal-credential';
import type { notifyOrganizationBalanceAlert } from './balance-alert';
import type * as ContainerUsageMeterSecrets from './secrets';

type AlertEnv = Parameters<typeof notifyOrganizationBalanceAlert>[0];
type MintTokens = NonNullable<WebInternalAuthEnv['STS']>['mintTokens'];

const LEGACY = 'legacy-internal-value';
// The generated Env pins the production base URL; every test stubs `fetch`, so nothing is sent.
const ALERT_URL = 'https://api.kilo.ai/api/internal/organizations/compute-balance-alert';

type Fixture = {
  env: AlertEnv;
  store: MockInstance<() => Promise<string>>;
};

/** Uses the production environment by default. */
function fixture(vars: { WORKER_ENV?: string; baseUrl?: string } = {}): Fixture {
  const { baseUrl, ...overrides } = vars;
  const store = vi.fn(async () => LEGACY);
  const mintTokens = vi.fn<MintTokens>(async request => ({
    status: 'ok',
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'issued',
      audience,
      scope,
      token: 'fixture-sts-token',
      jti: 'fixture-jti',
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
  }));
  return {
    env: {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      KILOCODE_BACKEND_BASE_URL: baseUrl ?? 'https://api.kilo.ai',
      INTERNAL_API_SECRET_PROD: { get: store },
      WORKER_ENV: 'production',
      STS: { mintTokens },
      ...overrides,
    } as AlertEnv,
    store,
  };
}

function logged(spy: MockInstance<typeof console.log>, event: string) {
  return spy.mock.calls
    .map(([line]) => (typeof line === 'string' ? JSON.parse(line) : null))
    .filter(line => line?.event === event);
}

let error: MockInstance<typeof console.error>;

beforeEach(() => {
  vi.resetModules();
  error = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('./secrets');
});

async function notify(f: Fixture, organizationId = 'org-1') {
  // A fresh module per test gives each test a fresh isolate (the held STS token), which a static
  // import would share across tests.
  const alert = await import('./balance-alert');
  await alert.notifyOrganizationBalanceAlert(f.env, organizationId);
}

function stubFetch() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
}

describe('balance alert in production', () => {
  it('mints and reuses the balance-alert token without reading the store', async () => {
    const f = fixture();
    const fetchMock = stubFetch();

    await notify(f);
    // A second alert from the same module (isolate) reuses the held token.
    await notify(f, 'org-2');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url instanceof URL ? url.href : url).toBe(ALERT_URL);
      expect(init?.redirect).toBe('manual');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-sts-token');
      expect(new Headers(init?.headers).has('X-Internal-Secret')).toBe(false);
    }
    expect(f.store).not.toHaveBeenCalled();
    expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([]);
  });

  it('sends nothing and reads no store when the mint is unavailable', async () => {
    const f = fixture();
    vi.spyOn(f.env.STS!, 'mintTokens').mockResolvedValue({
      status: 'unavailable',
      retryAfterSeconds: 5,
    });
    const fetchMock = stubFetch();

    await notify(f);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(f.store).not.toHaveBeenCalled();
    expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([
      {
        event: 'organization_compute_balance_alert_failed',
        organizationId: 'org-1',
        reason: 'credential_unavailable',
        credentialReason: 'token_unavailable',
      },
    ]);
  });

  it('mints nothing and sends nothing when the base URL is outside the web origins', async () => {
    const f = fixture({ baseUrl: 'https://not-the-web.example' });
    const fetchMock = stubFetch();
    const mint = vi.spyOn(f.env.STS!, 'mintTokens');

    await notify(f);

    expect(mint).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(f.store).not.toHaveBeenCalled();
    expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([
      {
        event: 'organization_compute_balance_alert_failed',
        organizationId: 'org-1',
        reason: 'credential_unavailable',
        credentialReason: 'origin_mismatch',
      },
    ]);
  });
});

describe('balance alert outside production', () => {
  it('sends the local Secrets Store value in development', async () => {
    const f = fixture({ WORKER_ENV: 'development' });
    const fetchMock = stubFetch();

    await notify(f);

    expect(fetchMock).toHaveBeenCalledOnce();
    const [, init] = fetchMock.mock.calls[0];
    expect(new Headers(init?.headers).get('X-Internal-Secret')).toBe(LEGACY);
    expect(f.store).toHaveBeenCalledOnce();
    expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([]);
  });

  it.each([undefined, 'staging', 'secrets-store'])(
    'sends nothing and reads no store when WORKER_ENV is %s',
    async workerEnv => {
      const f = fixture({ WORKER_ENV: workerEnv });
      const fetchMock = stubFetch();

      await notify(f);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(f.store).not.toHaveBeenCalled();
      expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([
        {
          event: 'organization_compute_balance_alert_failed',
          organizationId: 'org-1',
          reason: 'invalid_environment',
          errorName: 'Error',
        },
      ]);
    }
  );

  it.each([undefined, '', 'staging', 'sts', 'Production'])(
    'refuses WORKER_ENV %j before selecting the loopback STS sender',
    async workerEnv => {
      const f = fixture({ WORKER_ENV: workerEnv });
      // The local stack pin that would otherwise select the STS sender outside production.
      f.env.STS_ISSUER = LOCAL_STS_ISSUER;
      const mint = vi.spyOn(f.env.STS!, 'mintTokens');
      const fetchMock = stubFetch();
      // A valid proof lets an unguarded loopback sender reach the mint; the guard must refuse
      // before the broker proof or any sender credential resolution runs.
      const brokerProof = vi.fn(() => ({
        key: 'synthetic-sts-worker-test-broker-key',
        caller: 'container-usage-meter',
        environment: 'production' as const,
      }));
      vi.doMock('./secrets', async importOriginal => ({
        ...(await importOriginal<typeof ContainerUsageMeterSecrets>()),
        containerUsageMeterBrokerProof: brokerProof,
      }));

      await notify(f);

      expect(brokerProof).not.toHaveBeenCalled();
      expect(mint).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(f.store).not.toHaveBeenCalled();
      expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([
        {
          event: 'organization_compute_balance_alert_failed',
          organizationId: 'org-1',
          reason: 'invalid_environment',
          errorName: 'Error',
        },
      ]);
    }
  );
});

describe('balance alert failure logging', () => {
  it('logs credential store errors as credential_error without raw error messages', async () => {
    const f = fixture({ WORKER_ENV: 'development' });
    f.store.mockRejectedValue(new Error('secret store unreachable detail'));
    const fetchMock = stubFetch();

    await notify(f);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([
      {
        event: 'organization_compute_balance_alert_failed',
        organizationId: 'org-1',
        reason: 'credential_error',
        errorName: 'Error',
      },
    ]);
    expect(JSON.stringify(error.mock.calls)).not.toContain('secret store unreachable detail');
  });

  it('logs invalid base URLs as invalid_url without the URL value', async () => {
    const f = fixture({ baseUrl: 'not a valid url' });
    const fetchMock = stubFetch();

    await notify(f);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([
      {
        event: 'organization_compute_balance_alert_failed',
        organizationId: 'org-1',
        reason: 'invalid_url',
        errorName: 'TypeError',
      },
    ]);
    expect(JSON.stringify(error.mock.calls)).not.toContain('not a valid url');
  });

  it.each([
    [new DOMException('timeout detail', 'TimeoutError'), 'timeout', 'TimeoutError'],
    [new DOMException('abort detail', 'AbortError'), 'aborted', 'AbortError'],
    [new TypeError('network detail'), 'network', 'TypeError'],
    [new RangeError('unknown detail'), 'unknown', 'RangeError'],
  ] as const)(
    'classifies fetch failures and keeps raw messages out of the log',
    async (thrown, reason, errorName) => {
      const f = fixture();
      stubFetch().mockRejectedValue(thrown);

      await notify(f);

      expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([
        {
          event: 'organization_compute_balance_alert_failed',
          organizationId: 'org-1',
          reason,
          errorName,
        },
      ]);
      expect(JSON.stringify(error.mock.calls)).not.toContain('detail');
    }
  );

  it.each([
    ['a non-Error throw', 'not an error', 'NonErrorThrow'],
    [
      'a malformed error name',
      Object.assign(new Error('malformed name detail'), { name: 'bad name!' }),
      'Error',
    ],
    [
      'an overlong error name',
      Object.assign(new Error('overlong name detail'), { name: 'A'.repeat(65) }),
      'Error',
    ],
  ])('logs %s with a bounded errorName', async (_label, thrown, errorName) => {
    const f = fixture();
    stubFetch().mockRejectedValue(thrown);

    await notify(f);

    expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([
      {
        event: 'organization_compute_balance_alert_failed',
        organizationId: 'org-1',
        reason: 'unknown',
        errorName,
      },
    ]);
    expect(JSON.stringify(error.mock.calls)).not.toContain('detail');
  });

  it('distinguishes redirects from non-2xx HTTP errors', async () => {
    const f = fixture();
    const fetchMock = stubFetch()
      .mockResolvedValueOnce(new Response(null, { status: 302 }))
      .mockResolvedValueOnce({
        status: 0,
        ok: false,
        type: 'opaqueredirect',
        body: null,
      } as unknown as Response)
      .mockResolvedValueOnce(Response.json({ secret: 'response detail' }, { status: 503 }));

    await notify(f);
    await notify(f);
    await notify(f);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([
      {
        event: 'organization_compute_balance_alert_failed',
        organizationId: 'org-1',
        reason: 'redirect',
        status: 302,
      },
      {
        event: 'organization_compute_balance_alert_failed',
        organizationId: 'org-1',
        reason: 'redirect',
        status: 0,
      },
      {
        event: 'organization_compute_balance_alert_failed',
        organizationId: 'org-1',
        reason: 'http_error',
        status: 503,
      },
    ]);
    expect(JSON.stringify(error.mock.calls)).not.toContain('response detail');
  });

  it('preserves the HTTP status when body cancellation fails', async () => {
    const f = fixture();
    const response = new Response('cancel body', { status: 502 });
    vi.spyOn(response.body!, 'cancel').mockRejectedValue(
      new DOMException('cancel detail', 'AbortError')
    );
    stubFetch().mockResolvedValue(response);

    await notify(f);

    expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([
      {
        event: 'organization_compute_balance_alert_failed',
        organizationId: 'org-1',
        reason: 'http_error',
        status: 502,
        errorName: 'AbortError',
      },
    ]);
    expect(JSON.stringify(error.mock.calls)).not.toContain('cancel detail');
  });

  it('does not report a delivered alert as a network failure when body cancellation fails', async () => {
    const f = fixture();
    const response = new Response('cancel body', { status: 200 });
    vi.spyOn(response.body!, 'cancel').mockRejectedValue(
      new DOMException('cancel detail', 'AbortError')
    );
    stubFetch().mockResolvedValue(response);

    await notify(f);

    expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([
      {
        event: 'organization_compute_balance_alert_failed',
        organizationId: 'org-1',
        reason: 'unknown',
        status: 200,
        errorName: 'AbortError',
      },
    ]);
    expect(JSON.stringify(error.mock.calls)).not.toContain('cancel detail');
  });
});
