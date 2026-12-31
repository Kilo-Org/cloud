export const CHAT_LIST_QUERY_PREFIX = ['chats'] as const;
export const CHAT_SUMMARY_QUERY_PREFIX = ['chat-summary'] as const;

export const chatListKey = (scope: string) => [...CHAT_LIST_QUERY_PREFIX, scope] as const;
export const chatSummaryKey = (scope: string, sessionId: string) =>
  [...CHAT_SUMMARY_QUERY_PREFIX, scope, sessionId] as const;
