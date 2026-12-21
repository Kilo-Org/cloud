import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { identityStoreSubjects } from '../../src/subjects/store';
import { FEED_MAX_ENTRIES, StoredFeedEntrySchema } from '../../src/revocation/entries';
import { type FeedEntriesRead, readFeedEntries } from '../../src/revocation/store';
import { repeatedOperation } from '../../src/subjects/operation-receipts';
import { TestDatabase, insertAccount, sqlStateOf } from './harness';

/**
 * The feed objects' backfill reads (`src/revocation/store.ts`) as the app login, and the entry
 * kinds migration 0006 adds, against the migrated schema.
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

async function expectSameProjection(store: IdentityStore, read: FeedEntriesRead) {
  const base = `SELECT kind, subject_id AS id,
    floor(extract(epoch FROM revoked_before) * 1000)::float8 AS revoked_before,
    floor(extract(epoch FROM revoked_at) * 1000)::float8 AS revoked_at,
    floor(extract(epoch FROM feed_expires_at) * 1000)::float8 AS expires_at
    FROM uts.revocations`;
  const limit = FEED_MAX_ENTRIES + 1;
  const old = await store.rows(
    read.kind === 'since'
      ? {
          text: `${base} WHERE feed_seq > $1 AND feed_expires_at > now() LIMIT $2`,
          values: [read.afterSeq, limit],
        }
      : { text: `${base} WHERE feed_expires_at > now() LIMIT $1`, values: [limit] },
    StoredFeedEntrySchema
  );
  const result = await readFeedEntries(store, read);
  if (old.length > FEED_MAX_ENTRIES) {
    expect(result).toEqual({ status: 'too_many', limit: FEED_MAX_ENTRIES });
    return;
  }
  if (result.status !== 'read') throw new Error(result.status);
  const key = ({ kind, id }: { kind: string; id: string }) => `${kind}:${id}`;
  expect(result.entries.sort((a, b) => key(a).localeCompare(key(b)))).toEqual(
    old.sort((a, b) => key(a).localeCompare(key(b)))
  );
}

const MINUTE = 60_000;

/** Writes an entry dated in the past; the stamp trigger is off for that one insert. */
async function insertEntry(
  kind: string,
  id: string,
  revokedAgo: string,
  keptFor: string,
  revokedBeforeAgo: string | null = null
): Promise<void> {
  await owner.query('ALTER TABLE uts.revocations DISABLE TRIGGER revocations_stamp');
  try {
    await owner.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_before, revoked_at, feed_expires_at)
       VALUES ($1, $2, now() - $5::interval, now() - $3::interval, now() - $3::interval + $4::interval)`,
      [kind, id, revokedAgo, keptFor, revokedBeforeAgo]
    );
  } finally {
    await owner.query('ALTER TABLE uts.revocations ENABLE TRIGGER revocations_stamp');
  }
}

describe('the stamp trigger', () => {
  it('dates every insert and update now, keeping the feed time, so a running feed object finds it', async () => {
    const id = `user-${randomUUID()}`;
    await owner.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_before, revoked_at, feed_expires_at)
       VALUES ('subject', $1, now() - interval '2 hours', now() - interval '1 hour', now() - interval '1 hour' + interval '70 minutes')`,
      [id]
    );
    const read = async () =>
      (
        await owner.query<{ fresh: boolean; kept: unknown }>(
          `SELECT revoked_at > now() - interval '1 minute' AS fresh, feed_expires_at - revoked_at AS kept
           FROM uts.revocations WHERE subject_id = $1`,
          [id]
        )
      ).rows[0];
    expect(await read()).toEqual({ fresh: true, kept: { hours: 1, minutes: 10 } });
    const delta = await readFeedEntries(store, { kind: 'since', afterSeq: 0 });
    expect(delta.status === 'read' && delta.entries.some(entry => entry.id === id)).toBe(true);
    // A later sign-out everywhere updates the subject row. The update keeps the absolute expiry
    // it already holds (0060), so the feed time does not slide while the remaining duration
    // shrinks by the time since the insert.
    const expiry = (
      await owner.query<{ feed_expires_at: Date }>(
        'SELECT feed_expires_at FROM uts.revocations WHERE subject_id = $1',
        [id]
      )
    ).rows[0]?.feed_expires_at;
    await owner.query(`UPDATE uts.revocations SET revoked_before = now() WHERE subject_id = $1`, [
      id,
    ]);
    const expiryAfter = (
      await owner.query<{ feed_expires_at: Date }>(
        'SELECT feed_expires_at FROM uts.revocations WHERE subject_id = $1',
        [id]
      )
    ).rows[0]?.feed_expires_at;
    expect(expiryAfter).toEqual(expiry);
    expect((await read())?.fresh).toBe(true);
    // An update that sets the feed time keeps the value it set.
    await owner.query(
      `UPDATE uts.revocations SET feed_expires_at = now() + interval '3 hours' WHERE subject_id = $1`,
      [id]
    );
    expect(await read()).toEqual({ fresh: true, kept: { hours: 3 } });
  });
});

describe('feed_seq revision', () => {
  it('assigns a rising feed_seq on insert and update, read back as rev', async () => {
    const id = randomUUID();
    await owner.query(
      `INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
       VALUES ('grant', $1, now() + interval '20 minutes')`,
      [id]
    );
    const seqOf = async () =>
      Number(
        (
          await owner.query<{ feed_seq: string }>(
            'SELECT feed_seq::text AS feed_seq FROM uts.revocations WHERE subject_id = $1',
            [id]
          )
        ).rows[0]?.feed_seq
      );
    const first = await seqOf();
    expect(first).toBeGreaterThan(0);
    const firstRead = await readFeedEntries(store, { kind: 'all' });
    if (firstRead.status !== 'read') throw new Error(firstRead.status);
    expect(firstRead.rev).toBe(first);
    await owner.query(
      `UPDATE uts.revocations SET feed_expires_at = now() + interval '30 minutes'
       WHERE subject_id = $1`,
      [id]
    );
    const second = await seqOf();
    expect(second).toBeGreaterThan(first);
    const secondRead = await readFeedEntries(store, { kind: 'all' });
    if (secondRead.status !== 'read') throw new Error(secondRead.status);
    expect(secondRead.rev).toBe(second);
  });

  it('never signs an uncommitted revocation: rev stays at the snapshot until its transaction commits', async () => {
    const baseline = await readFeedEntries(store, { kind: 'all' });
    if (baseline.status !== 'read') throw new Error(baseline.status);
    const rev0 = baseline.rev;
    const id = randomUUID();
    // A second, raw app connection holds its revocation (and the trigger's meta bump) uncommitted
    // while the store reads on its own connection, so the two snapshots race deterministically.
    const writer = await db.connect('uts_app_a');
    try {
      await writer.query('BEGIN');
      await writer.query(
        `INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
         VALUES ('grant', $1, now() + interval '20 minutes')`,
        [id]
      );
      const during = await readFeedEntries(store, { kind: 'all' });
      if (during.status !== 'read') throw new Error(during.status);
      expect(during.rev).toBe(rev0);
      expect(during.entries.some(entry => entry.id === id)).toBe(false);
      await writer.query('COMMIT');
    } finally {
      await writer.query('ROLLBACK').catch(() => undefined);
      await writer.end();
    }
    const after = await readFeedEntries(store, { kind: 'all' });
    if (after.status !== 'read') throw new Error(after.status);
    expect(after.rev).toBe(rev0 + 1);
    expect(after.entries.some(entry => entry.id === id)).toBe(true);
  });

  it('never regresses rev when maintenance purge deletes the row holding the highest feed_seq', async () => {
    const id = randomUUID();
    // An already-expired entry: the exact shape grants maintenance purges
    // (`DELETE ... WHERE feed_expires_at < now()`), past the delete guard.
    await insertEntry('grant', id, '25 minutes', '20 minutes');
    const before = await readFeedEntries(store, { kind: 'all' });
    if (before.status !== 'read') throw new Error(before.status);
    expect(before.rev).toBeGreaterThan(0);
    await owner.query(
      `DELETE FROM uts.revocations WHERE subject_id = $1 AND feed_expires_at < now()`,
      [id]
    );
    const after = await readFeedEntries(store, { kind: 'all' });
    if (after.status !== 'read') throw new Error(after.status);
    // Singleton-backed `rev` survives the purge; `max(feed_seq)` over the remaining rows regresses.
    expect(after.rev).toBe(before.rev);
    expect(after.entries.some(entry => entry.id === id)).toBe(false);
  });
});

describe('backfill reads', () => {
  const ids = {
    subject: randomUUID(),
    pat: randomUUID(),
    old: randomUUID(),
    expired: randomUUID(),
    blocked: randomUUID(),
  };

  beforeAll(async () => {
    await insertEntry('subject', ids.subject, '1 minute', '70 minutes', '2 minutes');
    await insertEntry('pat', ids.pat, '2 minutes', '15 minutes');
    await insertEntry('blocked_account', ids.blocked, '3 minutes', '15 minutes');
    // Revoked 30 minutes ago and still in the feed: only a full read brings it.
    await insertEntry('grant', ids.old, '30 minutes', '40 minutes');
    await insertEntry('grant', ids.expired, '25 minutes', '20 minutes');
  });

  it('reads entries after the delta sequence, still in the feed, in epoch milliseconds', async () => {
    const cutoff = (
      await owner.query<{ feed_seq: string }>(
        'SELECT feed_seq::text AS feed_seq FROM uts.revocations WHERE kind = $1 AND subject_id = $2',
        ['subject', ids.subject]
      )
    ).rows[0]?.feed_seq;
    const result = await readFeedEntries(store, {
      kind: 'since',
      afterSeq: Number(cutoff),
    });
    if (result.status !== 'read') throw new Error(result.status);
    const byId = new Map(result.entries.map(entry => [entry.id, entry]));
    const known = new Set<string>(Object.values(ids));
    expect([...byId.keys()].filter(id => known.has(id)).sort()).toEqual(
      [ids.blocked, ids.old, ids.pat].sort()
    );
    expect(byId.has(ids.subject)).toBe(false);
    expect(byId.get(ids.pat)).toMatchObject({ kind: 'pat', revokedBefore: null });
    expect(byId.get(ids.old)?.kind).toBe('grant');
    const pat = byId.get(ids.pat);
    expect((pat?.expiresAt ?? 0) - (pat?.revokedAt ?? 0)).toBe(15 * MINUTE);
    expect(byId.get(ids.blocked)).toMatchObject({ kind: 'blocked_account' });
  });

  it('reads every entry still in the feed for a full read, and none that left it', async () => {
    const result = await readFeedEntries(store, { kind: 'all' });
    if (result.status !== 'read') throw new Error(result.status);
    const found = result.entries.map(entry => entry.id);
    expect(found).toEqual(expect.arrayContaining([ids.subject, ids.pat, ids.blocked, ids.old]));
    expect(found).not.toContain(ids.expired);
  });

  it('matches the legacy projection for full, delta and empty deltas', async () => {
    await expectSameProjection(store, { kind: 'all' });
    await expectSameProjection(store, { kind: 'since', afterSeq: 0 });
    const current = await readFeedEntries(store, { kind: 'all' });
    if (current.status !== 'read') throw new Error(current.status);
    await expectSameProjection(store, { kind: 'since', afterSeq: current.rev });
  });

  it('refuses a PAT entry kept other than 15 minutes, as the table always has', async () => {
    expect(
      await sqlStateOf(() => insertEntry('pat', randomUUID(), '0 minutes', '20 minutes'))
    ).toBe('23514');
  });
});

describe('a feed past its size limit', () => {
  it('reads as too many, so a feed object signs no partial list', async () => {
    const crowded = await TestDatabase.create();
    try {
      const crowdedOwner = await crowded.connectAsOwner();
      await crowdedOwner.query(
        `INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
         SELECT 'grant', 'g-' || n, now() + interval '20 minutes'
         FROM generate_series(1, $1::int) AS n`,
        [FEED_MAX_ENTRIES + 1]
      );
      const crowdedStore = new IdentityStore(await crowded.connect('uts_app_a'));
      expect(await readFeedEntries(crowdedStore, { kind: 'all' })).toEqual({
        status: 'too_many',
        limit: FEED_MAX_ENTRIES,
      });
      expect(await readFeedEntries(crowdedStore, { kind: 'since', afterSeq: 0 })).toEqual({
        status: 'too_many',
        limit: FEED_MAX_ENTRIES,
      });
      await expectSameProjection(crowdedStore, { kind: 'all' });
    } finally {
      await crowded.drop();
    }
  });
});

describe('the stamp and bound guards', () => {
  it('keeps a shortened block at the 10 minutes it set instead of re-inflating it by the old duration', async () => {
    const accountId = await insertAccount(owner);
    await owner.query('BEGIN');
    try {
      await owner.query('ALTER TABLE uts.revocations DISABLE TRIGGER revocations_stamp');
      await owner.query(
        `INSERT INTO uts.revocations (kind, subject_id, revoked_at, feed_expires_at)
         VALUES ('blocked_account', $1, now() - interval '70 minutes', now() + interval '10 minutes')`,
        [accountId]
      );
      await owner.query('ALTER TABLE uts.revocations ENABLE TRIGGER revocations_stamp');
      // The unblock writes exactly the value the row already holds; one transaction, so `now()`
      // equals the inserted row's.
      await owner.query(
        `UPDATE uts.revocations SET feed_expires_at = now() + interval '10 minutes'
         WHERE kind = 'blocked_account' AND subject_id = $1`,
        [accountId]
      );
      const { rows } = await owner.query<{ minutes: number }>(
        `SELECT round(extract(epoch FROM feed_expires_at - now()) / 60)::int AS minutes
         FROM uts.revocations WHERE kind = 'blocked_account' AND subject_id = $1`,
        [accountId]
      );
      expect(rows).toEqual([{ minutes: 10 }]);
    } finally {
      await owner.query('ROLLBACK');
    }
  });

  it('rejects a future-dated cutoff and an expiry beyond 48 hours, as the app login', async () => {
    const app = await db.connect('uts_app_a');
    const subject = randomUUID();
    expect(
      await sqlStateOf(() =>
        app.query(
          `INSERT INTO uts.revocations (kind, subject_id, revoked_before, feed_expires_at)
           VALUES ('subject', $1, now() + interval '1 hour', now() + interval '70 minutes')`,
          [subject]
        )
      )
    ).toBe('23514');
    expect(
      await sqlStateOf(() =>
        app.query(
          `INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
           VALUES ('grant', $1, now() + interval '30 days')`,
          [randomUUID()]
        )
      )
    ).toBe('23514');
  });

  it('still accepts a 24-hour subject entry and a 24-hour-and-5-second key removal', async () => {
    const app = await db.connect('uts_app_a');
    const subject = randomUUID();
    await app.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_before, feed_expires_at)
       VALUES ('subject', $1, now(), now() + interval '24 hours')`,
      [subject]
    );
    const kid = `uts-token-03-${'E'.repeat(43)}`;
    const entries = await owner.query<{ id: string }>(
      `SELECT * FROM uts.revoke_signing_key('development', $1,
         now() + interval '24 hours 5 seconds', $2, 3, $3, $4)`,
      [kid, randomUUID(), Date.now() + 24 * 60 * 60_000, randomUUID()]
    );
    expect(entries.rows.map(row => row.id)).toEqual([kid]);
  });

  it('rejects a key-removal expiry beyond 48 hours', async () => {
    expect(
      await sqlStateOf(() =>
        owner.query(
          `SELECT * FROM uts.revoke_signing_key('development', $1,
             now() + interval '49 hours', $2, 3, $3, $4)`,
          [`uts-token-04-${'F'.repeat(43)}`, randomUUID(), Date.now() + 60_000, randomUUID()]
        )
      )
    ).toBe('22023');
  });
});

describe('the retained revocation guards', () => {
  it('keeps live revocations monotonic and requires a covering unblock before shortening a block', async () => {
    const accountId = await insertAccount(owner);
    const app = await db.connect('uts_app_a');
    await app.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_before, feed_expires_at)
      VALUES ('subject', $1, now(), now() + interval '1 hour'),
        ('blocked_account', $1, NULL, now() + interval '1 hour')`,
      [accountId]
    );
    expect(await sqlStateOf(() => app.query('DELETE FROM uts.revocations'))).toBe('23514');
    expect(
      await sqlStateOf(() =>
        app.query(`UPDATE uts.revocations
      SET revoked_before = revoked_before - interval '1 minute' WHERE kind = 'subject'`)
      )
    ).toBe('23514');
    const shorten = sql`UPDATE uts.revocations SET feed_expires_at = now() + interval '10 minutes'
      WHERE kind = 'blocked_account' AND subject_id = ${accountId}`;
    await expect(
      new IdentityStore(app).transaction(tx => tx.execute(shorten))
    ).rejects.toMatchObject({ sqlState: '23514' });
    await expect(
      new IdentityStore(app).transaction(async tx => {
        await tx.execute(sql`INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
          VALUES ('unblocked_account', ${accountId}, now() + interval '5 minutes')`);
        await tx.execute(shorten);
      })
    ).rejects.toMatchObject({ sqlState: '23514' });
    await new IdentityStore(app).transaction(async tx => {
      await tx.execute(sql`INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
        VALUES ('unblocked_account', ${accountId}, now() + interval '20 minutes')`);
      await tx.execute(shorten);
    });
    const shortened = await owner.query<{ minutes: number }>(
      `SELECT round(extract(epoch FROM feed_expires_at - now()) / 60)::int AS minutes
       FROM uts.revocations WHERE kind = 'blocked_account' AND subject_id = $1`,
      [accountId]
    );
    expect(shortened.rows).toEqual([{ minutes: 10 }]);
    await owner.query(
      "UPDATE uts.accounts SET status = 'blocked', blocked_at = now() - interval '61 seconds' WHERE id = $1",
      [accountId]
    );
    const result = await identityStoreSubjects(new IdentityStore(app)).applyOperation({
      environment: 'development',
      workload: 'web',
      operation: 'unblock',
      operationId: 'c35fe7f3-d5db-4a21-983f-01054f960add',
      actor: 'system:test',
      reason: 'access_unblock',
      sourceVersion: 1,
      subject: accountId,
    });
    if (result.outcome !== 'applied') throw new Error('expected authority unblock');
    const entries = result.feedEntries.toSorted((a, b) => a.kind.localeCompare(b.kind));
    expect(entries.map(entry => entry.kind)).toEqual(['blocked_account', 'unblocked_account']);
    expect(entries[1].expiresAt - entries[0].expiresAt).toBe(600_000);
  });
  it('republishes only live non-kid rows behind a stored receipt, with their live times', async () => {
    const target = `user-${randomUUID()}`;
    const grantId = `grant-${randomUUID()}`;
    const operationId = randomUUID();
    await owner.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_at, feed_expires_at)
       VALUES ('grant', $1, now(), now() + interval '20 minutes')`,
      [grantId]
    );
    const live = await owner.query<{ revoked_at: number; expires_at: number }>(
      `SELECT floor(extract(epoch FROM revoked_at) * 1000)::float8 AS revoked_at,
              floor(extract(epoch FROM feed_expires_at) * 1000)::float8 AS expires_at
         FROM uts.revocations WHERE kind = 'grant' AND subject_id = $1`,
      [grantId]
    );
    // A forged receipt: an arbitrary kid entry, the live grant with invented times, and a
    // grant with no live row at all. Only the live grant may republish, with its live times.
    const forged = [
      {
        kind: 'kid',
        id: 'uts-token-00-forged',
        revoked_before: null,
        revoked_at: 1,
        expires_at: 2,
      },
      { kind: 'grant', id: grantId, revoked_before: null, revoked_at: 1, expires_at: 2 },
      { kind: 'grant', id: 'grant-missing', revoked_before: null, revoked_at: 1, expires_at: 2 },
    ];
    await owner.query(
      `INSERT INTO uts.subject_operations (operation_id, operation, target, source_version,
         feed_entries, expires_at)
       VALUES ($1, 'unblock', $2, 1, $3::jsonb, now() + interval '7 days')`,
      [operationId, target, JSON.stringify(forged)]
    );
    const entries = await store.transaction(tx =>
      repeatedOperation(tx, operationId, 'unblock', target, 1)
    );
    expect(entries).toEqual([
      {
        kind: 'grant',
        id: grantId,
        revokedBefore: null,
        revokedAt: live.rows[0]?.revoked_at,
        expiresAt: live.rows[0]?.expires_at,
      },
    ]);
  });
});
