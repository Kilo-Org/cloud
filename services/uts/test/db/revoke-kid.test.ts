import { tokenKid } from '@kilocode/uts-contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { KID_REVOCATION_MIN_LIFETIME_MS, recordKidRevocation } from '../../src/keys/revoke-store';
import { TestDatabase } from './harness';

/** The emergency key removal's write (design 5.7): the live `kid` row, its audit row, the
 * 24-hour tombstone floor, and the read-back a repeated removal gets. */

const KID = tokenKid(7, 'A'.repeat(43));
const REMOVAL = { kid: KID, signer: 7, removedAt: Date.now(), revokeUntil: 0 };
const STAFF = { accountId: 'staff-account-1', sessionId: 'staff-session-1' };

let db: TestDatabase;
let store: IdentityStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  store = new IdentityStore(await db.connect('uts_app_a'));
});
afterAll(() => db.drop());

type Row = {
  subject_id: string;
  revoked_before: string | null;
  revoked_at: Date;
  feed_expires_at: Date;
};

const record = (revokeUntil: number) =>
  store.transaction(tx =>
    recordKidRevocation(tx, {
      environment: 'development',
      kid: KID,
      removal: { ...REMOVAL, revokeUntil },
      ...STAFF,
    })
  );

describe('the kid revocation write', () => {
  it('writes one live kid entry floored at the verifier key-set hold, and its audit row', async () => {
    const before = Date.now();
    const entries = await record(before + 70 * 60_000);
    const [entry] = entries;
    if (entry === undefined) throw new Error('the write returned no entry');
    expect(entry).toMatchObject({ kind: 'kid', id: KID, revokedBefore: null });
    // The removal's own window is 70 minutes; the tombstone keeps the kid revoked for a day.
    expect(entry.expiresAt).toBeGreaterThanOrEqual(before + KID_REVOCATION_MIN_LIFETIME_MS);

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
    expect(audit.rows[0]?.account_id).toBe(STAFF.accountId);
    const event = audit.rows[0]?.event as {
      data: { actor: { kind: string; id: string }; attributes: Record<string, unknown> };
    };
    expect(event.data.actor).toEqual({ kind: 'user', id: STAFF.accountId });
    expect(event.data.attributes).toMatchObject({
      kid: KID,
      signer: 7,
      requestingWorkload: 'web',
      staffSessionId: STAFF.sessionId,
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
});
