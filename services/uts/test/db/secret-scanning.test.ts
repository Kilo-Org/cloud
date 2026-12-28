import { Buffer } from 'node:buffer';
import { secretReference } from '@kilocode/verify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { createSecret, secretHash } from '../../src/pat/format';
import {
  type Leak,
  type LeakOutcome,
  identityStoreLeakRevocation,
  revokeLeak,
} from '../../src/secret-scanning/store';
import { TestDatabase, insertAccount, insertGatePass } from './harness';

/**
 * The secret scanning revocation, run as the app login: `uts_app` holds table SELECT and the
 * `status`/`revoked_at`/`revoke_reason`/`revoked_by` UPDATE grants on both credential tables, and
 * the deferred lifecycle trigger accepts the revocation only with its audit event and feed entry
 * in the same transaction.
 */

let db: TestDatabase;
let owner: pg.Client;
let app: IdentityStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = new IdentityStore(await db.connect('uts_app_a'));
});
afterAll(() => db.drop());

async function insertPat(secret: string): Promise<string> {
  const accountId = await insertAccount(owner);
  const gatePassId = await insertGatePass(owner, accountId, 'pat_create');
  const { rows } = await owner.query<{ id: string }>(
    `INSERT INTO uts.personal_access_tokens
       (account_id, name, token_hash, last_four, audience, scope, gate_pass_id, expires_at)
     VALUES ($1, 'ci', $2, 'abcd', 'gateway', 'gateway:models.read', $3, now() + interval '90 days')
     RETURNING id`,
    [accountId, Buffer.from(await secretHash(secret)), gatePassId]
  );
  return rows[0].id;
}

async function insertBotKey(secret: string): Promise<string> {
  const accountId = await insertAccount(owner);
  const gatePassId = await insertGatePass(owner, accountId, 'bot_key_create');
  const { rows } = await owner.query<{ id: string }>(
    `INSERT INTO uts.org_bot_keys
       (org_id, created_by, name, token_hash, last_four, audience, scope, gate_pass_id, expires_at)
     VALUES (gen_random_uuid(), $1, 'bot', $2, 'wxyz', 'gateway', 'gateway:models.read', $3,
             now() + interval '90 days')
     RETURNING id`,
    [accountId, Buffer.from(await secretHash(secret)), gatePassId]
  );
  return rows[0].id;
}

async function leakOf(kind: Leak['kind'], secret: string): Promise<Leak> {
  return {
    kind,
    hash: await secretHash(secret),
    reference: await secretReference(secret),
    source: 'commit',
  };
}

const revoke = (leak: Leak) => app.transaction(tx => revokeLeak(tx, 'development', leak));

async function auditEvents(type: string, idField: string, id: string) {
  const { rows } = await owner.query<{ event: unknown }>(
    `SELECT event FROM uts.audit_events
     WHERE event_type = $1 AND event #>> ARRAY['data', 'attributes', $2] = $3`,
    [type, idField, id]
  );
  return rows.map(row => JSON.stringify(row.event));
}

async function leakNotices(idField: string, id: string) {
  const { rows } = await owner.query<{ id: string; account_id: string; details: unknown }>(
    `SELECT id, account_id, details FROM uts.notices
     WHERE kind = 'credential_leaked' AND details ->> $1 = $2`,
    [idField, id]
  );
  return rows;
}

describe('the secret scanning revocation', () => {
  it('revokes a leaked PAT with its feed entry and audit row, then repeats idempotently', async () => {
    const secret = createSecret('pat');
    const patId = await insertPat(secret);
    const leak = await leakOf('pat', secret);

    const first = await revoke(leak);
    expect(first.status).toBe('revoked');
    expect(first.feedEntries).toEqual([
      expect.objectContaining({ kind: 'pat', id: patId, revokedBefore: null }),
    ]);
    const { rows } = await owner.query<{ status: string; revoke_reason: string }>(
      'SELECT status, revoke_reason FROM uts.personal_access_tokens WHERE id = $1',
      [patId]
    );
    expect(rows[0]).toEqual({ status: 'revoked', revoke_reason: 'admin_revoke' });
    const events = await auditEvents('ai.kilo.uts.pat.revoked', 'patId', patId);
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0] ?? '{}')).toMatchObject({
      data: {
        attributes: {
          patRef: leak.reference,
          reason: 'github_secret_scanning',
          source: 'commit',
        },
      },
    });
    expect(events[0]).not.toContain(secret);
    const notices = await leakNotices('patId', patId);
    expect(notices).toEqual([
      { id: first.noticeId, account_id: expect.any(String), details: { credential: 'pat', patId } },
    ]);
    expect(JSON.stringify(notices)).not.toContain(secret);

    const again = await revoke(leak);
    expect(again.status).toBe('already_revoked');
    expect(again.feedEntries).toEqual(first.feedEntries);
    expect(again.noticeId).toBeNull();
    expect(await auditEvents('ai.kilo.uts.pat.revoked', 'patId', patId)).toHaveLength(1);
    expect(await leakNotices('patId', patId)).toHaveLength(1);
  });

  it('revokes a leaked org bot key with its feed entry and audit row, then repeats idempotently', async () => {
    const secret = createSecret('bot_key');
    const keyId = await insertBotKey(secret);
    const leak = await leakOf('bot_key', secret);

    const first = await revoke(leak);
    expect(first.status).toBe('revoked');
    expect(first.feedEntries).toEqual([
      expect.objectContaining({ kind: 'bot_key', id: keyId, revokedBefore: null }),
    ]);
    const { rows } = await owner.query<{ status: string; revoked_by: string | null }>(
      'SELECT status, revoked_by FROM uts.org_bot_keys WHERE id = $1',
      [keyId]
    );
    expect(rows[0]).toEqual({ status: 'revoked', revoked_by: null });
    const events = await auditEvents('ai.kilo.uts.bot_key.revoked', 'botKeyId', keyId);
    expect(events).toHaveLength(1);
    expect(events[0]).toContain(leak.reference);
    expect(events[0]).not.toContain(secret);
    const notices = await leakNotices('botKeyId', keyId);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      id: first.noticeId,
      details: { credential: 'bot_key', botKeyId: keyId },
    });

    expect((await revoke(leak)).status).toBe('already_revoked');
    expect(await leakNotices('botKeyId', keyId)).toHaveLength(1);
  });

  it('revokes a service-account bot key whose creator account is gone, beside the rest of its batch', async () => {
    const creatorId = await insertAccount(owner);
    const gatePassId = await insertGatePass(owner, creatorId, 'bot_key_create');
    const orphanSecret = createSecret('bot_key');
    const {
      rows: [orphan],
    } = await owner.query<{ id: string }>(
      `INSERT INTO uts.org_bot_keys
         (org_id, created_by, name, token_hash, last_four, audience, scope, gate_pass_id,
          expires_at, bot_user_id)
       VALUES (gen_random_uuid(), $1, 'bot', $2, 'wxyz', 'gateway', 'gateway:models.read', $3,
               now() + interval '90 days', 'service-account-bot')
       RETURNING id`,
      [creatorId, Buffer.from(await secretHash(orphanSecret)), gatePassId]
    );
    if (orphan === undefined) throw new Error('the bot key insert returned no row');
    // `created_by` keeps no foreign key: the key outlives its creator's account.
    await owner.query('DELETE FROM uts.accounts WHERE id = $1', [creatorId]);
    const patSecret = createSecret('pat');
    const patId = await insertPat(patSecret);

    const outcomes = await identityStoreLeakRevocation(
      db.url('uts_app_a'),
      { waitUntil: () => undefined },
      'development'
    )([
      await leakOf('bot_key', orphanSecret),
      await leakOf('pat', patSecret),
      await leakOf('pat', createSecret('pat')),
    ]);

    expect(outcomes.map(outcome => outcome.status)).toEqual(['revoked', 'revoked', 'not_found']);
    expect(outcomes[0]).toEqual({
      status: 'revoked',
      feedEntries: [expect.objectContaining({ kind: 'bot_key', id: orphan.id })],
      noticeId: null,
    });
    const { rows } = await owner.query<{ status: string }>(
      'SELECT status FROM uts.org_bot_keys WHERE id = $1',
      [orphan.id]
    );
    expect(rows[0]).toEqual({ status: 'revoked' });
    expect(await auditEvents('ai.kilo.uts.bot_key.revoked', 'botKeyId', orphan.id)).toHaveLength(1);
    expect(await leakNotices('botKeyId', orphan.id)).toEqual([]);
    expect(outcomes[1]?.noticeId).not.toBeNull();
    expect(await leakNotices('patId', patId)).toHaveLength(1);
  });

  it('rolls back only a permanently refused leak to its savepoint while committing sibling leaks', async () => {
    const goodBefore = createSecret('pat');
    const goodBeforeId = await insertPat(goodBefore);
    const refusedSecret = createSecret('pat');
    const refusedId = await insertPat(refusedSecret);
    const goodAfter = createSecret('pat');
    const goodAfterId = await insertPat(goodAfter);

    // Pre-insert an already-expired revocation row for `refusedId` so `recordRevocation`'s
    // `ON CONFLICT DO NOTHING` leaves no live feed entry and the deferred lifecycle trigger
    // refuses `refusedId` inside `isolatedLeak`'s `SET CONSTRAINTS ... IMMEDIATE`.
    await owner.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_at, feed_expires_at)
       VALUES ('pat', $1, now() - interval '20 minutes', now() - interval '5 minutes')`,
      [refusedId]
    );

    const outcomes = await identityStoreLeakRevocation(
      db.url('uts_app_a'),
      { waitUntil: () => undefined },
      'development'
    )([
      await leakOf('pat', goodBefore),
      await leakOf('pat', refusedSecret),
      await leakOf('pat', goodAfter),
    ]);

    expect(outcomes.map(outcome => outcome.status)).toEqual(['revoked', 'failed', 'revoked']);
    const { rows } = await owner.query<{ id: string; status: string }>(
      `SELECT id, status FROM uts.personal_access_tokens WHERE id = ANY($1::uuid[])`,
      [[goodBeforeId, refusedId, goodAfterId]]
    );
    const statusById = new Map(rows.map(row => [row.id, row.status]));
    expect(statusById.get(goodBeforeId)).toBe('revoked');
    expect(statusById.get(refusedId)).toBe('active');
    expect(statusById.get(goodAfterId)).toBe('revoked');
  });

  it('revokes a mixed multi-leak batch with duplicates in input order', async () => {
    const patSecret = createSecret('pat');
    const patId = await insertPat(patSecret);
    const botSecret = createSecret('bot_key');
    const botId = await insertBotKey(botSecret);
    const patLeak = await leakOf('pat', patSecret);
    const botLeak = await leakOf('bot_key', botSecret);

    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let outcomes: LeakOutcome[] = [];
    let errorCalls: Parameters<typeof console.error>[] = [];
    try {
      outcomes = await identityStoreLeakRevocation(
        db.url('uts_app_a'),
        { waitUntil: () => undefined },
        'development'
      )([patLeak, botLeak, patLeak, await leakOf('pat', createSecret('pat'))]);
      errorCalls = [...error.mock.calls];
    } finally {
      error.mockRestore();
    }
    expect(
      errorCalls.map(call => JSON.parse(String(call[0])) as { event: string })
    ).not.toContainEqual(expect.objectContaining({ event: 'uts.secret_scanning.chunk_failed' }));

    expect(outcomes.map(outcome => outcome.status)).toEqual([
      'revoked',
      'revoked',
      'already_revoked',
      'not_found',
    ]);
    expect(outcomes[0]?.feedEntries).toEqual([
      expect.objectContaining({ kind: 'pat', id: patId, revokedBefore: null }),
    ]);
    expect(outcomes[1]?.feedEntries).toEqual([
      expect.objectContaining({ kind: 'bot_key', id: botId, revokedBefore: null }),
    ]);
    expect(outcomes[2]).toEqual({
      status: 'already_revoked',
      feedEntries: outcomes[0]?.feedEntries,
      noticeId: null,
    });
    expect(outcomes[2]?.noticeId).toBeNull();
    expect(await auditEvents('ai.kilo.uts.pat.revoked', 'patId', patId)).toHaveLength(1);
    expect(await auditEvents('ai.kilo.uts.bot_key.revoked', 'botKeyId', botId)).toHaveLength(1);
    expect(await leakNotices('patId', patId)).toHaveLength(1);
    expect(await leakNotices('botKeyId', botId)).toHaveLength(1);
  });

  it('revokes a single-leak batch without falling back to per-leak savepoints', async () => {
    const secret = createSecret('pat');
    const patId = await insertPat(secret);
    const leak = await leakOf('pat', secret);

    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let outcomes: LeakOutcome[] = [];
    let errorCalls: Parameters<typeof console.error>[] = [];
    try {
      outcomes = await identityStoreLeakRevocation(
        db.url('uts_app_a'),
        { waitUntil: () => undefined },
        'development'
      )([leak]);
      errorCalls = [...error.mock.calls];
    } finally {
      error.mockRestore();
    }
    expect(outcomes).toEqual([
      {
        status: 'revoked',
        feedEntries: [expect.objectContaining({ kind: 'pat', id: patId, revokedBefore: null })],
        noticeId: expect.any(String),
      },
    ]);
    expect(errorCalls).toEqual([]);
    expect(await leakNotices('patId', patId)).toHaveLength(1);
  });

  it('finds nothing for a valid-format credential that was never stored', async () => {
    expect(await revoke(await leakOf('pat', createSecret('pat')))).toEqual({
      status: 'not_found',
      feedEntries: [],
      noticeId: null,
    });
    expect(await revoke(await leakOf('bot_key', createSecret('bot_key')))).toEqual({
      status: 'not_found',
      feedEntries: [],
      noticeId: null,
    });
  });
});
