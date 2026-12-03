import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ADMIN_PASSWORD,
  certificates,
  cleanup,
  docker,
  setupScopedLoginSql,
  startPostgres,
  startProxy,
  waitDone,
  type Postgres,
} from './docker';
import { PAIR_SQL, applyBody, migrationSet, type Login } from './fixtures';

/**
 * Scoped-member mode (production's planned login) on Supabase's image: the login
 * `kilo_migration_proxy` acts as `kilo_migration_owner`, a NOLOGIN non-superuser role that owns
 * only what the migrations create, and never as `postgres`. The roles come from
 * sql/setup-scoped-login.sql; each database then gets the grants a reviewed manifest would give.
 */

const IMAGE = process.env.SUPABASE_PG_IMAGE ?? 'supabase/postgres:15.8.1.135';
const PASSWORD = 'sentinel-pw-7f3a-scoped-login-0123456789abcdef';
const LOGIN: Login = {
  user: 'kilo_migration_proxy',
  password: PASSWORD,
  loginMode: 'scoped-member',
  sessionKey: 'label',
};

let db: Postgres;
let databases = 0;

const adminOn = (database: string) =>
  db.session('supabase_admin', ADMIN_PASSWORD, 'test-admin', database);

const loginSession = (label: string, database = 'postgres') =>
  db.session('kilo_migration_proxy', PASSWORD, label, database);

async function createJournal(admin: Client): Promise<void> {
  await admin.query(`CREATE SCHEMA drizzle;
    CREATE TABLE drizzle.__drizzle_migrations (
      id serial PRIMARY KEY, hash text NOT NULL, created_at bigint
    )`);
}

/** Grant app DDL for the fixture only; the journal keeps its original owner. */
async function newDatabase(): Promise<string> {
  databases += 1;
  const name = `scoped_${databases}`;
  const admin = await db.admin();
  await admin.query(`CREATE DATABASE ${name} OWNER postgres`);
  await admin.end();
  const setup = await adminOn(name);
  await createJournal(setup);
  await setup.query(`GRANT USAGE ON SCHEMA drizzle TO kilo_migration_owner;
    GRANT SELECT (hash, created_at), INSERT (hash, created_at)
      ON TABLE drizzle.__drizzle_migrations TO kilo_migration_owner;
    GRANT USAGE ON SEQUENCE drizzle.__drizzle_migrations_id_seq TO kilo_migration_owner`);
  await setup.query('GRANT USAGE, CREATE ON SCHEMA public TO kilo_migration_owner');
  await setup.query('CREATE TABLE public.not_ours (id integer)');
  await setup.query('ALTER TABLE public.not_ours OWNER TO postgres');
  await setup.end();
  return name;
}

async function apply(body: ReturnType<typeof applyBody>) {
  const container = await startProxy();
  expect((await container.call('POST', '/apply', body)).status).toBe(202);
  return { container, status: await waitDone(container) };
}

async function alive(pid: number): Promise<boolean> {
  const admin = await db.admin();
  const result = await admin.query('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [pid]);
  await admin.end();
  return result.rows.length > 0;
}

const one = migrationSet([{ tag: '0001_a', sql: 'SELECT 1;' }]);

beforeAll(async () => {
  certificates();
  db = await startPostgres(IMAGE, 'scoped');
  const admin = await db.admin();
  await createJournal(admin);
  await admin.query(`ALTER SCHEMA drizzle OWNER TO postgres;
    ALTER TABLE drizzle.__drizzle_migrations OWNER TO postgres`);
  await admin.end();
});

afterAll(() => {
  cleanup();
});

describe(`scoped-member mode on ${IMAGE}`, () => {
  it('creates the two roles with sql/setup-scoped-login.sql, never a member of postgres', () => {
    const output = db.psql(
      [
        '-U',
        'postgres',
        '-v',
        'ON_ERROR_STOP=1',
        '-v',
        'block=create',
        '-At',
        '-F',
        '|',
        '-f',
        '-',
      ],
      { MIGRATION_PROXY_DB_PASSWORD: PASSWORD },
      setupScopedLoginSql()
    );
    const lines = output.split('\n').filter(line => line.startsWith('kilo_migration_'));
    expect(lines[0]).toBe('kilo_migration_owner|f|-1|f|f|f|');
    expect(lines[1]).toMatch(
      /^kilo_migration_proxy\|f\|2\|t\|f\|f\|\{role=kilo_migration_owner.*\}$/
    );
    expect(lines[2]).toBe('kilo_migration_owner|kilo_migration_proxy');
    expect(lines).toHaveLength(3);
    expect(output).not.toContain(PASSWORD);
  });

  it('refuses a second create block', () => {
    expect(() =>
      db.psql(
        ['-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-v', 'block=create', '-f', '-'],
        { MIGRATION_PROXY_DB_PASSWORD: PASSWORD },
        setupScopedLoginSql()
      )
    ).toThrow();
  });

  it('acts as kilo_migration_owner, and neither role may become postgres', async () => {
    const client = await loginSession('test-roles');
    const user = async () =>
      (await client.query<{ u: string; s: string }>('SELECT current_user AS u, session_user AS s'))
        .rows[0];
    expect(await user()).toEqual({ u: 'kilo_migration_owner', s: 'kilo_migration_proxy' });
    await client.query('SET ROLE NONE');
    expect((await user())?.u).toBe('kilo_migration_proxy');
    const denied = await client.query('SET ROLE postgres').then(
      () => null,
      (error: { code?: string }) => error.code
    );
    expect(denied).toBe('42501');
    await client.end();
  });

  it('applies as kilo_migration_owner, records the journal, and a retry finds nothing pending', async () => {
    const database = await newDatabase();
    const set = migrationSet([
      {
        tag: '0001_widgets',
        sql: 'CREATE TABLE "widgets" ("id" serial PRIMARY KEY, "x" integer);',
      },
      { tag: '0002_widgets_x', sql: 'CREATE INDEX "widgets_x_idx" ON "widgets" ("x");' },
    ]);
    const { status } = await apply(applyBody(LOGIN, database, set));
    expect(status.failure).toBeNull();
    expect(status.pair?.backendStart).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
    expect(status.applied.map(item => item.tag)).toEqual(['0001_widgets', '0002_widgets_x']);
    expect(status.cleanup).toEqual({ terminated: 0, unexpected: 0 });

    const admin = await adminOn(database);
    const owners = await admin.query<{ name: string; owner: string }>(
      `SELECT c.relname AS name, pg_get_userbyid(c.relowner) AS owner FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relname IN ('widgets', 'widgets_x_idx', '__drizzle_migrations') ORDER BY 1`
    );
    expect(owners.rows).toEqual([
      { name: '__drizzle_migrations', owner: 'supabase_admin' },
      { name: 'widgets', owner: 'kilo_migration_owner' },
      { name: 'widgets_x_idx', owner: 'kilo_migration_owner' },
    ]);
    const rows = await admin.query<{ n: string }>(
      'SELECT count(*) AS n FROM drizzle.__drizzle_migrations'
    );
    expect(rows.rows[0]?.n).toBe('2');
    await admin.end();

    const again = await apply(applyBody(LOGIN, database, set));
    expect(again.status).toMatchObject({ failure: null, pending: [], applied: [] });
  });

  it('reports the scoped login backend start time', async () => {
    const container = await startProxy();
    const response = await container.call('POST', '/sample', {
      sampleId: 'scoped',
      target: { host: 'db.test', port: 5432, database: 'postgres' },
      ...LOGIN,
      recordedPairs: [],
    });
    expect(response.body).toMatchObject({
      result: 'ok',
      pair: {
        backendStart: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/),
      },
    });
  });

  it('cannot change an object it does not own (42501), rolls back, and the corrected set applies', async () => {
    const database = await newDatabase();
    const bad = migrationSet([
      { tag: '0001_ok', sql: 'CREATE TABLE "ok" ("id" integer);', when: 1_960_000_001_000 },
      {
        tag: '0002_foreign',
        sql: 'ALTER TABLE "not_ours" ADD COLUMN "x" integer;',
        when: 1_960_000_002_000,
      },
    ]);
    const failed = await apply(applyBody(LOGIN, database, bad));
    expect(failed.status.failure).toMatchObject({
      code: 'migration_failed',
      sqlstate: '42501',
      migrationTag: '0001_ok',
    });
    expect(failed.status.applied).toEqual([]);

    const good = migrationSet([
      { tag: '0001_ok', sql: 'CREATE TABLE "ok" ("id" integer);', when: 1_960_000_001_000 },
    ]);
    const retried = await apply(applyBody(LOGIN, database, good));
    expect(retried.status.failure).toBeNull();
    expect(retried.status.applied.map(item => item.tag)).toEqual(['0001_ok']);
  });

  it('refuses the postgres login in scoped-member mode: wrong_role', async () => {
    const admin = await db.admin();
    await admin.query(`ALTER ROLE postgres PASSWORD '${PASSWORD}'`);
    await admin.end();
    const database = await newDatabase();
    const { status } = await apply(applyBody({ ...LOGIN, user: 'postgres' }, database, one));
    expect(status.failure).toMatchObject({ code: 'probe_failed', reason: 'wrong_role' });
    expect(status.pair).toBeNull();
  });

  it('refuses the scoped login under member mode, which requires acting as postgres: wrong_role', async () => {
    const database = await newDatabase();
    const { status } = await apply(applyBody({ ...LOGIN, loginMode: 'member' }, database, one));
    expect(status.failure).toMatchObject({ code: 'probe_failed', reason: 'wrong_role' });
  });

  it('refuses the login when its role setting no longer names kilo_migration_owner: wrong_role', async () => {
    const database = await newDatabase();
    const admin = await db.admin();
    await admin.query('ALTER ROLE kilo_migration_proxy RESET role');
    try {
      const { status } = await apply(applyBody(LOGIN, database, one));
      expect(status.failure).toMatchObject({ code: 'probe_failed', reason: 'wrong_role' });
    } finally {
      await admin.query("ALTER ROLE kilo_migration_proxy SET role = 'kilo_migration_owner'");
      await admin.end();
    }
  });

  it('refuses a wrong password: auth_failed', async () => {
    const database = await newDatabase();
    const { status } = await apply(
      applyBody({ ...LOGIN, password: 'wrong-password' }, database, one)
    );
    expect(status.failure).toMatchObject({ code: 'probe_failed', reason: 'auth_failed' });
  });

  it('ends a labelled leftover with a recorded pair and leaves an unlabelled session alone', async () => {
    const database = await newDatabase();
    const leftover = await loginSession('kilo-migration-proxy:lost-run');
    // As the login, as the proxy records its pair; its owner role reads backend_start as null.
    await leftover.query('SET ROLE NONE');
    const pair = (await leftover.query<{ pid: number; backendStart: string }>(PAIR_SQL)).rows[0];
    if (pair === undefined) throw new Error('no pair');
    const { status } = await apply(applyBody(LOGIN, database, one, { recordedPairs: [pair] }));
    expect(status.failure).toBeNull();
    expect(status.cleanup).toEqual({ terminated: 1, unexpected: 0 });
    expect(await alive(pair.pid)).toBe(false);

    const other = await loginSession('psql');
    const { pid } = (await other.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
      .rows[0] ?? {
      pid: 0,
    };
    const next = await apply(applyBody(LOGIN, database, one));
    expect(next.status.failure).toBeNull();
    expect(next.status.cleanup).toEqual({ terminated: 0, unexpected: 1 });
    expect(await alive(pid)).toBe(true);
    await other.end();
  });

  it('fails not_primary on a standby (last: it turns the server into one)', async () => {
    db.exec('touch', '/var/lib/postgresql/data/standby.signal');
    db.exec('chown', 'postgres', '/var/lib/postgresql/data/standby.signal');
    docker('restart', db.name);
    const deadline = Date.now() + 120_000;
    for (;;) {
      try {
        if (db.psql(['-U', 'supabase_admin', '-Atc', 'SELECT pg_is_in_recovery()']) === 't') break;
      } catch {
        // restarting
      }
      if (Date.now() > deadline) throw new Error('timed out waiting for the standby');
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    const { status } = await apply(applyBody(LOGIN, 'postgres', one));
    expect(status.failure).toMatchObject({ code: 'probe_failed', reason: 'not_primary' });
  }, 180_000);
});
