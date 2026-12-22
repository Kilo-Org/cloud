import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { and, asc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { z } from 'zod';
import {
  agent_environment_profile_instructions,
  agent_environment_profile_skills,
  agent_environment_profiles,
  device_sessions,
  kilocode_users,
} from '@kilocode/db/schema';
import { db as cloudDb } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { generateApiToken } from '../auth/kilo-token-signing';
import { factoryRouter } from '@/routers/factory-router';
import { admitFactoryApiRequest } from './api-access';
import { factoryBlobStore } from './blob';
import type { FactoryBlobStore } from './blob-store';
import { getFactoryBrowserAccess } from './browser-access';
import { FACTORY_STARTER_PROMPT } from './configurations';
import {
  assertFactoryContentReady,
  cleanAbandonedFactoryContent,
  FactoryContentUnavailableError,
  publishFactoryContent,
  readFactoryContent,
  stageFactoryContent,
} from './content';
import { factoryPgConfig, openFactoryDatabase, type FactoryTransaction } from './database';
import {
  factoryIdempotencyKeySchema,
  hashFactoryRequest,
  runFactoryIdempotentWrite,
} from './idempotency';
import {
  cleanAbandonedFactoryInstructions,
  pinFactoryInstructions,
  readFactoryInstructions,
  storeFactoryInstructions,
} from './instructions';
import {
  appendFactoryJournalEntry,
  FactoryJournalCursorError,
  readFactoryJournalPage,
} from './journal';
import { applyFactoryMigrations, migrateFactoryDatabase } from './migrate';
import {
  attemptInstructions,
  contentVersions,
  factoryAccessGrants,
  factoryJournal,
  idempotencyRecords,
  instructionVersions,
} from './schema';
import { DEFAULT_FACTORY_WORKFLOW_DEFINITION, type FactoryWorkflowDefinition } from './workflows';
import {
  maximumSafeParallelWorkflow,
  prdDrivenWorkflow,
  quickFixWorkflow,
} from './workflows.fixture';

jest.mock('./blob', () => ({ factoryBlobStore: jest.fn() }));
jest.mock('./database', () => ({
  ...jest.requireActual('./database'),
  openFactoryDatabase: jest.fn(),
}));

function memoryStore(overrides: Partial<FactoryBlobStore> = {}) {
  const objects = new Map<string, string>();
  const store: FactoryBlobStore = {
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
    ...overrides,
  };
  return { objects, store };
}

async function responseText(stream: ReadableStream<Uint8Array> | null) {
  if (!stream) throw new Error('Expected a content stream');
  return new Response(stream).text();
}

async function createDeviceToken(user: Parameters<typeof generateApiToken>[0]) {
  const [session] = await cloudDb
    .insert(device_sessions)
    .values({ kilo_user_id: user.id })
    .returning({ id: device_sessions.id });
  if (!session) throw new Error('Expected a device session');
  return generateApiToken(user, { deviceSessionId: session.id }, { expiresIn: 3600 });
}

describe('Factory storage with real PostgreSQL', () => {
  const databaseName = `factory_test_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Client | undefined;
  let client: pg.Client | undefined;
  let db: ReturnType<typeof openFactoryDatabase>['db'];
  let created = false;

  beforeAll(async () => {
    const url = new URL(process.env.POSTGRES_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('Factory storage tests require loopback PostgreSQL');
    }
    url.pathname = '/factory';
    const config = factoryPgConfig(url.toString());
    admin = new pg.Client({ ...config, database: 'postgres', query_timeout: 0 });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    client = new pg.Client({ ...config, database: databaseName });
    await client.connect();
    await applyFactoryMigrations(client);
    await applyFactoryMigrations(client);
    const pool = new pg.Pool({ ...config, database: databaseName });
    pool.on('error', () => console.error('Idle Factory test connection failed'));
    db = drizzle(pool);
  });

  afterAll(async () => {
    await db?.$client.end();
    await client?.end();
    try {
      if (created) await admin?.query(`DROP DATABASE "${databaseName}"`);
    } finally {
      await admin?.end();
    }
  });

  it('bootstraps its own schema and applies migrations only once', async () => {
    const result = await db.execute(
      'select count(*)::int as count from factory_migrations.__drizzle_migrations'
    );
    expect(result.rows).toEqual([{ count: 5 }]);
    const columns = await client!.query<{ table_name: string; column_name: string }>(
      "select table_name, column_name from information_schema.columns where table_schema = 'factory' and column_name in ('owner_id', 'actor_kind') order by table_name, column_name"
    );
    expect(columns.rows).toEqual([
      { table_name: 'configurations', column_name: 'owner_id' },
      { table_name: 'content_versions', column_name: 'owner_id' },
      { table_name: 'idempotency_records', column_name: 'owner_id' },
      { table_name: 'instruction_versions', column_name: 'owner_id' },
      { table_name: 'journal', column_name: 'actor_kind' },
      { table_name: 'journal', column_name: 'owner_id' },
    ]);
    const tables = await client!.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'factory' and table_name in ('configuration_revision_skills', 'configuration_revisions', 'configurations', 'content_versions', 'idempotency_records') order by table_name"
    );
    expect(tables.rows).toEqual([
      { table_name: 'configuration_revision_skills' },
      { table_name: 'configuration_revisions' },
      { table_name: 'configurations' },
      { table_name: 'content_versions' },
      { table_name: 'idempotency_records' },
    ]);
    const journalColumns = await client!.query<{ column_name: string }>(
      "select column_name from information_schema.columns where table_schema = 'factory' and table_name = 'journal' and column_name in ('configuration_id', 'revision_id', 'version') order by column_name"
    );
    expect(journalColumns.rows).toEqual([
      { column_name: 'configuration_id' },
      { column_name: 'revision_id' },
      { column_name: 'version' },
    ]);
    const indexes = await client!.query<{ indexname: string; indexdef: string }>(
      "select indexname, indexdef from pg_indexes where schemaname = 'factory' and indexname in ('factory_configuration_revisions_prompt_content_idx', 'factory_configuration_skills_content_idx', 'factory_journal_configuration_cursor_idx') order by indexname"
    );
    expect(indexes.rows.map(row => row.indexname)).toEqual([
      'factory_configuration_revisions_prompt_content_idx',
      'factory_configuration_skills_content_idx',
      'factory_journal_configuration_cursor_idx',
    ]);
    const journalIndex = indexes.rows.find(
      row => row.indexname === 'factory_journal_configuration_cursor_idx'
    );
    expect(journalIndex?.indexdef).toMatch(/where .*configuration_id is not null/i);
    const currentRevisionConstraint = await client!.query<{
      condeferrable: boolean;
      condeferred: boolean;
      definition: string;
    }>(
      "select condeferrable, condeferred, pg_get_constraintdef(oid) as definition from pg_constraint where conname = 'factory_configurations_current_revision_fk'"
    );
    expect(currentRevisionConstraint.rows).toHaveLength(1);
    expect(currentRevisionConstraint.rows[0]).toMatchObject({
      condeferrable: true,
      condeferred: true,
    });
    expect(currentRevisionConstraint.rows[0]?.definition).toMatch(
      /foreign key \(id, current_revision_id\) references factory\.configuration_revisions\(configuration_id, id\) deferrable initially deferred/i
    );
    const workflowColumn = await client!.query<{
      data_type: string;
      is_nullable: string;
    }>(
      "select data_type, is_nullable from information_schema.columns where table_schema = 'factory' and table_name = 'configuration_revisions' and column_name = 'workflow'"
    );
    expect(workflowColumn.rows).toEqual([{ data_type: 'jsonb', is_nullable: 'YES' }]);
    const workflowConstraint = await client!.query<{ definition: string }>(
      "select pg_get_constraintdef(oid) as definition from pg_constraint where conname = 'factory_configuration_revision_workflow'"
    );
    expect(workflowConstraint.rows).toHaveLength(1);
    expect(workflowConstraint.rows[0]?.definition).toMatch(
      /jsonb_typeof\(.*workflow.*\) = 'object'/i
    );
    await expect(
      migrateFactoryDatabase('postgres://user:secret@127.0.0.1/postgres')
    ).rejects.toThrow('dedicated factory database');
  });

  it('checks the Cloud primary on each browser request, never historical grants or session flags', async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_ENABLED: 'true',
      FACTORY_DATABASE_URL: databaseName,
    });
    jest.mocked(openFactoryDatabase).mockReturnValue({ db, pool: db.$client });
    try {
      const legacy = await insertTestUser({ is_admin: true });
      await db.insert(factoryAccessGrants).values({ userId: legacy.id });
      const ordinary = await insertTestUser();
      const elevated = await insertTestUser({ is_admin: true, is_super_admin: true });
      const blocked = await insertTestUser({
        is_admin: true,
        can_access_factory: true,
        blocked_reason: 'blocked',
      });
      const suspended = await insertTestUser({
        is_admin: true,
        can_access_factory: true,
        blocked_at: '2026-01-01T00:00:00Z',
      });
      for (const id of [legacy.id, ordinary.id, elevated.id, blocked.id, suspended.id, 'missing']) {
        await expect(getFactoryBrowserAccess(id, 'session')).resolves.toBe('denied');
      }
      expect(openFactoryDatabase).not.toHaveBeenCalled();
      expect(factoryBlobStore).not.toHaveBeenCalled();

      const user = await insertTestUser({ is_admin: true, can_access_factory: true });
      const session = createCallerFactory(factoryRouter)({ user, credential: 'uts_session' });
      await expect(session.uiAccess()).resolves.toEqual({
        enabled: true,
        email: user.google_user_email,
      });
      await cloudDb
        .update(kilocode_users)
        .set({ can_access_factory: false })
        .where(eq(kilocode_users.id, user.id));
      await expect(session.uiAccess()).resolves.toEqual({ enabled: false });
      expect(factoryBlobStore).toHaveBeenCalledTimes(1);
    } finally {
      env.restore();
    }
  });

  it('admits only current permitted device-session bearer tokens and revokes immediately', async () => {
    const { store } = memoryStore();
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_ENABLED: 'true',
      FACTORY_DATABASE_URL: databaseName,
    });
    jest.mocked(openFactoryDatabase).mockReturnValue({ db, pool: db.$client });
    jest.mocked(factoryBlobStore).mockResolvedValue(store);
    try {
      const owner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const otherAdmin = await insertTestUser({ is_admin: true, can_access_factory: true });
      const legacy = await insertTestUser({ is_admin: true });
      await db.insert(factoryAccessGrants).values({ userId: legacy.id });
      const ownerToken = await createDeviceToken(owner);
      const otherToken = await createDeviceToken(otherAdmin);
      const unmarkedOwnerToken = await generateApiToken(owner, undefined, { expiresIn: 3600 });
      const legacyToken = await generateApiToken(legacy, undefined, { expiresIn: 3600 });
      const delegatedToken = await generateApiToken(
        owner,
        { tokenSource: 'cloud-agent' },
        { expiresIn: 3600 }
      );
      const apiRequest = (bearer: string, id = '3fc551e5-4674-4258-abc8-3a21a75807ef') =>
        new Request(`https://app.kilo.ai/api/factory/content/${id}`, {
          headers: { authorization: `Bearer ${bearer}` },
        });

      await expect(admitFactoryApiRequest(apiRequest(ownerToken))).resolves.toEqual({
        allowed: true,
        ownerId: owner.id,
        credential: 'bearer',
      });
      await expect(admitFactoryApiRequest(apiRequest(otherToken))).resolves.toEqual({
        allowed: true,
        ownerId: otherAdmin.id,
        credential: 'bearer',
      });

      for (const denied of [legacyToken, unmarkedOwnerToken, delegatedToken]) {
        const admission = await admitFactoryApiRequest(apiRequest(denied));
        expect(admission.allowed).toBe(false);
        if (!admission.allowed) {
          expect(admission.response.status).toBe(404);
          expect(admission.response.headers.get('cache-control')).toBe('private, no-store');
          expect(await admission.response.text()).toBe('');
        }
      }

      await cloudDb
        .update(kilocode_users)
        .set({ can_access_factory: false })
        .where(eq(kilocode_users.id, owner.id));
      const revoked = await admitFactoryApiRequest(apiRequest(ownerToken));
      expect(revoked.allowed).toBe(false);
      if (!revoked.allowed) expect(revoked.response.status).toBe(404);

      await cloudDb
        .update(kilocode_users)
        .set({ is_admin: false, can_access_factory: false })
        .where(eq(kilocode_users.id, otherAdmin.id));
      const demoted = await admitFactoryApiRequest(apiRequest(otherToken));
      expect(demoted.allowed).toBe(false);
      if (!demoted.allowed) expect(demoted.response.status).toBe(404);
    } finally {
      env.restore();
    }
  });

  it('serves owned content through the authenticated API route and denies another permitted owner by ID', async () => {
    const { store } = memoryStore();
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_ENABLED: 'true',
      FACTORY_DATABASE_URL: databaseName,
    });
    jest.mocked(openFactoryDatabase).mockReturnValue({ db, pool: db.$client });
    jest.mocked(factoryBlobStore).mockResolvedValue(store);
    try {
      const owner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const otherOwner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const ownerToken = await createDeviceToken(owner);
      const otherToken = await createDeviceToken(otherOwner);
      const unmarkedToken = await generateApiToken(owner, undefined, { expiresIn: 3600 });
      const versionId = await stageFactoryContent(db, store, owner.id, 'owned private text');
      await db.transaction(tx => publishFactoryContent(tx, owner.id, versionId));
      const { GET } = await import('@/app/api/factory/content/[versionId]/route');
      const download = (
        bearer: string,
        url = `https://app.kilo.ai/api/factory/content/${versionId}`
      ) =>
        GET(new Request(url, { headers: { authorization: `Bearer ${bearer}` } }), {
          params: Promise.resolve({ versionId }),
        });

      const owned = await download(ownerToken);
      expect(owned.status).toBe(200);
      expect(owned.headers.get('cache-control')).toBe('private, no-store');
      expect(owned.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(owned.headers.get('content-disposition')).toBe(
        'attachment; filename="factory-content.txt"'
      );
      expect(owned.headers.has('location')).toBe(false);
      expect(await owned.text()).toBe('owned private text');

      const unmarked = await download(unmarkedToken);
      expect(unmarked.status).toBe(404);
      expect(await unmarked.text()).toBe('');

      const foreign = await download(
        otherToken,
        `https://app.kilo.ai/api/factory/content/${versionId}?ownerId=${encodeURIComponent(owner.id)}`
      );
      expect(foreign.status).toBe(404);
      expect(foreign.headers.get('cache-control')).toBe('private, no-store');
      expect(await foreign.text()).toBe('');

      await cloudDb
        .update(kilocode_users)
        .set({ can_access_factory: false })
        .where(eq(kilocode_users.id, owner.id));
      const revoked = await download(ownerToken);
      expect(revoked.status).toBe(404);

      process.env.FACTORY_ENABLED = 'false';
      const disabled = await download(ownerToken);
      expect(disabled.status).toBe(404);
      process.env.FACTORY_ENABLED = 'true';

      jest.mocked(factoryBlobStore).mockRejectedValueOnce(new Error('missing OIDC'));
      const unavailable = await download(otherToken);
      expect(unavailable.status).toBe(503);
    } finally {
      env.restore();
    }
  });

  it('never publishes failed instruction writes and cleans their object without deleting a pinned version', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const { objects, store } = memoryStore({
      put: async (key, text) => {
        objects.set(key, text);
        if (text === 'failed') throw new Error('Blob write confirmation failed');
      },
    });

    await expect(storeFactoryInstructions(db, store, ownerId, 'failed')).rejects.toThrow(
      'confirmation failed'
    );
    const [pending] = await db
      .select()
      .from(instructionVersions)
      .where(
        and(eq(instructionVersions.state, 'pending'), eq(instructionVersions.ownerId, ownerId))
      );
    expect(pending).toBeDefined();
    if (!pending) throw new Error('Expected an unpublished upload record');
    expect(pending.ownerId).toBe(ownerId);
    expect(await readFactoryInstructions(db, store, ownerId, pending.id)).toBeNull();
    expect(await readFactoryInstructions(db, store, otherOwnerId, pending.id)).toBeNull();
    await expect(
      db.transaction(tx => pinFactoryInstructions(tx, ownerId, 'attempt', pending.id))
    ).rejects.toThrow('not ready');

    const first = await storeFactoryInstructions(db, store, ownerId, 'original');
    await db.transaction(tx => pinFactoryInstructions(tx, ownerId, 'attempt', first));
    const second = await storeFactoryInstructions(db, store, ownerId, 'revised');
    await expect(
      db.transaction(tx => pinFactoryInstructions(tx, ownerId, 'attempt', second))
    ).rejects.toThrow('another version');
    await expect(
      db.transaction(tx => pinFactoryInstructions(tx, otherOwnerId, 'attempt-other', first))
    ).rejects.toThrow('not ready');
    expect(await readFactoryInstructions(db, store, otherOwnerId, first)).toBeNull();

    await db
      .update(instructionVersions)
      .set({ createdAt: new Date(0) })
      .where(eq(instructionVersions.id, pending.id));
    await db
      .update(instructionVersions)
      .set({ createdAt: new Date(0) })
      .where(eq(instructionVersions.id, first));
    expect(await cleanAbandonedFactoryInstructions(db, store)).toBe(1);
    expect(objects.has(pending.objectKey)).toBe(false);
    expect(await db.select().from(attemptInstructions)).toContainEqual({
      attemptId: 'attempt',
      versionId: first,
    });
    expect(await responseText(await readFactoryInstructions(db, store, ownerId, first))).toBe(
      'original'
    );
    expect(await responseText(await readFactoryInstructions(db, store, ownerId, second))).toBe(
      'revised'
    );
  });

  it('denies legacy unowned instructions and preserves pinned legacy history during cleanup', async () => {
    const { objects, store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const legacyId = randomUUID();
    const legacyKey = `instructions/${legacyId}`;
    objects.set(legacyKey, 'legacy text');
    await db
      .insert(instructionVersions)
      .values({ id: legacyId, objectKey: legacyKey, state: 'ready' });
    await expect(readFactoryInstructions(db, store, ownerId, legacyId)).resolves.toBeNull();
    await expect(
      db.transaction(tx =>
        pinFactoryInstructions(tx, ownerId, `attempt-legacy-${legacyId}`, legacyId)
      )
    ).rejects.toThrow('not ready');

    const pinnedLegacyId = randomUUID();
    const pinnedLegacyKey = `instructions/${pinnedLegacyId}`;
    const attemptId = `legacy-${pinnedLegacyId}`;
    objects.set(pinnedLegacyKey, 'pinned legacy');
    await db.insert(instructionVersions).values({
      id: pinnedLegacyId,
      objectKey: pinnedLegacyKey,
      state: 'pending',
      createdAt: new Date(0),
    });
    await db.insert(attemptInstructions).values({ attemptId, versionId: pinnedLegacyId });

    const abandonedLegacyId = randomUUID();
    const abandonedLegacyKey = `instructions/${abandonedLegacyId}`;
    objects.set(abandonedLegacyKey, 'abandoned legacy');
    await db.insert(instructionVersions).values({
      id: abandonedLegacyId,
      objectKey: abandonedLegacyKey,
      state: 'pending',
      createdAt: new Date(0),
    });

    await cleanAbandonedFactoryInstructions(db, store);

    const remaining = await db
      .select()
      .from(instructionVersions)
      .where(eq(instructionVersions.id, pinnedLegacyId));
    expect(remaining).toHaveLength(1);
    expect(objects.get(pinnedLegacyKey)).toBe('pinned legacy');
    const pins = await db
      .select()
      .from(attemptInstructions)
      .where(eq(attemptInstructions.attemptId, attemptId));
    expect(pins).toEqual([{ attemptId, versionId: pinnedLegacyId }]);
    expect(
      await db
        .select()
        .from(instructionVersions)
        .where(eq(instructionVersions.id, abandonedLegacyId))
    ).toEqual([]);
    expect(objects.has(abandonedLegacyKey)).toBe(false);
    expect(
      await db.select().from(instructionVersions).where(eq(instructionVersions.id, legacyId))
    ).toHaveLength(1);
  });

  it('pins an attempt idempotently and rejects a conflicting version without overwriting', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const first = await storeFactoryInstructions(db, store, ownerId, 'first');
    const second = await storeFactoryInstructions(db, store, ownerId, 'second');
    const attemptId = `attempt-${randomUUID()}`;
    const statements: string[] = [];
    const loggedDb = drizzle(db.$client, {
      logger: { logQuery: query => statements.push(query) },
    });
    const pinStatements = () =>
      statements.filter(statement => statement.includes('attempt_instructions'));

    await loggedDb.transaction(tx => pinFactoryInstructions(tx, ownerId, attemptId, first));
    expect(pinStatements()).toHaveLength(1);
    await expect(
      loggedDb.transaction(tx => pinFactoryInstructions(tx, ownerId, attemptId, first))
    ).resolves.toBeUndefined();
    expect(pinStatements()).toHaveLength(2);
    await expect(
      loggedDb.transaction(tx => pinFactoryInstructions(tx, ownerId, attemptId, second))
    ).rejects.toThrow('another version');
    expect(pinStatements()).toHaveLength(3);
    expect(
      await db
        .select()
        .from(attemptInstructions)
        .where(eq(attemptInstructions.attemptId, attemptId))
    ).toEqual([{ attemptId, versionId: first }]);
  });

  it('stages owner-scoped content and publishes references atomically with accepted domain writes', async () => {
    const { objects, store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const versionId = await stageFactoryContent(db, store, ownerId, 'draft one');

    expect(versionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(objects.get(`content/${versionId}`)).toBe('draft one');
    const [staged] = await db
      .select()
      .from(contentVersions)
      .where(eq(contentVersions.id, versionId));
    expect(staged).toMatchObject({
      ownerId,
      objectKey: `content/${versionId}`,
      state: 'pending',
    });
    expect(await readFactoryContent(db, store, ownerId, versionId)).toBeNull();
    expect(await readFactoryContent(db, store, otherOwnerId, versionId)).toBeNull();

    await expect(
      db.transaction(tx => publishFactoryContent(tx, otherOwnerId, versionId))
    ).rejects.toBeInstanceOf(FactoryContentUnavailableError);
    expect(await readFactoryContent(db, store, ownerId, versionId)).toBeNull();

    const journalTarget = `content:${versionId}`;
    await expect(
      db.transaction(async tx => {
        await publishFactoryContent(tx, ownerId, versionId);
        await appendFactoryJournalEntry(tx, {
          ownerId,
          actor: { kind: 'user', userId: ownerId },
          action: 'publish',
          target: journalTarget,
          outcome: 'accepted',
        });
        throw new Error('stale domain write');
      })
    ).rejects.toThrow('stale domain write');
    expect(await readFactoryContent(db, store, ownerId, versionId)).toBeNull();
    expect(
      await db.select().from(factoryJournal).where(eq(factoryJournal.target, journalTarget))
    ).toEqual([]);

    const entry = await db.transaction(async tx => {
      await publishFactoryContent(tx, ownerId, versionId);
      await assertFactoryContentReady(tx, ownerId, versionId);
      return appendFactoryJournalEntry(tx, {
        ownerId,
        actor: { kind: 'user', userId: ownerId },
        action: 'publish',
        target: journalTarget,
        outcome: 'accepted',
      });
    });
    expect(entry.actor).toEqual({ kind: 'user', userId: ownerId });
    expect(entry.action).toBe('publish');
    expect(await responseText(await readFactoryContent(db, store, ownerId, versionId))).toBe(
      'draft one'
    );
    expect(await readFactoryContent(db, store, otherOwnerId, versionId)).toBeNull();
  });

  it('rejects stale, pending, abandoned, foreign and missing content references', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const pendingId = await stageFactoryContent(db, store, ownerId, 'pending');
    const foreignId = await stageFactoryContent(db, store, otherOwnerId, 'foreign');
    await db.transaction(tx => publishFactoryContent(tx, otherOwnerId, foreignId));

    await expect(
      db.transaction(tx => assertFactoryContentReady(tx, ownerId, pendingId))
    ).rejects.toBeInstanceOf(FactoryContentUnavailableError);
    await expect(
      db.transaction(tx => assertFactoryContentReady(tx, ownerId, foreignId))
    ).rejects.toBeInstanceOf(FactoryContentUnavailableError);
    await expect(
      db.transaction(tx => assertFactoryContentReady(tx, ownerId, randomUUID()))
    ).rejects.toBeInstanceOf(FactoryContentUnavailableError);
    await expect(
      db.transaction(tx => publishFactoryContent(tx, ownerId, foreignId))
    ).rejects.toBeInstanceOf(FactoryContentUnavailableError);
    await db.transaction(tx => publishFactoryContent(tx, ownerId, pendingId));
    await expect(
      db.transaction(tx => publishFactoryContent(tx, ownerId, pendingId))
    ).rejects.toBeInstanceOf(FactoryContentUnavailableError);

    const abandonedId = await stageFactoryContent(db, store, ownerId, 'abandoned');
    await db
      .update(contentVersions)
      .set({ createdAt: new Date(0) })
      .where(eq(contentVersions.id, abandonedId));
    expect(await cleanAbandonedFactoryContent(db, store)).toBe(1);
    await expect(
      db.transaction(tx => assertFactoryContentReady(tx, ownerId, abandonedId))
    ).rejects.toBeInstanceOf(FactoryContentUnavailableError);
    await expect(
      db.transaction(tx => publishFactoryContent(tx, ownerId, abandonedId))
    ).rejects.toBeInstanceOf(FactoryContentUnavailableError);
  });

  it('reclaims failed uploads and old pending content in bounded batches without touching ready content', async () => {
    const { objects, store } = memoryStore({
      put: async (key, text) => {
        if (text === 'failed upload') throw new Error('Blob upload failed');
        objects.set(key, text);
      },
    });
    const ownerId = `owner-${randomUUID()}`;

    for (let index = 0; index < 10; index++) {
      if ((await cleanAbandonedFactoryContent(db, store)) === 0) break;
    }

    await expect(stageFactoryContent(db, store, ownerId, 'failed upload')).rejects.toThrow(
      'Blob upload failed'
    );
    const [failedRow] = await db
      .select()
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId));
    expect(failedRow).toMatchObject({ ownerId, state: 'pending' });
    if (!failedRow) throw new Error('Expected a pending content row');
    expect(await readFactoryContent(db, store, ownerId, failedRow.id)).toBeNull();

    const readyId = await stageFactoryContent(db, store, ownerId, 'ready content');
    await db.transaction(tx => publishFactoryContent(tx, ownerId, readyId));
    const recentId = await stageFactoryContent(db, store, ownerId, 'recent pending');

    const pendingIds: string[] = [failedRow.id];
    for (let index = 0; index < 27; index++) {
      pendingIds.push(await stageFactoryContent(db, store, ownerId, `pending ${index}`));
    }
    await db
      .update(contentVersions)
      .set({ createdAt: new Date(0) })
      .where(and(eq(contentVersions.ownerId, ownerId), sql`${contentVersions.id} <> ${recentId}`));

    expect(await cleanAbandonedFactoryContent(db, store)).toBe(25);
    expect(await cleanAbandonedFactoryContent(db, store)).toBe(3);
    expect(await cleanAbandonedFactoryContent(db, store)).toBe(0);

    for (const id of pendingIds) {
      expect(objects.has(`content/${id}`)).toBe(false);
    }
    expect(objects.has(`content/${readyId}`)).toBe(true);
    expect(objects.has(`content/${recentId}`)).toBe(true);
    expect(await responseText(await readFactoryContent(db, store, ownerId, readyId))).toBe(
      'ready content'
    );
    expect(await readFactoryContent(db, store, ownerId, recentId)).toBeNull();
    const remaining = await db
      .select({ id: contentVersions.id })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId));
    expect(new Set(remaining.map(row => row.id))).toEqual(new Set([readyId, recentId]));
  });

  it('reads attributable journal entries by owner with stable cursor pagination', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const fixedTimestamp = new Date('2026-12-21T12:00:00.123Z');
    const appended = await db.transaction(async tx => {
      const entries = [];
      for (let index = 0; index < 5; index++) {
        entries.push(
          await appendFactoryJournalEntry(tx, {
            ownerId,
            actor: index % 2 === 0 ? { kind: 'user', userId: ownerId } : { kind: 'factory' },
            action: `action-${index}`,
            target: `target-${index}`,
            outcome: 'ok',
            planId: index === 0 ? 'plan-1' : null,
          })
        );
      }
      return entries;
    });
    await db
      .update(factoryJournal)
      .set({ timestamp: sql`'2026-12-21T12:00:00.123456+00'::timestamptz` })
      .where(eq(factoryJournal.ownerId, ownerId));
    const otherEntry = await db.transaction(tx =>
      appendFactoryJournalEntry(tx, {
        ownerId: otherOwnerId,
        actor: { kind: 'user', userId: otherOwnerId },
        action: 'other-action',
        target: 'other-target',
        outcome: 'ok',
      })
    );
    const legacyId = randomUUID();
    await db.insert(factoryJournal).values({
      id: legacyId,
      actor: 'legacy-actor',
      action: 'legacy-action',
      target: 'legacy-target',
      outcome: 'legacy-outcome',
    });

    const all = await readFactoryJournalPage(db, { ownerId, limit: 100 });
    expect(all.entries).toHaveLength(5);
    expect(all.nextCursor).toBeNull();
    const expectedIds = all.entries.map(entry => entry.id);
    expect(new Set(expectedIds)).toEqual(new Set(appended.map(entry => entry.id)));
    expect(expectedIds.join(',')).not.toContain(otherEntry.id);
    expect(expectedIds).not.toContain(legacyId);
    for (let index = 1; index < all.entries.length; index++) {
      const previous = all.entries[index - 1];
      const current = all.entries[index];
      if (previous && current) {
        expect(previous.timestamp.getTime()).toBe(fixedTimestamp.getTime());
        expect(previous.id > current.id).toBe(true);
      }
    }
    expect(all.entries.find(entry => entry.action === 'action-0')).toMatchObject({
      actor: { kind: 'user', userId: ownerId },
      planId: 'plan-1',
    });
    expect(all.entries.find(entry => entry.action === 'action-1')).toMatchObject({
      actor: { kind: 'factory' },
      planId: null,
    });

    const firstPage = await readFactoryJournalPage(db, { ownerId, limit: 2 });
    expect(firstPage.entries.map(entry => entry.id)).toEqual(expectedIds.slice(0, 2));
    expect(firstPage.nextCursor).toBe(expectedIds[1]);
    const secondPage = await readFactoryJournalPage(db, {
      ownerId,
      limit: 2,
      cursor: firstPage.nextCursor,
    });
    expect(secondPage.entries.map(entry => entry.id)).toEqual(expectedIds.slice(2, 4));
    expect(secondPage.nextCursor).toBe(expectedIds[3]);
    const thirdPage = await readFactoryJournalPage(db, {
      ownerId,
      limit: 2,
      cursor: secondPage.nextCursor,
    });
    expect(thirdPage.entries.map(entry => entry.id)).toEqual(expectedIds.slice(4));
    expect(thirdPage.nextCursor).toBeNull();

    await expect(
      readFactoryJournalPage(db, { ownerId, cursor: otherEntry.id })
    ).rejects.toBeInstanceOf(FactoryJournalCursorError);
    await expect(readFactoryJournalPage(db, { ownerId, cursor: legacyId })).rejects.toBeInstanceOf(
      FactoryJournalCursorError
    );
    await expect(
      readFactoryJournalPage(db, { ownerId, cursor: 'journal_11' })
    ).rejects.toBeInstanceOf(FactoryJournalCursorError);
    await expect(readFactoryJournalPage(db, { ownerId, limit: 0 })).rejects.toThrow(
      'limit is invalid'
    );
    await expect(readFactoryJournalPage(db, { ownerId, limit: 101 })).rejects.toThrow(
      'limit is invalid'
    );
    await expect(
      db.transaction(tx =>
        appendFactoryJournalEntry(tx, {
          ownerId,
          actor: { kind: 'user', userId: '' },
          action: 'empty',
          target: 'empty',
          outcome: 'rejected',
        })
      )
    ).rejects.toThrow('actor is required');
  });

  it('replays idempotent writes once, conflicts on changed payloads and isolates owners and scopes', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const key = `key-${randomUUID()}`;
    const scope = `scope-${randomUUID()}`;
    const responseSchema = z.object({ versionId: z.uuid(), count: z.number() });
    let calls = 0;
    const writeFor = (writerOwnerId: string) => async (tx: FactoryTransaction) => {
      calls++;
      await appendFactoryJournalEntry(tx, {
        ownerId: writerOwnerId,
        actor: { kind: 'user', userId: writerOwnerId },
        action: 'write',
        target: `idempotent:${scope}:${key}`,
        outcome: 'accepted',
      });
      return { versionId: randomUUID(), count: calls };
    };

    const first = await runFactoryIdempotentWrite({
      db,
      ownerId,
      scope,
      key,
      request: { text: 'secret payload text', options: { b: 2, a: 1 } },
      responseSchema,
      storedResponseSchema: responseSchema,
      write: writeFor(ownerId),
    });
    expect(first.status).toBe('applied');
    if (first.status !== 'applied') throw new Error('Expected an applied idempotent write');
    const replayed = await runFactoryIdempotentWrite({
      db,
      ownerId,
      scope,
      key: ` ${key}`.trim(),
      request: { options: { a: 1, b: 2 }, text: 'secret payload text' },
      responseSchema,
      storedResponseSchema: responseSchema,
      write: writeFor(ownerId),
    });
    expect(replayed).toEqual({ status: 'replayed', response: first.response });
    expect(calls).toBe(1);
    const journalRows = await db
      .select()
      .from(factoryJournal)
      .where(
        and(
          eq(factoryJournal.ownerId, ownerId),
          eq(factoryJournal.target, `idempotent:${scope}:${key}`)
        )
      );
    expect(journalRows).toHaveLength(1);

    const conflict = await runFactoryIdempotentWrite({
      db,
      ownerId,
      scope,
      key,
      request: { text: 'different payload' },
      responseSchema,
      storedResponseSchema: responseSchema,
      write: writeFor(ownerId),
    });
    expect(conflict).toEqual({ status: 'conflict' });
    expect(calls).toBe(1);

    const [record] = await db
      .select()
      .from(idempotencyRecords)
      .where(
        and(
          eq(idempotencyRecords.ownerId, ownerId),
          eq(idempotencyRecords.scope, scope),
          eq(idempotencyRecords.key, key)
        )
      );
    expect(record?.requestHash).toBe(
      hashFactoryRequest({ text: 'secret payload text', options: { b: 2, a: 1 } })
    );
    expect(JSON.stringify(record)).not.toContain('secret payload text');

    const otherOwner = await runFactoryIdempotentWrite({
      db,
      ownerId: otherOwnerId,
      scope,
      key,
      request: { text: 'secret payload text', options: { b: 2, a: 1 } },
      responseSchema,
      storedResponseSchema: responseSchema,
      write: writeFor(otherOwnerId),
    });
    expect(otherOwner.status).toBe('applied');
    if (otherOwner.status === 'applied' && first.status === 'applied') {
      expect(otherOwner.response.versionId).not.toBe(first.response.versionId);
    }
    expect(calls).toBe(2);
    const otherOwnerJournalRows = await db
      .select()
      .from(factoryJournal)
      .where(
        and(
          eq(factoryJournal.ownerId, otherOwnerId),
          eq(factoryJournal.target, `idempotent:${scope}:${key}`)
        )
      );
    expect(otherOwnerJournalRows).toHaveLength(1);

    const otherScope = await runFactoryIdempotentWrite({
      db,
      ownerId,
      scope: `${scope}-other`,
      key,
      request: { ok: true },
      responseSchema: z.object({ ok: z.boolean() }),
      storedResponseSchema: z.object({ ok: z.boolean() }),
      write: async () => ({ ok: true }),
    });
    expect(otherScope.status).toBe('applied');
  });

  it('does not reapply response transforms on replay and hashes __proto__ payload fields', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const scope = `scope-${randomUUID()}`;
    const key = `key-${randomUUID()}`;
    const transformingSchema = z.string().transform(value => `${value}!`);
    const storedSchema = z.string();
    const first = await runFactoryIdempotentWrite({
      db,
      ownerId,
      scope,
      key,
      request: { value: 'ok' },
      responseSchema: transformingSchema,
      storedResponseSchema: storedSchema,
      write: async () => 'ok',
    });
    expect(first).toEqual({ status: 'applied', response: 'ok!' });
    const replayed = await runFactoryIdempotentWrite({
      db,
      ownerId,
      scope,
      key,
      request: { value: 'ok' },
      responseSchema: transformingSchema,
      storedResponseSchema: storedSchema,
      write: async () => 'ok again',
    });
    expect(replayed).toEqual({ status: 'replayed', response: 'ok!' });

    const protoKey = `proto-${randomUUID()}`;
    const protoPayload: unknown = JSON.parse('{"__proto__": 1, "value": 42}');
    const protoChanged: unknown = JSON.parse('{"__proto__": 2, "value": 42}');
    const protoSchema = z.object({ ok: z.boolean() });
    const protoFirst = await runFactoryIdempotentWrite({
      db,
      ownerId,
      scope,
      key: protoKey,
      request: protoPayload,
      responseSchema: protoSchema,
      storedResponseSchema: protoSchema,
      write: async () => ({ ok: true }),
    });
    expect(protoFirst.status).toBe('applied');
    const protoConflict = await runFactoryIdempotentWrite({
      db,
      ownerId,
      scope,
      key: protoKey,
      request: protoChanged,
      responseSchema: protoSchema,
      storedResponseSchema: protoSchema,
      write: async () => ({ ok: true }),
    });
    expect(protoConflict).toEqual({ status: 'conflict' });
    expect(hashFactoryRequest(protoPayload)).not.toBe(hashFactoryRequest(protoChanged));
    expect(hashFactoryRequest(protoPayload)).not.toBe(hashFactoryRequest({ value: 42 }));
  });

  it('serializes concurrent idempotent retries and rolls back failed writes for retry', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const scope = `scope-${randomUUID()}`;
    const key = `key-${randomUUID()}`;
    const responseSchema = z.object({ value: z.number() });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    const write = async (tx: FactoryTransaction) => {
      calls++;
      if (calls === 1) {
        started.resolve();
        await release.promise;
      }
      await appendFactoryJournalEntry(tx, {
        ownerId,
        actor: { kind: 'factory' },
        action: 'concurrent',
        target: `concurrent:${scope}:${key}`,
        outcome: 'accepted',
      });
      return { value: 42 };
    };

    const first = runFactoryIdempotentWrite({
      db,
      ownerId,
      scope,
      key,
      request: { value: 42 },
      responseSchema,
      storedResponseSchema: responseSchema,
      write,
    });
    await started.promise;
    const second = runFactoryIdempotentWrite({
      db,
      ownerId,
      scope,
      key,
      request: { value: 42 },
      responseSchema,
      storedResponseSchema: responseSchema,
      write,
    });
    release.resolve();
    const results = await Promise.all([first, second]);
    expect(results.map(result => result.status).sort()).toEqual(['applied', 'replayed']);
    expect(results[0].status === 'applied' && results[1].status === 'replayed').toBe(true);
    expect(calls).toBe(1);
    const concurrentJournal = await db
      .select()
      .from(factoryJournal)
      .where(eq(factoryJournal.target, `concurrent:${scope}:${key}`));
    expect(concurrentJournal).toHaveLength(1);

    const failedKey = `failed-${randomUUID()}`;
    let failedCalls = 0;
    await expect(
      runFactoryIdempotentWrite({
        db,
        ownerId,
        scope,
        key: failedKey,
        request: { value: 1 },
        responseSchema,
        storedResponseSchema: responseSchema,
        write: async () => {
          failedCalls++;
          throw new Error('write failed');
        },
      })
    ).rejects.toThrow('write failed');
    expect(
      await db
        .select()
        .from(idempotencyRecords)
        .where(
          and(
            eq(idempotencyRecords.ownerId, ownerId),
            eq(idempotencyRecords.scope, scope),
            eq(idempotencyRecords.key, failedKey)
          )
        )
    ).toEqual([]);
    const retried = await runFactoryIdempotentWrite({
      db,
      ownerId,
      scope,
      key: failedKey,
      request: { value: 1 },
      responseSchema,
      storedResponseSchema: responseSchema,
      write: async () => {
        failedCalls++;
        return { value: 1 };
      },
    });
    expect(retried).toEqual({ status: 'applied', response: { value: 1 } });
    expect(failedCalls).toBe(2);

    const invalidKey = `invalid-${randomUUID()}`;
    await expect(
      runFactoryIdempotentWrite({
        db,
        ownerId,
        scope,
        key: invalidKey,
        request: { value: 2 },
        responseSchema: z.object({ value: z.number().min(10) }),
        storedResponseSchema: z.object({ value: z.number() }),
        write: async () => ({ value: 2 }),
      })
    ).rejects.toThrow();
    expect(
      await db.select().from(idempotencyRecords).where(eq(idempotencyRecords.key, invalidKey))
    ).toEqual([]);

    expect(factoryIdempotencyKeySchema.safeParse('').success).toBe(false);
    expect(factoryIdempotencyKeySchema.safeParse('has space').success).toBe(false);
    expect(factoryIdempotencyKeySchema.safeParse('x'.repeat(201)).success).toBe(false);
    expect(hashFactoryRequest({ b: 1, a: [1, 2] })).toBe(hashFactoryRequest({ a: [1, 2], b: 1 }));
    expect(hashFactoryRequest({ a: [1, 2] })).not.toBe(hashFactoryRequest({ a: [2, 1] }));
    expect(hashFactoryRequest({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });

  it('drives personal configurations through authenticated routes with real PostgreSQL and private Blob staging', async () => {
    const { objects, store } = memoryStore({
      put: async (key, text) => {
        objects.set(key, text);
        if (text === 'rejected skill text') throw new Error('Blob write confirmation failed');
      },
    });
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_ENABLED: 'true',
      FACTORY_DATABASE_URL: databaseName,
    });
    jest.mocked(openFactoryDatabase).mockReturnValue({ db, pool: db.$client });
    jest.mocked(factoryBlobStore).mockResolvedValue(store);
    try {
      const owner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const otherOwner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const ownerToken = await createDeviceToken(owner);
      const freshOwnerToken = await createDeviceToken(owner);
      const otherToken = await createDeviceToken(otherOwner);

      const [profile] = await cloudDb
        .insert(agent_environment_profiles)
        .values({
          owned_by_user_id: owner.id,
          created_by_user_id: owner.id,
          name: 'existing-profile',
        })
        .returning({ id: agent_environment_profiles.id });
      if (!profile) throw new Error('Expected profile');
      await cloudDb.insert(agent_environment_profile_instructions).values({
        profile_id: profile.id,
        name: 'existing-rule',
        content: 'existing instruction',
      });
      await cloudDb.insert(agent_environment_profile_skills).values({
        profile_id: profile.id,
        name: 'existing-skill',
        source_type: 'custom',
        raw_markdown: 'existing skill',
      });
      const profileSnapshot = async () => ({
        profiles: await cloudDb
          .select()
          .from(agent_environment_profiles)
          .where(eq(agent_environment_profiles.owned_by_user_id, owner.id))
          .orderBy(asc(agent_environment_profiles.id)),
        instructions: await cloudDb
          .select()
          .from(agent_environment_profile_instructions)
          .where(eq(agent_environment_profile_instructions.profile_id, profile.id))
          .orderBy(asc(agent_environment_profile_instructions.id)),
        skills: await cloudDb
          .select()
          .from(agent_environment_profile_skills)
          .where(eq(agent_environment_profile_skills.profile_id, profile.id))
          .orderBy(asc(agent_environment_profile_skills.id)),
      });
      const profilesBefore = await profileSnapshot();

      const collection = await import('@/app/api/factory/configurations/route');
      const item = await import('@/app/api/factory/configurations/[configurationId]/route');
      const revisions =
        await import('@/app/api/factory/configurations/[configurationId]/revisions/[revisionId]/route');
      const journal =
        await import('@/app/api/factory/configurations/[configurationId]/journal/route');

      type Summary = {
        id: string;
        version: number;
        currentRevisionId: string;
        createdAt: string;
        updatedAt: string;
      };
      type RevisionBody = {
        id: string;
        configurationId: string;
        version: number;
        createdAt: string;
        prompt: string;
        skills: Array<{ name: string; text: string }>;
        workflow: FactoryWorkflowDefinition;
      };
      type JournalBody = {
        entries: Array<{
          id: string;
          action: string;
          version: number;
          configurationId: string;
          revisionId: string;
          target: string;
          actor: { kind: 'user' | 'factory'; userId?: string };
        }>;
        nextCursor: string | null;
      };

      const baseUrl = 'https://app.kilo.ai/api/factory/configurations';
      const headers = (token: string, key?: string) => ({
        authorization: `Bearer ${token}`,
        ...(key !== undefined ? { 'idempotency-key': key } : {}),
      });
      const postConfiguration = (token: string, key: string, body?: unknown) =>
        collection.POST(
          new Request(baseUrl, {
            method: 'POST',
            headers: {
              ...headers(token, key),
              ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          })
        );
      const patchConfiguration = (token: string, id: string, key: string, body: unknown) =>
        item.PATCH(
          new Request(`${baseUrl}/${id}`, {
            method: 'PATCH',
            headers: { ...headers(token, key), 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
          { params: Promise.resolve({ configurationId: id }) }
        );
      const listConfigurations = (token: string) =>
        collection.GET(new Request(baseUrl, { headers: headers(token) }));
      const getConfiguration = (token: string, id: string) =>
        item.GET(new Request(`${baseUrl}/${id}`, { headers: headers(token) }), {
          params: Promise.resolve({ configurationId: id }),
        });
      const getRevision = (token: string, configurationId: string, revisionId: string) =>
        revisions.GET(
          new Request(`${baseUrl}/${configurationId}/revisions/${revisionId}`, {
            headers: headers(token),
          }),
          { params: Promise.resolve({ configurationId, revisionId }) }
        );
      const getJournal = (token: string, configurationId: string, query = '') =>
        journal.GET(
          new Request(`${baseUrl}/${configurationId}/journal${query}`, {
            headers: headers(token),
          }),
          { params: Promise.resolve({ configurationId }) }
        );

      const createA = await postConfiguration(ownerToken, 'create-a');
      expect(createA.status).toBe(201);
      expect(createA.headers.get('cache-control')).toBe('private, no-store');
      expect(createA.headers.get('content-type')).toBe('application/json');
      expect(createA.headers.get('x-content-type-options')).toBe('nosniff');
      const summaryA1 = (await createA.json()) as Summary;
      expect(summaryA1.version).toBe(1);
      const createB = await postConfiguration(ownerToken, 'create-b', {
        workflow: quickFixWorkflow,
      });
      expect(createB.status).toBe(201);
      const summaryB1 = (await createB.json()) as Summary;
      expect(summaryB1.id).not.toBe(summaryA1.id);

      const list = await listConfigurations(freshOwnerToken);
      expect(list.status).toBe(200);
      const listed = (await list.json()) as { configurations: Summary[] };
      expect(listed.configurations.map(configuration => configuration.id).sort()).toEqual(
        [summaryA1.id, summaryB1.id].sort()
      );
      const reloadedA = await getConfiguration(freshOwnerToken, summaryA1.id);
      await expect(reloadedA.json()).resolves.toEqual(summaryA1);
      const reloadedB = await getConfiguration(freshOwnerToken, summaryB1.id);
      await expect(reloadedB.json()).resolves.toEqual(summaryB1);
      const initialRevisionA = await getRevision(
        freshOwnerToken,
        summaryA1.id,
        summaryA1.currentRevisionId
      );
      expect(initialRevisionA.status).toBe(200);
      expect(initialRevisionA.headers.get('cache-control')).toBe('private, no-store');
      const initialRevisionABody = (await initialRevisionA.json()) as RevisionBody;
      expect(initialRevisionABody).toMatchObject({
        id: summaryA1.currentRevisionId,
        configurationId: summaryA1.id,
        version: 1,
        prompt: FACTORY_STARTER_PROMPT,
        skills: [],
        workflow: DEFAULT_FACTORY_WORKFLOW_DEFINITION,
      });
      const initialRevisionB = await getRevision(
        freshOwnerToken,
        summaryB1.id,
        summaryB1.currentRevisionId
      );
      await expect(initialRevisionB.json()).resolves.toMatchObject({
        prompt: FACTORY_STARTER_PROMPT,
        workflow: quickFixWorkflow,
      });

      for (const denied of [
        await getConfiguration(otherToken, summaryA1.id),
        await getRevision(otherToken, summaryA1.id, summaryA1.currentRevisionId),
        await getJournal(otherToken, summaryA1.id),
        await patchConfiguration(otherToken, summaryA1.id, 'foreign-edit', {
          expectedVersion: 1,
          prompt: 'Intruder prompt',
        }),
      ]) {
        expect(denied.status).toBe(404);
        await expect(denied.json()).resolves.toEqual({ error: 'not_found' });
      }

      const editOne = await patchConfiguration(ownerToken, summaryA1.id, 'edit-1', {
        expectedVersion: 1,
        prompt: 'Updated orchestrator prompt',
        skills: [
          { name: 'beta-skill', text: 'Beta text' },
          { name: 'alpha-skill', text: 'Alpha text' },
        ],
        workflow: prdDrivenWorkflow,
      });
      expect(editOne.status).toBe(200);
      const summaryA2 = (await editOne.json()) as Summary;
      expect(summaryA2).toMatchObject({ id: summaryA1.id, version: 2 });
      expect(summaryA2.currentRevisionId).not.toBe(summaryA1.currentRevisionId);

      const editTwo = await patchConfiguration(ownerToken, summaryA1.id, 'edit-2', {
        expectedVersion: 2,
        skills: [
          { name: 'alpha-skill', text: 'Alpha updated' },
          { name: 'gamma-skill', text: 'Gamma text' },
        ],
      });
      expect(editTwo.status).toBe(200);
      const summaryA3 = (await editTwo.json()) as Summary;
      expect(summaryA3).toMatchObject({ id: summaryA1.id, version: 3 });

      const latestRevisionA = await getRevision(
        freshOwnerToken,
        summaryA1.id,
        summaryA3.currentRevisionId
      );
      await expect(latestRevisionA.json()).resolves.toMatchObject({
        id: summaryA3.currentRevisionId,
        version: 3,
        prompt: 'Updated orchestrator prompt',
        skills: [
          { name: 'alpha-skill', text: 'Alpha updated' },
          { name: 'gamma-skill', text: 'Gamma text' },
        ],
        workflow: prdDrivenWorkflow,
      });
      const oldRevisionA = await getRevision(
        freshOwnerToken,
        summaryA1.id,
        summaryA1.currentRevisionId
      );
      await expect(oldRevisionA.json()).resolves.toMatchObject({
        id: summaryA1.currentRevisionId,
        version: 1,
        prompt: FACTORY_STARTER_PROMPT,
        skills: [],
        workflow: DEFAULT_FACTORY_WORKFLOW_DEFINITION,
      });
      const middleRevisionA = await getRevision(
        freshOwnerToken,
        summaryA1.id,
        summaryA2.currentRevisionId
      );
      await expect(middleRevisionA.json()).resolves.toMatchObject({
        id: summaryA2.currentRevisionId,
        version: 2,
        prompt: 'Updated orchestrator prompt',
        skills: [
          { name: 'alpha-skill', text: 'Alpha text' },
          { name: 'beta-skill', text: 'Beta text' },
        ],
        workflow: prdDrivenWorkflow,
      });
      const unchangedB = await getConfiguration(freshOwnerToken, summaryB1.id);
      await expect(unchangedB.json()).resolves.toEqual(summaryB1);

      const editBWorkflow = await patchConfiguration(ownerToken, summaryB1.id, 'edit-b-workflow', {
        expectedVersion: 1,
        workflow: maximumSafeParallelWorkflow,
      });
      expect(editBWorkflow.status).toBe(200);
      const summaryB2 = (await editBWorkflow.json()) as Summary;
      expect(summaryB2).toMatchObject({ id: summaryB1.id, version: 2 });
      const latestRevisionB = await getRevision(
        freshOwnerToken,
        summaryB1.id,
        summaryB2.currentRevisionId
      );
      await expect(latestRevisionB.json()).resolves.toMatchObject({
        version: 2,
        prompt: FACTORY_STARTER_PROMPT,
        workflow: maximumSafeParallelWorkflow,
      });
      const oldRevisionB = await getRevision(
        freshOwnerToken,
        summaryB1.id,
        summaryB1.currentRevisionId
      );
      await expect(oldRevisionB.json()).resolves.toMatchObject({
        version: 1,
        workflow: quickFixWorkflow,
      });

      const duplicate = await patchConfiguration(ownerToken, summaryA1.id, 'duplicate-key', {
        expectedVersion: 3,
        skills: [
          { name: 'duplicate', text: 'one' },
          { name: 'duplicate', text: 'two' },
        ],
      });
      expect(duplicate.status).toBe(400);
      await expect(duplicate.json()).resolves.toEqual({ error: 'invalid_request' });

      const invalidWorkflow = await patchConfiguration(
        ownerToken,
        summaryA1.id,
        'invalid-workflow',
        {
          expectedVersion: 3,
          workflow: { ...quickFixWorkflow, safetyOverrides: { requireApproval: false } },
        }
      );
      expect(invalidWorkflow.status).toBe(400);
      await expect(invalidWorkflow.json()).resolves.toEqual({ error: 'invalid_request' });

      const stale = await patchConfiguration(ownerToken, summaryA1.id, 'stale-key', {
        expectedVersion: 2,
        prompt: 'Stale prompt',
      });
      expect(stale.status).toBe(409);
      await expect(stale.json()).resolves.toEqual({ error: 'stale_version' });

      const conflict = await patchConfiguration(ownerToken, summaryA1.id, 'edit-2', {
        expectedVersion: 2,
        prompt: 'Changed retry payload',
      });
      expect(conflict.status).toBe(409);
      await expect(conflict.json()).resolves.toEqual({ error: 'idempotency_conflict' });

      const replay = await patchConfiguration(ownerToken, summaryA1.id, 'edit-2', {
        expectedVersion: 2,
        skills: [
          { name: 'gamma-skill', text: 'Gamma text' },
          { name: 'alpha-skill', text: 'Alpha updated' },
        ],
      });
      expect(replay.status).toBe(200);
      await expect(replay.json()).resolves.toEqual(summaryA3);

      const failedUpload = await patchConfiguration(ownerToken, summaryA1.id, 'failed-upload', {
        expectedVersion: 3,
        prompt: 'Rejected upload prompt',
        skills: [{ name: 'rejected-skill', text: 'rejected skill text' }],
        workflow: maximumSafeParallelWorkflow,
      });
      expect(failedUpload.status).toBe(503);
      await expect(failedUpload.json()).resolves.toEqual({ error: 'unavailable' });
      const stillCurrent = await getConfiguration(freshOwnerToken, summaryA1.id);
      await expect(stillCurrent.json()).resolves.toEqual(summaryA3);
      const stillReadable = await getRevision(
        freshOwnerToken,
        summaryA1.id,
        summaryA3.currentRevisionId
      );
      await expect(stillReadable.json()).resolves.toMatchObject({
        prompt: 'Updated orchestrator prompt',
        skills: [
          { name: 'alpha-skill', text: 'Alpha updated' },
          { name: 'gamma-skill', text: 'Gamma text' },
        ],
        workflow: prdDrivenWorkflow,
      });

      const journalFirst = await getJournal(freshOwnerToken, summaryA1.id, '?limit=2');
      expect(journalFirst.status).toBe(200);
      const journalPageOne = (await journalFirst.json()) as JournalBody;
      expect(journalPageOne.entries).toHaveLength(2);
      expect(journalPageOne.nextCursor).toBe(journalPageOne.entries[1]?.id);
      const journalSecond = await getJournal(
        ownerToken,
        summaryA1.id,
        `?limit=2&cursor=${journalPageOne.nextCursor}`
      );
      const journalPageTwo = (await journalSecond.json()) as JournalBody;
      expect(journalPageTwo.entries).toHaveLength(1);
      expect(journalPageTwo.nextCursor).toBeNull();
      const allJournal = await getJournal(ownerToken, summaryA1.id, '?limit=100');
      const allJournalBody = (await allJournal.json()) as JournalBody;
      expect(allJournalBody.entries).toHaveLength(3);
      expect(allJournalBody.entries.map(entry => entry.version).sort()).toEqual([1, 2, 3]);
      expect(
        allJournalBody.entries.every(
          entry =>
            entry.configurationId === summaryA1.id &&
            entry.actor.kind === 'user' &&
            entry.actor.userId === owner.id
        )
      ).toBe(true);
      const journalJson = JSON.stringify(allJournalBody);
      expect(journalJson).not.toContain(FACTORY_STARTER_PROMPT);
      expect(journalJson).not.toContain('Updated orchestrator prompt');
      expect(journalJson).not.toContain('Alpha updated');
      expect(journalJson).not.toContain('prd-task');
      expect(journalJson).not.toContain('prd-present');

      const journalB = await getJournal(ownerToken, summaryB1.id, '?limit=100');
      const journalBBody = (await journalB.json()) as JournalBody;
      const cursorB = journalBBody.entries[0]?.id ?? '';
      const wrongCursor = await getJournal(ownerToken, summaryA1.id, `?cursor=${cursorB}`);
      expect(wrongCursor.status).toBe(400);
      await expect(wrongCursor.json()).resolves.toEqual({ error: 'invalid_cursor' });
      const invalidLimit = await getJournal(ownerToken, summaryA1.id, '?limit=0');
      expect(invalidLimit.status).toBe(400);
      await expect(invalidLimit.json()).resolves.toEqual({ error: 'invalid_request' });

      await expect(profileSnapshot()).resolves.toEqual(profilesBefore);

      await cloudDb
        .update(kilocode_users)
        .set({ can_access_factory: false })
        .where(eq(kilocode_users.id, owner.id));
      const revoked = await getRevision(ownerToken, summaryA1.id, summaryA3.currentRevisionId);
      expect(revoked.status).toBe(404);
      await expect(revoked.text()).resolves.toBe('');
    } finally {
      env.restore();
    }
  });

  it('applies the documented factory_app grants with least privilege', async () => {
    const docs = readFileSync(
      path.resolve(__dirname, '../../../../..', 'docs/factory-operations.md'),
      'utf8'
    );
    const block = docs.match(/```sql\n([\s\S]*?)```/);
    if (!block?.[1]) throw new Error('Factory grants SQL block is missing');
    const role = `factory_app_test_${randomUUID().replaceAll('-', '')}`;
    const statements = block[1]
      .split(';')
      .map(statement => statement.trim())
      .filter(Boolean)
      .filter(statement => !statement.includes('DATABASE'))
      .filter(statement => !statement.includes('SCHEMA public'))
      .map(statement => statement.replaceAll('factory_app', role));
    expect(statements.length).toBeGreaterThan(5);

    await client!.query(`CREATE ROLE ${role} NOLOGIN`);
    try {
      for (const statement of statements) await client!.query(statement);
      await client!.query(`SET ROLE ${role}`);
      try {
        const instructionId = randomUUID();
        const secondInstructionId = randomUUID();
        await client!.query(
          'insert into factory.instruction_versions (id, owner_id, object_key) values ($1, $2, $3)',
          [instructionId, 'grant-owner', `instructions/${instructionId}`]
        );
        await client!.query(
          'insert into factory.instruction_versions (id, owner_id, object_key) values ($1, $2, $3)',
          [secondInstructionId, 'grant-owner', `instructions/${secondInstructionId}`]
        );
        await client!.query(
          "update factory.instruction_versions set state = 'ready' where id = $1",
          [instructionId]
        );
        await client!.query(
          'insert into factory.attempt_instructions (attempt_id, version_id) values ($1, $2)',
          [`attempt-${instructionId}`, instructionId]
        );
        await client!.query(
          'update factory.attempt_instructions set version_id = $1 where attempt_id = $2',
          [secondInstructionId, `attempt-${instructionId}`]
        );
        const deletableInstructionId = randomUUID();
        await client!.query(
          'insert into factory.instruction_versions (id, owner_id, object_key) values ($1, $2, $3)',
          [deletableInstructionId, 'grant-owner', `instructions/${deletableInstructionId}`]
        );
        await client!.query('delete from factory.instruction_versions where id = $1', [
          deletableInstructionId,
        ]);

        const contentId = randomUUID();
        await client!.query(
          'insert into factory.content_versions (id, owner_id, object_key) values ($1, $2, $3)',
          [contentId, 'grant-owner', `content/${contentId}`]
        );
        await client!.query("update factory.content_versions set state = 'ready' where id = $1", [
          contentId,
        ]);
        const content = await client!.query(
          'select object_key from factory.content_versions where id = $1 and owner_id = $2',
          [contentId, 'grant-owner']
        );
        expect(content.rows).toEqual([{ object_key: `content/${contentId}` }]);
        await client!.query('delete from factory.content_versions where id = $1', [contentId]);

        const journal = await client!.query(
          `insert into factory.journal (owner_id, actor, actor_kind, action, target, outcome)
           values ($1, $2, 'user', 'action', 'target', 'ok') returning id`,
          ['grant-owner', 'grant-owner']
        );
        expect(journal.rows).toHaveLength(1);
        await client!.query('select id from factory.journal where owner_id = $1', ['grant-owner']);

        await client!.query(
          `insert into factory.idempotency_records (owner_id, scope, key, request_hash)
           values ($1, 'scope', 'key', $2)`,
          ['grant-owner', 'a'.repeat(64)]
        );
        await client!.query(
          `update factory.idempotency_records set response = '{"ok":true}'::jsonb
           where owner_id = $1 and scope = 'scope' and key = 'key'`,
          ['grant-owner']
        );

        const configurationId = randomUUID();
        const revisionId = randomUUID();
        const promptContentId = randomUUID();
        const skillContentId = randomUUID();
        await client!.query(
          'insert into factory.content_versions (id, owner_id, object_key) values ($1, $2, $3)',
          [promptContentId, 'grant-owner', `content/${promptContentId}`]
        );
        await client!.query("update factory.content_versions set state = 'ready' where id = $1", [
          promptContentId,
        ]);
        await client!.query(
          'insert into factory.content_versions (id, owner_id, object_key) values ($1, $2, $3)',
          [skillContentId, 'grant-owner', `content/${skillContentId}`]
        );
        await client!.query("update factory.content_versions set state = 'ready' where id = $1", [
          skillContentId,
        ]);
        await client!.query('begin');
        await client!.query(
          `insert into factory.configurations (id, owner_id, version, current_revision_id)
           values ($1, 'grant-owner', 1, $2)`,
          [configurationId, revisionId]
        );
        await client!.query(
          `insert into factory.configuration_revisions (id, configuration_id, version, prompt_content_id, workflow)
           values ($1, $2, 1, $3, $4::jsonb)`,
          [revisionId, configurationId, promptContentId, JSON.stringify(quickFixWorkflow)]
        );
        await client!.query(
          `insert into factory.configuration_revision_skills (revision_id, name, content_id)
           values ($1, 'planning', $2)`,
          [revisionId, skillContentId]
        );
        await client!.query(
          `update factory.configurations
           set version = 2, current_revision_id = $1, updated_at = now()
           where id = $2`,
          [revisionId, configurationId]
        );
        await client!.query('commit');
        const configurations = await client!.query(
          'select id, version, current_revision_id from factory.configurations where owner_id = $1',
          ['grant-owner']
        );
        expect(configurations.rows).toEqual([
          { id: configurationId, version: 2, current_revision_id: revisionId },
        ]);
        const revisions = await client!.query(
          'select id, prompt_content_id, workflow from factory.configuration_revisions where configuration_id = $1',
          [configurationId]
        );
        expect(revisions.rows).toEqual([
          { id: revisionId, prompt_content_id: promptContentId, workflow: quickFixWorkflow },
        ]);
        const skills = await client!.query(
          'select name, content_id from factory.configuration_revision_skills where revision_id = $1',
          [revisionId]
        );
        expect(skills.rows).toEqual([{ name: 'planning', content_id: skillContentId }]);

        await expect(client!.query('select * from factory.access_grants')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query(
            "insert into factory.access_grants (user_id, role) values ('grant-owner', 'factory_user')"
          )
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query("update factory.access_grants set role = 'factory_user'")
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.access_grants')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query(
            'update factory.attempt_instructions set attempt_id = $1 where attempt_id = $2',
            ['changed', `attempt-${instructionId}`]
          )
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query("update factory.journal set outcome = 'changed'")
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.journal')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query("update factory.content_versions set owner_id = 'changed'")
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query(
            'update factory.idempotency_records set request_hash = $1 where owner_id = $2',
            ['b'.repeat(64), 'grant-owner']
          )
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.idempotency_records')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query("update factory.instruction_versions set owner_id = 'changed'")
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query("update factory.configurations set owner_id = 'changed'")
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.configurations')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query(
            'update factory.configuration_revisions set prompt_content_id = $1 where id = $2',
            [skillContentId, revisionId]
          )
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query(
            'update factory.configuration_revisions set workflow = $1::jsonb where id = $2',
            ['{}', revisionId]
          )
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.configuration_revisions')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query(
            "update factory.configuration_revision_skills set name = 'changed' where revision_id = $1",
            [revisionId]
          )
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query('delete from factory.configuration_revision_skills')
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query('select * from factory_migrations.__drizzle_migrations')
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query('create table factory.unauthorized_test (id int)')
        ).rejects.toThrow(/permission denied/);
      } finally {
        await client!.query('RESET ROLE');
      }
    } finally {
      await client!.query(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA factory FROM ${role}`);
      await client!.query(`REVOKE ALL PRIVILEGES ON SCHEMA factory FROM ${role}`);
      await client!.query(`DROP ROLE ${role}`);
    }
  });
});

it('uses verified TLS remotely without trusting parameters that can redirect the Factory connection', () => {
  const url = new URL('postgres://neon.example/factory?sslmode=disable&host=other');
  url.username = 'fixture-user';
  url.password = 'fixture-password';

  expect(factoryPgConfig(url.toString())).toMatchObject({
    host: 'neon.example',
    database: 'factory',
    ssl: { minVersion: 'TLSv1.3', rejectUnauthorized: true },
  });
  expect(() => factoryPgConfig(undefined)).toThrow('dedicated factory database');
});
