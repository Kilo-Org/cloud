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
import { TestDatabase } from './harness';

/**
 * The insert policy admits only the exact fixed and CI identities.
 * The app login writes no membership, leaves conflicting rows alone, and audits each decision.
 */

let db: TestDatabase;
let owner: pg.Client;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
});
afterAll(() => db.drop());

const WATCH = { ...BOUNCER_WATCH_BOT, bot: 'bouncer-watch' } as const;
const BENCHMARK = {
  bot: 'benchmark',
  userId: 'bot-internal-benchmark',
  email: 'benchmark-internal-bot@kilocode.internal',
  organizationId: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
} as const;
const KWF_BOTS = ['kwf-scanner', 'kwf-fixer', 'kwf-publisher'] as const;
const BOTS: ReadonlyArray<{
  bot: EnsurableInternalBot;
  userId: string;
  organizationId: string;
}> = [
  WATCH,
  BENCHMARK,
  ...KWF_BOTS.map(bot => ({
    bot,
    userId: `bot-internal-${bot}`,
    organizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  })),
  ...Object.values(GATEWAY_CI_BOTS).map(bot => ({
    bot: bot.slug,
    userId: bot.accountId,
    organizationId: KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  })),
];

async function ensure(bot: string, workload = 'web') {
  const pending: Promise<unknown>[] = [];
  const context = { waitUntil: (promise: Promise<unknown>) => pending.push(promise) };
  const response = await handleInternalBotAccount(
    new Request(`https://fixture.invalid${UTS_INTERNAL_BOT_ACCOUNT_PATH}`, {
      method: 'POST',
      body: JSON.stringify({ bot }),
    }),
    async () => ({ status: 'verified', workload }),
    key => ensureInternalBotAccount(db.url('uts_app_a'), context, 'development', key)
  );
  await Promise.all(pending);
  return response;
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
    await owner.query('DELETE FROM uts.subject_tombstones WHERE subject = $1', [userId]);
    await owner.query('DELETE FROM uts.revocations WHERE subject_id = $1', [userId]);
    await owner.query('DELETE FROM uts.accounts WHERE id = $1', [userId]);
  }
}

describe('uts.ensure_internal_bot_account', () => {
  beforeEach(reset);

  it.each(BOTS)('creates $bot once and retries safely', async bot => {
    expect(await auditTypes(bot.userId)).toEqual([]);
    const first = await ensure(bot.bot);
    expect(first.status).toBe(200);
    expect(InternalBotAccountResponseSchema.parse(await first.json())).toEqual({
      outcome: 'ensured',
      accountCreated: true,
      membershipCreated: false,
    });
    const retry = await ensure(bot.bot);
    expect(retry.status).toBe(200);
    expect(InternalBotAccountResponseSchema.parse(await retry.json())).toEqual({
      outcome: 'ensured',
      accountCreated: false,
      membershipCreated: false,
    });
    expect(await auditTypes(bot.userId)).toEqual([
      'ai.kilo.uts.internal_bot_account.ensured',
      'ai.kilo.uts.internal_bot_account.ensured',
    ]);
  });

  it('leaves an existing account untouched and reports no membership change', async () => {
    await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
      BENCHMARK.userId,
      'benchmark-internal-bot@kilocode.internal',
    ]);
    const response = await ensure(BENCHMARK.bot);
    expect(response.status).toBe(200);
    expect(InternalBotAccountResponseSchema.parse(await response.json())).toEqual({
      outcome: 'ensured',
      accountCreated: false,
      membershipCreated: false,
    });
  });

  it.each([
    [
      'a blocked account',
      'UPDATE uts.accounts SET status = $2, blocked_at = now() WHERE id = $1',
      'blocked',
    ],
    ['another email', 'UPDATE uts.accounts SET primary_email = $2 WHERE id = $1', 'x@example.com'],
  ])('refuses %s without changing it', async (_name, change, value) => {
    expect((await ensure(BENCHMARK.bot)).status).toBe(200);
    await owner.query(change, [BENCHMARK.userId, value]);
    const state = () =>
      owner.query('SELECT status, primary_email FROM uts.accounts WHERE id = $1', [
        BENCHMARK.userId,
      ]);
    const before = await state();
    const response = await ensure(BENCHMARK.bot);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'account_unusable' });
    expect((await state()).rows).toEqual(before.rows);
    expect((await auditTypes(BENCHMARK.userId)).at(-1)).toBe(
      'ai.kilo.uts.internal_bot_account.denied'
    );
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
  });

  it.each([
    ['email_sync', null],
    ['membership_sync', null],
    ['sso_organization_sync', null],
    ['credential_removal_sync', null],
    ['unblock', null],
    ['end_browser_sessions', null],
    ['end_device_sessions', null],
    ['revoke_api_credentials', 'revoke_api_credentials'],
  ] as const)(
    'ignores the non-revoking %s tombstone when provisioning',
    async (operation, reason) => {
      await owner.query(
        `INSERT INTO uts.subject_tombstones (subject, operation, reason, source_version, operation_id)
         VALUES ($1, $2, $3, 1, gen_random_uuid())`,
        [BENCHMARK.userId, operation, reason]
      );
      expect((await ensure(BENCHMARK.bot)).status).toBe(200);
    }
  );

  it('allows provisioning after an access_block tombstone is superseded by a newer unblock', async () => {
    await owner.query(
      `INSERT INTO uts.subject_tombstones (subject, operation, reason, source_version, operation_id)
       VALUES
         ($1, 'revoke', 'access_block', 1, gen_random_uuid()),
         ($1, 'unblock', 'access_block', 2, gen_random_uuid())`,
      [BENCHMARK.userId]
    );
    expect((await ensure(BENCHMARK.bot)).status).toBe(200);
  });

  it('denies provisioning for an access_block tombstone without a newer unblock', async () => {
    await owner.query(
      `INSERT INTO uts.subject_tombstones (subject, operation, reason, source_version, operation_id)
       VALUES ($1, 'revoke', 'access_block', 1, gen_random_uuid())`,
      [BENCHMARK.userId]
    );
    expect((await ensure(BENCHMARK.bot)).status).toBe(409);
  });

  it('denies provisioning when an unblock has the same source_version as an access_block', async () => {
    await owner.query(
      `INSERT INTO uts.subject_tombstones (subject, operation, reason, source_version, operation_id)
       VALUES
         ($1, 'revoke', 'access_block', 1, gen_random_uuid()),
         ($1, 'unblock', 'access_block', 1, gen_random_uuid())`,
      [BENCHMARK.userId]
    );
    expect((await ensure(BENCHMARK.bot)).status).toBe(409);
  });

  it.each([
    ['revoke', 'account_deleted'],
    ['revoke', 'account_reset'],
    ['credential_reset_sync', null],
    ['workos_relink_sync', null],
  ] as const)(
    'keeps %s / %s permanently revoked even after a newer unblock',
    async (operation, reason) => {
      await owner.query(
        `INSERT INTO uts.subject_tombstones (subject, operation, reason, source_version, operation_id)
         VALUES
           ($1, $2, $3, 1, gen_random_uuid()),
           ($1, 'unblock', 'access_block', 2, gen_random_uuid())`,
        [BENCHMARK.userId, operation, reason]
      );
      const response = await ensure(BENCHMARK.bot);
      expect(response.status).toBe(409);
      expect(
        (await owner.query('SELECT id FROM uts.accounts WHERE id = $1', [BENCHMARK.userId])).rows
      ).toEqual([]);
    }
  );

  it('does not re-ensure a bot under a durable revoked_before cutoff (FIX-24)', async () => {
    expect((await ensure(BENCHMARK.bot)).status).toBe(200);
    await owner.query('UPDATE uts.accounts SET revoked_before = now() WHERE id = $1', [
      BENCHMARK.userId,
    ]);
    const response = await ensure(BENCHMARK.bot);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'account_unusable' });
  });

  it('refuses a canonical email that belongs to a different account', async () => {
    const otherSubject = 'fixture-other-account';
    const priorAudit = await auditTypes(BENCHMARK.userId);
    await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
      otherSubject,
      BENCHMARK.email,
    ]);
    try {
      expect((await ensure(BENCHMARK.bot)).status).toBe(409);
      expect(
        (
          await owner.query('SELECT id FROM uts.accounts WHERE primary_email = $1', [
            BENCHMARK.email,
          ])
        ).rows
      ).toEqual([{ id: otherSubject }]);
      expect(await auditTypes(BENCHMARK.userId)).toEqual([
        ...priorAudit,
        'ai.kilo.uts.internal_bot_account.denied',
      ]);
    } finally {
      await owner.query('DELETE FROM uts.accounts WHERE id = $1', [otherSubject]);
    }
  });

  it('refuses retired or unlisted slugs and a non-Web workload without provisioning', async () => {
    const priorAudit = await auditTypes(BENCHMARK.userId);
    expect((await ensure('kwf-factory-control')).status).toBe(400);
    expect((await ensure('kwf-unlisted')).status).toBe(400);
    expect((await ensure('kwf-fixer-launcher')).status).toBe(400);
    expect((await ensure(BENCHMARK.bot, 'kwf-drain')).status).toBe(403);
    expect(await auditTypes(BENCHMARK.userId)).toEqual(priorAudit);
  });
});

describe('reserved bot identities', () => {
  it('restrict provisioning to the fixed identities', async () => {
    const app = await db.connect('uts_app_a');
    const ciBot = GATEWAY_CI_BOTS['ci-handbook-kilo-review'];
    const bot = ciBot.accountId;
    const ensure = (id: string, email: string) =>
      app.query('insert into uts.accounts (id, primary_email) values ($1,$2)', [id, email]);
    // The same app role registers ordinary accounts through the sign-in flow.
    await expect(ensure('ordinary-account', 'ordinary@example.test')).resolves.toMatchObject({
      rowCount: 1,
    });
    await expect(
      ensure('bot-ci-unknown', 'ci-bot-unknown@kilocode.internal')
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      ensure('bot-internal-unknown', 'unknown-internal-bot@kilocode.internal')
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      ensure(
        'bot-internal-ci-kilo-bench-unknown',
        'ci-kilo-bench-unknown-internal-bot@kilocode.internal'
      )
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      ensure('bot-internal-kwf-unlisted', 'kwf-unlisted-internal-bot@kilocode.internal')
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      ensure('bot-internal-kwf-fixer-launcher', 'kwf-fixer-launcher-internal-bot@kilocode.internal')
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      ensure('bot-internal-kwf-fixer', 'kwf-publisher-internal-bot@kilocode.internal')
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      ensure(BENCHMARK.userId, 'bouncer-watch-internal-bot@kilocode.internal')
    ).rejects.toMatchObject({ code: '42501' });
    await expect(ensure(bot, 'wrong@example.test')).rejects.toMatchObject({ code: '42501' });
    await expect(ensure(bot, ciBot.email)).resolves.toMatchObject({ rowCount: 1 });
  });
});
