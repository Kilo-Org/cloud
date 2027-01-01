/* eslint-disable max-lines, vitest/max-expects -- One quarantine sweep asserts every moved and kept key together; the cleanup fixture lists every store it preserves. */
import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_SCOPED_STORE_KEYS,
  ACCOUNT_STORE_KEYS,
  AGENT_CONVERSATION_ITEM_STORE_KEY,
  AGENT_WORKFLOW_ITEM_STORE_KEY,
  REMOTE_MCP_SERVER_TOOLS_STORE_KEY,
  remoteMcpServerToolsStoreKey,
  scopedKeyAccount,
} from './account-scope';
import {
  clearAccountStorage,
  migrateAccountStorage,
  quarantineAccountStorage,
} from './account-storage';
import type { AccountStorageArea } from './account-storage';

/* Mirrors WXT storage: `snapshot('local')` returns unprefixed keys, `removeItems` takes `local:` keys. */
const createLocalStorage = (
  initial: Record<string, unknown>
): { readonly local: Map<string, unknown>; readonly storage: AccountStorageArea } => {
  const local = new Map(Object.entries(initial));

  return {
    local,
    storage: {
      removeItems: keys => {
        for (const key of keys) {
          local.delete(key.slice('local:'.length));
        }
      },
      setItem: (key, value) => {
        local.set(key.slice('local:'.length), value);
      },
      snapshot: base => {
        expect(base).toBe('local');
        return Object.fromEntries(local);
      },
    },
  };
};

describe('account storage on sign-out', () => {
  it('keeps quarantined legacy stores through a later cleanup', async () => {
    const { local, storage } = createLocalStorage({
      kiloAgentConversations: { conversations: [] },
      'kiloQuarantined:user-1:kiloAgentConversations': { conversations: [{ title: 'old' }] },
    });

    await clearAccountStorage(storage, null);

    expect(local.has('kiloAgentConversations')).toBe(false);
    expect(local.get('kiloQuarantined:user-1:kiloAgentConversations')).toStrictEqual({
      conversations: [{ title: 'old' }],
    });
  });

  it('removes account data and keeps the local-agents switch and pairing', async () => {
    const endpoints = { endpoints: [{ hubId: 'hub', key: 'key', ws: 'ws://127.0.0.1:1' }] };
    const { local, storage } = createLocalStorage({
      analyticsLastActiveDay: '2026-11-19:marker',
      kiloAccountCleanup: { grant: 'grant-1', reason: 'signout' },
      kiloAccountMigration: { stores: ['kiloAgentDrafts'], subject: 'user-1' },
      kiloAccountOwner: { grantId: 'grant-1', subject: 'user-1' },
      kiloAgentConversation: { events: [] },
      kiloAgentConversations: { conversations: [] },
      kiloAgentDrafts: {},
      kiloAgentMemories: [],
      kiloAgentWorkflows: [],
      kiloAuth: { token: 'token-1', userEmail: 'user@kilo.ai' },
      kiloLocalAgentEndpoints: endpoints,
      kiloLocalAgentSettings: { enabled: true },
      kiloMemorySettings: { autoApprove: true },
      kiloPendingAgentMemoryDraft: { content: 'draft' },
      kiloPendingWorkflowSave: { name: 'draft' },
      kiloRemoteMcpServers: { servers: [] },
      kiloRemoteMcpTools: { tools: {} },
      kiloSelectedOrganizationId: 'org-1',
      kiloSidePanelMode: 'agents',
      kiloWebMcpSettings: { enabled: true },
      kiloWorkflowSettings: { autoApproveChanges: true },
      laterAccountKey: 'unlisted keys count as account data',
    });

    await clearAccountStorage(storage, null);

    expect(Object.fromEntries(local)).toStrictEqual({
      kiloAccountCleanup: { grant: 'grant-1', reason: 'signout' },
      kiloAccountMigration: { stores: ['kiloAgentDrafts'], subject: 'user-1' },
      kiloAccountOwner: { grantId: 'grant-1', subject: 'user-1' },
      kiloLocalAgentEndpoints: endpoints,
      kiloLocalAgentSettings: { enabled: true },
    });
  });

  it('cleans one account’s scoped stores and leaves another account’s', async () => {
    const { local, storage } = createLocalStorage({
      'kiloAgentConversationItem::conv-unscoped': { events: [] },
      'kiloAgentConversationItem:user-1::conv-1': { events: ['old'] },
      'kiloAgentConversationItem:user-2::conv-2': { events: ['kept'] },
      'kiloAgentConversations:user-1': { conversations: ['old'] },
      'kiloAgentConversations:user-2': { conversations: ['kept'] },
      kiloAgentDrafts: { unscoped: 'legacy' },
      'kiloAgentDrafts:user-1': { 'conversation-1': 'half typed' },
      'kiloAgentMemories:user-1': [{ id: 'mem-old' }],
      'kiloAgentMemories:user-2': [{ id: 'mem-kept' }],
      'kiloAgentWorkflowItem:user-1::wf-old': { id: 'wf-old' },
      'kiloAgentWorkflowItem:user-2::wf-kept': { id: 'wf-kept' },
      'kiloAgentWorkflows:user-1': [{ id: 'wf-old' }],
      'kiloAgentWorkflows:user-2': [{ id: 'wf-kept' }],
      'kiloAgentWorkflowsIndex:user-1': { revision: 'old' },
      'kiloAgentWorkflowsIndex:user-2': { revision: 'kept' },
      'kiloAgentWorkflowsIndexRevision:user-1': 'old',
      'kiloAgentWorkflowsIndexRevision:user-2': 'kept',
      'kiloMemorySettings:user-1': { autoApproveMemorySaves: true },
      'kiloMemorySettings:user-2': { autoApproveMemorySaves: false },
      'kiloPendingAgentMemoryDraft:user-1': { text: 'old draft' },
      'kiloPendingAgentMemoryDraft:user-2': { text: 'kept draft' },
      'kiloPendingWorkflowSave:user-1': { name: 'old draft' },
      'kiloPendingWorkflowSave:user-2': { name: 'kept draft' },
      'kiloRemoteMcpServerTools::server-unscoped': [],
      'kiloRemoteMcpServerTools:user-1::server-1': [],
      'kiloRemoteMcpServerTools:user-2::server-2': [],
      'kiloRemoteMcpServers:user-2': { servers: [] },
      'kiloRemoteMcpTools:user-1': { tools: { 'server-1': [] } },
      'kiloRemoteMcpTools:user-2': { tools: { 'server-2': [] } },
      'kiloWebMcpSettings:user-1': { allowWebMcpInSafeMode: true },
      'kiloWebMcpSettings:user-2': { allowWebMcpInSafeMode: false },
      'kiloWorkflowSettings:user-1': { autoApproveWorkflowRuns: true },
      'kiloWorkflowSettings:user-2': { autoApproveWorkflowRuns: false },
    });

    await clearAccountStorage(storage, 'user-1');

    expect(Object.fromEntries(local)).toStrictEqual({
      'kiloAgentConversationItem:user-2::conv-2': { events: ['kept'] },
      'kiloAgentConversations:user-2': { conversations: ['kept'] },
      'kiloAgentMemories:user-2': [{ id: 'mem-kept' }],
      'kiloAgentWorkflowItem:user-2::wf-kept': { id: 'wf-kept' },
      'kiloAgentWorkflows:user-2': [{ id: 'wf-kept' }],
      'kiloAgentWorkflowsIndex:user-2': { revision: 'kept' },
      'kiloAgentWorkflowsIndexRevision:user-2': 'kept',
      'kiloMemorySettings:user-2': { autoApproveMemorySaves: false },
      'kiloPendingAgentMemoryDraft:user-2': { text: 'kept draft' },
      'kiloPendingWorkflowSave:user-2': { name: 'kept draft' },
      'kiloRemoteMcpServerTools:user-2::server-2': [],
      'kiloRemoteMcpServers:user-2': { servers: [] },
      'kiloRemoteMcpTools:user-2': { tools: { 'server-2': [] } },
      'kiloWebMcpSettings:user-2': { allowWebMcpInSafeMode: false },
      'kiloWorkflowSettings:user-2': { autoApproveWorkflowRuns: false },
    });
  });

  it('attributes every registered scoped store key to its subject', () => {
    expect(ACCOUNT_SCOPED_STORE_KEYS).toStrictEqual(Object.values(ACCOUNT_STORE_KEYS));

    for (const storeKey of ACCOUNT_SCOPED_STORE_KEYS) {
      expect(scopedKeyAccount(`${storeKey}:user-1`)).toBe('user-1');
      expect(scopedKeyAccount(`${storeKey}:user-2`)).toBe('user-2');
      expect(scopedKeyAccount(storeKey)).toBeNull();
    }

    for (const itemKey of [AGENT_CONVERSATION_ITEM_STORE_KEY, AGENT_WORKFLOW_ITEM_STORE_KEY]) {
      expect(scopedKeyAccount(`${itemKey}::conv-1`)).toBeNull();
    }
    expect(scopedKeyAccount(`${REMOTE_MCP_SERVER_TOOLS_STORE_KEY}::server-1`)).toBeNull();
    expect(scopedKeyAccount(remoteMcpServerToolsStoreKey('team::alice', 'server-1'))).toBe(
      'team::alice'
    );
    expect(scopedKeyAccount(remoteMcpServerToolsStoreKey(':alice', 'server-1'))).toBe(':alice');
  });

  it('attributes encoded per-server tools keys to their exact subject', async () => {
    const aliceKey = remoteMcpServerToolsStoreKey('team::alice', 'server-1');
    const bobKey = remoteMcpServerToolsStoreKey('team::bob', 'server-2');
    const colonKey = remoteMcpServerToolsStoreKey(':alice', 'server-3');
    const { local, storage } = createLocalStorage({
      [aliceKey.slice('local:'.length)]: ['alice'],
      [bobKey.slice('local:'.length)]: ['bob'],
      [colonKey.slice('local:'.length)]: ['colon'],
    });

    await clearAccountStorage(storage, 'team::alice');
    expect(local.has(aliceKey.slice('local:'.length))).toBe(false);
    expect(local.get(bobKey.slice('local:'.length))).toStrictEqual(['bob']);
    expect(local.get(colonKey.slice('local:'.length))).toStrictEqual(['colon']);

    await clearAccountStorage(storage, ':alice');
    expect(local.has(colonKey.slice('local:'.length))).toBe(false);
    expect(local.get(bobKey.slice('local:'.length))).toStrictEqual(['bob']);
  });

  it('attributes legacy monolithic tools keys to colon-bearing subjects', async () => {
    const { local, storage } = createLocalStorage({
      'kiloRemoteMcpTools::alice': { tools: { colon: [] } },
      'kiloRemoteMcpTools:team': { tools: { team: [] } },
      'kiloRemoteMcpTools:team::alice': { tools: { alice: [] } },
      'kiloRemoteMcpTools:team::bob': { tools: { bob: [] } },
    });
    expect(scopedKeyAccount('local:kiloRemoteMcpTools::alice')).toBe(':alice');
    expect(scopedKeyAccount('local:kiloRemoteMcpTools:team::alice')).toBe('team::alice');

    await clearAccountStorage(storage, 'team');
    expect(local.has('kiloRemoteMcpTools:team')).toBe(false);
    expect(local.has('kiloRemoteMcpTools:team::alice')).toBe(true);
    expect(local.has('kiloRemoteMcpTools::alice')).toBe(true);

    await clearAccountStorage(storage, 'team::alice');
    expect(local.has('kiloRemoteMcpTools:team::alice')).toBe(false);
    expect(local.has('kiloRemoteMcpTools:team::bob')).toBe(true);
    expect(local.has('kiloRemoteMcpTools::alice')).toBe(true);

    await clearAccountStorage(storage, ':alice');
    expect(local.has('kiloRemoteMcpTools::alice')).toBe(false);
    expect(local.has('kiloRemoteMcpTools:team::bob')).toBe(true);
  });

  it('attributes encoded per-conversation item keys to their exact subject', async () => {
    const { local, storage } = createLocalStorage({
      'kiloAgentConversationItem:team%3A%3Aalice::conv-1': { events: ['alice'] },
      'kiloAgentConversationItem:team%3A%3Abob::conv-2': { events: ['bob'] },
    });

    await clearAccountStorage(storage, 'user-1');
    expect(local.get('kiloAgentConversationItem:team%3A%3Aalice::conv-1')).toStrictEqual({
      events: ['alice'],
    });
    expect(local.get('kiloAgentConversationItem:team%3A%3Abob::conv-2')).toStrictEqual({
      events: ['bob'],
    });

    await clearAccountStorage(storage, 'team::alice');
    expect(local.has('kiloAgentConversationItem:team%3A%3Aalice::conv-1')).toBe(false);
    expect(local.get('kiloAgentConversationItem:team%3A%3Abob::conv-2')).toStrictEqual({
      events: ['bob'],
    });
  });

  it('attributes encoded per-workflow item keys to their exact subject', async () => {
    const { local, storage } = createLocalStorage({
      'kiloAgentWorkflowItem::wf-unscoped': { id: 'wf-unscoped' },
      'kiloAgentWorkflowItem:team%3A%3Aalice::wf-1': { id: 'wf-1' },
      'kiloAgentWorkflowItem:team%3A%3Abob::wf-2': { id: 'wf-2' },
    });

    await clearAccountStorage(storage, 'team::alice');
    expect(local.has('kiloAgentWorkflowItem:team%3A%3Aalice::wf-1')).toBe(false);
    expect(local.has('kiloAgentWorkflowItem::wf-unscoped')).toBe(false);
    expect(local.get('kiloAgentWorkflowItem:team%3A%3Abob::wf-2')).toStrictEqual({ id: 'wf-2' });
  });

  it('attributes a colon-prefixed subject to its account', async () => {
    const { local, storage } = createLocalStorage({
      'kiloAgentConversationItem:%3Aalice::conv-1': { events: ['alice'] },
      kiloAgentConversations: { conversations: ['legacy'] },
      'kiloAgentConversations::alice': { conversations: ['alice'] },
    });

    await clearAccountStorage(storage, 'user-1');
    expect(local.has('kiloAgentConversations')).toBe(false);
    expect(local.get('kiloAgentConversations::alice')).toStrictEqual({
      conversations: ['alice'],
    });
    expect(local.get('kiloAgentConversationItem:%3Aalice::conv-1')).toStrictEqual({
      events: ['alice'],
    });

    await clearAccountStorage(storage, ':alice');
    expect(local.has('kiloAgentConversations::alice')).toBe(false);
    expect(local.has('kiloAgentConversationItem:%3Aalice::conv-1')).toBe(false);
  });

  it('migrates unkeyed conversation items under the encoded subject key', async () => {
    const { local, storage } = createLocalStorage({
      'kiloAgentConversationItem::conv-1': { events: ['legacy'] },
      'kiloAgentWorkflowItem::wf-1': { id: 'wf-1' },
    });

    await migrateAccountStorage(storage, 'team::alice');

    expect(local.get('kiloAgentConversationItem:team%3A%3Aalice::conv-1')).toStrictEqual({
      events: ['legacy'],
    });
    expect(local.has('kiloAgentConversationItem::conv-1')).toBe(false);
    expect(local.get('kiloAgentWorkflowItem:team%3A%3Aalice::wf-1')).toStrictEqual({
      id: 'wf-1',
    });
    expect(local.has('kiloAgentWorkflowItem::wf-1')).toBe(false);
  });

  it('migrates unkeyed stores to the first admitted account exactly once', async () => {
    const { local, storage } = createLocalStorage({
      kiloAgentConversation: { events: [] },
      'kiloAgentConversationItem::conv-1': { events: ['legacy'] },
      kiloAgentConversations: { conversations: ['legacy'] },
      kiloAgentDrafts: { 'conversation-1': 'half typed' },
      kiloAgentMemories: [{ id: 'mem-legacy' }],
      'kiloAgentWorkflowItem::wf-1': { id: 'wf-1' },
      kiloAgentWorkflows: [{ id: 'wf-legacy' }],
      kiloAgentWorkflowsIndex: { revision: 'legacy' },
      kiloAgentWorkflowsIndexRevision: 'legacy',
      kiloMemorySettings: { autoApproveMemorySaves: true },
      kiloPendingAgentMemoryDraft: { text: 'legacy memory draft' },
      kiloPendingWorkflowSave: { name: 'legacy draft' },
      'kiloRemoteMcpServerTools::server-1': [],
      kiloRemoteMcpServers: { servers: [] },
      kiloRemoteMcpTools: { tools: { 'server-1': [] } },
      kiloWebMcpSettings: { allowWebMcpInSafeMode: true },
      kiloWorkflowSettings: { autoApproveWorkflowRuns: true },
    });

    await migrateAccountStorage(storage, 'user-1');

    expect(Object.fromEntries(local)).toStrictEqual({
      'kiloAgentConversation:user-1': { events: [] },
      'kiloAgentConversationItem:user-1::conv-1': { events: ['legacy'] },
      'kiloAgentConversations:user-1': { conversations: ['legacy'] },
      'kiloAgentDrafts:user-1': { 'conversation-1': 'half typed' },
      'kiloAgentMemories:user-1': [{ id: 'mem-legacy' }],
      'kiloAgentWorkflowItem:user-1::wf-1': { id: 'wf-1' },
      'kiloAgentWorkflows:user-1': [{ id: 'wf-legacy' }],
      'kiloAgentWorkflowsIndex:user-1': { revision: 'legacy' },
      'kiloAgentWorkflowsIndexRevision:user-1': 'legacy',
      'kiloMemorySettings:user-1': { autoApproveMemorySaves: true },
      'kiloPendingAgentMemoryDraft:user-1': { text: 'legacy memory draft' },
      'kiloPendingWorkflowSave:user-1': { name: 'legacy draft' },
      'kiloRemoteMcpServerTools:user-1::server-1': [],
      'kiloRemoteMcpServers:user-1': { servers: [] },
      'kiloRemoteMcpTools:user-1': { tools: { 'server-1': [] } },
      'kiloWebMcpSettings:user-1': { allowWebMcpInSafeMode: true },
      'kiloWorkflowSettings:user-1': { autoApproveWorkflowRuns: true },
    });

    await migrateAccountStorage(storage, 'user-2');
    expect([...local.keys()].toSorted()).toStrictEqual([
      'kiloAgentConversation:user-1',
      'kiloAgentConversationItem:user-1::conv-1',
      'kiloAgentConversations:user-1',
      'kiloAgentDrafts:user-1',
      'kiloAgentMemories:user-1',
      'kiloAgentWorkflowItem:user-1::wf-1',
      'kiloAgentWorkflows:user-1',
      'kiloAgentWorkflowsIndex:user-1',
      'kiloAgentWorkflowsIndexRevision:user-1',
      'kiloMemorySettings:user-1',
      'kiloPendingAgentMemoryDraft:user-1',
      'kiloPendingWorkflowSave:user-1',
      'kiloRemoteMcpServerTools:user-1::server-1',
      'kiloRemoteMcpServers:user-1',
      'kiloRemoteMcpTools:user-1',
      'kiloWebMcpSettings:user-1',
      'kiloWorkflowSettings:user-1',
    ]);
  });
});

describe('legacy store quarantine', () => {
  it('moves unowned account data aside and keeps device settings', async () => {
    const { local, storage } = createLocalStorage({
      kiloAccountOwner: { grantId: 'grant-1', subject: 'user-1' },
      'kiloAgentConversationItem::conv-1': { events: ['old'] },
      kiloAgentConversations: { conversations: [{ title: 'old' }] },
      kiloAgentDrafts: { draft: true },
      'kiloAgentWorkflowItem::wf-1': { id: 'wf-1' },
      kiloLocalAgentSettings: { enabled: true },
      'kiloRemoteMcpServerTools::server-1': [],
      kiloRemoteMcpTools: { tools: { 'server-1': [] } },
    });

    await quarantineAccountStorage(storage, 'user-1');

    expect(local.get('kiloAgentConversationItem::conv-1')).toBeUndefined();
    expect(local.get('kiloAgentConversations')).toBeUndefined();
    expect(local.get('kiloAgentDrafts')).toBeUndefined();
    expect(local.get('kiloRemoteMcpTools')).toBeUndefined();
    expect(local.get('kiloQuarantined:user-1:kiloAgentConversationItem::conv-1')).toStrictEqual({
      events: ['old'],
    });
    expect(local.get('kiloQuarantined:user-1:kiloAgentWorkflowItem::wf-1')).toStrictEqual({
      id: 'wf-1',
    });
    expect(local.get('kiloQuarantined:user-1:kiloRemoteMcpTools')).toStrictEqual({
      tools: { 'server-1': [] },
    });
    expect(local.get('kiloQuarantined:user-1:kiloRemoteMcpServerTools::server-1')).toStrictEqual(
      []
    );
    expect(local.get('kiloQuarantined:user-1:kiloAgentConversations')).toStrictEqual({
      conversations: [{ title: 'old' }],
    });
    expect(local.get('kiloLocalAgentSettings')).toStrictEqual({ enabled: true });
    expect(local.get('kiloAccountOwner')).toStrictEqual({ grantId: 'grant-1', subject: 'user-1' });
  });
});
