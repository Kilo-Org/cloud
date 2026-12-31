import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as dbClient from '@kilocode/db/client';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import type { BundleResult } from '@kilocode/sts-contracts';
import { clearSecretCacheForTest, signKiloToken } from '@kilocode/worker-utils';
import {
  KILO_CHAT_AUDIENCE,
  NOTIFICATIONS_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';

import { authMiddleware, type AuthContext } from '../auth';
import { NotificationsService } from '../index';
import { checkPushReceipts, sendPushNotifications } from '../lib/expo-push';
import type * as ExpoPushModule from '../lib/expo-push';
import { glanceableDeliveryDeps } from '../lib/glanceable-delivery-deps';
import { queue } from '../queue-consumer';
import {
  readNotificationsSecret,
  secretsSource,
  secretsSourceLabel,
  type NotificationsSecretName,
  type NotificationsSecretsEnv,
} from '../secrets';
import { okBundle, stsBinding } from './sts-bundle';

vi.mock('../lib/expo-push', async importOriginal => ({
  ...(await importOriginal<typeof ExpoPushModule>()),
  sendPushNotifications: vi.fn(),
  checkPushReceipts: vi.fn(),
}));

// Synthetic fixture values only. Each source holds a different value, so a read that reached the
// other source, or fell back to it, cannot pass.
const STORE = {
  NEXTAUTH_SECRET: 'store-nextauth-fixture-0123456789abcdef',
  INTERNAL_API_SECRET: 'store-internal-fixture-0123456789abcdef',
  EXPO_ACCESS_TOKEN: 'store-expo-fixture',
} as const;
const BUNDLE = {
  NEXTAUTH_SECRET: 'bundle-nextauth-fixture-0123456789abcdef',
  INTERNAL_API_SECRET: 'bundle-internal-fixture-0123456789abcdef',
  NOTIFICATIONS_EXPO_ACCESS_TOKEN: 'bundle-expo-fixture',
} as const;
const USER_ID = 'user-sts-fixture';
const WEB_ORIGIN = 'https://web.fixture.test';

function storeSecret(value: string) {
  const get = vi.fn(async () => value);
  return { secret: { get } as SecretsStoreSecret, get };
}

const BROKER_KEY = 'synthetic-notifications-test-broker-key';

/** Both sources populated, so each test proves which one a read in `workerEnv` used. */
function bothSources(
  workerEnv: string | undefined,
  bundle: BundleResult = okBundle({ ...BUNDLE })
) {
  const sts = stsBinding(bundle);
  const nextAuth = storeSecret(STORE.NEXTAUTH_SECRET);
  const internal = storeSecret(STORE.INTERNAL_API_SECRET);
  const expo = storeSecret(STORE.EXPO_ACCESS_TOKEN);
  const env = {
    WORKER_ENV: workerEnv,
    STS: sts.binding,
    STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY,
    NEXTAUTH_SECRET: nextAuth.secret,
    INTERNAL_API_SECRET: internal.secret,
    EXPO_ACCESS_TOKEN: expo.secret,
  };
  const storeReads = () =>
    nextAuth.get.mock.calls.length + internal.get.mock.calls.length + expo.get.mock.calls.length;
  return { env, sts, nextAuth, internal, expo, storeReads };
}

function lifetime() {
  return { waitUntil: vi.fn() };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('secretsSource', () => {
  it.each([
    ['production', 'sts'],
    ['development', 'secrets-store'],
  ] as const)('fixes %s to %s', (workerEnv, source) => {
    expect(secretsSource({ WORKER_ENV: workerEnv })).toBe(source);
  });

  it.each([undefined, '', 'staging', 'preview', 'Production'])(
    'names no source for %j',
    workerEnv => {
      expect(secretsSource({ WORKER_ENV: workerEnv })).toBeUndefined();
    }
  );

  it('fails closed for an unknown SECRETS_SOURCE in development', () => {
    expect(secretsSource({ WORKER_ENV: 'development', SECRETS_SOURCE: 'legacy' })).toBeUndefined();
    expect(secretsSourceLabel({ WORKER_ENV: 'development', SECRETS_SOURCE: 'legacy' })).toBe(
      'invalid'
    );
  });

  it('accepts valid SECRETS_SOURCE values in development', () => {
    expect(secretsSource({ WORKER_ENV: 'development', SECRETS_SOURCE: 'secrets-store' })).toBe(
      'secrets-store'
    );
    expect(secretsSource({ WORKER_ENV: 'development', SECRETS_SOURCE: 'sts' })).toBe('sts');
  });

  it('ignores SECRETS_SOURCE in production', () => {
    expect(secretsSource({ WORKER_ENV: 'production', SECRETS_SOURCE: 'legacy' })).toBe('sts');
    expect(secretsSourceLabel({ WORKER_ENV: 'production', SECRETS_SOURCE: 'secrets-store' })).toBe(
      'sts'
    );
  });

  it.each([
    [undefined, 'sts'],
    [undefined, 'secrets-store'],
    ['staging', 'sts'],
    ['', 'secrets-store'],
  ] as const)('fails closed for WORKER_ENV %j with SECRETS_SOURCE %s', (workerEnv, selector) => {
    expect(secretsSource({ WORKER_ENV: workerEnv, SECRETS_SOURCE: selector })).toBeUndefined();
    expect(secretsSourceLabel({ WORKER_ENV: workerEnv, SECRETS_SOURCE: selector })).toBe('invalid');
  });

  it('labels a missing WORKER_ENV as invalid', () => {
    expect(secretsSourceLabel({ WORKER_ENV: undefined })).toBe('invalid');
  });
});

describe('readNotificationsSecret', () => {
  const pairs: Array<[NotificationsSecretName, keyof NotificationsSecretsEnv]> = [
    ['NOTIFICATIONS_APNS_PRIVATE_KEY', 'APNS_PRIVATE_KEY'],
    ['NOTIFICATIONS_EXPO_ACCESS_TOKEN', 'EXPO_ACCESS_TOKEN'],
    ['NEXTAUTH_SECRET', 'NEXTAUTH_SECRET'],
  ];

  it.each(pairs)(
    'reads %s from its Secrets Store binding %s in development and from the bundle in production',
    async (name, binding) => {
      const store = storeSecret(`store-${binding}`);
      const sts = stsBinding(okBundle({ [name]: `bundle-${name}` }));
      const env = {
        [binding]: store.secret,
        STS: sts.binding,
        STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY,
      };

      const development = { ...env, WORKER_ENV: 'development' };
      expect(await readNotificationsSecret(development, name, lifetime())).toBe(`store-${binding}`);
      expect(sts.getBundle).not.toHaveBeenCalled();

      const production = { ...env, WORKER_ENV: 'production' };
      expect(await readNotificationsSecret(production, name, lifetime())).toBe(`bundle-${name}`);
      expect(store.get).toHaveBeenCalledOnce();
      expect(sts.getBundle).toHaveBeenCalledOnce();
    }
  );

  it('refuses a name the bundle does not serve without reading the Secrets Store', async () => {
    const { env, storeReads } = bothSources(
      'production',
      okBundle({}, ['NOTIFICATIONS_EXPO_ACCESS_TOKEN'])
    );

    const expo = readNotificationsSecret(env, 'NOTIFICATIONS_EXPO_ACCESS_TOKEN', lifetime());
    await expect(expo).rejects.toBeInstanceOf(SecretUnavailableError);
    const nextAuth = readNotificationsSecret(env, 'NEXTAUTH_SECRET', lifetime());
    await expect(nextAuth).rejects.toBeInstanceOf(SecretUnavailableError);
    expect(storeReads()).toBe(0);
  });

  it('refuses every read without the STS binding or in an unsupported environment', async () => {
    const { env, sts, storeReads } = bothSources('production');

    const noBinding = { ...env, STS: undefined };
    const unbound = readNotificationsSecret(noBinding, 'NEXTAUTH_SECRET', lifetime());
    await expect(unbound).rejects.toThrow(/STS service binding is missing/);
    for (const workerEnv of [undefined, 'preview']) {
      const unsupported = { ...env, WORKER_ENV: workerEnv };
      const refused = readNotificationsSecret(unsupported, 'NEXTAUTH_SECRET', lifetime());
      await expect(refused).rejects.toThrow(/WORKER_ENV/);
    }
    expect(storeReads()).toBe(0);
    expect(sts.getBundle).not.toHaveBeenCalled();
  });

  it('refuses the legacy internal secret over STS without reading either source', async () => {
    const { env, sts, storeReads } = bothSources('production');

    const refused = readNotificationsSecret(env, 'INTERNAL_API_SECRET', lifetime());
    await expect(refused).rejects.toMatchObject({ reason: 'not_granted' });
    expect(storeReads()).toBe(0);
    expect(sts.getBundle).not.toHaveBeenCalled();
  });

  it('serves every production read in an isolate from one bundle call', async () => {
    const { env, sts } = bothSources('production');

    expect(await readNotificationsSecret(env, 'NEXTAUTH_SECRET', lifetime())).toBe(
      BUNDLE.NEXTAUTH_SECRET
    );
    expect(await readNotificationsSecret(env, 'NOTIFICATIONS_EXPO_ACCESS_TOKEN', lifetime())).toBe(
      BUNDLE.NOTIFICATIONS_EXPO_ACCESS_TOKEN
    );
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });
});

describe('authMiddleware secrets source', () => {
  // The verifier caches the Secrets Store value per isolate; start and leave each test clean so
  // no other suite inherits this file's fixture value.
  beforeEach(() => clearSecretCacheForTest());
  afterEach(() => clearSecretCacheForTest());

  function app() {
    let downstreamCalls = 0;
    const hono = new Hono<{ Bindings: Env; Variables: AuthContext }>();
    hono.use('*', authMiddleware);
    hono.get('/test', c => {
      downstreamCalls++;
      return c.json({ callerId: c.get('callerId') });
    });
    return { hono, downstreamCalls: () => downstreamCalls };
  }

  type BearerOptions = { audience?: string; expiresInSeconds?: number };

  /** A bearer for `workerEnv`, so only the signer decides whether it verifies. */
  async function bearer(secret: string, workerEnv: string, options: BearerOptions = {}) {
    const { token } = await signKiloToken({
      userId: USER_ID,
      // The shared test setup's user row holds a null pepper.
      pepper: null,
      secret,
      expiresInSeconds: options.expiresInSeconds ?? 3600,
      env: workerEnv,
      audience: options.audience ?? NOTIFICATIONS_AUDIENCE,
    });
    return token;
  }

  async function request(env: object, token: string | null) {
    const { hono, downstreamCalls } = app();
    const response = await hono.request(
      '/test',
      token === null ? {} : { headers: { authorization: `Bearer ${token}` } },
      { HYPERDRIVE: { connectionString: 'postgres://unused' }, ...env },
      createExecutionContext()
    );
    return { status: response.status, body: await response.json(), downstreamCalls };
  }

  it('accepts a development bearer signed with the Secrets Store value only', async () => {
    const { env, sts } = bothSources('development');

    const accepted = await request(env, await bearer(STORE.NEXTAUTH_SECRET, 'development'));
    expect(accepted.status).toBe(200);
    expect(accepted.body).toEqual({ callerId: USER_ID });

    const otherSource = await request(env, await bearer(BUNDLE.NEXTAUTH_SECRET, 'development'));
    expect(otherSource.status).toBe(401);
    expect(otherSource.body).toEqual({ error: 'Unauthorized' });
    expect(sts.getBundle).not.toHaveBeenCalled();
  });

  it('accepts a production bearer signed with the bundle value only', async () => {
    const { env, nextAuth } = bothSources('production');

    const accepted = await request(env, await bearer(BUNDLE.NEXTAUTH_SECRET, 'production'));
    expect(accepted.status).toBe(200);
    expect(accepted.body).toEqual({ callerId: USER_ID });

    const otherSource = await request(env, await bearer(STORE.NEXTAUTH_SECRET, 'production'));
    expect(otherSource.status).toBe(401);
    expect(otherSource.body).toEqual({ error: 'Unauthorized' });
    expect(nextAuth.get).not.toHaveBeenCalled();
  });

  it.each(['development', 'production'])(
    'keeps 401 for missing, malformed, expired and wrong-audience bearers (%s)',
    async workerEnv => {
      const { env } = bothSources(workerEnv);
      const secret = workerEnv === 'production' ? BUNDLE.NEXTAUTH_SECRET : STORE.NEXTAUTH_SECRET;
      const tokens = [
        null,
        'not-a-jwt',
        await bearer(secret, workerEnv, { expiresInSeconds: -60 }),
        await bearer(secret, workerEnv, { audience: KILO_CHAT_AUDIENCE }),
      ];
      for (const token of tokens) {
        const result = await request(env, token);
        expect(result.status).toBe(401);
        expect(result.body).toEqual({ error: 'Unauthorized' });
        expect(result.downstreamCalls()).toBe(0);
      }
    }
  );

  it.each([
    ['a bundle that does not grant the name', okBundle({})],
    ['a bundle that reports the name missing', okBundle({}, ['NEXTAUTH_SECRET'])],
    ['an empty bundle value', okBundle({ NEXTAUTH_SECRET: '' })],
    ['a denied bundle', { status: 'denied', reason: 'unknown_workload' } satisfies BundleResult],
  ])('answers 401 in production for %s without a Secrets Store read', async (_name, bundle) => {
    const { env, nextAuth } = bothSources('production', bundle);

    const result = await request(env, await bearer(STORE.NEXTAUTH_SECRET, 'production'));
    expect(result.status).toBe(401);
    expect(result.body).toEqual({ error: 'Unauthorized' });
    expect(nextAuth.get).not.toHaveBeenCalled();
  });

  it('answers 401 in an unsupported environment without reading either source', async () => {
    const { env, sts, storeReads } = bothSources('preview');

    const result = await request(env, await bearer(STORE.NEXTAUTH_SECRET, 'preview'));
    expect(result.status).toBe(401);
    expect(storeReads()).toBe(0);
    expect(sts.getBundle).not.toHaveBeenCalled();
  });
});

describe('internal caller secret source', () => {
  // A valid secret with an invalid body answers 400 before any dispatch, so these checks prove the
  // credential decision without sending a notification.
  async function post(env: object, secret: string) {
    const service = new NotificationsService(createExecutionContext(), env as never);
    const response = await service.fetch(
      new Request('https://example.com/internal/v1/dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Internal-Secret': secret },
        body: '{}',
      })
    );
    return { status: response.status, body: await response.json().catch(() => null) };
  }

  it('checks the Secrets Store value in development', async () => {
    const { env, sts } = bothSources('development');

    expect(await post(env, STORE.INTERNAL_API_SECRET)).toEqual({
      status: 400,
      body: { error: 'Invalid body' },
    });
    expect(await post(env, BUNDLE.INTERNAL_API_SECRET)).toEqual({
      status: 401,
      body: { error: 'Unauthorized' },
    });
    expect(sts.getBundle).not.toHaveBeenCalled();
  });

  it('refuses the shared secret in production without reading either source', async () => {
    const { env, internal, sts } = bothSources('production');

    for (const secret of [STORE.INTERNAL_API_SECRET, BUNDLE.INTERNAL_API_SECRET]) {
      expect(
        await post(
          {
            ...env,
            STS_ENVIRONMENT: 'production',
            STS_RESOURCE_ORIGIN: 'https://notifications.kiloapps.io',
          },
          secret
        )
      ).toMatchObject({ status: 401 });
    }
    expect(internal.get).not.toHaveBeenCalled();
    expect(sts.getBundle).not.toHaveBeenCalled();
  });
});

describe('receipt queue secrets source', () => {
  function batch() {
    const ack = vi.fn();
    const retry = vi.fn();
    const body = { ticketTokenPairs: [{ ticketId: 'ticket-1', token: 'device-fixture' }] };
    return { batch: { messages: [{ body, ack, retry }] } as never, ack, retry };
  }

  beforeEach(() => {
    vi.mocked(checkPushReceipts).mockReset();
    vi.mocked(checkPushReceipts).mockResolvedValue({
      staleTokens: [],
      staleRegistrations: [],
      receiptErrors: [],
    });
  });

  it.each([
    ['development', STORE.EXPO_ACCESS_TOKEN],
    ['production', BUNDLE.NOTIFICATIONS_EXPO_ACCESS_TOKEN],
  ])('checks receipts in %s with the Expo token of its source', async (workerEnv, expected) => {
    const { env, sts, expo } = bothSources(workerEnv);
    const message = batch();

    await queue(message.batch, env as never, lifetime());

    expect(message.ack).toHaveBeenCalledOnce();
    expect(vi.mocked(checkPushReceipts).mock.calls[0]?.[1]).toBe(expected);
    expect(expo.get).toHaveBeenCalledTimes(workerEnv === 'production' ? 0 : 1);
    expect(sts.getBundle).toHaveBeenCalledTimes(workerEnv === 'production' ? 1 : 0);
  });

  it('retries the message in production when the bundle cannot serve the token', async () => {
    const { env, expo } = bothSources(
      'production',
      okBundle({}, ['NOTIFICATIONS_EXPO_ACCESS_TOKEN'])
    );
    const message = batch();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await queue(message.batch, env as never, lifetime());

    expect(message.retry).toHaveBeenCalledOnce();
    expect(checkPushReceipts).not.toHaveBeenCalled();
    expect(expo.get).not.toHaveBeenCalled();
  });
});

describe('glanceable delivery secrets source', () => {
  const NOW_SECONDS = 1_790_000_000;
  const LIVE_ACTIVITY_TOKEN = 'a1'.repeat(16);

  async function signingKey() {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const der = new Uint8Array(
      (await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer
    );
    // `pemToDer` strips the armour and whitespace, so the bare base64 body is a valid key value.
    return { body: btoa(String.fromCharCode(...der)), publicKey: pair.publicKey };
  }

  async function signedBy(jwt: string, publicKey: CryptoKey): Promise<boolean> {
    const [header, claims, signature] = jwt.split('.');
    const bytes = Uint8Array.from(atob(signature.replace(/-/g, '+').replace(/_/g, '/')), char =>
      char.charCodeAt(0)
    );
    return crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      publicKey,
      bytes,
      new TextEncoder().encode(`${header}.${claims}`)
    );
  }

  async function glanceableEnv(workerEnv: string, bundle?: Record<string, string>) {
    const storeKey = await signingKey();
    const bundleKey = await signingKey();
    const sources = bothSources(
      workerEnv,
      okBundle(bundle ?? { ...BUNDLE, NOTIFICATIONS_APNS_PRIVATE_KEY: bundleKey.body })
    );
    const apnsKey = storeSecret(storeKey.body);
    const env = {
      ...sources.env,
      APNS_PRIVATE_KEY: apnsKey.secret,
      APNS_TEAM_ID: 'TEAMFIXTURE',
      APNS_KEY_ID: 'KEYFIXTURE',
      APNS_TOPIC: 'com.example.fixture',
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      KILO_WEB_API_BASE_URL: WEB_ORIGIN,
    };
    return { ...sources, env, apnsKey, storeKey, bundleKey };
  }

  /** Records every outbound request; nothing leaves the test. */
  function captureFetch() {
    const requests: Array<{ url: string; headers: Headers }> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      requests.push({ url, headers: new Headers(init.headers) });
      const status = url.startsWith('https://api.push.apple.com/') ? 200 : 503;
      return new Response(null, { status });
    });
    return requests;
  }

  async function sendLiveActivity(env: object) {
    const ctx = createExecutionContext();
    const deps = glanceableDeliveryDeps(env as never, ctx);
    // A Live Activity goes only to a target a registration read returned: one legacy row here.
    const rows = [
      {
        token: LIVE_ACTIVITY_TOKEN,
        kind: 'ios_activity',
        id: 'row-fixture',
        updated_at: '2026-12-03T00:00:00.000Z',
        superseded_at: null,
        utsSid: null,
      },
    ];
    const read = vi.spyOn(dbClient, 'getWorkerDb').mockReturnValue({
      select: () => ({
        from: () => ({
          where: () => ({ orderBy: () => ({ limit: async () => rows }) }),
        }),
      }),
    } as never);
    await deps.listIosActivityTokens('user-fixture', null);
    read.mockRestore();
    await deps.sendIosLiveActivity(
      [{ token: LIVE_ACTIVITY_TOKEN, event: 'update' }],
      { status: 'happy' },
      undefined,
      NOW_SECONDS
    );
    await waitOnExecutionContext(ctx);
  }

  it.each([
    ['development', 'store'],
    ['production', 'bundle'],
  ] as const)('signs APNs in %s with the %s key', async (workerEnv, signer) => {
    const fixture = await glanceableEnv(workerEnv);
    const requests = captureFetch();

    await sendLiveActivity(fixture.env);

    expect(requests).toHaveLength(1);
    const jwt = requests[0].headers.get('authorization')?.replace(/^bearer /, '') ?? '';
    const expectedKey = signer === 'bundle' ? fixture.bundleKey : fixture.storeKey;
    const otherKey = signer === 'bundle' ? fixture.storeKey : fixture.bundleKey;
    expect(await signedBy(jwt, expectedKey.publicKey)).toBe(true);
    expect(await signedBy(jwt, otherKey.publicKey)).toBe(false);
    expect(fixture.apnsKey.get).toHaveBeenCalledTimes(signer === 'bundle' ? 0 : 1);
  });

  it('skips APNs in production without the bundle key and never reads the store', async () => {
    const fixture = await glanceableEnv('production', { ...BUNDLE });
    const requests = captureFetch();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await sendLiveActivity(fixture.env);

    expect(requests).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      'APNs Live Activity private key read failed; skipping Live Activity delivery',
      { reason: 'not_granted' }
    );
    expect(fixture.apnsKey.get).not.toHaveBeenCalled();
  });

  it('keeps the missing-binding skip on the Secrets Store source', async () => {
    const fixture = await glanceableEnv('development');
    const requests = captureFetch();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await sendLiveActivity({ ...fixture.env, APNS_PRIVATE_KEY: undefined });

    expect(requests).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      'APNs Live Activity credentials missing; skipping Live Activity delivery'
    );
  });

  it.each([
    ['development', STORE.EXPO_ACCESS_TOKEN],
    ['production', BUNDLE.NOTIFICATIONS_EXPO_ACCESS_TOKEN],
  ])('sends Expo pushes in %s with the token of its source', async (workerEnv, expected) => {
    const fixture = await glanceableEnv(workerEnv);
    vi.mocked(sendPushNotifications).mockReset();
    vi.mocked(sendPushNotifications).mockResolvedValue({
      ticketTokenPairs: [],
      staleTokens: [],
      ticketErrors: [],
    });

    await glanceableDeliveryDeps(fixture.env as never, lifetime()).sendExpoPush([
      { to: 'device-fixture', title: 'Fixture' },
    ]);

    expect(vi.mocked(sendPushNotifications).mock.calls[0]?.[1]).toBe(expected);
    expect(fixture.expo.get).toHaveBeenCalledTimes(workerEnv === 'production' ? 0 : 1);
  });

  it('refuses the snapshot in production at another origin without reading the secret', async () => {
    const fixture = await glanceableEnv('production');
    const requests = captureFetch();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(
      await glanceableDeliveryDeps(fixture.env as never, lifetime()).buildSnapshot(USER_ID, null)
    ).toBeNull();
    expect(requests).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      'Glanceable snapshot credential unavailable; skipping aggregate delivery',
      { reason: 'origin_mismatch' }
    );
    expect(fixture.internal.get).not.toHaveBeenCalled();
  });

  it('skips the snapshot in production without an STS binding', async () => {
    const fixture = await glanceableEnv('production');
    const requests = captureFetch();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(
      await glanceableDeliveryDeps(
        {
          ...fixture.env,
          KILO_WEB_API_BASE_URL: 'https://app.kilo.ai',
          STS: undefined,
        } as never,
        lifetime()
      ).buildSnapshot(USER_ID, null)
    ).toBeNull();
    expect(requests).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      'Glanceable snapshot credential unavailable; skipping aggregate delivery',
      { reason: 'sts_binding_missing' }
    );
    expect(fixture.internal.get).not.toHaveBeenCalled();
  });
});
