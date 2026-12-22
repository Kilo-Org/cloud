import { randomUUID } from 'node:crypto';
import { and, count, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { FactoryBlobStore } from './blob-store';
import {
  FACTORY_STARTER_PROMPT,
  MAX_FACTORY_CONFIGURATION_PROMPT_CHARS,
  MAX_FACTORY_CONFIGURATION_REQUEST_TEXT_CHARS,
  MAX_FACTORY_CONFIGURATION_SKILLS,
  MAX_FACTORY_CONFIGURATION_SKILL_TEXT_CHARS,
  createFactoryConfiguration,
  getFactoryConfiguration,
  listFactoryConfigurations,
  readFactoryConfigurationRevision,
  reviseFactoryConfiguration,
  updateFactoryConfigurationInputSchema,
} from './configurations';
import {
  cleanAbandonedFactoryContent,
  publishFactoryContent,
  stageFactoryContent,
} from './content';
import { factoryPgConfig, type FactoryDatabase } from './database';
import {
  appendFactoryJournalEntry,
  FactoryJournalCursorError,
  readFactoryJournalPage,
} from './journal';
import { applyFactoryMigrations } from './migrate';
import {
  configurationRevisionSkills,
  configurationRevisions,
  configurations,
  contentVersions,
  factoryJournal,
} from './schema';

function memoryStore(options?: {
  failPutText?: string;
  beforePut?: (text: string) => Promise<void>;
}) {
  const objects = new Map<string, string>();
  let puts = 0;
  const store: FactoryBlobStore = {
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
      objects.delete(key);
    },
  };
  return { objects, store, puts: () => puts };
}

async function appliedCreate(
  db: FactoryDatabase,
  store: FactoryBlobStore,
  ownerId: string,
  idempotencyKey = `create-${randomUUID()}`
) {
  const result = await createFactoryConfiguration(db, store, { ownerId, idempotencyKey });
  if (result.status !== 'applied') throw new Error(`Expected applied create, got ${result.status}`);
  return result.response;
}

async function readRevisionOrThrow(
  db: FactoryDatabase,
  store: FactoryBlobStore,
  ownerId: string,
  configurationId: string,
  revisionId: string
) {
  const revision = await readFactoryConfigurationRevision(
    db,
    store,
    ownerId,
    configurationId,
    revisionId
  );
  if (!revision) throw new Error('Expected configuration revision');
  return revision;
}

describe('Factory personal configurations with real PostgreSQL', () => {
  const databaseName = `factory_config_test_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Client | undefined;
  let client: pg.Client | undefined;
  let pool: pg.Pool | undefined;
  let db: FactoryDatabase;
  let created = false;

  beforeAll(async () => {
    const url = new URL(process.env.POSTGRES_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('Factory configuration tests require loopback PostgreSQL');
    }
    url.pathname = '/factory';
    const config = factoryPgConfig(url.toString());
    admin = new pg.Client({ ...config, database: 'postgres' });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    client = new pg.Client({ ...config, database: databaseName });
    await client.connect();
    await applyFactoryMigrations(client);
    await applyFactoryMigrations(client);
    pool = new pg.Pool({ ...config, database: databaseName });
    pool.on('error', () => console.error('Idle Factory test connection failed'));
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
      prompt: FACTORY_STARTER_PROMPT,
      skills: [],
    });
    const secondInitialRevision = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      second.id,
      second.currentRevisionId
    );
    expect(secondInitialRevision.prompt).toBe(FACTORY_STARTER_PROMPT);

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
    const listed = await listFactoryConfigurations(db, ownerId);
    expect(listed.map(configuration => configuration.id)).toEqual([first.id, second.id]);

    const firstEdit = await reviseFactoryConfiguration(db, store, {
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
      prompt: FACTORY_STARTER_PROMPT,
      skills: [],
    });

    const secondEdit = await reviseFactoryConfiguration(db, store, {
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
    expect(await getFactoryConfiguration(db, ownerId, first.id)).toMatchObject({
      id: first.id,
      version: 3,
      currentRevisionId: thirdRevisionId,
    });
    expect(await getFactoryConfiguration(db, ownerId, second.id)).toMatchObject({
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

  it('replays matching idempotent writes and rejects mismatched retries without duplicate effects', async () => {
    const { store, puts } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const createKey = `create-${randomUUID()}`;
    const created = await createFactoryConfiguration(db, store, {
      ownerId,
      idempotencyKey: createKey,
    });
    if (created.status !== 'applied') throw new Error('Expected applied create');
    expect(puts()).toBe(1);

    const replayedCreate = await createFactoryConfiguration(db, store, {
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
    const edited = await reviseFactoryConfiguration(db, store, revisePayload);
    if (edited.status !== 'applied') throw new Error('Expected applied revise');
    expect(puts()).toBe(4);

    const replayedEdit = await reviseFactoryConfiguration(db, store, {
      ...revisePayload,
      skills: [
        { name: 'alpha', text: 'Alpha' },
        { name: 'beta', text: 'Beta' },
      ],
    });
    expect(replayedEdit).toEqual({ status: 'replayed', response: edited.response });
    expect(puts()).toBe(4);

    const mismatched = await reviseFactoryConfiguration(db, store, {
      ...revisePayload,
      prompt: 'Different prompt',
    });
    expect(mismatched).toEqual({ status: 'conflict' });
    const mismatchedVersion = await reviseFactoryConfiguration(db, store, {
      ...revisePayload,
      expectedVersion: 2,
    });
    expect(mismatchedVersion).toEqual({ status: 'conflict' });
    expect(puts()).toBe(4);

    const secondEdit = await reviseFactoryConfiguration(db, store, {
      ownerId,
      configurationId: created.response.id,
      idempotencyKey: `revise-${randomUUID()}`,
      expectedVersion: 2,
      prompt: 'Latest prompt',
    });
    if (secondEdit.status !== 'applied') throw new Error('Expected applied second edit');
    expect(secondEdit.response.version).toBe(3);

    const oldEditReplay = await reviseFactoryConfiguration(db, store, revisePayload);
    expect(oldEditReplay).toEqual({ status: 'replayed', response: edited.response });
    expect(oldEditReplay.status === 'replayed' && oldEditReplay.response.version).toBe(2);
    const oldCreateReplay = await createFactoryConfiguration(db, store, {
      ownerId,
      idempotencyKey: createKey,
    });
    expect(oldCreateReplay).toEqual({ status: 'replayed', response: created.response });

    const otherOwner = await createFactoryConfiguration(db, store, {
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
      .from(factoryJournal)
      .where(
        and(
          eq(factoryJournal.ownerId, ownerId),
          eq(factoryJournal.configurationId, created.response.id)
        )
      );
    expect(journalCount).toEqual([{ value: 3 }]);

    const current = await getFactoryConfiguration(db, ownerId, created.response.id);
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

  it('rejects stale edits and concurrent stale applies while preserving the old revision', async () => {
    const { store, puts } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const created = await appliedCreate(db, store, ownerId);
    const initialPuts = puts();

    const stale = await reviseFactoryConfiguration(db, store, {
      ownerId,
      configurationId: created.id,
      idempotencyKey: `stale-${randomUUID()}`,
      expectedVersion: 99,
      prompt: 'Should not publish',
    });
    expect(stale).toEqual({ status: 'stale_version' });
    expect(puts()).toBe(initialPuts);
    expect(await getFactoryConfiguration(db, ownerId, created.id)).toMatchObject({
      version: 1,
      currentRevisionId: created.currentRevisionId,
    });
    expect(
      (await readRevisionOrThrow(db, store, ownerId, created.id, created.currentRevisionId)).prompt
    ).toBe(FACTORY_STARTER_PROMPT);

    const [left, right] = await Promise.all([
      reviseFactoryConfiguration(db, store, {
        ownerId,
        configurationId: created.id,
        idempotencyKey: `race-left-${randomUUID()}`,
        expectedVersion: 1,
        prompt: 'Race left prompt',
      }),
      reviseFactoryConfiguration(db, store, {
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
    expect(await getFactoryConfiguration(db, ownerId, created.id)).toMatchObject({
      version: 2,
      currentRevisionId: applied.response.currentRevisionId,
    });
    const revisions = await db
      .select({ value: count() })
      .from(configurationRevisions)
      .where(eq(configurationRevisions.configurationId, created.id));
    expect(revisions).toEqual([{ value: 2 }]);
    const journal = await db
      .select({ value: count() })
      .from(factoryJournal)
      .where(eq(factoryJournal.configurationId, created.id));
    expect(journal).toEqual([{ value: 2 }]);

    const oldRevision = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      created.id,
      created.currentRevisionId
    );
    expect(oldRevision.prompt).toBe(FACTORY_STARTER_PROMPT);
    const winnerRevision = await readRevisionOrThrow(
      db,
      store,
      ownerId,
      created.id,
      applied.response.currentRevisionId
    );
    expect(['Race left prompt', 'Race right prompt']).toContain(winnerRevision.prompt);
  });

  it('leaves the old version readable after a failed upload and cleans only unreferenced staged objects', async () => {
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
      reviseFactoryConfiguration(db, store, {
        ownerId,
        configurationId: created.id,
        idempotencyKey: `failed-${randomUUID()}`,
        expectedVersion: 1,
        prompt: 'Staged before the failed skill',
        skills: [{ name: 'broken-skill', text: failedText }],
      })
    ).rejects.toThrow('confirmation failed');

    expect(await getFactoryConfiguration(db, ownerId, created.id)).toMatchObject({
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
    expect(oldRevision.prompt).toBe(FACTORY_STARTER_PROMPT);
    expect(oldRevision.skills).toEqual([]);
    const journalCount = await db
      .select({ value: count() })
      .from(factoryJournal)
      .where(eq(factoryJournal.configurationId, created.id));
    expect(journalCount).toEqual([{ value: 1 }]);

    const pending = await db
      .select({ id: contentVersions.id, objectKey: contentVersions.objectKey })
      .from(contentVersions)
      .where(and(eq(contentVersions.ownerId, ownerId), eq(contentVersions.state, 'pending')));
    expect(pending).toHaveLength(2);
    await db
      .update(contentVersions)
      .set({ createdAt: sql`now() - interval '2 hours'` })
      .where(and(eq(contentVersions.ownerId, ownerId), eq(contentVersions.state, 'pending')));
    const cleaned = await cleanAbandonedFactoryContent(db, store);
    expect(cleaned).toBe(2);
    for (const row of pending) {
      expect(objects.has(row.objectKey)).toBe(false);
    }
    expect(objects.has(originalKey)).toBe(true);
    expect(
      (await readRevisionOrThrow(db, store, ownerId, created.id, created.currentRevisionId)).prompt
    ).toBe(FACTORY_STARTER_PROMPT);
    const remainingContent = await db
      .select({ id: contentVersions.id })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId));
    expect(remainingContent.map(row => row.id)).toContain(originalRevision.promptContentId);
  });

  it('rejects foreign owner reads cross-configuration revisions and cross-owner content references', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const owned = await appliedCreate(db, store, ownerId);
    const ownedSecond = await appliedCreate(db, store, ownerId);
    const foreign = await appliedCreate(db, store, otherOwnerId);

    expect(await listFactoryConfigurations(db, otherOwnerId)).toEqual([
      expect.objectContaining({ id: foreign.id }),
    ]);
    expect(await getFactoryConfiguration(db, otherOwnerId, owned.id)).toBeNull();
    expect(
      await readFactoryConfigurationRevision(
        db,
        store,
        otherOwnerId,
        owned.id,
        owned.currentRevisionId
      )
    ).toBeNull();
    expect(
      await readFactoryConfigurationRevision(
        db,
        store,
        ownerId,
        ownedSecond.id,
        owned.currentRevisionId
      )
    ).toBeNull();

    const otherPromptId = await stageFactoryContent(db, store, otherOwnerId, 'Other owner secret');
    await db.transaction(tx => publishFactoryContent(tx, otherOwnerId, otherPromptId));
    const otherSkillId = await stageFactoryContent(db, store, otherOwnerId, 'Other skill secret');
    await db.transaction(tx => publishFactoryContent(tx, otherOwnerId, otherSkillId));

    const crossOwnerConfigurationId = randomUUID();
    const crossOwnerRevisionId = randomUUID();
    await db.insert(configurations).values({
      id: crossOwnerConfigurationId,
      ownerId,
      version: 1,
      currentRevisionId: crossOwnerRevisionId,
    });
    await db.insert(configurationRevisions).values({
      id: crossOwnerRevisionId,
      configurationId: crossOwnerConfigurationId,
      version: 1,
      promptContentId: otherPromptId,
    });
    await db.insert(configurationRevisionSkills).values({
      revisionId: crossOwnerRevisionId,
      name: 'foreign-skill',
      contentId: otherSkillId,
    });
    await expect(
      readFactoryConfigurationRevision(
        db,
        store,
        ownerId,
        crossOwnerConfigurationId,
        crossOwnerRevisionId
      )
    ).rejects.toThrow('Factory configuration content is unavailable');
    expect(
      await readFactoryConfigurationRevision(
        db,
        store,
        otherOwnerId,
        crossOwnerConfigurationId,
        crossOwnerRevisionId
      )
    ).toBeNull();
  });

  it('journals attributable configuration changes and scopes cursor reads by owner and configuration', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const first = await appliedCreate(db, store, ownerId);
    const second = await appliedCreate(db, store, ownerId);
    const firstEdit = await reviseFactoryConfiguration(db, store, {
      ownerId,
      configurationId: first.id,
      idempotencyKey: `journal-edit-${randomUUID()}`,
      expectedVersion: 1,
      prompt: 'Private journal prompt',
    });
    if (firstEdit.status !== 'applied') throw new Error('Expected applied edit');
    const secondEdit = await reviseFactoryConfiguration(db, store, {
      ownerId,
      configurationId: first.id,
      idempotencyKey: `journal-edit-${randomUUID()}`,
      expectedVersion: 2,
      skills: [{ name: 'journal-skill', text: 'Private journal skill text' }],
    });
    if (secondEdit.status !== 'applied') throw new Error('Expected applied edit');

    const all = await readFactoryJournalPage(db, {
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
    expect(serialized).not.toContain(FACTORY_STARTER_PROMPT);

    const firstPage = await readFactoryJournalPage(db, {
      ownerId,
      configurationId: first.id,
      limit: 2,
    });
    expect(firstPage.entries.map(entry => entry.id)).toEqual(
      all.entries.slice(0, 2).map(entry => entry.id)
    );
    expect(firstPage.nextCursor).toBe(all.entries[1]?.id);
    const secondPage = await readFactoryJournalPage(db, {
      ownerId,
      configurationId: first.id,
      limit: 2,
      cursor: firstPage.nextCursor,
    });
    expect(secondPage.entries.map(entry => entry.id)).toEqual(
      all.entries.slice(2).map(entry => entry.id)
    );
    expect(secondPage.nextCursor).toBeNull();

    const secondJournal = await readFactoryJournalPage(db, {
      ownerId,
      configurationId: second.id,
      limit: 100,
    });
    expect(secondJournal.entries).toHaveLength(1);
    const secondCursor = secondJournal.entries[0]?.id ?? '';
    await expect(
      readFactoryJournalPage(db, {
        ownerId,
        configurationId: first.id,
        cursor: secondCursor,
      })
    ).rejects.toBeInstanceOf(FactoryJournalCursorError);
    await expect(
      readFactoryJournalPage(db, {
        ownerId,
        configurationId: first.id,
        cursor: all.entries.at(-1)?.id,
      })
    ).resolves.toEqual({ entries: [], nextCursor: null });

    const ownerOnlyEntry = await db.transaction(tx =>
      appendFactoryJournalEntry(tx, {
        ownerId,
        actor: { kind: 'user', userId: ownerId },
        action: 'task_action',
        target: 'task:one',
        outcome: 'accepted',
      })
    );
    const ownerWide = await readFactoryJournalPage(db, { ownerId, limit: 100 });
    expect(ownerWide.entries.map(entry => entry.id)).toContain(ownerOnlyEntry.id);
    expect(ownerWide.entries.every(entry => entry.actor.kind === 'user')).toBe(true);
    await expect(
      readFactoryJournalPage(db, {
        ownerId,
        configurationId: first.id,
        cursor: ownerOnlyEntry.id,
      })
    ).rejects.toBeInstanceOf(FactoryJournalCursorError);
    expect(
      await readFactoryJournalPage(db, {
        ownerId: otherOwnerId,
        configurationId: first.id,
        limit: 100,
      })
    ).toEqual({ entries: [], nextCursor: null });
  });

  it('validates configuration edit payloads and enforces duplicate and size limits', () => {
    expect(updateFactoryConfigurationInputSchema.safeParse({ expectedVersion: 1 }).success).toBe(
      false
    );
    expect(
      updateFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        prompt: 'ok',
        extra: true,
      }).success
    ).toBe(false);
    expect(
      updateFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        skills: [
          { name: 'duplicate', text: 'first' },
          { name: 'duplicate', text: 'second' },
        ],
      }).success
    ).toBe(false);
    expect(
      updateFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        skills: [{ name: 'Invalid_Name', text: 'text' }],
      }).success
    ).toBe(false);
    expect(
      updateFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        prompt: 'x'.repeat(MAX_FACTORY_CONFIGURATION_PROMPT_CHARS + 1),
      }).success
    ).toBe(false);
    expect(
      updateFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        skills: [{ name: 'ok', text: 'x'.repeat(MAX_FACTORY_CONFIGURATION_SKILL_TEXT_CHARS + 1) }],
      }).success
    ).toBe(false);
    expect(
      updateFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        skills: Array.from({ length: MAX_FACTORY_CONFIGURATION_SKILLS + 1 }, (_, index) => ({
          name: `skill-${index}`,
          text: 'text',
        })),
      }).success
    ).toBe(false);
    expect(
      updateFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        skills: Array.from({ length: MAX_FACTORY_CONFIGURATION_SKILLS }, (_, index) => ({
          name: `skill-${index}`,
          text: 'text',
        })),
      }).success
    ).toBe(true);
    expect(
      updateFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        skills: Array.from({ length: 5 }, (_, index) => ({
          name: `skill-${index}`,
          text: 'x'.repeat(MAX_FACTORY_CONFIGURATION_SKILL_TEXT_CHARS),
        })),
      }).success
    ).toBe(true);
    expect(
      updateFactoryConfigurationInputSchema.safeParse({
        expectedVersion: 1,
        prompt: 'x',
        skills: Array.from({ length: 5 }, (_, index) => ({
          name: `skill-${index}`,
          text: 'x'.repeat(MAX_FACTORY_CONFIGURATION_SKILL_TEXT_CHARS),
        })),
      }).success
    ).toBe(false);
    expect(MAX_FACTORY_CONFIGURATION_REQUEST_TEXT_CHARS).toBe(500_000);
  });
});
