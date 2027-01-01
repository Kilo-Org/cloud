import { z } from 'zod';

import { KILO_SESSION_ID_PREFIX } from './kilo-session-id';
import { MESSAGE_ID_PREFIX } from './message-id';
import { tokenUsageSchema } from './token-usage';

const timestamp = z.number().finite();
const model = z.object({ id: z.string(), providerID: z.string(), variant: z.string().optional() });
/**
 * Opaque native payload records are validated in place. Their inner shape is
 * not interpreted here, so cloning large tool inputs, metadata, and event data
 * on every parse would only add work.
 */
const opaqueRecord = z.custom<Record<string, unknown>>(
  value => typeof value === 'object' && value !== null && !Array.isArray(value)
);
/**
 * The agent reads at most this many characters of a provider error body for
 * quota evidence. A larger body has no classification value, so the transport
 * schema drops it instead of carrying it.
 */
export const KILO2_ERROR_BODY_MAX_LENGTH = 4096;
/**
 * Upper bound for every Kilo v2 identifier that becomes a storage key segment
 * or SQLite entity id. Normal ids are far shorter; the bound keeps a hostile
 * sandbox from minting an unbounded index key.
 */
export const KILO2_IDENTIFIER_MAX_LENGTH = 256;
const error = z.object({
  type: z.string(),
  message: z.string(),
  status: z.number().optional(),
  // The runtime keeps the provider or gateway HTTP body of a failed request
  // here. A reader checks only a bounded quota marker in it; a body the schema
  // cannot use is dropped so one bad field cannot fail the whole message.
  response: z
    .object({ body: z.string().max(KILO2_ERROR_BODY_MAX_LENGTH) })
    .optional()
    .catch(() => undefined),
});
/** Native tool results carry files by URI, including stored media references. */
export const kilo2FileContentSchema = z
  .object({
    type: z.literal('file'),
    uri: z.string().min(1),
    mime: z.string().min(1),
    name: z.string().optional(),
    text: z.string().optional(),
  })
  .passthrough();
const toolContent = z.union([
  kilo2FileContentSchema,
  z
    .object({ type: z.string(), text: z.string().optional() })
    .passthrough()
    .refine(value => value.type !== 'file', 'File content requires URI and MIME'),
]);
const fileAttachment = z
  .object({
    mime: z.string(),
    name: z.string().optional(),
    source: z.discriminatedUnion('type', [
      z.object({ type: z.literal('inline') }),
      z.object({ type: z.literal('uri'), uri: z.string() }),
    ]),
  })
  .passthrough();
const userFile = z.union([
  fileAttachment.extend({ data: z.string() }),
  fileAttachment.extend({
    uri: z.string().regex(/^media:[0-9a-f]{64}$/),
    data: z.never().optional(),
  }),
]);
const content = z
  .object({
    type: z.string(),
    text: z.string().optional(),
    id: z.string().optional(),
    name: z.string().optional(),
    state: z
      .object({
        status: z.enum(['streaming', 'running', 'completed', 'error']),
        input: z.union([z.string(), opaqueRecord]),
        content: z.array(toolContent).optional(),
        metadata: opaqueRecord.optional(),
        error: error.optional(),
      })
      .passthrough()
      .optional(),
    time: z
      .object({ created: timestamp, ran: timestamp.optional(), completed: timestamp.optional() })
      .optional(),
  })
  .passthrough();
export const kilo2MessageSchema = z
  .object({
    id: z.string().startsWith(MESSAGE_ID_PREFIX).max(KILO2_IDENTIFIER_MAX_LENGTH),
    type: z.string(),
    time: z.object({ created: timestamp, completed: timestamp.optional() }).passthrough(),
    text: z.string().optional(),
    content: z.array(content).optional(),
    files: z.array(userFile).optional(),
    agent: z.string().optional(),
    model: model.optional(),
    cost: z.number().optional(),
    tokens: tokenUsageSchema.optional(),
    finish: z.string().optional(),
    status: z.string().optional(),
    summary: z.string().optional(),
    error: error.optional(),
    retry: z.object({ attempt: z.number(), at: timestamp, error }).optional(),
  })
  .passthrough();
export type Kilo2Message = z.infer<typeof kilo2MessageSchema>;

/**
 * The sibling import resolves in both copies: `scripts/sync-kilo2-contracts.mjs`
 * writes `token-usage`, `kilo-session-id` and `base62` beside this file, and
 * `message-id` there is the service's mirror module, kept equal by
 * `message-id-mirror.test.ts`, for the service whose Docker build context holds
 * no workspace packages.
 */
export const kilo2SessionSchema = z.object({
  id: z.string().startsWith(KILO_SESSION_ID_PREFIX).max(KILO2_IDENTIFIER_MAX_LENGTH),
  parentID: z.string().max(KILO2_IDENTIFIER_MAX_LENGTH).optional(),
  location: z.object({ directory: z.string() }),
  title: z.string().optional(),
  agent: z.string().optional(),
  model: model.optional(),
  time: z.object({ created: timestamp, updated: timestamp, idle: timestamp.optional() }),
});
export type Kilo2Session = z.infer<typeof kilo2SessionSchema>;
export const kilo2FormSchema = z.object({
  id: z.string(),
  sessionID: z.string(),
  title: z.string(),
  metadata: z
    .object({ tool: z.object({ messageID: z.string(), id: z.string() }).optional() })
    .passthrough()
    .optional(),
  fields: z.array(
    z.object({
      key: z.string(),
      type: z.string(),
      title: z.string().optional(),
      description: z.string().optional(),
      custom: z.boolean().optional(),
      options: z
        .array(
          z.object({ value: z.string(), label: z.string(), description: z.string().optional() })
        )
        .optional(),
    })
  ),
});
export const kilo2PermissionSchema = z.object({
  id: z.string(),
  sessionID: z.string(),
  action: z.string(),
  resources: z.array(z.string()),
  save: z.array(z.string()).optional(),
  metadata: opaqueRecord.optional(),
  source: z.object({ type: z.literal('tool'), messageID: z.string(), id: z.string() }).optional(),
});
export const kilo2EventSchema = z.object({
  id: z.string().max(KILO2_IDENTIFIER_MAX_LENGTH),
  type: z.string(),
  created: timestamp.optional(),
  location: z.object({ directory: z.string() }).optional(),
  data: opaqueRecord,
});
export type Kilo2Event = z.infer<typeof kilo2EventSchema>;

export const kilo2ConversationSourceSchema = z.object({
  version: z.literal('v2'),
  session: kilo2SessionSchema,
});
export const kilo2ConversationMessageSchema = z
  .object({
    sessionID: z.string().max(KILO2_IDENTIFIER_MAX_LENGTH),
    source: kilo2ConversationSourceSchema,
    message: kilo2MessageSchema,
    parentID: z.string().max(KILO2_IDENTIFIER_MAX_LENGTH).optional(),
  })
  .refine(value => value.sessionID === value.source.session.id);
export type Kilo2ConversationMessage = z.infer<typeof kilo2ConversationMessageSchema>;
export const kilo2ConversationEventSchema = z
  .object({
    sessionID: z.string().max(KILO2_IDENTIFIER_MAX_LENGTH),
    source: z.object({ version: z.literal('v2') }),
    event: kilo2EventSchema,
  })
  .refine(value => value.event.data['sessionID'] === value.sessionID);

/**
 * Native display part ids append `_` plus a fixed-width content position and an
 * optional suffix. This grammar is the single contract shared by the projection
 * writer, RPC validation, and the SDK decoder.
 */
export const NATIVE_PART_ID_POSITION_WIDTH = 6;
export const NATIVE_PART_ID_SUMMARY_SUFFIX = '_summary';
export const NATIVE_PART_ID_FILE_SUFFIX = '_file_';
export const NATIVE_PART_ID_SUFFIX =
  `[0-9]{${NATIVE_PART_ID_POSITION_WIDTH}}` +
  `(?:${NATIVE_PART_ID_SUMMARY_SUFFIX}|${NATIVE_PART_ID_FILE_SUFFIX}[0-9]+)?`;

/** The whole-part-id form: the message id, `_`, then the suffix. */
export const NATIVE_PART_ID_TAIL_PATTERN = new RegExp(`_${NATIVE_PART_ID_SUFFIX}$`);
/** The suffix alone, as it appears once the message id and its `_` are sliced off. */
export const NATIVE_PART_ID_SUFFIX_PATTERN = new RegExp(`^${NATIVE_PART_ID_SUFFIX}$`);

/**
 * Display id of the item at `position` in a native message: user text then files, or a
 * compaction summary then assistant content. Kilo v2 orders content by array position,
 * and clients keep parts sorted by id, so the id must sort in that order.
 */
export const kilo2PartId = (messageId: string, position: number) =>
  `${messageId}_${String(position).padStart(NATIVE_PART_ID_POSITION_WIDTH, '0')}`;

/** Display id of the compaction summary stored beside position 0. */
export const kilo2SummaryPartId = (messageId: string) =>
  `${kilo2PartId(messageId, 0)}${NATIVE_PART_ID_SUMMARY_SUFFIX}`;

/** Display id of a file returned inside the tool content at `position`. */
export const kilo2PartFileId = (messageId: string, position: number, fileIndex: number) =>
  `${kilo2PartId(messageId, position)}${NATIVE_PART_ID_FILE_SUFFIX}${fileIndex}`;
