import { createStore, getDefaultStore } from 'jotai';
import { describe, expect, it } from 'vitest';
// Atoms module lives under entrypoints/ but has no #imports dependency.
// Imported here, under src/, because that is where the vitest glob runs.
import {
  clearPerConversationAtoms,
  compactingConversationIdsAtom,
  contextUsageAtomFamily,
  conversationStoreAtom,
  draftAtomFamily,
  evictConversationAtoms,
  hydrateRemoteMcpStore,
  queuedMessageAtomFamily,
  runningConversationIdsAtom,
  remoteMcpStoreAtom,
  sessionCostAtomFamily,
  streamingMessageIdAtomFamily,
} from '@/entrypoints/sidepanel/agent-chat-atoms';
import {
  activeConversationIdAtom,
  conversationModeAtom,
} from '@/entrypoints/sidepanel/settings-dialog-state';
import type { RemoteMcpServer, RemoteMcpStore } from '@/src/shared/remote-mcp';
import {
  REMOTE_MCP_STORAGE_KEY,
  REMOTE_MCP_TOOLS_STORAGE_KEY,
} from '@/src/shared/remote-mcp-storage';
import type { RemoteMcpStorageArea } from '@/src/shared/remote-mcp-storage';
import type { StoredAgentConversationStore } from '@/src/shared/agent-conversation-tabs';

describe('per-conversation atom eviction', () => {
  it('evictConversationAtoms resets draft, usage, session cost, and streaming id for a conversation id', () => {
    const store = getDefaultStore();
    store.set(draftAtomFamily('conversation-1'), 'hello');
    store.set(contextUsageAtomFamily('conversation-1'), { promptTokens: 42 });
    store.set(sessionCostAtomFamily('conversation-1'), 0.0123);
    store.set(streamingMessageIdAtomFamily('conversation-1'), 'msg-streaming');
    store.set(queuedMessageAtomFamily('conversation-1'), 'queued');

    evictConversationAtoms('conversation-1');

    // A fresh atom (post-remove) starts from its initial value.
    expect(store.get(draftAtomFamily('conversation-1'))).toBe('');
    expect(store.get(contextUsageAtomFamily('conversation-1'))).toBeUndefined();
    expect(store.get(sessionCostAtomFamily('conversation-1'))).toBe(0);
    expect(store.get(streamingMessageIdAtomFamily('conversation-1'))).toBeUndefined();
    expect(store.get(queuedMessageAtomFamily('conversation-1'))).toBeUndefined();
  });

  it('clearPerConversationAtoms wipes all drafts, usage, session cost, and streaming ids on sign-out', () => {
    const store = getDefaultStore();
    store.set(draftAtomFamily('conversation-1'), 'prev account draft');
    store.set(contextUsageAtomFamily('conversation-2'), { promptTokens: 999 });
    store.set(sessionCostAtomFamily('conversation-3'), 1.5);
    store.set(streamingMessageIdAtomFamily('conversation-3'), 'msg-only-streaming');
    store.set(queuedMessageAtomFamily('conversation-2'), 'queued');

    clearPerConversationAtoms();

    expect(store.get(draftAtomFamily('conversation-1'))).toBe('');
    expect(store.get(contextUsageAtomFamily('conversation-2'))).toBeUndefined();
    expect(store.get(sessionCostAtomFamily('conversation-3'))).toBe(0);
    expect(store.get(streamingMessageIdAtomFamily('conversation-3'))).toBeUndefined();
    expect(store.get(queuedMessageAtomFamily('conversation-2'))).toBeUndefined();
  });

  it('clearPerConversationAtoms clears run-state on sign-out', () => {
    const store = getDefaultStore();
    store.set(runningConversationIdsAtom, ['conversation-1']);
    store.set(compactingConversationIdsAtom, ['conversation-2']);

    clearPerConversationAtoms();

    expect(store.get(runningConversationIdsAtom)).toStrictEqual([]);
    expect(store.get(compactingConversationIdsAtom)).toStrictEqual([]);
  });

  it('clearPerConversationAtoms wipes a conversation that has only a streaming entry', () => {
    const store = getDefaultStore();
    store.set(streamingMessageIdAtomFamily('conversation-streaming-only'), 'msg-mid-first-run');

    clearPerConversationAtoms();

    expect(store.get(streamingMessageIdAtomFamily('conversation-streaming-only'))).toBeUndefined();
  });

  it('derives active conversation mode and id from the canonical store atom', () => {
    const store = getDefaultStore();
    const initialStore: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      conversations: [
        { events: [], id: 'conversation-1', mode: 'dangerous', title: 'One', updatedAt: '' },
        { events: [], id: 'conversation-2', mode: 'safe', title: 'Two', updatedAt: '' },
      ],
      openConversationIds: ['conversation-1', 'conversation-2'],
    };
    store.set(conversationStoreAtom, initialStore);

    expect(store.get(activeConversationIdAtom)).toBe('conversation-1');
    expect(store.get(conversationModeAtom)).toBe('dangerous');

    // Switching the active conversation updates both derived atoms.
    store.set(conversationStoreAtom, { ...initialStore, activeConversationId: 'conversation-2' });
    expect(store.get(activeConversationIdAtom)).toBe('conversation-2');
    expect(store.get(conversationModeAtom)).toBe('safe');
  });

  it('defaults omitted conversation mode to safe and resets derived atoms when store clears', () => {
    const store = getDefaultStore();
    store.set(conversationStoreAtom, {
      activeConversationId: 'conversation-1',
      conversations: [{ events: [], id: 'conversation-1', title: 'One', updatedAt: '' }],
      openConversationIds: ['conversation-1'],
    });
    expect(store.get(conversationModeAtom)).toBe('safe');

    clearPerConversationAtoms();
    expect(store.get(conversationStoreAtom)).toBeUndefined();
    expect(store.get(conversationModeAtom)).toBeUndefined();
    expect(store.get(activeConversationIdAtom)).toBeUndefined();
  });

  it('clearPerConversationAtoms empties the shared remote MCP store on sign-out', () => {
    const store = getDefaultStore();
    store.set(remoteMcpStoreAtom, {
      servers: [
        {
          allowInSafeMode: false,
          auth: { token: 'account-a-token', type: 'bearer' },
          cachedTools: [],
          displayName: 'Remote MCP',
          enabled: true,
          id: 'server-1',
          slug: 'remote-mcp',
          status: 'connected',
          url: 'https://remote.example/mcp',
        },
      ],
    });
    clearPerConversationAtoms();
    expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [] });
  });
});

const remoteMcpServer = (id: string): RemoteMcpServer => ({
  allowInSafeMode: false,
  auth: { type: 'none' },
  cachedTools: [],
  displayName: id,
  enabled: true,
  id,
  slug: id,
  status: 'connected',
  url: 'https://remote.example/mcp',
});

const deferredRemoteMcpStorage = (
  gate: Promise<void>,
  storedStore: RemoteMcpStore
): RemoteMcpStorageArea => {
  const values = new Map<`local:${string}`, unknown>([[REMOTE_MCP_STORAGE_KEY, storedStore]]);
  return {
    getItem: async key => {
      await gate;
      return values.get(key);
    },
    setItem: () => {},
  };
};

describe('remote MCP atom hydration coordination', () => {
  it('coalesces concurrent hydrations into one load and publishes once', async () => {
    const store = createStore();
    const gate = Promise.withResolvers<void>();
    const readKeys: string[] = [];
    let publications = 0;
    const values = new Map<`local:${string}`, unknown>([
      [REMOTE_MCP_STORAGE_KEY, { servers: [remoteMcpServer('shared')] }],
    ]);
    const storageArea: RemoteMcpStorageArea = {
      getItem: async key => {
        readKeys.push(key);
        await gate.promise;
        return values.get(key);
      },
      setItem: () => {},
    };
    const unsubscribe = store.sub(remoteMcpStoreAtom, () => {
      publications += 1;
    });

    const first = hydrateRemoteMcpStore(storageArea, store);
    const second = hydrateRemoteMcpStore(storageArea, store);
    gate.resolve();

    const expected = { servers: [remoteMcpServer('shared')] };
    await expect(Promise.all([first, second])).resolves.toStrictEqual([expected, expected]);
    unsubscribe();
    expect(readKeys.toSorted()).toStrictEqual(
      [REMOTE_MCP_STORAGE_KEY, REMOTE_MCP_TOOLS_STORAGE_KEY].toSorted()
    );
    expect(publications).toBe(1);
    expect(store.get(remoteMcpStoreAtom)).toStrictEqual(expected);
  });

  it('does not publish when every interested caller aborts before the read settles', async () => {
    const store = createStore();
    const gate = Promise.withResolvers<void>();
    const abort = new AbortController();
    const pending = hydrateRemoteMcpStore(
      deferredRemoteMcpStorage(gate.promise, { servers: [remoteMcpServer('late')] }),
      store,
      abort.signal
    );

    abort.abort();
    gate.resolve();

    await expect(pending).resolves.toBeUndefined();
    expect(store.get(remoteMcpStoreAtom)).toStrictEqual({ servers: [] });
  });

  it('treats rewriting the same state reference as an intervening update', async () => {
    const store = createStore();
    const gate = Promise.withResolvers<void>();
    const initial = store.get(remoteMcpStoreAtom);
    const pending = hydrateRemoteMcpStore(
      deferredRemoteMcpStorage(gate.promise, { servers: [remoteMcpServer('late')] }),
      store
    );

    store.set(remoteMcpStoreAtom, initial);
    gate.resolve();

    await expect(pending).resolves.toBeUndefined();
    expect(store.get(remoteMcpStoreAtom)).toBe(initial);
  });
});
