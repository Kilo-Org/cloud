import { and, eq, inArray } from 'drizzle-orm';
import type { KFactoryDatabase, KFactoryTransaction } from './database';
import { taskRevisionUnits, taskRevisions, tasks } from './schema';
import { resolveConfigurationPinWorkflow } from './tasks';
import type { KFactoryWorkflowDefinition } from './workflows';

export type KFactoryTaskContext = {
  taskId: string;
  currentRevisionId: string;
  unitIds: Set<string>;
  workflow: KFactoryWorkflowDefinition;
};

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
