import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  assertKFactoryContentReadyBatch,
  discardPendingKFactoryContent,
  KFactoryContentUnavailableError,
  publishKFactoryContentBatch,
  readKFactoryContentTexts,
  stageKFactoryContentBatch,
} from './content';
import type { KFactoryBlobStore } from './blob-store';
import { KFACTORY_PG_POOL_MAX, type KFactoryDatabase, type KFactoryTransaction } from './database';
import { readKFactoryTaskContentTexts } from './task-content-reads';
import {
  checkKFactoryIdempotentWrite,
  runKFactoryIdempotentWrite,
  type KFactoryIdempotentWriteResult,
} from './idempotency';
import { resolveKFactoryActorUserId } from './actor';
import { appendKFactoryJournalEntry } from './journal';
import {
  DEFAULT_KFACTORY_WORKFLOW_DEFINITION,
  kfactoryWorkflowDefinitionSchema,
  MAX_KFACTORY_WORKFLOW_MACHINE_VERSION,
  MAX_KFACTORY_WORKFLOW_NAME_CHARS,
  resolveKFactoryWorkflowDefinition,
  type KFactoryWorkflowDefinition,
} from './workflows';
import {
  configurationRevisions,
  configurations,
  contentVersions,
  taskRevisionMilestones,
  taskRevisionUnitChecklist,
  taskRevisionUnitConditions,
  taskRevisionUnits,
  taskRevisions,
  tasks,
} from './schema';

export const MAX_KFACTORY_TASK_REQUEST_BYTES = 2 * 1024 * 1024;
export const MAX_KFACTORY_TASK_REQUEST_TEXT_CHARS = 1_000_000;
export const MAX_KFACTORY_TASK_PROMPT_CHARS = 100_000;
export const MAX_KFACTORY_TASK_MILESTONES = 50;
export const MAX_KFACTORY_TASK_MILESTONE_TEXT_CHARS = 100_000;
export const MAX_KFACTORY_TASK_UNITS = 200;
export const MAX_KFACTORY_TASK_UNIT_TEXT_CHARS = 100_000;
export const MAX_KFACTORY_TASK_CHECKLIST_ITEMS = 50;
export const MAX_KFACTORY_TASK_CHECKLIST_LABEL_CHARS = 1_000;
export const MAX_KFACTORY_TASK_UNIT_CONDITIONS = 100;
export const MAX_KFACTORY_TASK_STABLE_ID_CHARS = 100;

export const KFACTORY_WORK_ITEM_STATE_CONDITION = 'builtin:work_item_state' as const;
export const KFACTORY_BUILTIN_MACHINE_VERSION =
  DEFAULT_KFACTORY_WORKFLOW_DEFINITION.unitMachine.version;
export const KFACTORY_BUILTIN_UNIT_MACHINE_STATES =
  DEFAULT_KFACTORY_WORKFLOW_DEFINITION.unitMachine.states;
export const KFACTORY_BUILTIN_UNIT_INITIAL_STATE =
  DEFAULT_KFACTORY_WORKFLOW_DEFINITION.unitMachine.initial;

export const stableIdSchema = z
  .string()
  .min(1)
  .max(MAX_KFACTORY_TASK_STABLE_ID_CHARS)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
    'Task IDs must start with a letter or digit and contain only letters, digits, dots, underscores and dashes'
  );

const taskTextSchema = z.string().min(1).max(MAX_KFACTORY_TASK_PROMPT_CHARS);
const milestoneTextSchema = z.string().min(1).max(MAX_KFACTORY_TASK_MILESTONE_TEXT_CHARS);
const unitTextSchema = z.string().min(1).max(MAX_KFACTORY_TASK_UNIT_TEXT_CHARS);
const checklistLabelSchema = z.string().min(1).max(MAX_KFACTORY_TASK_CHECKLIST_LABEL_CHARS);
const conditionStateSchema = z
  .string()
  .min(1)
  .max(MAX_KFACTORY_WORKFLOW_NAME_CHARS)
  .regex(
    /^[a-z0-9][a-z0-9-]*$/,
    'Workflow state names must be lowercase, start with a letter or digit, and contain only letters, digits, and dashes'
  );
const machineVersionSchema = z.number().int().min(1).max(MAX_KFACTORY_WORKFLOW_MACHINE_VERSION);

const conditionInputSchema = z
  .object({
    condition: z.literal(KFACTORY_WORK_ITEM_STATE_CONDITION),
    workItemId: stableIdSchema,
    state: conditionStateSchema,
    taskId: z.uuid().optional(),
  })
  .strict();

const checklistItemInputSchema = z
  .object({
    id: stableIdSchema,
    label: checklistLabelSchema,
    done: z.boolean().optional(),
  })
  .strict();

const milestoneInputSchema = z
  .object({
    id: stableIdSchema,
    plan: milestoneTextSchema.optional(),
    exitCriteria: milestoneTextSchema.optional(),
    outline: z.boolean().optional(),
  })
  .strict();

const unitInputSchema = z
  .object({
    id: stableIdSchema,
    milestoneId: stableIdSchema.nullable().optional(),
    description: unitTextSchema,
    machineVersion: machineVersionSchema.optional(),
    checklist: z.array(checklistItemInputSchema).max(MAX_KFACTORY_TASK_CHECKLIST_ITEMS).optional(),
    conditions: z.array(conditionInputSchema).max(MAX_KFACTORY_TASK_UNIT_CONDITIONS).optional(),
  })
  .strict();

type TaskCollectionInput = {
  prompt?: string;
  machineVersion?: number;
  milestones?: readonly z.infer<typeof milestoneInputSchema>[];
  units?: readonly z.infer<typeof unitInputSchema>[];
};

function validateTaskInputCollections(
  value: TaskCollectionInput,
  ctx: z.RefinementCtx,
  options: { allowConditionTaskId: boolean }
) {
  const milestoneIds = new Set<string>();
  for (const [index, milestone] of (value.milestones ?? []).entries()) {
    if (milestoneIds.has(milestone.id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['milestones', index, 'id'],
        message: 'Milestone IDs must be unique',
      });
    }
    milestoneIds.add(milestone.id);
  }

  const unitIds = new Set<string>();
  for (const [index, unit] of (value.units ?? []).entries()) {
    if (unitIds.has(unit.id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['units', index, 'id'],
        message: 'Unit IDs must be unique',
      });
    }
    unitIds.add(unit.id);
    const checklistIds = new Set<string>();
    for (const [itemIndex, item] of (unit.checklist ?? []).entries()) {
      if (checklistIds.has(item.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['units', index, 'checklist', itemIndex, 'id'],
          message: 'Checklist item IDs must be unique within a unit',
        });
      }
      checklistIds.add(item.id);
    }
    const conditionKeys = new Set<string>();
    for (const [conditionIndex, condition] of (unit.conditions ?? []).entries()) {
      if (!options.allowConditionTaskId && condition.taskId !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['units', index, 'conditions', conditionIndex, 'taskId'],
          message: 'Task IDs are not accepted when creating a task',
        });
      }
      const key = `${condition.condition}:${condition.workItemId}:${condition.state}:${condition.taskId ?? ''}`;
      if (conditionKeys.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['units', index, 'conditions', conditionIndex],
          message: 'Condition bindings must be unique within a unit',
        });
      }
      conditionKeys.add(key);
    }
  }

  let providedTextChars = value.prompt?.length ?? 0;
  for (const milestone of value.milestones ?? []) {
    providedTextChars += (milestone.plan?.length ?? 0) + (milestone.exitCriteria?.length ?? 0);
  }
  for (const unit of value.units ?? []) {
    providedTextChars += unit.description.length;
    for (const item of unit.checklist ?? []) {
      providedTextChars += item.label.length;
    }
  }
  if (providedTextChars > MAX_KFACTORY_TASK_REQUEST_TEXT_CHARS) {
    ctx.addIssue({
      code: 'custom',
      path: [],
      message: `Task text must be at most ${MAX_KFACTORY_TASK_REQUEST_TEXT_CHARS} characters per request`,
    });
  }
}

export const createKFactoryTaskInputSchema = z
  .object({
    configurationId: z.uuid(),
    configurationRevisionId: z.uuid(),
    prompt: taskTextSchema,
    machineVersion: machineVersionSchema.optional(),
    milestones: z.array(milestoneInputSchema).max(MAX_KFACTORY_TASK_MILESTONES).optional(),
    units: z.array(unitInputSchema).max(MAX_KFACTORY_TASK_UNITS).optional(),
  })
  .strict()
  .superRefine((value, ctx) =>
    validateTaskInputCollections(value, ctx, { allowConditionTaskId: false })
  );
export type CreateKFactoryTaskInput = z.infer<typeof createKFactoryTaskInputSchema>;

export const updateKFactoryTaskInputSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    prompt: taskTextSchema.optional(),
    configurationId: z.uuid().optional(),
    configurationRevisionId: z.uuid().optional(),
    machineVersion: machineVersionSchema.optional(),
    milestones: z.array(milestoneInputSchema).max(MAX_KFACTORY_TASK_MILESTONES).optional(),
    units: z.array(unitInputSchema).max(MAX_KFACTORY_TASK_UNITS).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.prompt === undefined &&
      value.configurationId === undefined &&
      value.configurationRevisionId === undefined &&
      value.machineVersion === undefined &&
      value.milestones === undefined &&
      value.units === undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: [],
        message: 'At least one task edit is required',
      });
      return;
    }
    if ((value.configurationId === undefined) !== (value.configurationRevisionId === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['configurationRevisionId'],
        message: 'configurationId and configurationRevisionId must be provided together',
      });
    }
    validateTaskInputCollections(value, ctx, { allowConditionTaskId: true });
  });
export type UpdateKFactoryTaskInput = z.infer<typeof updateKFactoryTaskInputSchema>;

export const kfactoryTaskSummarySchema: z.ZodType<KFactoryTaskSummary> = z
  .object({
    id: z.uuid(),
    version: z.number().int().min(1),
    currentRevisionId: z.uuid(),
    configurationId: z.uuid(),
    configurationRevisionId: z.uuid(),
    machineVersion: z.number().int().min(1),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();
export type KFactoryTaskSummary = {
  id: string;
  version: number;
  currentRevisionId: string;
  configurationId: string;
  configurationRevisionId: string;
  machineVersion: number;
  createdAt: string;
  updatedAt: string;
};

export type KFactoryTaskCondition = {
  condition: typeof KFACTORY_WORK_ITEM_STATE_CONDITION;
  workItemId: string;
  state: string;
};

export type KFactoryTaskChecklistItem = {
  id: string;
  position: number;
  label: string;
  done: boolean;
  completedBy: string | null;
  completedAt: string | null;
};

export type KFactoryTaskMilestone = {
  id: string;
  position: number;
  plan: string | null;
  exitCriteria: string | null;
  outline: boolean;
};

export type KFactoryTaskUnit = {
  id: string;
  position: number;
  milestoneId: string | null;
  description: string;
  machineVersion: number;
  state: string;
  version: number;
  checklist: KFactoryTaskChecklistItem[];
  conditions: KFactoryTaskCondition[];
};

export type KFactoryTaskWaitingReason = {
  condition: typeof KFACTORY_WORK_ITEM_STATE_CONDITION;
  workItemId: string;
  expectedState: string;
  currentState: string | null;
  reason: 'work_item_state_unsatisfied';
};

export type KFactoryTaskGraph = {
  roots: string[];
  children: Record<string, string[]>;
  prerequisites: Record<string, string[]>;
  joins: string[];
  ready: string[];
  waiting: Record<string, KFactoryTaskWaitingReason[]>;
};

export type KFactoryTaskRevisionIndexEntry = {
  id: string;
  version: number;
  configurationId: string;
  configurationRevisionId: string;
  machineVersion: number;
  createdAt: string;
};

export type KFactoryTaskRevision = {
  id: string;
  taskId: string;
  version: number;
  configurationId: string;
  configurationRevisionId: string;
  machineVersion: number;
  taskMachineVersion: number;
  state: string;
  createdAt: string;
  prompt: string;
  milestones: KFactoryTaskMilestone[];
  units: KFactoryTaskUnit[];
  graph: KFactoryTaskGraph;
};

export type KFactoryTask = KFactoryTaskSummary & {
  revisions: KFactoryTaskRevisionIndexEntry[];
  taskMachineVersion: number;
  state: string;
  prompt: string;
  milestones: KFactoryTaskMilestone[];
  units: KFactoryTaskUnit[];
  graph: KFactoryTaskGraph;
};

export type KFactoryTaskChange =
  | { kind: 'prompt'; action: 'updated' }
  | {
      kind: 'configuration_pin';
      action: 'updated';
      configurationId: string;
      configurationRevisionId: string;
    }
  | { kind: 'machine_version'; action: 'updated'; from: number; to: number }
  | { kind: 'task_state'; action: 'updated'; from: string; to: string }
  | { kind: 'milestone'; id: string; action: 'added' | 'removed' | 'updated'; fields?: string[] }
  | { kind: 'unit'; id: string; action: 'added' | 'removed' | 'updated'; fields?: string[] }
  | {
      kind: 'condition';
      unitId: string;
      condition: typeof KFACTORY_WORK_ITEM_STATE_CONDITION;
      workItemId: string;
      state: string;
      action: 'added' | 'removed';
    }
  | {
      kind: 'checklist';
      unitId: string;
      id: string;
      action: 'added' | 'removed' | 'updated';
      fields?: string[];
    };

export type KFactoryTaskPreview = {
  taskId: string;
  currentVersion: number;
  proposedVersion: number;
  changed: boolean;
  changes: KFactoryTaskChange[];
  graph: KFactoryTaskGraph;
};

export type CreateKFactoryTaskResult =
  | KFactoryIdempotentWriteResult<KFactoryTaskSummary>
  | { status: 'invalid_request' };
export type ReviseKFactoryTaskResult =
  | KFactoryIdempotentWriteResult<KFactoryTaskSummary>
  | { status: 'not_found' }
  | { status: 'stale_version' }
  | { status: 'invalid_request' };
export type PreviewKFactoryTaskResult =
  | { status: 'preview'; preview: KFactoryTaskPreview }
  | { status: 'not_found' }
  | { status: 'stale_version' }
  | { status: 'invalid_request' };

class KFactoryTaskStaleError extends Error {
  constructor() {
    super('KFactory task version is stale');
  }
}

type TaskSummaryRow = {
  id: string;
  version: number;
  currentRevisionId: string;
  configurationId: string;
  configurationRevisionId: string;
  machineVersion: number;
  createdAt: Date;
  updatedAt: Date;
};

type TaskRow = {
  id: string;
  version: number;
  currentRevisionId: string;
  createdAt: Date;
  updatedAt: Date;
};

function toSummary(
  row: TaskRow & {
    configurationId: string;
    configurationRevisionId: string;
    machineVersion: number;
  }
): KFactoryTaskSummary {
  return {
    id: row.id,
    version: row.version,
    currentRevisionId: row.currentRevisionId,
    configurationId: row.configurationId,
    configurationRevisionId: row.configurationRevisionId,
    machineVersion: row.machineVersion,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toSummaryRow(row: TaskSummaryRow): KFactoryTaskSummary {
  return toSummary(row);
}

const taskSummarySelection = {
  id: tasks.id,
  version: tasks.version,
  currentRevisionId: tasks.currentRevisionId,
  configurationId: taskRevisions.configurationId,
  configurationRevisionId: taskRevisions.configurationRevisionId,
  machineVersion: taskRevisions.machineVersion,
  createdAt: tasks.createdAt,
  updatedAt: tasks.updatedAt,
};

const taskRowSelection = {
  id: tasks.id,
  version: tasks.version,
  currentRevisionId: tasks.currentRevisionId,
  createdAt: tasks.createdAt,
  updatedAt: tasks.updatedAt,
};

type SnapshotMilestone = {
  id: string;
  position: number;
  planContentId: string | null;
  exitCriteriaContentId: string | null;
  outline: boolean;
};

type SnapshotChecklistItem = {
  id: string;
  position: number;
  labelContentId: string;
  done: boolean;
  completedBy: string | null;
  completedAt: Date | null;
};

type SnapshotCondition = {
  position: number;
  condition: typeof KFACTORY_WORK_ITEM_STATE_CONDITION;
  prerequisiteUnitId: string;
  prerequisiteState: string;
};

export type KFactoryTaskSnapshotUnit = {
  id: string;
  position: number;
  milestoneId: string | null;
  descriptionContentId: string;
  machineVersion: number;
  state: string;
  version: number;
  conditions: SnapshotCondition[];
  checklist: SnapshotChecklistItem[];
};

export type KFactoryTaskSnapshot = {
  revisionId: string;
  taskId: string;
  version: number;
  promptContentId: string;
  configurationId: string;
  configurationRevisionId: string;
  machineVersion: number;
  taskState: string;
  createdAt: Date;
  milestones: SnapshotMilestone[];
  units: KFactoryTaskSnapshotUnit[];
};

type CurrentTaskState = {
  task: TaskRow;
  snapshot: KFactoryTaskSnapshot;
};

type TextSlot =
  | { kind: 'reuse'; contentId: string }
  | {
      kind: 'new';
      text: string;
      previousContentId?: string;
      stagedIndex?: number;
    };

type DraftMilestone = {
  id: string;
  position: number;
  plan: TextSlot | null;
  exitCriteria: TextSlot | null;
  outline: boolean;
};

type DraftChecklistItem = {
  id: string;
  position: number;
  label: TextSlot;
  done: boolean;
  completedBy: string | null;
  completedAt: Date | null;
};

type DraftCondition = {
  condition: typeof KFACTORY_WORK_ITEM_STATE_CONDITION;
  workItemId: string;
  state: string;
  taskId?: string;
};

type DraftUnit = {
  id: string;
  position: number;
  milestoneId: string | null;
  description: TextSlot;
  machineVersion: number;
  state: string;
  version: number;
  checklist: DraftChecklistItem[];
  conditions: DraftCondition[];
};

type DraftTask = {
  prompt: TextSlot;
  configurationId: string;
  configurationRevisionId: string;
  machineVersion: number;
  taskState: string;
  milestones: DraftMilestone[];
  units: DraftUnit[];
};

type ResolvedMilestone = {
  id: string;
  position: number;
  planContentId: string | null;
  exitCriteriaContentId: string | null;
  outline: boolean;
};

type ResolvedChecklistItem = {
  id: string;
  position: number;
  labelContentId: string;
  done: boolean;
  completedBy: string | null;
  completedAt: Date | null;
};

type ResolvedUnit = {
  id: string;
  position: number;
  milestoneId: string | null;
  descriptionContentId: string;
  machineVersion: number;
  state: string;
  version: number;
  checklist: ResolvedChecklistItem[];
  conditions: Array<{
    position: number;
    condition: typeof KFACTORY_WORK_ITEM_STATE_CONDITION;
    prerequisiteUnitId: string;
    prerequisiteState: string;
  }>;
};

type ResolvedTask = {
  promptContentId: string;
  configurationId: string;
  configurationRevisionId: string;
  machineVersion: number;
  taskState: string;
  milestones: ResolvedMilestone[];
  units: ResolvedUnit[];
};

function validateDraftStructure(
  draft: DraftTask,
  options: { taskId: string | null; workflow: KFactoryWorkflowDefinition }
) {
  const workflowMachineVersion = options.workflow.unitMachine.version;
  const workflowStates = new Set(options.workflow.unitMachine.states);
  if (draft.machineVersion !== workflowMachineVersion) return false;
  if (!options.workflow.taskMachine.states.includes(draft.taskState)) return false;
  const milestoneIds = new Set<string>();
  for (const milestone of draft.milestones) {
    if (
      milestoneIds.has(milestone.id) ||
      milestone.position < 0 ||
      milestone.position >= draft.milestones.length
    ) {
      return false;
    }
    milestoneIds.add(milestone.id);
  }
  const milestoneById = new Map(draft.milestones.map(milestone => [milestone.id, milestone]));
  const unitById = new Map<string, DraftUnit>();
  for (const unit of draft.units) {
    if (
      unitById.has(unit.id) ||
      unit.position < 0 ||
      unit.position >= draft.units.length ||
      unit.machineVersion !== workflowMachineVersion ||
      unit.state.length === 0 ||
      !workflowStates.has(unit.state) ||
      !Number.isInteger(unit.version) ||
      unit.version < 1
    ) {
      return false;
    }
    if (unit.milestoneId !== null && !milestoneById.has(unit.milestoneId)) return false;
    unitById.set(unit.id, unit);
  }

  for (const unit of draft.units) {
    const checklistIds = new Set<string>();
    for (const item of unit.checklist) {
      if (checklistIds.has(item.id)) return false;
      checklistIds.add(item.id);
    }
    const conditionKeys = new Set<string>();
    for (const condition of unit.conditions) {
      if (
        condition.taskId !== undefined &&
        (options.taskId === null || condition.taskId !== options.taskId)
      ) {
        return false;
      }
      if (condition.workItemId === unit.id) return false;
      const prerequisite = unitById.get(condition.workItemId);
      if (!prerequisite) return false;
      if (!workflowStates.has(condition.state)) return false;
      const key = `${condition.workItemId}:${condition.state}`;
      if (conditionKeys.has(key)) return false;
      conditionKeys.add(key);
      if (unit.milestoneId !== null && prerequisite.milestoneId !== null) {
        const dependentPosition = milestoneById.get(unit.milestoneId)?.position;
        const prerequisitePosition = milestoneById.get(prerequisite.milestoneId)?.position;
        if (dependentPosition === undefined || prerequisitePosition === undefined) return false;
        if (dependentPosition < prerequisitePosition) return false;
      }
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (unitId: string): boolean => {
    if (visited.has(unitId)) return true;
    if (visiting.has(unitId)) return false;
    const unit = unitById.get(unitId);
    if (!unit) return false;
    visiting.add(unitId);
    for (const condition of unit.conditions) {
      if (!visit(condition.workItemId)) return false;
    }
    visiting.delete(unitId);
    visited.add(unitId);
    return true;
  };
  for (const unit of draft.units) {
    if (!visit(unit.id)) return false;
  }
  return true;
}

function buildDraftForCreate(
  input: CreateKFactoryTaskInput,
  actorUserId: string,
  now: Date,
  workflow: KFactoryWorkflowDefinition
): DraftTask {
  const machineVersion = input.machineVersion ?? workflow.unitMachine.version;
  return {
    prompt: { kind: 'new', text: input.prompt },
    configurationId: input.configurationId,
    configurationRevisionId: input.configurationRevisionId,
    machineVersion,
    taskState: workflow.taskMachine.initial,
    milestones: (input.milestones ?? []).map((milestone, position) => ({
      id: milestone.id,
      position,
      plan: milestone.plan !== undefined ? { kind: 'new', text: milestone.plan } : null,
      exitCriteria:
        milestone.exitCriteria !== undefined ? { kind: 'new', text: milestone.exitCriteria } : null,
      outline: milestone.outline ?? false,
    })),
    units: (input.units ?? []).map((unit, position) => ({
      id: unit.id,
      position,
      milestoneId: unit.milestoneId ?? null,
      description: { kind: 'new', text: unit.description },
      machineVersion: unit.machineVersion ?? machineVersion,
      state: workflow.unitMachine.initial,
      version: 1,
      checklist: (unit.checklist ?? []).map((item, itemPosition) => {
        const done = item.done ?? false;
        return {
          id: item.id,
          position: itemPosition,
          label: { kind: 'new', text: item.label },
          done,
          completedBy: done ? actorUserId : null,
          completedAt: done ? now : null,
        };
      }),
      conditions: (unit.conditions ?? []).map(condition => ({
        condition: condition.condition,
        workItemId: condition.workItemId,
        state: condition.state,
        ...(condition.taskId !== undefined ? { taskId: condition.taskId } : {}),
      })),
    })),
  };
}

function buildDraftForUpdate(
  previous: KFactoryTaskSnapshot,
  input: UpdateKFactoryTaskInput,
  actorUserId: string,
  now: Date,
  workflow: KFactoryWorkflowDefinition
): DraftTask {
  const machineVersion = input.machineVersion ?? workflow.unitMachine.version;
  const configurationId = input.configurationId ?? previous.configurationId;
  const configurationRevisionId = input.configurationRevisionId ?? previous.configurationRevisionId;
  const previousUnitsById = new Map(previous.units.map(unit => [unit.id, unit]));
  const previousMilestonesById = new Map(
    previous.milestones.map(milestone => [milestone.id, milestone])
  );
  const keptUnitState = (previousState: string | undefined) =>
    previousState !== undefined && workflow.unitMachine.states.includes(previousState)
      ? previousState
      : workflow.unitMachine.initial;
  const keptTaskState = resolveKFactoryTaskMachineState(previous.taskState, workflow);
  const keptUnitVersion = (
    previousUnit: KFactoryTaskSnapshotUnit | undefined,
    nextState: string
  ) => {
    if (!previousUnit) return 1;
    return nextState === previousUnit.state ? previousUnit.version : previousUnit.version + 1;
  };

  return {
    prompt:
      input.prompt !== undefined
        ? {
            kind: 'new',
            text: input.prompt,
            previousContentId: previous.promptContentId,
          }
        : { kind: 'reuse', contentId: previous.promptContentId },
    configurationId,
    configurationRevisionId,
    machineVersion,
    taskState: keptTaskState,
    milestones:
      input.milestones !== undefined
        ? input.milestones.map((milestone, position) => {
            const previousMilestone = previousMilestonesById.get(milestone.id);
            return {
              id: milestone.id,
              position,
              plan:
                milestone.plan !== undefined
                  ? {
                      kind: 'new',
                      text: milestone.plan,
                      ...(previousMilestone?.planContentId
                        ? { previousContentId: previousMilestone.planContentId }
                        : {}),
                    }
                  : null,
              exitCriteria:
                milestone.exitCriteria !== undefined
                  ? {
                      kind: 'new',
                      text: milestone.exitCriteria,
                      ...(previousMilestone?.exitCriteriaContentId
                        ? { previousContentId: previousMilestone.exitCriteriaContentId }
                        : {}),
                    }
                  : null,
              outline: milestone.outline ?? false,
            };
          })
        : previous.milestones.map(milestone => ({
            id: milestone.id,
            position: milestone.position,
            plan:
              milestone.planContentId !== null
                ? { kind: 'reuse', contentId: milestone.planContentId }
                : null,
            exitCriteria:
              milestone.exitCriteriaContentId !== null
                ? { kind: 'reuse', contentId: milestone.exitCriteriaContentId }
                : null,
            outline: milestone.outline,
          })),
    units:
      input.units !== undefined
        ? input.units.map((unit, position) => {
            const previousUnit = previousUnitsById.get(unit.id);
            const previousChecklistById = new Map(
              (previousUnit?.checklist ?? []).map(item => [item.id, item])
            );
            const nextState = keptUnitState(previousUnit?.state);
            return {
              id: unit.id,
              position,
              milestoneId: unit.milestoneId ?? null,
              description: {
                kind: 'new',
                text: unit.description,
                ...(previousUnit ? { previousContentId: previousUnit.descriptionContentId } : {}),
              },
              machineVersion: unit.machineVersion ?? workflow.unitMachine.version,
              state: nextState,
              version: keptUnitVersion(previousUnit, nextState),
              checklist: (unit.checklist ?? []).map((item, itemPosition) => {
                const done = item.done ?? false;
                const previousItem = previousChecklistById.get(item.id);
                const preserveCompletion =
                  done && previousItem?.done === true && previousItem.completedBy !== null;
                return {
                  id: item.id,
                  position: itemPosition,
                  label: {
                    kind: 'new',
                    text: item.label,
                    ...(previousItem ? { previousContentId: previousItem.labelContentId } : {}),
                  },
                  done,
                  completedBy: done
                    ? preserveCompletion
                      ? previousItem.completedBy
                      : actorUserId
                    : null,
                  completedAt: done ? (preserveCompletion ? previousItem.completedAt : now) : null,
                };
              }),
              conditions: (unit.conditions ?? []).map(condition => ({
                condition: condition.condition,
                workItemId: condition.workItemId,
                state: condition.state,
                ...(condition.taskId !== undefined ? { taskId: condition.taskId } : {}),
              })),
            };
          })
        : previous.units.map(unit => {
            const nextState = keptUnitState(unit.state);
            return {
              id: unit.id,
              position: unit.position,
              milestoneId: unit.milestoneId,
              description: { kind: 'reuse', contentId: unit.descriptionContentId },
              machineVersion: workflow.unitMachine.version,
              state: nextState,
              version: keptUnitVersion(unit, nextState),
              checklist: unit.checklist.map(item => ({
                id: item.id,
                position: item.position,
                label: { kind: 'reuse', contentId: item.labelContentId },
                done: item.done,
                completedBy: item.completedBy,
                completedAt: item.completedAt,
              })),
              conditions: unit.conditions.map(condition => ({
                condition: condition.condition,
                workItemId: condition.prerequisiteUnitId,
                state: condition.prerequisiteState,
              })),
            };
          }),
  };
}

type ComparableDraftTextSlot = {
  slot: Extract<TextSlot, { kind: 'new' }>;
  previousContentId: string;
  replace: (slot: TextSlot) => void;
};

function collectComparableDraftTextSlots(draft: DraftTask): ComparableDraftTextSlot[] {
  const slots: ComparableDraftTextSlot[] = [];
  const collect = (slot: TextSlot | null, replace: (slot: TextSlot) => void) => {
    if (slot?.kind !== 'new' || slot.previousContentId === undefined) return;
    slots.push({ slot, previousContentId: slot.previousContentId, replace });
  };
  collect(draft.prompt, slot => {
    draft.prompt = slot;
  });
  draft.milestones.forEach((milestone, index) => {
    collect(milestone.plan, slot => {
      const target = draft.milestones[index];
      if (target) target.plan = slot;
    });
    collect(milestone.exitCriteria, slot => {
      const target = draft.milestones[index];
      if (target) target.exitCriteria = slot;
    });
  });
  draft.units.forEach((unit, unitIndex) => {
    collect(unit.description, slot => {
      const target = draft.units[unitIndex];
      if (target) target.description = slot;
    });
    unit.checklist.forEach((item, itemIndex) => {
      collect(item.label, slot => {
        const target = draft.units[unitIndex]?.checklist[itemIndex];
        if (target) target.label = slot;
      });
    });
  });
  return slots;
}

async function reuseUnchangedDraftTexts(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  draft: DraftTask
): Promise<void> {
  const candidates = collectComparableDraftTextSlots(draft);
  if (candidates.length === 0) return;
  const previousTextById = await loadReadyTaskContentTextsBestEffort(
    db,
    store,
    ownerId,
    candidates.map(candidate => candidate.previousContentId)
  );
  for (const candidate of candidates) {
    if (previousTextById.get(candidate.previousContentId) !== candidate.slot.text) continue;
    candidate.replace({ kind: 'reuse', contentId: candidate.previousContentId });
  }
}

function collectDraftTexts(draft: DraftTask): string[] {
  const texts: string[] = [];
  const collect = (slot: TextSlot | null) => {
    if (slot?.kind === 'new') {
      slot.stagedIndex = texts.length;
      texts.push(slot.text);
    }
  };
  collect(draft.prompt);
  for (const milestone of draft.milestones) {
    collect(milestone.plan);
    collect(milestone.exitCriteria);
  }
  for (const unit of draft.units) {
    collect(unit.description);
    for (const item of unit.checklist) collect(item.label);
  }
  return texts;
}

function resolveDraft(
  draft: DraftTask,
  stagedIds: readonly string[]
): { resolved: ResolvedTask; newContentIds: string[]; reusedContentIds: string[] } {
  const newContentIds: string[] = [];
  const reusedContentIds: string[] = [];
  const resolve = (slot: TextSlot | null): string | null => {
    if (!slot) return null;
    if (slot.kind === 'reuse') {
      reusedContentIds.push(slot.contentId);
      return slot.contentId;
    }
    const id = slot.stagedIndex !== undefined ? stagedIds[slot.stagedIndex] : undefined;
    if (!id) throw new Error('KFactory task content was not staged');
    newContentIds.push(id);
    return id;
  };
  const promptContentId = resolve(draft.prompt);
  if (!promptContentId) throw new Error('KFactory task prompt was not staged');
  const resolved: ResolvedTask = {
    promptContentId,
    configurationId: draft.configurationId,
    configurationRevisionId: draft.configurationRevisionId,
    machineVersion: draft.machineVersion,
    taskState: draft.taskState,
    milestones: draft.milestones.map(milestone => ({
      id: milestone.id,
      position: milestone.position,
      planContentId: resolve(milestone.plan),
      exitCriteriaContentId: resolve(milestone.exitCriteria),
      outline: milestone.outline,
    })),
    units: draft.units.map(unit => {
      const descriptionContentId = resolve(unit.description);
      if (!descriptionContentId) throw new Error('KFactory unit description was not staged');
      return {
        id: unit.id,
        position: unit.position,
        milestoneId: unit.milestoneId,
        descriptionContentId,
        machineVersion: unit.machineVersion,
        state: unit.state,
        version: unit.version,
        checklist: unit.checklist.map(item => {
          const labelContentId = resolve(item.label);
          if (!labelContentId) throw new Error('KFactory checklist label was not staged');
          return {
            id: item.id,
            position: item.position,
            labelContentId,
            done: item.done,
            completedBy: item.completedBy,
            completedAt: item.completedAt,
          };
        }),
        conditions: unit.conditions.map((condition, position) => ({
          position,
          condition: condition.condition,
          prerequisiteUnitId: condition.workItemId,
          prerequisiteState: condition.state,
        })),
      };
    }),
  };
  return { resolved, newContentIds, reusedContentIds };
}

function buildGraph(units: readonly KFactoryTaskUnit[]): KFactoryTaskGraph {
  const unitById = new Map(units.map(unit => [unit.id, unit]));
  const roots: string[] = [];
  const children: Record<string, string[]> = Object.fromEntries(units.map(unit => [unit.id, []]));
  const prerequisites: Record<string, string[]> = {};
  const joins: string[] = [];
  const ready: string[] = [];
  const waiting: Record<string, KFactoryTaskWaitingReason[]> = {};

  for (const unit of units) {
    const prerequisiteIds: string[] = [];
    const reasons: KFactoryTaskWaitingReason[] = [];
    for (const condition of unit.conditions) {
      if (!prerequisiteIds.includes(condition.workItemId)) {
        prerequisiteIds.push(condition.workItemId);
      }
      const prerequisite = unitById.get(condition.workItemId);
      const currentState = prerequisite?.state ?? null;
      if (currentState !== condition.state) {
        reasons.push({
          condition: condition.condition,
          workItemId: condition.workItemId,
          expectedState: condition.state,
          currentState,
          reason: 'work_item_state_unsatisfied',
        });
      }
    }
    prerequisites[unit.id] = prerequisiteIds;
    if (unit.conditions.length === 0) roots.push(unit.id);
    if (prerequisiteIds.length > 1) joins.push(unit.id);
    for (const prerequisiteId of prerequisiteIds) {
      const list = children[prerequisiteId];
      if (list && !list.includes(unit.id)) list.push(unit.id);
    }
    if (reasons.length === 0) ready.push(unit.id);
    else waiting[unit.id] = reasons;
  }

  return { roots, children, prerequisites, joins, ready, waiting };
}

function snapshotToDetailed(
  snapshot: KFactoryTaskSnapshot,
  textById: ReadonlyMap<string, string>
): { prompt: string; milestones: KFactoryTaskMilestone[]; units: KFactoryTaskUnit[] } {
  const text = (contentId: string): string => {
    const value = textById.get(contentId);
    if (value === undefined) throw new Error('KFactory task content is unavailable');
    return value;
  };
  return {
    prompt: text(snapshot.promptContentId),
    milestones: snapshot.milestones.map(milestone => ({
      id: milestone.id,
      position: milestone.position,
      plan: milestone.planContentId ? text(milestone.planContentId) : null,
      exitCriteria: milestone.exitCriteriaContentId ? text(milestone.exitCriteriaContentId) : null,
      outline: milestone.outline,
    })),
    units: snapshot.units.map(unit => ({
      id: unit.id,
      position: unit.position,
      milestoneId: unit.milestoneId,
      description: text(unit.descriptionContentId),
      machineVersion: unit.machineVersion,
      state: unit.state,
      version: unit.version,
      checklist: unit.checklist.map(item => ({
        id: item.id,
        position: item.position,
        label: text(item.labelContentId),
        done: item.done,
        completedBy: item.completedBy,
        completedAt: item.completedAt ? item.completedAt.toISOString() : null,
      })),
      conditions: unit.conditions.map(condition => ({
        condition: condition.condition,
        workItemId: condition.prerequisiteUnitId,
        state: condition.prerequisiteState,
      })),
    })),
  };
}

function collectSnapshotContentIds(snapshot: KFactoryTaskSnapshot): string[] {
  const ids = new Set<string>([snapshot.promptContentId]);
  for (const milestone of snapshot.milestones) {
    if (milestone.planContentId) ids.add(milestone.planContentId);
    if (milestone.exitCriteriaContentId) ids.add(milestone.exitCriteriaContentId);
  }
  for (const unit of snapshot.units) {
    ids.add(unit.descriptionContentId);
    for (const item of unit.checklist) ids.add(item.labelContentId);
  }
  return [...ids];
}

function limitSelectConcurrency(db: KFactoryDatabase, limit: number): KFactoryDatabase {
  let active = 0;
  const waiters: Array<() => void> = [];
  const acquire = () =>
    new Promise<void>(resolve => {
      if (active < limit) {
        active += 1;
        resolve();
      } else {
        waiters.push(resolve);
      }
    });
  const release = () => {
    const next = waiters.shift();
    if (next) next();
    else active -= 1;
  };
  const wrapBuilder = (builder: object): object =>
    new Proxy(builder, {
      get(target, prop) {
        if (prop === 'then') {
          return (
            onFulfilled?: (value: unknown) => unknown,
            onRejected?: (reason: unknown) => unknown
          ) =>
            acquire().then(() =>
              (target as PromiseLike<unknown>).then(
                value => {
                  release();
                  return onFulfilled ? onFulfilled(value) : value;
                },
                reason => {
                  release();
                  if (onRejected) return onRejected(reason);
                  throw reason;
                }
              )
            );
        }
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => wrapBuilder(value.apply(target, args) as object);
      },
    });
  return new Proxy(db as object, {
    get(target, prop) {
      if (prop === 'select') {
        return (...args: unknown[]) => {
          const select = (target as { select: (...selectArgs: unknown[]) => object }).select;
          return wrapBuilder(select.apply(target, args));
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as KFactoryDatabase;
}

export const TASK_CONTENT_READ_CONCURRENCY = 4;
export const TASK_CONTENT_REUSE_FAILURE_BUDGET = 4;

async function loadReadyTaskContentRows(
  db: Pick<KFactoryDatabase, 'select'>,
  ownerId: string,
  contentIds: readonly string[]
): Promise<Array<{ id: string; objectKey: string }>> {
  const rows: Array<{ id: string; objectKey: string }> = [];
  for (const batch of chunkTaskRows([...new Set(contentIds)])) {
    const batchRows = await db
      .select({ id: contentVersions.id, objectKey: contentVersions.objectKey })
      .from(contentVersions)
      .where(
        and(
          inArray(contentVersions.id, batch),
          eq(contentVersions.ownerId, ownerId),
          eq(contentVersions.state, 'ready')
        )
      );
    rows.push(...batchRows);
  }
  return rows;
}

async function loadReadyTaskContentTextsBestEffort(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  contentIds: readonly string[]
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(contentIds)];
  if (uniqueIds.length === 0) return new Map();
  const versions = await loadReadyTaskContentRows(db, ownerId, uniqueIds);
  const entriesById = new Map<string, string>();
  let nextIndex = 0;
  let failures = 0;
  let aborted = false;
  const worker = async () => {
    while (!aborted) {
      const index = nextIndex++;
      if (index >= versions.length) return;
      const version = versions[index];
      if (!version) return;
      try {
        const stream = await store.get(version.objectKey);
        if (!stream) continue;
        entriesById.set(version.id, await new Response(stream).text());
      } catch {
        failures += 1;
        if (failures >= TASK_CONTENT_REUSE_FAILURE_BUDGET) aborted = true;
      }
    }
  };
  const workerCount = Math.min(TASK_CONTENT_READ_CONCURRENCY, versions.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return entriesById;
}

async function loadTaskContentTextsByIds(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  contentIds: readonly string[]
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(contentIds)];
  if (uniqueIds.length === 0) return new Map();
  const versions = await loadReadyTaskContentRows(db, ownerId, uniqueIds);
  if (versions.length !== uniqueIds.length) {
    throw new Error('KFactory task content is unavailable');
  }
  const keyById = new Map(versions.map(version => [version.id, version.objectKey]));
  const items: Array<readonly [string, string]> = uniqueIds.map(id => {
    const objectKey = keyById.get(id);
    if (!objectKey) throw new Error('KFactory task content is unavailable');
    return [id, objectKey] as const;
  });
  return readKFactoryTaskContentTexts(db, store, ownerId, items);
}

async function loadTaskContentTexts(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  snapshot: KFactoryTaskSnapshot
): Promise<Map<string, string>> {
  try {
    return await readKFactoryContentTexts(db, store, ownerId, collectSnapshotContentIds(snapshot));
  } catch (error) {
    if (error instanceof KFactoryContentUnavailableError) {
      throw new Error('KFactory task content is unavailable');
    }
    throw error;
  }
}

async function loadSnapshotRows(
  db: Pick<KFactoryDatabase, 'select'>,
  revision: {
    id: string;
    taskId: string;
    version: number;
    promptContentId: string;
    configurationId: string;
    configurationRevisionId: string;
    machineVersion: number;
    taskState: string;
    createdAt: Date;
  },
  options: { parallel?: boolean } = {}
): Promise<KFactoryTaskSnapshot> {
  const loadMilestoneRows = () =>
    db
      .select({
        id: taskRevisionMilestones.milestoneId,
        position: taskRevisionMilestones.position,
        planContentId: taskRevisionMilestones.planContentId,
        exitCriteriaContentId: taskRevisionMilestones.exitCriteriaContentId,
        outline: taskRevisionMilestones.outline,
      })
      .from(taskRevisionMilestones)
      .where(eq(taskRevisionMilestones.revisionId, revision.id))
      .orderBy(asc(taskRevisionMilestones.position));

  const loadUnitRows = () =>
    db
      .select({
        id: taskRevisionUnits.unitId,
        position: taskRevisionUnits.position,
        milestoneId: taskRevisionUnits.milestoneId,
        descriptionContentId: taskRevisionUnits.descriptionContentId,
        machineVersion: taskRevisionUnits.machineVersion,
        state: taskRevisionUnits.state,
        version: taskRevisionUnits.version,
      })
      .from(taskRevisionUnits)
      .where(eq(taskRevisionUnits.revisionId, revision.id))
      .orderBy(asc(taskRevisionUnits.position));

  const loadConditionRows = () =>
    db
      .select({
        unitId: taskRevisionUnitConditions.unitId,
        position: taskRevisionUnitConditions.position,
        condition: taskRevisionUnitConditions.condition,
        prerequisiteUnitId: taskRevisionUnitConditions.prerequisiteUnitId,
        prerequisiteState: taskRevisionUnitConditions.prerequisiteState,
      })
      .from(taskRevisionUnitConditions)
      .where(eq(taskRevisionUnitConditions.revisionId, revision.id))
      .orderBy(asc(taskRevisionUnitConditions.unitId), asc(taskRevisionUnitConditions.position));

  const loadChecklistRows = () =>
    db
      .select({
        unitId: taskRevisionUnitChecklist.unitId,
        id: taskRevisionUnitChecklist.checklistItemId,
        position: taskRevisionUnitChecklist.position,
        labelContentId: taskRevisionUnitChecklist.labelContentId,
        done: taskRevisionUnitChecklist.done,
        completedBy: taskRevisionUnitChecklist.completedBy,
        completedAt: taskRevisionUnitChecklist.completedAt,
      })
      .from(taskRevisionUnitChecklist)
      .where(eq(taskRevisionUnitChecklist.revisionId, revision.id))
      .orderBy(asc(taskRevisionUnitChecklist.unitId), asc(taskRevisionUnitChecklist.position));

  let milestoneRows: Awaited<ReturnType<typeof loadMilestoneRows>>;
  let unitRows: Awaited<ReturnType<typeof loadUnitRows>>;
  let conditionRows: Awaited<ReturnType<typeof loadConditionRows>>;
  let checklistRows: Awaited<ReturnType<typeof loadChecklistRows>>;
  if (options.parallel) {
    // The KFactory pool has max: 2 connections, so fan out in waves of two to
    // avoid queuing a checkout for connectionTimeoutMillis (2s).
    [milestoneRows, unitRows] = await Promise.all([loadMilestoneRows(), loadUnitRows()]);
    [conditionRows, checklistRows] = await Promise.all([loadConditionRows(), loadChecklistRows()]);
  } else {
    milestoneRows = await loadMilestoneRows();
    unitRows = await loadUnitRows();
    conditionRows = await loadConditionRows();
    checklistRows = await loadChecklistRows();
  }

  const conditionsByUnit = new Map<string, SnapshotCondition[]>();
  for (const row of conditionRows) {
    const list = conditionsByUnit.get(row.unitId) ?? [];
    list.push({
      position: row.position,
      condition: row.condition as typeof KFACTORY_WORK_ITEM_STATE_CONDITION,
      prerequisiteUnitId: row.prerequisiteUnitId,
      prerequisiteState: row.prerequisiteState,
    });
    conditionsByUnit.set(row.unitId, list);
  }
  const checklistByUnit = new Map<string, SnapshotChecklistItem[]>();
  for (const row of checklistRows) {
    const list = checklistByUnit.get(row.unitId) ?? [];
    list.push({
      id: row.id,
      position: row.position,
      labelContentId: row.labelContentId,
      done: row.done,
      completedBy: row.completedBy,
      completedAt: row.completedAt,
    });
    checklistByUnit.set(row.unitId, list);
  }

  return {
    revisionId: revision.id,
    taskId: revision.taskId,
    version: revision.version,
    promptContentId: revision.promptContentId,
    configurationId: revision.configurationId,
    configurationRevisionId: revision.configurationRevisionId,
    machineVersion: revision.machineVersion,
    taskState: revision.taskState,
    createdAt: revision.createdAt,
    milestones: milestoneRows.map(row => ({ ...row })),
    units: unitRows.map(unit => ({
      ...unit,
      conditions: conditionsByUnit.get(unit.id) ?? [],
      checklist: checklistByUnit.get(unit.id) ?? [],
    })),
  };
}

async function loadRevisionSnapshot(
  db: Pick<KFactoryDatabase, 'select'>,
  ownerId: string,
  taskId: string,
  revisionId: string,
  options: { parallel?: boolean } = {}
): Promise<KFactoryTaskSnapshot | null> {
  const [revision] = await db
    .select({
      id: taskRevisions.id,
      taskId: taskRevisions.taskId,
      version: taskRevisions.version,
      promptContentId: taskRevisions.promptContentId,
      configurationId: taskRevisions.configurationId,
      configurationRevisionId: taskRevisions.configurationRevisionId,
      machineVersion: taskRevisions.machineVersion,
      taskState: taskRevisions.taskState,
      createdAt: taskRevisions.createdAt,
    })
    .from(taskRevisions)
    .innerJoin(tasks, eq(tasks.id, taskRevisions.taskId))
    .where(
      and(
        eq(taskRevisions.id, revisionId),
        eq(taskRevisions.taskId, taskId),
        eq(tasks.ownerId, ownerId)
      )
    )
    .limit(1);
  if (!revision) return null;
  return loadSnapshotRows(db, revision, options);
}

type CurrentRevisionRow = {
  id: string;
  taskId: string;
  version: number;
  promptContentId: string;
  configurationId: string;
  configurationRevisionId: string;
  machineVersion: number;
  taskState: string;
  createdAt: Date;
};

type CurrentTaskAndRevision = {
  task: TaskRow;
  revision: CurrentRevisionRow | null;
};

async function loadCurrentTaskAndRevision(
  db: Pick<KFactoryDatabase, 'select'>,
  ownerId: string,
  taskId: string
): Promise<CurrentTaskAndRevision | null> {
  const [row] = await db
    .select({
      ...taskRowSelection,
      revisionId: taskRevisions.id,
      revisionTaskId: taskRevisions.taskId,
      revisionVersion: taskRevisions.version,
      promptContentId: taskRevisions.promptContentId,
      configurationId: taskRevisions.configurationId,
      configurationRevisionId: taskRevisions.configurationRevisionId,
      machineVersion: taskRevisions.machineVersion,
      taskState: taskRevisions.taskState,
      revisionCreatedAt: taskRevisions.createdAt,
    })
    .from(tasks)
    .leftJoin(
      taskRevisions,
      and(eq(taskRevisions.id, tasks.currentRevisionId), eq(taskRevisions.taskId, tasks.id))
    )
    .where(and(eq(tasks.id, taskId), eq(tasks.ownerId, ownerId)))
    .limit(1);
  if (!row) return null;
  const task: TaskRow = {
    id: row.id,
    version: row.version,
    currentRevisionId: row.currentRevisionId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  if (
    row.revisionId === null ||
    row.revisionTaskId === null ||
    row.revisionVersion === null ||
    row.promptContentId === null ||
    row.configurationId === null ||
    row.configurationRevisionId === null ||
    row.machineVersion === null ||
    row.taskState === null ||
    row.revisionCreatedAt === null
  ) {
    return { task, revision: null };
  }
  return {
    task,
    revision: {
      id: row.revisionId,
      taskId: row.revisionTaskId,
      version: row.revisionVersion,
      promptContentId: row.promptContentId,
      configurationId: row.configurationId,
      configurationRevisionId: row.configurationRevisionId,
      machineVersion: row.machineVersion,
      taskState: row.taskState,
      createdAt: row.revisionCreatedAt,
    },
  };
}

export async function loadTaskCurrentState(
  db: Pick<KFactoryDatabase, 'select'>,
  ownerId: string,
  taskId: string
): Promise<CurrentTaskState | null> {
  const [task] = await db
    .select(taskRowSelection)
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.ownerId, ownerId)))
    .limit(1);
  if (!task) return null;
  const snapshot = await loadRevisionSnapshot(db, ownerId, taskId, task.currentRevisionId);
  if (!snapshot) throw new Error('KFactory task revision is unavailable');
  return { task, snapshot };
}

export type KFactoryLockedTaskState = {
  task: {
    id: string;
    version: number;
    currentRevisionId: string;
    createdAt: Date;
    updatedAt: Date;
  };
  snapshot: KFactoryTaskSnapshot;
  workflow: KFactoryWorkflowDefinition;
};

export async function lockKFactoryTaskCurrentState(
  tx: KFactoryTransaction,
  ownerId: string,
  taskId: string
): Promise<KFactoryLockedTaskState | null> {
  const [task] = await tx
    .select(taskRowSelection)
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.ownerId, ownerId)))
    .limit(1)
    .for('update');
  if (!task) return null;
  const snapshot = await loadRevisionSnapshot(tx, ownerId, taskId, task.currentRevisionId);
  if (!snapshot) throw new Error('KFactory task revision is unavailable');
  const workflow = await resolveConfigurationPinWorkflow(
    tx,
    ownerId,
    snapshot.configurationId,
    snapshot.configurationRevisionId
  );
  if (!workflow) throw new Error('KFactory task workflow pin is unavailable');
  return { task, snapshot, workflow };
}

export function resolveKFactoryTaskMachineState(
  taskState: string,
  workflow: KFactoryWorkflowDefinition
): string {
  return workflow.taskMachine.states.includes(taskState) ? taskState : workflow.taskMachine.initial;
}

export async function resolveConfigurationPinWorkflow(
  db: Pick<KFactoryDatabase, 'select'>,
  ownerId: string,
  configurationId: string,
  configurationRevisionId: string
): Promise<KFactoryWorkflowDefinition | null> {
  const [row] = await db
    .select({
      id: configurations.id,
      workflow: configurationRevisions.workflow,
    })
    .from(configurations)
    .innerJoin(
      configurationRevisions,
      eq(configurationRevisions.configurationId, configurations.id)
    )
    .where(
      and(
        eq(configurations.id, configurationId),
        eq(configurations.ownerId, ownerId),
        eq(configurationRevisions.id, configurationRevisionId)
      )
    )
    .limit(1);
  if (!row) return null;
  const workflow =
    row.workflow === null ? null : kfactoryWorkflowDefinitionSchema.parse(row.workflow);
  return resolveKFactoryWorkflowDefinition(workflow);
}

const TASK_INSERT_BATCH_ROWS = 2000;

function chunkTaskRows<T>(rows: readonly T[]): T[][] {
  const batches: T[][] = [];
  for (let index = 0; index < rows.length; index += TASK_INSERT_BATCH_ROWS) {
    batches.push(rows.slice(index, index + TASK_INSERT_BATCH_ROWS));
  }
  return batches;
}

async function insertTaskStructure(
  tx: KFactoryTransaction,
  revisionId: string,
  resolved: ResolvedTask
) {
  for (const batch of chunkTaskRows(resolved.milestones)) {
    await tx.insert(taskRevisionMilestones).values(
      batch.map(milestone => ({
        revisionId,
        milestoneId: milestone.id,
        position: milestone.position,
        planContentId: milestone.planContentId,
        exitCriteriaContentId: milestone.exitCriteriaContentId,
        outline: milestone.outline,
      }))
    );
  }
  if (resolved.units.length > 0) {
    for (const batch of chunkTaskRows(resolved.units)) {
      await tx.insert(taskRevisionUnits).values(
        batch.map(unit => ({
          revisionId,
          unitId: unit.id,
          milestoneId: unit.milestoneId,
          position: unit.position,
          descriptionContentId: unit.descriptionContentId,
          machineVersion: unit.machineVersion,
          state: unit.state,
          version: unit.version,
        }))
      );
    }
    const conditionRows = resolved.units.flatMap(unit =>
      unit.conditions.map(condition => ({
        revisionId,
        unitId: unit.id,
        position: condition.position,
        condition: condition.condition,
        prerequisiteUnitId: condition.prerequisiteUnitId,
        prerequisiteState: condition.prerequisiteState,
      }))
    );
    for (const batch of chunkTaskRows(conditionRows)) {
      await tx.insert(taskRevisionUnitConditions).values(batch);
    }
    const checklistRows = resolved.units.flatMap(unit =>
      unit.checklist.map(item => ({
        revisionId,
        unitId: unit.id,
        checklistItemId: item.id,
        position: item.position,
        labelContentId: item.labelContentId,
        done: item.done,
        completedBy: item.completedBy,
        completedAt: item.completedAt,
      }))
    );
    for (const batch of chunkTaskRows(checklistRows)) {
      await tx.insert(taskRevisionUnitChecklist).values(batch);
    }
  }
}

function normalizeCreateRequest(input: CreateKFactoryTaskInput, defaultMachineVersion: number) {
  const machineVersion = input.machineVersion ?? defaultMachineVersion;
  return {
    configurationId: input.configurationId,
    configurationRevisionId: input.configurationRevisionId,
    prompt: input.prompt,
    machineVersion,
    milestones: (input.milestones ?? []).map(milestone => ({
      id: milestone.id,
      ...(milestone.plan !== undefined ? { plan: milestone.plan } : {}),
      ...(milestone.exitCriteria !== undefined ? { exitCriteria: milestone.exitCriteria } : {}),
      outline: milestone.outline ?? false,
    })),
    units: (input.units ?? []).map(unit => ({
      id: unit.id,
      milestoneId: unit.milestoneId ?? null,
      description: unit.description,
      machineVersion: unit.machineVersion ?? machineVersion,
      checklist: (unit.checklist ?? []).map(item => ({
        id: item.id,
        label: item.label,
        done: item.done ?? false,
      })),
      conditions: (unit.conditions ?? []).map(condition => ({
        condition: condition.condition,
        workItemId: condition.workItemId,
        state: condition.state,
        ...(condition.taskId !== undefined ? { taskId: condition.taskId } : {}),
      })),
    })),
  };
}

function normalizeUpdateRequest(taskId: string, input: UpdateKFactoryTaskInput) {
  return {
    taskId,
    expectedVersion: input.expectedVersion,
    ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
    ...(input.configurationId !== undefined ? { configurationId: input.configurationId } : {}),
    ...(input.configurationRevisionId !== undefined
      ? { configurationRevisionId: input.configurationRevisionId }
      : {}),
    ...(input.machineVersion !== undefined ? { machineVersion: input.machineVersion } : {}),
    ...(input.milestones !== undefined
      ? {
          milestones: input.milestones.map(milestone => ({
            id: milestone.id,
            ...(milestone.plan !== undefined ? { plan: milestone.plan } : {}),
            ...(milestone.exitCriteria !== undefined
              ? { exitCriteria: milestone.exitCriteria }
              : {}),
            outline: milestone.outline ?? false,
          })),
        }
      : {}),
    ...(input.units !== undefined
      ? {
          units: input.units.map(unit => ({
            id: unit.id,
            milestoneId: unit.milestoneId ?? null,
            description: unit.description,
            ...(unit.machineVersion !== undefined ? { machineVersion: unit.machineVersion } : {}),
            checklist: (unit.checklist ?? []).map(item => ({
              id: item.id,
              label: item.label,
              done: item.done ?? false,
            })),
            conditions: (unit.conditions ?? []).map(condition => ({
              condition: condition.condition,
              workItemId: condition.workItemId,
              state: condition.state,
              ...(condition.taskId !== undefined ? { taskId: condition.taskId } : {}),
            })),
          })),
        }
      : {}),
  };
}

export const DEFAULT_KFACTORY_TASK_LIST_LIMIT = 20;
export const MAX_KFACTORY_TASK_LIST_LIMIT = 100;

export class KFactoryTaskCursorError extends Error {
  constructor() {
    super('KFactory task cursor is invalid');
  }
}

export const listKFactoryTasksInputSchema = z.object({
  limit: z.number().int().min(1).max(MAX_KFACTORY_TASK_LIST_LIMIT).optional(),
  cursor: z.string().nullish(),
});
export type ListKFactoryTasksInput = z.infer<typeof listKFactoryTasksInputSchema>;

export type ListKFactoryTasksResult = {
  tasks: KFactoryTaskSummary[];
  nextCursor: string | null;
};

const taskListCursorSchema = z.uuid();

export async function listKFactoryTasks(
  db: KFactoryDatabase,
  ownerId: string,
  input: ListKFactoryTasksInput = {}
): Promise<ListKFactoryTasksResult> {
  const parsedInput = listKFactoryTasksInputSchema.safeParse(input);
  if (!parsedInput.success) throw new Error('KFactory task list input is invalid');
  const hasCursor = parsedInput.data.cursor !== undefined && parsedInput.data.cursor !== null;
  // Callers that omit both pagination parameters keep the legacy complete-list behavior.
  const paginate = parsedInput.data.limit !== undefined || hasCursor;
  const limit = parsedInput.data.limit ?? DEFAULT_KFACTORY_TASK_LIST_LIMIT;

  let cursor: string | undefined;
  if (hasCursor) {
    const parsedCursor = taskListCursorSchema.safeParse(parsedInput.data.cursor);
    if (!parsedCursor.success) throw new KFactoryTaskCursorError();
    const [anchor] = await db
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.id, parsedCursor.data), eq(tasks.ownerId, ownerId)))
      .limit(1);
    if (!anchor) throw new KFactoryTaskCursorError();
    cursor = parsedCursor.data;
  }

  const query = db
    .select(taskSummarySelection)
    .from(tasks)
    .innerJoin(
      taskRevisions,
      and(eq(taskRevisions.id, tasks.currentRevisionId), eq(taskRevisions.taskId, tasks.id))
    )
    .where(
      and(
        eq(tasks.ownerId, ownerId),
        cursor !== undefined
          ? sql`(${tasks.createdAt}, ${tasks.id}) > (
              select anchor.created_at, anchor.id
              from ${tasks} anchor
              where anchor.id = ${cursor} and anchor.owner_id = ${ownerId}
            )`
          : undefined
      )
    )
    .orderBy(asc(tasks.createdAt), asc(tasks.id));
  if (!paginate) {
    const rows = await query;
    return { tasks: rows.map(toSummaryRow), nextCursor: null };
  }
  const rows = await query.limit(limit + 1);
  const page = rows.slice(0, limit);
  const lastTask = page.at(-1);
  return {
    tasks: page.map(toSummaryRow),
    nextCursor: rows.length > limit && lastTask ? lastTask.id : null,
  };
}

export type KFactoryTaskProgress = {
  total: number;
  done: number;
  inProgress: number;
};

export type KFactoryTaskTreeMilestone = {
  id: string;
  title: string;
  progress: KFactoryTaskProgress;
};

export type KFactoryTaskTreeItem = KFactoryTaskSummary & {
  title: string;
  progress: KFactoryTaskProgress;
  milestones: KFactoryTaskTreeMilestone[];
};

function emptyProgress(): KFactoryTaskProgress {
  return { total: 0, done: 0, inProgress: 0 };
}

function accumulateProgress(progress: KFactoryTaskProgress, state: string): void {
  progress.total += 1;
  if (state === 'done') progress.done += 1;
  else if (state === 'in-progress') progress.inProgress += 1;
}

function treeTitle(text: string | undefined, fallback: string): string {
  if (!text) return fallback;
  const line = text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(entry => entry.trim())
    .find(entry => entry.length > 0);
  return line ? line.slice(0, 300) : fallback;
}

async function loadContentTextsByIds(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  ids: string[]
): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  return loadReadyTaskContentTextsBestEffort(db, store, ownerId, unique);
}

export async function listKFactoryTaskTree(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string
) {
  const rows = await db
    .select({
      ...taskSummarySelection,
      promptContentId: taskRevisions.promptContentId,
      milestoneId: taskRevisionMilestones.milestoneId,
      planContentId: taskRevisionMilestones.planContentId,
      exitCriteriaContentId: taskRevisionMilestones.exitCriteriaContentId,
    })
    .from(tasks)
    .innerJoin(
      taskRevisions,
      and(eq(taskRevisions.id, tasks.currentRevisionId), eq(taskRevisions.taskId, tasks.id))
    )
    .leftJoin(taskRevisionMilestones, eq(taskRevisionMilestones.revisionId, taskRevisions.id))
    .where(eq(tasks.ownerId, ownerId))
    .orderBy(desc(tasks.updatedAt), asc(tasks.id), asc(taskRevisionMilestones.position));
  const contentIds: string[] = [];
  for (const row of rows) {
    contentIds.push(row.promptContentId);
    if (row.planContentId) contentIds.push(row.planContentId);
    if (row.exitCriteriaContentId) contentIds.push(row.exitCriteriaContentId);
  }
  const textById = await loadContentTextsByIds(db, store, ownerId, contentIds);
  const unitRows = await db
    .select({
      taskId: tasks.id,
      milestoneId: taskRevisionUnits.milestoneId,
      state: taskRevisionUnits.state,
    })
    .from(tasks)
    .innerJoin(
      taskRevisions,
      and(eq(taskRevisions.id, tasks.currentRevisionId), eq(taskRevisions.taskId, tasks.id))
    )
    .innerJoin(taskRevisionUnits, eq(taskRevisionUnits.revisionId, taskRevisions.id))
    .where(eq(tasks.ownerId, ownerId));
  const taskProgress = new Map<string, KFactoryTaskProgress>();
  const milestoneProgress = new Map<string, KFactoryTaskProgress>();
  for (const row of unitRows) {
    const taskBucket = taskProgress.get(row.taskId) ?? emptyProgress();
    accumulateProgress(taskBucket, row.state);
    taskProgress.set(row.taskId, taskBucket);
    if (row.milestoneId !== null) {
      const key = `${row.taskId}:${row.milestoneId}`;
      const milestoneBucket = milestoneProgress.get(key) ?? emptyProgress();
      accumulateProgress(milestoneBucket, row.state);
      milestoneProgress.set(key, milestoneBucket);
    }
  }
  const tree = new Map<string, KFactoryTaskTreeItem>();
  for (const row of rows) {
    let item = tree.get(row.id);
    if (!item) {
      item = {
        ...toSummary(row),
        title: treeTitle(textById.get(row.promptContentId), 'Untitled task'),
        progress: { ...(taskProgress.get(row.id) ?? emptyProgress()) },
        milestones: [],
      };
      tree.set(row.id, item);
    }
    if (row.milestoneId !== null) {
      const planText = row.planContentId ? textById.get(row.planContentId) : undefined;
      const exitText = row.exitCriteriaContentId
        ? textById.get(row.exitCriteriaContentId)
        : undefined;
      item.milestones.push({
        id: row.milestoneId,
        title: treeTitle(planText, '') || treeTitle(exitText, '') || 'Untitled milestone',
        progress: {
          ...(milestoneProgress.get(`${row.id}:${row.milestoneId}`) ?? emptyProgress()),
        },
      });
    }
  }
  return [...tree.values()];
}

export async function getKFactoryTaskSummary(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string
): Promise<KFactoryTaskSummary | null> {
  const [row] = await db
    .select(taskSummarySelection)
    .from(tasks)
    .innerJoin(
      taskRevisions,
      and(eq(taskRevisions.id, tasks.currentRevisionId), eq(taskRevisions.taskId, tasks.id))
    )
    .where(and(eq(tasks.id, taskId), eq(tasks.ownerId, ownerId)))
    .limit(1);
  return row ? toSummaryRow(row) : null;
}

export async function getKFactoryTask(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  taskId: string
): Promise<KFactoryTask | null> {
  const readDb = limitSelectConcurrency(db, KFACTORY_PG_POOL_MAX);
  const current = await loadCurrentTaskAndRevision(readDb, ownerId, taskId);
  if (!current) return null;
  const revision = current.revision;
  if (!revision) throw new Error('KFactory task revision is unavailable');
  const [snapshot, revisionRows, workflow] = await Promise.all([
    loadSnapshotRows(readDb, revision, { parallel: true }),
    readDb
      .select({
        id: taskRevisions.id,
        version: taskRevisions.version,
        configurationId: taskRevisions.configurationId,
        configurationRevisionId: taskRevisions.configurationRevisionId,
        machineVersion: taskRevisions.machineVersion,
        createdAt: taskRevisions.createdAt,
      })
      .from(taskRevisions)
      .where(eq(taskRevisions.taskId, taskId))
      .orderBy(asc(taskRevisions.version)),
    resolveConfigurationPinWorkflow(
      readDb,
      ownerId,
      revision.configurationId,
      revision.configurationRevisionId
    ),
  ]);
  if (!workflow) throw new Error('KFactory task workflow pin is unavailable');
  const textById = await loadTaskContentTexts(readDb, store, ownerId, snapshot);
  const detailed = snapshotToDetailed(snapshot, textById);
  const summary = toSummary({
    ...current.task,
    configurationId: snapshot.configurationId,
    configurationRevisionId: snapshot.configurationRevisionId,
    machineVersion: snapshot.machineVersion,
  });
  return {
    ...summary,
    revisions: revisionRows.map(row => ({
      id: row.id,
      version: row.version,
      configurationId: row.configurationId,
      configurationRevisionId: row.configurationRevisionId,
      machineVersion: row.machineVersion,
      createdAt: row.createdAt.toISOString(),
    })),
    taskMachineVersion: workflow.taskMachine.version,
    state: resolveKFactoryTaskMachineState(snapshot.taskState, workflow),
    prompt: detailed.prompt,
    milestones: detailed.milestones,
    units: detailed.units,
    graph: buildGraph(detailed.units),
  };
}

export async function readKFactoryTaskRevision(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  taskId: string,
  revisionId: string
): Promise<KFactoryTaskRevision | null> {
  const snapshot = await loadRevisionSnapshot(db, ownerId, taskId, revisionId, {
    parallel: true,
  });
  if (!snapshot) return null;
  const workflow = await resolveConfigurationPinWorkflow(
    db,
    ownerId,
    snapshot.configurationId,
    snapshot.configurationRevisionId
  );
  if (!workflow) throw new Error('KFactory task workflow pin is unavailable');
  const textById = await loadTaskContentTextsByIds(
    db,
    store,
    ownerId,
    collectSnapshotContentIds(snapshot)
  );
  const detailed = snapshotToDetailed(snapshot, textById);
  return {
    id: snapshot.revisionId,
    taskId: snapshot.taskId,
    version: snapshot.version,
    configurationId: snapshot.configurationId,
    configurationRevisionId: snapshot.configurationRevisionId,
    machineVersion: snapshot.machineVersion,
    taskMachineVersion: workflow.taskMachine.version,
    state: resolveKFactoryTaskMachineState(snapshot.taskState, workflow),
    createdAt: snapshot.createdAt.toISOString(),
    prompt: detailed.prompt,
    milestones: detailed.milestones,
    units: detailed.units,
    graph: buildGraph(detailed.units),
  };
}

export class KFactoryTaskTransitionStaleError extends Error {
  constructor() {
    super('KFactory task transition version is stale');
  }
}

export async function appendKFactoryTaskTransitionRevision(
  tx: KFactoryTransaction,
  input: {
    ownerId: string;
    taskId: string;
    expectedVersion: number;
    snapshot: KFactoryTaskSnapshot;
    taskState: string;
    unitChange?: { unitId: string; state: string; version: number };
  }
): Promise<{ revisionId: string; version: number }> {
  const nextVersion = input.expectedVersion + 1;
  const revisionId = randomUUID();
  const resolved: ResolvedTask = {
    promptContentId: input.snapshot.promptContentId,
    configurationId: input.snapshot.configurationId,
    configurationRevisionId: input.snapshot.configurationRevisionId,
    machineVersion: input.snapshot.machineVersion,
    taskState: input.taskState,
    milestones: input.snapshot.milestones.map(milestone => ({
      id: milestone.id,
      position: milestone.position,
      planContentId: milestone.planContentId,
      exitCriteriaContentId: milestone.exitCriteriaContentId,
      outline: milestone.outline,
    })),
    units: input.snapshot.units.map(unit => {
      const changed = input.unitChange?.unitId === unit.id;
      return {
        id: unit.id,
        position: unit.position,
        milestoneId: unit.milestoneId,
        descriptionContentId: unit.descriptionContentId,
        machineVersion: unit.machineVersion,
        state: changed ? (input.unitChange?.state ?? unit.state) : unit.state,
        version: changed ? (input.unitChange?.version ?? unit.version) : unit.version,
        checklist: unit.checklist.map(item => ({
          id: item.id,
          position: item.position,
          labelContentId: item.labelContentId,
          done: item.done,
          completedBy: item.completedBy,
          completedAt: item.completedAt,
        })),
        conditions: unit.conditions.map(condition => ({
          position: condition.position,
          condition: condition.condition,
          prerequisiteUnitId: condition.prerequisiteUnitId,
          prerequisiteState: condition.prerequisiteState,
        })),
      };
    }),
  };
  const [updated] = await tx
    .update(tasks)
    .set({
      version: nextVersion,
      currentRevisionId: revisionId,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(tasks.id, input.taskId),
        eq(tasks.ownerId, input.ownerId),
        eq(tasks.version, input.expectedVersion)
      )
    )
    .returning(taskRowSelection);
  if (!updated) throw new KFactoryTaskTransitionStaleError();
  await tx.insert(taskRevisions).values({
    id: revisionId,
    taskId: input.taskId,
    version: nextVersion,
    promptContentId: resolved.promptContentId,
    configurationId: resolved.configurationId,
    configurationRevisionId: resolved.configurationRevisionId,
    machineVersion: resolved.machineVersion,
    taskState: resolved.taskState,
  });
  await insertTaskStructure(tx, revisionId, resolved);
  return { revisionId, version: nextVersion };
}

export async function createKFactoryTask(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  input: {
    ownerId: string;
    actorUserId?: string;
    idempotencyKey: string;
    input: CreateKFactoryTaskInput;
  }
): Promise<CreateKFactoryTaskResult> {
  const actorUserId = resolveKFactoryActorUserId(input);
  const workflow = await resolveConfigurationPinWorkflow(
    db,
    input.ownerId,
    input.input.configurationId,
    input.input.configurationRevisionId
  );
  if (!workflow) return { status: 'invalid_request' };

  const request = normalizeCreateRequest(input.input, workflow.unitMachine.version);
  const scope = 'tasks.create';
  const idempotency = {
    db,
    ownerId: input.ownerId,
    actorId: actorUserId,
    scope,
    key: input.idempotencyKey,
    request,
    storedResponseSchema: kfactoryTaskSummarySchema,
  };
  const preflight = await checkKFactoryIdempotentWrite(idempotency);
  if (preflight.status === 'replayed') return preflight;
  if (preflight.status === 'conflict') return preflight;

  const draft = buildDraftForCreate(input.input, actorUserId, new Date(), workflow);
  if (!validateDraftStructure(draft, { taskId: null, workflow })) {
    return { status: 'invalid_request' };
  }

  const stagedIds = await stageKFactoryContentBatch(
    db,
    store,
    input.ownerId,
    collectDraftTexts(draft)
  );
  const { resolved, newContentIds, reusedContentIds } = resolveDraft(draft, stagedIds);
  const uniqueNewContentIds = [...new Set(newContentIds)];
  const uniqueReusedContentIds = [...new Set(reusedContentIds)];

  try {
    const result = await runKFactoryIdempotentWrite({
      ...idempotency,
      responseSchema: kfactoryTaskSummarySchema,
      write: async tx => {
        const taskId = randomUUID();
        const revisionId = randomUUID();
        await publishKFactoryContentBatch(tx, input.ownerId, uniqueNewContentIds);
        await assertKFactoryContentReadyBatch(tx, input.ownerId, uniqueReusedContentIds);
        const [task] = await tx
          .insert(tasks)
          .values({
            id: taskId,
            ownerId: input.ownerId,
            version: 1,
            currentRevisionId: revisionId,
          })
          .returning(taskRowSelection);
        if (!task) throw new Error('KFactory task was not created');
        await tx.insert(taskRevisions).values({
          id: revisionId,
          taskId,
          version: 1,
          promptContentId: resolved.promptContentId,
          configurationId: resolved.configurationId,
          configurationRevisionId: resolved.configurationRevisionId,
          machineVersion: resolved.machineVersion,
          taskState: resolved.taskState,
        });
        await insertTaskStructure(tx, revisionId, resolved);
        await appendKFactoryJournalEntry(tx, {
          ownerId: input.ownerId,
          actor: { kind: 'user', userId: actorUserId },
          action: 'create_task',
          target: `task:${taskId}`,
          outcome: 'accepted',
          taskId,
          taskRevisionId: revisionId,
          version: 1,
        });
        return toSummary({
          ...task,
          configurationId: resolved.configurationId,
          configurationRevisionId: resolved.configurationRevisionId,
          machineVersion: resolved.machineVersion,
        });
      },
    });
    if (result.status !== 'applied') {
      await discardPendingKFactoryContent(db, store, input.ownerId, uniqueNewContentIds);
    }
    return result;
  } catch (error) {
    await discardPendingKFactoryContent(db, store, input.ownerId, uniqueNewContentIds);
    throw error;
  }
}

function collectPreviewContentIds(snapshot: KFactoryTaskSnapshot, draft: DraftTask): string[] {
  const contentIds = new Set<string>();
  const addComparison = (oldContentId: string | null, slot: TextSlot | null) => {
    if (!slot) return;
    if (slot.kind === 'new') {
      if (oldContentId !== null) contentIds.add(oldContentId);
      return;
    }
    if (oldContentId !== null && oldContentId !== slot.contentId) {
      contentIds.add(oldContentId);
      contentIds.add(slot.contentId);
    }
  };

  addComparison(snapshot.promptContentId, draft.prompt);
  const previousMilestones = new Map(
    snapshot.milestones.map(milestone => [milestone.id, milestone])
  );
  for (const milestone of draft.milestones) {
    const previous = previousMilestones.get(milestone.id);
    if (!previous) continue;
    addComparison(previous.planContentId, milestone.plan);
    addComparison(previous.exitCriteriaContentId, milestone.exitCriteria);
  }
  const previousUnits = new Map(snapshot.units.map(unit => [unit.id, unit]));
  for (const unit of draft.units) {
    const previous = previousUnits.get(unit.id);
    if (!previous) continue;
    addComparison(previous.descriptionContentId, unit.description);
    const previousChecklist = new Map(previous.checklist.map(item => [item.id, item] as const));
    for (const item of unit.checklist) {
      const previousItem = previousChecklist.get(item.id);
      if (!previousItem) continue;
      addComparison(previousItem.labelContentId, item.label);
    }
  }
  return [...contentIds];
}

function buildPreviewDetails(
  snapshot: KFactoryTaskSnapshot,
  draft: DraftTask,
  textById: ReadonlyMap<string, string>
): {
  previous: { prompt: string; milestones: KFactoryTaskMilestone[]; units: KFactoryTaskUnit[] };
  proposed: { prompt: string; milestones: KFactoryTaskMilestone[]; units: KFactoryTaskUnit[] };
} {
  const text = (contentId: string): string => {
    const value = textById.get(contentId);
    if (value === undefined) throw new Error('KFactory task content is unavailable');
    return value;
  };
  const requireText = (value: string | null): string => {
    if (value === null) throw new Error('KFactory task content is unavailable');
    return value;
  };
  const compare = (
    oldContentId: string | null,
    slot: TextSlot | null
  ): { previous: string | null; proposed: string | null } => {
    if (!slot) {
      return { previous: oldContentId === null ? null : oldContentId, proposed: null };
    }
    if (slot.kind === 'new') {
      return {
        previous: oldContentId === null ? null : text(oldContentId),
        proposed: slot.text,
      };
    }
    if (oldContentId === slot.contentId) {
      return { previous: slot.contentId, proposed: slot.contentId };
    }
    if (oldContentId === null) {
      return { previous: null, proposed: slot.contentId };
    }
    return { previous: text(oldContentId), proposed: text(slot.contentId) };
  };
  const slotText = (slot: TextSlot | null): string | null => {
    if (!slot) return null;
    return slot.kind === 'new' ? slot.text : slot.contentId;
  };

  const prompt = compare(snapshot.promptContentId, draft.prompt);
  const previousMilestoneById = new Map(
    snapshot.milestones.map(milestone => [milestone.id, milestone] as const)
  );
  const draftMilestoneById = new Map(
    draft.milestones.map(milestone => [milestone.id, milestone] as const)
  );
  const previousUnitById = new Map(snapshot.units.map(unit => [unit.id, unit] as const));
  const draftUnitById = new Map(draft.units.map(unit => [unit.id, unit] as const));

  const previousMilestones = snapshot.milestones.map(milestone => {
    const draftMilestone = draftMilestoneById.get(milestone.id);
    const plan = draftMilestone
      ? compare(milestone.planContentId, draftMilestone.plan)
      : { previous: milestone.planContentId };
    const exitCriteria = draftMilestone
      ? compare(milestone.exitCriteriaContentId, draftMilestone.exitCriteria)
      : { previous: milestone.exitCriteriaContentId };
    return {
      id: milestone.id,
      position: milestone.position,
      plan: plan.previous,
      exitCriteria: exitCriteria.previous,
      outline: milestone.outline,
    };
  });
  const proposedMilestones = draft.milestones.map(milestone => {
    const previousMilestone = previousMilestoneById.get(milestone.id);
    if (!previousMilestone) {
      return {
        id: milestone.id,
        position: milestone.position,
        plan: slotText(milestone.plan),
        exitCriteria: slotText(milestone.exitCriteria),
        outline: milestone.outline,
      };
    }
    const plan = compare(previousMilestone.planContentId, milestone.plan);
    const exitCriteria = compare(previousMilestone.exitCriteriaContentId, milestone.exitCriteria);
    return {
      id: milestone.id,
      position: milestone.position,
      plan: plan.proposed,
      exitCriteria: exitCriteria.proposed,
      outline: milestone.outline,
    };
  });

  const previousUnits = snapshot.units.map(unit => {
    const draftUnit = draftUnitById.get(unit.id);
    if (!draftUnit) {
      return {
        id: unit.id,
        position: unit.position,
        milestoneId: unit.milestoneId,
        description: unit.descriptionContentId,
        machineVersion: unit.machineVersion,
        state: unit.state,
        version: unit.version,
        checklist: unit.checklist.map(item => ({
          id: item.id,
          position: item.position,
          label: item.labelContentId,
          done: item.done,
          completedBy: item.completedBy,
          completedAt: item.completedAt ? item.completedAt.toISOString() : null,
        })),
        conditions: unit.conditions.map(condition => ({
          condition: condition.condition,
          workItemId: condition.prerequisiteUnitId,
          state: condition.prerequisiteState,
        })),
      };
    }
    const description = compare(unit.descriptionContentId, draftUnit.description);
    const draftChecklist = new Map(draftUnit.checklist.map(item => [item.id, item] as const));
    return {
      id: unit.id,
      position: unit.position,
      milestoneId: unit.milestoneId,
      description: requireText(description.previous),
      machineVersion: unit.machineVersion,
      state: unit.state,
      version: unit.version,
      checklist: unit.checklist.map(item => {
        const draftItem = draftChecklist.get(item.id);
        const label = draftItem
          ? compare(item.labelContentId, draftItem.label)
          : { previous: item.labelContentId };
        return {
          id: item.id,
          position: item.position,
          label: requireText(label.previous),
          done: item.done,
          completedBy: item.completedBy,
          completedAt: item.completedAt ? item.completedAt.toISOString() : null,
        };
      }),
      conditions: unit.conditions.map(condition => ({
        condition: condition.condition,
        workItemId: condition.prerequisiteUnitId,
        state: condition.prerequisiteState,
      })),
    };
  });
  const proposedUnits = draft.units.map(unit => {
    const previousUnit = previousUnitById.get(unit.id);
    if (!previousUnit) {
      return {
        id: unit.id,
        position: unit.position,
        milestoneId: unit.milestoneId,
        description: requireText(slotText(unit.description)),
        machineVersion: unit.machineVersion,
        state: unit.state,
        version: unit.version,
        checklist: unit.checklist.map(item => ({
          id: item.id,
          position: item.position,
          label: requireText(slotText(item.label)),
          done: item.done,
          completedBy: item.completedBy,
          completedAt: item.completedAt ? item.completedAt.toISOString() : null,
        })),
        conditions: unit.conditions.map(condition => ({
          condition: condition.condition,
          workItemId: condition.workItemId,
          state: condition.state,
        })),
      };
    }
    const description = compare(previousUnit.descriptionContentId, unit.description);
    const previousChecklist = new Map(previousUnit.checklist.map(item => [item.id, item] as const));
    return {
      id: unit.id,
      position: unit.position,
      milestoneId: unit.milestoneId,
      description: requireText(description.proposed),
      machineVersion: unit.machineVersion,
      state: unit.state,
      version: unit.version,
      checklist: unit.checklist.map(item => {
        const previousItem = previousChecklist.get(item.id);
        const label = previousItem
          ? compare(previousItem.labelContentId, item.label)
          : { proposed: slotText(item.label) };
        return {
          id: item.id,
          position: item.position,
          label: requireText(label.proposed),
          done: item.done,
          completedBy: item.completedBy,
          completedAt: item.completedAt ? item.completedAt.toISOString() : null,
        };
      }),
      conditions: unit.conditions.map(condition => ({
        condition: condition.condition,
        workItemId: condition.workItemId,
        state: condition.state,
      })),
    };
  });

  return {
    previous: {
      prompt: requireText(prompt.previous),
      milestones: previousMilestones,
      units: previousUnits,
    },
    proposed: {
      prompt: requireText(prompt.proposed),
      milestones: proposedMilestones,
      units: proposedUnits,
    },
  };
}

export async function previewKFactoryTask(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  input: {
    ownerId: string;
    actorUserId?: string;
    taskId: string;
    input: UpdateKFactoryTaskInput;
  }
): Promise<PreviewKFactoryTaskResult> {
  const actorUserId = resolveKFactoryActorUserId(input);
  const current = await loadTaskCurrentState(db, input.ownerId, input.taskId);
  if (!current) return { status: 'not_found' };
  if (current.task.version !== input.input.expectedVersion) {
    return { status: 'stale_version' };
  }

  const workflow = await resolveConfigurationPinWorkflow(
    db,
    input.ownerId,
    input.input.configurationId ?? current.snapshot.configurationId,
    input.input.configurationRevisionId ?? current.snapshot.configurationRevisionId
  );
  if (!workflow) return { status: 'invalid_request' };
  const draft = buildDraftForUpdate(
    current.snapshot,
    input.input,
    actorUserId,
    new Date(),
    workflow
  );
  if (!validateDraftStructure(draft, { taskId: input.taskId, workflow })) {
    return { status: 'invalid_request' };
  }

  const previewTextById = await loadTaskContentTextsByIds(
    db,
    store,
    input.ownerId,
    collectPreviewContentIds(current.snapshot, draft)
  );
  const { previous, proposed } = buildPreviewDetails(current.snapshot, draft, previewTextById);
  const changes = diffTaskSnapshots(current.snapshot, previous, draft, proposed);
  return {
    status: 'preview',
    preview: {
      taskId: input.taskId,
      currentVersion: current.task.version,
      proposedVersion: current.task.version + 1,
      changed: changes.length > 0,
      changes,
      graph: buildGraph(proposed.units),
    },
  };
}

function sameConditions(
  left: readonly KFactoryTaskCondition[],
  right: readonly KFactoryTaskCondition[]
) {
  if (left.length !== right.length) return false;
  return left.every((condition, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      other.condition === condition.condition &&
      other.workItemId === condition.workItemId &&
      other.state === condition.state
    );
  });
}

function diffTaskSnapshots(
  previousSnapshot: KFactoryTaskSnapshot,
  previous: {
    prompt: string;
    milestones: readonly KFactoryTaskMilestone[];
    units: readonly KFactoryTaskUnit[];
  },
  draft: DraftTask,
  proposed: {
    prompt: string;
    milestones: readonly KFactoryTaskMilestone[];
    units: readonly KFactoryTaskUnit[];
  }
): KFactoryTaskChange[] {
  const changes: KFactoryTaskChange[] = [];
  if (previous.prompt !== proposed.prompt) {
    changes.push({ kind: 'prompt', action: 'updated' });
  }
  if (
    previousSnapshot.configurationId !== draft.configurationId ||
    previousSnapshot.configurationRevisionId !== draft.configurationRevisionId
  ) {
    changes.push({
      kind: 'configuration_pin',
      action: 'updated',
      configurationId: draft.configurationId,
      configurationRevisionId: draft.configurationRevisionId,
    });
  }
  if (previousSnapshot.machineVersion !== draft.machineVersion) {
    changes.push({
      kind: 'machine_version',
      action: 'updated',
      from: previousSnapshot.machineVersion,
      to: draft.machineVersion,
    });
  }
  if (previousSnapshot.taskState !== draft.taskState) {
    changes.push({
      kind: 'task_state',
      action: 'updated',
      from: previousSnapshot.taskState,
      to: draft.taskState,
    });
  }

  const previousMilestones = new Map(previous.milestones.map(item => [item.id, item]));
  const proposedMilestones = new Map(proposed.milestones.map(item => [item.id, item]));
  for (const milestone of proposed.milestones) {
    const old = previousMilestones.get(milestone.id);
    if (!old) {
      changes.push({ kind: 'milestone', id: milestone.id, action: 'added' });
      continue;
    }
    const fields: string[] = [];
    if (old.position !== milestone.position) fields.push('position');
    if (old.plan !== milestone.plan) fields.push('plan');
    if (old.exitCriteria !== milestone.exitCriteria) fields.push('exitCriteria');
    if (old.outline !== milestone.outline) fields.push('outline');
    if (fields.length > 0) {
      changes.push({ kind: 'milestone', id: milestone.id, action: 'updated', fields });
    }
  }
  for (const milestone of previous.milestones) {
    if (!proposedMilestones.has(milestone.id)) {
      changes.push({ kind: 'milestone', id: milestone.id, action: 'removed' });
    }
  }

  const previousUnits = new Map(previous.units.map(item => [item.id, item]));
  const proposedUnits = new Map(proposed.units.map(item => [item.id, item]));
  for (const unit of proposed.units) {
    const old = previousUnits.get(unit.id);
    if (!old) {
      changes.push({ kind: 'unit', id: unit.id, action: 'added' });
      for (const item of unit.checklist) {
        changes.push({ kind: 'checklist', unitId: unit.id, id: item.id, action: 'added' });
      }
      for (const condition of unit.conditions) {
        changes.push({
          kind: 'condition',
          unitId: unit.id,
          condition: condition.condition,
          workItemId: condition.workItemId,
          state: condition.state,
          action: 'added',
        });
      }
      continue;
    }
    const fields: string[] = [];
    if (old.position !== unit.position) fields.push('position');
    if (old.milestoneId !== unit.milestoneId) fields.push('milestoneId');
    if (old.description !== unit.description) fields.push('description');
    if (old.machineVersion !== unit.machineVersion) fields.push('machineVersion');
    if (old.state !== unit.state) fields.push('state');
    if (!sameConditions(old.conditions, unit.conditions)) fields.push('conditions');
    if (fields.length > 0) {
      changes.push({ kind: 'unit', id: unit.id, action: 'updated', fields });
    }

    const oldChecklist = new Map(old.checklist.map(item => [item.id, item]));
    const newChecklist = new Map(unit.checklist.map(item => [item.id, item]));
    for (const item of unit.checklist) {
      const oldItem = oldChecklist.get(item.id);
      if (!oldItem) {
        changes.push({ kind: 'checklist', unitId: unit.id, id: item.id, action: 'added' });
        continue;
      }
      const itemFields: string[] = [];
      if (oldItem.position !== item.position) itemFields.push('position');
      if (oldItem.label !== item.label) itemFields.push('label');
      if (oldItem.done !== item.done) itemFields.push('done');
      if (oldItem.completedBy !== item.completedBy) itemFields.push('completedBy');
      if (oldItem.completedAt !== item.completedAt) itemFields.push('completedAt');
      if (itemFields.length > 0) {
        changes.push({
          kind: 'checklist',
          unitId: unit.id,
          id: item.id,
          action: 'updated',
          fields: itemFields,
        });
      }
    }
    for (const item of old.checklist) {
      if (!newChecklist.has(item.id)) {
        changes.push({ kind: 'checklist', unitId: unit.id, id: item.id, action: 'removed' });
      }
    }

    if (!sameConditions(old.conditions, unit.conditions)) {
      const conditionKey = (condition: KFactoryTaskCondition) =>
        `${condition.condition}:${condition.workItemId}:${condition.state}`;
      const oldConditions = new Map(old.conditions.map(item => [conditionKey(item), item]));
      const newConditions = new Map(unit.conditions.map(item => [conditionKey(item), item]));
      for (const condition of unit.conditions) {
        if (!oldConditions.has(conditionKey(condition))) {
          changes.push({
            kind: 'condition',
            unitId: unit.id,
            condition: condition.condition,
            workItemId: condition.workItemId,
            state: condition.state,
            action: 'added',
          });
        }
      }
      for (const condition of old.conditions) {
        if (!newConditions.has(conditionKey(condition))) {
          changes.push({
            kind: 'condition',
            unitId: unit.id,
            condition: condition.condition,
            workItemId: condition.workItemId,
            state: condition.state,
            action: 'removed',
          });
        }
      }
    }
  }
  for (const unit of previous.units) {
    if (!proposedUnits.has(unit.id)) {
      changes.push({ kind: 'unit', id: unit.id, action: 'removed' });
      for (const item of unit.checklist) {
        changes.push({ kind: 'checklist', unitId: unit.id, id: item.id, action: 'removed' });
      }
      for (const condition of unit.conditions) {
        changes.push({
          kind: 'condition',
          unitId: unit.id,
          condition: condition.condition,
          workItemId: condition.workItemId,
          state: condition.state,
          action: 'removed',
        });
      }
    }
  }
  return changes;
}

export async function reviseKFactoryTask(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  input: {
    ownerId: string;
    actorUserId?: string;
    taskId: string;
    idempotencyKey: string;
    input: UpdateKFactoryTaskInput;
  }
): Promise<ReviseKFactoryTaskResult> {
  const actorUserId = resolveKFactoryActorUserId(input);
  const request = normalizeUpdateRequest(input.taskId, input.input);
  const scope = 'tasks.revise';
  const idempotency = {
    db,
    ownerId: input.ownerId,
    actorId: actorUserId,
    scope,
    key: input.idempotencyKey,
    request,
    storedResponseSchema: kfactoryTaskSummarySchema,
  };
  const preflight = await checkKFactoryIdempotentWrite(idempotency);
  if (preflight.status === 'replayed') return preflight;
  if (preflight.status === 'conflict') return preflight;

  const current = await loadTaskCurrentState(db, input.ownerId, input.taskId);
  if (!current) return { status: 'not_found' };
  if (current.task.version !== input.input.expectedVersion) {
    const recheck = await checkKFactoryIdempotentWrite(idempotency);
    if (recheck.status === 'replayed') return recheck;
    if (recheck.status === 'conflict') return recheck;
    return { status: 'stale_version' };
  }

  const now = new Date();
  const workflow = await resolveConfigurationPinWorkflow(
    db,
    input.ownerId,
    input.input.configurationId ?? current.snapshot.configurationId,
    input.input.configurationRevisionId ?? current.snapshot.configurationRevisionId
  );
  if (!workflow) return { status: 'invalid_request' };
  const draft = buildDraftForUpdate(current.snapshot, input.input, actorUserId, now, workflow);
  if (!validateDraftStructure(draft, { taskId: input.taskId, workflow })) {
    return { status: 'invalid_request' };
  }
  await reuseUnchangedDraftTexts(db, store, input.ownerId, draft);

  const stagedIds = await stageKFactoryContentBatch(
    db,
    store,
    input.ownerId,
    collectDraftTexts(draft)
  );
  const { resolved, newContentIds, reusedContentIds } = resolveDraft(draft, stagedIds);
  const uniqueNewContentIds = [...new Set(newContentIds)];
  const uniqueReusedContentIds = [...new Set(reusedContentIds)];

  try {
    const result = await runKFactoryIdempotentWrite({
      ...idempotency,
      responseSchema: kfactoryTaskSummarySchema,
      write: async tx => {
        const nextVersion = input.input.expectedVersion + 1;
        const revisionId = randomUUID();
        const [updated] = await tx
          .update(tasks)
          .set({
            version: nextVersion,
            currentRevisionId: revisionId,
            updatedAt: now,
          })
          .where(
            and(
              eq(tasks.id, input.taskId),
              eq(tasks.ownerId, input.ownerId),
              eq(tasks.version, input.input.expectedVersion)
            )
          )
          .returning(taskRowSelection);
        if (!updated) throw new KFactoryTaskStaleError();

        await publishKFactoryContentBatch(tx, input.ownerId, uniqueNewContentIds);
        await assertKFactoryContentReadyBatch(tx, input.ownerId, uniqueReusedContentIds);
        await tx.insert(taskRevisions).values({
          id: revisionId,
          taskId: input.taskId,
          version: nextVersion,
          promptContentId: resolved.promptContentId,
          configurationId: resolved.configurationId,
          configurationRevisionId: resolved.configurationRevisionId,
          machineVersion: resolved.machineVersion,
          taskState: resolved.taskState,
        });
        await insertTaskStructure(tx, revisionId, resolved);
        await appendKFactoryJournalEntry(tx, {
          ownerId: input.ownerId,
          actor: { kind: 'user', userId: actorUserId },
          action: 'revise_task',
          target: `task:${input.taskId}`,
          outcome: 'accepted',
          taskId: input.taskId,
          taskRevisionId: revisionId,
          version: nextVersion,
        });
        return toSummary({
          ...updated,
          configurationId: resolved.configurationId,
          configurationRevisionId: resolved.configurationRevisionId,
          machineVersion: resolved.machineVersion,
        });
      },
    });
    if (result.status !== 'applied') {
      await discardPendingKFactoryContent(db, store, input.ownerId, uniqueNewContentIds);
    }
    return result;
  } catch (error) {
    await discardPendingKFactoryContent(db, store, input.ownerId, uniqueNewContentIds);
    if (error instanceof KFactoryTaskStaleError) return { status: 'stale_version' };
    throw error;
  }
}
