// @jest-own-postgres
import { randomUUID } from 'node:crypto';
import { and, count, eq, sql } from 'drizzle-orm';
import type pg from 'pg';
import type { KFactoryBlobStore } from './blob-store';
import { createKFactoryConfiguration, listKFactoryConfigurations } from './configurations';
import { KFACTORY_CONTENT_READ_CONCURRENCY } from './content';
import { KFACTORY_PG_POOL_MAX, type KFactoryDatabase } from './database';
import {
  KFactoryJournalCursorError,
  readKFactoryJournalPage,
  readKFactoryTaskJournalPage,
} from './journal';
import { createKFactoryTestDatabase, type KFactoryTestDatabase } from '@/tests/helpers/kfactory-db';
import {
  contentVersions,
  taskRevisionMilestones,
  taskRevisionUnitChecklist,
  taskRevisionUnitConditions,
  taskRevisionUnits,
  taskRevisions,
} from './schema';
import type { KFactoryWorkflowDefinition } from './workflows';
import { quickFixWorkflow } from './workflows.fixture';
import {
  createKFactoryTask,
  createKFactoryTaskInputSchema,
  DEFAULT_KFACTORY_TASK_LIST_LIMIT,
  KFactoryTaskCursorError,
  KFACTORY_BUILTIN_MACHINE_VERSION,
  KFACTORY_WORK_ITEM_STATE_CONDITION,
  getKFactoryTask,
  getKFactoryTaskSummary,
  listKFactoryTasks,
  listKFactoryTaskTree,
  MAX_KFACTORY_TASK_CHECKLIST_ITEMS,
  MAX_KFACTORY_TASK_CHECKLIST_LABEL_CHARS,
  MAX_KFACTORY_TASK_MILESTONE_TEXT_CHARS,
  MAX_KFACTORY_TASK_MILESTONES,
  MAX_KFACTORY_TASK_PROMPT_CHARS,
  MAX_KFACTORY_TASK_UNIT_CONDITIONS,
  MAX_KFACTORY_TASK_UNITS,
  previewKFactoryTask,
  readKFactoryTaskRevision,
  reviseKFactoryTask,
  TASK_CONTENT_READ_CONCURRENCY,
  TASK_CONTENT_REUSE_FAILURE_BUDGET,
  updateKFactoryTaskInputSchema,
  type CreateKFactoryTaskInput,
  type KFactoryTask,
  type KFactoryTaskSummary,
  type UpdateKFactoryTaskInput,
} from './tasks';

function memoryStore(options?: {
  failPutText?: string;
  beforePut?: (text: string) => Promise<void>;
  beforeGet?: (key: string, call: number) => Promise<void> | void;
}) {
  const objects = new Map<string, string>();
  let puts = 0;
  let gets = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const store: KFactoryBlobStore = {
    put: async (key, text) => {
      puts += 1;
      await options?.beforePut?.(text);
      objects.set(key, text);
      if (options?.failPutText === text) throw new Error('Blob write confirmation failed');
    },
    get: async key => {
      gets += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await options?.beforeGet?.(key, gets);
        const text = objects.get(key);
        return text === undefined ? null : new Response(text).body;
      } finally {
        inFlight -= 1;
      }
    },
    delete: async key => {
      objects.delete(key);
    },
  };
  return {
    objects,
    store,
    puts: () => puts,
    gets: () => gets,
    maxInFlight: () => maxInFlight,
  };
}

const SNAPSHOT_TABLES = new Set<unknown>([
  taskRevisionMilestones,
  taskRevisionUnits,
  taskRevisionUnitConditions,
  taskRevisionUnitChecklist,
]);

type SelectDbExecute = (...args: unknown[]) => Promise<unknown>;

function instrumentedSelectDb(base: KFactoryDatabase) {
  const stats = {
    selects: 0,
    executes: 0,
    statements: 0,
    active: 0,
    maxActive: 0,
    snapshotActive: 0,
    maxSnapshotActive: 0,
  };
  function wrapBuilder(builder: object, snapshot = false): unknown {
    return new Proxy(builder, {
      get(target, prop) {
        if (prop === 'then') {
          return (
            onFulfilled?: (value: unknown) => unknown,
            onRejected?: (reason: unknown) => unknown
          ) => {
            stats.active += 1;
            stats.maxActive = Math.max(stats.maxActive, stats.active);
            if (snapshot) {
              stats.snapshotActive += 1;
              stats.maxSnapshotActive = Math.max(stats.maxSnapshotActive, stats.snapshotActive);
            }
            return (target as PromiseLike<unknown>).then(
              value => {
                stats.active -= 1;
                if (snapshot) stats.snapshotActive -= 1;
                return onFulfilled ? onFulfilled(value) : value;
              },
              reason => {
                stats.active -= 1;
                if (snapshot) stats.snapshotActive -= 1;
                if (onRejected) return onRejected(reason);
                throw reason;
              }
            );
          };
        }
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const result = value.apply(target, args) as object;
          const isSnapshot = snapshot || (prop === 'from' && SNAPSHOT_TABLES.has(args[0]));
          return wrapBuilder(result, isSnapshot);
        };
      },
    });
  }
  const db = new Proxy(base as object, {
    get(target, prop) {
      if (prop === 'select') {
        return (...args: unknown[]) => {
          stats.selects += 1;
          stats.statements += 1;
          const select = (target as { select: (...selectArgs: unknown[]) => object }).select;
          return wrapBuilder(select.apply(target, args));
        };
      }
      if (prop === 'execute') {
        return (...args: unknown[]) => {
          stats.executes += 1;
          stats.statements += 1;
          const execute = (target as { execute: SelectDbExecute }).execute;
          return execute.apply(target, args);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { db: db as KFactoryDatabase, stats };
}

async function createConfigurationPin(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  workflow?: KFactoryWorkflowDefinition
): Promise<{ configurationId: string; configurationRevisionId: string }> {
  const result = await createKFactoryConfiguration(db, store, {
    ownerId,
    idempotencyKey: `config-${randomUUID()}`,
    ...(workflow !== undefined ? { workflow } : {}),
  });
  if (result.status !== 'applied') throw new Error('Expected applied configuration create');
  return {
    configurationId: result.response.id,
    configurationRevisionId: result.response.currentRevisionId,
  };
}

async function appliedTaskCreate(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  input: CreateKFactoryTaskInput,
  idempotencyKey = `task-create-${randomUUID()}`
): Promise<KFactoryTaskSummary> {
  const result = await createKFactoryTask(db, store, { ownerId, idempotencyKey, input });
  if (result.status !== 'applied')
    throw new Error(`Expected applied task create, got ${result.status}`);
  return result.response;
}

async function appliedTaskEdit(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  taskId: string,
  input: UpdateKFactoryTaskInput,
  idempotencyKey = `task-edit-${randomUUID()}`
): Promise<KFactoryTaskSummary> {
  const result = await reviseKFactoryTask(db, store, {
    ownerId,
    taskId,
    idempotencyKey,
    input,
  });
  if (result.status !== 'applied')
    throw new Error(`Expected applied task edit, got ${result.status}`);
  return result.response;
}

async function taskOrThrow(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  taskId: string
): Promise<KFactoryTask> {
  const task = await getKFactoryTask(db, store, ownerId, taskId);
  if (!task) throw new Error('Expected KFactory task');
  return task;
}

function condition(workItemId: string, state: string = 'done') {
  return {
    condition: KFACTORY_WORK_ITEM_STATE_CONDITION,
    workItemId,
    state,
  } as const;
}

function constraintMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'cause' in error) {
    const cause = (error as { cause?: { message?: unknown } }).cause;
    if (typeof cause?.message === 'string') return cause.message;
  }
  return error instanceof Error ? error.message : String(error);
}

describe('KFactory prompt-first tasks with real PostgreSQL', () => {
  let testDatabase: KFactoryTestDatabase | undefined;
  let pool: pg.Pool | undefined;
  let db: KFactoryDatabase;

  beforeAll(async () => {
    testDatabase = await createKFactoryTestDatabase('factory_tasks_test');
    pool = testDatabase.pool;
    db = testDatabase.db;
  });

  afterAll(async () => {
    await testDatabase?.cleanup();
  });

  it('creates prompt-only, direct-unit and branching milestone tasks with immutable text and graph reads', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const pin = await createConfigurationPin(db, store, ownerId);

    const promptOnly = await appliedTaskCreate(db, store, ownerId, {
      ...pin,
      prompt: 'Prompt-only draft without units or milestones.',
    });
    expect(promptOnly).toMatchObject({
      version: 1,
      machineVersion: KFACTORY_BUILTIN_MACHINE_VERSION,
      ...pin,
    });
    const promptOnlyRead = await taskOrThrow(db, store, ownerId, promptOnly.id);
    expect(promptOnlyRead).toMatchObject({
      ...promptOnly,
      prompt: 'Prompt-only draft without units or milestones.',
      milestones: [],
      units: [],
      revisions: [
        {
          id: promptOnly.currentRevisionId,
          version: 1,
          ...pin,
          machineVersion: KFACTORY_BUILTIN_MACHINE_VERSION,
        },
      ],
    });
    expect(promptOnlyRead.graph).toEqual({
      roots: [],
      children: {},
      prerequisites: {},
      joins: [],
      ready: [],
      waiting: {},
    });

    const direct = await appliedTaskCreate(db, store, ownerId, {
      ...pin,
      prompt: 'One direct unit with no synthetic group.',
      units: [
        {
          id: 'only',
          description: 'Do the whole change directly.',
          checklist: [
            { id: 'step-1', label: 'Write the change.', done: true },
            { id: 'step-2', label: 'Verify the change.' },
          ],
        },
      ],
    });
    const directRead = await taskOrThrow(db, store, ownerId, direct.id);
    expect(directRead.milestones).toEqual([]);
    expect(directRead.units).toHaveLength(1);
    expect(directRead.units[0]).toMatchObject({
      id: 'only',
      position: 0,
      milestoneId: null,
      description: 'Do the whole change directly.',
      machineVersion: KFACTORY_BUILTIN_MACHINE_VERSION,
      state: 'pending',
      conditions: [],
    });
    expect(directRead.units[0]?.checklist).toEqual([
      {
        id: 'step-1',
        position: 0,
        label: 'Write the change.',
        done: true,
        completedBy: ownerId,
        completedAt: expect.any(String),
      },
      {
        id: 'step-2',
        position: 1,
        label: 'Verify the change.',
        done: false,
        completedBy: null,
        completedAt: null,
      },
    ]);
    expect(directRead.graph.roots).toEqual(['only']);

    const branching = await appliedTaskCreate(db, store, ownerId, {
      ...pin,
      prompt: 'Plan two milestones with a branching join.',
      milestones: [
        {
          id: 'foundation',
          plan: 'Build the core task store.',
          exitCriteria: 'Edits persist and stay versioned.',
        },
        { id: 'proof', outline: true },
      ],
      units: [
        {
          id: 'A',
          milestoneId: 'foundation',
          description: 'Implement the task store.',
        },
        {
          id: 'B',
          milestoneId: 'foundation',
          description: 'Implement reads.',
          conditions: [condition('A')],
        },
        {
          id: 'C',
          milestoneId: 'foundation',
          description: 'Implement writes.',
          conditions: [condition('A')],
        },
        {
          id: 'D',
          milestoneId: 'proof',
          description: 'Verify both branches.',
          conditions: [condition('B'), condition('C')],
        },
      ],
    });
    const branchingRead = await taskOrThrow(db, store, ownerId, branching.id);
    expect(branchingRead.milestones).toEqual([
      {
        id: 'foundation',
        position: 0,
        plan: 'Build the core task store.',
        exitCriteria: 'Edits persist and stay versioned.',
        outline: false,
      },
      { id: 'proof', position: 1, plan: null, exitCriteria: null, outline: true },
    ]);
    expect(branchingRead.units.map(unit => unit.id)).toEqual(['A', 'B', 'C', 'D']);
    expect(branchingRead.units.filter(unit => unit.id === 'D')).toHaveLength(1);
    expect(branchingRead.units[3]?.conditions).toEqual([condition('B'), condition('C')]);
    expect(branchingRead.graph).toEqual({
      roots: ['A'],
      children: { A: ['B', 'C'], B: ['D'], C: ['D'], D: [] },
      prerequisites: { A: [], B: ['A'], C: ['A'], D: ['B', 'C'] },
      joins: ['D'],
      ready: ['A'],
      waiting: {
        B: [
          {
            condition: KFACTORY_WORK_ITEM_STATE_CONDITION,
            workItemId: 'A',
            expectedState: 'done',
            currentState: 'pending',
            reason: 'work_item_state_unsatisfied',
          },
        ],
        C: [
          {
            condition: KFACTORY_WORK_ITEM_STATE_CONDITION,
            workItemId: 'A',
            expectedState: 'done',
            currentState: 'pending',
            reason: 'work_item_state_unsatisfied',
          },
        ],
        D: [
          {
            condition: KFACTORY_WORK_ITEM_STATE_CONDITION,
            workItemId: 'B',
            expectedState: 'done',
            currentState: 'pending',
            reason: 'work_item_state_unsatisfied',
          },
          {
            condition: KFACTORY_WORK_ITEM_STATE_CONDITION,
            workItemId: 'C',
            expectedState: 'done',
            currentState: 'pending',
            reason: 'work_item_state_unsatisfied',
          },
        ],
      },
    });

    const revision = await readKFactoryTaskRevision(
      db,
      store,
      ownerId,
      branching.id,
      branching.currentRevisionId
    );
    expect(revision).toMatchObject({
      id: branching.currentRevisionId,
      taskId: branching.id,
      version: 1,
      prompt: 'Plan two milestones with a branching join.',
      milestones: branchingRead.milestones,
      units: branchingRead.units,
      graph: branchingRead.graph,
      ...pin,
    });

    const listed = await listKFactoryTasks(db, ownerId);
    expect(listed.tasks.map(task => task.id).sort()).toEqual(
      [promptOnly.id, direct.id, branching.id].sort()
    );
    expect(listed.nextCursor).toBeNull();
    expect(await getKFactoryTaskSummary(db, ownerId, branching.id)).toEqual(branching);
    const expectedTree = [
      {
        ...branching,
        title: 'Plan two milestones with a branching join.',
        progress: { total: 4, done: 0, inProgress: 0 },
        milestones: [
          {
            id: 'foundation',
            title: 'Build the core task store.',
            progress: { total: 3, done: 0, inProgress: 0 },
          },
          {
            id: 'proof',
            title: 'Untitled milestone',
            progress: { total: 1, done: 0, inProgress: 0 },
          },
        ],
      },
      {
        ...direct,
        title: 'One direct unit with no synthetic group.',
        progress: { total: 1, done: 0, inProgress: 0 },
        milestones: [],
      },
      {
        ...promptOnly,
        title: 'Prompt-only draft without units or milestones.',
        progress: { total: 0, done: 0, inProgress: 0 },
        milestones: [],
      },
    ];
    const tree = await listKFactoryTaskTree(db, store, ownerId);
    expect(tree).toHaveLength(expectedTree.length);
    expect(tree.map(item => item.id).sort()).toEqual(expectedTree.map(item => item.id).sort());
    expect(tree).toEqual(expect.arrayContaining(expectedTree));
    expect(await listKFactoryTaskTree(db, store, `other-${ownerId}`)).toEqual([]);
    expect(await getKFactoryTask(db, store, `other-${ownerId}`, branching.id)).toBeNull();
    expect(
      await readKFactoryTaskRevision(
        db,
        store,
        `other-${ownerId}`,
        branching.id,
        branching.currentRevisionId
      )
    ).toBeNull();
  });

  it('keeps healthy task and milestone titles when one content version is unavailable', async () => {
    const { store, objects } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const pin = await createConfigurationPin(db, store, ownerId);
    const healthy = await appliedTaskCreate(db, store, ownerId, {
      ...pin,
      prompt: 'Healthy task title.',
      milestones: [{ id: 'm1', plan: 'Healthy milestone plan.' }],
    });
    const broken = await appliedTaskCreate(db, store, ownerId, {
      ...pin,
      prompt: 'Broken task title.',
      milestones: [{ id: 'm1', plan: 'Broken milestone plan.' }],
    });
    const [revision] = await db
      .select({ promptContentId: taskRevisions.promptContentId })
      .from(taskRevisions)
      .where(eq(taskRevisions.id, broken.currentRevisionId));
    const [milestone] = await db
      .select({ planContentId: taskRevisionMilestones.planContentId })
      .from(taskRevisionMilestones)
      .where(
        and(
          eq(taskRevisionMilestones.revisionId, broken.currentRevisionId),
          eq(taskRevisionMilestones.milestoneId, 'm1')
        )
      );
    if (!revision || !milestone?.planContentId) throw new Error('Expected task content IDs');
    objects.delete(`content/${revision.promptContentId}`);
    objects.delete(`content/${milestone.planContentId}`);

    const tree = await listKFactoryTaskTree(db, store, ownerId);
    const healthyItem = tree.find(item => item.id === healthy.id);
    const brokenItem = tree.find(item => item.id === broken.id);
    expect(healthyItem).toMatchObject({
      title: 'Healthy task title.',
      milestones: [{ id: 'm1', title: 'Healthy milestone plan.' }],
    });
    expect(brokenItem).toMatchObject({
      title: 'Untitled task',
      milestones: [{ id: 'm1', title: 'Untitled milestone' }],
    });
  });

  it('orders task tree milestones by position rather than id', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const pin = await createConfigurationPin(db, store, ownerId);
    const task = await appliedTaskCreate(db, store, ownerId, {
      ...pin,
      prompt: 'Order milestones by position.',
      milestones: [
        { id: 'zeta', outline: true },
        { id: 'alpha', plan: 'Second milestone.' },
      ],
      units: [{ id: 'unit', milestoneId: 'alpha', description: 'Second milestone unit.' }],
    });

    expect(await listKFactoryTaskTree(db, store, ownerId)).toEqual([
      {
        ...task,
        title: 'Order milestones by position.',
        progress: { total: 1, done: 0, inProgress: 0 },
        milestones: [
          {
            id: 'zeta',
            title: 'Untitled milestone',
            progress: { total: 0, done: 0, inProgress: 0 },
          },
          {
            id: 'alpha',
            title: 'Second milestone.',
            progress: { total: 1, done: 0, inProgress: 0 },
          },
        ],
      },
    ]);
  });

  it('preserves earlier revisions, repins explicitly and isolates edits across tasks', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const pin = await createConfigurationPin(db, store, ownerId);
    const secondPin = await createConfigurationPin(db, store, ownerId);
    expect(secondPin.configurationId).not.toBe(pin.configurationId);

    const taskA = await appliedTaskCreate(db, store, ownerId, {
      ...pin,
      prompt: 'Task A prompt.',
      milestones: [{ id: 'm1', plan: 'Task A plan.', exitCriteria: 'Task A exit.' }],
      units: [
        {
          id: 'A',
          milestoneId: 'm1',
          description: 'Task A unit.',
          checklist: [{ id: 'done-item', label: 'Original item.', done: true }],
        },
      ],
    });
    const taskB = await appliedTaskCreate(db, store, ownerId, {
      ...pin,
      prompt: 'Task B prompt.',
      units: [{ id: 'B', description: 'Task B unit.' }],
    });
    const originalA = await taskOrThrow(db, store, ownerId, taskA.id);
    const originalB = await taskOrThrow(db, store, ownerId, taskB.id);
    const originalCompletion = originalA.units[0]?.checklist[0];

    const repinnedA = await appliedTaskEdit(db, store, ownerId, taskA.id, {
      expectedVersion: 1,
      ...secondPin,
    });
    expect(repinnedA).toMatchObject({
      id: taskA.id,
      version: 2,
      ...secondPin,
    });
    const repinRead = await taskOrThrow(db, store, ownerId, taskA.id);
    expect(repinRead.prompt).toBe('Task A prompt.');
    expect(repinRead.units).toEqual(originalA.units);
    expect(repinRead.milestones).toEqual(originalA.milestones);
    expect(repinRead.revisions.map(entry => entry.version)).toEqual([1, 2]);

    const editedA = await appliedTaskEdit(db, store, ownerId, taskA.id, {
      expectedVersion: 2,
      prompt: 'Task A revised prompt.',
      units: [
        {
          id: 'A',
          milestoneId: 'm1',
          description: 'Task A unit revised.',
          checklist: [
            { id: 'done-item', label: 'Renamed completed item.', done: true },
            { id: 'new-item', label: 'New done item.', done: true },
          ],
        },
        { id: 'A2', milestoneId: 'm1', description: 'Second task A unit.' },
      ],
    });
    expect(editedA).toMatchObject({ version: 3, ...secondPin });
    const editedRead = await taskOrThrow(db, store, ownerId, taskA.id);
    expect(editedRead.prompt).toBe('Task A revised prompt.');
    expect(editedRead.units.map(unit => unit.id)).toEqual(['A', 'A2']);
    expect(editedRead.units[0]?.description).toBe('Task A unit revised.');
    expect(editedRead.units[0]?.checklist[0]).toEqual({
      id: 'done-item',
      position: 0,
      label: 'Renamed completed item.',
      done: true,
      completedBy: originalCompletion?.completedBy,
      completedAt: originalCompletion?.completedAt,
    });
    expect(editedRead.units[0]?.checklist[1]).toMatchObject({
      id: 'new-item',
      done: true,
      completedBy: ownerId,
      completedAt: expect.any(String),
    });
    expect(editedRead.revisions.map(entry => entry.version)).toEqual([1, 2, 3]);

    const revisionOne = await readKFactoryTaskRevision(
      db,
      store,
      ownerId,
      taskA.id,
      taskA.currentRevisionId
    );
    expect(revisionOne).toMatchObject({
      version: 1,
      prompt: 'Task A prompt.',
      ...pin,
    });
    expect(revisionOne?.units[0]?.description).toBe('Task A unit.');
    expect(revisionOne?.units[0]?.checklist[0]?.label).toBe('Original item.');

    const revisionTwo = await readKFactoryTaskRevision(
      db,
      store,
      ownerId,
      taskA.id,
      repinnedA.currentRevisionId
    );
    expect(revisionTwo).toMatchObject({
      version: 2,
      prompt: 'Task A prompt.',
      ...secondPin,
    });

    const rereadB = await taskOrThrow(db, store, ownerId, taskB.id);
    expect(rereadB).toEqual(originalB);

    const promptOnlyEdit = await appliedTaskEdit(db, store, ownerId, taskB.id, {
      expectedVersion: 1,
      prompt: 'Task B prompt only edit.',
    });
    const promptOnlyRead = await taskOrThrow(db, store, ownerId, taskB.id);
    expect(promptOnlyRead).toMatchObject({
      version: 2,
      prompt: 'Task B prompt only edit.',
      milestones: [],
      units: originalB.units,
      ...pin,
    });
    expect(promptOnlyEdit.version).toBe(2);
    expect(await getKFactoryTaskSummary(db, ownerId, taskA.id)).toMatchObject({
      id: editedRead.id,
      version: 3,
      currentRevisionId: editedRead.currentRevisionId,
      configurationId: secondPin.configurationId,
      configurationRevisionId: secondPin.configurationRevisionId,
      machineVersion: 1,
    });
  });

  it('rejects duplicate IDs, invalid schema, dangling, self, cyclic, forward, foreign and cross-owner links', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const pin = await createConfigurationPin(db, store, ownerId);
    const otherPin = await createConfigurationPin(db, store, otherOwnerId);
    const mismatched = await createConfigurationPin(db, store, ownerId);

    const validCreate = {
      ...pin,
      prompt: 'Valid task',
      units: [{ id: 'A', description: 'Unit A' }],
    };
    expect(createKFactoryTaskInputSchema.safeParse(validCreate).success).toBe(true);
    expect(
      createKFactoryTaskInputSchema.safeParse({
        ...validCreate,
        milestones: [{ id: 'm1' }, { id: 'm1' }],
      }).success
    ).toBe(false);
    expect(
      createKFactoryTaskInputSchema.safeParse({
        ...validCreate,
        units: [
          { id: 'A', description: 'one' },
          { id: 'A', description: 'two' },
        ],
      }).success
    ).toBe(false);
    expect(
      createKFactoryTaskInputSchema.safeParse({
        ...validCreate,
        units: [
          {
            id: 'A',
            description: 'one',
            checklist: [
              { id: 'c1', label: 'one' },
              { id: 'c1', label: 'two' },
            ],
          },
        ],
      }).success
    ).toBe(false);
    expect(
      createKFactoryTaskInputSchema.safeParse({
        ...validCreate,
        units: [
          {
            id: 'A',
            description: 'one',
            conditions: [{ ...condition('B'), taskId: randomUUID() }, condition('B')],
          },
          { id: 'B', description: 'two' },
        ],
      }).success
    ).toBe(false);
    expect(
      createKFactoryTaskInputSchema.safeParse({
        ...validCreate,
        units: [
          { id: 'A', description: 'one', conditions: [condition('B')] },
          { id: 'B', description: 'two', conditions: [condition('A')] },
        ],
      }).success
    ).toBe(true);
    expect(
      createKFactoryTaskInputSchema.safeParse({
        ...validCreate,
        prompt: 'x'.repeat(MAX_KFACTORY_TASK_PROMPT_CHARS + 1),
      }).success
    ).toBe(false);
    expect(
      createKFactoryTaskInputSchema.safeParse({
        ...validCreate,
        milestones: Array.from({ length: MAX_KFACTORY_TASK_MILESTONES + 1 }, (_, i) => ({
          id: `m${i}`,
        })),
      }).success
    ).toBe(false);
    expect(
      createKFactoryTaskInputSchema.safeParse({
        ...validCreate,
        units: Array.from({ length: MAX_KFACTORY_TASK_UNITS + 1 }, (_, i) => ({
          id: `u${i}`,
          description: 'd',
        })),
      }).success
    ).toBe(false);
    expect(
      createKFactoryTaskInputSchema.safeParse({
        ...validCreate,
        milestones: [{ id: 'm1', plan: 'p'.repeat(MAX_KFACTORY_TASK_MILESTONE_TEXT_CHARS + 1) }],
      }).success
    ).toBe(false);
    expect(
      createKFactoryTaskInputSchema.safeParse({
        ...validCreate,
        units: [
          {
            id: 'A',
            description: 'd',
            checklist: [
              { id: 'c', label: 'l'.repeat(MAX_KFACTORY_TASK_CHECKLIST_LABEL_CHARS + 1) },
            ],
          },
        ],
      }).success
    ).toBe(false);
    expect(
      createKFactoryTaskInputSchema.safeParse({
        ...validCreate,
        units: [
          {
            id: 'A',
            description: 'd',
            conditions: Array.from({ length: MAX_KFACTORY_TASK_UNIT_CONDITIONS + 1 }, (_, i) =>
              condition(`u${i}`)
            ),
          },
        ],
      }).success
    ).toBe(false);
    expect(
      createKFactoryTaskInputSchema.safeParse({
        ...validCreate,
        units: [],
        prompt: 'p'.repeat(MAX_KFACTORY_TASK_PROMPT_CHARS),
        milestones: Array.from({ length: 10 }, (_, index) => ({
          id: `budget-${index}`,
          plan: 'x'.repeat(MAX_KFACTORY_TASK_MILESTONE_TEXT_CHARS),
        })),
      }).success
    ).toBe(false);
    expect(
      createKFactoryTaskInputSchema.safeParse({
        ...validCreate,
        units: [],
        prompt: 'p'.repeat(MAX_KFACTORY_TASK_PROMPT_CHARS),
        milestones: Array.from({ length: 9 }, (_, index) => ({
          id: `budget-${index}`,
          plan: 'x'.repeat(MAX_KFACTORY_TASK_MILESTONE_TEXT_CHARS),
        })),
      }).success
    ).toBe(true);
    expect(
      createKFactoryTaskInputSchema.safeParse({
        ...validCreate,
        machineVersion: 0,
      }).success
    ).toBe(false);
    expect(
      createKFactoryTaskInputSchema.safeParse({
        ...validCreate,
        units: [{ id: 'A', description: 'd', machineVersion: 0 }],
      }).success
    ).toBe(false);
    expect(
      createKFactoryTaskInputSchema.safeParse({
        ...validCreate,
        units: [
          {
            id: 'A',
            description: 'd',
            conditions: [
              {
                condition: KFACTORY_WORK_ITEM_STATE_CONDITION,
                workItemId: 'B',
                state: 'bad_state',
              },
            ],
          },
          { id: 'B', description: 'b' },
        ],
      }).success
    ).toBe(false);
    expect(
      createKFactoryTaskInputSchema.safeParse({
        ...validCreate,
        units: [{ id: 'A', description: 'd', unexpected: true }],
      }).success
    ).toBe(false);

    expect(updateKFactoryTaskInputSchema.safeParse({ expectedVersion: 1 }).success).toBe(false);
    expect(
      updateKFactoryTaskInputSchema.safeParse({
        expectedVersion: 1,
        configurationId: pin.configurationId,
      }).success
    ).toBe(false);
    expect(
      updateKFactoryTaskInputSchema.safeParse({
        expectedVersion: 1,
        prompt: 'ok',
        units: [
          { id: 'A', description: 'one' },
          { id: 'A', description: 'two' },
        ],
      }).success
    ).toBe(false);
    expect(
      updateKFactoryTaskInputSchema.safeParse({
        expectedVersion: 1,
        prompt: 'ok',
        units: [{ id: 'A', description: 'one', conditions: [condition('A')] }],
      }).success
    ).toBe(true);

    const invalidCreates: CreateKFactoryTaskInput[] = [
      {
        ...pin,
        prompt: 'Dangling',
        units: [{ id: 'A', description: 'A', conditions: [condition('missing')] }],
      },
      {
        ...pin,
        prompt: 'Self',
        units: [{ id: 'A', description: 'A', conditions: [condition('A')] }],
      },
      {
        ...pin,
        prompt: 'Cycle',
        units: [
          { id: 'A', description: 'A', conditions: [condition('B')] },
          { id: 'B', description: 'B', conditions: [condition('A')] },
        ],
      },
      {
        ...pin,
        prompt: 'Forward milestone',
        milestones: [{ id: 'first' }, { id: 'second' }],
        units: [
          { id: 'A', milestoneId: 'first', description: 'A', conditions: [condition('B')] },
          { id: 'B', milestoneId: 'second', description: 'B' },
        ],
      },
      {
        ...pin,
        prompt: 'Missing milestone',
        units: [{ id: 'A', milestoneId: 'missing', description: 'A' }],
      },
      {
        ...pin,
        prompt: 'Duplicate binding',
        units: [
          { id: 'A', description: 'A' },
          {
            id: 'B',
            description: 'B',
            conditions: [condition('A'), condition('A')],
          },
        ],
      },
      {
        ...pin,
        prompt: 'Unsupported machine version',
        machineVersion: 2,
      },
      {
        ...pin,
        prompt: 'Unsupported unit machine version',
        units: [{ id: 'A', description: 'A', machineVersion: 2 }],
      },
      {
        ...pin,
        prompt: 'Unknown workflow state',
        units: [
          { id: 'A', description: 'A' },
          { id: 'B', description: 'B', conditions: [condition('A', 'unknown')] },
        ],
      },
    ];
    for (const input of invalidCreates) {
      const result = await createKFactoryTask(db, store, {
        ownerId,
        idempotencyKey: `invalid-${randomUUID()}`,
        input,
      });
      expect(result).toEqual({ status: 'invalid_request' });
    }

    expect(
      await createKFactoryTask(db, store, {
        ownerId,
        idempotencyKey: `foreign-pin-${randomUUID()}`,
        input: { ...otherPin, prompt: 'Foreign pin' },
      })
    ).toEqual({ status: 'invalid_request' });
    expect(
      await createKFactoryTask(db, store, {
        ownerId,
        idempotencyKey: `mismatched-pin-${randomUUID()}`,
        input: {
          configurationId: pin.configurationId,
          configurationRevisionId: mismatched.configurationRevisionId,
          prompt: 'Mismatched pin',
        },
      })
    ).toEqual({ status: 'invalid_request' });

    const allowedReferences = await appliedTaskCreate(db, store, ownerId, {
      ...pin,
      prompt: 'Allowed references',
      milestones: [{ id: 'm1' }, { id: 'm2' }],
      units: [
        { id: 'U1', description: 'Ungrouped 1' },
        { id: 'U2', description: 'Ungrouped 2', conditions: [condition('U1')] },
        { id: 'A', milestoneId: 'm1', description: 'A', conditions: [condition('U2')] },
        { id: 'B', milestoneId: 'm1', description: 'B', conditions: [condition('A')] },
        {
          id: 'C',
          milestoneId: 'm2',
          description: 'C',
          conditions: [condition('A'), condition('B'), condition('U1')],
        },
      ],
    });
    const allowedRead = await taskOrThrow(db, store, ownerId, allowedReferences.id);

    const foreignTask = await appliedTaskCreate(db, store, otherOwnerId, {
      ...otherPin,
      prompt: 'Other owner task',
      units: [{ id: 'X', description: 'X' }],
    });
    const currentBeforeRejects = await taskOrThrow(db, store, ownerId, allowedReferences.id);
    const journalBefore = await readKFactoryJournalPage(db, {
      ownerId,
      taskId: allowedReferences.id,
      limit: 100,
    });
    const invalidEdits: UpdateKFactoryTaskInput[] = [
      {
        expectedVersion: 1,
        units: [
          {
            id: 'U2',
            description: 'U2',
            conditions: [{ ...condition('U1'), taskId: foreignTask.id }],
          },
          { id: 'U1', description: 'U1' },
        ],
      },
      {
        expectedVersion: 1,
        units: [
          {
            id: 'U2',
            description: 'U2',
            conditions: [{ ...condition('U1'), taskId: randomUUID() }],
          },
          { id: 'U1', description: 'U1' },
        ],
      },
      {
        expectedVersion: 1,
        units: [
          { id: 'U2', description: 'U2', conditions: [condition('X')] },
          { id: 'U1', description: 'U1' },
        ],
      },
      {
        expectedVersion: 1,
        units: [
          { id: 'U2', description: 'U2', conditions: [condition('U2')] },
          { id: 'U1', description: 'U1' },
        ],
      },
      {
        expectedVersion: 1,
        milestones: [{ id: 'removed' }, { id: 'm2' }],
      },
      {
        expectedVersion: 1,
        ...otherPin,
      },
    ];
    for (const input of invalidEdits) {
      const result = await reviseKFactoryTask(db, store, {
        ownerId,
        taskId: allowedReferences.id,
        idempotencyKey: `invalid-edit-${randomUUID()}`,
        input,
      });
      expect(result).toEqual({ status: 'invalid_request' });
      const preview = await previewKFactoryTask(db, store, {
        ownerId,
        taskId: allowedReferences.id,
        input,
      });
      expect(preview).toEqual({ status: 'invalid_request' });
    }
    expect(await taskOrThrow(db, store, ownerId, allowedReferences.id)).toEqual(
      currentBeforeRejects
    );
    expect(
      await readKFactoryJournalPage(db, { ownerId, taskId: allowedReferences.id, limit: 100 })
    ).toEqual(journalBefore);
    expect(
      await reviseKFactoryTask(db, store, {
        ownerId: otherOwnerId,
        taskId: allowedReferences.id,
        idempotencyKey: `cross-owner-edit-${randomUUID()}`,
        input: { expectedVersion: 1, prompt: 'Intruder' },
      })
    ).toEqual({ status: 'not_found' });
    expect(
      await previewKFactoryTask(db, store, {
        ownerId: otherOwnerId,
        taskId: allowedReferences.id,
        input: { expectedVersion: 1, prompt: 'Intruder' },
      })
    ).toEqual({ status: 'not_found' });
    expect(allowedRead.graph.prerequisites.C).toEqual(['A', 'B', 'U1']);
  });

  it('resolves condition states, initial unit state and machine version from the pinned workflow', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const customWorkflow: KFactoryWorkflowDefinition = {
      ...quickFixWorkflow,
      unitMachine: { ...quickFixWorkflow.unitMachine, version: 2 },
    };
    const defaultPin = await createConfigurationPin(db, store, ownerId);
    const pin = await createConfigurationPin(db, store, ownerId, customWorkflow);

    const baseTask = await appliedTaskCreate(db, store, ownerId, {
      ...defaultPin,
      prompt: 'Repin across workflow versions.',
      units: [
        { id: 'A', description: 'First unit.' },
        { id: 'B', description: 'Second unit.', conditions: [condition('A', 'done')] },
      ],
    });
    const baseRead = await taskOrThrow(db, store, ownerId, baseTask.id);
    expect(
      baseRead.units.map(unit => ({ state: unit.state, version: unit.machineVersion }))
    ).toEqual([
      { state: 'pending', version: 1 },
      { state: 'pending', version: 1 },
    ]);
    const repinOnly = await reviseKFactoryTask(db, store, {
      ownerId,
      taskId: baseTask.id,
      idempotencyKey: `repin-version-${randomUUID()}`,
      input: { expectedVersion: 1, ...pin },
    });
    expect(repinOnly).toMatchObject({
      status: 'applied',
      response: { version: 2, machineVersion: 2, ...pin },
    });
    const repinnedRead = await taskOrThrow(db, store, ownerId, baseTask.id);
    expect(
      repinnedRead.units.map(unit => ({ state: unit.state, version: unit.machineVersion }))
    ).toEqual([
      { state: 'todo', version: 2 },
      { state: 'todo', version: 2 },
    ]);
    const repinOldRevision = await readKFactoryTaskRevision(
      db,
      store,
      ownerId,
      baseTask.id,
      baseTask.currentRevisionId
    );
    expect(repinOldRevision).toMatchObject({ version: 1, machineVersion: 1 });
    expect(
      repinOldRevision?.units.map(unit => ({ state: unit.state, version: unit.machineVersion }))
    ).toEqual([
      { state: 'pending', version: 1 },
      { state: 'pending', version: 1 },
    ]);

    const unitFallbackTask = await appliedTaskCreate(db, store, ownerId, {
      ...defaultPin,
      prompt: 'Repin while replacing units.',
      units: [{ id: 'A', description: 'First unit.' }],
    });
    const unitFallbackRepin = await reviseKFactoryTask(db, store, {
      ownerId,
      taskId: unitFallbackTask.id,
      idempotencyKey: `repin-unit-fallback-${randomUUID()}`,
      input: {
        expectedVersion: 1,
        ...pin,
        machineVersion: 2,
        units: [{ id: 'A', description: 'Updated after repin.' }],
      },
    });
    expect(unitFallbackRepin).toMatchObject({
      status: 'applied',
      response: { version: 2, machineVersion: 2 },
    });
    const unitFallbackRead = await taskOrThrow(db, store, ownerId, unitFallbackTask.id);
    expect(unitFallbackRead.units[0]).toMatchObject({
      id: 'A',
      description: 'Updated after repin.',
      state: 'todo',
      machineVersion: 2,
    });

    const created = await appliedTaskCreate(db, store, ownerId, {
      ...pin,
      prompt: 'Use the pinned workflow machine.',
      units: [
        { id: 'A', description: 'First unit.' },
        { id: 'B', description: 'Second unit.', conditions: [condition('A', 'done')] },
      ],
    });
    expect(created.machineVersion).toBe(2);
    const read = await taskOrThrow(db, store, ownerId, created.id);
    expect(
      read.units.map(unit => ({ id: unit.id, state: unit.state, version: unit.machineVersion }))
    ).toEqual([
      { id: 'A', state: 'todo', version: 2 },
      { id: 'B', state: 'todo', version: 2 },
    ]);
    expect(read.graph.waiting.B?.[0]).toMatchObject({
      expectedState: 'done',
      currentState: 'todo',
    });

    const invalidCreate = await createKFactoryTask(db, store, {
      ownerId,
      idempotencyKey: `invalid-state-${randomUUID()}`,
      input: {
        ...pin,
        prompt: 'Reject a state outside the pinned workflow.',
        units: [
          { id: 'A', description: 'First unit.' },
          { id: 'B', description: 'Second unit.', conditions: [condition('A', 'pending')] },
        ],
      },
    });
    expect(invalidCreate).toEqual({ status: 'invalid_request' });
  });

  it('previews without mutation and enforces idempotency, stale versions and concurrent applies', async () => {
    const { store, objects } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const pin = await createConfigurationPin(db, store, ownerId);
    const created = await appliedTaskCreate(db, store, ownerId, {
      ...pin,
      prompt: 'Original prompt.',
      units: [
        { id: 'A', description: 'Original unit A.' },
        {
          id: 'B',
          description: 'Original unit B.',
          conditions: [condition('A')],
          checklist: [{ id: 'b-check', label: 'B checklist.' }],
        },
      ],
    });
    const contentCountBefore = await db
      .select({ count: count() })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId));
    const objectsBefore = new Set(objects.keys());

    const preview = await previewKFactoryTask(db, store, {
      ownerId,
      taskId: created.id,
      input: {
        expectedVersion: 1,
        prompt: 'Previewed prompt.',
        units: [
          { id: 'A', description: 'Previewed unit A.' },
          { id: 'B', description: 'Original unit B.', conditions: [condition('A')] },
        ],
      },
    });
    expect(preview.status).toBe('preview');
    if (preview.status !== 'preview') throw new Error('Expected preview');
    expect(preview.preview).toMatchObject({
      taskId: created.id,
      currentVersion: 1,
      proposedVersion: 2,
      changed: true,
      changes: [
        { kind: 'prompt', action: 'updated' },
        { kind: 'unit', id: 'A', action: 'updated', fields: ['description'] },
        { kind: 'checklist', unitId: 'B', id: 'b-check', action: 'removed' },
      ],
    });
    expect(preview.preview.graph).toEqual({
      roots: ['A'],
      children: { A: ['B'], B: [] },
      prerequisites: { A: [], B: ['A'] },
      joins: [],
      ready: ['A'],
      waiting: {
        B: [
          {
            condition: KFACTORY_WORK_ITEM_STATE_CONDITION,
            workItemId: 'A',
            expectedState: 'done',
            currentState: 'pending',
            reason: 'work_item_state_unsatisfied',
          },
        ],
      },
    });
    const removalPreview = await previewKFactoryTask(db, store, {
      ownerId,
      taskId: created.id,
      input: {
        expectedVersion: 1,
        units: [{ id: 'A', description: 'Original unit A.' }],
      },
    });
    expect(removalPreview).toEqual({
      status: 'preview',
      preview: expect.objectContaining({
        taskId: created.id,
        currentVersion: 1,
        proposedVersion: 2,
        changed: true,
        changes: [
          { kind: 'unit', id: 'B', action: 'removed' },
          { kind: 'checklist', unitId: 'B', id: 'b-check', action: 'removed' },
          {
            kind: 'condition',
            unitId: 'B',
            condition: KFACTORY_WORK_ITEM_STATE_CONDITION,
            workItemId: 'A',
            state: 'done',
            action: 'removed',
          },
        ],
      }),
    });
    const afterPreview = await taskOrThrow(db, store, ownerId, created.id);
    expect(afterPreview).toMatchObject({
      version: 1,
      prompt: 'Original prompt.',
      units: [
        { id: 'A', description: 'Original unit A.' },
        { id: 'B', description: 'Original unit B.' },
      ],
    });
    expect(afterPreview.revisions).toHaveLength(1);
    expect(
      await db
        .select({ count: count() })
        .from(contentVersions)
        .where(eq(contentVersions.ownerId, ownerId))
    ).toEqual(contentCountBefore);
    expect(new Set(objects.keys())).toEqual(objectsBefore);
    expect(
      await readKFactoryJournalPage(db, { ownerId, taskId: created.id, limit: 100 })
    ).toMatchObject({ entries: [{ action: 'create_task' }] });

    const editKey = `edit-key-${randomUUID()}`;
    const editPayload: UpdateKFactoryTaskInput = {
      expectedVersion: 1,
      prompt: 'Applied prompt.',
      units: [
        { id: 'A', description: 'Applied unit A.' },
        { id: 'B', description: 'Original unit B.', conditions: [condition('A')] },
      ],
    };
    const applied = await reviseKFactoryTask(db, store, {
      ownerId,
      taskId: created.id,
      idempotencyKey: editKey,
      input: editPayload,
    });
    if (applied.status !== 'applied') throw new Error('Expected applied edit');
    expect(applied.response.version).toBe(2);
    const revisionCountAfterEdit = await db
      .select({ count: count() })
      .from(taskRevisions)
      .where(eq(taskRevisions.taskId, created.id));
    expect(revisionCountAfterEdit).toEqual([{ count: 2 }]);

    const replay = await reviseKFactoryTask(db, store, {
      ownerId,
      taskId: created.id,
      idempotencyKey: editKey,
      input: editPayload,
    });
    expect(replay).toEqual({ status: 'replayed', response: applied.response });
    expect(
      await db
        .select({ count: count() })
        .from(taskRevisions)
        .where(eq(taskRevisions.taskId, created.id))
    ).toEqual([{ count: 2 }]);
    expect(
      (await readKFactoryJournalPage(db, { ownerId, taskId: created.id, limit: 100 })).entries
    ).toHaveLength(2);

    const conflict = await reviseKFactoryTask(db, store, {
      ownerId,
      taskId: created.id,
      idempotencyKey: editKey,
      input: { expectedVersion: 1, prompt: 'Different payload.' },
    });
    expect(conflict).toEqual({ status: 'conflict' });
    expect(await taskOrThrow(db, store, ownerId, created.id)).toMatchObject({
      version: 2,
      prompt: 'Applied prompt.',
    });

    const stalePreview = await previewKFactoryTask(db, store, {
      ownerId,
      taskId: created.id,
      input: { expectedVersion: 1, prompt: 'Stale preview.' },
    });
    expect(stalePreview).toEqual({ status: 'stale_version' });
    const staleApply = await reviseKFactoryTask(db, store, {
      ownerId,
      taskId: created.id,
      idempotencyKey: `stale-${randomUUID()}`,
      input: { expectedVersion: 1, prompt: 'Stale apply.' },
    });
    expect(staleApply).toEqual({ status: 'stale_version' });
    expect(await taskOrThrow(db, store, ownerId, created.id)).toMatchObject({
      version: 2,
      prompt: 'Applied prompt.',
    });

    const retried = await appliedTaskEdit(db, store, ownerId, created.id, {
      expectedVersion: 2,
      prompt: 'Retried prompt.',
    });
    expect(retried.version).toBe(3);
    const afterRetry = await taskOrThrow(db, store, ownerId, created.id);
    expect(afterRetry.units.map(unit => unit.id)).toEqual(['A', 'B']);
    expect(afterRetry.revisions.map(entry => entry.version)).toEqual([1, 2, 3]);
    expect(
      (await readKFactoryJournalPage(db, { ownerId, taskId: created.id, limit: 100 })).entries
    ).toHaveLength(3);

    const [firstRace, secondRace] = await Promise.all([
      reviseKFactoryTask(db, store, {
        ownerId,
        taskId: created.id,
        idempotencyKey: `race-one-${randomUUID()}`,
        input: { expectedVersion: 3, prompt: 'Race winner one.' },
      }),
      reviseKFactoryTask(db, store, {
        ownerId,
        taskId: created.id,
        idempotencyKey: `race-two-${randomUUID()}`,
        input: { expectedVersion: 3, prompt: 'Race winner two.' },
      }),
    ]);
    const statuses = [firstRace.status, secondRace.status].sort();
    expect(statuses).toEqual(['applied', 'stale_version']);
    const finalRace = await taskOrThrow(db, store, ownerId, created.id);
    expect(finalRace.version).toBe(4);
    expect(finalRace.units.map(unit => unit.id)).toEqual(['A', 'B']);
    expect(finalRace.revisions.map(entry => entry.version)).toEqual([1, 2, 3, 4]);
    const journalEntries = (
      await readKFactoryJournalPage(db, { ownerId, taskId: created.id, limit: 100 })
    ).entries;
    expect(journalEntries).toHaveLength(4);
    expect(journalEntries.map(entry => entry.version).sort()).toEqual([1, 2, 3, 4]);
    const pendingContent = await db
      .select({ count: count() })
      .from(contentVersions)
      .where(and(eq(contentVersions.ownerId, ownerId), eq(contentVersions.state, 'pending')));
    expect(pendingContent).toEqual([{ count: 0 }]);
  });

  it('batchKFactory reuses unchanged task content, bounds reads and stages replacement text when prior blobs are unreadable', async () => {
    const base = memoryStore();
    let gets = 0;
    let activeGets = 0;
    let peakGets = 0;
    const store: KFactoryBlobStore = {
      put: base.store.put,
      get: async key => {
        gets += 1;
        activeGets += 1;
        peakGets = Math.max(peakGets, activeGets);
        try {
          return await base.store.get(key);
        } finally {
          activeGets -= 1;
        }
      },
      delete: base.store.delete,
    };
    const ownerId = `owner-${randomUUID()}`;
    const pin = await createConfigurationPin(db, store, ownerId);
    const secondPin = await createConfigurationPin(db, store, ownerId);
    const created = await appliedTaskCreate(db, store, ownerId, {
      ...pin,
      prompt: 'Initial prompt',
      milestones: [{ id: 'm1', plan: 'Plan one', exitCriteria: 'Exit one' }],
      units: [
        {
          id: 'U1',
          milestoneId: 'm1',
          description: 'Unit one',
          checklist: [
            { id: 'C1', label: 'Label one' },
            { id: 'C2', label: 'Label two' },
          ],
        },
      ],
    });
    const contentIdsFor = async (revisionId: string) => {
      const [revision] = await db
        .select({ promptContentId: taskRevisions.promptContentId })
        .from(taskRevisions)
        .where(eq(taskRevisions.id, revisionId));
      const [milestone] = await db
        .select({
          planContentId: taskRevisionMilestones.planContentId,
          exitCriteriaContentId: taskRevisionMilestones.exitCriteriaContentId,
        })
        .from(taskRevisionMilestones)
        .where(
          and(
            eq(taskRevisionMilestones.revisionId, revisionId),
            eq(taskRevisionMilestones.milestoneId, 'm1')
          )
        );
      const [unit] = await db
        .select({ descriptionContentId: taskRevisionUnits.descriptionContentId })
        .from(taskRevisionUnits)
        .where(
          and(eq(taskRevisionUnits.revisionId, revisionId), eq(taskRevisionUnits.unitId, 'U1'))
        );
      const checklist = await db
        .select({
          id: taskRevisionUnitChecklist.checklistItemId,
          labelContentId: taskRevisionUnitChecklist.labelContentId,
        })
        .from(taskRevisionUnitChecklist)
        .where(
          and(
            eq(taskRevisionUnitChecklist.revisionId, revisionId),
            eq(taskRevisionUnitChecklist.unitId, 'U1')
          )
        );
      if (!revision || !milestone || !unit) throw new Error('Expected task revision rows');
      const labels = new Map(checklist.map(item => [item.id, item.labelContentId]));
      return {
        promptContentId: revision.promptContentId,
        planContentId: milestone.planContentId,
        exitCriteriaContentId: milestone.exitCriteriaContentId,
        descriptionContentId: unit.descriptionContentId,
        c1: labels.get('C1'),
        c2: labels.get('C2'),
      };
    };
    const initialIds = await contentIdsFor(created.currentRevisionId);
    expect(initialIds.c1).toBeDefined();
    expect(initialIds.c2).toBeDefined();

    gets = 0;
    const putsBeforeRepin = base.puts();
    const repinned = await appliedTaskEdit(db, store, ownerId, created.id, {
      expectedVersion: 1,
      ...secondPin,
    });
    expect(repinned.version).toBe(2);
    expect(gets).toBe(0);
    expect(base.puts()).toBe(putsBeforeRepin);
    const firstRevision = await readKFactoryTaskRevision(
      db,
      store,
      ownerId,
      created.id,
      created.currentRevisionId
    );
    expect(firstRevision?.prompt).toBe('Initial prompt');
    expect(firstRevision?.units[0]?.checklist[1]?.label).toBe('Label two');

    gets = 0;
    peakGets = 0;
    const putsBeforeEdit = base.puts();
    const mixedKey = `batch-mixed-${randomUUID()}`;
    const mixedInput = {
      expectedVersion: 2,
      prompt: 'Initial prompt',
      milestones: [{ id: 'm1', plan: 'Plan one', exitCriteria: 'Exit two' }],
      units: [
        {
          id: 'U1',
          milestoneId: 'm1',
          description: 'Unit one',
          checklist: [
            { id: 'C1', label: 'Label one' },
            { id: 'C2', label: 'Label two changed' },
          ],
        },
      ],
    };
    const edited = await appliedTaskEdit(db, store, ownerId, created.id, mixedInput, mixedKey);
    expect(edited.version).toBe(3);
    expect(gets).toBe(6);
    expect(peakGets).toBe(TASK_CONTENT_READ_CONCURRENCY);
    expect(base.puts()).toBe(putsBeforeEdit + 2);
    const editedIds = await contentIdsFor(edited.currentRevisionId);
    expect(editedIds.promptContentId).toBe(initialIds.promptContentId);
    expect(editedIds.planContentId).toBe(initialIds.planContentId);
    expect(editedIds.exitCriteriaContentId).not.toBe(initialIds.exitCriteriaContentId);
    expect(editedIds.descriptionContentId).toBe(initialIds.descriptionContentId);
    expect(editedIds.c1).toBe(initialIds.c1);
    expect(editedIds.c2).not.toBe(initialIds.c2);
    const mixedRevision = await readKFactoryTaskRevision(
      db,
      store,
      ownerId,
      created.id,
      edited.currentRevisionId
    );
    expect(mixedRevision?.prompt).toBe('Initial prompt');
    expect(mixedRevision?.milestones[0]?.exitCriteria).toBe('Exit two');
    expect(mixedRevision?.units[0]?.checklist[1]?.label).toBe('Label two changed');
    const secondRevision = await readKFactoryTaskRevision(
      db,
      store,
      ownerId,
      created.id,
      repinned.currentRevisionId
    );
    expect(secondRevision?.prompt).toBe('Initial prompt');
    expect(secondRevision?.milestones[0]?.exitCriteria).toBe('Exit one');

    const putsBeforeReplay = base.puts();
    const replayed = await reviseKFactoryTask(db, store, {
      ownerId,
      taskId: created.id,
      idempotencyKey: mixedKey,
      input: mixedInput,
    });
    expect(replayed).toEqual({ status: 'replayed', response: edited });
    expect(base.puts()).toBe(putsBeforeReplay);
    const stale = await reviseKFactoryTask(db, store, {
      ownerId,
      taskId: created.id,
      idempotencyKey: `batch-stale-${randomUUID()}`,
      input: { expectedVersion: 2, prompt: 'Stale prompt' },
    });
    expect(stale).toEqual({ status: 'stale_version' });
    expect(base.puts()).toBe(putsBeforeReplay);

    base.objects.delete(`content/${editedIds.promptContentId}`);
    gets = 0;
    const putsBeforeReplacement = base.puts();
    const replaced = await appliedTaskEdit(db, store, ownerId, created.id, {
      expectedVersion: 3,
      prompt: 'Initial prompt',
    });
    expect(replaced.version).toBe(4);
    expect(gets).toBe(1);
    expect(base.puts()).toBe(putsBeforeReplacement + 1);
    const replacedIds = await contentIdsFor(replaced.currentRevisionId);
    expect(replacedIds.promptContentId).not.toBe(editedIds.promptContentId);
    const replacedRead = await taskOrThrow(db, store, ownerId, created.id);
    expect(replacedRead.prompt).toBe('Initial prompt');
    expect(replacedRead.units[0]?.checklist[1]?.label).toBe('Label two changed');
  });

  it('stops best-effort content reuse reads after a bounded failure budget', async () => {
    const base = memoryStore();
    let unavailable = false;
    let gets = 0;
    const store: KFactoryBlobStore = {
      put: base.store.put,
      get: async key => {
        gets += 1;
        if (unavailable) throw new Error('Blob store unavailable');
        return base.store.get(key);
      },
      delete: base.store.delete,
    };
    const ownerId = `owner-${randomUUID()}`;
    const pin = await createConfigurationPin(db, store, ownerId);
    const unitCount = TASK_CONTENT_REUSE_FAILURE_BUDGET + TASK_CONTENT_READ_CONCURRENCY + 8;
    const units = Array.from({ length: unitCount }, (_, index) => ({
      id: `U${index}`,
      description: `Unit ${index} description`,
    }));
    const created = await appliedTaskCreate(db, store, ownerId, {
      ...pin,
      prompt: 'Stable prompt',
      units,
    });
    unavailable = true;
    gets = 0;
    const putsBefore = base.puts();
    const edited = await appliedTaskEdit(db, store, ownerId, created.id, {
      expectedVersion: 1,
      prompt: 'Stable prompt',
      units,
    });
    expect(edited.version).toBe(2);
    expect(gets).toBeLessThanOrEqual(
      TASK_CONTENT_REUSE_FAILURE_BUDGET + TASK_CONTENT_READ_CONCURRENCY
    );
    expect(gets).toBeLessThan(unitCount + 1);
    expect(base.puts()).toBe(putsBefore + unitCount + 1);
    unavailable = false;
    const readBack = await taskOrThrow(db, store, ownerId, created.id);
    expect(readBack.prompt).toBe('Stable prompt');
    expect(readBack.units).toHaveLength(unitCount);
    expect(readBack.units[unitCount - 1]?.description).toBe(`Unit ${unitCount - 1} description`);
  });

  it('leaves the previous revision readable after a failed upload and discards staged content', async () => {
    const { store, objects } = memoryStore({ failPutText: 'rejected task text' });
    const ownerId = `owner-${randomUUID()}`;
    const pin = await createConfigurationPin(db, store, ownerId);
    const created = await appliedTaskCreate(db, store, ownerId, {
      ...pin,
      prompt: 'Stable prompt.',
      units: [{ id: 'A', description: 'Stable unit.' }],
    });
    const initial = await taskOrThrow(db, store, ownerId, created.id);

    await expect(
      reviseKFactoryTask(db, store, {
        ownerId,
        taskId: created.id,
        idempotencyKey: `failed-${randomUUID()}`,
        input: { expectedVersion: 1, prompt: 'rejected task text' },
      })
    ).rejects.toThrow('Blob write confirmation failed');

    const unchanged = await taskOrThrow(db, store, ownerId, created.id);
    expect(unchanged).toEqual(initial);
    expect(unchanged.revisions).toHaveLength(1);
    const pendingContent = await db
      .select({ count: count() })
      .from(contentVersions)
      .where(and(eq(contentVersions.ownerId, ownerId), eq(contentVersions.state, 'pending')));
    expect(pendingContent).toEqual([{ count: 0 }]);
    expect([...objects.values()]).not.toContain('rejected task text');
    expect(
      (await readKFactoryJournalPage(db, { ownerId, taskId: created.id, limit: 100 })).entries
    ).toHaveLength(1);
  });

  it('journals task changes without text or storage URLs and scopes cursor reads by owner and task', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const pin = await createConfigurationPin(db, store, ownerId);
    const otherPin = await createConfigurationPin(db, store, otherOwnerId);

    const task = await appliedTaskCreate(db, store, ownerId, {
      ...pin,
      prompt: 'Secret prompt body.',
      milestones: [{ id: 'm1', plan: 'Secret plan body.', exitCriteria: 'Secret exit body.' }],
      units: [
        {
          id: 'A',
          milestoneId: 'm1',
          description: 'Secret unit description.',
          checklist: [{ id: 'c1', label: 'Secret checklist label.' }],
        },
      ],
    });
    await appliedTaskEdit(db, store, ownerId, task.id, {
      expectedVersion: 1,
      prompt: 'Second secret prompt.',
      units: [
        {
          id: 'A',
          milestoneId: 'm1',
          description: 'Second secret unit description.',
        },
      ],
    });
    const otherTask = await appliedTaskCreate(db, store, otherOwnerId, {
      ...otherPin,
      prompt: 'Other owner task secret.',
    });

    const pageOne = await readKFactoryJournalPage(db, {
      ownerId,
      taskId: task.id,
      limit: 1,
    });
    expect(pageOne.entries).toHaveLength(1);
    expect(pageOne.entries[0]).toMatchObject({
      action: 'revise_task',
      target: `task:${task.id}`,
      outcome: 'accepted',
      taskId: task.id,
      version: 2,
      actor: { kind: 'user', userId: ownerId },
    });
    expect(pageOne.entries[0]?.taskRevisionId).toEqual(expect.any(String));
    const pageTwo = await readKFactoryJournalPage(db, {
      ownerId,
      taskId: task.id,
      limit: 1,
      cursor: pageOne.nextCursor,
    });
    expect(pageTwo.entries).toHaveLength(1);
    expect(pageTwo.entries[0]).toMatchObject({
      action: 'create_task',
      version: 1,
      taskId: task.id,
    });
    expect(pageTwo.nextCursor).toBeNull();

    const serialized = JSON.stringify({
      entries: (await readKFactoryJournalPage(db, { ownerId, taskId: task.id, limit: 100 }))
        .entries,
    });
    for (const secret of [
      'Secret prompt body.',
      'Secret plan body.',
      'Secret exit body.',
      'Secret unit description.',
      'Secret checklist label.',
      'Second secret prompt.',
      'Second secret unit description.',
      'content/',
      'https://',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    expect(
      (
        await readKFactoryJournalPage(db, {
          ownerId,
          taskId: task.id,
          cursor: pageOne.entries[0]?.id,
        })
      ).entries
    ).toMatchObject([{ action: 'create_task', version: 1 }]);
    const otherPage = await readKFactoryJournalPage(db, {
      ownerId: otherOwnerId,
      taskId: otherTask.id,
      limit: 100,
    });
    const otherCursor = otherPage.entries[0]?.id ?? '';
    await expect(
      readKFactoryJournalPage(db, { ownerId, taskId: task.id, cursor: otherCursor })
    ).rejects.toBeInstanceOf(KFactoryJournalCursorError);
    await expect(
      readKFactoryJournalPage(db, { ownerId: otherOwnerId, taskId: task.id })
    ).resolves.toEqual({ entries: [], nextCursor: null });
    expect((await listKFactoryConfigurations(db, ownerId)).map(item => item.id)).toContain(
      pin.configurationId
    );
  });

  it('reads and validates a task journal page in a single SQL statement', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const pin = await createConfigurationPin(db, store, ownerId);
    const task = await appliedTaskCreate(db, store, ownerId, {
      ...pin,
      prompt: 'Journal prompt.',
    });
    await appliedTaskEdit(db, store, ownerId, task.id, {
      expectedVersion: 1,
      prompt: 'Edited journal prompt.',
    });

    const { db: countedDb, stats } = instrumentedSelectDb(db);
    const firstPage = await readKFactoryTaskJournalPage(countedDb, {
      ownerId,
      taskId: task.id,
      limit: 1,
    });
    expect(firstPage).toMatchObject({ status: 'ok', nextCursor: expect.any(String) });
    expect(stats.statements).toBe(1);
    if (firstPage.status !== 'ok') throw new Error('Expected journal page');

    stats.statements = 0;
    const secondPage = await readKFactoryTaskJournalPage(countedDb, {
      ownerId,
      taskId: task.id,
      limit: 1,
      cursor: firstPage.nextCursor,
    });
    expect(secondPage).toMatchObject({ status: 'ok', nextCursor: null });
    expect(stats.statements).toBe(1);

    stats.statements = 0;
    await expect(
      readKFactoryTaskJournalPage(countedDb, {
        ownerId,
        taskId: task.id,
        limit: 1,
        cursor: 'not-a-cursor',
      })
    ).rejects.toBeInstanceOf(KFactoryJournalCursorError);
    expect(stats.statements).toBe(1);

    stats.statements = 0;
    await expect(
      readKFactoryTaskJournalPage(countedDb, {
        ownerId: otherOwnerId,
        taskId: task.id,
        cursor: 'not-a-cursor',
      })
    ).resolves.toEqual({ status: 'not_found' });
    expect(stats.statements).toBe(1);

    stats.statements = 0;
    const legacyPage = await readKFactoryJournalPage(countedDb, {
      ownerId,
      taskId: task.id,
      limit: 1,
      cursor: firstPage.nextCursor,
    });
    expect(legacyPage.entries).toHaveLength(1);
    expect(stats.statements).toBe(1);
  });

  it('chunks large condition and checklist inserts below the PostgreSQL bind-parameter limit', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const pin = await createConfigurationPin(db, store, ownerId);
    const states = ['pending', 'in-progress', 'done'] as const;
    const checklist = Array.from({ length: MAX_KFACTORY_TASK_CHECKLIST_ITEMS }, (_, index) => ({
      id: `c${index}`,
      label: `label ${index}`,
    }));
    const units: NonNullable<CreateKFactoryTaskInput['units']> = [];
    for (let index = 0; index < 40; index += 1) {
      units.push({ id: `r${index}`, description: `root ${index}`, checklist });
    }
    for (let index = 0; index < 110; index += 1) {
      units.push({
        id: `d${index}`,
        description: `dependent ${index}`,
        checklist,
        conditions: Array.from({ length: 100 }, (_, conditionIndex) => ({
          condition: KFACTORY_WORK_ITEM_STATE_CONDITION,
          workItemId: `r${Math.floor(conditionIndex / 3)}`,
          state: states[conditionIndex % 3] ?? 'pending',
        })),
      });
    }
    for (let index = 0; index < 50; index += 1) {
      units.push({ id: `x${index}`, description: `extra ${index}`, checklist });
    }
    expect(units).toHaveLength(MAX_KFACTORY_TASK_UNITS);
    const created = await appliedTaskCreate(db, store, ownerId, {
      ...pin,
      prompt: 'Large structured task.',
      units,
    });
    const read = await taskOrThrow(db, store, ownerId, created.id);
    expect(read.units).toHaveLength(MAX_KFACTORY_TASK_UNITS);
    expect(read.units.find(unit => unit.id === 'd0')?.conditions).toHaveLength(100);
    expect(read.units.find(unit => unit.id === 'd0')?.checklist).toHaveLength(
      MAX_KFACTORY_TASK_CHECKLIST_ITEMS
    );
    expect(read.units.find(unit => unit.id === 'x0')?.checklist).toHaveLength(
      MAX_KFACTORY_TASK_CHECKLIST_ITEMS
    );
  }, 180000);

  it('paginates task listings by keyset cursor with same-timestamp tie-breaking', async () => {
    const { store } = memoryStore();
    const ownerId = 'owner-task-pagination';
    const otherOwnerId = 'owner-task-pagination-other';
    const pin = await createConfigurationPin(db, store, ownerId);
    const otherPin = await createConfigurationPin(db, store, otherOwnerId);
    const created: KFactoryTaskSummary[] = [];
    for (const prompt of ['First task.', 'Second task.', 'Third task.']) {
      created.push(
        await appliedTaskCreate(db, store, ownerId, {
          ...pin,
          prompt,
        })
      );
    }
    const otherTask = await appliedTaskCreate(db, store, otherOwnerId, {
      ...otherPin,
      prompt: 'Other owner task.',
    });
    await db.execute(
      sql`update factory.tasks set created_at = '2026-01-01T00:00:00.123456Z' where owner_id = ${ownerId}`
    );

    const expectedIds = created.map(task => task.id).sort();
    const traversed: string[] = [];
    let cursor: string | null | undefined;
    for (let pageIndex = 0; pageIndex <= expectedIds.length; pageIndex += 1) {
      const page = await listKFactoryTasks(db, ownerId, {
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      expect(page.tasks).toHaveLength(1);
      traversed.push(page.tasks[0]!.id);
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    expect(traversed).toEqual(expectedIds);
    expect(new Set(traversed).size).toBe(3);

    const exact = await listKFactoryTasks(db, ownerId, { limit: 3 });
    expect(exact.tasks.map(task => task.id)).toEqual(expectedIds);
    expect(exact.nextCursor).toBeNull();

    const defaultPage = await listKFactoryTasks(db, ownerId);
    expect(defaultPage.tasks.map(task => task.id)).toEqual(expectedIds);
    expect(defaultPage.nextCursor).toBeNull();

    await expect(listKFactoryTasks(db, ownerId, { cursor: otherTask.id })).rejects.toBeInstanceOf(
      KFactoryTaskCursorError
    );
    await expect(
      listKFactoryTasks(db, ownerId, {
        cursor: '00000000-0000-4000-8000-000000000099',
      })
    ).rejects.toBeInstanceOf(KFactoryTaskCursorError);
    await expect(listKFactoryTasks(db, ownerId, { cursor: 'not-a-uuid' })).rejects.toBeInstanceOf(
      KFactoryTaskCursorError
    );
    await expect(listKFactoryTasks(db, ownerId, { limit: 0 })).rejects.toThrow(
      'KFactory task list input is invalid'
    );
  }, 60000);

  it('reuses warm cached content text and bounds uncached blob read concurrency', async () => {
    const { store, gets, maxInFlight } = memoryStore({
      beforeGet: async () => {
        await new Promise(resolve => setTimeout(resolve, 10));
      },
    });
    const ownerId = `owner-${randomUUID()}`;
    const pin = await createConfigurationPin(db, store, ownerId);
    const units = Array.from({ length: 12 }, (_, index) => ({
      id: `u${index}`,
      description: `Unit description ${index}`,
    }));
    const created = await appliedTaskCreate(db, store, ownerId, {
      ...pin,
      prompt: 'Cache and concurrency prompt.',
      units,
    });
    const getsBefore = gets();

    const first = await taskOrThrow(db, store, ownerId, created.id);
    const contentCount = 1 + units.length;
    expect(first.prompt).toBe('Cache and concurrency prompt.');
    expect(gets() - getsBefore).toBe(contentCount);
    expect(maxInFlight()).toBeLessThanOrEqual(KFACTORY_CONTENT_READ_CONCURRENCY);
    expect(maxInFlight()).toBeGreaterThan(1);

    const second = await taskOrThrow(db, store, ownerId, created.id);
    expect(second).toEqual(first);
    expect(gets() - getsBefore).toBe(contentCount);
  });

  it('loads the current task snapshot with reduced, pool-bounded parallel queries', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const pin = await createConfigurationPin(db, store, ownerId);
    const created = await appliedTaskCreate(db, store, ownerId, {
      ...pin,
      prompt: 'Parallel query prompt.',
      milestones: [{ id: 'm1', plan: 'Milestone plan.' }],
      units: [
        {
          id: 'u1',
          milestoneId: 'm1',
          description: 'Unit description.',
          checklist: [{ id: 'c1', label: 'Checklist label.' }],
        },
      ],
    });

    const { db: countedDb, stats } = instrumentedSelectDb(db);
    const read = await taskOrThrow(countedDb, store, ownerId, created.id);
    expect(read.prompt).toBe('Parallel query prompt.');
    expect(read.units).toHaveLength(1);
    expect(stats.selects).toBe(8);
    expect(stats.maxSnapshotActive).toBeGreaterThan(1);
    expect(stats.maxSnapshotActive).toBeLessThanOrEqual(KFACTORY_PG_POOL_MAX);
    expect(stats.maxActive).toBeLessThanOrEqual(KFACTORY_PG_POOL_MAX);
  });

  it('enforces deferred task constraints and rejects direct invalid task reference rows', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const pin = await createConfigurationPin(db, store, ownerId);
    const task = await appliedTaskCreate(db, store, ownerId, {
      ...pin,
      prompt: 'Constraint task.',
      milestones: [{ id: 'm1' }],
      units: [{ id: 'A', milestoneId: 'm1', description: 'Unit A.' }],
    });
    const constraint = await pool!.query<{
      condeferrable: boolean;
      condeferred: boolean;
      definition: string;
    }>(
      "select condeferrable, condeferred, pg_get_constraintdef(oid) as definition from pg_constraint where conname = 'factory_tasks_current_revision_fk'"
    );
    expect(constraint.rows).toHaveLength(1);
    expect(constraint.rows[0]).toMatchObject({ condeferrable: true, condeferred: true });
    expect(constraint.rows[0]?.definition).toMatch(
      /foreign key \(id, current_revision_id\) references factory\.task_revisions\(task_id, id\) deferrable initially deferred/i
    );

    const otherRevisionId = randomUUID();
    await expect(
      pool!.query('update factory.tasks set current_revision_id = $1 where id = $2', [
        otherRevisionId,
        task.id,
      ])
    ).rejects.toThrow('factory_tasks_current_revision_fk');
    expect(await taskOrThrow(db, store, ownerId, task.id)).toMatchObject({
      version: 1,
      currentRevisionId: task.currentRevisionId,
    });

    const badCondition = await pool!
      .query(
        `insert into factory.task_revision_unit_conditions
         (revision_id, unit_id, position, condition, prerequisite_unit_id, prerequisite_state)
       values ($1, 'A', 0, 'builtin:unknown', 'A', 'done')`,
        [task.currentRevisionId]
      )
      .catch(error => error);
    expect(constraintMessage(badCondition)).toContain('factory_task_unit_condition_key');
  });
});

describe('KFactory task list work bounds', () => {
  function deterministicTaskRow(index: number) {
    const suffix = index.toString(16).padStart(12, '0');
    return {
      id: `00000000-0000-4000-8000-${suffix}`,
      version: 1,
      currentRevisionId: `00000000-0000-4000-9000-${suffix}`,
      configurationId: `00000000-0000-4000-a000-${suffix}`,
      configurationRevisionId: `00000000-0000-4000-b000-${suffix}`,
      machineVersion: 1,
      createdAt: new Date(1_000_000 + index),
      updatedAt: new Date(1_000_000 + index),
    };
  }

  it('requests only one bounded page of limit + 1 rows from storage', async () => {
    const rows = Array.from({ length: 10_000 }, (_, index) => deterministicTaskRow(index));
    let scanned = 0;
    let requestedLimit: number | undefined;
    type StubQuery = {
      select(): StubQuery;
      from(): StubQuery;
      innerJoin(): StubQuery;
      where(): StubQuery;
      orderBy(): StubQuery;
      limit(value: number): StubQuery;
      then(
        onFulfilled: (value: typeof rows) => unknown,
        onRejected?: (reason: unknown) => unknown
      ): Promise<unknown>;
    };
    const query: StubQuery = {
      select: () => query,
      from: () => query,
      innerJoin: () => query,
      where: () => query,
      orderBy: () => query,
      limit(value) {
        requestedLimit = value;
        return query;
      },
      then(onFulfilled, onRejected) {
        const available = requestedLimit === undefined ? rows : rows.slice(0, requestedLimit);
        scanned += available.length;
        return Promise.resolve(available).then(onFulfilled, onRejected);
      },
    };
    const stubDb = { select: () => query } as unknown as KFactoryDatabase;

    const result = await listKFactoryTasks(stubDb, 'owner-bounded', { limit: 25 });
    expect(requestedLimit).toBe(26);
    expect(scanned).toBe(26);
    expect(result.tasks).toHaveLength(25);
    expect(result.nextCursor).toBe(rows[24]!.id);
  });

  it('keeps complete-list compatibility when no pagination parameters are supplied', async () => {
    const rows = Array.from({ length: DEFAULT_KFACTORY_TASK_LIST_LIMIT + 5 }, (_, index) =>
      deterministicTaskRow(index)
    );
    let requestedLimit: number | undefined;
    type StubQuery = {
      select(): StubQuery;
      from(): StubQuery;
      innerJoin(): StubQuery;
      where(): StubQuery;
      orderBy(): StubQuery;
      limit(value: number): StubQuery;
      then(
        onFulfilled: (value: typeof rows) => unknown,
        onRejected?: (reason: unknown) => unknown
      ): Promise<unknown>;
    };
    const query: StubQuery = {
      select: () => query,
      from: () => query,
      innerJoin: () => query,
      where: () => query,
      orderBy: () => query,
      limit(value) {
        requestedLimit = value;
        return query;
      },
      then(onFulfilled, onRejected) {
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    };
    const stubDb = { select: () => query } as unknown as KFactoryDatabase;

    const result = await listKFactoryTasks(stubDb, 'owner-legacy');
    expect(requestedLimit).toBeUndefined();
    expect(result.tasks).toHaveLength(rows.length);
    expect(result.nextCursor).toBeNull();
  });
});
