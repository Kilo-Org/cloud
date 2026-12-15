import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import {
  getProvider,
  getTranscriptionProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/get-provider';
import { getProviderInput } from '@kilocode/web-shared/tests/helpers/get-provider-input.helper';
import {
  expectProviderResult,
  firstRoute,
  onlyRoute,
} from '@kilocode/web-shared/tests/helpers/get-provider-result.helper';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { GEMMA_4_26B_A4B_IT_FREE_ID } from '@kilocode/web-shared/lib/ai-gateway/providers/google';
import { VERCEL_AI_GATEWAY } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import {
  canRouteToVercel,
  shouldRouteToVercel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
import {
  getByokCredentials,
  getModelGatewayUserByokProviders,
  getModelInferenceUserByokProviders,
  getStoredByokKeys,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import type { ByokDecryption } from '@kilocode/web-shared/lib/ai-gateway/byok';
import type * as directByokModule from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import type { BYOKResult } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import type { UserByokProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { resolveOpenAiChatGptAccessToken } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/refresh';
import { lookupOpenAiModelSupport } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/served-models';
import {
  readOpenAiChatGptConnectionState,
  readOpenAiChatGptStoredConnection,
  type OpenAiChatGptStoredConnection,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import {
  KiloRoutingDecisionRecordSchema,
  type ProviderRoutingDecision,
} from '@kilocode/web-shared/lib/ai-gateway/providers/routing-decision';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  ReasoningDetailsTransform,
  type TransformRequestContext,
} from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import {
  findDirectByokCatalogModels,
  getDirectByokCatalogModelId,
  getDirectByokModel,
  type DirectByokPolicyTarget,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import {
  apiKeyUpstream,
  type DirectByokProvider,
  type DirectByokProviderListing,
  type DirectByokResolveUpstreamInput,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import { getFraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import type { OpenAiChatGptConnection } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/types';
import type { User } from '@kilocode/db/schema';
import { createAnonymousContext } from '@kilocode/web-shared/lib/anonymous';

jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-pricing-config', () => ({
  getCustomPricingConfig: async () => ({
    free_models: ['reflection/beam-contributor'],
    expensive_models: [],
  }),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => {
  const actual = jest.requireActual<typeof directByokModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok'
  );
  return {
    ...actual,
    getDirectByokModel: jest.fn().mockResolvedValue(null),
    findDirectByokCatalogModels: jest.fn().mockResolvedValue([]),
    getDirectByokCatalogModelId: jest.fn().mockResolvedValue(null),
    supportsCatalogMode: jest.fn(() => true),
  };
});
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  byokOwner: (userId: string, organizationId: string | undefined) =>
    organizationId ? { type: 'organization', id: organizationId } : { type: 'user', id: userId },
  getModelInferenceUserByokProviders: jest.fn().mockResolvedValue([]),
  getModelGatewayUserByokProviders: jest.fn().mockResolvedValue([]),
  getByokCredentials: jest.fn().mockResolvedValue({ kind: 'credentials', credentials: [] }),
  getStoredByokKeys: jest.fn(async () => ({
    keys: [],
    decrypt: async () => {
      throw new Error('no stored key');
    },
  })),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel', () => ({
  shouldRouteToVercel: jest.fn().mockResolvedValue(false),
  canRouteToVercel: jest.fn().mockResolvedValue(true),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store', () => ({
  readOpenAiChatGptConnectionState: jest.fn().mockResolvedValue(null),
  getOpenAiChatGptStoredConnection: jest.fn().mockResolvedValue(null),
  readOpenAiChatGptStoredConnection: jest.fn().mockResolvedValue(null),
  openAiChatGptOwnerKey: () => 'chatgpt-owner',
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/served-models', () => ({
  isOpenAiModelServed: jest.fn().mockResolvedValue(true),
  lookupOpenAiModelSupport: jest.fn().mockResolvedValue(true),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/refresh', () => ({
  resolveOpenAiChatGptAccessToken: jest.fn().mockResolvedValue({ kind: 'no_connection' }),
  OPENAI_CHATGPT_RECONNECT_MESSAGE: 'Your ChatGPT connection has expired. Reconnect to continue.',
}));

const user = { id: 'user-id' } as User;
const ORG_ID = '00000000-0000-4000-8000-000000000001';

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

function responsesInput(requestedModel: string) {
  return {
    requestedModel,
    request: {
      kind: 'responses',
      body: { model: requestedModel, input: 'hello' },
    } satisfies GatewayRequest,
    user,
    organizationId: undefined,
    clientIp: null,
    machineId: null,
  };
}

type StoredKey = BYOKResult & {
  serveCatalogModels?: boolean;
  isEnabled?: boolean;
  unreadable?: boolean;
};

/** Narrows a transcription result that the test expects to be readable. */
function readable<Result extends object>(result: Result): Exclude<Result, { kind: string }> {
  if ('kind' in result) throw new Error('Expected a readable route');
  return result as Exclude<Result, { kind: string }>;
}

/** Stores the owner's keys for the next `getProvider` call and returns its decrypt mock. */
function storeKeys(...stored: StoredKey[]) {
  const decrypt = jest.fn(async (providerId: UserByokProviderId): Promise<ByokDecryption> => {
    const key = stored.find(candidate => candidate.providerId === providerId);
    if (!key) throw new Error(`no stored ${providerId} key`);
    if (key.unreadable) return { kind: 'unreadable' };
    return {
      kind: 'decrypted',
      credential: { decryptedAPIKey: key.decryptedAPIKey, providerId: key.providerId },
    };
  });
  jest
    .mocked(getStoredByokKeys)
    .mockClear()
    .mockResolvedValue({
      keys: stored.map(
        ({ providerId, serveCatalogModels = false, isEnabled = true, priority }) => ({
          providerId,
          serveCatalogModels,
          isEnabled,
          priority,
        })
      ),
      decrypt,
    });
  return decrypt;
}

function replaceEnv(overrides: {
  NODE_ENV?: NodeJS.ProcessEnv['NODE_ENV'];
  FAKE_LLM_URL?: string;
  VERCEL?: string;
  OPENAI_API_KEY?: string;
  OPENAI_CHATGPT_API_KEY?: string;
}) {
  const nextEnv = { ...process.env, ...overrides };
  if (!('VERCEL' in overrides)) {
    delete nextEnv.VERCEL;
  }
  if (!('FAKE_LLM_URL' in overrides)) {
    delete nextEnv.FAKE_LLM_URL;
  }
  if (!('OPENAI_API_KEY' in overrides)) {
    delete nextEnv.OPENAI_API_KEY;
  }
  if (!('OPENAI_CHATGPT_API_KEY' in overrides)) {
    delete nextEnv.OPENAI_CHATGPT_API_KEY;
  }
  return jest.replaceProperty(process, 'env', nextEnv as NodeJS.ProcessEnv);
}

describe('getProvider local fake deterministic routing', () => {
  beforeEach(() => {
    jest.mocked(shouldRouteToVercel).mockReset().mockResolvedValue(false);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('routes fake-deterministic to FAKE_LLM_URL when enabled', async () => {
    const env = replaceEnv({ NODE_ENV: 'development', FAKE_LLM_URL: 'http://localhost:8811' });

    const result = await getProvider(getProviderInput(providerInput('fake-deterministic')));
    expect(await onlyRoute(result)).toMatchObject({
      bypassAccessCheck: true,
      userByok: null,
      isFree: true,
      provider: {
        type: 'custom',
        apiUrl: 'http://localhost:8811/api/openrouter',
      },
    });

    const prefixed = await getProvider(getProviderInput(providerInput('kilo/fake-deterministic')));
    expect((await firstRoute(prefixed)).provider.apiUrl).toBe(
      'http://localhost:8811/api/openrouter'
    );
    env.restore();
  });

  test('does not route fake-deterministic when disabled, on Vercel, or without a URL', async () => {
    const disabled = await getProvider(getProviderInput(providerInput('fake-deterministic')));
    expect(await onlyRoute(disabled)).toEqual({
      provider: OPENROUTER,
      userByok: null,
      isFree: false,
      bypassAccessCheck: false,
    });

    const vercel = replaceEnv({
      NODE_ENV: 'development',
      FAKE_LLM_URL: 'http://localhost:8811',
      VERCEL: '1',
    });
    expect(
      await onlyRoute(await getProvider(getProviderInput(providerInput('fake-deterministic'))))
    ).toEqual({
      provider: OPENROUTER,
      userByok: null,
      isFree: false,
      bypassAccessCheck: false,
    });
    vercel.restore();

    const missingUrl = replaceEnv({ NODE_ENV: 'development' });
    expect(
      await onlyRoute(await getProvider(getProviderInput(providerInput('fake-deterministic'))))
    ).toEqual({
      provider: OPENROUTER,
      userByok: null,
      isFree: false,
      bypassAccessCheck: false,
    });
    missingUrl.restore();
  });

  test('routes transcription requests to FAKE_LLM_URL only when enabled', async () => {
    storeKeys();
    const input = {
      requestedModel: 'fake-transcribe',
      user,
      organizationId: undefined,
      kiloCreditsFallback: false,
    };
    expect(await getTranscriptionProvider(input)).toEqual({ provider: OPENROUTER, userByok: null });

    const env = replaceEnv({ NODE_ENV: 'development', FAKE_LLM_URL: 'http://localhost:8811' });
    const { provider, userByok } = readable(await getTranscriptionProvider(input));
    expect(provider).toMatchObject({
      type: 'openrouter',
      apiUrl: 'http://localhost:8811/api/openrouter',
      apiKey: 'local-fake-llm',
    });
    expect(userByok).toBeNull();
    env.restore();
  });

  test('routes transcription requests to the owner OpenRouter key, otherwise to OpenRouter', async () => {
    const input = {
      requestedModel: 'openai/whisper-1',
      user,
      organizationId: undefined,
      kiloCreditsFallback: false,
    };
    const openRouterKey: BYOKResult = {
      decryptedAPIKey: 'user-openrouter-key',
      providerId: 'openrouter',
    };

    storeKeys();
    expect(await getTranscriptionProvider(input)).toEqual({ provider: OPENROUTER, userByok: null });

    storeKeys({ ...openRouterKey, isEnabled: false });
    expect(await getTranscriptionProvider({ ...input, kiloCreditsFallback: true })).toEqual({
      provider: OPENROUTER,
      userByok: null,
    });
    // A key the owner turned off does not count as BYOK, so the setting does not matter.
    expect(await getTranscriptionProvider(input)).toEqual({ provider: OPENROUTER, userByok: null });

    const decrypt = storeKeys(openRouterKey);
    const result = readable(await getTranscriptionProvider({ ...input, organizationId: ORG_ID }));
    expect(result.provider).toMatchObject({ type: 'openrouter', apiKey: 'user-openrouter-key' });
    expect(result.userByok).toEqual([openRouterKey]);
    expect(decrypt.mock.calls).toEqual([['openrouter']]);
    expect(getStoredByokKeys).toHaveBeenLastCalledWith(expect.anything(), {
      type: 'organization',
      id: ORG_ID,
    });
  });

  test('the local fake transcription provider wins over the owner OpenRouter key', async () => {
    const decrypt = storeKeys({ decryptedAPIKey: 'user-openrouter-key', providerId: 'openrouter' });
    const env = replaceEnv({ NODE_ENV: 'development', FAKE_LLM_URL: 'http://localhost:8811' });

    const { provider, userByok } = readable(
      await getTranscriptionProvider({
        requestedModel: 'fake-transcribe',
        user,
        organizationId: undefined,
        kiloCreditsFallback: false,
      })
    );

    expect(provider).toMatchObject({ apiKey: 'local-fake-llm' });
    expect(userByok).toBeNull();
    expect(decrypt).not.toHaveBeenCalled();
    env.restore();
  });

  describe.each(['minimax/minimax-m3:free', 'minimax/minimax-m2.7:free'])('%s', modelId => {
    test.each([
      { routeToVercel: false, provider: OPENROUTER },
      { routeToVercel: true, provider: VERCEL_AI_GATEWAY },
    ])(
      'uses normal routing when Vercel selection is $routeToVercel',
      async ({ routeToVercel, provider }) => {
        jest.mocked(shouldRouteToVercel).mockResolvedValue(routeToVercel);
        const input = providerInput(modelId);

        expect(await onlyRoute(await getProvider(getProviderInput(input)))).toEqual({
          provider,
          userByok: null,
          isFree: true,
          bypassAccessCheck: false,
        });
        expect(shouldRouteToVercel).toHaveBeenCalledWith(
          expect.objectContaining({ requestedModel: modelId }),
          expect.any(Function)
        );
      }
    );
  });
});

describe('getProvider auto small free model routing', () => {
  beforeEach(() => {
    jest.mocked(shouldRouteToVercel).mockReset().mockResolvedValue(false);
    jest.mocked(getModelInferenceUserByokProviders).mockReset().mockResolvedValue([]);
  });

  test('routes the auto small free model to OpenRouter', async () => {
    const result = await firstRoute(
      await getProvider(getProviderInput(providerInput(GEMMA_4_26B_A4B_IT_FREE_ID)))
    );
    expect(result.provider).toBe(OPENROUTER);
    expect(result.userByok).toBeNull();
    expect(result.bypassAccessCheck).toBe(false);
  });

  test('does not divert the auto small free model to BYOK', async () => {
    jest.mocked(getModelInferenceUserByokProviders).mockResolvedValue(['google']);

    const result = await getProvider(getProviderInput(providerInput(GEMMA_4_26B_A4B_IT_FREE_ID)));

    expect((await firstRoute(result)).provider).toBe(OPENROUTER);
    expect(getModelInferenceUserByokProviders).not.toHaveBeenCalled();
  });

  test('preserves Vercel routing eligibility for the auto small free model', async () => {
    jest.mocked(shouldRouteToVercel).mockResolvedValue(true);
    const result = await getProvider(getProviderInput(providerInput(GEMMA_4_26B_A4B_IT_FREE_ID)));
    expect((await firstRoute(result)).provider).toBe(VERCEL_AI_GATEWAY);
  });

  test('forwards the spend ceiling to the Vercel routing decision', async () => {
    jest.mocked(shouldRouteToVercel).mockResolvedValue(false);

    const result = await getProvider(
      getProviderInput({
        ...providerInput('openai/gpt-5-nano'),
        boundedSpending: true,
      })
    );

    expect((await firstRoute(result)).provider).toBe(OPENROUTER);
    expect(shouldRouteToVercel).toHaveBeenCalledWith(
      expect.objectContaining({ requestedModel: 'openai/gpt-5-nano', boundedSpending: true }),
      expect.any(Function)
    );
  });
});

describe('getProvider ChatGPT connection routing order', () => {
  const connection: OpenAiChatGptConnection = {
    access_token: 'stored-access-token',
    refresh_token: 'stored-refresh-token',
    expires_at: 1_800_000_000,
    issuer: 'https://auth.openai.com',
    client_id: 'client-id',
    subject: 'subject-1',
    connected_at: '2026-09-16T00:00:00.000Z',
    status: 'connected',
  };

  function storedConnection(
    overrides: Partial<OpenAiChatGptStoredConnection> = {}
  ): OpenAiChatGptStoredConnection {
    return { connection, isEnabled: true, createdBy: user.id, ...overrides };
  }

  beforeEach(() => {
    jest.mocked(shouldRouteToVercel).mockReset().mockResolvedValue(false);
    jest.mocked(getModelInferenceUserByokProviders).mockReset().mockResolvedValue(['openai']);
    storeKeys();
    jest.mocked(readOpenAiChatGptStoredConnection).mockReset().mockResolvedValue(null);
    jest.mocked(resolveOpenAiChatGptAccessToken).mockReset().mockResolvedValue({
      kind: 'access_token',
      accessToken: 'delegated-access-token',
      credentialKeyId: 'delegated-credential-key-id',
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('an organization request reads the member connection for that organization, never the personal one', async () => {
    const env = replaceEnv({ OPENAI_CHATGPT_API_KEY: 'partner-project-key' });
    jest.mocked(readOpenAiChatGptStoredConnection).mockResolvedValue(null);

    await getProvider(
      getProviderInput({ ...responsesInput('openai/gpt-5-nano'), organizationId: ORG_ID })
    );

    expect(readOpenAiChatGptStoredConnection).toHaveBeenCalledWith({
      kiloUserId: user.id,
      organizationId: ORG_ID,
    });
    expect(readOpenAiChatGptStoredConnection).not.toHaveBeenCalledWith({
      kiloUserId: user.id,
      organizationId: null,
    });
    env.restore();
  });

  test('Auto Free skips both connected accounts and stored keys', async () => {
    const env = replaceEnv({ OPENAI_CHATGPT_API_KEY: 'partner-project-key' });
    jest.mocked(readOpenAiChatGptStoredConnection).mockResolvedValue(storedConnection());
    storeKeys({ decryptedAPIKey: 'user-vercel-key', providerId: 'openai' });
    const result = await getProvider(
      getProviderInput({
        ...responsesInput('openai/gpt-5-nano'),
        autoModel: true,
        autoFree: true,
      })
    );
    expect(await firstRoute(result)).toMatchObject({ provider: OPENROUTER, userByok: null });
    expect(readOpenAiChatGptStoredConnection).not.toHaveBeenCalled();
    expect(getStoredByokKeys).not.toHaveBeenCalled();
    env.restore();
  });

  test('an enabled connection beats a Vercel openai BYOK row for an eligible responses request', async () => {
    const env = replaceEnv({ OPENAI_CHATGPT_API_KEY: 'partner-project-key' });
    jest.mocked(readOpenAiChatGptStoredConnection).mockResolvedValue(storedConnection());
    const decrypt = storeKeys({ decryptedAPIKey: 'user-vercel-key', providerId: 'openai' });
    jest.mocked(shouldRouteToVercel).mockResolvedValue(true);

    const result = await getProvider(getProviderInput(responsesInput('openai/gpt-5-nano')));

    expect(await onlyRoute(result)).toMatchObject({
      userByok: null,
      bypassAccessCheck: false,
      provider: {
        type: 'openai-chatgpt',
        apiUrl: 'https://api.openai.com/v1',
        apiKey: 'partner-project-key',
      },
    });
    expect(decrypt).not.toHaveBeenCalled();
    env.restore();
  });

  test('a terminal connection failure lets the owner key serve, as a later request would', async () => {
    const env = replaceEnv({ OPENAI_CHATGPT_API_KEY: 'partner-project-key' });
    jest.mocked(readOpenAiChatGptStoredConnection).mockResolvedValue(storedConnection());
    jest.mocked(resolveOpenAiChatGptAccessToken).mockResolvedValue({ kind: 'terminal' });
    jest.mocked(shouldRouteToVercel).mockResolvedValue(true);
    const decrypt = storeKeys({ decryptedAPIKey: 'user-vercel-key', providerId: 'openai' });

    const result = await getProvider(getProviderInput(responsesInput('openai/gpt-5-nano')));

    const route = await onlyRoute(result);
    expect(route.provider.type).not.toBe('openai-chatgpt');
    expect(route.userByok).not.toBeNull();
    expect(decrypt).toHaveBeenCalled();
    env.restore();
  });

  test('a terminal connection failure without a serving key is refused, never Kilo credits', async () => {
    const env = replaceEnv({ OPENAI_CHATGPT_API_KEY: 'partner-project-key' });
    jest.mocked(readOpenAiChatGptStoredConnection).mockResolvedValue(storedConnection());
    jest.mocked(resolveOpenAiChatGptAccessToken).mockResolvedValue({ kind: 'terminal' });

    const result = await getProvider(getProviderInput(responsesInput('openai/gpt-5-nano')));

    expect(result).toEqual({
      kind: 'byok-kilo-credits-fallback-refused',
      reasons: [{ route: 'chatgpt', reason: 'reconnect' }],
    });
    env.restore();
  });

  test.each([
    {
      cause: 'the stored payload cannot be decrypted',
      arrange: () =>
        jest.mocked(readOpenAiChatGptStoredConnection).mockResolvedValue({
          kind: 'unreadable',
          causeName: 'Error',
          createdBy: user.id,
        }),
      decryptsToken: false,
    },
    {
      cause: 'the token cannot be resolved without the KMS service',
      arrange: () =>
        jest.mocked(resolveOpenAiChatGptAccessToken).mockResolvedValue({ kind: 'kms_unavailable' }),
      decryptsToken: true,
    },
  ])(
    'an unreadable connection never resolves to another billing path when $cause',
    async ({ arrange, decryptsToken }) => {
      const env = replaceEnv({ OPENAI_CHATGPT_API_KEY: 'partner-project-key' });
      jest.mocked(readOpenAiChatGptStoredConnection).mockResolvedValue(storedConnection());
      arrange();
      jest.mocked(shouldRouteToVercel).mockResolvedValue(true);
      const decrypt = storeKeys({ decryptedAPIKey: 'user-vercel-key', providerId: 'openai' });
      const decisions: ProviderRoutingDecision[] = [];
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      const result = await getProvider(
        getProviderInput({
          ...responsesInput('openai/gpt-5-nano'),
          onDecision: decision => decisions.push(decision),
        })
      );
      errorSpy.mockRestore();

      expect(result).toEqual({ kind: 'chatgpt-connection-unreadable' });
      expect(shouldRouteToVercel).not.toHaveBeenCalled();
      expect(decrypt).not.toHaveBeenCalled();
      expect(resolveOpenAiChatGptAccessToken).toHaveBeenCalledTimes(decryptsToken ? 1 : 0);
      expect(decisions).toHaveLength(1);
      expect(decisions[0].steps).toContainEqual({
        step: 'chatgpt',
        outcome: 'rejected',
        reason: 'unreadable-credential',
      });
      env.restore();
    }
  );

  test('without a connection the same request keeps the Vercel openai BYOK route', async () => {
    const env = replaceEnv({ OPENAI_CHATGPT_API_KEY: 'partner-project-key' });
    storeKeys({ decryptedAPIKey: 'user-vercel-key', providerId: 'openai' });

    const result = await getProvider(getProviderInput(responsesInput('openai/gpt-5-nano')));

    expect(await onlyRoute(result)).toEqual({
      provider: VERCEL_AI_GATEWAY,
      userByok: [{ decryptedAPIKey: 'user-vercel-key', providerId: 'openai' }],
      isFree: false,
      bypassAccessCheck: false,
    });
    env.restore();
  });

  test('retains Anthropic BYOK ownership when routing through Vercel', async () => {
    jest.mocked(getModelInferenceUserByokProviders).mockResolvedValue(['anthropic']);
    const credentials = [
      { decryptedAPIKey: 'synthetic-provider-key', providerId: 'anthropic' },
    ] as const;
    const decrypt = storeKeys(...credentials);

    const result = await getProvider(getProviderInput(providerInput('anthropic/synthetic-model')));

    expect(await onlyRoute(result)).toEqual({
      provider: VERCEL_AI_GATEWAY,
      userByok: credentials,
      isFree: false,
      bypassAccessCheck: false,
    });
    expect(decrypt.mock.calls).toEqual([['anthropic']]);
  });

  test.each([
    { fallback: false, autoModel: false, served: true, outcome: 'refused' },
    { fallback: true, autoModel: false, served: true, outcome: 'fell-back' },
    { fallback: false, autoModel: true, served: true, outcome: 'fell-back' },
    { fallback: false, autoModel: false, served: null, outcome: 'refused' },
    { fallback: true, autoModel: false, served: null, outcome: 'fell-back' },
  ])(
    'Chat Completions with ChatGPT enabled: $outcome (fallback $fallback, auto $autoModel, served $served)',
    async ({ fallback, autoModel, served, outcome }) => {
      const env = replaceEnv({ OPENAI_CHATGPT_API_KEY: 'partner-project-key' });
      jest.mocked(readOpenAiChatGptConnectionState).mockResolvedValueOnce('enabled');
      jest.mocked(lookupOpenAiModelSupport).mockResolvedValueOnce(served);
      const decisions: ProviderRoutingDecision[] = [];
      const result = await getProvider(
        getProviderInput({
          ...providerInput('openai/gpt-5-nano'),
          organizationId: ORG_ID,
          byokKiloCreditsFallback: fallback,
          autoModel,
          onDecision: decision => decisions.push(decision),
        })
      );
      env.restore();

      const reason = served ? 'unsupported-api-kind' : 'model-list-unavailable';
      const reasons = [{ route: 'chatgpt', reason }];
      if (outcome === 'refused') {
        expect(result).toEqual({ kind: 'byok-kilo-credits-fallback-refused', reasons });
        expect(shouldRouteToVercel).not.toHaveBeenCalled();
      } else {
        expect(await onlyRoute(result)).toMatchObject({ provider: OPENROUTER, userByok: null });
      }
      const record = KiloRoutingDecisionRecordSchema.parse({
        schema_version: 1,
        usage_id: crypto.randomUUID(),
        created_at: new Date().toISOString(),
        ...decisions[0],
      });
      expect(record.steps).toContainEqual({
        step: 'chatgpt',
        outcome: 'skipped',
        reason,
      });
      expect(record.steps).toContainEqual({ step: 'kilo-credits-fallback', outcome, reasons });
      expect(readOpenAiChatGptStoredConnection).not.toHaveBeenCalled();
      expect(resolveOpenAiChatGptAccessToken).not.toHaveBeenCalled();
    }
  );

  test('Messages cannot bypass the same ChatGPT fallback check', async () => {
    const env = replaceEnv({ OPENAI_CHATGPT_API_KEY: 'partner-project-key' });
    jest.mocked(readOpenAiChatGptConnectionState).mockResolvedValueOnce('enabled');
    const model = 'openai/gpt-5-nano';
    const result = await getProvider(
      getProviderInput({
        ...providerInput(model),
        request: { kind: 'messages', body: { model, messages: [], max_tokens: 16 } },
      })
    );
    env.restore();
    expect(result).toEqual({
      kind: 'byok-kilo-credits-fallback-refused',
      reasons: [{ route: 'chatgpt', reason: 'unsupported-api-kind' }],
    });
  });

  test.each([null, 'disabled'] as const)(
    'Chat Completions stays on ordinary Kilo billing when the ChatGPT connection is %s',
    async state => {
      const env = replaceEnv({ OPENAI_CHATGPT_API_KEY: 'partner-project-key' });
      jest.mocked(readOpenAiChatGptConnectionState).mockResolvedValueOnce(state);
      const result = await getProvider(getProviderInput(providerInput('openai/gpt-5-nano')));
      env.restore();
      expect(await onlyRoute(result)).toMatchObject({ provider: OPENROUTER, userByok: null });
    }
  );

  test('Chat Completions can use an OpenAI key even when ChatGPT cannot serve and fallback is off', async () => {
    const env = replaceEnv({ OPENAI_CHATGPT_API_KEY: 'partner-project-key' });
    jest.mocked(readOpenAiChatGptConnectionState).mockResolvedValueOnce('enabled');
    const key = { decryptedAPIKey: 'user-vercel-key', providerId: 'openai' } as const;
    storeKeys(key);
    const result = await getProvider(getProviderInput(providerInput('openai/gpt-5-nano')));
    env.restore();
    expect(await onlyRoute(result)).toMatchObject({ provider: VERCEL_AI_GATEWAY, userByok: [key] });
  });

  test('an eligible request without the partner key resolves exactly as before', async () => {
    const env = replaceEnv({});
    jest.mocked(readOpenAiChatGptStoredConnection).mockResolvedValue(storedConnection());
    storeKeys({ decryptedAPIKey: 'user-vercel-key', providerId: 'openai' });

    const result = await getProvider(getProviderInput(responsesInput('openai/gpt-5-nano')));

    expect(await onlyRoute(result)).toEqual({
      provider: VERCEL_AI_GATEWAY,
      userByok: [{ decryptedAPIKey: 'user-vercel-key', providerId: 'openai' }],
      isFree: false,
      bypassAccessCheck: false,
    });
    env.restore();
  });
});

describe('getProvider gateway BYOK routing', () => {
  const model = 'anthropic/claude-sonnet-4.5';
  const vercelKey: BYOKResult = {
    decryptedAPIKey: 'user-vercel-gateway-key',
    providerId: 'vercel-ai-gateway',
  };
  const openRouterKey: BYOKResult = {
    decryptedAPIKey: 'user-openrouter-key',
    providerId: 'openrouter',
  };
  const anthropicKey: BYOKResult = {
    decryptedAPIKey: 'user-anthropic-key',
    providerId: 'anthropic',
  };

  beforeEach(() => {
    jest.mocked(shouldRouteToVercel).mockReset().mockResolvedValue(true);
    jest.mocked(canRouteToVercel).mockReset().mockResolvedValue(true);
    jest.mocked(getModelInferenceUserByokProviders).mockReset().mockResolvedValue(['anthropic']);
    jest
      .mocked(getModelGatewayUserByokProviders)
      .mockReset()
      .mockResolvedValue(['vercel-ai-gateway', 'openrouter']);
    storeKeys();
  });

  async function resolve(input: Parameters<typeof getProviderInput>[0] = providerInput(model)) {
    return firstRoute(await getProvider(getProviderInput(input)));
  }

  test('routes to OpenRouter with the user key when only an OpenRouter key exists', async () => {
    storeKeys(openRouterKey);

    const result = await resolve();

    expect(result).toMatchObject({
      provider: { type: 'openrouter', apiUrl: OPENROUTER.apiUrl, apiKey: 'user-openrouter-key' },
      userByok: [openRouterKey],
      isFree: false,
      bypassAccessCheck: false,
    });
    expect(shouldRouteToVercel).not.toHaveBeenCalled();
  });

  test('prefers the Vercel AI Gateway key over the OpenRouter key', async () => {
    storeKeys(openRouterKey, vercelKey);

    const result = await resolve();

    expect(result).toMatchObject({
      provider: {
        type: 'vercel',
        apiUrl: VERCEL_AI_GATEWAY.apiUrl,
        apiKey: 'user-vercel-gateway-key',
      },
      userByok: [vercelKey],
      isFree: false,
      bypassAccessCheck: false,
    });
    expect(canRouteToVercel).toHaveBeenCalledWith(model, undefined);
  });

  test('falls back to the OpenRouter key when Vercel cannot serve the request', async () => {
    jest.mocked(canRouteToVercel).mockResolvedValue(false);
    storeKeys(vercelKey, openRouterKey);

    const result = await resolve();

    expect(result.provider).toMatchObject({ type: 'openrouter', apiKey: 'user-openrouter-key' });
    expect(result.userByok).toEqual([openRouterKey]);
  });

  test('uses Kilo routing when Vercel cannot serve a request that only has a Vercel key, if falling back is allowed', async () => {
    jest.mocked(canRouteToVercel).mockResolvedValue(false);
    jest.mocked(shouldRouteToVercel).mockResolvedValue(false);
    storeKeys(vercelKey);

    expect(
      await onlyRoute(
        await getProvider(
          getProviderInput({ ...providerInput(model), byokKiloCreditsFallback: true })
        )
      )
    ).toEqual({
      provider: OPENROUTER,
      userByok: null,
      isFree: false,
      bypassAccessCheck: false,
    });
  });

  test('refuses a request that only has a Vercel key Vercel cannot serve, unless falling back is allowed', async () => {
    jest.mocked(canRouteToVercel).mockResolvedValue(false);
    jest.mocked(shouldRouteToVercel).mockResolvedValue(false);
    storeKeys(vercelKey);

    expect(await getProvider(getProviderInput(providerInput(model)))).toEqual({
      kind: 'byok-kilo-credits-fallback-refused',
      reasons: [
        { route: 'byok-key', provider_id: 'vercel-ai-gateway', reason: 'provider-settings' },
      ],
    });
  });

  test('prefers inference provider keys over gateway keys', async () => {
    const decrypt = storeKeys(vercelKey, anthropicKey, openRouterKey);

    const result = await getProvider(getProviderInput(providerInput(model)));
    expectProviderResult(result);
    const [first, vercel, openRouter, ...rest] = result.routes;

    expect(await first()).toEqual({
      provider: VERCEL_AI_GATEWAY,
      userByok: [anthropicKey],
      isFree: false,
      bypassAccessCheck: false,
    });
    expect(rest).toEqual([]);
    expect(decrypt.mock.calls).toEqual([['anthropic']]);

    expect(await vercel?.()).toMatchObject({
      provider: { type: 'vercel', apiKey: 'user-vercel-gateway-key' },
      userByok: [vercelKey],
    });
    expect(await openRouter?.()).toMatchObject({
      provider: { type: 'openrouter', apiKey: 'user-openrouter-key' },
      userByok: [openRouterKey],
    });
    expect(decrypt.mock.calls).toEqual([['anthropic'], ['vercel-ai-gateway'], ['openrouter']]);
  });

  test('checks the Vercel AI Gateway key without Kilo provider exclusions', async () => {
    storeKeys(vercelKey);
    const callerProvider = { only: ['anthropic'] };

    const result = await resolve({
      ...providerInput(model),
      getRoutingProviderConfig: async () => callerProvider,
      kiloIgnoredProviders: ['anthropic'],
    });

    expect(result.provider).toMatchObject({ type: 'vercel', apiKey: 'user-vercel-gateway-key' });
    expect(canRouteToVercel).toHaveBeenCalledWith(model, callerProvider);
  });

  test('applies Kilo provider exclusions to managed Vercel routing', async () => {
    jest.mocked(getModelInferenceUserByokProviders).mockResolvedValue([]);

    await resolve({
      ...providerInput(model),
      getRoutingProviderConfig: async () => ({ only: ['amazon-bedrock', 'anthropic'] }),
      kiloIgnoredProviders: ['anthropic'],
    });

    const getRoutingProviderConfig = jest.mocked(shouldRouteToVercel).mock.calls[0][1];
    await expect(getRoutingProviderConfig()).resolves.toEqual({
      only: ['amazon-bedrock', 'anthropic'],
      ignore: ['anthropic'],
    });
  });

  test('uses organization keys for organization requests', async () => {
    const decrypt = storeKeys(openRouterKey);

    const result = await resolve({ ...providerInput(model), organizationId: ORG_ID });

    expect(getStoredByokKeys).toHaveBeenLastCalledWith(expect.anything(), {
      type: 'organization',
      id: ORG_ID,
    });
    expect(decrypt.mock.calls).toEqual([['openrouter']]);
    expect(result.provider).toMatchObject({ type: 'openrouter', apiKey: 'user-openrouter-key' });
  });

  test('skips gateway catalog discovery when the owner has no gateway key', async () => {
    jest.mocked(shouldRouteToVercel).mockResolvedValue(false);
    jest.mocked(getModelInferenceUserByokProviders).mockResolvedValue([]);

    expect(await resolve()).toMatchObject({ provider: OPENROUTER, userByok: null });
    expect(getStoredByokKeys).toHaveBeenCalledTimes(1);
    expect(getModelGatewayUserByokProviders).not.toHaveBeenCalled();
  });

  test('decrypts only the inference provider key ranked above a gateway key', async () => {
    const decrypt = storeKeys(vercelKey, anthropicKey);

    expect((await resolve()).userByok).toEqual([anthropicKey]);
    expect(decrypt.mock.calls).toEqual([['anthropic']]);
  });

  test('ignores a gateway key whose gateway cannot serve the model', async () => {
    jest.mocked(shouldRouteToVercel).mockResolvedValue(false);
    jest.mocked(getModelGatewayUserByokProviders).mockResolvedValue(['openrouter']);
    storeKeys(vercelKey);

    expect(await resolve()).toMatchObject({ provider: OPENROUTER, userByok: null });
    expect(canRouteToVercel).not.toHaveBeenCalled();
  });

  test('uses the personal Vercel key for a free Vercel-only model with a BYOK-only provider', async () => {
    const modelId = 'reflection/beam-contributor';
    storeKeys(vercelKey);
    jest.mocked(getModelInferenceUserByokProviders).mockResolvedValue([]);
    jest.mocked(getModelGatewayUserByokProviders).mockResolvedValue(['vercel-ai-gateway']);

    const result = await resolve({
      ...providerInput(modelId),
      kiloIgnoredProviders: ['reflection'],
    });

    expect(result).toMatchObject({
      provider: { type: 'vercel', apiKey: vercelKey.decryptedAPIKey },
      userByok: [vercelKey],
      isFree: true,
    });
    expect(canRouteToVercel).toHaveBeenCalledWith(modelId, undefined);
  });
});

const TEST_PROVIDER_LISTING: DirectByokProviderListing = {
  dataPolicy: {
    training: false,
    retainsPrompts: false,
    canPublish: false,
    termsOfServiceURL: 'https://provider.example/terms',
    privacyPolicyURL: 'https://provider.example/privacy',
  },
  icon: { url: 'https://provider.example/icon.png' },
};

function policyName(id: 'nvidia-byok' | 'opencode-go' | 'synthetic' | 'zai-coding') {
  switch (id) {
    case 'nvidia-byok':
      return { openrouter_inference_provider_id: 'nvidia' } as const;
    case 'zai-coding':
      return { openrouter_inference_provider_id: 'z-ai' } as const;
    default:
      return { provider_listing: TEST_PROVIDER_LISTING };
  }
}

describe('getProvider direct BYOK routing', () => {
  afterEach(() => {
    jest.mocked(getDirectByokModel).mockReset().mockResolvedValue(null);
    jest.mocked(findDirectByokCatalogModels).mockReset().mockResolvedValue([]);
    jest.mocked(getDirectByokCatalogModelId).mockReset().mockResolvedValue(null);
    jest
      .mocked(getByokCredentials)
      .mockReset()
      .mockResolvedValue({ kind: 'credentials', credentials: [] });
    storeKeys();
  });

  test.each(['nvidia-byok', 'opencode-go'] as const)(
    'retains %s BYOK ownership and removes routing config before the provider transform',
    async providerId => {
      const directByokTransform = jest.fn((context: TransformRequestContext) => {
        expect(context.request.body.provider).toBeUndefined();
      });
      jest.mocked(getDirectByokModel).mockResolvedValue({
        provider: {
          id: providerId,
          ...policyName(providerId),
          ...apiKeyUpstream({
            apiUrl: 'https://direct-byok.example/v1',
            supportedChatApis: ['chat_completions', 'responses', 'messages'],
            responseTransforms: ReasoningDetailsTransform.ReasoningContent,
          }),
          transformRequest: directByokTransform,
          models: async () => [],
        },
        model: {
          id: 'upstream-model',
          name: 'Upstream Model',
          context_length: 1000,
          max_completion_tokens: 1000,
        },
      });
      const decrypt = storeKeys({ decryptedAPIKey: 'user-direct-key', providerId });

      const result = await getProvider(
        getProviderInput(providerInput(`${providerId}/upstream-model`))
      );
      const route = await firstRoute(result);

      const request: GatewayRequest = {
        kind: 'chat_completions',
        body: {
          model: `${providerId}/upstream-model`,
          messages: [],
          provider: { only: ['openai'], data_collection: 'deny' },
        },
      };
      await route.provider.transformRequest({
        provider: route.provider,
        model: `${providerId}/upstream-model`,
        request,
        originalHeaders: getFraudDetectionHeaders(new Headers()),
        extraHeaders: {},
        userByok: route.userByok,
        kilo_user_id: user.id,
        organization_id: null,
        session_id: null,
      });

      expect(getStoredByokKeys).toHaveBeenCalledTimes(1);
      expect(getStoredByokKeys).toHaveBeenLastCalledWith(expect.anything(), {
        type: 'user',
        id: user.id,
      });
      expect(getByokCredentials).not.toHaveBeenCalled();
      expect(decrypt.mock.calls).toEqual([[providerId]]);
      expect(route.provider.type).toBe('direct-byok');
      expect(route.provider.responseTransforms).toBe(ReasoningDetailsTransform.ReasoningContent);
      expect(route.userByok).toEqual([{ decryptedAPIKey: 'user-direct-key', providerId }]);
      expect(directByokTransform).toHaveBeenCalledTimes(1);
      expect(request.body).not.toHaveProperty('provider');
      expect(request.body.model).toBe('upstream-model');
    }
  );

  test('uses the upstream a provider resolves from the stored credential', async () => {
    const resolveUpstream = jest.fn(async (_input: DirectByokResolveUpstreamInput) => ({
      apiUrl: 'https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1',
      apiUrlOverrides: {},
      disableUrlSuffix: false,
      apiKey: '',
      apiKeyHeader: null,
      supportedChatApis: ['chat_completions'] as const,
      responseTransforms: null,
      awsBedrock: {
        type: 'aws_bedrock' as const,
        region: 'eu-west-1',
        access_key_id: 'AKIDEXAMPLE',
        secret_access_key: 'secret',
      },
    }));
    jest.mocked(getDirectByokModel).mockResolvedValue({
      provider: {
        id: 'nvidia-byok',
        openrouter_inference_provider_id: 'nvidia',
        transformRequest() {},
        models: async () => [],
        supportedChatApis: ['chat_completions'],
        resolveUpstream,
        chatCompletionsHeaders: () => ({}),
      },
      model: {
        id: 'zai.glm-5',
        name: 'GLM-5',
        context_length: 1000,
        max_completion_tokens: 1000,
      },
    });
    storeKeys({ decryptedAPIKey: '{"stored":"credential"}', providerId: 'nvidia-byok' });

    const input = providerInput('nvidia-byok/zai.glm-5');
    const result = await getProvider(
      getProviderInput({
        ...input,
        request: { kind: 'chat_completions', body: { ...input.request.body, stream: true } },
      })
    );
    const route = await firstRoute(result);

    expect(resolveUpstream).toHaveBeenCalledWith({
      credential: '{"stored":"credential"}',
      model: expect.objectContaining({ id: 'zai.glm-5' }),
      stream: true,
    });
    expect(route.provider).toMatchObject({
      type: 'direct-byok',
      apiUrl: 'https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1',
      apiKey: '',
      supportedChatApis: ['chat_completions'],
      awsBedrock: { region: 'eu-west-1' },
    });
    expect(route.bypassAccessCheck).toBe(true);
  });

  test('rejects a direct BYOK model id whose key cannot be decrypted, instead of falling back', async () => {
    jest.mocked(getDirectByokModel).mockResolvedValue({
      provider: directByokProvider('synthetic'),
      model: directByokModel('hf:moonshotai/Kimi-K2.6'),
    });
    storeKeys({ decryptedAPIKey: 'synthetic-key', providerId: 'synthetic', unreadable: true });
    const decisions: ProviderRoutingDecision[] = [];
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const input = providerInput('synthetic/hf:moonshotai/Kimi-K2.6');
    const result = await getProvider(
      getProviderInput({ ...input, onDecision: decision => decisions.push(decision) })
    );
    errorSpy.mockRestore();

    expect(result).toEqual({ kind: 'byok-key-unreadable', providerModelId: true });
    expect(decisions).toHaveLength(1);
    expect(decisions[0].steps).toContainEqual({
      step: 'direct-byok-model',
      outcome: 'rejected',
      provider_id: 'synthetic',
      reason: 'unreadable-credential',
    });
  });

  function directByokProvider(
    id: 'synthetic' | 'zai-coding',
    supportedChatApis: GatewayRequest['kind'][] = ['chat_completions']
  ): DirectByokProvider {
    return {
      id,
      models_dev_id: id,
      ...policyName(id),
      ...apiKeyUpstream({
        apiUrl: `https://${id}.example/v1`,
        supportedChatApis,
        responseTransforms: null,
      }),
      transformRequest: jest.fn(),
      models: async () => [],
    };
  }

  function directByokModel(id: string, catalog_model_id?: string) {
    return { id, name: id, context_length: 1000, max_completion_tokens: 1000, catalog_model_id };
  }

  test.each([
    { catalogModelId: 'moonshotai/kimi-k2.6' as string | null },
    { catalogModelId: null },
  ])(
    'rejects a bespoke id whose key serves catalog ids (catalog id $catalogModelId)',
    async ({ catalogModelId }) => {
      jest.mocked(getDirectByokModel).mockResolvedValue({
        provider: directByokProvider('synthetic'),
        model: directByokModel('hf:moonshotai/Kimi-K2.6', catalogModelId ?? undefined),
      });
      jest.mocked(getDirectByokCatalogModelId).mockResolvedValue(catalogModelId);
      storeKeys({
        decryptedAPIKey: 'synthetic-key',
        providerId: 'synthetic',
        serveCatalogModels: true,
      });

      const result = await getProvider(
        getProviderInput(providerInput('synthetic/hf:moonshotai/kimi-k2.6'))
      );

      expect(result).toEqual({
        kind: 'direct-byok-catalog-only',
        keyLabel: 'Synthetic key',
        catalogModelId,
      });
    }
  );

  describe('a bespoke direct BYOK model id', () => {
    const SYNTHETIC_MODEL = 'synthetic/hf:moonshotai/kimi-k2.6';

    function useSyntheticModel(catalogModelId: string | null = null) {
      jest.mocked(getDirectByokModel).mockResolvedValue({
        provider: directByokProvider('synthetic'),
        model: directByokModel('hf:moonshotai/Kimi-K2.6', catalogModelId ?? undefined),
      });
      jest.mocked(getDirectByokCatalogModelId).mockResolvedValue(catalogModelId);
    }

    test('decrypts its key from the same stored read the route plan uses', async () => {
      useSyntheticModel();
      const decrypt = storeKeys({ decryptedAPIKey: 'synthetic-key', providerId: 'synthetic' });

      const result = await getProvider(getProviderInput(providerInput(SYNTHETIC_MODEL)));
      const route = await firstRoute(result);

      expect(route.userByok).toEqual([
        { decryptedAPIKey: 'synthetic-key', providerId: 'synthetic' },
      ]);
      expect(getStoredByokKeys).toHaveBeenCalledTimes(1);
      expect(getByokCredentials).not.toHaveBeenCalled();
      expect(decrypt.mock.calls).toEqual([['synthetic']]);
    });

    test('reads no keys again when the request supplies its loader', async () => {
      useSyntheticModel();
      const decrypt = storeKeys({ decryptedAPIKey: 'synthetic-key', providerId: 'synthetic' });
      const supplied = await getStoredByokKeys({} as never, { type: 'user', id: user.id });
      jest.mocked(getStoredByokKeys).mockClear();
      const loadStoredByokKeys = jest.fn(async () => supplied);

      const result = await getProvider(
        getProviderInput({ ...providerInput(SYNTHETIC_MODEL), loadStoredByokKeys })
      );
      const route = await firstRoute(result);

      expect(route.userByok).toEqual([
        { decryptedAPIKey: 'synthetic-key', providerId: 'synthetic' },
      ]);
      expect(loadStoredByokKeys).toHaveBeenCalledTimes(1);
      expect(getStoredByokKeys).not.toHaveBeenCalled();
      expect(getByokCredentials).not.toHaveBeenCalled();
      expect(decrypt).toHaveBeenCalledTimes(1);
    });

    test('still answers catalog-only for a key in catalog mode, without decrypting it', async () => {
      useSyntheticModel('moonshotai/kimi-k2.6');
      const decrypt = storeKeys({
        decryptedAPIKey: 'synthetic-key',
        providerId: 'synthetic',
        serveCatalogModels: true,
      });

      const result = await getProvider(getProviderInput(providerInput(SYNTHETIC_MODEL)));

      expect(result).toEqual({
        kind: 'direct-byok-catalog-only',
        keyLabel: 'Synthetic key',
        catalogModelId: 'moonshotai/kimi-k2.6',
      });
      expect(decrypt).not.toHaveBeenCalled();
      expect(getByokCredentials).not.toHaveBeenCalled();
    });

    test('does not use a disabled key, and takes Kilo’s route when falling back is allowed', async () => {
      useSyntheticModel();
      const decrypt = storeKeys({
        decryptedAPIKey: 'synthetic-key',
        providerId: 'synthetic',
        isEnabled: false,
      });

      const result = await getProvider(
        getProviderInput({ ...providerInput(SYNTHETIC_MODEL), byokKiloCreditsFallback: true })
      );

      expect(result).not.toMatchObject({ kind: 'direct-byok-catalog-only' });
      expect(decrypt).not.toHaveBeenCalled();
      const route = await firstRoute(result);
      expect(route.userByok).toBeNull();
    });

    test('takes Kilo’s route for a disabled key whatever the fallback setting', async () => {
      useSyntheticModel();
      const decrypt = storeKeys({
        decryptedAPIKey: 'synthetic-key',
        providerId: 'synthetic',
        isEnabled: false,
      });

      for (const byokKiloCreditsFallback of [false, true]) {
        const result = await getProvider(
          getProviderInput({ ...providerInput(SYNTHETIC_MODEL), byokKiloCreditsFallback })
        );

        expect(result.kind).toBe('provider');
        expect((await firstRoute(result)).userByok).toBeNull();
      }
      expect(decrypt).not.toHaveBeenCalled();
    });

    test('gives an anonymous caller no key, and reads no stored keys', async () => {
      useSyntheticModel();
      const decrypt = storeKeys({ decryptedAPIKey: 'synthetic-key', providerId: 'synthetic' });

      const result = await getProvider(
        getProviderInput({
          ...providerInput(SYNTHETIC_MODEL),
          user: createAnonymousContext('127.0.0.1'),
        })
      );

      expect(getStoredByokKeys).not.toHaveBeenCalled();
      expect(getByokCredentials).not.toHaveBeenCalled();
      expect(decrypt).not.toHaveBeenCalled();
      expect(result).not.toMatchObject({ kind: 'direct-byok-catalog-only' });
    });
  });

  test('serves a catalog id through the first catalog-mode key, subject to access checks', async () => {
    const synthetic = directByokProvider('synthetic');
    const zaiCoding = directByokProvider('zai-coding');
    jest.mocked(findDirectByokCatalogModels).mockResolvedValue([
      { provider: synthetic, model: directByokModel('hf:moonshotai/Kimi-K2.6') },
      { provider: zaiCoding, model: directByokModel('kimi-k2.6') },
    ]);
    const decrypt = storeKeys(
      { decryptedAPIKey: 'synthetic-key', providerId: 'synthetic', serveCatalogModels: false },
      { decryptedAPIKey: 'zai-key', providerId: 'zai-coding', serveCatalogModels: true }
    );

    const result = await getProvider(
      getProviderInput({
        ...providerInput('moonshotai/kimi-k2.6'),
        organizationId: ORG_ID,
      })
    );
    const route = await firstRoute(result);

    expect(getStoredByokKeys).toHaveBeenLastCalledWith(expect.anything(), {
      type: 'organization',
      id: ORG_ID,
    });
    expect(decrypt.mock.calls).toEqual([['zai-coding']]);
    expect(route.provider).toMatchObject({
      type: 'direct-byok',
      apiUrl: 'https://zai-coding.example/v1',
      apiKey: 'zai-key',
    });
    expect(route.userByok).toEqual([{ decryptedAPIKey: 'zai-key', providerId: 'zai-coding' }]);
    expect(route.bypassAccessCheck).toBe(false);

    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: { model: 'moonshotai/kimi-k2.6', messages: [], provider: { only: ['openai'] } },
    };
    await route.provider.transformRequest({
      provider: route.provider,
      model: 'moonshotai/kimi-k2.6',
      request,
      originalHeaders: getFraudDetectionHeaders(new Headers()),
      extraHeaders: {},
      userByok: route.userByok,
      kilo_user_id: user.id,
      organization_id: ORG_ID,
      session_id: null,
    });
    expect(request.body.model).toBe('kimi-k2.6');
    expect(request.body).not.toHaveProperty('provider');
  });

  test('keeps a free catalog model free across direct BYOK and managed fallback', async () => {
    jest.mocked(findDirectByokCatalogModels).mockResolvedValue([
      {
        provider: directByokProvider('synthetic'),
        model: directByokModel('hf:vendor/free-model'),
      },
    ]);
    storeKeys({
      decryptedAPIKey: 'synthetic-key',
      providerId: 'synthetic',
      serveCatalogModels: true,
    });
    const result = await getProvider(
      getProviderInput({
        ...providerInput('vendor/model:free'),
        byokKiloCreditsFallback: true,
      })
    );
    expectProviderResult(result);
    const [primary, fallback] = result.routes;
    expect(await primary()).toMatchObject({ provider: { type: 'direct-byok' }, isFree: true });
    expect(await fallback?.()).toMatchObject({
      userByok: null,
      isFree: true,
      kiloCreditsFallback: true,
    });
  });

  test('skips catalog-mode keys whose provider the organization policy does not admit before loading them', async () => {
    jest.mocked(findDirectByokCatalogModels).mockResolvedValue([
      {
        provider: directByokProvider('synthetic'),
        model: directByokModel('hf:moonshotai/Kimi-K2.6'),
      },
      { provider: directByokProvider('zai-coding'), model: directByokModel('kimi-k2.6') },
    ]);
    const decrypt = storeKeys({
      decryptedAPIKey: 'zai-key',
      providerId: 'zai-coding',
      serveCatalogModels: true,
    });
    const isDirectByokProviderAllowed = jest.fn(
      async (target: DirectByokPolicyTarget) =>
        target.kind === 'provider' && target.providerSlug === 'z-ai'
    );

    const result = await getProvider(
      getProviderInput({
        ...providerInput('moonshotai/kimi-k2.6'),
        organizationId: ORG_ID,
        isDirectByokProviderAllowed,
      })
    );

    expect(isDirectByokProviderAllowed.mock.calls).toEqual([
      [{ kind: 'provider', providerSlug: 'synthetic' }],
      [{ kind: 'provider', providerSlug: 'z-ai' }],
    ]);
    expect(getStoredByokKeys).toHaveBeenLastCalledWith(expect.anything(), {
      type: 'organization',
      id: ORG_ID,
    });
    expect(decrypt.mock.calls).toEqual([['zai-coding']]);
    expect(await firstRoute(result)).toMatchObject({
      provider: { type: 'direct-byok', apiKey: 'zai-key' },
      bypassAccessCheck: false,
      directByokPolicyTarget: { kind: 'provider', providerSlug: 'z-ai' },
    });
  });

  test('takes the next route when the organization policy admits no catalog-mode key provider', async () => {
    jest.mocked(findDirectByokCatalogModels).mockResolvedValue([
      {
        provider: directByokProvider('synthetic'),
        model: directByokModel('hf:moonshotai/Kimi-K2.6'),
      },
    ]);
    jest.mocked(shouldRouteToVercel).mockResolvedValue(false);
    jest.mocked(getModelInferenceUserByokProviders).mockResolvedValue([]);
    jest.mocked(getModelGatewayUserByokProviders).mockResolvedValue([]);
    const decrypt = storeKeys({
      decryptedAPIKey: 'synthetic-key',
      providerId: 'synthetic',
      serveCatalogModels: true,
    });

    const result = await getProvider(
      getProviderInput({
        ...providerInput('moonshotai/kimi-k2.6'),
        organizationId: ORG_ID,
        isDirectByokProviderAllowed: async () => false,
      })
    );

    expect(decrypt).not.toHaveBeenCalled();
    expect(await firstRoute(result)).toMatchObject({ provider: OPENROUTER, userByok: null });
  });

  test('keeps the Kilo route for a catalog id without a catalog-mode key', async () => {
    jest.mocked(findDirectByokCatalogModels).mockResolvedValue([
      {
        provider: directByokProvider('synthetic'),
        model: directByokModel('hf:moonshotai/Kimi-K2.6'),
      },
    ]);
    storeKeys({
      decryptedAPIKey: 'synthetic-key',
      providerId: 'synthetic',
      serveCatalogModels: false,
    });

    jest.mocked(shouldRouteToVercel).mockResolvedValue(false);
    jest.mocked(getModelInferenceUserByokProviders).mockResolvedValue([]);
    jest.mocked(getModelGatewayUserByokProviders).mockResolvedValue([]);

    const result = await getProvider(getProviderInput(providerInput('moonshotai/kimi-k2.6')));

    expect(await firstRoute(result)).toMatchObject({ provider: OPENROUTER, userByok: null });
  });

  test('skips catalog-mode keys whose upstream cannot serve the API kind', async () => {
    jest.mocked(findDirectByokCatalogModels).mockResolvedValue([
      { provider: directByokProvider('synthetic'), model: directByokModel('hf:openai/gpt-oss') },
      {
        provider: directByokProvider('zai-coding', ['chat_completions', 'responses']),
        model: directByokModel('gpt-oss'),
      },
    ]);
    storeKeys(
      { decryptedAPIKey: 'synthetic-key', providerId: 'synthetic', serveCatalogModels: true },
      { decryptedAPIKey: 'zai-key', providerId: 'zai-coding', serveCatalogModels: true }
    );

    const result = await getProvider(getProviderInput(responsesInput('openai/gpt-oss')));

    expect(await firstRoute(result)).toMatchObject({
      provider: { type: 'direct-byok', apiKey: 'zai-key' },
      bypassAccessCheck: false,
    });
  });

  test('never takes the Kilo route when the catalog-mode keys cannot serve the API kind', async () => {
    jest
      .mocked(findDirectByokCatalogModels)
      .mockResolvedValue([
        { provider: directByokProvider('synthetic'), model: directByokModel('hf:openai/gpt-oss') },
      ]);
    const decrypt = storeKeys({
      decryptedAPIKey: 'synthetic-key',
      providerId: 'synthetic',
      serveCatalogModels: true,
    });

    jest.mocked(getModelInferenceUserByokProviders).mockResolvedValue([]);
    jest.mocked(getModelGatewayUserByokProviders).mockResolvedValue([]);
    jest.mocked(shouldRouteToVercel).mockResolvedValue(false);

    const result = await getProvider(getProviderInput(responsesInput('openai/gpt-oss')));

    expect(result).toEqual({
      kind: 'direct-byok-unsupported-api-kind',
      providerId: 'synthetic',
      keyLabel: 'Synthetic key',
      supportedApiKinds: ['chat_completions'],
    });
    expect(decrypt).not.toHaveBeenCalled();
  });

  test('lets another BYOK key serve an API kind the catalog-mode keys cannot', async () => {
    jest
      .mocked(findDirectByokCatalogModels)
      .mockResolvedValue([
        { provider: directByokProvider('synthetic'), model: directByokModel('hf:openai/gpt-oss') },
      ]);
    jest.mocked(getModelInferenceUserByokProviders).mockResolvedValue(['openai']);
    storeKeys(
      { decryptedAPIKey: 'synthetic-key', providerId: 'synthetic', serveCatalogModels: true },
      { decryptedAPIKey: 'openai-key', providerId: 'openai' }
    );

    const result = await getProvider(getProviderInput(responsesInput('openai/gpt-oss')));

    expect(await firstRoute(result)).toMatchObject({
      provider: VERCEL_AI_GATEWAY,
      userByok: [{ decryptedAPIKey: 'openai-key', providerId: 'openai' }],
    });
  });
});
