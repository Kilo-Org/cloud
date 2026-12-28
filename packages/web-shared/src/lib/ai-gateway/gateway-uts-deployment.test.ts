import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  BENCHMARK_BOT,
  KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
  UTS_FEED_HTTPS_WORKLOADS,
} from '@kilocode/uts-contracts';
import { createVerifier } from '@kilocode/verify';
import { gatewayUtsDeployment } from '@kilocode/web-shared/lib/ai-gateway/gateway-uts-deployment';
import type * as BotCatalogAuthModule from './handlers/bot-catalog-auth';
import type * as UtsEnvironmentTransportModule from '@kilocode/web-shared/lib/user/uts-environment-transport';
import {
  utsEnvironmentTransport,
  utsEnvironmentTransportFor,
  type UtsEnvironmentTransportConfig,
} from '@kilocode/web-shared/lib/user/uts-environment-transport';

jest.mock('@kilocode/web-shared/lib/user/uts-environment-transport', () => {
  const actual = jest.requireActual<typeof UtsEnvironmentTransportModule>(
    '@kilocode/web-shared/lib/user/uts-environment-transport'
  );
  return { ...actual, utsEnvironmentTransport: jest.fn() };
});

jest.mock('@kilocode/verify', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/verify'),
  createVerifier: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));

const productionConfig = utsEnvironmentTransportFor('production', STS_ISSUERS.production);
if (productionConfig.status !== 'configured') {
  throw new Error('production UTS transport must be configured for these tests');
}

function productionTransport() {
  if (productionConfig.status !== 'configured') {
    throw new Error('production UTS transport must be configured for these tests');
  }
  return productionConfig.transport;
}

function useTransport(config: UtsEnvironmentTransportConfig) {
  jest.mocked(utsEnvironmentTransport).mockReturnValue(config);
}

function bearerFor(claims: Record<string, unknown>) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `Bearer ${header}.${payload}.signature`;
}

async function loadAuthorizeBotCatalog(configure?: () => Promise<void>) {
  let authorize: typeof BotCatalogAuthModule.authorizeBotCatalog | undefined;
  await jest.isolateModulesAsync(async () => {
    await configure?.();
    ({ authorizeBotCatalog: authorize } =
      await import('@kilocode/web-shared/lib/ai-gateway/handlers/bot-catalog-auth'));
  });
  if (!authorize) throw new Error('bot catalog auth module did not load');
  return authorize;
}

describe('gatewayUtsDeployment', () => {
  beforeEach(() => {
    jest.mocked(utsEnvironmentTransport).mockReset();
    useTransport(productionConfig);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('defaults to the gateway audience', () => {
    expect(gatewayUtsDeployment()?.resource).toBe('https://ai-gateway.kilo.ai');
  });

  test('resolves the resource origin of an explicit audience', () => {
    expect(gatewayUtsDeployment(KILO_API_AUDIENCE)?.resource).toBe('https://app.kilo.ai');
    expect(gatewayUtsDeployment(KILO_GATEWAY_AUDIENCE)?.resource).toBe(
      'https://ai-gateway.kilo.ai'
    );
  });

  test('returns null for an audience with no resource origin in the environment', () => {
    expect(gatewayUtsDeployment('unknown-audience')).toBeNull();
  });

  test('returns null when the UTS transport is unconfigured', () => {
    useTransport({ status: 'unconfigured', reason: 'test' });
    expect(gatewayUtsDeployment()).toBeNull();
  });

  test('returns null when ai-gateway is not an HTTPS feed workload in the environment', () => {
    const workloads = UTS_FEED_HTTPS_WORKLOADS as unknown as Record<
      'production' | 'development',
      readonly string[]
    >;
    const original = workloads.production;
    workloads.production = ['web'];
    try {
      expect(gatewayUtsDeployment(KILO_GATEWAY_AUDIENCE)).toBeNull();
      expect(gatewayUtsDeployment(KILO_API_AUDIENCE)).toBeNull();
    } finally {
      workloads.production = original;
    }
  });
});

describe('authorizeBotCatalog UTS deployment delegation', () => {
  beforeEach(() => {
    jest.mocked(utsEnvironmentTransport).mockReset();
    jest.mocked(createVerifier).mockReset();
    useTransport(productionConfig);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('builds the gateway verifier from gatewayUtsDeployment for the gateway audience', async () => {
    const verify = jest.fn(async () => ({
      ok: false as const,
      status: 401,
      error: 'invalid_token',
      headers: {},
    }));
    jest.mocked(createVerifier).mockReturnValue({ verify } as never);
    const authorizeBotCatalog = await loadAuthorizeBotCatalog();
    const transport = productionTransport();

    const result = await authorizeBotCatalog(
      new Request('https://example.test/api/gateway', {
        headers: { authorization: bearerFor({ client_id: BENCHMARK_BOT.workload }) },
      }),
      { kind: 'gateway' }
    );

    expect(result).toEqual(
      expect.objectContaining({
        kind: 'refused',
        response: expect.objectContaining({ status: 401 }),
      })
    );
    expect(createVerifier).toHaveBeenCalledTimes(1);
    expect(createVerifier).toHaveBeenCalledWith({
      audience: KILO_GATEWAY_AUDIENCE,
      environment: 'production',
      resourceMetadataUrl: 'https://ai-gateway.kilo.ai/.well-known/oauth-protected-resource',
      uts: {
        issuer: transport.issuer,
        jwks: transport.jwks,
        revocation: transport.revocation,
        bootstrap: transport.bootstrap,
        scopeRegistry: transport.scopeRegistry,
      },
    });
  });

  test('builds the organization verifier from gatewayUtsDeployment for the API audience', async () => {
    const verify = jest.fn(async () => ({
      ok: false as const,
      status: 401,
      error: 'invalid_token',
      headers: {},
    }));
    jest.mocked(createVerifier).mockReturnValue({ verify } as never);
    const authorizeBotCatalog = await loadAuthorizeBotCatalog();
    const transport = productionTransport();

    const result = await authorizeBotCatalog(
      new Request('https://example.test/api/v1/models', {
        headers: { authorization: bearerFor({ client_id: BENCHMARK_BOT.workload }) },
      }),
      { kind: 'organization', organizationId: BENCHMARK_BOT.organizationId }
    );

    expect(result).toEqual(
      expect.objectContaining({
        kind: 'refused',
        response: expect.objectContaining({ status: 401 }),
      })
    );
    expect(createVerifier).toHaveBeenCalledTimes(1);
    expect(createVerifier).toHaveBeenCalledWith({
      audience: KILO_API_AUDIENCE,
      environment: 'production',
      resourceMetadataUrl: 'https://app.kilo.ai/.well-known/oauth-protected-resource',
      uts: {
        issuer: transport.issuer,
        jwks: transport.jwks,
        revocation: transport.revocation,
        bootstrap: transport.bootstrap,
        scopeRegistry: transport.scopeRegistry,
      },
    });
  });

  test('refuses with 503 and Retry-After when gatewayUtsDeployment returns null', async () => {
    const authorizeBotCatalog = await loadAuthorizeBotCatalog();
    useTransport({ status: 'unconfigured', reason: 'test' });

    const result = await authorizeBotCatalog(
      new Request('https://example.test/api/gateway', {
        headers: { authorization: bearerFor({ client_id: BENCHMARK_BOT.workload }) },
      }),
      { kind: 'gateway' }
    );

    expect(createVerifier).not.toHaveBeenCalled();
    expect(result.kind).toBe('refused');
    if (result.kind !== 'refused') return;
    expect(result.response.status).toBe(503);
    expect(result.response.headers.get('retry-after')).toBe('60');
    await expect(result.response.json()).resolves.toEqual({ error: 'temporarily_unavailable' });
  });

  test('refuses with 503 when ai-gateway is excluded from the HTTPS feed workloads', async () => {
    const authorizeBotCatalog = await loadAuthorizeBotCatalog(async () => {
      const contracts = await import('@kilocode/uts-contracts');
      const workloads = contracts.UTS_FEED_HTTPS_WORKLOADS as unknown as Record<
        'production' | 'development',
        readonly string[]
      >;
      workloads.production = ['web'];
    });

    const result = await authorizeBotCatalog(
      new Request('https://example.test/api/gateway', {
        headers: { authorization: bearerFor({ client_id: BENCHMARK_BOT.workload }) },
      }),
      { kind: 'gateway' }
    );

    expect(createVerifier).not.toHaveBeenCalled();
    expect(result.kind).toBe('refused');
    if (result.kind !== 'refused') return;
    expect(result.response.status).toBe(503);
    expect(result.response.headers.get('retry-after')).toBe('60');
  });
});
