import type { Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { dropThinkingBlocksOnPrefixMismatch } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/thinking-block-binding';
import {
  defineGatewayProvider,
  withApiKey,
} from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/gateway-provider';
import {
  dropMuseReasoningDisable,
  normalizeMuseToolChoice,
} from '@kilocode/web-shared/lib/ai-gateway/providers/meta';

// Routing and display metadata are synchronous; only live transports resolve the platform key.
export const OPENROUTER = defineGatewayProvider({
  type: 'openrouter',
  apiUrl: 'https://openrouter.ai/api/v1',
  apiKey: { serverSecret: 'OPENROUTER_API_KEY' },
  transformRequest(context) {
    dropThinkingBlocksOnPrefixMismatch(context);
    dropMuseReasoningDisable(context.request);
    normalizeMuseToolChoice(context.request);
  },
});

export function createUserOpenRouterProvider(apiKey: string): Provider {
  return withApiKey(OPENROUTER, apiKey);
}
