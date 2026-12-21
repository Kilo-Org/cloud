import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { factoryPgConfig, type FactoryDatabase } from './database';
import { changeFactoryGrant, hasFactoryGrant } from './grants';
import {
  cleanAbandonedFactoryInstructions,
  pinFactoryInstructions,
  readFactoryInstructions,
  storeFactoryInstructions,
  type FactoryBlobStore,
} from './instructions';
import { applyFactoryMigrations, migrateFactoryDatabase } from './migrate';
import { attemptInstructions, factoryJournal, instructionVersions } from './schema';

describe('Factory storage with real PostgreSQL', () => {
  const databaseName = `factory_test_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Client | undefined;
  let client: pg.Client | undefined;
  let db: FactoryDatabase;
  let created = false;

  beforeAll(async () => {
    const url = new URL(process.env.POSTGRES_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('Factory storage tests require loopback PostgreSQL');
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
    db = drizzle(client);
  });

  afterAll(async () => {
    await client?.end();
    try {
      if (created) await admin?.query(`DROP DATABASE "${databaseName}"`);
    } finally {
      await admin?.end();
    }
  });

  it('bootstraps its own schema and applies the migration only once', async () => {
    const result = await db.execute(
      'select count(*)::int as count from factory_migrations.__drizzle_migrations'
    );
    expect(result.rows).toEqual([{ count: 1 }]);
    await expect(
      migrateFactoryDatabase('postgres://user:secret@127.0.0.1/postgres')
    ).rejects.toThrow('dedicated factory database');
  });

  it('grants and revokes access with exactly one journal entry per change', async () => {
    expect(await hasFactoryGrant(db, 'oauth/tester')).toBe(false);
    expect(await changeFactoryGrant(db, 'grant', 'operator', 'oauth/tester')).toBe(true);
    expect(await changeFactoryGrant(db, 'grant', 'operator', 'oauth/tester')).toBe(false);
    expect(await hasFactoryGrant(db, 'oauth/tester')).toBe(true);
    expect(await changeFactoryGrant(db, 'revoke', 'operator', 'oauth/tester')).toBe(true);
    expect(await hasFactoryGrant(db, 'oauth/tester')).toBe(false);
    const entries = await db
      .select()
      .from(factoryJournal)
      .where(eq(factoryJournal.target, 'oauth/tester'));
    expect(entries.map(({ actor, action }) => [actor, action]).sort()).toEqual([
      ['operator', 'access.granted'],
      ['operator', 'access.revoked'],
    ]);
  });

  it('rolls back the access change if the journal insert fails', async () => {
    await db.execute(
      "alter table factory.journal add constraint test_actor check (actor <> 'rejected')"
    );
    try {
      await expect(
        changeFactoryGrant(db, 'grant', 'rejected', 'must-not-be-granted')
      ).rejects.toThrow();
      expect(await hasFactoryGrant(db, 'must-not-be-granted')).toBe(false);
    } finally {
      await db.execute('alter table factory.journal drop constraint test_actor');
    }
  });

  it('never publishes failed writes and cleans their object without deleting a pinned version', async () => {
    const objects = new Map<string, string>();
    const store: FactoryBlobStore = {
      put: async (key, text) => {
        objects.set(key, text);
        if (text === 'failed') throw new Error('Blob write confirmation failed');
      },
      get: async key => new Response(objects.get(key) ?? null).body,
      delete: async key => {
        objects.delete(key);
      },
    };

    await expect(storeFactoryInstructions(db, store, 'failed')).rejects.toThrow(
      'confirmation failed'
    );
    const [pending] = await db
      .select()
      .from(instructionVersions)
      .where(eq(instructionVersions.state, 'pending'));
    expect(pending).toBeDefined();
    if (!pending) throw new Error('Expected an unpublished upload record');
    expect(await readFactoryInstructions(db, store, pending.id)).toBeNull();
    await expect(
      db.transaction(tx => pinFactoryInstructions(tx, 'attempt', pending.id))
    ).rejects.toThrow('not ready');

    const first = await storeFactoryInstructions(db, store, 'original');
    await db.transaction(tx => pinFactoryInstructions(tx, 'attempt', first));
    const second = await storeFactoryInstructions(db, store, 'revised');
    await expect(
      db.transaction(tx => pinFactoryInstructions(tx, 'attempt', second))
    ).rejects.toThrow('another version');
    await db
      .update(instructionVersions)
      .set({ createdAt: new Date(0) })
      .where(eq(instructionVersions.id, pending.id));
    expect(await cleanAbandonedFactoryInstructions(db, store)).toBe(1);
    expect(objects.has(pending.objectKey)).toBe(false);
    expect(await db.select().from(attemptInstructions)).toEqual([
      { attemptId: 'attempt', versionId: first },
    ]);
    expect(await new Response(await readFactoryInstructions(db, store, first)).text()).toBe(
      'original'
    );
    expect(await new Response(await readFactoryInstructions(db, store, second)).text()).toBe(
      'revised'
    );
  });

  it('pins an attempt idempotently and rejects a conflicting version without overwriting', async () => {
    const store: FactoryBlobStore = {
      put: async () => {},
      get: async () => null,
      delete: async () => {},
    };
    const first = await storeFactoryInstructions(db, store, 'first');
    const second = await storeFactoryInstructions(db, store, 'second');
    const attemptId = `attempt-${randomUUID()}`;
    const statements: string[] = [];
    const loggedDb = drizzle(client!, {
      logger: { logQuery: query => statements.push(query) },
    });
    const pinStatements = () =>
      statements.filter(statement => statement.includes('attempt_instructions'));

    await loggedDb.transaction(tx => pinFactoryInstructions(tx, attemptId, first));
    expect(pinStatements()).toHaveLength(1);
    await expect(
      loggedDb.transaction(tx => pinFactoryInstructions(tx, attemptId, first))
    ).resolves.toBeUndefined();
    expect(pinStatements()).toHaveLength(2);
    await expect(
      loggedDb.transaction(tx => pinFactoryInstructions(tx, attemptId, second))
    ).rejects.toThrow('another version');
    expect(pinStatements()).toHaveLength(3);
    expect(
      await db
        .select()
        .from(attemptInstructions)
        .where(eq(attemptInstructions.attemptId, attemptId))
    ).toEqual([{ attemptId, versionId: first }]);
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
