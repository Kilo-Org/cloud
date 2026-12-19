import { z } from 'zod';
import type { WebMcpGatewayToolName } from '@/src/shared/kilo-gateway-chat-client';

const remoteMcpAgentToolNameSchema = z.templateLiteral(['mcp_', z.string()]);
/*
 * The generic Playwright MCP tool call: the model-facing `kilo_browser_*` name
 * with the upstream arguments verbatim.
 */
const kiloBrowserToolNameSchema = z.templateLiteral(['kilo_browser_', z.string()]);
const memoryToolNameSchema = z.enum(['get_memory', 'search_memories', 'web_search']);
const workflowToolNameSchema = z.enum([
  'delete_workflow',
  'get_workflow',
  'run_workflow',
  'save_memory',
  'save_workflow',
  'search_workflows',
]);
/*
 * The retired page tools stay parseable so a conversation persisted before the
 * Playwright tool switch still loads; the conversation store migrates them to
 * their `kilo_browser_*` counterpart on read.
 */
const retiredPageToolNameSchema = z.enum([
  'find_in_page',
  'get_element_details',
  'get_page_snapshot',
  'get_viewport_screenshot',
]);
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
    retry: z.enum(['compaction', 'turn']).optional(),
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
  id: z.string(),
  mode: z.enum(['dangerous', 'safe']).optional(),
  model: z.string().optional(),
  selectedTabId: z.number().optional(),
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
