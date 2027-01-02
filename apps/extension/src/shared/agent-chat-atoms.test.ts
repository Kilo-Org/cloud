import { getDefaultStore } from 'jotai';
import { describe, expect, it } from 'vitest';
// Atoms module lives under entrypoints/ but has no #imports dependency.
// Imported here, under src/, because that is where the vitest glob runs.
import {
  activeConversationRunsAtom,
  clearPerConversationAtoms,
  compactingConversationIdsAtom,
  contextUsageAtomFamily,
  conversationStoreAtom,
  draftAtomFamily,
  evictConversationAtoms,
  queuedMessageAtomFamily,
  runningConversationIdsAtom,
  remoteMcpStoreAtom,
  sessionCostAtomFamily,
  streamingMessageIdAtomFamily,
} from '@/entrypoints/sidepanel/agent-chat-atoms';
import type { ConversationRunState } from '@/entrypoints/sidepanel/agent-chat-atoms';
import {
  activeConversationIdAtom,
  conversationModeAtom,
} from '@/entrypoints/sidepanel/settings-dialog-state';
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
    const firstAbort = new AbortController();
    const secondAbort = new AbortController();
    store.set(
      activeConversationRunsAtom,
      new Map<string, ConversationRunState>([
        [
          'conversation-1',
          {
            abort: firstAbort,
            selectedTabId: 2,
            selectedTabTitle: 'Tab',
            selectedTabUrl: 'https://example.test/',
            token: 1,
          },
        ],
        [
          'conversation-2',
          {
            abort: secondAbort,
            selectedTabId: 3,
            selectedTabTitle: 'Other tab',
            selectedTabUrl: 'https://example.test/other',
            token: 2,
          },
        ],
      ])
    );
    store.set(compactingConversationIdsAtom, ['conversation-2']);

    clearPerConversationAtoms();

    expect(store.get(runningConversationIdsAtom)).toStrictEqual([]);
    expect(store.get(activeConversationRunsAtom).size).toBe(0);
    expect(store.get(compactingConversationIdsAtom)).toStrictEqual([]);
    expect(firstAbort.signal.aborted).toBe(true);
    expect(secondAbort.signal.aborted).toBe(true);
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
