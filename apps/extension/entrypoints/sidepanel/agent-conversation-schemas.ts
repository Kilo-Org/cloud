/* eslint-disable max-lines -- persisted conversation schemas, retired-tool migrations, and event normalization stay together so validation and migration cannot drift apart. */
import { z } from 'zod';
import {
  AGENT_MODES,
  ERROR_RETRY_KINDS,
  KILO_BROWSER_TOOL_CALL_PREFIX,
  REMOTE_MCP_TOOL_PREFIX,
  SAFE_TOOL_NAMES,
  WORKFLOW_TOOL_NAMES,
} from '../../src/shared/agent-conversation';
import type { AgentConversationEvent } from '../../src/shared/agent-conversation';
import { SUMMARY_PREFIX } from '../../src/shared/agent-context-compaction';
import type { WebMcpGatewayToolName } from '../../src/shared/kilo-gateway-chat-client';

const remoteMcpAgentToolNameSchema = z.templateLiteral([REMOTE_MCP_TOOL_PREFIX, z.string()]);
/*
 * The generic Playwright MCP tool call: the model-facing `kilo_browser_*` name
 * with the upstream arguments verbatim.
 */
const kiloBrowserToolNameSchema = z.templateLiteral([KILO_BROWSER_TOOL_CALL_PREFIX, z.string()]);
const memoryToolNameSchema = z.enum(SAFE_TOOL_NAMES);
const workflowToolNameSchema = z.enum(WORKFLOW_TOOL_NAMES);
/*
 * The retired page tools stay parseable so a conversation persisted before the
 * Playwright tool switch still loads; the conversation store migrates them to
 * their `kilo_browser_*` counterpart on read.
 */
export const LEGACY_PAGE_TOOL_NAMES = {
  find_in_page: 'kilo_browser_find',
  get_element_details: 'kilo_browser_snapshot',
  get_page_snapshot: 'kilo_browser_snapshot',
  get_viewport_screenshot: 'kilo_browser_take_screenshot',
} as const;
export type LegacyPageToolName = keyof typeof LEGACY_PAGE_TOOL_NAMES;
const retiredPageToolNameSchema = z.enum(
  // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- Object.keys loses the tuple type of the canonical table keys.
  Object.keys(LEGACY_PAGE_TOOL_NAMES) as [LegacyPageToolName, ...LegacyPageToolName[]]
);
const genericStringSchema = z.string();

const toolCallEventSchema = z.union([
  z.object({
    arguments: z.record(z.string(), z.unknown()),
    id: z.string(),
    name: kiloBrowserToolNameSchema,
    providerToolCallId: z.string().optional(),
    reasoningDetails: z.array(z.unknown()).optional(),
    tabId: z.number(),
    type: z.literal('tool-call'),
  }),
  z.object({
    arguments: z.record(z.string(), z.unknown()),
    id: z.string(),
    name: remoteMcpAgentToolNameSchema,
    providerToolCallId: z.string().optional(),
    reasoningDetails: z.array(z.unknown()).optional(),
    remoteToolName: z.string(),
    serverId: z.string(),
    serverName: z.string(),
    type: z.literal('tool-call'),
  }),
  z.object({
    arguments: z.record(z.string(), z.unknown()),
    id: z.string(),
    name: workflowToolNameSchema,
    providerToolCallId: z.string().optional(),
    reasoningDetails: z.array(z.unknown()).optional(),
    tabId: z.number(),
    type: z.literal('tool-call'),
  }),
  z.object({
    arguments: z.record(z.string(), z.unknown()),
    definitionSignature: z.string(),
    documentId: z.string(),
    id: z.string(),
    name: z.custom<WebMcpGatewayToolName>(value => genericStringSchema.safeParse(value).success),
    providerToolCallId: z.string().optional(),
    reasoningDetails: z.array(z.unknown()).optional(),
    tabId: z.number(),
    type: z.literal('tool-call'),
    webMcpOrigin: z.string(),
  }),
  z.object({
    id: z.string(),
    memoryId: z.string().optional(),
    name: memoryToolNameSchema,
    providerToolCallId: z.string().optional(),
    query: z.string().optional(),
    reasoningDetails: z.array(z.unknown()).optional(),
    tabId: z.number(),
    type: z.literal('tool-call'),
  }),
  z.object({
    code: z.string(),
    id: z.string(),
    name: z.literal('eval'),
    providerToolCallId: z.string().optional(),
    reasoningDetails: z.array(z.unknown()).optional(),
    tabId: z.number(),
    type: z.literal('tool-call'),
  }),
  z.object({
    elementId: z.string().optional(),
    id: z.string(),
    memoryId: z.string().optional(),
    name: retiredPageToolNameSchema,
    providerToolCallId: z.string().optional(),
    query: z.string().optional(),
    reasoningDetails: z.array(z.unknown()).optional(),
    snapshotId: z.string().optional(),
    tabId: z.number(),
    textStart: z.number().optional(),
    type: z.literal('tool-call'),
  }),
]);

const nonToolCallConversationEventSchema = z.discriminatedUnion('type', [
  z.object({
    id: z.string(),
    role: z.enum(['assistant', 'user']),
    systemEnvironment: z.string().optional(),
    text: z.string(),
    type: z.literal('message'),
  }),
  z.object({ id: z.string(), text: z.string(), type: z.literal('compaction-summary') }),
  z.object({ id: z.string(), text: z.string(), type: z.literal('thinking') }),
  z.object({
    error: z.string().optional(),
    id: z.string(),
    ok: z.boolean(),
    toolCallId: z.string(),
    type: z.literal('tool-result'),
    value: z.unknown().optional(),
  }),
  z.object({
    action: z.object({ href: z.string(), label: z.string() }).optional(),
    detail: z.string().optional(),
    id: z.string(),
    retry: z.enum(ERROR_RETRY_KINDS).optional(),
    title: z.string(),
    type: z.literal('error'),
  }),
]);

export const conversationEventSchema = z.union([
  nonToolCallConversationEventSchema,
  toolCallEventSchema,
]);

export type ParsedConversationEvent = z.infer<typeof conversationEventSchema>;

export const conversationEventsSchema = z.array(conversationEventSchema);

const storedConversationMetadataShape = {
  displayTitle: z.string().optional(),
  hasUserMessage: z.boolean().optional(),
  id: z.string(),
  mode: z.enum(AGENT_MODES).optional(),
  model: z.string().optional(),
  selectedTabId: z.number().optional(),
  skipped: z.boolean().optional(),
  thinkingEffort: z.string().optional(),
  title: z.string(),
  updatedAt: z.string().optional(),
};

export const storedConversationSchema = z.object({
  events: conversationEventsSchema,
  ...storedConversationMetadataShape,
});

export const storedConversationsSchema = z.object({
  activeConversationId: z.string(),
  conversations: z.array(storedConversationSchema),
  openConversationIds: z.array(z.string()).optional(),
});

export const storedConversationMetadataSchema = z.object(storedConversationMetadataShape);

export const storedConversationIndexSchema = z.object({
  activeConversationId: z.string(),
  conversations: z.array(storedConversationMetadataSchema),
  openConversationIds: z.array(z.string()),
  version: z.literal(2),
});

export type StoredConversationIndex = z.infer<typeof storedConversationIndexSchema>;

export const storedConversationEventsSchema = z.object({
  events: conversationEventsSchema,
});

const isLegacyPageToolName = (name: string): name is LegacyPageToolName =>
  Object.hasOwn(LEGACY_PAGE_TOOL_NAMES, name);

// The retired call's fields are renamed to the replacement tool's arguments, so the migrated call carries names the replacement accepts.
const toMigratedBrowserArguments = (
  legacyName: LegacyPageToolName,
  event: {
    readonly elementId?: string | undefined;
    readonly query?: string | undefined;
  }
) => {
  switch (legacyName) {
    case 'find_in_page': {
      return event.query === undefined ? {} : { text: event.query };
    }
    case 'get_element_details': {
      return event.elementId === undefined ? {} : { target: event.elementId };
    }
    case 'get_page_snapshot': {
      return {};
    }
    case 'get_viewport_screenshot': {
      // `scale` is required by the vendored browser_take_screenshot contract; the retired viewport screenshot was CSS-scaled.
      return { scale: 'css' };
    }
  }
};

export const normalizeParsedConversationEvents = (
  parsedEvents: readonly ParsedConversationEvent[]
): AgentConversationEvent[] => {
  const events: AgentConversationEvent[] = [];
  for (const event of parsedEvents) {
    switch (event.type) {
      case 'message': {
        events.push({
          id: event.id,
          role: event.role,
          ...(event.systemEnvironment === undefined
            ? {}
            : { systemEnvironment: event.systemEnvironment }),
          text: event.text,
          type: event.type,
        });
        break;
      }
      case 'compaction-summary': {
        events.push(event);
        break;
      }
      case 'thinking': {
        events.push(event);
        break;
      }
      case 'tool-result': {
        events.push({
          ...(event.error === undefined ? {} : { error: event.error }),
          id: event.id,
          ok: event.ok,
          toolCallId: event.toolCallId,
          type: event.type,
          ...(event.value === undefined ? {} : { value: event.value }),
        });
        break;
      }
      case 'tool-call': {
        // WebMCP events carry a webMcpOrigin field; must precede the call-shape branches.
        if ('webMcpOrigin' in event) {
          events.push({
            arguments: event.arguments,
            definitionSignature: event.definitionSignature,
            documentId: event.documentId,
            id: event.id,
            name: event.name,
            ...(event.providerToolCallId === undefined
              ? {}
              : { providerToolCallId: event.providerToolCallId }),
            ...(event.reasoningDetails === undefined
              ? {}
              : { reasoningDetails: event.reasoningDetails }),
            tabId: event.tabId,
            type: event.type,
            webMcpOrigin: event.webMcpOrigin,
          });
          break;
        }
        // A persisted eval call predates the Playwright tools; load it as the evaluate tool.
        if ('code' in event) {
          events.push({
            arguments: { function: event.code },
            id: event.id,
            name: 'kilo_browser_evaluate',
            ...(event.providerToolCallId === undefined
              ? {}
              : { providerToolCallId: event.providerToolCallId }),
            ...(event.reasoningDetails === undefined
              ? {}
              : { reasoningDetails: event.reasoningDetails }),
            tabId: event.tabId,
            type: event.type,
          });
          break;
        }
        // Remote MCP events carry a remoteToolName field.
        if ('remoteToolName' in event) {
          events.push({
            arguments: event.arguments,
            id: event.id,
            name: event.name,
            ...(event.providerToolCallId === undefined
              ? {}
              : { providerToolCallId: event.providerToolCallId }),
            ...(event.reasoningDetails === undefined
              ? {}
              : { reasoningDetails: event.reasoningDetails }),
            remoteToolName: event.remoteToolName,
            serverId: event.serverId,
            serverName: event.serverName,
            type: event.type,
          });
          break;
        }
        // Browser and workflow calls share one shape, so the parsed event is already the event to keep; the optional fields are normalized for the union's exact optional type.
        if ('arguments' in event) {
          const { providerToolCallId, reasoningDetails, ...call } = event;
          events.push({
            ...call,
            ...(providerToolCallId === undefined ? {} : { providerToolCallId }),
            ...(reasoningDetails === undefined ? {} : { reasoningDetails }),
          });
          break;
        }
        // A persisted retired page tool predates the Playwright tools; load it as its replacement.
        if (isLegacyPageToolName(event.name)) {
          events.push({
            arguments: toMigratedBrowserArguments(event.name, event),
            id: event.id,
            name: LEGACY_PAGE_TOOL_NAMES[event.name],
            ...(event.providerToolCallId === undefined
              ? {}
              : { providerToolCallId: event.providerToolCallId }),
            ...(event.reasoningDetails === undefined
              ? {}
              : { reasoningDetails: event.reasoningDetails }),
            tabId: event.tabId,
            type: event.type,
          });
          break;
        }
        events.push({
          id: event.id,
          ...(event.memoryId === undefined ? {} : { memoryId: event.memoryId }),
          name: event.name,
          ...(event.providerToolCallId === undefined
            ? {}
            : { providerToolCallId: event.providerToolCallId }),
          ...(event.query === undefined ? {} : { query: event.query }),
          ...(event.reasoningDetails === undefined
            ? {}
            : { reasoningDetails: event.reasoningDetails }),
          tabId: event.tabId,
          type: event.type,
        });
        break;
      }
      case 'error': {
        events.push({
          ...(event.action === undefined ? {} : { action: event.action }),
          ...(event.detail === undefined ? {} : { detail: event.detail }),
          id: event.id,
          ...(event.retry === undefined ? {} : { retry: event.retry }),
          title: event.title,
          type: event.type,
        });
        break;
      }
    }
  }

  const [first] = events;

  if (
    first !== undefined &&
    first.type === 'message' &&
    first.role === 'assistant' &&
    first.text.startsWith(SUMMARY_PREFIX)
  ) {
    events[0] = {
      id: first.id,
      text: first.text,
      type: 'compaction-summary',
    };
  }

  return events;
};

export const parseConversationEvents = (value: unknown): AgentConversationEvent[] | undefined => {
  if (value === null || value === undefined) {
    return undefined;
  }
  const parsed = conversationEventsSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }
  return normalizeParsedConversationEvents(parsed.data);
};

export const parseStoredConversationEvents = (
  value: unknown
): AgentConversationEvent[] | undefined => {
  const parsed = storedConversationEventsSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }
  return normalizeParsedConversationEvents(parsed.data.events);
};
