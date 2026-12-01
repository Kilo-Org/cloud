import type { GatewayChatApiKind } from '@kilocode/web-shared/lib/ai-gateway/providers/types';

/** The path each gateway API appends to a provider's API root. */
export const CHAT_API_PATHS = {
  chat_completions: '/chat/completions',
  responses: '/responses',
  messages: '/messages',
} as const satisfies Record<GatewayChatApiKind, string>;
