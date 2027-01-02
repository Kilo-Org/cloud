import { and, asc, desc, eq, getTableColumns, inArray, isNull, or } from 'drizzle-orm';
import type { KFactoryDatabase } from './database';
import {
  artifactAcknowledgments,
  artifactConsumptions,
  artifactPublications,
  handoffRevisions,
  handoffs,
} from './handoff-schema';
import { documents, documentRevisions } from './schema';
import type { KFactoryTaskSnapshot } from './tasks';
import type { KFactoryTaskContext } from './task-context';
import { manualAssertions } from './transition-schema';
import {
  readKFactoryArtifactAcceptance,
  readKFactoryArtifactAcceptances,
  readKFactoryHandoffPresence,
  type KFactoryArtifactAcceptanceCondition,
  type KFactoryHandoffPresenceCondition,
} from './conditions';
import {
  kfactoryHandoffKindSchema,
  type KFactoryHandoffKind,
  type KFactoryWorkflowCondition,
  type KFactoryWorkflowDefinition,
  type KFactoryWorkflowMachine,
} from './workflows';

type KFactoryQuery = Pick<KFactoryDatabase, 'select' | 'selectDistinctOn'>;
export type KFactoryConditionTarget = { kind: 'task' } | { kind: 'unit'; unitId: string };
export type KFactoryConsumerChangePolicy = KFactoryWorkflowDefinition['consumerChangePolicy'];

export type KFactoryTransitionConditionEvaluation = {
  conditionId: string;
  implementation: KFactoryWorkflowCondition['implementation'] | 'unavailable';
  bindings: Record<string, unknown>;
  satisfied: boolean;
  status: 'satisfied' | 'unsatisfied' | 'unavailable';
  reason: string | null;
  evidence: Record<string, unknown>;
};

export type KFactoryConsumerDriftItem = {
  documentId: string;
  consumptionId: string;
  pinnedPublicationId: string;
  pinnedPublicationVersion: number;
  latestPublicationId: string;
  latestPublicationVersion: number;
  policy: KFactoryConsumerChangePolicy;
  requiredAction: KFactoryConsumerChangePolicy;
  acknowledged: boolean;
  blocking: boolean;
  reason: string | null;
};

export type KFactorySimulationCurrency = {
  found: boolean;
  acceptedPublicationId: string | null;
  current: boolean;
  role: string | null;
  documentId: string | null;
  documentRevisionId: string | null;
  publicationVersion: number | null;
};

export type KFactoryDocumentRolePresence = {
  satisfies: boolean;
  role: string;
  document: {
    documentId: string;
    documentRevisionId: string;
    version: number;
    unitId: string | null;
    role: string | null;
  } | null;
};

type KFactoryTaskHandoffPresence = {
  satisfies: boolean;
  kind: KFactoryHandoffKind;
  handoff: {
    handoffId: string;
    unitId: string;
    revisionId: string;
    revisionVersion: number;
    kind: KFactoryHandoffKind;
  } | null;
};

type KFactoryManualAssertionRow = typeof manualAssertions.$inferSelect;

export type KFactoryTransitionConditionData = {
  latestAssertions: KFactoryManualAssertionRow[];
  latestAssertionsByKey: Map<string, KFactoryManualAssertionRow>;
  simulationCurrencyByPublicationId: Map<string, KFactorySimulationCurrency>;
  documentRolePresence: Map<string, KFactoryDocumentRolePresence>;
  unitHandoffPresence: Map<string, KFactoryHandoffPresenceCondition | null>;
  taskHandoffPresence: Map<string, KFactoryTaskHandoffPresence>;
  artifactAcceptance: Map<string, KFactoryArtifactAcceptanceCondition | null>;
  consumerDriftByUnitId: Map<string, KFactoryConsumerDriftItem[]>;
};

const QUERY_PARAMETER_CHUNK = 1000;

function chunkValues<T>(values: readonly T[], size = QUERY_PARAMETER_CHUNK): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

function manualAssertionTargetKey(target: KFactoryConditionTarget, conditionId: string): string {
  return target.kind === 'task' ? `task\0${conditionId}` : `unit\0${target.unitId}\0${conditionId}`;
}

function manualAssertionRowKey(row: KFactoryManualAssertionRow): string {
  return row.targetKind === 'task'
    ? `task\0${row.conditionId}`
    : `unit\0${row.unitId ?? ''}\0${row.conditionId}`;
}

function documentRolePresenceKey(target: KFactoryConditionTarget, role: string): string {
  return target.kind === 'task' ? `task\0${role}` : `unit\0${target.unitId}\0${role}`;
}

function unitHandoffPresenceKey(unitId: string, kind: KFactoryHandoffKind): string {
  return `${unitId}\0${kind}`;
}

function requirePreloaded<T>(map: ReadonlyMap<string, T>, key: string, label: string): T {
  const value = map.get(key);
  if (value === undefined) throw new Error(`KFactory transition preload is missing ${label}`);
  return value;
}

export function assertionSummary(row: typeof manualAssertions.$inferSelect) {
  return {
    id: row.id,
    conditionId: row.conditionId,
    asserted: row.asserted,
    version: row.version,
    namespace: 'planning' as const,
    simulation:
      row.contractPublicationId !== null
        ? {
            contractPublicationId: row.contractPublicationId,
            contractDocumentId: row.contractDocumentId as string,
            contractDocumentRevisionId: row.contractDocumentRevisionId as string,
            environment: row.environment as string,
            build: row.build as string,
          }
        : null,
    createdBy: row.actor,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function readLatestManualAssertion(
  db: KFactoryQuery,
  input: {
    ownerId: string;
    taskId: string;
    target: KFactoryConditionTarget;
    conditionId: string;
  }
) {
  const [row] = await db
    .select()
    .from(manualAssertions)
    .where(
      and(
        eq(manualAssertions.ownerId, input.ownerId),
        eq(manualAssertions.taskId, input.taskId),
        eq(manualAssertions.targetKind, input.target.kind),
        input.target.kind === 'unit'
          ? eq(manualAssertions.unitId, input.target.unitId)
          : isNull(manualAssertions.unitId),
        eq(manualAssertions.conditionId, input.conditionId)
      )
    )
    .orderBy(desc(manualAssertions.version))
    .limit(1);
  return row ?? null;
}

export async function readLatestManualAssertionVersion(
  db: KFactoryQuery,
  input: {
    ownerId: string;
    taskId: string;
    target: KFactoryConditionTarget;
    conditionId: string;
  }
): Promise<number> {
  const row = await readLatestManualAssertion(db, input);
  return row?.version ?? 0;
}

export async function readLatestManualAssertions(
  db: KFactoryQuery,
  input: { ownerId: string; taskId: string }
) {
  return db
    .selectDistinctOn(
      [manualAssertions.targetKind, manualAssertions.unitId, manualAssertions.conditionId],
      getTableColumns(manualAssertions)
    )
    .from(manualAssertions)
    .where(
      and(eq(manualAssertions.ownerId, input.ownerId), eq(manualAssertions.taskId, input.taskId))
    )
    .orderBy(
      asc(manualAssertions.targetKind),
      asc(manualAssertions.unitId),
      asc(manualAssertions.conditionId),
      desc(manualAssertions.version)
    );
}

export async function readSimulationCurrency(
  db: KFactoryQuery,
  input: {
    ownerId: string;
    taskId: string;
    publicationId: string;
    context?: KFactoryTaskContext | null;
  }
): Promise<KFactorySimulationCurrency> {
  const [publication] = await db
    .select({
      id: artifactPublications.id,
      documentId: artifactPublications.documentId,
      documentRevisionId: artifactPublications.documentRevisionId,
      version: artifactPublications.version,
      role: documentRevisions.role,
    })
    .from(artifactPublications)
    .innerJoin(
      documentRevisions,
      and(
        eq(documentRevisions.id, artifactPublications.documentRevisionId),
        eq(documentRevisions.documentId, artifactPublications.documentId),
        eq(documentRevisions.taskId, artifactPublications.taskId)
      )
    )
    .where(
      and(
        eq(artifactPublications.ownerId, input.ownerId),
        eq(artifactPublications.taskId, input.taskId),
        eq(artifactPublications.id, input.publicationId)
      )
    )
    .limit(1);
  if (!publication) {
    return {
      found: false,
      acceptedPublicationId: null,
      current: false,
      role: null,
      documentId: null,
      documentRevisionId: null,
      publicationVersion: null,
    };
  }
  if (publication.role === null) {
    return {
      found: true,
      acceptedPublicationId: null,
      current: false,
      role: null,
      documentId: publication.documentId,
      documentRevisionId: publication.documentRevisionId,
      publicationVersion: publication.version,
    };
  }
  const acceptance = await readKFactoryArtifactAcceptance(db, {
    ownerId: input.ownerId,
    taskId: input.taskId,
    role: publication.role,
    ...(input.context !== undefined ? { context: input.context } : {}),
  });
  return {
    found: true,
    acceptedPublicationId: acceptance?.acceptedPublicationId ?? null,
    current: acceptance?.acceptedPublicationId === publication.id,
    role: publication.role,
    documentId: publication.documentId,
    documentRevisionId: publication.documentRevisionId,
    publicationVersion: publication.version,
  };
}

export async function readDocumentRolePresence(
  db: KFactoryQuery,
  input: {
    ownerId: string;
    taskId: string;
    role: string;
    unitId?: string;
  }
) {
  const [row] = await db
    .select({
      documentId: documents.id,
      documentRevisionId: documentRevisions.id,
      documentVersion: documents.version,
      unitId: documents.unitId,
      role: documentRevisions.role,
    })
    .from(documents)
    .innerJoin(
      documentRevisions,
      and(
        eq(documentRevisions.id, documents.currentRevisionId),
        eq(documentRevisions.documentId, documents.id),
        eq(documentRevisions.taskId, documents.taskId)
      )
    )
    .where(
      and(
        eq(documents.ownerId, input.ownerId),
        eq(documents.taskId, input.taskId),
        isNull(documents.milestoneId),
        isNull(documents.retiredAt),
        eq(documentRevisions.role, input.role),
        input.unitId !== undefined
          ? or(isNull(documents.unitId), eq(documents.unitId, input.unitId))
          : undefined
      )
    )
    .orderBy(desc(documents.version), desc(documents.id))
    .limit(1);
  return {
    satisfies: row !== undefined,
    role: input.role,
    document: row
      ? {
          documentId: row.documentId,
          documentRevisionId: row.documentRevisionId,
          version: row.documentVersion,
          unitId: row.unitId,
          role: row.role,
        }
      : null,
  };
}

async function readTaskHandoffPresence(
  db: KFactoryQuery,
  input: {
    ownerId: string;
    taskId: string;
    kind: KFactoryHandoffKind;
    unitIds: readonly string[];
  }
) {
  if (input.unitIds.length === 0) {
    return { satisfies: false, kind: input.kind, handoff: null };
  }
  const [row] = await db
    .select({
      handoffId: handoffs.id,
      unitId: handoffs.producerUnitId,
      revisionId: handoffRevisions.id,
      revisionVersion: handoffRevisions.version,
      kind: handoffRevisions.kind,
    })
    .from(handoffs)
    .innerJoin(
      handoffRevisions,
      and(
        eq(handoffRevisions.id, handoffs.currentRevisionId),
        eq(handoffRevisions.handoffId, handoffs.id),
        eq(handoffRevisions.taskId, handoffs.taskId)
      )
    )
    .where(
      and(
        eq(handoffs.ownerId, input.ownerId),
        eq(handoffs.taskId, input.taskId),
        eq(handoffRevisions.kind, input.kind),
        inArray(handoffs.producerUnitId, [...input.unitIds])
      )
    )
    .orderBy(desc(handoffRevisions.createdAt), desc(handoffRevisions.id))
    .limit(1);
  return {
    satisfies: row !== undefined,
    kind: input.kind,
    handoff: row
      ? {
          handoffId: row.handoffId,
          unitId: row.unitId,
          revisionId: row.revisionId,
          revisionVersion: row.revisionVersion,
          kind: row.kind,
        }
      : null,
  };
}

type KFactorySimulationPublicationRow = {
  id: string;
  documentId: string;
  documentRevisionId: string;
  version: number;
  role: string | null;
};

async function readSimulationPublicationRows(
  db: KFactoryQuery,
  input: { ownerId: string; taskId: string; publicationIds: readonly string[] }
): Promise<Map<string, KFactorySimulationPublicationRow>> {
  const uniqueIds = [...new Set(input.publicationIds)];
  const rowsById = new Map<string, KFactorySimulationPublicationRow>();
  if (uniqueIds.length === 0) return rowsById;
  for (const publicationChunk of chunkValues(uniqueIds)) {
    const rows = await db
      .select({
        id: artifactPublications.id,
        documentId: artifactPublications.documentId,
        documentRevisionId: artifactPublications.documentRevisionId,
        version: artifactPublications.version,
        role: documentRevisions.role,
      })
      .from(artifactPublications)
      .innerJoin(
        documentRevisions,
        and(
          eq(documentRevisions.id, artifactPublications.documentRevisionId),
          eq(documentRevisions.documentId, artifactPublications.documentId),
          eq(documentRevisions.taskId, artifactPublications.taskId)
        )
      )
      .where(
        and(
          eq(artifactPublications.ownerId, input.ownerId),
          eq(artifactPublications.taskId, input.taskId),
          inArray(artifactPublications.id, publicationChunk)
        )
      );
    for (const row of rows) rowsById.set(row.id, row);
  }
  return rowsById;
}

function buildSimulationCurrencies(
  publicationIds: readonly string[],
  publications: ReadonlyMap<string, KFactorySimulationPublicationRow>,
  acceptances: ReadonlyMap<string, KFactoryArtifactAcceptanceCondition | null>
): Map<string, KFactorySimulationCurrency> {
  const result = new Map<string, KFactorySimulationCurrency>();
  for (const publicationId of new Set(publicationIds)) {
    const publication = publications.get(publicationId);
    if (!publication) {
      result.set(publicationId, {
        found: false,
        acceptedPublicationId: null,
        current: false,
        role: null,
        documentId: null,
        documentRevisionId: null,
        publicationVersion: null,
      });
      continue;
    }
    const acceptance =
      publication.role === null ? null : (acceptances.get(publication.role) ?? null);
    result.set(publicationId, {
      found: true,
      acceptedPublicationId: acceptance?.acceptedPublicationId ?? null,
      current: acceptance?.acceptedPublicationId === publication.id,
      role: publication.role,
      documentId: publication.documentId,
      documentRevisionId: publication.documentRevisionId,
      publicationVersion: publication.version,
    });
  }
  return result;
}

export async function readSimulationCurrencies(
  db: KFactoryQuery,
  input: {
    ownerId: string;
    taskId: string;
    publicationIds: readonly string[];
    context?: KFactoryTaskContext | null;
  }
): Promise<Map<string, KFactorySimulationCurrency>> {
  const publicationIds = [...new Set(input.publicationIds)];
  if (publicationIds.length === 0) return new Map();
  const publications = await readSimulationPublicationRows(db, {
    ownerId: input.ownerId,
    taskId: input.taskId,
    publicationIds,
  });
  const roles = [
    ...new Set(
      [...publications.values()]
        .map(row => row.role)
        .filter((role): role is string => role !== null)
    ),
  ];
  const acceptances =
    roles.length === 0
      ? new Map<string, KFactoryArtifactAcceptanceCondition | null>()
      : await readKFactoryArtifactAcceptances(db, {
          ownerId: input.ownerId,
          taskId: input.taskId,
          roles,
          ...(input.context !== undefined ? { context: input.context } : {}),
        });
  return buildSimulationCurrencies(publicationIds, publications, acceptances);
}

async function readDocumentRolePresences(
  db: KFactoryQuery,
  input: {
    ownerId: string;
    taskId: string;
    requests: readonly { target: KFactoryConditionTarget; role: string }[];
  }
): Promise<Map<string, KFactoryDocumentRolePresence>> {
  const result = new Map<string, KFactoryDocumentRolePresence>();
  const uniqueRequests = new Map<string, { target: KFactoryConditionTarget; role: string }>();
  for (const request of input.requests) {
    uniqueRequests.set(documentRolePresenceKey(request.target, request.role), request);
  }
  if (uniqueRequests.size === 0) return result;
  const requestsByRole = new Map<string, Array<{ key: string; target: KFactoryConditionTarget }>>();
  for (const [key, request] of uniqueRequests) {
    const list = requestsByRole.get(request.role) ?? [];
    list.push({ key, target: request.target });
    requestsByRole.set(request.role, list);
  }
  const assigned = new Set<string>();
  for (const roleChunk of chunkValues([...requestsByRole.keys()])) {
    const rows = await db
      .select({
        documentId: documents.id,
        documentRevisionId: documentRevisions.id,
        documentVersion: documents.version,
        unitId: documents.unitId,
        role: documentRevisions.role,
      })
      .from(documents)
      .innerJoin(
        documentRevisions,
        and(
          eq(documentRevisions.id, documents.currentRevisionId),
          eq(documentRevisions.documentId, documents.id),
          eq(documentRevisions.taskId, documents.taskId)
        )
      )
      .where(
        and(
          eq(documents.ownerId, input.ownerId),
          eq(documents.taskId, input.taskId),
          isNull(documents.milestoneId),
          isNull(documents.retiredAt),
          inArray(documentRevisions.role, roleChunk)
        )
      )
      .orderBy(desc(documents.version), desc(documents.id));
    for (const row of rows) {
      if (row.role === null) continue;
      const requests = requestsByRole.get(row.role);
      if (!requests) continue;
      for (const request of requests) {
        if (assigned.has(request.key)) continue;
        if (
          request.target.kind === 'unit' &&
          row.unitId !== null &&
          row.unitId !== request.target.unitId
        ) {
          continue;
        }
        assigned.add(request.key);
        result.set(request.key, {
          satisfies: true,
          role: row.role,
          document: {
            documentId: row.documentId,
            documentRevisionId: row.documentRevisionId,
            version: row.documentVersion,
            unitId: row.unitId,
            role: row.role,
          },
        });
      }
    }
  }
  for (const [key, request] of uniqueRequests) {
    if (!assigned.has(key)) {
      result.set(key, { satisfies: false, role: request.role, document: null });
    }
  }
  return result;
}

async function readUnitHandoffPresences(
  db: KFactoryQuery,
  input: {
    ownerId: string;
    taskId: string;
    requests: readonly { unitId: string; kind: KFactoryHandoffKind }[];
    snapshotUnitIds: ReadonlySet<string>;
  }
): Promise<Map<string, KFactoryHandoffPresenceCondition | null>> {
  const result = new Map<string, KFactoryHandoffPresenceCondition | null>();
  const uniqueRequests = new Map<
    string,
    { unitId: string; kind: KFactoryHandoffKind; valid: boolean }
  >();
  for (const request of input.requests) {
    uniqueRequests.set(unitHandoffPresenceKey(request.unitId, request.kind), {
      ...request,
      valid: input.snapshotUnitIds.has(request.unitId),
    });
  }
  if (uniqueRequests.size === 0) return result;
  const validUnitIds = [
    ...new Set(
      [...uniqueRequests.values()].filter(request => request.valid).map(request => request.unitId)
    ),
  ];
  const rowsByUnit = new Map<
    string,
    {
      handoffId: string;
      unitId: string;
      revisionId: string;
      revisionVersion: number;
      kind: string;
    }
  >();
  for (const unitChunk of chunkValues(validUnitIds)) {
    const rows = await db
      .select({
        handoffId: handoffs.id,
        unitId: handoffs.producerUnitId,
        revisionId: handoffRevisions.id,
        revisionVersion: handoffRevisions.version,
        kind: handoffRevisions.kind,
      })
      .from(handoffs)
      .innerJoin(
        handoffRevisions,
        and(
          eq(handoffRevisions.id, handoffs.currentRevisionId),
          eq(handoffRevisions.handoffId, handoffs.id),
          eq(handoffRevisions.taskId, handoffs.taskId)
        )
      )
      .where(
        and(
          eq(handoffs.ownerId, input.ownerId),
          eq(handoffs.taskId, input.taskId),
          inArray(handoffs.producerUnitId, unitChunk)
        )
      );
    for (const row of rows) {
      if (!rowsByUnit.has(row.unitId)) rowsByUnit.set(row.unitId, row);
    }
  }
  for (const [key, request] of uniqueRequests) {
    if (!request.valid) {
      result.set(key, null);
      continue;
    }
    const row = rowsByUnit.get(request.unitId);
    if (!row) {
      result.set(key, {
        satisfies: false,
        handoffId: null,
        revisionId: null,
        revisionVersion: null,
        kind: null,
      });
      continue;
    }
    const kind = kfactoryHandoffKindSchema.parse(row.kind);
    result.set(key, {
      satisfies: kind === request.kind,
      handoffId: row.handoffId,
      revisionId: row.revisionId,
      revisionVersion: row.revisionVersion,
      kind,
    });
  }
  return result;
}

async function readTaskHandoffPresences(
  db: KFactoryQuery,
  input: {
    ownerId: string;
    taskId: string;
    kinds: readonly KFactoryHandoffKind[];
    unitIds: readonly string[];
  }
): Promise<Map<string, KFactoryTaskHandoffPresence>> {
  const result = new Map<string, KFactoryTaskHandoffPresence>();
  const kinds = [...new Set(input.kinds)];
  if (kinds.length === 0) return result;
  const unitIdSet = new Set(input.unitIds);
  const rowsByKind = new Map<
    string,
    {
      handoffId: string;
      unitId: string;
      revisionId: string;
      revisionVersion: number;
      kind: string;
    }
  >();
  if (unitIdSet.size > 0) {
    for (const kindChunk of chunkValues(kinds)) {
      const rows = await db
        .select({
          handoffId: handoffs.id,
          unitId: handoffs.producerUnitId,
          revisionId: handoffRevisions.id,
          revisionVersion: handoffRevisions.version,
          kind: handoffRevisions.kind,
        })
        .from(handoffs)
        .innerJoin(
          handoffRevisions,
          and(
            eq(handoffRevisions.id, handoffs.currentRevisionId),
            eq(handoffRevisions.handoffId, handoffs.id),
            eq(handoffRevisions.taskId, handoffs.taskId)
          )
        )
        .where(
          and(
            eq(handoffs.ownerId, input.ownerId),
            eq(handoffs.taskId, input.taskId),
            inArray(handoffRevisions.kind, kindChunk)
          )
        )
        .orderBy(desc(handoffRevisions.createdAt), desc(handoffRevisions.id));
      for (const row of rows) {
        if (!unitIdSet.has(row.unitId)) continue;
        if (!rowsByKind.has(row.kind)) rowsByKind.set(row.kind, row);
      }
    }
  }
  for (const kind of kinds) {
    const row = rowsByKind.get(kind);
    result.set(kind, {
      satisfies: row !== undefined,
      kind,
      handoff: row
        ? {
            handoffId: row.handoffId,
            unitId: row.unitId,
            revisionId: row.revisionId,
            revisionVersion: row.revisionVersion,
            kind,
          }
        : null,
    });
  }
  return result;
}

async function readConsumerDriftBatch(
  db: KFactoryQuery,
  input: {
    ownerId: string;
    taskId: string;
    unitIds: readonly string[];
    policy: KFactoryConsumerChangePolicy;
  }
): Promise<Map<string, KFactoryConsumerDriftItem[]>> {
  const result = new Map<string, KFactoryConsumerDriftItem[]>();
  const uniqueUnitIds = [...new Set(input.unitIds)];
  for (const unitId of uniqueUnitIds) result.set(unitId, []);
  if (uniqueUnitIds.length === 0) return result;

  const latestByUnitDocument = new Map<
    string,
    Map<
      string,
      {
        id: string;
        documentId: string;
        publicationId: string;
        version: number;
        publicationVersion: number;
      }
    >
  >();
  for (const unitChunk of chunkValues(uniqueUnitIds)) {
    const consumptionRows = await db
      .select({
        id: artifactConsumptions.id,
        consumerUnitId: artifactConsumptions.consumerUnitId,
        documentId: artifactConsumptions.documentId,
        publicationId: artifactConsumptions.publicationId,
        version: artifactConsumptions.version,
        publicationVersion: artifactPublications.version,
      })
      .from(artifactConsumptions)
      .innerJoin(
        artifactPublications,
        and(
          eq(artifactPublications.id, artifactConsumptions.publicationId),
          eq(artifactPublications.taskId, artifactConsumptions.taskId),
          eq(artifactPublications.ownerId, artifactConsumptions.ownerId)
        )
      )
      .where(
        and(
          eq(artifactConsumptions.ownerId, input.ownerId),
          eq(artifactConsumptions.taskId, input.taskId),
          inArray(artifactConsumptions.consumerUnitId, unitChunk)
        )
      )
      .orderBy(
        asc(artifactConsumptions.consumerUnitId),
        desc(artifactConsumptions.documentId),
        desc(artifactConsumptions.version)
      );
    for (const row of consumptionRows) {
      let byDocument = latestByUnitDocument.get(row.consumerUnitId);
      if (!byDocument) {
        byDocument = new Map();
        latestByUnitDocument.set(row.consumerUnitId, byDocument);
      }
      if (!byDocument.has(row.documentId)) byDocument.set(row.documentId, row);
    }
  }

  const documentIds = [
    ...new Set([...latestByUnitDocument.values()].flatMap(byDocument => [...byDocument.keys()])),
  ];
  if (documentIds.length === 0) return result;
  const latestByDocumentId = new Map<string, { id: string; documentId: string; version: number }>();
  for (const documentChunk of chunkValues(documentIds)) {
    const latestPublications = await db
      .selectDistinctOn([artifactPublications.documentId], {
        id: artifactPublications.id,
        documentId: artifactPublications.documentId,
        version: artifactPublications.version,
      })
      .from(artifactPublications)
      .where(
        and(
          eq(artifactPublications.ownerId, input.ownerId),
          eq(artifactPublications.taskId, input.taskId),
          inArray(artifactPublications.documentId, documentChunk)
        )
      )
      .orderBy(
        asc(artifactPublications.documentId),
        desc(artifactPublications.version),
        desc(artifactPublications.createdAt),
        desc(artifactPublications.id)
      );
    for (const publication of latestPublications) {
      latestByDocumentId.set(publication.documentId, publication);
    }
  }

  const affectedByUnit = new Map<
    string,
    Array<{
      consumption: {
        id: string;
        documentId: string;
        publicationId: string;
        version: number;
        publicationVersion: number;
      };
      latest: { id: string; documentId: string; version: number };
    }>
  >();
  const affectedPublicationByConsumption = new Map<string, string>();
  for (const unitId of uniqueUnitIds) {
    const byDocument = latestByUnitDocument.get(unitId);
    if (!byDocument) continue;
    const affected: Array<{
      consumption: {
        id: string;
        documentId: string;
        publicationId: string;
        version: number;
        publicationVersion: number;
      };
      latest: { id: string; documentId: string; version: number };
    }> = [];
    for (const consumption of byDocument.values()) {
      const latest = latestByDocumentId.get(consumption.documentId);
      if (!latest || latest.version <= consumption.publicationVersion) continue;
      affected.push({ consumption, latest });
      affectedPublicationByConsumption.set(consumption.id, latest.id);
    }
    affectedByUnit.set(unitId, affected);
  }

  const acknowledgedKeys = new Set<string>();
  const affectedConsumptionIds = [...affectedPublicationByConsumption.keys()];
  for (const consumptionChunk of chunkValues(affectedConsumptionIds)) {
    const acknowledgments = await db
      .select({
        consumptionId: artifactAcknowledgments.consumptionId,
        publicationId: artifactAcknowledgments.publicationId,
      })
      .from(artifactAcknowledgments)
      .where(
        and(
          eq(artifactAcknowledgments.ownerId, input.ownerId),
          eq(artifactAcknowledgments.taskId, input.taskId),
          inArray(artifactAcknowledgments.consumptionId, consumptionChunk)
        )
      );
    for (const acknowledgment of acknowledgments) {
      if (
        affectedPublicationByConsumption.get(acknowledgment.consumptionId) ===
        acknowledgment.publicationId
      ) {
        acknowledgedKeys.add(`${acknowledgment.consumptionId}:${acknowledgment.publicationId}`);
      }
    }
  }

  for (const unitId of uniqueUnitIds) {
    const affected = affectedByUnit.get(unitId) ?? [];
    const items = affected.map(({ consumption, latest }) => {
      const acknowledged = acknowledgedKeys.has(`${consumption.id}:${latest.id}`);
      let blocking = false;
      let reason: string | null = null;
      if (input.policy === 'acknowledge' && !acknowledged) {
        blocking = true;
        reason = 'consumer_acknowledgment_required';
      } else if (input.policy === 'revalidate') {
        blocking = true;
        reason = 'consumer_revalidation_required';
      } else if (input.policy === 'block') {
        blocking = true;
        reason = 'consumer_reconciliation_required';
      }
      return {
        documentId: consumption.documentId,
        consumptionId: consumption.id,
        pinnedPublicationId: consumption.publicationId,
        pinnedPublicationVersion: consumption.publicationVersion,
        latestPublicationId: latest.id,
        latestPublicationVersion: latest.version,
        policy: input.policy,
        requiredAction: input.policy,
        acknowledged,
        blocking,
        reason,
      };
    });
    result.set(unitId, items);
  }
  return result;
}

function resolveTargetMachineState(
  target: KFactoryConditionTarget,
  snapshot: KFactoryTaskSnapshot,
  workflow: KFactoryWorkflowDefinition
): { state: string; machine: KFactoryWorkflowMachine } | null {
  if (target.kind === 'task') {
    const state = workflow.taskMachine.states.includes(snapshot.taskState)
      ? snapshot.taskState
      : workflow.taskMachine.initial;
    return { state, machine: workflow.taskMachine };
  }
  const unit = snapshot.units.find(item => item.id === target.unitId);
  if (!unit) return null;
  return { state: unit.state, machine: workflow.unitMachine };
}

export async function prefetchTransitionConditionData(
  db: KFactoryQuery,
  input: {
    ownerId: string;
    taskId: string;
    snapshot: KFactoryTaskSnapshot;
    workflow: KFactoryWorkflowDefinition;
    targets: readonly KFactoryConditionTarget[];
    latestAssertions?: readonly KFactoryManualAssertionRow[];
  }
): Promise<KFactoryTransitionConditionData> {
  const latestAssertions = [
    ...(input.latestAssertions ??
      (await readLatestManualAssertions(db, {
        ownerId: input.ownerId,
        taskId: input.taskId,
      }))),
  ];
  const latestAssertionsByKey = new Map<string, KFactoryManualAssertionRow>();
  for (const row of latestAssertions) {
    latestAssertionsByKey.set(manualAssertionRowKey(row), row);
  }

  const snapshotUnitIds = new Set(input.snapshot.units.map(unit => unit.id));
  const targetUnitIds = new Set<string>();
  const documentRoleRequests = new Map<string, { target: KFactoryConditionTarget; role: string }>();
  const unitHandoffRequests = new Map<string, { unitId: string; kind: KFactoryHandoffKind }>();
  const taskHandoffKinds = new Set<KFactoryHandoffKind>();
  const artifactRoles = new Set<string>();
  const simulationPublicationIds = new Set<string>();

  for (const target of input.targets) {
    if (target.kind === 'unit') {
      if (!snapshotUnitIds.has(target.unitId)) continue;
      targetUnitIds.add(target.unitId);
    }
    const resolved = resolveTargetMachineState(target, input.snapshot, input.workflow);
    if (!resolved) continue;
    const conditionsById = new Map(
      resolved.machine.conditions.map(condition => [condition.id, condition])
    );
    const seenConditionIds = new Set<string>();
    for (const transition of resolved.machine.transitions) {
      if (transition.from !== resolved.state) continue;
      for (const conditionId of transition.conditions) {
        if (seenConditionIds.has(conditionId)) continue;
        seenConditionIds.add(conditionId);
        const condition = conditionsById.get(conditionId);
        if (!condition) continue;
        if (condition.implementation === 'manual:assertion') {
          const assertion = latestAssertionsByKey.get(
            manualAssertionTargetKey(target, conditionId)
          );
          if (assertion && assertion.asserted && assertion.contractPublicationId !== null) {
            simulationPublicationIds.add(assertion.contractPublicationId);
          }
        } else if (condition.implementation === 'builtin:document_role') {
          const key = documentRolePresenceKey(target, condition.bindings.role);
          if (!documentRoleRequests.has(key)) {
            documentRoleRequests.set(key, { target, role: condition.bindings.role });
          }
        } else if (condition.implementation === 'builtin:handoff_present') {
          if (target.kind === 'unit') {
            const key = unitHandoffPresenceKey(target.unitId, condition.bindings.kind);
            if (!unitHandoffRequests.has(key)) {
              unitHandoffRequests.set(key, {
                unitId: target.unitId,
                kind: condition.bindings.kind,
              });
            }
          } else {
            taskHandoffKinds.add(condition.bindings.kind);
          }
        } else if (condition.implementation === 'builtin:artifact_accepted') {
          artifactRoles.add(condition.bindings.role);
        }
      }
    }
  }

  const consumerDriftByUnitId = await readConsumerDriftBatch(db, {
    ownerId: input.ownerId,
    taskId: input.taskId,
    unitIds: [...targetUnitIds],
    policy: input.workflow.consumerChangePolicy,
  });
  const documentRolePresence = await readDocumentRolePresences(db, {
    ownerId: input.ownerId,
    taskId: input.taskId,
    requests: [...documentRoleRequests.values()],
  });
  const unitHandoffPresence = await readUnitHandoffPresences(db, {
    ownerId: input.ownerId,
    taskId: input.taskId,
    requests: [...unitHandoffRequests.values()],
    snapshotUnitIds,
  });
  const taskHandoffPresence = await readTaskHandoffPresences(db, {
    ownerId: input.ownerId,
    taskId: input.taskId,
    kinds: [...taskHandoffKinds],
    unitIds: input.snapshot.units.map(unit => unit.id),
  });
  const simulationIds = [...simulationPublicationIds];
  const simulationPublications =
    simulationIds.length === 0
      ? new Map<string, KFactorySimulationPublicationRow>()
      : await readSimulationPublicationRows(db, {
          ownerId: input.ownerId,
          taskId: input.taskId,
          publicationIds: simulationIds,
        });
  const acceptanceRoles = new Set(artifactRoles);
  for (const row of simulationPublications.values()) {
    if (row.role !== null) acceptanceRoles.add(row.role);
  }
  const context: KFactoryTaskContext = {
    taskId: input.taskId,
    currentRevisionId: input.snapshot.revisionId,
    unitIds: snapshotUnitIds,
    workflow: input.workflow,
  };
  const artifactAcceptance =
    acceptanceRoles.size === 0
      ? new Map<string, KFactoryArtifactAcceptanceCondition | null>()
      : await readKFactoryArtifactAcceptances(db, {
          ownerId: input.ownerId,
          taskId: input.taskId,
          roles: [...acceptanceRoles],
          context,
        });
  const simulationCurrencyByPublicationId = buildSimulationCurrencies(
    simulationIds,
    simulationPublications,
    artifactAcceptance
  );

  return {
    latestAssertions,
    latestAssertionsByKey,
    simulationCurrencyByPublicationId,
    documentRolePresence,
    unitHandoffPresence,
    taskHandoffPresence,
    artifactAcceptance,
    consumerDriftByUnitId,
  };
}

function workItemStateEvaluation(input: {
  conditionId: string;
  bindings: { state: string };
  snapshot: KFactoryTaskSnapshot;
  target: KFactoryConditionTarget;
}): KFactoryTransitionConditionEvaluation {
  const boundState = input.bindings.state;
  const target = input.target;
  if (target.kind === 'task') {
    if (input.snapshot.units.length === 0) {
      return {
        conditionId: input.conditionId,
        implementation: 'builtin:work_item_state',
        bindings: input.bindings,
        satisfied: false,
        status: 'unavailable',
        reason: 'work_item_state_no_units',
        evidence: { state: boundState, unitStates: [] },
      };
    }
    const unitStates = input.snapshot.units.map(unit => ({
      unitId: unit.id,
      state: unit.state,
    }));
    const satisfied = unitStates.every(unit => unit.state === boundState);
    return {
      conditionId: input.conditionId,
      implementation: 'builtin:work_item_state',
      bindings: input.bindings,
      satisfied,
      status: satisfied ? 'satisfied' : 'unsatisfied',
      reason: satisfied ? null : 'work_item_state_unsatisfied',
      evidence: { state: boundState, unitStates },
    };
  }

  const targetUnit = input.snapshot.units.find(unit => unit.id === target.unitId);
  if (!targetUnit) {
    return {
      conditionId: input.conditionId,
      implementation: 'builtin:work_item_state',
      bindings: input.bindings,
      satisfied: false,
      status: 'unavailable',
      reason: 'work_item_state_unit_unavailable',
      evidence: { state: boundState, prerequisites: [] },
    };
  }
  const prerequisiteIds = [
    ...new Set(targetUnit.conditions.map(condition => condition.prerequisiteUnitId)),
  ];
  if (prerequisiteIds.length === 0) {
    return {
      conditionId: input.conditionId,
      implementation: 'builtin:work_item_state',
      bindings: input.bindings,
      satisfied: true,
      status: 'satisfied',
      reason: null,
      evidence: { state: boundState, prerequisites: [] },
    };
  }
  const unitById = new Map(input.snapshot.units.map(unit => [unit.id, unit]));
  const prerequisites = prerequisiteIds.map(unitId => {
    const unit = unitById.get(unitId);
    return {
      unitId,
      state: unit?.state ?? null,
      unavailable: unit === undefined,
    };
  });
  if (prerequisites.some(prerequisite => prerequisite.unavailable)) {
    return {
      conditionId: input.conditionId,
      implementation: 'builtin:work_item_state',
      bindings: input.bindings,
      satisfied: false,
      status: 'unavailable',
      reason: 'work_item_state_prerequisite_unavailable',
      evidence: { state: boundState, prerequisites },
    };
  }
  const satisfied = prerequisites.every(prerequisite => prerequisite.state === boundState);
  return {
    conditionId: input.conditionId,
    implementation: 'builtin:work_item_state',
    bindings: input.bindings,
    satisfied,
    status: satisfied ? 'satisfied' : 'unsatisfied',
    reason: satisfied ? null : 'work_item_state_unsatisfied',
    evidence: { state: boundState, prerequisites },
  };
}

export async function evaluateTransitionCondition(
  db: KFactoryQuery,
  input: {
    ownerId: string;
    taskId: string;
    snapshot: KFactoryTaskSnapshot;
    target: KFactoryConditionTarget;
    condition: KFactoryWorkflowCondition;
    preloaded?: KFactoryTransitionConditionData;
  }
): Promise<KFactoryTransitionConditionEvaluation> {
  const { condition } = input;
  const base = {
    conditionId: condition.id,
    implementation: condition.implementation,
    bindings: condition.bindings as Record<string, unknown>,
  };

  if (condition.implementation === 'manual:assertion') {
    const latest = input.preloaded
      ? (input.preloaded.latestAssertionsByKey.get(
          manualAssertionTargetKey(input.target, condition.id)
        ) ?? null)
      : await readLatestManualAssertion(db, {
          ownerId: input.ownerId,
          taskId: input.taskId,
          target: input.target,
          conditionId: condition.id,
        });
    if (!latest) {
      return {
        ...base,
        satisfied: false,
        status: 'unsatisfied',
        reason: 'manual_assertion_unsatisfied',
        evidence: { assertion: null },
      };
    }
    if (!latest.asserted) {
      return {
        ...base,
        satisfied: false,
        status: 'unsatisfied',
        reason: 'manual_assertion_withdrawn',
        evidence: { assertion: assertionSummary(latest) },
      };
    }
    if (latest.contractPublicationId === null) {
      return {
        ...base,
        satisfied: true,
        status: 'satisfied',
        reason: null,
        evidence: { assertion: assertionSummary(latest) },
      };
    }
    const currency = input.preloaded
      ? requirePreloaded(
          input.preloaded.simulationCurrencyByPublicationId,
          latest.contractPublicationId,
          'simulation currency'
        )
      : await readSimulationCurrency(db, {
          ownerId: input.ownerId,
          taskId: input.taskId,
          publicationId: latest.contractPublicationId,
        });
    const simulation = {
      contractPublicationId: latest.contractPublicationId,
      contractDocumentId: latest.contractDocumentId,
      contractDocumentRevisionId: latest.contractDocumentRevisionId,
      environment: latest.environment,
      build: latest.build,
    };
    if (!currency.found || currency.role === null) {
      return {
        ...base,
        satisfied: false,
        status: 'unavailable',
        reason: 'simulation_contract_unavailable',
        evidence: {
          assertion: assertionSummary(latest),
          simulation,
          currency,
        },
      };
    }
    if (!currency.current) {
      return {
        ...base,
        satisfied: false,
        status: 'unsatisfied',
        reason: 'simulation_contract_superseded',
        evidence: {
          assertion: assertionSummary(latest),
          simulation,
          currency,
        },
      };
    }
    return {
      ...base,
      satisfied: true,
      status: 'satisfied',
      reason: null,
      evidence: {
        assertion: assertionSummary(latest),
        simulation,
        currency,
      },
    };
  }

  if (condition.implementation === 'builtin:work_item_state') {
    return workItemStateEvaluation({
      conditionId: condition.id,
      bindings: condition.bindings,
      snapshot: input.snapshot,
      target: input.target,
    });
  }

  if (condition.implementation === 'builtin:document_role') {
    const presence = input.preloaded
      ? requirePreloaded(
          input.preloaded.documentRolePresence,
          documentRolePresenceKey(input.target, condition.bindings.role),
          'document role'
        )
      : await readDocumentRolePresence(db, {
          ownerId: input.ownerId,
          taskId: input.taskId,
          role: condition.bindings.role,
          ...(input.target.kind === 'unit' ? { unitId: input.target.unitId } : {}),
        });
    return {
      ...base,
      satisfied: presence.satisfies,
      status: presence.satisfies ? 'satisfied' : 'unsatisfied',
      reason: presence.satisfies ? null : 'document_role_missing',
      evidence: presence,
    };
  }

  if (condition.implementation === 'builtin:handoff_present') {
    if (input.target.kind === 'unit') {
      const presence = input.preloaded
        ? requirePreloaded(
            input.preloaded.unitHandoffPresence,
            unitHandoffPresenceKey(input.target.unitId, condition.bindings.kind),
            'unit handoff'
          )
        : await readKFactoryHandoffPresence(db, {
            ownerId: input.ownerId,
            taskId: input.taskId,
            unitId: input.target.unitId,
            kind: condition.bindings.kind,
          });
      if (!presence) {
        return {
          ...base,
          satisfied: false,
          status: 'unavailable',
          reason: 'handoff_presence_unavailable',
          evidence: {},
        };
      }
      return {
        ...base,
        satisfied: presence.satisfies,
        status: presence.satisfies ? 'satisfied' : 'unsatisfied',
        reason: presence.satisfies ? null : 'handoff_absent',
        evidence: { ...presence },
      };
    }
    const presence = input.preloaded
      ? requirePreloaded(
          input.preloaded.taskHandoffPresence,
          condition.bindings.kind,
          'task handoff'
        )
      : await readTaskHandoffPresence(db, {
          ownerId: input.ownerId,
          taskId: input.taskId,
          kind: condition.bindings.kind,
          unitIds: input.snapshot.units.map(unit => unit.id),
        });
    return {
      ...base,
      satisfied: presence.satisfies,
      status: presence.satisfies ? 'satisfied' : 'unsatisfied',
      reason: presence.satisfies ? null : 'handoff_absent',
      evidence: presence,
    };
  }

  if (condition.implementation === 'builtin:artifact_accepted') {
    const acceptance: KFactoryArtifactAcceptanceCondition | null = input.preloaded
      ? requirePreloaded(
          input.preloaded.artifactAcceptance,
          condition.bindings.role,
          'artifact acceptance'
        )
      : await readKFactoryArtifactAcceptance(db, {
          ownerId: input.ownerId,
          taskId: input.taskId,
          role: condition.bindings.role,
        });
    if (!acceptance) {
      return {
        ...base,
        satisfied: false,
        status: 'unavailable',
        reason: 'artifact_acceptance_unavailable',
        evidence: {},
      };
    }
    return {
      ...base,
      satisfied: acceptance.satisfies,
      status: acceptance.satisfies ? 'satisfied' : 'unsatisfied',
      reason: acceptance.satisfies ? null : 'artifact_not_accepted',
      evidence: { ...acceptance },
    };
  }

  return {
    ...base,
    satisfied: false,
    status: 'unavailable',
    reason: 'condition_implementation_unavailable',
    evidence: {},
  };
}

export async function readConsumerDrift(
  db: KFactoryQuery,
  input: {
    ownerId: string;
    taskId: string;
    unitId: string;
    policy: KFactoryConsumerChangePolicy;
  }
): Promise<KFactoryConsumerDriftItem[]> {
  const driftByUnitId = await readConsumerDriftBatch(db, {
    ownerId: input.ownerId,
    taskId: input.taskId,
    unitIds: [input.unitId],
    policy: input.policy,
  });
  return driftByUnitId.get(input.unitId) ?? [];
}
