/* eslint-disable sort-keys -- option and tool-context objects are listed in the order the runner forwards them */
/* eslint-disable max-lines -- the turn runner carries the WebMCP discovery cache alongside the tool-family wiring. */
/* eslint-disable import/max-dependencies -- The turn runner wires every mode's tool families: browser tools, workflows, remote MCP, and web search. */
import { browser } from '#imports';
import type {
  AgentConversationEvent,
  AgentMode,
  RemoteMcpToolCallEvent,
} from '@/src/shared/agent-conversation';
import { createSafeToolDefinitions } from '@/src/shared/agent-llm-harness';
import { runLlmTurn } from '@/src/shared/agent-llm-turn-runner-core';
import type { OnTurnUsage } from '@/src/shared/agent-llm-turn-runner-core';
import { maxAgentToolRounds } from '@/src/shared/agent-tool-round-limit';
import type { FetchLike } from '@/src/shared/kilo-api-url';
import { KILO_SAFE_BROWSER_TOOL_NAMES } from '@/src/shared/browser-tool-definitions';
import type { BrowserCaller } from '@/src/shared/browser-caller';
import type { KiloGatewayToolDefinition } from '@/src/shared/kilo-api-client';
import type { EvalTabResult } from '@/src/shared/tab-debugger';
import type { RemoteMcpToolRoute } from '@/src/shared/remote-mcp-tools';
import { DEFAULT_WEB_MCP_SETTINGS } from '@/src/shared/web-mcp-settings';
import { buildWebMcpToolDefinitions } from '@/src/shared/web-mcp-tools';
import type { WebMcpToolRoute } from '@/src/shared/web-mcp-tools';
import { executeSafeToolCall } from './agent-safe-tool-runtime';
import {
  isKiloBrowserToolCallEvent,
  isRemoteMcpToolCallEvent,
  isWebMcpToolCallEvent,
  isWorkflowToolCallEvent,
  toToolCallEvents,
} from './agent-tool-call-events';
import { discoverWebMcpTools, executeWebMcpToolCall } from './agent-web-mcp-tool-runtime';
import { executeKiloBrowserToolCall } from './browser-tool-runtime';
import { createWebSearchExecutor } from './agent-web-search-tool-runtime';
import { executeWorkflowToolCall } from './agent-workflow-tool-runtime';
import type { WorkflowToolContext } from './agent-workflow-tool-runtime';

interface RunAgentLlmTurnOptions {
  readonly allowWebMcpInSafeMode?: boolean;
  readonly apiBaseUrl: string;
  readonly appendEvents: (events: AgentConversationEvent[]) => void;
  readonly browserCaller: BrowserCaller;
  readonly conversationEvents: AgentConversationEvent[];
  readonly fetch: FetchLike;
  readonly mode: AgentMode;
  readonly model: string;
  readonly organizationId?: string | undefined;
  readonly remoteMcpRoutes?: ReadonlyMap<string, RemoteMcpToolRoute> | undefined;
  readonly remoteMcpTools?: KiloGatewayToolDefinition[] | undefined;
  readonly executeRemoteMcpToolCall?:
    | ((toolCall: RemoteMcpToolCallEvent) => Promise<EvalTabResult>)
    | undefined;
  readonly selectedTabId: number;
  readonly onUsage?: OnTurnUsage | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly supportsImages?: boolean;
  readonly thinkingEffort?: string | undefined;
  readonly getGatewayToken: () => Promise<string>;
  readonly getWebSearchToken: () => Promise<string>;
  readonly updateAssistantMessage: (eventId: string, text: string) => void;
  readonly updateThinkingBlock: (eventId: string, text: string) => void;
  readonly onAssistantStreaming?: ((eventId: string | undefined) => void) | undefined;
  readonly workflowTools?: KiloGatewayToolDefinition[] | undefined;
  readonly workflowToolContext?: WorkflowToolContext | undefined;
  readonly maxToolRounds?: number | undefined;
}

type ToolResultEvent = Extract<AgentConversationEvent, { readonly type: 'tool-result' }>;

const EMPTY_REMOTE_MCP_ROUTES: ReadonlyMap<string, RemoteMcpToolRoute> = new Map();

type RunToolCallEvent = Exclude<ReturnType<typeof toToolCallEvents>[number], ToolResultEvent>;

const READ_ONLY_BROWSER_TOOL_NAMES = new Set(KILO_SAFE_BROWSER_TOOL_NAMES);
const READ_ONLY_WORKFLOW_TOOL_NAMES = new Set(['search_workflows', 'get_workflow']);
const READ_ONLY_SAFE_TOOL_NAMES = new Set(['web_search', 'search_memories', 'get_memory']);

const WEB_MCP_DISCOVERY_CACHE_TTL_MS = 30_000;

interface SelectedTabLocation {
  readonly known: boolean;
  readonly loading: boolean;
  readonly url: string | undefined;
}

interface WebMcpDiscoveryCacheEntry {
  readonly expiresAt: number;
  readonly generation: number;
  readonly routes: ReadonlyMap<string, WebMcpToolRoute>;
  readonly tabUrl: string | undefined;
  readonly tools: KiloGatewayToolDefinition[];
}

const readSelectedTabLocation = async (tabId: number): Promise<SelectedTabLocation> => {
  try {
    const tab = await browser.tabs.get(tabId);
    // While a navigation is pending, tab.url is still the old committed document, so neither discovery nor its URL can be trusted as the destination document.
    const loading = tab?.status === 'loading' || tab?.pendingUrl !== undefined;
    const url = tab?.url;
    if (url === undefined) {
      // Without a URL there is no identity to compare; fall back to TTL/event validation.
      return { known: false, loading, url: undefined };
    }
    return { known: true, loading, url };
  } catch {
    // A closed or uninspectable tab has no location, which never matches a cached document.
    return { known: true, loading: false, url: undefined };
  }
};

const isSameTabLocation = (
  cachedTabUrl: string | undefined,
  current: SelectedTabLocation
): boolean => {
  if (!current.known) {
    return cachedTabUrl === undefined;
  }
  return current.url !== undefined && cachedTabUrl === current.url;
};

const isReusableTabLocation = (tabLocation: SelectedTabLocation, locationRaced: boolean): boolean =>
  !tabLocation.loading && !locationRaced && (!tabLocation.known || tabLocation.url !== undefined);

const isReadOnlyToolCall = (toolCall: RunToolCallEvent): boolean => {
  if (isWebMcpToolCallEvent(toolCall) || isRemoteMcpToolCallEvent(toolCall)) {
    return false;
  }

  if (isKiloBrowserToolCallEvent(toolCall)) {
    // The background already serializes calls per tab; running browser reads concurrently adds no parallelism and can
    // Queue duplicate same-caller lease waiters or cancel each other's single tab take-over prompt.
    return false;
  }

  if (isWorkflowToolCallEvent(toolCall)) {
    return READ_ONLY_WORKFLOW_TOOL_NAMES.has(toolCall.name);
  }

  return READ_ONLY_SAFE_TOOL_NAMES.has(toolCall.name);
};

export const runAgentLlmTurn = ({
  allowWebMcpInSafeMode = DEFAULT_WEB_MCP_SETTINGS.allowWebMcpInSafeMode,
  browserCaller,
  executeRemoteMcpToolCall,
  maxToolRounds = maxAgentToolRounds,
  mode,
  remoteMcpRoutes = EMPTY_REMOTE_MCP_ROUTES,
  remoteMcpTools = [],
  selectedTabId,
  supportsImages = false,
  workflowToolContext,
  workflowTools = [],
  ...options
}: RunAgentLlmTurnOptions): Promise<void> => {
  // One executor per turn: it carries the abort signal and caps the searches this turn may bill.
  const runWebSearch = createWebSearchExecutor({
    apiBaseUrl: options.apiBaseUrl,
    fetch: options.fetch,
    organizationId: options.organizationId,
    signal: options.signal,
    getToken: options.getWebSearchToken,
  });

  // The fixed tool set never changes within a turn; WebMCP page tools are appended per-request by prepareTools.
  const fixedTools = [...createSafeToolDefinitions(mode), ...workflowTools, ...remoteMcpTools];
  // Rebuilt on every discovery so a stale route can never resolve a later call.
  let webMcpRoutes: ReadonlyMap<string, WebMcpToolRoute> = new Map();
  // The selected tab is fixed for this turn, so one optional entry is the strict cache bound.
  let webMcpDiscoveryCache: WebMcpDiscoveryCacheEntry | undefined = undefined;
  // Incremented by external navigation/reload events so a discovery that raced the change is never served as current.
  let webMcpDocumentGeneration = 0;
  // Keep webMcpRoutes until the next prepareTools refresh: an in-flight response may still refer to the tools advertised for this round, and executeWebMcpToolCall reports a stale tool instead of dropping the call.
  const invalidateWebMcpDiscovery = (): void => {
    webMcpDiscoveryCache = undefined;
  };
  const onSelectedTabUpdated = (
    tabId: number,
    changeInfo: {
      readonly pendingUrl?: string | undefined;
      readonly status?: string | undefined;
      readonly url?: string | undefined;
    }
  ): void => {
    if (
      tabId !== selectedTabId ||
      (changeInfo.url === undefined &&
        changeInfo.pendingUrl === undefined &&
        changeInfo.status !== 'loading' &&
        changeInfo.status !== 'complete')
    ) {
      return;
    }
    webMcpDocumentGeneration += 1;
    invalidateWebMcpDiscovery();
  };
  const tabUpdates = browser.tabs.onUpdated as typeof browser.tabs.onUpdated | undefined;
  tabUpdates?.addListener(onSelectedTabUpdated);

  const prepareWebMcpTools = async (allowRetry: boolean): Promise<KiloGatewayToolDefinition[]> => {
    if (mode === 'safe' && !allowWebMcpInSafeMode) {
      webMcpRoutes = new Map();
      return fixedTools;
    }

    const lookupGeneration = webMcpDocumentGeneration;
    const tabLocation = await readSelectedTabLocation(selectedTabId);
    // An update during the lookup can invalidate the looked-up location, so skip caching for it but still discover with a fresh generation below.
    const locationRaced = lookupGeneration !== webMcpDocumentGeneration;
    const reusableLocation = isReusableTabLocation(tabLocation, locationRaced);
    const cached = webMcpDiscoveryCache;
    if (
      reusableLocation &&
      cached !== undefined &&
      cached.expiresAt > Date.now() &&
      cached.generation === webMcpDocumentGeneration &&
      isSameTabLocation(cached.tabUrl, tabLocation)
    ) {
      webMcpRoutes = cached.routes;
      return cached.tools;
    }

    webMcpDiscoveryCache = undefined;
    // A failed or cleared refresh must drop stale routes before discovery settles.
    webMcpRoutes = new Map();

    // Snapshot after the lookup so a navigation update that raced it does not discard a discovery of the now-settled document.
    const discoveryGeneration = webMcpDocumentGeneration;
    const discovery = await discoverWebMcpTools(selectedTabId);

    if (discoveryGeneration !== webMcpDocumentGeneration) {
      // Discard the potentially stale result and retry once against the new generation before falling back.
      return allowRetry ? prepareWebMcpTools(false) : fixedTools;
    }

    if (discovery === undefined || discovery.documentId === '') {
      return fixedTools;
    }

    const {
      routes,
      tools: webMcpTools,
      warning,
    } = buildWebMcpToolDefinitions({
      documentId: discovery.documentId,
      tabId: selectedTabId,
      tabOrigin: discovery.tabOrigin,
      tools: discovery.tools,
    });
    webMcpRoutes = routes;

    if (warning !== undefined) {
      console.warn(warning);
    }

    const preparedTools = [...fixedTools, ...webMcpTools];
    // A page that is still navigating, or whose location changed during the lookup, can finish registering different tools after this lookup, so only a settled un-raced document is reusable.
    if (reusableLocation) {
      webMcpDiscoveryCache = {
        expiresAt: Date.now() + WEB_MCP_DISCOVERY_CACHE_TTL_MS,
        generation: discoveryGeneration,
        routes,
        tabUrl: tabLocation.url,
        tools: preparedTools,
      };
    }

    return preparedTools;
  };

  return runLlmTurn<RunToolCallEvent>({
    ...options,
    getToken: options.getGatewayToken,
    // eslint-disable-next-line require-await -- async normalizes the sync no-executor error branch into the Promise<EvalTabResult> the runner expects.
    executeToolCall: async (toolCall): Promise<EvalTabResult> => {
      if (isKiloBrowserToolCallEvent(toolCall)) {
        // Navigation and page-mutating browser actions can change the page's WebMCP registrations.
        if (!READ_ONLY_BROWSER_TOOL_NAMES.has(toolCall.name)) {
          invalidateWebMcpDiscovery();
        }
        // Safe mode exposes only the read-only tools, so a dialog answer it cannot call is not offered.
        return executeKiloBrowserToolCall(
          toolCall,
          { caller: browserCaller, safeMode: mode === 'safe' },
          options.signal
        );
      }

      if (isWebMcpToolCallEvent(toolCall)) {
        try {
          const result = await executeWebMcpToolCall(toolCall);
          // WebMCP tools are page-defined and not proven read-only: a successful call can re-register page tools without changing the document.
          invalidateWebMcpDiscovery();
          return result;
        } catch (error) {
          invalidateWebMcpDiscovery();
          throw error;
        }
      }

      if (isWorkflowToolCallEvent(toolCall)) {
        if (toolCall.name === 'run_workflow') {
          invalidateWebMcpDiscovery();
        }
        if (workflowToolContext === undefined) {
          return {
            error: `Workflow tool ${toolCall.name} is no longer available.`,
            ok: false,
          };
        }
        return executeWorkflowToolCall(toolCall, workflowToolContext);
      }

      if (isRemoteMcpToolCallEvent(toolCall)) {
        return executeRemoteMcpToolCall === undefined
          ? { error: `Remote MCP tool ${toolCall.name} is no longer available.`, ok: false }
          : executeRemoteMcpToolCall(toolCall);
      }

      if (toolCall.name === 'web_search') {
        return runWebSearch(toolCall);
      }

      return executeSafeToolCall(toolCall);
    },
    isReadOnlyToolCall,
    maxToolRounds,
    noResponseMessage: 'The model did not return a response.',
    prepareTools: () => prepareWebMcpTools(true),
    supportsImages,
    toToolCallEvents: toolCalls =>
      toToolCallEvents(toolCalls, {
        mode,
        remoteMcpRoutes,
        selectedTabId,
        webMcpRoutes,
      }),
    tooManyToolRoundsMessage:
      mode === 'safe'
        ? 'The model requested too many safe read rounds. Send another message to continue.'
        : 'The model requested too many tool rounds. Send another message to continue.',
    tools: fixedTools,
  }).finally(() => {
    tabUpdates?.removeListener(onSelectedTabUpdated);
  });
};
