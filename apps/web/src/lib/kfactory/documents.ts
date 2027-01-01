import { and, asc, eq, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getUniqueViolationConstraint } from '@/lib/db-errors';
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
import { contentVersions, documentRevisions, documents, taskRevisionMilestones } from './schema';
import {
  kfactoryTaskRevisionContainsUnits,
  loadKFactoryTaskContext,
  loadKFactoryTaskRevisionContext,
  loadKFactoryTaskRevisionWorkflow,
  loadKFactoryTaskWorkflowPin,
  lockKFactoryTaskContext,
  lockKFactoryTaskRow,
} from './task-context';
import { stableIdSchema } from './tasks';
import { kfactoryWorkflowNameSchema } from './workflows';

export const MAX_KFACTORY_DOCUMENT_REQUEST_BYTES = 2 * 1024 * 1024;
export const MAX_KFACTORY_DOCUMENT_CONTENT_CHARS = 1_000_000;
export const MAX_KFACTORY_DOCUMENT_NAME_CHARS = 200;
export const MAX_KFACTORY_DOCUMENT_NAME_SEGMENTS = 10;
export const MAX_KFACTORY_DOCUMENT_NAME_SEGMENT_CHARS = 100;
export const MAX_KFACTORY_DOCUMENT_MEDIA_TYPE_CHARS = 100;
export const MAX_KFACTORY_DOCUMENTS_PER_TASK = 1000;
export const MAX_KFACTORY_DOCUMENTS_PER_UNIT = 50;
export const MAX_KFACTORY_DOCUMENT_LIST_LIMIT = 100;
export const MAX_KFACTORY_DOCUMENT_IMAGE_BYTES = 750_000;
export const DEFAULT_KFACTORY_DOCUMENT_MEDIA_TYPE = 'text/plain';

const documentNameSegmentPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const textMediaTypePattern =
  /^(?:text\/[a-z0-9][a-z0-9.+-]*|application\/(?:json|xml|toml|yaml|x-yaml|[a-z0-9][a-z0-9.+-]*\+(?:json|xml)))$/;
const imageMediaTypePattern = /^image\/(?:png|jpeg|gif|webp|avif)$/;
const base64ContentPattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function isKFactoryImageMediaType(mediaType: string) {
  return imageMediaTypePattern.test(mediaType);
}

function decodedBase64Bytes(value: string) {
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

function isSupportedImageContent(value: string) {
  if (value.length === 0 || value.length % 4 !== 0) return false;
  if (!base64ContentPattern.test(value)) return false;
  const bytes = decodedBase64Bytes(value);
  return bytes > 0 && bytes <= MAX_KFACTORY_DOCUMENT_IMAGE_BYTES;
}

export function isSupportedKFactoryDocumentContentForMediaType(mediaType: string, content: string) {
  return isKFactoryImageMediaType(mediaType)
    ? isSupportedImageContent(content)
    : isSupportedDocumentContent(content);
}

function isValidDocumentName(value: string) {
  if (value.length < 1 || value.length > MAX_KFACTORY_DOCUMENT_NAME_CHARS) return false;
  const segments = value.split('/');
  if (segments.length < 1 || segments.length > MAX_KFACTORY_DOCUMENT_NAME_SEGMENTS) return false;
  return segments.every(
    segment =>
      segment.length >= 1 &&
      segment.length <= MAX_KFACTORY_DOCUMENT_NAME_SEGMENT_CHARS &&
      documentNameSegmentPattern.test(segment)
  );
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function isSupportedDocumentContent(value: string) {
  if (value.includes('\u0000')) return false;
  try {
    return utf8Decoder.decode(utf8Encoder.encode(value)) === value;
  } catch {
    return false;
  }
}

async function readDocumentTextStream(stream: ReadableStream<Uint8Array>) {
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  return utf8Decoder.decode(bytes);
}

function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

const documentNameSchema = z
  .string()
  .refine(isValidDocumentName, 'Document names must be safe logical paths');
export const kfactoryDocumentUnitIdSchema = stableIdSchema;
const documentMediaTypeSchema = z
  .string()
  .min(1)
  .max(MAX_KFACTORY_DOCUMENT_MEDIA_TYPE_CHARS)
  .refine(
    value => textMediaTypePattern.test(value) || imageMediaTypePattern.test(value),
    'Document media types must be supported UTF-8 text or image types'
  );
const documentContentSchema = z
  .string()
  .min(1)
  .max(MAX_KFACTORY_DOCUMENT_CONTENT_CHARS)
  .refine(isSupportedDocumentContent, 'Document content must be UTF-8 text without NUL bytes');

export const kfactoryDocumentListStatusSchema = z.enum(['active', 'retired', 'all']);
export type KFactoryDocumentListStatus = z.infer<typeof kfactoryDocumentListStatusSchema>;

export const createKFactoryDocumentInputSchema = z
  .object({
    name: documentNameSchema,
    unitId: stableIdSchema.nullish(),
    milestoneId: stableIdSchema.nullish(),
    role: kfactoryWorkflowNameSchema.nullable().optional(),
    mediaType: documentMediaTypeSchema.optional(),
    content: documentContentSchema,
  })
  .strict()
  .refine(input => input.unitId == null || input.milestoneId == null)
  .superRefine((input, ctx) => {
    const mediaType = input.mediaType ?? DEFAULT_KFACTORY_DOCUMENT_MEDIA_TYPE;
    if (!isSupportedKFactoryDocumentContentForMediaType(mediaType, input.content)) {
      ctx.addIssue({
        code: 'custom',
        path: ['content'],
        message: 'Image document content must be base64 data within the image size limit',
      });
    }
  });
export type CreateKFactoryDocumentInput = z.infer<typeof createKFactoryDocumentInputSchema>;

export const reviseKFactoryDocumentInputSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    content: documentContentSchema,
    mediaType: documentMediaTypeSchema.optional(),
    role: kfactoryWorkflowNameSchema.nullable().optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    if (
      input.mediaType !== undefined &&
      !isSupportedKFactoryDocumentContentForMediaType(input.mediaType, input.content)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['content'],
        message: 'Image document content must be base64 data within the image size limit',
      });
    }
  });
export type ReviseKFactoryDocumentInput = z.infer<typeof reviseKFactoryDocumentInputSchema>;

export const retireKFactoryDocumentInputSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
  })
  .strict();
export type RetireKFactoryDocumentInput = z.infer<typeof retireKFactoryDocumentInputSchema>;

export type KFactoryDocumentRevisionSummary = {
  id: string;
  version: number;
  role: string | null;
  mediaType: string;
  createdBy: string;
  createdAt: string;
};

export const kfactoryDocumentRevisionSummarySchema: z.ZodType<KFactoryDocumentRevisionSummary> = z
  .object({
    id: z.uuid(),
    version: z.number().int().min(1),
    role: kfactoryWorkflowNameSchema.nullable(),
    mediaType: documentMediaTypeSchema,
    createdBy: z.string().min(1),
    createdAt: z.iso.datetime(),
  })
  .strict();

export type KFactoryDocumentSummary = {
  id: string;
  taskId: string;
  scope: 'task' | 'unit' | 'milestone';
  unitId: string | null;
  milestoneId?: string;
  name: string;
  version: number;
  currentRevision: KFactoryDocumentRevisionSummary;
  retiredAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export const kfactoryDocumentSummarySchema: z.ZodType<KFactoryDocumentSummary> = z
  .object({
    id: z.uuid(),
    taskId: z.uuid(),
    scope: z.enum(['task', 'unit', 'milestone']),
    unitId: stableIdSchema.nullable(),
    milestoneId: stableIdSchema.optional(),
    name: documentNameSchema,
    version: z.number().int().min(1),
    currentRevision: kfactoryDocumentRevisionSummarySchema,
    retiredAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict()
  .refine(summary => {
    if (summary.scope === 'milestone')
      return summary.unitId === null && summary.milestoneId !== undefined;
    return (
      summary.milestoneId === undefined &&
      summary.scope === (summary.unitId === null ? 'task' : 'unit')
    );
  });

export type KFactoryDocument = KFactoryDocumentSummary & {
  revisions: KFactoryDocumentRevisionSummary[];
  content: string;
};

export type KFactoryDocumentRevision = {
  id: string;
  documentId: string;
  taskId: string;
  version: number;
  role: string | null;
  mediaType: string;
  content: string;
  createdBy: string;
  createdAt: string;
};

export const kfactoryDocumentRevisionSchema: z.ZodType<KFactoryDocumentRevision> = z
  .object({
    id: z.uuid(),
    documentId: z.uuid(),
    taskId: z.uuid(),
    version: z.number().int().min(1),
    role: kfactoryWorkflowNameSchema.nullable(),
    mediaType: documentMediaTypeSchema,
    content: documentContentSchema,
    createdBy: z.string().min(1),
    createdAt: z.iso.datetime(),
  })
  .strict();

export type KFactoryDocumentDownload = {
  stream: ReadableStream<Uint8Array>;
  fileName: string;
  mediaType: string;
};

export type KFactoryDocumentDownloadMetadata = {
  fileName: string;
  mediaType: string;
};

export type CreateKFactoryDocumentResult =
  | KFactoryIdempotentWriteResult<KFactoryDocumentSummary>
  | { status: 'invalid_request' }
  | { status: 'not_found' }
  | { status: 'name_conflict' }
  | { status: 'limit_reached' };

export type ReviseKFactoryDocumentResult =
  | KFactoryIdempotentWriteResult<KFactoryDocumentSummary>
  | { status: 'invalid_request' }
  | { status: 'not_found' }
  | { status: 'stale_version' }
  | { status: 'document_retired' };

export type RetireKFactoryDocumentResult =
  | KFactoryIdempotentWriteResult<KFactoryDocumentSummary>
  | { status: 'not_found' }
  | { status: 'stale_version' }
  | { status: 'document_retired' };

export const listKFactoryDocumentsInputSchema = z
  .object({
    unitId: stableIdSchema.optional(),
    milestoneId: stableIdSchema.optional(),
    role: kfactoryWorkflowNameSchema.optional(),
    status: kfactoryDocumentListStatusSchema.optional(),
    limit: z.number().int().min(1).max(MAX_KFACTORY_DOCUMENT_LIST_LIMIT).optional(),
    cursor: z.string().nullish(),
  })
  .refine(input => input.unitId === undefined || input.milestoneId === undefined);
export type ListKFactoryDocumentsInput = z.infer<typeof listKFactoryDocumentsInputSchema>;

export type ListKFactoryDocumentsResult =
  | { status: 'ok'; documents: KFactoryDocumentSummary[]; nextCursor: string | null }
  | { status: 'invalid_request' }
  | { status: 'not_found' };

export class KFactoryDocumentCursorError extends Error {
  constructor() {
    super('KFactory document cursor is invalid');
  }
}

class KFactoryDocumentStaleError extends Error {
  constructor() {
    super('KFactory document version is stale');
  }
}

class KFactoryDocumentNameConflictError extends Error {
  constructor() {
    super('KFactory document name is already used');
  }
}

class KFactoryDocumentLimitError extends Error {
  constructor() {
    super('KFactory document limit is reached');
  }
}

class KFactoryDocumentTaskMissingError extends Error {
  constructor() {
    super('KFactory document task is unavailable');
  }
}

class KFactoryDocumentInvalidContextError extends Error {
  constructor() {
    super('KFactory document context is invalid');
  }
}

type DocumentSummaryRow = {
  id: string;
  taskId: string;
  unitId: string | null;
  milestoneId: string | null;
  name: string;
  version: number;
  retiredAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  revisionId: string;
  revisionVersion: number;
  revisionRole: string | null;
  revisionMediaType: string;
  revisionCreatedBy: string;
  revisionCreatedAt: Date;
};

function toDocumentSummary(row: DocumentSummaryRow): KFactoryDocumentSummary {
  return {
    id: row.id,
    taskId: row.taskId,
    scope: row.milestoneId !== null ? 'milestone' : row.unitId === null ? 'task' : 'unit',
    unitId: row.unitId,
    ...(row.milestoneId !== null ? { milestoneId: row.milestoneId } : {}),
    name: row.name,
    version: row.version,
    currentRevision: {
      id: row.revisionId,
      version: row.revisionVersion,
      role: row.revisionRole,
      mediaType: row.revisionMediaType,
      createdBy: row.revisionCreatedBy,
      createdAt: row.revisionCreatedAt.toISOString(),
    },
    retiredAt: row.retiredAt === null ? null : row.retiredAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const currentRevisionJoin = and(
  eq(documentRevisions.id, documents.currentRevisionId),
  eq(documentRevisions.documentId, documents.id),
  eq(documentRevisions.taskId, documents.taskId)
);

const documentSelection = {
  id: documents.id,
  taskId: documents.taskId,
  unitId: documents.unitId,
  milestoneId: documents.milestoneId,
  name: documents.name,
  version: documents.version,
  retiredAt: documents.retiredAt,
  createdAt: documents.createdAt,
  updatedAt: documents.updatedAt,
};

const documentSummarySelection = {
  ...documentSelection,
  revisionId: documentRevisions.id,
  revisionVersion: documentRevisions.version,
  revisionRole: documentRevisions.role,
  revisionMediaType: documentRevisions.mediaType,
  revisionCreatedBy: documentRevisions.createdBy,
  revisionCreatedAt: documentRevisions.createdAt,
};

type DocumentQueryExecutor = Pick<KFactoryDatabase, 'select'>;

async function documentScopeExists(
  db: DocumentQueryExecutor,
  context: { currentRevisionId: string; unitIds?: ReadonlySet<string> },
  { unitId, milestoneId }: { unitId?: string | null; milestoneId?: string | null }
) {
  if (unitId != null) {
    if (milestoneId != null) return false;
    if (context.unitIds !== undefined) return context.unitIds.has(unitId);
    return kfactoryTaskRevisionContainsUnits(db, context.currentRevisionId, [unitId]);
  }
  if (milestoneId == null) return true;
  const [milestone] = await db
    .select({ id: taskRevisionMilestones.milestoneId })
    .from(taskRevisionMilestones)
    .where(
      and(
        eq(taskRevisionMilestones.revisionId, context.currentRevisionId),
        eq(taskRevisionMilestones.milestoneId, milestoneId)
      )
    );
  return milestone !== undefined;
}

async function findDocumentNameMatch(
  db: DocumentQueryExecutor,
  input: {
    ownerId: string;
    taskId: string;
    unitId: string | null;
    milestoneId: string | null;
    name: string;
  }
) {
  const [row] = await db
    .select({ id: documents.id })
    .from(documents)
    .where(
      and(
        eq(documents.ownerId, input.ownerId),
        eq(documents.taskId, input.taskId),
        input.unitId === null ? isNull(documents.unitId) : eq(documents.unitId, input.unitId),
        input.milestoneId === null
          ? isNull(documents.milestoneId)
          : eq(documents.milestoneId, input.milestoneId),
        eq(documents.name, input.name)
      )
    )
    .limit(1);
  return row ?? null;
}

async function documentLimitReached(
  db: DocumentQueryExecutor,
  input: { ownerId: string; taskId: string; unitId: string | null }
) {
  const [taskCount] = await db
    .select({ value: sql<number>`count(*)::int` })
    .from(documents)
    .where(and(eq(documents.ownerId, input.ownerId), eq(documents.taskId, input.taskId)));
  if (Number(taskCount?.value ?? 0) >= MAX_KFACTORY_DOCUMENTS_PER_TASK) return true;
  if (input.unitId === null) return false;
  const [unitCount] = await db
    .select({ value: sql<number>`count(*)::int` })
    .from(documents)
    .where(
      and(
        eq(documents.ownerId, input.ownerId),
        eq(documents.taskId, input.taskId),
        eq(documents.unitId, input.unitId)
      )
    );
  return Number(unitCount?.value ?? 0) >= MAX_KFACTORY_DOCUMENTS_PER_UNIT;
}

type DocumentState = {
  summary: KFactoryDocumentSummary;
  contentId: string;
};

async function loadDocumentState(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  documentId: string
): Promise<DocumentState | null> {
  const [row] = await db
    .select({ ...documentSummarySelection, contentId: documentRevisions.contentId })
    .from(documents)
    .innerJoin(documentRevisions, currentRevisionJoin)
    .where(
      and(
        eq(documents.id, documentId),
        eq(documents.ownerId, ownerId),
        eq(documents.taskId, taskId)
      )
    )
    .limit(1);
  if (!row) return null;
  return { summary: toDocumentSummary(row), contentId: row.contentId };
}

type DocumentDetailState = {
  summary: KFactoryDocumentSummary;
  contentObjectKey: string | null;
};

async function loadDocumentDetailState(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  documentId: string
): Promise<DocumentDetailState | null> {
  const [row] = await db
    .select({
      ...documentSummarySelection,
      contentObjectKey: contentVersions.objectKey,
    })
    .from(documents)
    .innerJoin(documentRevisions, currentRevisionJoin)
    .leftJoin(
      contentVersions,
      and(
        eq(contentVersions.id, documentRevisions.contentId),
        eq(contentVersions.ownerId, ownerId),
        eq(contentVersions.state, 'ready')
      )
    )
    .where(
      and(
        eq(documents.id, documentId),
        eq(documents.ownerId, ownerId),
        eq(documents.taskId, taskId)
      )
    )
    .limit(1);
  if (!row) return null;
  return { summary: toDocumentSummary(row), contentObjectKey: row.contentObjectKey };
}

function mapRevisionSummary(row: {
  id: string;
  version: number;
  role: string | null;
  mediaType: string;
  createdBy: string;
  createdAt: Date;
}): KFactoryDocumentRevisionSummary {
  return {
    id: row.id,
    version: row.version,
    role: row.role,
    mediaType: row.mediaType,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
  };
}

function isDocumentNameConstraint(error: unknown) {
  const constraint = getUniqueViolationConstraint(error);
  return (
    constraint === 'factory_documents_task_name_unique' ||
    constraint === 'factory_documents_milestone_name_unique' ||
    constraint === 'factory_documents_unit_name_unique'
  );
}

async function appendDocumentJournal(input: {
  tx: KFactoryTransaction;
  ownerId: string;
  actorUserId: string;
  action: 'create_document' | 'revise_document' | 'retire_document';
  taskId: string;
  documentId: string;
  documentRevisionId: string | null;
  version: number;
}) {
  await appendKFactoryJournalEntry(input.tx, {
    ownerId: input.ownerId,
    actor: { kind: 'user', userId: input.actorUserId },
    action: input.action,
    target: `document:${input.documentId}`,
    outcome: 'accepted',
    taskId: input.taskId,
    documentId: input.documentId,
    documentRevisionId: input.documentRevisionId,
    version: input.version,
  });
}

export async function listKFactoryDocuments(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  input: ListKFactoryDocumentsInput = {}
): Promise<ListKFactoryDocumentsResult> {
  if (!listKFactoryDocumentsInputSchema.safeParse(input).success)
    return { status: 'invalid_request' };
  const status = input.status ?? 'active';
  const limit = input.limit ?? 20;
  const context = await loadKFactoryTaskRevisionContext(db, ownerId, taskId);
  if (!context || !(await documentScopeExists(db, context, input))) {
    return { status: 'not_found' };
  }

  const baseWhere = and(
    eq(documents.ownerId, ownerId),
    eq(documents.taskId, taskId),
    input.unitId !== undefined ? eq(documents.unitId, input.unitId) : undefined,
    input.milestoneId !== undefined ? eq(documents.milestoneId, input.milestoneId) : undefined,
    input.role !== undefined ? eq(documentRevisions.role, input.role) : undefined,
    status === 'active'
      ? isNull(documents.retiredAt)
      : status === 'retired'
        ? isNotNull(documents.retiredAt)
        : undefined
  );

  let cursorFilter: SQL | undefined;
  if (input.cursor !== undefined && input.cursor !== null) {
    const parsedCursor = z.uuid().safeParse(input.cursor);
    if (!parsedCursor.success) throw new KFactoryDocumentCursorError();
    const [anchor] = await db
      .select({ name: documents.name, id: documents.id })
      .from(documents)
      .innerJoin(documentRevisions, currentRevisionJoin)
      .where(and(baseWhere, eq(documents.id, parsedCursor.data)))
      .limit(1);
    if (!anchor) throw new KFactoryDocumentCursorError();
    cursorFilter = sql`(${documents.name}, ${documents.id}) > (${anchor.name}, ${anchor.id})`;
  }

  const rows = await db
    .select(documentSummarySelection)
    .from(documents)
    .innerJoin(documentRevisions, currentRevisionJoin)
    .where(and(baseWhere, cursorFilter))
    .orderBy(asc(documents.name), asc(documents.id))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const nextCursor = rows.length > limit ? (page.at(-1)?.id ?? null) : null;
  return {
    status: 'ok',
    documents: page.map(toDocumentSummary),
    nextCursor,
  };
}

export async function getKFactoryDocument(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  taskId: string,
  documentId: string
): Promise<KFactoryDocument | null> {
  const current = await loadDocumentDetailState(db, ownerId, taskId, documentId);
  if (!current) return null;
  if (current.contentObjectKey === null) {
    throw new Error('KFactory document content is unavailable');
  }
  const revisionPromise = db
    .select({
      id: documentRevisions.id,
      version: documentRevisions.version,
      role: documentRevisions.role,
      mediaType: documentRevisions.mediaType,
      createdBy: documentRevisions.createdBy,
      createdAt: documentRevisions.createdAt,
    })
    .from(documentRevisions)
    .where(and(eq(documentRevisions.documentId, documentId), eq(documentRevisions.taskId, taskId)))
    .orderBy(asc(documentRevisions.version));
  const streamPromise = store.get(current.contentObjectKey);
  let acquiredStream: ReadableStream<Uint8Array> | null | undefined;
  const trackedStreamPromise = streamPromise.then(value => {
    acquiredStream = value;
    return value;
  });
  let revisionRows: Awaited<typeof revisionPromise>;
  let stream: ReadableStream<Uint8Array> | null;
  try {
    [revisionRows, stream] = await Promise.all([revisionPromise, trackedStreamPromise]);
  } catch (error) {
    if (acquiredStream) {
      await acquiredStream.cancel().catch(() => {});
    } else {
      void trackedStreamPromise.then(
        value => value?.cancel().catch(() => {}),
        () => {}
      );
    }
    throw error;
  }
  if (!stream) throw new Error('KFactory document content is unavailable');
  const content = await readDocumentTextStream(stream);
  return {
    ...current.summary,
    revisions: revisionRows.map(mapRevisionSummary),
    content,
  };
}

export async function readKFactoryDocumentRevision(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  taskId: string,
  documentId: string,
  revisionId: string
): Promise<KFactoryDocumentRevision | null> {
  const [row] = await db
    .select({
      id: documentRevisions.id,
      documentId: documentRevisions.documentId,
      taskId: documentRevisions.taskId,
      version: documentRevisions.version,
      role: documentRevisions.role,
      mediaType: documentRevisions.mediaType,
      contentId: documentRevisions.contentId,
      createdBy: documentRevisions.createdBy,
      createdAt: documentRevisions.createdAt,
    })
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
        eq(documentRevisions.id, revisionId),
        eq(documentRevisions.documentId, documentId),
        eq(documentRevisions.taskId, taskId),
        eq(documents.id, documentId),
        eq(documents.taskId, taskId)
      )
    )
    .limit(1);
  if (!row) return null;
  const stream = await readKFactoryContent(db, store, ownerId, row.contentId);
  if (!stream) throw new Error('KFactory document content is unavailable');
  const content = await readDocumentTextStream(stream);
  return {
    id: row.id,
    documentId: row.documentId,
    taskId: row.taskId,
    version: row.version,
    role: row.role,
    mediaType: row.mediaType,
    content,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function getKFactoryDocumentRevisionDownloadMetadata(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  documentId: string,
  revisionId: string
): Promise<KFactoryDocumentDownloadMetadata | null> {
  const [row] = await db
    .select({
      mediaType: documentRevisions.mediaType,
      name: documents.name,
    })
    .from(documentRevisions)
    .innerJoin(
      documents,
      and(
        eq(documents.id, documentRevisions.documentId),
        eq(documents.taskId, documentRevisions.taskId),
        eq(documents.ownerId, ownerId)
      )
    )
    .innerJoin(
      contentVersions,
      and(
        eq(contentVersions.id, documentRevisions.contentId),
        eq(contentVersions.ownerId, ownerId),
        eq(contentVersions.state, 'ready')
      )
    )
    .where(
      and(
        eq(documentRevisions.id, revisionId),
        eq(documentRevisions.documentId, documentId),
        eq(documentRevisions.taskId, taskId),
        eq(documents.id, documentId),
        eq(documents.taskId, taskId)
      )
    )
    .limit(1);
  if (!row) return null;
  const fileName = row.name.split('/').at(-1) ?? 'document.txt';
  return { fileName, mediaType: row.mediaType };
}

export async function downloadKFactoryDocumentRevision(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  taskId: string,
  documentId: string,
  revisionId: string
): Promise<KFactoryDocumentDownload | null> {
  const [row] = await db
    .select({
      contentId: documentRevisions.contentId,
      mediaType: documentRevisions.mediaType,
      name: documents.name,
    })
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
        eq(documentRevisions.id, revisionId),
        eq(documentRevisions.documentId, documentId),
        eq(documentRevisions.taskId, taskId),
        eq(documents.id, documentId),
        eq(documents.taskId, taskId)
      )
    )
    .limit(1);
  if (!row) return null;
  const stream = await readKFactoryContent(db, store, ownerId, row.contentId);
  if (!stream) return null;
  const fileName = row.name.split('/').at(-1) ?? 'document.txt';
  if (!isKFactoryImageMediaType(row.mediaType)) {
    return { stream, fileName, mediaType: row.mediaType };
  }
  const encoded = await readDocumentTextStream(stream);
  return {
    stream: bytesStream(new Uint8Array(Buffer.from(encoded, 'base64'))),
    fileName,
    mediaType: row.mediaType,
  };
}

export async function createKFactoryDocument(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  input: {
    ownerId: string;
    actorUserId?: string;
    taskId: string;
    idempotencyKey: string;
    input: CreateKFactoryDocumentInput;
  }
): Promise<CreateKFactoryDocumentResult> {
  const actorUserId = resolveKFactoryActorUserId(input);
  const unitId = input.input.unitId ?? null;
  const milestoneId = input.input.milestoneId ?? null;
  const identity = {
    ownerId: input.ownerId,
    taskId: input.taskId,
    unitId,
    milestoneId,
    name: input.input.name,
  };
  const role = input.input.role ?? null;
  const mediaType = input.input.mediaType ?? DEFAULT_KFACTORY_DOCUMENT_MEDIA_TYPE;
  if (!isSupportedKFactoryDocumentContentForMediaType(mediaType, input.input.content)) {
    return { status: 'invalid_request' };
  }
  const request = {
    taskId: input.taskId,
    name: input.input.name,
    unitId,
    ...(milestoneId !== null ? { milestoneId } : {}),
    role,
    mediaType,
    content: input.input.content,
  };
  const idempotency = {
    db,
    ownerId: input.ownerId,
    actorId: actorUserId,
    scope: 'documents.create',
    key: input.idempotencyKey,
    request,
    storedResponseSchema: kfactoryDocumentSummarySchema,
  };
  const preflight = await checkKFactoryIdempotentWrite(idempotency);
  if (preflight.status === 'replayed') return preflight;
  if (preflight.status === 'conflict') return preflight;

  const context = await loadKFactoryTaskContext(db, input.ownerId, input.taskId);
  if (!context) return { status: 'not_found' };
  if (!(await documentScopeExists(db, context, identity))) return { status: 'invalid_request' };
  if (role !== null && !context.workflow.documentRoles.includes(role)) {
    return { status: 'invalid_request' };
  }

  if (await findDocumentNameMatch(db, identity)) {
    const recheck = await checkKFactoryIdempotentWrite(idempotency);
    if (recheck.status === 'replayed' || recheck.status === 'conflict') return recheck;
    return { status: 'name_conflict' };
  }
  if (await documentLimitReached(db, identity)) {
    const recheck = await checkKFactoryIdempotentWrite(idempotency);
    if (recheck.status === 'replayed' || recheck.status === 'conflict') return recheck;
    return { status: 'limit_reached' };
  }

  const [contentId] = await stageKFactoryContentBatch(db, store, input.ownerId, [
    input.input.content,
  ]);
  if (!contentId) throw new Error('KFactory document content was not staged');

  try {
    const result = await runKFactoryIdempotentWrite({
      ...idempotency,
      responseSchema: kfactoryDocumentSummarySchema,
      write: async tx => {
        const lockedContext = await lockKFactoryTaskContext(tx, input.ownerId, input.taskId);
        if (!lockedContext) throw new KFactoryDocumentTaskMissingError();
        if (!(await documentScopeExists(tx, lockedContext, identity))) {
          throw new KFactoryDocumentInvalidContextError();
        }
        if (role !== null && !lockedContext.workflow.documentRoles.includes(role)) {
          throw new KFactoryDocumentInvalidContextError();
        }
        if (await findDocumentNameMatch(tx, identity)) {
          throw new KFactoryDocumentNameConflictError();
        }
        if (await documentLimitReached(tx, identity)) {
          throw new KFactoryDocumentLimitError();
        }

        const documentId = randomUUID();
        const revisionId = randomUUID();
        const now = new Date();
        await tx.insert(documents).values({
          id: documentId,
          ...identity,
          version: 1,
          currentRevisionId: revisionId,
          createdAt: now,
          updatedAt: now,
        });
        await publishKFactoryContent(tx, input.ownerId, contentId);
        await tx.insert(documentRevisions).values({
          id: revisionId,
          documentId,
          taskId: input.taskId,
          version: 1,
          contentId,
          role,
          mediaType,
          createdBy: actorUserId,
          createdAt: now,
        });
        await appendDocumentJournal({
          tx,
          ownerId: input.ownerId,
          actorUserId,
          action: 'create_document',
          taskId: input.taskId,
          documentId,
          documentRevisionId: revisionId,
          version: 1,
        });
        return toDocumentSummary({
          id: documentId,
          ...identity,
          version: 1,
          retiredAt: null,
          createdAt: now,
          updatedAt: now,
          revisionId,
          revisionVersion: 1,
          revisionRole: role,
          revisionMediaType: mediaType,
          revisionCreatedBy: actorUserId,
          revisionCreatedAt: now,
        });
      },
    });
    if (result.status !== 'applied') {
      await discardPendingKFactoryContent(db, store, input.ownerId, [contentId]);
    }
    return result;
  } catch (error) {
    await discardPendingKFactoryContent(db, store, input.ownerId, [contentId]);
    if (error instanceof KFactoryDocumentNameConflictError) return { status: 'name_conflict' };
    if (error instanceof KFactoryDocumentLimitError) return { status: 'limit_reached' };
    if (error instanceof KFactoryDocumentInvalidContextError) return { status: 'invalid_request' };
    if (error instanceof KFactoryDocumentTaskMissingError) return { status: 'not_found' };
    if (isDocumentNameConstraint(error)) return { status: 'name_conflict' };
    throw error;
  }
}

export async function reviseKFactoryDocument(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  input: {
    ownerId: string;
    actorUserId?: string;
    taskId: string;
    documentId: string;
    idempotencyKey: string;
    input: ReviseKFactoryDocumentInput;
  }
): Promise<ReviseKFactoryDocumentResult> {
  const actorUserId = resolveKFactoryActorUserId(input);
  const request = {
    taskId: input.taskId,
    documentId: input.documentId,
    expectedVersion: input.input.expectedVersion,
    content: input.input.content,
    ...(input.input.mediaType !== undefined ? { mediaType: input.input.mediaType } : {}),
    ...(input.input.role !== undefined ? { role: input.input.role } : {}),
  };
  const idempotency = {
    db,
    ownerId: input.ownerId,
    actorId: actorUserId,
    scope: 'documents.revise',
    key: input.idempotencyKey,
    request,
    storedResponseSchema: kfactoryDocumentSummarySchema,
  };
  const preflight = await checkKFactoryIdempotentWrite(idempotency);
  if (preflight.status === 'replayed') return preflight;
  if (preflight.status === 'conflict') return preflight;

  const current = await loadDocumentState(db, input.ownerId, input.taskId, input.documentId);
  if (!current) return { status: 'not_found' };
  if (current.summary.version !== input.input.expectedVersion) {
    const recheck = await checkKFactoryIdempotentWrite(idempotency);
    if (recheck.status === 'replayed') return recheck;
    if (recheck.status === 'conflict') return recheck;
    return { status: 'stale_version' };
  }
  if (current.summary.retiredAt !== null) {
    const recheck = await checkKFactoryIdempotentWrite(idempotency);
    if (recheck.status === 'replayed') return recheck;
    if (recheck.status === 'conflict') return recheck;
    return { status: 'document_retired' };
  }

  const mediaType = input.input.mediaType ?? current.summary.currentRevision.mediaType;
  if (!isSupportedKFactoryDocumentContentForMediaType(mediaType, input.input.content)) {
    return { status: 'invalid_request' };
  }
  const role =
    input.input.role !== undefined ? input.input.role : current.summary.currentRevision.role;
  const pin = await loadKFactoryTaskWorkflowPin(db, input.ownerId, input.taskId);
  if (!pin) return { status: 'not_found' };
  if (role !== null && !pin.workflow.documentRoles.includes(role)) {
    return { status: 'invalid_request' };
  }

  const [contentId] = await stageKFactoryContentBatch(db, store, input.ownerId, [
    input.input.content,
  ]);
  if (!contentId) throw new Error('KFactory document content was not staged');

  try {
    const result = await runKFactoryIdempotentWrite({
      ...idempotency,
      responseSchema: kfactoryDocumentSummarySchema,
      write: async tx => {
        const locked = await lockKFactoryTaskRow(tx, input.ownerId, input.taskId);
        if (!locked) throw new KFactoryDocumentTaskMissingError();
        if (locked.currentRevisionId !== pin.currentRevisionId) {
          const workflow = await loadKFactoryTaskRevisionWorkflow(
            tx,
            input.ownerId,
            input.taskId,
            locked.currentRevisionId
          );
          if (!workflow) throw new KFactoryDocumentTaskMissingError();
          if (role !== null && !workflow.documentRoles.includes(role)) {
            throw new KFactoryDocumentInvalidContextError();
          }
        }
        const now = new Date();
        const nextVersion = input.input.expectedVersion + 1;
        const revisionId = randomUUID();
        const [updated] = await tx
          .update(documents)
          .set({
            version: nextVersion,
            currentRevisionId: revisionId,
            updatedAt: now,
          })
          .where(
            and(
              eq(documents.id, input.documentId),
              eq(documents.ownerId, input.ownerId),
              eq(documents.taskId, input.taskId),
              eq(documents.version, input.input.expectedVersion),
              isNull(documents.retiredAt)
            )
          )
          .returning(documentSelection);
        if (!updated) throw new KFactoryDocumentStaleError();
        await publishKFactoryContent(tx, input.ownerId, contentId);
        await tx.insert(documentRevisions).values({
          id: revisionId,
          documentId: input.documentId,
          taskId: input.taskId,
          version: nextVersion,
          contentId,
          role,
          mediaType,
          createdBy: actorUserId,
          createdAt: now,
        });
        await appendDocumentJournal({
          tx,
          ownerId: input.ownerId,
          actorUserId,
          action: 'revise_document',
          taskId: input.taskId,
          documentId: input.documentId,
          documentRevisionId: revisionId,
          version: nextVersion,
        });
        return toDocumentSummary({
          ...updated,
          revisionId,
          revisionVersion: nextVersion,
          revisionRole: role,
          revisionMediaType: mediaType,
          revisionCreatedBy: actorUserId,
          revisionCreatedAt: now,
        });
      },
    });
    if (result.status !== 'applied') {
      await discardPendingKFactoryContent(db, store, input.ownerId, [contentId]);
    }
    return result;
  } catch (error) {
    await discardPendingKFactoryContent(db, store, input.ownerId, [contentId]);
    if (error instanceof KFactoryDocumentStaleError) return { status: 'stale_version' };
    if (error instanceof KFactoryDocumentInvalidContextError) return { status: 'invalid_request' };
    if (error instanceof KFactoryDocumentTaskMissingError) return { status: 'not_found' };
    throw error;
  }
}

export async function retireKFactoryDocument(
  db: KFactoryDatabase,
  input: {
    ownerId: string;
    actorUserId?: string;
    taskId: string;
    documentId: string;
    idempotencyKey: string;
    input: RetireKFactoryDocumentInput;
  }
): Promise<RetireKFactoryDocumentResult> {
  const actorUserId = resolveKFactoryActorUserId(input);
  const request = {
    taskId: input.taskId,
    documentId: input.documentId,
    expectedVersion: input.input.expectedVersion,
  };
  const idempotency = {
    db,
    ownerId: input.ownerId,
    actorId: actorUserId,
    scope: 'documents.retire',
    key: input.idempotencyKey,
    request,
    storedResponseSchema: kfactoryDocumentSummarySchema,
  };
  const preflight = await checkKFactoryIdempotentWrite(idempotency);
  if (preflight.status === 'replayed') return preflight;
  if (preflight.status === 'conflict') return preflight;

  const current = await loadDocumentState(db, input.ownerId, input.taskId, input.documentId);
  if (!current) return { status: 'not_found' };
  if (current.summary.version !== input.input.expectedVersion) {
    const recheck = await checkKFactoryIdempotentWrite(idempotency);
    if (recheck.status === 'replayed') return recheck;
    if (recheck.status === 'conflict') return recheck;
    return { status: 'stale_version' };
  }
  if (current.summary.retiredAt !== null) {
    const recheck = await checkKFactoryIdempotentWrite(idempotency);
    if (recheck.status === 'replayed') return recheck;
    if (recheck.status === 'conflict') return recheck;
    return { status: 'document_retired' };
  }

  try {
    return await runKFactoryIdempotentWrite({
      ...idempotency,
      responseSchema: kfactoryDocumentSummarySchema,
      write: async tx => {
        const now = new Date();
        const nextVersion = input.input.expectedVersion + 1;
        const [updated] = await tx
          .update(documents)
          .set({ version: nextVersion, retiredAt: now, updatedAt: now })
          .where(
            and(
              eq(documents.id, input.documentId),
              eq(documents.ownerId, input.ownerId),
              eq(documents.taskId, input.taskId),
              eq(documents.version, input.input.expectedVersion),
              isNull(documents.retiredAt)
            )
          )
          .returning(documentSelection);
        if (!updated) throw new KFactoryDocumentStaleError();
        await appendDocumentJournal({
          tx,
          ownerId: input.ownerId,
          actorUserId,
          action: 'retire_document',
          taskId: input.taskId,
          documentId: input.documentId,
          documentRevisionId: null,
          version: nextVersion,
        });
        return toDocumentSummary({
          ...updated,
          revisionId: current.summary.currentRevision.id,
          revisionVersion: current.summary.currentRevision.version,
          revisionRole: current.summary.currentRevision.role,
          revisionMediaType: current.summary.currentRevision.mediaType,
          revisionCreatedBy: current.summary.currentRevision.createdBy,
          revisionCreatedAt: new Date(current.summary.currentRevision.createdAt),
        });
      },
    });
  } catch (error) {
    if (error instanceof KFactoryDocumentStaleError) return { status: 'stale_version' };
    throw error;
  }
}
