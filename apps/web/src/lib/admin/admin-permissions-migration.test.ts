// @jest-needs-db
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Pool } from 'pg';
import {
  cloneWorkerDatabase,
  ensureTemplateDatabase,
  templateDbNameFor,
} from '../../tests/setup/template-db';

const migrationTags = [
  '0187_modern_colonel_america',
  '0547_admin_factory_access',
  '0596_drop_kfactory_admin_check',
];

const recreatedConstraintNames = [
  'kilocode_users_is_super_admin_requires_admin_check',
  'kilocode_users_can_view_sessions_requires_admin_check',
  'kilocode_users_can_access_factory_requires_admin_check',
];

const recreatedColumnNames = ['is_super_admin', 'can_view_sessions', 'can_access_factory'];

describe('admin permissions migration', () => {
  it('backfills only eligible Superadmins and validates default-off KFactory access alongside writes', async () => {
    const originalUrl = process.env.POSTGRES_URL ?? '';
    const baseUrl = new URL(originalUrl);
    if (!['localhost', '127.0.0.1'].includes(baseUrl.hostname)) {
      throw new Error('Migration test requires the local Docker PostgreSQL instance');
    }

    const setupFlagDir =
      process.env.KILO_JEST_SETUP_TMP_DIR || path.join(tmpdir(), `kilo-web-jest-${process.ppid}`);
    await ensureTemplateDatabase(originalUrl, setupFlagDir);
    const targetDbName = baseUrl.pathname.slice(1);
    const templateName = templateDbNameFor(targetDbName);

    const databaseName = `admin_perm_mig_${crypto.randomUUID().replaceAll('-', '')}`;
    const adminUrl = new URL(baseUrl);
    adminUrl.pathname = '/postgres';
    const databaseUrl = new URL(baseUrl);
    databaseUrl.pathname = `/${databaseName}`;
    const migrationsSource = path.resolve(__dirname, '../../../../../packages/db/src/migrations');
    const adminPool = new Pool({ connectionString: adminUrl.toString() });
    // Every raw `pg.Pool` here needs an 'error' listener, same as the app's pools in
    // `drizzle.ts`: without one, an error emitted by an idle client crashes Node with
    // an unhandled error instead of surfacing as a rejected promise.
    adminPool.on('error', err => {
      console.error('Unexpected error on idle admin migration test client', err);
    });
    let testPool: Pool | undefined;

    try {
      await cloneWorkerDatabase({
        adminClient: adminPool,
        dbName: databaseName,
        templateName,
      });
      testPool = new Pool({ connectionString: databaseUrl.toString() });
      // This pool's own database is dropped with `DROP DATABASE ... WITH (FORCE)`
      // below, which force-terminates any backend still associated with it.
      // `testPool.end()` resolves once the client sockets are told to close, but the
      // server's forced-termination FATAL can still arrive after that if the socket
      // hasn't fully closed yet, and pg-pool re-emits it as an 'error' event on the
      // pool. Without this listener that surfaces as a Node unhandled error that
      // fails whichever test happens to be running when it lands, instead of a
      // deterministic outcome.
      testPool.on('error', err => {
        console.error('Unexpected error on idle admin migration test client', err);
      });

      // The cloned template already has the migrations applied. Remove exactly the
      // schema these three migrations introduced, without CASCADE, so the replay below
      // is non-vacuous and any unexpected dependent object fails loudly.
      for (const constraint of recreatedConstraintNames) {
        await testPool.query(
          `ALTER TABLE "kilocode_users" DROP CONSTRAINT IF EXISTS "${constraint}"`
        );
      }
      await testPool.query(
        `ALTER TABLE "kilocode_users"
           DROP COLUMN "is_super_admin",
           DROP COLUMN "can_view_sessions",
           DROP COLUMN "can_access_factory"`
      );

      const remainingColumns = await testPool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'kilocode_users'
            AND column_name = ANY($1::text[])
          ORDER BY column_name`,
        [recreatedColumnNames]
      );
      expect(remainingColumns.rows).toEqual([]);
      const remainingConstraints = await testPool.query<{ conname: string }>(
        `SELECT conname FROM pg_constraint
          WHERE conrelid = 'public.kilocode_users'::regclass
            AND conname = ANY($1::text[])
          ORDER BY conname`,
        [recreatedConstraintNames]
      );
      expect(remainingConstraints.rows).toEqual([]);

      await testPool.query(
        `INSERT INTO kilocode_users
          (id, google_user_email, google_user_name, google_user_image_url, stripe_customer_id, hosted_domain, is_admin, blocked_reason)
         VALUES
          ('eligible-admin', 'eligible@kilocode.ai', 'Eligible Admin', '', 'cus_eligible', 'kilocode.ai', true, NULL),
          ('eligible-blocked-admin', 'blocked@kilocode.ai', 'Blocked Eligible Admin', '', 'cus_blocked', 'kilocode.ai', true, 'blocked'),
          ('external-admin', 'external@example.com', 'External Admin', '', 'cus_external', NULL, true, NULL),
          ('wrong-domain-admin', 'domain@kilocode.ai', 'Wrong Domain Admin', '', 'cus_domain', 'example.com', true, NULL),
          ('wrong-email-admin', 'email@example.com', 'Wrong Email Admin', '', 'cus_email', 'kilocode.ai', true, NULL),
          ('ordinary-user', 'ordinary@kilocode.ai', 'Ordinary User', '', 'cus_ordinary', 'kilocode.ai', false, NULL)`
      );

      const [adminSql, factorySql, dropFactoryConstraintSql] = await Promise.all(
        migrationTags.map(tag => readFile(path.join(migrationsSource, `${tag}.sql`), 'utf8'))
      );
      await testPool.query(adminSql);

      // Interrupt the deploy after the check starts protecting writes but before the table scan.
      const steps = factorySql.split('--> statement-breakpoint');
      const validation = steps.findIndex(step => step.includes('VALIDATE CONSTRAINT'));
      expect(validation).toBeGreaterThan(0);
      await testPool.query(`BEGIN;\n${steps.slice(0, validation).join('\n')}\nROLLBACK;`);
      const checkState = `SELECT convalidated FROM pg_constraint
        WHERE conrelid = 'public.kilocode_users'::regclass
          AND conname = 'kilocode_users_can_access_factory_requires_admin_check'`;
      expect((await testPool.query(checkState)).rows).toEqual([{ convalidated: false }]);
      await expect(
        testPool.query(
          "UPDATE kilocode_users SET can_access_factory = true WHERE id = 'ordinary-user'"
        )
      ).rejects.toMatchObject({ code: '23514' });

      // A retry must skip committed DDL and validate without waiting for the writer to finish.
      const writer = await testPool.connect();
      try {
        await writer.query('BEGIN');
        await writer.query(
          "UPDATE kilocode_users SET can_access_factory = true WHERE id = 'external-admin'"
        );
        await testPool.query(`BEGIN;\n${factorySql}\nCOMMIT;`);
        expect((await writer.query(checkState)).rows).toEqual([{ convalidated: true }]);
      } finally {
        await writer.query('ROLLBACK');
        writer.release();
      }

      const unexpectedAccess = await testPool.query(
        'SELECT id FROM kilocode_users WHERE can_access_factory IS DISTINCT FROM false'
      );
      expect(unexpectedAccess.rows).toEqual([]);

      const migrated = await testPool.query<{
        id: string;
        is_super_admin: boolean;
        can_view_sessions: boolean;
      }>(
        `SELECT id, is_super_admin, can_view_sessions
         FROM kilocode_users
         WHERE id IN (
           'eligible-admin',
           'eligible-blocked-admin',
           'external-admin',
           'wrong-domain-admin',
           'wrong-email-admin',
           'ordinary-user'
         )
         ORDER BY id`
      );
      expect(migrated.rows).toEqual([
        { id: 'eligible-admin', is_super_admin: true, can_view_sessions: false },
        { id: 'eligible-blocked-admin', is_super_admin: true, can_view_sessions: false },
        { id: 'external-admin', is_super_admin: false, can_view_sessions: false },
        { id: 'ordinary-user', is_super_admin: false, can_view_sessions: false },
        { id: 'wrong-domain-admin', is_super_admin: false, can_view_sessions: false },
        { id: 'wrong-email-admin', is_super_admin: false, can_view_sessions: false },
      ]);

      const inserted = await testPool.query<{
        is_super_admin: boolean;
        can_view_sessions: boolean;
        can_access_factory: boolean;
      }>(
        `INSERT INTO kilocode_users
          (id, google_user_email, google_user_name, google_user_image_url, stripe_customer_id, is_admin)
         VALUES ('future-admin', 'future-admin@example.com', 'Future Admin', '', 'cus_future', true)
         RETURNING is_super_admin, can_view_sessions, can_access_factory`
      );
      expect(inserted.rows).toEqual([
        { is_super_admin: false, can_view_sessions: false, can_access_factory: false },
      ]);

      await testPool.query(dropFactoryConstraintSql);
      const granted = await testPool.query<{ can_access_factory: boolean }>(
        `UPDATE kilocode_users
           SET can_access_factory = true
         WHERE id = 'ordinary-user'
         RETURNING can_access_factory`
      );
      expect(granted.rows).toEqual([{ can_access_factory: true }]);
      const constraint = await testPool.query(
        `SELECT conname FROM pg_constraint
          WHERE conrelid = 'public.kilocode_users'::regclass
            AND conname = 'kilocode_users_can_access_factory_requires_admin_check'`
      );
      expect(constraint.rows).toEqual([]);
    } finally {
      await testPool?.end();
      await adminPool.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
      await adminPool.end();
    }
  }, 300_000);
});
