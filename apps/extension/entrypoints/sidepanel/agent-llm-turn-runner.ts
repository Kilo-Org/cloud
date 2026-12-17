/* eslint-disable sort-keys -- option and tool-context objects are listed in the order the runner forwards them */
/* eslint-disable import/max-dependencies -- The turn runner wires every mode's tool families: browser tools, workflows, remote MCP, and web search. */
import type {
  AgentConversationEvent,
  AgentMode,
  KiloBrowserToolCallEvent,
  RemoteMcpToolCallEvent,
  WebMcpToolCallEvent,
  WorkflowToolCallEvent,
} from '@/src/shared/agent-conversation';
import { createSafeToolDefinitions } from '@/src/shared/agent-llm-harness';
import { runLlmTurn } from '@/src/shared/agent-llm-turn-runner-core';
import type { OnTurnUsage } from '@/src/shared/agent-llm-turn-runner-core';
import { maxAgentToolRounds } from '@/src/shared/agent-tool-round-limit';
import type { FetchLike } from '@/src/shared/kilo-api-url';
import type { BrowserCaller } from '@/src/shared/browser-caller';
import type {
  KiloGatewayToolCallRequest,
  KiloGatewayToolDefinition,
} from '@/src/shared/kilo-api-client';
import type { EvalTabResult } from '@/src/shared/tab-debugger';
import { buildWebMcpToolDefinitions } from '@/src/shared/web-mcp-tools';
import type { WebMcpToolRoute } from '@/src/shared/web-mcp-tools';
import { createSafeToolExecutor } from './agent-safe-tool-runtime';
import {
  isKiloBrowserToolCallEvent,
  isKiloBrowserToolCallName,
  isRemoteMcpToolCallEvent,
  isRemoteMcpToolName,
  isWebMcpToolCallEvent,
  isWorkflowToolCallEvent,
  isWorkflowToolName,
  toBrowserToolTurnEvents,
  toSafeToolCallEvents,
  toWebMcpToolCallEvents,
  toWorkflowToolCallEvents,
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
  readonly remoteMcpTools?: KiloGatewayToolDefinition[] | undefined;
  readonly executeRemoteMcpToolCall?:
    | ((toolCall: RemoteMcpToolCallEvent) => Promise<EvalTabResult>)
    | undefined;
  readonly toRemoteMcpToolCallEvents?:
    | ((toolCalls: KiloGatewayToolCallRequest[]) => RemoteMcpToolCallEvent[])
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

type RunToolCallEvent =
  | ReturnType<typeof toSafeToolCallEvents>[number]
  | KiloBrowserToolCallEvent
  | WorkflowToolCallEvent
  | RemoteMcpToolCallEvent
  | WebMcpToolCallEvent;

export const runAgentLlmTurn = ({
  allowWebMcpInSafeMode = false,
  browserCaller,
  executeRemoteMcpToolCall,
  maxToolRounds = maxAgentToolRounds,
  mode,
  remoteMcpTools = [],
  selectedTabId,
  supportsImages = false,
  toRemoteMcpToolCallEvents,
  workflowToolContext,
  workflowTools = [],
  ...options
}: RunAgentLlmTurnOptions): Promise<void> => {
  // One executor per turn: a fresh unchanged-snapshot memory, so a new conversation's first snapshot is served in full.
  const executeSafeToolCall = createSafeToolExecutor(browserCaller, options.signal);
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

  return runLlmTurn<RunToolCallEvent>({
    ...options,
    getToken: options.getGatewayToken,
    // eslint-disable-next-line require-await -- async normalizes the sync no-executor error branch into the Promise<EvalTabResult> the runner expects.
    executeToolCall: async (toolCall): Promise<EvalTabResult> => {
      if (isKiloBrowserToolCallEvent(toolCall)) {
        // Safe mode exposes only the read-only tools, so a dialog answer it cannot call is not offered.
        return executeKiloBrowserToolCall(
          toolCall,
          { caller: browserCaller, safeMode: mode === 'safe' },
          options.signal
        );
      }

      if (isWebMcpToolCallEvent(toolCall)) {
        return executeWebMcpToolCall(toolCall);
      }

      if (isWorkflowToolCallEvent(toolCall)) {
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
    maxToolRounds,
    noResponseMessage: 'The model did not return a response.',
    prepareTools: async () => {
      webMcpRoutes = new Map();

      if (mode === 'safe' && !allowWebMcpInSafeMode) {
        return fixedTools;
      }

      const discovery = await discoverWebMcpTools(selectedTabId);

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

      return [...fixedTools, ...webMcpTools];
    },
    supportsImages,
    toToolCallEvents: toolCalls =>
      toolCalls.flatMap<RunToolCallEvent | ToolResultEvent>(toolCall => {
        if (isKiloBrowserToolCallName(toolCall.name)) {
          return toBrowserToolTurnEvents([toolCall], selectedTabId, mode);
        }

        const webMcpEvents = toWebMcpToolCallEvents([toolCall], webMcpRoutes);

        if (webMcpEvents.length > 0) {
          return webMcpEvents;
        }

        if (isWorkflowToolName(toolCall.name)) {
          return toWorkflowToolCallEvents([toolCall], selectedTabId);
        }
        if (isRemoteMcpToolName(toolCall.name)) {
          return toRemoteMcpToolCallEvents?.([toolCall]) ?? [];
        }
        return toSafeToolCallEvents([toolCall], selectedTabId);
      }),
    tooManyToolRoundsMessage:
      mode === 'safe'
        ? 'The model requested too many safe read rounds. Send another message to continue.'
        : 'The model requested too many tool rounds. Send another message to continue.',
    tools: fixedTools,
  });
};
