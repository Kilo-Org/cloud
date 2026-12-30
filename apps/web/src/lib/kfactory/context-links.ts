import { and, desc, eq, sql, type SQL } from 'drizzle-orm';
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
import { artifactPublications, contextLinks } from './handoff-schema';
import {
  kfactoryTaskRevisionContainsUnits,
  loadKFactoryTaskContext,
  loadKFactoryTaskRevisionContext,
  lockKFactoryTaskContext,
} from './task-context';

export const MAX_KFACTORY_CONTEXT_LINK_REQUEST_BYTES = 64 * 1024;
export const MAX_KFACTORY_CONTEXT_LINK_LIST_LIMIT = 100;

export const kfactoryContextLinkTargetKindSchema = z.enum(['unit', 'artifact']);
export type KFactoryContextLinkTargetKind = z.infer<typeof kfactoryContextLinkTargetKindSchema>;

export const createKFactoryContextLinkInputSchema = z.discriminatedUnion('targetKind', [
  z
    .object({
      sourceUnitId: kfactoryDocumentUnitIdSchema,
      targetKind: z.literal('unit'),
      targetUnitId: kfactoryDocumentUnitIdSchema,
    })
    .strict(),
  z
    .object({
      sourceUnitId: kfactoryDocumentUnitIdSchema,
      targetKind: z.literal('artifact'),
      targetPublicationId: z.uuid(),
    })
    .strict(),
]);
export type CreateKFactoryContextLinkInput = z.infer<typeof createKFactoryContextLinkInputSchema>;

export type KFactoryContextLink = {
  id: string;
  taskId: string;
  sourceUnitId: string;
  targetKind: KFactoryContextLinkTargetKind;
  targetUnitId: string | null;
  targetPublicationId: string | null;
  targetDocumentId: string | null;
  targetDocumentRevisionId: string | null;
  createdBy: string;
  createdAt: string;
};

const kfactoryContextLinkSchema: z.ZodType<KFactoryContextLink> = z
  .object({
    id: z.uuid(),
    taskId: z.uuid(),
    sourceUnitId: kfactoryDocumentUnitIdSchema,
    targetKind: kfactoryContextLinkTargetKindSchema,
    targetUnitId: kfactoryDocumentUnitIdSchema.nullable(),
    targetPublicationId: z.uuid().nullable(),
    targetDocumentId: z.uuid().nullable(),
    targetDocumentRevisionId: z.uuid().nullable(),
    createdBy: z.string().min(1),
    createdAt: z.iso.datetime(),
  })
  .strict();

export class KFactoryContextLinkCursorError extends Error {
  constructor() {
    super('KFactory context link cursor is invalid');
  }
}

class KFactoryContextLinkNotFoundError extends Error {
  constructor() {
    super('KFactory context link resource is unavailable');
  }
}

class KFactoryContextLinkInvalidContextError extends Error {
  constructor() {
    super('KFactory context link context is invalid');
  }
}

type ContextLinkRow = {
  id: string;
  taskId: string;
  sourceUnitId: string;
  targetKind: string;
  targetUnitId: string | null;
  targetPublicationId: string | null;
  targetDocumentId: string | null;
  targetDocumentRevisionId: string | null;
  createdBy: string;
  createdAt: Date;
};

type ContextLinkQueryExecutor = Pick<KFactoryDatabase, 'select'>;

const contextLinkSelection = {
  id: contextLinks.id,
  taskId: contextLinks.taskId,
  sourceUnitId: contextLinks.sourceUnitId,
  targetKind: contextLinks.targetKind,
  targetUnitId: contextLinks.targetUnitId,
  targetPublicationId: contextLinks.targetPublicationId,
  targetDocumentId: contextLinks.targetDocumentId,
  targetDocumentRevisionId: contextLinks.targetDocumentRevisionId,
  createdBy: contextLinks.createdBy,
  createdAt: contextLinks.createdAt,
};

function toContextLink(row: ContextLinkRow): KFactoryContextLink {
  return {
    id: row.id,
    taskId: row.taskId,
    sourceUnitId: row.sourceUnitId,
    targetKind: row.targetKind === 'artifact' ? 'artifact' : 'unit',
    targetUnitId: row.targetUnitId,
    targetPublicationId: row.targetPublicationId,
    targetDocumentId: row.targetDocumentId,
    targetDocumentRevisionId: row.targetDocumentRevisionId,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function createKFactoryContextLink(
  db: KFactoryDatabase,
  input: {
    ownerId: string;
    actorUserId?: string;
    taskId: string;
    idempotencyKey: string;
    input: CreateKFactoryContextLinkInput;
  }
): Promise<
  | KFactoryIdempotentWriteResult<KFactoryContextLink>
  | { status: 'not_found' }
  | { status: 'invalid_request' }
  | { status: 'link_conflict' }
> {
  const actorUserId = resolveKFactoryActorUserId(input);
  const request = { taskId: input.taskId, ...input.input };
  const idempotency = {
    db,
    ownerId: input.ownerId,
    actorId: actorUserId,
    scope: 'context-links.create',
    key: input.idempotencyKey,
    request,
    storedResponseSchema: kfactoryContextLinkSchema,
  };
  const preflight = await checkKFactoryIdempotentWrite(idempotency);
  if (preflight.status === 'replayed' || preflight.status === 'conflict') return preflight;

  const context = await loadKFactoryTaskContext(db, input.ownerId, input.taskId);
  if (!context) return { status: 'not_found' };
  if (!context.unitIds.has(input.input.sourceUnitId)) return { status: 'invalid_request' };
  if (input.input.targetKind === 'unit') {
    if (!context.unitIds.has(input.input.targetUnitId)) return { status: 'invalid_request' };
    if (input.input.targetUnitId === input.input.sourceUnitId) {
      return { status: 'invalid_request' };
    }
  } else {
    const [publication] = await db
      .select({ id: artifactPublications.id })
      .from(artifactPublications)
      .where(
        and(
          eq(artifactPublications.id, input.input.targetPublicationId),
          eq(artifactPublications.ownerId, input.ownerId),
          eq(artifactPublications.taskId, input.taskId)
        )
      )
      .limit(1);
    if (!publication) return { status: 'not_found' };
  }

  try {
    return await runKFactoryIdempotentWrite({
      ...idempotency,
      responseSchema: kfactoryContextLinkSchema,
      write: async tx => {
        const locked = await lockKFactoryTaskContext(tx, input.ownerId, input.taskId);
        if (!locked) throw new KFactoryContextLinkNotFoundError();
        if (!locked.unitIds.has(input.input.sourceUnitId)) {
          throw new KFactoryContextLinkInvalidContextError();
        }
        if (input.input.targetKind === 'unit') {
          if (!locked.unitIds.has(input.input.targetUnitId)) {
            throw new KFactoryContextLinkInvalidContextError();
          }
          if (input.input.targetUnitId === input.input.sourceUnitId) {
            throw new KFactoryContextLinkInvalidContextError();
          }
        }
        const artifactTarget =
          input.input.targetKind === 'artifact'
            ? await tx
                .select({
                  publicationId: artifactPublications.id,
                  documentId: artifactPublications.documentId,
                  documentRevisionId: artifactPublications.documentRevisionId,
                })
                .from(artifactPublications)
                .where(
                  and(
                    eq(artifactPublications.id, input.input.targetPublicationId),
                    eq(artifactPublications.ownerId, input.ownerId),
                    eq(artifactPublications.taskId, input.taskId)
                  )
                )
                .limit(1)
            : [];
        if (input.input.targetKind === 'artifact' && artifactTarget.length === 0) {
          throw new KFactoryContextLinkNotFoundError();
        }
        const target = artifactTarget[0];
        const linkId = randomUUID();
        const now = new Date();
        const targetUnitId = input.input.targetKind === 'unit' ? input.input.targetUnitId : null;
        const targetPublicationId =
          input.input.targetKind === 'artifact' ? input.input.targetPublicationId : null;
        const targetDocumentId = target?.documentId ?? null;
        const targetDocumentRevisionId = target?.documentRevisionId ?? null;
        await tx.insert(contextLinks).values({
          id: linkId,
          ownerId: input.ownerId,
          taskId: input.taskId,
          sourceUnitId: input.input.sourceUnitId,
          targetKind: input.input.targetKind,
          targetUnitId,
          targetPublicationId,
          targetDocumentId,
          targetDocumentRevisionId,
          createdBy: actorUserId,
          createdAt: now,
        });
        await appendKFactoryJournalEntry(tx, {
          ownerId: input.ownerId,
          actor: { kind: 'user', userId: actorUserId },
          action: 'create_context_link',
          target: `context_link:${linkId}`,
          outcome: 'accepted',
          taskId: input.taskId,
          documentId: targetDocumentId,
          documentRevisionId: targetDocumentRevisionId,
        });
        return {
          id: linkId,
          taskId: input.taskId,
          sourceUnitId: input.input.sourceUnitId,
          targetKind: input.input.targetKind,
          targetUnitId,
          targetPublicationId,
          targetDocumentId,
          targetDocumentRevisionId,
          createdBy: actorUserId,
          createdAt: now.toISOString(),
        };
      },
    });
  } catch (error) {
    if (error instanceof KFactoryContextLinkNotFoundError) return { status: 'not_found' };
    if (error instanceof KFactoryContextLinkInvalidContextError) {
      return { status: 'invalid_request' };
    }
    const constraint = getUniqueViolationConstraint(error);
    if (
      constraint === 'factory_context_links_unit_unique' ||
      constraint === 'factory_context_links_artifact_unique'
    ) {
      return { status: 'link_conflict' };
    }
    throw error;
  }
}

export type ListKFactoryContextLinksInput = {
  sourceUnitId?: string;
  targetUnitId?: string;
  targetPublicationId?: string;
  targetKind?: KFactoryContextLinkTargetKind;
  limit?: number;
  cursor?: string | null;
};

export type ListKFactoryContextLinksResult =
  | { status: 'ok'; contextLinks: KFactoryContextLink[]; nextCursor: string | null }
  | { status: 'invalid_request' }
  | { status: 'not_found' };

export async function listKFactoryContextLinks(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  input: ListKFactoryContextLinksInput = {}
): Promise<ListKFactoryContextLinksResult> {
  const parsedLimit = z
    .number()
    .int()
    .min(1)
    .max(MAX_KFACTORY_CONTEXT_LINK_LIST_LIMIT)
    .safeParse(input.limit ?? 20);
  if (!parsedLimit.success) return { status: 'invalid_request' };
  if (
    input.sourceUnitId !== undefined &&
    !kfactoryDocumentUnitIdSchema.safeParse(input.sourceUnitId).success
  ) {
    return { status: 'invalid_request' };
  }
  if (
    input.targetUnitId !== undefined &&
    !kfactoryDocumentUnitIdSchema.safeParse(input.targetUnitId).success
  ) {
    return { status: 'invalid_request' };
  }
  if (
    input.targetPublicationId !== undefined &&
    !z.uuid().safeParse(input.targetPublicationId).success
  ) {
    return { status: 'invalid_request' };
  }
  if (
    input.targetKind !== undefined &&
    !kfactoryContextLinkTargetKindSchema.safeParse(input.targetKind).success
  ) {
    return { status: 'invalid_request' };
  }

  const context = await loadKFactoryTaskRevisionContext(db, ownerId, taskId);
  if (!context) return { status: 'not_found' };
  const unitFilters = [input.sourceUnitId, input.targetUnitId].filter(
    (unitId): unitId is string => unitId !== undefined
  );
  if (
    unitFilters.length > 0 &&
    !(await kfactoryTaskRevisionContainsUnits(db, context.currentRevisionId, unitFilters))
  ) {
    return { status: 'not_found' };
  }
  if (input.targetPublicationId !== undefined) {
    const [publication] = await db
      .select({ id: artifactPublications.id })
      .from(artifactPublications)
      .where(
        and(
          eq(artifactPublications.id, input.targetPublicationId),
          eq(artifactPublications.ownerId, ownerId),
          eq(artifactPublications.taskId, taskId)
        )
      )
      .limit(1);
    if (!publication) return { status: 'not_found' };
  }

  const baseWhere = and(
    eq(contextLinks.ownerId, ownerId),
    eq(contextLinks.taskId, taskId),
    input.sourceUnitId !== undefined
      ? eq(contextLinks.sourceUnitId, input.sourceUnitId)
      : undefined,
    input.targetUnitId !== undefined
      ? eq(contextLinks.targetUnitId, input.targetUnitId)
      : undefined,
    input.targetPublicationId !== undefined
      ? eq(contextLinks.targetPublicationId, input.targetPublicationId)
      : undefined,
    input.targetKind !== undefined ? eq(contextLinks.targetKind, input.targetKind) : undefined
  );

  let cursorFilter: SQL | undefined;
  if (input.cursor !== undefined && input.cursor !== null) {
    const parsedCursor = z.uuid().safeParse(input.cursor);
    if (!parsedCursor.success) throw new KFactoryContextLinkCursorError();
    const [anchor] = await db
      .select({ createdAt: contextLinks.createdAt, id: contextLinks.id })
      .from(contextLinks)
      .where(and(baseWhere, eq(contextLinks.id, parsedCursor.data)))
      .limit(1);
    if (!anchor) throw new KFactoryContextLinkCursorError();
    cursorFilter = sql`(${contextLinks.createdAt}, ${contextLinks.id}) < (${anchor.createdAt}, ${anchor.id})`;
  }

  const rows = await db
    .select(contextLinkSelection)
    .from(contextLinks)
    .where(and(baseWhere, cursorFilter))
    .orderBy(desc(contextLinks.createdAt), desc(contextLinks.id))
    .limit(parsedLimit.data + 1);

  const page = rows.slice(0, parsedLimit.data);
  const nextCursor = rows.length > parsedLimit.data ? (page.at(-1)?.id ?? null) : null;
  return {
    status: 'ok',
    contextLinks: page.map(toContextLink),
    nextCursor,
  };
}

export async function getKFactoryContextLink(
  db: ContextLinkQueryExecutor,
  ownerId: string,
  taskId: string,
  linkId: string
): Promise<KFactoryContextLink | null> {
  const [row] = await db
    .select(contextLinkSelection)
    .from(contextLinks)
    .where(
      and(
        eq(contextLinks.id, linkId),
        eq(contextLinks.ownerId, ownerId),
        eq(contextLinks.taskId, taskId)
      )
    )
    .limit(1);
  return row ? toContextLink(row) : null;
}
