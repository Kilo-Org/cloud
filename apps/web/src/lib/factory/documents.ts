import { and, asc, eq, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getUniqueViolationConstraint } from '@/lib/db-errors';
import type { FactoryBlobStore } from './blob-store';
import {
  discardPendingFactoryContent,
  publishFactoryContent,
  readFactoryContent,
  stageFactoryContentBatch,
} from './content';
import type { FactoryDatabase, FactoryTransaction } from './database';
import {
  checkFactoryIdempotentWrite,
  runFactoryIdempotentWrite,
  type FactoryIdempotentWriteResult,
} from './idempotency';
import { appendFactoryJournalEntry } from './journal';
import { documentRevisions, documents, tasks, taskRevisions, taskRevisionUnits } from './schema';
import { resolveConfigurationPinWorkflow } from './tasks';
import { factoryWorkflowNameSchema, type FactoryWorkflowDefinition } from './workflows';

export const MAX_FACTORY_DOCUMENT_REQUEST_BYTES = 2 * 1024 * 1024;
export const MAX_FACTORY_DOCUMENT_CONTENT_CHARS = 1_000_000;
export const MAX_FACTORY_DOCUMENT_NAME_CHARS = 200;
export const MAX_FACTORY_DOCUMENT_NAME_SEGMENTS = 10;
export const MAX_FACTORY_DOCUMENT_NAME_SEGMENT_CHARS = 100;
export const MAX_FACTORY_DOCUMENT_MEDIA_TYPE_CHARS = 100;
export const MAX_FACTORY_DOCUMENTS_PER_TASK = 200;
export const MAX_FACTORY_DOCUMENTS_PER_UNIT = 50;
export const MAX_FACTORY_DOCUMENT_LIST_LIMIT = 100;
export const DEFAULT_FACTORY_DOCUMENT_MEDIA_TYPE = 'text/plain';

const documentNameSegmentPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const documentUnitIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const textMediaTypePattern =
  /^(?:text\/[a-z0-9][a-z0-9.+-]*|application\/(?:json|xml|toml|yaml|x-yaml|[a-z0-9][a-z0-9.+-]*\+(?:json|xml)))$/;

function isValidDocumentName(value: string) {
  if (value.length < 1 || value.length > MAX_FACTORY_DOCUMENT_NAME_CHARS) return false;
  const segments = value.split('/');
  if (segments.length < 1 || segments.length > MAX_FACTORY_DOCUMENT_NAME_SEGMENTS) return false;
  return segments.every(
    segment =>
      segment.length >= 1 &&
      segment.length <= MAX_FACTORY_DOCUMENT_NAME_SEGMENT_CHARS &&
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
export const factoryDocumentUnitIdSchema = z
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
  .max(MAX_FACTORY_DOCUMENT_MEDIA_TYPE_CHARS)
  .regex(textMediaTypePattern, 'Document media types must be supported UTF-8 text types');
const documentContentSchema = z
  .string()
  .min(1)
  .max(MAX_FACTORY_DOCUMENT_CONTENT_CHARS)
  .refine(isSupportedDocumentContent, 'Document content must be UTF-8 text without NUL bytes');

export const factoryDocumentListStatusSchema = z.enum(['active', 'retired', 'all']);
export type FactoryDocumentListStatus = z.infer<typeof factoryDocumentListStatusSchema>;

export const createFactoryDocumentInputSchema = z
  .object({
    name: documentNameSchema,
    unitId: factoryDocumentUnitIdSchema.nullable().optional(),
    role: factoryWorkflowNameSchema.nullable().optional(),
    mediaType: documentMediaTypeSchema.optional(),
    content: documentContentSchema,
  })
  .strict();
export type CreateFactoryDocumentInput = z.infer<typeof createFactoryDocumentInputSchema>;

export const reviseFactoryDocumentInputSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    content: documentContentSchema,
    mediaType: documentMediaTypeSchema.optional(),
    role: factoryWorkflowNameSchema.nullable().optional(),
  })
  .strict();
export type ReviseFactoryDocumentInput = z.infer<typeof reviseFactoryDocumentInputSchema>;

export const retireFactoryDocumentInputSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
  })
  .strict();
export type RetireFactoryDocumentInput = z.infer<typeof retireFactoryDocumentInputSchema>;

export type FactoryDocumentRevisionSummary = {
  id: string;
  version: number;
  role: string | null;
  mediaType: string;
  createdBy: string;
  createdAt: string;
};

export const factoryDocumentRevisionSummarySchema: z.ZodType<FactoryDocumentRevisionSummary> = z
  .object({
    id: z.uuid(),
    version: z.number().int().min(1),
    role: factoryWorkflowNameSchema.nullable(),
    mediaType: documentMediaTypeSchema,
    createdBy: z.string().min(1),
    createdAt: z.iso.datetime(),
  })
  .strict();

export type FactoryDocumentSummary = {
  id: string;
  taskId: string;
  scope: 'task' | 'unit';
  unitId: string | null;
  name: string;
  version: number;
  currentRevision: FactoryDocumentRevisionSummary;
  retiredAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export const factoryDocumentSummarySchema: z.ZodType<FactoryDocumentSummary> = z
  .object({
    id: z.uuid(),
    taskId: z.uuid(),
    scope: z.enum(['task', 'unit']),
    unitId: factoryDocumentUnitIdSchema.nullable(),
    name: documentNameSchema,
    version: z.number().int().min(1),
    currentRevision: factoryDocumentRevisionSummarySchema,
    retiredAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();

export type FactoryDocument = FactoryDocumentSummary & {
  revisions: FactoryDocumentRevisionSummary[];
  content: string;
};

export type FactoryDocumentRevision = {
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

export const factoryDocumentRevisionSchema: z.ZodType<FactoryDocumentRevision> = z
  .object({
    id: z.uuid(),
    documentId: z.uuid(),
    taskId: z.uuid(),
    version: z.number().int().min(1),
    role: factoryWorkflowNameSchema.nullable(),
    mediaType: documentMediaTypeSchema,
    content: documentContentSchema,
    createdBy: z.string().min(1),
    createdAt: z.iso.datetime(),
  })
  .strict();

export type FactoryDocumentDownload = {
  stream: ReadableStream<Uint8Array>;
  fileName: string;
  mediaType: string;
};

export type CreateFactoryDocumentResult =
  | FactoryIdempotentWriteResult<FactoryDocumentSummary>
  | { status: 'invalid_request' }
  | { status: 'not_found' }
  | { status: 'name_conflict' }
  | { status: 'limit_reached' };

export type ReviseFactoryDocumentResult =
  | FactoryIdempotentWriteResult<FactoryDocumentSummary>
  | { status: 'invalid_request' }
  | { status: 'not_found' }
  | { status: 'stale_version' }
  | { status: 'document_retired' };

export type RetireFactoryDocumentResult =
  | FactoryIdempotentWriteResult<FactoryDocumentSummary>
  | { status: 'not_found' }
  | { status: 'stale_version' }
  | { status: 'document_retired' };

export type ListFactoryDocumentsInput = {
  unitId?: string;
  role?: string;
  status?: FactoryDocumentListStatus;
  limit?: number;
  cursor?: string | null;
};

export type ListFactoryDocumentsResult =
  | { status: 'ok'; documents: FactoryDocumentSummary[]; nextCursor: string | null }
  | { status: 'invalid_request' }
  | { status: 'not_found' };

export class FactoryDocumentCursorError extends Error {
  constructor() {
    super('Factory document cursor is invalid');
  }
}

class FactoryDocumentStaleError extends Error {
  constructor() {
    super('Factory document version is stale');
  }
}

class FactoryDocumentNameConflictError extends Error {
  constructor() {
    super('Factory document name is already used');
  }
}

class FactoryDocumentLimitError extends Error {
  constructor() {
    super('Factory document limit is reached');
  }
}

class FactoryDocumentTaskMissingError extends Error {
  constructor() {
    super('Factory document task is unavailable');
  }
}

class FactoryDocumentInvalidContextError extends Error {
  constructor() {
    super('Factory document context is invalid');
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

function toDocumentSummary(row: DocumentSummaryRow): FactoryDocumentSummary {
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

type DocumentQueryExecutor = Pick<FactoryDatabase, 'select'>;

type DocumentTaskContext = {
  taskId: string;
  currentRevisionId: string;
  unitIds: Set<string>;
  workflow: FactoryWorkflowDefinition;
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
  if (!workflow) throw new Error('Factory task configuration pin is unavailable');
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
  tx: FactoryTransaction,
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
  if (Number(taskCount?.value ?? 0) >= MAX_FACTORY_DOCUMENTS_PER_TASK) return true;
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
  return Number(unitCount?.value ?? 0) >= MAX_FACTORY_DOCUMENTS_PER_UNIT;
}

type DocumentState = {
  summary: FactoryDocumentSummary;
  contentId: string;
};

async function loadDocumentState(
  db: FactoryDatabase,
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
}): FactoryDocumentRevisionSummary {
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
  tx: FactoryTransaction;
  ownerId: string;
  action: 'create_document' | 'revise_document' | 'retire_document';
  taskId: string;
  documentId: string;
  documentRevisionId: string | null;
  version: number;
}) {
  await appendFactoryJournalEntry(input.tx, {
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

export async function listFactoryDocuments(
  db: FactoryDatabase,
  ownerId: string,
  taskId: string,
  input: ListFactoryDocumentsInput = {}
): Promise<ListFactoryDocumentsResult> {
  const status = input.status ?? 'active';
  const limitSchema = z.number().int().min(1).max(MAX_FACTORY_DOCUMENT_LIST_LIMIT);
  const parsedLimit = limitSchema.safeParse(input.limit ?? 20);
  if (!parsedLimit.success) return { status: 'invalid_request' };
  if (input.unitId !== undefined && !factoryDocumentUnitIdSchema.safeParse(input.unitId).success) {
    return { status: 'invalid_request' };
  }
  if (input.role !== undefined && !factoryWorkflowNameSchema.safeParse(input.role).success) {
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
    if (!parsedCursor.success) throw new FactoryDocumentCursorError();
    const [anchor] = await db
      .select({ name: documents.name, id: documents.id })
      .from(documents)
      .innerJoin(documentRevisions, currentRevisionJoin)
      .where(and(baseWhere, eq(documents.id, parsedCursor.data)))
      .limit(1);
    if (!anchor) throw new FactoryDocumentCursorError();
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

export async function getFactoryDocument(
  db: FactoryDatabase,
  store: FactoryBlobStore,
  ownerId: string,
  taskId: string,
  documentId: string
): Promise<FactoryDocument | null> {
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
  const stream = await readFactoryContent(db, store, ownerId, current.contentId);
  if (!stream) throw new Error('Factory document content is unavailable');
  const content = await readDocumentTextStream(stream);
  return {
    ...current.summary,
    revisions: revisionRows.map(mapRevisionSummary),
    content,
  };
}

export async function readFactoryDocumentRevision(
  db: FactoryDatabase,
  store: FactoryBlobStore,
  ownerId: string,
  taskId: string,
  documentId: string,
  revisionId: string
): Promise<FactoryDocumentRevision | null> {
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
  const stream = await readFactoryContent(db, store, ownerId, row.contentId);
  if (!stream) throw new Error('Factory document content is unavailable');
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

export async function downloadFactoryDocumentRevision(
  db: FactoryDatabase,
  store: FactoryBlobStore,
  ownerId: string,
  taskId: string,
  documentId: string,
  revisionId: string
): Promise<FactoryDocumentDownload | null> {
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
  const stream = await readFactoryContent(db, store, ownerId, row.contentId);
  if (!stream) return null;
  const fileName = row.name.split('/').at(-1) ?? 'document.txt';
  return { stream, fileName, mediaType: row.mediaType };
}

export async function createFactoryDocument(
  db: FactoryDatabase,
  store: FactoryBlobStore,
  input: {
    ownerId: string;
    taskId: string;
    idempotencyKey: string;
    input: CreateFactoryDocumentInput;
  }
): Promise<CreateFactoryDocumentResult> {
  const unitId = input.input.unitId ?? null;
  const role = input.input.role ?? null;
  const mediaType = input.input.mediaType ?? DEFAULT_FACTORY_DOCUMENT_MEDIA_TYPE;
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
    storedResponseSchema: factoryDocumentSummarySchema,
  };
  const preflight = await checkFactoryIdempotentWrite(idempotency);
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
    const recheck = await checkFactoryIdempotentWrite(idempotency);
    if (recheck.status === 'replayed' || recheck.status === 'conflict') return recheck;
    return { status: 'name_conflict' };
  }
  if (await documentLimitReached(db, { ownerId: input.ownerId, taskId: input.taskId, unitId })) {
    const recheck = await checkFactoryIdempotentWrite(idempotency);
    if (recheck.status === 'replayed' || recheck.status === 'conflict') return recheck;
    return { status: 'limit_reached' };
  }

  const [contentId] = await stageFactoryContentBatch(db, store, input.ownerId, [
    input.input.content,
  ]);
  if (!contentId) throw new Error('Factory document content was not staged');

  try {
    const result = await runFactoryIdempotentWrite({
      ...idempotency,
      responseSchema: factoryDocumentSummarySchema,
      write: async tx => {
        const lockedContext = await lockDocumentTaskContext(tx, input.ownerId, input.taskId);
        if (!lockedContext) throw new FactoryDocumentTaskMissingError();
        if (unitId !== null && !lockedContext.unitIds.has(unitId)) {
          throw new FactoryDocumentInvalidContextError();
        }
        if (role !== null && !lockedContext.workflow.documentRoles.includes(role)) {
          throw new FactoryDocumentInvalidContextError();
        }
        if (
          await findDocumentNameMatch(tx, {
            ownerId: input.ownerId,
            taskId: input.taskId,
            unitId,
            name: input.input.name,
          })
        ) {
          throw new FactoryDocumentNameConflictError();
        }
        if (
          await documentLimitReached(tx, { ownerId: input.ownerId, taskId: input.taskId, unitId })
        ) {
          throw new FactoryDocumentLimitError();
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
        await publishFactoryContent(tx, input.ownerId, contentId);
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
      await discardPendingFactoryContent(db, store, input.ownerId, [contentId]);
    }
    return result;
  } catch (error) {
    await discardPendingFactoryContent(db, store, input.ownerId, [contentId]);
    if (error instanceof FactoryDocumentNameConflictError) return { status: 'name_conflict' };
    if (error instanceof FactoryDocumentLimitError) return { status: 'limit_reached' };
    if (error instanceof FactoryDocumentInvalidContextError) return { status: 'invalid_request' };
    if (error instanceof FactoryDocumentTaskMissingError) return { status: 'not_found' };
    if (isDocumentNameConstraint(error)) return { status: 'name_conflict' };
    throw error;
  }
}

export async function reviseFactoryDocument(
  db: FactoryDatabase,
  store: FactoryBlobStore,
  input: {
    ownerId: string;
    taskId: string;
    documentId: string;
    idempotencyKey: string;
    input: ReviseFactoryDocumentInput;
  }
): Promise<ReviseFactoryDocumentResult> {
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
    storedResponseSchema: factoryDocumentSummarySchema,
  };
  const preflight = await checkFactoryIdempotentWrite(idempotency);
  if (preflight.status === 'replayed') return preflight;
  if (preflight.status === 'conflict') return preflight;

  const current = await loadDocumentState(db, input.ownerId, input.taskId, input.documentId);
  if (!current) return { status: 'not_found' };
  if (current.summary.version !== input.input.expectedVersion) {
    const recheck = await checkFactoryIdempotentWrite(idempotency);
    if (recheck.status === 'replayed') return recheck;
    if (recheck.status === 'conflict') return recheck;
    return { status: 'stale_version' };
  }
  if (current.summary.retiredAt !== null) {
    const recheck = await checkFactoryIdempotentWrite(idempotency);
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

  const [contentId] = await stageFactoryContentBatch(db, store, input.ownerId, [
    input.input.content,
  ]);
  if (!contentId) throw new Error('Factory document content was not staged');

  try {
    const result = await runFactoryIdempotentWrite({
      ...idempotency,
      responseSchema: factoryDocumentSummarySchema,
      write: async tx => {
        const lockedContext = await lockDocumentTaskContext(tx, input.ownerId, input.taskId);
        if (!lockedContext) throw new FactoryDocumentTaskMissingError();
        if (role !== null && !lockedContext.workflow.documentRoles.includes(role)) {
          throw new FactoryDocumentInvalidContextError();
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
        if (!updated) throw new FactoryDocumentStaleError();
        await publishFactoryContent(tx, input.ownerId, contentId);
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
      await discardPendingFactoryContent(db, store, input.ownerId, [contentId]);
    }
    return result;
  } catch (error) {
    await discardPendingFactoryContent(db, store, input.ownerId, [contentId]);
    if (error instanceof FactoryDocumentStaleError) return { status: 'stale_version' };
    if (error instanceof FactoryDocumentInvalidContextError) return { status: 'invalid_request' };
    if (error instanceof FactoryDocumentTaskMissingError) return { status: 'not_found' };
    throw error;
  }
}

export async function retireFactoryDocument(
  db: FactoryDatabase,
  input: {
    ownerId: string;
    taskId: string;
    documentId: string;
    idempotencyKey: string;
    input: RetireFactoryDocumentInput;
  }
): Promise<RetireFactoryDocumentResult> {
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
    storedResponseSchema: factoryDocumentSummarySchema,
  };
  const preflight = await checkFactoryIdempotentWrite(idempotency);
  if (preflight.status === 'replayed') return preflight;
  if (preflight.status === 'conflict') return preflight;

  const current = await loadDocumentState(db, input.ownerId, input.taskId, input.documentId);
  if (!current) return { status: 'not_found' };
  if (current.summary.version !== input.input.expectedVersion) {
    const recheck = await checkFactoryIdempotentWrite(idempotency);
    if (recheck.status === 'replayed') return recheck;
    if (recheck.status === 'conflict') return recheck;
    return { status: 'stale_version' };
  }
  if (current.summary.retiredAt !== null) {
    const recheck = await checkFactoryIdempotentWrite(idempotency);
    if (recheck.status === 'replayed') return recheck;
    if (recheck.status === 'conflict') return recheck;
    return { status: 'document_retired' };
  }

  try {
    return await runFactoryIdempotentWrite({
      ...idempotency,
      responseSchema: factoryDocumentSummarySchema,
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
        if (!updated) throw new FactoryDocumentStaleError();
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
    if (error instanceof FactoryDocumentStaleError) return { status: 'stale_version' };
    throw error;
  }
}
