import { and, asc, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getUniqueViolationConstraint } from '@/lib/db-errors';
import type { KFactoryDatabase } from './database';
import { kfactoryDocumentUnitIdSchema } from './documents';
import {
  checkKFactoryIdempotentWrite,
  runKFactoryIdempotentWrite,
  type KFactoryIdempotentWriteResult,
} from './idempotency';
import { resolveKFactoryActorUserId } from './actor';
import { appendKFactoryJournalEntry } from './journal';
import {
  configurationRevisions,
  configurations,
  documentRevisions,
  documents,
  taskRevisions,
  tasks,
} from './schema';
import {
  kfactoryWorkflowDefinitionSchema,
  kfactoryWorkflowNameSchema,
  resolveKFactoryWorkflowDefinition,
  type KFactoryWorkflowDefinition,
} from './workflows';
import {
  artifactAcknowledgments,
  artifactAcceptances,
  artifactConsumptions,
  artifactPublications,
} from './handoff-schema';
import {
  kfactoryTaskRevisionContainsUnits,
  loadKFactoryTaskContext,
  loadKFactoryTaskRevisionContext,
  lockKFactoryTaskContext,
} from './task-context';

export const MAX_KFACTORY_ARTIFACT_REQUEST_BYTES = 2 * 1024 * 1024;
export const MAX_KFACTORY_ARTIFACT_LIST_LIMIT = 100;

export type KFactoryConsumerChangePolicy = KFactoryWorkflowDefinition['consumerChangePolicy'];

export const publishKFactoryArtifactInputSchema = z
  .object({
    producerUnitId: kfactoryDocumentUnitIdSchema,
    documentRevisionId: z.uuid(),
  })
  .strict();
export type PublishKFactoryArtifactInput = z.infer<typeof publishKFactoryArtifactInputSchema>;

export const kfactoryArtifactAcceptanceDecisionInputSchema = z
  .object({
    expectedVersion: z.number().int().min(0),
  })
  .strict();
export type KFactoryArtifactAcceptanceDecisionInput = z.infer<
  typeof kfactoryArtifactAcceptanceDecisionInputSchema
>;

export const recordKFactoryArtifactConsumptionInputSchema = z
  .object({
    consumerUnitId: kfactoryDocumentUnitIdSchema,
    expectedConsumptionVersion: z.number().int().min(0),
    attemptId: z.string().min(1).max(200).nullable().optional(),
  })
  .strict();
export type RecordKFactoryArtifactConsumptionInput = z.infer<
  typeof recordKFactoryArtifactConsumptionInputSchema
>;

export const acknowledgeKFactoryArtifactConsumptionInputSchema = z
  .object({
    publicationId: z.uuid(),
    expectedConsumptionVersion: z.number().int().min(1),
  })
  .strict();
export type AcknowledgeKFactoryArtifactConsumptionInput = z.infer<
  typeof acknowledgeKFactoryArtifactConsumptionInputSchema
>;

export type KFactoryArtifactRevision = {
  id: string;
  documentId: string;
  version: number;
  role: string | null;
  mediaType: string;
  createdBy: string;
  createdAt: string;
};

export type KFactoryArtifactAcceptanceState = {
  accepted: boolean;
  status: 'pending' | 'accepted' | 'withdrawn';
  version: number;
  decidedAt: string | null;
  decidedBy: string | null;
};

export type KFactoryArtifactAcceptanceReceipt = {
  id: string;
  action: 'accept' | 'withdraw';
  actor: string;
  version: number;
  createdAt: string;
};

export type KFactoryArtifactPublicationSummary = {
  id: string;
  taskId: string;
  producerUnitId: string;
  documentId: string;
  documentName: string;
  documentScope: 'task' | 'unit';
  documentUnitId: string | null;
  documentRetiredAt: string | null;
  version: number;
  revision: KFactoryArtifactRevision;
  supersedesPublicationId: string | null;
  acceptance: KFactoryArtifactAcceptanceState;
  createdBy: string;
  createdAt: string;
};

export type KFactoryArtifactPublicationDetail = KFactoryArtifactPublicationSummary & {
  acceptanceHistory: KFactoryArtifactAcceptanceReceipt[];
};

export type KFactoryArtifactPublicationReference = {
  id: string;
  producerUnitId: string;
  version: number;
  documentId: string;
  documentName: string;
  documentRevisionId: string;
  documentRevisionVersion: number;
  documentRevisionRole: string | null;
  createdAt: string;
};

export type KFactoryArtifactAcceptanceDecision = {
  publicationId: string;
  acceptance: KFactoryArtifactAcceptanceState;
  receipt: KFactoryArtifactAcceptanceReceipt;
};

export type KFactoryArtifactConsumption = {
  id: string;
  taskId: string;
  consumerUnitId: string;
  publicationId: string;
  publicationVersion: number;
  producerUnitId: string;
  documentId: string;
  documentName: string;
  documentScope: 'task' | 'unit';
  documentUnitId: string | null;
  documentRetiredAt: string | null;
  documentRevisionId: string;
  documentRevisionVersion: number;
  documentRevisionRole: string | null;
  documentRevisionMediaType: string;
  version: number;
  attemptId: string | null;
  createdBy: string;
  createdAt: string;
};

export type KFactoryArtifactConsumptionSummary = KFactoryArtifactConsumption & {
  current: boolean;
};

export type KFactoryArtifactAcknowledgment = {
  id: string;
  taskId: string;
  consumptionId: string;
  consumerUnitId: string;
  publicationId: string;
  publicationVersion: number;
  documentId: string;
  documentRevisionId: string;
  actor: string;
  createdAt: string;
};

export type KFactoryArtifactRevisionPointer = {
  publicationId: string;
  publicationVersion: number;
  documentId: string;
  documentRevisionId: string;
  documentRevisionVersion: number;
  revisionUrl: string;
  downloadUrl: string;
};

export type KFactoryArtifactDriftAcknowledgment = {
  id: string;
  publicationId: string;
  publicationVersion: number;
  actor: string;
  createdAt: string;
};

export type KFactoryArtifactConsumerDrift = {
  consumerUnitId: string;
  affected: boolean;
  relation: 'affected' | 'current' | 'ahead';
  requiredAction: 'none' | 'notify' | 'acknowledge' | 'revalidate' | 'block';
  acknowledged: boolean;
  acknowledgment: KFactoryArtifactDriftAcknowledgment | null;
  consumption: KFactoryArtifactConsumption;
  pinned: KFactoryArtifactRevisionPointer;
  target: KFactoryArtifactRevisionPointer;
};

export type KFactoryArtifactConsumersResult = {
  publication: KFactoryArtifactPublicationSummary;
  policy: KFactoryConsumerChangePolicy;
  consumers: KFactoryArtifactConsumerDrift[];
  affectedCount: number;
};

const kfactoryArtifactRevisionSchema: z.ZodType<KFactoryArtifactRevision> = z
  .object({
    id: z.uuid(),
    documentId: z.uuid(),
    version: z.number().int().min(1),
    role: kfactoryWorkflowNameSchema.nullable(),
    mediaType: z.string().min(1),
    createdBy: z.string().min(1),
    createdAt: z.iso.datetime(),
  })
  .strict();

const kfactoryArtifactAcceptanceStateSchema: z.ZodType<KFactoryArtifactAcceptanceState> = z
  .object({
    accepted: z.boolean(),
    status: z.enum(['pending', 'accepted', 'withdrawn']),
    version: z.number().int().min(0),
    decidedAt: z.iso.datetime().nullable(),
    decidedBy: z.string().min(1).nullable(),
  })
  .strict();

const kfactoryArtifactAcceptanceReceiptSchema: z.ZodType<KFactoryArtifactAcceptanceReceipt> = z
  .object({
    id: z.uuid(),
    action: z.enum(['accept', 'withdraw']),
    actor: z.string().min(1),
    version: z.number().int().min(1),
    createdAt: z.iso.datetime(),
  })
  .strict();

export const kfactoryArtifactPublicationSummarySchema: z.ZodType<KFactoryArtifactPublicationSummary> =
  z
    .object({
      id: z.uuid(),
      taskId: z.uuid(),
      producerUnitId: kfactoryDocumentUnitIdSchema,
      documentId: z.uuid(),
      documentName: z.string().min(1),
      documentScope: z.enum(['task', 'unit']),
      documentUnitId: kfactoryDocumentUnitIdSchema.nullable(),
      documentRetiredAt: z.iso.datetime().nullable(),
      version: z.number().int().min(1),
      revision: kfactoryArtifactRevisionSchema,
      supersedesPublicationId: z.uuid().nullable(),
      acceptance: kfactoryArtifactAcceptanceStateSchema,
      createdBy: z.string().min(1),
      createdAt: z.iso.datetime(),
    })
    .strict();

const kfactoryArtifactAcceptanceDecisionSchema: z.ZodType<KFactoryArtifactAcceptanceDecision> = z
  .object({
    publicationId: z.uuid(),
    acceptance: kfactoryArtifactAcceptanceStateSchema,
    receipt: kfactoryArtifactAcceptanceReceiptSchema,
  })
  .strict();

const kfactoryArtifactConsumptionSchema: z.ZodType<KFactoryArtifactConsumption> = z
  .object({
    id: z.uuid(),
    taskId: z.uuid(),
    consumerUnitId: kfactoryDocumentUnitIdSchema,
    publicationId: z.uuid(),
    publicationVersion: z.number().int().min(1),
    producerUnitId: kfactoryDocumentUnitIdSchema,
    documentId: z.uuid(),
    documentName: z.string().min(1),
    documentScope: z.enum(['task', 'unit']),
    documentUnitId: kfactoryDocumentUnitIdSchema.nullable(),
    documentRetiredAt: z.iso.datetime().nullable(),
    documentRevisionId: z.uuid(),
    documentRevisionVersion: z.number().int().min(1),
    documentRevisionRole: kfactoryWorkflowNameSchema.nullable(),
    documentRevisionMediaType: z.string().min(1),
    version: z.number().int().min(1),
    attemptId: z.string().min(1).nullable(),
    createdBy: z.string().min(1),
    createdAt: z.iso.datetime(),
  })
  .strict();

const kfactoryArtifactAcknowledgmentSchema: z.ZodType<KFactoryArtifactAcknowledgment> = z
  .object({
    id: z.uuid(),
    taskId: z.uuid(),
    consumptionId: z.uuid(),
    consumerUnitId: kfactoryDocumentUnitIdSchema,
    publicationId: z.uuid(),
    publicationVersion: z.number().int().min(1),
    documentId: z.uuid(),
    documentRevisionId: z.uuid(),
    actor: z.string().min(1),
    createdAt: z.iso.datetime(),
  })
  .strict();

export class KFactoryArtifactCursorError extends Error {
  constructor() {
    super('KFactory artifact cursor is invalid');
  }
}

export class KFactoryConsumptionCursorError extends Error {
  constructor() {
    super('KFactory consumption cursor is invalid');
  }
}

class KFactoryArtifactNotFoundError extends Error {
  constructor() {
    super('KFactory artifact resource is unavailable');
  }
}

class KFactoryArtifactInvalidContextError extends Error {
  constructor() {
    super('KFactory artifact context is invalid');
  }
}

class KFactoryArtifactWrongProducerError extends Error {
  constructor() {
    super('KFactory artifact producer is invalid');
  }
}

class KFactoryArtifactRetiredError extends Error {
  constructor() {
    super('KFactory document is retired');
  }
}

class KFactoryArtifactStaleAcceptanceError extends Error {
  constructor() {
    super('KFactory artifact acceptance is stale');
  }
}

class KFactoryArtifactAlreadyAcceptedError extends Error {
  constructor() {
    super('KFactory artifact is already accepted');
  }
}

class KFactoryArtifactNotAcceptedError extends Error {
  constructor() {
    super('KFactory artifact is not accepted');
  }
}

class KFactoryArtifactStaleConsumptionError extends Error {
  constructor() {
    super('KFactory artifact consumption is stale');
  }
}

class KFactoryArtifactAlreadyCurrentError extends Error {
  constructor() {
    super('KFactory artifact consumption is already current');
  }
}

class KFactoryArtifactAlreadyAcknowledgedError extends Error {
  constructor() {
    super('KFactory artifact drift is already acknowledged');
  }
}

type PublicationRow = {
  id: string;
  taskId: string;
  producerUnitId: string;
  documentId: string;
  documentRevisionId: string;
  version: number;
  supersedesPublicationId: string | null;
  createdBy: string;
  createdAt: Date;
  documentName: string;
  documentUnitId: string | null;
  documentRetiredAt: Date | null;
  documentRevisionVersion: number;
  documentRevisionRole: string | null;
  documentRevisionMediaType: string;
  documentRevisionCreatedBy: string;
  documentRevisionCreatedAt: Date;
};

type PublicationQueryExecutor = Pick<KFactoryDatabase, 'select'>;

const publicationDocumentJoin = and(
  eq(documents.id, artifactPublications.documentId),
  eq(documents.taskId, artifactPublications.taskId),
  eq(documents.ownerId, artifactPublications.ownerId)
);

const publicationRevisionJoin = and(
  eq(documentRevisions.id, artifactPublications.documentRevisionId),
  eq(documentRevisions.documentId, artifactPublications.documentId),
  eq(documentRevisions.taskId, artifactPublications.taskId)
);

const publicationSelection = {
  id: artifactPublications.id,
  taskId: artifactPublications.taskId,
  producerUnitId: artifactPublications.producerUnitId,
  documentId: artifactPublications.documentId,
  documentRevisionId: artifactPublications.documentRevisionId,
  version: artifactPublications.version,
  supersedesPublicationId: artifactPublications.supersedesPublicationId,
  createdBy: artifactPublications.createdBy,
  createdAt: artifactPublications.createdAt,
  documentName: documents.name,
  documentUnitId: documents.unitId,
  documentRetiredAt: documents.retiredAt,
  documentRevisionVersion: documentRevisions.version,
  documentRevisionRole: documentRevisions.role,
  documentRevisionMediaType: documentRevisions.mediaType,
  documentRevisionCreatedBy: documentRevisions.createdBy,
  documentRevisionCreatedAt: documentRevisions.createdAt,
};

function toPublicationSummary(
  row: PublicationRow,
  acceptance: KFactoryArtifactAcceptanceState
): KFactoryArtifactPublicationSummary {
  return {
    id: row.id,
    taskId: row.taskId,
    producerUnitId: row.producerUnitId,
    documentId: row.documentId,
    documentName: row.documentName,
    documentScope: row.documentUnitId === null ? 'task' : 'unit',
    documentUnitId: row.documentUnitId,
    documentRetiredAt: row.documentRetiredAt === null ? null : row.documentRetiredAt.toISOString(),
    version: row.version,
    revision: {
      id: row.documentRevisionId,
      documentId: row.documentId,
      version: row.documentRevisionVersion,
      role: row.documentRevisionRole,
      mediaType: row.documentRevisionMediaType,
      createdBy: row.documentRevisionCreatedBy,
      createdAt: row.documentRevisionCreatedAt.toISOString(),
    },
    supersedesPublicationId: row.supersedesPublicationId,
    acceptance,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
  };
}

function pendingAcceptanceState(): KFactoryArtifactAcceptanceState {
  return {
    accepted: false,
    status: 'pending',
    version: 0,
    decidedAt: null,
    decidedBy: null,
  };
}

function acceptanceStateFromRows(rows: readonly KFactoryArtifactAcceptanceReceipt[]) {
  const latest = rows.at(-1);
  if (!latest) return pendingAcceptanceState();
  return {
    accepted: latest.action === 'accept',
    status: latest.action === 'accept' ? ('accepted' as const) : ('withdrawn' as const),
    version: latest.version,
    decidedAt: latest.createdAt,
    decidedBy: latest.actor,
  } satisfies KFactoryArtifactAcceptanceState;
}

async function loadAcceptanceReceipts(
  db: PublicationQueryExecutor,
  input: { ownerId: string; taskId: string; publicationIds: readonly string[] }
): Promise<Map<string, KFactoryArtifactAcceptanceReceipt[]>> {
  const receipts = new Map<string, KFactoryArtifactAcceptanceReceipt[]>();
  if (input.publicationIds.length === 0) return receipts;
  const rows = await db
    .select({
      id: artifactAcceptances.id,
      publicationId: artifactAcceptances.publicationId,
      action: artifactAcceptances.action,
      actor: artifactAcceptances.actor,
      version: artifactAcceptances.version,
      createdAt: artifactAcceptances.createdAt,
    })
    .from(artifactAcceptances)
    .where(
      and(
        eq(artifactAcceptances.ownerId, input.ownerId),
        eq(artifactAcceptances.taskId, input.taskId),
        inArray(artifactAcceptances.publicationId, [...input.publicationIds])
      )
    )
    .orderBy(asc(artifactAcceptances.publicationId), asc(artifactAcceptances.version));
  for (const row of rows) {
    const list = receipts.get(row.publicationId) ?? [];
    list.push({
      id: row.id,
      action: row.action === 'accept' ? 'accept' : 'withdraw',
      actor: row.actor,
      version: row.version,
      createdAt: row.createdAt.toISOString(),
    });
    receipts.set(row.publicationId, list);
  }
  return receipts;
}

export async function loadKFactoryArtifactPublicationSummaries(
  db: PublicationQueryExecutor,
  input: { ownerId: string; taskId: string; publicationIds: readonly string[] }
): Promise<Map<string, KFactoryArtifactPublicationSummary>> {
  const ids = [...new Set(input.publicationIds)];
  if (ids.length === 0) return new Map();
  const [rows, receipts] = await Promise.all([
    db
      .select(publicationSelection)
      .from(artifactPublications)
      .innerJoin(documents, publicationDocumentJoin)
      .innerJoin(documentRevisions, publicationRevisionJoin)
      .where(
        and(
          eq(artifactPublications.ownerId, input.ownerId),
          eq(artifactPublications.taskId, input.taskId),
          inArray(artifactPublications.id, ids)
        )
      ),
    loadAcceptanceReceipts(db, {
      ownerId: input.ownerId,
      taskId: input.taskId,
      publicationIds: ids,
    }),
  ]);
  return new Map(
    rows.map(row => [
      row.id,
      toPublicationSummary(row, acceptanceStateFromRows(receipts.get(row.id) ?? [])),
    ])
  );
}

async function loadKFactoryTaskConsumerPolicy(
  db: PublicationQueryExecutor,
  ownerId: string,
  taskId: string
): Promise<KFactoryConsumerChangePolicy | null> {
  const [row] = await db
    .select({
      taskId: tasks.id,
      configurationRevisionId: configurationRevisions.id,
      workflow: configurationRevisions.workflow,
    })
    .from(tasks)
    .innerJoin(
      taskRevisions,
      and(eq(taskRevisions.id, tasks.currentRevisionId), eq(taskRevisions.taskId, tasks.id))
    )
    .leftJoin(
      configurations,
      and(eq(configurations.id, taskRevisions.configurationId), eq(configurations.ownerId, ownerId))
    )
    .leftJoin(
      configurationRevisions,
      and(
        eq(configurationRevisions.id, taskRevisions.configurationRevisionId),
        eq(configurationRevisions.configurationId, configurations.id)
      )
    )
    .where(and(eq(tasks.id, taskId), eq(tasks.ownerId, ownerId)))
    .limit(1);
  if (!row) return null;
  if (row.configurationRevisionId === null) {
    throw new Error('KFactory task configuration pin is unavailable');
  }
  const workflow =
    row.workflow === null ? null : kfactoryWorkflowDefinitionSchema.parse(row.workflow);
  return resolveKFactoryWorkflowDefinition(workflow).consumerChangePolicy;
}

async function loadPublicationRow(
  db: PublicationQueryExecutor,
  input: { ownerId: string; taskId: string; publicationId: string }
): Promise<PublicationRow | null> {
  const [row] = await db
    .select(publicationSelection)
    .from(artifactPublications)
    .innerJoin(documents, publicationDocumentJoin)
    .innerJoin(documentRevisions, publicationRevisionJoin)
    .where(
      and(
        eq(artifactPublications.ownerId, input.ownerId),
        eq(artifactPublications.taskId, input.taskId),
        eq(artifactPublications.id, input.publicationId)
      )
    )
    .limit(1);
  return row ?? null;
}

async function loadLatestPublicationRowForDocument(
  db: PublicationQueryExecutor,
  input: { ownerId: string; taskId: string; documentId: string }
): Promise<PublicationRow | null> {
  const [row] = await db
    .select(publicationSelection)
    .from(artifactPublications)
    .innerJoin(documents, publicationDocumentJoin)
    .innerJoin(documentRevisions, publicationRevisionJoin)
    .where(
      and(
        eq(artifactPublications.ownerId, input.ownerId),
        eq(artifactPublications.taskId, input.taskId),
        eq(artifactPublications.documentId, input.documentId)
      )
    )
    .orderBy(desc(artifactPublications.version))
    .limit(1);
  return row ?? null;
}

async function loadDocumentRevisionForPublish(
  db: PublicationQueryExecutor,
  input: { ownerId: string; taskId: string; documentRevisionId: string }
) {
  const [row] = await db
    .select({
      documentId: documents.id,
      documentUnitId: documents.unitId,
      documentMilestoneId: documents.milestoneId,
      documentRetiredAt: documents.retiredAt,
    })
    .from(documentRevisions)
    .innerJoin(
      documents,
      and(
        eq(documents.id, documentRevisions.documentId),
        eq(documents.taskId, documentRevisions.taskId),
        eq(documents.ownerId, input.ownerId)
      )
    )
    .where(
      and(
        eq(documentRevisions.id, input.documentRevisionId),
        eq(documentRevisions.taskId, input.taskId),
        eq(documents.ownerId, input.ownerId),
        eq(documents.taskId, input.taskId)
      )
    )
    .limit(1);
  return row ?? null;
}

export type ListKFactoryArtifactsInput = {
  producerUnitId?: string;
  consumerUnitId?: string;
  documentId?: string;
  role?: string;
  limit?: number;
  cursor?: string | null;
};

export type ListKFactoryArtifactsResult =
  | {
      status: 'ok';
      artifacts: KFactoryArtifactPublicationSummary[];
      nextCursor: string | null;
    }
  | { status: 'invalid_request' }
  | { status: 'not_found' };

async function loadCurrentConsumptionPublicationIds(
  db: PublicationQueryExecutor,
  input: { ownerId: string; taskId: string; consumerUnitId: string }
): Promise<string[]> {
  const rows = await db
    .select({ publicationId: artifactConsumptions.publicationId })
    .from(artifactConsumptions)
    .where(
      and(
        eq(artifactConsumptions.ownerId, input.ownerId),
        eq(artifactConsumptions.taskId, input.taskId),
        eq(artifactConsumptions.consumerUnitId, input.consumerUnitId),
        sql`not exists (select 1 from factory.artifact_consumptions later_consumption where later_consumption.task_id = ${artifactConsumptions.taskId} and later_consumption.consumer_unit_id = ${artifactConsumptions.consumerUnitId} and later_consumption.document_id = ${artifactConsumptions.documentId} and later_consumption.version > ${artifactConsumptions.version})`
      )
    );
  return rows.map(row => row.publicationId);
}

export async function listKFactoryArtifacts(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  input: ListKFactoryArtifactsInput = {}
): Promise<ListKFactoryArtifactsResult> {
  const parsedLimit = z
    .number()
    .int()
    .min(1)
    .max(MAX_KFACTORY_ARTIFACT_LIST_LIMIT)
    .safeParse(input.limit ?? 20);
  if (!parsedLimit.success) return { status: 'invalid_request' };
  if (
    input.producerUnitId !== undefined &&
    !kfactoryDocumentUnitIdSchema.safeParse(input.producerUnitId).success
  ) {
    return { status: 'invalid_request' };
  }
  if (
    input.consumerUnitId !== undefined &&
    !kfactoryDocumentUnitIdSchema.safeParse(input.consumerUnitId).success
  ) {
    return { status: 'invalid_request' };
  }
  if (input.documentId !== undefined && !z.uuid().safeParse(input.documentId).success) {
    return { status: 'invalid_request' };
  }
  if (input.role !== undefined && !kfactoryWorkflowNameSchema.safeParse(input.role).success) {
    return { status: 'invalid_request' };
  }

  const context = await loadKFactoryTaskRevisionContext(db, ownerId, taskId);
  if (!context) return { status: 'not_found' };
  const unitFilters = [input.producerUnitId, input.consumerUnitId].filter(
    (unitId): unitId is string => unitId !== undefined
  );
  if (
    unitFilters.length > 0 &&
    !(await kfactoryTaskRevisionContainsUnits(db, context.currentRevisionId, unitFilters))
  ) {
    return { status: 'not_found' };
  }

  let parsedCursorId: string | undefined;
  if (input.cursor !== undefined && input.cursor !== null) {
    const parsedCursor = z.uuid().safeParse(input.cursor);
    if (!parsedCursor.success) throw new KFactoryArtifactCursorError();
    parsedCursorId = parsedCursor.data;
  }

  let consumerPublicationIds: string[] | undefined;
  if (input.consumerUnitId !== undefined) {
    consumerPublicationIds = await loadCurrentConsumptionPublicationIds(db, {
      ownerId,
      taskId,
      consumerUnitId: input.consumerUnitId,
    });
    if (consumerPublicationIds.length === 0) {
      if (parsedCursorId !== undefined) throw new KFactoryArtifactCursorError();
      return { status: 'ok', artifacts: [], nextCursor: null };
    }
  }

  const baseWhere = and(
    eq(artifactPublications.ownerId, ownerId),
    eq(artifactPublications.taskId, taskId),
    input.producerUnitId !== undefined
      ? eq(artifactPublications.producerUnitId, input.producerUnitId)
      : undefined,
    input.documentId !== undefined
      ? eq(artifactPublications.documentId, input.documentId)
      : undefined,
    input.role !== undefined ? eq(documentRevisions.role, input.role) : undefined,
    consumerPublicationIds !== undefined
      ? inArray(artifactPublications.id, consumerPublicationIds)
      : undefined
  );

  let cursorFilter: SQL | undefined;
  if (parsedCursorId !== undefined) {
    const [anchor] = await db
      .select({ createdAt: artifactPublications.createdAt, id: artifactPublications.id })
      .from(artifactPublications)
      .innerJoin(documents, publicationDocumentJoin)
      .innerJoin(documentRevisions, publicationRevisionJoin)
      .where(and(baseWhere, eq(artifactPublications.id, parsedCursorId)))
      .limit(1);
    if (!anchor) throw new KFactoryArtifactCursorError();
    cursorFilter = sql`(${artifactPublications.createdAt}, ${artifactPublications.id}) < (${anchor.createdAt}, ${anchor.id})`;
  }

  const rows = await db
    .select(publicationSelection)
    .from(artifactPublications)
    .innerJoin(documents, publicationDocumentJoin)
    .innerJoin(documentRevisions, publicationRevisionJoin)
    .where(and(baseWhere, cursorFilter))
    .orderBy(desc(artifactPublications.createdAt), desc(artifactPublications.id))
    .limit(parsedLimit.data + 1);

  const page = rows.slice(0, parsedLimit.data);
  const receipts = await loadAcceptanceReceipts(db, {
    ownerId,
    taskId,
    publicationIds: page.map(row => row.id),
  });
  const nextCursor = rows.length > parsedLimit.data ? (page.at(-1)?.id ?? null) : null;
  return {
    status: 'ok',
    artifacts: page.map(row =>
      toPublicationSummary(row, acceptanceStateFromRows(receipts.get(row.id) ?? []))
    ),
    nextCursor,
  };
}

export async function getKFactoryArtifact(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  publicationId: string
): Promise<KFactoryArtifactPublicationDetail | null> {
  const row = await loadPublicationRow(db, { ownerId, taskId, publicationId });
  if (!row) return null;
  const receipts = await loadAcceptanceReceipts(db, {
    ownerId,
    taskId,
    publicationIds: [publicationId],
  });
  const history = receipts.get(publicationId) ?? [];
  return {
    ...toPublicationSummary(row, acceptanceStateFromRows(history)),
    acceptanceHistory: history,
  };
}

export async function publishKFactoryArtifact(
  db: KFactoryDatabase,
  input: {
    ownerId: string;
    actorUserId?: string;
    taskId: string;
    idempotencyKey: string;
    input: PublishKFactoryArtifactInput;
  }
): Promise<
  | KFactoryIdempotentWriteResult<KFactoryArtifactPublicationSummary>
  | { status: 'not_found' }
  | { status: 'invalid_request' }
  | { status: 'wrong_producer' }
  | { status: 'document_retired' }
> {
  const actorUserId = resolveKFactoryActorUserId(input);
  const request = {
    taskId: input.taskId,
    producerUnitId: input.input.producerUnitId,
    documentRevisionId: input.input.documentRevisionId,
  };
  const idempotency = {
    db,
    ownerId: input.ownerId,
    actorId: actorUserId,
    scope: 'artifacts.publish',
    key: input.idempotencyKey,
    request,
    storedResponseSchema: kfactoryArtifactPublicationSummarySchema,
  };
  try {
    return await runKFactoryIdempotentWrite({
      ...idempotency,
      responseSchema: kfactoryArtifactPublicationSummarySchema,
      write: async tx => {
        const locked = await lockKFactoryTaskContext(tx, input.ownerId, input.taskId);
        if (!locked) throw new KFactoryArtifactNotFoundError();
        if (!locked.unitIds.has(input.input.producerUnitId)) {
          throw new KFactoryArtifactInvalidContextError();
        }
        const lockedRevision = await loadDocumentRevisionForPublish(tx, {
          ownerId: input.ownerId,
          taskId: input.taskId,
          documentRevisionId: input.input.documentRevisionId,
        });
        if (!lockedRevision) throw new KFactoryArtifactNotFoundError();
        if (lockedRevision.documentMilestoneId !== null)
          throw new KFactoryArtifactInvalidContextError();
        if (
          lockedRevision.documentUnitId !== null &&
          lockedRevision.documentUnitId !== input.input.producerUnitId
        ) {
          throw new KFactoryArtifactWrongProducerError();
        }
        if (lockedRevision.documentRetiredAt !== null) throw new KFactoryArtifactRetiredError();
        const previous = await loadLatestPublicationRowForDocument(tx, {
          ownerId: input.ownerId,
          taskId: input.taskId,
          documentId: lockedRevision.documentId,
        });
        if (previous && previous.producerUnitId !== input.input.producerUnitId) {
          throw new KFactoryArtifactWrongProducerError();
        }
        const publicationId = randomUUID();
        const now = new Date();
        const version = previous ? previous.version + 1 : 1;
        await tx.insert(artifactPublications).values({
          id: publicationId,
          ownerId: input.ownerId,
          taskId: input.taskId,
          producerUnitId: input.input.producerUnitId,
          documentId: lockedRevision.documentId,
          documentRevisionId: input.input.documentRevisionId,
          version,
          supersedesPublicationId: previous?.id ?? null,
          createdBy: actorUserId,
          createdAt: now,
        });
        await appendKFactoryJournalEntry(tx, {
          ownerId: input.ownerId,
          actor: { kind: 'user', userId: actorUserId },
          action: 'publish_artifact',
          target: `artifact_publication:${publicationId}`,
          outcome: 'accepted',
          taskId: input.taskId,
          documentId: lockedRevision.documentId,
          documentRevisionId: input.input.documentRevisionId,
          version,
        });
        const inserted = await loadPublicationRow(tx, {
          ownerId: input.ownerId,
          taskId: input.taskId,
          publicationId,
        });
        if (!inserted) throw new Error('KFactory artifact publication is unavailable');
        return toPublicationSummary(inserted, pendingAcceptanceState());
      },
    });
  } catch (error) {
    if (error instanceof KFactoryArtifactNotFoundError) return { status: 'not_found' };
    if (error instanceof KFactoryArtifactInvalidContextError) return { status: 'invalid_request' };
    if (error instanceof KFactoryArtifactWrongProducerError) return { status: 'wrong_producer' };
    if (error instanceof KFactoryArtifactRetiredError) return { status: 'document_retired' };
    throw error;
  }
}

async function decideKFactoryArtifactAcceptance(
  db: KFactoryDatabase,
  input: {
    ownerId: string;
    actorUserId?: string;
    taskId: string;
    publicationId: string;
    idempotencyKey: string;
    input: KFactoryArtifactAcceptanceDecisionInput;
    action: 'accept' | 'withdraw';
  }
): Promise<
  | KFactoryIdempotentWriteResult<KFactoryArtifactAcceptanceDecision>
  | { status: 'not_found' }
  | { status: 'stale_acceptance' }
  | { status: 'already_accepted' }
  | { status: 'not_accepted' }
> {
  const actorUserId = resolveKFactoryActorUserId(input);
  const request = {
    taskId: input.taskId,
    publicationId: input.publicationId,
    expectedVersion: input.input.expectedVersion,
  };
  const idempotency = {
    db,
    ownerId: input.ownerId,
    actorId: actorUserId,
    scope: input.action === 'accept' ? 'artifacts.accept' : 'artifacts.withdraw',
    key: input.idempotencyKey,
    request,
    storedResponseSchema: kfactoryArtifactAcceptanceDecisionSchema,
  };
  const preflight = await checkKFactoryIdempotentWrite(idempotency);
  if (preflight.status === 'replayed' || preflight.status === 'conflict') return preflight;

  const [publication] = await db
    .select({
      id: artifactPublications.id,
      documentId: artifactPublications.documentId,
      documentRevisionId: artifactPublications.documentRevisionId,
    })
    .from(artifactPublications)
    .where(
      and(
        eq(artifactPublications.id, input.publicationId),
        eq(artifactPublications.ownerId, input.ownerId),
        eq(artifactPublications.taskId, input.taskId)
      )
    )
    .limit(1);
  if (!publication) return { status: 'not_found' };

  try {
    return await runKFactoryIdempotentWrite({
      ...idempotency,
      responseSchema: kfactoryArtifactAcceptanceDecisionSchema,
      write: async tx => {
        const lockedContext = await lockKFactoryTaskContext(tx, input.ownerId, input.taskId);
        if (!lockedContext) throw new KFactoryArtifactNotFoundError();
        const [locked] = await tx
          .select({
            id: artifactPublications.id,
            documentId: artifactPublications.documentId,
            documentRevisionId: artifactPublications.documentRevisionId,
          })
          .from(artifactPublications)
          .where(
            and(
              eq(artifactPublications.id, input.publicationId),
              eq(artifactPublications.ownerId, input.ownerId),
              eq(artifactPublications.taskId, input.taskId)
            )
          )
          .limit(1);
        if (!locked) throw new KFactoryArtifactNotFoundError();
        const [latest] = await tx
          .select({
            action: artifactAcceptances.action,
            version: artifactAcceptances.version,
          })
          .from(artifactAcceptances)
          .where(
            and(
              eq(artifactAcceptances.ownerId, input.ownerId),
              eq(artifactAcceptances.taskId, input.taskId),
              eq(artifactAcceptances.publicationId, input.publicationId)
            )
          )
          .orderBy(desc(artifactAcceptances.version))
          .limit(1);
        const currentVersion = latest?.version ?? 0;
        if (input.input.expectedVersion !== currentVersion) {
          throw new KFactoryArtifactStaleAcceptanceError();
        }
        if (input.action === 'accept' && latest?.action === 'accept') {
          throw new KFactoryArtifactAlreadyAcceptedError();
        }
        if (input.action === 'withdraw' && latest?.action !== 'accept') {
          throw new KFactoryArtifactNotAcceptedError();
        }
        const acceptanceId = randomUUID();
        const now = new Date();
        const nextVersion = currentVersion + 1;
        await tx.insert(artifactAcceptances).values({
          id: acceptanceId,
          ownerId: input.ownerId,
          taskId: input.taskId,
          publicationId: input.publicationId,
          action: input.action,
          actor: actorUserId,
          version: nextVersion,
          createdAt: now,
        });
        await appendKFactoryJournalEntry(tx, {
          ownerId: input.ownerId,
          actor: { kind: 'user', userId: actorUserId },
          action: input.action === 'accept' ? 'accept_artifact' : 'withdraw_artifact',
          target: `artifact_publication:${input.publicationId}`,
          outcome: 'accepted',
          taskId: input.taskId,
          documentId: locked.documentId,
          documentRevisionId: locked.documentRevisionId,
          version: nextVersion,
        });
        return {
          publicationId: input.publicationId,
          acceptance: {
            accepted: input.action === 'accept',
            status: input.action === 'accept' ? 'accepted' : 'withdrawn',
            version: nextVersion,
            decidedAt: now.toISOString(),
            decidedBy: actorUserId,
          },
          receipt: {
            id: acceptanceId,
            action: input.action,
            actor: actorUserId,
            version: nextVersion,
            createdAt: now.toISOString(),
          },
        };
      },
    });
  } catch (error) {
    if (error instanceof KFactoryArtifactNotFoundError) return { status: 'not_found' };
    if (error instanceof KFactoryArtifactStaleAcceptanceError) {
      return { status: 'stale_acceptance' };
    }
    if (error instanceof KFactoryArtifactAlreadyAcceptedError) {
      return { status: 'already_accepted' };
    }
    if (error instanceof KFactoryArtifactNotAcceptedError) return { status: 'not_accepted' };
    if (
      getUniqueViolationConstraint(error) ===
      'factory_artifact_acceptances_publication_version_unique'
    ) {
      return { status: 'stale_acceptance' };
    }
    throw error;
  }
}

export function acceptKFactoryArtifact(
  db: KFactoryDatabase,
  input: {
    ownerId: string;
    actorUserId?: string;
    taskId: string;
    publicationId: string;
    idempotencyKey: string;
    input: KFactoryArtifactAcceptanceDecisionInput;
  }
) {
  return decideKFactoryArtifactAcceptance(db, { ...input, action: 'accept' });
}

export function withdrawKFactoryArtifact(
  db: KFactoryDatabase,
  input: {
    ownerId: string;
    actorUserId?: string;
    taskId: string;
    publicationId: string;
    idempotencyKey: string;
    input: KFactoryArtifactAcceptanceDecisionInput;
  }
) {
  return decideKFactoryArtifactAcceptance(db, { ...input, action: 'withdraw' });
}

type ConsumptionRow = {
  id: string;
  taskId: string;
  consumerUnitId: string;
  publicationId: string;
  publicationVersion: number;
  producerUnitId: string;
  documentId: string;
  documentName: string;
  documentUnitId: string | null;
  documentRetiredAt: Date | null;
  documentRevisionId: string;
  documentRevisionVersion: number;
  documentRevisionRole: string | null;
  documentRevisionMediaType: string;
  version: number;
  attemptId: string | null;
  createdBy: string;
  createdAt: Date;
};

const consumptionPublicationJoin = and(
  eq(artifactPublications.id, artifactConsumptions.publicationId),
  eq(artifactPublications.taskId, artifactConsumptions.taskId),
  eq(artifactPublications.ownerId, artifactConsumptions.ownerId)
);

const consumptionDocumentJoin = and(
  eq(documents.id, artifactConsumptions.documentId),
  eq(documents.taskId, artifactConsumptions.taskId),
  eq(documents.ownerId, artifactConsumptions.ownerId)
);

const consumptionRevisionJoin = and(
  eq(documentRevisions.id, artifactConsumptions.documentRevisionId),
  eq(documentRevisions.documentId, artifactConsumptions.documentId),
  eq(documentRevisions.taskId, artifactConsumptions.taskId)
);

const consumptionSelection = {
  id: artifactConsumptions.id,
  taskId: artifactConsumptions.taskId,
  consumerUnitId: artifactConsumptions.consumerUnitId,
  publicationId: artifactConsumptions.publicationId,
  publicationVersion: artifactPublications.version,
  producerUnitId: artifactPublications.producerUnitId,
  documentId: artifactConsumptions.documentId,
  documentName: documents.name,
  documentUnitId: documents.unitId,
  documentRetiredAt: documents.retiredAt,
  documentRevisionId: artifactConsumptions.documentRevisionId,
  documentRevisionVersion: documentRevisions.version,
  documentRevisionRole: documentRevisions.role,
  documentRevisionMediaType: documentRevisions.mediaType,
  version: artifactConsumptions.version,
  attemptId: artifactConsumptions.attemptId,
  createdBy: artifactConsumptions.createdBy,
  createdAt: artifactConsumptions.createdAt,
};

function toConsumption(row: ConsumptionRow): KFactoryArtifactConsumption {
  return {
    id: row.id,
    taskId: row.taskId,
    consumerUnitId: row.consumerUnitId,
    publicationId: row.publicationId,
    publicationVersion: row.publicationVersion,
    producerUnitId: row.producerUnitId,
    documentId: row.documentId,
    documentName: row.documentName,
    documentScope: row.documentUnitId === null ? 'task' : 'unit',
    documentUnitId: row.documentUnitId,
    documentRetiredAt: row.documentRetiredAt === null ? null : row.documentRetiredAt.toISOString(),
    documentRevisionId: row.documentRevisionId,
    documentRevisionVersion: row.documentRevisionVersion,
    documentRevisionRole: row.documentRevisionRole,
    documentRevisionMediaType: row.documentRevisionMediaType,
    version: row.version,
    attemptId: row.attemptId,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function recordKFactoryArtifactConsumption(
  db: KFactoryDatabase,
  input: {
    ownerId: string;
    actorUserId?: string;
    taskId: string;
    publicationId: string;
    idempotencyKey: string;
    input: RecordKFactoryArtifactConsumptionInput;
  }
): Promise<
  | KFactoryIdempotentWriteResult<KFactoryArtifactConsumption>
  | { status: 'not_found' }
  | { status: 'invalid_request' }
  | { status: 'unverified_attempt' }
  | { status: 'stale_version' }
> {
  const actorUserId = resolveKFactoryActorUserId(input);
  const attemptId = input.input.attemptId ?? null;
  const request = {
    taskId: input.taskId,
    publicationId: input.publicationId,
    consumerUnitId: input.input.consumerUnitId,
    expectedConsumptionVersion: input.input.expectedConsumptionVersion,
    attemptId,
  };
  const idempotency = {
    db,
    ownerId: input.ownerId,
    actorId: actorUserId,
    scope: 'artifacts.consume',
    key: input.idempotencyKey,
    request,
    storedResponseSchema: kfactoryArtifactConsumptionSchema,
  };
  const preflight = await checkKFactoryIdempotentWrite(idempotency);
  if (preflight.status === 'replayed' || preflight.status === 'conflict') return preflight;
  if (attemptId !== null) return { status: 'unverified_attempt' };

  const context = await loadKFactoryTaskContext(db, input.ownerId, input.taskId);
  if (!context) return { status: 'not_found' };
  if (!context.unitIds.has(input.input.consumerUnitId)) return { status: 'invalid_request' };
  const publication = await loadPublicationRow(db, {
    ownerId: input.ownerId,
    taskId: input.taskId,
    publicationId: input.publicationId,
  });
  if (!publication) return { status: 'not_found' };
  const [latest] = await db
    .select({ version: artifactConsumptions.version })
    .from(artifactConsumptions)
    .where(
      and(
        eq(artifactConsumptions.ownerId, input.ownerId),
        eq(artifactConsumptions.taskId, input.taskId),
        eq(artifactConsumptions.consumerUnitId, input.input.consumerUnitId),
        eq(artifactConsumptions.documentId, publication.documentId)
      )
    )
    .orderBy(desc(artifactConsumptions.version))
    .limit(1);
  if (input.input.expectedConsumptionVersion !== (latest?.version ?? 0)) {
    const recheck = await checkKFactoryIdempotentWrite(idempotency);
    if (recheck.status === 'replayed' || recheck.status === 'conflict') return recheck;
    return { status: 'stale_version' };
  }

  try {
    return await runKFactoryIdempotentWrite({
      ...idempotency,
      responseSchema: kfactoryArtifactConsumptionSchema,
      write: async tx => {
        const locked = await lockKFactoryTaskContext(tx, input.ownerId, input.taskId);
        if (!locked) throw new KFactoryArtifactNotFoundError();
        if (!locked.unitIds.has(input.input.consumerUnitId)) {
          throw new KFactoryArtifactInvalidContextError();
        }
        const lockedPublication = await loadPublicationRow(tx, {
          ownerId: input.ownerId,
          taskId: input.taskId,
          publicationId: input.publicationId,
        });
        if (!lockedPublication) throw new KFactoryArtifactNotFoundError();
        const [current] = await tx
          .select({ version: artifactConsumptions.version })
          .from(artifactConsumptions)
          .where(
            and(
              eq(artifactConsumptions.ownerId, input.ownerId),
              eq(artifactConsumptions.taskId, input.taskId),
              eq(artifactConsumptions.consumerUnitId, input.input.consumerUnitId),
              eq(artifactConsumptions.documentId, lockedPublication.documentId)
            )
          )
          .orderBy(desc(artifactConsumptions.version))
          .limit(1);
        const currentVersion = current?.version ?? 0;
        if (input.input.expectedConsumptionVersion !== currentVersion) {
          throw new KFactoryArtifactStaleConsumptionError();
        }
        const consumptionId = randomUUID();
        const now = new Date();
        const nextVersion = currentVersion + 1;
        await tx.insert(artifactConsumptions).values({
          id: consumptionId,
          ownerId: input.ownerId,
          taskId: input.taskId,
          consumerUnitId: input.input.consumerUnitId,
          publicationId: input.publicationId,
          documentId: lockedPublication.documentId,
          documentRevisionId: lockedPublication.documentRevisionId,
          version: nextVersion,
          attemptId: null,
          createdBy: actorUserId,
          createdAt: now,
        });
        await appendKFactoryJournalEntry(tx, {
          ownerId: input.ownerId,
          actor: { kind: 'user', userId: actorUserId },
          action: 'record_consumption',
          target: `artifact_consumption:${consumptionId}`,
          outcome: 'accepted',
          taskId: input.taskId,
          documentId: lockedPublication.documentId,
          documentRevisionId: lockedPublication.documentRevisionId,
          version: nextVersion,
        });
        const [inserted] = await tx
          .select(consumptionSelection)
          .from(artifactConsumptions)
          .innerJoin(artifactPublications, consumptionPublicationJoin)
          .innerJoin(documents, consumptionDocumentJoin)
          .innerJoin(documentRevisions, consumptionRevisionJoin)
          .where(
            and(
              eq(artifactConsumptions.id, consumptionId),
              eq(artifactConsumptions.ownerId, input.ownerId),
              eq(artifactConsumptions.taskId, input.taskId)
            )
          )
          .limit(1);
        if (!inserted) throw new Error('KFactory artifact consumption is unavailable');
        return toConsumption(inserted);
      },
    });
  } catch (error) {
    if (error instanceof KFactoryArtifactNotFoundError) return { status: 'not_found' };
    if (error instanceof KFactoryArtifactInvalidContextError) return { status: 'invalid_request' };
    if (error instanceof KFactoryArtifactStaleConsumptionError) {
      return { status: 'stale_version' };
    }
    if (
      getUniqueViolationConstraint(error) ===
      'factory_artifact_consumptions_consumer_version_unique'
    ) {
      return { status: 'stale_version' };
    }
    throw error;
  }
}

export async function acknowledgeKFactoryArtifactConsumption(
  db: KFactoryDatabase,
  input: {
    ownerId: string;
    actorUserId?: string;
    taskId: string;
    consumptionId: string;
    idempotencyKey: string;
    input: AcknowledgeKFactoryArtifactConsumptionInput;
  }
): Promise<
  | KFactoryIdempotentWriteResult<KFactoryArtifactAcknowledgment>
  | { status: 'not_found' }
  | { status: 'invalid_request' }
  | { status: 'stale_version' }
  | { status: 'already_current' }
  | { status: 'already_acknowledged' }
> {
  const actorUserId = resolveKFactoryActorUserId(input);
  const request = {
    taskId: input.taskId,
    consumptionId: input.consumptionId,
    publicationId: input.input.publicationId,
    expectedConsumptionVersion: input.input.expectedConsumptionVersion,
  };
  const idempotency = {
    db,
    ownerId: input.ownerId,
    actorId: actorUserId,
    scope: 'artifacts.acknowledge',
    key: input.idempotencyKey,
    request,
    storedResponseSchema: kfactoryArtifactAcknowledgmentSchema,
  };
  const preflight = await checkKFactoryIdempotentWrite(idempotency);
  if (preflight.status === 'replayed' || preflight.status === 'conflict') return preflight;

  const [consumption] = await db
    .select({
      id: artifactConsumptions.id,
      consumerUnitId: artifactConsumptions.consumerUnitId,
      documentId: artifactConsumptions.documentId,
      version: artifactConsumptions.version,
      pinnedPublicationVersion: artifactPublications.version,
    })
    .from(artifactConsumptions)
    .innerJoin(artifactPublications, consumptionPublicationJoin)
    .where(
      and(
        eq(artifactConsumptions.id, input.consumptionId),
        eq(artifactConsumptions.ownerId, input.ownerId),
        eq(artifactConsumptions.taskId, input.taskId)
      )
    )
    .limit(1);
  if (!consumption) return { status: 'not_found' };
  const [currentConsumption] = await db
    .select({ version: artifactConsumptions.version })
    .from(artifactConsumptions)
    .where(
      and(
        eq(artifactConsumptions.ownerId, input.ownerId),
        eq(artifactConsumptions.taskId, input.taskId),
        eq(artifactConsumptions.consumerUnitId, consumption.consumerUnitId),
        eq(artifactConsumptions.documentId, consumption.documentId)
      )
    )
    .orderBy(desc(artifactConsumptions.version))
    .limit(1);
  if (
    input.input.expectedConsumptionVersion !== consumption.version ||
    (currentConsumption?.version ?? 0) !== consumption.version
  ) {
    const recheck = await checkKFactoryIdempotentWrite(idempotency);
    if (recheck.status === 'replayed' || recheck.status === 'conflict') return recheck;
    return { status: 'stale_version' };
  }
  const [target] = await db
    .select({
      id: artifactPublications.id,
      version: artifactPublications.version,
      documentId: artifactPublications.documentId,
      documentRevisionId: artifactPublications.documentRevisionId,
    })
    .from(artifactPublications)
    .where(
      and(
        eq(artifactPublications.id, input.input.publicationId),
        eq(artifactPublications.ownerId, input.ownerId),
        eq(artifactPublications.taskId, input.taskId)
      )
    )
    .limit(1);
  if (!target) return { status: 'not_found' };
  if (target.documentId !== consumption.documentId) return { status: 'invalid_request' };
  if (target.version === consumption.pinnedPublicationVersion) {
    return { status: 'already_current' };
  }
  if (target.version < consumption.pinnedPublicationVersion) {
    return { status: 'invalid_request' };
  }

  try {
    return await runKFactoryIdempotentWrite({
      ...idempotency,
      responseSchema: kfactoryArtifactAcknowledgmentSchema,
      write: async tx => {
        const lockedContext = await lockKFactoryTaskContext(tx, input.ownerId, input.taskId);
        if (!lockedContext) throw new KFactoryArtifactNotFoundError();
        const [lockedConsumption] = await tx
          .select({
            id: artifactConsumptions.id,
            consumerUnitId: artifactConsumptions.consumerUnitId,
            documentId: artifactConsumptions.documentId,
            version: artifactConsumptions.version,
            pinnedPublicationVersion: artifactPublications.version,
          })
          .from(artifactConsumptions)
          .innerJoin(artifactPublications, consumptionPublicationJoin)
          .where(
            and(
              eq(artifactConsumptions.id, input.consumptionId),
              eq(artifactConsumptions.ownerId, input.ownerId),
              eq(artifactConsumptions.taskId, input.taskId)
            )
          )
          .limit(1);
        if (!lockedConsumption) throw new KFactoryArtifactNotFoundError();
        const [current] = await tx
          .select({ version: artifactConsumptions.version })
          .from(artifactConsumptions)
          .where(
            and(
              eq(artifactConsumptions.ownerId, input.ownerId),
              eq(artifactConsumptions.taskId, input.taskId),
              eq(artifactConsumptions.consumerUnitId, lockedConsumption.consumerUnitId),
              eq(artifactConsumptions.documentId, lockedConsumption.documentId)
            )
          )
          .orderBy(desc(artifactConsumptions.version))
          .limit(1);
        if (
          input.input.expectedConsumptionVersion !== lockedConsumption.version ||
          (current?.version ?? 0) !== lockedConsumption.version
        ) {
          throw new KFactoryArtifactStaleConsumptionError();
        }
        const [lockedTarget] = await tx
          .select({
            id: artifactPublications.id,
            version: artifactPublications.version,
            documentId: artifactPublications.documentId,
            documentRevisionId: artifactPublications.documentRevisionId,
          })
          .from(artifactPublications)
          .where(
            and(
              eq(artifactPublications.id, input.input.publicationId),
              eq(artifactPublications.ownerId, input.ownerId),
              eq(artifactPublications.taskId, input.taskId)
            )
          )
          .limit(1);
        if (!lockedTarget) throw new KFactoryArtifactNotFoundError();
        if (lockedTarget.documentId !== lockedConsumption.documentId) {
          throw new KFactoryArtifactInvalidContextError();
        }
        if (lockedTarget.version === lockedConsumption.pinnedPublicationVersion) {
          throw new KFactoryArtifactAlreadyCurrentError();
        }
        if (lockedTarget.version < lockedConsumption.pinnedPublicationVersion) {
          throw new KFactoryArtifactInvalidContextError();
        }
        const [existing] = await tx
          .select({ id: artifactAcknowledgments.id })
          .from(artifactAcknowledgments)
          .where(
            and(
              eq(artifactAcknowledgments.ownerId, input.ownerId),
              eq(artifactAcknowledgments.taskId, input.taskId),
              eq(artifactAcknowledgments.consumptionId, input.consumptionId),
              eq(artifactAcknowledgments.publicationId, input.input.publicationId)
            )
          )
          .limit(1);
        if (existing) throw new KFactoryArtifactAlreadyAcknowledgedError();
        const acknowledgmentId = randomUUID();
        const now = new Date();
        await tx.insert(artifactAcknowledgments).values({
          id: acknowledgmentId,
          ownerId: input.ownerId,
          taskId: input.taskId,
          consumptionId: input.consumptionId,
          consumerUnitId: lockedConsumption.consumerUnitId,
          publicationId: lockedTarget.id,
          documentId: lockedTarget.documentId,
          documentRevisionId: lockedTarget.documentRevisionId,
          actor: actorUserId,
          createdAt: now,
        });
        await appendKFactoryJournalEntry(tx, {
          ownerId: input.ownerId,
          actor: { kind: 'user', userId: actorUserId },
          action: 'acknowledge_consumption',
          target: `artifact_consumption:${input.consumptionId}`,
          outcome: 'accepted',
          taskId: input.taskId,
          documentId: lockedTarget.documentId,
          documentRevisionId: lockedTarget.documentRevisionId,
          version: lockedTarget.version,
        });
        return {
          id: acknowledgmentId,
          taskId: input.taskId,
          consumptionId: input.consumptionId,
          consumerUnitId: lockedConsumption.consumerUnitId,
          publicationId: lockedTarget.id,
          publicationVersion: lockedTarget.version,
          documentId: lockedTarget.documentId,
          documentRevisionId: lockedTarget.documentRevisionId,
          actor: actorUserId,
          createdAt: now.toISOString(),
        };
      },
    });
  } catch (error) {
    if (error instanceof KFactoryArtifactNotFoundError) return { status: 'not_found' };
    if (error instanceof KFactoryArtifactInvalidContextError) return { status: 'invalid_request' };
    if (error instanceof KFactoryArtifactStaleConsumptionError) {
      return { status: 'stale_version' };
    }
    if (error instanceof KFactoryArtifactAlreadyCurrentError) {
      return { status: 'already_current' };
    }
    if (error instanceof KFactoryArtifactAlreadyAcknowledgedError) {
      return { status: 'already_acknowledged' };
    }
    if (
      getUniqueViolationConstraint(error) ===
      'factory_artifact_acknowledgments_consumption_publication_unique'
    ) {
      return { status: 'already_acknowledged' };
    }
    throw error;
  }
}

export type ListKFactoryArtifactConsumptionsInput = {
  consumerUnitId?: string;
  documentId?: string;
  publicationId?: string;
  currentOnly?: boolean;
  limit?: number;
  cursor?: string | null;
};

export type ListKFactoryArtifactConsumptionsResult =
  | {
      status: 'ok';
      consumptions: KFactoryArtifactConsumptionSummary[];
      nextCursor: string | null;
    }
  | { status: 'invalid_request' }
  | { status: 'not_found' };

export async function getKFactoryArtifactConsumption(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  consumptionId: string
): Promise<KFactoryArtifactConsumptionSummary | null> {
  const [row] = await db
    .select({
      ...consumptionSelection,
      superseded: sql<boolean>`exists (select 1 from factory.artifact_consumptions later_consumption where later_consumption.task_id = ${artifactConsumptions.taskId} and later_consumption.consumer_unit_id = ${artifactConsumptions.consumerUnitId} and later_consumption.document_id = ${artifactConsumptions.documentId} and later_consumption.version > ${artifactConsumptions.version})`,
    })
    .from(artifactConsumptions)
    .innerJoin(artifactPublications, consumptionPublicationJoin)
    .innerJoin(documents, consumptionDocumentJoin)
    .innerJoin(documentRevisions, consumptionRevisionJoin)
    .where(
      and(
        eq(artifactConsumptions.id, consumptionId),
        eq(artifactConsumptions.ownerId, ownerId),
        eq(artifactConsumptions.taskId, taskId)
      )
    )
    .limit(1);
  if (!row) return null;
  return { ...toConsumption(row), current: !row.superseded };
}

export async function listKFactoryArtifactConsumptions(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  input: ListKFactoryArtifactConsumptionsInput = {}
): Promise<ListKFactoryArtifactConsumptionsResult> {
  const parsedLimit = z
    .number()
    .int()
    .min(1)
    .max(MAX_KFACTORY_ARTIFACT_LIST_LIMIT)
    .safeParse(input.limit ?? 20);
  if (!parsedLimit.success) return { status: 'invalid_request' };
  if (
    input.consumerUnitId !== undefined &&
    !kfactoryDocumentUnitIdSchema.safeParse(input.consumerUnitId).success
  ) {
    return { status: 'invalid_request' };
  }
  if (input.documentId !== undefined && !z.uuid().safeParse(input.documentId).success) {
    return { status: 'invalid_request' };
  }
  if (input.publicationId !== undefined && !z.uuid().safeParse(input.publicationId).success) {
    return { status: 'invalid_request' };
  }

  const context = await loadKFactoryTaskRevisionContext(db, ownerId, taskId);
  if (!context) return { status: 'not_found' };
  if (
    input.consumerUnitId !== undefined &&
    !(await kfactoryTaskRevisionContainsUnits(db, context.currentRevisionId, [
      input.consumerUnitId,
    ]))
  ) {
    return { status: 'not_found' };
  }
  if (input.documentId !== undefined) {
    const [document] = await db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.id, input.documentId),
          eq(documents.ownerId, ownerId),
          eq(documents.taskId, taskId)
        )
      )
      .limit(1);
    if (!document) return { status: 'not_found' };
  }
  if (input.publicationId !== undefined) {
    const publication = await loadPublicationRow(db, {
      ownerId,
      taskId,
      publicationId: input.publicationId,
    });
    if (!publication) return { status: 'not_found' };
  }

  const supersededSql = sql<boolean>`exists (select 1 from factory.artifact_consumptions later_consumption where later_consumption.task_id = ${artifactConsumptions.taskId} and later_consumption.consumer_unit_id = ${artifactConsumptions.consumerUnitId} and later_consumption.document_id = ${artifactConsumptions.documentId} and later_consumption.version > ${artifactConsumptions.version})`;
  const baseWhere = and(
    eq(artifactConsumptions.ownerId, ownerId),
    eq(artifactConsumptions.taskId, taskId),
    input.consumerUnitId !== undefined
      ? eq(artifactConsumptions.consumerUnitId, input.consumerUnitId)
      : undefined,
    input.documentId !== undefined
      ? eq(artifactConsumptions.documentId, input.documentId)
      : undefined,
    input.publicationId !== undefined
      ? eq(artifactConsumptions.publicationId, input.publicationId)
      : undefined,
    input.currentOnly ? sql`not ${supersededSql}` : undefined
  );

  let cursorFilter: SQL | undefined;
  if (input.cursor !== undefined && input.cursor !== null) {
    const parsedCursor = z.uuid().safeParse(input.cursor);
    if (!parsedCursor.success) throw new KFactoryConsumptionCursorError();
    const [anchor] = await db
      .select({ createdAt: artifactConsumptions.createdAt, id: artifactConsumptions.id })
      .from(artifactConsumptions)
      .where(and(baseWhere, eq(artifactConsumptions.id, parsedCursor.data)))
      .limit(1);
    if (!anchor) throw new KFactoryConsumptionCursorError();
    cursorFilter = sql`(${artifactConsumptions.createdAt}, ${artifactConsumptions.id}) < (${anchor.createdAt}, ${anchor.id})`;
  }

  const rows = await db
    .select({ ...consumptionSelection, superseded: supersededSql })
    .from(artifactConsumptions)
    .innerJoin(artifactPublications, consumptionPublicationJoin)
    .innerJoin(documents, consumptionDocumentJoin)
    .innerJoin(documentRevisions, consumptionRevisionJoin)
    .where(and(baseWhere, cursorFilter))
    .orderBy(desc(artifactConsumptions.createdAt), desc(artifactConsumptions.id))
    .limit(parsedLimit.data + 1);

  const page = rows.slice(0, parsedLimit.data);
  const nextCursor = rows.length > parsedLimit.data ? (page.at(-1)?.id ?? null) : null;
  return {
    status: 'ok',
    consumptions: page.map(row => ({ ...toConsumption(row), current: !row.superseded })),
    nextCursor,
  };
}

export async function getKFactoryArtifactConsumersBatch(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  publicationIds: readonly string[],
  input: { affectedOnly?: boolean } = {}
): Promise<Map<string, KFactoryArtifactConsumersResult>> {
  const results = new Map<string, KFactoryArtifactConsumersResult>();
  const requestedIds = [...new Set(publicationIds)];
  if (requestedIds.length === 0) return results;

  const [policy, summaries] = await Promise.all([
    loadKFactoryTaskConsumerPolicy(db, ownerId, taskId),
    loadKFactoryArtifactPublicationSummaries(db, {
      ownerId,
      taskId,
      publicationIds: requestedIds,
    }),
  ]);
  if (policy === null) return results;
  const targets = requestedIds
    .map(id => summaries.get(id))
    .filter((target): target is KFactoryArtifactPublicationSummary => target !== undefined);
  if (targets.length === 0) return results;

  const documentIds = [...new Set(targets.map(target => target.documentId))];
  const currentRows = await db
    .select(consumptionSelection)
    .from(artifactConsumptions)
    .innerJoin(artifactPublications, consumptionPublicationJoin)
    .innerJoin(documents, consumptionDocumentJoin)
    .innerJoin(documentRevisions, consumptionRevisionJoin)
    .where(
      and(
        eq(artifactConsumptions.ownerId, ownerId),
        eq(artifactConsumptions.taskId, taskId),
        inArray(artifactConsumptions.documentId, documentIds),
        sql`not exists (select 1 from factory.artifact_consumptions later_consumption where later_consumption.task_id = ${artifactConsumptions.taskId} and later_consumption.consumer_unit_id = ${artifactConsumptions.consumerUnitId} and later_consumption.document_id = ${artifactConsumptions.documentId} and later_consumption.version > ${artifactConsumptions.version})`
      )
    )
    .orderBy(asc(artifactConsumptions.consumerUnitId));

  const rowsByDocument = new Map<string, ConsumptionRow[]>();
  for (const row of currentRows) {
    const list = rowsByDocument.get(row.documentId) ?? [];
    list.push(row);
    rowsByDocument.set(row.documentId, list);
  }

  const targetVersionsById = new Map(targets.map(target => [target.id, target.version]));
  const acknowledgmentByPublicationAndConsumption = new Map<
    string,
    KFactoryArtifactDriftAcknowledgment
  >();
  if (currentRows.length > 0) {
    const acknowledgments = await db
      .select({
        id: artifactAcknowledgments.id,
        consumptionId: artifactAcknowledgments.consumptionId,
        publicationId: artifactAcknowledgments.publicationId,
        actor: artifactAcknowledgments.actor,
        createdAt: artifactAcknowledgments.createdAt,
      })
      .from(artifactAcknowledgments)
      .where(
        and(
          eq(artifactAcknowledgments.ownerId, ownerId),
          eq(artifactAcknowledgments.taskId, taskId),
          inArray(
            artifactAcknowledgments.publicationId,
            targets.map(target => target.id)
          ),
          inArray(
            artifactAcknowledgments.consumptionId,
            currentRows.map(row => row.id)
          )
        )
      );
    for (const row of acknowledgments) {
      const publicationVersion = targetVersionsById.get(row.publicationId);
      if (publicationVersion === undefined) continue;
      acknowledgmentByPublicationAndConsumption.set(`${row.publicationId}:${row.consumptionId}`, {
        id: row.id,
        publicationId: row.publicationId,
        publicationVersion,
        actor: row.actor,
        createdAt: row.createdAt.toISOString(),
      });
    }
  }

  for (const target of targets) {
    const targetRows = rowsByDocument.get(target.documentId) ?? [];
    const targetPointer = buildRevisionPointer({
      taskId,
      publicationId: target.id,
      publicationVersion: target.version,
      documentId: target.documentId,
      documentRevisionId: target.revision.id,
      documentRevisionVersion: target.revision.version,
    });

    let affectedCount = 0;
    const consumers: KFactoryArtifactConsumerDrift[] = [];
    for (const row of targetRows) {
      const consumption = toConsumption(row);
      const relation: 'affected' | 'current' | 'ahead' =
        row.publicationVersion < target.version
          ? 'affected'
          : row.publicationVersion === target.version
            ? 'current'
            : 'ahead';
      const affected = relation === 'affected';
      if (affected) affectedCount += 1;
      if (input.affectedOnly && !affected) continue;
      const acknowledgment =
        acknowledgmentByPublicationAndConsumption.get(`${target.id}:${row.id}`) ?? null;
      const requiredAction: KFactoryArtifactConsumerDrift['requiredAction'] = !affected
        ? 'none'
        : policy;
      consumers.push({
        consumerUnitId: row.consumerUnitId,
        affected,
        relation,
        requiredAction,
        acknowledged: acknowledgment !== null,
        acknowledgment,
        consumption,
        pinned: buildRevisionPointer({
          taskId,
          publicationId: row.publicationId,
          publicationVersion: row.publicationVersion,
          documentId: row.documentId,
          documentRevisionId: row.documentRevisionId,
          documentRevisionVersion: row.documentRevisionVersion,
        }),
        target: targetPointer,
      });
    }

    results.set(target.id, {
      publication: target,
      policy,
      consumers,
      affectedCount,
    });
  }

  return results;
}

export async function getKFactoryArtifactConsumers(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  publicationId: string,
  input: { affectedOnly?: boolean } = {}
): Promise<KFactoryArtifactConsumersResult | null> {
  const results = await getKFactoryArtifactConsumersBatch(
    db,
    ownerId,
    taskId,
    [publicationId],
    input
  );
  return results.get(publicationId) ?? null;
}

function buildRevisionPointer(input: {
  taskId: string;
  publicationId: string;
  publicationVersion: number;
  documentId: string;
  documentRevisionId: string;
  documentRevisionVersion: number;
}): KFactoryArtifactRevisionPointer {
  const base = `/api/kfactory/tasks/${input.taskId}/documents/${input.documentId}/revisions/${input.documentRevisionId}`;
  return {
    publicationId: input.publicationId,
    publicationVersion: input.publicationVersion,
    documentId: input.documentId,
    documentRevisionId: input.documentRevisionId,
    documentRevisionVersion: input.documentRevisionVersion,
    revisionUrl: base,
    downloadUrl: `${base}/download`,
  };
}

export async function loadKFactoryLatestArtifactReferences(
  db: PublicationQueryExecutor,
  input: { ownerId: string; taskId: string; producerUnitIds?: readonly string[] }
): Promise<KFactoryArtifactPublicationReference[]> {
  const rows = await db
    .select({
      id: artifactPublications.id,
      producerUnitId: artifactPublications.producerUnitId,
      version: artifactPublications.version,
      documentId: artifactPublications.documentId,
      documentName: documents.name,
      documentRevisionId: artifactPublications.documentRevisionId,
      documentRevisionVersion: documentRevisions.version,
      documentRevisionRole: documentRevisions.role,
      createdAt: artifactPublications.createdAt,
    })
    .from(artifactPublications)
    .innerJoin(documents, publicationDocumentJoin)
    .innerJoin(documentRevisions, publicationRevisionJoin)
    .where(
      and(
        eq(artifactPublications.ownerId, input.ownerId),
        eq(artifactPublications.taskId, input.taskId),
        input.producerUnitIds !== undefined
          ? inArray(artifactPublications.producerUnitId, [...input.producerUnitIds])
          : undefined,
        sql`not exists (select 1 from factory.artifact_publications later_publication where later_publication.task_id = ${artifactPublications.taskId} and later_publication.document_id = ${artifactPublications.documentId} and later_publication.version > ${artifactPublications.version})`
      )
    )
    .orderBy(desc(artifactPublications.createdAt), desc(artifactPublications.id));
  return rows.map(row => ({
    id: row.id,
    producerUnitId: row.producerUnitId,
    version: row.version,
    documentId: row.documentId,
    documentName: row.documentName,
    documentRevisionId: row.documentRevisionId,
    documentRevisionVersion: row.documentRevisionVersion,
    documentRevisionRole: row.documentRevisionRole,
    createdAt: row.createdAt.toISOString(),
  }));
}
