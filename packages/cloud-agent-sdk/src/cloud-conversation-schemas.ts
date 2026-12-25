import * as z from 'zod';
import {
  kiloSdkAssistantMessageSchema,
  kiloSdkUserMessageSchema,
  kiloSdkPartSchema,
  sessionIdSchema,
  cloudAgentSessionIdSchema as canonicalCloudAgentSessionIdSchema,
  kilo2ConversationSourceSchema,
  kilo2MessageSchema,
  customerBillingFailureSchema,
  toolDisplayModeSchema,
  repairPartText,
  repairPartPatchFiles,
  repairCompletedToolMetadata,
} from '@kilocode/session-ingest-contracts';
import { associatedPrBackwardCompatSchema } from '@kilocode/app-shared/cloud-agent';
import { preparationStepSchema } from './preparation-step';
import { projectKilo2Message } from './kilo2-source-messages';
import type {
  CloudAgentSessionId,
  CloudSessionSnapshotPage,
  MessageInfo,
  Part,
  SessionGoal,
} from './types';

export const cloudAgentSessionIdSchema = z.custom<CloudAgentSessionId>(
  value => typeof value === 'string' && value.length > 0
);

export const mutationCursorSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const cloudAgentEventSchema = z.object({
  eventId: z.number(),
  cursor: mutationCursorSchema.optional(),
  executionId: z.string().nullable().optional(),
  sessionId: z.string(),
  streamEventType: z.string(),
  timestamp: z.string(),
  data: z.unknown(),
});
export type CloudAgentEvent = z.infer<typeof cloudAgentEventSchema>;

export function isValidCloudAgentEvent(event: unknown): event is CloudAgentEvent {
  return cloudAgentEventSchema.safeParse(event).success;
}

/**
 * One stored runtime agent's metadata, shared by session metadata, the SDK
 * session config, and the web getSession output so the fields cannot drift.
 */
export const cloudRuntimeAgentSchema = z.object({
  slug: z.string(),
  name: z.string(),
  mode: z.enum(['primary', 'subagent', 'all']).optional(),
  hidden: z.boolean().optional(),
  disable: z.boolean().optional(),
  model: z.string().optional(),
  variant: z.string().optional(),
});
export type CloudRuntimeAgent = z.infer<typeof cloudRuntimeAgentSchema>;

export const cloudRuntimeAgentsSchema = z.array(cloudRuntimeAgentSchema).optional();
export type CloudRuntimeAgents = z.infer<typeof cloudRuntimeAgentsSchema>;

export const cloudSessionMetadataSchema = z.object({
  sessionId: z.string().min(1),
  kiloSessionId: z.string().optional(),
  orgId: z.string().optional(),
  title: z.string().nullable().optional(),
  githubRepo: z.string().optional(),
  gitUrl: z.string().optional(),
  branchName: z.string().optional(),
  upstreamBranch: z.string().optional(),
  worktreeId: z.string().nullable().optional(),
  environmentId: z.string().uuid().optional(),
  mode: z.string().optional(),
  model: z.string().optional(),
  variant: z.string().optional(),
  preparedAt: z.number().optional(),
  initiatedAt: z.number().optional(),
  routeReady: z.boolean().optional(),
  /** Session Sync refused hosted storage for this chat, so its history cannot be saved. */
  hostedStorageLimit: z.boolean().optional(),
  prompt: z.string().optional(),
  initialMessageId: z.string().optional(),
  associatedPr: associatedPrBackwardCompatSchema.nullable().optional(),
  totalCostMicrodollars: z.number().finite().nonnegative().nullable().optional(),
  createdOnPlatform: z.string().nullable().optional(),
  profileId: z.string().nullable().optional(),
  runtimeAgents: cloudRuntimeAgentsSchema,
});

const sessionGoalSchema = z
  .object({
    text: z.string().min(1),
    status: z.enum(['active', 'complete', 'blocked', 'paused']),
    reason: z.string().min(1).optional().catch(undefined),
  })
  .transform(goal => ({
    text: goal.text,
    status: goal.status,
    ...(goal.reason === undefined ? {} : { reason: goal.reason }),
  }));

export function projectSessionGoal(rawMetadata: unknown): SessionGoal | undefined {
  if (typeof rawMetadata !== 'object' || rawMetadata === null) return undefined;
  const direct = sessionGoalSchema.safeParse(
    'kilo.goal' in rawMetadata ? rawMetadata['kilo.goal'] : undefined
  );
  if (direct.success) return direct.data;
  if (
    'kilo' in rawMetadata &&
    typeof rawMetadata.kilo === 'object' &&
    rawMetadata.kilo !== null &&
    'goal' in rawMetadata.kilo
  ) {
    const nested = sessionGoalSchema.safeParse(rawMetadata.kilo.goal);
    if (nested.success) return nested.data;
  }
  return undefined;
}

const cloudSessionInfoSchema = z
  .object({
    id: z.string().min(1),
    parentID: z.string().optional(),
    title: z.string().optional(),
    model: z
      .object({ providerID: z.string(), id: z.string(), variant: z.string().optional() })
      .optional(),
    goal: sessionGoalSchema.optional(),
    metadata: z.unknown().optional(),
  })
  .transform(({ metadata, ...info }) => {
    const goal = info.goal ?? projectSessionGoal(metadata);
    return { ...info, ...(goal ? { goal } : {}) };
  });

const cloudMessageSchema = z.discriminatedUnion('role', [
  kiloSdkUserMessageSchema.extend({
    summary: z
      .object({
        title: z.string().optional(),
        body: z.string().optional(),
        diffs: z.array(
          z.object({
            file: z.string(),
            before: z.string(),
            after: z.string(),
            additions: z.number(),
            deletions: z.number(),
            status: z.enum(['added', 'deleted', 'modified']).optional(),
          })
        ),
      })
      .optional(),
    variant: z.string().optional(),
  }),
  kiloSdkAssistantMessageSchema,
]);

// The worker sends a user Stop as this string (worker-utils `user_interrupt`), not a structured error.
const USER_INTERRUPT_ERROR = /^(\[BYOK\] )?The message was interrupted by the user$/;

export function normalizeAssistantMessageError(value: unknown): unknown {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('role' in value) ||
    value.role !== 'assistant' ||
    !('error' in value) ||
    value.error === undefined
  ) {
    return value;
  }
  if (typeof value.error !== 'string') {
    const parsed = kiloSdkAssistantMessageSchema.shape.error.safeParse(value.error);
    return parsed.success && parsed.data !== undefined ? { ...value, error: parsed.data } : value;
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(value.error);
  } catch {
    decoded = undefined;
  }
  const parsed = kiloSdkAssistantMessageSchema.shape.error.safeParse(decoded);
  let error: unknown;
  if (parsed.success && parsed.data !== undefined) error = parsed.data;
  else if (USER_INTERRUPT_ERROR.test(value.error))
    error = { name: 'MessageAbortedError', data: { message: value.error } };
  else error = { name: 'UnknownError', data: { message: value.error } };
  return { ...value, error };
}

export const cloudMessageInfoSchema = z.preprocess(
  value => {
    value = normalizeAssistantMessageError(value);
    if (
      typeof value !== 'object' ||
      value === null ||
      !('role' in value) ||
      value.role !== 'user' ||
      !('summary' in value) ||
      typeof value.summary !== 'object' ||
      value.summary === null ||
      'diffs' in value.summary
    ) {
      return value;
    }
    return { ...value, summary: { ...value.summary, diffs: [] } };
  },
  z.custom<MessageInfo>(value => cloudMessageSchema.safeParse(value).success)
);

export const cloudMessagePartSchema = z.preprocess(
  value => repairCompletedToolMetadata(repairPartPatchFiles(repairPartText(value))),
  z.custom<Part>(value => kiloSdkPartSchema.safeParse(value).success)
);

export const cloudSessionMessagesPageInputSchema = z.object({
  sessionId: z.string().pipe(canonicalCloudAgentSessionIdSchema),
  kiloSessionId: sessionIdSchema.optional(),
  cursor: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  /** `preview` bounds completed tool bodies; read them with the tool-detail procedure. */
  toolDisplay: toolDisplayModeSchema.optional(),
});

/**
 * The page's copy of one preparation attempt, steps included, so the page
 * transform can carry them through. Each step is validated with the exact
 * schema the live `preparing` event uses, so the two boundaries cannot drift:
 * the rows the page carries are already inside the live bounds (the
 * control-plane route caps each detail line, ingest guards the capture time to
 * an integer, and the page strips output tails).
 */
export const preparationAttemptBaseSchema = z.object({
  id: z.string(),
  triggerMessageId: z.string(),
  status: z.enum(['running', 'completed', 'failed']),
  startedAt: z.number(),
  completedAt: z.number().optional(),
  safeError: z.string().optional(),
  revision: z.number(),
});

export const preparationAttemptPageSchema = preparationAttemptBaseSchema.extend({
  steps: z.array(preparationStepSchema),
});

/**
 * The failure payload shared by queued-message snapshots and live
 * `cloud.message.failed` events. Both boundaries derive from this declaration
 * so a field or its optionality cannot drift between replay and live delivery.
 */
export const cloudMessageFailedPayloadSchema = z.object({
  messageId: z.string(),
  // Historically live payloads passed `completionSource` through unchecked and
  // snapshots stripped unknown keys, so a malformed scalar drops itself instead
  // of failing the whole event or snapshot page.
  executionId: z.string().optional().catch(undefined),
  status: z.string().optional(),
  delivery: z.enum(['queued', 'sent']).optional(),
  accepted: z.boolean().optional(),
  completionSource: z.string().optional().catch(undefined),
  reason: z.string().optional(),
  attempts: z.number().optional().catch(undefined),
  error: z.string().optional(),
  failure: z.unknown().optional(),
  billingFailure: customerBillingFailureSchema.optional().catch(undefined),
});
export type CloudMessageFailedPayload = z.infer<typeof cloudMessageFailedPayloadSchema>;

/**
 * The page's copy of one queued or failed turn. The shape is closed: the page
 * type it becomes has no index signature, so a loose object would not be
 * assignable to it under exact optional property types.
 */
export const queuedMessageSnapshotSchema = z.object({
  messageId: z.string(),
  content: z.string(),
  timestamp: z.number(),
  delivery: z.enum(['queued', 'sent']).optional(),
  turnType: z.literal('command').optional(),
  completedAt: z.number().optional(),
  terminalFailure: cloudMessageFailedPayloadSchema.extend({ timestamp: z.number() }).optional(),
});

const cloudV1MessagesPageWireSchema = z.object({
  source: z.object({ version: z.literal('v1') }).optional(),
  kind: z.literal('success'),
  info: cloudSessionInfoSchema,
  messages: z.array(z.object({ info: z.unknown(), parts: z.array(z.unknown()) })),
  nextCursor: z.string().nullable(),
  omittedItemCount: z.number().int().nonnegative(),
  updateCursor: mutationCursorSchema,
  totalCostMicrodollars: cloudSessionMetadataSchema.shape.totalCostMicrodollars,
  /** The rows the stream replays on connect; only the first page carries them. */
  preparationAttempts: z.array(preparationAttemptPageSchema).optional(),
  queuedMessages: z.array(queuedMessageSnapshotSchema).optional(),
});

/** Native v2 pages carry a conversation source and `{ message, parentID }` rows. */
const cloudV2MessagesPageWireSchema = cloudV1MessagesPageWireSchema.extend({
  source: kilo2ConversationSourceSchema,
  messages: z.array(z.object({ message: z.unknown(), parentID: z.string().optional() })),
});

type CloudSessionMessagesWirePageInput =
  | z.input<typeof cloudV1MessagesPageWireSchema>
  | z.input<typeof cloudV2MessagesPageWireSchema>;
type CloudSessionMessagesWirePageOutput =
  | z.output<typeof cloudV1MessagesPageWireSchema>
  | z.output<typeof cloudV2MessagesPageWireSchema>;
export type CloudSessionMessagesWirePage = CloudSessionMessagesWirePageOutput | null;

type CloudSessionMessagesWirePageValue = Exclude<CloudSessionMessagesWirePage, null>;

function isV2WirePage(
  page: CloudSessionMessagesWirePageValue
): page is z.output<typeof cloudV2MessagesPageWireSchema> {
  return page.source?.version === 'v2';
}

// Dispatch on the source version instead of asking a union to try both full-page
// schemas: a v2 page must not pay for a failing v1 parse (and vice versa).
const cloudSessionMessagesPageWireSchemaImpl = z.unknown().transform((value, ctx) => {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    ctx.addIssue({ code: 'custom', message: 'Expected a message page object or null' });
    return z.NEVER;
  }
  const source = 'source' in value ? (value as { source?: unknown }).source : undefined;
  if (
    source !== undefined &&
    (typeof source !== 'object' || source === null || Array.isArray(source))
  ) {
    ctx.addIssue({ code: 'custom', path: ['source'], message: 'Invalid conversation source' });
    return z.NEVER;
  }
  const version = source === undefined ? 'v1' : (source as { version?: unknown }).version;
  if (version !== 'v1' && version !== 'v2') {
    ctx.addIssue({
      code: 'custom',
      path: ['source', 'version'],
      message: 'Unknown conversation source version',
    });
    return z.NEVER;
  }
  const parsed =
    version === 'v2'
      ? cloudV2MessagesPageWireSchema.safeParse(value)
      : cloudV1MessagesPageWireSchema.safeParse(value);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      ctx.addIssue(issue as Parameters<typeof ctx.addIssue>[0]);
    }
    return z.NEVER;
  }
  return parsed.data;
});

export const cloudSessionMessagesPageWireSchema =
  cloudSessionMessagesPageWireSchemaImpl as unknown as z.ZodType<
    CloudSessionMessagesWirePage,
    CloudSessionMessagesWirePageInput | null
  >;

export const cloudSessionMessagesPageSchema = cloudSessionMessagesPageWireSchema.transform(
  (page): CloudSessionSnapshotPage | null => {
    if (page === null) return null;
    if (isV2WirePage(page)) {
      const native = page;
      const messages: CloudSessionSnapshotPage['messages'] = [];
      let omittedItemCount = native.omittedItemCount;
      if (native.source.session.id !== native.info.id)
        throw new Error('Conversation source belongs to another session');
      for (const item of native.messages) {
        const parsed = kilo2MessageSchema.safeParse(item.message);
        if (!parsed.success) {
          omittedItemCount++;
          continue;
        }
        // The per-message guard keeps a projection failure from failing the whole page.
        const display = projectKilo2Message(native.source.session, parsed.data, item.parentID);
        if (!display) {
          // Compactions project a stable marker for every status (pending, running,
          // completed, failed), and shell lifecycle records intentionally have no
          // display part, so neither counts as omitted; every other unprojectable
          // message does.
          if (parsed.data.type !== 'compaction' && parsed.data.type !== 'shell') omittedItemCount++;
          continue;
        }
        messages.push(display);
      }
      const { source, ...metadata } = native;
      return { ...metadata, sourceVersion: source.version, messages, omittedItemCount };
    }
    const v1 = page;
    const messages: CloudSessionSnapshotPage['messages'] = [];
    let omittedItemCount = page.omittedItemCount;
    for (const message of v1.messages) {
      const info = cloudMessageInfoSchema.safeParse(message.info);
      if (!info.success || info.data.sessionID !== page.info.id) {
        omittedItemCount += 1 + message.parts.length;
        continue;
      }
      const parts: Part[] = [];
      for (const value of message.parts) {
        const part = cloudMessagePartSchema.safeParse(value);
        if (
          part.success &&
          part.data.sessionID === info.data.sessionID &&
          part.data.messageID === info.data.id
        ) {
          parts.push(part.data);
        } else {
          omittedItemCount += 1;
        }
      }
      messages.push({ info: info.data, parts });
    }
    const { source: _wireSource, ...metadata } = v1;
    return { ...metadata, sourceVersion: 'v1', messages, omittedItemCount };
  }
) satisfies z.ZodType<CloudSessionSnapshotPage | null>;
