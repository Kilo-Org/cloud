/* @vitest-environment jsdom */
/* eslint-disable capitalized-comments, id-length, import/no-namespace, init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, max-dependencies, max-lines, no-unsafe-type-assertion, no-useless-undefined, require-await, sort-keys, vitest/no-hooks, vitest/prefer-import-in-mock -- The scripted runner fixture captures the workflow tool context across the panel's workflow-run effect. */
/* eslint-disable import/first */
import { createElement } from 'react';
import { getDefaultStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import type * as AgentConversationStorageModule from './agent-conversation-storage';
import type { AgentConversationEvent } from '@/src/shared/agent-conversation';
import {
  createNextStoredConversation,
  updateStoredConversationEvents,
} from '@/src/shared/agent-conversation-tabs';
import type { StoredAgentConversationStore } from '@/src/shared/agent-conversation-tabs';
import type { AgentWorkflow } from '@/src/shared/agent-workflows';
import type { EvalTabResult, InspectableTab } from '@/src/shared/tab-debugger';

interface CapturedRunOptions {
  readonly allowWebMcpInSafeMode?: boolean;
  readonly workflowToolContext?: {
    readonly selectedTabId: number;
    readonly selectedTabTitle: string;
    readonly selectedTabUrl: string;
  };
}

type ConversationStoreUpdate =
  | StoredAgentConversationStore
  | ((current: StoredAgentConversationStore) => StoredAgentConversationStore);

const fixture = vi.hoisted(() => ({
  activeTabIdPromise: undefined as Promise<number | undefined> | undefined,
  conversationStore: undefined as StoredAgentConversationStore | undefined,
  deferConversationStoreUpdates: false,
  inspectableTabs: [] as InspectableTab[],
  onCreateConversation: undefined as (() => void) | undefined,
  pendingConversationStoreUpdates: [] as ConversationStoreUpdate[],
  runAgentOptions: undefined as CapturedRunOptions | undefined,
  setConversationStore: undefined as ((update: ConversationStoreUpdate) => void) | undefined,
  snapshotActiveTabId: 2 as number | undefined,
  snapshotError: undefined as Error | undefined,
  snapshotTabs: [] as InspectableTab[],
  webMcpSettingsError: undefined as Error | undefined,
  webMcpSettingsLoads: 0,
  workflowSettingsLoads: 0,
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
    useStoredAgentConversations: () => {
      const applyConversationStoreUpdate = (update: ConversationStoreUpdate): void => {
        if (typeof update === 'function') {
          const currentStore = fixture.conversationStore;
          if (currentStore !== undefined) {
            fixture.conversationStore = update(currentStore);
          }
          return;
        }

        fixture.conversationStore = update;
      };
      const setConversationStore = (update: ConversationStoreUpdate): void => {
        if (fixture.deferConversationStoreUpdates) {
          fixture.pendingConversationStoreUpdates.push(update);
          return;
        }

        applyConversationStoreUpdate(update);
      };
      fixture.setConversationStore = setConversationStore;

      return [fixture.conversationStore, setConversationStore, true, true];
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
  ConversationTabs: (promises: { readonly onCreateConversation: () => void }) => {
    fixture.onCreateConversation = promises.onCreateConversation;
    return null;
  },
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

vi.mock('./use-tab-debugger', () => ({
  fetchTabDebuggerSnapshot: async () => {
    if (fixture.snapshotError !== undefined) {
      throw fixture.snapshotError;
    }

    return { activeTabId: fixture.snapshotActiveTabId, tabs: fixture.snapshotTabs };
  },
  getActiveTabId: async () => fixture.activeTabIdPromise ?? fixture.snapshotActiveTabId,
  useTabDebugger: () => ({
    activeTabId: fixture.snapshotActiveTabId,
    inspectableTabs: fixture.inspectableTabs,
    isLoadingTabs: false,
    tabDebuggerError: undefined,
  }),
}));

vi.mock('@/src/shared/agent-workflows-storage', () => ({
  loadWorkflowSettings: async () => {
    fixture.workflowSettingsLoads += 1;
    return {
      allowWorkflowsInSafeMode: true,
      autoApproveWorkflowChanges: true,
      autoApproveWorkflowRuns: true,
    };
  },
}));

vi.mock('@/src/shared/remote-mcp-storage', () => ({
  loadRemoteMcpStore: async () => ({ servers: [] }),
}));

vi.mock('@/src/shared/web-mcp-settings', () => ({
  loadWebMcpSettings: async () => {
    fixture.webMcpSettingsLoads += 1;
    if (fixture.webMcpSettingsError !== undefined) {
      throw fixture.webMcpSettingsError;
    }
    return { allowWebMcpInSafeMode: false };
  },
}));

import { compactingConversationIdsAtom, runningConversationIdsAtom } from './agent-chat-atoms';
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

const createConversationStore = (
  mode: 'dangerous' | 'safe' = 'safe'
): StoredAgentConversationStore => ({
  activeConversationId: 'conversation-1',
  conversations: [
    {
      events: [],
      id: 'conversation-1',
      mode,
      model: 'model-1',
      selectedTabId: 2,
      thinkingEffort: 'low',
      title: 'Conversation 1',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ],
  openConversationIds: ['conversation-1'],
});

const panelElement = () =>
  createElement(AgentChatPanel, {
    auth: { email: 'test@example.test', identity: 'identity-1' },
    isVisible: true,
    organizationId: undefined,
  });

const renderPanel = () => render(panelElement());

const getConversationEvents = (): readonly AgentConversationEvent[] =>
  fixture.conversationStore?.conversations[0]?.events ?? [];

const flushConversationStoreUpdates = (): void => {
  let { conversationStore } = fixture;
  if (conversationStore === undefined) {
    throw new Error('conversation store missing');
  }
  for (const update of fixture.pendingConversationStoreUpdates) {
    conversationStore = typeof update === 'function' ? update(conversationStore) : update;
  }
  fixture.conversationStore = conversationStore;
  fixture.pendingConversationStoreUpdates = [];
  fixture.deferConversationStoreUpdates = false;
};

describe('panel workflow runs', () => {
  beforeEach(() => {
    fixture.activeTabIdPromise = undefined;
    fixture.conversationStore = createConversationStore();
    fixture.deferConversationStoreUpdates = false;
    fixture.inspectableTabs = [];
    fixture.onCreateConversation = undefined;
    fixture.pendingConversationStoreUpdates = [];
    fixture.runAgentOptions = undefined;
    fixture.setConversationStore = undefined;
    fixture.snapshotActiveTabId = 2;
    fixture.snapshotError = undefined;
    fixture.snapshotTabs = [{ id: 2, title: 'Fresh Tab', url: 'https://fresh.test/orders' }];
    fixture.webMcpSettingsError = undefined;
    fixture.webMcpSettingsLoads = 0;
    fixture.workflowSettingsLoads = 0;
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

  it('reuses the workflow settings loaded for the workflow tool call in the started turn', async () => {
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    renderPanel();

    await waitFor(() => {
      expect(fixture.runAgentOptions).toBeDefined();
    });

    expect(fixture.workflowToolCallArgs).toBeDefined();
    expect(fixture.workflowSettingsLoads).toBe(1);
  });

  it('skips the safe-mode WebMCP settings read in dangerous mode', async () => {
    fixture.conversationStore = createConversationStore('dangerous');
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    renderPanel();

    await waitFor(() => {
      expect(fixture.runAgentOptions).toBeDefined();
    });

    expect(fixture.webMcpSettingsLoads).toBe(0);
    expect(fixture.runAgentOptions?.allowWebMcpInSafeMode).toBe(false);
  });

  it('falls back to disabling safe-mode WebMCP tools when the settings read fails', async () => {
    fixture.webMcpSettingsError = new Error('settings unavailable');
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    renderPanel();

    await waitFor(() => {
      expect(fixture.runAgentOptions).toBeDefined();
    });

    expect(fixture.webMcpSettingsLoads).toBe(1);
    expect(fixture.runAgentOptions?.allowWebMcpInSafeMode).toBe(false);
  });

  it('preserves queued conversation updates made before creating a new conversation', async () => {
    fixture.inspectableTabs = [{ id: 2, title: 'Fresh Tab', url: 'https://fresh.test/orders' }];
    const { promise, resolve } = Promise.withResolvers<number | undefined>();
    fixture.activeTabIdPromise = promise;

    const panel = renderPanel();

    fixture.deferConversationStoreUpdates = true;
    fixture.setConversationStore?.(currentStore => {
      const withQueuedEvent = updateStoredConversationEvents(
        currentStore,
        'conversation-1',
        currentEvents => [
          ...currentEvents,
          { id: 'queued-event', role: 'user', text: 'Queued before create', type: 'message' },
        ]
      );

      return createNextStoredConversation(withQueuedEvent);
    });

    act(() => {
      fixture.onCreateConversation?.();
    });

    expect(fixture.pendingConversationStoreUpdates).toHaveLength(2);
    flushConversationStoreUpdates();
    panel.rerender(panelElement());
    resolve(2);

    await waitFor(() => {
      expect(
        fixture.conversationStore?.conversations.find(
          conversation => conversation.id === 'conversation-3'
        )?.selectedTabId
      ).toBe(2);
    });

    expect(fixture.conversationStore?.activeConversationId).toBe('conversation-3');
    expect(fixture.conversationStore?.conversations).toHaveLength(3);
    expect(
      fixture.conversationStore?.conversations.find(
        conversation => conversation.id === 'conversation-1'
      )?.events
    ).toStrictEqual([
      { id: 'queued-event', role: 'user', text: 'Queued before create', type: 'message' },
    ]);
    expect(
      fixture.conversationStore?.conversations.find(
        conversation => conversation.id === 'conversation-2'
      )?.selectedTabId
    ).toBeUndefined();
    panel.unmount();
  });

  it('applies the fresh active tab only to the conversation created by the request', async () => {
    fixture.conversationStore = {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          events: [],
          id: 'conversation-1',
          mode: 'safe',
          model: 'model-1',
          thinkingEffort: 'low',
          title: 'Conversation 1',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1'],
    };
    const { promise, resolve } = Promise.withResolvers<number | undefined>();
    fixture.activeTabIdPromise = promise;

    const panel = renderPanel();

    fixture.inspectableTabs = [
      { id: 2, title: 'Stale Tab', url: 'https://stale.test/' },
      { id: 3, title: 'Fresh Tab', url: 'https://fresh.test/' },
    ];
    fixture.deferConversationStoreUpdates = true;

    act(() => {
      fixture.onCreateConversation?.();
    });

    expect(fixture.pendingConversationStoreUpdates).toHaveLength(1);
    panel.rerender(panelElement());
    flushConversationStoreUpdates();
    panel.rerender(panelElement());
    resolve(3);

    await waitFor(() => {
      expect(
        fixture.conversationStore?.conversations.find(
          conversation => conversation.id === 'conversation-2'
        )?.selectedTabId
      ).toBe(3);
    });

    expect(
      fixture.conversationStore?.conversations.find(
        conversation => conversation.id === 'conversation-1'
      )?.selectedTabId
    ).toBeUndefined();
    expect(fixture.conversationStore?.activeConversationId).toBe('conversation-2');
    panel.unmount();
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
});
