import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { refreshGrants } from '../../src/db/schema';
import { revokeFirstPartyGrants } from '../../src/grants/end';
import { TestDatabase, insertAccount, insertDeviceSession } from './harness';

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
  options: { parentGrantId?: string; auditEnvironment?: string } = {}
): Promise<string> {
  const id = randomUUID();
  const parentGrantId = options.parentGrantId ?? null;
  await owner.query(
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
});
