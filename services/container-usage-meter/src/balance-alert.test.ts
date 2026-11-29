import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { BundleBinding, SecretsExecutionContext } from '@kilocode/secrets-client';
import type { WebInternalAuthEnv } from '@kilocode/worker-utils/web-internal-credential';
import type { notifyOrganizationBalanceAlert } from './balance-alert';
import { STS_SOURCE_READ_EVENT } from './secrets';

type AlertEnv = Parameters<typeof notifyOrganizationBalanceAlert>[0];
type MintTokens = NonNullable<WebInternalAuthEnv['STS']>['mintTokens'];

const BUNDLE = 'bundle-internal-value';
const LEGACY = 'legacy-internal-value';
// The generated Env pins the production base URL; every test stubs `fetch`, so nothing is sent.
const ALERT_URL = 'https://api.kilo.ai/api/internal/organizations/compute-balance-alert';

function okBundle(value: string) {
  return {
    status: 'ok' as const,
    workload: 'container-usage-meter',
    environment: 'production' as const,
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: '2026-11-28T00:00:00.000Z',
    secrets: { INTERNAL_API_SECRET: { value, version: 1 } },
    missing: [],
  };
}

type Fixture = {
  env: AlertEnv;
  ctx: SecretsExecutionContext;
  store: MockInstance<() => Promise<string>>;
  getBundle: MockInstance<BundleBinding['getBundle']>;
  settle: () => Promise<unknown[]>;
};

/** The production vars by default: `WORKER_ENV` `production` and `WEB_INTERNAL_AUTH` unset. */
function fixture(vars: { WORKER_ENV?: string; WEB_INTERNAL_AUTH?: string } = {}): Fixture {
  const store = vi.fn(async () => LEGACY);
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => okBundle(BUNDLE));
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
  const pending: Promise<unknown>[] = [];
  return {
    env: {
      KILOCODE_BACKEND_BASE_URL: 'https://api.kilo.ai',
      INTERNAL_API_SECRET_PROD: { get: store },
      WORKER_ENV: 'production',
      STS: { getBundle, mintTokens },
      ...vars,
    },
    ctx: { waitUntil: promise => void pending.push(promise) },
    store,
    getBundle,
    settle: () => Promise.all(pending),
  };
}

function logged(spy: MockInstance<typeof console.log>, event: string) {
  return spy.mock.calls
    .map(([line]) => (typeof line === 'string' ? JSON.parse(line) : null))
    .filter(line => line?.event === event);
}

function markerLines(spy: MockInstance<typeof console.log>) {
  return spy.mock.calls.filter(([event]) => event === STS_SOURCE_READ_EVENT);
}

let log: MockInstance<typeof console.log>;
let error: MockInstance<typeof console.error>;

beforeEach(() => {
  vi.resetModules();
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  error = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function notify(f: Fixture, organizationId = 'org-1') {
  // A fresh module per test gives each test a fresh isolate (the STS client and the once-per-isolate
  // source marker), which a static import would share across tests.
  const alert = await import('./balance-alert');
  await alert.notifyOrganizationBalanceAlert(f.env, organizationId, f.ctx);
}

function stubFetch() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
}

describe('balance alert in production', () => {
  it('sends the bundle value as the legacy header and marks the source once', async () => {
    const f = fixture();
    const fetchMock = stubFetch();

    await notify(f);
    // A second alert from the same module (isolate) reuses the bundle and logs no second marker.
    await notify(f, 'org-2');
    await f.settle();

    // Checked here, not inside the mock: the alert's catch would swallow a failed assertion there.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url instanceof URL ? url.href : url).toBe(ALERT_URL);
      expect(new Headers(init?.headers).get('X-Internal-Secret')).toBe(BUNDLE);
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
    }
    expect(f.store).not.toHaveBeenCalled();
    expect(f.getBundle).toHaveBeenCalledOnce();
    expect(markerLines(log)).toEqual([[STS_SOURCE_READ_EVENT, { source: 'sts' }]]);
    expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(BUNDLE);
  });

  it('sends nothing and never reads the legacy binding when the bundle refuses the secret', async () => {
    const f = fixture();
    f.getBundle.mockResolvedValue({
      ...okBundle(BUNDLE),
      secrets: {},
      missing: ['INTERNAL_API_SECRET'],
    });
    // Stubbed so a regression that sends anyway never reaches the real URL.
    const fetchMock = stubFetch();

    await notify(f);
    await f.settle();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(f.store).not.toHaveBeenCalled();
    expect(markerLines(log)).toEqual([]);
    expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([
      { event: 'organization_compute_balance_alert_failed', organizationId: 'org-1' },
    ]);
  });

  it('sends an STS token instead of the secret and reads neither source', async () => {
    const f = fixture({ WEB_INTERNAL_AUTH: 'sts' });
    const fetchMock = stubFetch();

    await notify(f);
    await f.settle();

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url instanceof URL ? url.href : url).toBe(ALERT_URL);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-sts-token');
    expect(new Headers(init?.headers).has('X-Internal-Secret')).toBe(false);
    expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([]);
    expect(f.store).not.toHaveBeenCalled();
    expect(f.getBundle).not.toHaveBeenCalled();
    expect(markerLines(log)).toEqual([]);
  });
});

describe('balance alert outside production', () => {
  it('sends the local Secrets Store value in development and never reads a bundle', async () => {
    const f = fixture({ WORKER_ENV: 'development' });
    const fetchMock = stubFetch();

    await notify(f);
    await f.settle();

    expect(fetchMock).toHaveBeenCalledOnce();
    const [, init] = fetchMock.mock.calls[0];
    expect(new Headers(init?.headers).get('X-Internal-Secret')).toBe(LEGACY);
    expect(f.store).toHaveBeenCalledOnce();
    expect(f.getBundle).not.toHaveBeenCalled();
    expect(markerLines(log)).toEqual([]);
    expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([]);
  });

  it.each([undefined, 'staging', 'secrets-store'])(
    'sends nothing and reads neither source when WORKER_ENV is %s',
    async workerEnv => {
      const f = fixture({ WORKER_ENV: workerEnv });
      const fetchMock = stubFetch();

      await notify(f);
      await f.settle();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(f.store).not.toHaveBeenCalled();
      expect(f.getBundle).not.toHaveBeenCalled();
      expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([
        { event: 'organization_compute_balance_alert_failed', organizationId: 'org-1' },
      ]);
    }
  );
});
