import { and, eq, inArray } from 'drizzle-orm';
import type { KFactoryDatabase, KFactoryTransaction } from './database';
import {
  configurationRevisions,
  configurations,
  taskRevisionUnits,
  taskRevisions,
  tasks,
} from './schema';
import { resolveConfigurationPinWorkflow } from './tasks';
import {
  kfactoryWorkflowDefinitionSchema,
  resolveKFactoryWorkflowDefinition,
  type KFactoryWorkflowDefinition,
} from './workflows';

export type KFactoryTaskContext = {
  taskId: string;
  currentRevisionId: string;
  unitIds: Set<string>;
  workflow: KFactoryWorkflowDefinition;
};

export type KFactoryLockedTaskRow = {
  version: number;
  currentRevisionId: string;
};

export type KFactoryTaskWorkflowPin = {
  currentRevisionId: string;
  workflow: KFactoryWorkflowDefinition;
};

function parseConfigurationRevisionWorkflow(
  workflow: KFactoryWorkflowDefinition | null
): KFactoryWorkflowDefinition {
  const parsed = workflow === null ? null : kfactoryWorkflowDefinitionSchema.parse(workflow);
  return resolveKFactoryWorkflowDefinition(parsed);
}

export type KFactoryTaskRevisionContext = {
  taskId: string;
  currentRevisionId: string;
};

type TaskContextReader = Pick<KFactoryDatabase, 'select'>;

export async function loadKFactoryTaskRevisionContext(
  db: TaskContextReader,
  ownerId: string,
  taskId: string
): Promise<KFactoryTaskRevisionContext | null> {
  const [row] = await db
    .select({
      id: tasks.id,
      currentRevisionId: tasks.currentRevisionId,
    })
    .from(tasks)
    .innerJoin(
      taskRevisions,
      and(eq(taskRevisions.id, tasks.currentRevisionId), eq(taskRevisions.taskId, tasks.id))
    )
    .where(and(eq(tasks.id, taskId), eq(tasks.ownerId, ownerId)))
    .limit(1);
  if (!row) return null;
  return { taskId: row.id, currentRevisionId: row.currentRevisionId };
}

export async function kfactoryTaskRevisionContainsUnits(
  db: TaskContextReader,
  revisionId: string,
  unitIds: readonly string[]
): Promise<boolean> {
  const uniqueUnitIds = [...new Set(unitIds)];
  if (uniqueUnitIds.length === 0) return true;
  const rows = await db
    .select({ unitId: taskRevisionUnits.unitId })
    .from(taskRevisionUnits)
    .where(
      and(
        eq(taskRevisionUnits.revisionId, revisionId),
        inArray(taskRevisionUnits.unitId, uniqueUnitIds)
      )
    );
  return rows.length === uniqueUnitIds.length;
}

export async function loadKFactoryTaskContext(
  db: TaskContextReader,
  ownerId: string,
  taskId: string
): Promise<KFactoryTaskContext | null> {
  const [row] = await db
    .select({
      id: tasks.id,
      currentRevisionId: tasks.currentRevisionId,
      configurationId: taskRevisions.configurationId,
      configurationRevisionId: taskRevisions.configurationRevisionId,
    })
    .from(tasks)
    .innerJoin(
      taskRevisions,
      and(eq(taskRevisions.id, tasks.currentRevisionId), eq(taskRevisions.taskId, tasks.id))
    )
    .where(and(eq(tasks.id, taskId), eq(tasks.ownerId, ownerId)))
    .limit(1);
  if (!row) return null;
  const workflow = await resolveConfigurationPinWorkflow(
    db,
    ownerId,
    row.configurationId,
    row.configurationRevisionId
  );
  if (!workflow) throw new Error('KFactory task configuration pin is unavailable');
  const unitRows = await db
    .select({ unitId: taskRevisionUnits.unitId })
    .from(taskRevisionUnits)
    .where(eq(taskRevisionUnits.revisionId, row.currentRevisionId));
  return {
    taskId: row.id,
    currentRevisionId: row.currentRevisionId,
    unitIds: new Set(unitRows.map(unitRow => unitRow.unitId)),
    workflow,
  };
}

export async function lockKFactoryTaskContext(
  tx: KFactoryTransaction,
  ownerId: string,
  taskId: string
): Promise<KFactoryTaskContext | null> {
  const [task] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.ownerId, ownerId)))
    .limit(1)
    .for('update');
  if (!task) return null;
  return loadKFactoryTaskContext(tx, ownerId, taskId);
}

export async function lockKFactoryTaskRow(
  tx: KFactoryTransaction,
  ownerId: string,
  taskId: string
): Promise<KFactoryLockedTaskRow | null> {
  const [task] = await tx
    .select({
      version: tasks.version,
      currentRevisionId: tasks.currentRevisionId,
    })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.ownerId, ownerId)))
    .limit(1)
    .for('update');
  return task ?? null;
}

export async function loadKFactoryTaskWorkflowPin(
  db: TaskContextReader,
  ownerId: string,
  taskId: string
): Promise<KFactoryTaskWorkflowPin | null> {
  const [row] = await db
    .select({
      currentRevisionId: tasks.currentRevisionId,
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
        eq(configurationRevisions.configurationId, configurations.id),
        eq(configurationRevisions.id, taskRevisions.configurationRevisionId)
      )
    )
    .where(and(eq(tasks.id, taskId), eq(tasks.ownerId, ownerId)))
    .limit(1);
  if (!row) return null;
  if (row.configurationRevisionId === null) {
    throw new Error('KFactory task configuration pin is unavailable');
  }
  return {
    currentRevisionId: row.currentRevisionId,
    workflow: parseConfigurationRevisionWorkflow(row.workflow),
  };
}

export async function loadKFactoryTaskRevisionWorkflow(
  db: TaskContextReader,
  ownerId: string,
  taskId: string,
  revisionId: string
): Promise<KFactoryWorkflowDefinition | null> {
  const [row] = await db
    .select({
      configurationRevisionId: configurationRevisions.id,
      workflow: configurationRevisions.workflow,
    })
    .from(taskRevisions)
    .innerJoin(tasks, and(eq(tasks.id, taskRevisions.taskId), eq(tasks.ownerId, ownerId)))
    .leftJoin(
      configurations,
      and(eq(configurations.id, taskRevisions.configurationId), eq(configurations.ownerId, ownerId))
    )
    .leftJoin(
      configurationRevisions,
      and(
        eq(configurationRevisions.configurationId, configurations.id),
        eq(configurationRevisions.id, taskRevisions.configurationRevisionId)
      )
    )
    .where(and(eq(taskRevisions.id, revisionId), eq(taskRevisions.taskId, taskId)))
    .limit(1);
  if (!row) return null;
  if (row.configurationRevisionId === null) {
    throw new Error('KFactory task configuration pin is unavailable');
  }
  return parseConfigurationRevisionWorkflow(row.workflow);
}
