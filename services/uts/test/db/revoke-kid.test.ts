import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { recordKidRevocation } from '../../src/keys/revoke-store';
import { tokenKid } from '@kilocode/uts-contracts';
import { TestDatabase } from './harness';

/** The emergency key removal's write (design 5.7): the live `kid` row, its audit row, and the
 * later window a repeated removal keeps. */

const KID = tokenKid(7, 'A'.repeat(43));
const REMOVAL = { kid: KID, signer: 7, removedAt: Date.now(), revokeUntil: 0 };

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

describe('the kid revocation write', () => {
  it('writes one live kid entry and its audit row', async () => {
    const revokeUntil = Date.now() + 70 * 60_000;
    const entries = await store.transaction(tx =>
      recordKidRevocation(tx, {
        environment: 'development',
        kid: KID,
        removal: { ...REMOVAL, revokeUntil },
        workload: 'web',
      })
    );
    const [entry] = entries;
    if (entry === undefined) throw new Error('the write returned no entry');
    expect(entry).toMatchObject({
      kind: 'kid',
      id: KID,
      revokedBefore: null,
      expiresAt: revokeUntil,
    });
    expect(entry.revokedAt).toBeGreaterThan(0);

    const owner = await db.connectAsOwner();
    const { rows } = await owner.query<Row>(
      `SELECT subject_id, revoked_before, revoked_at, feed_expires_at
         FROM uts.revocations WHERE kind = 'kid' AND subject_id = $1`,
      [KID]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.revoked_before).toBeNull();
    expect(rows[0]?.feed_expires_at.getTime()).toBe(revokeUntil);

    // The audit row names the workload as the actor and the key as the target, and carries no
    // account: a `kid` belongs to the service, not to a user.
    const audit = await owner.query<{ account_id: string | null; event: Record<string, unknown> }>(
      `SELECT account_id, event FROM uts.audit_events
        WHERE event_type = 'ai.kilo.uts.kid.revoked' ORDER BY id DESC LIMIT 1`
    );
    expect(audit.rows[0]?.account_id).toBeNull();
    const event = audit.rows[0]?.event as {
      data: { actor: { kind: string; id: string }; attributes: Record<string, unknown> };
    };
    expect(event.data.actor).toEqual({ kind: 'workload', id: 'web' });
    expect(event.data.attributes).toMatchObject({
      kid: KID,
      signer: 7,
      revokeUntil,
      requestingWorkload: 'web',
    });
  });

  it('keeps the later window when a repeated removal names an earlier one', async () => {
    const later = Date.now() + 90 * 60_000;
    const earlier = Date.now() + 60 * 60_000;
    for (const revokeUntil of [later, earlier]) {
      await store.transaction(tx =>
        recordKidRevocation(tx, {
          environment: 'development',
          kid: KID,
          removal: { ...REMOVAL, revokeUntil },
          workload: 'web',
        })
      );
    }
    const owner = await db.connectAsOwner();
    const { rows } = await owner.query<Row>(
      `SELECT revoked_before, revoked_at, feed_expires_at
         FROM uts.revocations WHERE kind = 'kid' AND subject_id = $1`,
      [KID]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.feed_expires_at.getTime()).toBe(later);
  });
});
