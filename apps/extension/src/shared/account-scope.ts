/*
 * Account-scoped stores are keyed by the account they belong to, so a panel that is already
 * mounted can only ever write its own account's keys: a stale document or a stale result cannot
 * put data back under another account's key, and a cleanup deletes exactly one account's key set.
 */
export const LEGACY_AGENT_CONVERSATION_STORAGE_KEY = 'local:kiloAgentConversation' as const;
export const AGENT_CONVERSATIONS_STORAGE_KEY = 'local:kiloAgentConversations' as const;
export const AGENT_CONVERSATION_ITEM_STORE_KEY = 'local:kiloAgentConversationItem' as const;
export const AGENT_DRAFT_STORAGE_KEY = 'local:kiloAgentDrafts' as const;
export const REMOTE_MCP_SERVERS_STORAGE_KEY = 'local:kiloRemoteMcpServers' as const;
export const REMOTE_MCP_TOOLS_STORAGE_KEY = 'local:kiloRemoteMcpTools' as const;

export const ACCOUNT_SCOPED_STORE_KEYS = [
  LEGACY_AGENT_CONVERSATION_STORAGE_KEY,
  AGENT_CONVERSATIONS_STORAGE_KEY,
  AGENT_CONVERSATION_ITEM_STORE_KEY,
  AGENT_DRAFT_STORAGE_KEY,
  REMOTE_MCP_SERVERS_STORAGE_KEY,
  REMOTE_MCP_TOOLS_STORAGE_KEY,
] as const;

export type AccountScopedStoreKey = (typeof ACCOUNT_SCOPED_STORE_KEYS)[number];

/** One account's per-conversation events key; unscoped keys use an empty account slot. */
export const conversationItemStoreKey = (
  subject: string | null,
  conversationId: string
): `local:${string}` =>
  subject === null
    ? `${AGENT_CONVERSATION_ITEM_STORE_KEY}::${encodeURIComponent(conversationId)}`
    : `${AGENT_CONVERSATION_ITEM_STORE_KEY}:${encodeURIComponent(subject)}::${encodeURIComponent(conversationId)}`;

let currentAccount: string | null = null;
let scopeGeneration = 0;

/** The account the panel in this document is showing; `null` before admission. */
export const setAccountScope = (subject: string | null): void => {
  if (subject === currentAccount) {
    return;
  }
  currentAccount = subject;
  // Every switch invalidates work captured for the previous account.
  // A pending load-modify-save compares this generation before it persists.
  // One account's store can therefore never land under the next account's key.
  scopeGeneration += 1;
};

export const accountScope = (): string | null => currentAccount;

/** Monotonic per-document switch counter; capture it before any `await`. */
export const accountScopeGeneration = (): number => scopeGeneration;

/** The key this document writes for one store: its own account's key once admitted. */
export const scopedStoreKey = (key: AccountScopedStoreKey): `local:${string}` =>
  currentAccount === null ? key : accountStoreKey(key, currentAccount);

/** One exact account's key, for cleanup and migration. */
export const accountStoreKey = <Key extends string>(
  key: Key,
  subject: string
): `${Key}:${string}` => `${key}:${subject}`;

const decodeAccountSubject = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/** The account a scoped key belongs to, or `null` for an unkeyed (legacy) key. */
export const scopedKeyAccount = (key: string): string | null => {
  for (const base of ACCOUNT_SCOPED_STORE_KEYS) {
    if (base === AGENT_CONVERSATION_ITEM_STORE_KEY) {
      if (key.startsWith(`${base}::`)) {
        return null;
      }
      if (key.startsWith(`${base}:`)) {
        const remainder = key.slice(base.length + 1);
        const separator = remainder.lastIndexOf('::');
        return decodeAccountSubject(separator === -1 ? remainder : remainder.slice(0, separator));
      }
    } else if (key.startsWith(`${base}:`)) {
      return key.slice(base.length + 1);
    }
  }
  return null;
};
