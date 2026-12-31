// @jest-needs-db
import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import type { getProvider as GetProviderFn } from '@kilocode/web-shared/lib/ai-gateway/providers/get-provider';
import type {
  openRouterServesAllowedProvider as OpenRouterServesAllowedProviderFn,
} from '@kilocode/web-shared/lib/ai-gateway/providers/free-model-route-eligibility';
import { getProviderInput } from '@kilocode/web-shared/tests/helpers/get-provider-input.helper';
import { firstRoute } from '@kilocode/web-shared/tests/helpers/get-provider-result.helper';
import { AUTO_SMALL_TARGET_MODELS } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { AUTO_SMALL_FREE_MODEL_UPSTREAM_ID } from '@kilocode/web-shared/lib/ai-gateway/auto-small-free-model';
import type * as byokModule from '@kilocode/web-shared/lib/ai-gateway/byok';
import type * as directByokModule from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import type * as gatewayModelsCacheModule from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { User } from '@kilocode/db/schema';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => {
  const actual = jest.requireActual<typeof directByokModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok'
  );
  return {
    getDirectByokModel: jest.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue(null),
    findDirectByokCatalogModels: jest
      .fn<(...args: unknown[]) => Promise<unknown>>()
      .mockResolvedValue([]),
    getDirectByokCatalogModelId: jest
      .fn<(...args: unknown[]) => Promise<unknown>>()
      .mockResolvedValue(null),
    getDirectByokModelChatApis: actual.getDirectByokModelChatApis,
    getDirectByokPolicyProviderId: actual.getDirectByokPolicyProviderId,
    getDirectByokPolicyTarget: actual.getDirectByokPolicyTarget,
    getByokPrivateProviders: actual.getByokPrivateProviders,
    supportsCatalogMode: jest.fn(() => true),
  };
});
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  byokOwner: (userId: string, organizationId: string | undefined) =>
    organizationId ? { type: 'organization', id: organizationId } : { type: 'user', id: userId },
  getModelInferenceUserByokProviders: jest
    .fn<(...args: unknown[]) => Promise<unknown>>()
    .mockResolvedValue([]),
  getModelGatewayUserByokProviders: jest
    .fn<(...args: unknown[]) => Promise<unknown>>()
    .mockResolvedValue([]),
  isGatewayUserByokEligibleModel: (modelId: string) =>
    jest
      .requireActual<typeof byokModule>('@kilocode/web-shared/lib/ai-gateway/byok')
      .isGatewayUserByokEligibleModel(modelId),
  getStoredByokKeys: jest.fn(async () => ({
    keys: [],
    decrypt: async () => {
      throw new Error('no stored key');
    },
  })),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel', () => ({
  shouldRouteToVercel: jest.fn(),
  canRouteToVercel: jest.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue(true),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store', () => ({
  getOpenAiChatGptStoredConnection: jest
    .fn<(...args: unknown[]) => Promise<unknown>>()
    .mockResolvedValue(null),
  readOpenAiChatGptStoredConnection: jest
    .fn<(...args: unknown[]) => Promise<unknown>>()
    .mockResolvedValue(null),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/served-models', () => ({
  isOpenAiModelServed: jest.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue(true),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/refresh', () => ({
  resolveOpenAiChatGptAccessToken: jest
    .fn<(...args: unknown[]) => Promise<unknown>>()
    .mockResolvedValue({ kind: 'no_connection' }),
  OPENAI_CHATGPT_RECONNECT_MESSAGE: 'Your ChatGPT connection has expired. Reconnect to continue.',
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  ...jest.requireActual<typeof gatewayModelsCacheModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  ),
  getOpenRouterChatModelIdsFromDatabase: jest.fn(),
  getOpenRouterModelsMetadataFromDatabase: jest.fn(),
  resolveOpenRouterModelAlias: jest.fn(async (model: string) => model),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/free-model-upstream-error-cache', () => ({
  isFreeModelUpstreamCoolingDown: jest.fn(),
}));

// Dynamic imports in beforeAll are required because SWC Jest does not hoist jest.mock above static ESM imports when importing jest from @jest/globals.
let getProvider: typeof GetProviderFn;
let openRouterServesAllowedProvider: typeof OpenRouterServesAllowedProviderFn;
let getOpenRouterChatModelIdsFromDatabase: jest.MockedFunction<
  (...args: unknown[]) => Promise<Set<string>>
>;
let getOpenRouterModelsMetadataFromDatabase: jest.MockedFunction<
  (...args: unknown[]) => Promise<Record<string, unknown>>
>;
let shouldRouteToVercel: jest.MockedFunction<(...args: unknown[]) => Promise<boolean>>;
let isFreeModelUpstreamCoolingDown: jest.MockedFunction<
  (model: string, gateway: string) => Promise<boolean>
>;

beforeAll(async () => {
  const gatewayModelsCache =
    await import('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache');
  getOpenRouterChatModelIdsFromDatabase = jest.mocked(
    gatewayModelsCache.getOpenRouterChatModelIdsFromDatabase
  ) as unknown as typeof getOpenRouterChatModelIdsFromDatabase;
  getOpenRouterModelsMetadataFromDatabase = jest.mocked(
    gatewayModelsCache.getOpenRouterModelsMetadataFromDatabase
  ) as unknown as typeof getOpenRouterModelsMetadataFromDatabase;
  const vercelModule = await import('@kilocode/web-shared/lib/ai-gateway/providers/vercel');
  shouldRouteToVercel = jest.mocked(
    vercelModule.shouldRouteToVercel
  ) as unknown as typeof shouldRouteToVercel;
  const cooldownModule =
    await import('@kilocode/web-shared/lib/ai-gateway/providers/free-model-upstream-error-cache');
  isFreeModelUpstreamCoolingDown = jest.mocked(
    cooldownModule.isFreeModelUpstreamCoolingDown
  ) as unknown as typeof isFreeModelUpstreamCoolingDown;
  getProvider = (await import('@kilocode/web-shared/lib/ai-gateway/providers/get-provider'))
    .getProvider;
  openRouterServesAllowedProvider = (
    await import('@kilocode/web-shared/lib/ai-gateway/providers/free-model-route-eligibility')
  ).openRouterServesAllowedProvider;
});

const FREE_MODEL = 'vendor/model:free';
const PAID_MODEL = 'vendor/paid-model';
const user = { id: 'user-id' } as User;

function providerInput(requestedModel: string, provider?: { only?: string[]; ignore?: string[] }) {
  return {
    requestedModel,
    request: {
      kind: 'chat_completions',
      body: {
        model: requestedModel,
        messages: [],
        ...(provider ? { provider } : {}),
      },
    } satisfies GatewayRequest,
    user,
    organizationId: undefined,
  };
}

function openRouterModelsWithTag(tag: string) {
  return {
    [FREE_MODEL]: {
      id: FREE_MODEL,
      name: 'Free model',
      endpoints: [{ tag }],
    },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(shouldRouteToVercel).mockResolvedValue(true);
  jest.mocked(getOpenRouterChatModelIdsFromDatabase).mockResolvedValue(new Set([FREE_MODEL]));
  jest
    .mocked(getOpenRouterModelsMetadataFromDatabase)
    .mockResolvedValue(openRouterModelsWithTag('allowed-provider') as never);
  jest.mocked(isFreeModelUpstreamCoolingDown).mockResolvedValue(false);
});

describe('getProvider free model gateway cooldown', () => {
  test('routes a cooling Vercel free model through OpenRouter when policy allows', async () => {
    jest
      .mocked(isFreeModelUpstreamCoolingDown)
      .mockImplementation(async (model, gateway) => model === FREE_MODEL && gateway === 'vercel');

    const route = await firstRoute(await getProvider(getProviderInput(providerInput(FREE_MODEL))));

    expect(isFreeModelUpstreamCoolingDown).toHaveBeenCalledWith(FREE_MODEL, 'vercel');
    expect(route.provider.type).toBe('openrouter');
    expect(route.userByok).toBeNull();
    expect(route.isFree).toBe(true);
  });

  test('keeps Vercel when the organization disables OpenRouter', async () => {
    jest.mocked(isFreeModelUpstreamCoolingDown).mockResolvedValue(true);

    const route = await firstRoute(
      await getProvider(
        getProviderInput({ ...providerInput(FREE_MODEL), openRouterDisabled: true })
      )
    );

    expect(isFreeModelUpstreamCoolingDown).not.toHaveBeenCalled();
    expect(route.provider.type).toBe('vercel');
    expect(route.isFree).toBe(true);
  });

  test('keeps Vercel when OpenRouter does not serve the model without reading Redis', async () => {
    jest.mocked(isFreeModelUpstreamCoolingDown).mockResolvedValue(true);
    jest.mocked(getOpenRouterChatModelIdsFromDatabase).mockResolvedValue(new Set());

    const route = await firstRoute(await getProvider(getProviderInput(providerInput(FREE_MODEL))));

    expect(isFreeModelUpstreamCoolingDown).not.toHaveBeenCalled();
    expect(route.provider.type).toBe('vercel');
    expect(route.isFree).toBe(true);
    expect(route.freeModelCoolingDown).toBeUndefined();
  });

  test('keeps Vercel when no OpenRouter endpoint satisfies the request provider filters', async () => {
    jest.mocked(isFreeModelUpstreamCoolingDown).mockResolvedValue(true);
    jest
      .mocked(getOpenRouterModelsMetadataFromDatabase)
      .mockResolvedValue(openRouterModelsWithTag('blocked-provider') as never);

    const route = await firstRoute(
      await getProvider(getProviderInput(providerInput(FREE_MODEL, { only: ['allowed-provider'] })))
    );

    expect(isFreeModelUpstreamCoolingDown).not.toHaveBeenCalled();
    expect(route.provider.type).toBe('vercel');
    expect(route.isFree).toBe(true);
  });

  test('keeps Vercel when Kilo ignores the only OpenRouter endpoint provider', async () => {
    jest.mocked(isFreeModelUpstreamCoolingDown).mockResolvedValue(true);

    const route = await firstRoute(
      await getProvider(
        getProviderInput({
          ...providerInput(FREE_MODEL),
          kiloIgnoredProviders: ['allowed-provider'],
        })
      )
    );

    expect(isFreeModelUpstreamCoolingDown).not.toHaveBeenCalled();
    expect(route.provider.type).toBe('vercel');
    expect(route.isFree).toBe(true);
  });

  test('uses the auto small free upstream catalog id when routing around Vercel', async () => {
    jest
      .mocked(getOpenRouterChatModelIdsFromDatabase)
      .mockResolvedValue(new Set([AUTO_SMALL_FREE_MODEL_UPSTREAM_ID]));
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue({
      [AUTO_SMALL_FREE_MODEL_UPSTREAM_ID]: {
        id: AUTO_SMALL_FREE_MODEL_UPSTREAM_ID,
        name: 'Gemma',
        endpoints: [{ tag: 'allowed-provider' }],
      },
    } as never);
    jest
      .mocked(isFreeModelUpstreamCoolingDown)
      .mockImplementation(
        async (model, gateway) => model === AUTO_SMALL_TARGET_MODELS.free && gateway === 'vercel'
      );

    const route = await firstRoute(
      await getProvider(getProviderInput(providerInput(AUTO_SMALL_TARGET_MODELS.free)))
    );

    expect(isFreeModelUpstreamCoolingDown).toHaveBeenCalledWith(
      AUTO_SMALL_TARGET_MODELS.free,
      'vercel'
    );
    expect(route.provider.type).toBe('openrouter');
    expect(route.isFree).toBe(true);
  });

  test('propagates a healthy Vercel cooldown check for the upstream attempt', async () => {
    const route = await firstRoute(await getProvider(getProviderInput(providerInput(FREE_MODEL))));

    expect(isFreeModelUpstreamCoolingDown).toHaveBeenCalledTimes(1);
    expect(route.provider.type).toBe('vercel');
    expect(route.isFree).toBe(true);
    expect(route.freeModelCoolingDown).toBe(false);
  });

  test('does not consult the cooldown for a paid model', async () => {
    jest.mocked(isFreeModelUpstreamCoolingDown).mockResolvedValue(true);

    const route = await firstRoute(await getProvider(getProviderInput(providerInput(PAID_MODEL))));

    expect(isFreeModelUpstreamCoolingDown).not.toHaveBeenCalled();
    expect(route.provider.type).toBe('vercel');
    expect(route.isFree).toBe(false);
  });

  test('keeps an OpenRouter route on OpenRouter while it cools down', async () => {
    jest.mocked(shouldRouteToVercel).mockResolvedValue(false);
    jest.mocked(isFreeModelUpstreamCoolingDown).mockResolvedValue(true);

    const route = await firstRoute(await getProvider(getProviderInput(providerInput(FREE_MODEL))));

    expect(isFreeModelUpstreamCoolingDown).not.toHaveBeenCalled();
    expect(route.provider.type).toBe('openrouter');
    expect(route.isFree).toBe(true);
  });

  test('allows zero-endpoint openrouter/free router model unless restricted by an only allowlist', async () => {
    getOpenRouterChatModelIdsFromDatabase.mockResolvedValue(
      new Set(['openrouter/free', 'vendor/empty-endpoints:free'])
    );
    getOpenRouterModelsMetadataFromDatabase.mockResolvedValue({
      'openrouter/free': { id: 'openrouter/free', name: 'Free Models Router', endpoints: [] },
      'vendor/empty-endpoints:free': {
        id: 'vendor/empty-endpoints:free',
        name: 'Empty Model',
        endpoints: [],
      },
    });

    await expect(
      openRouterServesAllowedProvider({
        requestedModel: 'openrouter/free',
        getRoutingProviderConfig: async () => undefined,
      })
    ).resolves.toBe(true);
    await expect(
      openRouterServesAllowedProvider({
        requestedModel: 'openrouter/free',
        getRoutingProviderConfig: async () => ({ only: ['anthropic'] }),
      })
    ).resolves.toBe(false);
    await expect(
      openRouterServesAllowedProvider({
        requestedModel: 'vendor/empty-endpoints:free',
        getRoutingProviderConfig: async () => undefined,
      })
    ).resolves.toBe(false);
  });
});
