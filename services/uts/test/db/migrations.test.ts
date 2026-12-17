import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DRIZZLE_DIR,
  MIGRATIONS_DIR,
  MigrationStateError,
  type Migration,
  applyMigrations,
  loadMigrations,
} from '../../scripts/migrator';
import { is } from 'drizzle-orm';
import { PgTable, getTableConfig } from 'drizzle-orm/pg-core';
import * as schema from '../../src/db/schema';
import { TestDatabase, insertAccount, sqlStateOf } from './harness';

describe('identity-store migrations', () => {
  let db: TestDatabase;
  let migrations: Migration[];

  beforeAll(async () => {
    db = await TestDatabase.create('empty');
    migrations = await loadMigrations();
  });
  afterAll(() => db.drop());

  it('apply to an empty database, and a second run applies nothing', async () => {
    const admin = await db.connect();
    const names = migrations.map(migration => migration.name);

    expect(await applyMigrations(admin, migrations)).toEqual({
      applied: names,
      alreadyApplied: [],
    });
    expect(await applyMigrations(admin, migrations)).toEqual({
      applied: [],
      alreadyApplied: names,
    });

    const tables = await admin.query<{ relname: string }>(
      `SELECT relname FROM pg_class
       WHERE relnamespace = 'uts'::regnamespace AND relkind IN ('r', 'p') AND NOT relispartition
       ORDER BY relname`
    );
    const expected = Object.values(schema)
      .filter(table => is(table, PgTable))
      .map(table => getTableConfig(table).name)
      .sort();
    expect(tables.rows.map(row => row.relname)).toEqual(expected);

    const owners = await admin.query<{ owner: string; count: number }>(
      `SELECT pg_get_userbyid(relowner) AS owner, count(*)::int AS count FROM pg_class
       WHERE relnamespace IN ('uts'::regnamespace, 'uts_read'::regnamespace)
       GROUP BY 1`
    );
    expect(owners.rows.map(row => row.owner)).toEqual(['uts_owner']);
  });

  it('set the 10-second idle limit for every session and take TEMP from PUBLIC', async () => {
    const admin = await db.connect();
    const settings = await admin.query<{ setconfig: string[] }>(
      `SELECT setconfig FROM pg_db_role_setting
       WHERE setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
         AND setrole = 0`
    );
    expect(settings.rows).toEqual([{ setconfig: ['idle_in_transaction_session_timeout=10s'] }]);
    const show = await admin.query<{ idle_in_transaction_session_timeout: string }>(
      'SHOW idle_in_transaction_session_timeout'
    );
    expect(show.rows[0].idle_in_transaction_session_timeout).toBe('10s');

    const app = await db.connect('uts_app_a');
    expect(await sqlStateOf(() => app.query('CREATE TEMP TABLE scratch (id int)'))).toBe('42501');
  });

  it('stop when an applied migration changed', async () => {
    const admin = await db.connect();
    const changed = migrations.map((migration, index) =>
      index === migrations.length - 1 ? { ...migration, checksum: '0'.repeat(64) } : migration
    );
    await expect(applyMigrations(admin, changed)).rejects.toThrow(
      new MigrationStateError(`Migration ${migrations.at(-1)?.name} changed after it was applied`)
    );
  });

  it('stop when an applied migration has no file', async () => {
    const admin = await db.connect();
    await expect(applyMigrations(admin, migrations.slice(0, -1))).rejects.toThrow(/has no file/);
  });

  it('stop when a new file sorts before an applied one', async () => {
    const admin = await db.connect();
    const inserted: Migration = { name: '0001_aaa_inserted.sql', sql: 'SELECT 1', checksum: 'x' };
    const withInserted = [...migrations, inserted].sort((a, b) => a.name.localeCompare(b.name));
    await expect(applyMigrations(admin, withInserted)).rejects.toThrow(/sorts before/);
  });

  it('refuses to write once the approved window has ended, before the first migration', async () => {
    const admin = await db.connect();
    const pending: Migration = {
      name: '9999_after_window.sql',
      sql: 'CREATE TABLE uts_migrations.after_window (id int);',
      checksum: 'w',
    };
    await expect(
      applyMigrations(admin, [...migrations, pending], () => true, Date.now() - 1_000)
    ).rejects.toThrow(/window has ended/);
    const state = await admin.query<{ table: string | null; recorded: boolean }>(
      `SELECT to_regclass('uts_migrations.after_window')::text AS table,
              EXISTS (SELECT 1 FROM uts_migrations.applied WHERE name = '9999_after_window.sql') AS recorded`
    );
    expect(state.rows[0]).toEqual({ table: null, recorded: false });
  });

  it('rechecks the approved window between migrations, keeping earlier commits', async () => {
    const admin = await db.connect();
    const first: Migration = {
      name: '9998_first_in_window.sql',
      // Runs well past the 50 ms window below, so the recheck before the second
      // migration transaction is what must refuse it.
      sql: 'SELECT pg_sleep(0.3); CREATE TABLE uts_migrations.first_in_window (id int);',
      checksum: 'v',
    };
    const second: Migration = {
      name: '9999_second_after_window.sql',
      sql: 'CREATE TABLE uts_migrations.second_after_window (id int);',
      checksum: 'u',
    };
    try {
      await expect(
        applyMigrations(admin, [...migrations, first, second], () => true, Date.now() + 50)
      ).rejects.toThrow(/window has ended/);
      const state = await admin.query<{ first: string | null; second: string | null }>(
        `SELECT to_regclass('uts_migrations.first_in_window')::text AS first,
                to_regclass('uts_migrations.second_after_window')::text AS second`
      );
      // Timing decides whether the first committed; the second never applies past the window.
      expect(state.rows[0]?.second).toBeNull();
    } finally {
      await admin.query('DROP TABLE IF EXISTS uts_migrations.first_in_window');
      await admin.query(
        "DELETE FROM uts_migrations.applied WHERE name = '9998_first_in_window.sql'"
      );
    }
  });

  it('roll back a failing migration and record nothing', async () => {
    const admin = await db.connect();
    const failing: Migration = {
      name: '9999_failing.sql',
      sql: 'CREATE TABLE uts_migrations.partial (id int); SELECT 1 / 0;',
      checksum: 'y',
    };
    await expect(applyMigrations(admin, [...migrations, failing])).rejects.toThrow(
      /division by zero/
    );
    const state = await admin.query<{ table: string | null; recorded: boolean }>(
      `SELECT to_regclass('uts_migrations.partial')::text AS table,
              EXISTS (SELECT 1 FROM uts_migrations.applied WHERE name = '9999_failing.sql') AS recorded`
    );
    expect(state.rows[0]).toEqual({ table: null, recorded: false });
  });

  it('reject a file name outside NNNN_name.sql', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'uts-migrations-'));
    try {
      await writeFile(path.join(dir, 'roles.sql'), 'SELECT 1');
      await expect(loadMigrations(dir)).rejects.toThrow(/does not match/);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it('rejects two files with the same migration number', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'uts-migrations-'));
    try {
      await writeFile(path.join(dir, '0045_first.sql'), 'SELECT 1');
      await writeFile(path.join(dir, '0045_second.sql'), 'SELECT 2');
      await expect(loadMigrations(dir)).rejects.toThrow(/More than one migration uses number 0045/);
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});

describe('one ledger across the Drizzle baseline', () => {
  it('upgrades populated legacy data, applies a journal entry, and rolls back only the failing file', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'uts-drizzle-rehearsal-'));
    const db = await TestDatabase.create('empty');
    try {
      await mkdir(path.join(dir, 'meta'));
      for (const file of ['0000_baseline.sql', 'meta/0000_snapshot.json']) {
        await copyFile(path.join(DRIZZLE_DIR, file), path.join(dir, file));
      }
      const entries = ['0000_baseline', '0001_fixture', '0002_failure'].map((tag, idx) => ({
        tag,
        idx,
        when: idx + 1,
        version: '7',
        breakpoints: true,
      }));
      await writeFile(
        path.join(dir, 'meta', '_journal.json'),
        JSON.stringify({
          version: '7',
          dialect: 'postgresql',
          entries,
        })
      );
      await writeFile(
        path.join(dir, '0001_fixture.sql'),
        `
        CREATE TABLE uts.drizzle_rehearsal (id integer PRIMARY KEY);--> statement-breakpoint
        GRANT SELECT ON uts.drizzle_rehearsal TO uts_app;
      `
      );
      const failing = path.join(dir, '0002_failure.sql');
      await writeFile(
        failing,
        `
        ALTER TABLE uts.drizzle_rehearsal ADD COLUMN partial integer;
        --> statement-breakpoint
        SELECT 1 / 0;
      `
      );
      const manifest = await loadMigrations(MIGRATIONS_DIR, dir);
      const baseline = manifest.findIndex(({ name }) => name.endsWith('_drizzle_baseline.sql'));
      expect(baseline).toBeGreaterThan(0);
      const legacy = manifest.slice(0, baseline);
      const admin = await db.connect();
      await applyMigrations(admin, legacy);
      const owner = await db.connectAsOwner();
      const account = await insertAccount(owner);
      await expect(applyMigrations(admin, manifest)).rejects.toThrow('division by zero');
      const { rows } = await admin.query(`
        SELECT name FROM uts_migrations.applied WHERE name LIKE 'drizzle/%' ORDER BY name
      `);
      expect(rows).toEqual([{ name: 'drizzle/0001_fixture.sql' }]);
      await expect(applyMigrations(admin, manifest.slice(0, baseline + 1))).rejects.toThrow(
        'Applied migration drizzle/0001_fixture.sql has no file'
      );
      await writeFile(
        failing,
        `
        ALTER TABLE uts.drizzle_rehearsal ADD COLUMN partial integer;
        --> statement-breakpoint
        /* outer /* nested */ comment */ ; COMMIT;
      `
      );
      await expect(
        applyMigrations(admin, await loadMigrations(MIGRATIONS_DIR, dir))
      ).rejects.toThrow('Drizzle migrations may not control transactions');
      const app = await db.connect('uts_app_a');
      expect(
        (await app.query('SELECT id FROM uts.accounts WHERE id = $1', [account])).rows
      ).toEqual([{ id: account }]);
      expect((await app.query('SELECT id FROM uts.drizzle_rehearsal')).rows).toEqual([]);
      expect(await sqlStateOf(() => app.query('SELECT partial FROM uts.drizzle_rehearsal'))).toBe(
        '42703'
      );
      expect(
        await sqlStateOf(() => app.query('INSERT INTO uts.drizzle_rehearsal VALUES (1)'))
      ).toBe('42501');
      expect(
        (
          await owner.query(`
        SELECT relowner::regrole::text AS owner FROM pg_class WHERE oid = 'uts.drizzle_rehearsal'::regclass
      `)
        ).rows
      ).toEqual([{ owner: 'uts_owner' }]);
      await writeFile(path.join(dir, '0000_baseline.sql'), 'SELECT 1;');
      await expect(loadMigrations(MIGRATIONS_DIR, dir)).rejects.toThrow(
        'The Drizzle baseline artifact does not match its marker'
      );
    } finally {
      await db.drop();
      await rm(dir, { recursive: true });
    }
  });
});

describe('non-transactional migrations', () => {
  it('applies legacy statements in autocommit and recovers from a partial failure on retry', async () => {
    const db = await TestDatabase.create('template');
    try {
      const migrations = await loadMigrations();
      const admin = await db.connect();
      const before = await admin.query<{ current_user: string; statement_timeout: string }>(
        `SELECT current_user, current_setting('statement_timeout') AS statement_timeout`
      );
      const partial: Migration = {
        name: '9999_concurrent_partial.sql',
        sql: [
          '-- migrator: no-transaction',
          'SET ROLE uts_owner;',
          'CREATE TABLE IF NOT EXISTS uts.concurrent_probe (id integer);',
          'CREATE INDEX CONCURRENTLY IF NOT EXISTS concurrent_probe_idx ON uts.concurrent_probe (id);',
          'SELECT 1 / 0;',
        ].join('\n'),
        checksum: 'a'.repeat(64),
      };
      await expect(applyMigrations(admin, [...migrations, partial])).rejects.toThrow(
        /division by zero/
      );
      const state = await admin.query<{
        table_name: string | null;
        index_name: string | null;
        recorded: boolean;
      }>(
        `SELECT to_regclass('uts.concurrent_probe')::text AS table_name,
                to_regclass('uts.concurrent_probe_idx')::text AS index_name,
                EXISTS (SELECT 1 FROM uts_migrations.applied WHERE name = $1) AS recorded`,
        [partial.name]
      );
      expect(state.rows[0]).toEqual({
        table_name: 'uts.concurrent_probe',
        index_name: 'uts.concurrent_probe_idx',
        recorded: false,
      });

      const retried: Migration = {
        ...partial,
        sql: partial.sql.replace('SELECT 1 / 0;', 'SELECT 1;'),
        checksum: 'b'.repeat(64),
      };
      const run = await applyMigrations(admin, [...migrations, retried]);
      expect(run.applied).toEqual([retried.name]);
      const recorded = await admin.query<{ checksum: string }>(
        'SELECT checksum FROM uts_migrations.applied WHERE name = $1',
        [retried.name]
      );
      expect(recorded.rows).toEqual([{ checksum: retried.checksum }]);
      const after = await admin.query<{
        current_user: string;
        lock_timeout: string;
        statement_timeout: string;
      }>(
        `SELECT current_user,
                current_setting('lock_timeout') AS lock_timeout,
                current_setting('statement_timeout') AS statement_timeout`
      );
      expect(after.rows[0]).toEqual({
        current_user: before.rows[0]?.current_user,
        lock_timeout: '5s',
        statement_timeout: before.rows[0]?.statement_timeout,
      });
    } finally {
      await db.drop();
    }
  }, 60_000);

  it('runs a Drizzle non-transactional migration as uts_owner and restores role and timeouts on failure', async () => {
    const db = await TestDatabase.create('template');
    try {
      const migrations = await loadMigrations();
      const admin = await db.connect();
      const before = await admin.query<{ current_user: string; statement_timeout: string }>(
        `SELECT current_user, current_setting('statement_timeout') AS statement_timeout`
      );
      const failing: Migration = {
        name: 'drizzle/9999_concurrent_failure.sql',
        sql: [
          '-- migrator: no-transaction',
          'CREATE TABLE IF NOT EXISTS uts.concurrent_drizzle (id integer);',
          '--> statement-breakpoint',
          'CREATE INDEX CONCURRENTLY IF NOT EXISTS concurrent_drizzle_idx ON uts.concurrent_drizzle (id);',
          '--> statement-breakpoint',
          'SELECT 1 / 0;',
        ].join('\n'),
        checksum: 'c'.repeat(64),
      };
      await expect(applyMigrations(admin, [...migrations, failing])).rejects.toThrow(
        /division by zero/
      );
      const state = await admin.query<{
        table_name: string | null;
        index_name: string | null;
        owner: string;
        recorded: boolean;
      }>(
        `SELECT to_regclass('uts.concurrent_drizzle')::text AS table_name,
                to_regclass('uts.concurrent_drizzle_idx')::text AS index_name,
                (SELECT relowner::regrole::text FROM pg_class
                 WHERE oid = 'uts.concurrent_drizzle'::regclass) AS owner,
                EXISTS (SELECT 1 FROM uts_migrations.applied WHERE name = $1) AS recorded`,
        [failing.name]
      );
      expect(state.rows[0]).toEqual({
        table_name: 'uts.concurrent_drizzle',
        index_name: 'uts.concurrent_drizzle_idx',
        owner: 'uts_owner',
        recorded: false,
      });
      const after = await admin.query<{
        current_user: string;
        lock_timeout: string;
        statement_timeout: string;
      }>(
        `SELECT current_user,
                current_setting('lock_timeout') AS lock_timeout,
                current_setting('statement_timeout') AS statement_timeout`
      );
      expect(after.rows[0]).toEqual({
        current_user: before.rows[0]?.current_user,
        lock_timeout: '5s',
        statement_timeout: before.rows[0]?.statement_timeout,
      });
    } finally {
      await db.drop();
    }
  }, 60_000);
});
