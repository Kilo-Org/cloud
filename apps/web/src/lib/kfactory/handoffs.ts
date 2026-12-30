import { and, asc, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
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
import type { KFactoryDatabase } from './database';
import { kfactoryDocumentUnitIdSchema } from './documents';
import {
  checkKFactoryIdempotentWrite,
  runKFactoryIdempotentWrite,
  type KFactoryIdempotentWriteResult,
} from './idempotency';
import { resolveKFactoryActorUserId } from './actor';
import { appendKFactoryJournalEntry } from './journal';
import { taskRevisionUnitConditions, taskRevisionUnits, taskRevisions, tasks } from './schema';
import { kfactoryHandoffKindSchema, type KFactoryHandoffKind } from './workflows';
import {
  loadKFactoryArtifactPublicationSummaries,
  loadKFactoryLatestArtifactReferences,
  type KFactoryArtifactPublicationReference,
  type KFactoryArtifactPublicationSummary,
} from './artifacts';
import {
  handoffRevisionOutputs,
  handoffRevisions,
  handoffs,
  artifactPublications,
  KFACTORY_IMPLEMENTATION_REF_KINDS,
  type KFactoryImplementationRef,
} from './handoff-schema';
import { loadKFactoryTaskContext, lockKFactoryTaskContext } from './task-context';

export const MAX_KFACTORY_HANDOFF_REQUEST_BYTES = 2 * 1024 * 1024;
export const MAX_KFACTORY_HANDOFF_TEXT_CHARS = 100_000;
export const MAX_KFACTORY_HANDOFF_OUTPUTS = 50;
export const MAX_KFACTORY_HANDOFF_IMPLEMENTATION_REFS = 20;
export const MAX_KFACTORY_HANDOFF_REF_VALUE_CHARS = 500;
export const MAX_KFACTORY_HANDOFF_LIST_LIMIT = 100;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function isSupportedHandoffText(value: string) {
  if (value.includes('\u0000')) return false;
  try {
    return utf8Decoder.decode(utf8Encoder.encode(value)) === value;
  } catch {
    return false;
  }
}

const handoffTextSchema = z
  .string()
  .min(1)
  .max(MAX_KFACTORY_HANDOFF_TEXT_CHARS)
  .refine(isSupportedHandoffText, 'Handoff text must be UTF-8 without NUL bytes');

const implementationRefSchema: z.ZodType<KFactoryImplementationRef> = z
  .object({
    kind: z.enum(KFACTORY_IMPLEMENTATION_REF_KINDS),
    value: z
      .string()
      .min(1)
      .max(MAX_KFACTORY_HANDOFF_REF_VALUE_CHARS)
      .refine(isSupportedHandoffText, 'Implementation refs must be UTF-8 without NUL bytes'),
  })
  .strict();

const implementationRefsSchema = z
  .array(implementationRefSchema)
  .max(MAX_KFACTORY_HANDOFF_IMPLEMENTATION_REFS);

export const publishKFactoryHandoffInputSchema = z
  .object({
    unitId: kfactoryDocumentUnitIdSchema,
    expectedVersion: z.number().int().min(0),
    kind: kfactoryHandoffKindSchema,
    summary: handoffTextSchema,
    notes: handoffTextSchema,
    outputPublicationIds: z
      .array(z.uuid())
      .max(MAX_KFACTORY_HANDOFF_OUTPUTS)
      .refine(ids => new Set(ids).size === ids.length, 'Output publication IDs must be unique')
      .optional(),
    implementationRefs: implementationRefsSchema.optional(),
    attemptId: z.string().min(1).max(200).nullable().optional(),
  })
  .strict();
export type PublishKFactoryHandoffInput = z.infer<typeof publishKFactoryHandoffInputSchema>;

export type KFactoryHandoffRevisionSummary = {
  id: string;
  handoffId: string;
  taskId: string;
  producerUnitId: string;
  version: number;
  kind: KFactoryHandoffKind;
  attemptId: string | null;
  outputPublicationIds: string[];
  implementationRefs: KFactoryImplementationRef[];
  createdBy: string;
  createdAt: string;
};

export type KFactoryHandoffSummary = {
  id: string;
  taskId: string;
  producerUnitId: string;
  version: number;
  currentRevision: KFactoryHandoffRevisionSummary;
  createdAt: string;
  updatedAt: string;
};

export type KFactoryHandoffRevision = KFactoryHandoffRevisionSummary & {
  summary: string;
  notes: string;
  outputs: KFactoryArtifactPublicationSummary[];
};

export type KFactoryHandoff = {
  id: string;
  taskId: string;
  producerUnitId: string;
  version: number;
  currentRevision: KFactoryHandoffRevision;
  revisions: KFactoryHandoffRevisionSummary[];
  createdAt: string;
  updatedAt: string;
};

export type KFactoryUnitDiscoveryDependency = {
  unitId: string;
  expectedState: string;
  handoff: KFactoryHandoffSummary | null;
  outputs: KFactoryArtifactPublicationReference[];
};

export type KFactoryUnitDiscoveryResult = {
  taskId: string;
  unitId: string;
  handoff: KFactoryHandoffSummary | null;
  revisions: KFactoryHandoffRevisionSummary[];
  dependencies: KFactoryUnitDiscoveryDependency[];
  unitResults: Array<{
    unitId: string;
    handoff: KFactoryHandoffSummary | null;
    outputs: KFactoryArtifactPublicationReference[];
  }>;
};

const kfactoryHandoffRevisionSummarySchema: z.ZodType<KFactoryHandoffRevisionSummary> = z
  .object({
    id: z.uuid(),
    handoffId: z.uuid(),
    taskId: z.uuid(),
    producerUnitId: kfactoryDocumentUnitIdSchema,
    version: z.number().int().min(1),
    kind: kfactoryHandoffKindSchema,
    attemptId: z.string().min(1).nullable(),
    outputPublicationIds: z.array(z.uuid()),
    implementationRefs: implementationRefsSchema,
    createdBy: z.string().min(1),
    createdAt: z.iso.datetime(),
  })
  .strict();

const kfactoryHandoffSummarySchema: z.ZodType<KFactoryHandoffSummary> = z
  .object({
    id: z.uuid(),
    taskId: z.uuid(),
    producerUnitId: kfactoryDocumentUnitIdSchema,
    version: z.number().int().min(1),
    currentRevision: kfactoryHandoffRevisionSummarySchema,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();

export class KFactoryHandoffCursorError extends Error {
  constructor() {
    super('KFactory handoff cursor is invalid');
  }
}

class KFactoryHandoffNotFoundError extends Error {
  constructor() {
    super('KFactory handoff resource is unavailable');
  }
}

class KFactoryHandoffInvalidContextError extends Error {
  constructor() {
    super('KFactory handoff context is invalid');
  }
}

class KFactoryHandoffWrongProducerError extends Error {
  constructor() {
    super('KFactory handoff producer is invalid');
  }
}

class KFactoryHandoffStaleError extends Error {
  constructor() {
    super('KFactory handoff version is stale');
  }
}

type HandoffRow = {
  id: string;
  taskId: string;
  producerUnitId: string;
  version: number;
  currentRevisionId: string;
  createdAt: Date;
  updatedAt: Date;
};

type HandoffRevisionRow = {
  id: string;
  handoffId: string;
  taskId: string;
  producerUnitId: string;
  version: number;
  kind: string;
  attemptId: string | null;
  implementationRefs: unknown;
  createdBy: string;
  createdAt: Date;
  summaryContentId?: string;
  notesContentId?: string;
};

type HandoffQueryExecutor = Pick<KFactoryDatabase, 'select'>;

type HandoffCurrentRow = HandoffRow & {
  currentRevisionRowId: string;
  currentRevisionVersion: number;
  currentRevisionKind: string;
  currentRevisionAttemptId: string | null;
  currentRevisionImplementationRefs: unknown;
  currentRevisionCreatedBy: string;
  currentRevisionCreatedAt: Date;
};

const handoffRevisionJoin = and(
  eq(handoffRevisions.id, handoffs.currentRevisionId),
  eq(handoffRevisions.handoffId, handoffs.id),
  eq(handoffRevisions.taskId, handoffs.taskId)
);

const handoffSelection = {
  id: handoffs.id,
  taskId: handoffs.taskId,
  producerUnitId: handoffs.producerUnitId,
  version: handoffs.version,
  currentRevisionId: handoffs.currentRevisionId,
  createdAt: handoffs.createdAt,
  updatedAt: handoffs.updatedAt,
  currentRevisionRowId: handoffRevisions.id,
  currentRevisionVersion: handoffRevisions.version,
  currentRevisionKind: handoffRevisions.kind,
  currentRevisionAttemptId: handoffRevisions.attemptId,
  currentRevisionImplementationRefs: handoffRevisions.implementationRefs,
  currentRevisionCreatedBy: handoffRevisions.createdBy,
  currentRevisionCreatedAt: handoffRevisions.createdAt,
};

function parseKind(value: string): KFactoryHandoffKind {
  return kfactoryHandoffKindSchema.parse(value);
}

function parseImplementationRefs(value: unknown): KFactoryImplementationRef[] {
  return implementationRefsSchema.parse(value);
}

async function loadOutputPublicationIds(
  db: HandoffQueryExecutor,
  revisionIds: readonly string[]
): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (revisionIds.length === 0) return map;
  const rows = await db
    .select({
      revisionId: handoffRevisionOutputs.revisionId,
      publicationId: handoffRevisionOutputs.publicationId,
      position: handoffRevisionOutputs.position,
    })
    .from(handoffRevisionOutputs)
    .where(inArray(handoffRevisionOutputs.revisionId, [...revisionIds]))
    .orderBy(asc(handoffRevisionOutputs.revisionId), asc(handoffRevisionOutputs.position));
  for (const row of rows) {
    const list = map.get(row.revisionId) ?? [];
    list.push(row.publicationId);
    map.set(row.revisionId, list);
  }
  return map;
}

function toRevisionSummary(
  row: HandoffRevisionRow,
  outputPublicationIds: readonly string[]
): KFactoryHandoffRevisionSummary {
  return {
    id: row.id,
    handoffId: row.handoffId,
    taskId: row.taskId,
    producerUnitId: row.producerUnitId,
    version: row.version,
    kind: parseKind(row.kind),
    attemptId: row.attemptId,
    outputPublicationIds: [...outputPublicationIds],
    implementationRefs: parseImplementationRefs(row.implementationRefs),
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
  };
}

function toHandoffSummaryFromCurrent(
  row: HandoffCurrentRow,
  outputPublicationIds: readonly string[]
): KFactoryHandoffSummary {
  return {
    id: row.id,
    taskId: row.taskId,
    producerUnitId: row.producerUnitId,
    version: row.version,
    currentRevision: toRevisionSummary(
      {
        id: row.currentRevisionRowId,
        handoffId: row.id,
        taskId: row.taskId,
        producerUnitId: row.producerUnitId,
        version: row.currentRevisionVersion,
        kind: row.currentRevisionKind,
        attemptId: row.currentRevisionAttemptId,
        implementationRefs: row.currentRevisionImplementationRefs,
        createdBy: row.currentRevisionCreatedBy,
        createdAt: row.currentRevisionCreatedAt,
      },
      outputPublicationIds
    ),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function loadHandoffCurrentRow(
  db: HandoffQueryExecutor,
  input: { ownerId: string; taskId: string; handoffId?: string; unitId?: string }
): Promise<HandoffCurrentRow | null> {
  const [row] = await db
    .select(handoffSelection)
    .from(handoffs)
    .innerJoin(handoffRevisions, handoffRevisionJoin)
    .where(
      and(
        eq(handoffs.ownerId, input.ownerId),
        eq(handoffs.taskId, input.taskId),
        input.handoffId !== undefined ? eq(handoffs.id, input.handoffId) : undefined,
        input.unitId !== undefined ? eq(handoffs.producerUnitId, input.unitId) : undefined
      )
    )
    .limit(1);
  return row ?? null;
}

async function loadRevisionRows(
  db: HandoffQueryExecutor,
  input: { ownerId: string; taskId: string; handoffId: string }
): Promise<HandoffRevisionRow[]> {
  const rows = await db
    .select({
      id: handoffRevisions.id,
      handoffId: handoffRevisions.handoffId,
      taskId: handoffRevisions.taskId,
      producerUnitId: handoffRevisions.producerUnitId,
      version: handoffRevisions.version,
      kind: handoffRevisions.kind,
      attemptId: handoffRevisions.attemptId,
      implementationRefs: handoffRevisions.implementationRefs,
      createdBy: handoffRevisions.createdBy,
      createdAt: handoffRevisions.createdAt,
    })
    .from(handoffRevisions)
    .innerJoin(
      handoffs,
      and(eq(handoffs.id, handoffRevisions.handoffId), eq(handoffs.taskId, handoffRevisions.taskId))
    )
    .where(
      and(
        eq(handoffs.ownerId, input.ownerId),
        eq(handoffs.taskId, input.taskId),
        eq(handoffRevisions.handoffId, input.handoffId)
      )
    )
    .orderBy(asc(handoffRevisions.version));
  return rows;
}

async function loadOutputPublications(
  db: HandoffQueryExecutor,
  ownerId: string,
  taskId: string,
  outputPublicationIds: readonly string[]
): Promise<KFactoryArtifactPublicationSummary[]> {
  const summaries = await loadKFactoryArtifactPublicationSummaries(db, {
    ownerId,
    taskId,
    publicationIds: outputPublicationIds,
  });
  return outputPublicationIds
    .map(id => summaries.get(id))
    .filter((value): value is KFactoryArtifactPublicationSummary => value !== undefined);
}

async function readHandoffText(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  contentId: string
) {
  const stream = await readKFactoryContent(db, store, ownerId, contentId);
  if (!stream) throw new Error('KFactory handoff content is unavailable');
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  return utf8Decoder.decode(bytes);
}

export async function publishKFactoryHandoff(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  input: {
    ownerId: string;
    actorUserId?: string;
    taskId: string;
    idempotencyKey: string;
    input: PublishKFactoryHandoffInput;
  }
): Promise<
  | KFactoryIdempotentWriteResult<KFactoryHandoffSummary>
  | { status: 'not_found' }
  | { status: 'invalid_request' }
  | { status: 'wrong_producer' }
  | { status: 'stale_version' }
  | { status: 'unverified_attempt' }
> {
  const actorUserId = resolveKFactoryActorUserId(input);
  const outputPublicationIds = input.input.outputPublicationIds ?? [];
  const implementationRefs = input.input.implementationRefs ?? [];
  const attemptId = input.input.attemptId ?? null;
  const request = {
    taskId: input.taskId,
    unitId: input.input.unitId,
    expectedVersion: input.input.expectedVersion,
    kind: input.input.kind,
    summary: input.input.summary,
    notes: input.input.notes,
    outputPublicationIds,
    implementationRefs,
    attemptId,
  };
  const idempotency = {
    db,
    ownerId: input.ownerId,
    actorId: actorUserId,
    scope: 'handoffs.publish',
    key: input.idempotencyKey,
    request,
    storedResponseSchema: kfactoryHandoffSummarySchema,
  };
  const preflight = await checkKFactoryIdempotentWrite(idempotency);
  if (preflight.status === 'replayed' || preflight.status === 'conflict') return preflight;
  if (attemptId !== null) return { status: 'unverified_attempt' };

  const context = await loadKFactoryTaskContext(db, input.ownerId, input.taskId);
  if (!context) return { status: 'not_found' };
  if (!context.unitIds.has(input.input.unitId)) return { status: 'invalid_request' };

  if (outputPublicationIds.length > 0) {
    const publications = await db
      .select({
        id: artifactPublications.id,
        producerUnitId: artifactPublications.producerUnitId,
        documentId: artifactPublications.documentId,
        documentRevisionId: artifactPublications.documentRevisionId,
      })
      .from(artifactPublications)
      .where(
        and(
          eq(artifactPublications.ownerId, input.ownerId),
          eq(artifactPublications.taskId, input.taskId),
          inArray(artifactPublications.id, outputPublicationIds)
        )
      );
    if (publications.length !== outputPublicationIds.length) return { status: 'not_found' };
    if (publications.some(publication => publication.producerUnitId !== input.input.unitId)) {
      return { status: 'wrong_producer' };
    }
  }

  const existing = await db
    .select({ id: handoffs.id, version: handoffs.version })
    .from(handoffs)
    .where(
      and(
        eq(handoffs.ownerId, input.ownerId),
        eq(handoffs.taskId, input.taskId),
        eq(handoffs.producerUnitId, input.input.unitId)
      )
    )
    .limit(1);
  const existingHandoff = existing[0];
  if (existingHandoff) {
    if (existingHandoff.version !== input.input.expectedVersion) {
      const recheck = await checkKFactoryIdempotentWrite(idempotency);
      if (recheck.status === 'replayed' || recheck.status === 'conflict') return recheck;
      return { status: 'stale_version' };
    }
  } else if (input.input.expectedVersion !== 0) {
    return { status: 'stale_version' };
  }

  const staged = await stageKFactoryContentBatch(db, store, input.ownerId, [
    input.input.summary,
    input.input.notes,
  ]);
  const [summaryContentId, notesContentId] = staged;
  if (!summaryContentId || !notesContentId) {
    throw new Error('KFactory handoff content was not staged');
  }

  try {
    const result = await runKFactoryIdempotentWrite({
      ...idempotency,
      responseSchema: kfactoryHandoffSummarySchema,
      write: async tx => {
        const locked = await lockKFactoryTaskContext(tx, input.ownerId, input.taskId);
        if (!locked) throw new KFactoryHandoffNotFoundError();
        if (!locked.unitIds.has(input.input.unitId)) {
          throw new KFactoryHandoffInvalidContextError();
        }
        const publications =
          outputPublicationIds.length === 0
            ? []
            : await tx
                .select({
                  id: artifactPublications.id,
                  producerUnitId: artifactPublications.producerUnitId,
                  documentId: artifactPublications.documentId,
                  documentRevisionId: artifactPublications.documentRevisionId,
                })
                .from(artifactPublications)
                .where(
                  and(
                    eq(artifactPublications.ownerId, input.ownerId),
                    eq(artifactPublications.taskId, input.taskId),
                    inArray(artifactPublications.id, outputPublicationIds)
                  )
                );
        if (publications.length !== outputPublicationIds.length) {
          throw new KFactoryHandoffNotFoundError();
        }
        if (publications.some(publication => publication.producerUnitId !== input.input.unitId)) {
          throw new KFactoryHandoffWrongProducerError();
        }
        const publicationById = new Map(
          publications.map(publication => [publication.id, publication])
        );
        const [current] = await tx
          .select({
            id: handoffs.id,
            version: handoffs.version,
            createdAt: handoffs.createdAt,
          })
          .from(handoffs)
          .where(
            and(
              eq(handoffs.ownerId, input.ownerId),
              eq(handoffs.taskId, input.taskId),
              eq(handoffs.producerUnitId, input.input.unitId)
            )
          )
          .limit(1);
        if (current) {
          if (current.version !== input.input.expectedVersion) {
            throw new KFactoryHandoffStaleError();
          }
        } else if (input.input.expectedVersion !== 0) {
          throw new KFactoryHandoffStaleError();
        }
        const now = new Date();
        const revisionId = randomUUID();
        const handoffId = current?.id ?? randomUUID();
        const version = input.input.expectedVersion + 1;
        await publishKFactoryContent(tx, input.ownerId, summaryContentId);
        await publishKFactoryContent(tx, input.ownerId, notesContentId);
        if (!current) {
          await tx.insert(handoffs).values({
            id: handoffId,
            ownerId: input.ownerId,
            taskId: input.taskId,
            producerUnitId: input.input.unitId,
            version,
            currentRevisionId: revisionId,
            createdAt: now,
            updatedAt: now,
          });
        } else {
          const [updated] = await tx
            .update(handoffs)
            .set({ version, currentRevisionId: revisionId, updatedAt: now })
            .where(
              and(
                eq(handoffs.id, handoffId),
                eq(handoffs.ownerId, input.ownerId),
                eq(handoffs.taskId, input.taskId),
                eq(handoffs.version, input.input.expectedVersion)
              )
            )
            .returning({ id: handoffs.id });
          if (!updated) throw new KFactoryHandoffStaleError();
        }
        await tx.insert(handoffRevisions).values({
          id: revisionId,
          handoffId,
          taskId: input.taskId,
          producerUnitId: input.input.unitId,
          version,
          kind: input.input.kind,
          attemptId: null,
          summaryContentId,
          notesContentId,
          implementationRefs,
          createdBy: actorUserId,
          createdAt: now,
        });
        for (const [position, publicationId] of outputPublicationIds.entries()) {
          const publication = publicationById.get(publicationId);
          if (!publication) throw new KFactoryHandoffNotFoundError();
          await tx.insert(handoffRevisionOutputs).values({
            revisionId,
            taskId: input.taskId,
            producerUnitId: input.input.unitId,
            position,
            publicationId,
            documentId: publication.documentId,
            documentRevisionId: publication.documentRevisionId,
          });
        }
        await appendKFactoryJournalEntry(tx, {
          ownerId: input.ownerId,
          actor: { kind: 'user', userId: actorUserId },
          action: version === 1 ? 'publish_handoff' : 'supersede_handoff',
          target: `handoff:${handoffId}`,
          outcome: 'accepted',
          taskId: input.taskId,
          version,
        });
        return {
          id: handoffId,
          taskId: input.taskId,
          producerUnitId: input.input.unitId,
          version,
          currentRevision: toRevisionSummary(
            {
              id: revisionId,
              handoffId,
              taskId: input.taskId,
              producerUnitId: input.input.unitId,
              version,
              kind: input.input.kind,
              attemptId: null,
              implementationRefs,
              createdBy: actorUserId,
              createdAt: now,
            },
            outputPublicationIds
          ),
          createdAt: (current?.createdAt ?? now).toISOString(),
          updatedAt: now.toISOString(),
        };
      },
    });
    if (result.status !== 'applied') {
      await discardPendingKFactoryContent(db, store, input.ownerId, staged);
    }
    return result;
  } catch (error) {
    await discardPendingKFactoryContent(db, store, input.ownerId, staged);
    if (error instanceof KFactoryHandoffNotFoundError) return { status: 'not_found' };
    if (error instanceof KFactoryHandoffInvalidContextError) return { status: 'invalid_request' };
    if (error instanceof KFactoryHandoffWrongProducerError) return { status: 'wrong_producer' };
    if (error instanceof KFactoryHandoffStaleError) return { status: 'stale_version' };
    const constraint = getUniqueViolationConstraint(error);
    if (
      constraint === 'factory_handoffs_task_producer_unique' ||
      constraint === 'factory_handoff_revisions_handoff_version_unique'
    ) {
      return { status: 'stale_version' };
    }
    throw error;
  }
}

export type ListKFactoryHandoffsInput = {
  unitId?: string;
  kind?: KFactoryHandoffKind;
  limit?: number;
  cursor?: string | null;
};

export type ListKFactoryHandoffsResult =
  | { status: 'ok'; handoffs: KFactoryHandoffSummary[]; nextCursor: string | null }
  | { status: 'invalid_request' }
  | { status: 'not_found' };

export async function listKFactoryHandoffs(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  input: ListKFactoryHandoffsInput = {}
): Promise<ListKFactoryHandoffsResult> {
  const parsedLimit = z
    .number()
    .int()
    .min(1)
    .max(MAX_KFACTORY_HANDOFF_LIST_LIMIT)
    .safeParse(input.limit ?? 20);
  if (!parsedLimit.success) return { status: 'invalid_request' };
  if (input.unitId !== undefined && !kfactoryDocumentUnitIdSchema.safeParse(input.unitId).success) {
    return { status: 'invalid_request' };
  }
  if (input.kind !== undefined && !kfactoryHandoffKindSchema.safeParse(input.kind).success) {
    return { status: 'invalid_request' };
  }

  const parsedCursor =
    input.cursor !== undefined && input.cursor !== null ? z.uuid().safeParse(input.cursor) : null;
  const cursorId = parsedCursor?.success ? parsedCursor.data : null;

  const [scope] = await db
    .select({
      taskId: tasks.id,
      unitMember:
        input.unitId !== undefined
          ? sql<boolean>`exists (select 1 from factory.task_revision_units current_unit where current_unit.revision_id = ${tasks.currentRevisionId} and current_unit.unit_id = ${input.unitId})`
          : sql<boolean>`true`,
      anchorCreatedAt:
        cursorId !== null
          ? sql<Date | null>`(select anchor_handoff.created_at from factory.handoffs anchor_handoff inner join factory.handoff_revisions anchor_revision on anchor_revision.id = anchor_handoff.current_revision_id and anchor_revision.handoff_id = anchor_handoff.id and anchor_revision.task_id = anchor_handoff.task_id where anchor_handoff.id = ${cursorId} and anchor_handoff.owner_id = ${ownerId} and anchor_handoff.task_id = ${taskId} and (${input.unitId === undefined ? sql`true` : sql`anchor_handoff.producer_unit_id = ${input.unitId}`}) and (${input.kind === undefined ? sql`true` : sql`anchor_revision.kind = ${input.kind}`}))`
          : sql<Date | null>`null`,
    })
    .from(tasks)
    .innerJoin(
      taskRevisions,
      and(eq(taskRevisions.id, tasks.currentRevisionId), eq(taskRevisions.taskId, tasks.id))
    )
    .where(and(eq(tasks.id, taskId), eq(tasks.ownerId, ownerId)))
    .limit(1);
  if (!scope || !scope.unitMember) return { status: 'not_found' };
  if (parsedCursor && !parsedCursor.success) throw new KFactoryHandoffCursorError();

  const baseWhere = and(
    eq(handoffs.ownerId, ownerId),
    eq(handoffs.taskId, taskId),
    input.unitId !== undefined ? eq(handoffs.producerUnitId, input.unitId) : undefined,
    input.kind !== undefined ? eq(handoffRevisions.kind, input.kind) : undefined
  );

  let cursorFilter: SQL | undefined;
  if (cursorId !== null) {
    if (scope.anchorCreatedAt === null) throw new KFactoryHandoffCursorError();
    const anchorCreatedAt =
      scope.anchorCreatedAt instanceof Date
        ? scope.anchorCreatedAt
        : new Date(scope.anchorCreatedAt);
    cursorFilter = sql`(${handoffs.createdAt}, ${handoffs.id}) < (${anchorCreatedAt}, ${cursorId})`;
  }

  const rows = await db
    .select({
      ...handoffSelection,
      outputPublicationIds: sql<
        string[]
      >`coalesce((select array_agg(output.publication_id::text order by output.position) from factory.handoff_revision_outputs output where output.revision_id = ${handoffRevisions.id}), '{}'::text[])`,
    })
    .from(handoffs)
    .innerJoin(handoffRevisions, handoffRevisionJoin)
    .where(and(baseWhere, cursorFilter))
    .orderBy(desc(handoffs.createdAt), desc(handoffs.id))
    .limit(parsedLimit.data + 1);

  const page = rows.slice(0, parsedLimit.data);
  const nextCursor = rows.length > parsedLimit.data ? (page.at(-1)?.id ?? null) : null;
  return {
    status: 'ok',
    handoffs: page.map(row => toHandoffSummaryFromCurrent(row, row.outputPublicationIds ?? [])),
    nextCursor,
  };
}

export async function getKFactoryHandoff(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  taskId: string,
  handoffId: string
): Promise<KFactoryHandoff | null> {
  const current = await loadHandoffCurrentRow(db, { ownerId, taskId, handoffId });
  if (!current) return null;
  const [currentRevisionDetails] = await db
    .select({
      summaryContentId: handoffRevisions.summaryContentId,
      notesContentId: handoffRevisions.notesContentId,
    })
    .from(handoffRevisions)
    .where(
      and(
        eq(handoffRevisions.id, current.currentRevisionRowId),
        eq(handoffRevisions.handoffId, current.id),
        eq(handoffRevisions.taskId, taskId)
      )
    )
    .limit(1);
  if (!currentRevisionDetails) throw new Error('KFactory handoff revision is unavailable');
  const revisionRows = await loadRevisionRows(db, { ownerId, taskId, handoffId });
  const outputIds = await loadOutputPublicationIds(
    db,
    revisionRows.map(row => row.id)
  );
  const revisions = revisionRows.map(row => toRevisionSummary(row, outputIds.get(row.id) ?? []));
  const currentOutputIds = outputIds.get(current.currentRevisionRowId) ?? [];
  const summary = await readHandoffText(
    db,
    store,
    ownerId,
    currentRevisionDetails.summaryContentId
  );
  const notes = await readHandoffText(db, store, ownerId, currentRevisionDetails.notesContentId);
  return {
    id: current.id,
    taskId: current.taskId,
    producerUnitId: current.producerUnitId,
    version: current.version,
    currentRevision: {
      ...toRevisionSummary(
        {
          id: current.currentRevisionRowId,
          handoffId: current.id,
          taskId: current.taskId,
          producerUnitId: current.producerUnitId,
          version: current.currentRevisionVersion,
          kind: current.currentRevisionKind,
          attemptId: current.currentRevisionAttemptId,
          implementationRefs: current.currentRevisionImplementationRefs,
          createdBy: current.currentRevisionCreatedBy,
          createdAt: current.currentRevisionCreatedAt,
        },
        currentOutputIds
      ),
      summary,
      notes,
      outputs: await loadOutputPublications(db, ownerId, taskId, currentOutputIds),
    },
    revisions,
    createdAt: current.createdAt.toISOString(),
    updatedAt: current.updatedAt.toISOString(),
  };
}

export async function getKFactoryHandoffRevision(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  taskId: string,
  handoffId: string,
  revisionId: string
): Promise<KFactoryHandoffRevision | null> {
  const [row] = await db
    .select({
      id: handoffRevisions.id,
      handoffId: handoffRevisions.handoffId,
      taskId: handoffRevisions.taskId,
      producerUnitId: handoffRevisions.producerUnitId,
      version: handoffRevisions.version,
      kind: handoffRevisions.kind,
      attemptId: handoffRevisions.attemptId,
      implementationRefs: handoffRevisions.implementationRefs,
      createdBy: handoffRevisions.createdBy,
      createdAt: handoffRevisions.createdAt,
      summaryContentId: handoffRevisions.summaryContentId,
      notesContentId: handoffRevisions.notesContentId,
    })
    .from(handoffRevisions)
    .innerJoin(
      handoffs,
      and(eq(handoffs.id, handoffRevisions.handoffId), eq(handoffs.taskId, handoffRevisions.taskId))
    )
    .where(
      and(
        eq(handoffs.ownerId, ownerId),
        eq(handoffs.taskId, taskId),
        eq(handoffRevisions.handoffId, handoffId),
        eq(handoffRevisions.id, revisionId)
      )
    )
    .limit(1);
  if (!row) return null;
  const outputIds = await loadOutputPublicationIds(db, [row.id]);
  const currentOutputIds = outputIds.get(row.id) ?? [];
  const summary = await readHandoffText(db, store, ownerId, row.summaryContentId);
  const notes = await readHandoffText(db, store, ownerId, row.notesContentId);
  return {
    ...toRevisionSummary(row, currentOutputIds),
    summary,
    notes,
    outputs: await loadOutputPublications(db, ownerId, taskId, currentOutputIds),
  };
}

export async function getKFactoryUnitDiscovery(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  unitId: string
): Promise<KFactoryUnitDiscoveryResult | null> {
  if (!kfactoryDocumentUnitIdSchema.safeParse(unitId).success) return null;
  const context = await loadKFactoryTaskContext(db, ownerId, taskId);
  if (!context) return null;
  if (!context.unitIds.has(unitId)) return null;

  const units = await db
    .select({
      unitId: taskRevisionUnits.unitId,
      position: taskRevisionUnits.position,
      state: taskRevisionUnits.state,
      milestoneId: taskRevisionUnits.milestoneId,
    })
    .from(taskRevisionUnits)
    .where(eq(taskRevisionUnits.revisionId, context.currentRevisionId))
    .orderBy(asc(taskRevisionUnits.position));

  const conditions = await db
    .select({
      prerequisiteUnitId: taskRevisionUnitConditions.prerequisiteUnitId,
      prerequisiteState: taskRevisionUnitConditions.prerequisiteState,
      position: taskRevisionUnitConditions.position,
    })
    .from(taskRevisionUnitConditions)
    .where(
      and(
        eq(taskRevisionUnitConditions.revisionId, context.currentRevisionId),
        eq(taskRevisionUnitConditions.unitId, unitId)
      )
    )
    .orderBy(asc(taskRevisionUnitConditions.position));

  const unitIds = units.map(unit => unit.unitId);
  const handoffByUnit = new Map<string, KFactoryHandoffSummary>();
  if (unitIds.length > 0) {
    const handoffRows = await db
      .select(handoffSelection)
      .from(handoffs)
      .innerJoin(handoffRevisions, handoffRevisionJoin)
      .where(
        and(
          eq(handoffs.ownerId, ownerId),
          eq(handoffs.taskId, taskId),
          inArray(handoffs.producerUnitId, unitIds)
        )
      );
    const outputIds = await loadOutputPublicationIds(
      db,
      handoffRows.map(row => row.currentRevisionRowId)
    );
    for (const row of handoffRows) {
      handoffByUnit.set(
        row.producerUnitId,
        toHandoffSummaryFromCurrent(row, outputIds.get(row.currentRevisionRowId) ?? [])
      );
    }
  }

  const references = await loadKFactoryLatestArtifactReferences(db, {
    ownerId,
    taskId,
    producerUnitIds: unitIds,
  });
  const outputsByUnit = new Map<string, KFactoryArtifactPublicationReference[]>();
  for (const reference of references) {
    const list = outputsByUnit.get(reference.producerUnitId) ?? [];
    list.push(reference);
    outputsByUnit.set(reference.producerUnitId, list);
  }

  const handoff = handoffByUnit.get(unitId) ?? null;
  let revisions: KFactoryHandoffRevisionSummary[] = [];
  if (handoff) {
    const rows = await loadRevisionRows(db, { ownerId, taskId, handoffId: handoff.id });
    const outputIds = await loadOutputPublicationIds(
      db,
      rows.map(row => row.id)
    );
    revisions = rows.map(row => toRevisionSummary(row, outputIds.get(row.id) ?? []));
  }

  return {
    taskId,
    unitId,
    handoff,
    revisions,
    dependencies: conditions.map(condition => ({
      unitId: condition.prerequisiteUnitId,
      expectedState: condition.prerequisiteState,
      handoff: handoffByUnit.get(condition.prerequisiteUnitId) ?? null,
      outputs: outputsByUnit.get(condition.prerequisiteUnitId) ?? [],
    })),
    unitResults: units.map(unit => ({
      unitId: unit.unitId,
      handoff: handoffByUnit.get(unit.unitId) ?? null,
      outputs: outputsByUnit.get(unit.unitId) ?? [],
    })),
  };
}
