import { describe, expect, test } from '@jest/globals';
import {
  getDirectByokModelChatApis,
  getDirectByokUpstreamModelId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { directByokProviderList } from './direct-byok-definitions';
import type { DirectByokProvider } from './types';
import synthetic from './synthetic';

// Routing and the BYOK routing preview choose keys by `getDirectByokModelChatApis`, without the
// credential, while requests use the upstream resolved from it. The two must agree.
describe('getDirectByokModelChatApis', () => {
  test.each(
    directByokProviderList
      .filter(provider => provider.supportedChatApis !== undefined)
      .map(provider => [provider.id, provider] as const)
  )('matches the upstream %s resolves', async (_id, provider) => {
    const model = {
      id: 'upstream-model',
      name: 'Model',
      context_length: 1,
      max_completion_tokens: 1,
    };
    const upstream = await provider.resolveUpstream({
      credential: 'test-key',
      model,
      stream: false,
    });
    expect(upstream.supportedChatApis).toEqual(getDirectByokModelChatApis(provider, model));
  });
});

test.each([
  ['chutes-byok', 'chutes-byok/amazon-fmr/ergo-tee'],
  ['ollama-cloud', 'ollama-cloud/muse-spark-open'],
])('%s lists %s for Chat Completions, the only API it serves', (providerId, modelId) => {
  const provider = directByokProviderList.find(({ id }) => id === providerId);
  expect(provider?.supportedChatApis).toEqual(['chat_completions']);
  expect(provider?.getAiSdkProvider?.(modelId)).toEqual({ aiSdkProvider: undefined });
});

describe('per-model chat APIs and upstream ids', () => {
  const model = { id: 'public-id', name: 'Model', context_length: 1, max_completion_tokens: 1 };
  const perModelProvider = {
    ...synthetic,
    supportedChatApis: undefined,
    getModelChatApi: () => 'chat_completions',
  } satisfies DirectByokProvider;

  test('lists every chat API a provider serves a model over, or only the client API', () => {
    const multiApi: DirectByokProvider = {
      ...perModelProvider,
      getModelChatApi: () => 'messages',
      getModelChatApis: () => ['messages', 'chat_completions'],
    };
    expect(getDirectByokModelChatApis(multiApi, model)).toEqual(['messages', 'chat_completions']);
    expect(
      getDirectByokModelChatApis({ ...perModelProvider, getModelChatApi: () => 'responses' }, model)
    ).toEqual(['responses']);
  });

  test('sends the model id unless the provider names another upstream id', () => {
    expect(getDirectByokUpstreamModelId(perModelProvider, model)).toBe('public-id');
    expect(
      getDirectByokUpstreamModelId(
        { ...perModelProvider, upstreamModelId: () => 'Upstream/Id' },
        model
      )
    ).toBe('Upstream/Id');
  });
});
