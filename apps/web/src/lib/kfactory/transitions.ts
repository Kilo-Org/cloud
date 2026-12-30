import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { KFactoryDatabase } from './database';
import {
  checkKFactoryIdempotentWrite,
  runKFactoryIdempotentWrite,
  type KFactoryIdempotentWriteResult,
} from './idempotency';
import { resolveKFactoryActorUserId } from './actor';
import { appendKFactoryJournalEntry } from './journal';
import {
  appendKFactoryTaskTransitionRevision,
  KFactoryTaskTransitionStaleError,
  KFACTORY_WORK_ITEM_STATE_CONDITION,
  loadTaskCurrentState,
  lockKFactoryTaskCurrentState,
  resolveConfigurationPinWorkflow,
  resolveKFactoryTaskMachineState,
  type KFactoryTaskSnapshot,
  type KFactoryTaskWaitingReason,
} from './tasks';
import {
  loadKFactoryTaskContext,
  loadKFactoryTaskRevisionWorkflow,
  lockKFactoryTaskRow,
} from './task-context';
import {
  assertionSummary,
  evaluateTransitionCondition,
  prefetchTransitionConditionData,
  readLatestManualAssertionVersion,
  readSimulationCurrencies,
  type KFactoryConditionTarget,
  type KFactoryTransitionConditionEvaluation,
  type KFactoryTransitionConditionData,
} from './transition-conditions';
import { taskRevisionUnits } from './schema';
import { manualAssertions } from './transition-schema';
import {
  kfactoryWorkflowNameSchema,
  type KFactoryWorkflowDefinition,
  type KFactoryWorkflowMachine,
} from './workflows';

type KFactoryQuery = Pick<KFactoryDatabase, 'select' | 'selectDistinctOn'>;

export const MAX_KFACTORY_TRANSITION_REQUEST_BYTES = 64 * 1024;

const stableUnitIdSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
    'Unit IDs must start with a letter or digit and contain only letters, digits, dots, underscores and dashes'
  );

const simulationLabelSchema = z
  .string()
  .min(1)
  .max(200)
  .refine(
    value =>
      value.trim().length > 0 &&
      [...value].every(character => {
        const code = character.codePointAt(0);
        return code !== undefined && code >= 0x20 && code !== 0x7f;
      }),
    'Simulation labels must be non-empty printable text'
  );

const transitionTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('task') }).strict(),
  z.object({ kind: z.literal('unit'), unitId: stableUnitIdSchema }).strict(),
]);

const assertionSimulationInputSchema = z
  .object({
    contractPublicationId: z.uuid(),
    environment: simulationLabelSchema,
    build: simulationLabelSchema,
  })
  .strict();

export const kfactoryAssertionInputSchema = z
  .object({
    target: transitionTargetSchema,
    conditionId: kfactoryWorkflowNameSchema,
    asserted: z.boolean(),
    expectedVersion: z.number().int().min(1),
    expectedAssertionVersion: z.number().int().min(0),
    simulation: assertionSimulationInputSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.asserted && value.simulation !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['simulation'],
        message: 'Withdrawals cannot carry a simulation binding',
      });
    }
  });
export type KFactoryAssertionInput = z.infer<typeof kfactoryAssertionInputSchema>;

export const kfactoryTransitionInputSchema = z
  .object({
    target: transitionTargetSchema,
    transitionId: kfactoryWorkflowNameSchema.optional(),
    expectedVersion: z.number().int().min(1),
    expectedUnitVersion: z.number().int().min(1).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.target.kind === 'unit' && value.expectedUnitVersion === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['expectedUnitVersion'],
        message: 'Unit transitions require expectedUnitVersion',
      });
    }
    if (value.target.kind === 'task' && value.expectedUnitVersion !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['expectedUnitVersion'],
        message: 'Task transitions do not accept expectedUnitVersion',
      });
    }
  });
export type KFactoryTransitionInput = z.infer<typeof kfactoryTransitionInputSchema>;

const consumerChangePolicySchema = z.enum(['notify', 'acknowledge', 'revalidate', 'block']);

const conditionImplementationSchema = z.enum([
  'manual:assertion',
  'builtin:document_role',
  'builtin:handoff_present',
  'builtin:artifact_accepted',
  'builtin:work_item_state',
  'unavailable',
]);

const evidenceSchema = z.record(z.string(), z.unknown());

const conditionEvaluationSchema = z
  .object({
    conditionId: kfactoryWorkflowNameSchema,
    implementation: conditionImplementationSchema,
    bindings: evidenceSchema,
    satisfied: z.boolean(),
    status: z.enum(['satisfied', 'unsatisfied', 'unavailable']),
    reason: z.string().nullable(),
    evidence: evidenceSchema,
  })
  .strict();

const simulationReferenceSchema = z
  .object({
    contractPublicationId: z.uuid(),
    contractDocumentId: z.uuid(),
    contractDocumentRevisionId: z.uuid(),
    environment: z.string(),
    build: z.string(),
  })
  .strict();

const assertionReferenceSchema = z
  .object({
    id: z.uuid(),
    conditionId: kfactoryWorkflowNameSchema,
    asserted: z.boolean(),
    version: z.number().int().min(1),
    namespace: z.literal('planning'),
    simulation: simulationReferenceSchema.nullable(),
    createdBy: z.string(),
    createdAt: z.iso.datetime(),
  })
  .strict();

const assertionResponseSchema = assertionReferenceSchema
  .extend({
    taskId: z.uuid(),
    taskVersion: z.number().int().min(1),
    target: transitionTargetSchema,
    implementation: z.literal('manual:assertion'),
  })
  .strict();

export type KFactoryManualAssertion = z.infer<typeof assertionResponseSchema>;

const dependencyWaitingReasonSchema = z
  .object({
    kind: z.literal('dependency'),
    condition: z.literal(KFACTORY_WORK_ITEM_STATE_CONDITION),
    workItemId: z.string(),
    expectedState: z.string(),
    currentState: z.string().nullable(),
    reason: z.literal('work_item_state_unsatisfied'),
  })
  .strict();

const conditionWaitingReasonSchema = z
  .object({
    kind: z.literal('condition'),
    conditionId: kfactoryWorkflowNameSchema,
    status: z.enum(['unsatisfied', 'unavailable']),
    reason: z.string(),
  })
  .strict();

const driftItemSchema = z
  .object({
    documentId: z.uuid(),
    consumptionId: z.uuid(),
    pinnedPublicationId: z.uuid(),
    pinnedPublicationVersion: z.number().int().min(1),
    latestPublicationId: z.uuid(),
    latestPublicationVersion: z.number().int().min(1),
    policy: consumerChangePolicySchema,
    requiredAction: consumerChangePolicySchema,
    acknowledged: z.boolean(),
    blocking: z.boolean(),
    reason: z.string().nullable(),
  })
  .strict();

const driftWaitingReasonSchema = z
  .object({
    kind: z.literal('drift'),
    documentId: z.uuid(),
    consumptionId: z.uuid(),
    pinnedPublicationId: z.uuid(),
    pinnedPublicationVersion: z.number().int().min(1),
    latestPublicationId: z.uuid(),
    latestPublicationVersion: z.number().int().min(1),
    policy: consumerChangePolicySchema,
    requiredAction: consumerChangePolicySchema,
    acknowledged: z.boolean(),
    reason: z.string(),
  })
  .strict();

const waitingReasonSchema = z.discriminatedUnion('kind', [
  conditionWaitingReasonSchema,
  dependencyWaitingReasonSchema,
  driftWaitingReasonSchema,
]);

const pendingEdgeSchema = z
  .object({
    id: kfactoryWorkflowNameSchema,
    from: kfactoryWorkflowNameSchema,
    to: kfactoryWorkflowNameSchema,
    priority: z.number().int().min(1),
    kind: z.enum(['command', 'conditional']),
    ready: z.boolean(),
    conditions: z.array(conditionEvaluationSchema),
    dependencyWaitingReasons: z.array(dependencyWaitingReasonSchema),
    driftBlocking: z.boolean(),
    waitingReasons: z.array(waitingReasonSchema),
  })
  .strict();

type KFactoryPendingEdge = z.infer<typeof pendingEdgeSchema>;

const targetReadSchema = z
  .object({
    target: transitionTargetSchema,
    state: z.string(),
    machineVersion: z.number().int().min(1),
    version: z.number().int().min(1),
    terminal: z.boolean(),
    graphReady: z.boolean(),
    dependencyWaitingReasons: z.array(dependencyWaitingReasonSchema),
    pendingEdges: z.array(pendingEdgeSchema),
    readyTransitions: z.array(kfactoryWorkflowNameSchema),
    commandEdges: z.array(kfactoryWorkflowNameSchema),
    waitingReasons: z.array(waitingReasonSchema),
    evidence: z.array(conditionEvaluationSchema),
    assertions: z.array(assertionReferenceSchema),
    drift: z.array(driftItemSchema),
  })
  .strict();

type KFactoryTargetRead = z.infer<typeof targetReadSchema>;

const taskTransitionsReadSchema = z
  .object({
    taskId: z.uuid(),
    version: z.number().int().min(1),
    currentRevisionId: z.uuid(),
    configurationId: z.uuid(),
    configurationRevisionId: z.uuid(),
    consumerChangePolicy: consumerChangePolicySchema,
    readyUnits: z.array(stableUnitIdSchema),
    task: targetReadSchema,
    units: z.array(targetReadSchema),
  })
  .strict();

export type KFactoryTaskTransitionsRead = z.infer<typeof taskTransitionsReadSchema>;

const firedTransitionResponseSchema = z
  .object({
    fired: z.literal(true),
    taskId: z.uuid(),
    taskVersion: z.number().int().min(1),
    currentRevisionId: z.uuid(),
    target: transitionTargetSchema,
    transition: z
      .object({
        id: kfactoryWorkflowNameSchema,
        from: kfactoryWorkflowNameSchema,
        to: kfactoryWorkflowNameSchema,
        priority: z.number().int().min(1),
      })
      .strict(),
    state: z.string(),
    taskState: z.string(),
    unitVersion: z.number().int().min(1).nullable(),
    firedAt: z.iso.datetime(),
    evidence: z.array(conditionEvaluationSchema),
    dependencyWaitingReasons: z.array(dependencyWaitingReasonSchema),
    drift: z.array(driftItemSchema),
  })
  .strict();

const noFireTransitionResponseSchema = z
  .object({
    fired: z.literal(false),
    taskId: z.uuid(),
    taskVersion: z.number().int().min(1),
    currentRevisionId: z.uuid(),
    target: transitionTargetSchema,
    state: z.string(),
    taskState: z.string(),
    unitVersion: z.number().int().min(1).nullable(),
    reason: z.enum(['terminal', 'requires_command', 'waiting', 'blocked']),
    pendingEdges: z.array(pendingEdgeSchema),
    waitingReasons: z.array(waitingReasonSchema),
    evidence: z.array(conditionEvaluationSchema),
  })
  .strict();

const transitionResponseSchema = z.discriminatedUnion('fired', [
  firedTransitionResponseSchema,
  noFireTransitionResponseSchema,
]);

export type KFactoryTransitionResponse = z.infer<typeof transitionResponseSchema>;

export type KFactoryAssertionResult =
  | KFactoryIdempotentWriteResult<KFactoryManualAssertion>
  | { status: 'invalid_request' }
  | { status: 'not_found' }
  | { status: 'stale_version' }
  | { status: 'stale_assertion_version' };

export type KFactoryTransitionResult =
  | KFactoryIdempotentWriteResult<KFactoryTransitionResponse>
  | { status: 'invalid_request' }
  | { status: 'not_found' }
  | { status: 'stale_version' }
  | { status: 'stale_unit_version' }
  | { status: 'transition_not_available' };

class TransitionCommandError extends Error {
  constructor(
    readonly code:
      | 'invalid_request'
      | 'not_found'
      | 'stale_version'
      | 'stale_assertion_version'
      | 'stale_unit_version'
      | 'transition_not_available'
  ) {
    super(code);
  }
}

function normalizeAssertionRequest(taskId: string, input: KFactoryAssertionInput) {
  return {
    taskId,
    target: input.target,
    conditionId: input.conditionId,
    asserted: input.asserted,
    expectedVersion: input.expectedVersion,
    expectedAssertionVersion: input.expectedAssertionVersion,
    ...(input.simulation !== undefined ? { simulation: input.simulation } : {}),
  };
}

function normalizeTransitionRequest(taskId: string, input: KFactoryTransitionInput) {
  return {
    taskId,
    target: input.target,
    ...(input.transitionId !== undefined ? { transitionId: input.transitionId } : {}),
    expectedVersion: input.expectedVersion,
    ...(input.expectedUnitVersion !== undefined
      ? { expectedUnitVersion: input.expectedUnitVersion }
      : {}),
  };
}

function dependencyWaitingReasons(
  unit: KFactoryTaskSnapshot['units'][number],
  unitById: ReadonlyMap<string, KFactoryTaskSnapshot['units'][number]>
) {
  const reasons: Array<KFactoryTaskWaitingReason & { kind: 'dependency' }> = [];
  for (const condition of unit.conditions) {
    const prerequisite = unitById.get(condition.prerequisiteUnitId);
    const currentState = prerequisite?.state ?? null;
    if (currentState !== condition.prerequisiteState) {
      reasons.push({
        kind: 'dependency',
        condition: condition.condition,
        workItemId: condition.prerequisiteUnitId,
        expectedState: condition.prerequisiteState,
        currentState,
        reason: 'work_item_state_unsatisfied',
      });
    }
  }
  return reasons;
}

function conditionWaitingReason(evaluation: KFactoryTransitionConditionEvaluation) {
  return {
    kind: 'condition' as const,
    conditionId: evaluation.conditionId,
    status:
      evaluation.status === 'unavailable' ? ('unavailable' as const) : ('unsatisfied' as const),
    reason: evaluation.reason ?? 'condition_unsatisfied',
  };
}

function driftWaitingReason(item: KFactoryTargetRead['drift'][number]) {
  return {
    kind: 'drift' as const,
    documentId: item.documentId,
    consumptionId: item.consumptionId,
    pinnedPublicationId: item.pinnedPublicationId,
    pinnedPublicationVersion: item.pinnedPublicationVersion,
    latestPublicationId: item.latestPublicationId,
    latestPublicationVersion: item.latestPublicationVersion,
    policy: item.policy,
    requiredAction: item.requiredAction,
    acknowledged: item.acknowledged,
    reason: item.reason ?? 'consumer_drift_blocked',
  };
}

function deduplicateWaitingReasons(
  reasons: KFactoryPendingEdge['waitingReasons']
): KFactoryPendingEdge['waitingReasons'] {
  const seen = new Set<string>();
  const unique: KFactoryPendingEdge['waitingReasons'] = [];
  for (const reason of reasons) {
    const key = JSON.stringify(reason);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(reason);
  }
  return unique;
}

async function evaluateTargetRead(
  db: KFactoryQuery,
  input: {
    ownerId: string;
    taskId: string;
    workflow: KFactoryWorkflowDefinition;
    snapshot: KFactoryTaskSnapshot;
    target: KFactoryConditionTarget;
    taskVersion: number;
    data: KFactoryTransitionConditionData;
  }
): Promise<KFactoryTargetRead> {
  const target = input.target;
  const targetUnitId = target.kind === 'unit' ? target.unitId : null;
  const unit =
    targetUnitId === null
      ? null
      : (input.snapshot.units.find(item => item.id === targetUnitId) ?? null);
  if (targetUnitId !== null && unit === null) {
    throw new TransitionCommandError('not_found');
  }
  const machine: KFactoryWorkflowMachine =
    unit === null ? input.workflow.taskMachine : input.workflow.unitMachine;
  const currentState =
    unit === null
      ? resolveKFactoryTaskMachineState(input.snapshot.taskState, input.workflow)
      : unit.state;
  if (!machine.states.includes(currentState)) {
    throw new Error('KFactory instance state is unavailable in its pinned machine');
  }
  const machineVersion = unit === null ? machine.version : unit.machineVersion;
  const instanceVersion = unit === null ? input.taskVersion : unit.version;
  const terminal = machine.terminal.includes(currentState);
  const unitById = new Map(input.snapshot.units.map(item => [item.id, item]));
  const dependencies = unit === null ? [] : dependencyWaitingReasons(unit, unitById);
  const graphReady = dependencies.length === 0;
  const drift =
    targetUnitId === null ? [] : (input.data.consumerDriftByUnitId.get(targetUnitId) ?? []);
  const driftBlockingReasons = drift.filter(item => item.blocking).map(driftWaitingReason);
  const conditionsById = new Map(machine.conditions.map(condition => [condition.id, condition]));
  const outgoing = machine.transitions
    .filter(transition => transition.from === currentState)
    .sort((left, right) => left.priority - right.priority || left.id.localeCompare(right.id));

  const pendingEdges: KFactoryPendingEdge[] = [];
  const evidenceById = new Map<string, KFactoryTransitionConditionEvaluation>();
  const evaluationByConditionId = new Map<string, Promise<KFactoryTransitionConditionEvaluation>>();
  for (const transition of outgoing) {
    const evaluations: KFactoryTransitionConditionEvaluation[] = [];
    for (const conditionId of transition.conditions) {
      let evaluationPromise = evaluationByConditionId.get(conditionId);
      if (!evaluationPromise) {
        const condition = conditionsById.get(conditionId);
        evaluationPromise = condition
          ? evaluateTransitionCondition(db, {
              ownerId: input.ownerId,
              taskId: input.taskId,
              snapshot: input.snapshot,
              target,
              condition,
              preloaded: input.data,
            })
          : Promise.resolve({
              conditionId,
              implementation: 'unavailable' as const,
              bindings: {},
              satisfied: false,
              status: 'unavailable' as const,
              reason: 'condition_definition_unavailable',
              evidence: {},
            });
        evaluationByConditionId.set(conditionId, evaluationPromise);
      }
      const evaluation = await evaluationPromise;
      evaluations.push(evaluation);
      if (!evidenceById.has(conditionId)) evidenceById.set(conditionId, evaluation);
    }
    const kind = transition.conditions.length === 0 ? 'command' : 'conditional';
    const conditionReasons = evaluations
      .filter(evaluation => !evaluation.satisfied)
      .map(conditionWaitingReason);
    const ready =
      dependencies.length === 0 &&
      driftBlockingReasons.length === 0 &&
      evaluations.every(evaluation => evaluation.satisfied);
    pendingEdges.push({
      id: transition.id,
      from: transition.from,
      to: transition.to,
      priority: transition.priority,
      kind,
      ready,
      conditions: evaluations,
      dependencyWaitingReasons: dependencies,
      driftBlocking: driftBlockingReasons.length > 0,
      waitingReasons: deduplicateWaitingReasons([
        ...dependencies,
        ...driftBlockingReasons,
        ...conditionReasons,
      ]),
    });
  }

  const assertions = input.data.latestAssertions
    .filter(row =>
      targetUnitId === null
        ? row.targetKind === 'task' && row.unitId === null
        : row.targetKind === 'unit' && row.unitId === targetUnitId
    )
    .map(assertionSummary);

  const edgeConditionReasons = pendingEdges.flatMap(edge =>
    edge.conditions.filter(evaluation => !evaluation.satisfied).map(conditionWaitingReason)
  );

  return {
    target,
    state: currentState,
    machineVersion,
    version: instanceVersion,
    terminal,
    graphReady,
    dependencyWaitingReasons: dependencies,
    pendingEdges,
    readyTransitions: pendingEdges
      .filter(edge => edge.kind === 'conditional' && edge.ready)
      .map(edge => edge.id),
    commandEdges: pendingEdges
      .filter(edge => edge.kind === 'command' && edge.ready)
      .map(edge => edge.id),
    waitingReasons: deduplicateWaitingReasons([
      ...dependencies,
      ...driftBlockingReasons,
      ...edgeConditionReasons,
    ]),
    evidence: [...evidenceById.values()],
    assertions,
    drift,
  };
}

export async function getKFactoryTaskTransitions(
  db: KFactoryDatabase,
  input: { ownerId: string; taskId: string }
): Promise<KFactoryTaskTransitionsRead | null> {
  const current = await loadTaskCurrentState(db, input.ownerId, input.taskId);
  if (!current) return null;
  const workflow = await resolveConfigurationPinWorkflow(
    db,
    input.ownerId,
    current.snapshot.configurationId,
    current.snapshot.configurationRevisionId
  );
  if (!workflow) throw new Error('KFactory task workflow pin is unavailable');
  const targets: KFactoryConditionTarget[] = [
    { kind: 'task' },
    ...current.snapshot.units.map(unit => ({ kind: 'unit' as const, unitId: unit.id })),
  ];
  const data = await prefetchTransitionConditionData(db, {
    ownerId: input.ownerId,
    taskId: input.taskId,
    snapshot: current.snapshot,
    workflow,
    targets,
  });
  const task = await evaluateTargetRead(db, {
    ownerId: input.ownerId,
    taskId: input.taskId,
    workflow,
    snapshot: current.snapshot,
    target: { kind: 'task' },
    taskVersion: current.task.version,
    data,
  });
  const units: KFactoryTargetRead[] = [];
  for (const unit of current.snapshot.units) {
    units.push(
      await evaluateTargetRead(db, {
        ownerId: input.ownerId,
        taskId: input.taskId,
        workflow,
        snapshot: current.snapshot,
        target: { kind: 'unit', unitId: unit.id },
        taskVersion: current.task.version,
        data,
      })
    );
  }
  const readyUnits = units
    .filter(
      unit =>
        !unit.terminal &&
        unit.graphReady &&
        (unit.readyTransitions.length > 0 || unit.commandEdges.length > 0)
    )
    .map(unit => (unit.target.kind === 'unit' ? unit.target.unitId : ''));
  return {
    taskId: input.taskId,
    version: current.task.version,
    currentRevisionId: current.snapshot.revisionId,
    configurationId: current.snapshot.configurationId,
    configurationRevisionId: current.snapshot.configurationRevisionId,
    consumerChangePolicy: workflow.consumerChangePolicy,
    readyUnits,
    task,
    units,
  };
}

export async function assertKFactoryCondition(
  db: KFactoryDatabase,
  input: {
    ownerId: string;
    actorUserId?: string;
    taskId: string;
    idempotencyKey: string;
    input: KFactoryAssertionInput;
  }
): Promise<KFactoryAssertionResult> {
  const actorUserId = resolveKFactoryActorUserId(input);
  const idempotency = {
    db,
    ownerId: input.ownerId,
    actorId: actorUserId,
    scope: 'transitions.assert',
    key: input.idempotencyKey,
    request: normalizeAssertionRequest(input.taskId, input.input),
    storedResponseSchema: assertionResponseSchema,
  };
  const preflight = await checkKFactoryIdempotentWrite(idempotency);
  if (preflight.status === 'replayed') return preflight;
  if (preflight.status === 'conflict') return preflight;

  try {
    return await runKFactoryIdempotentWrite({
      ...idempotency,
      responseSchema: assertionResponseSchema,
      write: async tx => {
        const locked = await lockKFactoryTaskRow(tx, input.ownerId, input.taskId);
        if (!locked) throw new TransitionCommandError('not_found');
        const workflow = await loadKFactoryTaskRevisionWorkflow(
          tx,
          input.ownerId,
          input.taskId,
          locked.currentRevisionId
        );
        if (!workflow) throw new TransitionCommandError('not_found');
        const target = input.input.target;
        if (target.kind === 'unit') {
          const [unit] = await tx
            .select({ unitId: taskRevisionUnits.unitId })
            .from(taskRevisionUnits)
            .where(
              and(
                eq(taskRevisionUnits.revisionId, locked.currentRevisionId),
                eq(taskRevisionUnits.unitId, target.unitId)
              )
            )
            .limit(1);
          if (!unit) throw new TransitionCommandError('not_found');
        }
        if (locked.version !== input.input.expectedVersion) {
          throw new TransitionCommandError('stale_version');
        }
        const machine = target.kind === 'task' ? workflow.taskMachine : workflow.unitMachine;
        const condition = machine.conditions.find(item => item.id === input.input.conditionId);
        if (!condition || condition.implementation !== 'manual:assertion') {
          throw new TransitionCommandError('invalid_request');
        }
        const latestVersion = await readLatestManualAssertionVersion(tx, {
          ownerId: input.ownerId,
          taskId: input.taskId,
          target,
          conditionId: input.input.conditionId,
        });
        if (latestVersion !== input.input.expectedAssertionVersion) {
          throw new TransitionCommandError('stale_assertion_version');
        }
        let simulation: {
          contractPublicationId: string;
          contractDocumentId: string;
          contractDocumentRevisionId: string;
          environment: string;
          build: string;
        } | null = null;
        if (input.input.simulation) {
          const currencies = await readSimulationCurrencies(tx, {
            ownerId: input.ownerId,
            taskId: input.taskId,
            publicationIds: [input.input.simulation.contractPublicationId],
          });
          const currency = currencies.get(input.input.simulation.contractPublicationId);
          if (
            !currency ||
            !currency.found ||
            !currency.current ||
            currency.role === null ||
            currency.documentId === null ||
            currency.documentRevisionId === null
          ) {
            throw new TransitionCommandError('invalid_request');
          }
          simulation = {
            contractPublicationId: input.input.simulation.contractPublicationId,
            contractDocumentId: currency.documentId,
            contractDocumentRevisionId: currency.documentRevisionId,
            environment: input.input.simulation.environment,
            build: input.input.simulation.build,
          };
        }
        const [row] = await tx
          .insert(manualAssertions)
          .values({
            id: randomUUID(),
            ownerId: input.ownerId,
            taskId: input.taskId,
            targetKind: target.kind,
            unitId: target.kind === 'unit' ? target.unitId : null,
            conditionId: input.input.conditionId,
            asserted: input.input.asserted,
            version: latestVersion + 1,
            namespace: 'planning',
            contractPublicationId: simulation?.contractPublicationId ?? null,
            contractDocumentId: simulation?.contractDocumentId ?? null,
            contractDocumentRevisionId: simulation?.contractDocumentRevisionId ?? null,
            environment: simulation?.environment ?? null,
            build: simulation?.build ?? null,
            actor: actorUserId,
          })
          .returning();
        if (!row) throw new Error('KFactory manual assertion was not recorded');
        const response: KFactoryManualAssertion = {
          id: row.id,
          taskId: input.taskId,
          taskVersion: locked.version,
          target,
          conditionId: row.conditionId,
          implementation: 'manual:assertion',
          asserted: row.asserted,
          version: row.version,
          namespace: 'planning',
          simulation,
          createdBy: row.actor,
          createdAt: row.createdAt.toISOString(),
        };
        await appendKFactoryJournalEntry(tx, {
          ownerId: input.ownerId,
          actor: { kind: 'user', userId: actorUserId },
          action: input.input.asserted ? 'assert_condition' : 'withdraw_assertion',
          target: `condition:${input.input.conditionId}`,
          outcome: input.input.asserted ? 'asserted' : 'withdrawn',
          taskId: input.taskId,
          taskRevisionId: locked.currentRevisionId,
          unitId: target.kind === 'unit' ? target.unitId : null,
          conditionId: input.input.conditionId,
          version: row.version,
          evidence: {
            target,
            conditionId: row.conditionId,
            asserted: row.asserted,
            assertionVersion: row.version,
            simulation,
          },
        });
        return response;
      },
    });
  } catch (error) {
    if (error instanceof TransitionCommandError) {
      if (
        error.code === 'invalid_request' ||
        error.code === 'not_found' ||
        error.code === 'stale_version' ||
        error.code === 'stale_assertion_version'
      ) {
        return { status: error.code };
      }
    }
    throw error;
  }
}

function buildNoFireResponse(input: {
  taskId: string;
  taskVersion: number;
  revisionId: string;
  target: KFactoryConditionTarget;
  targetRead: KFactoryTargetRead;
  snapshot: KFactoryTaskSnapshot;
  workflow: KFactoryWorkflowDefinition;
  unitVersion: number | null;
  reason: 'terminal' | 'requires_command' | 'waiting' | 'blocked';
}): KFactoryTransitionResponse {
  return {
    fired: false,
    taskId: input.taskId,
    taskVersion: input.taskVersion,
    currentRevisionId: input.revisionId,
    target: input.target,
    state: input.targetRead.state,
    taskState: resolveKFactoryTaskMachineState(input.snapshot.taskState, input.workflow),
    unitVersion: input.unitVersion,
    reason: input.reason,
    pendingEdges: input.targetRead.pendingEdges,
    waitingReasons: input.targetRead.waitingReasons,
    evidence: input.targetRead.evidence,
  };
}

function noFireReason(
  targetRead: KFactoryTargetRead,
  conditionalEdges: readonly KFactoryPendingEdge[]
): 'terminal' | 'requires_command' | 'waiting' | 'blocked' {
  if (targetRead.pendingEdges.length === 0) return 'terminal';
  if (conditionalEdges.length === 0) return 'requires_command';
  const blocked = conditionalEdges.some(
    edge => edge.conditions.every(condition => condition.satisfied) && !edge.ready
  );
  return blocked ? 'blocked' : 'waiting';
}

export async function advanceKFactoryTransition(
  db: KFactoryDatabase,
  input: {
    ownerId: string;
    actorUserId?: string;
    taskId: string;
    idempotencyKey: string;
    input: KFactoryTransitionInput;
  }
): Promise<KFactoryTransitionResult> {
  const actorUserId = resolveKFactoryActorUserId(input);
  const idempotency = {
    db,
    ownerId: input.ownerId,
    actorId: actorUserId,
    scope: 'transitions.advance',
    key: input.idempotencyKey,
    request: normalizeTransitionRequest(input.taskId, input.input),
    storedResponseSchema: transitionResponseSchema,
  };
  const preflight = await checkKFactoryIdempotentWrite(idempotency);
  if (preflight.status === 'replayed') return preflight;
  if (preflight.status === 'conflict') return preflight;

  const context = await loadKFactoryTaskContext(db, input.ownerId, input.taskId);
  if (!context) return { status: 'not_found' };
  if (input.input.target.kind === 'unit' && !context.unitIds.has(input.input.target.unitId)) {
    return { status: 'not_found' };
  }

  try {
    return await runKFactoryIdempotentWrite({
      ...idempotency,
      responseSchema: transitionResponseSchema,
      write: async tx => {
        const locked = await lockKFactoryTaskCurrentState(tx, input.ownerId, input.taskId);
        if (!locked) throw new TransitionCommandError('not_found');
        const { task: currentTask, snapshot, workflow } = locked;
        if (currentTask.version !== input.input.expectedVersion) {
          throw new TransitionCommandError('stale_version');
        }
        const target = input.input.target;
        const unit =
          target.kind === 'unit'
            ? snapshot.units.find(item => item.id === target.unitId)
            : undefined;
        if (target.kind === 'unit') {
          if (!unit) throw new TransitionCommandError('not_found');
          if (unit.version !== input.input.expectedUnitVersion) {
            throw new TransitionCommandError('stale_unit_version');
          }
        }
        const data = await prefetchTransitionConditionData(tx, {
          ownerId: input.ownerId,
          taskId: input.taskId,
          snapshot,
          workflow,
          targets: [target],
        });
        const targetRead = await evaluateTargetRead(tx, {
          ownerId: input.ownerId,
          taskId: input.taskId,
          workflow,
          snapshot,
          target,
          taskVersion: currentTask.version,
          data,
        });
        const conditionalEdges = targetRead.pendingEdges.filter(
          edge => edge.kind === 'conditional'
        );
        let firedEdge: KFactoryPendingEdge | undefined;
        if (input.input.transitionId !== undefined) {
          const requested = targetRead.pendingEdges.find(
            edge => edge.id === input.input.transitionId
          );
          if (!requested) throw new TransitionCommandError('transition_not_available');
          if (!requested.ready) {
            const conditionsMet = requested.conditions.every(condition => condition.satisfied);
            const reason =
              conditionsMet && requested.waitingReasons.length > 0 ? 'blocked' : 'waiting';
            return buildNoFireResponse({
              taskId: input.taskId,
              taskVersion: currentTask.version,
              revisionId: snapshot.revisionId,
              target,
              targetRead,
              snapshot,
              workflow,
              unitVersion: unit?.version ?? null,
              reason,
            });
          }
          firedEdge = requested;
        } else {
          firedEdge = conditionalEdges.find(edge => edge.ready);
          if (!firedEdge) {
            return buildNoFireResponse({
              taskId: input.taskId,
              taskVersion: currentTask.version,
              revisionId: snapshot.revisionId,
              target,
              targetRead,
              snapshot,
              workflow,
              unitVersion: unit?.version ?? null,
              reason: noFireReason(targetRead, conditionalEdges),
            });
          }
        }

        const unitChange =
          target.kind === 'unit' && unit
            ? { unitId: unit.id, state: firedEdge.to, version: unit.version + 1 }
            : undefined;
        const nextTaskState =
          target.kind === 'task'
            ? firedEdge.to
            : resolveKFactoryTaskMachineState(snapshot.taskState, workflow);
        let revision: { revisionId: string; version: number };
        try {
          revision = await appendKFactoryTaskTransitionRevision(tx, {
            ownerId: input.ownerId,
            taskId: input.taskId,
            expectedVersion: currentTask.version,
            snapshot,
            taskState: nextTaskState,
            ...(unitChange !== undefined ? { unitChange } : {}),
          });
        } catch (error) {
          if (error instanceof KFactoryTaskTransitionStaleError) {
            throw new TransitionCommandError('stale_version');
          }
          throw error;
        }
        const firedAt = new Date().toISOString();
        const response: KFactoryTransitionResponse = {
          fired: true,
          taskId: input.taskId,
          taskVersion: revision.version,
          currentRevisionId: revision.revisionId,
          target,
          transition: {
            id: firedEdge.id,
            from: firedEdge.from,
            to: firedEdge.to,
            priority: firedEdge.priority,
          },
          state: firedEdge.to,
          taskState: nextTaskState,
          unitVersion: unitChange?.version ?? null,
          firedAt,
          evidence: firedEdge.conditions,
          dependencyWaitingReasons: [],
          drift: targetRead.drift,
        };
        await appendKFactoryJournalEntry(tx, {
          ownerId: input.ownerId,
          actor: { kind: 'user', userId: actorUserId },
          action: 'fire_transition',
          target: `transition:${firedEdge.id}`,
          outcome: 'fired',
          taskId: input.taskId,
          taskRevisionId: revision.revisionId,
          version: revision.version,
          unitId: target.kind === 'unit' ? target.unitId : null,
          transitionId: firedEdge.id,
          fromState: firedEdge.from,
          toState: firedEdge.to,
          evidence: {
            target,
            transition: {
              id: firedEdge.id,
              from: firedEdge.from,
              to: firedEdge.to,
              priority: firedEdge.priority,
            },
            conditions: firedEdge.conditions,
            drift: targetRead.drift,
          },
        });
        return response;
      },
    });
  } catch (error) {
    if (error instanceof TransitionCommandError) {
      if (
        error.code === 'invalid_request' ||
        error.code === 'not_found' ||
        error.code === 'stale_version' ||
        error.code === 'stale_unit_version' ||
        error.code === 'transition_not_available'
      ) {
        return { status: error.code };
      }
    }
    throw error;
  }
}
