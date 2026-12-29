import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  PgDbMigrationClient,
  buildMigrationConnectionUrl,
  newMigrationRoleName,
  type DbMigrationIssuerConnection,
  type DbMigrationTargetConfig,
} from '../../src/db-migration-leases/postgres';
import { randomPostgresPassword, scramVerifier } from '@kilocode/worker-utils';
import { repoRoot, serviceRoot } from './repo';

/**
 * Production-shaped PostgreSQL integration tests for `setup-lease-issuer-{app,uts}.sql` and
 * `PgDbMigrationClient`.
 *
 * - `DB_MIGRATION_LEASE_PG15_URL`: superuser bootstrap URL on PostgreSQL 15 (matching prod 15.14,
 *   e.g. `POSTGRES_USER=supabase_admin`) — runs the production-shaped `app` fixture (`kilocode_app`
 *   NOLOGIN owner, `kilocode_web` runtime login, `postgres` non-superuser member of `kilocode_app`
 *   with `admin_option = false`).
 * - `DB_MIGRATION_LEASE_PG17_URL`: superuser bootstrap URL on PostgreSQL 17 (e.g.
 *   `POSTGRES_USER=supabase_admin`) — runs BOTH the production-shaped `app` fixture (PG 17 safe)
 *   AND the `uts` fixture (`0000_roles.sql`, `uts_owner`, `INHERIT FALSE`).
 */
const PG15_SUPER_URL = process.env.DB_MIGRATION_LEASE_PG15_URL;
const PG17_SUPER_URL = process.env.DB_MIGRATION_LEASE_PG17_URL;

const NONSUPER_POSTGRES_PASSWORD = randomBytes(24).toString('base64url');
const WEB_RUNTIME_PASSWORD = randomBytes(24).toString('base64url');
const ISSUER_PASSWORD = randomBytes(32).toString('base64url');

function runPsqlFile(
  conn: { host: string; port: number; database: string; user: string; password: string },
  sqlFile: string,
  extraVars: Record<string, string> = {}
): string {
  const args = ['-X', '-v', 'ON_ERROR_STOP=1'];
  for (const [k, v] of Object.entries(extraVars)) {
    args.push('-v', `${k}=${v}`);
  }
  args.push('-f', sqlFile);
  return execFileSync('psql', args, {
    encoding: 'utf8',
    env: {
      ...process.env,
      PGHOST: conn.host,
      PGPORT: String(conn.port),
      PGDATABASE: conn.database,
      PGUSER: conn.user,
      PGPASSWORD: conn.password,
      KILO_LEASE_ISSUER_PASSWORD: ISSUER_PASSWORD,
    },
  });
}

async function withClient<T>(dbUrl: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(50);
  }
  throw new Error('timed out waiting for the expected state');
}

/**
 * Production's cluster has no connectable database besides the current one, so setup fails closed
 * when another database grants CONNECT to PUBLIC. Tests run in a shared cluster, so normalize it
 * first; the disposable-database case below proves the guard still fires.
 */
async function normalizeDatabaseConnects(superHref: string, keepDb: string): Promise<void> {
  await withClient(superHref, async superAdmin => {
    const { rows } = await superAdmin.query<{ datname: string }>(
      `SELECT datname FROM pg_catalog.pg_database
       WHERE NOT datistemplate AND datallowconn AND datname <> $1`,
      [keepDb]
    );
    for (const row of rows) {
      await superAdmin.query(`REVOKE CONNECT ON DATABASE "${row.datname}" FROM PUBLIC`);
    }
  });
}

async function ensureNonSuperPostgres(superHref: string): Promise<void> {
  await withClient(superHref, async superAdmin => {
    const { rows } = await superAdmin.query<{ superuser: boolean; exists: boolean }>(`
      SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') AS exists,
             COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = 'postgres'), false) AS superuser
    `);
    if (rows[0]?.superuser) {
      throw new Error(
        'Bootstrap URL must use a separate superuser (e.g. supabase_admin) so `postgres` is a non-superuser'
      );
    }
    if (!rows[0]?.exists) {
      await superAdmin.query(
        `CREATE ROLE postgres LOGIN NOSUPERUSER CREATEDB CREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${NONSUPER_POSTGRES_PASSWORD}'`
      );
    } else {
      await superAdmin.query(
        `ALTER ROLE postgres LOGIN NOSUPERUSER CREATEDB CREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${NONSUPER_POSTGRES_PASSWORD}'`
      );
    }
    await superAdmin.query('GRANT pg_signal_backend TO postgres');
  });
}

/**
 * Runs the production-shaped `app` fixture on either PG 15 or PG 17:
 * - superuser `supabase_admin` + non-superuser `postgres` (`CREATEROLE`)
 * - `kilocode_app` NOLOGIN owning `drizzle.__drizzle_migrations` (SERIAL), `public` tables,
 *   partitioned table + child partition, view, function, and `web_uts_import` schema + table
 * - `public.microdollar_usage_with_metadata` view owned by `postgres` (must remain untouched)
 * - `kilocode_web` LOGIN with `SET role = kilocode_app`, `SET search_path = public`
 * - `postgres` is a member of `kilocode_app` (`admin_option = false` on PG 15, matching prod!)
 * - fail-closed checks on `-v migration_role`
 * - idempotent setup (run twice) with zero ownership changes to existing app objects
 * - isolation checks proving `kilo_lease_issuer` cannot SELECT app tables, SET ROLE kilocode_app,
 *   or CREATE ROLE directly
 * - issue -> Drizzle-style migration (ALTER existing table, add new partition, ALTER web_* table,
 *   create new table + function, append ledger) -> `kilocode_web` reads & writes the new table and
 *   partition -> drop lease with active sessions -> all objects kept & owned by `kilocode_app`
 * - operator leases: `app-readonly` is read-only (no writes, no DDL, no auth fence, no drizzle
 *   schema, statement timeout applied) and `app-dml` can DML but not DDL/TRUNCATE; default
 *   privileges cover tables created by the migration owner after setup; both drop cleanly
 */
async function runProductionShapedAppFixture(
  superHref: string,
  expectedMajor: 15 | 17
): Promise<void> {
  const superUrl = new URL(superHref);
  const host = superUrl.hostname;
  const port = Number(superUrl.port || '5432');
  const pgClient = new PgDbMigrationClient();

  const dbUrlFor = (user: string, password: string, dbName: string) =>
    `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${dbName}`;
  const psqlConnFor = (dbName: string) => ({
    host,
    port,
    database: dbName,
    user: 'postgres',
    password: NONSUPER_POSTGRES_PASSWORD,
  });
  const issuerConn = (dbName: string): DbMigrationIssuerConnection => ({
    mode: 'direct',
    host,
    port,
    database: dbName,
    user: 'kilo_lease_issuer',
    password: ISSUER_PASSWORD,
  });
  const directTarget = (dbName: string): DbMigrationTargetConfig => ({
    mode: 'direct',
    host,
    port,
    database: dbName,
    user: 'kilo_lease_issuer',
    passwordSecret: 'DB_MIGRATION_ISSUER_APP_PASSWORD',
    sslMode: 'disable',
  });

  await ensureNonSuperPostgres(superHref);
  const dbName = `mig_lease_app_pg${expectedMajor}_test`;
  const freshRole = `fresh_reader_pg${expectedMajor}`;
  const otherNologin = `other_nologin_pg${expectedMajor}`;

  // Bootstrap DB and roles via superuser so on PG 15 `postgres` has `admin_option = false` on
  // `kilocode_app` (matching prod `kilocode_app|postgres|f`), while on PG 17 `postgres` creates
  // `kilocode_app` (or holds `WITH ADMIN TRUE`) as required by PG 16+ CREATEROLE rules.
  await withClient(superHref, async superAdmin => {
    const ver = await superAdmin.query<{ v: number }>(
      "SELECT current_setting('server_version_num')::int AS v"
    );
    expect(Math.floor((ver.rows[0]?.v ?? 0) / 10000)).toBe(expectedMajor);

    await superAdmin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    for (const leftover of [
      'prod_operator_entrypoints_test',
      'mig_lease_app_pg15_test',
      'mig_lease_app_pg17_test',
      'mig_lease_uts_supa_test',
    ]) {
      await superAdmin.query(`DROP DATABASE IF EXISTS ${leftover} WITH (FORCE)`);
    }
    await superAdmin.query(`DROP ROLE IF EXISTS ${freshRole}`);
    await superAdmin.query(`DROP ROLE IF EXISTS ${otherNologin}`);
    await superAdmin.query('DROP ROLE IF EXISTS kilocode_web');
    await superAdmin.query('DROP ROLE IF EXISTS kilocode_app');
    // A cluster that ran an earlier setup iteration still holds the retired shared roles.
    await superAdmin.query('DROP ROLE IF EXISTS kilo_operator_readonly');
    await superAdmin.query('DROP ROLE IF EXISTS kilo_operator_dml');

    const freshReaderPassword = randomBytes(16).toString('base64url');
    await superAdmin.query(`CREATE ROLE ${freshRole} LOGIN PASSWORD '${freshReaderPassword}'`);
    await superAdmin.query(`CREATE ROLE ${otherNologin} NOLOGIN`);
    await superAdmin.query('CREATE ROLE kilocode_app NOLOGIN');
    if (expectedMajor === 15) {
      // Exact prod PG 15.14 state: postgres is member of kilocode_app WITHOUT admin_option.
      await superAdmin.query('GRANT kilocode_app TO postgres');
    } else {
      await superAdmin.query(
        'GRANT kilocode_app TO postgres WITH ADMIN TRUE, INHERIT TRUE, SET TRUE'
      );
    }
    await superAdmin.query(`CREATE ROLE kilocode_web LOGIN PASSWORD '${WEB_RUNTIME_PASSWORD}'`);
    await superAdmin.query('GRANT kilocode_app TO kilocode_web');
    await superAdmin.query("ALTER ROLE kilocode_web SET role = 'kilocode_app'");
    await superAdmin.query('ALTER ROLE kilocode_web SET search_path = public');
    await superAdmin.query(`CREATE DATABASE ${dbName} OWNER postgres`);
  });

  await normalizeDatabaseConnects(superHref, dbName);

  const appPgUrl = dbUrlFor('postgres', NONSUPER_POSTGRES_PASSWORD, dbName);

  // Grant kilocode_app CREATE on DB + public (matching prod schema ACLs), and seed all existing
  // app objects owned by `kilocode_app` plus one `postgres`-owned legacy view (matching prod).
  await withClient(appPgUrl, async admin => {
    const checkSuper = await admin.query<{ is_super: boolean }>(
      'SELECT rolsuper AS is_super FROM pg_roles WHERE rolname = current_user'
    );
    expect(checkSuper.rows[0]?.is_super).toBe(false);

    if (expectedMajor === 15) {
      const am = await admin.query<{ admin_option: boolean }>(`
        SELECT admin_option FROM pg_auth_members
        WHERE roleid = 'kilocode_app'::regrole AND member = 'postgres'::regrole
      `);
      expect(am.rows[0]?.admin_option).toBe(false);
    }

    await admin.query(`GRANT CREATE ON DATABASE ${dbName} TO kilocode_app`);
    await admin.query('GRANT USAGE, CREATE ON SCHEMA public TO kilocode_app');

    await admin.query('SET ROLE kilocode_app');
    await admin.query('CREATE SCHEMA drizzle');
    await admin.query(`
      CREATE TABLE drizzle.__drizzle_migrations (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at bigint
      )
    `);
    await admin.query(
      "INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('baseline_hash', 1)"
    );
    await admin.query(`
      CREATE TABLE public.existing_serial (
        id SERIAL PRIMARY KEY,
        note text NOT NULL
      )
    `);
    await admin.query(`
      CREATE TABLE public.web_browser_authorities (
        id int PRIMARY KEY,
        secret text NOT NULL
      )
    `);
    await admin.query(
      "INSERT INTO public.web_browser_authorities (id, secret) VALUES (1, 'fence')"
    );
    await admin.query(`
      CREATE TABLE public.web_session_revoked_sessions (
        kilo_user_id text PRIMARY KEY,
        revoked_at timestamptz NOT NULL
      )
    `);
    await admin.query(
      "INSERT INTO public.web_session_revoked_sessions (kilo_user_id, revoked_at) VALUES ('victim-1', now())"
    );
    await admin.query(`
      CREATE TABLE public.web_session_signout_attempts (
        kilo_user_id text PRIMARY KEY,
        attempted_at timestamptz NOT NULL
      )
    `);
    await admin.query(
      "INSERT INTO public.web_session_signout_attempts (kilo_user_id, attempted_at) VALUES ('victim-1', now())"
    );
    await admin.query(`
      CREATE TABLE public.play_integrity_decode_budget (
        subject_key text PRIMARY KEY,
        decodes integer NOT NULL
      )
    `);
    await admin.query(
      "INSERT INTO public.play_integrity_decode_budget (subject_key, decodes) VALUES ('subject-1', 100)"
    );
    await admin.query(`
      CREATE TABLE public.existing_partitioned (
        id bigint NOT NULL,
        ts date NOT NULL
      ) PARTITION BY RANGE (ts)
    `);
    await admin.query(`
      CREATE TABLE public.existing_partitioned_2026
        PARTITION OF public.existing_partitioned
        FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')
    `);
    await admin.query(
      'CREATE VIEW public.existing_view AS SELECT id, note FROM public.existing_serial'
    );
    await admin.query(
      'CREATE FUNCTION public.existing_fn(x int) RETURNS int LANGUAGE sql IMMUTABLE AS $$ SELECT x + 1 $$'
    );
    await admin.query('CREATE SCHEMA web_uts_import');
    await admin.query(
      'CREATE TABLE web_uts_import.uts_account_import_outbox (subject_key text PRIMARY KEY)'
    );
    await admin.query("INSERT INTO public.existing_serial (note) VALUES ('seed')");
    await admin.query("INSERT INTO public.existing_partitioned (id, ts) VALUES (1, '2026-06-01')");
    await admin.query(
      "INSERT INTO web_uts_import.uts_account_import_outbox (subject_key) VALUES ('subj-1')"
    );
    await admin.query('RESET ROLE');

    // Prod has one legacy view owned by `postgres`; setup must leave its ownership untouched.
    await admin.query(
      'CREATE VIEW public.microdollar_usage_with_metadata AS SELECT 1::int AS amount'
    );
  });

  // The fixture creates its objects with SET ROLE; the setup and drop path must then work while
  // postgres holds only ADMIN/INHERIT and no SET on the owner role (PG 17).
  if (expectedMajor >= 16) {
    await withClient(superHref, async superAdmin => {
      await superAdmin.query(
        'GRANT kilocode_app TO postgres WITH ADMIN TRUE, INHERIT TRUE, SET FALSE'
      );
    });
  }

  const setupSql = join(serviceRoot, 'sql', 'setup-lease-issuer-app.sql');

  // Fail-closed checks on `-v migration_role` (missing, LOGIN, non-owner, CREATEROLE, CREATEDB).
  expect(() => runPsqlFile(psqlConnFor(dbName), setupSql)).toThrow();
  expect(() =>
    runPsqlFile(psqlConnFor(dbName), setupSql, { migration_role: 'kilocode_web' })
  ).toThrow();
  expect(() =>
    runPsqlFile(psqlConnFor(dbName), setupSql, { migration_role: 'postgres' })
  ).toThrow();
  expect(() =>
    runPsqlFile(psqlConnFor(dbName), setupSql, { migration_role: otherNologin })
  ).toThrow();
  await withClient(superHref, async superAdmin => {
    await superAdmin.query('ALTER ROLE kilocode_app CREATEROLE');
  });
  try {
    expect(() =>
      runPsqlFile(psqlConnFor(dbName), setupSql, { migration_role: 'kilocode_app' })
    ).toThrow();
  } finally {
    await withClient(superHref, async superAdmin => {
      await superAdmin.query('ALTER ROLE kilocode_app NOCREATEROLE');
    });
  }
  await withClient(superHref, async superAdmin => {
    await superAdmin.query('ALTER ROLE kilocode_app CREATEDB');
  });
  try {
    expect(() =>
      runPsqlFile(psqlConnFor(dbName), setupSql, { migration_role: 'kilocode_app' })
    ).toThrow();
  } finally {
    await withClient(superHref, async superAdmin => {
      await superAdmin.query('ALTER ROLE kilocode_app NOCREATEDB');
    });
  }

  // Run setup TWICE with `-v migration_role=kilocode_app` to prove idempotence.
  runPsqlFile(psqlConnFor(dbName), setupSql, { migration_role: 'kilocode_app' });
  runPsqlFile(psqlConnFor(dbName), setupSql, { migration_role: 'kilocode_app' });

  // The issuer has no TEMP privilege, while the migration owner retains it for temp-table DDL.
  await withClient(appPgUrl, async admin => {
    const tempPrivileges = await admin.query<{ issuer: boolean; owner: boolean }>(`
      SELECT pg_catalog.has_database_privilege('kilo_lease_issuer', current_database(), 'TEMP') AS issuer,
             pg_catalog.has_database_privilege('kilocode_app', current_database(), 'TEMP') AS owner
    `);
    expect(tempPrivileges.rows[0]).toEqual({ issuer: false, owner: true });
  });

  // Setup fails closed if the issuer inherits TEMP through a role membership (per-membership
  // INHERIT is available on PostgreSQL 16+).
  if (expectedMajor >= 16) {
    const tempGrantRole = `temp_grant_pg${expectedMajor}`;
    await withClient(appPgUrl, async admin => {
      await admin.query(`DROP ROLE IF EXISTS ${tempGrantRole}`);
      await admin.query(`CREATE ROLE ${tempGrantRole} NOLOGIN`);
      await admin.query(`GRANT TEMP ON DATABASE ${dbName} TO ${tempGrantRole}`);
      await admin.query(`GRANT ${tempGrantRole} TO kilo_lease_issuer WITH INHERIT TRUE`);
    });
    try {
      expect(
        () => runPsqlFile(psqlConnFor(dbName), setupSql, { migration_role: 'kilocode_app' }),
        'issuer TEMP via role'
      ).toThrow(/must not hold TEMP/);
    } finally {
      await withClient(appPgUrl, async admin => {
        await admin.query(`REVOKE ${tempGrantRole} FROM kilo_lease_issuer`);
        await admin.query(`REVOKE TEMP ON DATABASE ${dbName} FROM ${tempGrantRole}`);
        await admin.query(`DROP ROLE ${tempGrantRole}`);
      });
      runPsqlFile(psqlConnFor(dbName), setupSql, { migration_role: 'kilocode_app' });
    }
  }

  // Verify zero ownership changes to existing objects and issuer role hardening.
  await withClient(appPgUrl, async admin => {
    const issuerAttrs = await admin.query<{
      rolcanlogin: boolean;
      rolinherit: boolean;
      rolcreaterole: boolean;
      rolcreatedb: boolean;
      rolconnlimit: number;
      is_member: boolean;
    }>(`
      SELECT rolcanlogin, rolinherit, rolcreaterole, rolcreatedb, rolconnlimit,
             pg_has_role('kilo_lease_issuer', 'kilocode_app', 'MEMBER') AS is_member
      FROM pg_roles WHERE rolname = 'kilo_lease_issuer'
    `);
    expect(issuerAttrs.rows[0]).toEqual({
      rolcanlogin: true,
      rolinherit: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolconnlimit: 6,
      is_member: false,
    });

    const untouchedView = await admin.query<{ owner: string }>(
      "SELECT relowner::regrole::text AS owner FROM pg_class WHERE relname = 'microdollar_usage_with_metadata'"
    );
    expect(untouchedView.rows[0]?.owner).toBe('postgres');

    // Setup accepts a postgres membership with INHERIT FALSE and leaves it exactly there; the
    // operator path must not depend on inherited owner privileges being active between calls.
    if (expectedMajor >= 16) {
      const postgresOptions = await admin.query<{
        admin_option: boolean;
        inherit_option: boolean;
        set_option: boolean;
      }>(`
        SELECT admin_option, inherit_option, set_option
        FROM pg_auth_members
        WHERE roleid = 'kilocode_app'::regrole AND member = 'postgres'::regrole
      `);
      expect(postgresOptions.rows[0]).toEqual({
        admin_option: true,
        inherit_option: true,
        set_option: false,
      });
    }

    // The retired two-phase operator helper must be gone after setup, including on a rerun.
    const retiredHelper = await admin.query<{ count: string }>(`
      SELECT count(*)::text AS count
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'kilo_mig_lease' AND p.proname = 'provision_operator_lease_role'
    `);
    expect(retiredHelper.rows[0]?.count).toBe('0');
  });

  // Verify `kilo_lease_issuer` cannot read/write app tables, SET ROLE kilocode_app, CREATE ROLE,
  // or escalate in-session by calling `provision_lease_role` directly and skipping `finalize_lease_role`.
  const directProvRole = newMigrationRoleName(`9100${expectedMajor}`, 'app');
  const directProvPw = randomPostgresPassword();
  const directProvVerifier = await scramVerifier(directProvPw);
  await withClient(dbUrlFor('kilo_lease_issuer', ISSUER_PASSWORD, dbName), async issuer => {
    await expect(issuer.query('SELECT * FROM public.existing_serial')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(issuer.query('SET ROLE kilocode_app')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(issuer.query('CREATE ROLE sneaky_direct_role LOGIN')).rejects.toMatchObject({
      code: '42501',
    });

    // Direct call to `provision_lease_role` (without `finalize_lease_role`) must NOT give
    // `kilo_lease_issuer` any path to `kilocode_app` or a usable LOGIN role.
    await issuer.query('SELECT kilo_mig_lease.provision_lease_role($1, $2, $3::timestamptz)', [
      directProvRole,
      directProvVerifier,
      new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    ]);
    try {
      await expect(issuer.query('SET ROLE kilocode_app')).rejects.toMatchObject({
        code: '42501',
      });
      await issuer.query(`SET ROLE ${directProvRole}`);
      await expect(issuer.query('SET ROLE kilocode_app')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(issuer.query('SELECT * FROM public.existing_serial')).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await issuer.query('RESET ROLE').catch(() => undefined);
    }
  });
  // Unfinalized provisioned role must NOT accept logins.
  const unfinalizedClient = new pg.Client({
    connectionString: buildMigrationConnectionUrl(
      directTarget(dbName),
      directProvRole,
      directProvPw
    ),
  });
  await expect(unfinalizedClient.connect()).rejects.toMatchObject({ code: '28000' });
  await unfinalizedClient.end().catch(() => undefined);
  // Block the unfinalized role and confirm `finalize_lease_role` refuses to re-enable it, then drop.
  await withClient(dbUrlFor('kilo_lease_issuer', ISSUER_PASSWORD, dbName), async issuer => {
    await issuer.query('SELECT kilo_mig_lease.block_lease($1)', [directProvRole]);
    await expect(
      issuer.query('SELECT kilo_mig_lease.finalize_lease_role($1)', [directProvRole])
    ).rejects.toMatchObject({ code: 'P0001' });
  });
  expect(await pgClient.dropLease(issuerConn(dbName), directProvRole)).toEqual({
    status: 'dropped',
  });

  // `drop_lease` must skip a role-membership `REVOKE` when that membership is already absent:
  // dropping a finalized lease (owner membership present, issuer membership absent) and an
  // unfinalized lease (both memberships absent) emits zero `is not a member of` warnings, and a
  // repeated drop stays a clean `gone`.
  const quietRole = newMigrationRoleName(`4300${expectedMajor}`, 'app');
  expect(
    await pgClient.createLease(issuerConn(dbName), {
      roleName: quietRole,
      passwordVerifier: await scramVerifier(randomPostgresPassword()),
      validUntil: new Date(Date.now() + 15 * 60 * 1000),
      target: 'app',
    })
  ).toEqual({ status: 'ok' });
  const quietUnfinalizedRole = newMigrationRoleName(`4301${expectedMajor}`, 'app');
  const dropNotices: string[] = [];
  await withClient(dbUrlFor('kilo_lease_issuer', ISSUER_PASSWORD, dbName), async issuer => {
    issuer.on('notice', (notice: { message?: string }) => {
      if (notice.message) dropNotices.push(notice.message);
    });
    await issuer.query('SELECT kilo_mig_lease.provision_lease_role($1, $2, $3::timestamptz)', [
      quietUnfinalizedRole,
      await scramVerifier(randomPostgresPassword()),
      new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    ]);
    for (const role of [quietRole, quietUnfinalizedRole]) {
      await issuer.query('SELECT kilo_mig_lease.block_lease($1)', [role]);
      const dropped = await issuer.query<{ status: string }>(
        'SELECT kilo_mig_lease.drop_lease($1) AS status',
        [role]
      );
      expect(dropped.rows).toEqual([{ status: 'dropped' }]);
      const repeated = await issuer.query<{ status: string }>(
        'SELECT kilo_mig_lease.drop_lease($1) AS status',
        [role]
      );
      expect(repeated.rows).toEqual([{ status: 'gone' }]);
    }
  });
  expect(
    dropNotices.filter(message =>
      /is not a member of role|has not been granted membership in role/.test(message)
    )
  ).toEqual([]);

  // Unfinalized roles that stage temp objects: finalization refuses ownership, and drop_lease
  // destroys the staged object instead of reassigning it to kilocode_app.
  const stagedRole = newMigrationRoleName(`4302${expectedMajor}`, 'app');
  const stagedFunction = `staged_fn_${expectedMajor}`;
  await withClient(dbUrlFor('kilo_lease_issuer', ISSUER_PASSWORD, dbName), async issuer => {
    await issuer.query('SELECT kilo_mig_lease.provision_lease_role($1, $2, $3::timestamptz)', [
      stagedRole,
      await scramVerifier(randomPostgresPassword()),
      new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    ]);
    await withClient(appPgUrl, async admin => {
      await admin.query(`GRANT TEMP ON DATABASE ${dbName} TO ${stagedRole}`);
    });
    await issuer.query(`SET ROLE ${stagedRole}`);
    await issuer.query(
      `CREATE FUNCTION pg_temp.${stagedFunction}() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'`
    );
    await issuer.query('RESET ROLE');
    await expect(
      issuer.query('SELECT kilo_mig_lease.finalize_lease_role($1)', [stagedRole])
    ).rejects.toThrow(/owns database objects before finalization/);
    await issuer.query('SELECT kilo_mig_lease.block_lease($1)', [stagedRole]);
    const dropped = await issuer.query<{ status: string }>(
      'SELECT kilo_mig_lease.drop_lease($1) AS status',
      [stagedRole]
    );
    expect(dropped.rows).toEqual([{ status: 'dropped' }]);
    const staged = await issuer.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM pg_catalog.pg_proc WHERE proname = $1',
      [stagedFunction]
    );
    expect(staged.rows[0]?.count).toBe('0');
  });

  // Dropping an unblocked unfinalized role with a staged temp object follows the same path.
  const unblockedStagedRole = newMigrationRoleName(`4303${expectedMajor}`, 'app');
  const unblockedFunction = `unblocked_fn_${expectedMajor}`;
  await withClient(dbUrlFor('kilo_lease_issuer', ISSUER_PASSWORD, dbName), async issuer => {
    await issuer.query('SELECT kilo_mig_lease.provision_lease_role($1, $2, $3::timestamptz)', [
      unblockedStagedRole,
      await scramVerifier(randomPostgresPassword()),
      new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    ]);
    await withClient(appPgUrl, async admin => {
      await admin.query(`GRANT TEMP ON DATABASE ${dbName} TO ${unblockedStagedRole}`);
    });
    await issuer.query(`SET ROLE ${unblockedStagedRole}`);
    await issuer.query(
      `CREATE FUNCTION pg_temp.${unblockedFunction}() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'`
    );
    await issuer.query('RESET ROLE');
    const dropped = await issuer.query<{ status: string }>(
      'SELECT kilo_mig_lease.drop_lease($1) AS status',
      [unblockedStagedRole]
    );
    expect(dropped.rows).toEqual([{ status: 'dropped' }]);
    const staged = await issuer.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM pg_catalog.pg_proc WHERE proname = $1',
      [unblockedFunction]
    );
    expect(staged.rows[0]?.count).toBe('0');
  });

  // A finalized migration lease that owns an extended-statistics object in a temp schema must
  // also be refused instead of reassigning ownership to kilocode_app.
  const statsRole = newMigrationRoleName(`4304${expectedMajor}`, 'app');
  expect(
    await pgClient.createLease(issuerConn(dbName), {
      roleName: statsRole,
      passwordVerifier: await scramVerifier(randomPostgresPassword()),
      validUntil: new Date(Date.now() + 15 * 60 * 1000),
      target: 'app',
    })
  ).toEqual({ status: 'ok' });
  await withClient(appPgUrl, async admin => {
    await admin.query(`GRANT TEMP ON DATABASE ${dbName} TO ${statsRole}`);
  });
  await withClient(superHref, async superAdmin => {
    await superAdmin.query(`GRANT ${statsRole} TO kilo_lease_issuer`);
  });
  const statsName = `lease_stats_${expectedMajor}`;
  await withClient(dbUrlFor('kilo_lease_issuer', ISSUER_PASSWORD, dbName), async issuer => {
    await issuer.query(`SET ROLE ${statsRole}`);
    await issuer.query(`
      CREATE TEMP TABLE lease_stats_source (a int, b int);
      CREATE STATISTICS pg_temp.${statsName} (dependencies)
        ON a, b FROM pg_temp.lease_stats_source;
    `);
    await issuer.query('RESET ROLE');
    await issuer.query('SELECT kilo_mig_lease.block_lease($1)', [statsRole]);
    const kept = await issuer.query<{ status: string }>(
      'SELECT kilo_mig_lease.drop_lease($1) AS status',
      [statsRole]
    );
    expect(kept.rows).toEqual([{ status: 'kept' }]);
    const owners = await issuer.query<{ owner: string; schema: string }>(
      `SELECT st.stxowner::pg_catalog.regrole::text AS owner, n.nspname AS schema
       FROM pg_catalog.pg_statistic_ext st
       JOIN pg_catalog.pg_namespace n ON n.oid = st.stxnamespace
       WHERE st.stxname = $1`,
      [statsName]
    );
    expect(owners.rows).toEqual([{ owner: statsRole, schema: expect.stringMatching(/^pg_temp/) }]);
  });
  await withClient(dbUrlFor('kilo_lease_issuer', ISSUER_PASSWORD, dbName), async issuer => {
    const dropped = await issuer.query<{ status: string }>(
      'SELECT kilo_mig_lease.drop_lease($1) AS status',
      [statsRole]
    );
    expect(dropped.rows).toEqual([{ status: 'dropped' }]);
  });

  // Issue ephemeral migration login via `kilo_lease_issuer`.
  const roleName = newMigrationRoleName(`4200${expectedMajor}`, 'app');
  const password = randomPostgresPassword();
  const verifier = await scramVerifier(password);
  const created = await pgClient.createLease(issuerConn(dbName), {
    roleName,
    passwordVerifier: verifier,
    validUntil: new Date(Date.now() + 15 * 60 * 1000),
    target: 'app',
  });
  expect(created).toEqual({ status: 'ok' });

  const leaseUrl = buildMigrationConnectionUrl(directTarget(dbName), roleName, password);
  const mig1 = new pg.Client({ connectionString: leaseUrl });
  const mig2 = new pg.Client({ connectionString: leaseUrl });
  const mig3 = new pg.Client({ connectionString: leaseUrl });
  await mig1.connect();
  await mig2.connect();
  try {
    await expect(mig3.connect()).rejects.toMatchObject({ code: '53300' });

    const who = await mig1.query<{ session_user: string; current_user: string }>(
      'SELECT session_user, current_user'
    );
    expect(who.rows[0]).toEqual({ session_user: roleName, current_user: 'kilocode_app' });

    // Drizzle-style migration: ALTER existing table, add child partition, ALTER web_* table,
    // create new table + function, and append Drizzle ledger.
    await mig1.query('ALTER TABLE public.existing_serial ADD COLUMN extra text');
    await mig1.query(`
      CREATE TABLE public.existing_partitioned_2027
        PARTITION OF public.existing_partitioned
        FOR VALUES FROM ('2027-01-01') TO ('2028-01-01')
    `);
    await mig1.query('ALTER TABLE web_uts_import.uts_account_import_outbox ADD COLUMN note text');
    await mig1.query(
      'CREATE TABLE public.sample_app_migration (id serial PRIMARY KEY, note text NOT NULL)'
    );
    await mig1.query(
      'CREATE FUNCTION public.lease_created_fn() RETURNS int LANGUAGE sql IMMUTABLE AS $$ SELECT 99 $$'
    );
    await mig1.query(
      "INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('mig2_hash', 2)"
    );

    // Ephemeral login cannot create persistent roles even after RESET ROLE.
    await mig1.query('RESET ROLE');
    await expect(mig1.query('CREATE ROLE should_fail LOGIN')).rejects.toMatchObject({
      code: '42501',
    });

    // Runtime (`kilocode_web`, effective role `kilocode_app`) reads & writes the NEW table and
    // new partition immediately.
    await withClient(dbUrlFor('kilocode_web', WEB_RUNTIME_PASSWORD, dbName), async web => {
      await web.query("INSERT INTO public.sample_app_migration (note) VALUES ('from_web')");
      await web.query("INSERT INTO public.existing_partitioned (id, ts) VALUES (2, '2027-06-01')");
      const rows = await web.query<{ note: string }>(
        'SELECT note FROM public.sample_app_migration'
      );
      expect(rows.rows).toEqual([{ note: 'from_web' }]);
      const fnRes = await web.query<{ v: number }>('SELECT public.lease_created_fn() AS v');
      expect(fnRes.rows[0]?.v).toBe(99);
    });

    // Drop lease while active connections remain open -> sessions terminated, role removed.
    mig1.on('error', () => undefined);
    mig2.on('error', () => undefined);
    expect(await pgClient.dropLease(issuerConn(dbName), roleName)).toEqual({
      status: 'dropped',
    });
    expect(await pgClient.dropLease(issuerConn(dbName), roleName)).toEqual({
      status: 'gone',
    });
  } finally {
    await mig1.end().catch(() => undefined);
    await mig2.end().catch(() => undefined);
    await mig3.end().catch(() => undefined);
  }

  const afterDrop = new pg.Client({ connectionString: leaseUrl });
  await expect(afterDrop.connect()).rejects.toBeDefined();
  await afterDrop.end().catch(() => undefined);

  // Verify ephemeral role gone, all objects kept & owned by `kilocode_app`, fresh role denied
  // EXECUTE on lease-created function, and `kilocode_web` keeps reading/writing the new table.
  await withClient(appPgUrl, async admin => {
    const roleCheck = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [roleName]);
    expect(roleCheck.rowCount).toBe(0);

    const owners = await admin.query<{ name: string; owner: string }>(`
      SELECT n.nspname || '.' || c.relname AS name, c.relowner::regrole::text AS owner
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE (n.nspname = 'drizzle' AND c.relname IN ('__drizzle_migrations', '__drizzle_migrations_id_seq'))
         OR (n.nspname = 'public' AND c.relname IN (
              'existing_serial', 'existing_partitioned', 'existing_partitioned_2026',
              'existing_partitioned_2027', 'existing_view', 'sample_app_migration'
            ))
         OR (n.nspname = 'web_uts_import' AND c.relname = 'uts_account_import_outbox')
      ORDER BY name
    `);
    expect(owners.rows).toHaveLength(9);
    expect(owners.rows.every(r => r.owner === 'kilocode_app')).toBe(true);

    const freshExec = await admin.query<{ can_exec: boolean }>(
      "SELECT has_function_privilege($1, 'public.lease_created_fn()', 'EXECUTE') AS can_exec",
      [freshRole]
    );
    expect(freshExec.rows[0]?.can_exec).toBe(false);

    const migRows = await admin.query<{ hash: string }>(
      'SELECT hash FROM drizzle.__drizzle_migrations ORDER BY id'
    );
    expect(migRows.rows).toEqual([{ hash: 'baseline_hash' }, { hash: 'mig2_hash' }]);
  });

  await withClient(dbUrlFor('kilocode_web', WEB_RUNTIME_PASSWORD, dbName), async web => {
    await web.query("INSERT INTO public.sample_app_migration (note) VALUES ('after_drop')");
    const rows = await web.query<{ note: string }>(
      'SELECT note FROM public.sample_app_migration ORDER BY id'
    );
    expect(rows.rows).toEqual([{ note: 'from_web' }, { note: 'after_drop' }]);
  });

  // The retired shared operator roles must not exist and nothing may recreate them.
  await withClient(appPgUrl, async admin => {
    const roles = await admin.query<{ rolname: string }>(
      `SELECT rolname FROM pg_roles
       WHERE rolname IN ('kilo_operator_readonly', 'kilo_operator_dml')`
    );
    expect(roles.rowCount).toBe(0);
  });

  // Fence objects that exist before any lease, so the restricted-table and view checks below
  // exercise real relations.
  await withClient(appPgUrl, async admin => {
    await admin.query(
      'CREATE TABLE public.web_browser_continuations (id int PRIMARY KEY, secret text)'
    );
    await admin.query(
      'CREATE VIEW public.restricted_view AS SELECT secret FROM public.web_browser_authorities'
    );
  });

  // A PUBLIC privilege reaches every login, including a direct-grant operator login. Setup must
  // fail closed on column grants, table grants on a view, and CREATE on `public`.
  const publicGrants: Array<[string, string, string, string]> = [
    [
      'GRANT SELECT (secret) ON public.web_browser_authorities TO PUBLIC',
      'REVOKE SELECT (secret) ON public.web_browser_authorities FROM PUBLIC',
      'PUBLIC holds column',
      'restricted column',
    ],
    [
      'GRANT UPDATE (note) ON public.existing_serial TO PUBLIC',
      'REVOKE UPDATE (note) ON public.existing_serial FROM PUBLIC',
      'PUBLIC holds column',
      'table column',
    ],
    [
      'GRANT SELECT ON public.restricted_view TO PUBLIC',
      'REVOKE SELECT ON public.restricted_view FROM PUBLIC',
      'PUBLIC holds',
      'view',
    ],
    [
      'GRANT USAGE ON SEQUENCE public.existing_serial_id_seq TO PUBLIC',
      'REVOKE USAGE ON SEQUENCE public.existing_serial_id_seq FROM PUBLIC',
      'PUBLIC holds USAGE on sequence',
      'sequence',
    ],
    [
      'GRANT CREATE ON SCHEMA public TO PUBLIC',
      'REVOKE CREATE ON SCHEMA public FROM PUBLIC',
      'PUBLIC holds CREATE',
      'schema',
    ],
  ];
  for (const [grant, revoke, message, label] of publicGrants) {
    await withClient(appPgUrl, async admin => {
      await admin.query(grant);
    });
    try {
      expect(
        () => runPsqlFile(psqlConnFor(dbName), setupSql, { migration_role: 'kilocode_app' }),
        label
      ).toThrow(new RegExp(message));
    } finally {
      await withClient(appPgUrl, async admin => {
        await admin.query(revoke);
      });
    }
  }

  // A second connectable database that grants CONNECT to PUBLIC would let a login leave objects
  // outside this database's DROP OWNED, so setup must refuse.
  const probeDb = `public_connect_probe_pg${expectedMajor}`;
  await withClient(superHref, async superAdmin => {
    await superAdmin.query(`DROP DATABASE IF EXISTS ${probeDb} WITH (FORCE)`);
    await superAdmin.query(`CREATE DATABASE ${probeDb}`);
  });
  try {
    expect(() =>
      runPsqlFile(psqlConnFor(dbName), setupSql, { migration_role: 'kilocode_app' })
    ).toThrow(/grants CONNECT to PUBLIC/);
  } finally {
    await withClient(superHref, async superAdmin => {
      await superAdmin.query(`DROP DATABASE IF EXISTS ${probeDb} WITH (FORCE)`);
    });
  }

  runPsqlFile(psqlConnFor(dbName), setupSql, { migration_role: 'kilocode_app' });

  // Read-only operator lease: CURRENT_USER is the ephemeral login, temporary objects belong to it,
  // and no DDL or write succeeds even with read-only turned off.
  const roRole = newMigrationRoleName(`7300${expectedMajor}`, 'app-readonly');
  const roPassword = randomPostgresPassword();
  const roCreated = await pgClient.createLease(issuerConn(dbName), {
    roleName: roRole,
    passwordVerifier: await scramVerifier(roPassword),
    validUntil: new Date(Date.now() + 15 * 60 * 1000),
    target: 'app-readonly',
    statementTimeoutMs: 60_000,
  });
  expect(roCreated).toEqual({ status: 'ok' });
  await withClient(appPgUrl, async admin => {
    const membership = await admin.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM pg_auth_members WHERE member = $1::regrole',
      [roRole]
    );
    expect(membership.rows[0]?.count).toBe('0');
    // `kilo_lease_issuer` must never be a member of an operator login.
    const issuerMembership = await admin.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM pg_auth_members
       WHERE roleid = $1::regrole AND member = 'kilo_lease_issuer'::regrole`,
      [roRole]
    );
    expect(issuerMembership.rows[0]?.count).toBe('0');
    if (expectedMajor >= 16) {
      const options = await admin.query<{ inherit_option: boolean; set_option: boolean }>(`
        SELECT inherit_option, set_option FROM pg_auth_members
        WHERE roleid = 'kilocode_app'::regrole AND member = 'postgres'::regrole
      `);
      expect(options.rows[0]).toEqual({ inherit_option: true, set_option: false });
    }
    const attributes = await admin.query<{
      rolcanlogin: boolean;
      rolinherit: boolean;
      rolsuper: boolean;
    }>('SELECT rolcanlogin, rolinherit, rolsuper FROM pg_roles WHERE rolname = $1', [roRole]);
    expect(attributes.rows[0]).toEqual({
      rolcanlogin: true,
      rolinherit: false,
      rolsuper: false,
    });

    const columns = await admin.query<{ any_insert: boolean; any_update: boolean }>(
      `SELECT
         bool_or(pg_catalog.has_any_column_privilege($1::name, c.oid, 'INSERT')) AS any_insert,
         bool_or(pg_catalog.has_any_column_privilege($1::name, c.oid, 'UPDATE')) AS any_update
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`,
      [roRole]
    );
    expect(columns.rows[0]).toEqual({ any_insert: false, any_update: false });

    for (const relation of [
      'public.web_browser_authorities',
      'public.web_browser_continuations',
      'public.web_session_revoked_sessions',
      'public.web_session_signout_attempts',
      'public.play_integrity_decode_budget',
      'public.restricted_view',
      'public.existing_view',
    ]) {
      const { rows } = await admin.query<{ ok: boolean }>(
        `SELECT pg_catalog.has_any_column_privilege($1::name, $2::regclass, 'SELECT') AS ok`,
        [roRole, relation]
      );
      expect(rows[0]?.ok, relation).toBe(false);
      const table = await admin.query<{ ok: boolean }>(
        `SELECT pg_catalog.has_table_privilege($1::name, $2::regclass, 'SELECT') AS ok`,
        [roRole, relation]
      );
      expect(table.rows[0]?.ok, relation).toBe(false);
    }
  });
  const roUrl = buildMigrationConnectionUrl(directTarget(dbName), roRole, roPassword);
  const ro = new pg.Client({ connectionString: roUrl });
  await ro.connect();
  let roLargeObject = 0;
  try {
    const who = await ro.query<{
      session_user: string;
      current_user: string;
      statement_timeout: string;
      read_only: string;
    }>(`
      SELECT session_user, current_user,
             (SELECT setting FROM pg_settings WHERE name = 'statement_timeout') AS statement_timeout,
             (SELECT setting FROM pg_settings WHERE name = 'default_transaction_read_only') AS read_only
    `);
    expect(who.rows[0]).toEqual({
      session_user: roRole,
      current_user: roRole,
      statement_timeout: '60000',
      read_only: 'on',
    });
    expect((await ro.query('SELECT note FROM public.existing_serial')).rows).toEqual([
      { note: 'seed' },
    ]);
    await expect(
      ro.query("INSERT INTO public.existing_serial (note) VALUES ('readonly_write')")
    ).rejects.toMatchObject({ code: '25006' });
    await expect(
      ro.query('SELECT secret FROM public.web_browser_authorities')
    ).rejects.toMatchObject({ code: '42501' });
    for (const table of [
      'public.web_session_revoked_sessions',
      'public.web_session_signout_attempts',
      'public.play_integrity_decode_budget',
    ]) {
      await expect(ro.query(`SELECT * FROM ${table}`)).rejects.toMatchObject({ code: '42501' });
    }
    await expect(ro.query('SELECT * FROM drizzle.__drizzle_migrations')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(ro.query('SET ROLE kilocode_app')).rejects.toMatchObject({ code: '42501' });
    await ro.query('SET default_transaction_read_only = off');
    await expect(ro.query('CREATE ROLE ro_backdoor LOGIN')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(ro.query('CREATE TABLE public.ro_ddl (id int)')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(ro.query('TRUNCATE public.existing_serial')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(
      ro.query("INSERT INTO public.existing_serial (note) VALUES ('readonly_write_2')")
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      ro.query("UPDATE public.existing_serial SET note = 'x' WHERE note = 'seed'")
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      ro.query("DELETE FROM public.existing_serial WHERE note = 'seed'")
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      ro.query("DELETE FROM public.web_session_revoked_sessions WHERE kilo_user_id = 'victim-1'")
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      ro.query(
        "UPDATE public.play_integrity_decode_budget SET decodes = 1 WHERE subject_key = 'subject-1'"
      )
    ).rejects.toMatchObject({ code: '42501' });
    await ro.query('CREATE TEMP TABLE ro_tmp (id int)');
    const tempOwner = await ro.query<{ owner: string }>(
      "SELECT relowner::regrole::text AS owner FROM pg_class WHERE relname = 'ro_tmp'"
    );
    expect(tempOwner.rows[0]?.owner).toBe(roRole);
    roLargeObject = Number(
      (await ro.query<{ oid: number }>('SELECT lo_create(0) AS oid')).rows[0]?.oid
    );
    expect(roLargeObject).toBeGreaterThan(0);
  } finally {
    await ro.end().catch(() => undefined);
  }

  const opRole = newMigrationRoleName(`7301${expectedMajor}`, 'app-dml');
  const opPassword = randomPostgresPassword();
  const opCreated = await pgClient.createLease(issuerConn(dbName), {
    roleName: opRole,
    passwordVerifier: await scramVerifier(opPassword),
    validUntil: new Date(Date.now() + 15 * 60 * 1000),
    target: 'app-dml',
    statementTimeoutMs: 120_000,
  });
  expect(opCreated).toEqual({ status: 'ok' });
  await withClient(appPgUrl, async admin => {
    const membership = await admin.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM pg_auth_members WHERE member = $1::regrole',
      [opRole]
    );
    expect(membership.rows[0]?.count).toBe('0');
    const issuerMembership = await admin.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM pg_auth_members
       WHERE roleid = $1::regrole AND member = 'kilo_lease_issuer'::regrole`,
      [opRole]
    );
    expect(issuerMembership.rows[0]?.count).toBe('0');
    if (expectedMajor >= 16) {
      const options = await admin.query<{ inherit_option: boolean; set_option: boolean }>(`
        SELECT inherit_option, set_option FROM pg_auth_members
        WHERE roleid = 'kilocode_app'::regrole AND member = 'postgres'::regrole
      `);
      expect(options.rows[0]).toEqual({ inherit_option: true, set_option: false });
    }
    const attributes = await admin.query<{ rolinherit: boolean; rolsuper: boolean }>(
      'SELECT rolinherit, rolsuper FROM pg_roles WHERE rolname = $1',
      [opRole]
    );
    expect(attributes.rows[0]).toEqual({ rolinherit: false, rolsuper: false });
    for (const [relation, privilege] of [
      ['public.web_browser_authorities', 'SELECT'],
      ['public.web_browser_authorities', 'INSERT'],
      ['public.web_browser_authorities', 'UPDATE'],
      ['public.web_browser_authorities', 'REFERENCES'],
      ['public.web_browser_continuations', 'SELECT'],
      ['public.web_session_revoked_sessions', 'SELECT'],
      ['public.web_session_revoked_sessions', 'INSERT'],
      ['public.web_session_revoked_sessions', 'UPDATE'],
      ['public.web_session_revoked_sessions', 'DELETE'],
      ['public.web_session_revoked_sessions', 'REFERENCES'],
      ['public.web_session_signout_attempts', 'SELECT'],
      ['public.web_session_signout_attempts', 'INSERT'],
      ['public.web_session_signout_attempts', 'UPDATE'],
      ['public.web_session_signout_attempts', 'DELETE'],
      ['public.web_session_signout_attempts', 'REFERENCES'],
      ['public.play_integrity_decode_budget', 'SELECT'],
      ['public.play_integrity_decode_budget', 'INSERT'],
      ['public.play_integrity_decode_budget', 'UPDATE'],
      ['public.play_integrity_decode_budget', 'DELETE'],
      ['public.play_integrity_decode_budget', 'REFERENCES'],
      ['public.restricted_view', 'SELECT'],
    ] as const) {
      const { rows } = await admin.query<{ column_ok: boolean; table_ok: boolean }>(
        `SELECT CASE
                  WHEN $3 IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
                    THEN pg_catalog.has_any_column_privilege($1::name, $2::regclass, $3)
                  ELSE false
                END AS column_ok,
                pg_catalog.has_table_privilege($1::name, $2::regclass, $3) AS table_ok`,
        [opRole, relation, privilege]
      );
      expect(rows[0]?.column_ok, `${relation} ${privilege} column`).toBe(false);
      expect(rows[0]?.table_ok, `${relation} ${privilege} table`).toBe(false);
    }
  });
  const opUrl = buildMigrationConnectionUrl(directTarget(dbName), opRole, opPassword);
  const op = new pg.Client({ connectionString: opUrl });
  await op.connect();
  try {
    const who = await op.query<{
      session_user: string;
      current_user: string;
      statement_timeout: string;
      read_only: string;
    }>(`
      SELECT session_user, current_user,
             (SELECT setting FROM pg_settings WHERE name = 'statement_timeout') AS statement_timeout,
             (SELECT setting FROM pg_settings WHERE name = 'default_transaction_read_only') AS read_only
    `);
    expect(who.rows[0]).toEqual({
      session_user: opRole,
      current_user: opRole,
      statement_timeout: '120000',
      read_only: 'off',
    });
    const inserted = await op.query<{ id: number; note: string }>(
      "INSERT INTO public.existing_serial (note) VALUES ('op_insert') RETURNING id, note"
    );
    expect(inserted.rows[0]?.note).toBe('op_insert');
    await op.query("UPDATE public.existing_serial SET note = 'op_update' WHERE id = $1", [
      inserted.rows[0]?.id,
    ]);
    expect(
      (
        await op.query<{ note: string }>('SELECT note FROM public.existing_serial WHERE id = $1', [
          inserted.rows[0]?.id,
        ])
      ).rows
    ).toEqual([{ note: 'op_update' }]);
    await op.query('DELETE FROM public.existing_serial WHERE id = $1', [inserted.rows[0]?.id]);
    await expect(op.query('TRUNCATE public.existing_serial')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(op.query('CREATE TABLE public.op_ddl (id int)')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(
      op.query('ALTER TABLE public.existing_serial ADD COLUMN op_ddl text')
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      op.query('SELECT secret FROM public.web_browser_authorities')
    ).rejects.toMatchObject({ code: '42501' });
    for (const table of [
      'public.web_session_revoked_sessions',
      'public.web_session_signout_attempts',
      'public.play_integrity_decode_budget',
    ]) {
      await expect(op.query(`SELECT * FROM ${table}`)).rejects.toMatchObject({ code: '42501' });
      await expect(op.query(`DELETE FROM ${table}`)).rejects.toMatchObject({ code: '42501' });
    }
    await expect(
      op.query(
        "UPDATE public.play_integrity_decode_budget SET decodes = 1 WHERE subject_key = 'subject-1'"
      )
    ).rejects.toMatchObject({ code: '42501' });
    await expect(op.query('SELECT * FROM drizzle.__drizzle_migrations')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(op.query('SET ROLE kilocode_app')).rejects.toMatchObject({ code: '42501' });
    await expect(op.query('CREATE ROLE op_backdoor LOGIN')).rejects.toMatchObject({
      code: '42501',
    });
    await op.query('CREATE TEMP TABLE op_tmp (id int)');
    const tempOwner = await op.query<{ owner: string }>(
      "SELECT relowner::regrole::text AS owner FROM pg_class WHERE relname = 'op_tmp'"
    );
    expect(tempOwner.rows[0]?.owner).toBe(opRole);
    expect(
      Number((await op.query<{ oid: number }>('SELECT lo_create(0) AS oid')).rows[0]?.oid)
    ).toBeGreaterThan(0);
  } finally {
    await op.end().catch(() => undefined);
  }

  // The large object created by the operator login belongs to that login, not to an operator role.
  await withClient(appPgUrl, async admin => {
    const owner = await admin.query<{ owner: string }>(
      'SELECT lomowner::regrole::text AS owner FROM pg_largeobject_metadata WHERE oid = $1',
      [roLargeObject]
    );
    expect(owner.rows[0]?.owner).toBe(roRole);
  });

  // An unclassified table in a protected prefix fails closed before any operator login is created.
  for (const [table, runId] of [
    ['web_session_unclassified_table', '7302'],
    ['play_integrity_unclassified_table', '7303'],
  ] as const) {
    await withClient(dbUrlFor('kilocode_web', WEB_RUNTIME_PASSWORD, dbName), async web => {
      await web.query(`CREATE TABLE public.${table} (id int PRIMARY KEY)`);
    });
    try {
      const blockedRole = newMigrationRoleName(`${runId}${expectedMajor}`, 'app-dml');
      const blocked = await pgClient.createLease(issuerConn(dbName), {
        roleName: blockedRole,
        passwordVerifier: await scramVerifier(randomPostgresPassword()),
        validUntil: new Date(Date.now() + 15 * 60 * 1000),
        target: 'app-dml',
        statementTimeoutMs: 60_000,
      });
      expect(blocked.status, table).toBe('refused');
      await withClient(appPgUrl, async admin => {
        const { rows } = await admin.query<{ exists: boolean }>(
          'SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS exists',
          [blockedRole]
        );
        expect(rows[0]?.exists).toBe(false);
      });
    } finally {
      await withClient(dbUrlFor('kilocode_web', WEB_RUNTIME_PASSWORD, dbName), async web => {
        await web.query(`DROP TABLE IF EXISTS public.${table}`);
      });
    }
  }

  // A table created after finalize is invisible to an existing direct-grant lease, and rerunning
  // setup grants nothing new to it: each operator login's privileges are fixed at finalize.
  await withClient(dbUrlFor('kilocode_web', WEB_RUNTIME_PASSWORD, dbName), async web => {
    await web.query(
      'CREATE TABLE public.default_priv_table (id SERIAL PRIMARY KEY, note text NOT NULL)'
    );
  });
  for (const [label, url] of [
    ['kilo_ro_*', roUrl],
    ['kilo_op_*', opUrl],
  ] as const) {
    for (const phase of ['before', 'after'] as const) {
      if (phase === 'after') {
        runPsqlFile(psqlConnFor(dbName), setupSql, { migration_role: 'kilocode_app' });
      }
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        await expect(
          client.query('SELECT * FROM public.default_priv_table'),
          `${label} ${phase}`
        ).rejects.toMatchObject({ code: '42501' });
      } finally {
        await client.end().catch(() => undefined);
      }
    }
  }

  // A tracked operator login issued before setup granted TEMP directly may not hold it yet.
  // Rerunning setup restores TEMP on tracked operator logins and they can create temp objects.
  await withClient(appPgUrl, async admin => {
    await admin.query(`REVOKE TEMP ON DATABASE ${dbName} FROM ${roRole}`);
    const revoked = await admin.query<{ has_temp: boolean }>(
      "SELECT pg_catalog.has_database_privilege($1::name, current_database(), 'TEMP') AS has_temp",
      [roRole]
    );
    expect(revoked.rows[0]?.has_temp).toBe(false);
  });
  runPsqlFile(psqlConnFor(dbName), setupSql, { migration_role: 'kilocode_app' });
  await withClient(appPgUrl, async admin => {
    const restored = await admin.query<{ role: string; has_temp: boolean }>(
      `SELECT rolname AS role,
              pg_catalog.has_database_privilege(rolname, current_database(), 'TEMP') AS has_temp
       FROM pg_roles
       WHERE rolname IN ($1, $2)`,
      [roRole, opRole]
    );
    expect(restored.rows).toHaveLength(2);
    expect(restored.rows.every(row => row.has_temp)).toBe(true);
  });
  await withClient(roUrl, async ro => {
    await ro.query('SET default_transaction_read_only = off');
    await ro.query('CREATE TEMP TABLE ro_tmp_after_rerun (id int)');
  });

  // An active operator session is terminated on block (before the drop) and its login is removed.
  const roActive = new pg.Client({ connectionString: roUrl });
  await roActive.connect();
  await roActive.query('BEGIN');
  const roActivePid = (await roActive.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
    .rows[0]?.pid;
  expect(roActivePid).toBeDefined();
  let roActiveError: Error | null = null;
  const roActiveWait = Promise.withResolvers<void>();
  roActive.on('error', error => {
    roActiveError = error;
    roActiveWait.resolve();
  });
  roActive.once('end', () => {
    roActiveWait.resolve();
  });
  await withClient(dbUrlFor('kilo_lease_issuer', ISSUER_PASSWORD, dbName), async issuer => {
    await issuer.query('SELECT kilo_mig_lease.block_lease($1)', [roRole]);
  });
  await waitFor(async () => {
    const gone = await withClient(appPgUrl, admin =>
      admin.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM pg_catalog.pg_stat_activity WHERE pid = $1',
        [roActivePid]
      )
    );
    return gone.rows[0]?.count === '0';
  });
  await Promise.race([roActiveWait.promise, sleep(5_000)]);
  expect(roActiveError).not.toBeNull();
  await expect(roActive.query('SELECT 1')).rejects.toBeDefined();
  expect(await pgClient.dropLease(issuerConn(dbName), roRole)).toEqual({ status: 'dropped' });
  await roActive.end().catch(() => undefined);
  expect(await pgClient.dropLease(issuerConn(dbName), opRole)).toEqual({ status: 'dropped' });

  await withClient(appPgUrl, async admin => {
    const roles = await admin.query('SELECT rolname FROM pg_roles WHERE rolname IN ($1, $2)', [
      roRole,
      opRole,
    ]);
    expect(roles.rowCount).toBe(0);
    if (expectedMajor >= 16) {
      const options = await admin.query<{ inherit_option: boolean; set_option: boolean }>(`
        SELECT inherit_option, set_option FROM pg_auth_members
        WHERE roleid = 'kilocode_app'::regrole AND member = 'postgres'::regrole
      `);
      expect(options.rows[0]).toEqual({ inherit_option: true, set_option: false });
    }
    const largeObject = await admin.query('SELECT 1 FROM pg_largeobject_metadata WHERE oid = $1', [
      roLargeObject,
    ]);
    expect(largeObject.rowCount).toBe(0);
    const owner = await admin.query<{ tableowner: string }>(
      "SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'default_priv_table'"
    );
    expect(owner.rows[0]?.tableowner).toBe('kilocode_app');
  });

  // A hostile login can still reach `template1`; an object left there outlives this database's
  // DROP OWNED, so the lease reports `kept` until the object is removed.
  const tmplRole = newMigrationRoleName(`7800${expectedMajor}`, 'app-dml');
  const tmplPassword = randomPostgresPassword();
  const tmplCreated = await pgClient.createLease(issuerConn(dbName), {
    roleName: tmplRole,
    passwordVerifier: await scramVerifier(tmplPassword),
    validUntil: new Date(Date.now() + 10 * 60 * 1000),
    target: 'app-dml',
    statementTimeoutMs: 60_000,
  });
  expect(tmplCreated).toEqual({ status: 'ok' });
  const tmplUrl = new URL(
    buildMigrationConnectionUrl(directTarget(dbName), tmplRole, tmplPassword)
  );
  tmplUrl.pathname = '/template1';
  const template1Client = new pg.Client({ connectionString: tmplUrl.toString() });
  await template1Client.connect();
  const tmplPid = (await template1Client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
    .rows[0]?.pid;
  expect(tmplPid).toBeDefined();
  const tmplLargeObject = Number(
    (await template1Client.query<{ oid: number }>('SELECT lo_create(0) AS oid')).rows[0]?.oid
  );
  expect(tmplLargeObject).toBeGreaterThan(0);
  let tmplTerminated = false;
  template1Client.on('error', () => {
    tmplTerminated = true;
  });
  template1Client.once('end', () => {
    tmplTerminated = true;
  });

  expect(await pgClient.dropLease(issuerConn(dbName), tmplRole)).toMatchObject({ status: 'kept' });
  await waitFor(async () => {
    const session = await withClient(appPgUrl, admin =>
      admin.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM pg_catalog.pg_stat_activity WHERE pid = $1',
        [tmplPid]
      )
    );
    return session.rows[0]?.count === '0';
  });
  expect(tmplTerminated).toBe(true);
  const reconnect = new pg.Client({ connectionString: tmplUrl.toString() });
  const reconnectError = await reconnect.connect().then(
    () => null,
    error => error
  );
  expect(String(reconnectError?.code)).toMatch(/^(28000|28P01)$/);
  await reconnect.end().catch(() => undefined);
  await template1Client.end().catch(() => undefined);

  const template1SuperUrl = new URL(superHref);
  template1SuperUrl.pathname = '/template1';
  await withClient(template1SuperUrl.toString(), async superAdmin => {
    await superAdmin.query('SELECT lo_unlink($1)', [tmplLargeObject]);
    const remaining = await superAdmin.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM pg_largeobject_metadata WHERE oid = $1',
      [tmplLargeObject]
    );
    expect(remaining.rows[0]?.count).toBe('0');
  });
  expect(await pgClient.dropLease(issuerConn(dbName), tmplRole)).toEqual({ status: 'dropped' });

  await withClient(superHref, async superAdmin => {
    await superAdmin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await superAdmin.query(`DROP ROLE IF EXISTS ${freshRole}`);
    await superAdmin.query(`DROP ROLE IF EXISTS ${otherNologin}`);
  });
}

describe.skipIf(!PG15_SUPER_URL)(
  'PostgreSQL 15.14 production-shaped integration: app DB migration leases',
  () => {
    it('app target on PG 15: existing kilocode_app owner, NOCREATEROLE issuer isolation, Drizzle migration, kilocode_web runtime access, clean drop', async () => {
      await runProductionShapedAppFixture(PG15_SUPER_URL!, 15);
    }, 180_000);
  }
);

describe.skipIf(!PG17_SUPER_URL)(
  'PostgreSQL 17 Supabase-shaped integration: app & UTS DB migration leases',
  () => {
    const pgClient = new PgDbMigrationClient();

    it('Stage 2 revokes PUBLIC definer access and refuses any remaining runtime definer grant', async () => {
      const dbName = 'sts_runtime_permissions_test';
      const url = new URL(PG17_SUPER_URL!);
      await withClient(url.href, async admin => {
        await admin.query(`CREATE DATABASE ${dbName}`);
        await admin.query(`
          CREATE ROLE sts_fixture_owner NOLOGIN;
          CREATE ROLE sts_fixture_web LOGIN BYPASSRLS;
          CREATE ROLE sts_fixture_worker LOGIN;
          GRANT sts_fixture_owner TO sts_fixture_web, sts_fixture_worker;
        `);
      });
      try {
        url.pathname = `/${dbName}`;
        await withClient(url.href, async admin => {
          await admin.query(`
            ALTER SCHEMA public OWNER TO sts_fixture_owner;
            CREATE SCHEMA drizzle AUTHORIZATION sts_fixture_owner;
            CREATE SCHEMA web_uts_import AUTHORIZATION sts_fixture_owner;
            CREATE SCHEMA web_uts_authority AUTHORIZATION sts_fixture_owner;
            CREATE SCHEMA web_desktop_auth AUTHORIZATION sts_fixture_owner;
            SET ROLE sts_fixture_owner;
            CREATE TABLE drizzle.__drizzle_migrations (id text);
            CREATE TABLE public.kilocode_users (id text, created_at text, blocked_reason text, personal_account_disabled text);
            CREATE TABLE public.organizations (id text, created_at text, plan text, seat_count text, deleted_at text);
            CREATE TABLE public.organization_memberships (organization_id text, kilo_user_id text);
            CREATE TABLE public.credit_transactions (
              id text, kilo_user_id text, organization_id text, amount_microdollars text,
              created_at text, is_free text, paid_credit_policy text, credit_source text,
              credit_category text, stripe_payment_id text, coinbase_credit_block_id text
            );
            CREATE TABLE public.payment_methods (user_id text, organization_id text, stripe_fingerprint text, deleted_at text);
            CREATE TABLE public.kilo_pass_issuance_items (credit_transaction_id text, kilo_pass_issuance_id text, kind text);
            CREATE TABLE public.kilo_pass_issuances (id text, kilo_pass_subscription_id text);
            CREATE TABLE public.kilo_pass_subscriptions (id text, kilo_user_id text, payment_provider text, status text, created_at text);
            CREATE TABLE public.kilo_pass_org_issuance_snapshots (
              base_credit_transaction_id text, bonus_credit_transaction_id text, allocation_container_organization_id text
            );
            CREATE TABLE public.kilo_pass_org_agreements (
              id text, parent_organization_id text, state text, paid_from text, paid_until text, created_at text
            );
            CREATE TABLE public.kilo_pass_store_purchases (
              id text, kilo_user_id text, environment text, currency text, purchased_at text, amount_charged_minor_units text
            );
            CREATE TABLE public.stripe_dispute_cases (kilo_user_id text, organization_id text);
            CREATE TABLE public.stripe_early_fraud_warning_cases (kilo_user_id text, organization_id text);
            CREATE VIEW public.microdollar_usage_view AS SELECT 1 AS usage;
            CREATE FUNCTION public.fixture_definer() RETURNS integer LANGUAGE sql SECURITY DEFINER AS 'SELECT 1';
            CREATE FUNCTION public.fixture_invoker() RETURNS integer LANGUAGE sql AS 'SELECT 1';
            GRANT TRUNCATE, REFERENCES, TRIGGER ON TABLE public.kilocode_users TO sts_fixture_web;
            REVOKE EXECUTE ON FUNCTION public.fixture_invoker() FROM PUBLIC;
            GRANT EXECUTE ON FUNCTION public.fixture_definer() TO sts_fixture_web;
            RESET ROLE;
            CREATE FUNCTION public.external_definer() RETURNS integer LANGUAGE sql SECURITY DEFINER AS 'SELECT 1';
            REVOKE EXECUTE ON FUNCTION public.external_definer() FROM PUBLIC;
            GRANT EXECUTE ON FUNCTION public.external_definer() TO sts_fixture_web;
          `);

          const cutover = (attestPoolRecycle = true) =>
            runPsqlFile(
              {
                host: url.hostname,
                port: Number(url.port || '5432'),
                database: dbName,
                user: decodeURIComponent(url.username),
                password: decodeURIComponent(url.password),
              },
              join(serviceRoot, 'sql', 'harden-runtime-db-roles.sql'),
              {
                owner_role: 'sts_fixture_owner',
                web_role: 'sts_fixture_web',
                worker_role: 'sts_fixture_worker',
                readonly_role: 'sts_fixture_reader',
                apply_runtime_strip: 'true',
                runtime_ddl_relocated: 'true',
                ...(attestPoolRecycle ? { pool_recycle_attested: 'true' } : {}),
              }
            );
          // A certified Stage 2 must drain the pooled sessions or attest the pool recycle.
          expect(() => cutover(false)).toThrow(
            /certified Stage 2 requires terminate_runtime_sessions=true/
          );
          // A PUBLIC default ACL reaches the reporting login on every future table.
          await admin.query(
            'ALTER DEFAULT PRIVILEGES FOR ROLE sts_fixture_owner IN SCHEMA public GRANT SELECT ON TABLES TO PUBLIC'
          );
          expect(cutover).toThrow(/or PUBLIC appears in .* default ACL/);
          await admin.query(
            'ALTER DEFAULT PRIVILEGES FOR ROLE sts_fixture_owner IN SCHEMA public REVOKE SELECT ON TABLES FROM PUBLIC'
          );
          expect(cutover).toThrow(
            /runtime role sts_fixture_web can execute SECURITY DEFINER routine public\.external_definer/
          );
          await admin.query(
            'REVOKE EXECUTE ON FUNCTION public.external_definer() FROM sts_fixture_web'
          );
          expect(cutover).toThrow(/runtime role sts_fixture_web holds privileged role attributes/);
          await admin.query('ALTER ROLE sts_fixture_web NOBYPASSRLS');
          // Any surviving membership is an unverified privilege path for a stripped login.
          await admin.query('CREATE ROLE sts_fixture_extra NOLOGIN');
          await admin.query('GRANT sts_fixture_extra TO sts_fixture_worker');
          expect(cutover).toThrow(/sts_fixture_worker still holds 1 role membership/);
          await admin.query('REVOKE sts_fixture_extra FROM sts_fixture_worker');
          await admin.query('DROP ROLE sts_fixture_extra');
          // Only the three read-only pgsodium metadata readers are pinned: a PUBLIC-callable
          // write-capable pgsodium SECURITY DEFINER helper must fail the hardening closed
          // (read-only roles can override USERSET `default_transaction_read_only` on the
          // primary database), until the platform owner revokes PUBLIC EXECUTE on it.
          await admin.query('CREATE SCHEMA pgsodium');
          await admin.query('GRANT USAGE ON SCHEMA pgsodium TO PUBLIC');
          await admin.query(
            'CREATE FUNCTION pgsodium.update_mask(oid, boolean) RETURNS boolean LANGUAGE sql SECURITY DEFINER AS $$ SELECT true $$'
          );
          expect(cutover).toThrow(/pgsodium\.update_mask\(oid,\s*boolean\)/);
          await admin.query('DROP FUNCTION pgsodium.update_mask(oid, boolean)');
          await admin.query('DROP SCHEMA pgsodium');

          // A type or domain is DDL authority too, though it is no relation, schema or routine.
          await admin.query(`
            CREATE DOMAIN public.fixture_domain AS text;
            ALTER DOMAIN public.fixture_domain OWNER TO sts_fixture_web;
          `);
          expect(cutover).toThrow(/sts_fixture_web still owns \d+ database object/);
          await admin.query('DROP DOMAIN public.fixture_domain');

          await admin.query('CREATE SCHEMA pgboss; GRANT CREATE ON SCHEMA pgboss TO PUBLIC');
          expect(cutover).toThrow(/has CREATE on schema pgboss inherited from PUBLIC/);

          // PUBLIC would fail the reporting-role check before reaching Stage 2. Grant to the
          // implicit database-owner role to exercise Stage 2's check on the runtime login only.
          await admin.query(`
            REVOKE CREATE ON SCHEMA pgboss FROM PUBLIC;
            ALTER DATABASE ${dbName} OWNER TO sts_fixture_web;
            GRANT CREATE ON SCHEMA pgboss TO pg_database_owner;
          `);
          expect(cutover).toThrow(/sts_fixture_web still holds CREATE on schema pgboss/);

          await admin.query(`
            REVOKE CREATE ON SCHEMA pgboss FROM pg_database_owner;
            ALTER DATABASE ${dbName} OWNER TO CURRENT_USER;
            GRANT CREATE ON SCHEMA pgboss TO sts_fixture_web;
          `);
          cutover();

          const { rows } = await admin.query(`
            SELECT rolname,
                   has_function_privilege(oid, 'public.fixture_invoker()', 'EXECUTE') AS invoker,
                   has_function_privilege(oid, 'public.fixture_definer()', 'EXECUTE') AS definer
            FROM pg_roles WHERE rolname IN ('sts_fixture_web', 'sts_fixture_worker')
            ORDER BY rolname
          `);
          expect(rows).toEqual([
            { rolname: 'sts_fixture_web', invoker: true, definer: false },
            { rolname: 'sts_fixture_worker', invoker: true, definer: false },
          ]);
          // The direct excess privileges granted in the fixture do not survive the strip,
          // and neither runtime login keeps any role membership.
          const excess = await admin.query(`
            SELECT rolname,
                   has_table_privilege(oid, 'public.kilocode_users', 'TRUNCATE') AS truncate,
                   has_table_privilege(oid, 'public.kilocode_users', 'REFERENCES') AS refs,
                   has_table_privilege(oid, 'public.kilocode_users', 'TRIGGER') AS trigger,
                   has_schema_privilege(oid, 'pgboss', 'CREATE') AS pgboss_create,
                   (SELECT count(*)::int FROM pg_auth_members WHERE member = pg_roles.oid) AS memberships
            FROM pg_roles WHERE rolname IN ('sts_fixture_web', 'sts_fixture_worker')
            ORDER BY rolname
          `);
          expect(excess.rows).toEqual([
            {
              rolname: 'sts_fixture_web',
              truncate: false,
              refs: false,
              trigger: false,
              pgboss_create: false,
              memberships: 0,
            },
            {
              rolname: 'sts_fixture_worker',
              truncate: false,
              refs: false,
              trigger: false,
              pgboss_create: false,
              memberships: 0,
            },
          ]);
        });
      } finally {
        await withClient(PG17_SUPER_URL!, async admin => {
          await admin.query(`DROP DATABASE ${dbName} WITH (FORCE)`);
          await admin.query(
            'DROP ROLE IF EXISTS sts_fixture_reader, sts_fixture_web, sts_fixture_worker, sts_fixture_extra, sts_fixture_owner'
          );
        });
      }
    }, 120_000);

    function pg17Parts() {
      const u = new URL(PG17_SUPER_URL!);
      return { host: u.hostname, port: Number(u.port || '5432') };
    }

    function nonSuperPostgresUrl(dbName: string): string {
      const { host, port } = pg17Parts();
      return `postgresql://postgres:${encodeURIComponent(NONSUPER_POSTGRES_PASSWORD)}@${host}:${port}/${dbName}`;
    }

    function nonSuperPsqlConn(dbName: string) {
      const { host, port } = pg17Parts();
      return {
        host,
        port,
        database: dbName,
        user: 'postgres',
        password: NONSUPER_POSTGRES_PASSWORD,
      };
    }

    function issuerConnection(
      dbName: string
    ): Extract<DbMigrationIssuerConnection, { mode: 'direct' }> {
      const { host, port } = pg17Parts();
      return {
        mode: 'direct',
        host,
        port,
        database: dbName,
        user: 'kilo_lease_issuer',
        password: ISSUER_PASSWORD,
      };
    }

    function directTarget(dbName: string): DbMigrationTargetConfig {
      const { host, port } = pg17Parts();
      return {
        mode: 'direct',
        host,
        port,
        database: dbName,
        user: 'kilo_lease_issuer',
        passwordSecret: 'DB_MIGRATION_ISSUER_APP_PASSWORD',
        sslMode: 'disable',
      };
    }

    it('app target on PG 17: existing kilocode_app owner, NOCREATEROLE issuer isolation, Drizzle migration, kilocode_web runtime access, clean drop', async () => {
      await runProductionShapedAppFixture(PG17_SUPER_URL!, 17);
    }, 180_000);

    it('app target on PG 17 with postgres holding ADMIN TRUE, INHERIT FALSE, SET FALSE: setup, app-readonly and app-dml issuance, and operator and migration drops all preserve the membership options', async () => {
      await ensureNonSuperPostgres(PG17_SUPER_URL!);
      const dbName = 'mig_lease_operator_inherit_false_pg17_test';
      const superDbUrl = new URL(PG17_SUPER_URL!);
      superDbUrl.pathname = `/${dbName}`;

      await withClient(PG17_SUPER_URL!, async superAdmin => {
        await superAdmin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
        // `kilocode_web` carries `SET role = kilocode_app`, so it must go first.
        await superAdmin.query('DROP ROLE IF EXISTS kilocode_web');
        await superAdmin.query('DROP ROLE IF EXISTS kilocode_app');
        await superAdmin.query('CREATE ROLE kilocode_app NOLOGIN');
        // The authority the review proved production can hold: admin without inherited use and
        // without SET ROLE on the owner.
        await superAdmin.query(
          'GRANT kilocode_app TO postgres WITH ADMIN TRUE, INHERIT FALSE, SET FALSE'
        );
        await superAdmin.query(`CREATE DATABASE ${dbName} OWNER postgres`);
      });
      await normalizeDatabaseConnects(PG17_SUPER_URL!, dbName);

      // Create the app owner's objects as the superuser with SET ROLE: `postgres` may not SET ROLE.
      // The `drizzle` schema stays owned by `postgres` so its PUBLIC revoke needs no inherited
      // owner privileges; only the ledger table belongs to `kilocode_app`.
      await withClient(superDbUrl.toString(), async superAdmin => {
        await superAdmin.query(`GRANT CREATE ON DATABASE ${dbName} TO kilocode_app`);
        await superAdmin.query('GRANT USAGE, CREATE ON SCHEMA public TO kilocode_app');
        await superAdmin.query('CREATE SCHEMA drizzle AUTHORIZATION postgres');
        await superAdmin.query('GRANT USAGE, CREATE ON SCHEMA drizzle TO kilocode_app');
        await superAdmin.query('SET ROLE kilocode_app');
        await superAdmin.query(`
          CREATE TABLE drizzle.__drizzle_migrations (
            id SERIAL PRIMARY KEY,
            hash text NOT NULL,
            created_at bigint
          )
        `);
        await superAdmin.query(
          'CREATE TABLE public.inherit_false_serial (id SERIAL PRIMARY KEY, note text NOT NULL)'
        );
        await superAdmin.query("INSERT INTO public.inherit_false_serial (note) VALUES ('seed')");
        await superAdmin.query('RESET ROLE');
      });

      const setupSql = join(serviceRoot, 'sql', 'setup-lease-issuer-app.sql');
      runPsqlFile(nonSuperPsqlConn(dbName), setupSql, { migration_role: 'kilocode_app' });
      runPsqlFile(nonSuperPsqlConn(dbName), setupSql, { migration_role: 'kilocode_app' });

      const expectOptions = async () => {
        await withClient(nonSuperPostgresUrl(dbName), async admin => {
          const { rows } = await admin.query<{
            grantor: string;
            admin_option: boolean;
            inherit_option: boolean;
            set_option: boolean;
          }>(`
            SELECT grantor::regrole::text AS grantor,
                   admin_option, inherit_option, set_option
            FROM pg_auth_members
            WHERE roleid = 'kilocode_app'::regrole AND member = 'postgres'::regrole
          `);
          // Exactly the bootstrap grant remains: no self-granted `postgres -> postgres` row.
          expect(rows).toHaveLength(1);
          expect(rows[0]).toMatchObject({
            admin_option: true,
            inherit_option: false,
            set_option: false,
          });
          expect(rows[0]?.grantor).not.toBe('postgres');
          const effective = await admin.query<{ has_set: boolean; has_usage: boolean }>(
            "SELECT pg_has_role('postgres', 'kilocode_app', 'SET') AS has_set, pg_has_role('postgres', 'kilocode_app', 'USAGE') AS has_usage"
          );
          expect(effective.rows[0]).toEqual({ has_set: false, has_usage: false });
        });
      };
      await expectOptions();

      const roRole = newMigrationRoleName('990017', 'app-readonly');
      const roPassword = randomPostgresPassword();
      expect(
        await pgClient.createLease(issuerConnection(dbName), {
          roleName: roRole,
          passwordVerifier: await scramVerifier(roPassword),
          validUntil: new Date(Date.now() + 15 * 60 * 1000),
          target: 'app-readonly',
          statementTimeoutMs: 60_000,
        })
      ).toEqual({ status: 'ok' });
      await expectOptions();
      await withClient(
        buildMigrationConnectionUrl(directTarget(dbName), roRole, roPassword),
        async ro => {
          expect(
            (await ro.query<{ note: string }>('SELECT note FROM public.inherit_false_serial')).rows
          ).toEqual([{ note: 'seed' }]);
        }
      );

      const opRole = newMigrationRoleName('990117', 'app-dml');
      const opPassword = randomPostgresPassword();
      expect(
        await pgClient.createLease(issuerConnection(dbName), {
          roleName: opRole,
          passwordVerifier: await scramVerifier(opPassword),
          validUntil: new Date(Date.now() + 15 * 60 * 1000),
          target: 'app-dml',
          statementTimeoutMs: 120_000,
        })
      ).toEqual({ status: 'ok' });
      await expectOptions();
      await withClient(
        buildMigrationConnectionUrl(directTarget(dbName), opRole, opPassword),
        async op => {
          await op.query("INSERT INTO public.inherit_false_serial (note) VALUES ('op')");
          expect(
            (await op.query<{ note: string }>('SELECT note FROM public.inherit_false_serial')).rows
              .length
          ).toBe(2);
        }
      );

      // The issuer is never a member of an operator login.
      await withClient(nonSuperPostgresUrl(dbName), async admin => {
        for (const role of [roRole, opRole]) {
          const { rows } = await admin.query<{ member: boolean }>(
            "SELECT pg_has_role('kilo_lease_issuer', $1::regrole, 'MEMBER') AS member",
            [role]
          );
          expect(rows[0]?.member).toBe(false);
        }
      });

      expect(await pgClient.dropLease(issuerConnection(dbName), roRole)).toEqual({
        status: 'dropped',
      });
      expect(await pgClient.dropLease(issuerConnection(dbName), opRole)).toEqual({
        status: 'dropped',
      });
      await expectOptions();

      // A migration lease takes the `REASSIGN OWNED` drop path, which also needs USAGE and SET on
      // `kilocode_app` for the length of the statement only.
      const migRole = newMigrationRoleName('990217', 'app');
      expect(
        await pgClient.createLease(issuerConnection(dbName), {
          roleName: migRole,
          passwordVerifier: await scramVerifier(randomPostgresPassword()),
          validUntil: new Date(Date.now() + 15 * 60 * 1000),
          target: 'app',
        })
      ).toEqual({ status: 'ok' });
      await expectOptions();
      expect(await pgClient.dropLease(issuerConnection(dbName), migRole)).toEqual({
        status: 'dropped',
      });
      await expectOptions();

      await withClient(nonSuperPostgresUrl(dbName), async admin => {
        const { rows } = await admin.query<{ rolname: string }>(
          'SELECT rolname FROM pg_roles WHERE rolname IN ($1, $2, $3)',
          [roRole, opRole, migRole]
        );
        expect(rows).toEqual([]);
      });

      await withClient(PG17_SUPER_URL!, async superAdmin => {
        await superAdmin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      });
    }, 120_000);

    it('uts target on PG 17: upgrades issuer privileges, preserves lease DDL and ledger writes, and drops expired leases', async () => {
      await ensureNonSuperPostgres(PG17_SUPER_URL!);
      const dbName = 'mig_lease_uts_supa_test';
      await withClient(PG17_SUPER_URL!, async superAdmin => {
        await superAdmin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
        await superAdmin.query(`CREATE DATABASE ${dbName} OWNER postgres`);
      });
      const utsPgUrl = nonSuperPostgresUrl(dbName);

      // Apply the real UTS 0000_roles.sql as non-superuser `postgres` (sets INHERIT FALSE, SET TRUE
      // on uts_owner for postgres), then create schema `uts` owned by `uts_owner`.
      const rolesSql = join(repoRoot, 'services', 'uts', 'migrations', '0000_roles.sql');
      runPsqlFile(nonSuperPsqlConn(dbName), rolesSql);
      await withClient(utsPgUrl, async admin => {
        await admin.query('CREATE SCHEMA IF NOT EXISTS uts AUTHORIZATION uts_owner');
      });

      // Re-running setup must also remove the privileges assigned by the old UTS setup.
      const setupSql = join(serviceRoot, 'sql', 'setup-lease-issuer-uts.sql');
      const setup = () => runPsqlFile(nonSuperPsqlConn(dbName), setupSql);
      await withClient(PG17_SUPER_URL!, async superAdmin => {
        await superAdmin.query('ALTER ROLE uts_owner BYPASSRLS');
        try {
          expect(setup).toThrow(/uts_owner must be NOLOGIN/);
        } finally {
          await superAdmin.query('ALTER ROLE uts_owner NOBYPASSRLS');
        }
      });
      await withClient(utsPgUrl, async admin => {
        await admin.query(`
          CREATE TABLE public.lease_acl_fixture (private_data text);
          CREATE SEQUENCE public.lease_sequence_fixture;
          GRANT SELECT (private_data) ON public.lease_acl_fixture TO PUBLIC;
        `);
        try {
          expect(setup).toThrow(/PUBLIC holds column privilege/);
          await admin.query('REVOKE SELECT (private_data) ON public.lease_acl_fixture FROM PUBLIC');
          await admin.query('GRANT USAGE ON SEQUENCE public.lease_sequence_fixture TO PUBLIC');
          expect(setup).toThrow(/PUBLIC holds sequence privilege/);
        } finally {
          await admin.query(
            'DROP TABLE public.lease_acl_fixture; DROP SEQUENCE public.lease_sequence_fixture'
          );
        }
      });
      setup();
      const untrackedRole = newMigrationRoleName('420001', 'uts');
      await withClient(utsPgUrl, async admin => {
        await admin.query('ALTER ROLE kilo_lease_issuer CREATEROLE');
        await admin.query(
          'GRANT uts_owner TO kilo_lease_issuer WITH ADMIN TRUE, INHERIT FALSE, SET FALSE'
        );
        await admin.query(`CREATE ROLE ${untrackedRole} NOLOGIN`);
      });
      runPsqlFile(nonSuperPsqlConn(dbName), setupSql);

      // Confirm postgres holds uts_owner with INHERIT FALSE (has_usage = false) before lease.
      await withClient(utsPgUrl, async admin => {
        const check = await admin.query<{ has_usage: boolean; has_set: boolean }>(
          "SELECT pg_has_role('postgres', 'uts_owner', 'USAGE') AS has_usage, pg_has_role('postgres', 'uts_owner', 'SET') AS has_set"
        );
        expect(check.rows[0]).toEqual({ has_usage: false, has_set: true });
      });

      const roleName = newMigrationRoleName('420002', 'uts');
      const password = randomPostgresPassword();
      const verifier = await scramVerifier(password);
      const issuer = issuerConnection(dbName);
      const issuerUrl = buildMigrationConnectionUrl(
        directTarget(dbName),
        issuer.user,
        issuer.password
      );
      try {
        await withClient(issuerUrl, async client => {
          const membership = await client.query<{ member: boolean }>(
            "SELECT pg_has_role(current_user, 'uts_owner', 'MEMBER') AS member"
          );
          expect(membership.rows).toEqual([{ member: false }]);
          await expect(client.query('SET ROLE uts_owner')).rejects.toMatchObject({
            code: '42501',
          });
          await client.query('BEGIN');
          try {
            await expect(
              client.query('CREATE ROLE uts_issuer_arbitrary_test')
            ).rejects.toMatchObject({ code: '42501' });
          } finally {
            await client.query('ROLLBACK');
          }
          await expect(
            client.query('SELECT kilo_mig_lease.block_lease($1)', [untrackedRole])
          ).rejects.toThrow('is not a tracked UTS migration lease');
          await expect(
            client.query('SELECT kilo_mig_lease.drop_lease($1)', [untrackedRole])
          ).rejects.toThrow('is not a tracked UTS migration lease');

          const create = 'SELECT kilo_mig_lease.create_lease($1, $2, $3::timestamptz)';
          const inBounds = new Date(Date.now() + 60_000);
          await expect(client.query(create, ['invalid_name', verifier, inBounds])).rejects.toThrow(
            'invalid migration lease username'
          );
          await expect(
            client.query(create, [roleName, 'not-a-verifier', inBounds])
          ).rejects.toThrow('requires a SCRAM-SHA-256 password verifier');
          await expect(
            client.query(create, [roleName, verifier, new Date(Date.now() + 36 * 60_000)])
          ).rejects.toThrow('valid_until is outside allowed migration lease bounds');
        });
      } finally {
        await withClient(utsPgUrl, async admin => {
          await admin.query(`DROP ROLE IF EXISTS ${untrackedRole}`);
        });
      }

      const created = await pgClient.createLease(issuer, {
        roleName,
        passwordVerifier: verifier,
        validUntil: new Date(Date.now() + 3_000),
        target: 'uts',
      });
      expect(created).toEqual({ status: 'ok' });

      const leaseUrl = buildMigrationConnectionUrl(directTarget(dbName), roleName, password);
      const utsMig = new pg.Client({ connectionString: leaseUrl });
      await utsMig.connect();
      try {
        // NOINHERIT: cannot create in `uts` before SET LOCAL ROLE uts_owner.
        await expect(utsMig.query('CREATE TABLE uts.should_fail (id int)')).rejects.toMatchObject({
          code: '42501',
        });

        // Exact UTS migrator.ts flow.
        await utsMig.query('BEGIN');
        await utsMig.query('SET LOCAL ROLE uts_owner');
        await utsMig.query('CREATE TABLE uts.sample_uts_migration (id int PRIMARY KEY)');
        await utsMig.query('RESET ROLE');
        await utsMig.query(
          "INSERT INTO uts_migrations.applied (name, checksum) VALUES ('drizzle/9999_test.sql', 'deadbeef')"
        );
        await utsMig.query('COMMIT');

        // Ephemeral login is NOCREATEROLE.
        await expect(utsMig.query('CREATE ROLE backdoor_login LOGIN')).rejects.toMatchObject({
          code: '42501',
        });

        // Put the lease in the state left by a committed block, but retain an unsignalable backend.
        await withClient(PG17_SUPER_URL!, async superAdmin => {
          await superAdmin.query(
            `ALTER ROLE ${roleName} NOLOGIN; REVOKE pg_signal_backend FROM postgres`
          );
          try {
            await withClient(issuerUrl, async client => {
              const { rows } = await client.query(
                'SELECT kilo_mig_lease.drop_lease($1) AS status',
                [roleName]
              );
              expect(rows).toEqual([{ status: 'kept' }]);
            });
            expect((await utsMig.query('SELECT 1 AS alive')).rows).toEqual([{ alive: 1 }]);
          } finally {
            await superAdmin.query(
              `GRANT pg_signal_backend TO postgres; ALTER ROLE ${roleName} LOGIN`
            );
          }
        });
      } finally {
        await utsMig.end().catch(() => undefined);
      }

      // Wait past PostgreSQL's own wall-clock VALID UNTIL (server-side expiry cannot be faked).
      await sleep(3_500);
      const expiredClient = new pg.Client({ connectionString: leaseUrl });
      await expect(expiredClient.connect()).rejects.toMatchObject({ code: '28P01' });
      await expiredClient.end().catch(() => undefined);

      expect(await pgClient.dropLease(issuerConnection(dbName), roleName)).toEqual({
        status: 'dropped',
      });

      // Verify role dropped, migrated table & ledger preserved, AND postgres still has INHERIT FALSE on uts_owner.
      await withClient(utsPgUrl, async admin => {
        const roleCheck = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [
          roleName,
        ]);
        expect(roleCheck.rowCount).toBe(0);

        const usageAfter = await admin.query<{ has_usage: boolean; has_set: boolean }>(
          "SELECT pg_has_role('postgres', 'uts_owner', 'USAGE') AS has_usage, pg_has_role('postgres', 'uts_owner', 'SET') AS has_set"
        );
        expect(usageAfter.rows[0]).toEqual({ has_usage: false, has_set: true });

        const ledger = await admin.query<{ name: string; checksum: string }>(
          'SELECT name, checksum FROM uts_migrations.applied'
        );
        expect(ledger.rows).toEqual([{ name: 'drizzle/9999_test.sql', checksum: 'deadbeef' }]);

        const owner = await admin.query<{ tableowner: string }>(
          "SELECT tableowner FROM pg_tables WHERE schemaname = 'uts' AND tablename = 'sample_uts_migration'"
        );
        expect(owner.rows[0]?.tableowner).toBe('uts_owner');
      });

      await withClient(PG17_SUPER_URL!, async superAdmin => {
        await superAdmin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      });
    }, 120_000);
  }
);
