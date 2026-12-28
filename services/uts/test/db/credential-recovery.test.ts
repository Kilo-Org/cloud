import { randomBytes, randomUUID } from 'node:crypto';
import { UTS_RECOVERY_CLEAR_BLOCK_FLOOR_SECONDS } from '@kilocode/uts-contracts';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityStore,
  IdentityStoreError,
  type IdentityStoreTransactionOptions,
  type UtsDb,
} from '../../src/db/client';
import {
  clearCredentialRecovery,
  type ClearCredentialRecoveryOutcome,
} from '../../src/recovery/store';
import { TestDatabase, randomHash, sqlStateOf, waitForLockWaiters } from './harness';

/** The credential-recovery clear (0051): the one write that lifts an account's quarantine.
 *
 * The clear runs as a real `uts_kid_revoker_a` login — the capability role that holds EXECUTE on
 * the `uts_owner`-owned routine and no table privilege at all. The app login can neither clear the
 * flag directly (0025's trigger, narrowed in 0051 to the owner) nor call the routine. */

let db: TestDatabase;
/** The app login's store: it must never clear the flag or execute the routine. */
let appStore: IdentityStore;
/** The operator login's store, as `IDENTITY_STORE_OPERATOR` serves the route. */
let operatorStore: IdentityStore;

const OPERATOR = { accountId: 'staff-operator-1', sessionId: 'staff-session-1' };

beforeAll(async () => {
  db = await TestDatabase.create();
  appStore = new IdentityStore(await db.connect('uts_app_a'));
  operatorStore = new IdentityStore(await db.connect('uts_kid_revoker_a'));
});
afterAll(() => db.drop());

type Quarantined = { subject: string; blockedAt: Date; statusVersion: number };

/** One blocked, quarantined account. `blockedSecondsAgo` keeps 0051's 60-second floor in reach. */
async function insertQuarantined(blockedSecondsAgo = 120): Promise<Quarantined> {
  const owner = await db.connectAsOwner();
  const subject = `oauth/quarantine-${randomUUID()}`;
  const version = 900 + Math.floor(Math.random() * 90);
  const { rows } = await owner.query<{ blocked_at: Date }>(
    `INSERT INTO uts.accounts (id, primary_email, status, blocked_at, status_version,
        credential_recovery_required)
     VALUES ($1, $2, 'blocked', now() - make_interval(secs => $3), $4, true)
     RETURNING blocked_at`,
    [subject, `${randomUUID().slice(0, 8)}@example.test`, blockedSecondsAgo, version]
  );
  const blockedAt = rows[0]?.blocked_at;
  if (blockedAt === undefined) throw new Error('the account insert returned no row');
  return { subject, blockedAt, statusVersion: version };
}

const clear = (
  subject: string,
  sourceVersion: number,
  operationId = randomUUID()
): Promise<ClearCredentialRecoveryOutcome> =>
  clearCredentialRecovery(operatorStore, {
    environment: 'development',
    subject,
    operationId,
    sourceVersion,
    ...OPERATOR,
  });

/**
 * A store whose clear transaction first stamps the account's block age relative to that same
 * transaction's `now()`, so the floor boundary never depends on wall-clock time between the
 * setup insert and the clear transaction.
 */
class PinnedBlockAgeStore extends IdentityStore {
  readonly #subject: string;
  readonly #blockedSecondsAgo: number;

  constructor(client: pg.Client, subject: string, blockedSecondsAgo: number) {
    super(client);
    this.#subject = subject;
    this.#blockedSecondsAgo = blockedSecondsAgo;
  }

  override async transaction<Result>(
    work: (tx: UtsDb) => PromiseLike<Result>,
    options?: IdentityStoreTransactionOptions
  ): Promise<Result> {
    const pinAge = async (tx: UtsDb): Promise<Result> => {
      await tx.execute(sql`
        UPDATE uts.accounts
           SET blocked_at = now() - make_interval(secs => ${this.#blockedSecondsAgo})
         WHERE id = ${this.#subject}
      `);
      return work(tx);
    };
    return super.transaction(pinAge, options);
  }
}

describe('the credential-recovery clear', () => {
  it('clears the quarantine with its receipt, audit row and 20-minute feed entry', async () => {
    const account = await insertQuarantined();
    const sourceVersion = account.statusVersion + 7;
    const before = Date.now();
    const outcome = await clear(account.subject, sourceVersion);
    expect(outcome.status).toBe('cleared');
    if (outcome.status !== 'cleared') return;
    expect(outcome.replayed).toBe(false);
    const [entry] = outcome.entries;
    if (entry === undefined) throw new Error('the clear returned no entry');
    expect(entry).toMatchObject({ kind: 'unblocked_account', id: account.subject });
    expect(entry.revokedBefore).toBeNull();
    expect(entry.revokedAt).toBeGreaterThanOrEqual(before);
    // The feed carries the unblock for 20 minutes, the window every unblock publishes.
    expect(entry.expiresAt - entry.revokedAt).toBe(20 * 60_000);

    const owner = await db.connectAsOwner();
    const accountRow = await owner.query<{
      status: string;
      blocked_at: Date | null;
      credential_recovery_required: boolean;
      status_version: string;
    }>(
      `SELECT status, blocked_at, credential_recovery_required, status_version
         FROM uts.accounts WHERE id = $1`,
      [account.subject]
    );
    expect(accountRow.rows[0]).toEqual({
      status: 'active',
      blocked_at: null,
      credential_recovery_required: false,
      status_version: BigInt(sourceVersion),
    });

    const receipt = await owner.query<{
      operation: string;
      target: string;
      source_version: string;
      feed_entries: unknown;
      expires_at: Date;
      created_at: Date;
    }>(
      `SELECT operation, target, source_version, feed_entries, expires_at, created_at
         FROM uts.subject_operations WHERE target = $1`,
      [account.subject]
    );
    expect(receipt.rows).toHaveLength(1);
    expect(receipt.rows[0]?.operation).toBe('unblock');
    expect(receipt.rows[0]?.source_version).toBe(BigInt(sourceVersion));
    expect(receipt.rows[0]?.feed_entries).toEqual([
      {
        kind: 'unblocked_account',
        id: account.subject,
        revoked_before: null,
        revoked_at: entry.revokedAt,
        expires_at: entry.expiresAt,
      },
    ]);
    // A receipt keeps for the standard seven days.
    const kept = receipt.rows[0];
    if (kept === undefined) throw new Error('the receipt read returned no row');
    expect(kept.expires_at.getTime() - kept.created_at.getTime()).toBe(7 * 24 * 60 * 60_000);

    const feed = await owner.query<{ revoked_at: Date; feed_expires_at: Date }>(
      `SELECT revoked_at, feed_expires_at FROM uts.revocations
        WHERE kind = 'unblocked_account' AND subject_id = $1`,
      [account.subject]
    );
    expect(feed.rows[0]?.revoked_at.getTime()).toBe(entry.revokedAt);
    expect(feed.rows[0]?.feed_expires_at.getTime()).toBe(entry.expiresAt);

    // The audit row names the account it unblocked and the operator who approved.
    const audit = await owner.query<{ account_id: string; event: Record<string, unknown> }>(
      `SELECT account_id, event FROM uts.audit_events
        WHERE event_type = 'ai.kilo.uts.subject.unblocked'
          AND event #>> '{data,attributes,operationId}' IS NOT NULL
          AND account_id = $1`,
      [account.subject]
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]?.account_id).toBe(account.subject);
    const event = audit.rows[0]?.event as {
      data: { actor: { kind: string; id: string }; attributes: Record<string, unknown> };
    };
    expect(event.data.actor).toEqual({ kind: 'user', id: OPERATOR.accountId });
    expect(event.data.attributes).toMatchObject({
      reason: 'access_unblock',
      requestedBy: OPERATOR.accountId,
      requestingWorkload: 'web',
      sourceVersion,
      staffSessionId: OPERATOR.sessionId,
      recoveryCleared: true,
    });
  });

  it('answers a repeat of the same operation with the live entry and writes nothing new', async () => {
    const account = await insertQuarantined();
    const operationId = randomUUID();
    const first = await clear(account.subject, account.statusVersion + 1, operationId);
    expect(first.status).toBe('cleared');
    if (first.status !== 'cleared') return;
    expect(first.replayed).toBe(false);
    const owner = await db.connectAsOwner();
    const { rows: versions } = await owner.query<{ status_version: string }>(
      'SELECT status_version FROM uts.accounts WHERE id = $1',
      [account.subject]
    );
    const repeat = await clear(account.subject, account.statusVersion + 1, operationId);
    expect(repeat.status).toBe('cleared');
    if (first.status !== 'cleared' || repeat.status !== 'cleared') return;
    expect(repeat.replayed).toBe(true);
    expect(repeat.entries).toEqual(first.entries);
    // One receipt: the repeat answered the entry the first clear published.
    const receipts = await owner.query(
      'SELECT operation_id FROM uts.subject_operations WHERE target = $1',
      [account.subject]
    );
    expect(receipts.rows).toHaveLength(1);
    const { rows: after } = await owner.query<{ status_version: string }>(
      'SELECT status_version FROM uts.accounts WHERE id = $1',
      [account.subject]
    );
    expect(after[0]?.status_version).toBe(versions[0]?.status_version);
  });

  it('answers a reused operation id under a newer quarantine as a terminal conflict', async () => {
    const account = await insertQuarantined();
    const operationId = randomUUID();
    const first = await clear(account.subject, account.statusVersion + 1, operationId);
    expect(first.status).toBe('cleared');

    // A newer block quarantines the account again and moves the fence past the first clear.
    const owner = await db.connectAsOwner();
    const reQuarantinedVersion = account.statusVersion + 6;
    await owner.query(
      `UPDATE uts.accounts
          SET status = 'blocked', blocked_at = now() - interval '2 minutes',
            credential_recovery_required = true, status_version = $2, updated_at = now()
        WHERE id = $1`,
      [account.subject, reQuarantinedVersion]
    );
    // The caller re-read the account, so its version is current: only the receipt is in the way.
    const retry = await clear(account.subject, reQuarantinedVersion, operationId);
    expect(retry).toEqual({ status: 'refused', error: 'operation_conflict' });

    // The newer quarantine stands and the conflict wrote nothing.
    const accountRow = await owner.query<{
      status: string;
      credential_recovery_required: boolean;
      status_version: bigint;
    }>(
      `SELECT status, credential_recovery_required, status_version
         FROM uts.accounts WHERE id = $1`,
      [account.subject]
    );
    expect(accountRow.rows[0]).toEqual({
      status: 'blocked',
      credential_recovery_required: true,
      status_version: BigInt(reQuarantinedVersion),
    });
    const receipts = await owner.query(
      'SELECT operation_id FROM uts.subject_operations WHERE target = $1',
      [account.subject]
    );
    expect(receipts.rows).toEqual([{ operation_id: operationId }]);

    // A fresh operation clears the newer quarantine.
    expect((await clear(account.subject, reQuarantinedVersion)).status).toBe('cleared');
  });

  it('answers a concurrent clear for another subject under the same id as a terminal conflict', async () => {
    const first = await insertQuarantined();
    const second = await insertQuarantined();
    const operationId = randomUUID();
    const owner = await db.connectAsOwner();

    // The winning clear commits its receipt and account, but its transaction is still open while
    // the losing clear runs against the other subject: both lock different account rows, so
    // nothing serializes them before the receipt's primary key does.
    const winner = await db.connect('uts_kid_revoker_a');
    const {
      rows: [{ pid }],
    } = await winner.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await winner.query('BEGIN');
    await winner.query(
      `SELECT * FROM uts.clear_credential_recovery(
         'development', $1, $2::uuid, $3::bigint, $4, $5)`,
      [first.subject, operationId, first.statusVersion + 1, OPERATOR.accountId, OPERATOR.sessionId]
    );
    const losing = clearCredentialRecovery(
      new IdentityStore(await db.connect('uts_kid_revoker_a')),
      {
        environment: 'development',
        subject: second.subject,
        operationId,
        sourceVersion: second.statusVersion + 1,
        ...OPERATOR,
      }
    );
    // A failed wait must not leave the blocked promise unhandled.
    void losing.catch(() => undefined);
    try {
      await waitForLockWaiters(owner, pid, 1);
    } finally {
      await winner.query('COMMIT');
    }

    // The loser claims nothing and answers the terminal conflict, not an unhandled 23505/503.
    expect(await losing).toEqual({ status: 'refused', error: 'operation_conflict' });
    // It wrote no receipt, audit row or account update for its own subject.
    const loser = await owner.query<{
      status: string;
      credential_recovery_required: boolean;
    }>('SELECT status, credential_recovery_required FROM uts.accounts WHERE id = $1', [
      second.subject,
    ]);
    expect(loser.rows[0]).toEqual({ status: 'blocked', credential_recovery_required: true });
    const receipts = await owner.query<{ operation_id: string; target: string }>(
      'SELECT operation_id, target FROM uts.subject_operations WHERE operation_id = $1',
      [operationId]
    );
    expect(receipts.rows).toEqual([{ operation_id: operationId, target: first.subject }]);
    const cleared = await owner.query<{ status: string }>(
      'SELECT status FROM uts.accounts WHERE id = $1',
      [first.subject]
    );
    expect(cleared.rows[0]).toEqual({ status: 'active' });
  });

  it('does not answer an ordinary unblock as a replay of the staff clear', async () => {
    const owner = await db.connectAsOwner();
    const subject = `oauth/unblocked-${randomUUID()}`;
    const ordinaryOperation = randomUUID();
    await owner.query(
      `INSERT INTO uts.accounts (id, primary_email, status, status_version)
       VALUES ($1, $2, 'active', 3)`,
      [subject, `${randomUUID().slice(0, 8)}@example.test`]
    );
    // The app's own unblock writes the same `unblocked_account` feed row, its own operation
    // receipt and an audit row without `recoveryCleared`; none of them proves the staff clear ran,
    // so even a call carrying that exact receipt id must refuse rather than replay it.
    await owner.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_at, feed_expires_at)
       VALUES ('unblocked_account', $1, now(), now() + interval '20 minutes')`,
      [subject]
    );
    await owner.query(
      `INSERT INTO uts.subject_operations (operation_id, operation, target, source_version,
         feed_entries, expires_at)
       VALUES ($1, 'unblock', $2, 4, '[]'::jsonb, now() + interval '7 days')`,
      [ordinaryOperation, subject]
    );
    await owner.query(
      `WITH e AS (SELECT gen_random_uuid() AS id)
       INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
       SELECT id, 'ai.kilo.uts.subject.unblocked', $1, jsonb_build_object(
         'specversion', '1.0',
         'id', id::text,
         'source', 'kilo:uts:development',
         'type', 'ai.kilo.uts.subject.unblocked',
         'datacontenttype', 'application/json',
         'time', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
         'data', jsonb_build_object(
           'classUid', 3001,
           'activityId', 99,
           'outcome', 'success',
           'actor', jsonb_build_object('kind', 'user', 'id', $3::text),
           'attributes', jsonb_build_object(
             'operationId', $2::text,
             'reason', 'access_unblock',
             'requestedBy', $3::text,
             'requestingWorkload', 'web',
             'sourceVersion', 5,
             'staffSessionId', 'ordinary-session')))
       FROM e`,
      [subject, ordinaryOperation, 'ordinary-operator']
    );
    const outcome = await clear(subject, 4, ordinaryOperation);
    expect(outcome).toEqual({ status: 'refused', error: 'not_quarantined' });
    const receipts = await owner.query<{ operation_id: string }>(
      'SELECT operation_id FROM uts.subject_operations WHERE target = $1',
      [subject]
    );
    expect(receipts.rows).toEqual([{ operation_id: ordinaryOperation }]);
  });

  it('refuses an account that is not quarantined, with no write', async () => {
    const owner = await db.connectAsOwner();
    const subject = `oauth/active-${randomUUID()}`;
    await owner.query(
      `INSERT INTO uts.accounts (id, primary_email, status, status_version)
       VALUES ($1, $2, 'active', 3)`,
      [subject, `${randomUUID().slice(0, 8)}@example.test`]
    );
    const outcome = await clear(subject, 4);
    expect(outcome).toEqual({ status: 'refused', error: 'not_quarantined' });
    const receipts = await owner.query(
      'SELECT operation_id FROM uts.subject_operations WHERE target = $1',
      [subject]
    );
    expect(receipts.rows).toHaveLength(0);
  });

  it('refuses an unknown subject', async () => {
    const outcome = await clear(`oauth/missing-${randomUUID()}`, 4);
    expect(outcome).toEqual({ status: 'refused', error: 'unknown_subject' });
  });

  it('refuses a block younger than a minute with its wait and leaves the quarantine in place', async () => {
    const account = await insertQuarantined(5);
    const outcome = await clear(account.subject, account.statusVersion + 1);
    expect(outcome).toEqual({
      status: 'block_too_recent',
      retryAfterSeconds: UTS_RECOVERY_CLEAR_BLOCK_FLOOR_SECONDS,
    });
    const owner = await db.connectAsOwner();
    const { rows } = await owner.query<{ credential_recovery_required: boolean }>(
      'SELECT credential_recovery_required FROM uts.accounts WHERE id = $1',
      [account.subject]
    );
    expect(rows[0]?.credential_recovery_required).toBe(true);
  });

  it('enforces the contract block floor at the exact boundary', async () => {
    const clearAtAge = async (blockedSecondsAgo: number) => {
      const account = await insertQuarantined();
      const store = new PinnedBlockAgeStore(
        await db.connectAsOwner(),
        account.subject,
        blockedSecondsAgo
      );
      return clearCredentialRecovery(store, {
        environment: 'development',
        subject: account.subject,
        operationId: randomUUID(),
        sourceVersion: account.statusVersion + 1,
        ...OPERATOR,
      });
    };

    // Both ages are stamped inside the clear transaction itself, so scheduling delay between the
    // insert and the clear cannot move the boundary.
    expect(await clearAtAge(UTS_RECOVERY_CLEAR_BLOCK_FLOOR_SECONDS - 0.001)).toEqual({
      status: 'block_too_recent',
      retryAfterSeconds: UTS_RECOVERY_CLEAR_BLOCK_FLOOR_SECONDS,
    });
    expect(await clearAtAge(UTS_RECOVERY_CLEAR_BLOCK_FLOOR_SECONDS)).toMatchObject({
      status: 'cleared',
      replayed: false,
    });
  });

  it('refuses while a prepared authority hold is open and leaves the quarantine in place', async () => {
    const account = await insertQuarantined();
    const owner = await db.connectAsOwner();
    await owner.query(
      `INSERT INTO uts.authority_holds (intent_id, subject, predecessor_version, last_version,
         batch_digest, state)
       VALUES (gen_random_uuid(), $1, 10, 11, $2, 'prepared')`,
      [account.subject, randomBytes(32)]
    );
    const outcome = await clear(account.subject, account.statusVersion + 1);
    expect(outcome).toEqual({ status: 'refused', error: 'hold_active' });
    const { rows } = await owner.query<{ credential_recovery_required: boolean }>(
      'SELECT credential_recovery_required FROM uts.accounts WHERE id = $1',
      [account.subject]
    );
    expect(rows[0]?.credential_recovery_required).toBe(true);
  });

  it('refuses while a mailbox move is unresolved and leaves the quarantine in place', async () => {
    const account = await insertQuarantined();
    const owner = await db.connectAsOwner();
    await owner.query(
      `INSERT INTO uts.pending_mailbox_moves (subject, primary_email, source_version)
       VALUES ($1, $2, 5)`,
      [account.subject, `${randomUUID().slice(0, 8)}@example.test`]
    );
    const outcome = await clear(account.subject, account.statusVersion + 1);
    expect(outcome).toEqual({ status: 'refused', error: 'mailbox_pending' });
    const { rows } = await owner.query<{ credential_recovery_required: boolean }>(
      'SELECT credential_recovery_required FROM uts.accounts WHERE id = $1',
      [account.subject]
    );
    expect(rows[0]?.credential_recovery_required).toBe(true);
  });

  it('refuses a source version older than the account fence instead of overriding it', async () => {
    const account = await insertQuarantined();
    const owner = await db.connectAsOwner();
    // An access block committed after the operator read the version: the account's fence is
    // already past the caller's value, so the clear is stale and must not lift the newer block.
    await owner.query('UPDATE uts.accounts SET status_version = status_version + 5 WHERE id = $1', [
      account.subject,
    ]);
    const outcome = await clear(account.subject, account.statusVersion + 1);
    expect(outcome).toEqual({ status: 'refused', error: 'stale_version' });
    const { rows } = await owner.query<{ credential_recovery_required: boolean }>(
      'SELECT credential_recovery_required FROM uts.accounts WHERE id = $1',
      [account.subject]
    );
    expect(rows[0]?.credential_recovery_required).toBe(true);
  });

  it('waits on the subject lock before it locks the account row', async () => {
    const account = await insertQuarantined();
    // What `syncCredentialRemoval` holds while it rewrites the subject's authority.
    const subjectLock = await db.connectAsOwner();
    await subjectLock.query('BEGIN');
    await subjectLock.query('SELECT uts.lock_subject($1)', [account.subject]);
    const { rows } = await subjectLock.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const blockerPid = rows[0]?.pid;
    if (blockerPid === undefined) throw new Error('the lock session returned no pid');

    const clearing = clear(account.subject, account.statusVersion + 1);
    // A failed wait must not leave the blocked clear unhandled.
    void clearing.catch(() => undefined);
    const owner = await db.connectAsOwner();
    try {
      await waitForLockWaiters(owner, blockerPid, 1);
      // The clear may not hold the account row while it waits: every other authority writer takes
      // the subject lock and then the row, so a row lock taken first would invert that order and
      // could deadlock. This transaction proves the row is still free.
      const row = await owner.query('SELECT id FROM uts.accounts WHERE id = $1 FOR UPDATE NOWAIT', [
        account.subject,
      ]);
      expect(row.rowCount).toBe(1);
    } finally {
      await subjectLock.query('COMMIT');
    }
    expect((await clearing).status).toBe('cleared');
  });

  const raiseAuthority = {
    'the email fence': async (owner: pg.Client, subject: string, version: number) => {
      await owner.query('UPDATE uts.accounts SET email_version = $2 WHERE id = $1', [
        subject,
        version,
      ]);
    },
    'a credential-removal fence': async (owner: pg.Client, subject: string, version: number) => {
      await owner.query(
        `INSERT INTO uts.credential_removal_fences (subject, target_ref, source_version)
         VALUES ($1, $2, $3)`,
        [subject, randomHash(), version]
      );
    },
    'a web invalidation floor': async (owner: pg.Client, subject: string, version: number) => {
      const operationId = randomUUID();
      await owner.query('BEGIN');
      try {
        // The floor's guard accepts only the invalidation receipt committed with it.
        await owner.query(
          `INSERT INTO uts.subject_operations (operation_id, operation, target, source_version,
             feed_entries, expires_at)
           VALUES ($1, 'revoke', $2, $3, '[]'::jsonb, now() + interval '7 days')`,
          [operationId, subject, version]
        );
        await owner.query(
          `INSERT INTO uts.web_invalidation_floors (subject, source_version, operation_id)
           VALUES ($1, $2, $3)`,
          [subject, version, operationId]
        );
        await owner.query('COMMIT');
      } catch (error) {
        await owner.query('ROLLBACK');
        throw error;
      }
    },
  };

  it.each(Object.entries(raiseAuthority))(
    'refuses a clear below %s even when the status fence is older',
    async (_source, raise) => {
      const account = await insertQuarantined();
      const owner = await db.connectAsOwner();
      // The account's own status fence would read as settled at +1: a clear that checked only it
      // would lift the quarantine the newer authority state must keep.
      await raise(owner, account.subject, account.statusVersion + 5);
      const outcome = await clear(account.subject, account.statusVersion + 1);
      expect(outcome).toEqual({ status: 'refused', error: 'stale_version' });
      const { rows } = await owner.query<{ credential_recovery_required: boolean }>(
        'SELECT credential_recovery_required FROM uts.accounts WHERE id = $1',
        [account.subject]
      );
      expect(rows[0]?.credential_recovery_required).toBe(true);
    }
  );

  it('clears at the newest authority version', async () => {
    const account = await insertQuarantined();
    const owner = await db.connectAsOwner();
    await owner.query('UPDATE uts.accounts SET email_version = $2 WHERE id = $1', [
      account.subject,
      account.statusVersion + 5,
    ]);
    const outcome = await clear(account.subject, account.statusVersion + 5);
    expect(outcome.status).toBe('cleared');
  });

  it('keeps the quarantine while the app role clears the flag directly', async () => {
    const account = await insertQuarantined();
    const app = await db.connect('uts_app_a');
    await expect(
      sqlStateOf(() =>
        app.query('UPDATE uts.accounts SET credential_recovery_required = false WHERE id = $1', [
          account.subject,
        ])
      )
    ).resolves.toBe('23514');
    const owner = await db.connectAsOwner();
    const { rows } = await owner.query<{ credential_recovery_required: boolean }>(
      'SELECT credential_recovery_required FROM uts.accounts WHERE id = $1',
      [account.subject]
    );
    expect(rows[0]?.credential_recovery_required).toBe(true);
  });

  it('refuses the routine on the app role with 42501 and writes nothing', async () => {
    const account = await insertQuarantined();
    const failure: unknown = await clearCredentialRecovery(appStore, {
      environment: 'development',
      subject: account.subject,
      operationId: randomUUID(),
      sourceVersion: account.statusVersion + 1,
      ...OPERATOR,
    }).catch((error: unknown) => error);
    if (!(failure instanceof IdentityStoreError)) {
      throw new Error('expected the app-role call to fail with an IdentityStoreError');
    }
    expect(failure.sqlState).toBe('42501');
    const owner = await db.connectAsOwner();
    const { rows } = await owner.query<{ credential_recovery_required: boolean }>(
      'SELECT credential_recovery_required FROM uts.accounts WHERE id = $1',
      [account.subject]
    );
    expect(rows[0]?.credential_recovery_required).toBe(true);
  });
});
