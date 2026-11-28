import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { BundleBinding, SecretsExecutionContext } from '@kilocode/secrets-client';
import type { WebInternalAuthEnv } from '@kilocode/worker-utils/web-internal-credential';
import type { notifyOrganizationBalanceAlert } from './balance-alert';
import { STS_SOURCE_READ_EVENT } from './secrets';
import { SECRETS_COMPARE_EVENT } from './secrets-compare';

type AlertEnv = Parameters<typeof notifyOrganizationBalanceAlert>[0];
type MintTokens = NonNullable<WebInternalAuthEnv['STS']>['mintTokens'];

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
  /** Lets the held bundle answer. */
  release: () => void;
  settle: () => Promise<unknown[]>;
};

/**
 * The bundle answers only when the test releases it, so a test can observe the alert finishing
 * while the comparison is still waiting.
 */
function fixture(vars: {
  SECRETS_SOURCE?: string;
  SECRETS_COMPARE_ENABLED?: string;
  WEB_INTERNAL_AUTH?: string;
}): Fixture {
  const store = vi.fn(async () => LEGACY);
  const held = Promise.withResolvers<void>();
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => {
    await held.promise;
    return okBundle(LEGACY);
  });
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
      SECRETS_SOURCE: 'secrets-store',
      STS: { getBundle, mintTokens },
      ...vars,
    },
    ctx: { waitUntil: promise => void pending.push(promise) },
    store,
    getBundle,
    release: () => held.resolve(),
    settle: () => Promise.all(pending),
  };
}

function logged(spy: MockInstance<typeof console.log>, event: string) {
  return spy.mock.calls
    .map(([line]) => (typeof line === 'string' ? JSON.parse(line) : null))
    .filter(line => line?.event === event);
}

/** The fields of each comparison line: the event name is logged first, its fields second. */
function compareLines(spy: MockInstance<typeof console.log>) {
  return spy.mock.calls
    .filter(([event]) => event === SECRETS_COMPARE_EVENT)
    .map(([, line]) => line);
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
  // A fresh module per test gives each test a fresh isolate latch (`secretsComparison`), which a
  // static import would share across tests.
  const alert = await import('./balance-alert');
  await alert.notifyOrganizationBalanceAlert(f.env, organizationId, f.ctx);
}

describe('balance alert source comparison', () => {
  it('compares the accepted legacy value in the background without delaying the alert', async () => {
    const f = fixture({ SECRETS_COMPARE_ENABLED: 'true' });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      expect(url instanceof URL ? url.href : url).toBe(ALERT_URL);
      expect(new Headers(init?.headers).get('X-Internal-Secret')).toBe(LEGACY);
      return Response.json({ ok: true });
    });

    // The alert returns while the bundle is still held: the comparison is not awaited.
    await notify(f);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(compareLines(log)).toEqual([]);

    f.release();
    await f.settle();

    expect(compareLines(log)).toEqual([
      {
        secret: 'INTERNAL_API_SECRET',
        source: 'secrets-store',
        result: 'match',
      },
    ]);
    // One legacy read served the request and the comparison; the bundle was read once.
    expect(f.store).toHaveBeenCalledOnce();
    expect(f.getBundle).toHaveBeenCalledOnce();
    expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(LEGACY);

    // A second accepted alert from the same module (isolate) starts no second comparison.
    const alert = await import('./balance-alert');
    await alert.notifyOrganizationBalanceAlert(f.env, 'org-2', f.ctx);
    await f.settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(f.getBundle).toHaveBeenCalledOnce();
    expect(compareLines(log)).toHaveLength(1);
  });

  it('starts no comparison when Web rejects the alert', async () => {
    const f = fixture({ SECRETS_COMPARE_ENABLED: 'true' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 401 }));

    await notify(f);
    await f.settle();

    expect(f.getBundle).not.toHaveBeenCalled();
    expect(compareLines(log)).toEqual([]);
    expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([
      { event: 'organization_compute_balance_alert_failed', organizationId: 'org-1' },
    ]);
  });

  it('reads no bundle when the flag is off', async () => {
    const f = fixture({});
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }));

    await notify(f);
    await f.settle();

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(f.store).toHaveBeenCalledOnce();
    expect(f.getBundle).not.toHaveBeenCalled();
    expect(compareLines(log)).toEqual([]);
  });

  it('compares nothing when the alert sends an STS token instead of the secret', async () => {
    const f = fixture({ SECRETS_COMPARE_ENABLED: 'true', WEB_INTERNAL_AUTH: 'sts' });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }));

    await notify(f);
    await f.settle();

    // Checked here, not inside the mock: the alert's catch would swallow a failed assertion there.
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url instanceof URL ? url.href : url).toBe(ALERT_URL);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-sts-token');
    expect(new Headers(init?.headers).has('X-Internal-Secret')).toBe(false);
    expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([]);
    expect(f.store).not.toHaveBeenCalled();
    expect(f.getBundle).not.toHaveBeenCalled();
    expect(compareLines(log)).toEqual([]);
  });
});

describe('balance alert under the production sts source', () => {
  it('sends the bundle value as the legacy header, marks the source once and compares nothing', async () => {
    // The production vars: `sts` source, comparison off, WEB_INTERNAL_AUTH unset.
    const f = fixture({ SECRETS_SOURCE: 'sts', SECRETS_COMPARE_ENABLED: 'false' });
    f.release();
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({ ok: true }));

    await notify(f);
    // A second alert from the same module (isolate) reuses the bundle and logs no second marker.
    const alert = await import('./balance-alert');
    await alert.notifyOrganizationBalanceAlert(f.env, 'org-2', f.ctx);
    await f.settle();

    // Checked here, not inside the mock: the alert's catch would swallow a failed assertion there.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url instanceof URL ? url.href : url).toBe(ALERT_URL);
      expect(new Headers(init?.headers).get('X-Internal-Secret')).toBe(LEGACY);
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
    }
    expect(f.store).not.toHaveBeenCalled();
    expect(f.getBundle).toHaveBeenCalledOnce();
    expect(log.mock.calls.filter(([event]) => event === STS_SOURCE_READ_EVENT)).toEqual([
      [STS_SOURCE_READ_EVENT, { source: 'sts' }],
    ]);
    expect(compareLines(log)).toEqual([]);
    expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(LEGACY);
  });

  it('sends nothing and never reads the legacy binding when the bundle refuses the secret', async () => {
    const f = fixture({ SECRETS_SOURCE: 'sts', SECRETS_COMPARE_ENABLED: 'false' });
    f.getBundle.mockResolvedValue({
      ...okBundle(LEGACY),
      secrets: {},
      missing: ['INTERNAL_API_SECRET'],
    });
    // Stubbed so a regression that sends anyway never reaches the real URL.
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({ ok: true }));

    await notify(f);
    await f.settle();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(f.store).not.toHaveBeenCalled();
    expect(log.mock.calls.filter(([event]) => event === STS_SOURCE_READ_EVENT)).toEqual([]);
    expect(logged(error, 'organization_compute_balance_alert_failed')).toEqual([
      { event: 'organization_compute_balance_alert_failed', organizationId: 'org-1' },
    ]);
  });
});
