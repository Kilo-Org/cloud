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
import { manualAssertions } from './transition-schema';
import {
  readKFactoryArtifactAcceptance,
  readKFactoryHandoffPresence,
  type KFactoryArtifactAcceptanceCondition,
} from './conditions';
import type {
  KFactoryHandoffKind,
  KFactoryWorkflowCondition,
  KFactoryWorkflowDefinition,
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
  input: { ownerId: string; taskId: string; publicationId: string }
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
  }
): Promise<KFactoryTransitionConditionEvaluation> {
  const { condition } = input;
  const base = {
    conditionId: condition.id,
    implementation: condition.implementation,
    bindings: condition.bindings as Record<string, unknown>,
  };

  if (condition.implementation === 'manual:assertion') {
    const latest = await readLatestManualAssertion(db, {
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
    const currency = await readSimulationCurrency(db, {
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
    const presence = await readDocumentRolePresence(db, {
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
      const presence = await readKFactoryHandoffPresence(db, {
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
    const presence = await readTaskHandoffPresence(db, {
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
    const acceptance: KFactoryArtifactAcceptanceCondition | null =
      await readKFactoryArtifactAcceptance(db, {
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
  const consumptionRows = await db
    .select({
      id: artifactConsumptions.id,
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
        eq(artifactConsumptions.consumerUnitId, input.unitId)
      )
    )
    .orderBy(desc(artifactConsumptions.documentId), desc(artifactConsumptions.version));

  const latestByDocument = new Map<string, (typeof consumptionRows)[number]>();
  for (const row of consumptionRows) {
    if (!latestByDocument.has(row.documentId)) latestByDocument.set(row.documentId, row);
  }
  if (latestByDocument.size === 0) return [];

  const documentIds = [...latestByDocument.keys()];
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
        inArray(artifactPublications.documentId, documentIds)
      )
    )
    .orderBy(
      asc(artifactPublications.documentId),
      desc(artifactPublications.version),
      desc(artifactPublications.createdAt),
      desc(artifactPublications.id)
    );
  const latestByDocumentId = new Map(
    latestPublications.map(publication => [publication.documentId, publication])
  );
  const affected: Array<{
    consumption: (typeof consumptionRows)[number];
    latest: { id: string; version: number };
  }> = [];
  for (const consumption of latestByDocument.values()) {
    const latest = latestByDocumentId.get(consumption.documentId);
    if (!latest || latest.version <= consumption.publicationVersion) continue;
    affected.push({
      consumption,
      latest: { id: latest.id, version: latest.version },
    });
  }
  if (affected.length === 0) return [];

  const acknowledgedKeys = new Set<string>();
  if (input.policy !== 'notify') {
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
          inArray(
            artifactAcknowledgments.consumptionId,
            affected.map(item => item.consumption.id)
          ),
          inArray(
            artifactAcknowledgments.publicationId,
            affected.map(item => item.latest.id)
          )
        )
      );
    for (const acknowledgment of acknowledgments) {
      acknowledgedKeys.add(`${acknowledgment.consumptionId}:${acknowledgment.publicationId}`);
    }
  }

  return affected.map(({ consumption, latest }) => {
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
}
