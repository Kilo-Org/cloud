import { afterEach, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { inArray, sql } from 'drizzle-orm';
import {
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  renewWebAuthorityReadiness,
  withWebAuthorityReadiness,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-readiness';

const actor = 'system:readiness-fixture';
const fixtureIds: string[] = [];

afterEach(async () => {
  const ids = fixtureIds.splice(0);
  if (ids.length === 0) return;
  await db.delete(uts_web_authority_intents).where(inArray(uts_web_authority_intents.subject, ids));
  await db.delete(uts_web_authority_outbox).where(inArray(uts_web_authority_outbox.subject, ids));
  await db
    .delete(uts_web_authority_versions)
    .where(inArray(uts_web_authority_versions.subject, ids));
});

async function seedUser() {
  const user = await insertTestUser();
  fixtureIds.push(user.id);
  await db
    .insert(uts_web_authority_versions)
    .values({ stream: 'user', subject: user.id, source_version: 5 });
  return user.id;
}

async function seedIntent(
  subject: string,
  phase: 'reserved' | 'prepared' | 'committed' | 'aborted',
  recoveryRequired: boolean
) {
  await db.insert(uts_web_authority_intents).values({
    subject,
    intent_id: randomUUID(),
    phase,
    request: {},
    batch_digest: 'readiness-fixture-digest',
    lease_id: randomUUID(),
    due_at: new Date().toISOString(),
    recovery_required: recoveryRequired,
  });
}

function retireRows(subject: string) {
  return [
    {
      operation_id: randomUUID(),
      stream: 'organization',
      subject: randomUUID(),
      source_version: 1,
      kind: 'sso-organization',
      body: { actor, domains: ['straggler.example.invalid'], released: false },
    },
    {
      operation_id: randomUUID(),
      stream: 'user',
      subject,
      source_version: 6,
      kind: 'membership',
      body: { actor, app_organization_id: randomUUID(), role: null },
    },
  ];
}

it('stays ready while only retired rows are queued', async () => {
  const subject = await seedUser();
  await db.insert(uts_web_authority_outbox).values(retireRows(subject));
  const heartbeat = jest.fn(async () => 'accepted' as const);

  await expect(
    renewWebAuthorityReadiness(AbortSignal.timeout(5_000), async () => undefined, heartbeat)
  ).resolves.toBe(true);
  expect(heartbeat).toHaveBeenCalledTimes(1);
});

it('stays ready while a fresh live outbox row is within the lag threshold', async () => {
  const subject = await seedUser();
  await db.insert(uts_web_authority_outbox).values([
    ...retireRows(subject),
    {
      operation_id: randomUUID(),
      stream: 'user',
      subject,
      source_version: 7,
      kind: 'revoke',
      body: { actor, reason: 'access_block' },
    },
  ]);
  const heartbeat = jest.fn(async () => 'accepted' as const);

  await expect(
    renewWebAuthorityReadiness(AbortSignal.timeout(5_000), async () => undefined, heartbeat)
  ).resolves.toBe(true);
  expect(heartbeat).toHaveBeenCalledTimes(1);
});

it('stays ready during an active first-attempt delivery lease', async () => {
  const subject = await seedUser();
  await db.insert(uts_web_authority_outbox).values({
    operation_id: randomUUID(),
    stream: 'user',
    subject,
    source_version: 7,
    kind: 'revoke',
    body: { actor, reason: 'access_block' },
    attempts: 1,
    lease_id: randomUUID(),
    due_at: sql`clock_timestamp() + interval '30 seconds'`,
  });
  const heartbeat = jest.fn(async () => 'accepted' as const);

  await expect(
    renewWebAuthorityReadiness(AbortSignal.timeout(5_000), async () => undefined, heartbeat)
  ).resolves.toBe(true);
  expect(heartbeat).toHaveBeenCalledTimes(1);
});

it.each([
  ['overdue unclaimed row', 0, false, `clock_timestamp() - interval '61 seconds'`],
  ['failed first attempt in backoff', 1, false, `clock_timestamp() + interval '300 seconds'`],
  ['retrying second attempt', 2, true, `clock_timestamp() + interval '30 seconds'`],
  ['expired first-attempt lease', 1, true, `clock_timestamp() - interval '1 second'`],
] as const)('blocks readiness on %s', async (_label, attempts, leased, dueAtExpr) => {
  const subject = await seedUser();
  await db.insert(uts_web_authority_outbox).values({
    operation_id: randomUUID(),
    stream: 'user',
    subject,
    source_version: 7,
    kind: 'revoke',
    body: { actor, reason: 'access_block' },
    attempts,
    lease_id: leased ? randomUUID() : null,
    due_at: sql.raw(dueAtExpr),
  });
  const heartbeat = jest.fn(async () => 'accepted' as const);

  await expect(
    renewWebAuthorityReadiness(AbortSignal.timeout(5_000), async () => undefined, heartbeat)
  ).resolves.toBe(false);
  expect(heartbeat).not.toHaveBeenCalled();
});

it('blocks hold readiness on a credential_recovery_required row for the same subject', async () => {
  const subject = await seedUser();
  await db.insert(uts_web_authority_outbox).values({
    operation_id: randomUUID(),
    stream: 'user',
    subject,
    source_version: 7,
    kind: 'credential-removal',
    body: { actor, credential: { kind: 'passkey', credential_id: 'readiness-fixture' } },
    dead_reason: 'credential_recovery_required',
  });
  const heartbeat = jest.fn(async () => 'accepted' as const);

  await expect(
    withWebAuthorityReadiness(
      AbortSignal.timeout(5_000),
      async () => 'prepared' as const,
      { intentId: randomUUID(), subject },
      async () => undefined,
      heartbeat
    )
  ).resolves.toBeUndefined();
  expect(heartbeat).not.toHaveBeenCalled();
});

it('blocks hold readiness on a fresh live outbox row for the same subject while allowing an unrelated subject', async () => {
  const subject = await seedUser();
  const other = await seedUser();
  await db.insert(uts_web_authority_outbox).values({
    operation_id: randomUUID(),
    stream: 'user',
    subject,
    source_version: 7,
    kind: 'revoke',
    body: { actor, reason: 'access_block' },
  });
  const heartbeat = jest.fn(async () => 'accepted' as const);

  await expect(
    withWebAuthorityReadiness(
      AbortSignal.timeout(5_000),
      async () => 'prepared' as const,
      { intentId: randomUUID(), subject },
      async () => undefined,
      heartbeat
    )
  ).resolves.toBeUndefined();
  expect(heartbeat).not.toHaveBeenCalled();

  await expect(
    withWebAuthorityReadiness(
      AbortSignal.timeout(5_000),
      async () => 'prepared' as const,
      { intentId: randomUUID(), subject: other },
      async () => undefined,
      heartbeat
    )
  ).resolves.toBe('prepared');
  expect(heartbeat).toHaveBeenCalledTimes(1);
});

it('treats a committed recovery-required hold intent as settled', async () => {
  const subject = await seedUser();
  await seedIntent(subject, 'committed', true);
  const heartbeat = jest.fn(async () => 'accepted' as const);

  await expect(
    renewWebAuthorityReadiness(AbortSignal.timeout(5_000), async () => undefined, heartbeat)
  ).resolves.toBe(true);
  expect(heartbeat).toHaveBeenCalledTimes(1);
});

it.each([
  ['reserved', false],
  ['prepared', true],
  ['aborted', false],
  ['committed', false],
] as const)(
  'blocks readiness on a %s intent with recovery_required = %s',
  async (phase, recoveryRequired) => {
    const subject = await seedUser();
    await seedIntent(subject, phase, recoveryRequired);
    const heartbeat = jest.fn(async () => 'accepted' as const);

    await expect(
      renewWebAuthorityReadiness(AbortSignal.timeout(5_000), async () => undefined, heartbeat)
    ).resolves.toBe(false);
    expect(heartbeat).not.toHaveBeenCalled();
  }
);

it.each([
  ['credential_recovery_required', true],
  ['invalid_event', false],
] as const)('treats a %s dead row as settled: %s', async (deadReason, ready) => {
  const subject = await seedUser();
  await db.insert(uts_web_authority_outbox).values({
    operation_id: randomUUID(),
    stream: 'user',
    subject,
    source_version: 6,
    kind: 'credential-removal',
    body: { actor, credential: { kind: 'passkey', credential_id: 'readiness-fixture' } },
    dead_reason: deadReason,
  });
  const heartbeat = jest.fn(async () => 'accepted' as const);

  await expect(
    renewWebAuthorityReadiness(AbortSignal.timeout(5_000), async () => undefined, heartbeat)
  ).resolves.toBe(ready);
});
