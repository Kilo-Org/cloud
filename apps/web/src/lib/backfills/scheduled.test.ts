import '@/tests/setup/mock-device-session-realtime';
import { eq } from 'drizzle-orm';
import { app_reported_messages, cliSessions } from '@kilocode/db/schema';
import { blacklisted_domains, kilocode_users } from '@kilocode/db';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { generateVercelDownstreamSafetyIdentifier } from '@kilocode/web-shared/lib/ai-gateway/providerHash';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { backfillAppReportedMessageOwnershipBatch } from '@/lib/backfills/app-reported-message-ownership';
import { backfillBlockedAtBatch } from '@/lib/backfills/blocked-at';
import { backfillBlockedUserPepperBatch } from '@/lib/backfills/blocked-user-pepper';
import { backfillEmailDomainBatch } from '@/lib/backfills/email-domain';
import { backfillNormalizedEmailBatch } from '@/lib/backfills/normalized-email';
import { backfillSafetyIdentifiersBatch } from '@/lib/backfills/safety-identifiers';
import { backfillKiloUserLinkTtls } from '@/lib/bot-identity';
import { runScheduledBackfills } from './scheduled';

jest.mock('@/lib/bot/state', () => ({ getBotState: jest.fn(() => ({})) }));
jest.mock('@/lib/bot-identity', () => ({
  backfillKiloUserLinkTtls: jest.fn(async () => ({ processed: 0, remaining: false })),
}));

const originalOrg = process.env.OPENROUTER_ORG_ID;
const blockedUpdatedAt = '2026-01-15T12:00:00.000Z';

const backfillOrder = [
  'normalized_email',
  'email_domain',
  'block_blacklisted_domains',
  'blocked_at',
  'blocked_user_pepper',
  'safety_identifiers',
  'app_reported_messages_ownership',
  'bot_identity_ttl',
];

async function selectUser(id: string) {
  const [row] = await db.select().from(kilocode_users).where(eq(kilocode_users.id, id));
  return row;
}

async function insertScenario() {
  await db.insert(blacklisted_domains).values({ domain: 'mailinator.com' });
  return {
    regular: await insertTestUser({ google_user_email: 'Some.One+tag@Example.com' }),
    blacklisted: await insertTestUser({ google_user_email: 'spammer@mailinator.com' }),
    blocked: await insertTestUser({
      google_user_email: 'blocked@example.org',
      blocked_reason: 'abuse',
      updated_at: blockedUpdatedAt,
    }),
  };
}

function mockDateSequence(values: number[], fallback: number) {
  let index = 0;
  return jest.spyOn(Date, 'now').mockImplementation(() => values[index++] ?? fallback);
}

beforeEach(async () => {
  await cleanupDbForTest();
  process.env.OPENROUTER_ORG_ID = 'synthetic-org';
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
  if (originalOrg === undefined) delete process.env.OPENROUTER_ORG_ID;
  else process.env.OPENROUTER_ORG_ID = originalOrg;
});

describe('runScheduledBackfills', () => {
  it('runs one batch of every backfill in order and fills the data', async () => {
    const { regular, blacklisted, blocked } = await insertScenario();

    const outcomes = await runScheduledBackfills({ deadlineAt: Number.POSITIVE_INFINITY });

    expect(outcomes).toEqual([
      { name: 'normalized_email', status: 'completed', processed: 3, remaining: false },
      { name: 'email_domain', status: 'completed', processed: 3, remaining: false },
      {
        name: 'block_blacklisted_domains',
        status: 'completed',
        processed: 1,
        remaining: false,
        unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
      },
      { name: 'blocked_at', status: 'completed', processed: 1, remaining: false },
      { name: 'blocked_user_pepper', status: 'completed', processed: 1, remaining: false },
      { name: 'safety_identifiers', status: 'completed', processed: 3, remaining: false },
      {
        name: 'app_reported_messages_ownership',
        status: 'completed',
        processed: 0,
        remaining: false,
      },
      { name: 'bot_identity_ttl', status: 'completed', processed: 0, remaining: false },
    ]);

    expect(await selectUser(regular.id)).toMatchObject({
      normalized_email: 'some.one@example.com',
      email_domain: 'example.com',
      blocked_reason: null,
      vercel_downstream_safety_identifier: generateVercelDownstreamSafetyIdentifier(regular.id),
    });

    const blockedRow = await selectUser(blocked.id);
    expect(new Date(blockedRow.blocked_at ?? '').toISOString()).toBe(blockedUpdatedAt);
    expect(blockedRow.api_token_pepper).toEqual(expect.any(String));

    const blacklistedRow = await selectUser(blacklisted.id);
    expect(blacklistedRow).toMatchObject({
      email_domain: 'mailinator.com',
      blocked_reason: 'domainblocked',
      blocked_by_kilo_user_id: null,
    });
    expect(blacklistedRow.blocked_at).not.toBeNull();
    expect(blacklistedRow.api_token_pepper).toEqual(expect.any(String));
  });

  it('reports a failed backfill without stopping the ones after it', async () => {
    const { regular, blacklisted } = await insertScenario();
    const driverError = Object.assign(new Error('synthetic sensitive driver detail'), {
      code: '40001',
    });
    const queryError = new Error('synthetic sensitive query', { cause: driverError });
    queryError.name = 'DrizzleQueryError';
    // Handler start order is deterministic, so the first select belongs to normalized-email.
    jest.spyOn(db, 'select').mockImplementationOnce(() => {
      throw queryError;
    });

    const outcomes = await runScheduledBackfills({ deadlineAt: Number.POSITIVE_INFINITY });

    expect(outcomes.map(outcome => outcome.name)).toEqual(backfillOrder);
    expect(outcomes[0]).toEqual({ name: 'normalized_email', status: 'failed' });
    expect(outcomes.slice(1).every(outcome => outcome.status === 'completed')).toBe(true);
    expect(console.error).toHaveBeenCalledWith('Scheduled backfill failed', {
      backfill: 'normalized_email',
      exception_name: 'DrizzleQueryError',
      database_error_code: '40001',
    });
    expect(JSON.stringify(jest.mocked(console.error).mock.calls)).not.toContain(
      'synthetic sensitive'
    );

    expect(await selectUser(regular.id)).toMatchObject({
      normalized_email: null,
      email_domain: 'example.com',
      vercel_downstream_safety_identifier: generateVercelDownstreamSafetyIdentifier(regular.id),
    });
    expect(await selectUser(blacklisted.id)).toMatchObject({
      blocked_reason: 'domainblocked',
      blocked_by_kilo_user_id: null,
    });
  });

  it('skips backfills that have not started by the deadline', async () => {
    const { regular } = await insertScenario();

    const outcomes = await runScheduledBackfills({ deadlineAt: Date.now() - 1 });

    expect(outcomes).toEqual(backfillOrder.map(name => ({ name, status: 'skipped' })));
    expect(await selectUser(regular.id)).toMatchObject({
      normalized_email: null,
      email_domain: null,
      vercel_downstream_safety_identifier: null,
    });
  });

  it('reports safety identifiers as failed when OPENROUTER_ORG_ID is unset', async () => {
    const { regular } = await insertScenario();
    delete process.env.OPENROUTER_ORG_ID;

    const outcomes = await runScheduledBackfills({ deadlineAt: Number.POSITIVE_INFINITY });

    expect(outcomes.map(outcome => outcome.name)).toEqual(backfillOrder);
    expect(outcomes.find(outcome => outcome.name === 'safety_identifiers')).toEqual({
      name: 'safety_identifiers',
      status: 'failed',
    });
    expect(
      outcomes
        .filter(outcome => outcome.name !== 'safety_identifiers')
        .every(outcome => outcome.status === 'completed')
    ).toBe(true);
    expect(console.error).toHaveBeenCalledWith('Scheduled backfill failed', {
      backfill: 'safety_identifiers',
      exception_name: 'Error',
      database_error_code: null,
    });
    expect(await selectUser(regular.id)).toMatchObject({
      normalized_email: 'some.one@example.com',
      vercel_downstream_safety_identifier: null,
    });
  });

  it('bounds the bot identity TTL scan budget after safety identifiers', async () => {
    await insertScenario();
    jest.mocked(backfillKiloUserLinkTtls).mockClear();
    const before = Date.now();

    const outcomes = await runScheduledBackfills({ deadlineAt: Number.POSITIVE_INFINITY });
    const after = Date.now();

    const names = outcomes.map(outcome => outcome.name);
    expect(names.indexOf('bot_identity_ttl')).toBeGreaterThan(names.indexOf('safety_identifiers'));
    const options = jest.mocked(backfillKiloUserLinkTtls).mock.calls.at(-1)?.[1];
    expect(options?.deadlineMs).toEqual(expect.any(Number));
    expect(options?.deadlineMs).toBeGreaterThanOrEqual(before);
    expect(options?.deadlineMs).toBeLessThanOrEqual(after + 20_000);
    expect(outcomes.find(outcome => outcome.name === 'bot_identity_ttl')).toEqual({
      name: 'bot_identity_ttl',
      status: 'completed',
      processed: 0,
      remaining: false,
    });
  });

  it('propagates the shared deadline into every batch loop and stops before the first write', async () => {
    const regular = await insertTestUser({ google_user_email: 'Some.One+tag@Example.com' });
    const blocked = await insertTestUser({
      google_user_email: 'blocked@example.org',
      blocked_reason: 'abuse',
      updated_at: blockedUpdatedAt,
    });
    const deadlineAt = 1_000_000;
    let expired = false;
    jest.spyOn(Date, 'now').mockImplementation(() => (expired ? deadlineAt : deadlineAt - 1));
    const selectSpy = jest.spyOn(db, 'select');
    const updateSpy = jest.spyOn(db, 'update');
    const executeSpy = jest.spyOn(db, 'execute');

    const pending = runScheduledBackfills({ deadlineAt });
    // All independent handlers have started and passed their first deadline check.
    expired = true;
    const outcomes = await pending;

    expect(outcomes).toEqual([
      { name: 'normalized_email', status: 'completed', processed: 0, remaining: true },
      { name: 'email_domain', status: 'completed', processed: 0, remaining: true },
      { name: 'block_blacklisted_domains', status: 'skipped' },
      { name: 'blocked_at', status: 'completed', processed: 0, remaining: true },
      { name: 'blocked_user_pepper', status: 'completed', processed: 0, remaining: true },
      { name: 'safety_identifiers', status: 'completed', processed: 0, remaining: true },
      {
        name: 'app_reported_messages_ownership',
        status: 'completed',
        processed: 0,
        remaining: false,
      },
      { name: 'bot_identity_ttl', status: 'completed', processed: 0, remaining: false },
    ]);
    // Each deadline-aware handler stops after its initial select and before writing.
    expect(selectSpy).toHaveBeenCalledTimes(6);
    expect(updateSpy).not.toHaveBeenCalled();
    expect(executeSpy).not.toHaveBeenCalled();

    expect(await selectUser(regular.id)).toMatchObject({
      normalized_email: null,
      email_domain: null,
      blocked_reason: null,
      openrouter_upstream_safety_identifier: null,
      openrouter_downstream_safety_identifier: null,
      vercel_downstream_safety_identifier: null,
    });
    expect(await selectUser(blocked.id)).toMatchObject({
      normalized_email: null,
      email_domain: null,
      blocked_reason: 'abuse',
      blocked_at: null,
      api_token_pepper: null,
      openrouter_upstream_safety_identifier: null,
      openrouter_downstream_safety_identifier: null,
      vercel_downstream_safety_identifier: null,
    });
  });

  it('stops user backfills before updating rows when the deadline expires after selecting', async () => {
    const blockedAtUser = await insertTestUser({ blocked_reason: 'abuse', blocked_at: null });
    const pepperUser = await insertTestUser({ blocked_reason: 'abuse', api_token_pepper: null });
    const deadlineAt = 1_000_000;
    mockDateSequence([deadlineAt - 1, deadlineAt, deadlineAt - 1, deadlineAt], deadlineAt);
    const updateSpy = jest.spyOn(db, 'update');

    await expect(backfillBlockedAtBatch(undefined, deadlineAt)).resolves.toEqual({
      processed: 0,
      remaining: true,
    });
    await expect(backfillBlockedUserPepperBatch(undefined, deadlineAt)).resolves.toEqual({
      processed: 0,
      remaining: true,
    });

    expect(updateSpy).not.toHaveBeenCalled();
    expect((await selectUser(blockedAtUser.id)).blocked_at).toBeNull();
    expect((await selectUser(pepperUser.id)).api_token_pepper).toBeNull();
  });

  it('stops email backfills before selecting or updating once the deadline is reached', async () => {
    const user = await insertTestUser({
      google_user_email: 'Some.One+tag@Example.com',
      normalized_email: null,
      email_domain: null,
    });
    const deadlineAt = 1_000_000;
    const executeSpy = jest.spyOn(db, 'execute');
    mockDateSequence([deadlineAt - 1, deadlineAt, deadlineAt - 1, deadlineAt], deadlineAt);

    await expect(backfillNormalizedEmailBatch(deadlineAt)).resolves.toEqual({
      processed: 0,
      remaining: true,
    });
    await expect(backfillEmailDomainBatch(deadlineAt)).resolves.toEqual({
      processed: 0,
      remaining: true,
    });

    expect(executeSpy).not.toHaveBeenCalled();
    expect(await selectUser(user.id)).toMatchObject({
      normalized_email: null,
      email_domain: null,
    });

    jest.restoreAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(Date, 'now').mockReturnValue(deadlineAt);
    const selectSpy = jest.spyOn(db, 'select');

    await expect(backfillNormalizedEmailBatch(deadlineAt)).resolves.toEqual({
      processed: 0,
      remaining: true,
    });
    expect(selectSpy).not.toHaveBeenCalled();
  });

  it('stops safety identifiers before hashing or writing once the deadline is reached', async () => {
    const user = await insertTestUser();
    delete process.env.OPENROUTER_ORG_ID;
    const deadlineAt = 1_000_000;
    mockDateSequence([deadlineAt - 1, deadlineAt], deadlineAt);
    const executeSpy = jest.spyOn(db, 'execute');

    await expect(backfillSafetyIdentifiersBatch(deadlineAt)).resolves.toEqual({
      processed: 0,
      remaining: true,
    });

    expect(executeSpy).not.toHaveBeenCalled();
    expect(await selectUser(user.id)).toMatchObject({
      openrouter_upstream_safety_identifier: null,
      openrouter_downstream_safety_identifier: null,
      vercel_downstream_safety_identifier: null,
    });
  });

  it('stops app reported message ownership before writing once the deadline is reached', async () => {
    const user = await insertTestUser();
    const [session] = await db
      .insert(cliSessions)
      .values({ kilo_user_id: user.id, title: 'Deadline session' })
      .returning({ id: cliSessions.session_id });
    await db.insert(app_reported_messages).values({
      kilo_user_id: null,
      cli_session_id: session!.id,
      report_type: 'unparsed',
      message: { text: 'Deadline report' },
      signature: { detail: 'string' },
    });
    const deadlineAt = 1_000_000;
    mockDateSequence([deadlineAt - 1, deadlineAt], deadlineAt);
    const executeSpy = jest.spyOn(db, 'execute');

    await expect(backfillAppReportedMessageOwnershipBatch(deadlineAt)).resolves.toEqual({
      processed: 0,
      remaining: true,
    });

    expect(executeSpy).not.toHaveBeenCalled();
    const rows = await db.select().from(app_reported_messages);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kilo_user_id).toBeNull();
  });
});
