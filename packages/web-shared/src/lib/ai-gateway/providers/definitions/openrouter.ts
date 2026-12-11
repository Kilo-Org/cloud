import type { Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { dropThinkingBlocksOnPrefixMismatch } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/thinking-block-binding';
import {
  defineGatewayProvider,
  withApiKey,
} from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/gateway-provider';
import { dropMuseReasoningDisable } from '@kilocode/web-shared/lib/ai-gateway/providers/meta';
import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';

// Routing and display metadata are synchronous; only live transports resolve the platform key.
export const OPENROUTER = defineGatewayProvider({
  type: 'openrouter',
  apiUrl: 'https://openrouter.ai/api/v1',
  apiKey: { serverSecret: 'OPENROUTER_API_KEY' },
  transformRequest(context) {
    dropThinkingBlocksOnPrefixMismatch(context);
    const removed = dropMuseReasoningDisable(context.request);
    if (removed.length > 0) {
      reportCompatHack('muse-reasoning-disable-removed', {
        model: context.request.body.model,
        kind: context.request.kind,
        removed,
      });
    }
  },
});

export function createUserOpenRouterProvider(apiKey: string): Provider {
  return withApiKey(OPENROUTER, apiKey);
}
