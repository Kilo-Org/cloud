import { createDrizzleClient, type DrizzleClient, type WorkerDb } from '@kilocode/db/client';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { lockScopedUploadAccess, lockSessionUploadAccess } from '../../src/ingest/scoped-upload';

const revision = '11111111-1111-4111-8111-111111111111';
const nonce = crypto.randomUUID().replaceAll('-', '');
const userId = `oauth/scoped-upload-${nonce}`;
const blockedUserId = `oauth/scoped-upload-blocked-${nonce}`;
const parentOrg = crypto.randomUUID();
const directOrg = crypto.randomUUID();
const inheritedOrg = crypto.randomUUID();
const deletedTargetOrg = crypto.randomUUID();
const deletedParentOrg = crypto.randomUUID();
const deletedParentChildOrg = crypto.randomUUID();
const plainMemberParentOrg = crypto.randomUUID();
const plainMemberChildOrg = crypto.randomUUID();
const sessions = {
  personal: `ses_scopedpersonal${nonce}`,
  scopedPersonal: `ses_scopedscoped${nonce}`,
  direct: `ses_scopeddirect${nonce}`,
  inherited: `ses_scopedinherited${nonce}`,
  deletedTarget: `ses_scopeddeletedtarget${nonce}`,
  deletedParentChild: `ses_scopeddeletedparent${nonce}`,
  plainMemberChild: `ses_scopedplainmember${nonce}`,
  blocked: `ses_scopedblocked${nonce}`,
};

let client: DrizzleClient;
let holder: DrizzleClient;
let revisions: Record<string, string>;

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local migrated test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('Scoped upload lock tests require a local PostgreSQL database');
  }
  client = createDrizzleClient({ connectionString, poolConfig: { max: 2 }, ssl: false });
  holder = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
});

afterAll(async () => {
  if (!client) return;
  await cleanup();
  await Promise.all([client.pool.end(), holder?.pool.end()]);
});

async function cleanup() {
  await client.db.execute(
    sql`DELETE FROM cli_sessions_v2 WHERE kilo_user_id IN (${userId}, ${blockedUserId})`
  );
  await client.db.execute(sql`
    DELETE FROM organization_memberships
    WHERE kilo_user_id IN (${userId}, ${blockedUserId})
       OR organization_id IN (
         ${parentOrg}::uuid, ${directOrg}::uuid, ${inheritedOrg}::uuid,
         ${deletedTargetOrg}::uuid, ${deletedParentOrg}::uuid,
         ${deletedParentChildOrg}::uuid, ${plainMemberParentOrg}::uuid,
         ${plainMemberChildOrg}::uuid
       )
  `);
  await client.db.execute(sql`
    UPDATE organizations SET parent_organization_id = NULL
    WHERE id IN (
      ${parentOrg}::uuid, ${directOrg}::uuid, ${inheritedOrg}::uuid,
      ${deletedTargetOrg}::uuid, ${deletedParentOrg}::uuid,
      ${deletedParentChildOrg}::uuid, ${plainMemberParentOrg}::uuid,
      ${plainMemberChildOrg}::uuid
    )
  `);
  await client.db.execute(sql`
    DELETE FROM organizations
    WHERE id IN (
      ${parentOrg}::uuid, ${directOrg}::uuid, ${inheritedOrg}::uuid,
      ${deletedTargetOrg}::uuid, ${deletedParentOrg}::uuid,
      ${deletedParentChildOrg}::uuid, ${plainMemberParentOrg}::uuid,
      ${plainMemberChildOrg}::uuid
    )
  `);
  await client.db.execute(
    sql`DELETE FROM kilocode_users WHERE id IN (${userId}, ${blockedUserId})`
  );
}

beforeEach(async () => {
  await cleanup();
  await client.db.execute(sql`
    INSERT INTO kilocode_users (
      id, google_user_email, google_user_name, google_user_image_url, stripe_customer_id
    ) VALUES (
      ${userId}, ${`${nonce}@scoped-upload.test`}, 'Scoped Upload', '', ${`cus_${nonce}`}
    ), (
      ${blockedUserId}, ${`blocked-${nonce}@scoped-upload.test`}, 'Blocked', '', ${`cus_blocked_${nonce}`}
    )
  `);
  await client.db.execute(sql`
    UPDATE kilocode_users
    SET blocked_at = now(), blocked_reason = 'blocked'
    WHERE id = ${blockedUserId}
  `);
  await client.db.execute(sql`
    INSERT INTO organizations (id, name, parent_organization_id, deleted_at)
    VALUES
      (${parentOrg}::uuid, 'Parent', NULL, NULL),
      (${directOrg}::uuid, 'Direct', ${parentOrg}::uuid, NULL),
      (${inheritedOrg}::uuid, 'Inherited', ${parentOrg}::uuid, NULL),
      (${deletedTargetOrg}::uuid, 'Deleted target', ${parentOrg}::uuid, now()),
      (${deletedParentOrg}::uuid, 'Deleted parent', NULL, now()),
      (${deletedParentChildOrg}::uuid, 'Deleted parent child', ${deletedParentOrg}::uuid, NULL),
      (${plainMemberParentOrg}::uuid, 'Plain member parent', NULL, NULL),
      (${plainMemberChildOrg}::uuid, 'Plain member child', ${plainMemberParentOrg}::uuid, NULL)
  `);
  await client.db.execute(sql`
    INSERT INTO organization_memberships (organization_id, kilo_user_id, role)
    VALUES
      (${parentOrg}::uuid, ${userId}, 'owner'),
      (${directOrg}::uuid, ${userId}, 'member'),
      (${deletedParentOrg}::uuid, ${userId}, 'owner'),
      (${plainMemberParentOrg}::uuid, ${userId}, 'member')
  `);
  await client.db.execute(sql`
    INSERT INTO cli_sessions_v2 (
      session_id, kilo_user_id, organization_id, ingest_scope_revision, cloud_agent_worktree_id
    ) VALUES
      (${sessions.personal}, ${userId}, NULL, ${revision}::uuid, NULL),
      (${sessions.scopedPersonal}, ${userId}, NULL, ${revision}::uuid, 'worktree'),
      (${sessions.direct}, ${userId}, ${directOrg}::uuid, ${revision}::uuid, NULL),
      (${sessions.inherited}, ${userId}, ${inheritedOrg}::uuid, ${revision}::uuid, NULL),
      (${sessions.deletedTarget}, ${userId}, ${deletedTargetOrg}::uuid, ${revision}::uuid, NULL),
      (${sessions.deletedParentChild}, ${userId}, ${deletedParentChildOrg}::uuid, ${revision}::uuid, NULL),
      (${sessions.plainMemberChild}, ${userId}, ${plainMemberChildOrg}::uuid, ${revision}::uuid, NULL),
      (${sessions.blocked}, ${blockedUserId}, NULL, ${revision}::uuid, NULL)
  `);
  const revisionRows = await client.db.execute<{
    session_id: string;
    ingest_scope_revision: string;
  }>(
    sql`SELECT session_id, ingest_scope_revision FROM cli_sessions_v2 WHERE kilo_user_id = ${userId}`
  );
  revisions = Object.fromEntries(
    revisionRows.rows.map(row => [row.session_id, row.ingest_scope_revision])
  );
});

async function access(sessionId: string, organizationId: string | null) {
  return client.db.transaction(tx => lockScopedUploadAccess(tx, userId, sessionId, organizationId));
}

async function probeOrgLock(organizationId: string): Promise<boolean> {
  try {
    await holder.pool.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE NOWAIT', [
      organizationId,
    ]);
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === '55P03') return false;
    throw error;
  }
}

async function probeMembershipLock(organizationId: string): Promise<boolean> {
  try {
    await holder.pool.query(
      'SELECT id FROM organization_memberships WHERE organization_id = $1 AND kilo_user_id = $2 FOR UPDATE NOWAIT',
      [organizationId, userId]
    );
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === '55P03') return false;
    throw error;
  }
}

async function probeSessionLock(sessionId: string): Promise<boolean> {
  try {
    await holder.pool.query(
      'SELECT session_id FROM cli_sessions_v2 WHERE session_id = $1 AND kilo_user_id = $2 FOR UPDATE NOWAIT',
      [sessionId, userId]
    );
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === '55P03') return false;
    throw error;
  }
}

async function probeUserLock(): Promise<boolean> {
  try {
    await holder.pool.query('SELECT id FROM kilocode_users WHERE id = $1 FOR UPDATE NOWAIT', [
      userId,
    ]);
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === '55P03') return false;
    throw error;
  }
}

async function whileLocked<T>(
  run: (tx: Pick<WorkerDb, 'execute'>) => Promise<T>,
  observe: () => Promise<void>
): Promise<T> {
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  let locked!: () => void;
  const acquired = new Promise<void>(resolve => {
    locked = resolve;
  });
  const transaction = client.db.transaction(async tx => {
    const result = await run(tx);
    locked();
    await gate;
    return result;
  });
  await Promise.race([
    acquired,
    transaction.then(() => {
      throw new Error('transaction ended before the lock was observed');
    }),
  ]);
  let observationError: unknown;
  let failed = false;
  try {
    await observe();
  } catch (error) {
    observationError = error;
    failed = true;
  }
  release();
  const result = await transaction;
  if (failed) throw observationError;
  return result;
}

describe('scoped upload locks', () => {
  it('resolves personal, direct, inherited, and refused paths against PostgreSQL', async () => {
    await expect(access(sessions.personal, null)).resolves.toEqual({
      organizationId: null,
      revision: revisions[sessions.personal],
      personalDiffEligible: true,
    });
    await expect(access(sessions.scopedPersonal, null)).resolves.toEqual({
      organizationId: null,
      revision: revisions[sessions.scopedPersonal],
      personalDiffEligible: false,
    });
    await expect(access(sessions.direct, directOrg)).resolves.toEqual({
      organizationId: directOrg,
      revision: revisions[sessions.direct],
      personalDiffEligible: false,
    });
    await expect(access(sessions.inherited, inheritedOrg)).resolves.toEqual({
      organizationId: inheritedOrg,
      revision: revisions[sessions.inherited],
      personalDiffEligible: false,
    });
    await expect(access(sessions.deletedTarget, deletedTargetOrg)).resolves.toBe(false);
    await expect(access(sessions.deletedParentChild, deletedParentChildOrg)).resolves.toBe(false);
    await expect(access(sessions.plainMemberChild, plainMemberChildOrg)).resolves.toBe(false);
    await expect(access(sessions.direct, inheritedOrg)).resolves.toBe(false);
    await expect(access(sessions.direct, null)).resolves.toBe(false);
    await expect(
      client.db.transaction(tx => lockScopedUploadAccess(tx, userId, 'missing', null))
    ).resolves.toBe(false);
    await expect(
      client.db.transaction(tx => lockScopedUploadAccess(tx, blockedUserId, sessions.blocked, null))
    ).resolves.toBe(false);
    await expect(
      client.db.transaction(tx => lockSessionUploadAccess(tx, userId, sessions.inherited))
    ).resolves.toEqual({
      organizationId: inheritedOrg,
      revision: revisions[sessions.inherited],
      personalDiffEligible: false,
    });
  });

  it('locks the account, session, and direct membership without touching the parent path', async () => {
    const result = await whileLocked(
      tx => lockScopedUploadAccess(tx, userId, sessions.direct, directOrg),
      async () => {
        expect(await probeUserLock()).toBe(false);
        expect(await probeSessionLock(sessions.direct)).toBe(false);
        expect(await probeOrgLock(directOrg)).toBe(false);
        expect(await probeMembershipLock(directOrg)).toBe(false);
        expect(await probeOrgLock(parentOrg)).toBe(true);
        expect(await probeMembershipLock(parentOrg)).toBe(true);
      }
    );
    expect(result).toEqual({
      organizationId: directOrg,
      revision: revisions[sessions.direct],
      personalDiffEligible: false,
    });
  });

  it('locks inherited parent rows only when direct membership is absent', async () => {
    const result = await whileLocked(
      tx => lockScopedUploadAccess(tx, userId, sessions.inherited, inheritedOrg),
      async () => {
        expect(await probeOrgLock(inheritedOrg)).toBe(false);
        expect(await probeOrgLock(parentOrg)).toBe(false);
        expect(await probeMembershipLock(parentOrg)).toBe(false);
      }
    );
    expect(result).toEqual({
      organizationId: inheritedOrg,
      revision: revisions[sessions.inherited],
      personalDiffEligible: false,
    });
  });

  it('skips organization lookups for personal sessions', async () => {
    const result = await whileLocked(
      tx => lockScopedUploadAccess(tx, userId, sessions.personal, null),
      async () => {
        expect(await probeUserLock()).toBe(false);
        expect(await probeSessionLock(sessions.personal)).toBe(false);
        expect(await probeOrgLock(parentOrg)).toBe(true);
        expect(await probeMembershipLock(parentOrg)).toBe(true);
      }
    );
    expect(result).toEqual({
      organizationId: null,
      revision: revisions[sessions.personal],
      personalDiffEligible: true,
    });
  });
});
