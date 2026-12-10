import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { serviceRoot } from './repo';

/**
 * Production-shaped PostgreSQL integration tests for `setup-internal-read-proxy.sql`.
 * Runs on both PostgreSQL 15 (matching prod 15.14) and PostgreSQL 17 using the same bootstrap URLs
 * as `db-migration-lease-pg17.test.ts` (`DB_MIGRATION_LEASE_PG15_URL`, `DB_MIGRATION_LEASE_PG17_URL`).
 */
const PG15_SUPER_URL = process.env.DB_MIGRATION_LEASE_PG15_URL;
const PG17_SUPER_URL = process.env.DB_MIGRATION_LEASE_PG17_URL;

const NONSUPER_POSTGRES_PASSWORD = randomBytes(24).toString('base64url');
const PROXY_PASSWORD = randomBytes(32).toString('base64url');

function runSetupSql(
  conn: { host: string; port: number; database: string; user: string; password: string },
  password = PROXY_PASSWORD
): string {
  const sqlFile = join(serviceRoot(), 'sql/setup-internal-read-proxy.sql');
  return execFileSync(
    'psql',
    ['-X', '-v', 'ON_ERROR_STOP=1', '-v', 'owner_role=kilocode_app', '-f', sqlFile],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        PGHOST: conn.host,
        PGPORT: String(conn.port),
        PGDATABASE: conn.database,
        PGUSER: conn.user,
        PGPASSWORD: conn.password,
        KILO_INTERNAL_READ_PROXY_PASSWORD: password,
      },
    }
  );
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

async function ensureNonSuperPostgres(superHref: string): Promise<void> {
  await withClient(superHref, async superAdmin => {
    const { rows } = await superAdmin.query<{ superuser: boolean; exists: boolean }>(`
      SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') AS exists,
             COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = 'postgres'), false) AS superuser
    `);
    if (rows[0]?.superuser) {
      throw new Error('Bootstrap URL must use a separate superuser so `postgres` is non-superuser');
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
  });
}

function suiteFor(label: string, superUrl: string | undefined) {
  const runner = superUrl ? describe : describe.skip;
  runner(`setup-internal-read-proxy.sql (${label})`, () => {
    it('provisions least-privilege role, enforces exclusions, and fails closed on PUBLIC drift', async () => {
      if (!superUrl) throw new Error('missing bootstrap URL');
      const parsed = new URL(superUrl);
      const dbName = `irp_role_test_${randomBytes(4).toString('hex')}`;
      const dbUrlFor = (user: string, password: string) => {
        const u = new URL(superUrl);
        u.username = user;
        u.password = password;
        u.pathname = `/${dbName}`;
        return u.href;
      };

      await ensureNonSuperPostgres(superUrl);
      await withClient(superUrl, async superAdmin => {
        await superAdmin.query(`CREATE DATABASE ${dbName} OWNER postgres`);
        await superAdmin.query(`
          DO $$
          BEGIN
            IF to_regrole('kilocode_app') IS NULL THEN
              CREATE ROLE kilocode_app NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
            END IF;
          END $$;
        `);
        // Match PG 15/17 Supabase-shaped ownership: postgres holds kilocode_app membership.
        await superAdmin.query('GRANT kilocode_app TO postgres WITH ADMIN OPTION');
      });

      try {
        await withClient(dbUrlFor('postgres', NONSUPER_POSTGRES_PASSWORD), async admin => {
          await admin.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
          await admin.query('CREATE SCHEMA drizzle AUTHORIZATION kilocode_app');
          await admin.query('REVOKE ALL ON SCHEMA drizzle FROM PUBLIC');
          await admin.query('CREATE SCHEMA web_uts_authority AUTHORIZATION kilocode_app');
          await admin.query('REVOKE ALL ON SCHEMA web_uts_authority FROM PUBLIC');

          await admin.query('SET LOCAL ROLE kilocode_app');
          await admin.query(`
            CREATE TABLE public.kilocode_users (
              id uuid PRIMARY KEY,
              google_user_email text NOT NULL,
              created_at timestamptz NOT NULL DEFAULT now(),
              api_token_pepper text NOT NULL,
              web_session_pepper text NOT NULL,
              app_store_account_token text,
              signup_ip text
            );
            CREATE TABLE public.organizations (
              id uuid PRIMARY KEY,
              name text NOT NULL,
              plan text,
              settings jsonb NOT NULL DEFAULT '{}'::jsonb
            );
            CREATE TABLE public.usage_daily (
              id serial PRIMARY KEY,
              request_count int NOT NULL
            );
            CREATE TABLE public.web_browser_authorities (
              id uuid PRIMARY KEY,
              secret text NOT NULL
            );
            CREATE TABLE public.platform_oauth_credentials (
              id uuid PRIMARY KEY,
              access_token text NOT NULL
            );
            CREATE TABLE public.byok_api_keys (
              id uuid PRIMARY KEY,
              encrypted_key text NOT NULL
            );
            CREATE TABLE public.magic_link_tokens (
              id uuid PRIMARY KEY,
              token_hash text NOT NULL
            );
            CREATE VIEW public.microdollar_usage_view AS SELECT id, request_count FROM public.usage_daily;
            CREATE FUNCTION public.secret_definer_fn() RETURNS text
              LANGUAGE sql SECURITY DEFINER AS 'SELECT ''secret''';
            REVOKE EXECUTE ON FUNCTION public.secret_definer_fn() FROM PUBLIC;
            INSERT INTO public.kilocode_users VALUES (
              '11111111-1111-4111-8111-111111111111',
              'dev@example.com',
              now(),
              'pepper-secret',
              'session-pepper',
              'apple-secret',
              '203.0.113.10'
            );
            INSERT INTO public.organizations VALUES (
              '22222222-2222-4222-8222-222222222222',
              'Acme',
              'teams',
              '{"sso_secret":"hidden"}'::jsonb
            );
            INSERT INTO public.usage_daily (request_count) VALUES (42);
            INSERT INTO public.web_browser_authorities VALUES ('33333333-3333-4333-8333-333333333333', 'auth-secret');
          `);
        });

        const conn = {
          host: parsed.hostname,
          port: Number(parsed.port || '5432'),
          database: dbName,
          user: 'postgres',
          password: NONSUPER_POSTGRES_PASSWORD,
        };

        // Run twice to prove idempotency.
        runSetupSql(conn);
        runSetupSql(conn);

        await withClient(dbUrlFor('kilocode_internal_read_proxy', PROXY_PASSWORD), async proxy => {
          // Allowed reads succeed.
          const usage = await proxy.query('SELECT request_count FROM public.usage_daily');
          expect(usage.rows).toEqual([{ request_count: 42 }]);

          const user = await proxy.query(
            'SELECT id, google_user_email FROM public.kilocode_users'
          );
          expect(user.rows[0]?.google_user_email).toBe('dev@example.com');

          const org = await proxy.query('SELECT id, name, plan FROM public.organizations');
          expect(org.rows[0]?.name).toBe('Acme');

          // Excluded columns on kilocode_users and organizations are denied.
          await expect(proxy.query('SELECT api_token_pepper FROM public.kilocode_users')).rejects.toThrow(
            /permission denied/
          );
          await expect(proxy.query('SELECT web_session_pepper FROM public.kilocode_users')).rejects.toThrow(
            /permission denied/
          );
          await expect(proxy.query('SELECT signup_ip FROM public.kilocode_users')).rejects.toThrow(
            /permission denied/
          );
          await expect(proxy.query('SELECT settings FROM public.organizations')).rejects.toThrow(
            /permission denied/
          );

          // Excluded tables are denied.
          for (const tbl of [
            'web_browser_authorities',
            'platform_oauth_credentials',
            'byok_api_keys',
            'magic_link_tokens',
            'microdollar_usage_view',
          ]) {
            await expect(proxy.query(`SELECT * FROM public.${tbl}`)).rejects.toThrow(
              /permission denied/
            );
          }

          // Writes remain denied even if the session disables default_transaction_read_only.
          await proxy.query('SET default_transaction_read_only = off');
          await expect(
            proxy.query('INSERT INTO public.usage_daily (request_count) VALUES (99)')
          ).rejects.toThrow(/permission denied/);
          await expect(proxy.query('SELECT public.secret_definer_fn()')).rejects.toThrow(
            /permission denied/
          );
        });

        // Fail-closed drift check: granting an excluded table to PUBLIC causes setup to fail.
        await withClient(dbUrlFor('postgres', NONSUPER_POSTGRES_PASSWORD), async admin => {
          await admin.query('SET LOCAL ROLE kilocode_app');
          await admin.query('GRANT SELECT ON TABLE public.byok_api_keys TO PUBLIC');
        });
        expect(() => runSetupSql(conn)).toThrow();

        // Restoring PUBLIC ACL lets setup succeed again.
        await withClient(dbUrlFor('postgres', NONSUPER_POSTGRES_PASSWORD), async admin => {
          await admin.query('SET LOCAL ROLE kilocode_app');
          await admin.query('REVOKE SELECT ON TABLE public.byok_api_keys FROM PUBLIC');
        });
        runSetupSql(conn);
      } finally {
        await withClient(superUrl, async superAdmin => {
          await superAdmin.query(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
            [dbName]
          );
          await superAdmin.query(`DROP DATABASE IF EXISTS ${dbName}`);
          await superAdmin.query('DROP ROLE IF EXISTS kilocode_internal_read_proxy');
        });
      }
    }, 60_000);
  });
}

suiteFor('PG15', PG15_SUPER_URL);
suiteFor('PG17', PG17_SUPER_URL);
