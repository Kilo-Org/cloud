import { z } from 'zod';
import {
  AGENT_MODES,
  ERROR_RETRY_KINDS,
  KILO_BROWSER_TOOL_CALL_PREFIX,
  REMOTE_MCP_TOOL_PREFIX,
  SAFE_TOOL_NAMES,
  WORKFLOW_TOOL_NAMES,
} from '../../src/shared/agent-conversation';
import { KILO_BROWSER_TAKE_SCREENSHOT_TOOL_NAME } from '../../src/shared/agent-tool-output';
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
  get_viewport_screenshot: KILO_BROWSER_TAKE_SCREENSHOT_TOOL_NAME,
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
