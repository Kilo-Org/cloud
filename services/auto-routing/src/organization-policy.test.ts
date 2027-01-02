import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ } from '@kilocode/sts-contracts';
import type * as UtsContracts from '@kilocode/uts-contracts';
import { KILO_GATEWAY_AUDIENCE, resourceOriginOf } from '@kilocode/uts-contracts';
import { clearOrganizationPolicyCache, organizationRoutingPolicy } from './organization-policy';
import { parseTraceContext, runWithTraceContext } from './trace';
import { stsBinding } from './test-support/sts-bundle';

// Use a synthetic origin distinct from any historical literal so the tests fail if production
// stops resolving the gateway origin from the shared OAuth origin table.
vi.mock('@kilocode/uts-contracts', async importOriginal => {
  const actual = await importOriginal<typeof UtsContracts>();
  return {
    ...actual,
    resourceOriginOf: (
      environment: Parameters<typeof actual.resourceOriginOf>[0],
      audience: string
    ) =>
      environment === 'production' && audience === actual.KILO_GATEWAY_AUDIENCE
        ? 'https://canonical-gateway.example.test'
        : actual.resourceOriginOf(environment, audience),
  };
});

const fetchMock = vi.fn<typeof fetch>();
const PRODUCTION_GATEWAY_ORIGIN = resourceOriginOf('production', KILO_GATEWAY_AUDIENCE);
if (PRODUCTION_GATEWAY_ORIGIN === null) {
  throw new Error('UTS_RESOURCE_ORIGINS names no production AI gateway origin');
}

const env = {
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
  INTERNAL_API_SECRET_PROD: { get: async () => 'internal-secret' },
  STS: stsBinding({ INTERNAL_API_SECRET: 'internal-secret' }),
  KILO_AI_GATEWAY_BASE_URL: 'https://gateway.example.test',
} as unknown as Env;

const request = {
  organizationId: 'org-1',
  userId: 'user-1',
  modelIds: ['anthropic/claude-sonnet-4.6'],
};

function deniedModelIdsAnswer(deniedModelIds: string[]): Response {
  return Response.json({ deniedModelIds });
}

function requestBody(init?: Parameters<typeof fetch>[1]): {
  organizationId: string;
  modelIds: string[];
} {
  const body = init?.body;
  if (typeof body !== 'string') throw new Error('expected a JSON string request body');
  return JSON.parse(body) as { organizationId: string; modelIds: string[] };
}

beforeEach(() => {
  clearOrganizationPolicyCache();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('uses the legacy bearer in local development', async () => {
  fetchMock.mockResolvedValueOnce(deniedModelIdsAnswer([]));
  await expect(organizationRoutingPolicy(env, request)).resolves.toEqual({ deniedModelIds: [] });
  expect(fetchMock.mock.calls[0]?.[0]).toEqual(
    new URL('https://gateway.example.test/api/v1/internal/auto-routing/denied-models')
  );
  expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(
    'Bearer internal-secret'
  );
});

it('propagates the ambient trace context through denied-models retries', async () => {
  const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const tracestate = 'congo=t61rcWkgMzE';
  const context = parseTraceContext(new Headers({ traceparent, tracestate }));
  fetchMock.mockRejectedValueOnce(new Error('transient network failure'));
  fetchMock.mockResolvedValueOnce(deniedModelIdsAnswer(['fixture/model']));

  await expect(
    runWithTraceContext(context, () => organizationRoutingPolicy(env, request))
  ).resolves.toEqual({ deniedModelIds: ['fixture/model'] });

  expect(fetchMock).toHaveBeenCalledTimes(2);
  for (const [, init] of fetchMock.mock.calls) {
    const headers = new Headers(init?.headers);
    expect(headers.get('traceparent')).toBe(traceparent);
    expect(headers.get('tracestate')).toBe(tracestate);
    expect(headers.get('authorization')).toBe('Bearer internal-secret');
    expect(headers.get('content-type')).toBe('application/json');
  }
});

it('omits trace headers when no trace context is active', async () => {
  fetchMock.mockResolvedValueOnce(deniedModelIdsAnswer([]));
  await organizationRoutingPolicy(env, request);
  const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
  expect(headers.get('traceparent')).toBeNull();
  expect(headers.get('tracestate')).toBeNull();
});

function gatewayStsEnv() {
  const legacy = vi.fn(async () => 'unused');
  const mintTokens = vi.fn(async () => ({
    status: 'ok' as const,
    tokens: [
      {
        ...STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ,
        status: 'issued' as const,
        token: 'fixture-token',
        jti: 'fixture-id',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      },
    ],
  }));
  const selected = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    ...env,
    KILO_AI_GATEWAY_BASE_URL: PRODUCTION_GATEWAY_ORIGIN as Env['KILO_AI_GATEWAY_BASE_URL'],
    INTERNAL_API_SECRET_PROD: { get: legacy },
    STS_ENVIRONMENT: 'production',
    STS: { ...stsBinding({ INTERNAL_API_SECRET: 'internal-secret' }), mintTokens },
  };
  return { selected, legacy, mintTokens };
}

it('reuses the scoped token across Gateway requests without reading the legacy secret', async () => {
  const { selected, legacy, mintTokens } = gatewayStsEnv();
  fetchMock.mockImplementation(async () => deniedModelIdsAnswer(['fixture/model']));
  await expect(organizationRoutingPolicy(selected, request)).resolves.toEqual({
    deniedModelIds: ['fixture/model'],
  });
  await expect(
    organizationRoutingPolicy(selected, { ...request, userId: 'user-2' })
  ).resolves.toEqual({ deniedModelIds: ['fixture/model'] });
  expect(mintTokens).toHaveBeenCalledTimes(1);
  expect(mintTokens).toHaveBeenCalledWith(
    {
      tokens: [STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ],
    },
    expect.any(String)
  );
  expect(fetchMock).toHaveBeenCalledTimes(2);
  for (const [url, init] of fetchMock.mock.calls) {
    expect(url).toEqual(
      new URL(`${PRODUCTION_GATEWAY_ORIGIN}/api/v1/internal/auto-routing/denied-models`)
    );
    expect(init?.redirect).toBe('manual');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-token');
  }
  expect(legacy).not.toHaveBeenCalled();
});

it('rejects a Gateway redirect without following it or trying the legacy secret', async () => {
  const { selected, legacy } = gatewayStsEnv();
  fetchMock.mockResolvedValueOnce(
    Response.json(
      { deniedModelIds: ['fixture/model'] },
      { status: 307, headers: { location: 'https://redirect.example.test/elsewhere' } }
    )
  );
  await expect(organizationRoutingPolicy(selected, request)).resolves.toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]?.[0]).toEqual(
    new URL(`${PRODUCTION_GATEWAY_ORIGIN}/api/v1/internal/auto-routing/denied-models`)
  );
  expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe('manual');
  expect(legacy).not.toHaveBeenCalled();
});

const productionGatewayHost = new URL(PRODUCTION_GATEWAY_ORIGIN).host;
const productionGatewayScheme = new URL(PRODUCTION_GATEWAY_ORIGIN).protocol;
it.each([
  `${PRODUCTION_GATEWAY_ORIGIN}.example.test`,
  `${productionGatewayScheme === 'https:' ? 'http:' : 'https:'}//${productionGatewayHost}`,
  `https://fixture@${productionGatewayHost}`,
])('does not mint or send an STS token to %s', async origin => {
  const mintTokens = vi.fn();
  const selected = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    ...env,
    KILO_AI_GATEWAY_BASE_URL: origin as Env['KILO_AI_GATEWAY_BASE_URL'],
    STS_ENVIRONMENT: 'production',
    STS: { ...stsBinding({ INTERNAL_API_SECRET: 'internal-secret' }), mintTokens },
  };
  await expect(organizationRoutingPolicy(selected, request)).resolves.toBeNull();
  expect(mintTokens).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('fails closed without a credential transport when STS is not bound', async () => {
  const selected = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    ...env,
    KILO_AI_GATEWAY_BASE_URL: PRODUCTION_GATEWAY_ORIGIN as Env['KILO_AI_GATEWAY_BASE_URL'],
    STS_ENVIRONMENT: 'production',
    STS: undefined,
  };
  await expect(organizationRoutingPolicy(selected, request)).resolves.toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

describe('organization policy cache', () => {
  it('keeps the answer the later lookup produced when an earlier one finishes last', async () => {
    const earlier = Promise.withResolvers<Response>();
    fetchMock.mockImplementationOnce(() => earlier.promise);
    fetchMock.mockImplementationOnce(async () => deniedModelIdsAnswer(['openai/newer']));

    const slow = organizationRoutingPolicy(env, request);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    // Invalidation starts a legitimate independent lookup for the same policy identity.
    clearOrganizationPolicyCache();
    expect(await organizationRoutingPolicy(env, request)).toEqual({
      deniedModelIds: ['openai/newer'],
    });
    earlier.resolve(deniedModelIdsAnswer(['openai/older']));
    expect(await slow).toEqual({ deniedModelIds: ['openai/older'] });

    // The cached answer is the one the later lookup produced, and it is served without a lookup.
    expect(await organizationRoutingPolicy(env, request)).toEqual({
      deniedModelIds: ['openai/newer'],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('expires the cached answer from when the lookup started, not from when it finished', async () => {
    let clock = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const held = Promise.withResolvers<Response>();
    fetchMock.mockImplementationOnce(() => held.promise);
    fetchMock.mockImplementationOnce(async () => deniedModelIdsAnswer([]));

    const slow = organizationRoutingPolicy(env, request);
    // The gateway answers 59 s after the lookup started, so a finish-based TTL would hold the answer
    // for another 60 s from here.
    clock += 59_000;
    held.resolve(deniedModelIdsAnswer(['openai/denied']));
    expect(await slow).toEqual({ deniedModelIds: ['openai/denied'] });

    clock += 2_000;
    expect(await organizationRoutingPolicy(env, request)).toEqual({ deniedModelIds: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent misses after normalizing model ids', async () => {
    const held = Promise.withResolvers<Response>();
    fetchMock.mockImplementationOnce(() => held.promise);
    const first = organizationRoutingPolicy(env, {
      ...request,
      modelIds: ['openai/newer', 'anthropic/claude-sonnet-4.6', 'openai/newer'],
    });
    const second = organizationRoutingPolicy(env, {
      ...request,
      modelIds: ['anthropic/claude-sonnet-4.6', 'openai/newer'],
    });
    held.resolve(deniedModelIdsAnswer(['openai/newer']));

    await expect(Promise.all([first, second])).resolves.toEqual([
      { deniedModelIds: ['openai/newer'] },
      { deniedModelIds: ['openai/newer'] },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(requestBody(fetchMock.mock.calls[0]?.[1]).modelIds).toEqual([
      'anthropic/claude-sonnet-4.6',
      'openai/newer',
    ]);
  });

  it('does not share lookups between different identities or gateway environments', async () => {
    const held = [
      Promise.withResolvers<Response>(),
      Promise.withResolvers<Response>(),
      Promise.withResolvers<Response>(),
    ];
    fetchMock
      .mockImplementationOnce(() => held[0]!.promise)
      .mockImplementationOnce(() => held[1]!.promise)
      .mockImplementationOnce(() => held[2]!.promise);

    const first = organizationRoutingPolicy(env, request);
    const second = organizationRoutingPolicy(env, { ...request, userId: 'user-2' });
    const third = organizationRoutingPolicy({ ...env, STS_ENVIRONMENT: 'staging' }, request);
    held[0]!.resolve(deniedModelIdsAnswer(['first']));
    held[1]!.resolve(deniedModelIdsAnswer(['second']));
    held[2]!.resolve(deniedModelIdsAnswer(['third']));

    await expect(Promise.all([first, second, third])).resolves.toEqual([
      { deniedModelIds: ['first'] },
      { deniedModelIds: ['second'] },
      { deniedModelIds: ['third'] },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('shares a retry sequence with joiners', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(deniedModelIdsAnswer(['fixture/model']));

    const first = organizationRoutingPolicy(env, request);
    const second = organizationRoutingPolicy(env, request);
    await expect(Promise.all([first, second])).resolves.toEqual([
      { deniedModelIds: ['fixture/model'] },
      { deniedModelIds: ['fixture/model'] },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('shares a completed failure with joiners but does not cache it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockRejectedValue(new Error('gateway unavailable'));

    const first = organizationRoutingPolicy(env, request);
    const second = organizationRoutingPolicy(env, request);
    await expect(Promise.all([first, second])).resolves.toEqual([null, null]);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(deniedModelIdsAnswer(['fixture/model']));
    await expect(organizationRoutingPolicy(env, request)).resolves.toEqual({
      deniedModelIds: ['fixture/model'],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('runs the lookup on the originating context and wakes joiners from shared state', async () => {
    const held = Promise.withResolvers<Response>();
    fetchMock.mockImplementationOnce(() => held.promise);
    const ownerWaitUntil = vi.fn();
    const joinerWaitUntil = vi.fn();
    const owner = organizationRoutingPolicy(env, request, { waitUntil: ownerWaitUntil });
    const joiner = organizationRoutingPolicy(env, request, { waitUntil: joinerWaitUntil });

    expect(ownerWaitUntil).toHaveBeenCalledTimes(1);
    expect(joinerWaitUntil).not.toHaveBeenCalled();
    held.resolve(deniedModelIdsAnswer(['fixture/model']));
    await expect(Promise.all([owner, joiner])).resolves.toEqual([
      { deniedModelIds: ['fixture/model'] },
      { deniedModelIds: ['fixture/model'] },
    ]);
    await ownerWaitUntil.mock.calls[0]?.[0];
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('expires a stalled flight, releases joiners, and never caches its late answer', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const held = Promise.withResolvers<Response>();
    fetchMock.mockImplementationOnce(() => held.promise);
    fetchMock.mockResolvedValueOnce(deniedModelIdsAnswer(['fresh']));

    const owner = organizationRoutingPolicy(env, request);
    const joiner = organizationRoutingPolicy(env, request);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(owner).resolves.toBeNull();
    await expect(joiner).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    held.resolve(deniedModelIdsAnswer(['late']));
    await vi.advanceTimersByTimeAsync(0);
    await expect(organizationRoutingPolicy(env, request)).resolves.toEqual({
      deniedModelIds: ['fresh'],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('prevents an invalidated late lookup from caching or removing a replacement flight', async () => {
    const older = Promise.withResolvers<Response>();
    const replacement = Promise.withResolvers<Response>();
    fetchMock.mockImplementationOnce(() => older.promise);
    fetchMock.mockImplementationOnce(() => replacement.promise);

    const oldLookup = organizationRoutingPolicy(env, request);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    clearOrganizationPolicyCache();
    const replacementLookup = organizationRoutingPolicy(env, request);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    older.resolve(deniedModelIdsAnswer(['older']));
    await expect(oldLookup).resolves.toEqual({ deniedModelIds: ['older'] });

    // The replacement is still shared, and the late answer did not populate the cache.
    const joiner = organizationRoutingPolicy(env, request);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    replacement.resolve(deniedModelIdsAnswer(['newer']));
    await expect(Promise.all([replacementLookup, joiner])).resolves.toEqual([
      { deniedModelIds: ['newer'] },
      { deniedModelIds: ['newer'] },
    ]);

    clearOrganizationPolicyCache();
    fetchMock.mockResolvedValueOnce(deniedModelIdsAnswer(['after-clear']));
    await expect(organizationRoutingPolicy(env, request)).resolves.toEqual({
      deniedModelIds: ['after-clear'],
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('performs an independent lookup when the in-flight registry is full', async () => {
    const first = Promise.withResolvers<Response>();
    const rest = Promise.withResolvers<void>();
    fetchMock.mockImplementation((_url, init) => {
      const body = requestBody(init);
      if (body.organizationId === 'org-target') {
        return Promise.resolve(deniedModelIdsAnswer(['target']));
      }
      if (body.organizationId === 'org-0') return first.promise;
      return rest.promise.then(() => deniedModelIdsAnswer([]));
    });

    const fill = Array.from({ length: 256 }, (_, index) =>
      organizationRoutingPolicy(env, { ...request, organizationId: `org-${index}` })
    );
    await expect(
      organizationRoutingPolicy(env, { ...request, organizationId: 'org-target' })
    ).resolves.toEqual({ deniedModelIds: ['target'] });

    const joined = organizationRoutingPolicy(env, { ...request, organizationId: 'org-0' });
    first.resolve(deniedModelIdsAnswer(['zero']));
    await expect(Promise.all([fill[0], joined])).resolves.toEqual([
      { deniedModelIds: ['zero'] },
      { deniedModelIds: ['zero'] },
    ]);
    rest.resolve();
    await Promise.all(fill);

    const fetchCallsFor = (organizationId: string) =>
      fetchMock.mock.calls.filter(([, init]) => requestBody(init).organizationId === organizationId)
        .length;
    expect(fetchCallsFor('org-0')).toBe(1);
    expect(fetchCallsFor('org-target')).toBe(1);
  });
});
