/*
 * Account-scoped stores are keyed by the account they belong to, so a panel that is already
 * mounted can only ever write its own account's keys: a stale document or a stale result cannot
 * put data back under another account's key, and a cleanup deletes exactly one account's key set.
 */
export const ACCOUNT_STORE_KEYS = {
  agentConversation: 'local:kiloAgentConversation',
  agentConversationItem: 'local:kiloAgentConversationItem',
  agentConversations: 'local:kiloAgentConversations',
  agentDrafts: 'local:kiloAgentDrafts',
  agentMemories: 'local:kiloAgentMemories',
  agentWorkflowItem: 'local:kiloAgentWorkflowItem',
  agentWorkflows: 'local:kiloAgentWorkflows',
  agentWorkflowsIndex: 'local:kiloAgentWorkflowsIndex',
  agentWorkflowsIndexRevision: 'local:kiloAgentWorkflowsIndexRevision',
  memorySettings: 'local:kiloMemorySettings',
  pendingAgentMemoryDraft: 'local:kiloPendingAgentMemoryDraft',
  pendingWorkflowSave: 'local:kiloPendingWorkflowSave',
  remoteMcpServerTools: 'local:kiloRemoteMcpServerTools',
  remoteMcpServers: 'local:kiloRemoteMcpServers',
  remoteMcpTools: 'local:kiloRemoteMcpTools',
  webMcpSettings: 'local:kiloWebMcpSettings',
  workflowSettings: 'local:kiloWorkflowSettings',
} as const;
export type AccountScopedStoreKey = (typeof ACCOUNT_STORE_KEYS)[keyof typeof ACCOUNT_STORE_KEYS];
export const ACCOUNT_SCOPED_STORE_KEYS = Object.freeze(
  Object.values(ACCOUNT_STORE_KEYS) as readonly AccountScopedStoreKey[]
);
export const AGENT_CONVERSATION_ITEM_STORE_KEY = ACCOUNT_STORE_KEYS.agentConversationItem;
export const AGENT_WORKFLOW_ITEM_STORE_KEY = ACCOUNT_STORE_KEYS.agentWorkflowItem;
export const REMOTE_MCP_SERVER_TOOLS_STORE_KEY = ACCOUNT_STORE_KEYS.remoteMcpServerTools;
export const REMOTE_MCP_TOOLS_STORE_KEY = ACCOUNT_STORE_KEYS.remoteMcpTools;

const itemStoreKey = (
  base: (typeof ACCOUNT_STORE_KEYS)[keyof typeof ACCOUNT_STORE_KEYS],
  subject: string | null,
  id: string
): `local:${string}` =>
  subject === null
    ? `${base}::${encodeURIComponent(id)}`
    : `${base}:${encodeURIComponent(subject)}::${encodeURIComponent(id)}`;

/** One account's per-conversation events key; unscoped keys use an empty account slot. */
export const conversationItemStoreKey = (
  subject: string | null,
  conversationId: string
): `local:${string}` => itemStoreKey(AGENT_CONVERSATION_ITEM_STORE_KEY, subject, conversationId);

/** One account's per-workflow record key; unscoped keys use an empty account slot. */
export const workflowItemStoreKey = (
  subject: string | null,
  workflowId: string
): `local:${string}` => itemStoreKey(AGENT_WORKFLOW_ITEM_STORE_KEY, subject, workflowId);

/** One account's per-server cached tools key; unscoped keys use an empty account slot. */
export const remoteMcpServerToolsStoreKey = (
  subject: string | null,
  serverId: string
): `local:${string}` => itemStoreKey(REMOTE_MCP_SERVER_TOOLS_STORE_KEY, subject, serverId);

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
const ITEM_STORE_KEYS: ReadonlySet<string> = new Set([
  AGENT_CONVERSATION_ITEM_STORE_KEY,
  AGENT_WORKFLOW_ITEM_STORE_KEY,
  REMOTE_MCP_SERVER_TOOLS_STORE_KEY,
]);

export const scopedKeyAccount = (key: string): string | null => {
  for (const base of ACCOUNT_SCOPED_STORE_KEYS) {
    if (ITEM_STORE_KEYS.has(base)) {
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
