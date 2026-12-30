import { and, asc, eq, sql, type SQL } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { KFactoryBlobStore } from './blob-store';
import {
  discardPendingKFactoryContent,
  publishKFactoryContent,
  readKFactoryContent,
  stageKFactoryContentBatch,
} from './content';
import type { KFactoryDatabase, KFactoryTransaction } from './database';
import {
  checkKFactoryIdempotentWrite,
  runKFactoryIdempotentWrite,
  type KFactoryIdempotentWriteResult,
} from './idempotency';
import { resolveKFactoryActorUserId } from './actor';
import { appendKFactoryJournalEntry } from './journal';
import { documentRevisions, documents, kfactoryMessages, taskRevisionUnits, tasks } from './schema';

export const MAX_KFACTORY_MESSAGE_REQUEST_BYTES = 1024 * 1024;
export const MAX_KFACTORY_MESSAGE_BODY_CHARS = 100_000;
export const MAX_KFACTORY_MESSAGE_LIST_LIMIT = 100;
export const DEFAULT_KFACTORY_MESSAGE_LIST_LIMIT = 20;

const unitIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function isSupportedMessageBody(value: string) {
  if (value.includes('\u0000')) return false;
  try {
    return utf8Decoder.decode(utf8Encoder.encode(value)) === value;
  } catch {
    return false;
  }
}

async function readMessageTextStream(stream: ReadableStream<Uint8Array>) {
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  return utf8Decoder.decode(bytes);
}

export const kfactoryMessageKindSchema = z.enum([
  'update',
  'question',
  'reply',
  'blocker',
  'result',
]);
export type KFactoryMessageKind = z.infer<typeof kfactoryMessageKindSchema>;

export const kfactoryMessageUnitIdSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(
    unitIdPattern,
    'Unit IDs must start with a letter or digit and contain only letters, digits, dots, underscores and dashes'
  );

const messageBodySchema = z
  .string()
  .min(1)
  .refine(
    value => [...value].length <= MAX_KFACTORY_MESSAGE_BODY_CHARS,
    'Message bodies exceed the maximum Unicode character count'
  )
  .refine(isSupportedMessageBody, 'Message bodies must be UTF-8 text without NUL bytes');

export const createKFactoryMessageInputSchema = z
  .object({
    kind: kfactoryMessageKindSchema,
    body: messageBodySchema,
    sourceUnitId: kfactoryMessageUnitIdSchema.nullable().optional(),
    targetUnitId: kfactoryMessageUnitIdSchema.nullable().optional(),
    replyToMessageId: z.uuid().nullable().optional(),
    documentRevisionId: z.uuid().nullable().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasReplyTarget = value.replyToMessageId !== undefined && value.replyToMessageId !== null;
    if (value.kind === 'reply' && !hasReplyTarget) {
      ctx.addIssue({
        code: 'custom',
        path: ['replyToMessageId'],
        message: 'Reply messages require replyToMessageId',
      });
    }
    if (value.kind !== 'reply' && hasReplyTarget) {
      ctx.addIssue({
        code: 'custom',
        path: ['replyToMessageId'],
        message: 'Only reply messages may set replyToMessageId',
      });
    }
  });
export type CreateKFactoryMessageInput = z.infer<typeof createKFactoryMessageInputSchema>;

export type KFactoryMessageActor = { kind: 'user'; userId: string } | { kind: 'factory' };

export const kfactoryMessageActorSchema: z.ZodType<KFactoryMessageActor> = z.discriminatedUnion(
  'kind',
  [
    z.object({ kind: z.literal('user'), userId: z.string().min(1) }).strict(),
    z.object({ kind: z.literal('factory') }).strict(),
  ]
);

export type KFactoryMessageSummary = {
  id: string;
  taskId: string;
  kind: KFactoryMessageKind;
  actor: KFactoryMessageActor;
  sourceUnitId: string | null;
  targetUnitId: string | null;
  replyToMessageId: string | null;
  threadId: string;
  documentId: string | null;
  documentRevisionId: string | null;
  version: number;
  createdAt: string;
};

const messageSummaryShape = {
  id: z.uuid(),
  taskId: z.uuid(),
  kind: kfactoryMessageKindSchema,
  actor: kfactoryMessageActorSchema,
  sourceUnitId: kfactoryMessageUnitIdSchema.nullable(),
  targetUnitId: kfactoryMessageUnitIdSchema.nullable(),
  replyToMessageId: z.uuid().nullable(),
  threadId: z.uuid(),
  documentId: z.uuid().nullable(),
  documentRevisionId: z.uuid().nullable(),
  version: z.number().int().min(1),
  createdAt: z.iso.datetime(),
};

export const kfactoryMessageSummarySchema: z.ZodType<KFactoryMessageSummary> = z
  .object(messageSummaryShape)
  .strict();

export type KFactoryMessage = KFactoryMessageSummary & { body: string };

export const kfactoryMessageSchema: z.ZodType<KFactoryMessage> = z
  .object({ ...messageSummaryShape, body: messageBodySchema })
  .strict();

export type CreateKFactoryMessageResult =
  | KFactoryIdempotentWriteResult<KFactoryMessageSummary>
  | { status: 'invalid_request' }
  | { status: 'not_found' };

export type ListKFactoryMessagesInput = {
  kind?: KFactoryMessageKind;
  sourceUnitId?: string;
  targetUnitId?: string;
  threadId?: string;
  replyToMessageId?: string;
  openQuestions?: boolean;
  limit?: number;
  cursor?: string | null;
};

export type ListKFactoryMessagesResult =
  | {
      status: 'ok';
      messages: KFactoryMessageSummary[];
      nextCursor: string | null;
    }
  | { status: 'invalid_request' }
  | { status: 'not_found' };

export class KFactoryMessageCursorError extends Error {
  constructor() {
    super('KFactory message cursor is invalid');
  }
}

class KFactoryMessageTaskMissingError extends Error {
  constructor() {
    super('KFactory message task is unavailable');
  }
}

class KFactoryMessageInvalidContextError extends Error {
  constructor() {
    super('KFactory message context is invalid');
  }
}

type MessageQueryExecutor = Pick<KFactoryDatabase, 'select'>;

type MessageTaskContext = {
  taskId: string;
  currentRevisionId: string;
  unitIds: Set<string>;
};

type MessageSummaryRow = {
  id: string;
  taskId: string;
  kind: string;
  actorKind: string;
  actorId: string;
  sourceUnitId: string | null;
  targetUnitId: string | null;
  replyToMessageId: string | null;
  threadId: string;
  documentId: string | null;
  documentRevisionId: string | null;
  version: number;
  createdAt: Date;
};

const messageSummarySelection = {
  id: kfactoryMessages.id,
  taskId: kfactoryMessages.taskId,
  kind: kfactoryMessages.kind,
  actorKind: kfactoryMessages.actorKind,
  actorId: kfactoryMessages.actorId,
  sourceUnitId: kfactoryMessages.sourceUnitId,
  targetUnitId: kfactoryMessages.targetUnitId,
  replyToMessageId: kfactoryMessages.replyToMessageId,
  threadId: kfactoryMessages.threadId,
  documentId: kfactoryMessages.documentId,
  documentRevisionId: kfactoryMessages.documentRevisionId,
  version: kfactoryMessages.version,
  createdAt: kfactoryMessages.createdAt,
};

function toMessageActor(row: { actorKind: string; actorId: string }): KFactoryMessageActor {
  if (row.actorKind === 'user') return { kind: 'user', userId: row.actorId };
  if (row.actorKind === 'factory') return { kind: 'factory' };
  throw new Error('KFactory message actor is unavailable');
}

function toMessageSummary(row: MessageSummaryRow): KFactoryMessageSummary {
  return {
    id: row.id,
    taskId: row.taskId,
    kind: kfactoryMessageKindSchema.parse(row.kind),
    actor: toMessageActor(row),
    sourceUnitId: row.sourceUnitId,
    targetUnitId: row.targetUnitId,
    replyToMessageId: row.replyToMessageId,
    threadId: row.threadId,
    documentId: row.documentId,
    documentRevisionId: row.documentRevisionId,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
  };
}

async function loadMessageTaskContext(
  db: MessageQueryExecutor,
  ownerId: string,
  taskId: string,
  options: { includeUnits?: boolean } = {}
): Promise<MessageTaskContext | null> {
  const [row] = await db
    .select({ id: tasks.id, currentRevisionId: tasks.currentRevisionId })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.ownerId, ownerId)))
    .limit(1);
  if (!row) return null;
  const unitIds = new Set<string>();
  if (options.includeUnits !== false) {
    const unitRows = await db
      .select({ unitId: taskRevisionUnits.unitId })
      .from(taskRevisionUnits)
      .where(eq(taskRevisionUnits.revisionId, row.currentRevisionId));
    for (const unitRow of unitRows) unitIds.add(unitRow.unitId);
  }
  return {
    taskId: row.id,
    currentRevisionId: row.currentRevisionId,
    unitIds,
  };
}

async function lockMessageTaskContext(
  tx: KFactoryTransaction,
  ownerId: string,
  taskId: string
): Promise<MessageTaskContext | null> {
  const [task] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.ownerId, ownerId)))
    .limit(1)
    .for('update');
  if (!task) return null;
  return loadMessageTaskContext(tx, ownerId, taskId);
}

async function findDocumentRevision(
  db: MessageQueryExecutor,
  ownerId: string,
  taskId: string,
  documentRevisionId: string
) {
  const [row] = await db
    .select({ documentId: documentRevisions.documentId })
    .from(documentRevisions)
    .innerJoin(
      documents,
      and(
        eq(documents.id, documentRevisions.documentId),
        eq(documents.taskId, documentRevisions.taskId),
        eq(documents.ownerId, ownerId)
      )
    )
    .where(
      and(
        eq(documentRevisions.id, documentRevisionId),
        eq(documentRevisions.taskId, taskId),
        eq(documentRevisions.documentId, documents.id)
      )
    )
    .limit(1);
  return row ?? null;
}

async function findReplyParent(
  db: MessageQueryExecutor,
  ownerId: string,
  taskId: string,
  replyToMessageId: string
): Promise<{ id: string; threadId: string } | null> {
  const [row] = await db
    .select({ id: kfactoryMessages.id, threadId: kfactoryMessages.threadId })
    .from(kfactoryMessages)
    .where(
      and(
        eq(kfactoryMessages.id, replyToMessageId),
        eq(kfactoryMessages.ownerId, ownerId),
        eq(kfactoryMessages.taskId, taskId)
      )
    )
    .limit(1);
  return row ?? null;
}

async function findThreadRoot(
  db: MessageQueryExecutor,
  ownerId: string,
  taskId: string,
  threadId: string
) {
  const [row] = await db
    .select({ id: kfactoryMessages.id })
    .from(kfactoryMessages)
    .where(
      and(
        eq(kfactoryMessages.id, threadId),
        eq(kfactoryMessages.threadId, threadId),
        eq(kfactoryMessages.ownerId, ownerId),
        eq(kfactoryMessages.taskId, taskId)
      )
    )
    .limit(1);
  return row ?? null;
}

async function findMessageReference(
  db: MessageQueryExecutor,
  ownerId: string,
  taskId: string,
  messageId: string
) {
  const [row] = await db
    .select({ id: kfactoryMessages.id })
    .from(kfactoryMessages)
    .where(
      and(
        eq(kfactoryMessages.id, messageId),
        eq(kfactoryMessages.ownerId, ownerId),
        eq(kfactoryMessages.taskId, taskId)
      )
    )
    .limit(1);
  return row ?? null;
}

export async function listKFactoryMessages(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  input: ListKFactoryMessagesInput = {}
): Promise<ListKFactoryMessagesResult> {
  const parsedLimit = z
    .number()
    .int()
    .min(1)
    .max(MAX_KFACTORY_MESSAGE_LIST_LIMIT)
    .safeParse(input.limit ?? DEFAULT_KFACTORY_MESSAGE_LIST_LIMIT);
  if (!parsedLimit.success) return { status: 'invalid_request' };
  if (input.kind !== undefined && !kfactoryMessageKindSchema.safeParse(input.kind).success) {
    return { status: 'invalid_request' };
  }
  if (
    input.sourceUnitId !== undefined &&
    !kfactoryMessageUnitIdSchema.safeParse(input.sourceUnitId).success
  ) {
    return { status: 'invalid_request' };
  }
  if (
    input.targetUnitId !== undefined &&
    !kfactoryMessageUnitIdSchema.safeParse(input.targetUnitId).success
  ) {
    return { status: 'invalid_request' };
  }
  if (input.threadId !== undefined && !z.uuid().safeParse(input.threadId).success) {
    return { status: 'invalid_request' };
  }
  if (input.replyToMessageId !== undefined && !z.uuid().safeParse(input.replyToMessageId).success) {
    return { status: 'invalid_request' };
  }
  if (input.openQuestions !== undefined && typeof input.openQuestions !== 'boolean') {
    return { status: 'invalid_request' };
  }

  const conditions: SQL[] = [
    eq(kfactoryMessages.ownerId, ownerId),
    eq(kfactoryMessages.taskId, taskId),
  ];
  if (input.kind !== undefined) conditions.push(eq(kfactoryMessages.kind, input.kind));
  if (input.sourceUnitId !== undefined) {
    conditions.push(eq(kfactoryMessages.sourceUnitId, input.sourceUnitId));
  }
  if (input.targetUnitId !== undefined) {
    conditions.push(eq(kfactoryMessages.targetUnitId, input.targetUnitId));
  }
  if (input.threadId !== undefined) {
    conditions.push(eq(kfactoryMessages.threadId, input.threadId));
  }
  if (input.replyToMessageId !== undefined) {
    conditions.push(eq(kfactoryMessages.replyToMessageId, input.replyToMessageId));
  }
  if (input.openQuestions === true) {
    conditions.push(
      sql`${kfactoryMessages.kind} = 'question' and not exists (
        select 1
        from ${kfactoryMessages} reply
        where reply.owner_id = ${kfactoryMessages.ownerId}
          and reply.task_id = ${kfactoryMessages.taskId}
          and reply.thread_id = ${kfactoryMessages.id}
          and reply.id <> ${kfactoryMessages.id}
      )`
    );
  }
  const baseWhere = and(...conditions);

  const needsUnits = input.sourceUnitId !== undefined || input.targetUnitId !== undefined;
  const parsedCursor =
    input.cursor !== undefined && input.cursor !== null ? z.uuid().safeParse(input.cursor) : null;
  const cursorId = parsedCursor?.success === true ? parsedCursor.data : null;
  const contextPromise = loadMessageTaskContext(db, ownerId, taskId, { includeUnits: needsUnits });
  const threadRootPromise =
    input.threadId !== undefined
      ? findThreadRoot(db, ownerId, taskId, input.threadId)
      : Promise.resolve(null);
  const messageReferencePromise =
    input.replyToMessageId !== undefined
      ? findMessageReference(db, ownerId, taskId, input.replyToMessageId)
      : Promise.resolve(null);
  const cursorAnchorPromise =
    cursorId !== null
      ? db
          .select({ sequence: kfactoryMessages.sequence })
          .from(kfactoryMessages)
          .where(and(baseWhere, eq(kfactoryMessages.id, cursorId)))
          .limit(1)
          .then(([anchor]) => anchor ?? null)
      : Promise.resolve(null);

  const [context, root, reference, anchor] = await Promise.all([
    contextPromise,
    threadRootPromise,
    messageReferencePromise,
    cursorAnchorPromise,
  ]);
  if (!context) return { status: 'not_found' };
  if (input.sourceUnitId !== undefined && !context.unitIds.has(input.sourceUnitId)) {
    return { status: 'not_found' };
  }
  if (input.targetUnitId !== undefined && !context.unitIds.has(input.targetUnitId)) {
    return { status: 'not_found' };
  }
  if (input.threadId !== undefined && !root) return { status: 'not_found' };
  if (input.replyToMessageId !== undefined && !reference) return { status: 'not_found' };

  let cursorFilter: SQL | undefined;
  if (parsedCursor !== null) {
    if (!parsedCursor.success) throw new KFactoryMessageCursorError();
    if (!anchor) throw new KFactoryMessageCursorError();
    cursorFilter = sql`${kfactoryMessages.sequence} > ${anchor.sequence}`;
  }

  const rows = await db
    .select(messageSummarySelection)
    .from(kfactoryMessages)
    .where(and(baseWhere, cursorFilter))
    .orderBy(asc(kfactoryMessages.sequence))
    .limit(parsedLimit.data + 1);

  const page = rows.slice(0, parsedLimit.data);
  const nextCursor = rows.length > parsedLimit.data ? (page.at(-1)?.id ?? null) : null;
  return {
    status: 'ok',
    messages: page.map(toMessageSummary),
    nextCursor,
  };
}

export async function getKFactoryMessage(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  taskId: string,
  messageId: string
): Promise<KFactoryMessage | null> {
  const [row] = await db
    .select({
      ...messageSummarySelection,
      bodyContentId: kfactoryMessages.bodyContentId,
    })
    .from(kfactoryMessages)
    .innerJoin(tasks, and(eq(tasks.id, kfactoryMessages.taskId), eq(tasks.ownerId, ownerId)))
    .where(
      and(
        eq(kfactoryMessages.id, messageId),
        eq(kfactoryMessages.ownerId, ownerId),
        eq(kfactoryMessages.taskId, taskId)
      )
    )
    .limit(1);
  if (!row) return null;
  const stream = await readKFactoryContent(db, store, ownerId, row.bodyContentId);
  if (!stream) throw new Error('KFactory message content is unavailable');
  const body = await readMessageTextStream(stream);
  return { ...toMessageSummary(row), body };
}

async function validateMessageContext(
  db: MessageQueryExecutor,
  input: {
    ownerId: string;
    taskId: string;
    sourceUnitId: string | null;
    targetUnitId: string | null;
    replyToMessageId: string | null;
    documentRevisionId: string | null;
    context: MessageTaskContext;
  }
) {
  if (input.sourceUnitId !== null && !input.context.unitIds.has(input.sourceUnitId)) {
    throw new KFactoryMessageInvalidContextError();
  }
  if (input.targetUnitId !== null && !input.context.unitIds.has(input.targetUnitId)) {
    throw new KFactoryMessageInvalidContextError();
  }
  let threadId: string | null = null;
  if (input.replyToMessageId !== null) {
    const parent = await findReplyParent(db, input.ownerId, input.taskId, input.replyToMessageId);
    if (!parent) throw new KFactoryMessageInvalidContextError();
    threadId = parent.threadId;
  }
  let documentId: string | null = null;
  if (input.documentRevisionId !== null) {
    const revision = await findDocumentRevision(
      db,
      input.ownerId,
      input.taskId,
      input.documentRevisionId
    );
    if (!revision) throw new KFactoryMessageInvalidContextError();
    documentId = revision.documentId;
  }
  return { threadId, documentId };
}

export async function createKFactoryMessage(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  input: {
    ownerId: string;
    actorUserId?: string;
    taskId: string;
    idempotencyKey: string;
    input: CreateKFactoryMessageInput;
  }
): Promise<CreateKFactoryMessageResult> {
  const actorUserId = resolveKFactoryActorUserId(input);
  const sourceUnitId = input.input.sourceUnitId ?? null;
  const targetUnitId = input.input.targetUnitId ?? null;
  const replyToMessageId = input.input.replyToMessageId ?? null;
  const documentRevisionId = input.input.documentRevisionId ?? null;
  const request = {
    taskId: input.taskId,
    kind: input.input.kind,
    body: input.input.body,
    sourceUnitId,
    targetUnitId,
    replyToMessageId,
    documentRevisionId,
  };
  const idempotency = {
    db,
    ownerId: input.ownerId,
    actorId: actorUserId,
    scope: 'messages.create',
    key: input.idempotencyKey,
    request,
    storedResponseSchema: kfactoryMessageSummarySchema,
  };
  const preflight = await checkKFactoryIdempotentWrite(idempotency);
  if (preflight.status === 'replayed') return preflight;
  if (preflight.status === 'conflict') return preflight;

  const context = await loadMessageTaskContext(db, input.ownerId, input.taskId);
  if (!context) return { status: 'not_found' };
  try {
    await validateMessageContext(db, {
      ownerId: input.ownerId,
      taskId: input.taskId,
      sourceUnitId,
      targetUnitId,
      replyToMessageId,
      documentRevisionId,
      context,
    });
  } catch (error) {
    if (error instanceof KFactoryMessageInvalidContextError) {
      return { status: 'invalid_request' };
    }
    throw error;
  }

  const [contentId] = await stageKFactoryContentBatch(db, store, input.ownerId, [input.input.body]);
  if (!contentId) throw new Error('KFactory message content was not staged');

  try {
    const result = await runKFactoryIdempotentWrite({
      ...idempotency,
      responseSchema: kfactoryMessageSummarySchema,
      write: async tx => {
        const lockedContext = await lockMessageTaskContext(tx, input.ownerId, input.taskId);
        if (!lockedContext) throw new KFactoryMessageTaskMissingError();
        const { threadId, documentId } = await validateMessageContext(tx, {
          ownerId: input.ownerId,
          taskId: input.taskId,
          sourceUnitId,
          targetUnitId,
          replyToMessageId,
          documentRevisionId,
          context: lockedContext,
        });
        const messageId = randomUUID();
        const now = new Date();
        await publishKFactoryContent(tx, input.ownerId, contentId);
        await tx.insert(kfactoryMessages).values({
          id: messageId,
          ownerId: input.ownerId,
          taskId: input.taskId,
          kind: input.input.kind,
          actorKind: 'user',
          actorId: actorUserId,
          sourceUnitId,
          targetUnitId,
          replyToMessageId,
          threadId: threadId ?? messageId,
          documentId,
          documentRevisionId,
          bodyContentId: contentId,
          version: 1,
          createdAt: now,
        });
        await appendKFactoryJournalEntry(tx, {
          ownerId: input.ownerId,
          actor: { kind: 'user', userId: actorUserId },
          action: 'create_message',
          target: `message:${messageId}`,
          outcome: 'accepted',
          taskId: input.taskId,
          documentId,
          documentRevisionId,
          version: 1,
        });
        return toMessageSummary({
          id: messageId,
          taskId: input.taskId,
          kind: input.input.kind,
          actorKind: 'user',
          actorId: actorUserId,
          sourceUnitId,
          targetUnitId,
          replyToMessageId,
          threadId: threadId ?? messageId,
          documentId,
          documentRevisionId,
          version: 1,
          createdAt: now,
        });
      },
    });
    if (result.status !== 'applied') {
      await discardPendingKFactoryContent(db, store, input.ownerId, [contentId]);
    }
    return result;
  } catch (error) {
    await discardPendingKFactoryContent(db, store, input.ownerId, [contentId]);
    if (error instanceof KFactoryMessageInvalidContextError) {
      return { status: 'invalid_request' };
    }
    if (error instanceof KFactoryMessageTaskMissingError) {
      return { status: 'not_found' };
    }
    throw error;
  }
}
