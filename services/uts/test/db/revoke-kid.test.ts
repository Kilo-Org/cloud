import { tokenKid } from '@kilocode/uts-contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore, IdentityStoreError } from '../../src/db/client';
import { KID_REVOCATION_MIN_LIFETIME_MS, recordKidRevocation } from '../../src/keys/revoke-store';
import {
  TestDatabase,
  auditEvent,
  insertAccount,
  insertAudit,
  randomHash,
  sqlStateOf,
} from './harness';

/** The emergency key removal's write (design 5.7): the live `kid` row, its audit row, the
 * 24-hour tombstone floor, and the read-back a repeated removal gets. The write runs as a real
 * `uts_kid_revoker_a` login — the 0048 capability role, never `uts_owner` (NOLOGIN) and never
 * the app login, which 0028's guard and the routine's EXECUTE grant both refuse. */

const KID = tokenKid(7, 'A'.repeat(43));

let db: TestDatabase;
/** The app login's store: it must never be able to record a `kid` revocation. */
let appStore: IdentityStore;
/** The operator login's store (a real `uts_kid_revoker_a` login), as `IDENTITY_STORE_OPERATOR` serves. */
let operatorStore: IdentityStore;
/** The approving operator: a real account holding a live, freshly stepped-up browser session. */
let staff: { accountId: string; sessionId: string };
/** The first removal's signer receipt time, reused verbatim by its retry. */
let firstRemovedAt: number;

beforeAll(async () => {
  db = await TestDatabase.create();
  appStore = new IdentityStore(await db.connect('uts_app_a'));
  operatorStore = new IdentityStore(await db.connect('uts_kid_revoker_a'));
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

const recordOn = (store: IdentityStore, kid: string, revokeUntil: number, removedAt: number) =>
  store.transaction(tx =>
    recordKidRevocation(tx, {
      environment: 'development',
      kid,
      removal: { kid, signer: 7, removedAt, revokeUntil },
      ...staff,
    })
  );

const record = (revokeUntil: number, removedAt: number) =>
  recordOn(operatorStore, KID, revokeUntil, removedAt);

describe('the kid revocation write', () => {
  it('writes one live kid entry floored at the verifier key-set hold, and its audit row', async () => {
    firstRemovedAt = Date.now();
    const entries = await record(firstRemovedAt + 70 * 60_000, firstRemovedAt);
    const [entry] = entries;
    if (entry === undefined) throw new Error('the write returned no entry');
    expect(entry).toMatchObject({ kind: 'kid', id: KID, revokedBefore: null });
    // The removal's own window is 70 minutes; the tombstone keeps the kid revoked for a day.
    expect(entry.expiresAt).toBeGreaterThanOrEqual(firstRemovedAt + KID_REVOCATION_MIN_LIFETIME_MS);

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

  it('returns the live row on an exact retry without moving revoked_at or the window', async () => {
    const owner = await db.connectAsOwner();
    const first = await owner.query<Row>(
      `SELECT revoked_at, feed_expires_at FROM uts.revocations
        WHERE kind = 'kid' AND subject_id = $1`,
      [KID]
    );
    // The retry carries the signer's original receipt verbatim: same removedAt, same window.
    const repeat = await record(firstRemovedAt + 70 * 60_000, firstRemovedAt);
    expect(repeat).toHaveLength(1);
    expect(repeat[0]?.id).toBe(KID);
    const after = await owner.query<Row>(
      `SELECT revoked_at, feed_expires_at FROM uts.revocations
        WHERE kind = 'kid' AND subject_id = $1`,
      [KID]
    );
    expect(after.rows).toHaveLength(1);
    expect(after.rows[0]?.revoked_at.getTime()).toBe(first.rows[0]?.revoked_at.getTime());
    expect(after.rows[0]?.feed_expires_at.getTime()).toBe(first.rows[0]?.feed_expires_at.getTime());
  });

  it('keeps a genuinely later expiry over the floor', async () => {
    const far = Date.now() + 40 * 60 * 60_000;
    const entries = await record(far, firstRemovedAt);
    expect(entries[0]?.expiresAt).toBeGreaterThanOrEqual(far);
  });

  it('refuses the write on the app role with 42501 and writes nothing', async () => {
    // 0028's guard and 0048's EXECUTE grant, both intact: `uts_app` can neither call the
    // routine the route uses on the operator connection, nor write a `kid` revocation row
    // directly. `IdentityStore.transaction` strips driver causes by design, so the SQLSTATE
    // is read off the `IdentityStoreError` itself.
    const appKid = tokenKid(8, 'B'.repeat(43));
    const removedAt = Date.now();
    const failure: unknown = await recordOn(
      appStore,
      appKid,
      removedAt + 70 * 60_000,
      removedAt
    ).catch((error: unknown) => error);
    if (!(failure instanceof IdentityStoreError)) {
      throw new Error('expected the app-role write to fail with an IdentityStoreError');
    }
    expect(failure.sqlState).toBe('42501');

    const app = await db.connect('uts_app_a');
    await expect(
      sqlStateOf(() =>
        app.query(
          `INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
           VALUES ('kid', $1, now() + interval '1 day')`,
          [appKid]
        )
      )
    ).resolves.toBe('42501');

    const owner = await db.connectAsOwner();
    const { rows } = await owner.query(
      `SELECT subject_id FROM uts.revocations WHERE kind = 'kid' AND subject_id = $1`,
      [appKid]
    );
    expect(rows).toHaveLength(0);
    const audit = await owner.query(
      `SELECT event_id FROM uts.audit_events
        WHERE event_type = 'ai.kilo.uts.kid.revoked'
          AND event #>> '{data,attributes,kid}' = $1`,
      [appKid]
    );
    expect(audit.rows).toHaveLength(0);
  });

  it('floors a late first write within the last 10 minutes of the receipt window above the 10-minute DB check', async () => {
    const lateKid = tokenKid(7, 'C'.repeat(43));
    const removedAt = Date.now() - (24 * 60 * 60_000 - 5 * 60_000);
    const entries = await recordOn(operatorStore, lateKid, removedAt + 70 * 60_000, removedAt);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.id).toBe(lateKid);
    expect((entries[0]?.expiresAt ?? 0) - (entries[0]?.revokedAt ?? 0)).toBeGreaterThanOrEqual(
      10 * 60_000
    );
  });

  it('rejects non-finite and pre-epoch expiry inside uts.revoke_signing_key', async () => {
    const revoker = await db.connect('uts_kid_revoker_a');
    const badKid = tokenKid(6, 'D'.repeat(43));
    for (const badExpiry of ['infinity', '1970-01-01T00:00:00Z', '1969-12-31T23:59:59Z']) {
      await expect(
        sqlStateOf(() =>
          revoker.query(
            `SELECT * FROM uts.revoke_signing_key('development', $1, $2::timestamptz, $3, 6, $4, $5)`,
            [badKid, badExpiry, crypto.randomUUID(), Date.now() + 60_000, crypto.randomUUID()]
          )
        )
      ).resolves.toBe('22023');
    }
  });
  it('emits no duplicate kid.revoked audit event on a no-op retry, and one on an extension', async () => {
    const kid = tokenKid(7, 'E'.repeat(43));
    const removedAt = Date.now();
    const owner = await db.connectAsOwner();
    const count = async () =>
      (
        await owner.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM uts.audit_events
            WHERE event_type = 'ai.kilo.uts.kid.revoked'
              AND event #>> '{data,attributes,kid}' = $1`,
          [kid]
        )
      ).rows[0]?.n;
    await recordOn(operatorStore, kid, removedAt + 70 * 60_000, removedAt);
    expect(await count()).toBe('1');
    await recordOn(operatorStore, kid, removedAt + 70 * 60_000, removedAt);
    expect(await count()).toBe('1');
    await recordOn(operatorStore, kid, removedAt + 40 * 60 * 60_000, removedAt);
    expect(await count()).toBe('2');
  });

  it('reserves operator audit types and the recoveryCleared marker from the app role', async () => {
    const app = await db.connect('uts_app_a');
    await expect(
      sqlStateOf(() =>
        insertAudit(
          app,
          auditEvent(crypto.randomUUID(), {
            type: 'ai.kilo.uts.kid.revoked',
          })
        )
      )
    ).resolves.toBe('42501');
    const base = auditEvent();
    await expect(
      sqlStateOf(() =>
        insertAudit(app, {
          ...base,
          data: { ...base.data, attributes: { recoveryCleared: true } },
        })
      )
    ).resolves.toBe('42501');
    // An ordinary app audit event still writes.
    await insertAudit(app, auditEvent());
  });

  it('refuses a blocked_account write that races an unblock, and a revoked_at decrease that omits revoked_at', async () => {
    const owner = await db.connectAsOwner();
    const subject = await insertAccount(owner);
    const app = await db.connect('uts_app_a');
    // Same transaction: the unblock is stamped with this transaction's now(), so a blocked
    // write in it lands in the very same millisecond and must retry in a later one.
    await app.query('BEGIN');
    await app.query(
      `INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
       VALUES ('unblocked_account', $1, now() + interval '20 minutes')`,
      [subject]
    );
    await expect(
      sqlStateOf(() =>
        app.query(
          `INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
           VALUES ('blocked_account', $1, now() + interval '70 minutes')`,
          [subject]
        )
      )
    ).resolves.toBe('40001');
    await app.query('ROLLBACK');

    // An older transaction updating a row a younger transaction stamped: the SET list omits
    // revoked_at, so only the stamp's own check can refuse the decrease.
    const grantSubject = await insertAccount(owner);
    const older = await db.connect('uts_app_a');
    await older.query('BEGIN');
    await older.query('SELECT now()');
    await owner.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_at, feed_expires_at)
       VALUES ('grant', $1, now(), now() + interval '20 minutes')`,
      [grantSubject]
    );
    await expect(
      sqlStateOf(() =>
        older.query(
          `UPDATE uts.revocations SET feed_expires_at = now() + interval '30 minutes'
            WHERE kind = 'grant' AND subject_id = $1`,
          [grantSubject]
        )
      )
    ).resolves.toBe('40001');
    await older.query('ROLLBACK');
  });
});
