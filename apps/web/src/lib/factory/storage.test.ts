import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { factoryPgConfig, type FactoryDatabase } from './database';
import { changeFactoryGrant, hasFactoryGrant } from './grants';
import { applyFactoryMigrations, migrateFactoryDatabase } from './migrate';
import { factoryJournal } from './schema';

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
