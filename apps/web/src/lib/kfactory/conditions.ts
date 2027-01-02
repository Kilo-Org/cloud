import { and, desc, eq, inArray } from 'drizzle-orm';
import type { KFactoryDatabase } from './database';
import { documentRevisions, documents } from './schema';
import {
  kfactoryHandoffKindSchema,
  kfactoryWorkflowNameSchema,
  type KFactoryHandoffKind,
} from './workflows';
import {
  artifactAcceptances,
  artifactPublications,
  handoffRevisions,
  handoffs,
} from './handoff-schema';
import { loadKFactoryTaskContext, type KFactoryTaskContext } from './task-context';

export type KFactoryHandoffPresenceCondition = {
  satisfies: boolean;
  handoffId: string | null;
  revisionId: string | null;
  revisionVersion: number | null;
  kind: KFactoryHandoffKind | null;
};

export type KFactoryArtifactAcceptanceCondition = {
  satisfies: boolean;
  role: string;
  latestPublicationId: string | null;
  latestPublicationVersion: number | null;
  latestPublicationAccepted: boolean;
  acceptedPublicationId: string | null;
  acceptedPublicationVersion: number | null;
  acceptedDocumentRevisionId: string | null;
  acceptanceVersion: number | null;
  acceptedAt: string | null;
};

const QUERY_PARAMETER_CHUNK = 1000;

function chunkValues<T>(values: readonly T[], size = QUERY_PARAMETER_CHUNK): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

const handoffRevisionJoin = and(
  eq(handoffRevisions.id, handoffs.currentRevisionId),
  eq(handoffRevisions.handoffId, handoffs.id),
  eq(handoffRevisions.taskId, handoffs.taskId)
);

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

export async function readKFactoryHandoffPresence(
  db: Pick<KFactoryDatabase, 'select'>,
  input: {
    ownerId: string;
    taskId: string;
    unitId: string;
    kind: KFactoryHandoffKind;
    context?: KFactoryTaskContext | null;
  }
): Promise<KFactoryHandoffPresenceCondition | null> {
  const context =
    input.context === undefined
      ? await loadKFactoryTaskContext(db, input.ownerId, input.taskId)
      : input.context;
  if (!context || !context.unitIds.has(input.unitId)) return null;
  const [row] = await db
    .select({
      handoffId: handoffs.id,
      revisionId: handoffRevisions.id,
      revisionVersion: handoffRevisions.version,
      kind: handoffRevisions.kind,
    })
    .from(handoffs)
    .innerJoin(handoffRevisions, handoffRevisionJoin)
    .where(
      and(
        eq(handoffs.ownerId, input.ownerId),
        eq(handoffs.taskId, input.taskId),
        eq(handoffs.producerUnitId, input.unitId)
      )
    )
    .limit(1);
  if (!row) {
    return {
      satisfies: false,
      handoffId: null,
      revisionId: null,
      revisionVersion: null,
      kind: null,
    };
  }
  const kind = kfactoryHandoffKindSchema.parse(row.kind);
  return {
    satisfies: kind === input.kind,
    handoffId: row.handoffId,
    revisionId: row.revisionId,
    revisionVersion: row.revisionVersion,
    kind,
  };
}

type ArtifactAcceptancePublicationRow = {
  publicationId: string;
  publicationVersion: number;
  documentRevisionId: string;
  createdAt: Date;
  role: string | null;
};

type LatestAcceptanceRow = {
  version: number;
  action: string;
  createdAt: Date;
};

export async function readKFactoryArtifactAcceptances(
  db: Pick<KFactoryDatabase, 'select'>,
  input: {
    ownerId: string;
    taskId: string;
    roles: readonly string[];
    context?: KFactoryTaskContext | null;
  }
): Promise<Map<string, KFactoryArtifactAcceptanceCondition | null>> {
  const uniqueRoles = [...new Set(input.roles)];
  const results = new Map<string, KFactoryArtifactAcceptanceCondition | null>();
  for (const role of uniqueRoles) results.set(role, null);
  if (uniqueRoles.length === 0) return results;
  const validRoles = uniqueRoles.filter(role => kfactoryWorkflowNameSchema.safeParse(role).success);
  if (validRoles.length === 0) return results;
  const context =
    input.context === undefined
      ? await loadKFactoryTaskContext(db, input.ownerId, input.taskId)
      : input.context;
  if (!context) return results;

  const publications: ArtifactAcceptancePublicationRow[] = [];
  for (const roleChunk of chunkValues(validRoles)) {
    const rows = await db
      .select({
        publicationId: artifactPublications.id,
        publicationVersion: artifactPublications.version,
        documentRevisionId: artifactPublications.documentRevisionId,
        createdAt: artifactPublications.createdAt,
        role: documentRevisions.role,
      })
      .from(artifactPublications)
      .innerJoin(documents, publicationDocumentJoin)
      .innerJoin(documentRevisions, publicationRevisionJoin)
      .where(
        and(
          eq(artifactPublications.ownerId, input.ownerId),
          eq(artifactPublications.taskId, input.taskId),
          inArray(documentRevisions.role, roleChunk)
        )
      )
      .orderBy(desc(artifactPublications.createdAt), desc(artifactPublications.id));
    publications.push(...rows);
  }

  const publicationIds = [...new Set(publications.map(row => row.publicationId))];
  const latestAcceptanceByPublication = new Map<string, LatestAcceptanceRow>();
  for (const publicationChunk of chunkValues(publicationIds)) {
    const rows = await db
      .select({
        publicationId: artifactAcceptances.publicationId,
        version: artifactAcceptances.version,
        action: artifactAcceptances.action,
        createdAt: artifactAcceptances.createdAt,
      })
      .from(artifactAcceptances)
      .where(
        and(
          eq(artifactAcceptances.ownerId, input.ownerId),
          eq(artifactAcceptances.taskId, input.taskId),
          inArray(artifactAcceptances.publicationId, publicationChunk)
        )
      );
    for (const row of rows) {
      const existing = latestAcceptanceByPublication.get(row.publicationId);
      if (!existing || row.version > existing.version) {
        latestAcceptanceByPublication.set(row.publicationId, {
          version: row.version,
          action: row.action,
          createdAt: row.createdAt,
        });
      }
    }
  }

  const states = new Map<
    string,
    {
      latest?: ArtifactAcceptancePublicationRow;
      accepted?: { publication: ArtifactAcceptancePublicationRow; acceptance: LatestAcceptanceRow };
    }
  >();
  for (const role of validRoles) states.set(role, {});
  for (const publication of publications) {
    if (publication.role === null) continue;
    const state = states.get(publication.role);
    if (!state) continue;
    if (!state.latest) state.latest = publication;
    const acceptance = latestAcceptanceByPublication.get(publication.publicationId);
    if (!state.accepted && acceptance && acceptance.action === 'accept') {
      state.accepted = { publication, acceptance };
    }
  }

  for (const role of validRoles) {
    const state = states.get(role);
    const latest = state?.latest;
    const accepted = state?.accepted;
    results.set(role, {
      satisfies: accepted !== undefined,
      role,
      latestPublicationId: latest?.publicationId ?? null,
      latestPublicationVersion: latest?.publicationVersion ?? null,
      latestPublicationAccepted:
        latest !== undefined &&
        accepted !== undefined &&
        latest.publicationId === accepted.publication.publicationId,
      acceptedPublicationId: accepted?.publication.publicationId ?? null,
      acceptedPublicationVersion: accepted?.publication.publicationVersion ?? null,
      acceptedDocumentRevisionId: accepted?.publication.documentRevisionId ?? null,
      acceptanceVersion: accepted?.acceptance.version ?? null,
      acceptedAt: accepted ? accepted.acceptance.createdAt.toISOString() : null,
    });
  }
  return results;
}

export async function readKFactoryArtifactAcceptance(
  db: Pick<KFactoryDatabase, 'select'>,
  input: {
    ownerId: string;
    taskId: string;
    role: string;
    context?: KFactoryTaskContext | null;
  }
): Promise<KFactoryArtifactAcceptanceCondition | null> {
  if (!kfactoryWorkflowNameSchema.safeParse(input.role).success) return null;
  const results = await readKFactoryArtifactAcceptances(db, {
    ownerId: input.ownerId,
    taskId: input.taskId,
    roles: [input.role],
    ...(input.context !== undefined ? { context: input.context } : {}),
  });
  return results.get(input.role) ?? null;
}
