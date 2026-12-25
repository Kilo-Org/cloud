import { and, desc, eq, sql } from 'drizzle-orm';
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
import { loadKFactoryTaskContext } from './task-context';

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
  input: { ownerId: string; taskId: string; unitId: string; kind: KFactoryHandoffKind }
): Promise<KFactoryHandoffPresenceCondition | null> {
  const context = await loadKFactoryTaskContext(db, input.ownerId, input.taskId);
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

export async function readKFactoryArtifactAcceptance(
  db: Pick<KFactoryDatabase, 'select'>,
  input: { ownerId: string; taskId: string; role: string }
): Promise<KFactoryArtifactAcceptanceCondition | null> {
  if (!kfactoryWorkflowNameSchema.safeParse(input.role).success) return null;
  const context = await loadKFactoryTaskContext(db, input.ownerId, input.taskId);
  if (!context) return null;

  const [latest] = await db
    .select({
      publicationId: artifactPublications.id,
      publicationVersion: artifactPublications.version,
    })
    .from(artifactPublications)
    .innerJoin(documents, publicationDocumentJoin)
    .innerJoin(documentRevisions, publicationRevisionJoin)
    .where(
      and(
        eq(artifactPublications.ownerId, input.ownerId),
        eq(artifactPublications.taskId, input.taskId),
        eq(documentRevisions.role, input.role)
      )
    )
    .orderBy(desc(artifactPublications.createdAt), desc(artifactPublications.id))
    .limit(1);

  const [accepted] = await db
    .select({
      publicationId: artifactPublications.id,
      publicationVersion: artifactPublications.version,
      documentRevisionId: artifactPublications.documentRevisionId,
      acceptanceVersion: artifactAcceptances.version,
      acceptedAt: artifactAcceptances.createdAt,
    })
    .from(artifactPublications)
    .innerJoin(documents, publicationDocumentJoin)
    .innerJoin(documentRevisions, publicationRevisionJoin)
    .innerJoin(
      artifactAcceptances,
      and(
        eq(artifactAcceptances.publicationId, artifactPublications.id),
        eq(artifactAcceptances.taskId, artifactPublications.taskId),
        eq(artifactAcceptances.ownerId, artifactPublications.ownerId)
      )
    )
    .where(
      and(
        eq(artifactPublications.ownerId, input.ownerId),
        eq(artifactPublications.taskId, input.taskId),
        eq(documentRevisions.role, input.role),
        eq(artifactAcceptances.action, 'accept'),
        sql`${artifactAcceptances.version} = (select max(latest_acceptance.version) from factory.artifact_acceptances latest_acceptance where latest_acceptance.publication_id = ${artifactPublications.id})`
      )
    )
    .orderBy(desc(artifactPublications.createdAt), desc(artifactPublications.id))
    .limit(1);

  return {
    satisfies: accepted !== undefined,
    role: input.role,
    latestPublicationId: latest?.publicationId ?? null,
    latestPublicationVersion: latest?.publicationVersion ?? null,
    latestPublicationAccepted:
      latest !== undefined &&
      accepted !== undefined &&
      latest.publicationId === accepted.publicationId,
    acceptedPublicationId: accepted?.publicationId ?? null,
    acceptedPublicationVersion: accepted?.publicationVersion ?? null,
    acceptedDocumentRevisionId: accepted?.documentRevisionId ?? null,
    acceptanceVersion: accepted?.acceptanceVersion ?? null,
    acceptedAt: accepted ? accepted.acceptedAt.toISOString() : null,
  };
}
