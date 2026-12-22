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
      { event: 'organization_compute_balance_alert_failed', organizationId: 'org-1' },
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
      { event: 'organization_compute_balance_alert_failed', organizationId: 'org-1' },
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
        { event: 'organization_compute_balance_alert_failed', organizationId: 'org-1' },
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
        { event: 'organization_compute_balance_alert_failed', organizationId: 'org-1' },
      ]);
    }
  );
});
