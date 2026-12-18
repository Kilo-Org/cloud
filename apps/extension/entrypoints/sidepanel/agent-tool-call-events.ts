/* eslint-disable max-lines -- every gateway tool-call family converts through one module so the runners share one routing table. */
import { z } from 'zod';
import {
  createRemoteMcpToolCall,
  createSafeToolCall,
  createToolCall,
  createToolResult,
  createWebMcpToolCall,
  createWorkflowToolCall,
} from '@/src/shared/agent-conversation';
import type {
  AgentConversationEvent,
  AgentMode,
  KiloBrowserToolCallEvent,
  KiloBrowserToolName,
  RemoteMcpAgentToolName,
  RemoteMcpToolCallEvent,
  SafeToolName,
  WebMcpToolCallEvent,
  WorkflowToolCallEvent,
  WorkflowToolName,
} from '@/src/shared/agent-conversation';
import {
  KILO_BROWSER_TOOL_PREFIX,
  isSafeBrowserToolName,
} from '@/src/shared/browser-tool-contract';
import type { KiloGatewayToolCallRequest } from '@/src/shared/kilo-api-client';
import type { RemoteMcpToolRoute } from '@/src/shared/remote-mcp-tools';
import type { WebMcpToolRoute } from '@/src/shared/web-mcp-tools';

type SafeToolCallEvent = Extract<AgentConversationEvent, { readonly name: SafeToolName }>;
type ToolResultEvent = Extract<AgentConversationEvent, { readonly type: 'tool-result' }>;
type ToolCallRoutingEvent =
  | KiloBrowserToolCallEvent
  | ToolResultEvent
  | WebMcpToolCallEvent
  | WorkflowToolCallEvent
  | RemoteMcpToolCallEvent
  | SafeToolCallEvent;

const stringArgumentSchema = z.string();

const getStringArgument = (args: Record<string, unknown>, name: string): string | undefined => {
  const parsed = stringArgumentSchema.safeParse(args[name]);

  return parsed.success ? parsed.data : undefined;
};

// Models pass numeric arguments as numbers or numeric strings; accept both.
const numberArgumentSchema = z.coerce.number();

const getNumberArgument = (args: Record<string, unknown>, name: string): number | undefined => {
  if (args[name] === undefined || args[name] === null) {
    return undefined;
  }
  const parsed = numberArgumentSchema.safeParse(args[name]);

  return parsed.success && Number.isFinite(parsed.data) ? parsed.data : undefined;
};

const isSafeToolName = (name: string): name is SafeToolName =>
  name === 'get_memory' || name === 'search_memories' || name === 'web_search';

export const isWorkflowToolName = (name: string): name is WorkflowToolName =>
  name === 'delete_workflow' ||
  name === 'get_workflow' ||
  name === 'run_workflow' ||
  name === 'save_memory' ||
  name === 'save_workflow' ||
  name === 'search_workflows';

const KILO_BROWSER_TOOL_CALL_PREFIX = `${KILO_BROWSER_TOOL_PREFIX}browser_`;

export const isKiloBrowserToolCallName = (name: string): name is KiloBrowserToolName =>
  name.startsWith(KILO_BROWSER_TOOL_CALL_PREFIX);

export const isKiloBrowserToolCallEvent = (toolCall: {
  readonly name: string;
}): toolCall is KiloBrowserToolCallEvent => isKiloBrowserToolCallName(toolCall.name);

/** The upstream Playwright MCP name (`kilo_browser_click` -> `browser_click`). */
const toUpstreamToolName = (name: KiloBrowserToolName): string =>
  name.slice(KILO_BROWSER_TOOL_PREFIX.length);

// Pinned verbatim: the end-to-end spec asserts this text.
const toSafeModeRefusal = (name: KiloBrowserToolName): string =>
  `${name} is not read-only: safe mode exposes only the Playwright MCP tools the upstream server marks with readOnlyHint, and this tool does not carry it. Switch to danger mode to run it.`;

export const isRemoteMcpToolName = (name: string): name is RemoteMcpAgentToolName =>
  name.startsWith('mcp_');

export const isRemoteMcpToolCallEvent = (toolCall: {
  readonly name: string;
}): toolCall is RemoteMcpToolCallEvent => isRemoteMcpToolName(toolCall.name);

export const isWorkflowToolCallEvent = (toolCall: {
  readonly name: string;
}): toolCall is WorkflowToolCallEvent => isWorkflowToolName(toolCall.name);

export const isWebMcpToolCallEvent = (toolCall: {
  readonly name: string;
}): toolCall is WebMcpToolCallEvent => 'webMcpOrigin' in toolCall;

interface ToolCallRoutingContext {
  readonly mode: AgentMode;
  readonly remoteMcpRoutes: ReadonlyMap<string, RemoteMcpToolRoute>;
  readonly selectedTabId: number;
  readonly webMcpRoutes: ReadonlyMap<string, WebMcpToolRoute>;
}

/*
 * One pass over a gateway tool-call batch, in routing precedence order:
 * kilo_browser_* -> routed WebMCP -> workflow -> mcp_* -> safe -> drop unknown.
 * Browser calls always get a tool-call event; in safe mode a non-read-only one
 * also gets its refusal result immediately after it, keyed to the call event's
 * id, so the exchange renders as one card and the model reads the refusal on
 * the next request. Every mcp_ call emits an event even when its route is gone
 * (server removed/disabled mid-turn): the executor resolves the route again and
 * returns a normal tool error, so the model still gets a result.
 */
export const toToolCallEvents = (
  toolCalls: readonly KiloGatewayToolCallRequest[],
  { mode, remoteMcpRoutes, selectedTabId, webMcpRoutes }: ToolCallRoutingContext
): ToolCallRoutingEvent[] => {
  const events: ToolCallRoutingEvent[] = [];

  for (const toolCall of toolCalls) {
    if (isKiloBrowserToolCallName(toolCall.name)) {
      const callEvent = createToolCall({
        arguments: toolCall.arguments,
        name: toolCall.name,
        providerToolCallId: toolCall.id,
        tabId: selectedTabId,
      });
      events.push(callEvent);

      if (mode === 'safe' && !isSafeBrowserToolName(toUpstreamToolName(toolCall.name))) {
        events.push(
          createToolResult({
            error: toSafeModeRefusal(toolCall.name),
            ok: false,
            toolCallId: callEvent.id,
          })
        );
      }
    } else {
      const webMcpRoute = webMcpRoutes.get(toolCall.name);

      if (webMcpRoute !== undefined) {
        events.push(
          createWebMcpToolCall({
            arguments: toolCall.arguments,
            definitionSignature: webMcpRoute.definitionSignature,
            documentId: webMcpRoute.documentId,
            name: toolCall.name,
            providerToolCallId: toolCall.id,
            tabId: webMcpRoute.tabId,
            webMcpOrigin: webMcpRoute.origin,
          })
        );
      } else if (isWorkflowToolName(toolCall.name)) {
        events.push(
          createWorkflowToolCall({
            arguments: toolCall.arguments,
            name: toolCall.name,
            providerToolCallId: toolCall.id,
            tabId: selectedTabId,
          })
        );
      } else if (isRemoteMcpToolName(toolCall.name)) {
        const route = remoteMcpRoutes.get(toolCall.name);

        events.push(
          createRemoteMcpToolCall({
            arguments: toolCall.arguments,
            name: toolCall.name,
            providerToolCallId: toolCall.id,
            remoteToolName: route?.remoteToolName ?? '',
            serverId: route?.serverId ?? '',
            serverName: route?.serverName ?? '',
          })
        );
      } else if (isSafeToolName(toolCall.name)) {
        const elementId = getStringArgument(toolCall.arguments, 'elementId');
        const memoryId = getStringArgument(toolCall.arguments, 'memoryId');
        const query = getStringArgument(toolCall.arguments, 'query');
        const snapshotId = getStringArgument(toolCall.arguments, 'snapshotId');
        const textStart = getNumberArgument(toolCall.arguments, 'textStart');

        events.push(
          createSafeToolCall({
            name: toolCall.name,
            providerToolCallId: toolCall.id,
            ...(elementId === undefined ? {} : { elementId }),
            ...(memoryId === undefined ? {} : { memoryId }),
            ...(query === undefined ? {} : { query }),
            ...(snapshotId === undefined ? {} : { snapshotId }),
            tabId: selectedTabId,
            ...(textStart === undefined ? {} : { textStart }),
          })
        );
      }
    }
  }

  return events;
};
