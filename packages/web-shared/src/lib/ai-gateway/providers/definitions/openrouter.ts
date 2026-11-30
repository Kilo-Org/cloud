import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import type { Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { dropThinkingBlocksOnPrefixMismatch } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/thinking-block-binding';
import {
  defineGatewayProvider,
  withApiKey,
} from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/gateway-provider';

// Routing and display metadata are synchronous; only live transports resolve the platform key.
export const OPENROUTER = defineGatewayProvider({
  type: 'openrouter',
  apiUrl: 'https://openrouter.ai/api/v1',
  apiKey: '',
  transformRequest: dropThinkingBlocksOnPrefixMismatch,
});

export function readOpenRouterApiKey(): Promise<string> {
  return readServerSecret('OPENROUTER_API_KEY').catch(() => {
    throw new Error('OpenRouter credential unavailable');
  });
}

export function createUserOpenRouterProvider(apiKey: string): Provider {
  return withApiKey(OPENROUTER, apiKey);
}
