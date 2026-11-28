import { afterEach, describe, expect, jest, test } from '@jest/globals';
import type { Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { resolveProviderApiKey } from './gateway-provider';
import { createUserOpenRouterProvider, OPENROUTER } from './openrouter';

const originalApiKey = process.env.OPENROUTER_API_KEY;

afterEach(() => {
  if (originalApiKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = originalApiKey;
  jest.resetModules();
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

  test('leaves the shared singleton on its own key', () => {
    const singletonKey = OPENROUTER.apiKey;

    createUserOpenRouterProvider('factory-user-key');

    expect(OPENROUTER.apiKey).toBe(singletonKey);
  });
});

describe('OPENROUTER', () => {
  test('names the gateway key instead of holding its value', () => {
    expect(OPENROUTER.apiKey).toEqual({ serverSecret: 'OPENROUTER_API_KEY' });
  });

  test('reads the key per request, so a rotated value applies without a reload', async () => {
    process.env.OPENROUTER_API_KEY = 'first-openrouter-key';
    await expect(resolveProviderApiKey(OPENROUTER.apiKey)).resolves.toBe('first-openrouter-key');

    process.env.OPENROUTER_API_KEY = 'rotated-openrouter-key';
    await expect(resolveProviderApiKey(OPENROUTER.apiKey)).resolves.toBe(
      'rotated-openrouter-key'
    );
  });
});
