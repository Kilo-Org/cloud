jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceToken: jest.fn(),
  stsServiceTokenFrom: jest.fn(),
}));

import { afterEach, describe, expect, test } from '@jest/globals';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  UTS_ENDPOINTS,
  UTS_FEED_AUDIENCE,
  UTS_FEED_HEAD_PATH,
  UTS_FEED_READ_SCOPE,
  UTS_JWKS_PATH,
  KILO_EXTENSION_CLIENT_ID,
  KILO_MOBILE_CLIENT_ID,
  KILO_API_RUNTIME_ORGANIZATION_MODELS_SCOPE,
  utsScopeEntry,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stsServiceToken, stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { KILO_API_UTS_SCOPES } from './kilo-api-bearer';
import { kiloApiUtsTransport } from './kilo-api-uts-transport';
import { UTS_PAT_ACCEPT_ENV, utsPatAcceptEnabled, utsPatConfig } from './uts-pat-verification';
import {
  utsDeploymentEnvironment,
  utsEnvironmentTransportFor,
  workloadFeedFetch,
} from './uts-environment-transport';

const readToken = jest.mocked(stsServiceToken);
const readTokenFrom = jest.mocked(stsServiceTokenFrom);
const FEED_TOKEN = 'synthetic-feed-token';

function environmentTransport(environment: UtsEnvironment) {
  // Local development reads staging STS, as the transport does.
  const config = utsEnvironmentTransportFor(
    environment,
    STS_ISSUERS[environment === 'production' ? 'production' : 'staging']
  );
  if (config.status !== 'configured') throw new Error(config.reason);
  return config.transport;
}

afterEach(() => {
  readToken.mockReset();
  readTokenFrom.mockReset();
  jest.restoreAllMocks();
});

describe('UTS deployment selection', () => {
  test.each([
    [{ VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' }, 'production'],
    [{ VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' }, 'staging'],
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

  test.each(['', STS_ISSUERS.production, 'http://sts.localhost.test'])(
    'refuses a development feed transport with noncanonical STS issuer %s',
    stsUrl => {
      expect(utsEnvironmentTransportFor('development', stsUrl).status).toBe('unconfigured');
    }
  );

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
    const config = utsEnvironmentTransportFor('development', STS_ISSUERS.staging);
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

  test.each(Object.values(KILO_API_UTS_SCOPES))('uses the owner entry for %s', scope => {
    const entry = utsScopeEntry(scope);
    expect(entry?.audience).toBe('kilo-api');
    if (
      scope === KILO_API_UTS_SCOPES.deliveryManage ||
      scope === KILO_API_UTS_SCOPES.cloudAgentSessionHistoryHydrate
    ) {
      // Mobile-only authorities: no CLI or extension client is named.
      expect(entry?.allowedClients).toEqual([KILO_MOBILE_CLIENT_ID]);
    } else {
      expect(
        entry?.allowedClients.some(
          client => client === 'kilo-cli' || client === KILO_EXTENSION_CLIENT_ID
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
    // not name it. `kilo-api:notifications.read` is a CLI-only scope.
    expect(utsScopeEntry(KILO_API_UTS_SCOPES.notificationsRead)?.allowedClients).toEqual([
      'kilo-cli',
    ]);
  });
});

describe('authenticated feed transport', () => {
  test.each([
    ['development', 'staging'],
    ['staging', 'staging'],
    ['production', 'production'],
  ] as const)('%s uses the owner workload token minted from %s', async (env, stsEnvironment) => {
    readToken.mockResolvedValue(FEED_TOKEN);
    const fetcher = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('signed-head'));
    const transport = environmentTransport(env);
    const signal = new AbortController().signal;

    await expect(transport.revocation.head(signal)).resolves.toBe('signed-head');
    expect(readToken).toHaveBeenCalledWith(stsEnvironment, {
      audience: UTS_FEED_AUDIENCE,
      scope: UTS_FEED_READ_SCOPE,
    });
    expect(fetcher).toHaveBeenCalledWith(`${UTS_ENDPOINTS[env].feedOrigin}${UTS_FEED_HEAD_PATH}`, {
      signal,
      headers: { accept: 'application/jwt', authorization: `Bearer ${FEED_TOKEN}` },
      redirect: 'manual',
      cache: 'no-store',
    });
  });

  test('a refused workload token does not retry without authorization', async () => {
    readToken.mockRejectedValue(new Error('scope not granted'));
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
    readToken.mockReturnValueOnce(token.promise).mockResolvedValue(FEED_TOKEN);
    const transport = environmentTransport('development');
    const background: Promise<unknown>[] = [];
    const waitUntil = (job: Promise<unknown>) => {
      background.push(job);
    };

    transport.prewarmFeedToken(waitUntil);
    transport.prewarmFeedToken(waitUntil);
    expect(readToken).toHaveBeenCalledTimes(1);
    token.reject(new Error('scope not granted'));
    await Promise.all(background);
    transport.prewarmFeedToken(waitUntil);
    expect(readToken).toHaveBeenCalledTimes(2);
    await Promise.all(background);
  });
});

describe('the PAT lookup client and the receiver admission', () => {
  const original = process.env[UTS_PAT_ACCEPT_ENV];

  afterEach(() => {
    if (original === undefined) delete process.env[UTS_PAT_ACCEPT_ENV];
    else process.env[UTS_PAT_ACCEPT_ENV] = original;
  });

  test('ships the client while the receiver admits no PAT until its own selector says so', () => {
    const transport = environmentTransport('development');
    // The client is part of the deployment unconditionally and does no I/O until it is used.
    expect(transport.patLookup).not.toBeNull();
    // Only the exact value admits PATs; nothing else does, and no value is the default.
    expect(utsPatAcceptEnabled({})).toBe(false);
    expect(utsPatAcceptEnabled({ [UTS_PAT_ACCEPT_ENV]: 'off' })).toBe(false);
    expect(utsPatAcceptEnabled({ [UTS_PAT_ACCEPT_ENV]: 'on' })).toBe(true);
    expect(utsPatConfig(transport.patLookup, 'web', false)).toBeNull();
    expect(utsPatConfig(transport.patLookup, 'web', true)).toMatchObject({ workload: 'web' });
  });

  test('gives no receiver a PAT port when the deployment binds no lookup', () => {
    const transport = utsEnvironmentTransportFor('development', STS_ISSUERS.staging, null);
    expect(transport.status).toBe('configured');
    if (transport.status !== 'configured') return;
    expect(utsPatConfig(transport.transport.patLookup, 'web', true)).toBeNull();
  });
});
