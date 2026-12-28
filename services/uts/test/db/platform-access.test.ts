import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PLATFORM_ROLES, checkPlatformAccess } from '../../scripts/platform-access';
import { TestDatabase } from './harness';

/**
 * The platform roles exist only inside each test's transaction, which rolls back, so the local
 * server keeps no `anon`, `authenticated` or `service_role` role afterwards.
 */

let db: TestDatabase;
let admin: pg.Client;

beforeAll(async () => {
  db = await TestDatabase.create();
  admin = await db.connect();
});
afterAll(() => db.drop());

async function inRolledBackTransaction(work: () => Promise<void>) {
  await admin.query('BEGIN');
  try {
    for (const role of PLATFORM_ROLES) {
      const exists = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
      if (exists.rowCount === 0) await admin.query(`CREATE ROLE ${role} NOLOGIN`);
    }
    await work();
  } finally {
    await admin.query('ROLLBACK');
  }
}

describe('the platform access check', () => {
  it('pass when the platform roles hold nothing on the identity store', async () => {
    await inRolledBackTransaction(async () => {
      const report = await checkPlatformAccess(admin);
      expect(report.presentRoles).toEqual([...PLATFORM_ROLES].sort());
      expect(report.findings).toEqual([]);
      expect(report.auditPartitionGrants).toEqual([]);
      expect(report.auditPartitionOwners).toEqual([]);
      expect(report.dataRoleMembers).toEqual([]);
    });
  });

  it('report a direct grant and a grant through an inherited role', async () => {
    await inRolledBackTransaction(async () => {
      await admin.query('CREATE ROLE uts_t_platform_group NOLOGIN');
      await admin.query('GRANT uts_t_platform_group TO service_role');
      await admin.query('SET LOCAL ROLE uts_owner');
      await admin.query('GRANT SELECT ON uts.accounts TO authenticated');
      await admin.query('GRANT USAGE ON SCHEMA uts_read TO uts_t_platform_group');
      await admin.query('GRANT SELECT (id) ON uts_read.accounts TO uts_t_platform_group');
      await admin.query('RESET ROLE');

      const { findings } = await checkPlatformAccess(admin);
      expect(findings).toEqual([
        { role: 'authenticated', privilege: 'SELECT on uts.accounts' },
        { role: 'service_role', privilege: 'SELECT on uts_read.accounts' },
        { role: 'service_role', privilege: 'USAGE on schema uts_read' },
      ]);
    });
  });

  it('report what a role reachable only through SET ROLE holds', async () => {
    await inRolledBackTransaction(async () => {
      // A membership that passes no privilege on until the session runs `SET ROLE`.
      await admin.query('CREATE ROLE uts_t_platform_switch NOLOGIN');
      await admin.query('GRANT uts_t_platform_switch TO anon WITH INHERIT FALSE, SET TRUE');
      await admin.query('SET LOCAL ROLE uts_owner');
      await admin.query('GRANT SELECT ON uts.refresh_grants TO uts_t_platform_switch');
      await admin.query(
        'GRANT EXECUTE ON FUNCTION uts.lookup_pat_v2(bytea) TO uts_t_platform_switch'
      );
      await admin.query('RESET ROLE');

      const { findings } = await checkPlatformAccess(admin);
      expect(findings).toEqual([
        {
          role: 'anon',
          privilege: 'EXECUTE on uts.lookup_pat_v2(bytea) through SET ROLE uts_t_platform_switch',
        },
        {
          role: 'anon',
          privilege: 'SELECT on uts.refresh_grants through SET ROLE uts_t_platform_switch',
        },
      ]);
    });
  });

  it('report nothing for a role that can switch only to roles holding nothing', async () => {
    await inRolledBackTransaction(async () => {
      await admin.query('CREATE ROLE uts_t_platform_empty NOLOGIN');
      await admin.query('GRANT uts_t_platform_empty TO anon WITH INHERIT FALSE, SET TRUE');
      expect((await checkPlatformAccess(admin)).findings).toEqual([]);
    });
  });

  it('report EXECUTE on an identity-store function', async () => {
    await inRolledBackTransaction(async () => {
      await admin.query('SET LOCAL ROLE uts_owner');
      await admin.query('GRANT EXECUTE ON FUNCTION uts.lookup_pat_v2(bytea) TO anon');
      await admin.query('RESET ROLE');

      const { findings } = await checkPlatformAccess(admin);
      expect(findings).toEqual([
        { role: 'anon', privilege: 'EXECUTE on uts.lookup_pat_v2(bytea)' },
      ]);
    });
  });

  it('report what a role holding only ADMIN OPTION on another role can grant itself', async () => {
    await inRolledBackTransaction(async () => {
      await admin.query('CREATE ROLE uts_t_platform_admin NOLOGIN');
      await admin.query(
        'GRANT uts_t_platform_admin TO anon WITH ADMIN TRUE, INHERIT FALSE, SET FALSE'
      );
      await admin.query('SET LOCAL ROLE uts_owner');
      await admin.query('GRANT SELECT ON uts.accounts TO uts_t_platform_admin');
      await admin.query('RESET ROLE');

      expect((await checkPlatformAccess(admin)).findings).toEqual([
        { role: 'anon', privilege: 'SELECT on uts.accounts through SET ROLE uts_t_platform_admin' },
      ]);
    });
  });

  it('report a grant on an audit partition beyond its owner', async () => {
    await inRolledBackTransaction(async () => {
      await admin.query('SET LOCAL ROLE uts_owner');
      await admin.query(
        `CREATE TABLE uts.audit_events_t_acl PARTITION OF uts.audit_events
           FOR VALUES FROM ('1999-01-01') TO ('1999-01-02')`
      );
      await admin.query('GRANT SELECT ON uts.audit_events_t_acl TO uts_app');
      await admin.query('GRANT SELECT (event) ON uts.audit_events_t_acl TO anon');
      await admin.query('RESET ROLE');

      expect((await checkPlatformAccess(admin)).auditPartitionGrants).toEqual([
        { partition: 'audit_events_t_acl', grantee: 'anon', privilege: 'SELECT (event)' },
        { partition: 'audit_events_t_acl', grantee: 'uts_app', privilege: 'SELECT' },
      ]);
    });
  });

  it('report an audit partition owned by a role other than the audit_events owner', async () => {
    await inRolledBackTransaction(async () => {
      await admin.query('CREATE ROLE uts_t_other_owner NOLOGIN');
      await admin.query('GRANT uts_t_other_owner TO uts_owner');
      await admin.query('SET LOCAL ROLE uts_owner');
      await admin.query('GRANT USAGE, CREATE ON SCHEMA uts TO uts_t_other_owner');
      await admin.query(
        `CREATE TABLE uts.audit_events_t_acl PARTITION OF uts.audit_events
           FOR VALUES FROM ('1999-01-01') TO ('1999-01-02')`
      );
      await admin.query('ALTER TABLE uts.audit_events_t_acl OWNER TO uts_t_other_owner');
      await admin.query('RESET ROLE');

      expect((await checkPlatformAccess(admin)).auditPartitionOwners).toEqual([
        { partition: 'audit_events_t_acl', owner: 'uts_t_other_owner' },
      ]);
    });
  });

  it('reads audit partition grants and owners in one descendant-tree query', async () => {
    await inRolledBackTransaction(async () => {
      const statements: string[] = [];
      const client = {
        query: (text: string, values?: unknown[]) => {
          statements.push(text);
          return admin.query(text, values);
        },
      } as unknown as pg.Client;

      const report = await checkPlatformAccess(client);
      expect(statements.filter(statement => statement.includes('audit_events'))).toHaveLength(1);
      expect(report.auditPartitionGrants).toEqual([]);
      expect(report.auditPartitionOwners).toEqual([]);
    });
  });

  it('report grants at every level of a sub-partitioned audit partition tree', async () => {
    await inRolledBackTransaction(async () => {
      await admin.query('SET LOCAL ROLE uts_owner');
      await admin.query(
        `CREATE TABLE uts.audit_events_t_acl PARTITION OF uts.audit_events
           FOR VALUES FROM ('1999-01-01') TO ('1999-01-03')
           PARTITION BY RANGE (created_at)`
      );
      await admin.query(
        `CREATE TABLE uts.audit_events_t_acl_sub PARTITION OF uts.audit_events_t_acl
           FOR VALUES FROM ('1999-01-01') TO ('1999-01-02')`
      );
      await admin.query('GRANT SELECT ON uts.audit_events_t_acl_sub TO uts_app');
      await admin.query('GRANT INSERT (event) ON uts.audit_events_t_acl_sub TO anon');
      await admin.query('RESET ROLE');

      expect((await checkPlatformAccess(admin)).auditPartitionGrants).toEqual([
        { partition: 'audit_events_t_acl_sub', grantee: 'anon', privilege: 'INSERT (event)' },
        { partition: 'audit_events_t_acl_sub', grantee: 'uts_app', privilege: 'SELECT' },
      ]);
    });
  });
});

describe('the kid revoker provisioning script', () => {
  /** The role block alone: the grant block commits its own transaction. */
  async function roleBlock() {
    const script = await readFile(
      fileURLToPath(new URL('../../scripts/provision-kid-revoker-roles.sql', import.meta.url).href),
      'utf8'
    );
    return script.split('--> statement-breakpoint')[0];
  }

  it('reuses the roles it created', async () => {
    await admin.query('BEGIN');
    try {
      await admin.query(await roleBlock());
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it.each([
    ['a capability role that can log in', 'ALTER ROLE uts_kid_revoker LOGIN'],
    [
      'a membership outside the expected set',
      'CREATE ROLE uts_t_kid_intruder NOLOGIN; GRANT uts_kid_revoker TO uts_t_kid_intruder',
    ],
    [
      'a CREATEROLE admin-only membership granted to a non-provisioning role',
      'CREATE ROLE uts_t_kid_createrole NOLOGIN CREATEROLE; GRANT uts_kid_revoker TO uts_t_kid_createrole WITH ADMIN TRUE, INHERIT FALSE, SET FALSE',
    ],
  ])('refuses %s before granting anything', async (_case, tamper) => {
    await admin.query('BEGIN');
    try {
      await admin.query(tamper);
      await expect(admin.query(await roleBlock())).rejects.toMatchObject({ code: '42501' });
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('refuses a pre-existing kid revoker login on first activation', async () => {
    await admin.query('BEGIN');
    try {
      // Hide the template cluster's capability role and logins inside this rolled-back transaction
      // so `uts_kid_revoker` is absent while `uts_kid_revoker_a` exists (first activation). Renaming
      // the old logins keeps their earlier memberships out of the reserved-name checks.
      await admin.query('ALTER ROLE uts_kid_revoker RENAME TO uts_kid_revoker_test_absent');
      await admin.query('ALTER ROLE uts_kid_revoker_a RENAME TO uts_kid_revoker_test_old_a');
      await admin.query('ALTER ROLE uts_kid_revoker_b RENAME TO uts_kid_revoker_test_old_b');
      await admin.query('CREATE ROLE uts_kid_revoker_a LOGIN');
      await expect(admin.query(await roleBlock())).rejects.toMatchObject({
        code: '42501',
        message: expect.stringContaining('unknown provenance'),
      });
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
