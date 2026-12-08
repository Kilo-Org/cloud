import { randomUUID } from 'node:crypto';
import { tokenKid } from '@kilocode/uts-contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { KID_REVOCATION_MIN_LIFETIME_MS, recordKidRevocation } from '../../src/keys/revoke-store';
import { TestDatabase, insertAccount, randomHash, sqlStateOf } from './harness';

/** The emergency key removal's write (design 5.7): the live `kid` row, its audit row, the
 * 24-hour tombstone floor, and the read-back a repeated removal gets. */

const KID = tokenKid(7, 'A'.repeat(43));

let db: TestDatabase;
let store: IdentityStore;
/** The approving operator: a real account holding a live, freshly stepped-up browser session. */
let staff: { accountId: string; sessionId: string };

beforeAll(async () => {
  db = await TestDatabase.create();
  store = new IdentityStore(await db.connect('uts_app_a'));
  const owner = await db.connectAsOwner();
  const accountId = await insertAccount(owner);
  const {
    rows: [browser],
  } = await owner.query<{ id: string }>(
    `INSERT INTO uts.browser_sessions
       (account_id, auth_time, amr, handle_hash, handle_issued_at, handle_auth_time, handle_amr,
        expires_at, idle_expires_at)
     VALUES ($1, now(), '{passkey}', $2, now(), now(), '{passkey}', now() + interval '30 days',
       now() + interval '14 days')
     RETURNING id`,
    [accountId, randomHash()]
  );
  if (browser === undefined) throw new Error('the staff browser session insert returned no row');
  staff = { accountId, sessionId: browser.id };
});
afterAll(() => db.drop());

type Row = {
  subject_id: string;
  revoked_before: string | null;
  revoked_at: Date;
  feed_expires_at: Date;
};

const record = (revokeUntil: number, removedAt = Date.now()) =>
  store.transaction(tx =>
    recordKidRevocation(tx, {
      environment: 'development',
      kid: KID,
      removal: { kid: KID, signer: 7, removedAt, revokeUntil },
      ...staff,
    })
  );

describe('the kid revocation write', () => {
  it('writes one live kid entry floored at the verifier key-set hold, and its audit row', async () => {
    const removedAt = Date.now();
    const entries = await record(removedAt + 70 * 60_000, removedAt);
    const [entry] = entries;
    if (entry === undefined) throw new Error('the write returned no entry');
    expect(entry).toMatchObject({ kind: 'kid', id: KID, revokedBefore: null });
    // The removal's own window is 70 minutes; the tombstone keeps the kid revoked for a day.
    expect(entry.expiresAt).toBeGreaterThanOrEqual(removedAt + KID_REVOCATION_MIN_LIFETIME_MS);

    const owner = await db.connectAsOwner();
    const { rows } = await owner.query<Row>(
      `SELECT subject_id, revoked_before, revoked_at, feed_expires_at
         FROM uts.revocations WHERE kind = 'kid' AND subject_id = $1`,
      [KID]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.revoked_before).toBeNull();
    expect(rows[0]?.feed_expires_at.getTime()).toBe(entry.expiresAt);

    // The audit row names the approving operator and the session that proved its step-up.
    const audit = await owner.query<{ account_id: string | null; event: Record<string, unknown> }>(
      `SELECT account_id, event FROM uts.audit_events
        WHERE event_type = 'ai.kilo.uts.kid.revoked' ORDER BY id DESC LIMIT 1`
    );
    expect(audit.rows[0]?.account_id).toBe(staff.accountId);
    const event = audit.rows[0]?.event as {
      data: { actor: { kind: string; id: string }; attributes: Record<string, unknown> };
    };
    expect(event.data.actor).toEqual({ kind: 'user', id: staff.accountId });
    expect(event.data.attributes).toMatchObject({
      kid: KID,
      signer: 7,
      requestingWorkload: 'web',
      staffSessionId: staff.sessionId,
    });
  });

  it('returns the live row on a repeat without moving revoked_at, and keeps a later window', async () => {
    const owner = await db.connectAsOwner();
    const first = await owner.query<Row>(
      `SELECT revoked_at, feed_expires_at FROM uts.revocations
        WHERE kind = 'kid' AND subject_id = $1`,
      [KID]
    );
    const repeat = await record(Date.now() + 60 * 60_000);
    expect(repeat).toHaveLength(1);
    expect(repeat[0]?.id).toBe(KID);
    const after = await owner.query<Row>(
      `SELECT revoked_at, feed_expires_at FROM uts.revocations
        WHERE kind = 'kid' AND subject_id = $1`,
      [KID]
    );
    expect(after.rows).toHaveLength(1);
    expect(after.rows[0]?.revoked_at.getTime()).toBe(first.rows[0]?.revoked_at.getTime());
    // A repeat never shortens the window; it may only move it later.
    expect(after.rows[0]?.feed_expires_at.getTime()).toBeGreaterThanOrEqual(
      first.rows[0]?.feed_expires_at.getTime() ?? 0
    );

    // A removal window past the floor wins over the floor.
    const far = Date.now() + 3 * 24 * 60 * 60_000;
    const entries = await record(far);
    expect(entries[0]?.expiresAt).toBeGreaterThanOrEqual(far);
  });

  it('refuses an operator with no live stepped-up session, and one mismatched to it, with 42501', async () => {
    // The app login itself calls the routine: the SQL boundary, not the caller's word, must
    // refuse a forged attribution before anything is written.
    const app = await db.connect('uts_app_a');
    const forgedKid = tokenKid(8, 'B'.repeat(43));
    const callAs = (accountId: string, sessionId: string) =>
      app.query(
        `SELECT kind, id, revoked_before, revoked_at, expires_at
           FROM uts.revoke_signing_key('development', $1, now() + interval '1 day', $2, 8, 0, $3)`,
        [forgedKid, accountId, sessionId]
      );
    // No such account or session at all.
    await expect(
      sqlStateOf(() => callAs(`oauth/forged-${randomUUID()}`, randomUUID()))
    ).resolves.toBe('42501');
    // The staff session exists, but it is not this account's session.
    await expect(
      sqlStateOf(() => callAs(`oauth/forged-${randomUUID()}`, staff.sessionId))
    ).resolves.toBe('42501');
    // The staff account exists, but the named session is not its live stepped-up one.
    await expect(sqlStateOf(() => callAs(staff.accountId, randomUUID()))).resolves.toBe('42501');

    const owner = await db.connectAsOwner();
    const { rows } = await owner.query(
      `SELECT subject_id FROM uts.revocations WHERE kind = 'kid' AND subject_id = $1`,
      [forgedKid]
    );
    expect(rows).toHaveLength(0);
  });
});
