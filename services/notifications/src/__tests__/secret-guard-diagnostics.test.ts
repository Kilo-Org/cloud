import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BundleResult } from '@kilocode/sts-contracts';
import { clearSecretCacheForTest, signKiloToken } from '@kilocode/worker-utils';
import { NOTIFICATIONS_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';

import type { NotificationsService } from '../index';
import { okBundle, stsBinding } from './sts-bundle';

// Synthetic fixture values only; none is a real signing secret. The Secrets Store copies differ
// from the bundle values, so a production read that reached the store, or fell back to it, fails.
const NEXTAUTH = 'guard-nextauth-fixture-0123456789abcdef';
const INTERNAL = 'guard-internal-fixture-0123456789abcdef';
const STORE_NEXTAUTH = 'guard-nextauth-store-fixture-0123456789abcdef';
const STORE_INTERNAL = 'guard-internal-store-fixture-0123456789abcdef';
const WRONG_INTERNAL = 'x'.repeat(INTERNAL.length);
const FIXTURE_VALUES = [NEXTAUTH, INTERNAL, STORE_NEXTAUTH, STORE_INTERNAL, WRONG_INTERNAL];

const EVENT = {
  stsRead: 'notifications_secret_source_read',
  credentialRefused: 'notifications_credential_refused',
  secretUnavailable: 'notifications_secret_unavailable',
} as const;

// The route's dispatch work is faked: these specs prove what the guards answer and log, not what a
// dispatch does with its recipients. No provider, database or recipient DO is reached through it.
vi.mock('../lib/internal-dispatch-push', () => ({ dispatchInternalPushCore: vi.fn() }));

const DISPATCH_PATH = '/internal/v1/dispatch';
const REFRESH_PATH = '/internal/v1/glanceable-refresh';
const DISPATCH_USER = 'user-guard-dispatch';
const DISPATCH_BODY = {
  kind: 'low_balance',
  recipientUserIds: [DISPATCH_USER],
  organizationId: 'org-guard',
  organizationName: 'Guard Fixture Org',
  minimumBalanceUsd: 10,
};
const DISPATCH_RESULT = {
  perRecipient: [{ userId: DISPATCH_USER, outcome: 'delivered' as const }],
};
const UNAUTHORIZED = { status: 401, body: { error: 'Unauthorized' } };
const DENIED: BundleResult = { status: 'denied', reason: 'unknown_workload' };
const SERVED = { NEXTAUTH_SECRET: NEXTAUTH, INTERNAL_API_SECRET: INTERNAL };

function storeSecret(value: string) {
  const get = vi.fn(async () => value);
  return { secret: { get } as SecretsStoreSecret, get };
}

/** The Worker's test bindings in `workerEnv`, with both sources populated. */
function fixture(workerEnv: string, bundle: BundleResult = okBundle(SERVED)) {
  const sts = stsBinding(bundle);
  const nextAuth = storeSecret(STORE_NEXTAUTH);
  const internal = storeSecret(STORE_INTERNAL);
  const serviceEnv = {
    ...env,
    WORKER_ENV: workerEnv,
    STS: sts.binding,
    NEXTAUTH_SECRET: nextAuth.secret,
    INTERNAL_API_SECRET: internal.secret,
  };
  const storeReads = () => nextAuth.get.mock.calls.length + internal.get.mock.calls.length;
  return { serviceEnv, getBundle: sts.getBundle, nextAuth, internal, storeReads };
}

function lifetime() {
  return { waitUntil: vi.fn() };
}

function captureLogs() {
  const spies = (['log', 'warn', 'error'] as const).map(method =>
    vi.spyOn(console, method).mockImplementation(() => undefined)
  );
  const calls = () => spies.flatMap(spy => spy.mock.calls);
  return {
    lines: (event: string) =>
      calls()
        .filter(([name]) => name === event)
        .map(([, fields]) => fields),
    // An error prints its name and message, so a value inside one would show here too.
    raw: () =>
      JSON.stringify(calls(), (_key, value: unknown) =>
        value instanceof Error ? `${value.name}: ${value.message}` : value
      ),
  };
}

/** A bearer for `workerEnv`, so only the signer decides whether it verifies. */
async function bearer(userId: string, secret: string, workerEnv: string) {
  const { token } = await signKiloToken({
    userId,
    // The shared test setup's user row holds a null pepper.
    pepper: null,
    secret,
    expiresInSeconds: 3600,
    env: workerEnv,
    audience: NOTIFICATIONS_AUDIENCE,
  });
  return token;
}

function badgesRequest(token: string | null) {
  return new Request('https://example.com/v1/badges', {
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
  });
}

type InternalRequestOptions = { secret?: string | null; body?: unknown; rawBody?: string };

function internalRequest(path: string, options: InternalRequestOptions = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  // `null` omits the header; leaving it out sends the bundle's internal secret.
  if (options.secret !== null) headers['X-Internal-Secret'] = options.secret ?? INTERNAL;
  return new Request(`https://example.com${path}`, {
    method: 'POST',
    headers,
    body: options.rawBody ?? JSON.stringify(options.body ?? DISPATCH_BODY),
  });
}

async function send(service: typeof NotificationsService, serviceEnv: object, request: Request) {
  const ctx = createExecutionContext();
  const response = await new service(ctx, serviceEnv as never).fetch(request);
  const result = { status: response.status, body: await response.json().catch(() => null) };
  await waitOnExecutionContext(ctx);
  return result;
}

const nextAuthLabels = (source: string) =>
  ({ route: 'badges', secret: 'NEXTAUTH_SECRET', source }) as const;
const internalLabels = (route: string, source: string) =>
  ({ route, secret: 'INTERNAL_API_SECRET', source }) as const;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the production read marker', () => {
  // The marker latches per module graph. A static import is evaluated once at file load and
  // cannot yield a fresh graph, so each spec loads its own dynamically.
  async function freshSecrets() {
    vi.resetModules();
    return import('../secrets');
  }

  it('logs once for the first non-empty production value, never in development', async () => {
    const { readNotificationsSecret } = await freshSecrets();
    const logs = captureLogs();

    const development = fixture('development').serviceEnv;
    const stored = await readNotificationsSecret(development, 'NEXTAUTH_SECRET', lifetime());
    expect(stored).toBe(STORE_NEXTAUTH);
    expect(logs.lines(EVENT.stsRead)).toEqual([]);

    const production = fixture('production').serviceEnv;
    const served = await readNotificationsSecret(production, 'NEXTAUTH_SECRET', lifetime());
    expect(served).toBe(NEXTAUTH);
    await readNotificationsSecret(production, 'INTERNAL_API_SECRET', lifetime());
    expect(logs.lines(EVENT.stsRead)).toEqual([{ source: 'sts' }]);
    for (const value of FIXTURE_VALUES) expect(logs.raw()).not.toContain(value);
  });

  it('stays silent for an empty or failed production read, with no store fallback', async () => {
    const { readNotificationsSecret } = await freshSecrets();
    const { serviceEnv, storeReads } = fixture(
      'production',
      okBundle({ NEXTAUTH_SECRET: '' }, ['INTERNAL_API_SECRET'])
    );
    const logs = captureLogs();

    const empty = await readNotificationsSecret(serviceEnv, 'NEXTAUTH_SECRET', lifetime());
    expect(empty).toBe('');
    const failed = readNotificationsSecret(serviceEnv, 'INTERNAL_API_SECRET', lifetime());
    await expect(failed).rejects.toThrow();

    expect(storeReads()).toBe(0);
    expect(logs.lines(EVENT.stsRead)).toEqual([]);
  });
});

describe('route guard diagnostics', () => {
  // The verifier caches the Secrets Store signer per isolate; start and leave each test clean.
  beforeEach(() => {
    vi.clearAllMocks();
    clearSecretCacheForTest();
  });
  afterEach(() => clearSecretCacheForTest());

  // The marker latches per module graph, and one graph per spec is what lets each spec show
  // whether its own reads logged it. A static import cannot yield that fresh graph.
  async function freshWorker() {
    vi.resetModules();
    const { NotificationsService: Service } = await import('../index');
    const { dispatchInternalPushCore } = await import('../lib/internal-dispatch-push');
    return { Service, dispatchCore: vi.mocked(dispatchInternalPushCore) };
  }

  it('labels badge refusals and serves production badges only from the bundle', async () => {
    const { Service } = await freshWorker();
    const { serviceEnv, nextAuth } = fixture('production');
    const logs = captureLogs();
    const storeToken = await bearer('user-guard-badges', STORE_NEXTAUTH, 'production');
    const stsToken = await bearer('user-guard-badges', NEXTAUTH, 'production');

    expect(await send(Service, serviceEnv, badgesRequest(null))).toEqual(UNAUTHORIZED);
    // No fallback: a bearer signed with the Secrets Store value is refused in production.
    expect(await send(Service, serviceEnv, badgesRequest(storeToken))).toEqual(UNAUTHORIZED);
    expect(logs.lines(EVENT.credentialRefused)).toEqual([
      { ...nextAuthLabels('sts'), reason: 'missing' },
      { ...nextAuthLabels('sts'), reason: 'invalid' },
    ]);

    expect(await send(Service, serviceEnv, badgesRequest(stsToken))).toEqual({
      status: 200,
      body: { buckets: [] },
    });
    expect(nextAuth.get).not.toHaveBeenCalled();
    expect(logs.lines(EVENT.stsRead)).toEqual([{ source: 'sts' }]);
    for (const value of [...FIXTURE_VALUES, storeToken, stsToken]) {
      expect(logs.raw()).not.toContain(value);
    }
  });

  it.each([
    ['missing', okBundle({ INTERNAL_API_SECRET: INTERNAL }, ['NEXTAUTH_SECRET'])],
    ['not_granted', okBundle({ INTERNAL_API_SECRET: INTERNAL })],
    ['denied', DENIED],
    ['empty', okBundle({ NEXTAUTH_SECRET: '' })],
  ])('answers 401 in production with a fixed %s reason, no store read', async (reason, bundle) => {
    const { Service } = await freshWorker();
    const { serviceEnv, storeReads } = fixture('production', bundle);
    const logs = captureLogs();
    const token = await bearer('user-guard-refused', NEXTAUTH, 'production');

    expect(await send(Service, serviceEnv, badgesRequest(token))).toEqual(UNAUTHORIZED);

    expect(logs.lines(EVENT.secretUnavailable)).toEqual([{ ...nextAuthLabels('sts'), reason }]);
    expect(storeReads()).toBe(0);
    expect(logs.lines(EVENT.stsRead)).toEqual([]);
  });

  it('labels production dispatch refusals against the bundle value only', async () => {
    const { Service, dispatchCore } = await freshWorker();
    dispatchCore.mockResolvedValue(DISPATCH_RESULT);
    const { serviceEnv, internal } = fixture('production');
    const logs = captureLogs();
    const labels = internalLabels('dispatch', 'sts');
    const dispatch = (options?: InternalRequestOptions) =>
      send(Service, serviceEnv, internalRequest(DISPATCH_PATH, options));

    expect(await dispatch({ secret: null })).toEqual(UNAUTHORIZED);
    expect(await dispatch({ secret: WRONG_INTERNAL })).toEqual(UNAUTHORIZED);
    expect(await dispatch({ secret: STORE_INTERNAL })).toEqual(UNAUTHORIZED);
    expect(logs.lines(EVENT.credentialRefused)).toEqual([
      { ...labels, reason: 'missing' },
      { ...labels, reason: 'invalid' },
      { ...labels, reason: 'invalid' },
    ]);

    // A failed body check reaches no dispatch work.
    expect(await dispatch({ rawBody: '{not-valid-json' })).toEqual({
      status: 400,
      body: { error: 'Invalid body' },
    });
    expect(await dispatch({ body: { kind: 'low_balance' } })).toEqual({
      status: 400,
      body: { error: 'Invalid body' },
    });
    expect(dispatchCore).not.toHaveBeenCalled();

    expect(await dispatch()).toEqual({ status: 200, body: DISPATCH_RESULT });
    expect(dispatchCore).toHaveBeenCalledOnce();
    expect(internal.get).not.toHaveBeenCalled();
    expect(logs.lines(EVENT.secretUnavailable)).toEqual([]);
    for (const value of FIXTURE_VALUES) expect(logs.raw()).not.toContain(value);
  });

  it.each([
    ['missing', okBundle({ NEXTAUTH_SECRET: NEXTAUTH }, ['INTERNAL_API_SECRET'])],
    ['not_granted', okBundle({ NEXTAUTH_SECRET: NEXTAUTH })],
    ['denied', DENIED],
  ])('fails production dispatch as before with a fixed %s reason', async (reason, bundle) => {
    const { Service, dispatchCore } = await freshWorker();
    const { serviceEnv, storeReads } = fixture('production', bundle);
    const logs = captureLogs();

    const result = await send(Service, serviceEnv, internalRequest(DISPATCH_PATH));

    expect(result.status).toBe(500);
    expect(logs.lines(EVENT.secretUnavailable)).toEqual([
      { ...internalLabels('dispatch', 'sts'), reason },
    ]);
    expect(storeReads()).toBe(0);
    expect(dispatchCore).not.toHaveBeenCalled();
    expect(logs.lines(EVENT.stsRead)).toEqual([]);
    for (const value of FIXTURE_VALUES) expect(logs.raw()).not.toContain(value);
  });

  it('labels the production glanceable refresh guard', async () => {
    const { Service } = await freshWorker();
    const refreshes: unknown[] = [];
    const serviceEnv = {
      ...fixture('production').serviceEnv,
      NOTIFICATION_CHANNEL_DO: {
        idFromName: (userId: string) => userId,
        get: () => ({
          refreshGlanceableSnapshot: async (scope: unknown) => {
            refreshes.push(scope);
          },
        }),
      },
    };
    const logs = captureLogs();
    const labels = internalLabels('glanceable_refresh', 'sts');
    const body = { userId: 'user-guard-refresh', organizationId: null };
    const refresh = (secret?: string | null) =>
      send(Service, serviceEnv, internalRequest(REFRESH_PATH, { secret, body }));

    expect(await refresh(null)).toEqual(UNAUTHORIZED);
    expect(await refresh(STORE_INTERNAL)).toEqual(UNAUTHORIZED);
    expect(logs.lines(EVENT.credentialRefused)).toEqual([
      { ...labels, reason: 'missing' },
      { ...labels, reason: 'invalid' },
    ]);
    expect(refreshes).toEqual([]);

    expect(await refresh()).toEqual({ status: 200, body: { ok: true } });
    expect(refreshes).toEqual([body]);
    for (const value of FIXTURE_VALUES) expect(logs.raw()).not.toContain(value);
  });

  it('labels development refusals against the Secrets Store value, never the bundle', async () => {
    const { Service, dispatchCore } = await freshWorker();
    dispatchCore.mockResolvedValue(DISPATCH_RESULT);
    const { serviceEnv, getBundle } = fixture('development');
    const logs = captureLogs();
    const labels = internalLabels('dispatch', 'secrets-store');
    const dispatch = (secret: string | null) =>
      send(Service, serviceEnv, internalRequest(DISPATCH_PATH, { secret }));
    const token = await bearer(DISPATCH_USER, STORE_NEXTAUTH, 'development');
    const bundleToken = await bearer(DISPATCH_USER, NEXTAUTH, 'development');

    expect(await dispatch(null)).toEqual(UNAUTHORIZED);
    expect(await dispatch(INTERNAL)).toEqual(UNAUTHORIZED);
    expect(await dispatch(STORE_INTERNAL)).toEqual({ status: 200, body: DISPATCH_RESULT });
    expect(await send(Service, serviceEnv, badgesRequest(bundleToken))).toEqual(UNAUTHORIZED);
    expect(await send(Service, serviceEnv, badgesRequest(token))).toEqual({
      status: 200,
      body: { buckets: [] },
    });
    expect(logs.lines(EVENT.credentialRefused)).toEqual([
      { ...labels, reason: 'missing' },
      { ...labels, reason: 'invalid' },
      { ...nextAuthLabels('secrets-store'), reason: 'invalid' },
    ]);
    expect(getBundle).not.toHaveBeenCalled();
    expect(logs.lines(EVENT.stsRead)).toEqual([]);
  });

  it('labels closed-staging refusals as a missing binding, before any bundle read', async () => {
    const { Service } = await freshWorker();
    const { serviceEnv, getBundle } = fixture('staging');
    const closedEnv = { ...serviceEnv, INTERNAL_API_SECRET: undefined, NEXTAUTH_SECRET: undefined };
    const logs = captureLogs();
    const token = await bearer('user-guard-staging', NEXTAUTH, 'staging');

    expect(await send(Service, closedEnv, internalRequest(DISPATCH_PATH))).toEqual(UNAUTHORIZED);
    expect(await send(Service, closedEnv, badgesRequest(token))).toEqual(UNAUTHORIZED);
    expect(logs.lines(EVENT.secretUnavailable)).toEqual([
      { ...internalLabels('dispatch', 'secrets-store'), reason: 'binding_missing' },
      { ...nextAuthLabels('secrets-store'), reason: 'binding_missing' },
    ]);
    expect(getBundle).not.toHaveBeenCalled();
  });

  it('refuses an unsupported environment with fixed labels and reads neither source', async () => {
    const { Service, dispatchCore } = await freshWorker();
    const { serviceEnv, getBundle, storeReads } = fixture('preview');
    const logs = captureLogs();
    const token = await bearer('user-guard-preview', NEXTAUTH, 'preview');

    expect(await send(Service, serviceEnv, badgesRequest(token))).toEqual(UNAUTHORIZED);
    expect((await send(Service, serviceEnv, internalRequest(DISPATCH_PATH))).status).toBe(500);
    expect(logs.lines(EVENT.secretUnavailable)).toEqual([
      { ...nextAuthLabels('invalid'), reason: 'unsupported_environment' },
      { ...internalLabels('dispatch', 'invalid'), reason: 'unsupported_environment' },
    ]);
    expect(storeReads()).toBe(0);
    expect(getBundle).not.toHaveBeenCalled();
    expect(dispatchCore).not.toHaveBeenCalled();
  });
});
