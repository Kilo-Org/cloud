// @jest-needs-db
import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import type { getProvider as GetProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/get-provider';
import { getProviderInput } from '@kilocode/web-shared/tests/helpers/get-provider-input.helper';
import { firstRoute } from '@kilocode/web-shared/tests/helpers/get-provider-result.helper';
import type * as byokModule from '@kilocode/web-shared/lib/ai-gateway/byok';
import type * as directByokModule from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import type * as gatewayModelsCacheModule from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type * as vercelModule from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
import type * as freeModelCacheModule from '@kilocode/web-shared/lib/ai-gateway/providers/free-model-upstream-error-cache';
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
  resolveOpenRouterModelAlias: jest.fn(async (model: string) => model),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/free-model-upstream-error-cache', () => ({
  isFreeModelUpstreamCoolingDown: jest.fn(),
  recordFreeModelUpstream503: jest.fn(),
}));

let getProvider: typeof GetProvider;
let getOpenRouterChatModelIdsFromDatabase: jest.MockedFunction<
  typeof gatewayModelsCacheModule.getOpenRouterChatModelIdsFromDatabase
>;
let shouldRouteToVercel: jest.MockedFunction<typeof vercelModule.shouldRouteToVercel>;
let isFreeModelUpstreamCoolingDown: jest.MockedFunction<
  typeof freeModelCacheModule.isFreeModelUpstreamCoolingDown
>;

const FREE_MODEL = 'vendor/model:free';
const PAID_MODEL = 'vendor/paid-model';
const user = { id: 'user-id' } as User;

function providerInput(requestedModel: string) {
  return {
    requestedModel,
    request: {
      kind: 'chat_completions',
      body: { model: requestedModel, messages: [] },
    } satisfies GatewayRequest,
    user,
    organizationId: undefined,
  };
}

beforeAll(async () => {
  getOpenRouterChatModelIdsFromDatabase = jest.mocked(
    (await import('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'))
      .getOpenRouterChatModelIdsFromDatabase
  );
  shouldRouteToVercel = jest.mocked(
    (await import('@kilocode/web-shared/lib/ai-gateway/providers/vercel')).shouldRouteToVercel
  );
  isFreeModelUpstreamCoolingDown = jest.mocked(
    (await import('@kilocode/web-shared/lib/ai-gateway/providers/free-model-upstream-error-cache'))
      .isFreeModelUpstreamCoolingDown
  );
  getProvider = (await import('@kilocode/web-shared/lib/ai-gateway/providers/get-provider'))
    .getProvider;
});

beforeEach(() => {
  jest.clearAllMocks();
  shouldRouteToVercel.mockResolvedValue(true);
  getOpenRouterChatModelIdsFromDatabase.mockResolvedValue(new Set([FREE_MODEL]));
  isFreeModelUpstreamCoolingDown.mockResolvedValue(false);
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

  test('keeps Vercel when OpenRouter does not serve the model', async () => {
    jest.mocked(isFreeModelUpstreamCoolingDown).mockResolvedValue(true);
    jest.mocked(getOpenRouterChatModelIdsFromDatabase).mockResolvedValue(new Set());

    const route = await firstRoute(await getProvider(getProviderInput(providerInput(FREE_MODEL))));

    expect(route.provider.type).toBe('vercel');
    expect(route.isFree).toBe(true);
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
});
