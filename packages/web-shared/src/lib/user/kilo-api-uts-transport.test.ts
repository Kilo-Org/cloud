jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceToken: jest.fn(),
  stsServiceTokenFrom: jest.fn(),
}));

import { afterEach, describe, expect, test } from '@jest/globals';
import { LOCAL_STS_ISSUER, STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  UTS_ENDPOINTS,
  UTS_FEED_AUDIENCE,
  UTS_FEED_HEAD_PATH,
  UTS_FEED_READ_SCOPE,
  UTS_JWKS_PATH,
  KILO_EXTENSION_CLIENT_ID,
  KILO_WEB_CLIENT_ID,
  KILO_MOBILE_CLIENT_ID,
  KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE,
  utsScopeEntry,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stsServiceToken, stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { createVerifier } from '@kilocode/verify';
import { KILO_API_UTS_SCOPES } from './kilo-api-bearer';
import { kiloApiUtsTransport } from './kilo-api-uts-transport';
import type * as KiloApiUtsTransportModule from './kilo-api-uts-transport';
import type * as UtsEnvironmentTransportModule from './uts-environment-transport';
import {
  UTS_ENVIRONMENT_TRANSPORT_CACHE_MAX_ENTRIES,
  UTS_ENVIRONMENT_TRANSPORT_CACHE_TTL_MS,
  invalidateUtsEnvironmentTransportCache,
  utsDeploymentEnvironment,
  utsEnvironmentTransportFor,
  workloadFeedFetch,
} from './uts-environment-transport';

const readToken = jest.mocked(stsServiceToken);
const readTokenFrom = jest.mocked(stsServiceTokenFrom);
const FEED_TOKEN = 'synthetic-feed-token';

function environmentTransport(environment: UtsEnvironment) {
  const config = utsEnvironmentTransportFor(environment, STS_ISSUERS[environment]);
  if (config.status !== 'configured') throw new Error(config.reason);
  return config.transport;
}

function loopbackStsUrl(port: number) {
  const url = new URL(LOCAL_STS_ISSUER);
  url.port = String(port);
  return url.origin;
}

function isolatedTransportModule() {
  let loaded: typeof UtsEnvironmentTransportModule | undefined;
  jest.isolateModules(() => {
    loaded = jest.requireActual<typeof UtsEnvironmentTransportModule>(
      './uts-environment-transport'
    );
  });
  if (loaded === undefined) throw new Error('isolated transport module did not load');
  return loaded;
}

function isolatedKiloApiTransportModule(createVerifier: jest.Mock) {
  let loaded: typeof KiloApiUtsTransportModule | undefined;
  try {
    jest.isolateModules(() => {
      jest.doMock('@kilocode/verify', () => ({ createVerifier }));
      loaded = jest.requireActual<typeof KiloApiUtsTransportModule>('./kilo-api-uts-transport');
    });
  } finally {
    jest.dontMock('@kilocode/verify');
  }
  if (loaded === undefined) throw new Error('isolated transport module did not load');
  return loaded;
}

afterEach(() => {
  invalidateUtsEnvironmentTransportCache();
  readToken.mockReset();
  readTokenFrom.mockReset();
  jest.restoreAllMocks();
});

describe('UTS deployment selection', () => {
  test.each([
    [{ VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' }, 'production'],
    [{ VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' }, null],
    [{ NODE_ENV: 'development' }, 'development'],
    [
      { VERCEL_ENV: 'development', VERCEL_TARGET_ENV: 'development', NODE_ENV: 'development' },
      'development',
    ],
    [{ VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'production' }, null],
    [{ VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'staging' }, null],
    [{ VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' }, null],
    [{ VERCEL: '1', NODE_ENV: 'development' }, null],
    [{ NODE_ENV: 'production' }, null],
  ] as const)('maps %j to %s', (env, expected) => {
    expect(utsDeploymentEnvironment(env)).toBe(expected);
  });

  test.each([STS_ISSUERS.production, 'https://sts.example.test', 'http://sts.localhost.test'])(
    'refuses a development feed transport with noncanonical STS issuer %s',
    stsUrl => {
      expect(utsEnvironmentTransportFor('development', stsUrl).status).toBe('unconfigured');
    }
  );

  test('defaults an unset development STS_URL to the loopback issuer and mints against it', () => {
    const config = utsEnvironmentTransportFor('development', '');
    expect(config.status).toBe('configured');
    readTokenFrom.mockResolvedValue(FEED_TOKEN);
    if (config.status === 'configured') config.transport.prewarmFeedToken(() => {});
    expect(readTokenFrom).toHaveBeenCalledWith(LOCAL_STS_ISSUER, {
      audience: UTS_FEED_AUDIENCE,
      scope: UTS_FEED_READ_SCOPE,
    });
    expect(readToken).not.toHaveBeenCalled();
  });

  test("accepts the local feed config's loopback issuer and mints against it", () => {
    const wrangler = readFileSync(
      join(__dirname, '../../../../../services/uts-feed/wrangler.jsonc'),
      'utf8'
    );
    const local = /"local":\s*\{[\s\S]*?"STS_URL":\s*"([^"]+)"/.exec(wrangler);
    expect(local?.[1]).toBe('http://localhost:8825');

    const config = utsEnvironmentTransportFor('development', local?.[1] ?? '');
    expect(config.status).toBe('configured');
    readTokenFrom.mockResolvedValue(FEED_TOKEN);
    if (config.status === 'configured') config.transport.prewarmFeedToken(() => {});
    expect(readTokenFrom).toHaveBeenCalledWith('http://localhost:8825', {
      audience: UTS_FEED_AUDIENCE,
      scope: UTS_FEED_READ_SCOPE,
    });
    expect(readToken).not.toHaveBeenCalled();
  });

  test('binds discovery to the environment resource and treats invalid origins as unavailable', () => {
    const config = utsEnvironmentTransportFor('development', LOCAL_STS_ISSUER);
    expect(kiloApiUtsTransport(config, 'http://localhost:3000')).toMatchObject({
      status: 'configured',
      transport: { resource: 'http://localhost:3000', issuer: UTS_ENDPOINTS.development.issuer },
    });
    expect(kiloApiUtsTransport(config, 'https://staging-app.kilo.ai').status).toBe('unconfigured');
    expect(kiloApiUtsTransport(config, 'not an origin').status).toBe('unconfigured');
  });

  test('configures the production Web resource without minting a workload token', () => {
    const production = utsEnvironmentTransportFor('production', STS_ISSUERS.production);
    expect(kiloApiUtsTransport(production, 'https://app.kilo.ai')).toMatchObject({
      status: 'configured',
      transport: { resource: 'https://app.kilo.ai', issuer: UTS_ENDPOINTS.production.issuer },
    });
    expect(readToken).not.toHaveBeenCalled();
    expect(readTokenFrom).not.toHaveBeenCalled();
  });

  test('builds the user verifier for the canonical kilo-api audience and resource', () => {
    const createVerifier = jest.fn((_config: unknown) => ({
      verify: jest.fn(),
      warm: jest.fn(),
    }));
    const { createKiloApiUserVerifier } = isolatedKiloApiTransportModule(createVerifier);
    const transport = { ...environmentTransport('development'), resource: 'https://example.test' };

    createKiloApiUserVerifier(transport);
    expect(createVerifier).toHaveBeenCalledWith(
      expect.objectContaining({
        audience: 'kilo-api',
        environment: 'development',
        resourceMetadataUrl: 'https://example.test/.well-known/oauth-protected-resource',
      })
    );
  });

  test.each(Object.values(KILO_API_UTS_SCOPES))('uses the owner entry for %s', scope => {
    const entry = utsScopeEntry(scope);
    expect(entry?.audience).toBe('kilo-api');
    if (
      scope === KILO_API_UTS_SCOPES.codeReviewsDispatch ||
      scope === KILO_API_UTS_SCOPES.usageAnalyticsSelfRead
    ) {
      expect(entry).toMatchObject({
        issuance: 'bot_mint',
        allowedClients: [],
        requiresOrgClaim: true,
        requiresSession: false,
        patEligible: false,
      });
    } else if (scope === KILO_API_UTS_SCOPES.deliveryManage) {
      // A mobile-only authority: no CLI, extension or web client is named.
      expect(entry?.allowedClients).toEqual([KILO_MOBILE_CLIENT_ID]);
    } else if (scope === KILO_API_UTS_SCOPES.cloudAgentSessionHistoryHydrate) {
      // History hydration is a mobile and extension authority; never the CLI or the web BFF.
      expect(entry?.allowedClients).toEqual([KILO_MOBILE_CLIENT_ID, KILO_EXTENSION_CLIENT_ID]);
    } else {
      // Other scopes either name their Web client (the CLI, the browser extension or the web
      // BFF) or are mobile-only authorities that name only the app.
      const clients = entry?.allowedClients ?? [];
      expect(
        (clients.length > 0 && clients.every(client => client === KILO_MOBILE_CLIENT_ID)) ||
          clients.some(
            client =>
              client === 'kilo-cli' ||
              client === KILO_EXTENSION_CLIENT_ID ||
              client === KILO_WEB_CLIENT_ID
          )
      ).toBe(true);
    }
    expect(entry?.delegable).toBe(false);
    const transport = environmentTransport('development');
    expect(transport.scopeRegistry('kilo-api', scope)).toEqual({
      requiresSession: entry?.requiresSession,
      patEligible: entry?.patEligible,
    });
    expect(transport.scopeRegistry('kilo-web', scope)).toBeNull();
  });

  test('serves the runtime catalog scope at kilo-api without public issuance', () => {
    const scope = KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE;
    expect(utsScopeEntry(scope)).toMatchObject({
      audience: 'kilo-api',
      issuance: 'runtime_lease',
      allowedClients: [],
      requiresSession: true,
      patEligible: false,
      delegatesTo: [],
    });
    const transport = environmentTransport('development');
    expect(transport.scopeRegistry('kilo-api', scope)).toEqual({
      requiresSession: true,
      patEligible: false,
    });
    expect(transport.scopeRegistry('kilo-web', scope)).toBeNull();
    expect(transport.scopeRegistry('kilo-gateway', scope)).toBeNull();
  });

  test('an extension-less Web scope stays closed to the extension', () => {
    // The widened owner check above must not admit the extension anywhere its registry entry does
    // not name it. The CLI and web BFF can mint notification tokens.
    expect(utsScopeEntry(KILO_API_UTS_SCOPES.notificationsRead)?.allowedClients).toEqual([
      'kilo-cli',
      'kilo-web',
    ]);
  });
});

describe('authenticated feed transport', () => {
  test.each(['development', 'production'] as const)('%s authenticates its feed read', async env => {
    readToken.mockResolvedValue(FEED_TOKEN);
    readTokenFrom.mockResolvedValue(FEED_TOKEN);
    const fetcher = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('signed-head'));
    const transport = environmentTransport(env);
    const signal = new AbortController().signal;

    await expect(transport.revocation.head(signal)).resolves.toBe('signed-head');
    const request = { audience: UTS_FEED_AUDIENCE, scope: UTS_FEED_READ_SCOPE };
    if (env === 'development') {
      expect(readTokenFrom).toHaveBeenCalledWith(LOCAL_STS_ISSUER, request);
      expect(readToken).not.toHaveBeenCalled();
    } else {
      expect(readToken).toHaveBeenCalledWith('production', request);
      expect(readTokenFrom).not.toHaveBeenCalled();
    }
    expect(fetcher).toHaveBeenCalledWith(`${UTS_ENDPOINTS[env].feedOrigin}${UTS_FEED_HEAD_PATH}`, {
      signal,
      headers: { accept: 'application/jwt', authorization: `Bearer ${FEED_TOKEN}` },
      redirect: 'manual',
      cache: 'no-store',
    });
  });

  test('a refused workload token does not retry without authorization', async () => {
    readTokenFrom.mockRejectedValue(new Error('scope not granted'));
    const fetcher = jest.spyOn(globalThis, 'fetch');
    const transport = environmentTransport('development');

    await expect(transport.bootstrap(new AbortController().signal)).rejects.toThrow('not granted');
    expect(fetcher).not.toHaveBeenCalled();
  });

  test('the public key set sends no token and does not follow a redirect', async () => {
    const fetcher = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.redirect('https://other.test/keys', 307));
    const transport = environmentTransport('development');
    const signal = new AbortController().signal;

    await expect(transport.jwks(signal)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledWith(
      `${UTS_ENDPOINTS.development.feedOrigin}${UTS_JWKS_PATH}`,
      expect.objectContaining({ signal, redirect: 'manual' })
    );
    expect(readToken).not.toHaveBeenCalled();
    expect(readTokenFrom).not.toHaveBeenCalled();
  });

  test('aborting a pending token read sends nothing even if the token arrives later', async () => {
    const fetcher = jest.spyOn(globalThis, 'fetch');
    const token = Promise.withResolvers<string>();
    const fetchFeed = workloadFeedFetch(() => token.promise);
    const controller = new AbortController();
    const pending = fetchFeed('http://localhost:8801/revocation/head', {
      headers: { accept: 'application/jwt' },
      signal: controller.signal,
    });
    controller.abort(new Error('fixture deadline'));
    await expect(pending).rejects.toThrow('fixture deadline');
    token.resolve(FEED_TOKEN);
    expect(fetcher).not.toHaveBeenCalled();
  });

  test('prewarm registers one background read at a time and retries a later request after refusal', async () => {
    const token = Promise.withResolvers<string>();
    readTokenFrom.mockReturnValueOnce(token.promise).mockResolvedValue(FEED_TOKEN);
    const transport = environmentTransport('development');
    const background: Promise<unknown>[] = [];
    const waitUntil = (job: Promise<unknown>) => {
      background.push(job);
    };

    transport.prewarmFeedToken(waitUntil);
    transport.prewarmFeedToken(waitUntil);
    expect(readTokenFrom).toHaveBeenCalledTimes(1);
    token.reject(new Error('scope not granted'));
    await Promise.all(background);
    transport.prewarmFeedToken(waitUntil);
    expect(readTokenFrom).toHaveBeenCalledTimes(2);
    await Promise.all(background);
  });
});

describe('process-wide UTS environment transport cache', () => {
  test('shares configured sources across isolated module evaluations and normalizes development STS_URL', () => {
    const unset = isolatedTransportModule().utsEnvironmentTransportFor('development', '');
    const canonical = isolatedTransportModule().utsEnvironmentTransportFor(
      'development',
      LOCAL_STS_ISSUER
    );
    expect(unset.status).toBe('configured');
    expect(canonical.status).toBe('configured');
    if (unset.status !== 'configured' || canonical.status !== 'configured') return;

    expect(canonical.transport).toBe(unset.transport);
    expect(canonical.transport.jwks).toBe(unset.transport.jwks);
    expect(canonical.transport.revocation).toBe(unset.transport.revocation);
    expect(canonical.transport.bootstrap).toBe(unset.transport.bootstrap);

    const loopback = utsEnvironmentTransportFor('development', loopbackStsUrl(9999));
    expect(loopback.status).toBe('configured');
    if (loopback.status !== 'configured') return;
    expect(loopback.transport).not.toBe(unset.transport);
    expect(loopback.transport.jwks).not.toBe(unset.transport.jwks);
  });

  test('verifiers built in separate bundle layers share one bootstrap trust cache', async () => {
    readTokenFrom.mockResolvedValue(FEED_TOKEN);
    const fetcher = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }));
    const firstLayer = isolatedTransportModule().utsEnvironmentTransportFor(
      'development',
      LOCAL_STS_ISSUER
    );
    const secondLayer = isolatedTransportModule().utsEnvironmentTransportFor('development', '');
    expect(firstLayer.status).toBe('configured');
    expect(secondLayer.status).toBe('configured');
    if (firstLayer.status !== 'configured' || secondLayer.status !== 'configured') return;

    const verifier = (transport: UtsEnvironmentTransportModule.UtsEnvironmentTransport) =>
      createVerifier({
        audience: 'kilo-api',
        environment: 'development',
        uts: {
          issuer: transport.issuer,
          jwks: transport.jwks,
          revocation: transport.revocation,
          bootstrap: transport.bootstrap,
          scopeRegistry: transport.scopeRegistry,
        },
      });
    const background: Promise<unknown>[] = [];
    const waitUntil = (job: Promise<unknown>) => {
      background.push(job);
    };
    verifier(firstLayer.transport).warm({ waitUntil, issuers: 'uts' });
    verifier(secondLayer.transport).warm({ waitUntil, issuers: 'uts' });
    await Promise.all(background);

    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  test('expires cached transports after being idle for the finite TTL', () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const first = environmentTransport('development');
    now += UTS_ENVIRONMENT_TRANSPORT_CACHE_TTL_MS - 1;
    expect(environmentTransport('development')).toBe(first);
    now += UTS_ENVIRONMENT_TRANSPORT_CACHE_TTL_MS;
    expect(environmentTransport('development')).not.toBe(first);
  });

  test('keeps active transports warm by sliding the idle TTL', () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const first = environmentTransport('development');
    for (let cycle = 0; cycle < 4; cycle++) {
      now += UTS_ENVIRONMENT_TRANSPORT_CACHE_TTL_MS - 1;
      expect(environmentTransport('development')).toBe(first);
    }
    now += UTS_ENVIRONMENT_TRANSPORT_CACHE_TTL_MS;
    expect(environmentTransport('development')).not.toBe(first);
  });

  test('bounds the cache with LRU eviction', () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const url = (index: number) => loopbackStsUrl(10_000 + index);
    const transports: ReturnType<typeof environmentTransport>[] = [];
    for (let index = 0; index < UTS_ENVIRONMENT_TRANSPORT_CACHE_MAX_ENTRIES; index++) {
      const config = utsEnvironmentTransportFor('development', url(index));
      if (config.status !== 'configured') throw new Error(config.reason);
      transports.push(config.transport);
      now += 1;
    }

    // Refresh the first entry so the second is the least recently used.
    const firstBefore = utsEnvironmentTransportFor('development', url(0));
    expect(firstBefore.status).toBe('configured');
    if (firstBefore.status !== 'configured') return;
    expect(firstBefore.transport).toBe(transports[0]);
    now += 1;
    const extra = utsEnvironmentTransportFor(
      'development',
      url(UTS_ENVIRONMENT_TRANSPORT_CACHE_MAX_ENTRIES)
    );
    expect(extra.status).toBe('configured');

    const firstAfter = utsEnvironmentTransportFor('development', url(0));
    const secondAfter = utsEnvironmentTransportFor('development', url(1));
    expect(firstAfter.status).toBe('configured');
    expect(secondAfter.status).toBe('configured');
    if (firstAfter.status !== 'configured' || secondAfter.status !== 'configured') return;
    expect(firstAfter.transport).toBe(transports[0]);
    expect(secondAfter.transport).not.toBe(transports[1]);
  });

  test('prunes expired entries before evicting live entries', () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const url = (index: number) => loopbackStsUrl(20_000 + index);
    const expired = utsEnvironmentTransportFor('development', url(0));
    expect(expired.status).toBe('configured');
    if (expired.status !== 'configured') return;

    now += UTS_ENVIRONMENT_TRANSPORT_CACHE_TTL_MS - 1;
    const live: ReturnType<typeof environmentTransport>[] = [];
    for (let index = 1; index < UTS_ENVIRONMENT_TRANSPORT_CACHE_MAX_ENTRIES; index++) {
      const config = utsEnvironmentTransportFor('development', url(index));
      if (config.status !== 'configured') throw new Error(config.reason);
      live.push(config.transport);
    }

    now += 1;
    const fresh = utsEnvironmentTransportFor(
      'development',
      url(UTS_ENVIRONMENT_TRANSPORT_CACHE_MAX_ENTRIES)
    );
    expect(fresh.status).toBe('configured');
    if (fresh.status !== 'configured') return;

    const liveAfter = utsEnvironmentTransportFor('development', url(1));
    expect(liveAfter.status).toBe('configured');
    if (liveAfter.status !== 'configured') return;
    expect(liveAfter.transport).toBe(live[0]);
  });

  test('never caches unconfigured results and explicit invalidation drops configured entries', () => {
    const now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const first = environmentTransport('development');
    for (let index = 0; index < UTS_ENVIRONMENT_TRANSPORT_CACHE_MAX_ENTRIES + 2; index++) {
      expect(utsEnvironmentTransportFor(null, LOCAL_STS_ISSUER).status).toBe('unconfigured');
      expect(utsEnvironmentTransportFor('development', STS_ISSUERS.production).status).toBe(
        'unconfigured'
      );
    }
    expect(environmentTransport('development')).toBe(first);

    invalidateUtsEnvironmentTransportCache();
    expect(environmentTransport('development')).not.toBe(first);
  });
});
