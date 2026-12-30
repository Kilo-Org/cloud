import { backfillBlockBlacklistedDomainsBatch } from '@/lib/abuse/block-blacklisted-domains';
import { listBlacklistedDomains } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { backfillAppReportedMessageOwnershipBatch } from '@/lib/backfills/app-reported-message-ownership';
import { backfillBlockedAtBatch } from '@/lib/backfills/blocked-at';
import { backfillBlockedUserPepperBatch } from '@/lib/backfills/blocked-user-pepper';
import { backfillEmailDomainBatch } from '@/lib/backfills/email-domain';
import { backfillNormalizedEmailBatch } from '@/lib/backfills/normalized-email';
import { backfillSafetyIdentifiersBatch } from '@/lib/backfills/safety-identifiers';
import { backfillKiloUserLinkTtls } from '@/lib/bot-identity';
import { runScheduledBackfills } from './scheduled';

jest.mock('@/lib/abuse/block-blacklisted-domains', () => ({
  backfillBlockBlacklistedDomainsBatch: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/blacklist-domains-config', () => ({
  listBlacklistedDomains: jest.fn(),
}));
jest.mock('@/lib/backfills/app-reported-message-ownership', () => ({
  backfillAppReportedMessageOwnershipBatch: jest.fn(),
}));
jest.mock('@/lib/backfills/blocked-at', () => ({ backfillBlockedAtBatch: jest.fn() }));
jest.mock('@/lib/backfills/blocked-user-pepper', () => ({
  backfillBlockedUserPepperBatch: jest.fn(),
}));
jest.mock('@/lib/backfills/email-domain', () => ({ backfillEmailDomainBatch: jest.fn() }));
jest.mock('@/lib/backfills/normalized-email', () => ({
  backfillNormalizedEmailBatch: jest.fn(),
}));
jest.mock('@/lib/backfills/safety-identifiers', () => ({
  backfillSafetyIdentifiersBatch: jest.fn(),
}));
jest.mock('@/lib/bot/state', () => ({ getBotState: jest.fn(() => ({})) }));
jest.mock('@/lib/bot-identity', () => ({
  backfillKiloUserLinkTtls: jest.fn(async () => ({ processed: 0, remaining: false })),
}));

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

const emptyBatchResult = { processed: 0, remaining: false };

const mocked = {
  normalizedEmail: jest.mocked(backfillNormalizedEmailBatch),
  emailDomain: jest.mocked(backfillEmailDomainBatch),
  blockedAt: jest.mocked(backfillBlockedAtBatch),
  blockedUserPepper: jest.mocked(backfillBlockedUserPepperBatch),
  safetyIdentifiers: jest.mocked(backfillSafetyIdentifiersBatch),
  appReportedOwnership: jest.mocked(backfillAppReportedMessageOwnershipBatch),
  listBlacklistedDomains: jest.mocked(listBlacklistedDomains),
  blockBlacklistedDomains: jest.mocked(backfillBlockBlacklistedDomainsBatch),
  botIdentity: jest.mocked(backfillKiloUserLinkTtls),
};

beforeEach(() => {
  jest.clearAllMocks();
  mocked.normalizedEmail.mockResolvedValue(emptyBatchResult);
  mocked.emailDomain.mockResolvedValue(emptyBatchResult);
  mocked.blockedAt.mockResolvedValue(emptyBatchResult);
  mocked.blockedUserPepper.mockResolvedValue(emptyBatchResult);
  mocked.safetyIdentifiers.mockResolvedValue(emptyBatchResult);
  mocked.appReportedOwnership.mockResolvedValue(emptyBatchResult);
  mocked.listBlacklistedDomains.mockResolvedValue([]);
  mocked.blockBlacklistedDomains.mockResolvedValue({
    processed: 0,
    remaining: false,
    unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
  });
  mocked.botIdentity.mockResolvedValue({ processed: 0, remaining: false });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('runScheduledBackfills concurrency', () => {
  it('starts independent handlers while an early handler is still pending', async () => {
    const normalizedEmail = deferred<typeof emptyBatchResult>();
    const emailDomain = deferred<typeof emptyBatchResult>();
    mocked.normalizedEmail.mockReturnValue(normalizedEmail.promise);
    mocked.emailDomain.mockReturnValue(emailDomain.promise);

    const pending = runScheduledBackfills({ deadlineAt: Number.POSITIVE_INFINITY });
    await flushMicrotasks();

    expect(mocked.normalizedEmail).toHaveBeenCalledTimes(1);
    expect(mocked.emailDomain).toHaveBeenCalledTimes(1);
    expect(mocked.blockedAt).toHaveBeenCalledTimes(1);
    expect(mocked.blockedUserPepper).toHaveBeenCalledTimes(1);
    expect(mocked.safetyIdentifiers).toHaveBeenCalledTimes(1);
    expect(mocked.appReportedOwnership).toHaveBeenCalledTimes(1);
    expect(mocked.botIdentity).toHaveBeenCalledTimes(1);
    expect(mocked.listBlacklistedDomains).not.toHaveBeenCalled();
    expect(mocked.blockBlacklistedDomains).not.toHaveBeenCalled();

    emailDomain.resolve(emptyBatchResult);
    await flushMicrotasks();

    expect(mocked.listBlacklistedDomains).toHaveBeenCalledTimes(1);
    expect(mocked.blockBlacklistedDomains).toHaveBeenCalledTimes(1);

    normalizedEmail.resolve({ processed: 2, remaining: true });
    const outcomes = await pending;

    expect(outcomes).toEqual([
      { name: 'normalized_email', status: 'completed', processed: 2, remaining: true },
      { name: 'email_domain', status: 'completed', processed: 0, remaining: false },
      {
        name: 'block_blacklisted_domains',
        status: 'completed',
        processed: 0,
        remaining: false,
        unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
      },
      { name: 'blocked_at', status: 'completed', processed: 0, remaining: false },
      { name: 'blocked_user_pepper', status: 'completed', processed: 0, remaining: false },
      { name: 'safety_identifiers', status: 'completed', processed: 0, remaining: false },
      {
        name: 'app_reported_messages_ownership',
        status: 'completed',
        processed: 0,
        remaining: false,
      },
      { name: 'bot_identity_ttl', status: 'completed', processed: 0, remaining: false },
    ]);
    expect(mocked.normalizedEmail).toHaveBeenCalledTimes(1);
    expect(mocked.emailDomain).toHaveBeenCalledTimes(1);
    expect(mocked.listBlacklistedDomains).toHaveBeenCalledTimes(1);
    expect(mocked.blockBlacklistedDomains).toHaveBeenCalledTimes(1);
  });

  it('still blocks blacklisted domains when the email-domain predecessor fails', async () => {
    const error = new Error('synthetic failure');
    mocked.emailDomain.mockRejectedValue(error);
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    const outcomes = await runScheduledBackfills({ deadlineAt: Number.POSITIVE_INFINITY });

    expect(outcomes.find(outcome => outcome.name === 'email_domain')).toEqual({
      name: 'email_domain',
      status: 'failed',
    });
    expect(outcomes.find(outcome => outcome.name === 'block_blacklisted_domains')).toEqual({
      name: 'block_blacklisted_domains',
      status: 'completed',
      processed: 0,
      remaining: false,
      unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
    });
    expect(mocked.listBlacklistedDomains).toHaveBeenCalledTimes(1);
    expect(mocked.blockBlacklistedDomains).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith('Scheduled backfill failed', {
      backfill: 'email_domain',
      exception_name: 'Error',
      database_error_code: null,
    });
  });

  it('checks the shared deadline when the dependent handler actually starts', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(999);
    const emailDomain = deferred<typeof emptyBatchResult>();
    mocked.emailDomain.mockReturnValue(emailDomain.promise);
    const deadlineAt = 1_000;

    const pending = runScheduledBackfills({ deadlineAt });
    await flushMicrotasks();

    expect(mocked.blockedAt).toHaveBeenCalledTimes(1);
    expect(mocked.listBlacklistedDomains).not.toHaveBeenCalled();

    now.mockReturnValue(deadlineAt);
    emailDomain.resolve(emptyBatchResult);
    const outcomes = await pending;

    expect(outcomes.find(outcome => outcome.name === 'email_domain')).toEqual({
      name: 'email_domain',
      status: 'completed',
      processed: 0,
      remaining: false,
    });
    expect(outcomes.find(outcome => outcome.name === 'block_blacklisted_domains')).toEqual({
      name: 'block_blacklisted_domains',
      status: 'skipped',
    });
    expect(mocked.listBlacklistedDomains).not.toHaveBeenCalled();
    expect(mocked.blockBlacklistedDomains).not.toHaveBeenCalled();
  });
});
