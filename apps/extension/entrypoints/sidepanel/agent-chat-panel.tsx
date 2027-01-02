/* eslint-disable import/max-dependencies, max-lines */
import { browser, storage } from '#imports';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { JSX } from 'react';
import { getDefaultStore, useAtomValue, useSetAtom, useStore } from 'jotai';
import { AlertTriangle } from 'lucide-react';
import {
  compactingConversationIdsAtom,
  contextUsageAtomFamily,
  conversationHistoryActionsAtom,
  conversationStoreAtom,
  draftAtomFamily,
  evictConversationAtoms,
  queuedMessageAtomFamily,
  remoteMcpStoreAtom,
  runningConversationIdsAtom,
  sessionCostAtomFamily,
  streamingAssistantTextAtomFamily,
  streamingMessageIdAtomFamily,
  streamingThinkingMessageIdAtomFamily,
  streamingThinkingTextAtomFamily,
} from './agent-chat-atoms';
import {
  appendQueuedMessage,
  resolveSendAction,
  shouldSendQueuedMessage,
} from './agent-message-queue';
import {
  createConversationErrorEvent,
  createToolResult,
  createUserMessage,
  createWorkflowToolCall,
  groupConversationEvents,
} from '@/src/shared/agent-conversation';
import type {
  AgentConversationEvent,
  AgentMode,
  ConversationErrorEvent,
} from '@/src/shared/agent-conversation';
import { createCompactionErrorEvent } from '@/src/shared/agent-turn-error';
import {
  KEEP_RECENT_EXCHANGES,
  KEEP_RECENT_EXCHANGES_MANUAL,
  compactConversationEvents,
  hasCompactableHistory,
} from '@/src/shared/agent-context-compaction';
import type { TurnUsage } from '@/src/shared/agent-llm-turn-runner-core';
import { TARGET_TAB_UNAVAILABLE_ABORT_REASON } from '@/src/shared/agent-llm-turn-runner-core';
import { defaultMode } from '@/src/shared/agent-chat-placeholder';
import {
  captureEvent,
  CONVERSATION_CREATED_EVENT,
  MESSAGE_SENT_EVENT,
} from '@/src/shared/analytics';
import type { SignedInAccount } from '@/src/shared/account-credential';
import { accountScopeGeneration, subscribeToAccountScopeChange } from '@/src/shared/account-scope';
import { EXTENSION_UTS_SCOPES } from '@/src/shared/uts-scopes';
import {
  closeStoredConversationTab,
  createNextStoredConversation,
  deleteStoredConversation,
  getActiveStoredConversation,
  getOpenStoredConversations,
  isStoredConversationEmpty,
  isStoredConversationHydrated,
  isStoredConversationOpen,
  openStoredConversation,
  setActiveStoredConversation,
  updateStoredConversationEvents,
  updateStoredConversationSettings,
  useStoredAgentConversations,
} from './agent-conversation-storage';
import { useAccountCredential } from './account-credential-context';
import { AgentFooterControls } from './agent-footer-controls';
import { ContextDonut } from './context-donut';
import { ErrorNotice } from './error-notice';
import { runAgentLlmTurn } from './agent-llm-turn-runner';
import { createWorkflowToolDefinitions } from '@/src/shared/agent-llm-harness';
import { formatAgentWorkflowIndex } from '@/src/shared/agent-workflows';
import type { AgentWorkflow } from '@/src/shared/agent-workflows';
import { loadWorkflowSettings } from '@/src/shared/agent-workflows-storage';
import { loadWebMcpSettings } from '@/src/shared/web-mcp-settings';
import { executeWorkflowToolCall } from './agent-workflow-tool-runtime';
import type { WorkflowToolContext } from './agent-workflow-tool-runtime';
import {
  claimTab,
  evalInTab,
  getTabUrl,
  navigateTab,
  waitForNavigation,
} from './agent-workflow-runtime';
import { disposeBrowserCaller, releaseBrowserCaller } from './browser-tool-runtime';
import { BrowserTabTakeOverCard } from './browser-tab-takeover-card';
import type { BrowserCaller } from '@/src/shared/browser-caller';
import { AUTO_COMPACT_RATIO, getContextRatio } from '@/src/shared/context-usage';
import { addSessionCost } from '@/src/shared/session-cost';
import { fetchTabDebuggerSnapshot, getActiveTabId, useTabDebugger } from './use-tab-debugger';
import { retryStartEvents, withRetryOnlyOnLatestError } from './agent-conversation-events';
import { ConversationList } from './conversation-list';
import { ConversationTabs } from './conversation-tabs';
import { MessageComposer } from './message-composer';
import { useGatewayModels } from './use-gateway-models';
import { loadRemoteMcpStore } from '@/src/shared/remote-mcp-storage';
import { buildRemoteMcpToolDefinitions } from '@/src/shared/remote-mcp-tools';
import { refreshRemoteMcpServersOnMount } from './remote-mcp-client';
import { executeRemoteMcpToolCall } from './agent-remote-mcp-tool-runtime';
import { useAgentMemories } from './use-agent-memories';
import { useAgentWorkflows } from './use-agent-workflows';
import type { AgentMemory } from '@/src/shared/agent-memories';
import { formatAgentMemoryIndex } from '@/src/shared/agent-memories';
import { requestApproval } from './pending-approval';
import { workflowRunRequestAtom } from './workflow-settings-state';
import { sanitizeTabContextText, sanitizeTabContextUrl } from '@/src/shared/tab-context-sanitize';
import type { InspectableTab } from '@/src/shared/tab-debugger';
import { maxAgentToolRounds } from '@/src/shared/agent-tool-round-limit';
import { getConversationEmptyHint } from '@/src/shared/agent-conversation-tabs';
import { getDefaultGatewayModelId } from '@/src/shared/default-gateway-model';
import { hydrateStoredDrafts, persistDraft } from './agent-draft-storage';

const fetchFromWindow = (input: string, init?: RequestInit): Promise<Response> =>
  fetch(input, init);

/*
 * One identity per side-panel page. `sessionStorage` survives a panel reload
 * in the same tab, so a reload re-attaches to the tab leases it already held
 * instead of queuing behind a lease it can no longer release.
 */
const readPanelId = (): string => {
  try {
    const stored = globalThis.sessionStorage?.getItem('kiloBrowserPanelId');

    if (stored !== undefined && stored !== null && stored !== '') {
      return stored;
    }

    const created = crypto.randomUUID();

    globalThis.sessionStorage?.setItem('kiloBrowserPanelId', created);
    return created;
  } catch {
    return crypto.randomUUID();
  }
};

const panelId = readPanelId();

interface ConversationRunState {
  readonly abort: AbortController;
  readonly scopeGeneration: number;
  readonly selectedTabId: number;
  readonly selectedTabTitle: string;
  readonly selectedTabUrl: string;
  readonly token: number;
}

export const getSelectedInspectableTabId = ({
  inspectableTabs,
  selectedTabId,
}: {
  readonly inspectableTabs: readonly { readonly id: number }[];
  readonly selectedTabId: number | undefined;
}): number | undefined =>
  selectedTabId !== undefined && inspectableTabs.some(tab => tab.id === selectedTabId)
    ? selectedTabId
    : undefined;

const isSignInPageUrl = (url: string): boolean => {
  try {
    const { pathname } = new URL(url);

    return pathname.includes('sign_in');
  } catch {
    return false;
  }
};

export const getInitialInspectableTabId = ({
  activeTabId,
  inspectableTabs,
}: {
  readonly activeTabId?: number | undefined;
  readonly inspectableTabs: readonly { readonly id: number; readonly url: string }[];
}): number | undefined => {
  const activeTab =
    activeTabId === undefined ? undefined : inspectableTabs.find(tab => tab.id === activeTabId);

  /*
   * Kilo's own sign-in pages are leftovers, not pages to read: prefer the first real page and
   * fall back to them only when nothing else is open.
   */
  if (activeTab !== undefined && !isSignInPageUrl(activeTab.url)) {
    return activeTab.id;
  }

  return (
    inspectableTabs.find(tab => !isSignInPageUrl(tab.url))?.id ??
    activeTab?.id ??
    inspectableTabs[0]?.id
  );
};

export interface WorkflowRunTabTarget {
  readonly selectedTab: InspectableTab;
  readonly selectedTabId: number;
}

export const resolveWorkflowRunTab = ({
  activeTabId,
  inspectableTabs,
  selectedTabId,
}: {
  readonly activeTabId: number | undefined;
  readonly inspectableTabs: readonly InspectableTab[];
  readonly selectedTabId: number | undefined;
}): WorkflowRunTabTarget | undefined => {
  const runSelectedTabId =
    selectedTabId === undefined
      ? getInitialInspectableTabId({ activeTabId, inspectableTabs })
      : getSelectedInspectableTabId({ inspectableTabs, selectedTabId });
  const selectedTab = inspectableTabs.find(tab => tab.id === runSelectedTabId);

  if (runSelectedTabId === undefined || selectedTab === undefined) {
    return undefined;
  }

  return { selectedTab, selectedTabId: runSelectedTabId };
};

/**
 * Resolves the workflow-run tab from a fresh snapshot. Rejects when the
 * snapshot cannot be fetched so callers can tell a transient failure apart
 * from a target tab that is no longer open (which resolves to `undefined`).
 */
export const resolveFreshWorkflowRunTab = async ({
  selectedTabId,
}: {
  readonly selectedTabId: number | undefined;
}): Promise<WorkflowRunTabTarget | undefined> => {
  const snapshot = await fetchTabDebuggerSnapshot();

  return resolveWorkflowRunTab({
    activeTabId: snapshot.activeTabId,
    inspectableTabs: snapshot.tabs,
    selectedTabId,
  });
};

export const formatSystemEnvironment = ({
  mode,
  selectedTab,
  memories,
  workflows,
}: {
  readonly mode?: AgentMode | undefined;
  readonly selectedTab: { readonly title: string; readonly url: string } | undefined;
  readonly memories: readonly AgentMemory[];
  readonly workflows?: readonly AgentWorkflow[];
}): string | undefined => {
  if (selectedTab === undefined) {
    return undefined;
  }

  const lines = [
    `Selected tab title: ${sanitizeTabContextText(selectedTab.title)}`,
    `Selected tab URL: ${sanitizeTabContextUrl(selectedTab.url)}`,
    `Current time: ${new Date().toISOString()}`,
    `Timezone: ${new Intl.DateTimeFormat().resolvedOptions().timeZone}`,
    ...(mode === 'dangerous' ? ['Agent mode: dangerous (arbitrary page control)'] : []),
  ];
  const memoryIndex = formatAgentMemoryIndex(memories);
  const workflowIndex =
    workflows === undefined ? undefined : formatAgentWorkflowIndex(workflows, selectedTab.url);
  const body = [lines.join('\n'), memoryIndex, workflowIndex].filter(Boolean).join('\n');

  return `<system_environment>\n${body}\n</system_environment>`;
};

export const formatSelectedTabSystemEnvironment = ({
  title,
  url,
}: {
  readonly title: string;
  readonly url: string;
}): string =>
  formatSystemEnvironment({ memories: [], selectedTab: { title, url }, workflows: [] }) ?? '';

/**
 * Whether a finished turn still owes its tab lease. It does when the run is
 * still the conversation's current one, or when the conversation has no run at
 * all — it was closed, deleted or stopped, and that path drops the run state
 * before this turn unwinds. A newer run of the same conversation keeps the
 * lease instead: it holds the same caller key and releases it at its own end.
 */
export const runOwesTabLease = ({
  currentRunToken,
  runToken,
}: {
  readonly currentRunToken: number | undefined;
  readonly runToken: number;
}): boolean => currentRunToken === undefined || currentRunToken === runToken;

/**
 * Aborts every run whose target tab left the inspectable list. The abort carries
 * its own reason: nobody pressed Stop, so the turn must not report a Stop.
 */
export const abortRunsWithoutInspectableTab = ({
  inspectableTabIds,
  runs,
}: {
  readonly inspectableTabIds: ReadonlySet<number>;
  readonly runs: Iterable<{
    readonly abort: AbortController;
    readonly selectedTabId: number;
  }>;
}): void => {
  for (const run of runs) {
    if (!inspectableTabIds.has(run.selectedTabId)) {
      run.abort.abort(TARGET_TAB_UNAVAILABLE_ABORT_REASON);
    }
  }
};

interface WorkflowToolRunTab {
  readonly selectedTabId: number;
  readonly selectedTabTitle: string;
  readonly selectedTabUrl: string;
}

const createWorkflowToolContext = ({
  allowWorkflowsInSafeMode,
  browserCaller,
  mode,
  runTab,
  signal,
}: {
  readonly allowWorkflowsInSafeMode: boolean;
  readonly browserCaller: BrowserCaller;
  readonly mode: AgentMode;
  readonly runTab: WorkflowToolRunTab;
  readonly signal: AbortSignal;
}): WorkflowToolContext => ({
  allowWorkflowsInSafeMode,
  claimTab: (tabId, caller) => claimTab(tabId, caller, { from: browserCaller, signal }),
  disposeBrowserCaller,
  evalInTab,
  getTabUrl,
  mode,
  navigateTab,
  requestApproval: (kind, draft) => requestApproval(storage, kind, draft, signal, { mode }),
  selectedTabId: runTab.selectedTabId,
  selectedTabTitle: runTab.selectedTabTitle,
  selectedTabUrl: runTab.selectedTabUrl,
  signal,
  storage,
  waitForNavigation,
});

const hasAtomFamilyParam = (
  family: { readonly getParams: () => Iterable<string> },
  conversationId: string
): boolean => {
  for (const param of family.getParams()) {
    if (param === conversationId) {
      return true;
    }
  }
  return false;
};

const getSendBlockedReason = ({
  isCompacting,
  isConversationHydrated,
  isModelSelected,
  isStoreLoaded,
  isTabSelected,
}: {
  readonly isCompacting: boolean;
  readonly isConversationHydrated: boolean;
  readonly isModelSelected: boolean;
  readonly isStoreLoaded: boolean;
  readonly isTabSelected: boolean;
}): string | undefined => {
  if (!isStoreLoaded) {
    return undefined;
  }

  if (!isConversationHydrated) {
    return 'Loading this conversation.';
  }

  if (!isTabSelected) {
    return 'Pick a tab to send a message.';
  }

  if (!isModelSelected) {
    return 'Choose a model to send a message.';
  }

  return isCompacting ? 'Kilo is compacting this conversation.' : undefined;
};

export const AgentChatPanel = ({
  auth,
  isVisible = true,
  organizationId,
}: {
  auth: SignedInAccount;
  readonly isVisible?: boolean;
  organizationId: string | undefined;
}): JSX.Element | null => {
  const store = useStore();
  const credential = useAccountCredential();
  const runningConversationIds = useAtomValue(runningConversationIdsAtom);
  const setRunningConversationIds = useSetAtom(runningConversationIdsAtom);
  const compactingConversationIds = useAtomValue(compactingConversationIdsAtom);
  const setCompactingConversationIds = useSetAtom(compactingConversationIdsAtom);
  const workflowRunRequest = useAtomValue(workflowRunRequestAtom);
  const [isWorkflowRunStarting, setIsWorkflowRunStarting] = useState(false);
  const isWorkflowRunPending = workflowRunRequest !== undefined || isWorkflowRunStarting;
  const hasActiveRun = runningConversationIds.length > 0;
  const isChatActive =
    isVisible || hasActiveRun || compactingConversationIds.length > 0 || isWorkflowRunPending;
  const [
    conversationStore,
    setConversationStore,
    isConversationStoreLoaded,
    isConversationStoreSettled,
    ,
    flushConversationStore,
  ] = useStoredAgentConversations({ enabled: isChatActive });
  const {
    isLoaded: isMemoriesLoaded,
    loadError: isMemoriesLoadError,
    memories,
  } = useAgentMemories({
    enabled: isVisible || isWorkflowRunPending,
  });
  const {
    isLoaded: isWorkflowsLoaded,
    loadError: isWorkflowsLoadError,
    workflows,
  } = useAgentWorkflows({
    enabled: isVisible || isWorkflowRunPending,
  });
  const isMemoriesSettled = isMemoriesLoaded || isMemoriesLoadError;
  const isWorkflowsSettled = isWorkflowsLoaded || isWorkflowsLoadError;
  const isConversationStoreLoadError = isConversationStoreSettled && !isConversationStoreLoaded;
  const conversationStoreRef = useRef(conversationStore);
  const memoriesRef = useRef(memories);
  const workflowsRef = useRef(workflows);
  const runStatesRef = useRef(new Map<string, ConversationRunState>());
  const runTokenRef = useRef(0);
  const draftsHydratedRef = useRef(false);
  const remoteMcpRefreshedRef = useRef(false);
  const isMountedRef = useRef(true);
  const workflowRunStartTokenRef = useRef(0);
  const workflowRunStartScopeRef = useRef<number | null>(null);
  const [remoteMcpToolWarning, setRemoteMcpToolWarning] = useState<string>();
  const [pendingCreateDefaultConversationId, setPendingCreateDefaultConversationId] = useState<
    string | undefined
  >();
  const { activeTabId, inspectableTabs, isLoadingTabs, tabDebuggerError } = useTabDebugger({
    enabled: isVisible || hasActiveRun,
  });
  const inspectableTabsRef = useRef(inspectableTabs);
  const isCreateDefaultInFlightRef = useRef(false);
  const {
    isLoaded: isModelCatalogLoaded,
    modelLoadError,
    modelOptions,
    refetchModels,
  } = useGatewayModels({
    auth,
    enabled: isChatActive,
    organizationId,
  });
  const isModelCatalogSettled = isModelCatalogLoaded || modelLoadError !== undefined;
  const activeConversation = getActiveStoredConversation(conversationStore);
  const activeConversationHydrated = isStoredConversationHydrated(activeConversation);
  const { events, id: activeConversationId, mode = defaultMode } = activeConversation;
  const selectedTabId = getSelectedInspectableTabId({
    inspectableTabs,
    selectedTabId: activeConversation.selectedTabId,
  });
  const selectedTab = useMemo(
    () => inspectableTabs.find(tab => tab.id === selectedTabId),
    [inspectableTabs, selectedTabId]
  );
  const tabLabels = useMemo(
    () => new Map(inspectableTabs.map(tab => [tab.id, tab.title] as const)),
    [inspectableTabs]
  );
  inspectableTabsRef.current = inspectableTabs;
  const model = activeConversation.model ?? '';
  const selectedModel = useMemo(
    () => modelOptions.find(option => option.id === model),
    [model, modelOptions]
  );
  const openConversations = useMemo(
    () => getOpenStoredConversations(conversationStore),
    [conversationStore]
  );
  const groupedEvents = useMemo(
    () => groupConversationEvents(withRetryOnlyOnLatestError(events)),
    [events]
  );
  const thinkingOptions = useMemo(
    () => (selectedModel === undefined ? [] : selectedModel.variants),
    [selectedModel]
  );
  const thinkingEffort = activeConversation.thinkingEffort ?? thinkingOptions[0] ?? '';
  const isRunning = runningConversationIds.includes(activeConversationId);
  const isCompacting = compactingConversationIds.includes(activeConversationId);
  const activeUsage = useAtomValue(contextUsageAtomFamily(activeConversationId));
  const activePromptTokens = activeUsage?.promptTokens ?? 0;
  const activeSessionCostUsd = useAtomValue(sessionCostAtomFamily(activeConversationId));
  const streamingMessageId = useAtomValue(streamingMessageIdAtomFamily(activeConversationId));
  const streamingThinkingMessageId = useAtomValue(
    streamingThinkingMessageIdAtomFamily(activeConversationId)
  );
  const contextLength = selectedModel?.contextLength;

  const compactConversation = useCallback(
    async (
      conversationId: string,
      keepRecentExchanges: number = KEEP_RECENT_EXCHANGES
    ): Promise<void> => {
      if (
        !isConversationStoreLoaded ||
        store.get(runningConversationIdsAtom).includes(conversationId) ||
        store.get(compactingConversationIdsAtom).includes(conversationId)
      ) {
        return;
      }

      const conversation = conversationStoreRef.current.conversations.find(
        item => item.id === conversationId
      );
      const runModel = conversation?.model ?? '';

      if (
        conversation === undefined ||
        !isModelInCatalog(runModel) ||
        !isStoredConversationHydrated(conversation)
      ) {
        return;
      }

      setCompactingConversationIds(current => [...current, conversationId]);

      try {
        const compacted = await compactConversationEvents({
          apiBaseUrl: credential.apiBaseUrl,
          events: conversation.events,
          fetch: fetchFromWindow,
          keepRecentExchanges,
          model: runModel,
          organizationId,
          token: await credential.tokenFor(EXTENSION_UTS_SCOPES.gatewayInference),
        });

        if (compacted !== undefined) {
          // Wholesale replace is safe only because the conversation can't receive new events while compacting (guarded above + send disabled). Reconcile against currentEvents if that ever changes.
          setConversationStore(currentStore =>
            updateStoredConversationEvents(currentStore, conversationId, () => compacted)
          );
          store.set(contextUsageAtomFamily(conversationId), undefined);
        }
      } catch (error) {
        setConversationStore(currentStore =>
          updateStoredConversationEvents(currentStore, conversationId, currentEvents => [
            ...currentEvents,
            createCompactionErrorEvent(error),
          ])
        );
      } finally {
        setCompactingConversationIds(current => current.filter(id => id !== conversationId));
      }
    },
    // Compaction is a single short gateway call; no abort wiring until it proves slow.
    // eslint-disable-next-line react-hooks/exhaustive-deps — isModelInCatalog is a component-scope helper reading modelOptions from the render closure; modelOptions is listed so the callback re-captures it when the catalog changes.
    [
      credential,
      isConversationStoreLoaded,
      modelOptions,
      organizationId,
      setConversationStore,
      setCompactingConversationIds,
      store,
    ]
  );

  const compactActiveConversation = useCallback(
    (): Promise<void> => compactConversation(activeConversationId, KEEP_RECENT_EXCHANGES_MANUAL),
    [activeConversationId, compactConversation]
  );

  /*
   * Gate on summarizable history (not measured usage) so the button is never enabled-but-inert and
   * still works after a reload, when in-memory usage has reset to zero.
   */
  const canCompactActive = useMemo(
    () => hasCompactableHistory(events, KEEP_RECENT_EXCHANGES_MANUAL),
    [events]
  );

  const contextDonut = useMemo(
    () => (
      <ContextDonut
        canCompact={!isRunning && !isCompacting && canCompactActive}
        contextLength={contextLength}
        onCompact={() => {
          void compactActiveConversation();
        }}
        placement="above"
        promptTokens={activePromptTokens}
        sessionCostUsd={activeSessionCostUsd}
      />
    ),
    [
      activePromptTokens,
      activeSessionCostUsd,
      canCompactActive,
      compactActiveConversation,
      contextLength,
      isCompacting,
      isRunning,
    ]
  );

  const isModelSelectDisabled = modelOptions.length === 0;

  // The conversation's stored model is the only model a run may use, so every gateway path
  // Waits until the loaded catalog actually contains it. Never fall back to modelOptions[0].
  const isModelInCatalog = (modelId: string): boolean =>
    modelOptions.some(option => option.id === modelId);

  const canSend =
    isConversationStoreLoaded &&
    activeConversationHydrated &&
    selectedModel !== undefined &&
    selectedTabId !== undefined &&
    !isCompacting;
  const sendBlockedReason = getSendBlockedReason({
    isCompacting,
    isConversationHydrated: activeConversationHydrated,
    isModelSelected: selectedModel !== undefined,
    isStoreLoaded: isConversationStoreLoaded,
    isTabSelected: selectedTabId !== undefined,
  });

  conversationStoreRef.current = conversationStore;
  memoriesRef.current = memories;
  workflowsRef.current = workflows;

  useEffect(() => {
    isMountedRef.current = true;
    const unsubscribeScope = subscribeToAccountScopeChange(() => {
      cleanupStaleScopeRuns();
    });
    const runStates = runStatesRef.current;
    const commitStreamingFor = (conversationIds: Iterable<string>): boolean => {
      let committed = false;
      for (const conversationId of conversationIds) {
        committed = commitStreamingText(conversationId) || committed;
      }
      return committed;
    };
    const pendingConversationIds = (): Set<string> =>
      new Set([
        ...streamingAssistantTextAtomFamily.getParams(),
        ...streamingThinkingTextAtomFamily.getParams(),
        ...runStates.keys(),
      ]);
    return () => {
      unsubscribeScope();
      isMountedRef.current = false;
      workflowRunStartScopeRef.current = null;
      workflowRunStartTokenRef.current += 1;
      getDefaultStore().set(workflowRunRequestAtom, undefined);
      const runConversationIds = new Set(runStates.keys());
      for (const runState of runStates.values()) {
        runState.abort.abort();
      }
      // Drop run state before committing so aborted runners see isCurrentRun() === false.
      runStates.clear();
      for (const conversationId of runConversationIds) {
        if (hasAtomFamilyParam(streamingMessageIdAtomFamily, conversationId)) {
          store.set(streamingMessageIdAtomFamily(conversationId), undefined);
        }
        // Unmount aborts every active run. Its finished callback sees isCurrentRun() === false
        // And skips dropQueuedMessageIfAborted, so unmount must be a drop path itself.
        if (hasAtomFamilyParam(queuedMessageAtomFamily, conversationId)) {
          store.set(queuedMessageAtomFamily(conversationId), undefined);
        }
      }
      const committed = commitStreamingFor(
        new Set([...pendingConversationIds(), ...runConversationIds])
      );
      if (committed) {
        // The storage hook's cleanup clears the shared atom before this cleanup runs.
        store.set(conversationStoreAtom, undefined);
      }
      if (runConversationIds.size > 0) {
        setRunningConversationIds(currentIds =>
          currentIds.filter(currentId => !runConversationIds.has(currentId))
        );
      }
      flushConversationStore();
    };
    // CommitStreamingText reads the stable store and conversation setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flushConversationStore]);

  useEffect(() => {
    if (!isChatActive) {
      return;
    }
    const persistPendingStreamingText = (): void => {
      const pendingIds = new Set([
        ...streamingAssistantTextAtomFamily.getParams(),
        ...streamingThinkingTextAtomFamily.getParams(),
        ...runStatesRef.current.keys(),
      ]);
      for (const conversationId of pendingIds) {
        commitStreamingText(conversationId);
      }
      flushConversationStore();
    };
    globalThis.addEventListener('pagehide', persistPendingStreamingText);
    return () => {
      globalThis.removeEventListener('pagehide', persistPendingStreamingText);
    };
    // CommitStreamingText reads the stable store and conversation setters; re-subscribing per render would churn the listener.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flushConversationStore, isChatActive]);

  useEffect(() => {
    if (!isVisible || draftsHydratedRef.current) {
      return;
    }
    let cancelled = false;

    void (async (): Promise<void> => {
      const drafts = await hydrateStoredDrafts();

      if (cancelled) {
        return;
      }
      draftsHydratedRef.current = true;

      for (const [conversationId, text] of Object.entries(drafts)) {
        if (store.get(draftAtomFamily(conversationId)) === '') {
          store.set(draftAtomFamily(conversationId), text);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [isVisible, store]);

  useEffect(() => {
    if (!isVisible || remoteMcpRefreshedRef.current) {
      return;
    }
    let cancelled = false;
    const abort = new AbortController();

    void (async (): Promise<void> => {
      const loaded = await loadRemoteMcpStore(storage);
      if (cancelled) {
        return;
      }
      // Cached connected tools stay usable while the background refresh runs.
      store.set(remoteMcpStoreAtom, loaded);

      // Refresh stale enabled servers with the PLAIN global fetch (never the gateway-authed fetch — that would leak the Kilo token to a third party).
      const nextServers = await refreshRemoteMcpServersOnMount({
        fetch: globalThis.fetch,
        onProgress: update => {
          if (cancelled) {
            return;
          }
          store.set(remoteMcpStoreAtom, update(store.get(remoteMcpStoreAtom)));
        },
        servers: loaded.servers,
        signal: abort.signal,
        storageArea: storage,
      });
      if (cancelled) {
        return;
      }
      remoteMcpRefreshedRef.current = true;
      if (nextServers === undefined) {
        return;
      }
      store.set(remoteMcpStoreAtom, { servers: nextServers });
    })();

    return () => {
      cancelled = true;
      abort.abort();
    };
  }, [isVisible, store]);

  useEffect(() => {
    if (isLoadingTabs) {
      return;
    }

    abortRunsWithoutInspectableTab({
      inspectableTabIds: new Set(inspectableTabs.map(tab => tab.id)),
      runs: runStatesRef.current.values(),
    });
  }, [inspectableTabs, isLoadingTabs]);

  useEffect(() => {
    if (!isConversationStoreLoaded || inspectableTabs.length === 0) {
      return;
    }

    /*
     * A conversation keeps whatever target the user picked. Only a conversation that
     * never had one adopts the active tab, and a target that stops being inspectable
     * (closed, or navigated to a chrome:// page) leaves the selection empty.
     */
    if (activeConversation.selectedTabId !== undefined) {
      return;
    }

    if (pendingCreateDefaultConversationId === activeConversationId) {
      return;
    }

    const initialTabId = getInitialInspectableTabId({ activeTabId, inspectableTabs });

    if (initialTabId === undefined) {
      return;
    }

    setConversationStore(currentStore => {
      const currentConversation = currentStore.conversations.find(
        item => item.id === activeConversationId
      );

      if (currentConversation === undefined || currentConversation.selectedTabId !== undefined) {
        return currentStore;
      }

      return updateStoredConversationSettings(currentStore, activeConversationId, {
        selectedTabId: initialTabId,
      });
    });
  }, [
    activeConversation.selectedTabId,
    activeConversationId,
    activeTabId,
    inspectableTabs,
    isConversationStoreLoaded,
    pendingCreateDefaultConversationId,
    setConversationStore,
  ]);

  useEffect(() => {
    // A running turn snapshotted its model at startTurn; repairing the stored model now
    // Would make the locked control disagree with the in-flight request. Repair after.
    if (modelOptions.length === 0 || isRunning) {
      return;
    }

    if (!modelOptions.some(option => option.id === model)) {
      setConversationStore(currentStore =>
        updateStoredConversationSettings(currentStore, activeConversationId, {
          model: getDefaultGatewayModelId(modelOptions) ?? '',
        })
      );
    }
  }, [activeConversationId, isRunning, model, modelOptions, setConversationStore]);

  useEffect(() => {
    if (thinkingOptions.length === 0 || isRunning) {
      return;
    }

    if (!thinkingOptions.includes(thinkingEffort)) {
      setConversationStore(currentStore =>
        updateStoredConversationSettings(currentStore, activeConversationId, {
          thinkingEffort: thinkingOptions[0] ?? '',
        })
      );
    }
  }, [activeConversationId, isRunning, setConversationStore, thinkingEffort, thinkingOptions]);

  const commitStreamingText = (conversationId: string): boolean => {
    const hasAssistant = hasAtomFamilyParam(streamingAssistantTextAtomFamily, conversationId);
    const hasThinking = hasAtomFamilyParam(streamingThinkingTextAtomFamily, conversationId);

    if (!hasAssistant && !hasThinking) {
      return false;
    }

    const assistant = hasAssistant
      ? store.get(streamingAssistantTextAtomFamily(conversationId))
      : undefined;
    const thinking = hasThinking
      ? store.get(streamingThinkingTextAtomFamily(conversationId))
      : undefined;

    if (assistant === undefined && thinking === undefined) {
      return false;
    }

    if (assistant !== undefined) {
      store.set(streamingAssistantTextAtomFamily(conversationId), undefined);
    }
    if (thinking !== undefined) {
      store.set(streamingThinkingTextAtomFamily(conversationId), undefined);
      store.set(streamingThinkingMessageIdAtomFamily(conversationId), undefined);
    }

    let storeChanged = false;
    setConversationStore(currentStore => {
      let changed = false;
      const nextStore = updateStoredConversationEvents(
        currentStore,
        conversationId,
        currentEvents => {
          const nextEvents = currentEvents.map(event => {
            if (
              assistant !== undefined &&
              event.id === assistant.eventId &&
              event.type === 'message' &&
              event.role === 'assistant'
            ) {
              changed = true;
              return { ...event, text: assistant.text };
            }
            if (
              thinking !== undefined &&
              event.id === thinking.eventId &&
              event.type === 'thinking'
            ) {
              changed = true;
              return { ...event, text: thinking.text };
            }
            return event;
          });
          return changed ? nextEvents : currentEvents;
        }
      );
      storeChanged = changed;
      if (changed) {
        conversationStoreRef.current = nextStore;
        return nextStore;
      }
      return currentStore;
    });
    return storeChanged;
  };

  const appendEvents = (conversationId: string, nextEvents: AgentConversationEvent[]): void => {
    // Checkpoint pending streamed text before appending so the stored transcript is complete
    // For replay, compaction, and persistence.
    commitStreamingText(conversationId);
    setConversationStore(currentStore =>
      updateStoredConversationEvents(currentStore, conversationId, currentEvents => [
        ...currentEvents,
        ...nextEvents,
      ])
    );
  };

  const updateAssistantMessage = (conversationId: string, eventId: string, text: string): void => {
    store.set(streamingAssistantTextAtomFamily(conversationId), { eventId, text });
  };

  const updateThinkingBlock = (conversationId: string, eventId: string, text: string): void => {
    store.set(streamingThinkingMessageIdAtomFamily(conversationId), eventId);
    store.set(streamingThinkingTextAtomFamily(conversationId), { eventId, text });
  };

  const updateActiveConversationSettings = (
    settings: Parameters<typeof updateStoredConversationSettings>[2]
  ): void => {
    if (!isConversationStoreLoaded) {
      return;
    }

    conversationStoreRef.current = updateStoredConversationSettings(
      conversationStoreRef.current,
      conversationStoreRef.current.activeConversationId,
      settings
    );
    setConversationStore(currentStore =>
      updateStoredConversationSettings(currentStore, currentStore.activeConversationId, settings)
    );
  };

  interface RunState {
    readonly abort: AbortController;
    readonly runToken: number;
    readonly isCurrentRun: () => boolean;
    readonly appendRunEvents: (events: AgentConversationEvent[]) => void;
    readonly updateRunAssistantMessage: (eventId: string, text: string) => void;
    readonly updateRunThinkingBlock: (eventId: string, text: string) => void;
    readonly updateRunUsage: (usage: TurnUsage) => void;
    readonly currentRunHasUsage: () => boolean;
  }

  const createRunState = (conversationId: string, runTab: WorkflowRunTabTarget): RunState => {
    const abort = new AbortController();
    const runToken = (runTokenRef.current += 1);
    const scopeGeneration = accountScopeGeneration();
    const isCurrentRun = (): boolean =>
      isMountedRef.current &&
      accountScopeGeneration() === scopeGeneration &&
      runStatesRef.current.get(conversationId)?.token === runToken;
    const appendRunEvents = (nextEvents: AgentConversationEvent[]): void => {
      if (isCurrentRun()) {
        appendEvents(conversationId, nextEvents);
      }
    };
    const updateRunAssistantMessage = (eventId: string, messageText: string): void => {
      if (isCurrentRun()) {
        updateAssistantMessage(conversationId, eventId, messageText);
      }
    };
    const updateRunThinkingBlock = (eventId: string, thinkingText: string): void => {
      if (isCurrentRun()) {
        updateThinkingBlock(conversationId, eventId, thinkingText);
      }
    };
    let hasUsage = false;
    const updateRunUsage = (usage: TurnUsage): void => {
      if (isCurrentRun()) {
        hasUsage = true;
        store.set(contextUsageAtomFamily(conversationId), { promptTokens: usage.promptTokens });
        const previousCost = store.get(sessionCostAtomFamily(conversationId));
        store.set(
          sessionCostAtomFamily(conversationId),
          addSessionCost(previousCost, usage.costUsd)
        );
      }
    };
    const currentRunHasUsage = (): boolean => hasUsage;

    runStatesRef.current.set(conversationId, {
      abort,
      scopeGeneration,
      selectedTabId: runTab.selectedTabId,
      selectedTabTitle: runTab.selectedTab.title,
      selectedTabUrl: runTab.selectedTab.url,
      token: runToken,
    });
    setRunningConversationIds(currentIds =>
      currentIds.includes(conversationId) ? currentIds : [...currentIds, conversationId]
    );

    return {
      abort,
      appendRunEvents,
      currentRunHasUsage,
      isCurrentRun,
      runToken,
      updateRunAssistantMessage,
      updateRunThinkingBlock,
      updateRunUsage,
    };
  };

  const clearRunState = (conversationId: string): void => {
    commitStreamingText(conversationId);
    if (hasAtomFamilyParam(streamingMessageIdAtomFamily, conversationId)) {
      store.set(streamingMessageIdAtomFamily(conversationId), undefined);
    }
    runStatesRef.current.delete(conversationId);
    setRunningConversationIds(currentIds =>
      currentIds.filter(currentId => currentId !== conversationId)
    );
  };

  const cleanupStaleScopeRuns = (): void => {
    const currentGeneration = accountScopeGeneration();
    // A queued workflow request belongs to the account that queued it.
    getDefaultStore().set(workflowRunRequestAtom, undefined);
    if (
      workflowRunStartScopeRef.current !== null &&
      workflowRunStartScopeRef.current !== currentGeneration
    ) {
      workflowRunStartScopeRef.current = null;
      workflowRunStartTokenRef.current += 1;
      setIsWorkflowRunStarting(false);
    }
    const staleConversationIds: string[] = [];
    for (const [conversationId, runState] of runStatesRef.current) {
      if (runState.scopeGeneration !== currentGeneration) {
        staleConversationIds.push(conversationId);
      }
    }
    if (staleConversationIds.length === 0) {
      return;
    }
    for (const conversationId of staleConversationIds) {
      runStatesRef.current.get(conversationId)?.abort.abort();
    }
    for (const conversationId of staleConversationIds) {
      clearRunState(conversationId);
      store.set(queuedMessageAtomFamily(conversationId), undefined);
    }
    flushConversationStore();
  };

  const dropQueuedMessageIfAborted = (conversationId: string, aborted: boolean): void => {
    if (
      !shouldSendQueuedMessage({
        aborted,
        queued: store.get(queuedMessageAtomFamily(conversationId)),
      })
    ) {
      store.set(queuedMessageAtomFamily(conversationId), undefined);
    }
  };

  const startTurn = async (
    conversationId: string,
    conversationEventsForGateway: AgentConversationEvent[],
    runState: RunState
  ): Promise<void> => {
    const cleanupRun = (): void => {
      if (!runState.isCurrentRun()) {
        return;
      }

      clearRunState(conversationId);
    };

    const conversation = conversationStoreRef.current.conversations.find(
      candidate => candidate.id === conversationId
    );
    if (conversation === undefined) {
      cleanupRun();
      return;
    }

    const runMode = conversation.mode ?? defaultMode;
    const runModel = conversation.model ?? '';
    const runSelectedModel = modelOptions.find(option => option.id === runModel);
    const runThinkingOptions = runSelectedModel?.variants ?? [];
    const runThinkingEffort = conversation.thinkingEffort ?? runThinkingOptions[0] ?? '';
    const runStateEntry = runStatesRef.current.get(conversationId);
    if (runStateEntry === undefined) {
      cleanupRun();
      return;
    }
    const runSelectedTabId = runStateEntry.selectedTabId;
    const browserCaller: BrowserCaller = {
      conversationId,
      kind: 'panel',
      panelId,
    };

    try {
      const remoteMcpServers = store.get(remoteMcpStoreAtom).servers;
      const {
        routes: remoteMcpRoutes,
        tools: remoteMcpTools,
        warning: remoteMcpWarning,
      } = buildRemoteMcpToolDefinitions({ mode: runMode, servers: remoteMcpServers });
      setRemoteMcpToolWarning(remoteMcpWarning);

      let allowWorkflowsInSafeMode = false;
      let allowWebMcpInSafeMode = false;
      if (runMode === 'safe') {
        const [settings, webMcpSettings] = await Promise.all([
          loadWorkflowSettings(storage),
          loadWebMcpSettings(storage).catch(() => ({ allowWebMcpInSafeMode: false })),
        ]);
        ({ allowWorkflowsInSafeMode } = settings);
        ({ allowWebMcpInSafeMode } = webMcpSettings);
      }
      if (!runState.isCurrentRun() || runState.abort.signal.aborted) {
        return;
      }

      const workflowTools = createWorkflowToolDefinitions({
        allowWorkflows: allowWorkflowsInSafeMode,
        mode: runMode,
      });
      captureEvent(MESSAGE_SENT_EVENT, { mode: runMode });
      await runAgentLlmTurn({
        allowWebMcpInSafeMode,
        apiBaseUrl: credential.apiBaseUrl,
        appendEvents: runState.appendRunEvents,
        browserCaller,
        conversationEvents: conversationEventsForGateway,
        executeRemoteMcpToolCall: event =>
          executeRemoteMcpToolCall({
            event,
            fetch: globalThis.fetch,
            routes: remoteMcpRoutes,
            servers: remoteMcpServers,
            signal: runState.abort.signal,
            storageArea: storage,
          }),
        fetch: fetchFromWindow,
        getGatewayToken: () => credential.tokenFor(EXTENSION_UTS_SCOPES.gatewayInference),
        getWebSearchToken: () => credential.tokenFor(EXTENSION_UTS_SCOPES.exaSearch),
        maxToolRounds: maxAgentToolRounds,
        mode: runMode,
        model: runModel,
        onAssistantStreaming: eventId => {
          if (runState.isCurrentRun()) {
            if (eventId === undefined) {
              commitStreamingText(conversationId);
            }
            store.set(streamingMessageIdAtomFamily(conversationId), eventId);
          }
        },
        onUsage: runState.updateRunUsage,
        organizationId,
        remoteMcpRoutes,
        remoteMcpTools,
        selectedTabId: runSelectedTabId,
        signal: runState.abort.signal,
        supportsImages: runSelectedModel?.supportsImages === true,
        thinkingEffort: runThinkingEffort,
        updateAssistantMessage: runState.updateRunAssistantMessage,
        updateThinkingBlock: runState.updateRunThinkingBlock,
        workflowToolContext: createWorkflowToolContext({
          allowWorkflowsInSafeMode,
          browserCaller,
          mode: runMode,
          runTab: {
            selectedTabId: runSelectedTabId,
            selectedTabTitle: runStateEntry.selectedTabTitle,
            selectedTabUrl: runStateEntry.selectedTabUrl,
          },
          signal: runState.abort.signal,
        }),
        workflowTools,
      });
    } finally {
      // Commit any pending streamed text into the store and persist the run's final transcript once.
      // A deleted, stopped, or replaced run already committed on clearRunState and must not touch
      // The newer run's live streaming atoms.
      if (runState.isCurrentRun()) {
        commitStreamingText(conversationId);
      }
      flushConversationStore();
      /*
       * A closed, deleted or stopped run drops its state before this finally
       * runs (abortConversationRun), so isCurrentRun is false and the lease would
       * never be released: another conversation then queues on the tab with no
       * timeout. Only a newer run of the same conversation keeps the lease.
       */
      if (
        runOwesTabLease({
          currentRunToken: runStatesRef.current.get(conversationId)?.token,
          runToken: runState.runToken,
        })
      ) {
        // The turn's tab lease ends with it, so the next conversation or a queued CLI agent can take the tab.
        await releaseBrowserCaller(browserCaller);
      }

      if (runState.isCurrentRun()) {
        const latest = store.get(contextUsageAtomFamily(conversationId))?.promptTokens ?? 0;
        const runContextLength = modelOptions.find(option => option.id === runModel)?.contextLength;
        const ratio = getContextRatio(latest, runContextLength);

        // Clean up the run state first so compactConversation's running-conversation check passes.
        cleanupRun();

        // A stopped or aborted run drops its pending message. A clean end leaves it for the
        // Drain effect, which runs after this run's last events are committed to the store.
        dropQueuedMessageIfAborted(conversationId, runState.abort.signal.aborted);

        if (runState.currentRunHasUsage() && ratio !== undefined && ratio >= AUTO_COMPACT_RATIO) {
          void compactConversation(conversationId);
        }
      }
    }
  };

  const submitMessage = (conversationId: string, text: string): void => {
    const conversation = conversationStoreRef.current.conversations.find(
      candidate => candidate.id === conversationId
    );

    if (conversation === undefined || !isStoredConversationHydrated(conversation)) {
      return;
    }

    const runSelectedTabId = getSelectedInspectableTabId({
      inspectableTabs,
      selectedTabId: conversation.selectedTabId,
    });
    const runSelectedTab = inspectableTabs.find(tab => tab.id === runSelectedTabId);

    if (runSelectedTabId === undefined || runSelectedTab === undefined) {
      return;
    }

    const conversationEvents = conversation.events;
    const userEvent = createUserMessage(
      text,
      formatSystemEnvironment({
        memories: memoriesRef.current,
        mode: conversation.mode ?? defaultMode,
        selectedTab: { title: runSelectedTab.title, url: runSelectedTab.url },
        workflows: workflowsRef.current,
      })
    );
    const conversationWithUserMessage = [...conversationEvents, userEvent];

    appendEvents(conversationId, [userEvent]);

    const runState = createRunState(conversationId, {
      selectedTab: runSelectedTab,
      selectedTabId: runSelectedTabId,
    });

    void startTurn(conversationId, conversationWithUserMessage, runState);
  };

  const submitDraft = (): void => {
    const text = store.get(draftAtomFamily(activeConversationId)).trim();
    const conversation = getActiveStoredConversation(conversationStoreRef.current);
    const action = resolveSendAction({
      hasModel: isModelInCatalog(conversation.model ?? ''),
      hasTargetTab:
        getSelectedInspectableTabId({
          inspectableTabs,
          selectedTabId: conversation.selectedTabId,
        }) !== undefined,
      isCompacting: store.get(compactingConversationIdsAtom).includes(conversation.id),
      isConversationHydrated: isStoredConversationHydrated(conversation),
      isRunning: store.get(runningConversationIdsAtom).includes(conversation.id),
      isStoreLoaded: isConversationStoreLoaded,
      text,
    });

    if (action === 'ignore') {
      return;
    }

    store.set(draftAtomFamily(activeConversationId), '');
    persistDraft(activeConversationId, '');

    // A send during a run queues one pending message for the next turn.
    if (action === 'queue') {
      store.set(queuedMessageAtomFamily(conversation.id), current =>
        appendQueuedMessage(current, text)
      );
      return;
    }

    submitMessage(conversation.id, text);
  };

  const stopRun = (): void => {
    runStatesRef.current.get(activeConversationId)?.abort.abort();
  };

  const retryTurn = (conversationId: string, errorEventId: string): void => {
    const conversation = conversationStoreRef.current.conversations.find(
      candidate => candidate.id === conversationId
    );
    const runSelectedTabId = getSelectedInspectableTabId({
      inspectableTabs,
      selectedTabId: conversation?.selectedTabId,
    });
    const runSelectedTab = inspectableTabs.find(tab => tab.id === runSelectedTabId);

    /*
     * A retry is a gateway path like a first send, so it uses the same catalog
     * admission: the conversation's stored model must be in the loaded catalog
     * for the current identity before a turn starts.
     */
    if (
      conversation === undefined ||
      !isStoredConversationHydrated(conversation) ||
      runSelectedTabId === undefined ||
      runSelectedTab === undefined ||
      !isModelInCatalog(conversation.model ?? '') ||
      store.get(runningConversationIdsAtom).includes(conversationId) ||
      store.get(compactingConversationIdsAtom).includes(conversationId)
    ) {
      return;
    }

    const retryEvents = retryStartEvents(conversation.events, errorEventId);

    if (retryEvents === undefined) {
      return;
    }

    setConversationStore(currentStore =>
      updateStoredConversationEvents(currentStore, conversationId, () => retryEvents)
    );
    void startTurn(
      conversationId,
      retryEvents,
      createRunState(conversationId, {
        selectedTab: runSelectedTab,
        selectedTabId: runSelectedTabId,
      })
    );
  };

  const retryError = (event: ConversationErrorEvent): void => {
    if (event.retry === 'compaction') {
      void compactActiveConversation();
      return;
    }

    retryTurn(activeConversationId, event.id);
  };

  useEffect(() => {
    if (workflowRunRequest === undefined) {
      return;
    }
    if (!isConversationStoreLoaded) {
      if (isConversationStoreSettled) {
        // The conversation store failed to load, so the run cannot start.
        // Stop holding hidden watchers and queries open for a request that cannot run.
        getDefaultStore().set(workflowRunRequestAtom, undefined);
      }
      return;
    }
    const targetConversationId = workflowRunRequest.conversationId ?? activeConversationId;
    const targetConversationForRun = conversationStoreRef.current.conversations.find(
      candidate => candidate.id === targetConversationId
    );
    if (targetConversationForRun === undefined) {
      // The requested conversation is gone; never let its run spill into the fallback.
      getDefaultStore().set(workflowRunRequestAtom, undefined);
      return;
    }
    if (targetConversationForRun.id !== activeConversationId) {
      // Stay armed until the bound conversation is active again.
      return;
    }
    if (!isStoredConversationHydrated(targetConversationForRun)) {
      return;
    }
    if (!isMemoriesSettled || !isWorkflowsSettled || !isModelCatalogSettled) {
      // Keep the request armed while the hidden panel loads the data the run needs.
      return;
    }
    const request = workflowRunRequest;
    if (modelLoadError !== undefined) {
      // No usable model catalog: surface the failure on the conversation instead.
      // Do not consume the request and drop the run during the preflight.
      getDefaultStore().set(workflowRunRequestAtom, undefined);
      appendEvents(targetConversationForRun.id, [
        createConversationErrorEvent({
          detail: modelLoadError,
          title: "Couldn't start the workflow.",
        }),
      ]);
      return;
    }
    // Hold the active flag until createRunState marks the conversation running.
    const scopeGeneration = accountScopeGeneration();
    const startToken = (workflowRunStartTokenRef.current += 1);
    workflowRunStartScopeRef.current = scopeGeneration;
    setIsWorkflowRunStarting(true);
    // Clear the request first so a re-render cannot double-fire.
    getDefaultStore().set(workflowRunRequestAtom, undefined);
    const isCurrentWorkflowScope = (): boolean =>
      isMountedRef.current && accountScopeGeneration() === scopeGeneration;

    void (async (): Promise<void> => {
      try {
        const initialConversation = conversationStoreRef.current.conversations.find(
          candidate => candidate.id === activeConversationId
        );
        if (
          initialConversation === undefined ||
          !isStoredConversationHydrated(initialConversation)
        ) {
          return;
        }
        const conversationId = initialConversation.id;

        /*
         * The hidden panel detaches tab tracking in Agents mode, so its cached
         * tab list can be empty or stale. Resolve the target from a fresh
         * snapshot; snapshot failures are surfaced below instead of dropping
         * the run silently.
         */
        // eslint-disable-next-line init-declarations -- assigned in try block before any use; catch path returns.
        let runTab: WorkflowRunTabTarget | undefined;
        try {
          runTab = await resolveFreshWorkflowRunTab({
            selectedTabId: initialConversation.selectedTabId,
          });
        } catch {
          if (!isCurrentWorkflowScope()) {
            return;
          }
          if (
            conversationStoreRef.current.conversations.some(
              candidate => candidate.id === conversationId
            )
          ) {
            appendEvents(conversationId, [
              createConversationErrorEvent({
                detail:
                  'Kilo could not read the current browser tabs. Open Workflows and run it again.',
                title: "Couldn't start the workflow.",
              }),
            ]);
          }
          return;
        }

        if (!isCurrentWorkflowScope()) {
          return;
        }

        if (runTab === undefined) {
          return;
        }

        const conversation = conversationStoreRef.current.conversations.find(
          candidate => candidate.id === conversationId
        );
        if (conversation === undefined || !isStoredConversationHydrated(conversation)) {
          return;
        }
        const runModel = conversation.model ?? '';
        const { selectedTab: runSelectedTab, selectedTabId: runSelectedTabId } = runTab;

        // Preflight gates match run button disabled states — fail silently.
        const isCompactingNow = store.get(compactingConversationIdsAtom).includes(conversationId);
        const isRunningNow = store.get(runningConversationIdsAtom).includes(conversationId);

        if (
          !isConversationStoreLoaded ||
          !isModelInCatalog(runModel) ||
          isCompactingNow ||
          isRunningNow
        ) {
          return;
        }

        const runState = createRunState(conversationId, runTab);
        const ownsRunState = (): boolean =>
          runStatesRef.current.get(conversationId)?.token === runState.runToken;

        // Clean up the run state whenever the runner exits before calling startTurn.
        const cleanupUnstartedRun = (): void => {
          if (!ownsRunState()) {
            return;
          }

          clearRunState(conversationId);
          flushConversationStore();

          // Same rule as startTurn's finally: an aborted run drops its pending message.
          dropQueuedMessageIfAborted(conversationId, runState.abort.signal.aborted);
        };

        // Build user message with system environment including workflows index.
        const workflow = workflows.find(wf => wf.id === request.workflowId);
        const workflowName = workflow?.name ?? 'workflow';
        const userEvent = createUserMessage(
          `Run the workflow "${workflowName}".`,
          formatSystemEnvironment({
            memories: memoriesRef.current,
            mode: conversation.mode ?? defaultMode,
            selectedTab: { title: runSelectedTab.title, url: runSelectedTab.url },
            workflows: workflows,
          })
        );
        appendEvents(conversationId, [userEvent]);

        if (runState.abort.signal.aborted) {
          cleanupUnstartedRun();
          return;
        }

        // Execute the workflow as a tool call and append the result.
        const toolCall = createWorkflowToolCall({
          arguments: {
            workflowId: request.workflowId,
            ...(request.input === undefined ? {} : { input: request.input }),
          },
          name: 'run_workflow',
          tabId: runSelectedTabId,
        });

        // eslint-disable-next-line init-declarations -- assigned in try block before any use; catch path returns.
        let result: Awaited<ReturnType<typeof executeWorkflowToolCall>>;
        const runMode = conversation.mode ?? defaultMode;
        try {
          const workflowSettings =
            runMode === 'dangerous' ? undefined : await loadWorkflowSettings(storage);
          if (!runState.isCurrentRun()) {
            runState.abort.abort();
            cleanupUnstartedRun();
            return;
          }
          const runPanelCaller: BrowserCaller = { conversationId, kind: 'panel', panelId };
          result = await executeWorkflowToolCall(
            toolCall,
            createWorkflowToolContext({
              allowWorkflowsInSafeMode: workflowSettings?.allowWorkflowsInSafeMode ?? false,
              browserCaller: runPanelCaller,
              mode: runMode,
              runTab: {
                selectedTabId: runSelectedTabId,
                selectedTabTitle: runSelectedTab.title,
                selectedTabUrl: runSelectedTab.url,
              },
              signal: runState.abort.signal,
            })
          );
        } catch (error) {
          if (!runState.isCurrentRun()) {
            runState.abort.abort();
            cleanupUnstartedRun();
            return;
          }
          const errorMessage = error instanceof Error ? error.message : String(error);
          appendEvents(conversationId, [
            toolCall,
            createToolResult({
              error: errorMessage,
              ok: false,
              toolCallId: toolCall.id,
            }),
          ]);
          cleanupUnstartedRun();
          return;
        }

        if (!runState.isCurrentRun()) {
          runState.abort.abort();
          cleanupUnstartedRun();
          return;
        }

        const resultEvent = createToolResult({
          ok: result.ok,
          toolCallId: toolCall.id,
          ...(result.ok ? { value: result.value } : { error: result.error }),
        });
        appendEvents(conversationId, [toolCall, resultEvent]);

        if (!runState.isCurrentRun()) {
          runState.abort.abort();
          cleanupUnstartedRun();
          return;
        }

        if (runState.abort.signal.aborted) {
          cleanupUnstartedRun();
          return;
        }

        const conversationEventsWithToolExchange = [
          ...conversation.events,
          userEvent,
          toolCall,
          resultEvent,
        ];
        void startTurn(conversationId, conversationEventsWithToolExchange, runState);
      } finally {
        if (workflowRunStartTokenRef.current === startToken) {
          workflowRunStartScopeRef.current = null;
          if (isMountedRef.current) {
            setIsWorkflowRunStarting(false);
          }
        }
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps — createRunState/startTurn/appendEvents are intentionally defined at component scope and use Refs for latest values; adding them as deps would cause an infinite render loop.
  }, [
    workflowRunRequest,
    activeConversationId,
    conversationStore,
    isConversationStoreLoaded,
    isConversationStoreSettled,
    isMemoriesSettled,
    isModelCatalogSettled,
    isWorkflowsSettled,
    modelLoadError,
    modelOptions,
    store,
    workflows,
  ]);

  /*
   * Drain a queued message once its conversation is idle. This must be an effect, not part
   * of startTurn's finally: React batches the run's last setConversationStore calls, so
   * conversationStoreRef.current is only current after the commit, and a drain inside the
   * finally would build the next request without the turn it is answering. A conversation
   * whose stored model is not in the loaded catalog keeps waiting; the model-repair effect
   * repairs the model and re-runs this one through the modelOptions dependency.
   */
  useEffect(() => {
    if (!isConversationStoreLoaded) {
      return;
    }

    const runningIds = store.get(runningConversationIdsAtom);
    const compactingIds = store.get(compactingConversationIdsAtom);

    for (const conversation of conversationStoreRef.current.conversations) {
      const queued = store.get(queuedMessageAtomFamily(conversation.id));

      if (
        queued !== undefined &&
        isStoredConversationHydrated(conversation) &&
        !runningIds.includes(conversation.id) &&
        !compactingIds.includes(conversation.id) &&
        isModelInCatalog(conversation.model ?? '') &&
        getSelectedInspectableTabId({
          inspectableTabs,
          selectedTabId: conversation.selectedTabId,
        }) !== undefined
      ) {
        // Clear before sending so a failing send cannot re-queue itself.
        store.set(queuedMessageAtomFamily(conversation.id), undefined);
        submitMessage(conversation.id, queued);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- submitMessage and isModelInCatalog are component-scope helpers reading refs for latest values; listing them would loop every render. The listed deps are the only triggers: a run or compaction ending, a catalog change, or a stored conversation update such as the model repair.
  }, [
    compactingConversationIds,
    conversationStore,
    inspectableTabs,
    isConversationStoreLoaded,
    modelOptions,
    runningConversationIds,
    store,
  ]);

  const createConversation = (): void => {
    if (!isConversationStoreLoaded || isCreateDefaultInFlightRef.current) {
      return;
    }

    captureEvent(CONVERSATION_CREATED_EVENT);

    setConversationStore(currentStore => {
      const nextStore = createNextStoredConversation(currentStore, {
        mode,
        model,
        thinkingEffort,
      });
      conversationStoreRef.current = nextStore;
      return nextStore;
    });

    const newConversationId = conversationStoreRef.current.activeConversationId;

    isCreateDefaultInFlightRef.current = true;
    setPendingCreateDefaultConversationId(newConversationId);

    void (async (): Promise<void> => {
      try {
        const freshActiveTabId = await getActiveTabId(browser.tabs);
        const initialTabId = getInitialInspectableTabId({
          activeTabId: freshActiveTabId,
          inspectableTabs: inspectableTabsRef.current,
        });

        if (initialTabId !== undefined) {
          setConversationStore(currentStore => {
            const conversation = currentStore.conversations.find(
              item => item.id === newConversationId
            );
            const nextStore =
              conversation === undefined || conversation.selectedTabId !== undefined
                ? currentStore
                : updateStoredConversationSettings(currentStore, newConversationId, {
                    selectedTabId: initialTabId,
                  });

            conversationStoreRef.current = nextStore;
            return nextStore;
          });
        }
      } finally {
        isCreateDefaultInFlightRef.current = false;
        setPendingCreateDefaultConversationId(current =>
          current === newConversationId ? undefined : current
        );
      }
    })();
  };

  const selectConversation = (conversationId: string): void => {
    if (!isConversationStoreLoaded) {
      return;
    }

    conversationStoreRef.current = setActiveStoredConversation(
      conversationStoreRef.current,
      conversationId
    );
    setConversationStore(conversationStoreRef.current);
  };

  const abortConversationRun = useCallback(
    (conversationId: string): void => {
      runStatesRef.current.get(conversationId)?.abort.abort();
      // The finally in startTurn still detects the owed lease via runOwesTabLease (a missing run
      // Counts as owed), but release eagerly so a stopped turn does not keep the tab until its
      // Last command unwinds; another conversation would queue on it with no timeout.
      void releaseBrowserCaller({ conversationId, kind: 'panel', panelId });
      // Required: deleting run-state makes the run's later finally see isCurrentRun() === false
      // And skip cleanup; without this, close/delete mid-stream leaks a stale streaming id.
      clearRunState(conversationId);
      // A closed, deleted or signed-out conversation can never drain its pending message.
      store.set(queuedMessageAtomFamily(conversationId), undefined);
    },
    // ClearRunState reads refs and stable setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store]
  );

  const closeConversation = useCallback(
    (conversationId: string): void => {
      if (!isConversationStoreLoaded) {
        return;
      }

      abortConversationRun(conversationId);
      const currentStore = conversationStoreRef.current;
      const closedConversation = currentStore.conversations.find(
        conversation => conversation.id === conversationId
      );
      const wasEmpty =
        closedConversation !== undefined && isStoredConversationEmpty(closedConversation);
      const nextStore = closeStoredConversationTab(currentStore, conversationId);
      conversationStoreRef.current = nextStore;
      setConversationStore(nextStore);

      /*
       * Evict outside the state updater (StrictMode may double-invoke updaters).
       * Empty closed tabs are deleted: always free their atoms and stored draft, including when
       * ensureOpen recreates a fallback with the same id so drafts do not survive onto the fresh tab.
       * Non-empty closed tabs keep drafts for History reopen.
       */
      const idsToEvict = new Set<string>();
      if (wasEmpty) {
        idsToEvict.add(conversationId);
      }
      for (const conversation of currentStore.conversations) {
        if (!nextStore.conversations.some(next => next.id === conversation.id)) {
          idsToEvict.add(conversation.id);
        }
      }
      for (const id of idsToEvict) {
        evictConversationAtoms(id);
        persistDraft(id, '');
      }
    },
    [abortConversationRun, isConversationStoreLoaded, setConversationStore]
  );

  const deleteConversation = useCallback(
    (conversationId: string): void => {
      if (!isConversationStoreLoaded) {
        return;
      }

      if (
        isStoredConversationOpen(conversationStoreRef.current, conversationId) &&
        !globalThis.confirm('Delete this conversation and close its tab?')
      ) {
        return;
      }

      abortConversationRun(conversationId);
      // The conversation is gone for good, so its browser caller's refs go too; the tab and other conversations keep working.
      void disposeBrowserCaller({ conversationId, kind: 'panel', panelId });
      setConversationStore(currentStore => deleteStoredConversation(currentStore, conversationId));
      // Free per-conversation atoms and draft; a deleted conversation can never be reopened.
      evictConversationAtoms(conversationId);
      persistDraft(conversationId, '');
    },
    [abortConversationRun, isConversationStoreLoaded, setConversationStore]
  );

  const openConversationFromHistory = useCallback(
    (conversationId: string): void => {
      if (!isConversationStoreLoaded) {
        return;
      }

      const runningIds = store.get(runningConversationIdsAtom);
      const currentStore = conversationStoreRef.current;
      const nextStore = openStoredConversation({
        conversationId,
        isActiveConversationEmpty:
          !runningIds.includes(currentStore.activeConversationId) &&
          isStoredConversationEmpty(getActiveStoredConversation(currentStore)),
        store: currentStore,
      });
      // Opening history can drop the active empty conversation; free its atoms and draft.
      for (const conversation of currentStore.conversations) {
        if (!nextStore.conversations.some(next => next.id === conversation.id)) {
          evictConversationAtoms(conversation.id);
          persistDraft(conversation.id, '');
        }
      }
      conversationStoreRef.current = nextStore;
      setConversationStore(nextStore);
    },
    [isConversationStoreLoaded, setConversationStore, store]
  );

  useEffect(() => {
    if (!isConversationStoreLoaded || !isVisible) {
      store.set(conversationHistoryActionsAtom, undefined);

      return () => {
        store.set(conversationHistoryActionsAtom, undefined);
      };
    }

    store.set(conversationHistoryActionsAtom, {
      onDeleteConversation: deleteConversation,
      onOpenConversation: openConversationFromHistory,
    });

    return () => {
      store.set(conversationHistoryActionsAtom, undefined);
    };
  }, [
    deleteConversation,
    isConversationStoreLoaded,
    isVisible,
    openConversationFromHistory,
    store,
  ]);

  // Hidden means DOM-free, not unmounted: the run state, abort controllers and conversation
  // Store live in this component, so a panel-mode change must not unmount it.
  if (!isVisible) {
    return null;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ConversationTabs
        activeConversationId={activeConversationId}
        conversations={openConversations}
        isDisabled={!isConversationStoreLoaded}
        onCloseConversation={closeConversation}
        onCreateConversation={createConversation}
        onSelectConversation={selectConversation}
      />
      <ConversationList
        conversationId={activeConversationId}
        emptyHint={getConversationEmptyHint({ targetTabTitle: selectedTab?.title })}
        items={groupedEvents}
        onRetryError={retryError}
        streamingMessageId={streamingMessageId}
        streamingThinkingMessageId={streamingThinkingMessageId}
        tabLabels={tabLabels}
      />

      {isConversationStoreLoadError ? (
        <div className="px-4 pb-2">
          <ErrorNotice
            detail="Reload the side panel to try again."
            retryable={false}
            title="Couldn't load conversations."
          />
        </div>
      ) : null}

      {remoteMcpToolWarning === undefined ? null : (
        <p className="flex items-start gap-2 border-t border-status-yellow-500/30 bg-status-yellow-500/10 px-4 py-2 text-xs text-status-yellow-300">
          <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0 text-status-yellow-400" />
          <span className="min-w-0">{remoteMcpToolWarning}</span>
        </p>
      )}

      <BrowserTabTakeOverCard />

      <MessageComposer
        activeConversationId={activeConversationId}
        blockedReason={sendBlockedReason}
        canSend={canSend}
        isHydrated={isConversationStoreSettled}
        isRunning={isRunning}
        mode={mode}
        onStop={stopRun}
        onSubmit={submitDraft}
      />

      <footer className="border-t border-border bg-surface-raised px-4 py-2">
        <AgentFooterControls
          auth={auth}
          contextDonut={contextDonut}
          inspectableTabs={inspectableTabs}
          isLoadingTabs={isLoadingTabs}
          isConversationStoreLoaded={isConversationStoreLoaded}
          isModelSelectDisabled={isModelSelectDisabled}
          isRunning={isRunning}
          mode={mode}
          model={model}
          modelLoadError={modelLoadError}
          modelOptions={modelOptions}
          onModeChange={nextMode => {
            updateActiveConversationSettings({ mode: nextMode });
          }}
          onModelChange={nextModel => {
            updateActiveConversationSettings({ model: nextModel });
          }}
          onRetryModels={async () => {
            await refetchModels();
          }}
          onSelectedTabChange={nextSelectedTabId => {
            updateActiveConversationSettings({ selectedTabId: nextSelectedTabId });
          }}
          onThinkingEffortChange={nextThinkingEffort => {
            updateActiveConversationSettings({ thinkingEffort: nextThinkingEffort });
          }}
          organizationId={organizationId}
          selectedTabId={selectedTabId}
          tabDebuggerError={tabDebuggerError}
          thinkingEffort={thinkingEffort}
          thinkingOptions={thinkingOptions}
        />
      </footer>
    </div>
  );
};
