import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ } from '@kilocode/sts-contracts';
import { clearGatewayModelPolicyCache, deniedGatewayModelIds } from './gateway-model-policy';
import { stsBinding } from './test-support/sts-bundle';

const fetchMock = vi.fn<typeof fetch>();

const env = {
  INTERNAL_API_SECRET_PROD: { get: async () => 'internal-secret' },
  STS: stsBinding({ INTERNAL_API_SECRET: 'internal-secret' }),
  KILO_AI_GATEWAY_BASE_URL: 'https://gateway.example.test',
} as unknown as Env;

const request = {
  organizationId: '11111111-1111-4111-8111-111111111111',
  userId: 'user-1',
  modelIds: ['anthropic/claude-sonnet-4.6'],
};

function deniedModelIdsAnswer(deniedModelIds: string[]): Response {
  return Response.json({ deniedModelIds });
}

beforeEach(() => {
  clearGatewayModelPolicyCache();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('keeps the configured legacy bearer until the sender selects STS', async () => {
  fetchMock.mockResolvedValueOnce(deniedModelIdsAnswer([]));
  await expect(deniedGatewayModelIds(env, request)).resolves.toEqual([]);
  expect(fetchMock.mock.calls[0]?.[0]).toEqual(
    new URL('https://gateway.example.test/api/v1/internal/auto-routing/denied-models')
  );
  expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(
    'Bearer internal-secret'
  );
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
    ...env,
    KILO_AI_GATEWAY_BASE_URL: 'https://ai-gateway.kilo.ai' as const,
    INTERNAL_API_SECRET_PROD: { get: legacy },
    AUTO_ROUTING_DENIED_MODELS_SENDER_AUTH: 'sts',
    STS: { ...stsBinding({ INTERNAL_API_SECRET: 'internal-secret' }), mintTokens },
  };
  return { selected, legacy, mintTokens };
}

it('pins production to STS even when the raw switch says legacy', async () => {
  const legacy = vi.fn(async () => 'unused');
  const mintTokens = vi.fn(async () => ({
    status: 'ok' as const,
    tokens: [
      {
        ...STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ,
        status: 'issued' as const,
        token: 'production-token',
        jti: 'production-id',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      },
    ],
  }));
  const selected = {
    ...env,
    KILO_AI_GATEWAY_BASE_URL: 'https://ai-gateway.kilo.ai' as const,
    STS_ENVIRONMENT: 'production',
    AUTO_ROUTING_DENIED_MODELS_SENDER_AUTH: 'legacy',
    INTERNAL_API_SECRET_PROD: { get: legacy },
    STS: { ...stsBinding({ INTERNAL_API_SECRET: 'internal-secret' }), mintTokens },
  };
  fetchMock.mockResolvedValueOnce(deniedModelIdsAnswer([]));
  await expect(deniedGatewayModelIds(selected, request)).resolves.toEqual([]);
  expect(mintTokens).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
  const [url, init] = fetchMock.mock.calls[0] ?? [];
  expect(url).toEqual(
    new URL('https://ai-gateway.kilo.ai/api/v1/internal/auto-routing/denied-models')
  );
  expect(init?.redirect).toBe('manual');
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer production-token');
});

it('reuses the scoped token across Gateway requests without reading the legacy secret', async () => {
  const { selected, legacy, mintTokens } = gatewayStsEnv();
  fetchMock.mockImplementation(async () => deniedModelIdsAnswer(['fixture/model']));
  await expect(deniedGatewayModelIds(selected, request)).resolves.toEqual(['fixture/model']);
  await expect(deniedGatewayModelIds(selected, { ...request, userId: 'user-2' })).resolves.toEqual([
    'fixture/model',
  ]);
  expect(mintTokens).toHaveBeenCalledTimes(1);
  expect(mintTokens).toHaveBeenCalledWith({
    tokens: [STS_AI_GATEWAY_AUTO_ROUTING_DENIED_MODELS_READ],
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  for (const [url, init] of fetchMock.mock.calls) {
    expect(url).toEqual(
      new URL('https://ai-gateway.kilo.ai/api/v1/internal/auto-routing/denied-models')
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
  await expect(deniedGatewayModelIds(selected, request)).resolves.toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]?.[0]).toEqual(
    new URL('https://ai-gateway.kilo.ai/api/v1/internal/auto-routing/denied-models')
  );
  expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe('manual');
  expect(legacy).not.toHaveBeenCalled();
});

it.each([
  'https://ai-gateway.kilo.ai.example.test',
  'http://ai-gateway.kilo.ai',
  'https://fixture@ai-gateway.kilo.ai',
])('does not mint or send an STS token to %s', async origin => {
  const mintTokens = vi.fn();
  const selected = {
    ...env,
    KILO_AI_GATEWAY_BASE_URL: origin as Env['KILO_AI_GATEWAY_BASE_URL'],
    AUTO_ROUTING_DENIED_MODELS_SENDER_AUTH: 'sts',
    STS: { ...stsBinding({ INTERNAL_API_SECRET: 'internal-secret' }), mintTokens },
  };
  await expect(deniedGatewayModelIds(selected, request)).resolves.toBeNull();
  expect(mintTokens).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('fails closed without a credential transport when STS is not bound', async () => {
  const selected = {
    ...env,
    KILO_AI_GATEWAY_BASE_URL: 'https://ai-gateway.kilo.ai' as const,
    AUTO_ROUTING_DENIED_MODELS_SENDER_AUTH: 'sts',
    STS: undefined,
  };
  await expect(deniedGatewayModelIds(selected, request)).resolves.toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

describe('gateway model policy cache', () => {
  it('caches personal denials only for the user, payer context, and candidate set', async () => {
    const personal = { ...request, organizationId: null };
    const denied = personal.modelIds;
    fetchMock.mockResolvedValueOnce(deniedModelIdsAnswer(denied));
    fetchMock.mockImplementation(async () => deniedModelIdsAnswer([]));

    expect(await deniedGatewayModelIds(env, personal)).toEqual(denied);
    expect(await deniedGatewayModelIds(env, request)).toEqual([]);
    expect(await deniedGatewayModelIds(env, { ...personal, userId: 'user-2' })).toEqual([]);
    expect(
      await deniedGatewayModelIds(env, { ...personal, modelIds: ['openai/another-model'] })
    ).toEqual([]);
    expect(await deniedGatewayModelIds(env, personal)).toEqual(denied);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('keeps the answer the later lookup produced when an earlier one finishes last', async () => {
    const earlier = Promise.withResolvers<Response>();
    fetchMock.mockImplementationOnce(() => earlier.promise);
    fetchMock.mockImplementationOnce(async () => deniedModelIdsAnswer(['openai/newer']));

    const slow = deniedGatewayModelIds(env, request);
    expect(await deniedGatewayModelIds(env, request)).toEqual(['openai/newer']);
    earlier.resolve(deniedModelIdsAnswer(['openai/older']));
    expect(await slow).toEqual(['openai/older']);

    // The cached answer is the one the later lookup produced, and it is served without a lookup.
    expect(await deniedGatewayModelIds(env, request)).toEqual(['openai/newer']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('expires the cached answer from when the lookup started, not from when it finished', async () => {
    let clock = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const held = Promise.withResolvers<Response>();
    fetchMock.mockImplementationOnce(() => held.promise);
    fetchMock.mockImplementationOnce(async () => deniedModelIdsAnswer([]));

    const slow = deniedGatewayModelIds(env, request);
    // The gateway answers 59 s after the lookup started, so a finish-based TTL would hold the answer
    // for another 60 s from here.
    clock += 59_000;
    held.resolve(deniedModelIdsAnswer(['openai/denied']));
    expect(await slow).toEqual(['openai/denied']);

    clock += 2_000;
    expect(await deniedGatewayModelIds(env, request)).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
