import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { generateText } from 'ai';
import {
  COMPATIBLE_USER_AGENT,
  type DirectByokModel,
  type DirectByokProvider,
  type DirectByokUpstream,
} from './types';
import type * as DirectByokTypes from './types';
import type * as OpenCodeGoModule from './opencode-go';
import type { UserByokProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { requestUrlOf } from '@kilocode/web-shared/tests/helpers/request-body.helper';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  readDb: {},
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  getEnabledByokProviders: jest.fn(),
}));

function enabledKeys(...providerIds: UserByokProviderId[]) {
  return providerIds.map(providerId => ({ providerId, serveCatalogModels: false }));
}

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/model-settings', () => ({
  getAiSdkProvider: jest.fn(),
}));

jest.mock('./direct-byok-definitions', () => {
  const providers = [
    {
      id: 'chutes-byok',
      ...jest.requireActual<typeof DirectByokTypes>('./types').apiKeyUpstream({
        apiUrl: 'https://chutes.example.com/v1',
        supportedChatApis: ['chat_completions'],
        responseTransforms: 'reasoning-content',
      }),
      models: jest.fn(async () => [
        {
          id: 'supported-model',
          name: 'Supported Model',
          description: 'Curated provider copy.',
          flags: ['reasoning'],
          context_length: 4096,
          max_completion_tokens: 1024,
          reasoning_options: [{ type: 'effort', values: ['high'] }],
        },
        {
          id: 'non-reasoning-model',
          name: 'Non-reasoning Model',
          context_length: 4096,
          max_completion_tokens: 1024,
        },
      ]),
      transformRequest: jest.fn(),
    },
    {
      id: 'orcarouter',
      ...jest.requireActual<typeof DirectByokTypes>('./types').apiKeyUpstream({
        apiUrl: 'https://orcarouter.example.com/v1',
        supportedChatApis: ['chat_completions'],
        responseTransforms: 'reasoning-content',
      }),
      models: jest.fn(async () => [
        {
          id: 'other-model',
          name: 'Other Model',
          context_length: 4096,
          max_completion_tokens: 1024,
        },
      ]),
      transformRequest: jest.fn(),
    },
  ];
  return { __esModule: true, default: providers, directByokProviderList: providers };
});

describe('createAiSdkProvider session headers', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function mockCompletions() {
    return jest.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({
        id: 'test-completion',
        object: 'chat.completion',
        created: 0,
        model: 'test-model',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'Hi' }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })
    );
  }

  test('keeps an OpenCode Go probe session stable across SDK retries and isolates new probes', async () => {
    const { createAiSdkProvider } = await import('.');
    const openCodeGo = jest.requireActual<typeof OpenCodeGoModule>('./opencode-go').default;
    const fetchMock = mockCompletions().mockResolvedValueOnce(
      new Response('Temporary failure', { status: 500 })
    );
    const firstProbe = await createAiSdkProvider(openCodeGo, 'test-key', 'test-model');

    await generateText({ model: firstProbe('test-model'), prompt: 'Say hi', maxRetries: 1 });
    await generateText({
      model: (await createAiSdkProvider(openCodeGo, 'test-key', 'test-model'))('test-model'),
      prompt: 'Say hi',
      maxRetries: 0,
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const headers = fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers));
    const session = headers[0].get('x-opencode-session');
    expect(session).toEqual(expect.any(String));
    expect(session).not.toBe('');
    expect(headers[1].get('x-opencode-session')).toBe(session);
    expect(headers[2].get('x-opencode-session')).not.toBe(session);
    for (const header of headers) {
      expect(header.get('authorization')).toBe('Bearer test-key');
      expect(header.get('user-agent')).toBe(COMPATIBLE_USER_AGENT);
    }
  });

  test('does not add OpenCode session headers to other direct providers', async () => {
    const { createAiSdkProvider } = await import('.');
    const { directByokProviders } = await loadDirectByokModule();
    const fetchMock = mockCompletions();

    await generateText({
      model: (await createAiSdkProvider(directByokProviders[0], 'test-key', 'test-model'))(
        'test-model'
      ),
      prompt: 'Say hi',
      maxRetries: 0,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).has('x-opencode-session')).toBe(false);
  });
});

describe('createAiSdkProvider resolved upstream', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const baseUpstream: DirectByokUpstream = {
    apiUrl: 'https://upstream.example/v1',
    apiUrlOverrides: {},
    disableUrlSuffix: false,
    apiKey: 'resolved-key',
    apiKeyHeader: null,
    supportedChatApis: ['chat_completions'],
    responseTransforms: null,
  };

  function providerWith(upstream: DirectByokUpstream): DirectByokProvider {
    return {
      id: 'chutes-byok',
      openrouter_inference_provider_id: 'chutes',
      supportedChatApis: upstream.supportedChatApis,
      resolveUpstream: async () => upstream,
      chatCompletionsHeaders: (resolved): Record<string, string> =>
        resolved.apiKeyHeader ? { [resolved.apiKeyHeader]: resolved.apiKey } : {},
      transformRequest() {},
      models: async () => [],
    };
  }

  async function sendTestRequest(upstream: DirectByokUpstream) {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({
        id: 'test-completion',
        object: 'chat.completion',
        created: 0,
        model: 'test-model',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'Hi' }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })
    );
    const { createAiSdkProvider } = await import('.');
    const aiSdkProvider = await createAiSdkProvider(providerWith(upstream), 'stored', 'test-model');
    await generateText({ model: aiSdkProvider('test-model'), prompt: 'Say hi', maxRetries: 0 });
    const [url, init] = fetchMock.mock.calls[0];
    return { url: requestUrlOf(url), headers: new Headers(init?.headers) };
  }

  test('uses the Chat Completions URL override and the x-api-key header', async () => {
    const { url, headers } = await sendTestRequest({
      ...baseUpstream,
      apiUrlOverrides: { chat_completions: 'https://chat.upstream.example/v2' },
      apiKeyHeader: 'x-api-key',
    });

    expect(url).toBe('https://chat.upstream.example/v2/chat/completions');
    expect(headers.get('x-api-key')).toBe('resolved-key');
    expect(headers.has('authorization')).toBe(false);
  });

  test('signs requests for AWS Bedrock credentials instead of sending a bearer key', async () => {
    const { headers } = await sendTestRequest({
      ...baseUpstream,
      apiKey: '',
      awsBedrock: {
        type: 'aws_bedrock',
        region: 'eu-west-1',
        access_key_id: 'AKIDEXAMPLE',
        secret_access_key: 'secret',
      },
    });

    expect(headers.get('authorization')).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-west-1\/bedrock\/aws4_request/
    );
  });

  test('posts to the URL itself when the upstream disables the path suffix', async () => {
    const { url } = await sendTestRequest({
      ...baseUpstream,
      apiUrl: 'https://upstream.example/models/test-model:predict',
      disableUrlSuffix: true,
    });

    expect(url).toBe('https://upstream.example/models/test-model:predict');
  });

  test('rejects models the provider does not serve over Chat Completions', async () => {
    const { createAiSdkProvider } = await import('.');

    await expect(
      createAiSdkProvider(
        providerWith({ ...baseUpstream, supportedChatApis: ['messages'] }),
        'stored',
        'test-model'
      )
    ).rejects.toThrow('chutes-byok does not serve test-model over Chat Completions');
  });
});

async function loadDirectByokModule() {
  const directByokProviders = (await import('./direct-byok-definitions')).default;
  const {
    getDirectByokModel,
    getDirectByokModelsForOrganization,
    getDirectByokModelsForUser,
    getDirectByokOwnerSnapshot,
  } = await import('.');

  return {
    directByokProviders,
    getDirectByokModel,
    getDirectByokModelsForOrganization,
    getDirectByokModelsForUser,
    getDirectByokOwnerSnapshot,
  };
}

describe('getDirectByokModel', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('skips loading model lists when the provider prefix is not direct BYOK', async () => {
    const { directByokProviders, getDirectByokModel } = await loadDirectByokModule();

    await expect(getDirectByokModel('openrouter/supported-model')).resolves.toBeNull();

    expect(directByokProviders[0].models).not.toHaveBeenCalled();
    expect(directByokProviders[1].models).not.toHaveBeenCalled();
  });

  test('returns null for a model the matching provider does not serve', async () => {
    const { directByokProviders, getDirectByokModel } = await loadDirectByokModule();

    await expect(getDirectByokModel('chutes-byok/absent-model')).resolves.toBeNull();

    expect(directByokProviders[0].models).toHaveBeenCalledTimes(1);
    expect(directByokProviders[1].models).not.toHaveBeenCalled();
  });

  test('loads only the model list for the matching provider prefix', async () => {
    const { directByokProviders, getDirectByokModel } = await loadDirectByokModule();

    const result = await getDirectByokModel('chutes-byok/supported-model');

    expect(result?.model?.id).toBe('supported-model');
    expect(result?.provider?.id).toBe('chutes-byok');
    expect(directByokProviders[0].models).toHaveBeenCalledTimes(1);
    expect(directByokProviders[1].models).not.toHaveBeenCalled();
  });

  test.each([
    ['the provider prefix', 'CHUTES-BYOK/supported-model'],
    ['the model id', 'chutes-byok/SUPPORTED-Model'],
    ['both', 'Chutes-Byok/Supported-Model'],
  ])('resolves an id that differs in %s', async (_, requestedModel) => {
    const { getDirectByokModel } = await loadDirectByokModule();

    const result = await getDirectByokModel(requestedModel);

    expect(result?.model?.id).toBe('supported-model');
    expect(result?.provider?.id).toBe('chutes-byok');
  });

  test('advertises only the reasoning parameter for reasoning models', async () => {
    const { getDirectByokModelsForUser } = await loadDirectByokModule();
    const { getEnabledByokProviders } = await import('@kilocode/web-shared/lib/ai-gateway/byok');
    jest.mocked(getEnabledByokProviders).mockResolvedValueOnce(enabledKeys('chutes-byok'));

    const models = await getDirectByokModelsForUser('user-id');

    expect(models[0].supported_parameters).toEqual([
      'max_tokens',
      'temperature',
      'tools',
      'reasoning',
    ]);
    expect(models[1].supported_parameters).toEqual(['max_tokens', 'temperature', 'tools']);
    expect(models.flatMap(model => model.supported_parameters)).not.toContain('include_reasoning');
    expect(models[0].opencode.variants).toEqual({
      high: { reasoning: { enabled: true, effort: 'high' } },
    });
    expect(models[0].opencode.reasoning_options).toEqual([{ type: 'effort', values: ['high'] }]);
    expect(models[1].opencode.reasoning_options).toBeUndefined();
  });

  test('uses the default AI SDK provider unless a model-specific provider applies', async () => {
    const { getDirectByokModelsForUser } = await loadDirectByokModule();
    const { getEnabledByokProviders } = await import('@kilocode/web-shared/lib/ai-gateway/byok');
    const { getAiSdkProvider } =
      await import('@kilocode/web-shared/lib/ai-gateway/providers/model-settings');
    jest.mocked(getEnabledByokProviders).mockResolvedValueOnce(enabledKeys('chutes-byok'));
    jest.mocked(getAiSdkProvider).mockReturnValueOnce('anthropic').mockReturnValueOnce(undefined);

    const models = await getDirectByokModelsForUser('user-id');

    expect(models.map(model => model.opencode.ai_sdk_provider)).toEqual(['anthropic', undefined]);
  });

  test("uses a provider's own AI SDK choice over the model-name classification", async () => {
    const { directByokProviders, getDirectByokModelsForUser } = await loadDirectByokModule();
    const { getEnabledByokProviders } = await import('@kilocode/web-shared/lib/ai-gateway/byok');
    const { getAiSdkProvider } =
      await import('@kilocode/web-shared/lib/ai-gateway/providers/model-settings');
    const provider: DirectByokProvider = directByokProviders[0];
    const previousGetAiSdkProvider = provider.getAiSdkProvider;
    jest.mocked(getEnabledByokProviders).mockResolvedValueOnce(enabledKeys('chutes-byok'));
    jest.mocked(getAiSdkProvider).mockReturnValue('anthropic');

    try {
      // The module under test reads its own default export, so the stub has to live on that
      // shared definition; the finally block restores the value the definition had before.
      provider.getAiSdkProvider = () => ({ aiSdkProvider: undefined });
      const models = await getDirectByokModelsForUser('user-id');

      expect(models.map(model => model.opencode.ai_sdk_provider)).toEqual([undefined, undefined]);
      expect(getAiSdkProvider).not.toHaveBeenCalled();
    } finally {
      provider.getAiSdkProvider = previousGetAiSdkProvider;
      jest.mocked(getAiSdkProvider).mockReset();
    }
  });

  test('derives the AI SDK provider from the chat API a provider assigns each model', async () => {
    const { directByokProviders, getDirectByokModelsForUser } = await loadDirectByokModule();
    const { getEnabledByokProviders } = await import('@kilocode/web-shared/lib/ai-gateway/byok');
    const { getAiSdkProvider } =
      await import('@kilocode/web-shared/lib/ai-gateway/providers/model-settings');
    const provider: DirectByokProvider = directByokProviders[0];
    const previousGetModelChatApi = provider.getModelChatApi;
    jest.mocked(getEnabledByokProviders).mockResolvedValueOnce(enabledKeys('chutes-byok'));

    try {
      provider.getModelChatApi = model =>
        model.id === 'supported-model' ? 'responses' : 'chat_completions';
      const models = await getDirectByokModelsForUser('user-id');

      expect(models.map(model => model.opencode.ai_sdk_provider)).toEqual(['openai', undefined]);
      expect(getAiSdkProvider).not.toHaveBeenCalled();
    } finally {
      provider.getModelChatApi = previousGetModelChatApi;
    }
  });

  test('offers only the variants the model list states', async () => {
    const { directByokProviders, getDirectByokModelsForUser } = await loadDirectByokModule();
    const { getEnabledByokProviders } = await import('@kilocode/web-shared/lib/ai-gateway/byok');
    jest.mocked(getEnabledByokProviders).mockResolvedValueOnce(enabledKeys('chutes-byok'));
    const provider: DirectByokProvider = directByokProviders[0];
    const [supportedModel] = await provider.models();
    jest.mocked(provider.models).mockResolvedValueOnce([
      supportedModel,
      {
        id: 'claude-opus-5.5',
        name: 'Claude Opus 5.5',
        flags: ['reasoning'],
        context_length: 4096,
        max_completion_tokens: 1024,
      },
    ]);

    const models = await getDirectByokModelsForUser('user-id');

    expect(models[0].opencode.variants).toEqual({
      high: { reasoning: { enabled: true, effort: 'high' } },
    });
    expect(models[1].opencode.variants).toBeUndefined();
    expect(models[1].opencode.reasoning_options).toBeUndefined();
  });

  test('lists models from enabled provider ids without reading stored key material', async () => {
    const { getDirectByokModelsForUser, getDirectByokModelsForOrganization } =
      await loadDirectByokModule();
    const { getEnabledByokProviders } = await import('@kilocode/web-shared/lib/ai-gateway/byok');

    jest.mocked(getEnabledByokProviders).mockResolvedValueOnce(enabledKeys('chutes-byok'));
    const userModels = await getDirectByokModelsForUser('user-id');

    jest.mocked(getEnabledByokProviders).mockResolvedValueOnce(enabledKeys('orcarouter'));
    const organizationModels = await getDirectByokModelsForOrganization('organization-id');

    expect(getEnabledByokProviders).toHaveBeenCalledWith(expect.anything(), {
      type: 'user',
      id: 'user-id',
    });
    expect(getEnabledByokProviders).toHaveBeenCalledWith(expect.anything(), {
      type: 'organization',
      id: 'organization-id',
    });
    expect(userModels.map(model => model.id)).toEqual([
      'chutes-byok/supported-model',
      'chutes-byok/non-reasoning-model',
    ]);
    expect(organizationModels.map(model => model.id)).toEqual(['orcarouter/other-model']);
    for (const model of [...userModels, ...organizationModels]) {
      expect(model.hasUserByokAvailable).toBe(true);
      expect(model.isFree).toBe(false);
    }
  });

  test('returns the enabled keys alongside the bespoke models from one keys read', async () => {
    const { getDirectByokOwnerSnapshot } = await loadDirectByokModule();
    const { getEnabledByokProviders } = await import('@kilocode/web-shared/lib/ai-gateway/byok');
    const keys = enabledKeys('chutes-byok');
    jest.mocked(getEnabledByokProviders).mockResolvedValueOnce(keys);

    const snapshot = await getDirectByokOwnerSnapshot({ type: 'organization', id: 'org-id' });

    expect(getEnabledByokProviders).toHaveBeenCalledTimes(1);
    expect(snapshot.enabledKeys).toEqual(keys);
    expect(snapshot.models.map(model => model.id)).toEqual([
      'chutes-byok/supported-model',
      'chutes-byok/non-reasoning-model',
    ]);
  });

  test('carries a provider description into the catalog entry and leaves others empty', async () => {
    const { getDirectByokModelsForUser } = await loadDirectByokModule();
    const { getEnabledByokProviders } = await import('@kilocode/web-shared/lib/ai-gateway/byok');
    jest.mocked(getEnabledByokProviders).mockResolvedValueOnce(enabledKeys('chutes-byok'));

    const models = await getDirectByokModelsForUser('user-id');

    expect(models.map(model => ({ id: model.id, description: model.description }))).toEqual([
      { id: 'chutes-byok/supported-model', description: 'Curated provider copy.' },
      { id: 'chutes-byok/non-reasoning-model', description: '' },
    ]);
  });
});

describe('direct BYOK preferred indexes', () => {
  const providerModels = [
    [recommendedModel('first'), recommendedModel('second')],
    [recommendedModel('third')],
  ];

  function recommendedModel(id: string): DirectByokModel {
    return {
      id,
      name: id,
      flags: ['recommended'],
      context_length: 1000,
      max_completion_tokens: 100,
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test.each(['getDirectByokModelsForUser', 'getDirectByokModelsForOrganization'] as const)(
    '%s omits preferred indexes even for stored recommended models',
    async method => {
      const byok = await loadDirectByokModule();
      const { getEnabledByokProviders } = await import('@kilocode/web-shared/lib/ai-gateway/byok');
      byok.directByokProviders.forEach((provider: DirectByokProvider, index) => {
        jest.mocked(provider.models).mockResolvedValueOnce(providerModels[index]);
      });
      jest
        .mocked(getEnabledByokProviders)
        .mockResolvedValueOnce(enabledKeys('orcarouter', 'chutes-byok'));

      const models = await byok[method]('owner-id');

      expect(models.map(model => model.id)).toEqual([
        'chutes-byok/first',
        'chutes-byok/second',
        'orcarouter/third',
      ]);
      for (const model of models) {
        expect(model).not.toHaveProperty('preferredIndex');
      }
    }
  );
});

describe('cached direct BYOK model snapshots', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('reuses converted listings for the same model snapshot and refreshes on a new snapshot', async () => {
    const { directByokProviders, getDirectByokModelsForUser } = await loadDirectByokModule();
    const { getEnabledByokProviders } = await import('@kilocode/web-shared/lib/ai-gateway/byok');
    const { getAiSdkProvider } =
      await import('@kilocode/web-shared/lib/ai-gateway/providers/model-settings');
    const provider = directByokProviders[0];
    const model = (id: string): DirectByokModel => ({
      id,
      name: id,
      context_length: 4096,
      max_completion_tokens: 1024,
    });
    const snapshot = [model('alpha'), model('beta')];
    jest.mocked(provider.models).mockReset();
    jest
      .mocked(provider.models)
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce([model('alpha')]);
    jest.mocked(getEnabledByokProviders).mockResolvedValue(enabledKeys('chutes-byok'));
    jest.mocked(getAiSdkProvider).mockReset();

    const first = await getDirectByokModelsForUser('user-id');
    expect(jest.mocked(getAiSdkProvider)).toHaveBeenCalledTimes(2);

    const second = await getDirectByokModelsForUser('user-id');
    expect(jest.mocked(getAiSdkProvider)).toHaveBeenCalledTimes(2);
    expect(second).not.toBe(first);
    expect(second.map(listing => listing.id)).toEqual(first.map(listing => listing.id));

    const refreshed = await getDirectByokModelsForUser('user-id');
    expect(jest.mocked(getAiSdkProvider)).toHaveBeenCalledTimes(3);
    expect(refreshed.map(listing => listing.id)).toEqual(['chutes-byok/alpha']);
  });

  test('indexes a model snapshot by canonical id with first-match-wins and refresh invalidation', async () => {
    const { directByokProviders, getDirectByokModel } = await loadDirectByokModule();
    const provider = directByokProviders[0];
    let idReads = 0;
    const model = (id: string, name: string): DirectByokModel => {
      const entry = { name, context_length: 4096, max_completion_tokens: 1024 };
      Object.defineProperty(entry, 'id', {
        enumerable: true,
        get() {
          idReads++;
          return id;
        },
      });
      return entry as unknown as DirectByokModel;
    };
    const firstDuplicate = model('duplicate', 'first');
    const secondDuplicate = model('duplicate', 'second');
    const other = model('other', 'other');
    const snapshot = [firstDuplicate, secondDuplicate, other];
    jest.mocked(provider.models).mockReset();
    jest
      .mocked(provider.models)
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce([model('duplicate', 'refreshed')]);

    const first = await getDirectByokModel('chutes-byok/DUPLICATE');
    expect(first?.provider).toBe(provider);
    expect(first?.model).toBe(firstDuplicate);
    const readsAfterBuildingIndex = idReads;

    const second = await getDirectByokModel('CHUTES-BYOK/duplicate');
    expect(second?.model).toBe(firstDuplicate);
    await expect(getDirectByokModel('chutes-byok/absent')).resolves.toBeNull();
    expect(idReads).toBe(readsAfterBuildingIndex);

    const refreshed = await getDirectByokModel('chutes-byok/duplicate');
    expect(refreshed?.model).not.toBe(firstDuplicate);
    expect(refreshed?.model?.name).toBe('refreshed');
    expect(idReads).toBeGreaterThan(readsAfterBuildingIndex);
  });
});
