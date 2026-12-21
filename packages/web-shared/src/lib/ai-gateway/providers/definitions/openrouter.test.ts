import { afterEach, describe, expect, jest, test } from '@jest/globals';
import type { Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { resolveProviderApiKey } from './gateway-provider';
import { createUserOpenRouterProvider, OPENROUTER } from './openrouter';

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = undefined;
  jest.restoreAllMocks();
});

describe('createUserOpenRouterProvider', () => {
  test('serves OpenRouter with the supplied key and the singleton routing', () => {
    const provider: Provider = createUserOpenRouterProvider('factory-test-key');

    expect(provider).toMatchObject({
      type: 'openrouter',
      apiUrl: 'https://openrouter.ai/api/v1',
      apiUrlOverrides: {},
      disableUrlSuffix: false,
      apiKey: 'factory-test-key',
      apiKeyHeader: null,
    });
    expect(provider.supportedChatApis).toEqual(
      expect.arrayContaining(['chat_completions', 'messages', 'responses'])
    );
  });

  test('does not resolve the platform key for an explicit user key', () => {
    const read = jest.fn(async () => 'selected-key');
    installServerSecretRead(Object.assign(read, { fromSts: () => true }));

    expect(createUserOpenRouterProvider('factory-user-key').apiKey).toBe('factory-user-key');
    expect(read).not.toHaveBeenCalled();
    expect(OPENROUTER.apiKey).toEqual({ serverSecret: 'OPENROUTER_API_KEY' });
  });
});

describe('OPENROUTER', () => {
  test('does not serve generateContent', () => {
    expect(OPENROUTER.supportedChatApis).toEqual(['chat_completions', 'responses', 'messages']);
    expect(createUserOpenRouterProvider('key').supportedChatApis).not.toContain('generate_content');
  });

  test('reads the current key without putting its bytes on the routing definition', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, OPENROUTER_API_KEY: ' first-key ' });
    await expect(resolveProviderApiKey(OPENROUTER.apiKey)).resolves.toBe(' first-key ');

    process.env.OPENROUTER_API_KEY = 'rotated-key';
    await expect(resolveProviderApiKey(OPENROUTER.apiKey)).resolves.toBe('rotated-key');
    expect(OPENROUTER.apiKey).toEqual({ serverSecret: 'OPENROUTER_API_KEY' });
  });
});
