// @jest-own-postgres
import { randomUUID } from 'node:crypto';
import { and, count, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import {
  acceptKFactoryArtifact,
  acknowledgeKFactoryArtifactConsumption,
  publishKFactoryArtifact,
  recordKFactoryArtifactConsumption,
} from './artifacts';
import type { KFactoryBlobStore } from './blob-store';
import { createKFactoryConfiguration } from './configurations';
import { kfactoryPgConfig, type KFactoryDatabase } from './database';
import { createKFactoryDocument, reviseKFactoryDocument } from './documents';
import { publishKFactoryHandoff } from './handoffs';
import { createKFactoryTestDatabase, type KFactoryTestDatabase } from '@/tests/helpers/kfactory-db';
import { createKFactoryMessage } from './messages';
import { kfactoryJournal, taskRevisions } from './schema';
import {
  createKFactoryTask,
  getKFactoryTask,
  readKFactoryTaskRevision,
  reviseKFactoryTask,
  type CreateKFactoryTaskInput,
} from './tasks';
import { manualAssertions } from './transition-schema';
import {
  advanceKFactoryTransition,
  assertKFactoryCondition,
  getKFactoryTaskTransitions,
  kfactoryAssertionInputSchema,
  kfactoryTransitionInputSchema,
  type KFactoryAssertionInput,
  type KFactoryTransitionInput,
} from './transitions';
import { kfactoryWorkflowDefinitionSchema, type KFactoryWorkflowDefinition } from './workflows';
import {
  maximumSafeParallelWorkflow,
  prdDrivenWorkflow,
  quickFixWorkflow,
} from './workflows.fixture';

function memoryStore() {
  const objects = new Map<string, string>();
  const store: KFactoryBlobStore = {
    put: async (key, text) => {
      objects.set(key, text);
    },
    get: async key => {
      const text = objects.get(key);
      return text === undefined ? null : new Response(text).body;
    },
    delete: async key => {
      objects.delete(key);
    },
  };
  return { objects, store };
}

async function createConfigurationPin(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  workflow: KFactoryWorkflowDefinition
) {
  const result = await createKFactoryConfiguration(db, store, {
    ownerId,
    idempotencyKey: `config-${randomUUID()}`,
    workflow,
  });
  if (result.status !== 'applied')
    throw new Error(`Expected applied configuration (${result.status})`);
  return {
    configurationId: result.response.id,
    configurationRevisionId: result.response.currentRevisionId,
  };
}

async function createTask(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  workflow: KFactoryWorkflowDefinition,
  input: Omit<CreateKFactoryTaskInput, 'configurationId' | 'configurationRevisionId' | 'prompt'> & {
    prompt?: string;
  }
) {
  const pin = await createConfigurationPin(db, store, ownerId, workflow);
  const result = await createKFactoryTask(db, store, {
    ownerId,
    idempotencyKey: `task-${randomUUID()}`,
    input: { prompt: 'Transition test task.', ...pin, ...input },
  });
  if (result.status !== 'applied') throw new Error(`Expected applied task (${result.status})`);
  return { task: result.response, pin };
}

async function transitionsOrThrow(db: KFactoryDatabase, ownerId: string, taskId: string) {
  const read = await getKFactoryTaskTransitions(db, { ownerId, taskId });
  if (!read) throw new Error('Expected task transitions read');
  return read;
}

function measuredDatabase(pool: pg.Pool) {
  const counter = { queries: 0 };
  const db = drizzle(pool, {
    logger: {
      logQuery() {
        counter.queries += 1;
      },
    },
  });
  return { db, counter };
}

function assertInput(input: unknown): KFactoryAssertionInput {
  return kfactoryAssertionInputSchema.parse(input);
}

function transitionInput(input: unknown): KFactoryTransitionInput {
  return kfactoryTransitionInputSchema.parse(input);
}

async function appliedAssertion(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  input: unknown,
  key = `assert-${randomUUID()}`
) {
  const result = await assertKFactoryCondition(db, {
    ownerId,
    taskId,
    idempotencyKey: key,
    input: assertInput(input),
  });
  if (result.status !== 'applied') {
    throw new Error(`Expected applied assertion, got ${result.status}`);
  }
  return result.response;
}

async function advance(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  input: unknown,
  key = `advance-${randomUUID()}`
) {
  return advanceKFactoryTransition(db, {
    ownerId,
    taskId,
    idempotencyKey: key,
    input: transitionInput(input),
  });
}

async function appliedAdvance(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  input: unknown,
  key = `advance-${randomUUID()}`
) {
  const result = await advance(db, ownerId, taskId, input, key);
  if (result.status !== 'applied') {
    throw new Error(`Expected applied advances, got ${result.status}`);
  }
  return result.response;
}

async function createDocument(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  taskId: string,
  input: {
    name: string;
    unitId?: string | null;
    role?: string | null;
    mediaType?: string;
    content: string;
  }
) {
  const result = await createKFactoryDocument(db, store, {
    ownerId,
    taskId,
    idempotencyKey: `doc-${randomUUID()}`,
    input: { mediaType: 'text/markdown', ...input },
  });
  if (result.status !== 'applied') throw new Error(`Expected applied document (${result.status})`);
  return result.response;
}

async function publishArtifact(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  producerUnitId: string,
  documentRevisionId: string
) {
  const result = await publishKFactoryArtifact(db, {
    ownerId,
    taskId,
    idempotencyKey: `publish-${randomUUID()}`,
    input: { producerUnitId, documentRevisionId },
  });
  if (result.status !== 'applied')
    throw new Error(`Expected applied publication (${result.status})`);
  return result.response;
}

async function acceptArtifact(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  publicationId: string,
  expectedVersion: number
) {
  const result = await acceptKFactoryArtifact(db, {
    ownerId,
    taskId,
    publicationId,
    idempotencyKey: `accept-${randomUUID()}`,
    input: { expectedVersion },
  });
  if (result.status !== 'applied')
    throw new Error(`Expected applied acceptance (${result.status})`);
  return result.response;
}

async function consumeArtifact(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  publicationId: string,
  consumerUnitId: string,
  expectedConsumptionVersion: number
) {
  const result = await recordKFactoryArtifactConsumption(db, {
    ownerId,
    taskId,
    publicationId,
    idempotencyKey: `consume-${randomUUID()}`,
    input: { consumerUnitId, expectedConsumptionVersion },
  });
  if (result.status !== 'applied')
    throw new Error(`Expected applied consumption (${result.status})`);
  return result.response;
}

async function tableCounts(db: KFactoryDatabase, ownerId: string, taskId: string) {
  const [revisionCount] = await db
    .select({ value: count() })
    .from(taskRevisions)
    .where(eq(taskRevisions.taskId, taskId));
  const journalRows = await db
    .select({ id: kfactoryJournal.id })
    .from(kfactoryJournal)
    .where(eq(kfactoryJournal.taskId, taskId));
  const assertionRows = await db
    .select({ id: manualAssertions.id })
    .from(manualAssertions)
    .where(and(eq(manualAssertions.ownerId, ownerId), eq(manualAssertions.taskId, taskId)));
  return {
    revisions: revisionCount?.value ?? 0,
    journal: journalRows.length,
    assertions: assertionRows.length,
  };
}

const branchingWorkflow: KFactoryWorkflowDefinition = {
  schemaVersion: 1,
  decompositionStrategy: 'parallel_branches',
  consumerChangePolicy: 'notify',
  documentRoles: [],
  contextSelectors: [],
  taskMachine: {
    name: 'branch-task',
    version: 1,
    states: ['open', 'active', 'done'],
    initial: 'open',
    terminal: ['done'],
    conditions: [
      {
        id: 'units-done',
        implementation: 'builtin:work_item_state',
        bindings: { state: 'done' },
      },
    ],
    transitions: [
      { id: 'start', from: 'open', to: 'active', conditions: [], priority: 1 },
      { id: 'finish', from: 'active', to: 'done', conditions: ['units-done'], priority: 1 },
    ],
  },
  unitMachine: {
    name: 'branch-unit',
    version: 1,
    states: ['pending', 'working', 'done'],
    initial: 'pending',
    terminal: ['done'],
    conditions: [
      {
        id: 'producer-done',
        implementation: 'builtin:work_item_state',
        bindings: { state: 'done' },
      },
      { id: 'manual-gate', implementation: 'manual:assertion', bindings: {} },
    ],
    transitions: [
      { id: 'start-work', from: 'pending', to: 'working', conditions: [], priority: 1 },
      {
        id: 'finish-work',
        from: 'working',
        to: 'done',
        conditions: ['producer-done'],
        priority: 1,
      },
      {
        id: 'manual-finish',
        from: 'working',
        to: 'done',
        conditions: ['manual-gate'],
        priority: 2,
      },
    ],
  },
};

function driftWorkflow(
  policy: KFactoryWorkflowDefinition['consumerChangePolicy']
): KFactoryWorkflowDefinition {
  return {
    schemaVersion: 1,
    decompositionStrategy: 'single_unit',
    consumerChangePolicy: policy,
    documentRoles: ['contract'],
    contextSelectors: [],
    taskMachine: {
      name: `drift-task-${policy}`,
      version: 1,
      states: ['open', 'done'],
      initial: 'open',
      terminal: ['done'],
      conditions: [],
      transitions: [{ id: 'complete', from: 'open', to: 'done', conditions: [], priority: 1 }],
    },
    unitMachine: {
      name: `drift-unit-${policy}`,
      version: 1,
      states: ['planned', 'done'],
      initial: 'planned',
      terminal: ['done'],
      conditions: [],
      transitions: [{ id: 'complete', from: 'planned', to: 'done', conditions: [], priority: 1 }],
    },
  };
}

const batchedConditionsWorkflow: KFactoryWorkflowDefinition = {
  schemaVersion: 1,
  decompositionStrategy: 'parallel_branches',
  consumerChangePolicy: 'acknowledge',
  documentRoles: ['contract', 'note'],
  contextSelectors: [],
  taskMachine: {
    name: 'batch-task',
    version: 1,
    states: ['open', 'done'],
    initial: 'open',
    terminal: ['done'],
    conditions: [
      { id: 'task-manual', implementation: 'manual:assertion', bindings: {} },
      { id: 'task-note', implementation: 'builtin:document_role', bindings: { role: 'note' } },
    ],
    transitions: [
      {
        id: 'finish-task',
        from: 'open',
        to: 'done',
        conditions: ['task-manual', 'task-note'],
        priority: 1,
      },
    ],
  },
  unitMachine: {
    name: 'batch-unit',
    version: 1,
    states: ['pending', 'done'],
    initial: 'pending',
    terminal: ['done'],
    conditions: [
      { id: 'manual-gate', implementation: 'manual:assertion', bindings: {} },
      { id: 'unit-note', implementation: 'builtin:document_role', bindings: { role: 'note' } },
      {
        id: 'unit-handoff',
        implementation: 'builtin:handoff_present',
        bindings: { kind: 'intermediate' },
      },
      {
        id: 'contract-accepted',
        implementation: 'builtin:artifact_accepted',
        bindings: { role: 'contract' },
      },
    ],
    transitions: [
      {
        id: 'finish',
        from: 'pending',
        to: 'done',
        conditions: ['manual-gate', 'unit-note', 'unit-handoff', 'contract-accepted'],
        priority: 1,
      },
    ],
  },
};

const manualWorkflow: KFactoryWorkflowDefinition = {
  schemaVersion: 1,
  decompositionStrategy: 'single_unit',
  consumerChangePolicy: 'notify',
  documentRoles: [],
  contextSelectors: [],
  taskMachine: {
    name: 'manual-task',
    version: 1,
    states: ['open', 'done'],
    initial: 'open',
    terminal: ['done'],
    conditions: [],
    transitions: [{ id: 'complete', from: 'open', to: 'done', conditions: [], priority: 1 }],
  },
  unitMachine: {
    name: 'manual-unit',
    version: 1,
    states: ['pending', 'done'],
    initial: 'pending',
    terminal: ['done'],
    conditions: [{ id: 'manual-gate', implementation: 'manual:assertion', bindings: {} }],
    transitions: [
      { id: 'gate', from: 'pending', to: 'done', conditions: ['manual-gate'], priority: 1 },
    ],
  },
};

describe('KFactory transitions and assertions with real PostgreSQL', () => {
  let testDatabase: KFactoryTestDatabase | undefined;
  let pool: pg.Pool | undefined;
  let db: KFactoryDatabase;

  beforeAll(async () => {
    testDatabase = await createKFactoryTestDatabase('factory_transitions_test');
    pool = testDatabase.pool;
    db = testDatabase.db;
  });

  afterAll(async () => {
    await testDatabase?.cleanup();
  });

  it('uses built-in default machines when the pinned configuration has no workflow', async () => {
    const { store } = memoryStore();
    const ownerId = `default-owner-${randomUUID()}`;
    const configuration = await createKFactoryConfiguration(db, store, {
      ownerId,
      idempotencyKey: `default-config-${randomUUID()}`,
    });
    if (configuration.status !== 'applied') throw new Error('Expected applied configuration');
    const created = await createKFactoryTask(db, store, {
      ownerId,
      idempotencyKey: `default-task-${randomUUID()}`,
      input: {
        configurationId: configuration.response.id,
        configurationRevisionId: configuration.response.currentRevisionId,
        prompt: 'Default workflow task.',
        units: [{ id: 'A', description: 'Default unit.' }],
      },
    });
    if (created.status !== 'applied') throw new Error('Expected applied task');
    const taskId = created.response.id;
    const initial = await transitionsOrThrow(db, ownerId, taskId);
    expect(initial.task).toMatchObject({ state: 'open', commandEdges: ['complete'] });
    expect(initial.units[0]).toMatchObject({
      state: 'pending',
      commandEdges: ['start'],
      version: 1,
    });
    const started = await appliedAdvance(db, ownerId, taskId, {
      target: { kind: 'unit', unitId: 'A' },
      transitionId: 'start',
      expectedVersion: 1,
      expectedUnitVersion: 1,
    });
    expect(started).toMatchObject({
      fired: true,
      taskVersion: 2,
      state: 'in-progress',
      unitVersion: 2,
    });
    const unitDone = await appliedAdvance(db, ownerId, taskId, {
      target: { kind: 'unit', unitId: 'A' },
      transitionId: 'complete',
      expectedVersion: 2,
      expectedUnitVersion: 2,
    });
    expect(unitDone).toMatchObject({ fired: true, taskVersion: 3, state: 'done', unitVersion: 3 });
    const taskDone = await appliedAdvance(db, ownerId, taskId, {
      target: { kind: 'task' },
      transitionId: 'complete',
      expectedVersion: 3,
    });
    expect(taskDone).toMatchObject({
      fired: true,
      taskVersion: 4,
      state: 'done',
      taskState: 'done',
    });
  });

  it('keeps reads write-free and runs the direct quick-fix path with guarded versions and replay', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, quickFixWorkflow, {
      units: [{ id: 'A', description: 'Apply the quick fix.' }],
    });

    const beforeRead = await tableCounts(db, ownerId, task.id);
    const initial = await transitionsOrThrow(db, ownerId, task.id);
    expect(initial).toMatchObject({
      taskId: task.id,
      version: 1,
      consumerChangePolicy: 'notify',
      readyUnits: ['A'],
      task: {
        target: { kind: 'task' },
        state: 'open',
        machineVersion: 1,
        version: 1,
        terminal: false,
        readyTransitions: [],
        commandEdges: ['complete'],
      },
    });
    expect(initial.units).toHaveLength(1);
    expect(initial.units[0]).toMatchObject({
      target: { kind: 'unit', unitId: 'A' },
      state: 'todo',
      machineVersion: 1,
      version: 1,
      terminal: false,
      graphReady: true,
      readyTransitions: [],
      commandEdges: ['complete'],
    });
    expect(initial.units[0]?.pendingEdges).toEqual([
      {
        id: 'complete',
        from: 'todo',
        to: 'done',
        priority: 1,
        kind: 'command',
        ready: true,
        conditions: [],
        dependencyWaitingReasons: [],
        driftBlocking: false,
        waitingReasons: [],
      },
    ]);
    expect(await tableCounts(db, ownerId, task.id)).toEqual(beforeRead);

    const requiresCommand = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'A' },
      expectedVersion: 1,
      expectedUnitVersion: 1,
    });
    expect(requiresCommand).toMatchObject({
      fired: false,
      reason: 'requires_command',
      state: 'todo',
      unitVersion: 1,
    });
    expect(await tableCounts(db, ownerId, task.id)).toEqual(beforeRead);

    const invalidTarget = await assertKFactoryCondition(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `invalid-${randomUUID()}`,
      input: assertInput({
        target: { kind: 'unit', unitId: 'A' },
        conditionId: 'complete',
        asserted: true,
        expectedVersion: 1,
        expectedAssertionVersion: 0,
      }),
    });
    expect(invalidTarget).toEqual({ status: 'invalid_request' });

    const replayKey = `unit-complete-${randomUUID()}`;
    const completeUnitInput = transitionInput({
      target: { kind: 'unit', unitId: 'A' },
      transitionId: 'complete',
      expectedVersion: 1,
      expectedUnitVersion: 1,
    });
    const fired = await appliedAdvance(db, ownerId, task.id, completeUnitInput, replayKey);
    expect(fired).toMatchObject({
      fired: true,
      taskVersion: 2,
      target: { kind: 'unit', unitId: 'A' },
      transition: { id: 'complete', from: 'todo', to: 'done', priority: 1 },
      state: 'done',
      taskState: 'open',
      unitVersion: 2,
    });
    if (!fired.fired) throw new Error('Expected fired transition');
    const replay = await advance(db, ownerId, task.id, completeUnitInput, replayKey);
    expect(replay.status).toBe('replayed');
    if (replay.status !== 'replayed') throw new Error('Expected replay');
    expect(replay.response).toEqual(fired);
    expect(await tableCounts(db, ownerId, task.id)).toEqual({
      revisions: 2,
      journal: 2,
      assertions: 0,
    });

    const unavailable = await advance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'A' },
      transitionId: 'complete',
      expectedVersion: 2,
      expectedUnitVersion: 2,
    });
    expect(unavailable).toEqual({ status: 'transition_not_available' });

    const staleTask = await advance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'A' },
      transitionId: 'complete',
      expectedVersion: 1,
      expectedUnitVersion: 2,
    });
    expect(staleTask).toEqual({ status: 'stale_version' });
    const staleUnit = await advance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'A' },
      transitionId: 'complete',
      expectedVersion: 2,
      expectedUnitVersion: 1,
    });
    expect(staleUnit).toEqual({ status: 'stale_unit_version' });

    const taskComplete = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'task' },
      transitionId: 'complete',
      expectedVersion: 2,
    });
    expect(taskComplete).toMatchObject({
      fired: true,
      taskVersion: 3,
      state: 'done',
      taskState: 'done',
      unitVersion: null,
    });
    const terminal = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'task' },
      expectedVersion: 3,
    });
    expect(terminal).toMatchObject({ fired: false, reason: 'terminal', state: 'done' });

    const currentRead = await getKFactoryTask(db, store, ownerId, task.id);
    expect(currentRead).toMatchObject({
      version: 3,
      state: 'done',
      taskMachineVersion: 1,
      units: [{ id: 'A', state: 'done', version: 2 }],
    });
    const revisionOne = await readKFactoryTaskRevision(
      db,
      store,
      ownerId,
      task.id,
      task.currentRevisionId
    );
    expect(revisionOne).toMatchObject({
      version: 1,
      state: 'open',
      taskMachineVersion: 1,
      units: [{ id: 'A', state: 'todo', version: 1 }],
    });
    const revisionTwo = await readKFactoryTaskRevision(
      db,
      store,
      ownerId,
      task.id,
      fired.currentRevisionId
    );
    expect(revisionTwo).toMatchObject({
      version: 2,
      state: 'open',
      units: [{ id: 'A', state: 'done', version: 2 }],
    });
  });

  it('exercises the task machine and branching A to B/C to D readiness with manual withdrawal', async () => {
    const { store } = memoryStore();
    const ownerId = `branch-owner-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, branchingWorkflow, {
      units: [
        {
          id: 'A',
          description: 'Producer work.',
          checklist: [{ id: 'prep', label: 'Prepared the work.' }],
        },
        {
          id: 'B',
          description: 'Branch B.',
          conditions: [{ condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' }],
        },
        {
          id: 'C',
          description: 'Branch C.',
          conditions: [{ condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' }],
        },
        {
          id: 'D',
          description: 'Join D.',
          conditions: [
            { condition: 'builtin:work_item_state', workItemId: 'B', state: 'done' },
            { condition: 'builtin:work_item_state', workItemId: 'C', state: 'done' },
          ],
        },
      ],
    });

    const dependencyAssert = await assertKFactoryCondition(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `dep-${randomUUID()}`,
      input: assertInput({
        target: { kind: 'unit', unitId: 'B' },
        conditionId: 'producer-done',
        asserted: true,
        expectedVersion: 1,
        expectedAssertionVersion: 0,
      }),
    });
    expect(dependencyAssert).toEqual({ status: 'invalid_request' });

    const initial = await transitionsOrThrow(db, ownerId, task.id);
    expect(initial.readyUnits).toEqual(['A']);
    expect(initial.task.pendingEdges.map(edge => [edge.id, edge.ready])).toEqual([['start', true]]);
    expect(initial.units[1]).toMatchObject({
      target: { kind: 'unit', unitId: 'B' },
      graphReady: false,
      readyTransitions: [],
      commandEdges: [],
    });
    expect(initial.units[1]?.dependencyWaitingReasons).toEqual([
      {
        kind: 'dependency',
        condition: 'builtin:work_item_state',
        workItemId: 'A',
        expectedState: 'done',
        currentState: 'pending',
        reason: 'work_item_state_unsatisfied',
      },
    ]);
    expect(initial.units[3]?.dependencyWaitingReasons).toHaveLength(2);

    const checklistEdit = await reviseKFactoryTask(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `checklist-${randomUUID()}`,
      input: {
        expectedVersion: 1,
        units: [
          {
            id: 'A',
            description: 'Producer work.',
            checklist: [{ id: 'prep', label: 'Prepared the work.', done: true }],
          },
          {
            id: 'B',
            description: 'Branch B.',
            conditions: [{ condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' }],
          },
          {
            id: 'C',
            description: 'Branch C.',
            conditions: [{ condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' }],
          },
          {
            id: 'D',
            description: 'Join D.',
            conditions: [
              { condition: 'builtin:work_item_state', workItemId: 'B', state: 'done' },
              { condition: 'builtin:work_item_state', workItemId: 'C', state: 'done' },
            ],
          },
        ],
      },
    });
    if (checklistEdit.status !== 'applied') throw new Error('Expected checklist edit');
    await createKFactoryMessage(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `message-${randomUUID()}`,
      input: { kind: 'update', body: 'A is done and B is ready to proceed.' },
    });
    const afterInformational = await transitionsOrThrow(db, ownerId, task.id);
    expect(afterInformational.version).toBe(2);
    expect(afterInformational.readyUnits).toEqual(['A']);
    expect(afterInformational.units[0]).toMatchObject({ state: 'pending', version: 1 });

    const taskStart = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'task' },
      transitionId: 'start',
      expectedVersion: 2,
    });
    expect(taskStart).toMatchObject({ fired: true, taskVersion: 3, state: 'active' });
    const taskWaiting = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'task' },
      expectedVersion: 3,
    });
    expect(taskWaiting).toMatchObject({ fired: false, reason: 'waiting', state: 'active' });

    const aStart = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'A' },
      transitionId: 'start-work',
      expectedVersion: 3,
      expectedUnitVersion: 1,
    });
    expect(aStart).toMatchObject({ fired: true, taskVersion: 4, state: 'working', unitVersion: 2 });
    const aDone = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'A' },
      transitionId: 'finish-work',
      expectedVersion: 4,
      expectedUnitVersion: 2,
    });
    expect(aDone).toMatchObject({ fired: true, taskVersion: 5, state: 'done', unitVersion: 3 });

    const afterA = await transitionsOrThrow(db, ownerId, task.id);
    expect(afterA.readyUnits).toEqual(['B', 'C']);
    expect(afterA.units[1]?.graphReady).toBe(true);
    expect(afterA.units[1]?.commandEdges).toEqual(['start-work']);
    expect(afterA.units[3]?.graphReady).toBe(false);
    expect(afterA.units[3]?.commandEdges).toEqual([]);

    const blockedD = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'D' },
      transitionId: 'start-work',
      expectedVersion: 5,
      expectedUnitVersion: 1,
    });
    expect(blockedD).toMatchObject({ fired: false, reason: 'blocked', state: 'pending' });

    const bStart = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'B' },
      transitionId: 'start-work',
      expectedVersion: 5,
      expectedUnitVersion: 1,
    });
    expect(bStart).toMatchObject({ fired: true, taskVersion: 6, state: 'working' });
    const bDone = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'B' },
      transitionId: 'finish-work',
      expectedVersion: 6,
      expectedUnitVersion: 2,
    });
    expect(bDone).toMatchObject({ fired: true, taskVersion: 7, state: 'done' });
    const afterBDone = await transitionsOrThrow(db, ownerId, task.id);
    expect(afterBDone.readyUnits).toEqual(['C']);
    expect(afterBDone.units[3]?.dependencyWaitingReasons).toHaveLength(1);
    expect(afterBDone.units[3]?.dependencyWaitingReasons[0]?.workItemId).toBe('C');

    const cStart = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'C' },
      transitionId: 'start-work',
      expectedVersion: 7,
      expectedUnitVersion: 1,
    });
    expect(cStart).toMatchObject({ fired: true, taskVersion: 8, state: 'working' });
    const cDone = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'C' },
      transitionId: 'finish-work',
      expectedVersion: 8,
      expectedUnitVersion: 2,
    });
    expect(cDone).toMatchObject({ fired: true, taskVersion: 9, state: 'done' });

    const dStart = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'D' },
      transitionId: 'start-work',
      expectedVersion: 9,
      expectedUnitVersion: 1,
    });
    expect(dStart).toMatchObject({
      fired: true,
      taskVersion: 10,
      state: 'working',
      unitVersion: 2,
    });

    const firstManualAssert = await appliedAssertion(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'D' },
      conditionId: 'manual-gate',
      asserted: true,
      expectedVersion: 10,
      expectedAssertionVersion: 0,
    });
    expect(firstManualAssert).toMatchObject({ asserted: true, version: 1, namespace: 'planning' });
    const withdrawCommitted = await appliedAssertion(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'D' },
      conditionId: 'manual-gate',
      asserted: false,
      expectedVersion: 10,
      expectedAssertionVersion: 1,
    });
    expect(withdrawCommitted).toMatchObject({ asserted: false, version: 2 });

    const afterWithdrawal = await transitionsOrThrow(db, ownerId, task.id);
    expect(afterWithdrawal.units[3]?.pendingEdges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'manual-finish',
          ready: false,
          conditions: [
            expect.objectContaining({
              conditionId: 'manual-gate',
              satisfied: false,
              reason: 'manual_assertion_withdrawn',
            }),
          ],
        }),
      ])
    );
    const withdrawnAttempt = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'D' },
      transitionId: 'manual-finish',
      expectedVersion: 10,
      expectedUnitVersion: 2,
    });
    expect(withdrawnAttempt).toMatchObject({ fired: false, reason: 'waiting', state: 'working' });

    await appliedAssertion(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'D' },
      conditionId: 'manual-gate',
      asserted: true,
      expectedVersion: 10,
      expectedAssertionVersion: 2,
    });
    const manualFinish = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'D' },
      transitionId: 'manual-finish',
      expectedVersion: 10,
      expectedUnitVersion: 2,
    });
    expect(manualFinish).toMatchObject({
      fired: true,
      taskVersion: 11,
      transition: { id: 'manual-finish', priority: 2 },
      state: 'done',
      unitVersion: 3,
    });

    const taskFinish = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'task' },
      expectedVersion: 11,
    });
    expect(taskFinish).toMatchObject({
      fired: true,
      taskVersion: 12,
      state: 'done',
      taskState: 'done',
    });
  });

  it('evaluates document roles, handoffs and accepted artifacts on reads and before advance', async () => {
    const { store } = memoryStore();
    const ownerId = `prd-owner-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, prdDrivenWorkflow, {
      units: [{ id: 'A', description: 'Implement the PRD feature.' }],
    });

    const initial = await transitionsOrThrow(db, ownerId, task.id);
    expect(initial.readyUnits).toEqual([]);
    expect(initial.task).toMatchObject({
      state: 'open',
      readyTransitions: [],
    });
    expect(initial.task.waitingReasons).toEqual([
      {
        kind: 'condition',
        conditionId: 'prd-present',
        status: 'unsatisfied',
        reason: 'document_role_missing',
      },
    ]);

    await createKFactoryMessage(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `message-${randomUUID()}`,
      input: { kind: 'update', body: 'PRD approved and ready to plan.' },
    });
    const withoutPrd = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'task' },
      expectedVersion: 1,
    });
    expect(withoutPrd).toMatchObject({ fired: false, reason: 'waiting', state: 'open' });

    const unitBuiltinAssert = await assertKFactoryCondition(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `builtin-${randomUUID()}`,
      input: assertInput({
        target: { kind: 'unit', unitId: 'A' },
        conditionId: 'validation-note-present',
        asserted: true,
        expectedVersion: 1,
        expectedAssertionVersion: 0,
      }),
    });
    expect(unitBuiltinAssert).toEqual({ status: 'invalid_request' });
    const taskBuiltinAssert = await assertKFactoryCondition(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `builtin-task-${randomUUID()}`,
      input: assertInput({
        target: { kind: 'task' },
        conditionId: 'prd-present',
        asserted: true,
        expectedVersion: 1,
        expectedAssertionVersion: 0,
      }),
    });
    expect(taskBuiltinAssert).toEqual({ status: 'invalid_request' });

    await createDocument(db, store, ownerId, task.id, {
      name: 'prd.md',
      role: 'prd',
      content: '# PRD\n\nShip the feature.',
    });
    const planTask = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'task' },
      expectedVersion: 1,
    });
    expect(planTask).toMatchObject({ fired: true, taskVersion: 2, state: 'planned' });

    const submitPlan = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'A' },
      expectedVersion: 2,
      expectedUnitVersion: 1,
    });
    expect(submitPlan).toMatchObject({
      fired: true,
      taskVersion: 3,
      state: 'implementing',
      unitVersion: 2,
    });

    const noContract = await transitionsOrThrow(db, ownerId, task.id);
    expect(noContract.units[0]?.readyTransitions).toEqual([]);
    expect(noContract.units[0]?.waitingReasons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          conditionId: 'contract-accepted',
          reason: 'artifact_not_accepted',
        }),
        expect.objectContaining({ conditionId: 'handoff-ready', reason: 'handoff_absent' }),
      ])
    );

    const contract = await createDocument(db, store, ownerId, task.id, {
      name: 'contract.yaml',
      role: 'contract',
      content: 'kind: contract\nversion: 1\n',
    });
    const contractPublication = await publishArtifact(
      db,
      ownerId,
      task.id,
      'A',
      contract.currentRevision.id
    );
    await acceptArtifact(db, ownerId, task.id, contractPublication.id, 0);

    const noHandoff = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'A' },
      expectedVersion: 3,
      expectedUnitVersion: 2,
    });
    expect(noHandoff).toMatchObject({ fired: false, reason: 'waiting', state: 'implementing' });

    const handoff = await publishKFactoryHandoff(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `handoff-${randomUUID()}`,
      input: {
        unitId: 'A',
        expectedVersion: 0,
        kind: 'intermediate',
        summary: 'Implementation ready.',
        notes: 'Contract and implementation are ready.',
      },
    });
    if (handoff.status !== 'applied') throw new Error('Expected applied handoff');

    const withHandoff = await transitionsOrThrow(db, ownerId, task.id);
    expect(withHandoff.units[0]?.readyTransitions).toEqual(['validate']);

    const validate = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'A' },
      expectedVersion: 3,
      expectedUnitVersion: 2,
    });
    expect(validate).toMatchObject({
      fired: true,
      taskVersion: 4,
      state: 'validating',
      unitVersion: 3,
    });

    const missingValidationNote = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'A' },
      expectedVersion: 4,
      expectedUnitVersion: 3,
    });
    expect(missingValidationNote).toMatchObject({ fired: false, reason: 'waiting' });

    await createDocument(db, store, ownerId, task.id, {
      name: 'validation-note.md',
      unitId: null,
      role: 'validation-note',
      content: 'Validation passed.',
    });
    const finish = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'A' },
      expectedVersion: 4,
      expectedUnitVersion: 3,
    });
    expect(finish).toMatchObject({
      fired: true,
      taskVersion: 5,
      state: 'done',
      unitVersion: 4,
    });

    const docs = await createDocument(db, store, ownerId, task.id, {
      name: 'wrong-scope-note.md',
      unitId: null,
      role: 'validation-note',
      content: 'Replacement note.',
    });
    expect(docs.retiredAt).toBeNull();

    const completeTask = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'task' },
      expectedVersion: 5,
    });
    expect(completeTask).toMatchObject({
      fired: true,
      taskVersion: 6,
      state: 'done',
      taskState: 'done',
    });

    const journalRows = await db
      .select()
      .from(kfactoryJournal)
      .where(eq(kfactoryJournal.taskId, task.id));
    expect(journalRows.filter(row => row.action === 'fire_transition')).toHaveLength(5);
    expect(journalRows.every(row => row.actorKind === 'user')).toBe(true);
    const serializedJournal = JSON.stringify(journalRows);
    for (const hidden of [
      'Ship the feature.',
      'kind: contract',
      'Validation passed.',
      'PRD approved and ready to plan.',
    ]) {
      expect(serializedJournal).not.toContain(hidden);
    }

    const { task: promptOnly } = await createTask(db, store, ownerId, prdDrivenWorkflow, {});
    await createDocument(db, store, ownerId, promptOnly.id, {
      name: 'prd.md',
      role: 'prd',
      content: '# Prompt-only PRD',
    });
    const planned = await appliedAdvance(db, ownerId, promptOnly.id, {
      target: { kind: 'task' },
      expectedVersion: 1,
    });
    expect(planned).toMatchObject({ fired: true, taskVersion: 2, state: 'planned' });
    const unavailableRead = await transitionsOrThrow(db, ownerId, promptOnly.id);
    expect(unavailableRead.task.pendingEdges).toEqual([
      expect.objectContaining({
        id: 'complete',
        kind: 'conditional',
        ready: false,
        conditions: [
          expect.objectContaining({
            conditionId: 'units-done',
            status: 'unavailable',
            satisfied: false,
            reason: 'work_item_state_no_units',
          }),
        ],
      }),
    ]);
    expect(unavailableRead.task.waitingReasons).toEqual([
      {
        kind: 'condition',
        conditionId: 'units-done',
        status: 'unavailable',
        reason: 'work_item_state_no_units',
      },
    ]);
    const unavailableAdvance = await appliedAdvance(db, ownerId, promptOnly.id, {
      target: { kind: 'task' },
      expectedVersion: 2,
    });
    expect(unavailableAdvance).toMatchObject({ fired: false, reason: 'waiting', state: 'planned' });
  });

  it('invalidates stale simulations for both consumers and requires reconciled pins plus matching builds', async () => {
    const { store } = memoryStore();
    const ownerId = `parallel-owner-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, maximumSafeParallelWorkflow, {
      units: [
        { id: 'P', description: 'Producer unfinished.' },
        { id: 'B', description: 'Consumer B.' },
        { id: 'C', description: 'Consumer C.' },
        {
          id: 'D',
          description: 'Join D.',
          conditions: [
            { condition: 'builtin:work_item_state', workItemId: 'B', state: 'done' },
            { condition: 'builtin:work_item_state', workItemId: 'C', state: 'done' },
          ],
        },
      ],
    });

    const contract = await createDocument(db, store, ownerId, task.id, {
      name: 'contract.yaml',
      role: 'contract',
      content: 'kind: contract\nrevision: 1\n',
    });
    const publicationV1 = await publishArtifact(
      db,
      ownerId,
      task.id,
      'P',
      contract.currentRevision.id
    );
    await acceptArtifact(db, ownerId, task.id, publicationV1.id, 0);

    const enterB = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'B' },
      expectedVersion: 1,
      expectedUnitVersion: 1,
    });
    expect(enterB).toMatchObject({
      fired: true,
      taskVersion: 2,
      state: 'implementing',
      unitVersion: 2,
    });
    const enterC = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'C' },
      expectedVersion: 2,
      expectedUnitVersion: 1,
    });
    expect(enterC).toMatchObject({
      fired: true,
      taskVersion: 3,
      state: 'implementing',
      unitVersion: 2,
    });
    expect(await getKFactoryTask(db, store, ownerId, task.id)).toMatchObject({
      units: expect.arrayContaining([expect.objectContaining({ id: 'P', state: 'planned' })]),
    });

    const consumptionB = await consumeArtifact(db, ownerId, task.id, publicationV1.id, 'B', 0);
    const consumptionC = await consumeArtifact(db, ownerId, task.id, publicationV1.id, 'C', 0);
    expect(consumptionB.version).toBe(1);
    expect(consumptionC.version).toBe(1);

    const badSimulation = await assertKFactoryCondition(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `bad-sim-${randomUUID()}`,
      input: assertInput({
        target: { kind: 'unit', unitId: 'B' },
        conditionId: 'deployment-asserted',
        asserted: true,
        expectedVersion: 3,
        expectedAssertionVersion: 0,
        simulation: {
          contractPublicationId: randomUUID(),
          environment: 'staging-sim',
          build: 'sim-build-1',
        },
      }),
    });
    expect(badSimulation).toEqual({ status: 'invalid_request' });
    expect(
      kfactoryAssertionInputSchema.safeParse({
        target: { kind: 'unit', unitId: 'B' },
        conditionId: 'deployment-asserted',
        asserted: false,
        expectedVersion: 3,
        expectedAssertionVersion: 0,
        simulation: {
          contractPublicationId: publicationV1.id,
          environment: 'staging-sim',
          build: 'sim-build-1',
        },
      }).success
    ).toBe(false);

    const beforeDeployment = await transitionsOrThrow(db, ownerId, task.id);
    expect(
      beforeDeployment.units.find(unit => unit.target.kind === 'unit' && unit.target.unitId === 'B')
    ).toMatchObject({
      state: 'implementing',
      readyTransitions: [],
      waitingReasons: [
        {
          kind: 'condition',
          conditionId: 'deployment-asserted',
          status: 'unsatisfied',
          reason: 'manual_assertion_unsatisfied',
        },
      ],
    });

    const simulationV1 = {
      contractPublicationId: publicationV1.id,
      environment: 'staging-sim',
      build: 'sim-build-1',
    };
    await appliedAssertion(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'B' },
      conditionId: 'deployment-asserted',
      asserted: true,
      expectedVersion: 3,
      expectedAssertionVersion: 0,
      simulation: simulationV1,
    });
    await appliedAssertion(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'C' },
      conditionId: 'deployment-asserted',
      asserted: true,
      expectedVersion: 3,
      expectedAssertionVersion: 0,
      simulation: simulationV1,
    });
    const eligibleV1 = await transitionsOrThrow(db, ownerId, task.id);
    for (const unitId of ['B', 'C']) {
      expect(
        eligibleV1.units.find(unit => unit.target.kind === 'unit' && unit.target.unitId === unitId)
          ?.readyTransitions
      ).toEqual(['start-validation']);
    }

    const revisedContract = await reviseKFactoryDocument(db, store, {
      ownerId,
      taskId: task.id,
      documentId: contract.id,
      idempotencyKey: `revise-${randomUUID()}`,
      input: { expectedVersion: 1, content: 'kind: contract\nrevision: 2\n', role: 'contract' },
    });
    if (revisedContract.status !== 'applied') throw new Error('Expected revised contract');
    const publicationV2 = await publishArtifact(
      db,
      ownerId,
      task.id,
      'P',
      revisedContract.response.currentRevision.id
    );
    await acceptArtifact(db, ownerId, task.id, publicationV2.id, 0);

    const stale = await transitionsOrThrow(db, ownerId, task.id);
    for (const unitId of ['B', 'C']) {
      const unit = stale.units.find(
        item => item.target.kind === 'unit' && item.target.unitId === unitId
      );
      expect(unit?.readyTransitions).toEqual([]);
      expect(unit?.waitingReasons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'condition',
            conditionId: 'deployment-asserted',
            reason: 'simulation_contract_superseded',
          }),
          expect.objectContaining({
            kind: 'drift',
            reason: 'consumer_revalidation_required',
            pinnedPublicationId: publicationV1.id,
            latestPublicationId: publicationV2.id,
          }),
        ])
      );
      expect(unit?.drift).toEqual([
        expect.objectContaining({
          blocking: true,
          requiredAction: 'revalidate',
          pinnedPublicationVersion: 1,
          latestPublicationVersion: 2,
        }),
      ]);
      expect(unit?.assertions[0]?.simulation).toMatchObject(simulationV1);
    }
    const staleAdvance = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'B' },
      expectedVersion: 3,
      expectedUnitVersion: 2,
    });
    expect(staleAdvance).toMatchObject({ fired: false, state: 'implementing' });

    await consumeArtifact(db, ownerId, task.id, publicationV2.id, 'B', 1);
    await consumeArtifact(db, ownerId, task.id, publicationV2.id, 'C', 1);
    const reconciled = await transitionsOrThrow(db, ownerId, task.id);
    for (const unitId of ['B', 'C']) {
      const unit = reconciled.units.find(
        item => item.target.kind === 'unit' && item.target.unitId === unitId
      );
      expect(unit?.drift).toEqual([]);
      expect(unit?.readyTransitions).toEqual([]);
      expect(unit?.waitingReasons).toEqual([
        {
          kind: 'condition',
          conditionId: 'deployment-asserted',
          status: 'unsatisfied',
          reason: 'simulation_contract_superseded',
        },
      ]);
    }

    const simulationV2 = {
      contractPublicationId: publicationV2.id,
      environment: 'staging-sim',
      build: 'sim-build-2',
    };
    await appliedAssertion(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'B' },
      conditionId: 'deployment-asserted',
      asserted: true,
      expectedVersion: 3,
      expectedAssertionVersion: 1,
      simulation: simulationV2,
    });
    await appliedAssertion(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'C' },
      conditionId: 'deployment-asserted',
      asserted: true,
      expectedVersion: 3,
      expectedAssertionVersion: 1,
      simulation: simulationV2,
    });
    const eligibleV2 = await transitionsOrThrow(db, ownerId, task.id);
    for (const unitId of ['B', 'C']) {
      expect(
        eligibleV2.units.find(unit => unit.target.kind === 'unit' && unit.target.unitId === unitId)
          ?.readyTransitions
      ).toEqual(['start-validation']);
    }
    const validateB = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'B' },
      expectedVersion: 3,
      expectedUnitVersion: 2,
    });
    expect(validateB).toMatchObject({ fired: true, taskVersion: 4, state: 'validating' });
    const validateC = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'C' },
      expectedVersion: 4,
      expectedUnitVersion: 2,
    });
    expect(validateC).toMatchObject({ fired: true, taskVersion: 5, state: 'validating' });

    await createDocument(db, store, ownerId, task.id, {
      name: 'validation-note.md',
      role: 'validation-note',
      content: 'Both consumers validated.',
    });
    const completeB = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'B' },
      expectedVersion: 5,
      expectedUnitVersion: 3,
    });
    expect(completeB).toMatchObject({ fired: true, taskVersion: 6, state: 'done' });
    const dAfterB = await transitionsOrThrow(db, ownerId, task.id);
    const dRead = dAfterB.units.find(
      unit => unit.target.kind === 'unit' && unit.target.unitId === 'D'
    );
    expect(dRead).toMatchObject({ graphReady: false, commandEdges: [], readyTransitions: [] });
    expect(dRead?.dependencyWaitingReasons).toHaveLength(1);

    const completeC = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'C' },
      expectedVersion: 6,
      expectedUnitVersion: 3,
    });
    expect(completeC).toMatchObject({ fired: true, taskVersion: 7, state: 'done' });
    const dAfterBoth = await transitionsOrThrow(db, ownerId, task.id);
    const dReady = dAfterBoth.units.find(
      unit => unit.target.kind === 'unit' && unit.target.unitId === 'D'
    );
    expect(dReady).toMatchObject({ graphReady: true, readyTransitions: ['start-consumer'] });
    const enterD = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'D' },
      expectedVersion: 7,
      expectedUnitVersion: 1,
    });
    expect(enterD).toMatchObject({ fired: true, taskVersion: 8, state: 'implementing' });
    await appliedAssertion(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'D' },
      conditionId: 'deployment-asserted',
      asserted: true,
      expectedVersion: 8,
      expectedAssertionVersion: 0,
      simulation: simulationV2,
    });
    const validateD = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'D' },
      expectedVersion: 8,
      expectedUnitVersion: 2,
    });
    expect(validateD).toMatchObject({ fired: true, taskVersion: 9, state: 'validating' });
    const completeD = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'D' },
      expectedVersion: 9,
      expectedUnitVersion: 3,
    });
    expect(completeD).toMatchObject({ fired: true, taskVersion: 10, state: 'done' });
  });

  it.each(['notify', 'acknowledge', 'revalidate', 'block'] as const)(
    'applies the %s consumer drift policy',
    async policy => {
      const { store } = memoryStore();
      const ownerId = `drift-${policy}-${randomUUID()}`;
      const { task } = await createTask(db, store, ownerId, driftWorkflow(policy), {
        units: [{ id: 'C', description: 'Consumer unit.' }],
      });
      const contract = await createDocument(db, store, ownerId, task.id, {
        name: 'contract.yaml',
        role: 'contract',
        content: 'contract v1',
      });
      const publicationV1 = await publishArtifact(
        db,
        ownerId,
        task.id,
        'C',
        contract.currentRevision.id
      );
      const consumption = await consumeArtifact(db, ownerId, task.id, publicationV1.id, 'C', 0);
      const revised = await reviseKFactoryDocument(db, store, {
        ownerId,
        taskId: task.id,
        documentId: contract.id,
        idempotencyKey: `revise-${randomUUID()}`,
        input: { expectedVersion: 1, content: 'contract v2', role: 'contract' },
      });
      if (revised.status !== 'applied') throw new Error('Expected revised document');
      const publicationV2 = await publishArtifact(
        db,
        ownerId,
        task.id,
        'C',
        revised.response.currentRevision.id
      );
      if (policy === 'notify') {
        const acknowledged = await acknowledgeKFactoryArtifactConsumption(db, {
          ownerId,
          taskId: task.id,
          consumptionId: consumption.id,
          idempotencyKey: `notify-ack-${randomUUID()}`,
          input: { publicationId: publicationV2.id, expectedConsumptionVersion: 1 },
        });
        expect(acknowledged.status).toBe('applied');
      }

      const read = await transitionsOrThrow(db, ownerId, task.id);
      const unit = read.units[0]!;
      expect(unit.target).toEqual({ kind: 'unit', unitId: 'C' });
      if (policy === 'notify') {
        expect(unit.drift).toEqual([
          expect.objectContaining({
            acknowledged: true,
            blocking: false,
            reason: null,
            requiredAction: 'notify',
            pinnedPublicationId: publicationV1.id,
            latestPublicationId: publicationV2.id,
          }),
        ]);
        expect(unit.commandEdges).toEqual(['complete']);
        const fired = await appliedAdvance(db, ownerId, task.id, {
          target: { kind: 'unit', unitId: 'C' },
          transitionId: 'complete',
          expectedVersion: 1,
          expectedUnitVersion: 1,
        });
        expect(fired).toMatchObject({ fired: true, state: 'done' });
        return;
      }

      expect(unit.drift).toEqual([
        expect.objectContaining({
          blocking: true,
          pinnedPublicationId: publicationV1.id,
          latestPublicationId: publicationV2.id,
          reason:
            policy === 'acknowledge'
              ? 'consumer_acknowledgment_required'
              : policy === 'revalidate'
                ? 'consumer_revalidation_required'
                : 'consumer_reconciliation_required',
        }),
      ]);
      expect(unit.commandEdges).toEqual([]);
      expect(unit.waitingReasons).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'drift', requiredAction: policy })])
      );
      const blocked = await appliedAdvance(db, ownerId, task.id, {
        target: { kind: 'unit', unitId: 'C' },
        transitionId: 'complete',
        expectedVersion: 1,
        expectedUnitVersion: 1,
      });
      expect(blocked).toMatchObject({ fired: false, reason: 'blocked', state: 'planned' });

      if (policy === 'acknowledge') {
        const acknowledged = await acknowledgeKFactoryArtifactConsumption(db, {
          ownerId,
          taskId: task.id,
          consumptionId: consumption.id,
          idempotencyKey: `ack-${randomUUID()}`,
          input: { publicationId: publicationV2.id, expectedConsumptionVersion: 1 },
        });
        expect(acknowledged.status).toBe('applied');
        const cleared = await transitionsOrThrow(db, ownerId, task.id);
        expect(cleared.units[0]?.drift).toEqual([
          expect.objectContaining({ acknowledged: true, blocking: false, reason: null }),
        ]);
        const fired = await appliedAdvance(db, ownerId, task.id, {
          target: { kind: 'unit', unitId: 'C' },
          transitionId: 'complete',
          expectedVersion: 1,
          expectedUnitVersion: 1,
        });
        expect(fired).toMatchObject({ fired: true, state: 'done' });
        return;
      }

      if (policy === 'revalidate') {
        await acknowledgeKFactoryArtifactConsumption(db, {
          ownerId,
          taskId: task.id,
          consumptionId: consumption.id,
          idempotencyKey: `ack-${randomUUID()}`,
          input: { publicationId: publicationV2.id, expectedConsumptionVersion: 1 },
        });
        const stillBlocked = await transitionsOrThrow(db, ownerId, task.id);
        expect(stillBlocked.units[0]?.drift).toEqual([
          expect.objectContaining({
            acknowledged: true,
            blocking: true,
            reason: 'consumer_revalidation_required',
          }),
        ]);
      }

      await consumeArtifact(db, ownerId, task.id, publicationV2.id, 'C', 1);
      const reconciled = await transitionsOrThrow(db, ownerId, task.id);
      expect(reconciled.units[0]?.drift).toEqual([]);
      const fired = await appliedAdvance(db, ownerId, task.id, {
        target: { kind: 'unit', unitId: 'C' },
        transitionId: 'complete',
        expectedVersion: 1,
        expectedUnitVersion: 1,
      });
      expect(fired).toMatchObject({ fired: true, state: 'done' });
    }
  );

  it('advances once under concurrent duplicate/stale commands and lets a committed withdrawal win', async () => {
    const { store } = memoryStore();
    const ownerId = `race-owner-${randomUUID()}`;
    const { task: duplicateTask } = await createTask(db, store, ownerId, quickFixWorkflow, {
      units: [{ id: 'A', description: 'Duplicate race unit.' }],
    });
    const duplicateInput = transitionInput({
      target: { kind: 'unit', unitId: 'A' },
      transitionId: 'complete',
      expectedVersion: 1,
      expectedUnitVersion: 1,
    });
    const duplicateKey = `dup-${randomUUID()}`;
    const duplicateResults = await Promise.all([
      advanceKFactoryTransition(db, {
        ownerId,
        taskId: duplicateTask.id,
        idempotencyKey: duplicateKey,
        input: duplicateInput,
      }),
      advanceKFactoryTransition(db, {
        ownerId,
        taskId: duplicateTask.id,
        idempotencyKey: duplicateKey,
        input: duplicateInput,
      }),
    ]);
    expect(duplicateResults.map(result => result.status).sort()).toEqual(['applied', 'replayed']);
    for (const result of duplicateResults) {
      if (result.status !== 'applied' && result.status !== 'replayed') {
        throw new Error(`Expected applied/replayed duplicate result, got ${result.status}`);
      }
      expect(result.response).toMatchObject({ fired: true, taskVersion: 2, state: 'done' });
    }
    expect(await tableCounts(db, ownerId, duplicateTask.id)).toEqual({
      revisions: 2,
      journal: 2,
      assertions: 0,
    });

    const { task: racingTask } = await createTask(db, store, ownerId, quickFixWorkflow, {
      units: [{ id: 'A', description: 'Concurrent race unit.' }],
    });
    const racingInput = transitionInput({
      target: { kind: 'unit', unitId: 'A' },
      transitionId: 'complete',
      expectedVersion: 1,
      expectedUnitVersion: 1,
    });
    const racingResults = await Promise.all([
      advanceKFactoryTransition(db, {
        ownerId,
        taskId: racingTask.id,
        idempotencyKey: `race-a-${randomUUID()}`,
        input: racingInput,
      }),
      advanceKFactoryTransition(db, {
        ownerId,
        taskId: racingTask.id,
        idempotencyKey: `race-b-${randomUUID()}`,
        input: racingInput,
      }),
    ]);
    expect(racingResults.map(result => result.status).sort()).toEqual(['applied', 'stale_version']);
    expect(await tableCounts(db, ownerId, racingTask.id)).toEqual({
      revisions: 2,
      journal: 2,
      assertions: 0,
    });

    const { task: withdrawalTask } = await createTask(db, store, ownerId, manualWorkflow, {
      units: [{ id: 'A', description: 'Manual gate unit.' }],
    });
    const assertionInput = assertInput({
      target: { kind: 'unit', unitId: 'A' },
      conditionId: 'manual-gate',
      asserted: true,
      expectedVersion: 1,
      expectedAssertionVersion: 0,
    });
    const racingAssertions = await Promise.all([
      assertKFactoryCondition(db, {
        ownerId,
        taskId: withdrawalTask.id,
        idempotencyKey: `assert-a-${randomUUID()}`,
        input: assertionInput,
      }),
      assertKFactoryCondition(db, {
        ownerId,
        taskId: withdrawalTask.id,
        idempotencyKey: `assert-b-${randomUUID()}`,
        input: assertionInput,
      }),
    ]);
    expect(racingAssertions.map(result => result.status).sort()).toEqual([
      'applied',
      'stale_assertion_version',
    ]);
    expect(await tableCounts(db, ownerId, withdrawalTask.id)).toEqual({
      revisions: 1,
      journal: 2,
      assertions: 1,
    });

    const withdrawal = await appliedAssertion(db, ownerId, withdrawalTask.id, {
      target: { kind: 'unit', unitId: 'A' },
      conditionId: 'manual-gate',
      asserted: false,
      expectedVersion: 1,
      expectedAssertionVersion: 1,
    });
    expect(withdrawal.version).toBe(2);
    const afterWithdrawal = await appliedAdvance(db, ownerId, withdrawalTask.id, {
      target: { kind: 'unit', unitId: 'A' },
      expectedVersion: 1,
      expectedUnitVersion: 1,
    });
    expect(afterWithdrawal).toMatchObject({
      fired: false,
      reason: 'waiting',
      state: 'pending',
      pendingEdges: [
        expect.objectContaining({
          id: 'gate',
          conditions: [
            expect.objectContaining({
              conditionId: 'manual-gate',
              satisfied: false,
              reason: 'manual_assertion_withdrawn',
            }),
          ],
        }),
      ],
    });
    expect(await tableCounts(db, ownerId, withdrawalTask.id)).toEqual({
      revisions: 1,
      journal: 3,
      assertions: 2,
    });
  });

  it('rejects invalid machine definitions, dangling/foreign references and malformed command payloads', () => {
    const invalidMachines = [
      {
        name: 'cyclic',
        version: 1,
        states: ['a', 'b', 'end'],
        initial: 'a',
        terminal: ['end'],
        conditions: [],
        transitions: [
          { id: 'ab', from: 'a', to: 'b', conditions: [], priority: 1 },
          { id: 'ba', from: 'b', to: 'a', conditions: [], priority: 1 },
        ],
      },
      {
        name: 'dangling',
        version: 1,
        states: ['a', 'end'],
        initial: 'a',
        terminal: ['end'],
        conditions: [],
        transitions: [{ id: 'bad', from: 'a', to: 'missing', conditions: [], priority: 1 }],
      },
      {
        name: 'ambiguous-priority',
        version: 1,
        states: ['a', 'b', 'end'],
        initial: 'a',
        terminal: ['end'],
        conditions: [],
        transitions: [
          { id: 'one', from: 'a', to: 'b', conditions: [], priority: 1 },
          { id: 'two', from: 'a', to: 'end', conditions: [], priority: 1 },
        ],
      },
      {
        name: 'unknown-condition',
        version: 1,
        states: ['a', 'end'],
        initial: 'a',
        terminal: ['end'],
        conditions: [],
        transitions: [{ id: 'done', from: 'a', to: 'end', conditions: ['missing'], priority: 1 }],
      },
      {
        name: 'dangling-binding',
        version: 1,
        states: ['a', 'end'],
        initial: 'a',
        terminal: ['end'],
        conditions: [
          {
            id: 'role',
            implementation: 'builtin:document_role',
            bindings: { role: 'prd' },
          },
        ],
        transitions: [{ id: 'done', from: 'a', to: 'end', conditions: ['role'], priority: 1 }],
      },
      {
        name: 'duplicate-state',
        version: 1,
        states: ['a', 'a', 'end'],
        initial: 'a',
        terminal: ['end'],
        conditions: [],
        transitions: [{ id: 'done', from: 'a', to: 'end', conditions: [], priority: 1 }],
      },
    ];
    for (const machine of invalidMachines) {
      const workflow = {
        ...quickFixWorkflow,
        documentRoles: ['contract'],
        unitMachine: machine,
        taskMachine: {
          ...quickFixWorkflow.taskMachine,
          name: `task-${machine.name}`,
        },
      };
      expect(kfactoryWorkflowDefinitionSchema.safeParse(workflow).success).toBe(false);
    }

    expect(
      kfactoryWorkflowDefinitionSchema.safeParse({
        ...prdDrivenWorkflow,
        unitMachine: {
          ...prdDrivenWorkflow.unitMachine,
          conditions: [
            ...prdDrivenWorkflow.unitMachine.conditions,
            {
              id: 'producer-state',
              implementation: 'builtin:work_item_state',
              bindings: { state: 'unknown-state' },
            },
          ],
        },
      }).success
    ).toBe(false);

    expect(
      kfactoryTransitionInputSchema.safeParse({
        target: { kind: 'unit', unitId: 'A' },
        expectedVersion: 1,
      }).success
    ).toBe(false);
    expect(
      kfactoryTransitionInputSchema.safeParse({
        target: { kind: 'task' },
        expectedVersion: 1,
        expectedUnitVersion: 1,
      }).success
    ).toBe(false);
  });

  it('does not expose another owner task or a foreign unit target', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `other-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, manualWorkflow, {
      units: [{ id: 'A', description: 'Owned unit.' }],
    });

    expect(
      await getKFactoryTaskTransitions(db, { ownerId: otherOwnerId, taskId: task.id })
    ).toBeNull();
    expect(
      await advanceKFactoryTransition(db, {
        ownerId: otherOwnerId,
        taskId: task.id,
        idempotencyKey: `foreign-${randomUUID()}`,
        input: transitionInput({
          target: { kind: 'unit', unitId: 'A' },
          expectedVersion: 1,
          expectedUnitVersion: 1,
        }),
      })
    ).toEqual({ status: 'not_found' });
    expect(
      await assertKFactoryCondition(db, {
        ownerId: otherOwnerId,
        taskId: task.id,
        idempotencyKey: `foreign-${randomUUID()}`,
        input: assertInput({
          target: { kind: 'unit', unitId: 'A' },
          conditionId: 'manual-gate',
          asserted: true,
          expectedVersion: 1,
          expectedAssertionVersion: 0,
        }),
      })
    ).toEqual({ status: 'not_found' });
    expect(
      await advance(db, ownerId, task.id, {
        target: { kind: 'unit', unitId: 'Z' },
        expectedVersion: 1,
        expectedUnitVersion: 1,
      })
    ).toEqual({ status: 'not_found' });
    expect(
      await assertKFactoryCondition(db, {
        ownerId,
        taskId: task.id,
        idempotencyKey: `foreign-unit-${randomUUID()}`,
        input: assertInput({
          target: { kind: 'unit', unitId: 'Z' },
          conditionId: 'manual-gate',
          asserted: true,
          expectedVersion: 1,
          expectedAssertionVersion: 0,
        }),
      })
    ).toEqual({ status: 'not_found' });
  });
  it('isolates idempotency request hashes per task and replays after a unit is removed', async () => {
    const { store } = memoryStore();
    const ownerId = `idem-owner-${randomUUID()}`;
    const transitionTaskA = (
      await createTask(db, store, ownerId, quickFixWorkflow, {
        units: [{ id: 'A', description: 'First quick-fix task.' }],
      })
    ).task;
    const transitionTaskB = (
      await createTask(db, store, ownerId, quickFixWorkflow, {
        units: [{ id: 'A', description: 'Second quick-fix task.' }],
      })
    ).task;
    const sharedTransitionKey = `shared-transition-${randomUUID()}`;
    const transitionBody = {
      target: { kind: 'unit', unitId: 'A' },
      transitionId: 'complete',
      expectedVersion: 1,
      expectedUnitVersion: 1,
    };
    const appliedA = await advance(
      db,
      ownerId,
      transitionTaskA.id,
      transitionBody,
      sharedTransitionKey
    );
    expect(appliedA.status).toBe('applied');
    if (appliedA.status !== 'applied') throw new Error('Expected task A to apply');
    expect(appliedA.response).toMatchObject({ fired: true, taskId: transitionTaskA.id });
    const conflictAcrossTasks = await advance(
      db,
      ownerId,
      transitionTaskB.id,
      transitionBody,
      sharedTransitionKey
    );
    expect(conflictAcrossTasks).toEqual({ status: 'conflict' });
    expect(await transitionsOrThrow(db, ownerId, transitionTaskB.id)).toMatchObject({
      version: 1,
      units: [expect.objectContaining({ state: 'todo', version: 1 })],
    });
    const appliedB = await advance(
      db,
      ownerId,
      transitionTaskB.id,
      transitionBody,
      `fresh-transition-${randomUUID()}`
    );
    expect(appliedB.status).toBe('applied');
    if (appliedB.status !== 'applied') throw new Error('Expected task B to apply');
    expect(appliedB.response).toMatchObject({ fired: true, taskId: transitionTaskB.id });
    const conflict = await advance(
      db,
      ownerId,
      transitionTaskA.id,
      { target: { kind: 'task' }, transitionId: 'complete', expectedVersion: 2 },
      sharedTransitionKey
    );
    expect(conflict).toEqual({ status: 'conflict' });

    const assertionTaskA = (
      await createTask(db, store, ownerId, manualWorkflow, {
        units: [
          { id: 'A', description: 'Assertion unit A.' },
          { id: 'B', description: 'Assertion unit B.' },
        ],
      })
    ).task;
    const assertionTaskB = (
      await createTask(db, store, ownerId, manualWorkflow, {
        units: [{ id: 'A', description: 'Assertion task B unit A.' }],
      })
    ).task;
    const sharedAssertionKey = `shared-assertion-${randomUUID()}`;
    const assertionBody = {
      target: { kind: 'unit', unitId: 'A' },
      conditionId: 'manual-gate',
      asserted: true,
      expectedVersion: 1,
      expectedAssertionVersion: 0,
    };
    const assertionA = await appliedAssertion(
      db,
      ownerId,
      assertionTaskA.id,
      assertionBody,
      sharedAssertionKey
    );
    expect(assertionA.taskId).toBe(assertionTaskA.id);
    const conflictAcrossTaskAssertions = await assertKFactoryCondition(db, {
      ownerId,
      taskId: assertionTaskB.id,
      idempotencyKey: sharedAssertionKey,
      input: assertInput(assertionBody),
    });
    expect(conflictAcrossTaskAssertions).toEqual({ status: 'conflict' });
    expect(await tableCounts(db, ownerId, assertionTaskB.id)).toEqual({
      revisions: 1,
      journal: 1,
      assertions: 0,
    });
    const assertionB = await appliedAssertion(
      db,
      ownerId,
      assertionTaskB.id,
      assertionBody,
      `fresh-assertion-${randomUUID()}`
    );
    expect(assertionB.taskId).toBe(assertionTaskB.id);
    expect(assertionA.id).not.toBe(assertionB.id);

    const removedAssertionKey = `removed-unit-assert-${randomUUID()}`;
    const removedAssertionBody = {
      target: { kind: 'unit', unitId: 'B' },
      conditionId: 'manual-gate',
      asserted: true,
      expectedVersion: 1,
      expectedAssertionVersion: 0,
    };
    const removedAssertion = await appliedAssertion(
      db,
      ownerId,
      assertionTaskA.id,
      removedAssertionBody,
      removedAssertionKey
    );
    const removeAssertionUnit = await reviseKFactoryTask(db, store, {
      ownerId,
      taskId: assertionTaskA.id,
      idempotencyKey: `remove-b-${randomUUID()}`,
      input: {
        expectedVersion: 1,
        units: [{ id: 'A', description: 'Assertion unit A.' }],
      },
    });
    expect(removeAssertionUnit.status).toBe('applied');
    const replayedAssertion = await assertKFactoryCondition(db, {
      ownerId,
      taskId: assertionTaskA.id,
      idempotencyKey: removedAssertionKey,
      input: assertInput(removedAssertionBody),
    });
    expect(replayedAssertion.status).toBe('replayed');
    if (replayedAssertion.status !== 'replayed') throw new Error('Expected assertion replay');
    expect(replayedAssertion.response).toEqual(removedAssertion);

    const removedTransitionTask = (
      await createTask(db, store, ownerId, driftWorkflow('notify'), {
        units: [
          { id: 'A', description: 'Transition unit A.' },
          { id: 'B', description: 'Transition unit B.' },
        ],
      })
    ).task;
    const removedTransitionKey = `removed-unit-advance-${randomUUID()}`;
    const removedTransitionBody = {
      target: { kind: 'unit', unitId: 'B' },
      transitionId: 'complete',
      expectedVersion: 1,
      expectedUnitVersion: 1,
    };
    const removedTransition = await appliedAdvance(
      db,
      ownerId,
      removedTransitionTask.id,
      removedTransitionBody,
      removedTransitionKey
    );
    const removeTransitionUnit = await reviseKFactoryTask(db, store, {
      ownerId,
      taskId: removedTransitionTask.id,
      idempotencyKey: `remove-transition-b-${randomUUID()}`,
      input: {
        expectedVersion: 2,
        units: [{ id: 'A', description: 'Transition unit A.' }],
      },
    });
    expect(removeTransitionUnit.status).toBe('applied');
    const replayedTransition = await advance(
      db,
      ownerId,
      removedTransitionTask.id,
      removedTransitionBody,
      removedTransitionKey
    );
    expect(replayedTransition.status).toBe('replayed');
    if (replayedTransition.status !== 'replayed') throw new Error('Expected transition replay');
    expect(replayedTransition.response).toEqual(removedTransition);
  });

  it('ignores a task-target handoff belonging to a unit removed by a later revision', async () => {
    const { store } = memoryStore();
    const ownerId = `handoff-owner-${randomUUID()}`;
    const taskHandoffWorkflow: KFactoryWorkflowDefinition = {
      schemaVersion: 1,
      decompositionStrategy: 'single_unit',
      consumerChangePolicy: 'notify',
      documentRoles: [],
      contextSelectors: [],
      taskMachine: {
        name: 'task-handoff-gate',
        version: 1,
        states: ['open', 'done'],
        initial: 'open',
        terminal: ['done'],
        conditions: [
          {
            id: 'handoff-ready',
            implementation: 'builtin:handoff_present',
            bindings: { kind: 'intermediate' },
          },
        ],
        transitions: [
          { id: 'complete', from: 'open', to: 'done', conditions: ['handoff-ready'], priority: 1 },
        ],
      },
      unitMachine: {
        name: 'task-handoff-unit',
        version: 1,
        states: ['pending', 'done'],
        initial: 'pending',
        terminal: ['done'],
        conditions: [],
        transitions: [{ id: 'complete', from: 'pending', to: 'done', conditions: [], priority: 1 }],
      },
    };
    const { task } = await createTask(db, store, ownerId, taskHandoffWorkflow, {
      units: [
        { id: 'A', description: 'Kept unit.' },
        { id: 'B', description: 'Removed unit.' },
      ],
    });
    const staleHandoff = await publishKFactoryHandoff(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `handoff-b-${randomUUID()}`,
      input: {
        unitId: 'B',
        expectedVersion: 0,
        kind: 'intermediate',
        summary: 'Stale unit handoff.',
        notes: 'Belongs to removed unit B.',
      },
    });
    expect(staleHandoff.status).toBe('applied');
    const revised = await reviseKFactoryTask(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `remove-b-${randomUUID()}`,
      input: {
        expectedVersion: 1,
        units: [{ id: 'A', description: 'Kept unit.' }],
      },
    });
    expect(revised.status).toBe('applied');
    const staleRead = await transitionsOrThrow(db, ownerId, task.id);
    expect(staleRead.task.pendingEdges).toEqual([
      expect.objectContaining({
        id: 'complete',
        ready: false,
        conditions: [
          expect.objectContaining({
            conditionId: 'handoff-ready',
            implementation: 'builtin:handoff_present',
            satisfied: false,
            reason: 'handoff_absent',
            evidence: expect.objectContaining({ satisfies: false, handoff: null }),
          }),
        ],
      }),
    ]);
    const blocked = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'task' },
      expectedVersion: 2,
    });
    expect(blocked).toMatchObject({ fired: false, reason: 'waiting', state: 'open' });

    const keptHandoff = await publishKFactoryHandoff(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `handoff-a-${randomUUID()}`,
      input: {
        unitId: 'A',
        expectedVersion: 0,
        kind: 'intermediate',
        summary: 'Kept unit handoff.',
        notes: 'Belongs to kept unit A.',
      },
    });
    expect(keptHandoff.status).toBe('applied');
    const freshRead = await transitionsOrThrow(db, ownerId, task.id);
    expect(freshRead.task.readyTransitions).toEqual(['complete']);
  });

  it('resolves a defaulted task state to the pinned machine initial state', async () => {
    const { store } = memoryStore();
    const ownerId = `state-fallback-${randomUUID()}`;
    const queuedWorkflow: KFactoryWorkflowDefinition = {
      schemaVersion: 1,
      decompositionStrategy: 'single_unit',
      consumerChangePolicy: 'notify',
      documentRoles: [],
      contextSelectors: [],
      taskMachine: {
        name: 'queued-task',
        version: 1,
        states: ['queued', 'done'],
        initial: 'queued',
        terminal: ['done'],
        conditions: [],
        transitions: [{ id: 'complete', from: 'queued', to: 'done', conditions: [], priority: 1 }],
      },
      unitMachine: {
        name: 'queued-unit',
        version: 1,
        states: ['pending', 'done'],
        initial: 'pending',
        terminal: ['done'],
        conditions: [],
        transitions: [{ id: 'complete', from: 'pending', to: 'done', conditions: [], priority: 1 }],
      },
    };
    const { task } = await createTask(db, store, ownerId, queuedWorkflow, {});
    await db
      .update(taskRevisions)
      .set({ taskState: 'open' })
      .where(eq(taskRevisions.id, task.currentRevisionId));
    const readTask = await getKFactoryTask(db, store, ownerId, task.id);
    expect(readTask?.state).toBe('queued');
    const readTransitions = await transitionsOrThrow(db, ownerId, task.id);
    expect(readTransitions.task).toMatchObject({
      state: 'queued',
      commandEdges: ['complete'],
    });
    const noFire = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'task' },
      expectedVersion: 1,
    });
    expect(noFire).toMatchObject({
      fired: false,
      reason: 'requires_command',
      state: 'queued',
      taskState: 'queued',
    });
    const fired = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'task' },
      transitionId: 'complete',
      expectedVersion: 1,
    });
    expect(fired).toMatchObject({ fired: true, taskVersion: 2, state: 'done', taskState: 'done' });
    const healed = await readKFactoryTaskRevision(
      db,
      store,
      ownerId,
      task.id,
      fired.currentRevisionId
    );
    expect(healed).toMatchObject({ state: 'done' });
  });

  it('batches multiple consumed document drift items and acknowledges them independently', async () => {
    const { store } = memoryStore();
    const ownerId = `multi-drift-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, driftWorkflow('acknowledge'), {
      units: [{ id: 'C', description: 'Multi-document consumer.' }],
    });
    const pins: Array<{
      consumptionId: string;
      latestPublicationId: string;
    }> = [];
    for (const name of ['first', 'second']) {
      const document = await createDocument(db, store, ownerId, task.id, {
        name: `${name}.yaml`,
        role: 'contract',
        content: `${name} contract v1`,
      });
      const publicationV1 = await publishArtifact(
        db,
        ownerId,
        task.id,
        'C',
        document.currentRevision.id
      );
      const consumption = await consumeArtifact(db, ownerId, task.id, publicationV1.id, 'C', 0);
      const revised = await reviseKFactoryDocument(db, store, {
        ownerId,
        taskId: task.id,
        documentId: document.id,
        idempotencyKey: `revise-${name}-${randomUUID()}`,
        input: {
          expectedVersion: 1,
          content: `${name} contract v2`,
          role: 'contract',
        },
      });
      if (revised.status !== 'applied') throw new Error('Expected revised document');
      const publicationV2 = await publishArtifact(
        db,
        ownerId,
        task.id,
        'C',
        revised.response.currentRevision.id
      );
      pins.push({ consumptionId: consumption.id, latestPublicationId: publicationV2.id });
    }
    const initial = await transitionsOrThrow(db, ownerId, task.id);
    expect(initial.units[0]?.drift).toHaveLength(2);
    expect(initial.units[0]?.drift.every(item => item.blocking)).toBe(true);
    const firstAck = await acknowledgeKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      consumptionId: pins[0]!.consumptionId,
      idempotencyKey: `ack-first-${randomUUID()}`,
      input: { publicationId: pins[0]!.latestPublicationId, expectedConsumptionVersion: 1 },
    });
    expect(firstAck.status).toBe('applied');
    const partial = await transitionsOrThrow(db, ownerId, task.id);
    expect(partial.units[0]?.drift.map(item => item.blocking).sort()).toEqual([false, true]);
    const stillBlocked = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'C' },
      transitionId: 'complete',
      expectedVersion: 1,
      expectedUnitVersion: 1,
    });
    expect(stillBlocked).toMatchObject({ fired: false, reason: 'blocked', state: 'planned' });
    const secondAck = await acknowledgeKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      consumptionId: pins[1]!.consumptionId,
      idempotencyKey: `ack-second-${randomUUID()}`,
      input: { publicationId: pins[1]!.latestPublicationId, expectedConsumptionVersion: 1 },
    });
    expect(secondAck.status).toBe('applied');
    const cleared = await transitionsOrThrow(db, ownerId, task.id);
    expect(cleared.units[0]?.drift.every(item => !item.blocking)).toBe(true);
    const fired = await appliedAdvance(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'C' },
      transitionId: 'complete',
      expectedVersion: 1,
      expectedUnitVersion: 1,
    });
    expect(fired).toMatchObject({ fired: true, state: 'done' });
  });

  it('batches multi-unit condition reads and conditional writes with bounded round trips', async () => {
    const measuredPool = pool;
    if (!measuredPool) throw new Error('Expected PostgreSQL pool');
    const { store } = memoryStore();
    const ownerId = `batched-owner-${randomUUID()}`;
    const unitIds = ['U1', 'U2', 'U3', 'U4', 'U5', 'U6'];
    const { task } = await createTask(db, store, ownerId, batchedConditionsWorkflow, {
      units: unitIds.map(id => ({ id, description: `Unit ${id} description.` })),
    });
    await createDocument(db, store, ownerId, task.id, {
      name: 'note.md',
      unitId: null,
      role: 'note',
      content: '# Shared note',
    });
    const consumptions: Array<{ consumptionId: string; latestPublicationId: string }> = [];
    for (const unitId of unitIds) {
      const document = await createDocument(db, store, ownerId, task.id, {
        name: `contract-${unitId}.yaml`,
        unitId,
        role: 'contract',
        content: `contract: ${unitId}:v1`,
      });
      const publicationV1 = await publishArtifact(
        db,
        ownerId,
        task.id,
        unitId,
        document.currentRevision.id
      );
      const consumption = await consumeArtifact(db, ownerId, task.id, publicationV1.id, unitId, 0);
      const revised = await reviseKFactoryDocument(db, store, {
        ownerId,
        taskId: task.id,
        documentId: document.id,
        idempotencyKey: `revise-${unitId}-${randomUUID()}`,
        input: { expectedVersion: 1, content: `contract: ${unitId}:v2`, role: 'contract' },
      });
      if (revised.status !== 'applied') throw new Error('Expected revised contract document');
      const publicationV2 = await publishArtifact(
        db,
        ownerId,
        task.id,
        unitId,
        revised.response.currentRevision.id
      );
      consumptions.push({
        consumptionId: consumption.id,
        latestPublicationId: publicationV2.id,
      });
      const handoff = await publishKFactoryHandoff(db, store, {
        ownerId,
        taskId: task.id,
        idempotencyKey: `handoff-${unitId}-${randomUUID()}`,
        input: {
          unitId,
          expectedVersion: 0,
          kind: 'intermediate',
          summary: `Summary ${unitId}`,
          notes: `Notes ${unitId}`,
        },
      });
      if (handoff.status !== 'applied') throw new Error('Expected applied handoff');
      await appliedAssertion(db, ownerId, task.id, {
        target: { kind: 'unit', unitId },
        conditionId: 'manual-gate',
        asserted: true,
        expectedVersion: 1,
        expectedAssertionVersion: 0,
      });
    }
    await appliedAssertion(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'U6' },
      conditionId: 'manual-gate',
      asserted: false,
      expectedVersion: 1,
      expectedAssertionVersion: 1,
    });
    await appliedAssertion(db, ownerId, task.id, {
      target: { kind: 'task' },
      conditionId: 'task-manual',
      asserted: true,
      expectedVersion: 1,
      expectedAssertionVersion: 0,
    });
    const acknowledged = await acknowledgeKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      consumptionId: consumptions[0]!.consumptionId,
      idempotencyKey: `ack-${randomUUID()}`,
      input: {
        publicationId: consumptions[0]!.latestPublicationId,
        expectedConsumptionVersion: 1,
      },
    });
    expect(acknowledged.status).toBe('applied');
    await acceptArtifact(db, ownerId, task.id, consumptions[0]!.latestPublicationId, 0);

    const { db: countedDb, counter } = measuredDatabase(measuredPool);
    counter.queries = 0;
    const read = await getKFactoryTaskTransitions(countedDb, { ownerId, taskId: task.id });
    const getQueries = counter.queries;
    if (!read) throw new Error('Expected task transitions read');
    expect(read.units).toHaveLength(unitIds.length);
    expect(read.readyUnits).toEqual(['U1']);
    expect(read.task.assertions.map(assertion => assertion.conditionId)).toEqual(['task-manual']);
    expect(read.task.readyTransitions).toEqual(['finish-task']);
    for (const [index, unitId] of unitIds.entries()) {
      const unitRead = read.units.find(
        unit => unit.target.kind === 'unit' && unit.target.unitId === unitId
      );
      if (!unitRead) throw new Error(`Expected unit read for ${unitId}`);
      expect(unitRead.assertions).toHaveLength(1);
      expect(unitRead.assertions[0]).toMatchObject({
        conditionId: 'manual-gate',
        asserted: unitId !== 'U6',
        version: unitId === 'U6' ? 2 : 1,
      });
      expect(unitRead.drift).toHaveLength(1);
      expect(unitRead.drift[0]).toMatchObject({
        consumptionId: consumptions[index]!.consumptionId,
        latestPublicationId: consumptions[index]!.latestPublicationId,
        acknowledged: index === 0,
        blocking: index !== 0,
      });
      expect(unitRead.evidence.find(item => item.conditionId === 'manual-gate')).toMatchObject({
        satisfied: unitId !== 'U6',
        reason: unitId === 'U6' ? 'manual_assertion_withdrawn' : null,
      });
      expect(unitRead.evidence.find(item => item.conditionId === 'unit-note')?.satisfied).toBe(
        true
      );
      expect(unitRead.evidence.find(item => item.conditionId === 'unit-handoff')?.satisfied).toBe(
        true
      );
      expect(
        unitRead.evidence.find(item => item.conditionId === 'contract-accepted')?.satisfied
      ).toBe(true);
      expect(unitRead.readyTransitions).toEqual(unitId === 'U1' ? ['finish'] : []);
    }
    expect(getQueries).toBeLessThanOrEqual(20);

    counter.queries = 0;
    const blocked = await advanceKFactoryTransition(countedDb, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `blocked-post-${randomUUID()}`,
      input: transitionInput({
        target: { kind: 'unit', unitId: 'U2' },
        transitionId: 'finish',
        expectedVersion: 1,
        expectedUnitVersion: 1,
      }),
    });
    const postQueries = counter.queries;
    expect(blocked).toEqual({
      status: 'applied',
      response: expect.objectContaining({
        fired: false,
        reason: 'blocked',
        state: 'pending',
        pendingEdges: [
          expect.objectContaining({
            id: 'finish',
            driftBlocking: true,
            conditions: expect.arrayContaining([
              expect.objectContaining({ conditionId: 'manual-gate', satisfied: true }),
              expect.objectContaining({ conditionId: 'contract-accepted', satisfied: true }),
            ]),
          }),
        ],
      }),
    });
    expect(postQueries).toBeLessThanOrEqual(25);

    const { task: emptyTask } = await createTask(db, store, ownerId, batchedConditionsWorkflow, {});
    counter.queries = 0;
    const emptyRead = await getKFactoryTaskTransitions(countedDb, {
      ownerId,
      taskId: emptyTask.id,
    });
    const emptyQueries = counter.queries;
    if (!emptyRead) throw new Error('Expected empty-unit transitions read');
    expect(emptyRead.units).toEqual([]);
    expect(emptyRead.task.pendingEdges[0]?.conditions).toEqual([
      expect.objectContaining({
        conditionId: 'task-manual',
        satisfied: false,
        reason: 'manual_assertion_unsatisfied',
      }),
      expect.objectContaining({
        conditionId: 'task-note',
        satisfied: false,
        reason: 'document_role_missing',
      }),
    ]);
    expect(emptyQueries).toBeLessThanOrEqual(15);
  });

  it('optimized assertion writes isolate owners and units with bounded locked reads', async () => {
    const { store } = memoryStore();
    const ownerId = `assert-opt-${randomUUID()}`;
    const otherOwnerId = `assert-other-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, manualWorkflow, {
      units: [
        { id: 'A', description: 'Owned unit A.' },
        { id: 'B', description: 'Owned unit B.' },
      ],
    });
    const assertionInput = assertInput({
      target: { kind: 'unit', unitId: 'A' },
      conditionId: 'manual-gate',
      asserted: true,
      expectedVersion: 1,
      expectedAssertionVersion: 0,
    });

    const queries: string[] = [];
    const loggedDb = drizzle(pool!, {
      logger: {
        logQuery(query) {
          queries.push(query);
        },
      },
    });
    const assertionKey = `assert-opt-${randomUUID()}`;
    const applied = await assertKFactoryCondition(loggedDb, {
      ownerId,
      taskId: task.id,
      idempotencyKey: assertionKey,
      input: assertionInput,
    });
    expect(applied.status).toBe('applied');
    if (applied.status !== 'applied') throw new Error('Expected applied assertion');
    expect(applied.response).toMatchObject({
      taskId: task.id,
      taskVersion: 1,
      target: { kind: 'unit', unitId: 'A' },
      conditionId: 'manual-gate',
      asserted: true,
      version: 1,
      namespace: 'planning',
      createdBy: ownerId,
    });

    const unitQueries = queries.filter(query => query.includes('task_revision_units'));
    expect(unitQueries).toHaveLength(1);
    expect(unitQueries[0]).toMatch(/unit_id/);
    expect(unitQueries[0]).toMatch(/limit/i);
    expect(queries.some(query => query.includes('task_revision_milestones'))).toBe(false);
    expect(queries.some(query => query.includes('task_revision_unit_conditions'))).toBe(false);
    expect(queries.some(query => query.includes('task_revision_unit_checklist'))).toBe(false);
    expect(queries.length).toBeLessThanOrEqual(13);

    const [journal] = await db
      .select({
        action: kfactoryJournal.action,
        taskRevisionId: kfactoryJournal.taskRevisionId,
        conditionId: kfactoryJournal.conditionId,
        version: kfactoryJournal.version,
      })
      .from(kfactoryJournal)
      .where(
        and(eq(kfactoryJournal.taskId, task.id), eq(kfactoryJournal.action, 'assert_condition'))
      );
    expect(journal).toEqual({
      action: 'assert_condition',
      taskRevisionId: task.currentRevisionId,
      conditionId: 'manual-gate',
      version: 1,
    });

    expect(
      await assertKFactoryCondition(db, {
        ownerId: otherOwnerId,
        taskId: task.id,
        idempotencyKey: `assert-foreign-${randomUUID()}`,
        input: assertionInput,
      })
    ).toEqual({ status: 'not_found' });
    expect(
      await assertKFactoryCondition(db, {
        ownerId,
        taskId: task.id,
        idempotencyKey: `assert-missing-unit-${randomUUID()}`,
        input: assertInput({
          target: { kind: 'unit', unitId: 'Z' },
          conditionId: 'manual-gate',
          asserted: true,
          expectedVersion: 999,
          expectedAssertionVersion: 0,
        }),
      })
    ).toEqual({ status: 'not_found' });

    const removedUnit = await reviseKFactoryTask(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `assert-remove-b-${randomUUID()}`,
      input: {
        expectedVersion: 1,
        units: [{ id: 'A', description: 'Owned unit A.' }],
      },
    });
    expect(removedUnit.status).toBe('applied');
    expect(
      await assertKFactoryCondition(db, {
        ownerId,
        taskId: task.id,
        idempotencyKey: `assert-removed-unit-${randomUUID()}`,
        input: assertInput({
          target: { kind: 'unit', unitId: 'B' },
          conditionId: 'manual-gate',
          asserted: true,
          expectedVersion: 1,
          expectedAssertionVersion: 0,
        }),
      })
    ).toEqual({ status: 'not_found' });
    expect(
      await assertKFactoryCondition(db, {
        ownerId,
        taskId: task.id,
        idempotencyKey: `assert-stale-${randomUUID()}`,
        input: assertInput({
          target: { kind: 'unit', unitId: 'A' },
          conditionId: 'manual-gate',
          asserted: true,
          expectedVersion: 1,
          expectedAssertionVersion: 1,
        }),
      })
    ).toEqual({ status: 'stale_version' });
    expect(
      await assertKFactoryCondition(db, {
        ownerId,
        taskId: task.id,
        idempotencyKey: `assert-invalid-condition-${randomUUID()}`,
        input: assertInput({
          target: { kind: 'unit', unitId: 'A' },
          conditionId: 'missing-condition',
          asserted: true,
          expectedVersion: 2,
          expectedAssertionVersion: 1,
        }),
      })
    ).toEqual({ status: 'invalid_request' });
    expect(
      await assertKFactoryCondition(db, {
        ownerId,
        taskId: task.id,
        idempotencyKey: `assert-stale-assertion-${randomUUID()}`,
        input: assertInput({
          target: { kind: 'unit', unitId: 'A' },
          conditionId: 'manual-gate',
          asserted: true,
          expectedVersion: 2,
          expectedAssertionVersion: 0,
        }),
      })
    ).toEqual({ status: 'stale_assertion_version' });

    const replay = await assertKFactoryCondition(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: assertionKey,
      input: assertionInput,
    });
    expect(replay).toEqual({ status: 'replayed', response: applied.response });
    expect(
      await assertKFactoryCondition(db, {
        ownerId,
        taskId: task.id,
        idempotencyKey: assertionKey,
        input: assertInput({
          target: { kind: 'unit', unitId: 'A' },
          conditionId: 'manual-gate',
          asserted: false,
          expectedVersion: 1,
          expectedAssertionVersion: 0,
        }),
      })
    ).toEqual({ status: 'conflict' });
  });

  it('optimized assertion writes serialize concurrent duplicate and stale commands', async () => {
    const { store } = memoryStore();
    const ownerId = `assert-concurrent-${randomUUID()}`;
    const { task: duplicateTask } = await createTask(db, store, ownerId, manualWorkflow, {
      units: [{ id: 'A', description: 'Concurrent unit A.' }],
    });
    const duplicateInput = assertInput({
      target: { kind: 'unit', unitId: 'A' },
      conditionId: 'manual-gate',
      asserted: true,
      expectedVersion: 1,
      expectedAssertionVersion: 0,
    });
    const duplicateKey = `assert-concurrent-key-${randomUUID()}`;
    const duplicate = await Promise.all([
      assertKFactoryCondition(db, {
        ownerId,
        taskId: duplicateTask.id,
        idempotencyKey: duplicateKey,
        input: duplicateInput,
      }),
      assertKFactoryCondition(db, {
        ownerId,
        taskId: duplicateTask.id,
        idempotencyKey: duplicateKey,
        input: duplicateInput,
      }),
    ]);
    expect(duplicate.map(result => result.status).sort()).toEqual(['applied', 'replayed']);
    const appliedDuplicate = duplicate.find(result => result.status === 'applied');
    const replayedDuplicate = duplicate.find(result => result.status === 'replayed');
    if (appliedDuplicate?.status !== 'applied' || replayedDuplicate?.status !== 'replayed') {
      throw new Error('Expected applied and replayed concurrent assertions');
    }
    expect(replayedDuplicate.response).toEqual(appliedDuplicate.response);

    const { task: staleTask } = await createTask(db, store, ownerId, manualWorkflow, {
      units: [{ id: 'A', description: 'Concurrent stale unit A.' }],
    });
    const staleInput = {
      target: { kind: 'unit' as const, unitId: 'A' },
      conditionId: 'manual-gate',
      asserted: true,
      expectedVersion: 1,
      expectedAssertionVersion: 0,
    };
    const stale = await Promise.all([
      assertKFactoryCondition(db, {
        ownerId,
        taskId: staleTask.id,
        idempotencyKey: `assert-concurrent-a-${randomUUID()}`,
        input: assertInput(staleInput),
      }),
      assertKFactoryCondition(db, {
        ownerId,
        taskId: staleTask.id,
        idempotencyKey: `assert-concurrent-b-${randomUUID()}`,
        input: assertInput(staleInput),
      }),
    ]);
    expect(stale.map(result => result.status).sort()).toEqual([
      'applied',
      'stale_assertion_version',
    ]);
  });

  it('evaluates transitions from the locked revision after a concurrent withdrawal', async () => {
    const testPool = pool;
    if (!testPool || !testDatabase) throw new Error('Expected PostgreSQL test connections');
    const { store } = memoryStore();
    const ownerId = `locked-owner-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, manualWorkflow, {
      units: [{ id: 'A', description: 'Locked evaluation unit.' }],
    });
    await appliedAssertion(db, ownerId, task.id, {
      target: { kind: 'unit', unitId: 'A' },
      conditionId: 'manual-gate',
      asserted: true,
      expectedVersion: 1,
      expectedAssertionVersion: 0,
    });
    const input = transitionInput({
      target: { kind: 'unit', unitId: 'A' },
      transitionId: 'gate',
      expectedVersion: 1,
      expectedUnitVersion: 1,
    });
    const key = `locked-${randomUUID()}`;
    const observerUrl = new URL(process.env.POSTGRES_URL ?? '');
    observerUrl.pathname = '/factory';
    const observer = new pg.Client({
      ...kfactoryPgConfig(observerUrl.toString()),
      database: testDatabase.databaseName,
      query_timeout: 0,
    });
    await observer.connect();
    const locker = await testPool.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT id FROM factory.tasks WHERE id = $1 FOR UPDATE', [task.id]);
      const pending = advanceKFactoryTransition(db, {
        ownerId,
        taskId: task.id,
        idempotencyKey: key,
        input,
      });
      let observedWait = false;
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const result = await observer.query(
          `SELECT count(*)::int AS count
           FROM pg_stat_activity
           WHERE datname = current_database()
             AND wait_event_type = 'Lock'
             AND query ILIKE '%from "factory"."tasks"%'`
        );
        if (Number(result.rows[0]?.count ?? 0) > 0) {
          observedWait = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(observedWait).toBe(true);
      await locker.query(
        `INSERT INTO factory.manual_assertions
          (id, owner_id, task_id, target_kind, unit_id, condition_id, asserted, version, namespace, actor)
         VALUES ($1, $2, $3, 'unit', 'A', 'manual-gate', false, 2, 'planning', $2)`,
        [randomUUID(), ownerId, task.id]
      );
      await locker.query('COMMIT');
      const result = await pending;
      expect(result).toEqual({
        status: 'applied',
        response: expect.objectContaining({
          fired: false,
          reason: 'waiting',
          state: 'pending',
          pendingEdges: [
            expect.objectContaining({
              id: 'gate',
              conditions: [
                expect.objectContaining({
                  conditionId: 'manual-gate',
                  satisfied: false,
                  reason: 'manual_assertion_withdrawn',
                }),
              ],
            }),
          ],
        }),
      });
      expect(await tableCounts(db, ownerId, task.id)).toEqual({
        revisions: 1,
        journal: 2,
        assertions: 2,
      });
      const replay = await advanceKFactoryTransition(db, {
        ownerId,
        taskId: task.id,
        idempotencyKey: key,
        input,
      });
      expect(replay.status).toBe('replayed');
      const stale = await advanceKFactoryTransition(db, {
        ownerId,
        taskId: task.id,
        idempotencyKey: `stale-${randomUUID()}`,
        input: { ...input, expectedVersion: 2 },
      });
      expect(stale).toEqual({ status: 'stale_version' });
      expect(await tableCounts(db, ownerId, task.id)).toEqual({
        revisions: 1,
        journal: 2,
        assertions: 2,
      });
    } finally {
      try {
        await locker.query('ROLLBACK');
      } catch {
        // Transaction already committed.
      }
      locker.release();
      await observer.end();
    }
  });
});
