import { randomUUID } from 'node:crypto';
import { and, asc, count, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { ZodError } from 'zod';
import type { KFactoryBlobStore } from './blob-store';
import {
  KFACTORY_STARTER_PROMPT,
  MAX_KFACTORY_CONFIGURATION_PROMPT_CHARS,
  MAX_KFACTORY_CONFIGURATION_REQUEST_TEXT_CHARS,
  MAX_KFACTORY_CONFIGURATION_SKILLS,
  MAX_KFACTORY_CONFIGURATION_SKILL_TEXT_CHARS,
  createKFactoryConfiguration,
  createKFactoryConfigurationInputSchema,
  getKFactoryConfiguration,
  listKFactoryConfigurations,
  listKFactoryConfigurationRevisions,
  readKFactoryConfigurationRevision,
  reviseKFactoryConfiguration,
  updateKFactoryConfigurationInputSchema,
} from './configurations';
import {
  assertKFactoryContentReady,
  cleanAbandonedKFactoryContent,
  discardPendingKFactoryContent,
  KFactoryContentUnavailableError,
  publishKFactoryContent,
  readKFactoryContent,
  stageKFactoryContent,
} from './content';
import { kfactoryPgConfig, type KFactoryDatabase, type KFactoryTransaction } from './database';
import {
  appendKFactoryJournalEntry,
  KFactoryJournalCursorError,
  readKFactoryJournalPage,
} from './journal';
import { applyKFactoryMigrations } from './migrate';
import {
  configurationRevisionSkills,
  configurationRevisions,
  configurations,
  contentVersions,
  kfactoryJournal,
  idempotencyRecords,
} from './schema';
import { DEFAULT_KFACTORY_WORKFLOW_DEFINITION, type KFactoryWorkflowDefinition } from './workflows';
import {
  maximumSafeParallelWorkflow,
  prdDrivenWorkflow,
  quickFixWorkflow,
} from './workflows.fixture';

function memoryStore(options?: {
  failPutText?: string;
  failDeleteText?: string;
  beforePut?: (text: string) => Promise<void>;
}) {
  const objects = new Map<string, string>();
  let puts = 0;
  const store: KFactoryBlobStore = {
    put: async (key, text) => {
      puts += 1;
      await options?.beforePut?.(text);
      objects.set(key, text);
      if (options?.failPutText === text) throw new Error('Blob write confirmation failed');
    },
    get: async key => {
      const text = objects.get(key);
      return text === undefined ? null : new Response(text).body;
    },
    delete: async key => {
      if (options?.failDeleteText === objects.get(key)) {
        throw new Error('Blob delete failed');
      }
      objects.delete(key);
    },
  };
  return { objects, store, puts: () => puts };
}

async function appliedCreate(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  idempotencyKey = `create-${randomUUID()}`,
  workflow?: KFactoryWorkflowDefinition
) {
  const result = await createKFactoryConfiguration(db, store, {
    ownerId,
    idempotencyKey,
    ...(workflow !== undefined ? { workflow } : {}),
  });
  if (result.status !== 'applied') throw new Error(`Expected applied create, got ${result.status}`);
  return result.response;
}

async function readRevisionOrThrow(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  configurationId: string,
  revisionId: string
) {
  const revision = await readKFactoryConfigurationRevision(
    db,
    store,
    ownerId,
    configurationId,
    revisionId
  );
  if (!revision) throw new Error('Expected configuration revision');
  return revision;
}

function delayQueryBuilder<T extends object>(builder: T, gate: Promise<void>): T {
  const wrap = (current: T): T =>
    new Proxy(current, {
      get(target, property, receiver) {
        if (property === 'then') {
          return (
            onFulfilled?: (value: unknown) => unknown,
            onRejected?: (reason: unknown) => unknown
          ) =>
            gate.then(() =>
              (
                target as {
                  then: (
                    fulfilled?: (value: unknown) => unknown,
                    rejected?: (reason: unknown) => unknown
                  ) => unknown;
                }
              ).then(onFulfilled, onRejected)
            );
        }
        const value = Reflect.get(target, property, receiver);
        if (typeof value === 'function') {
          return (...args: unknown[]) => {
            const result: unknown = value.apply(target, args);
            return result !== null &&
              typeof result === 'object' &&
              typeof (result as { then?: unknown }).then === 'function'
              ? wrap(result as T)
              : result;
          };
        }
        return value;
      },
    });
  return wrap(builder);
}

function wrapSecondSelect(
  db: KFactoryDatabase,
  gate: Promise<void>,
  onLoadSelect: () => void
): KFactoryDatabase {
  let selectCalls = 0;
  const realSelect = db.select.bind(db) as (...args: unknown[]) => object;
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property === 'select') {
        return (...args: unknown[]) => {
          selectCalls += 1;
          const builder = realSelect(...args);
          if (selectCalls === 2) {
            onLoadSelect();
            return delayQueryBuilder(builder, gate);
          }
          return builder;
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as KFactoryDatabase;
}

function delayTransaction(
  db: KFactoryDatabase,
  gate: Promise<void>,
  onTransaction: () => void
): KFactoryDatabase {
  const realTransaction = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property === 'transaction') {
        return (...args: unknown[]) => {
          onTransaction();
          return gate.then(() => realTransaction(...args));
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as KFactoryDatabase;
}

function constraintMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'cause' in error) {
    const cause = (error as { cause?: { message?: unknown } }).cause;
    if (typeof cause?.message === 'string') return cause.message;
  }
  return error instanceof Error ? error.message : String(error);
}

describe('KFactory personal configurations with real PostgreSQL', () => {
  const databaseName = `factory_config_test_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Client | undefined;
  let client: pg.Client | undefined;
  let pool: pg.Pool | undefined;
  let db: KFactoryDatabase;
  let created = false;

  beforeAll(async () => {
    const url = new URL(process.env.POSTGRES_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('KFactory configuration tests require loopback PostgreSQL');
    }
    url.pathname = '/factory';
    const config = kfactoryPgConfig(url.toString());
    admin = new pg.Client({ ...config, database: 'postgres', query_timeout: 0 });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    client = new pg.Client({ ...config, database: databaseName });
    await client.connect();
    await applyKFactoryMigrations(client);
    await applyKFactoryMigrations(client);
    pool = new pg.Pool({ ...config, database: databaseName });
    pool.on('error', () => console.error('Idle KFactory test connection failed'));
    db = drizzle(pool);
  });

  afterAll(async () => {
    await pool?.end();
    await client?.end();
    try {
      if (created) await admin?.query(`DROP DATABASE "${databaseName}"`);
    } finally {
      await admin?.end();
    }
  });

  it('creates lists revises and reads immutable configuration revisions with named skills', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const first = await appliedCreate(db, store, ownerId);
    const second = await appliedCreate(db, store, ownerId);
    expect(first.version).toBe(1);
    expect(second.version).toBe(1);
    expect(first.currentRevisionId).not.toBe(second.currentRevisionId);
    expect(first.id).not.toBe(second.id);

    const initialRevision = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      first.id,
      first.currentRevisionId
    );
    expect(initialRevision).toMatchObject({
      id: first.currentRevisionId,
      configurationId: first.id,
      version: 1,
      prompt: KFACTORY_STARTER_PROMPT,
      skills: [],
    });
    const secondInitialRevision = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      second.id,
      second.currentRevisionId
    );
    expect(secondInitialRevision.prompt).toBe(KFACTORY_STARTER_PROMPT);

    await db
      .update(configurations)
      .set({
        createdAt: new Date('2026-12-21T12:00:00.000Z'),
        updatedAt: new Date('2026-12-21T12:00:00.000Z'),
      })
      .where(eq(configurations.id, first.id));
    await db
      .update(configurations)
      .set({
        createdAt: new Date('2026-12-21T12:01:00.000Z'),
        updatedAt: new Date('2026-12-21T12:01:00.000Z'),
      })
      .where(eq(configurations.id, second.id));
    const listed = await listKFactoryConfigurations(db, ownerId);
    expect(listed.map(configuration => configuration.id)).toEqual([first.id, second.id]);

    const firstEdit = await reviseKFactoryConfiguration(db, store, {
      ownerId,
      configurationId: first.id,
      idempotencyKey: `revise-${randomUUID()}`,
      expectedVersion: 1,
      prompt: 'Updated orchestrator prompt',
      skills: [
        { name: 'beta-skill', text: 'Beta skill text' },
        { name: 'alpha-skill', text: 'Alpha skill text' },
      ],
    });
    if (firstEdit.status !== 'applied') {
      throw new Error(`Expected applied edit, got ${firstEdit.status}`);
    }
    expect(firstEdit.response).toMatchObject({
      id: first.id,
      version: 2,
      currentRevisionId: expect.any(String),
    });
    const secondRevisionId = firstEdit.response.currentRevisionId;
    expect(secondRevisionId).not.toBe(first.currentRevisionId);

    const firstEditRevision = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      first.id,
      secondRevisionId
    );
    expect(firstEditRevision).toMatchObject({
      version: 2,
      prompt: 'Updated orchestrator prompt',
      skills: [
        { name: 'alpha-skill', text: 'Alpha skill text' },
        { name: 'beta-skill', text: 'Beta skill text' },
      ],
    });

    const oldRevisionAfterEdit = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      first.id,
      first.currentRevisionId
    );
    expect(oldRevisionAfterEdit).toMatchObject({
      version: 1,
      prompt: KFACTORY_STARTER_PROMPT,
      skills: [],
    });

    const secondEdit = await reviseKFactoryConfiguration(db, store, {
      ownerId,
      configurationId: first.id,
      idempotencyKey: `revise-${randomUUID()}`,
      expectedVersion: 2,
      skills: [
        { name: 'alpha-skill', text: 'Alpha skill updated' },
        { name: 'gamma-skill', text: 'Gamma skill text' },
      ],
    });
    if (secondEdit.status !== 'applied') {
      throw new Error(`Expected applied edit, got ${secondEdit.status}`);
    }
    expect(secondEdit.response).toMatchObject({
      id: first.id,
      version: 3,
      currentRevisionId: expect.any(String),
    });
    const thirdRevisionId = secondEdit.response.currentRevisionId;

    const latestRevision = await readRevisionOrThrow(db, store, ownerId, first.id, thirdRevisionId);
    expect(latestRevision).toMatchObject({
      version: 3,
      prompt: 'Updated orchestrator prompt',
      skills: [
        { name: 'alpha-skill', text: 'Alpha skill updated' },
        { name: 'gamma-skill', text: 'Gamma skill text' },
      ],
    });
    expect(await readRevisionOrThrow(db, store, ownerId, first.id, secondRevisionId)).toMatchObject(
      {
        version: 2,
        prompt: 'Updated orchestrator prompt',
        skills: [
          { name: 'alpha-skill', text: 'Alpha skill text' },
          { name: 'beta-skill', text: 'Beta skill text' },
        ],
      }
    );
    expect(await getKFactoryConfiguration(db, ownerId, first.id)).toMatchObject({
      id: first.id,
      version: 3,
      currentRevisionId: thirdRevisionId,
    });
    expect(await getKFactoryConfiguration(db, ownerId, second.id)).toMatchObject({
      id: second.id,
      version: 1,
      currentRevisionId: second.currentRevisionId,
    });

    const revisions = await db
      .select({ id: configurationRevisions.id })
      .from(configurationRevisions)
      .where(eq(configurationRevisions.configurationId, first.id));
    expect(revisions).toHaveLength(3);
    const skills = await db
      .select({ name: configurationRevisionSkills.name })
      .from(configurationRevisionSkills)
      .where(eq(configurationRevisionSkills.revisionId, secondRevisionId));
    expect(skills.map(skill => skill.name).sort()).toEqual(['alpha-skill', 'beta-skill']);
  });

  it('versions workflow defaults while preserving legacy revisions and prompt-only edits', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const legacyContentId = await stageKFactoryContent(db, store, ownerId, 'Legacy prompt');
    const configurationId = randomUUID();
    const legacyRevisionId = randomUUID();
    await db.transaction(async tx => {
      await publishKFactoryContent(tx, ownerId, legacyContentId);
      await tx.insert(configurations).values({
        id: configurationId,
        ownerId,
        version: 1,
        currentRevisionId: legacyRevisionId,
      });
      await tx.insert(configurationRevisions).values({
        id: legacyRevisionId,
        configurationId,
        version: 1,
        promptContentId: legacyContentId,
      });
    });

    const [storedLegacy] = await db
      .select({ workflow: configurationRevisions.workflow })
      .from(configurationRevisions)
      .where(eq(configurationRevisions.id, legacyRevisionId));
    expect(storedLegacy?.workflow).toBeNull();
    const legacyBefore = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      configurationId,
      legacyRevisionId
    );
    expect(legacyBefore).toMatchObject({
      version: 1,
      prompt: 'Legacy prompt',
      skills: [],
      workflow: DEFAULT_KFACTORY_WORKFLOW_DEFINITION,
    });
    expect(
      await readKFactoryConfigurationRevision(
        db,
        store,
        otherOwnerId,
        configurationId,
        legacyRevisionId
      )
    ).toBeNull();

    const withWorkflow = await reviseKFactoryConfiguration(db, store, {
      ownerId,
      configurationId,
      idempotencyKey: `revise-${randomUUID()}`,
      expectedVersion: 1,
      prompt: 'PRD prompt',
      workflow: prdDrivenWorkflow,
    });
    if (withWorkflow.status !== 'applied') {
      throw new Error(`Expected applied edit, got ${withWorkflow.status}`);
    }
    const prdRevisionId = withWorkflow.response.currentRevisionId;
    expect(
      (await readRevisionOrThrow(db, store, ownerId, configurationId, legacyRevisionId)).workflow
    ).toEqual(DEFAULT_KFACTORY_WORKFLOW_DEFINITION);
    const prdRevision = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      configurationId,
      prdRevisionId
    );
    expect(prdRevision).toMatchObject({
      version: 2,
      prompt: 'PRD prompt',
      skills: [],
      workflow: prdDrivenWorkflow,
    });
    expect(
      await readKFactoryConfigurationRevision(
        db,
        store,
        otherOwnerId,
        configurationId,
        prdRevisionId
      )
    ).toBeNull();

    const promptOnly = await reviseKFactoryConfiguration(db, store, {
      ownerId,
      configurationId,
      idempotencyKey: `revise-${randomUUID()}`,
      expectedVersion: 2,
      prompt: 'Prompt-only edit',
    });
    if (promptOnly.status !== 'applied') {
      throw new Error(`Expected applied edit, got ${promptOnly.status}`);
    }
    const promptOnlyRevision = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      configurationId,
      promptOnly.response.currentRevisionId
    );
    expect(promptOnlyRevision).toMatchObject({
      version: 3,
      prompt: 'Prompt-only edit',
      workflow: prdDrivenWorkflow,
    });

    const workflowOnly = await reviseKFactoryConfiguration(db, store, {
      ownerId,
      configurationId,
      idempotencyKey: `revise-${randomUUID()}`,
      expectedVersion: 3,
      workflow: quickFixWorkflow,
    });
    if (workflowOnly.status !== 'applied') {
      throw new Error(`Expected applied edit, got ${workflowOnly.status}`);
    }
    const workflowOnlyRevision = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      configurationId,
      workflowOnly.response.currentRevisionId
    );
    expect(workflowOnlyRevision).toMatchObject({
      version: 4,
      prompt: 'Prompt-only edit',
      workflow: quickFixWorkflow,
    });

    const cleared = await reviseKFactoryConfiguration(db, store, {
      ownerId,
      configurationId,
      idempotencyKey: `revise-${randomUUID()}`,
      expectedVersion: 4,
      workflow: null,
    });
    if (cleared.status !== 'applied') {
      throw new Error(`Expected applied edit, got ${cleared.status}`);
    }
    const clearedRevision = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      configurationId,
      cleared.response.currentRevisionId
    );
    expect(clearedRevision).toMatchObject({
      version: 5,
      prompt: 'Prompt-only edit',
      workflow: DEFAULT_KFACTORY_WORKFLOW_DEFINITION,
    });

    const afterClear = await reviseKFactoryConfiguration(db, store, {
      ownerId,
      configurationId,
      idempotencyKey: `revise-${randomUUID()}`,
      expectedVersion: 5,
      prompt: 'After clear prompt',
    });
    if (afterClear.status !== 'applied') {
      throw new Error(`Expected applied edit, got ${afterClear.status}`);
    }
    const afterClearRevision = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      configurationId,
      afterClear.response.currentRevisionId
    );
    expect(afterClearRevision).toMatchObject({
      version: 6,
      prompt: 'After clear prompt',
      workflow: DEFAULT_KFACTORY_WORKFLOW_DEFINITION,
    });

    const storedRows = await db
      .select({
        version: configurationRevisions.version,
        workflow: configurationRevisions.workflow,
      })
      .from(configurationRevisions)
      .where(eq(configurationRevisions.configurationId, configurationId))
      .orderBy(asc(configurationRevisions.version));
    expect(storedRows.map(row => row.workflow === null)).toEqual([
      true,
      false,
      false,
      false,
      true,
      true,
    ]);
    expect(storedRows[1]?.workflow).toEqual(prdDrivenWorkflow);
    expect(storedRows[2]?.workflow).toEqual(prdDrivenWorkflow);
    expect(storedRows[3]?.workflow).toEqual(quickFixWorkflow);
  });

  it('fingerprints workflow definitions for create and edit replays and stale races', async () => {
    const { store, puts } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const createKey = `create-${randomUUID()}`;
    const created = await createKFactoryConfiguration(db, store, {
      ownerId,
      idempotencyKey: createKey,
      workflow: maximumSafeParallelWorkflow,
    });
    if (created.status !== 'applied') throw new Error('Expected applied create');
    expect(puts()).toBe(1);
    const initialRevision = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      created.response.id,
      created.response.currentRevisionId
    );
    expect(initialRevision.workflow).toEqual(maximumSafeParallelWorkflow);

    const replayedCreate = await createKFactoryConfiguration(db, store, {
      ownerId,
      idempotencyKey: createKey,
      workflow: maximumSafeParallelWorkflow,
    });
    expect(replayedCreate).toEqual({ status: 'replayed', response: created.response });
    expect(puts()).toBe(1);
    const conflictedCreate = await createKFactoryConfiguration(db, store, {
      ownerId,
      idempotencyKey: createKey,
      workflow: quickFixWorkflow,
    });
    expect(conflictedCreate).toEqual({ status: 'conflict' });
    expect(puts()).toBe(1);

    const editKey = `revise-${randomUUID()}`;
    const editPayload = {
      ownerId,
      configurationId: created.response.id,
      idempotencyKey: editKey,
      expectedVersion: 1,
      prompt: 'Workflow edit prompt',
      workflow: prdDrivenWorkflow,
    };
    const edited = await reviseKFactoryConfiguration(db, store, editPayload);
    if (edited.status !== 'applied') throw new Error('Expected applied revise');
    expect(
      (
        await readRevisionOrThrow(
          db,
          store,
          ownerId,
          created.response.id,
          edited.response.currentRevisionId
        )
      ).workflow
    ).toEqual(prdDrivenWorkflow);
    const replayedEdit = await reviseKFactoryConfiguration(db, store, editPayload);
    expect(replayedEdit).toEqual({ status: 'replayed', response: edited.response });
    const conflictedEdit = await reviseKFactoryConfiguration(db, store, {
      ...editPayload,
      workflow: quickFixWorkflow,
    });
    expect(conflictedEdit).toEqual({ status: 'conflict' });

    const [left, right] = await Promise.all([
      reviseKFactoryConfiguration(db, store, {
        ownerId,
        configurationId: created.response.id,
        idempotencyKey: `race-left-${randomUUID()}`,
        expectedVersion: 2,
        workflow: quickFixWorkflow,
      }),
      reviseKFactoryConfiguration(db, store, {
        ownerId,
        configurationId: created.response.id,
        idempotencyKey: `race-right-${randomUUID()}`,
        expectedVersion: 2,
        workflow: maximumSafeParallelWorkflow,
      }),
    ]);
    expect([left.status, right.status].sort()).toEqual(['applied', 'stale_version']);
    const applied = left.status === 'applied' ? left : right;
    if (applied.status !== 'applied') throw new Error('Expected one applied race winner');
    const winnerRevision = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      created.response.id,
      applied.response.currentRevisionId
    );
    expect(winnerRevision).toMatchObject({
      version: 3,
      prompt: 'Workflow edit prompt',
      workflow: applied === left ? quickFixWorkflow : maximumSafeParallelWorkflow,
    });
    expect(
      (
        await readRevisionOrThrow(
          db,
          store,
          ownerId,
          created.response.id,
          edited.response.currentRevisionId
        )
      ).workflow
    ).toEqual(prdDrivenWorkflow);
    const revisionCount = await db
      .select({ value: count() })
      .from(configurationRevisions)
      .where(eq(configurationRevisions.configurationId, created.response.id));
    expect(revisionCount).toEqual([{ value: 3 }]);
  });

  it('fingerprints explicit workflow clears separately from omitted workflow fields for edits', async () => {
    const { store, puts } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const created = await createKFactoryConfiguration(db, store, {
      ownerId,
      idempotencyKey: `create-${randomUUID()}`,
      workflow: maximumSafeParallelWorkflow,
    });
    if (created.status !== 'applied') throw new Error('Expected applied create');
    expect(puts()).toBe(1);

    const revisionCount = async () =>
      (
        await db
          .select({ value: count() })
          .from(configurationRevisions)
          .where(eq(configurationRevisions.configurationId, created.response.id))
      )[0]?.value;
    const storedWorkflows = async () =>
      (
        await db
          .select({ workflow: configurationRevisions.workflow })
          .from(configurationRevisions)
          .where(eq(configurationRevisions.configurationId, created.response.id))
          .orderBy(asc(configurationRevisions.version))
      ).map(row => row.workflow === null);

    const preserveKey = `revise-preserve-${randomUUID()}`;
    const preservePayload = {
      ownerId,
      configurationId: created.response.id,
      idempotencyKey: preserveKey,
      expectedVersion: 1,
      prompt: 'Omitted workflow prompt',
    };
    const preserved = await reviseKFactoryConfiguration(db, store, preservePayload);
    if (preserved.status !== 'applied') throw new Error('Expected applied revise');
    expect(puts()).toBe(2);
    expect(
      (
        await readRevisionOrThrow(
          db,
          store,
          ownerId,
          created.response.id,
          preserved.response.currentRevisionId
        )
      ).workflow
    ).toEqual(maximumSafeParallelWorkflow);

    const replayedPreserved = await reviseKFactoryConfiguration(db, store, preservePayload);
    expect(replayedPreserved).toEqual({ status: 'replayed', response: preserved.response });
    expect(puts()).toBe(2);

    const preserveAsClear = await reviseKFactoryConfiguration(db, store, {
      ...preservePayload,
      workflow: null,
    });
    expect(preserveAsClear).toEqual({ status: 'conflict' });
    expect(puts()).toBe(2);
    expect(await getKFactoryConfiguration(db, ownerId, created.response.id)).toMatchObject({
      version: 2,
      currentRevisionId: preserved.response.currentRevisionId,
    });
    expect(await revisionCount()).toBe(2);

    const clearKey = `revise-clear-${randomUUID()}`;
    const clearPayload = {
      ownerId,
      configurationId: created.response.id,
      idempotencyKey: clearKey,
      expectedVersion: 2,
      prompt: 'Explicit clear prompt',
      workflow: null,
    };
    const cleared = await reviseKFactoryConfiguration(db, store, clearPayload);
    if (cleared.status !== 'applied') throw new Error('Expected applied revise');
    expect(puts()).toBe(3);
    expect(
      (
        await readRevisionOrThrow(
          db,
          store,
          ownerId,
          created.response.id,
          cleared.response.currentRevisionId
        )
      ).workflow
    ).toEqual(DEFAULT_KFACTORY_WORKFLOW_DEFINITION);

    const replayedClear = await reviseKFactoryConfiguration(db, store, clearPayload);
    expect(replayedClear).toEqual({ status: 'replayed', response: cleared.response });
    expect(puts()).toBe(3);

    const clearAsPreserve = await reviseKFactoryConfiguration(db, store, {
      ownerId,
      configurationId: created.response.id,
      idempotencyKey: clearKey,
      expectedVersion: 2,
      prompt: 'Explicit clear prompt',
    });
    expect(clearAsPreserve).toEqual({ status: 'conflict' });
    expect(puts()).toBe(3);
    expect(await getKFactoryConfiguration(db, ownerId, created.response.id)).toMatchObject({
      version: 3,
      currentRevisionId: cleared.response.currentRevisionId,
    });
    expect(await revisionCount()).toBe(3);
    expect(await storedWorkflows()).toEqual([false, false, true]);
  });

  it('keeps the prior workflow readable after a failed upload and discards staged workflow edits', async () => {
    const failedText = 'workflow failure skill';
    const { store, objects } = memoryStore({ failPutText: failedText });
    const ownerId = `owner-${randomUUID()}`;
    const created = await appliedCreate(
      db,
      store,
      ownerId,
      `create-${randomUUID()}`,
      maximumSafeParallelWorkflow
    );
    await expect(
      reviseKFactoryConfiguration(db, store, {
        ownerId,
        configurationId: created.id,
        idempotencyKey: `failed-${randomUUID()}`,
        expectedVersion: 1,
        prompt: 'Staged before failed workflow edit',
        skills: [{ name: 'broken-skill', text: failedText }],
        workflow: quickFixWorkflow,
      })
    ).rejects.toThrow('confirmation failed');

    expect(await getKFactoryConfiguration(db, ownerId, created.id)).toMatchObject({
      version: 1,
      currentRevisionId: created.currentRevisionId,
    });
    const oldRevision = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      created.id,
      created.currentRevisionId
    );
    expect(oldRevision).toMatchObject({
      prompt: KFACTORY_STARTER_PROMPT,
      skills: [],
      workflow: maximumSafeParallelWorkflow,
    });
    expect(objects.size).toBe(1);
    expect(
      await db
        .select({ value: count() })
        .from(contentVersions)
        .where(and(eq(contentVersions.ownerId, ownerId), eq(contentVersions.state, 'pending')))
    ).toEqual([{ value: 0 }]);
  });

  it('rejects malformed stored workflow definitions on read and edit without mutating storage', async () => {
    const { store, objects, puts } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const promptContentId = await stageKFactoryContent(
      db,
      store,
      ownerId,
      'Stored workflow prompt'
    );
    const configurationId = randomUUID();
    const revisionId = randomUUID();
    await db.transaction(async tx => {
      await publishKFactoryContent(tx, ownerId, promptContentId);
      await tx.insert(configurations).values({
        id: configurationId,
        ownerId,
        version: 1,
        currentRevisionId: revisionId,
      });
      await tx.insert(configurationRevisions).values({
        id: revisionId,
        configurationId,
        version: 1,
        promptContentId,
        workflow: quickFixWorkflow,
      });
    });

    const malformedWorkflows = [
      { ...quickFixWorkflow, schemaVersion: 2 },
      { ...quickFixWorkflow, documentRoles: 'not-an-array' },
      { ...quickFixWorkflow, permissions: { admin: true } },
      { ...quickFixWorkflow, documentRoles: ['duplicate-role', 'duplicate-role'] },
    ];
    for (const malformedWorkflow of malformedWorkflows) {
      await db
        .update(configurationRevisions)
        .set({ workflow: malformedWorkflow as unknown as KFactoryWorkflowDefinition })
        .where(eq(configurationRevisions.id, revisionId));
      await expect(
        readKFactoryConfigurationRevision(db, store, ownerId, configurationId, revisionId)
      ).rejects.toBeInstanceOf(ZodError);
    }

    const snapshot = async () => ({
      configuration: await getKFactoryConfiguration(db, ownerId, configurationId),
      blobs: objects.size,
      puts: puts(),
      contentVersions: await db
        .select({ value: count() })
        .from(contentVersions)
        .where(eq(contentVersions.ownerId, ownerId)),
      revisions: await db
        .select({ value: count() })
        .from(configurationRevisions)
        .where(eq(configurationRevisions.configurationId, configurationId)),
      journal: await db
        .select({ value: count() })
        .from(kfactoryJournal)
        .where(eq(kfactoryJournal.configurationId, configurationId)),
      idempotency: await db
        .select({ value: count() })
        .from(idempotencyRecords)
        .where(eq(idempotencyRecords.ownerId, ownerId)),
    });
    const before = await snapshot();
    const editAttempts: Array<{
      prompt?: string;
      workflow?: KFactoryWorkflowDefinition | null;
    }> = [
      { prompt: 'Prompt-only edit against malformed stored workflow' },
      { workflow: prdDrivenWorkflow },
      { workflow: null },
    ];
    for (const edit of editAttempts) {
      await expect(
        reviseKFactoryConfiguration(db, store, {
          ownerId,
          configurationId,
          idempotencyKey: `malformed-edit-${randomUUID()}`,
          expectedVersion: 1,
          ...edit,
        })
      ).rejects.toBeInstanceOf(ZodError);
      expect(await snapshot()).toEqual(before);
    }
  });

  it('rejects invalid runtime workflow payloads before idempotency lookups or blob staging', async () => {
    const { store, objects, puts } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const createKey = `create-${randomUUID()}`;
    const created = await appliedCreate(db, store, ownerId, createKey);
    const editKey = `revise-${randomUUID()}`;
    const revised = await reviseKFactoryConfiguration(db, store, {
      ownerId,
      configurationId: created.id,
      idempotencyKey: editKey,
      expectedVersion: 1,
      prompt: 'Updated prompt',
    });
    if (revised.status !== 'applied') throw new Error('Expected applied revise');
    const initialPuts = puts();
    const initialBlobs = objects.size;

    const snapshot = async () => ({
      configurations: await db
        .select({ value: count() })
        .from(configurations)
        .where(eq(configurations.ownerId, ownerId)),
      revisions: await db
        .select({ value: count() })
        .from(configurationRevisions)
        .innerJoin(configurations, eq(configurations.id, configurationRevisions.configurationId))
        .where(eq(configurations.ownerId, ownerId)),
      contentVersions: await db
        .select({ value: count() })
        .from(contentVersions)
        .where(eq(contentVersions.ownerId, ownerId)),
      journal: await db
        .select({ value: count() })
        .from(kfactoryJournal)
        .where(eq(kfactoryJournal.ownerId, ownerId)),
      idempotency: await db
        .select({ value: count() })
        .from(idempotencyRecords)
        .where(eq(idempotencyRecords.ownerId, ownerId)),
    });

    const trackDatabase = () => {
      const calls: string[] = [];
      const trackedMethods = new Set(['select', 'insert', 'update', 'delete', 'transaction']);
      const tracked = new Proxy(db, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          if (
            typeof property === 'string' &&
            trackedMethods.has(property) &&
            typeof value === 'function'
          ) {
            return (...args: unknown[]) => {
              calls.push(property);
              return value.apply(target, args);
            };
          }
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as KFactoryDatabase;
      return { db: tracked, calls };
    };

    const malformedWorkflows = [
      { ...quickFixWorkflow, schemaVersion: 2 },
      { ...quickFixWorkflow, documentRoles: 'not-an-array' },
      { ...quickFixWorkflow, permissions: { admin: true } },
      { ...quickFixWorkflow, documentRoles: ['duplicate-role', 'duplicate-role'] },
    ] as unknown as KFactoryWorkflowDefinition[];

    for (const malformedWorkflow of malformedWorkflows) {
      const before = await snapshot();
      for (const idempotencyKey of [createKey, `fresh-create-${randomUUID()}`]) {
        const tracked = trackDatabase();
        await expect(
          createKFactoryConfiguration(tracked.db, store, {
            ownerId,
            idempotencyKey,
            workflow: malformedWorkflow,
          })
        ).rejects.toBeInstanceOf(ZodError);
        expect(tracked.calls).toEqual([]);
      }
      for (const idempotencyKey of [editKey, `fresh-edit-${randomUUID()}`]) {
        const tracked = trackDatabase();
        await expect(
          reviseKFactoryConfiguration(tracked.db, store, {
            ownerId,
            configurationId: created.id,
            idempotencyKey,
            expectedVersion: 2,
            prompt: 'Valid prompt update',
            skills: [{ name: 'valid-skill', text: 'Valid skill update' }],
            workflow: malformedWorkflow,
          })
        ).rejects.toBeInstanceOf(ZodError);
        expect(tracked.calls).toEqual([]);
      }
      expect(await snapshot()).toEqual(before);
      expect(puts()).toBe(initialPuts);
      expect(objects.size).toBe(initialBlobs);
    }
  });

  it('replays matching idempotent writes and rejects mismatched retries without duplicate effects', async () => {
    const { store, puts } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const createKey = `create-${randomUUID()}`;
    const created = await createKFactoryConfiguration(db, store, {
      ownerId,
      idempotencyKey: createKey,
    });
    if (created.status !== 'applied') throw new Error('Expected applied create');
    expect(puts()).toBe(1);

    const replayedCreate = await createKFactoryConfiguration(db, store, {
      ownerId,
      idempotencyKey: createKey,
    });
    expect(replayedCreate).toEqual({ status: 'replayed', response: created.response });
    expect(puts()).toBe(1);

    const editKey = `revise-${randomUUID()}`;
    const revisePayload = {
      ownerId,
      configurationId: created.response.id,
      idempotencyKey: editKey,
      expectedVersion: 1,
      prompt: 'Idempotent prompt',
      skills: [
        { name: 'beta', text: 'Beta' },
        { name: 'alpha', text: 'Alpha' },
      ],
    };
    const edited = await reviseKFactoryConfiguration(db, store, revisePayload);
    if (edited.status !== 'applied') throw new Error('Expected applied revise');
    expect(puts()).toBe(4);

    const replayedEdit = await reviseKFactoryConfiguration(db, store, {
      ...revisePayload,
      skills: [
        { name: 'alpha', text: 'Alpha' },
        { name: 'beta', text: 'Beta' },
      ],
    });
    expect(replayedEdit).toEqual({ status: 'replayed', response: edited.response });
    expect(puts()).toBe(4);

    const mismatched = await reviseKFactoryConfiguration(db, store, {
      ...revisePayload,
      prompt: 'Different prompt',
    });
    expect(mismatched).toEqual({ status: 'conflict' });
    const mismatchedVersion = await reviseKFactoryConfiguration(db, store, {
      ...revisePayload,
      expectedVersion: 2,
    });
    expect(mismatchedVersion).toEqual({ status: 'conflict' });
    expect(puts()).toBe(4);

    const secondEdit = await reviseKFactoryConfiguration(db, store, {
      ownerId,
      configurationId: created.response.id,
      idempotencyKey: `revise-${randomUUID()}`,
      expectedVersion: 2,
      prompt: 'Latest prompt',
    });
    if (secondEdit.status !== 'applied') throw new Error('Expected applied second edit');
    expect(secondEdit.response.version).toBe(3);

    const oldEditReplay = await reviseKFactoryConfiguration(db, store, revisePayload);
    expect(oldEditReplay).toEqual({ status: 'replayed', response: edited.response });
    expect(oldEditReplay.status === 'replayed' && oldEditReplay.response.version).toBe(2);
    const oldCreateReplay = await createKFactoryConfiguration(db, store, {
      ownerId,
      idempotencyKey: createKey,
    });
    expect(oldCreateReplay).toEqual({ status: 'replayed', response: created.response });

    const otherOwner = await createKFactoryConfiguration(db, store, {
      ownerId: otherOwnerId,
      idempotencyKey: createKey,
    });
    expect(otherOwner.status).toBe('applied');
    if (otherOwner.status === 'applied') {
      expect(otherOwner.response.id).not.toBe(created.response.id);
    }

    const configurationCount = await db
      .select({ value: count() })
      .from(configurations)
      .where(eq(configurations.ownerId, ownerId));
    expect(configurationCount).toEqual([{ value: 1 }]);
    const revisionCount = await db
      .select({ value: count() })
      .from(configurationRevisions)
      .where(eq(configurationRevisions.configurationId, created.response.id));
    expect(revisionCount).toEqual([{ value: 3 }]);
    const journalCount = await db
      .select({ value: count() })
      .from(kfactoryJournal)
      .where(
        and(
          eq(kfactoryJournal.ownerId, ownerId),
          eq(kfactoryJournal.configurationId, created.response.id)
        )
      );
    expect(journalCount).toEqual([{ value: 3 }]);

    const current = await getKFactoryConfiguration(db, ownerId, created.response.id);
    expect(current?.version).toBe(3);
    const revision = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      created.response.id,
      current?.currentRevisionId ?? ''
    );
    expect(revision.prompt).toBe('Latest prompt');
  });

  it('replays a same-key edit that commits before the slower request reaches its version check', async () => {
    const { store, puts } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const created = await appliedCreate(db, store, ownerId);
    const payload = {
      ownerId,
      configurationId: created.id,
      idempotencyKey: `concurrent-${randomUUID()}`,
      expectedVersion: 1,
      prompt: 'Concurrent prompt',
    };
    let releaseGate: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      releaseGate = resolve;
    });
    let onLoadSelect: () => void = () => undefined;
    const loadSelectReached = new Promise<void>(resolve => {
      onLoadSelect = resolve;
    });
    const slowDb = wrapSecondSelect(db, gate, onLoadSelect);

    const slowEdit = reviseKFactoryConfiguration(slowDb, store, payload);
    await loadSelectReached;
    const fastEdit = await reviseKFactoryConfiguration(db, store, payload);
    if (fastEdit.status !== 'applied') throw new Error('Expected applied edit');
    const putsBeforeReplay = puts();
    releaseGate();
    const slowResult = await slowEdit;

    expect(slowResult).toEqual({ status: 'replayed', response: fastEdit.response });
    expect(puts()).toBe(putsBeforeReplay);
  });

  it('discards staged content when a racing duplicate is replayed after staging', async () => {
    const { objects, store, puts } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const created = await appliedCreate(db, store, ownerId);
    const payload = {
      ownerId,
      configurationId: created.id,
      idempotencyKey: `staged-race-${randomUUID()}`,
      expectedVersion: 1,
      prompt: 'Racing staged prompt',
      skills: [{ name: 'race-skill', text: 'Race skill text' }],
    };
    let releaseGate: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      releaseGate = resolve;
    });
    let onTransaction: () => void = () => undefined;
    const transactionReached = new Promise<void>(resolve => {
      onTransaction = resolve;
    });
    const slowDb = delayTransaction(db, gate, onTransaction);

    const slowEdit = reviseKFactoryConfiguration(slowDb, store, payload);
    await transactionReached;
    expect(objects.size).toBe(3);
    const fastEdit = await reviseKFactoryConfiguration(db, store, payload);
    if (fastEdit.status !== 'applied') throw new Error('Expected applied edit');
    const putsAfterBothStage = puts();
    releaseGate();
    const slowResult = await slowEdit;

    expect(slowResult).toEqual({ status: 'replayed', response: fastEdit.response });
    expect(puts()).toBe(putsAfterBothStage);
    expect(objects.size).toBe(3);
    expect(
      await db
        .select({ value: count() })
        .from(contentVersions)
        .where(and(eq(contentVersions.ownerId, ownerId), eq(contentVersions.state, 'pending')))
    ).toEqual([{ value: 0 }]);
    expect(
      await db
        .select({ value: count() })
        .from(contentVersions)
        .where(eq(contentVersions.ownerId, ownerId))
    ).toEqual([{ value: 3 }]);
    expect(
      await db
        .select({ value: count() })
        .from(configurationRevisions)
        .where(eq(configurationRevisions.configurationId, created.id))
    ).toEqual([{ value: 2 }]);
    expect(
      await db
        .select({ value: count() })
        .from(kfactoryJournal)
        .where(eq(kfactoryJournal.configurationId, created.id))
    ).toEqual([{ value: 2 }]);
  });

  it('rejects stale edits and concurrent stale applies while preserving the old revision', async () => {
    const { objects, store, puts } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const created = await appliedCreate(db, store, ownerId);
    const initialPuts = puts();

    const stale = await reviseKFactoryConfiguration(db, store, {
      ownerId,
      configurationId: created.id,
      idempotencyKey: `stale-${randomUUID()}`,
      expectedVersion: 99,
      prompt: 'Should not publish',
    });
    expect(stale).toEqual({ status: 'stale_version' });
    expect(puts()).toBe(initialPuts);
    expect(await getKFactoryConfiguration(db, ownerId, created.id)).toMatchObject({
      version: 1,
      currentRevisionId: created.currentRevisionId,
    });
    expect(
      (await readRevisionOrThrow(db, store, ownerId, created.id, created.currentRevisionId)).prompt
    ).toBe(KFACTORY_STARTER_PROMPT);

    const [left, right] = await Promise.all([
      reviseKFactoryConfiguration(db, store, {
        ownerId,
        configurationId: created.id,
        idempotencyKey: `race-left-${randomUUID()}`,
        expectedVersion: 1,
        prompt: 'Race left prompt',
      }),
      reviseKFactoryConfiguration(db, store, {
        ownerId,
        configurationId: created.id,
        idempotencyKey: `race-right-${randomUUID()}`,
        expectedVersion: 1,
        prompt: 'Race right prompt',
      }),
    ]);
    const statuses = [left.status, right.status].sort();
    expect(statuses).toEqual(['applied', 'stale_version']);
    const applied = left.status === 'applied' ? left : right;
    if (applied.status !== 'applied') throw new Error('Expected one applied race winner');
    expect(applied.response.version).toBe(2);
    expect(await getKFactoryConfiguration(db, ownerId, created.id)).toMatchObject({
      version: 2,
      currentRevisionId: applied.response.currentRevisionId,
    });
    expect(
      await db
        .select({ value: count() })
        .from(contentVersions)
        .where(and(eq(contentVersions.ownerId, ownerId), eq(contentVersions.state, 'pending')))
    ).toEqual([{ value: 0 }]);
    expect(
      await db
        .select({ value: count() })
        .from(contentVersions)
        .where(eq(contentVersions.ownerId, ownerId))
    ).toEqual([{ value: 2 }]);
    expect(objects.size).toBe(2);
    const revisions = await db
      .select({ value: count() })
      .from(configurationRevisions)
      .where(eq(configurationRevisions.configurationId, created.id));
    expect(revisions).toEqual([{ value: 2 }]);
    const journal = await db
      .select({ value: count() })
      .from(kfactoryJournal)
      .where(eq(kfactoryJournal.configurationId, created.id));
    expect(journal).toEqual([{ value: 2 }]);

    const oldRevision = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      created.id,
      created.currentRevisionId
    );
    expect(oldRevision.prompt).toBe(KFACTORY_STARTER_PROMPT);
    const winnerRevision = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      created.id,
      applied.response.currentRevisionId
    );
    expect(['Race left prompt', 'Race right prompt']).toContain(winnerRevision.prompt);
  });

  it('leaves the old version readable after a failed upload and discards staged objects', async () => {
    const failedText = 'unconfirmed skill text';
    const { store, objects } = memoryStore({ failPutText: failedText });
    const ownerId = `owner-${randomUUID()}`;
    const created = await appliedCreate(db, store, ownerId);
    const [originalRevision] = await db
      .select({ promptContentId: configurationRevisions.promptContentId })
      .from(configurationRevisions)
      .where(eq(configurationRevisions.id, created.currentRevisionId));
    if (!originalRevision) throw new Error('Expected original revision');
    const [originalContent] = await db
      .select({ objectKey: contentVersions.objectKey })
      .from(contentVersions)
      .where(eq(contentVersions.id, originalRevision.promptContentId));
    if (!originalContent) throw new Error('Expected original content');
    const originalKey = originalContent.objectKey;
    expect(objects.has(originalKey)).toBe(true);

    await expect(
      reviseKFactoryConfiguration(db, store, {
        ownerId,
        configurationId: created.id,
        idempotencyKey: `failed-${randomUUID()}`,
        expectedVersion: 1,
        prompt: 'Staged before the failed skill',
        skills: [{ name: 'broken-skill', text: failedText }],
      })
    ).rejects.toThrow('confirmation failed');

    expect(await getKFactoryConfiguration(db, ownerId, created.id)).toMatchObject({
      version: 1,
      currentRevisionId: created.currentRevisionId,
    });
    const oldRevision = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      created.id,
      created.currentRevisionId
    );
    expect(oldRevision.prompt).toBe(KFACTORY_STARTER_PROMPT);
    expect(oldRevision.skills).toEqual([]);
    const journalCount = await db
      .select({ value: count() })
      .from(kfactoryJournal)
      .where(eq(kfactoryJournal.configurationId, created.id));
    expect(journalCount).toEqual([{ value: 1 }]);

    const pending = await db
      .select({ id: contentVersions.id, objectKey: contentVersions.objectKey })
      .from(contentVersions)
      .where(and(eq(contentVersions.ownerId, ownerId), eq(contentVersions.state, 'pending')));
    expect(pending).toEqual([]);
    expect(objects.has(originalKey)).toBe(true);
    expect(objects.size).toBe(1);
    expect(
      (await readRevisionOrThrow(db, store, ownerId, created.id, created.currentRevisionId)).prompt
    ).toBe(KFACTORY_STARTER_PROMPT);
    const remainingContent = await db
      .select({ id: contentVersions.id, state: contentVersions.state })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId));
    expect(remainingContent).toEqual([{ id: originalRevision.promptContentId, state: 'ready' }]);
  });

  it('discards only pending content rows and blobs without touching published content', async () => {
    const { objects, store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const pendingId = await stageKFactoryContent(db, store, ownerId, 'pending text');
    const readyId = await stageKFactoryContent(db, store, ownerId, 'ready text');
    await db.transaction(tx => publishKFactoryContent(tx, ownerId, readyId));
    expect(objects.has(`content/${pendingId}`)).toBe(true);
    expect(objects.has(`content/${readyId}`)).toBe(true);

    const discarded = await discardPendingKFactoryContent(db, store, ownerId, [
      pendingId,
      readyId,
      randomUUID(),
    ]);

    expect(discarded).toBe(1);
    expect(objects.has(`content/${pendingId}`)).toBe(false);
    expect(objects.has(`content/${readyId}`)).toBe(true);
    const remaining = await db
      .select({ id: contentVersions.id, state: contentVersions.state })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId));
    expect(remaining).toEqual([{ id: readyId, state: 'ready' }]);
    const readyStream = await store.get(`content/${readyId}`);
    expect(readyStream).not.toBeNull();
    await expect(new Response(readyStream).text()).resolves.toBe('ready text');
  });

  it('keeps rows whose Blob deletion failed abandoned for later cleanup', async () => {
    const { objects, store } = memoryStore({ failDeleteText: 'stuck text' });
    const ownerId = `owner-${randomUUID()}`;
    const stuckId = await stageKFactoryContent(db, store, ownerId, 'stuck text');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const discarded = await discardPendingKFactoryContent(db, store, ownerId, [stuckId]);
      expect(discarded).toBe(0);
      expect(warn).toHaveBeenCalledWith('KFactory staged content cleanup delayed');
      expect(objects.has(`content/${stuckId}`)).toBe(true);
      const rows = await db
        .select({ id: contentVersions.id, state: contentVersions.state })
        .from(contentVersions)
        .where(eq(contentVersions.ownerId, ownerId));
      expect(rows).toEqual([{ id: stuckId, state: 'abandoned' }]);
    } finally {
      warn.mockRestore();
    }
  });

  it('fences abandoned content and orders blob deletion before row removal during partial batch cleanup', async () => {
    const { objects, store: baseStore } = memoryStore();
    const deletedKeys: string[] = [];
    const rowsDuringDelete: Array<{ key: string; state: string | undefined }> = [];
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const goodId = await stageKFactoryContent(db, baseStore, ownerId, 'good text');
    const stuckId = await stageKFactoryContent(db, baseStore, ownerId, 'stuck text');
    const readyId = await stageKFactoryContent(db, baseStore, ownerId, 'ready text');
    const foreignId = await stageKFactoryContent(db, baseStore, otherOwnerId, 'foreign pending');
    await db.transaction(tx => publishKFactoryContent(tx, ownerId, readyId));
    const failKey = `content/${stuckId}`;
    const store: KFactoryBlobStore = {
      put: baseStore.put,
      get: baseStore.get,
      delete: async key => {
        deletedKeys.push(key);
        const id = key.slice('content/'.length);
        const [row] = await db
          .select({ state: contentVersions.state })
          .from(contentVersions)
          .where(eq(contentVersions.id, id));
        rowsDuringDelete.push({ key, state: row?.state });
        if (key === failKey) throw new Error('Blob delete failed');
        await baseStore.delete(key);
      },
    };

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const discarded = await discardPendingKFactoryContent(db, store, ownerId, [
        goodId,
        stuckId,
        readyId,
        foreignId,
      ]);
      expect(discarded).toBe(1);
    } finally {
      warn.mockRestore();
    }

    expect(deletedKeys).toHaveLength(2);
    expect(deletedKeys).toEqual(
      expect.arrayContaining([`content/${goodId}`, `content/${stuckId}`])
    );
    expect(rowsDuringDelete).toHaveLength(2);
    expect(rowsDuringDelete).toEqual(
      expect.arrayContaining([
        { key: `content/${goodId}`, state: 'abandoned' },
        { key: `content/${stuckId}`, state: 'abandoned' },
      ])
    );
    expect(objects.has(`content/${goodId}`)).toBe(false);
    expect(objects.has(`content/${stuckId}`)).toBe(true);
    expect(objects.has(`content/${readyId}`)).toBe(true);
    expect(objects.has(`content/${foreignId}`)).toBe(true);

    const ownedRows = await db
      .select({ id: contentVersions.id, state: contentVersions.state })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId));
    expect(ownedRows).toEqual(
      expect.arrayContaining([
        { id: stuckId, state: 'abandoned' },
        { id: readyId, state: 'ready' },
      ])
    );
    expect(ownedRows).toHaveLength(2);
    const foreignRows = await db
      .select({ id: contentVersions.id, state: contentVersions.state })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, otherOwnerId));
    expect(foreignRows).toEqual([{ id: foreignId, state: 'pending' }]);

    await expect(
      db.transaction(tx => publishKFactoryContent(tx, ownerId, stuckId))
    ).rejects.toBeInstanceOf(KFactoryContentUnavailableError);
    await expect(
      db.transaction(tx => assertKFactoryContentReady(tx, ownerId, stuckId))
    ).rejects.toBeInstanceOf(KFactoryContentUnavailableError);
    expect(await readKFactoryContent(db, store, ownerId, stuckId)).toBeNull();
    expect(await discardPendingKFactoryContent(db, store, ownerId, [stuckId])).toBe(0);
    expect(deletedKeys).toHaveLength(2);
  });

  it('retries aged abandoned content cleanup after blob deletion recovers without touching ready or recent rows', async () => {
    const { objects, store: baseStore } = memoryStore();
    const deletedKeys: string[] = [];
    const rowsDuringDelete: Array<{ key: string; state: string | undefined }> = [];
    let failKey: string | undefined;
    const store: KFactoryBlobStore = {
      put: baseStore.put,
      get: baseStore.get,
      delete: async key => {
        deletedKeys.push(key);
        const id = key.slice('content/'.length);
        const [row] = await db
          .select({ state: contentVersions.state })
          .from(contentVersions)
          .where(eq(contentVersions.id, id));
        rowsDuringDelete.push({ key, state: row?.state });
        if (key === failKey) throw new Error('Blob delete failed');
        await baseStore.delete(key);
      },
    };
    const ownerId = `owner-${randomUUID()}`;
    const abandonedId = await stageKFactoryContent(db, store, ownerId, 'abandoned text');
    const readyId = await stageKFactoryContent(db, store, ownerId, 'ready text');
    const recentId = await stageKFactoryContent(db, store, ownerId, 'recent pending');
    await db.transaction(tx => publishKFactoryContent(tx, ownerId, readyId));
    await db
      .update(contentVersions)
      .set({ createdAt: new Date(0) })
      .where(eq(contentVersions.id, abandonedId));
    failKey = `content/${abandonedId}`;

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(await discardPendingKFactoryContent(db, store, ownerId, [abandonedId])).toBe(0);
    } finally {
      warn.mockRestore();
    }
    expect(objects.has(`content/${abandonedId}`)).toBe(true);
    expect(deletedKeys).toEqual([`content/${abandonedId}`]);

    await expect(cleanAbandonedKFactoryContent(db, store)).rejects.toThrow('Blob delete failed');
    expect(rowsDuringDelete[rowsDuringDelete.length - 1]).toEqual({
      key: `content/${abandonedId}`,
      state: 'abandoned',
    });
    expect(objects.has(`content/${abandonedId}`)).toBe(true);
    const failedRows = await db
      .select({ id: contentVersions.id, state: contentVersions.state })
      .from(contentVersions)
      .where(eq(contentVersions.id, abandonedId));
    expect(failedRows).toEqual([{ id: abandonedId, state: 'abandoned' }]);

    failKey = undefined;
    expect(await cleanAbandonedKFactoryContent(db, store)).toBe(1);
    expect(rowsDuringDelete[rowsDuringDelete.length - 1]).toEqual({
      key: `content/${abandonedId}`,
      state: 'abandoned',
    });
    expect(objects.has(`content/${abandonedId}`)).toBe(false);
    expect(
      await db
        .select({ id: contentVersions.id })
        .from(contentVersions)
        .where(eq(contentVersions.id, abandonedId))
    ).toEqual([]);
    expect(deletedKeys).toEqual([
      `content/${abandonedId}`,
      `content/${abandonedId}`,
      `content/${abandonedId}`,
    ]);
    expect(objects.has(`content/${readyId}`)).toBe(true);
    expect(objects.has(`content/${recentId}`)).toBe(true);
    const remaining = await db
      .select({ id: contentVersions.id, state: contentVersions.state })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId));
    expect(remaining).toEqual(
      expect.arrayContaining([
        { id: readyId, state: 'ready' },
        { id: recentId, state: 'pending' },
      ])
    );
    expect(remaining).toHaveLength(2);
    const readyStream = await readKFactoryContent(db, store, ownerId, readyId);
    if (!readyStream) throw new Error('Expected ready content');
    expect(await new Response(readyStream).text()).toBe('ready text');
  });

  it('lists configuration revision indexes in version order only for the owned configuration', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const created = await appliedCreate(db, store, ownerId);
    const edited = await reviseKFactoryConfiguration(db, store, {
      ownerId,
      configurationId: created.id,
      idempotencyKey: `revise-${randomUUID()}`,
      expectedVersion: 1,
      prompt: 'Updated prompt',
    });
    if (edited.status !== 'applied') throw new Error(`Expected applied edit, got ${edited.status}`);
    const other = await appliedCreate(db, store, ownerId);

    const revisions = await listKFactoryConfigurationRevisions(db, ownerId, created.id);
    expect(revisions).toEqual([
      {
        id: created.currentRevisionId,
        configurationId: created.id,
        version: 1,
        createdAt: expect.any(String),
      },
      {
        id: edited.response.currentRevisionId,
        configurationId: created.id,
        version: 2,
        createdAt: expect.any(String),
      },
    ]);
    expect(revisions?.every(revision => !Number.isNaN(Date.parse(revision.createdAt)))).toBe(true);
    expect(await listKFactoryConfigurationRevisions(db, ownerId, other.id)).toEqual([
      {
        id: other.currentRevisionId,
        configurationId: other.id,
        version: 1,
        createdAt: expect.any(String),
      },
    ]);
    expect(await listKFactoryConfigurationRevisions(db, otherOwnerId, created.id)).toBeNull();
    expect(await listKFactoryConfigurationRevisions(db, ownerId, randomUUID())).toBeNull();
  });

  it('rejects foreign owner reads cross-configuration revisions and cross-owner content references', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const owned = await appliedCreate(db, store, ownerId);
    const ownedSecond = await appliedCreate(db, store, ownerId);
    const foreign = await appliedCreate(db, store, otherOwnerId);

    expect(await listKFactoryConfigurations(db, otherOwnerId)).toEqual([
      expect.objectContaining({ id: foreign.id }),
    ]);
    expect(await getKFactoryConfiguration(db, otherOwnerId, owned.id)).toBeNull();
    expect(
      await readKFactoryConfigurationRevision(
        db,
        store,
        otherOwnerId,
        owned.id,
        owned.currentRevisionId
      )
    ).toBeNull();
    expect(
      await readKFactoryConfigurationRevision(
        db,
        store,
        ownerId,
        ownedSecond.id,
        owned.currentRevisionId
      )
    ).toBeNull();

    const otherPromptId = await stageKFactoryContent(db, store, otherOwnerId, 'Other owner secret');
    await db.transaction(tx => publishKFactoryContent(tx, otherOwnerId, otherPromptId));
    const otherSkillId = await stageKFactoryContent(db, store, otherOwnerId, 'Other skill secret');
    await db.transaction(tx => publishKFactoryContent(tx, otherOwnerId, otherSkillId));

    const crossOwnerConfigurationId = randomUUID();
    const crossOwnerRevisionId = randomUUID();
    await db.transaction(async tx => {
      await tx.insert(configurations).values({
        id: crossOwnerConfigurationId,
        ownerId,
        version: 1,
        currentRevisionId: crossOwnerRevisionId,
      });
      await tx.insert(configurationRevisions).values({
        id: crossOwnerRevisionId,
        configurationId: crossOwnerConfigurationId,
        version: 1,
        promptContentId: otherPromptId,
      });
      await tx.insert(configurationRevisionSkills).values({
        revisionId: crossOwnerRevisionId,
        name: 'foreign-skill',
        contentId: otherSkillId,
      });
    });
    await expect(
      readKFactoryConfigurationRevision(
        db,
        store,
        ownerId,
        crossOwnerConfigurationId,
        crossOwnerRevisionId
      )
    ).rejects.toThrow('KFactory configuration content is unavailable');
    expect(
      await readKFactoryConfigurationRevision(
        db,
        store,
        otherOwnerId,
        crossOwnerConfigurationId,
        crossOwnerRevisionId
      )
    ).toBeNull();
    const updateFailure = await db
      .update(configurations)
      .set({ currentRevisionId: owned.currentRevisionId })
      .where(eq(configurations.id, foreign.id))
      .then(
        () => null,
        (error: unknown) => error
      );
    expect(constraintMessage(updateFailure)).toMatch(/foreign key constraint/i);
    const insertFailure = await db
      .insert(configurations)
      .values({
        id: randomUUID(),
        ownerId,
        version: 1,
        currentRevisionId: randomUUID(),
      })
      .then(
        () => null,
        (error: unknown) => error
      );
    expect(constraintMessage(insertFailure)).toMatch(/foreign key constraint/i);
  });

  it('journals attributable configuration changes and scopes cursor reads by owner and configuration', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const first = await appliedCreate(db, store, ownerId);
    const second = await appliedCreate(db, store, ownerId);
    const firstEdit = await reviseKFactoryConfiguration(db, store, {
      ownerId,
      configurationId: first.id,
      idempotencyKey: `journal-edit-${randomUUID()}`,
      expectedVersion: 1,
      prompt: 'Private journal prompt',
    });
    if (firstEdit.status !== 'applied') throw new Error('Expected applied edit');
    const secondEdit = await reviseKFactoryConfiguration(db, store, {
      ownerId,
      configurationId: first.id,
      idempotencyKey: `journal-edit-${randomUUID()}`,
      expectedVersion: 2,
      skills: [{ name: 'journal-skill', text: 'Private journal skill text' }],
    });
    if (secondEdit.status !== 'applied') throw new Error('Expected applied edit');

    const all = await readKFactoryJournalPage(db, {
      ownerId,
      configurationId: first.id,
      limit: 100,
    });
    expect(all.entries).toHaveLength(3);
    expect(all.entries.map(entry => entry.action).sort()).toEqual([
      'create_configuration',
      'revise_configuration',
      'revise_configuration',
    ]);
    expect(all.entries.map(entry => entry.version).sort()).toEqual([1, 2, 3]);
    expect(all.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          configurationId: first.id,
          revisionId: first.currentRevisionId,
          version: 1,
          target: `configuration:${first.id}`,
          actor: { kind: 'user', userId: ownerId },
          outcome: 'accepted',
        }),
        expect.objectContaining({
          configurationId: first.id,
          revisionId: firstEdit.response.currentRevisionId,
          version: 2,
        }),
        expect.objectContaining({
          configurationId: first.id,
          revisionId: secondEdit.response.currentRevisionId,
          version: 3,
        }),
      ])
    );
    const serialized = JSON.stringify(all.entries);
    expect(serialized).not.toContain('Private journal prompt');
    expect(serialized).not.toContain('Private journal skill text');
    expect(serialized).not.toContain(KFACTORY_STARTER_PROMPT);

    const firstPage = await readKFactoryJournalPage(db, {
      ownerId,
      configurationId: first.id,
      limit: 2,
    });
    expect(firstPage.entries.map(entry => entry.id)).toEqual(
      all.entries.slice(0, 2).map(entry => entry.id)
    );
    expect(firstPage.nextCursor).toBe(all.entries[1]?.id);
    const secondPage = await readKFactoryJournalPage(db, {
      ownerId,
      configurationId: first.id,
      limit: 2,
      cursor: firstPage.nextCursor,
    });
    expect(secondPage.entries.map(entry => entry.id)).toEqual(
      all.entries.slice(2).map(entry => entry.id)
    );
    expect(secondPage.nextCursor).toBeNull();

    const secondJournal = await readKFactoryJournalPage(db, {
      ownerId,
      configurationId: second.id,
      limit: 100,
    });
    expect(secondJournal.entries).toHaveLength(1);
    const secondCursor = secondJournal.entries[0]?.id ?? '';
    await expect(
      readKFactoryJournalPage(db, {
        ownerId,
        configurationId: first.id,
        cursor: secondCursor,
      })
    ).rejects.toBeInstanceOf(KFactoryJournalCursorError);
    await expect(
      readKFactoryJournalPage(db, {
        ownerId,
        configurationId: first.id,
        cursor: all.entries.at(-1)?.id,
      })
    ).resolves.toEqual({ entries: [], nextCursor: null });

    const ownerOnlyEntry = await db.transaction(tx =>
      appendKFactoryJournalEntry(tx, {
        ownerId,
        actor: { kind: 'user', userId: ownerId },
        action: 'task_action',
        target: 'task:one',
        outcome: 'accepted',
      })
    );
    const ownerWide = await readKFactoryJournalPage(db, { ownerId, limit: 100 });
    expect(ownerWide.entries.map(entry => entry.id)).toContain(ownerOnlyEntry.id);
    expect(ownerWide.entries.every(entry => entry.actor.kind === 'user')).toBe(true);
    await expect(
      readKFactoryJournalPage(db, {
        ownerId,
        configurationId: first.id,
        cursor: ownerOnlyEntry.id,
      })
    ).rejects.toBeInstanceOf(KFactoryJournalCursorError);
    expect(
      await readKFactoryJournalPage(db, {
        ownerId: otherOwnerId,
        configurationId: first.id,
        limit: 100,
      })
    ).toEqual({ entries: [], nextCursor: null });
  });

  it('batchKFactory publishes and verifies configuration content in bounded chunks across revisions', async () => {
    const { store, puts } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const created = await appliedCreate(db, store, ownerId);
    const counts = { contentInserts: 0, contentUpdates: 0, transactionSelects: 0 };
    const instrument = <T extends KFactoryDatabase | KFactoryTransaction>(
      database: T,
      countSelects: boolean
    ): T =>
      new Proxy(database, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          if (typeof value !== 'function') return value;
          const fn = value as (...args: unknown[]) => unknown;
          if (property === 'insert') {
            return (...args: unknown[]) => {
              if (args[0] === contentVersions) counts.contentInserts += 1;
              return fn.apply(target, args);
            };
          }
          if (property === 'update') {
            return (...args: unknown[]) => {
              if (args[0] === contentVersions) counts.contentUpdates += 1;
              return fn.apply(target, args);
            };
          }
          if (property === 'select') {
            return (...args: unknown[]) => {
              if (countSelects) counts.transactionSelects += 1;
              return fn.apply(target, args);
            };
          }
          if (property === 'transaction') {
            return (callback: (tx: KFactoryTransaction) => Promise<unknown>) =>
              fn.apply(target, [(tx: KFactoryTransaction) => callback(instrument(tx, true))]);
          }
          return value.bind(target);
        },
      }) as T;
    const countedDb = instrument(db, false);
    const idempotencyKey = `batch-${randomUUID()}`;
    const skills = Array.from({ length: 6 }, (_, index) => ({
      name: `skill-${index}`,
      text: `Skill text ${index}`,
    }));
    const edit = {
      ownerId,
      configurationId: created.id,
      idempotencyKey,
      expectedVersion: 1,
      prompt: 'Batched prompt',
      skills,
    };
    const putsBefore = puts();
    const applied = await reviseKFactoryConfiguration(countedDb, store, edit);
    if (applied.status !== 'applied') throw new Error('Expected applied edit');
    expect(puts()).toBe(putsBefore + 7);
    expect(counts.contentInserts).toBe(1);
    expect(counts.contentUpdates).toBe(1);
    expect(counts.transactionSelects).toBe(0);

    const revision = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      created.id,
      applied.response.currentRevisionId
    );
    expect(revision.prompt).toBe('Batched prompt');
    expect(revision.skills).toEqual(skills);

    counts.contentInserts = 0;
    counts.contentUpdates = 0;
    counts.transactionSelects = 0;
    const putsAfterEdit = puts();
    const replayed = await reviseKFactoryConfiguration(countedDb, store, edit);
    expect(replayed).toEqual({ status: 'replayed', response: applied.response });
    expect(puts()).toBe(putsAfterEdit);
    expect(counts.contentInserts).toBe(0);

    const workflowEdit = await reviseKFactoryConfiguration(countedDb, store, {
      ownerId,
      configurationId: created.id,
      idempotencyKey: `workflow-${randomUUID()}`,
      expectedVersion: 2,
      workflow: quickFixWorkflow,
    });
    if (workflowEdit.status !== 'applied') throw new Error('Expected applied workflow edit');
    expect(counts.contentInserts).toBe(0);
    expect(counts.contentUpdates).toBe(0);
    expect(counts.transactionSelects).toBe(1);
    const workflowRevision = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      created.id,
      workflowEdit.response.currentRevisionId
    );
    expect(workflowRevision.prompt).toBe('Batched prompt');
    expect(workflowRevision.skills).toEqual(revision.skills);

    const stale = await reviseKFactoryConfiguration(countedDb, store, {
      ownerId,
      configurationId: created.id,
      idempotencyKey: `stale-${randomUUID()}`,
      expectedVersion: 1,
      prompt: 'Stale replacement',
    });
    expect(stale).toEqual({ status: 'stale_version' });
    expect(counts.contentInserts).toBe(0);
  });

  it('validates configuration edit payloads and enforces duplicate and size limits', () => {
    expect(updateKFactoryConfigurationInputSchema.safeParse({ expectedVersion: 1 }).success).toBe(
      false
    );
    expect(
      updateKFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        prompt: 'ok',
        extra: true,
      }).success
    ).toBe(false);
    expect(
      updateKFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        skills: [
          { name: 'duplicate', text: 'first' },
          { name: 'duplicate', text: 'second' },
        ],
      }).success
    ).toBe(false);
    expect(
      updateKFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        skills: [{ name: 'Invalid_Name', text: 'text' }],
      }).success
    ).toBe(false);
    expect(
      updateKFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        prompt: 'x'.repeat(MAX_KFACTORY_CONFIGURATION_PROMPT_CHARS + 1),
      }).success
    ).toBe(false);
    expect(
      updateKFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        skills: [{ name: 'ok', text: 'x'.repeat(MAX_KFACTORY_CONFIGURATION_SKILL_TEXT_CHARS + 1) }],
      }).success
    ).toBe(false);
    expect(
      updateKFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        skills: Array.from({ length: MAX_KFACTORY_CONFIGURATION_SKILLS + 1 }, (_, index) => ({
          name: `skill-${index}`,
          text: 'text',
        })),
      }).success
    ).toBe(false);
    expect(
      updateKFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        skills: Array.from({ length: MAX_KFACTORY_CONFIGURATION_SKILLS }, (_, index) => ({
          name: `skill-${index}`,
          text: 'text',
        })),
      }).success
    ).toBe(true);
    expect(
      updateKFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        skills: Array.from({ length: 5 }, (_, index) => ({
          name: `skill-${index}`,
          text: 'x'.repeat(MAX_KFACTORY_CONFIGURATION_SKILL_TEXT_CHARS),
        })),
      }).success
    ).toBe(true);
    expect(
      updateKFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        prompt: 'x',
        skills: Array.from({ length: 5 }, (_, index) => ({
          name: `skill-${index}`,
          text: 'x'.repeat(MAX_KFACTORY_CONFIGURATION_SKILL_TEXT_CHARS),
        })),
      }).success
    ).toBe(false);
    expect(MAX_KFACTORY_CONFIGURATION_REQUEST_TEXT_CHARS).toBe(500_000);
    expect(createKFactoryConfigurationInputSchema.safeParse({}).success).toBe(true);
    expect(
      createKFactoryConfigurationInputSchema.safeParse({ workflow: quickFixWorkflow }).success
    ).toBe(true);
    expect(
      createKFactoryConfigurationInputSchema.safeParse({
        workflow: { ...quickFixWorkflow, permissions: { admin: true } },
      }).success
    ).toBe(false);
    expect(
      updateKFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        workflow: quickFixWorkflow,
      }).success
    ).toBe(true);
    expect(
      updateKFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        workflow: null,
      }).success
    ).toBe(true);
    expect(
      updateKFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        workflow: { ...quickFixWorkflow, schemaVersion: 2 },
      }).success
    ).toBe(false);
    expect(
      updateKFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        workflow: { ...quickFixWorkflow, safetyOverrides: { requireApproval: false } },
      }).success
    ).toBe(false);
  });
});
