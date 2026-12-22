/* @vitest-environment jsdom */
/* eslint-disable capitalized-comments, id-length, import/no-namespace, init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, max-dependencies, max-lines, no-unsafe-type-assertion, no-useless-undefined, require-await, sort-keys, vitest/max-expects, vitest/no-hooks, vitest/prefer-import-in-mock -- The scripted runner fixture captures the workflow tool context across the panel's workflow-run effect. */
/* eslint-disable import/first */
import { createElement } from 'react';
import { getDefaultStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import type * as AgentConversationStorageModule from './agent-conversation-storage';
import { createAssistantMessage, createThinkingBlock } from '@/src/shared/agent-conversation';
import type { AgentConversationEvent } from '@/src/shared/agent-conversation';
import type { StoredAgentConversationStore } from '@/src/shared/agent-conversation-tabs';
import type { AgentWorkflow } from '@/src/shared/agent-workflows';
import type { EvalTabResult, InspectableTab } from '@/src/shared/tab-debugger';

interface CapturedRunOptions {
  readonly appendEvents?: (events: AgentConversationEvent[]) => void;
  readonly onAssistantStreaming?: (eventId: string | undefined) => void;
  readonly updateAssistantMessage?: (eventId: string, text: string) => void;
  readonly updateThinkingBlock?: (eventId: string, text: string) => void;
  readonly workflowToolContext?: {
    readonly selectedTabId: number;
    readonly selectedTabTitle: string;
    readonly selectedTabUrl: string;
  };
}

const fixture = vi.hoisted(() => ({
  beforeFlush: undefined as
    | ((isUnmounting: boolean) => StoredAgentConversationStore | undefined)
    | undefined,
  conversationStore: undefined as StoredAgentConversationStore | undefined,
  runAgentHold: undefined as ReturnType<typeof Promise.withResolvers<void>> | undefined,
  runAgentOptions: undefined as CapturedRunOptions | undefined,
  snapshotActiveTabId: 2 as number | undefined,
  snapshotError: undefined as Error | undefined,
  snapshotTabs: [] as InspectableTab[],
  workflowToolCallArgs: undefined as readonly unknown[] | undefined,
  workflowToolResult: { ok: true, value: { done: true } } as EvalTabResult,
  workflows: [] as AgentWorkflow[],
}));

vi.mock('#imports', () => ({
  browser: {
    runtime: { sendMessage: vi.fn(async () => undefined) },
    tabs: { query: vi.fn(async () => []) },
  },
  storage: {
    getItem: vi.fn(async () => null),
    removeItem: vi.fn(async () => undefined),
    setItem: vi.fn(async () => undefined),
    watch: vi.fn(() => () => {
      /* No-op unwatch */
    }),
  },
}));

vi.mock('./account-credential-context', () => ({
  useAccountCredential: () => ({
    apiBaseUrl: 'https://api.example.test',
    identity: 'identity-1',
    tokenFor: async () => 'token',
  }),
}));

vi.mock('./agent-conversation-storage', async importOriginal => {
  const actual = await importOriginal<typeof AgentConversationStorageModule>();

  return {
    ...actual,
    useStoredAgentConversations: (
      _createDefaultEvents: () => AgentConversationEvent[],
      beforeFlush?: (isUnmounting: boolean) => StoredAgentConversationStore | undefined
    ) => {
      fixture.beforeFlush = beforeFlush;
      return [
        fixture.conversationStore,
        (
          update:
            | StoredAgentConversationStore
            | ((current: StoredAgentConversationStore) => StoredAgentConversationStore)
        ) => {
          if (typeof update === 'function') {
            const currentStore = fixture.conversationStore;
            if (currentStore !== undefined) {
              fixture.conversationStore = update(currentStore);
            }
            return;
          }

          fixture.conversationStore = update;
        },
        true,
        true,
      ];
    },
  };
});

vi.mock('./agent-draft-storage', () => ({
  hydrateStoredDrafts: async () => ({}),
  persistDraft: vi.fn(),
}));

vi.mock('./agent-llm-turn-runner', () => ({
  runAgentLlmTurn: async (options: CapturedRunOptions) => {
    fixture.runAgentOptions = options;
    await fixture.runAgentHold?.promise;
  },
}));

vi.mock('./agent-workflow-runtime', () => ({
  claimTab: vi.fn(async () => true),
  evalInTab: vi.fn(),
  getTabUrl: vi.fn(),
  navigateTab: vi.fn(),
}));

vi.mock('./agent-workflow-tool-runtime', () => ({
  executeWorkflowToolCall: async (...args: unknown[]) => {
    fixture.workflowToolCallArgs = args;
    return fixture.workflowToolResult;
  },
}));

vi.mock('./browser-tab-takeover-card', () => ({
  BrowserTabTakeOverCard: () => null,
}));

vi.mock('./browser-tool-runtime', () => ({
  disposeBrowserCaller: vi.fn(async () => undefined),
  releaseBrowserCaller: vi.fn(async () => undefined),
}));

vi.mock('./context-donut', () => ({
  ContextDonut: () => null,
}));

vi.mock('./conversation-history-button', () => ({
  ConversationHistoryButton: () => null,
}));

vi.mock('./conversation-list', () => ({
  ConversationList: () => null,
}));

vi.mock('./conversation-tabs', () => ({
  ConversationTabs: () => null,
}));

vi.mock('./message-composer', () => ({
  MessageComposer: () => null,
}));

vi.mock('./agent-footer-controls', () => ({
  AgentFooterControls: () => null,
}));

vi.mock('./remote-mcp-client', () => ({
  refreshRemoteMcpServersOnMount: async () => undefined,
}));

vi.mock('./use-agent-memories', () => ({
  useAgentMemories: () => ({
    isLoaded: true,
    loadError: false,
    memories: [],
    pendingDraft: undefined,
    reload: vi.fn(),
  }),
}));

vi.mock('./use-agent-workflows', () => ({
  useAgentWorkflows: () => ({
    isLoaded: true,
    loadError: false,
    reload: vi.fn(),
    workflows: fixture.workflows,
  }),
}));

vi.mock('./use-gateway-models', () => ({
  useGatewayModels: () => ({
    isLoading: false,
    modelLoadError: undefined,
    modelOptions: [
      {
        contextLength: 128_000,
        id: 'model-1',
        isPreferred: true,
        name: 'Model One',
        variants: ['low'],
      },
    ],
    refetchModels: vi.fn(async () => ({})),
  }),
}));

vi.mock('./use-tab-debugger', () => {
  const emptyTabs: InspectableTab[] = [];

  return {
    fetchTabDebuggerSnapshot: async () => {
      if (fixture.snapshotError !== undefined) {
        throw fixture.snapshotError;
      }

      return { activeTabId: fixture.snapshotActiveTabId, tabs: fixture.snapshotTabs };
    },
    getActiveTabId: async () => fixture.snapshotActiveTabId,
    useTabDebugger: () => ({
      activeTabId: fixture.snapshotActiveTabId,
      inspectableTabs: emptyTabs,
      isLoadingTabs: false,
      tabDebuggerError: undefined,
    }),
  };
});

vi.mock('@/src/shared/agent-workflows-storage', () => ({
  loadWorkflowSettings: async () => ({
    allowWorkflowsInSafeMode: true,
    autoApproveWorkflowChanges: true,
    autoApproveWorkflowRuns: true,
  }),
}));

vi.mock('@/src/shared/remote-mcp-storage', () => ({
  loadRemoteMcpStore: async () => ({ servers: [] }),
}));

vi.mock('@/src/shared/web-mcp-settings', () => ({
  loadWebMcpSettings: async () => ({ allowWebMcpInSafeMode: false }),
}));

import {
  compactingConversationIdsAtom,
  runningConversationIdsAtom,
  streamingAssistantTextAtomFamily,
  streamingMessageIdAtomFamily,
  streamingThinkingMessageIdAtomFamily,
  streamingThinkingTextAtomFamily,
} from './agent-chat-atoms';
import { AgentChatPanel } from './agent-chat-panel';
import { workflowRunRequestAtom } from './workflow-settings-state';

const workflow: AgentWorkflow = {
  approvedScriptHash: 'abc123',
  createdAt: 1_700_000_000_000,
  description: 'Test workflow',
  id: 'wf-1',
  name: 'Order pizza',
  scopeOrigin: 'https://fresh.test',
  script: 'return 1;',
  updatedAt: 1_700_000_000_000,
};

const createConversationStore = (): StoredAgentConversationStore => ({
  activeConversationId: 'conversation-1',
  conversations: [
    {
      events: [],
      id: 'conversation-1',
      mode: 'safe',
      model: 'model-1',
      selectedTabId: 2,
      thinkingEffort: 'low',
      title: 'Conversation 1',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ],
  openConversationIds: ['conversation-1'],
});

const restoreDocumentVisibilityState = (descriptor: PropertyDescriptor | undefined): void => {
  if (descriptor === undefined) {
    Reflect.deleteProperty(document, 'visibilityState');
    return;
  }
  Object.defineProperty(document, 'visibilityState', descriptor);
};

const renderPanel = () =>
  render(
    createElement(AgentChatPanel, {
      auth: { email: 'test@example.test', identity: 'identity-1' },
      isVisible: true,
      organizationId: undefined,
    })
  );

const getConversationEvents = (): readonly AgentConversationEvent[] =>
  fixture.conversationStore?.conversations[0]?.events ?? [];

describe('panel workflow runs', () => {
  beforeEach(() => {
    fixture.beforeFlush = undefined;
    fixture.conversationStore = createConversationStore();
    fixture.runAgentHold = undefined;
    fixture.runAgentOptions = undefined;
    fixture.snapshotActiveTabId = 2;
    fixture.snapshotError = undefined;
    fixture.snapshotTabs = [{ id: 2, title: 'Fresh Tab', url: 'https://fresh.test/orders' }];
    fixture.workflowToolCallArgs = undefined;
    fixture.workflowToolResult = { ok: true, value: { done: true } };
    fixture.workflows = [workflow];

    const store = getDefaultStore();
    store.set(workflowRunRequestAtom, undefined);
    store.set(runningConversationIdsAtom, []);
    store.set(compactingConversationIdsAtom, []);
  });

  afterEach(() => {
    getDefaultStore().set(workflowRunRequestAtom, undefined);
  });

  it('passes the fresh snapshot tab to the started turn', async () => {
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    renderPanel();

    await waitFor(() => {
      expect(fixture.runAgentOptions).toBeDefined();
    });

    expect(fixture.runAgentOptions?.workflowToolContext?.selectedTabId).toBe(2);
    expect(fixture.runAgentOptions?.workflowToolContext?.selectedTabTitle).toBe('Fresh Tab');
    expect(fixture.runAgentOptions?.workflowToolContext?.selectedTabUrl).toBe(
      'https://fresh.test/orders'
    );
  });

  it('surfaces a failed fresh snapshot instead of dropping the run', async () => {
    fixture.snapshotError = new Error('tab lookup failed');
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    renderPanel();

    await waitFor(() => {
      expect(getConversationEvents().some(event => event.type === 'error')).toBe(true);
    });

    const errorEvent = getConversationEvents().find(event => event.type === 'error');
    expect(errorEvent).toMatchObject({ title: "Couldn't start the workflow." });
    expect(fixture.workflowToolCallArgs).toBeUndefined();
    expect(fixture.runAgentOptions).toBeUndefined();
  });

  it('commits live streamed assistant and thinking text when streaming ends', async () => {
    const hold = Promise.withResolvers<void>();
    fixture.runAgentHold = hold;
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    renderPanel();

    await waitFor(() => {
      expect(fixture.runAgentOptions).toBeDefined();
    });
    const options = fixture.runAgentOptions;
    const assistantEvent = createAssistantMessage('first delta');
    const thinkingEvent = createThinkingBlock('first thought');
    const store = getDefaultStore();

    await act(async () => {
      options?.onAssistantStreaming?.(assistantEvent.id);
      options?.appendEvents?.([thinkingEvent, assistantEvent]);
      options?.updateAssistantMessage?.(assistantEvent.id, 'complete streamed answer');
      options?.updateThinkingBlock?.(thinkingEvent.id, 'complete streamed thought');
    });

    expect(store.get(streamingAssistantTextAtomFamily('conversation-1'))).toBe(
      'complete streamed answer'
    );
    expect(store.get(streamingThinkingTextAtomFamily('conversation-1'))).toBe(
      'complete streamed thought'
    );
    expect(getConversationEvents().find(event => event.id === assistantEvent.id)).toMatchObject({
      text: 'first delta',
    });
    expect(getConversationEvents().find(event => event.id === thinkingEvent.id)).toMatchObject({
      text: 'first thought',
    });

    await act(async () => {
      options?.onAssistantStreaming?.(undefined);
    });

    expect(getConversationEvents().find(event => event.id === assistantEvent.id)).toMatchObject({
      text: 'complete streamed answer',
    });
    expect(getConversationEvents().find(event => event.id === thinkingEvent.id)).toMatchObject({
      text: 'complete streamed thought',
    });
    expect(store.get(streamingAssistantTextAtomFamily('conversation-1'))).toBe('');
    expect(store.get(streamingThinkingTextAtomFamily('conversation-1'))).toBe('');
    expect(store.get(streamingMessageIdAtomFamily('conversation-1'))).toBeUndefined();
    expect(store.get(streamingThinkingMessageIdAtomFamily('conversation-1'))).toBeUndefined();

    hold.resolve();
    await waitFor(() => {
      expect(store.get(runningConversationIdsAtom)).toStrictEqual([]);
    });
  });

  it('keeps streaming active after a visibility-hidden snapshot and commits later deltas', async () => {
    const hold = Promise.withResolvers<void>();
    fixture.runAgentHold = hold;
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    renderPanel();

    await waitFor(() => {
      expect(fixture.runAgentOptions).toBeDefined();
    });
    const options = fixture.runAgentOptions;
    const assistantEvent = createAssistantMessage('first delta');
    const thinkingEvent = createThinkingBlock('first thought');
    const store = getDefaultStore();

    await act(async () => {
      options?.onAssistantStreaming?.(assistantEvent.id);
      options?.appendEvents?.([thinkingEvent, assistantEvent]);
      options?.updateAssistantMessage?.(assistantEvent.id, 'partial answer');
      options?.updateThinkingBlock?.(thinkingEvent.id, 'partial thought');
    });

    const visibilityState = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let flushedStore: StoredAgentConversationStore | undefined;
    const onVisibilityChange = (): void => {
      flushedStore = fixture.beforeFlush?.(false);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    try {
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });

      expect(flushedStore?.conversations[0]?.events).toStrictEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: assistantEvent.id, text: 'partial answer' }),
          expect.objectContaining({ id: thinkingEvent.id, text: 'partial thought' }),
        ])
      );
      expect(getConversationEvents().find(event => event.id === assistantEvent.id)).toMatchObject({
        text: 'partial answer',
      });
      expect(store.get(streamingAssistantTextAtomFamily('conversation-1'))).toBe('partial answer');
      expect(store.get(streamingThinkingTextAtomFamily('conversation-1'))).toBe('partial thought');
      expect(store.get(streamingMessageIdAtomFamily('conversation-1'))).toBe(assistantEvent.id);
      expect(store.get(streamingThinkingMessageIdAtomFamily('conversation-1'))).toBe(
        thinkingEvent.id
      );

      await act(async () => {
        options?.updateAssistantMessage?.(assistantEvent.id, 'final answer');
        options?.updateThinkingBlock?.(thinkingEvent.id, 'final thought');
      });
      expect(store.get(streamingAssistantTextAtomFamily('conversation-1'))).toBe('final answer');
      expect(store.get(streamingThinkingTextAtomFamily('conversation-1'))).toBe('final thought');

      await act(async () => {
        options?.onAssistantStreaming?.(undefined);
      });

      expect(getConversationEvents().find(event => event.id === assistantEvent.id)).toMatchObject({
        text: 'final answer',
      });
      expect(getConversationEvents().find(event => event.id === thinkingEvent.id)).toMatchObject({
        text: 'final thought',
      });
      expect(store.get(streamingAssistantTextAtomFamily('conversation-1'))).toBe('');
      expect(store.get(streamingThinkingTextAtomFamily('conversation-1'))).toBe('');
      expect(store.get(streamingMessageIdAtomFamily('conversation-1'))).toBeUndefined();
      expect(store.get(streamingThinkingMessageIdAtomFamily('conversation-1'))).toBeUndefined();
    } finally {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      restoreDocumentVisibilityState(visibilityState);
    }

    hold.resolve();
    await waitFor(() => {
      expect(store.get(runningConversationIdsAtom)).toStrictEqual([]);
    });
  });
});
