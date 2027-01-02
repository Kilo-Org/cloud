import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import type { PoolClient } from 'pg';
import { createDrizzleClient } from '@kilocode/db/client';
import { lockScopedUploadAccess, lockSessionUploadAccess } from '../../src/ingest/scoped-upload';
import { isSessionRetired } from '../../src/services/session-creation-fence';

const user = 'oauth/scoped-upload-user';
const parentOrg = '11111111-1111-4111-8111-111111111111';
const childOrg = '22222222-2222-4222-8222-222222222222';
const sessionId = 'ses_scopeduploadaaaaaaaaaaa01';

let client: ReturnType<typeof createDrizzleClient>;

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('Scoped upload tests require a local PostgreSQL database');
  }
  client = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
  await client.db.execute(sql`
    CREATE TEMP TABLE kilocode_users (
      id text PRIMARY KEY,
      blocked_at timestamptz,
      blocked_reason text
    );
    CREATE TEMP TABLE cli_sessions_v2 (
      session_id text NOT NULL,
      kilo_user_id text NOT NULL,
      organization_id uuid,
      ingest_scope_revision text,
      cloud_agent_session_id text,
      cloud_agent_session_scope_id text,
      cloud_agent_worktree_id text,
      PRIMARY KEY (session_id, kilo_user_id)
    );
    CREATE TEMP TABLE organizations (
      id uuid PRIMARY KEY,
      parent_organization_id uuid,
      deleted_at timestamptz
    );
    CREATE TEMP TABLE organization_memberships (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL,
      kilo_user_id text NOT NULL,
      role text NOT NULL
    );
    CREATE TEMP TABLE organization_service_accounts (
      kilo_user_id text NOT NULL,
      status text NOT NULL,
      deleted_at timestamptz
    )
  `);
});

afterAll(async () => {
  if (client) await client.pool.end();
});

beforeEach(async () => {
  await client.db.execute(sql`
    TRUNCATE pg_temp.kilocode_users, pg_temp.cli_sessions_v2,
      pg_temp.organizations, pg_temp.organization_memberships,
      pg_temp.organization_service_accounts
  `);
  await client.db.execute(sql`
    INSERT INTO pg_temp.kilocode_users (id) VALUES (${user})
  `);
  await client.db.execute(sql`
    INSERT INTO pg_temp.organizations (id, parent_organization_id)
    VALUES (${parentOrg}::uuid, NULL), (${childOrg}::uuid, ${parentOrg}::uuid)
  `);
});

async function insertSession(organizationId: string | null) {
  await client.db.execute(sql`
    INSERT INTO pg_temp.cli_sessions_v2 (
      session_id, kilo_user_id, organization_id, ingest_scope_revision,
      cloud_agent_session_id, cloud_agent_session_scope_id, cloud_agent_worktree_id
    ) VALUES (
      ${sessionId}, ${user}, ${organizationId}::uuid, 'rev-1', NULL, NULL, NULL
    )
  `);
}

describe('scoped upload access lock PostgreSQL queries', () => {
  it('authorizes a personal upload', async () => {
    await insertSession(null);
    await expect(lockScopedUploadAccess(client.db, user, sessionId, null)).resolves.toEqual({
      organizationId: null,
      personalDiffEligible: true,
    });
    await expect(lockSessionUploadAccess(client.db, user, sessionId)).resolves.toEqual({
      organizationId: null,
      personalDiffEligible: true,
    });
  });

  it('authorizes a direct organization membership', async () => {
    await insertSession(childOrg);
    await client.db.execute(sql`
      INSERT INTO pg_temp.organization_memberships (organization_id, kilo_user_id, role)
      VALUES (${childOrg}::uuid, ${user}, 'member')
    `);
    await expect(lockScopedUploadAccess(client.db, user, sessionId, childOrg)).resolves.toEqual({
      organizationId: childOrg,
      personalDiffEligible: false,
    });
  });

  it('authorizes an inherited parent organization membership on a live child', async () => {
    await insertSession(childOrg);
    await client.db.execute(sql`
      INSERT INTO pg_temp.organization_memberships (organization_id, kilo_user_id, role)
      VALUES (${parentOrg}::uuid, ${user}, 'owner')
    `);
    await expect(lockScopedUploadAccess(client.db, user, sessionId, childOrg)).resolves.toEqual({
      organizationId: childOrg,
      personalDiffEligible: false,
    });
    await expect(lockSessionUploadAccess(client.db, user, sessionId)).resolves.toEqual({
      organizationId: childOrg,
      personalDiffEligible: false,
    });
  });

  it('rejects inherited access to a soft-deleted child organization', async () => {
    await insertSession(childOrg);
    await client.db.execute(sql`
      INSERT INTO pg_temp.organization_memberships (organization_id, kilo_user_id, role)
      VALUES (${parentOrg}::uuid, ${user}, 'owner')
    `);
    await client.db.execute(sql`
      UPDATE pg_temp.organizations SET deleted_at = now() WHERE id = ${childOrg}::uuid
    `);
    await expect(lockScopedUploadAccess(client.db, user, sessionId, childOrg)).resolves.toBe(false);
    await expect(lockSessionUploadAccess(client.db, user, sessionId)).resolves.toBe(false);
  });

  it('denies direct and inherited access for a suspended or deleted service account', async () => {
    await insertSession(childOrg);
    await client.db.execute(sql`
      INSERT INTO pg_temp.organization_memberships (organization_id, kilo_user_id, role)
      VALUES (${childOrg}::uuid, ${user}, 'member'), (${parentOrg}::uuid, ${user}, 'owner')
    `);
    await client.db.execute(sql`
      INSERT INTO pg_temp.organization_service_accounts (kilo_user_id, status)
      VALUES (${user}, 'suspended')
    `);
    await expect(lockScopedUploadAccess(client.db, user, sessionId, childOrg)).resolves.toBe(false);
    await expect(lockSessionUploadAccess(client.db, user, sessionId)).resolves.toBe(false);

    await client.db.execute(sql`
      UPDATE pg_temp.organization_service_accounts
      SET status = 'active', deleted_at = now()
      WHERE kilo_user_id = ${user}
    `);
    await expect(lockScopedUploadAccess(client.db, user, sessionId, childOrg)).resolves.toBe(false);
    await expect(lockSessionUploadAccess(client.db, user, sessionId)).resolves.toBe(false);

    await client.db.execute(sql`
      UPDATE pg_temp.organization_service_accounts
      SET deleted_at = NULL
      WHERE kilo_user_id = ${user}
    `);
    await expect(lockScopedUploadAccess(client.db, user, sessionId, childOrg)).resolves.toEqual({
      organizationId: childOrg,
      personalDiffEligible: false,
    });
  });

  it('rejects a blocked account and a missing membership', async () => {
    await insertSession(childOrg);
    await client.db.execute(sql`
      UPDATE pg_temp.kilocode_users SET blocked_at = now(), blocked_reason = 'blocked' WHERE id = ${user}
    `);
    await client.db.execute(sql`
      INSERT INTO pg_temp.organization_memberships (organization_id, kilo_user_id, role)
      VALUES (${childOrg}::uuid, ${user}, 'member')
    `);
    await expect(lockScopedUploadAccess(client.db, user, sessionId, childOrg)).resolves.toBe(false);

    await client.db.execute(sql`
      UPDATE pg_temp.kilocode_users SET blocked_at = NULL, blocked_reason = NULL WHERE id = ${user}
    `);
    await client.db.execute(sql`
      DELETE FROM pg_temp.organization_memberships WHERE kilo_user_id = ${user}
    `);
    await expect(lockScopedUploadAccess(client.db, user, sessionId, childOrg)).resolves.toBe(false);
  });
});

describe('scoped upload retirement read inside the lock transaction', () => {
  let concurrent: ReturnType<typeof createDrizzleClient>;
  let schema: string;

  beforeAll(async () => {
    const connectionString = process.env.POSTGRES_URL;
    if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
    schema = `scoped_retire_${crypto.randomUUID().replaceAll('-', '')}`;
    concurrent = createDrizzleClient({
      connectionString,
      poolConfig: { max: 4, options: `-c search_path=${schema}` },
      ssl: false,
    });
    await concurrent.db.execute(sql`CREATE SCHEMA ${sql.identifier(schema)}`);
    await concurrent.db.execute(sql`
      CREATE TABLE kilocode_users (
        id text PRIMARY KEY,
        blocked_at timestamptz,
        blocked_reason text
      );
      CREATE TABLE cli_sessions_v2 (
        session_id text NOT NULL,
        kilo_user_id text NOT NULL,
        organization_id uuid,
        ingest_scope_revision text,
        cloud_agent_session_id text,
        cloud_agent_session_scope_id text,
        cloud_agent_worktree_id text,
        PRIMARY KEY (session_id, kilo_user_id)
      );
      CREATE TABLE organizations (
        id uuid PRIMARY KEY,
        parent_organization_id uuid,
        deleted_at timestamptz
      );
      CREATE TABLE organization_memberships (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id uuid NOT NULL,
        kilo_user_id text NOT NULL,
        role text NOT NULL
      );
      CREATE TABLE organization_service_accounts (
        kilo_user_id text NOT NULL,
        status text NOT NULL,
        deleted_at timestamptz
      );
      CREATE TABLE cli_session_retirements (
        kilo_user_id text NOT NULL,
        session_id text NOT NULL,
        retired_at timestamptz NOT NULL DEFAULT now(),
        erase_root_session_id text NOT NULL,
        erase_after timestamptz,
        PRIMARY KEY (kilo_user_id, session_id)
      )
    `);
    await concurrent.db.execute(sql`
      INSERT INTO kilocode_users (id) VALUES (${user})
    `);
    await concurrent.db.execute(sql`
      INSERT INTO cli_sessions_v2 (
        session_id, kilo_user_id, organization_id, ingest_scope_revision,
        cloud_agent_session_id, cloud_agent_session_scope_id, cloud_agent_worktree_id
      ) VALUES (${sessionId}, ${user}, NULL, 'rev-1', NULL, NULL, NULL)
    `);
  });

  afterAll(async () => {
    if (concurrent) {
      await concurrent.db.execute(sql`DROP SCHEMA ${sql.identifier(schema)} CASCADE`);
      await concurrent.pool.end();
    }
  });

  async function waitUntilBlocked(
    holder: PoolClient,
    holderPid: number,
    waiterPid: () => number | undefined,
    action: string
  ): Promise<void> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const pid = waiterPid();
      if (pid !== undefined) {
        const { rows } = await holder.query<{ blocked: boolean }>(
          'SELECT $1 = ANY(pg_blocking_pids($2)) AS blocked',
          [holderPid, pid]
        );
        if (rows[0]?.blocked === true) return;
      }
      if (Date.now() > deadline) throw new Error(`${action} never waited on the holder`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }

  async function expectLockObservesCommittedRetirement(
    sessionLockMode: 'share' | 'no key update'
  ): Promise<void> {
    // Each run commits a retirement row for the same session; clear the committed
    // row first so the standalone pre-transaction read below genuinely returns false.
    await concurrent.db.execute(
      sql`DELETE FROM cli_session_retirements WHERE kilo_user_id = ${user} AND session_id = ${sessionId}`
    );
    const holder = await concurrent.pool.connect();
    try {
      // Connection A deletes the session: it holds the session row lock and
      // stages the retirement row, but has not committed either yet.
      await holder.query('BEGIN');
      await holder.query(
        'SELECT session_id FROM cli_sessions_v2 WHERE session_id = $1 AND kilo_user_id = $2 FOR UPDATE',
        [sessionId, user]
      );
      await holder.query(
        'INSERT INTO cli_session_retirements (kilo_user_id, session_id, erase_root_session_id) VALUES ($1, $2, $2)',
        [user, sessionId]
      );
      const holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
        .rows[0]?.pid;
      if (holderPid === undefined) throw new Error('holder backend pid missing');

      // A standalone pre-transaction read cannot see the uncommitted
      // retirement: this is the race the in-transaction read closes.
      await expect(isSessionRetired(concurrent.db, user, sessionId)).resolves.toBe(false);

      // Connection B runs the scoped ingest transaction's exact sequence:
      // lock first, then read retirement on the same transaction.
      let settled = false;
      let waiterPid: number | undefined;
      const checked = concurrent.db
        .transaction(async tx => {
          const pid = (await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`))
            .rows[0]?.pid;
          waiterPid = pid;
          const authorization = await lockScopedUploadAccess(
            tx,
            user,
            sessionId,
            null,
            sessionLockMode
          );
          if (await isSessionRetired(tx, user, sessionId)) return 'retired' as const;
          if (!authorization) return 'unauthorized' as const;
          return 'authorized' as const;
        })
        .then(result => {
          settled = true;
          return result;
        });

      await waitUntilBlocked(holder, holderPid, () => waiterPid, 'scoped lock');
      expect(settled).toBe(false);

      await holder.query('COMMIT');
      await expect(checked).resolves.toBe('retired');
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  }

  it('observes a retirement that commits while the scoped lock waits', async () => {
    await expectLockObservesCommittedRetirement('no key update');
  });

  it('a share-mode scoped lock also blocks on a retirement and observes it', async () => {
    await expectLockObservesCommittedRetirement('share');
  });

  it('share-mode scoped locks on the same session do not block each other', async () => {
    const { promise: locked, resolve: firstLocked } = Promise.withResolvers<void>();
    const { promise: firstDone, resolve: releaseFirst } = Promise.withResolvers<void>();

    const first = concurrent.db.transaction(async tx => {
      const access = await lockScopedUploadAccess(tx, user, sessionId, null, 'share');
      firstLocked();
      await firstDone;
      return access;
    });

    await locked;

    try {
      // A regression that makes share/share block would otherwise hold the second
      // connection open into schema teardown; bound the wait so it fails fast.
      const second = concurrent.db.transaction(async tx => {
        await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
        return await lockScopedUploadAccess(tx, user, sessionId, null, 'share');
      });
      await expect(second).resolves.toEqual({
        organizationId: null,
        personalDiffEligible: true,
      });
    } finally {
      releaseFirst();
      await first;
    }
  });

  it('share-mode scoped lock serializes against a scope move and returns false', async () => {
    const holder = await concurrent.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        'UPDATE cli_sessions_v2 SET organization_id = $1::uuid WHERE session_id = $2 AND kilo_user_id = $3',
        [childOrg, sessionId, user]
      );
      const holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
        .rows[0]?.pid;
      if (holderPid === undefined) throw new Error('holder backend pid missing');

      let settled = false;
      let waiterPid: number | undefined;
      const checked = concurrent.db
        .transaction(async tx => {
          const pid = (await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`))
            .rows[0]?.pid;
          waiterPid = pid;
          return await lockScopedUploadAccess(tx, user, sessionId, null, 'share');
        })
        .then(result => {
          settled = true;
          return result;
        });

      await waitUntilBlocked(holder, holderPid, () => waiterPid, 'share scoped lock');
      expect(settled).toBe(false);

      await holder.query('COMMIT');
      await expect(checked).resolves.toBe(false);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });
});
