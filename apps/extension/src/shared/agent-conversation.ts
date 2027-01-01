import { KILO_BROWSER_TOOL_PREFIX } from './browser-tool-contract';
import type { KiloBrowserToolName } from './browser-tool-contract';

export type { KiloBrowserToolName };

export const SAFE_TOOL_NAMES = ['get_memory', 'search_memories', 'web_search'] as const;
export const WORKFLOW_TOOL_NAMES = [
  'delete_workflow',
  'get_workflow',
  'run_workflow',
  'save_memory',
  'save_workflow',
  'search_workflows',
] as const;
export const READ_ONLY_WORKFLOW_TOOL_NAMES = [
  'get_workflow',
  'search_workflows',
] as const satisfies readonly WorkflowToolName[];
export const BUILTIN_GATEWAY_TOOL_NAMES = [...SAFE_TOOL_NAMES, ...WORKFLOW_TOOL_NAMES] as const;
export const AGENT_MODES = ['dangerous', 'safe'] as const;
/** What a retried error re-runs: the failed turn, or the failed compaction. */
export const ERROR_RETRY_KINDS = ['compaction', 'turn'] as const;
export const REMOTE_MCP_TOOL_PREFIX = 'mcp_';
export const KILO_BROWSER_TOOL_CALL_PREFIX = `${KILO_BROWSER_TOOL_PREFIX}browser_`;

export type AgentMode = (typeof AGENT_MODES)[number];
export type ErrorRetryKind = (typeof ERROR_RETRY_KINDS)[number];
export type SafeToolName = (typeof SAFE_TOOL_NAMES)[number];
export type WorkflowToolName = (typeof WORKFLOW_TOOL_NAMES)[number];
export type ReadOnlyWorkflowToolName = (typeof READ_ONLY_WORKFLOW_TOOL_NAMES)[number];
export type BuiltinGatewayToolName = (typeof BUILTIN_GATEWAY_TOOL_NAMES)[number];
export type RemoteMcpAgentToolName = `${typeof REMOTE_MCP_TOOL_PREFIX}${string}`;
export type AgentToolName =
  | KiloBrowserToolName
  | RemoteMcpAgentToolName
  | SafeToolName
  | WorkflowToolName;

const safeToolNameSet = new Set<string>(SAFE_TOOL_NAMES);
const workflowToolNameSet = new Set<string>(WORKFLOW_TOOL_NAMES);
const readOnlyWorkflowToolNameSet = new Set<string>(READ_ONLY_WORKFLOW_TOOL_NAMES);
const builtinGatewayToolNameSet = new Set<string>(BUILTIN_GATEWAY_TOOL_NAMES);
const agentModeSet = new Set<string>(AGENT_MODES);
const errorRetryKindSet = new Set<string>(ERROR_RETRY_KINDS);

export const isSafeToolName = (name: string): name is SafeToolName => safeToolNameSet.has(name);
export const isWorkflowToolName = (name: string): name is WorkflowToolName =>
  workflowToolNameSet.has(name);
export const isReadOnlyWorkflowToolName = (name: string): name is ReadOnlyWorkflowToolName =>
  readOnlyWorkflowToolNameSet.has(name);
export const isBuiltinGatewayToolName = (name: string): name is BuiltinGatewayToolName =>
  builtinGatewayToolNameSet.has(name);
export const isRemoteMcpToolName = (name: string): name is RemoteMcpAgentToolName =>
  name.startsWith(REMOTE_MCP_TOOL_PREFIX);
export const isKiloBrowserToolCallName = (name: string): name is KiloBrowserToolName =>
  name.startsWith(KILO_BROWSER_TOOL_CALL_PREFIX);
export const isAgentMode = (mode: string): mode is AgentMode => agentModeSet.has(mode);
export const isErrorRetryKind = (kind: string): kind is ErrorRetryKind =>
  errorRetryKindSet.has(kind);

export type AgentConversationEvent =
  | {
      readonly id: string;
      readonly role: 'assistant' | 'user';
      readonly systemEnvironment?: string;
      readonly text: string;
      readonly type: 'message';
    }
  | {
      readonly id: string;
      readonly text: string;
      readonly type: 'compaction-summary';
    }
  | {
      readonly id: string;
      readonly text: string;
      readonly type: 'thinking';
    }
  | {
      readonly id: string;
      readonly memoryId?: string;
      readonly name: SafeToolName;
      readonly providerToolCallId?: string;
      readonly query?: string;
      readonly reasoningDetails?: readonly unknown[];
      readonly tabId: number;
      readonly type: 'tool-call';
    }
  | {
      readonly arguments: Record<string, unknown>;
      readonly id: string;
      readonly name: RemoteMcpAgentToolName;
      readonly providerToolCallId?: string;
      readonly reasoningDetails?: readonly unknown[];
      readonly remoteToolName: string;
      readonly serverId: string;
      readonly serverName: string;
      readonly type: 'tool-call';
    }
  | {
      readonly arguments: Record<string, unknown>;
      readonly id: string;
      readonly name: WorkflowToolName;
      readonly providerToolCallId?: string;
      readonly reasoningDetails?: readonly unknown[];
      readonly tabId: number;
      readonly type: 'tool-call';
    }
  | {
      readonly arguments: Record<string, unknown>;
      readonly definitionSignature: string;
      readonly documentId: string;
      readonly id: string;
      readonly name: string;
      readonly providerToolCallId?: string;
      readonly reasoningDetails?: readonly unknown[];
      readonly tabId: number;
      readonly type: 'tool-call';
      readonly webMcpOrigin: string;
    }
  | {
      /** The upstream Playwright MCP tool, carried with its arguments verbatim. */
      readonly arguments: Record<string, unknown>;
      readonly id: string;
      readonly name: KiloBrowserToolName;
      readonly providerToolCallId?: string;
      readonly reasoningDetails?: readonly unknown[];
      readonly tabId: number;
      readonly type: 'tool-call';
    }
  | {
      readonly arguments: Record<string, unknown>;
      readonly id: string;
      /** The agent's own tool name (`read`, `bash`, …), not an extension tool. */
      readonly name: string;
      /** Marks the agent-tool member so the renderer can branch on it. */
      readonly source: 'agent';
      /** The tool's own one-line summary of the call. */
      readonly title?: string;
      readonly type: 'tool-call';
    }
  | {
      readonly error?: string;
      readonly id: string;
      /** Image bytes for an agent tool result, from `agent-tool-images`. */
      readonly imageDataUrl?: string;
      readonly ok: boolean;
      readonly toolCallId: string;
      readonly type: 'tool-result';
      readonly value?: unknown;
    }
  | {
      /** An optional next step, such as the credits page for an exhausted balance. */
      readonly action?: { readonly href: string; readonly label: string };
      /** The server's own reason, when it sent one. */
      readonly detail?: string;
      readonly id: string;
      /** Absent when repeating the request cannot help. */
      readonly retry?: ErrorRetryKind;
      /** Plain language: what happened, never a raw status code or fetch failure. */
      readonly title: string;
      readonly type: 'error';
    };

type MessageEvent = Extract<AgentConversationEvent, { readonly type: 'message' }>;
export type ConversationErrorEvent = Extract<AgentConversationEvent, { readonly type: 'error' }>;
export type RemoteMcpToolCallEvent = Extract<
  AgentConversationEvent,
  { readonly name: RemoteMcpAgentToolName }
>;
export type WorkflowToolCallEvent = Extract<
  AgentConversationEvent,
  { readonly name: WorkflowToolName }
>;
export type WebMcpToolCallEvent = Extract<
  AgentConversationEvent,
  { readonly webMcpOrigin: string }
>;
export type KiloBrowserToolCallEvent = Extract<
  AgentConversationEvent,
  { readonly name: KiloBrowserToolName }
>;
type SafeToolCallEvent = Extract<AgentConversationEvent, { readonly name: SafeToolName }>;
type ToolResultEvent = Extract<AgentConversationEvent, { readonly type: 'tool-result' }>;

export type GroupedConversationItem =
  | {
      readonly event: AgentConversationEvent;
      readonly type: 'event';
    }
  | {
      readonly result?: Extract<AgentConversationEvent, { readonly type: 'tool-result' }>;
      readonly toolCall: Extract<AgentConversationEvent, { readonly type: 'tool-call' }>;
      readonly type: 'tool-exchange';
    };

/** Read-only indexed transcript view; plain item arrays satisfy it structurally. */
export interface ConversationItemList {
  readonly length: number;
  at(index: number): GroupedConversationItem | undefined;
}

interface CreateSafeToolCallOptions {
  readonly memoryId?: string;
  readonly name: SafeToolName;
  readonly providerToolCallId?: string;
  readonly query?: string;
  readonly tabId: number;
}

interface CreateRemoteMcpToolCallOptions {
  readonly arguments: Record<string, unknown>;
  readonly name: RemoteMcpAgentToolName;
  readonly providerToolCallId?: string;
  readonly remoteToolName: string;
  readonly serverId: string;
  readonly serverName: string;
}

interface CreateWorkflowToolCallOptions {
  readonly arguments: Record<string, unknown>;
  readonly name: WorkflowToolName;
  readonly providerToolCallId?: string;
  readonly tabId: number;
}

interface CreateWebMcpToolCallOptions {
  readonly arguments: Record<string, unknown>;
  readonly definitionSignature: string;
  readonly documentId: string;
  readonly name: string;
  readonly providerToolCallId?: string;
  readonly tabId: number;
  readonly webMcpOrigin: string;
}

interface CreateKiloBrowserToolCallOptions {
  readonly arguments: Record<string, unknown>;
  readonly name: KiloBrowserToolName;
  readonly providerToolCallId?: string;
  readonly tabId: number;
}

interface CreateToolResultOptions {
  readonly error?: string;
  readonly ok: boolean;
  readonly toolCallId: string;
  readonly value?: unknown;
}

// Per-session prefix so the reset-on-reload counter never reissues a restored id.
const eventIdSession = crypto.randomUUID();
let nextEventId = 1;

const createEventId = (): string => {
  const id = `event-${eventIdSession}-${nextEventId}`;
  nextEventId += 1;
  return id;
};

export const createUserMessage = (text: string, systemEnvironment?: string): MessageEvent => ({
  id: createEventId(),
  role: 'user',
  ...(systemEnvironment === undefined ? {} : { systemEnvironment }),
  text,
  type: 'message',
});

export const createAssistantMessage = (text: string): MessageEvent => ({
  id: createEventId(),
  role: 'assistant',
  text,
  type: 'message',
});

export const createCompactionSummary = (
  text: string
): Extract<AgentConversationEvent, { readonly type: 'compaction-summary' }> => ({
  id: createEventId(),
  text,
  type: 'compaction-summary',
});

export const createThinkingBlock = (
  text: string
): Extract<AgentConversationEvent, { readonly type: 'thinking' }> => ({
  id: createEventId(),
  text,
  type: 'thinking',
});

export const createSafeToolCall = ({
  memoryId,
  name,
  providerToolCallId,
  query,
  tabId,
}: CreateSafeToolCallOptions): SafeToolCallEvent => ({
  id: createEventId(),
  name,
  ...(memoryId === undefined ? {} : { memoryId }),
  ...(providerToolCallId === undefined ? {} : { providerToolCallId }),
  ...(query === undefined ? {} : { query }),
  tabId,
  type: 'tool-call',
});

export const createRemoteMcpToolCall = ({
  arguments: toolArguments,
  name,
  providerToolCallId,
  remoteToolName,
  serverId,
  serverName,
}: CreateRemoteMcpToolCallOptions): RemoteMcpToolCallEvent => ({
  arguments: toolArguments,
  id: createEventId(),
  name,
  ...(providerToolCallId === undefined ? {} : { providerToolCallId }),
  remoteToolName,
  serverId,
  serverName,
  type: 'tool-call',
});

export const createWorkflowToolCall = ({
  arguments: toolArguments,
  name,
  providerToolCallId,
  tabId,
}: CreateWorkflowToolCallOptions): WorkflowToolCallEvent => ({
  arguments: toolArguments,
  id: createEventId(),
  name,
  ...(providerToolCallId === undefined ? {} : { providerToolCallId }),
  tabId,
  type: 'tool-call',
});

export const createWebMcpToolCall = ({
  arguments: toolArguments,
  definitionSignature,
  documentId,
  name,
  providerToolCallId,
  tabId,
  webMcpOrigin,
}: CreateWebMcpToolCallOptions): WebMcpToolCallEvent => ({
  arguments: toolArguments,
  definitionSignature,
  documentId,
  id: createEventId(),
  name,
  ...(providerToolCallId === undefined ? {} : { providerToolCallId }),
  tabId,
  type: 'tool-call',
  webMcpOrigin,
});

export const createToolCall = ({
  arguments: toolArguments,
  name,
  providerToolCallId,
  tabId,
}: CreateKiloBrowserToolCallOptions): KiloBrowserToolCallEvent => ({
  arguments: toolArguments,
  id: createEventId(),
  name,
  ...(providerToolCallId === undefined ? {} : { providerToolCallId }),
  tabId,
  type: 'tool-call',
});

export const createToolResult = ({
  error,
  ok,
  toolCallId,
  value,
}: CreateToolResultOptions): ToolResultEvent => ({
  id: createEventId(),
  ok,
  toolCallId,
  type: 'tool-result',
  ...(error === undefined ? {} : { error }),
  ...(value === undefined ? {} : { value }),
});

export const createConversationErrorEvent = ({
  action,
  detail,
  retry,
  title,
}: {
  readonly action?: { readonly href: string; readonly label: string } | undefined;
  readonly detail?: string | undefined;
  readonly retry?: ErrorRetryKind | undefined;
  readonly title: string;
}): ConversationErrorEvent => ({
  id: createEventId(),
  title,
  type: 'error',
  ...(action === undefined ? {} : { action }),
  ...(detail === undefined ? {} : { detail }),
  ...(retry === undefined ? {} : { retry }),
});

export const groupConversationEvents = (
  events: AgentConversationEvent[]
): GroupedConversationItem[] => {
  const groupedItems: GroupedConversationItem[] = [];
  const consumedEventIds = new Set<string>();
  const resultsByToolCallId = new Map<string, ToolResultEvent>();

  for (const event of events) {
    if (event.type === 'tool-result' && !resultsByToolCallId.has(event.toolCallId)) {
      resultsByToolCallId.set(event.toolCallId, event);
    }
  }

  for (const event of events) {
    if (!consumedEventIds.has(event.id)) {
      if (event.type === 'tool-call') {
        const result = resultsByToolCallId.get(event.id);

        if (result === undefined) {
          // A call with no result yet is in flight: render it as a running row, not a bare block.
          groupedItems.push({ toolCall: event, type: 'tool-exchange' });
        } else {
          consumedEventIds.add(result.id);
          groupedItems.push({ result, toolCall: event, type: 'tool-exchange' });
        }
      } else {
        groupedItems.push({ event, type: 'event' });
      }
    }
  }

  return groupedItems;
};

const getConversationItemScrollSignature = (item: GroupedConversationItem): string => {
  if (item.type === 'tool-exchange') {
    return `${item.toolCall.id}:${item.result?.id ?? 'running'}`;
  }

  const { event } = item;

  return event.type === 'message' || event.type === 'thinking'
    ? `${event.id}:${event.text.length}`
    : event.id;
};

/* eslint-disable max-lines */
export function getConversationScrollKey(items: GroupedConversationItem[]): string;
// eslint-disable-next-line typescript/unified-signatures -- array overload preserves literal contextual typing
export function getConversationScrollKey(items: ConversationItemList): string;
export function getConversationScrollKey(items: ConversationItemList): string {
  if (items.length === 0) {
    return '';
  }

  const tail = items.at(-1);

  if (tail === undefined) {
    return '';
  }

  const tailSignature = getConversationItemScrollSignature(tail);

  return items.length === 1 ? tailSignature : `${items.length}|${tailSignature}`;
}
