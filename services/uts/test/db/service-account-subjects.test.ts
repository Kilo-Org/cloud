import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { applyServiceAccountSubjectLifecycle } from '../../src/subjects/revoke-store';
import { identityStoreSubjects } from '../../src/subjects/store';
import { TestDatabase, sqlStateOf, waitForLockWaiters } from './harness';

/**
 * Managed organization service accounts have no `uts.accounts` row. Their subject lifecycle is
 * driven by the same `applySubjectOperation` endpoint as accounts, with its own durable block
 * state, source-version ordering, cooldown and feed trigger admission.
 */

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;
let subjects: ReturnType<typeof identityStoreSubjects>;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
  subjects = identityStoreSubjects(new IdentityStore(app));
});
afterAll(() => db.drop());

const serviceAccount = () => `bot-sa-${randomUUID()}`;

function operation(
  op: 'revoke' | 'unblock',
  subject: string,
  reason: 'access_block' | 'access_unblock',
  sourceVersion: number
) {
  return subjects.applyOperation({
    environment: 'development',
    workload: 'web',
    operation: op,
    operationId: randomUUID(),
    subject,
    reason,
    actor: 'user:staff-1',
    sourceVersion,
  });
}

async function stateOf(subject: string) {
  const { rows } = await owner.query<{
    status: string;
    version: string;
    blocked: boolean;
  }>(
    `SELECT status, status_version::text AS version, blocked_at IS NOT NULL AS blocked
     FROM uts.service_account_states WHERE subject = $1`,
    [subject]
  );
  return rows[0];
}

async function countUnblocks(subject: string) {
  const { rows } = await owner.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM uts.revocations
     WHERE subject_id = $1 AND kind = 'unblocked_account'`,
    [subject]
  );
  return rows[0]?.count ?? 0;
}

describe('service account subject lifecycle', () => {
  it('blocks, defers an early unblock, then unblocks through the feed progress guard', async () => {
    const subject = serviceAccount();

    const blocked = await operation('revoke', subject, 'access_block', 1);
    expect(blocked.outcome).toBe('applied');
    expect('feedEntries' in blocked && blocked.feedEntries.map(entry => entry.kind).sort()).toEqual(
      ['blocked_account', 'subject']
    );
    expect(await stateOf(subject)).toEqual({ status: 'blocked', version: '1', blocked: true });

    const early = await operation('unblock', subject, 'access_unblock', 2);
    expect(early.outcome).toBe('retry_later');
    if (early.outcome !== 'retry_later') throw new Error('expected retry_later');
    expect(early.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(early.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(await stateOf(subject)).toEqual({ status: 'blocked', version: '1', blocked: true });
    expect(await countUnblocks(subject)).toBe(0);

    await owner.query(
      "UPDATE uts.service_account_states SET blocked_at = now() - interval '61 seconds' WHERE subject = $1",
      [subject]
    );
    const unblocked = await operation('unblock', subject, 'access_unblock', 2);
    expect(unblocked.outcome).toBe('applied');
    expect(
      'feedEntries' in unblocked && unblocked.feedEntries.map(entry => entry.kind).sort()
    ).toEqual(['blocked_account', 'unblocked_account']);
    expect(await stateOf(subject)).toEqual({ status: 'active', version: '2', blocked: false });
    expect(await countUnblocks(subject)).toBe(1);
  });

  it('applies block and unblock only at or above the newest source version', async () => {
    const subject = serviceAccount();

    expect((await operation('revoke', subject, 'access_block', 10)).outcome).toBe('applied');
    expect((await operation('unblock', subject, 'access_unblock', 9)).outcome).toBe(
      'already_applied'
    );
    expect(await stateOf(subject)).toEqual({ status: 'blocked', version: '10', blocked: true });
    expect(await countUnblocks(subject)).toBe(0);

    await owner.query(
      "UPDATE uts.service_account_states SET blocked_at = now() - interval '61 seconds' WHERE subject = $1",
      [subject]
    );
    expect((await operation('unblock', subject, 'access_unblock', 12)).outcome).toBe('applied');
    expect((await operation('revoke', subject, 'access_block', 11)).outcome).toBe(
      'already_applied'
    );
    expect(await stateOf(subject)).toEqual({ status: 'active', version: '12', blocked: false });

    const firstUnblocks = await countUnblocks(subject);
    const { rows: beforeAudit } = await owner.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM uts.audit_events
       WHERE account_id = $1 AND event_type = 'ai.kilo.uts.subject.unblocked'`,
      [subject]
    );
    expect((await operation('unblock', subject, 'access_unblock', 13)).outcome).toBe(
      'already_applied'
    );
    expect(await stateOf(subject)).toEqual({ status: 'active', version: '13', blocked: false });
    expect(await countUnblocks(subject)).toBe(firstUnblocks);
    const { rows: afterAudit } = await owner.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM uts.audit_events
       WHERE account_id = $1 AND event_type = 'ai.kilo.uts.subject.unblocked'`,
      [subject]
    );
    expect(afterAudit[0]?.count).toBe(beforeAudit[0]?.count);
  });

  it('serializes the first lifecycle operation before any state row exists', async () => {
    const subject = serviceAccount();
    const appB = await db.connect('uts_app_b');
    try {
      const storeB = new IdentityStore(appB);
      const { rows } = await owner.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const pid = rows[0]?.pid;
      if (pid === undefined) throw new Error('expected a backend pid');
      await owner.query('BEGIN');
      await owner.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('uts.subject:' || $1::text, 0))",
        [subject]
      );
      const apply = (store: IdentityStore, sourceVersion: number) =>
        store.transaction(tx =>
          applyServiceAccountSubjectLifecycle(
            tx,
            {
              environment: 'development',
              workload: 'web',
              operation: 'revoke',
              operationId: randomUUID(),
              subject,
              reason: 'access_block',
              actor: 'user:staff-1',
              sourceVersion,
            },
            randomUUID()
          )
        );
      const older = apply(new IdentityStore(app), 1);
      const newer = apply(storeB, 2);
      void older.catch(() => undefined);
      void newer.catch(() => undefined);
      try {
        await waitForLockWaiters(owner, pid, 2);
      } finally {
        await owner.query('COMMIT');
      }
      const results = await Promise.all([older, newer]);
      expect(results.map(result => result.outcome).sort()).toEqual(['already_applied', 'applied']);
      expect(await stateOf(subject)).toEqual({ status: 'blocked', version: '2', blocked: true });
    } finally {
      await appB.end().catch(() => undefined);
    }
  });

  it('refuses a lifecycle row for another subject and refuses a state row alongside an account', async () => {
    const other = `subject-${randomUUID()}`;
    expect(
      await sqlStateOf(() =>
        app.query('INSERT INTO uts.service_account_states (subject) VALUES ($1)', [other])
      )
    ).toBe('23514');

    const colliding = serviceAccount();
    await owner.query(
      `INSERT INTO uts.accounts (id, primary_email, status, blocked_at)
       VALUES ($1, $2, 'blocked', now())`,
      [colliding, `sa-${randomUUID()}@example.test`]
    );
    await app.query(
      `INSERT INTO uts.service_account_states (subject, status)
       VALUES ($1, 'active')`,
      [colliding]
    );
    expect(
      await sqlStateOf(() =>
        app.query(
          `INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
           VALUES ('unblocked_account', $1, now() + interval '20 minutes')`,
          [colliding]
        )
      )
    ).toBe('23514');
  });

  it('still refuses an unblock for any subject without an active account or service account state', async () => {
    const inactive = `subject-${randomUUID()}`;
    expect(
      await sqlStateOf(() =>
        app.query(
          `INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
           VALUES ('unblocked_account', $1, now() + interval '20 minutes')`,
          [inactive]
        )
      )
    ).toBe('23514');

    const blockedServiceAccount = serviceAccount();
    await owner.query(
      `INSERT INTO uts.service_account_states (subject, status, blocked_at)
       VALUES ($1, 'blocked', now())`,
      [blockedServiceAccount]
    );
    expect(
      await sqlStateOf(() =>
        app.query(
          `INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
           VALUES ('unblocked_account', $1, now() + interval '20 minutes')`,
          [blockedServiceAccount]
        )
      )
    ).toBe('23514');
  });
});
