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
import { appendKFactoryJournalEntry } from './journal';
import { documentRevisions, documents, tasks, taskRevisions, taskRevisionUnits } from './schema';
import { resolveConfigurationPinWorkflow } from './tasks';
import { kfactoryWorkflowNameSchema, type KFactoryWorkflowDefinition } from './workflows';

export const MAX_KFACTORY_DOCUMENT_REQUEST_BYTES = 2 * 1024 * 1024;
export const MAX_KFACTORY_DOCUMENT_CONTENT_CHARS = 1_000_000;
export const MAX_KFACTORY_DOCUMENT_NAME_CHARS = 200;
export const MAX_KFACTORY_DOCUMENT_NAME_SEGMENTS = 10;
export const MAX_KFACTORY_DOCUMENT_NAME_SEGMENT_CHARS = 100;
export const MAX_KFACTORY_DOCUMENT_MEDIA_TYPE_CHARS = 100;
export const MAX_KFACTORY_DOCUMENTS_PER_TASK = 200;
export const MAX_KFACTORY_DOCUMENTS_PER_UNIT = 50;
export const MAX_KFACTORY_DOCUMENT_LIST_LIMIT = 100;
export const DEFAULT_KFACTORY_DOCUMENT_MEDIA_TYPE = 'text/plain';

const documentNameSegmentPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const documentUnitIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const textMediaTypePattern =
  /^(?:text\/[a-z0-9][a-z0-9.+-]*|application\/(?:json|xml|toml|yaml|x-yaml|[a-z0-9][a-z0-9.+-]*\+(?:json|xml)))$/;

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

const documentNameSchema = z
  .string()
  .refine(isValidDocumentName, 'Document names must be safe logical paths');
export const kfactoryDocumentUnitIdSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(
    documentUnitIdPattern,
    'Unit IDs must start with a letter or digit and contain only letters, digits, dots, underscores and dashes'
  );
const documentMediaTypeSchema = z
  .string()
  .min(1)
  .max(MAX_KFACTORY_DOCUMENT_MEDIA_TYPE_CHARS)
  .regex(textMediaTypePattern, 'Document media types must be supported UTF-8 text types');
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
    unitId: kfactoryDocumentUnitIdSchema.nullable().optional(),
    role: kfactoryWorkflowNameSchema.nullable().optional(),
    mediaType: documentMediaTypeSchema.optional(),
    content: documentContentSchema,
  })
  .strict();
export type CreateKFactoryDocumentInput = z.infer<typeof createKFactoryDocumentInputSchema>;

export const reviseKFactoryDocumentInputSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    content: documentContentSchema,
    mediaType: documentMediaTypeSchema.optional(),
    role: kfactoryWorkflowNameSchema.nullable().optional(),
  })
  .strict();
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
  scope: 'task' | 'unit';
  unitId: string | null;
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
    scope: z.enum(['task', 'unit']),
    unitId: kfactoryDocumentUnitIdSchema.nullable(),
    name: documentNameSchema,
    version: z.number().int().min(1),
    currentRevision: kfactoryDocumentRevisionSummarySchema,
    retiredAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();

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

export type ListKFactoryDocumentsInput = {
  unitId?: string;
  role?: string;
  status?: KFactoryDocumentListStatus;
  limit?: number;
  cursor?: string | null;
};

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
    scope: row.unitId === null ? 'task' : 'unit',
    unitId: row.unitId,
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

const documentSummarySelection = {
  id: documents.id,
  taskId: documents.taskId,
  unitId: documents.unitId,
  name: documents.name,
  version: documents.version,
  retiredAt: documents.retiredAt,
  createdAt: documents.createdAt,
  updatedAt: documents.updatedAt,
  revisionId: documentRevisions.id,
  revisionVersion: documentRevisions.version,
  revisionRole: documentRevisions.role,
  revisionMediaType: documentRevisions.mediaType,
  revisionCreatedBy: documentRevisions.createdBy,
  revisionCreatedAt: documentRevisions.createdAt,
};

type DocumentQueryExecutor = Pick<KFactoryDatabase, 'select'>;

type DocumentTaskContext = {
  taskId: string;
  currentRevisionId: string;
  unitIds: Set<string>;
  workflow: KFactoryWorkflowDefinition;
};

async function loadDocumentTaskContext(
  db: DocumentQueryExecutor,
  ownerId: string,
  taskId: string
): Promise<DocumentTaskContext | null> {
  const [row] = await db
    .select({
      id: tasks.id,
      currentRevisionId: tasks.currentRevisionId,
      configurationId: taskRevisions.configurationId,
      configurationRevisionId: taskRevisions.configurationRevisionId,
    })
    .from(tasks)
    .innerJoin(
      taskRevisions,
      and(eq(taskRevisions.id, tasks.currentRevisionId), eq(taskRevisions.taskId, tasks.id))
    )
    .where(and(eq(tasks.id, taskId), eq(tasks.ownerId, ownerId)))
    .limit(1);
  if (!row) return null;
  const workflow = await resolveConfigurationPinWorkflow(
    db,
    ownerId,
    row.configurationId,
    row.configurationRevisionId
  );
  if (!workflow) throw new Error('KFactory task configuration pin is unavailable');
  const unitRows = await db
    .select({ unitId: taskRevisionUnits.unitId })
    .from(taskRevisionUnits)
    .where(eq(taskRevisionUnits.revisionId, row.currentRevisionId));
  return {
    taskId: row.id,
    currentRevisionId: row.currentRevisionId,
    unitIds: new Set(unitRows.map(unitRow => unitRow.unitId)),
    workflow,
  };
}

async function lockDocumentTaskContext(
  tx: KFactoryTransaction,
  ownerId: string,
  taskId: string
): Promise<DocumentTaskContext | null> {
  const [task] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.ownerId, ownerId)))
    .limit(1)
    .for('update');
  if (!task) return null;
  return loadDocumentTaskContext(tx, ownerId, taskId);
}

async function findDocumentNameMatch(
  db: DocumentQueryExecutor,
  input: { ownerId: string; taskId: string; unitId: string | null; name: string }
) {
  const [row] = await db
    .select({ id: documents.id })
    .from(documents)
    .where(
      and(
        eq(documents.ownerId, input.ownerId),
        eq(documents.taskId, input.taskId),
        input.unitId === null ? isNull(documents.unitId) : eq(documents.unitId, input.unitId),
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
    constraint === 'factory_documents_unit_name_unique'
  );
}

async function appendDocumentJournal(input: {
  tx: KFactoryTransaction;
  ownerId: string;
  action: 'create_document' | 'revise_document' | 'retire_document';
  taskId: string;
  documentId: string;
  documentRevisionId: string | null;
  version: number;
}) {
  await appendKFactoryJournalEntry(input.tx, {
    ownerId: input.ownerId,
    actor: { kind: 'user', userId: input.ownerId },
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
  const status = input.status ?? 'active';
  const limitSchema = z.number().int().min(1).max(MAX_KFACTORY_DOCUMENT_LIST_LIMIT);
  const parsedLimit = limitSchema.safeParse(input.limit ?? 20);
  if (!parsedLimit.success) return { status: 'invalid_request' };
  if (input.unitId !== undefined && !kfactoryDocumentUnitIdSchema.safeParse(input.unitId).success) {
    return { status: 'invalid_request' };
  }
  if (input.role !== undefined && !kfactoryWorkflowNameSchema.safeParse(input.role).success) {
    return { status: 'invalid_request' };
  }

  const context = await loadDocumentTaskContext(db, ownerId, taskId);
  if (!context) return { status: 'not_found' };
  if (input.unitId !== undefined && !context.unitIds.has(input.unitId)) {
    return { status: 'not_found' };
  }

  const baseWhere = and(
    eq(documents.ownerId, ownerId),
    eq(documents.taskId, taskId),
    input.unitId !== undefined ? eq(documents.unitId, input.unitId) : undefined,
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
    .limit(parsedLimit.data + 1);

  const page = rows.slice(0, parsedLimit.data);
  const nextCursor = rows.length > parsedLimit.data ? (page.at(-1)?.id ?? null) : null;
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
  const current = await loadDocumentState(db, ownerId, taskId, documentId);
  if (!current) return null;
  const revisionRows = await db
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
  const stream = await readKFactoryContent(db, store, ownerId, current.contentId);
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
  return { stream, fileName, mediaType: row.mediaType };
}

export async function createKFactoryDocument(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  input: {
    ownerId: string;
    taskId: string;
    idempotencyKey: string;
    input: CreateKFactoryDocumentInput;
  }
): Promise<CreateKFactoryDocumentResult> {
  const unitId = input.input.unitId ?? null;
  const role = input.input.role ?? null;
  const mediaType = input.input.mediaType ?? DEFAULT_KFACTORY_DOCUMENT_MEDIA_TYPE;
  const request = {
    taskId: input.taskId,
    name: input.input.name,
    unitId,
    role,
    mediaType,
    content: input.input.content,
  };
  const idempotency = {
    db,
    ownerId: input.ownerId,
    scope: 'documents.create',
    key: input.idempotencyKey,
    request,
    storedResponseSchema: kfactoryDocumentSummarySchema,
  };
  const preflight = await checkKFactoryIdempotentWrite(idempotency);
  if (preflight.status === 'replayed') return preflight;
  if (preflight.status === 'conflict') return preflight;

  const context = await loadDocumentTaskContext(db, input.ownerId, input.taskId);
  if (!context) return { status: 'not_found' };
  if (unitId !== null && !context.unitIds.has(unitId)) return { status: 'invalid_request' };
  if (role !== null && !context.workflow.documentRoles.includes(role)) {
    return { status: 'invalid_request' };
  }

  if (
    await findDocumentNameMatch(db, {
      ownerId: input.ownerId,
      taskId: input.taskId,
      unitId,
      name: input.input.name,
    })
  ) {
    const recheck = await checkKFactoryIdempotentWrite(idempotency);
    if (recheck.status === 'replayed' || recheck.status === 'conflict') return recheck;
    return { status: 'name_conflict' };
  }
  if (await documentLimitReached(db, { ownerId: input.ownerId, taskId: input.taskId, unitId })) {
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
        const lockedContext = await lockDocumentTaskContext(tx, input.ownerId, input.taskId);
        if (!lockedContext) throw new KFactoryDocumentTaskMissingError();
        if (unitId !== null && !lockedContext.unitIds.has(unitId)) {
          throw new KFactoryDocumentInvalidContextError();
        }
        if (role !== null && !lockedContext.workflow.documentRoles.includes(role)) {
          throw new KFactoryDocumentInvalidContextError();
        }
        if (
          await findDocumentNameMatch(tx, {
            ownerId: input.ownerId,
            taskId: input.taskId,
            unitId,
            name: input.input.name,
          })
        ) {
          throw new KFactoryDocumentNameConflictError();
        }
        if (
          await documentLimitReached(tx, { ownerId: input.ownerId, taskId: input.taskId, unitId })
        ) {
          throw new KFactoryDocumentLimitError();
        }

        const documentId = randomUUID();
        const revisionId = randomUUID();
        const now = new Date();
        await tx.insert(documents).values({
          id: documentId,
          ownerId: input.ownerId,
          taskId: input.taskId,
          unitId,
          name: input.input.name,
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
          createdBy: input.ownerId,
          createdAt: now,
        });
        await appendDocumentJournal({
          tx,
          ownerId: input.ownerId,
          action: 'create_document',
          taskId: input.taskId,
          documentId,
          documentRevisionId: revisionId,
          version: 1,
        });
        return toDocumentSummary({
          id: documentId,
          taskId: input.taskId,
          unitId,
          name: input.input.name,
          version: 1,
          retiredAt: null,
          createdAt: now,
          updatedAt: now,
          revisionId,
          revisionVersion: 1,
          revisionRole: role,
          revisionMediaType: mediaType,
          revisionCreatedBy: input.ownerId,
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
    taskId: string;
    documentId: string;
    idempotencyKey: string;
    input: ReviseKFactoryDocumentInput;
  }
): Promise<ReviseKFactoryDocumentResult> {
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

  const context = await loadDocumentTaskContext(db, input.ownerId, input.taskId);
  if (!context) return { status: 'not_found' };
  const mediaType = input.input.mediaType ?? current.summary.currentRevision.mediaType;
  const role =
    input.input.role !== undefined ? input.input.role : current.summary.currentRevision.role;
  if (role !== null && !context.workflow.documentRoles.includes(role)) {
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
        const lockedContext = await lockDocumentTaskContext(tx, input.ownerId, input.taskId);
        if (!lockedContext) throw new KFactoryDocumentTaskMissingError();
        if (role !== null && !lockedContext.workflow.documentRoles.includes(role)) {
          throw new KFactoryDocumentInvalidContextError();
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
          .returning({
            id: documents.id,
            taskId: documents.taskId,
            unitId: documents.unitId,
            name: documents.name,
            version: documents.version,
            retiredAt: documents.retiredAt,
            createdAt: documents.createdAt,
            updatedAt: documents.updatedAt,
          });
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
          createdBy: input.ownerId,
          createdAt: now,
        });
        await appendDocumentJournal({
          tx,
          ownerId: input.ownerId,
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
          revisionCreatedBy: input.ownerId,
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
    taskId: string;
    documentId: string;
    idempotencyKey: string;
    input: RetireKFactoryDocumentInput;
  }
): Promise<RetireKFactoryDocumentResult> {
  const request = {
    taskId: input.taskId,
    documentId: input.documentId,
    expectedVersion: input.input.expectedVersion,
  };
  const idempotency = {
    db,
    ownerId: input.ownerId,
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
          .returning({
            id: documents.id,
            taskId: documents.taskId,
            unitId: documents.unitId,
            name: documents.name,
            version: documents.version,
            retiredAt: documents.retiredAt,
            createdAt: documents.createdAt,
            updatedAt: documents.updatedAt,
          });
        if (!updated) throw new KFactoryDocumentStaleError();
        await appendDocumentJournal({
          tx,
          ownerId: input.ownerId,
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
