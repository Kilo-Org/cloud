import { afterEach, describe, expect, jest, test } from '@jest/globals';
import type { Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { resolveProviderApiKey } from './gateway-provider';
import { createUserVercelAiGatewayProvider, VERCEL_AI_GATEWAY } from './vercel';

const originalApiKey = process.env.VERCEL_AI_GATEWAY_API_KEY;

afterEach(() => {
  if (originalApiKey === undefined) delete process.env.VERCEL_AI_GATEWAY_API_KEY;
  else process.env.VERCEL_AI_GATEWAY_API_KEY = originalApiKey;
  jest.resetModules();
});

describe('createUserVercelAiGatewayProvider', () => {
  test('does not serve generateContent', () => {
    expect(VERCEL_AI_GATEWAY.supportedChatApis).toEqual([
      'chat_completions',
      'responses',
      'messages',
    ]);
    expect(createUserVercelAiGatewayProvider('key').supportedChatApis).not.toContain(
      'generate_content'
    );
  });

  test('serves the Vercel AI Gateway with the supplied key and the singleton routing', () => {
    const provider: Provider = createUserVercelAiGatewayProvider('factory-test-key');

    expect(provider).toMatchObject({
      type: 'vercel',
      apiUrl: 'https://ai-gateway.vercel.sh/v1',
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
    const singletonKey = VERCEL_AI_GATEWAY.apiKey;

    createUserVercelAiGatewayProvider('factory-user-key');

    expect(VERCEL_AI_GATEWAY.apiKey).toBe(singletonKey);
  });
});

describe('VERCEL_AI_GATEWAY', () => {
  test('names the gateway key instead of holding its value', () => {
    expect(VERCEL_AI_GATEWAY.apiKey).toEqual({ serverSecret: 'AI_GATEWAY_PROVIDER_API_KEY' });
  });

  test('reads the key per request, so a rotated value applies without a reload', async () => {
    process.env.VERCEL_AI_GATEWAY_API_KEY = 'first-vercel-key';
    await expect(resolveProviderApiKey(VERCEL_AI_GATEWAY.apiKey)).resolves.toBe('first-vercel-key');

    process.env.VERCEL_AI_GATEWAY_API_KEY = 'rotated-vercel-key';
    await expect(resolveProviderApiKey(VERCEL_AI_GATEWAY.apiKey)).resolves.toBe(
      'rotated-vercel-key'
    );
  });
});
