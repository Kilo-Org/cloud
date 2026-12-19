import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq, or } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { refreshGrants } from '../../src/db/schema';
import { revokeFirstPartyGrants } from '../../src/grants/end';
import { TestDatabase, insertAccount, insertDeviceSession, waitForLockWaiters } from './harness';

/**
 * The set-based first-party revocation cascade against the migrated schema: a matched root or
 * standalone widget revokes every active descendant widget through the recursive CTE, with
 * parent-linked audits and feed entries.
 */

let db: TestDatabase;
let owner: pg.Client;
let store: IdentityStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  store = new IdentityStore(await db.connect('uts_app_a'));
});
afterAll(() => db.drop());

async function insertGrant(
  accountId: string,
  sessionId: string,
  jkt: Buffer,
  options: {
    parentGrantId?: string;
    auditEnvironment?: string;
    grantId?: string;
    client?: pg.Client;
  } = {}
): Promise<string> {
  const id = options.grantId ?? randomUUID();
  const parentGrantId = options.parentGrantId ?? null;
  await (options.client ?? owner).query(
    `INSERT INTO uts.refresh_grants (id, account_id, device_session_id, client_id, client_class,
       token_hash, dpop_jkt, allowed_scopes, idle_expires_at, expires_at, parent_grant_id,
       audit_environment)
     VALUES ($1, $2, $3, 'kilo-mobile', 'mobile', $4, $5, $6,
       now() + interval '60 days', now() + interval '365 days', $7, $8)`,
    [
      id,
      accountId,
      sessionId,
      randomBytes(32),
      jkt,
      parentGrantId === null
        ? ['kilo-api:home-widget.use', 'kilo-api:profile.read']
        : ['kilo-api:home-widget.use'],
      parentGrantId,
      parentGrantId === null ? null : (options.auditEnvironment ?? 'development'),
    ]
  );
  return id;
}

function orderedUuid(prefix: string): string {
  const middle = randomBytes(2).toString('hex');
  const tail = randomBytes(6).toString('hex');
  return `${prefix.repeat(8)}-${middle}-4000-8000-${tail}`;
}

async function grantStatuses(ids: readonly string[]) {
  const result = await owner.query<{ id: string; status: string; revoke_reason: string | null }>(
    `SELECT id, status, revoke_reason FROM uts.refresh_grants
     WHERE id = ANY($1::uuid[])
     ORDER BY id`,
    [ids]
  );
  return result.rows;
}

describe('the first-party grant revocation cascade', () => {
  it('revokes a multi-level widget chain from a matched root', async () => {
    const accountId = await insertAccount(owner);
    const sessionId = await insertDeviceSession(owner, accountId, 'mobile');
    const jkt = randomBytes(32);
    const rootId = await insertGrant(accountId, sessionId, jkt);
    const childId = await insertGrant(accountId, sessionId, jkt, { parentGrantId: rootId });
    const grandchildId = await insertGrant(accountId, sessionId, jkt, {
      parentGrantId: childId,
    });

    const result = await store.transaction(tx =>
      revokeFirstPartyGrants(tx, eq(refreshGrants.id, rootId), 'member_removed', 'credential', {
        singleGrantId: rootId,
      })
    );

    expect(result.direct.map(row => row.id)).toEqual([rootId]);
    expect(result.cascaded.map(row => row.id).sort()).toEqual([childId, grandchildId].sort());
    expect(await grantStatuses([rootId, childId, grandchildId])).toEqual(
      [rootId, childId, grandchildId].sort().map(id => ({
        id,
        status: 'revoked',
        revoke_reason: 'member_removed',
      }))
    );
    expect(
      (
        await owner.query<{ status: string }>(
          'SELECT status FROM uts.device_sessions WHERE id = $1',
          [sessionId]
        )
      ).rows[0]?.status
    ).toBe('revoked');

    const audits = await owner.query<{
      grant_id: string;
      parent_grant_id: string;
      reason: string;
    }>(
      `SELECT event #>> '{data,attributes,grantId}' AS grant_id,
         event #>> '{data,attributes,parentGrantId}' AS parent_grant_id,
         event #>> '{data,attributes,reason}' AS reason
       FROM uts.audit_events
       WHERE account_id = $1 AND event_type = 'ai.kilo.uts.grant.revoked'
       ORDER BY id`,
      [accountId]
    );
    expect(audits.rows.sort((a, b) => a.grant_id.localeCompare(b.grant_id))).toEqual(
      [
        { grant_id: childId, parent_grant_id: rootId, reason: 'member_removed' },
        { grant_id: grandchildId, parent_grant_id: childId, reason: 'member_removed' },
      ].sort((a, b) => a.grant_id.localeCompare(b.grant_id))
    );

    const feed = await owner.query<{ subject_id: string }>(
      `SELECT subject_id FROM uts.revocations
       WHERE kind = 'grant' AND subject_id = ANY($1::text[])
       ORDER BY subject_id`,
      [[rootId, childId, grandchildId]]
    );
    expect(feed.rows.map(row => row.subject_id)).toEqual([rootId, childId, grandchildId].sort());
  });

  it('revokes a nested chain from a matched standalone widget and leaves its parent active', async () => {
    const accountId = await insertAccount(owner);
    const sessionId = await insertDeviceSession(owner, accountId, 'mobile');
    const jkt = randomBytes(32);
    const rootId = await insertGrant(accountId, sessionId, jkt);
    const widgetId = await insertGrant(accountId, sessionId, jkt, { parentGrantId: rootId });
    const childId = await insertGrant(accountId, sessionId, jkt, { parentGrantId: widgetId });
    const grandchildId = await insertGrant(accountId, sessionId, jkt, { parentGrantId: childId });

    const result = await store.transaction(tx =>
      revokeFirstPartyGrants(tx, eq(refreshGrants.id, widgetId), 'member_removed', 'conservative', {
        singleGrantId: widgetId,
      })
    );

    expect(result.direct.map(row => row.id)).toEqual([widgetId]);
    expect(result.cascaded.map(row => row.id).sort()).toEqual([childId, grandchildId].sort());
    expect(await grantStatuses([rootId, widgetId, childId, grandchildId])).toEqual(
      [
        { id: rootId, status: 'active', revoke_reason: null },
        ...[widgetId, childId, grandchildId]
          .sort()
          .map(id => ({ id, status: 'revoked', revoke_reason: 'member_removed' })),
      ].sort((a, b) => a.id.localeCompare(b.id))
    );
    expect(
      (
        await owner.query<{ status: string }>(
          'SELECT status FROM uts.device_sessions WHERE id = $1',
          [sessionId]
        )
      ).rows[0]?.status
    ).toBe('active');
  });

  it('locks a standalone widget chain parent-first so a root cascade cannot deadlock', async () => {
    const accountId = await insertAccount(owner);
    const sessionId = await insertDeviceSession(owner, accountId, 'mobile');
    const jkt = randomBytes(32);
    const rootId = await insertGrant(accountId, sessionId, jkt);
    const parentId = await insertGrant(accountId, sessionId, jkt, {
      parentGrantId: rootId,
      grantId: orderedUuid('f'),
    });
    const widgetId = await insertGrant(accountId, sessionId, jkt, {
      parentGrantId: parentId,
      grantId: orderedUuid('1'),
    });
    const childId = await insertGrant(accountId, sessionId, jkt, { parentGrantId: widgetId });

    const blocker = await db.connectAsOwner();
    const observer = await db.connectAsOwner();
    await blocker.query('BEGIN');
    const { rows: pidRows } = await blocker.query<{ pid: number }>(
      'SELECT pg_backend_pid() AS pid'
    );
    const blockerPid = pidRows[0]?.pid;
    if (blockerPid === undefined) throw new Error('blocker has no backend pid');
    await blocker.query('SELECT id FROM uts.refresh_grants WHERE id = $1 FOR UPDATE', [parentId]);

    const pending = store.transaction(tx =>
      revokeFirstPartyGrants(
        tx,
        and(
          eq(refreshGrants.accountId, accountId),
          or(eq(refreshGrants.id, widgetId), eq(refreshGrants.parentGrantId, widgetId))
        ),
        'member_removed',
        'conservative'
      )
    );
    // A failed assertion must not leave the blocked promise unhandled.
    void pending.catch(() => undefined);
    let committed = false;
    try {
      await waitForLockWaiters(observer, blockerPid, 1);

      const probe = await db.connectAsOwner();
      try {
        await probe.query('BEGIN');
        const lockedWidget = await probe.query(
          'SELECT id FROM uts.refresh_grants WHERE id = $1 FOR UPDATE NOWAIT',
          [widgetId]
        );
        expect(lockedWidget.rowCount).toBe(1);
        await probe.query('ROLLBACK');
      } finally {
        await probe.end();
      }

      await blocker.query('COMMIT');
      committed = true;
    } finally {
      if (!committed) await blocker.query('ROLLBACK').catch(() => undefined);
      await blocker.end();
      await pending.catch(() => undefined);
      await observer.end();
    }
    const result = await pending;

    expect(result.direct.map(row => row.id).sort()).toEqual([childId, widgetId].sort());
    expect(result.cascaded).toEqual([]);
    expect(await grantStatuses([rootId, parentId, widgetId, childId])).toEqual(
      [
        { id: rootId, status: 'active', revoke_reason: null },
        { id: parentId, status: 'active', revoke_reason: null },
        ...[widgetId, childId].sort().map(id => ({
          id,
          status: 'revoked',
          revoke_reason: 'member_removed',
        })),
      ].sort((a, b) => a.id.localeCompare(b.id))
    );
  });

  it('does not overwrite a target a concurrent transaction revoked while it waited', async () => {
    const accountId = await insertAccount(owner);
    const sessionId = await insertDeviceSession(owner, accountId, 'mobile');
    const jkt = randomBytes(32);
    const rootId = await insertGrant(accountId, sessionId, jkt);
    const childId = await insertGrant(accountId, sessionId, jkt, {
      parentGrantId: rootId,
      auditEnvironment: 'development',
    });

    const blocker = await db.connectAsOwner();
    const observer = await db.connectAsOwner();
    await blocker.query('BEGIN');
    const { rows: pidRows } = await blocker.query<{ pid: number }>(
      'SELECT pg_backend_pid() AS pid'
    );
    const blockerPid = pidRows[0]?.pid;
    if (blockerPid === undefined) throw new Error('blocker has no backend pid');
    const { rows: revokedRows } = await blocker.query<{ revoked_at: string }>(
      `UPDATE uts.refresh_grants
       SET status = 'revoked', revoked_at = now(), revoke_reason = 'user_revoke'
       WHERE id = $1
       RETURNING revoked_at::text AS revoked_at`,
      [childId]
    );
    const revokedAt = revokedRows[0]?.revoked_at;

    const pending = store.transaction(tx =>
      revokeFirstPartyGrants(
        tx,
        eq(refreshGrants.id, rootId),
        'member_removed',
        'conservative',
        { singleGrantId: rootId }
      )
    );
    // A failed assertion must not leave the blocked promise unhandled.
    void pending.catch(() => undefined);
    let committed = false;
    try {
      await waitForLockWaiters(observer, blockerPid, 1);
      await blocker.query('COMMIT');
      committed = true;
    } finally {
      if (!committed) await blocker.query('ROLLBACK').catch(() => undefined);
      await blocker.end();
      await pending.catch(() => undefined);
      await observer.end();
    }
    const result = await pending;

    expect(result.direct.map(row => row.id)).toEqual([rootId]);
    expect(result.cascaded).toEqual([]);
    expect(await grantStatuses([rootId, childId])).toEqual(
      [
        { id: rootId, status: 'revoked', revoke_reason: 'member_removed' },
        { id: childId, status: 'revoked', revoke_reason: 'user_revoke' },
      ].sort((a, b) => a.id.localeCompare(b.id))
    );
    const { rows: childRows } = await owner.query<{ revoked_at: string }>(
      'SELECT revoked_at::text AS revoked_at FROM uts.refresh_grants WHERE id = $1',
      [childId]
    );
    expect(childRows[0]?.revoked_at).toBe(revokedAt);
    const audits = await owner.query<{ grant_id: string }>(
      `SELECT event #>> '{data,attributes,grantId}' AS grant_id
       FROM uts.audit_events
       WHERE account_id = $1 AND event_type = 'ai.kilo.uts.grant.revoked'`,
      [accountId]
    );
    expect(audits.rows).toEqual([]);
  });

  it('waits for an in-flight widget insert before revoking the matched widget tree', async () => {
    const accountId = await insertAccount(owner);
    const sessionId = await insertDeviceSession(owner, accountId, 'mobile');
    const jkt = randomBytes(32);
    const rootId = await insertGrant(accountId, sessionId, jkt);
    const parentId = await insertGrant(accountId, sessionId, jkt, { parentGrantId: rootId });
    const widgetId = await insertGrant(accountId, sessionId, jkt, { parentGrantId: parentId });

    const blocker = await db.connectAsOwner();
    const observer = await db.connectAsOwner();
    await blocker.query('BEGIN');
    const { rows: pidRows } = await blocker.query<{ pid: number }>(
      'SELECT pg_backend_pid() AS pid'
    );
    const blockerPid = pidRows[0]?.pid;
    if (blockerPid === undefined) throw new Error('blocker has no backend pid');
    await blocker.query('SELECT id FROM uts.refresh_grants WHERE id = $1 FOR NO KEY UPDATE', [
      widgetId,
    ]);
    const childId = await insertGrant(accountId, sessionId, jkt, {
      parentGrantId: widgetId,
      auditEnvironment: 'development',
      client: blocker,
    });

    const pending = store.transaction(tx =>
      revokeFirstPartyGrants(tx, eq(refreshGrants.id, widgetId), 'member_removed', 'conservative', {
        singleGrantId: widgetId,
      })
    );
    // A failed assertion must not leave the blocked promise unhandled.
    void pending.catch(() => undefined);
    let committed = false;
    try {
      await waitForLockWaiters(observer, blockerPid, 1);
      await blocker.query('COMMIT');
      committed = true;
    } finally {
      if (!committed) await blocker.query('ROLLBACK').catch(() => undefined);
      await blocker.end();
      await pending.catch(() => undefined);
      await observer.end();
    }
    const result = await pending;

    expect(result.direct.map(row => row.id)).toEqual([widgetId]);
    expect(result.cascaded.map(row => row.id)).toEqual([childId]);
    expect(await grantStatuses([rootId, parentId, widgetId, childId])).toEqual(
      [
        { id: rootId, status: 'active', revoke_reason: null },
        { id: parentId, status: 'active', revoke_reason: null },
        { id: widgetId, status: 'revoked', revoke_reason: 'member_removed' },
        { id: childId, status: 'revoked', revoke_reason: 'member_removed' },
      ].sort((a, b) => a.id.localeCompare(b.id))
    );
    const audits = await owner.query<{ grant_id: string; parent_grant_id: string }>(
      `SELECT event #>> '{data,attributes,grantId}' AS grant_id,
         event #>> '{data,attributes,parentGrantId}' AS parent_grant_id
       FROM uts.audit_events
       WHERE account_id = $1 AND event_type = 'ai.kilo.uts.grant.revoked'`,
      [accountId]
    );
    expect(audits.rows).toEqual([{ grant_id: childId, parent_grant_id: widgetId }]);
  });
});
