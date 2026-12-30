import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getUniqueViolationConstraint } from '@/lib/db-errors';
import type { KFactoryBlobStore } from './blob-store';
import {
  discardPendingKFactoryContent,
  publishKFactoryContentBatch,
  readKFactoryContents,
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
import { taskRevisionUnitConditions, taskRevisionUnits } from './schema';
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
import {
  loadKFactoryTaskContext,
  loadKFactoryTaskRevisionContext,
  lockKFactoryTaskContext,
} from './task-context';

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
  currentRevisionSummaryContentId: string;
  currentRevisionNotesContentId: string;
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
  currentRevisionSummaryContentId: handoffRevisions.summaryContentId,
  currentRevisionNotesContentId: handoffRevisions.notesContentId,
};

function parseDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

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

async function readHandoffTexts(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  contentIds: readonly string[]
) {
  const streams = await readKFactoryContents(db, store, ownerId, contentIds);
  return Promise.all(
    streams.map(async stream => {
      if (!stream) throw new Error('KFactory handoff content is unavailable');
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      return utf8Decoder.decode(bytes);
    })
  );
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
        await publishKFactoryContentBatch(tx, input.ownerId, [summaryContentId, notesContentId]);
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
        if (outputPublicationIds.length > 0) {
          await tx.insert(handoffRevisionOutputs).values(
            outputPublicationIds.map((publicationId, position) => {
              const publication = publicationById.get(publicationId);
              if (!publication) throw new KFactoryHandoffNotFoundError();
              return {
                revisionId,
                taskId: input.taskId,
                producerUnitId: input.input.unitId,
                position,
                publicationId,
                documentId: publication.documentId,
                documentRevisionId: publication.documentRevisionId,
              };
            })
          );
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

  let cursorId: string | null = null;
  let cursorMalformed = false;
  if (input.cursor !== undefined && input.cursor !== null) {
    const parsedCursor = z.uuid().safeParse(input.cursor);
    if (parsedCursor.success) cursorId = parsedCursor.data;
    else cursorMalformed = true;
  }

  const limitPlusOne = parsedLimit.data + 1;
  const ownerParam = sql`${ownerId}::text`;
  const taskParam = sql`${taskId}::uuid`;
  const unitParam = sql`${input.unitId ?? null}::text`;
  const kindParam = sql`${input.kind ?? null}::text`;
  const cursorParam = sql`${cursorId}::uuid`;
  const listQuery = sql`
    WITH task_scope AS (
      SELECT
        t.id AS task_id,
        (
          ${unitParam} IS NULL
          OR EXISTS (
            SELECT 1
            FROM factory.task_revision_units ru
            WHERE ru.revision_id = t.current_revision_id
              AND ru.unit_id = ${unitParam}
          )
        ) AS unit_ok
      FROM factory.tasks t
      JOIN factory.task_revisions tr
        ON tr.id = t.current_revision_id
       AND tr.task_id = t.id
      WHERE t.id = ${taskParam}
        AND t.owner_id = ${ownerParam}
    ),
    base_rows AS (
      SELECT
        h.id,
        h.task_id,
        h.producer_unit_id,
        h.version,
        h.created_at,
        h.updated_at,
        hr.id AS revision_id,
        hr.version AS revision_version,
        hr.kind AS revision_kind,
        hr.attempt_id AS revision_attempt_id,
        hr.implementation_refs AS revision_implementation_refs,
        hr.summary_content_id,
        hr.notes_content_id,
        hr.created_by AS revision_created_by,
        hr.created_at AS revision_created_at
      FROM factory.handoffs h
      JOIN factory.handoff_revisions hr
        ON hr.id = h.current_revision_id
       AND hr.handoff_id = h.id
       AND hr.task_id = h.task_id
      JOIN task_scope ts ON ts.unit_ok
      WHERE h.owner_id = ${ownerParam}
        AND h.task_id = ${taskParam}
        AND (${unitParam} IS NULL OR h.producer_unit_id = ${unitParam})
        AND (${kindParam} IS NULL OR hr.kind = ${kindParam})
    )
    SELECT
      EXISTS (SELECT 1 FROM task_scope) AS task_found,
      COALESCE((SELECT unit_ok FROM task_scope), false) AS unit_ok,
      (
        ${cursorParam} IS NULL
        OR EXISTS (SELECT 1 FROM base_rows WHERE id = ${cursorParam})
      ) AS cursor_found,
      page.*
    FROM (SELECT 1) AS singleton
    LEFT JOIN LATERAL (
      SELECT
        br.*,
        COALESCE(
          (
            SELECT json_agg(o.publication_id ORDER BY o.position)
            FROM factory.handoff_revision_outputs o
            WHERE o.revision_id = br.revision_id
          ),
          '[]'::json
        ) AS output_publication_ids
      FROM base_rows br
      WHERE ${cursorParam} IS NULL
         OR (br.created_at, br.id) < (
           SELECT anchor.created_at, anchor.id
           FROM base_rows anchor
           WHERE anchor.id = ${cursorParam}
         )
      ORDER BY br.created_at DESC, br.id DESC
      LIMIT ${limitPlusOne}
    ) AS page ON TRUE
    ORDER BY page.created_at DESC NULLS LAST, page.id DESC NULLS LAST
  `;

  const rows = await db
    .select({
      taskFound: sql<boolean>`result.task_found`,
      unitOk: sql<boolean>`result.unit_ok`,
      cursorFound: sql<boolean>`result.cursor_found`,
      id: sql<string | null>`result.id`,
      taskId: sql<string | null>`result.task_id`,
      producerUnitId: sql<string | null>`result.producer_unit_id`,
      version: sql<number | null>`result.version`,
      createdAt: sql<Date | string | null>`result.created_at`,
      updatedAt: sql<Date | string | null>`result.updated_at`,
      revisionRowId: sql<string | null>`result.revision_id`,
      revisionVersion: sql<number | null>`result.revision_version`,
      revisionKind: sql<string | null>`result.revision_kind`,
      revisionAttemptId: sql<string | null>`result.revision_attempt_id`,
      revisionImplementationRefs: sql<unknown>`result.revision_implementation_refs`,
      summaryContentId: sql<string | null>`result.summary_content_id`,
      notesContentId: sql<string | null>`result.notes_content_id`,
      revisionCreatedBy: sql<string | null>`result.revision_created_by`,
      revisionCreatedAt: sql<Date | string | null>`result.revision_created_at`,
      outputPublicationIds: sql<string[] | null>`result.output_publication_ids`,
    })
    .from(sql`(${listQuery}) as result`);

  const scope = rows[0];
  if (!scope || !scope.taskFound || !scope.unitOk) return { status: 'not_found' };
  if (input.cursor !== undefined && input.cursor !== null) {
    if (cursorMalformed || !scope.cursorFound) throw new KFactoryHandoffCursorError();
  }

  const handoffRows = rows.flatMap(row => {
    if (
      row.id === null ||
      row.taskId === null ||
      row.producerUnitId === null ||
      row.version === null ||
      row.createdAt === null ||
      row.updatedAt === null ||
      row.revisionRowId === null ||
      row.revisionVersion === null ||
      row.revisionKind === null ||
      row.revisionCreatedBy === null ||
      row.revisionCreatedAt === null ||
      row.summaryContentId === null ||
      row.notesContentId === null
    ) {
      return [];
    }
    const current: HandoffCurrentRow = {
      id: row.id,
      taskId: row.taskId,
      producerUnitId: row.producerUnitId,
      version: row.version,
      currentRevisionId: row.revisionRowId,
      createdAt: parseDate(row.createdAt),
      updatedAt: parseDate(row.updatedAt),
      currentRevisionRowId: row.revisionRowId,
      currentRevisionVersion: row.revisionVersion,
      currentRevisionKind: row.revisionKind,
      currentRevisionAttemptId: row.revisionAttemptId,
      currentRevisionImplementationRefs: row.revisionImplementationRefs,
      currentRevisionCreatedBy: row.revisionCreatedBy,
      currentRevisionCreatedAt: parseDate(row.revisionCreatedAt),
      currentRevisionSummaryContentId: row.summaryContentId,
      currentRevisionNotesContentId: row.notesContentId,
    };
    return [{ current, outputPublicationIds: row.outputPublicationIds ?? [] }];
  });

  const page = handoffRows.slice(0, parsedLimit.data);
  const nextCursor =
    handoffRows.length > parsedLimit.data ? (page.at(-1)?.current.id ?? null) : null;
  return {
    status: 'ok',
    handoffs: page.map(row => toHandoffSummaryFromCurrent(row.current, row.outputPublicationIds)),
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
  const [revisionData, [summary, notes]] = await Promise.all([
    loadRevisionRows(db, { ownerId, taskId, handoffId }).then(async revisionRows => ({
      revisionRows,
      outputIds: await loadOutputPublicationIds(
        db,
        revisionRows.map(row => row.id)
      ),
    })),
    readHandoffTexts(db, store, ownerId, [
      current.currentRevisionSummaryContentId,
      current.currentRevisionNotesContentId,
    ]),
  ]);
  const { revisionRows, outputIds } = revisionData;
  const revisions = revisionRows.map(row => toRevisionSummary(row, outputIds.get(row.id) ?? []));
  const currentOutputIds = outputIds.get(current.currentRevisionRowId) ?? [];
  const outputs = await loadOutputPublications(db, ownerId, taskId, currentOutputIds);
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
      outputs,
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
  const [outputIds, [summary, notes]] = await Promise.all([
    loadOutputPublicationIds(db, [row.id]),
    readHandoffTexts(db, store, ownerId, [row.summaryContentId, row.notesContentId]),
  ]);
  const currentOutputIds = outputIds.get(row.id) ?? [];
  const outputs = await loadOutputPublications(db, ownerId, taskId, currentOutputIds);
  return {
    ...toRevisionSummary(row, currentOutputIds),
    summary,
    notes,
    outputs,
  };
}

export async function getKFactoryUnitDiscovery(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  unitId: string
): Promise<KFactoryUnitDiscoveryResult | null> {
  if (!kfactoryDocumentUnitIdSchema.safeParse(unitId).success) return null;
  const context = await loadKFactoryTaskRevisionContext(db, ownerId, taskId);
  if (!context) return null;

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
  if (!units.some(unit => unit.unitId === unitId)) return null;

  const unitIds = units.map(unit => unit.unitId);
  const [conditions, handoffRows, references] = await Promise.all([
    db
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
      .orderBy(asc(taskRevisionUnitConditions.position)),
    db
      .select(handoffSelection)
      .from(handoffs)
      .innerJoin(handoffRevisions, handoffRevisionJoin)
      .where(
        and(
          eq(handoffs.ownerId, ownerId),
          eq(handoffs.taskId, taskId),
          inArray(handoffs.producerUnitId, unitIds)
        )
      ),
    loadKFactoryLatestArtifactReferences(db, {
      ownerId,
      taskId,
      producerUnitIds: unitIds,
    }),
  ]);

  const targetHandoffRow = handoffRows.find(row => row.producerUnitId === unitId);
  const loadRevisionSummaries = async (): Promise<KFactoryHandoffRevisionSummary[]> => {
    if (!targetHandoffRow) return [];
    const rows = await loadRevisionRows(db, {
      ownerId,
      taskId,
      handoffId: targetHandoffRow.id,
    });
    const revisionOutputIds = await loadOutputPublicationIds(
      db,
      rows.map(row => row.id)
    );
    return rows.map(row => toRevisionSummary(row, revisionOutputIds.get(row.id) ?? []));
  };
  const [outputIds, revisions] = await Promise.all([
    loadOutputPublicationIds(
      db,
      handoffRows.map(row => row.currentRevisionRowId)
    ),
    loadRevisionSummaries(),
  ]);

  const handoffByUnit = new Map<string, KFactoryHandoffSummary>();
  for (const row of handoffRows) {
    handoffByUnit.set(
      row.producerUnitId,
      toHandoffSummaryFromCurrent(row, outputIds.get(row.currentRevisionRowId) ?? [])
    );
  }
  const outputsByUnit = new Map<string, KFactoryArtifactPublicationReference[]>();
  for (const reference of references) {
    const list = outputsByUnit.get(reference.producerUnitId) ?? [];
    list.push(reference);
    outputsByUnit.set(reference.producerUnitId, list);
  }

  const handoff = handoffByUnit.get(unitId) ?? null;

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
