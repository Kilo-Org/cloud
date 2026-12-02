import { describe, expect, it } from 'vitest';
import { clearAccountStorage, isolateAccountStorage } from './account-storage';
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
  it('removes account data and keeps the local-agents switch and pairing', async () => {
    const endpoints = { endpoints: [{ hubId: 'hub', key: 'key', ws: 'ws://127.0.0.1:1' }] };
    const { local, storage } = createLocalStorage({
      analyticsLastActiveDay: '2026-11-19:marker',
      kiloAccountCleanup: { grant: 'grant-1', mode: 'clear', reason: 'signout' },
      kiloAccountOwner: { grantId: 'grant-1', subject: 'user-1' },
      kiloAgentConversation: { events: [] },
      kiloAgentConversations: { conversations: [] },
      kiloAgentDrafts: {},
      kiloAgentMemories: [],
      kiloAgentWorkflows: [],
      kiloAuth: { token: 'token-1', userEmail: 'user@kilo.ai' },
      kiloLegacyRetirement: true,
      kiloLocalAgentEndpoints: endpoints,
      kiloLocalAgentSettings: { enabled: true },
      kiloMemorySettings: { autoApprove: true },
      kiloPendingAgentMemoryDraft: { content: 'draft' },
      kiloPendingWorkflowSave: { name: 'draft' },
      kiloRemoteMcpServers: { servers: [] },
      kiloSelectedOrganizationId: 'org-1',
      kiloSidePanelMode: 'agents',
      'kiloUnclaimed:user-1:kiloAgentConversations': { conversations: [] },
      kiloWebMcpSettings: { enabled: true },
      kiloWorkflowSettings: { autoApproveChanges: true },
      laterAccountKey: 'unlisted keys count as account data',
    });

    await clearAccountStorage(storage);

    expect(Object.fromEntries(local)).toStrictEqual({
      kiloAccountCleanup: { grant: 'grant-1', mode: 'clear', reason: 'signout' },
      kiloAccountOwner: { grantId: 'grant-1', subject: 'user-1' },
      kiloLegacyRetirement: true,
      kiloLocalAgentEndpoints: endpoints,
      kiloLocalAgentSettings: { enabled: true },
      'kiloUnclaimed:user-1:kiloAgentConversations': { conversations: [] },
    });
  });

  it('isolates recoverable data but never a credential, a marker, or the archive itself', async () => {
    const { local, storage } = createLocalStorage({
      kiloAccountCleanup: { grant: 'grant-1', mode: 'clear', reason: 'signout' },
      kiloAccountOwner: { grantId: 'grant-1', subject: 'user-1' },
      kiloAgentConversations: { conversations: [] },
      kiloAuth: { token: 'token-1', userEmail: 'user@kilo.ai' },
      kiloLegacyRetirement: true,
      kiloRemoteMcpServers: { servers: [] },
      'kiloUnclaimed:user-0:old': { kept: true },
    });

    await isolateAccountStorage(storage, 'user-1');

    expect(Object.fromEntries(local)).toStrictEqual({
      kiloAccountCleanup: { grant: 'grant-1', mode: 'clear', reason: 'signout' },
      kiloAccountOwner: { grantId: 'grant-1', subject: 'user-1' },
      kiloAuth: { token: 'token-1', userEmail: 'user@kilo.ai' },
      kiloLegacyRetirement: true,
      'kiloUnclaimed:user-0:old': { kept: true },
      'kiloUnclaimed:user-1:kiloAgentConversations': { conversations: [] },
      'kiloUnclaimed:user-1:kiloRemoteMcpServers': { servers: [] },
    });
  });
});
