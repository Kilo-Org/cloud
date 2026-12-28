import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  extractSystemPromptKind,
  type RequestPromptInfoResolver,
} from '@kilocode/web-shared/lib/ai-gateway/extractPromptInfo';

export function determineFallbackFeature(
  requestBodyParsed: GatewayRequest,
  userAgent: string | null,
  promptInfoResolver?: Pick<RequestPromptInfoResolver, 'getSystemPromptKind'>
): 'direct-gateway' | '' {
  if (userAgent?.startsWith('Kilo-Code/')) return '';
  const systemPromptKind = promptInfoResolver
    ? promptInfoResolver.getSystemPromptKind()
    : extractSystemPromptKind(requestBodyParsed);
  if (systemPromptKind === 'kilo' || systemPromptKind === 'openclaw') return '';
  return 'direct-gateway';
}
