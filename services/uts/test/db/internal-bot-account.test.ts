import { randomUUID } from 'node:crypto';
import { AuditEventSchema } from '@kilocode/sts-contracts';
import {
  BOUNCER_WATCH_BOT,
  GATEWAY_CI_BOTS,
  InternalBotAccountResponseSchema,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  UTS_INTERNAL_BOT_ACCOUNT_PATH,
  type EnsurableInternalBot,
} from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ensureInternalBotAccount, handleInternalBotAccount } from '../../src/bot-token/ci-account';
import { TestDatabase, sqlStateOf } from './harness';

/**
 * The internal bot ensure (`src/bot-token/ci-account.ts`) run as the app login: only the fixed
 * bots (the two internal bots and the ten per-job CI bots), exactly one active direct `member`
 * membership, no change to any conflicting row, and one audit event per call. The RLS policies
 * admit only those exact identities, so this also proves the custom migration.
 */

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
});
afterAll(() => db.drop());

const WATCH = { ...BOUNCER_WATCH_BOT, bot: 'bouncer-watch' } as const;
const BENCHMARK = {
  bot: 'benchmark',
  userId: 'bot-internal-benchmark',
  organizationId: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
} as const;
const BOTS: ReadonlyArray<{
  bot: EnsurableInternalBot;
  userId: string;
  organizationId: string;
}> = [
  WATCH,
  BENCHMARK,
  ...Object.values(GATEWAY_CI_BOTS).map(bot => ({
    bot: bot.slug,
    userId: bot.accountId,
    organizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  })),
];

async function ensure(bot: EnsurableInternalBot, mode = 'on') {
  const pending: Promise<unknown>[] = [];
  const context = { waitUntil: (promise: Promise<unknown>) => pending.push(promise) };
  const response = await handleInternalBotAccount(
    new Request(`https://fixture.invalid${UTS_INTERNAL_BOT_ACCOUNT_PATH}`, {
      method: 'POST',
      body: JSON.stringify({ bot }),
    }),
    mode,
    async () => ({ status: 'verified', workload: 'web' }),
    key => ensureInternalBotAccount(db.url('uts_app_a'), context, 'development', key)
  );
  await Promise.all(pending);
  return response;
}

async function memberships(accountId: string) {
  return (
    await owner.query(
      'SELECT org_id, role, status FROM uts.org_memberships WHERE account_id = $1 ORDER BY org_id',
      [accountId]
    )
  ).rows;
}

async function auditTypes(accountId: string) {
  const rows = await owner.query(
    'SELECT event_type, event FROM uts.audit_events WHERE account_id = $1 ORDER BY id',
    [accountId]
  );
  return rows.rows.map(row => {
    AuditEventSchema.parse(row.event);
    return z.string().parse(row.event_type);
  });
}

async function reset() {
  for (const { userId } of BOTS) {
    await owner.query('DELETE FROM uts.org_memberships WHERE account_id = $1', [userId]);
    await owner.query('DELETE FROM uts.subject_tombstones WHERE subject = $1', [userId]);
    await owner.query('DELETE FROM uts.revocations WHERE subject_id = $1', [userId]);
    await owner.query('DELETE FROM uts.accounts WHERE id = $1', [userId]);
  }
}

describe('uts.ensure_internal_bot_account', () => {
  beforeEach(reset);

  it.each(BOTS)('creates $bot once as a direct member and retries safely', async bot => {
    expect((await ensure(bot.bot, 'off')).status).toBe(404);
    expect(await memberships(bot.userId)).toEqual([]);
    expect(await auditTypes(bot.userId)).toEqual([]);
    const first = await ensure(bot.bot);
    expect(first.status).toBe(200);
    expect(InternalBotAccountResponseSchema.parse(await first.json())).toEqual({
      outcome: 'ensured',
      accountCreated: true,
      membershipCreated: true,
    });
    const retry = await ensure(bot.bot);
    expect(retry.status).toBe(200);
    expect(InternalBotAccountResponseSchema.parse(await retry.json())).toEqual({
      outcome: 'ensured',
      accountCreated: false,
      membershipCreated: false,
    });
    expect(await memberships(bot.userId)).toEqual([
      { org_id: bot.organizationId, role: 'member', status: 'active' },
    ]);
    expect(await auditTypes(bot.userId)).toEqual([
      'ai.kilo.uts.internal_bot_account.ensured',
      'ai.kilo.uts.internal_bot_account.ensured',
    ]);
  });

  it('refuses any third selector or raw account id before touching a row', async () => {
    const third = 'bot-internal-other';
    for (const key of [third, `bot-ci-${randomUUID()}`, WATCH.userId, 'user-1']) {
      expect(
        await sqlStateOf(() =>
          app.query('SELECT * FROM uts.ensure_internal_bot_account($1, $2)', ['development', key])
        )
      ).toBe('22023');
    }
    expect((await owner.query('SELECT id FROM uts.accounts WHERE id = $1', [third])).rows).toEqual(
      []
    );
    expect(await auditTypes(third)).toEqual([]);
  });

  it('preserves an existing membership in another organization without copying it', async () => {
    const other = randomUUID();
    await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
      BENCHMARK.userId,
      'benchmark-internal-bot@kilocode.internal',
    ]);
    await owner.query(
      'INSERT INTO uts.org_memberships (org_id, account_id, role, event_version) VALUES ($1, $2, $3, 1)',
      [other, BENCHMARK.userId, 'owner']
    );
    expect((await ensure(BENCHMARK.bot)).status).toBe(200);
    expect(await memberships(BENCHMARK.userId)).toEqual(
      expect.arrayContaining([
        { org_id: other, role: 'owner', status: 'active' },
        { org_id: BENCHMARK.organizationId, role: 'member', status: 'active' },
      ])
    );
    expect(await memberships(BENCHMARK.userId)).toHaveLength(2);
    expect(await memberships(WATCH.userId)).toEqual([]);
  });

  it.each([
    [
      'an owner membership',
      'UPDATE uts.org_memberships SET role = $2 WHERE account_id = $1',
      'owner',
    ],
    [
      'an admin membership',
      'UPDATE uts.org_memberships SET role = $2 WHERE account_id = $1',
      'admin',
    ],
    [
      'a removed membership',
      'UPDATE uts.org_memberships SET status = $2, removed_at = now() WHERE account_id = $1',
      'removed',
    ],
    [
      'a blocked account',
      'UPDATE uts.accounts SET status = $2, blocked_at = now() WHERE id = $1',
      'blocked',
    ],
    ['another email', 'UPDATE uts.accounts SET primary_email = $2 WHERE id = $1', 'x@example.com'],
  ])('refuses %s without changing it', async (_name, change, value) => {
    expect((await ensure(WATCH.bot)).status).toBe(200);
    await owner.query(change, [WATCH.userId, value]);
    const state = () =>
      owner.query(
        `SELECT a.status, a.primary_email, m.role, m.status AS m_status
         FROM uts.accounts a JOIN uts.org_memberships m ON m.account_id = a.id WHERE a.id = $1`,
        [WATCH.userId]
      );
    const before = await state();
    const response = await ensure(WATCH.bot);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'account_unusable' });
    expect((await state()).rows).toEqual(before.rows);
    expect((await auditTypes(WATCH.userId)).at(-1)).toBe('ai.kilo.uts.internal_bot_account.denied');
  });

  it.each([
    [
      'a deletion tombstone',
      `INSERT INTO uts.subject_tombstones (subject, operation, reason, source_version, operation_id)
       VALUES ($1, 'revoke', 'account_deleted', 1, gen_random_uuid())`,
    ],
    [
      'a subject revocation',
      `INSERT INTO uts.revocations (kind, subject_id, revoked_before, feed_expires_at)
       VALUES ('subject', $1, now(), now() + interval '10 minutes')`,
    ],
  ])('does not create an account with %s', async (_name, insert) => {
    await owner.query(insert, [BENCHMARK.userId]);
    expect((await ensure(BENCHMARK.bot)).status).toBe(409);
    expect(
      (await owner.query('SELECT id FROM uts.accounts WHERE id = $1', [BENCHMARK.userId])).rows
    ).toEqual([]);
    expect(await memberships(BENCHMARK.userId)).toEqual([]);
  });
});
