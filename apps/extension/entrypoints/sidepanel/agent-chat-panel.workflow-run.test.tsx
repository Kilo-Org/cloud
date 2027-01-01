/* @vitest-environment jsdom */
/* eslint-disable capitalized-comments, id-length, import/no-namespace, init-declarations, jest/no-hooks, jest/no-untyped-mock-factory, max-dependencies, max-lines, no-unsafe-type-assertion, no-useless-undefined, promise/avoid-new, require-await, sort-keys, vitest/no-hooks, vitest/prefer-called-once, vitest/prefer-called-times, vitest/prefer-import-in-mock -- The scripted runner fixture captures the workflow tool context across the panel's workflow-run effect. */
/* eslint-disable import/first */
import { createElement } from 'react';
import { getDefaultStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import type * as AgentConversationStorageModule from './agent-conversation-storage';
import type { executeWorkflowToolCall as ExecuteWorkflowToolCall } from './agent-workflow-tool-runtime';
import type { AgentConversationEvent } from '@/src/shared/agent-conversation';
import { updateStoredConversationEvents } from '@/src/shared/agent-conversation-tabs';
import type { StoredAgentConversationStore } from '@/src/shared/agent-conversation-tabs';
import type { AgentWorkflow } from '@/src/shared/agent-workflows';
import type { EvalTabResult, InspectableTab } from '@/src/shared/tab-debugger';

interface CapturedRunOptions {
  readonly workflowToolContext?: {
    readonly allowWorkflowsInSafeMode: boolean;
    readonly selectedTabId: number;
    readonly selectedTabTitle: string;
    readonly selectedTabUrl: string;
  };
  readonly workflowTools?: readonly { readonly function: { readonly name: string } }[];
}

const fixture = vi.hoisted(() => ({
  conversationStore: undefined as StoredAgentConversationStore | undefined,
  conversationStoreLoaded: true,
  conversationStoreSettled: true,
  inspectableTabs: [] as InspectableTab[],
  modelCatalogLoaded: true,
  modelLoadError: undefined as string | undefined,
  loadWebMcpSettings: vi.fn(async () => ({ allowWebMcpInSafeMode: false })),
  loadWorkflowSettings: vi.fn(async () => ({
    allowWorkflowsInSafeMode: true,
    autoApproveWorkflowChanges: true,
    autoApproveWorkflowRuns: true,
  })),
  memoriesLoadError: false,
  memoriesLoaded: true,
  onCreateConversation: undefined as (() => void) | undefined,
  runAgentOptions: undefined as CapturedRunOptions | undefined,
  snapshotActiveTabId: 2 as number | undefined,
  snapshotCalls: 0,
  snapshotError: undefined as Error | undefined,
  snapshotGate: undefined as Promise<void> | undefined,
  snapshotTabs: [] as InspectableTab[],
  settingsGate: undefined as Promise<void> | undefined,
  executeError: undefined as Error | undefined,
  executeGate: undefined as Promise<void> | undefined,
  executeGates: [] as Promise<void>[],
  storeWrites: 0,
  workflowToolCallArgs: undefined as readonly unknown[] | undefined,
  workflowToolCallCount: 0,
  workflowToolSignals: [] as (AbortSignal | undefined)[],
  workflowToolResult: { ok: true, value: { done: true } } as EvalTabResult,
  workflows: [] as AgentWorkflow[],
  workflowsLoadError: false,
  workflowsLoaded: true,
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
  const setConversationStore = (
    update:
      | StoredAgentConversationStore
      | ((current: StoredAgentConversationStore) => StoredAgentConversationStore)
  ): void => {
    fixture.storeWrites += 1;
    if (typeof update === 'function') {
      const currentStore = fixture.conversationStore;
      if (currentStore !== undefined) {
        fixture.conversationStore = update(currentStore);
      }
      return;
    }

    fixture.conversationStore = update;
  };
  const setTransientConversationStore = (): void => {};
  const flushConversationStore = (): void => {};

  return {
    ...actual,
    useStoredAgentConversations: () => [
      fixture.conversationStore,
      setConversationStore,
      fixture.conversationStoreLoaded,
      fixture.conversationStoreSettled,
      setTransientConversationStore,
      flushConversationStore,
    ],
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
  waitForNavigation: vi.fn(),
}));

vi.mock('./agent-workflow-tool-runtime', () => ({
  executeWorkflowToolCall: async (...args: Parameters<typeof ExecuteWorkflowToolCall>) => {
    fixture.workflowToolCallArgs = args;
    fixture.workflowToolCallCount += 1;
    const [, toolContext] = args;
    fixture.workflowToolSignals.push(toolContext.signal);
    const gate = fixture.executeGates.shift() ?? fixture.executeGate;
    if (gate !== undefined) {
      await gate;
    }
    if (fixture.executeError !== undefined) {
      throw fixture.executeError;
    }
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
  ConversationTabs: (props: { readonly onCreateConversation: () => void }) => {
    fixture.onCreateConversation = props.onCreateConversation;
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
    isLoaded: fixture.memoriesLoaded,
    loadError: fixture.memoriesLoadError,
    memories: [],
    pendingDraft: undefined,
    reload: vi.fn(),
  }),
}));

vi.mock('./use-agent-workflows', () => ({
  useAgentWorkflows: () => ({
    isLoaded: fixture.workflowsLoaded,
    loadError: fixture.workflowsLoadError,
    reload: vi.fn(),
    workflows: fixture.workflows,
  }),
}));

vi.mock('./use-gateway-models', () => ({
  useGatewayModels: () => ({
    isLoaded: fixture.modelCatalogLoaded,
    isLoading: false,
    modelLoadError: fixture.modelLoadError,
    modelOptions: fixture.modelCatalogLoaded
      ? [
          {
            contextLength: 128_000,
            id: 'model-1',
            isPreferred: true,
            name: 'Model One',
            variants: ['low'],
          },
        ]
      : [],
    refetchModels: vi.fn(async () => ({})),
  }),
}));

vi.mock('./use-tab-debugger', () => ({
  fetchTabDebuggerSnapshot: async () => {
    fixture.snapshotCalls += 1;
    if (fixture.snapshotGate !== undefined) {
      await fixture.snapshotGate;
    }
    if (fixture.snapshotError !== undefined) {
      throw fixture.snapshotError;
    }

    return { activeTabId: fixture.snapshotActiveTabId, tabs: fixture.snapshotTabs };
  },
  getActiveTabId: async () => fixture.snapshotActiveTabId,
  useTabDebugger: () => ({
    activeTabId: fixture.snapshotActiveTabId,
    inspectableTabs: fixture.inspectableTabs,
    isLoadingTabs: false,
    tabDebuggerError: undefined,
  }),
}));

vi.mock('@/src/shared/agent-workflows-storage', () => ({
  captureWorkflowWriteScope: () => ({
    generation: 0,
    indexKey: 'local:kiloAgentWorkflowsIndex',
    pendingDraftKey: 'local:kiloPendingWorkflowSave',
    revisionKey: 'local:kiloAgentWorkflowsIndexRevision',
    workflowsKey: 'local:kiloAgentWorkflows',
  }),
  loadWorkflowSettings: async () => {
    if (fixture.settingsGate !== undefined) {
      await fixture.settingsGate;
    }
    return fixture.loadWorkflowSettings();
  },
}));

vi.mock('@/src/shared/remote-mcp-storage', () => ({
  loadRemoteMcpStore: async () => ({ servers: [] }),
}));

vi.mock('@/src/shared/web-mcp-settings', () => ({
  loadWebMcpSettings: () => fixture.loadWebMcpSettings(),
}));

import { setAccountScope } from '@/src/shared/account-scope';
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
  mode: 'safe' | 'dangerous' = 'safe'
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

const renderPanel = (isVisible = true) =>
  render(
    createElement(AgentChatPanel, {
      auth: { email: 'test@example.test', identity: 'identity-1' },
      isVisible,
      organizationId: undefined,
    })
  );

const getConversationEvents = (): readonly AgentConversationEvent[] =>
  fixture.conversationStore?.conversations[0]?.events ?? [];

const createDeferred = (): {
  promise: Promise<void>;
  reject: (reason?: unknown) => void;
  resolve: () => void;
} => {
  let resolvePromise!: () => void;
  let rejectPromise!: (reason?: unknown) => void;
  const promise = new Promise<void>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, reject: rejectPromise, resolve: resolvePromise };
};

const flushAsync = async (): Promise<void> => {
  await act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
};

describe('panel workflow runs', () => {
  beforeEach(() => {
    fixture.conversationStore = createConversationStore();
    fixture.conversationStoreLoaded = true;
    fixture.conversationStoreSettled = true;
    fixture.inspectableTabs = [];
    fixture.loadWebMcpSettings.mockClear();
    fixture.loadWorkflowSettings.mockClear();
    fixture.memoriesLoadError = false;
    fixture.memoriesLoaded = true;
    fixture.modelCatalogLoaded = true;
    fixture.modelLoadError = undefined;
    fixture.onCreateConversation = undefined;
    fixture.runAgentOptions = undefined;
    fixture.snapshotActiveTabId = 2;
    fixture.snapshotCalls = 0;
    fixture.snapshotError = undefined;
    fixture.snapshotGate = undefined;
    fixture.snapshotTabs = [{ id: 2, title: 'Fresh Tab', url: 'https://fresh.test/orders' }];
    fixture.settingsGate = undefined;
    fixture.executeError = undefined;
    fixture.executeGate = undefined;
    fixture.executeGates = [];
    fixture.storeWrites = 0;
    fixture.workflowToolCallArgs = undefined;
    fixture.workflowToolCallCount = 0;
    fixture.workflowToolSignals = [];
    fixture.workflowToolResult = { ok: true, value: { done: true } };
    fixture.workflows = [workflow];
    fixture.workflowsLoadError = false;
    fixture.workflowsLoaded = true;

    setAccountScope('account-a');
    const store = getDefaultStore();
    store.set(workflowRunRequestAtom, undefined);
    store.set(runningConversationIdsAtom, []);
    store.set(compactingConversationIdsAtom, []);
  });

  afterEach(() => {
    fixture.snapshotGate = undefined;
    fixture.settingsGate = undefined;
    fixture.executeError = undefined;
    fixture.executeGate = undefined;
    fixture.executeGates = [];
    setAccountScope(null);
    getDefaultStore().set(workflowRunRequestAtom, undefined);
  });

  it('starts a hidden workflow run once memories and workflows settle with a load error', async () => {
    fixture.memoriesLoadError = true;
    fixture.memoriesLoaded = false;
    fixture.workflowsLoadError = true;
    fixture.workflowsLoaded = false;
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    renderPanel(false);

    await waitFor(() => {
      expect(fixture.runAgentOptions).toBeDefined();
    });
    expect({
      request: getDefaultStore().get(workflowRunRequestAtom),
      workflowToolCallArgsDefined: fixture.workflowToolCallArgs !== undefined,
    }).toStrictEqual({ request: undefined, workflowToolCallArgsDefined: true });
  });

  it('surfaces a model catalog load error on the conversation instead of dropping the run', async () => {
    fixture.modelCatalogLoaded = false;
    fixture.modelLoadError = 'Could not load models.';
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    renderPanel(false);

    await waitFor(() => {
      expect(getConversationEvents().some(event => event.type === 'error')).toBe(true);
    });
    const errorEvent = getConversationEvents().find(event => event.type === 'error');
    expect(errorEvent).toMatchObject({
      detail: 'Could not load models.',
      title: "Couldn't start the workflow.",
    });
    expect({
      request: getDefaultStore().get(workflowRunRequestAtom),
      runAgentOptions: fixture.runAgentOptions,
      workflowToolCallArgs: fixture.workflowToolCallArgs,
    }).toStrictEqual({
      request: undefined,
      runAgentOptions: undefined,
      workflowToolCallArgs: undefined,
    });
  });

  it('clears a pending hidden workflow request when the conversation store load fails', async () => {
    fixture.conversationStoreLoaded = false;
    fixture.conversationStoreSettled = true;
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    renderPanel(false);

    await waitFor(() => {
      expect(getDefaultStore().get(workflowRunRequestAtom)).toBeUndefined();
    });
    expect({
      runAgentOptions: fixture.runAgentOptions,
      workflowToolCallArgs: fixture.workflowToolCallArgs,
    }).toStrictEqual({ runAgentOptions: undefined, workflowToolCallArgs: undefined });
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

  it('abandons a pending workflow run when the panel unmounts before the snapshot resolves', async () => {
    const snapshot = createDeferred();
    fixture.snapshotGate = snapshot.promise;
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    const rendered = renderPanel();
    await waitFor(() => {
      expect(fixture.snapshotCalls).toBe(1);
    });
    rendered.unmount();
    snapshot.resolve();
    await flushAsync();

    expect({
      events: getConversationEvents(),
      runAgentOptions: fixture.runAgentOptions,
      running: getDefaultStore().get(runningConversationIdsAtom),
      storeWrites: fixture.storeWrites,
      workflowToolCallArgs: fixture.workflowToolCallArgs,
    }).toStrictEqual({
      events: [],
      runAgentOptions: undefined,
      running: [],
      storeWrites: 0,
      workflowToolCallArgs: undefined,
    });
  });

  it('abandons a pending workflow run when the panel unmounts before the snapshot rejects', async () => {
    const snapshot = createDeferred();
    fixture.snapshotGate = snapshot.promise;
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    const rendered = renderPanel();
    await waitFor(() => {
      expect(fixture.snapshotCalls).toBe(1);
    });
    rendered.unmount();
    snapshot.reject(new Error('tab lookup failed'));
    await flushAsync();

    expect({
      events: getConversationEvents(),
      runAgentOptions: fixture.runAgentOptions,
      running: getDefaultStore().get(runningConversationIdsAtom),
      storeWrites: fixture.storeWrites,
      workflowToolCallArgs: fixture.workflowToolCallArgs,
    }).toStrictEqual({
      events: [],
      runAgentOptions: undefined,
      running: [],
      storeWrites: 0,
      workflowToolCallArgs: undefined,
    });
  });

  it('abandons a pending workflow run when the account scope changes before the snapshot resolves', async () => {
    const snapshot = createDeferred();
    fixture.snapshotGate = snapshot.promise;
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    const rendered = renderPanel();
    await waitFor(() => {
      expect(fixture.snapshotCalls).toBe(1);
    });
    act(() => {
      setAccountScope('account-b');
    });
    snapshot.resolve();
    await flushAsync();

    expect({
      events: getConversationEvents(),
      runAgentOptions: fixture.runAgentOptions,
      running: getDefaultStore().get(runningConversationIdsAtom),
      storeWrites: fixture.storeWrites,
      workflowToolCallArgs: fixture.workflowToolCallArgs,
    }).toStrictEqual({
      events: [],
      runAgentOptions: undefined,
      running: [],
      storeWrites: 0,
      workflowToolCallArgs: undefined,
    });
    rendered.unmount();
  });

  it('abandons a pending workflow run when the account scope changes before workflow settings load', async () => {
    const settings = createDeferred();
    fixture.settingsGate = settings.promise;
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    const rendered = renderPanel();
    await waitFor(() => {
      expect(getConversationEvents().some(event => event.type === 'message')).toBe(true);
    });
    const storeWritesBeforeSwitch = fixture.storeWrites;
    act(() => {
      setAccountScope('account-b');
    });
    settings.resolve();
    await flushAsync();

    expect({
      eventTypes: getConversationEvents().map(event => event.type),
      runAgentOptions: fixture.runAgentOptions,
      running: getDefaultStore().get(runningConversationIdsAtom),
      storeWrites: fixture.storeWrites,
      workflowToolCallArgs: fixture.workflowToolCallArgs,
    }).toStrictEqual({
      eventTypes: ['message'],
      runAgentOptions: undefined,
      running: [],
      storeWrites: storeWritesBeforeSwitch,
      workflowToolCallArgs: undefined,
    });
    rendered.unmount();
  });

  it('abandons a pending workflow run when the account scope changes during tool execution', async () => {
    const execution = createDeferred();
    fixture.executeGate = execution.promise;
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    const rendered = renderPanel();
    await waitFor(() => {
      expect(fixture.workflowToolCallArgs).toBeDefined();
    });
    const storeWritesBeforeSwitch = fixture.storeWrites;
    act(() => {
      setAccountScope('account-b');
    });
    execution.resolve();
    await flushAsync();

    const toolContext = fixture.workflowToolCallArgs?.[1] as
      | { readonly signal?: AbortSignal }
      | undefined;
    expect({
      eventTypes: getConversationEvents().map(event => event.type),
      runAgentOptions: fixture.runAgentOptions,
      running: getDefaultStore().get(runningConversationIdsAtom),
      storeWrites: fixture.storeWrites,
      toolSignalAborted: toolContext?.signal?.aborted,
      workflowToolCallArgsDefined: fixture.workflowToolCallArgs !== undefined,
    }).toStrictEqual({
      eventTypes: ['message'],
      runAgentOptions: undefined,
      running: [],
      storeWrites: storeWritesBeforeSwitch,
      toolSignalAborted: true,
      workflowToolCallArgsDefined: true,
    });
    rendered.unmount();
  });

  it('keeps a newer workflow run active when an earlier run completes after an account switch', async () => {
    const firstExecution = createDeferred();
    const secondExecution = createDeferred();
    fixture.executeGates = [firstExecution.promise, secondExecution.promise];
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    const rendered = renderPanel();
    await waitFor(() => {
      expect(fixture.workflowToolCallCount).toBe(1);
    });

    act(() => {
      setAccountScope('account-b');
      getDefaultStore().set(runningConversationIdsAtom, []);
    });
    act(() => {
      getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });
    });
    await waitFor(() => {
      expect(fixture.workflowToolCallCount).toBe(2);
    });

    firstExecution.resolve();
    await waitFor(() => {
      expect(fixture.workflowToolSignals[0]?.aborted).toBe(true);
    });
    await flushAsync();

    expect({
      eventTypes: getConversationEvents().map(event => event.type),
      firstRunSignalAborted: fixture.workflowToolSignals[0]?.aborted,
      secondRunSignalAborted: fixture.workflowToolSignals[1]?.aborted,
      runAgentOptionsDefined: fixture.runAgentOptions !== undefined,
      running: getDefaultStore().get(runningConversationIdsAtom),
    }).toStrictEqual({
      eventTypes: ['message', 'message'],
      firstRunSignalAborted: true,
      secondRunSignalAborted: false,
      runAgentOptionsDefined: false,
      running: ['conversation-1'],
    });

    secondExecution.resolve();
    await waitFor(() => {
      expect(fixture.runAgentOptions).toBeDefined();
    });
    await flushAsync();

    expect({
      eventTypes: getConversationEvents().map(event => event.type),
      firstRunSignalAborted: fixture.workflowToolSignals[0]?.aborted,
      secondRunSignalAborted: fixture.workflowToolSignals[1]?.aborted,
      runAgentOptionsDefined: fixture.runAgentOptions !== undefined,
      running: getDefaultStore().get(runningConversationIdsAtom),
    }).toStrictEqual({
      eventTypes: ['message', 'message', 'tool-call', 'tool-result'],
      firstRunSignalAborted: true,
      secondRunSignalAborted: false,
      runAgentOptionsDefined: true,
      running: [],
    });
    rendered.unmount();
  });

  it('ignores a tool failure that arrives after the account scope changes', async () => {
    const execution = createDeferred();
    fixture.executeGate = execution.promise;
    fixture.executeError = new Error('tool failed');
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    const rendered = renderPanel();
    await waitFor(() => {
      expect(fixture.workflowToolCallArgs).toBeDefined();
    });
    act(() => {
      setAccountScope('account-b');
    });
    execution.resolve();
    await flushAsync();

    expect({
      eventTypes: getConversationEvents().map(event => event.type),
      runAgentOptions: fixture.runAgentOptions,
      running: getDefaultStore().get(runningConversationIdsAtom),
    }).toStrictEqual({
      eventTypes: ['message'],
      runAgentOptions: undefined,
      running: [],
    });
    rendered.unmount();
  });

  it('keeps a newer workflow run active when an earlier run finishes after an account switch', async () => {
    const settings = createDeferred();
    const execution = createDeferred();
    fixture.settingsGate = settings.promise;
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    const rendered = renderPanel();
    await waitFor(() => {
      expect(getConversationEvents().some(event => event.type === 'message')).toBe(true);
    });
    await flushAsync();

    fixture.settingsGate = undefined;
    fixture.executeGate = execution.promise;
    act(() => {
      setAccountScope('account-b');
      getDefaultStore().set(runningConversationIdsAtom, []);
    });
    act(() => {
      getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });
    });

    await waitFor(() => {
      expect(fixture.workflowToolCallArgs).toBeDefined();
    });

    settings.resolve();
    await flushAsync();

    expect({
      messageEvents: getConversationEvents().filter(event => event.type === 'message').length,
      running: getDefaultStore().get(runningConversationIdsAtom),
    }).toStrictEqual({
      messageEvents: 2,
      running: ['conversation-1'],
    });

    execution.resolve();
    await flushAsync();
    rendered.unmount();
  });

  it('abandons a pending workflow run when the panel unmounts before workflow settings load', async () => {
    const settings = createDeferred();
    fixture.settingsGate = settings.promise;
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    const rendered = renderPanel();
    await waitFor(() => {
      expect(getConversationEvents().some(event => event.type === 'message')).toBe(true);
    });
    const storeWritesBeforeUnmount = fixture.storeWrites;
    rendered.unmount();
    settings.resolve();
    await flushAsync();

    expect({
      eventTypes: getConversationEvents().map(event => event.type),
      runAgentOptions: fixture.runAgentOptions,
      running: getDefaultStore().get(runningConversationIdsAtom),
      storeWrites: fixture.storeWrites,
      workflowToolCallArgs: fixture.workflowToolCallArgs,
    }).toStrictEqual({
      eventTypes: ['message'],
      runAgentOptions: undefined,
      running: [],
      storeWrites: storeWritesBeforeUnmount,
      workflowToolCallArgs: undefined,
    });
  });

  it('abandons a pending workflow run when the panel unmounts during tool execution', async () => {
    const execution = createDeferred();
    fixture.executeGate = execution.promise;
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    const rendered = renderPanel();
    await waitFor(() => {
      expect(fixture.workflowToolCallArgs).toBeDefined();
    });
    const storeWritesBeforeUnmount = fixture.storeWrites;
    rendered.unmount();
    execution.resolve();
    await flushAsync();

    expect({
      eventTypes: getConversationEvents().map(event => event.type),
      runAgentOptions: fixture.runAgentOptions,
      running: getDefaultStore().get(runningConversationIdsAtom),
      storeWrites: fixture.storeWrites,
      workflowToolCallArgsDefined: fixture.workflowToolCallArgs !== undefined,
    }).toStrictEqual({
      eventTypes: ['message'],
      runAgentOptions: undefined,
      running: [],
      storeWrites: storeWritesBeforeUnmount,
      workflowToolCallArgsDefined: true,
    });
  });

  it('skips safe-mode settings reads for a dangerous-mode workflow run', async () => {
    fixture.conversationStore = createConversationStore('dangerous');
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    renderPanel();

    await waitFor(() => {
      expect(fixture.runAgentOptions).toBeDefined();
    });

    expect(fixture.loadWorkflowSettings).not.toHaveBeenCalled();
    expect(fixture.loadWebMcpSettings).not.toHaveBeenCalled();
  });

  it('re-reads workflow settings for the started turn', async () => {
    fixture.loadWorkflowSettings
      .mockResolvedValueOnce({
        allowWorkflowsInSafeMode: true,
        autoApproveWorkflowChanges: true,
        autoApproveWorkflowRuns: true,
      })
      .mockResolvedValueOnce({
        allowWorkflowsInSafeMode: false,
        autoApproveWorkflowChanges: true,
        autoApproveWorkflowRuns: true,
      });
    getDefaultStore().set(workflowRunRequestAtom, { workflowId: 'wf-1' });

    renderPanel();

    await waitFor(() => {
      expect(fixture.runAgentOptions).toBeDefined();
    });

    expect(fixture.loadWorkflowSettings).toHaveBeenCalledTimes(2);
    expect(fixture.loadWebMcpSettings).toHaveBeenCalledOnce();
    expect(fixture.runAgentOptions?.workflowToolContext?.allowWorkflowsInSafeMode).toBe(false);
    expect(
      fixture.runAgentOptions?.workflowTools?.some(tool => tool.function.name === 'run_workflow')
    ).toBe(false);
  });

  it('keeps a bound workflow request off another conversation and clears it when its target is gone', async () => {
    let conversationStore: StoredAgentConversationStore = {
      activeConversationId: 'conversation-1',
      conversations: [
        {
          displayTitle: 'First prompt',
          events: [],
          eventsLoaded: false,
          hasUserMessage: true,
          id: 'conversation-1',
          mode: 'safe',
          model: 'model-1',
          selectedTabId: 2,
          thinkingEffort: 'low',
          title: 'Conversation 1',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        {
          events: [],
          id: 'conversation-2',
          mode: 'safe',
          model: 'model-1',
          selectedTabId: 2,
          thinkingEffort: 'low',
          title: 'Conversation 2',
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
      ],
      openConversationIds: ['conversation-1', 'conversation-2'],
    };
    fixture.conversationStore = conversationStore;
    const request = { conversationId: 'conversation-1', workflowId: 'wf-1' };
    getDefaultStore().set(workflowRunRequestAtom, request);

    const rendered = renderPanel();
    await flushAsync();
    expect({
      request: getDefaultStore().get(workflowRunRequestAtom),
      workflowToolCallArgs: fixture.workflowToolCallArgs,
    }).toStrictEqual({ request, workflowToolCallArgs: undefined });

    conversationStore = { ...conversationStore, activeConversationId: 'conversation-2' };
    fixture.conversationStore = conversationStore;
    rendered.rerender(
      createElement(AgentChatPanel, {
        auth: { email: 'test@example.test', identity: 'identity-1' },
        isVisible: true,
        organizationId: undefined,
      })
    );
    await flushAsync();
    expect({
      request: getDefaultStore().get(workflowRunRequestAtom),
      runAgentOptions: fixture.runAgentOptions,
      workflowToolCallArgs: fixture.workflowToolCallArgs,
    }).toStrictEqual({ request, runAgentOptions: undefined, workflowToolCallArgs: undefined });

    conversationStore = {
      ...conversationStore,
      conversations: conversationStore.conversations.filter(
        conversation => conversation.id !== 'conversation-1'
      ),
    };
    fixture.conversationStore = conversationStore;
    rendered.rerender(
      createElement(AgentChatPanel, {
        auth: { email: 'test@example.test', identity: 'identity-1' },
        isVisible: true,
        organizationId: undefined,
      })
    );
    await waitFor(() => {
      expect(getDefaultStore().get(workflowRunRequestAtom)).toBeUndefined();
    });
    expect(fixture.workflowToolCallArgs).toBeUndefined();
  });

  it('activates the new conversation before applying the fresh active tab', async () => {
    fixture.inspectableTabs = [{ id: 2, title: 'Fresh Tab', url: 'https://fresh.test/orders' }];

    renderPanel();

    await waitFor(() => {
      expect(fixture.onCreateConversation).toBeDefined();
    });
    expect(fixture.storeWrites).toBe(0);

    act(() => {
      fixture.onCreateConversation?.();
    });

    const created = fixture.conversationStore?.conversations.at(-1);
    expect(created).toMatchObject({ id: fixture.conversationStore?.activeConversationId });
    expect(created?.selectedTabId).toBeUndefined();
    expect(fixture.storeWrites).toBe(1);

    await waitFor(() => {
      expect(fixture.conversationStore?.conversations.at(-1)?.selectedTabId).toBe(2);
    });
    expect(fixture.storeWrites).toBe(2);
  });

  it('keeps store updates made before creating a conversation', async () => {
    fixture.inspectableTabs = [{ id: 2, title: 'Fresh Tab', url: 'https://fresh.test/orders' }];

    renderPanel();

    await waitFor(() => {
      expect(fixture.onCreateConversation).toBeDefined();
    });

    const storeBeforeUpdate = createConversationStore();
    const userEvent: AgentConversationEvent = {
      id: 'user-1',
      role: 'user',
      text: 'typed before creation',
      type: 'message',
    };
    fixture.conversationStore = updateStoredConversationEvents(
      storeBeforeUpdate,
      storeBeforeUpdate.activeConversationId,
      events => [...events, userEvent]
    );

    act(() => {
      fixture.onCreateConversation?.();
    });

    const firstConversation = fixture.conversationStore?.conversations.find(
      conversation => conversation.id === storeBeforeUpdate.activeConversationId
    );
    expect(firstConversation?.events).toStrictEqual([userEvent]);
    expect(fixture.conversationStore?.conversations.at(-1)?.id).toBe(
      fixture.conversationStore?.activeConversationId
    );

    await waitFor(() => {
      expect(fixture.conversationStore?.conversations.at(-1)?.selectedTabId).toBe(2);
    });
  });
});
