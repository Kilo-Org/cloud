import { beforeAll, describe, expect, jest, test } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { microdollar_usage } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { saveUsageRelatedDataLocally as saveUsageRelatedDataLocallyType } from './processUsage';
import type {
  defineMicrodollarUsage as defineMicrodollarUsageType,
  insertUsageWithOverrides as insertUsageWithOverridesType,
} from '@kilocode/web-shared/tests/helpers/microdollar-usage.helper';
import type { insertTestUser as insertTestUserType } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { findUserById as findUserByIdType } from '@kilocode/web-shared/lib/user/find-user-by-id';

/**
 * `processUsage` resolves its PostHog client once at module scope, so the client
 * has to be replaced before that module is loaded — hence the dynamic imports
 * below, and hence this living in its own file rather than in
 * `processUsage.test.ts`. The capture spy is created inside the factory because
 * the factory runs before this module's own top-level bindings exist.
 */
jest.mock('@kilocode/web-shared/lib/admin-utils-serverside', () => ({
  hasPaymentMethod: jest.fn(async () => true),
}));
jest.mock('next/server', () => ({
  after: jest.fn(() => {
    throw new Error('after() unavailable outside a request scope');
  }),
}));
const afterMock = jest.requireMock<{ after: jest.Mock }>('next/server').after;
jest.mock('@kilocode/web-shared/lib/posthog', () => {
  const capture = jest.fn();
  return {
    __esModule: true,
    default: () => ({
      capture,
      isFeatureEnabled: jest.fn(),
      getFeatureFlag: jest.fn(),
      debug: jest.fn(),
      alias: jest.fn(),
    }),
    shutdownPosthog: async () => {},
    __capture: capture,
  };
});

const { __capture: posthogCapture } = jest.requireMock<{
  __capture: jest.Mock<(payload: { event: string }) => void>;
}>('@kilocode/web-shared/lib/posthog');
const hasPaymentMethod = jest.requireMock<{ hasPaymentMethod: jest.Mock }>(
  '@kilocode/web-shared/lib/admin-utils-serverside'
).hasPaymentMethod;

function capturedEventCount(event: string): number {
  return posthogCapture.mock.calls.filter(([payload]) => payload?.event === event).length;
}

let saveUsageRelatedDataLocally: typeof saveUsageRelatedDataLocallyType;
let defineMicrodollarUsage: typeof defineMicrodollarUsageType;
let insertUsageWithOverrides: typeof insertUsageWithOverridesType;
let insertTestUser: typeof insertTestUserType;
let findUserById: typeof findUserByIdType;

beforeAll(async () => {
  ({ saveUsageRelatedDataLocally } = await import('./processUsage'));
  ({ defineMicrodollarUsage, insertUsageWithOverrides } =
    await import('@kilocode/web-shared/tests/helpers/microdollar-usage.helper'));
  ({ insertTestUser } = await import('@kilocode/web-shared/tests/helpers/user.helper'));
  ({ findUserById } = await import('@kilocode/web-shared/lib/user/find-user-by-id'));
});

describe('first-usage analytics for a redelivered usage write', () => {
  // `isFirstUsage` can only be answered from committed rows, so a redelivery
  // that arrives while the first delivery's transaction is still open also
  // classifies the record as the user's first usage. `recordUsageInPrimaryRegion`
  // produces exactly that: it retries after a 10s attempt timeout while the
  // write it started may still be committing. Only the delivery that inserts the
  // row may emit the events, or one user's first usage is counted twice.
  test('emits the first-usage events once for a concurrent redelivery', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    posthogCapture.mockClear();
    try {
      const user = await insertTestUser({
        id: 'test-first-usage-redelivery-user',
        microdollars_used: 0,
        google_user_email: 'first-usage-redelivery@example.com',
      });
      const { core, metadata } = await defineMicrodollarUsage();
      const usage = { ...core, kilo_user_id: user.id, cost: 800 };
      const distinctId = user.google_user_email!;

      const outcomes = await Promise.all([
        saveUsageRelatedDataLocally(usage, metadata, 0, distinctId),
        saveUsageRelatedDataLocally(usage, metadata, 0, distinctId),
      ]);

      // Both deliveries must still learn the identity of the single billed row.
      for (const outcome of outcomes) {
        expect(outcome?.usageId).toBe(usage.id);
      }
      expect(outcomes.filter(outcome => outcome?.wasRedelivery)).toHaveLength(1);
      expect(capturedEventCount('first_usage')).toBe(1);
      expect(capturedEventCount('first_microdollar_usage')).toBe(1);
      expect((await findUserById(user.id))?.microdollars_used).toBe(800);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  test('emits the first-usage events on a plain first write', async () => {
    posthogCapture.mockClear();
    const user = await insertTestUser({
      id: 'test-first-usage-single-user',
      microdollars_used: 0,
      google_user_email: 'first-usage-single@example.com',
    });
    const { core, metadata } = await defineMicrodollarUsage();
    const usage = { ...core, kilo_user_id: user.id, cost: 600 };

    const outcome = await saveUsageRelatedDataLocally(usage, metadata, 0, user.google_user_email!);

    expect(outcome).toMatchObject({ usageId: usage.id, wasRedelivery: false, isFirstUsage: true });
    expect(capturedEventCount('first_usage')).toBe(1);
    expect(capturedEventCount('first_microdollar_usage')).toBe(1);
  });

  test('queries hasPaymentMethod once when both first-usage events fire', async () => {
    posthogCapture.mockClear();
    hasPaymentMethod.mockClear();
    const user = await insertTestUser({
      id: 'test-first-usage-payment-method-user',
      microdollars_used: 0,
      google_user_email: 'first-usage-payment-method@example.com',
    });
    const { core, metadata } = await defineMicrodollarUsage();
    const usage = { ...core, kilo_user_id: user.id, cost: 600 };

    await saveUsageRelatedDataLocally(usage, metadata, 0, user.google_user_email!);

    expect(capturedEventCount('first_usage')).toBe(1);
    expect(capturedEventCount('first_microdollar_usage')).toBe(1);
    expect(hasPaymentMethod).toHaveBeenCalledTimes(1);
  });

  test('defers first-usage PostHog lookups and captures to after()', async () => {
    posthogCapture.mockClear();
    hasPaymentMethod.mockClear();
    const user = await insertTestUser({
      id: 'test-first-usage-deferred-user',
      microdollars_used: 0,
      google_user_email: 'first-usage-deferred@example.com',
    });
    const { core, metadata } = await defineMicrodollarUsage();
    const usage = { ...core, kilo_user_id: user.id, cost: 600 };
    const deferred: Array<() => unknown> = [];
    afterMock.mockImplementationOnce(task => {
      deferred.push(task as () => unknown);
    });

    const outcome = await saveUsageRelatedDataLocally(usage, metadata, 0, user.google_user_email!);

    expect(outcome).toMatchObject({ usageId: usage.id, wasRedelivery: false });
    expect(deferred).toHaveLength(1);
    expect(hasPaymentMethod).not.toHaveBeenCalled();
    expect(capturedEventCount('first_usage')).toBe(0);
    expect(capturedEventCount('first_microdollar_usage')).toBe(0);

    await deferred[0]();

    expect(hasPaymentMethod).toHaveBeenCalledTimes(1);
    expect(capturedEventCount('first_usage')).toBe(1);
    expect(capturedEventCount('first_microdollar_usage')).toBe(1);
  });

  test('invokes onCommit after the transaction commits and isolates hook failures', async () => {
    const user = await insertTestUser({
      id: 'test-first-usage-on-commit-user',
      microdollars_used: 0,
      google_user_email: 'first-usage-on-commit@example.com',
    });
    const { core, metadata } = await defineMicrodollarUsage();
    const usage = { ...core, kilo_user_id: user.id, cost: 600 };
    let calls = 0;

    const outcome = await saveUsageRelatedDataLocally(
      usage,
      metadata,
      0,
      null,
      null,
      { entrypoint: 'writer_endpoint', writer_caller: 'queue' },
      () => {
        calls++;
        throw new Error('synthetic commit hook failure');
      }
    );

    expect(calls).toBe(1);
    expect(outcome).toMatchObject({ usageId: usage.id, wasRedelivery: false });
  });
});

describe('first-usage flag', () => {
  test('marks a free user on the first write and trusts the flag afterwards', async () => {
    posthogCapture.mockClear();
    const user = await insertTestUser({
      id: 'test-first-usage-flag-free-user',
      microdollars_used: 0,
      google_user_email: 'first-usage-flag-free@example.com',
    });
    const distinctId = user.google_user_email!;

    const first = await defineMicrodollarUsage();
    const firstOutcome = await saveUsageRelatedDataLocally(
      { ...first.core, kilo_user_id: user.id, cost: 0 },
      first.metadata,
      0,
      distinctId
    );
    // With no rows left, only the flag can keep the next write from reporting a first usage.
    await db.delete(microdollar_usage).where(eq(microdollar_usage.kilo_user_id, user.id));
    const second = await defineMicrodollarUsage();
    const secondOutcome = await saveUsageRelatedDataLocally(
      { ...second.core, kilo_user_id: user.id, cost: 0 },
      second.metadata,
      0,
      distinctId
    );

    expect(firstOutcome).toMatchObject({ isFirstUsage: true, newMicrodollarsUsed: null });
    expect(secondOutcome).toMatchObject({ isFirstUsage: false, newMicrodollarsUsed: null });
    expect(capturedEventCount('first_usage')).toBe(1);
    expect(capturedEventCount('first_microdollar_usage')).toBe(0);
    const stored = await findUserById(user.id);
    expect(stored?.has_usage).toBe(true);
    expect(stored?.microdollars_used).toBe(0);
  });

  test('marks an unflagged user who already has usage without reporting a first usage', async () => {
    posthogCapture.mockClear();
    const user = await insertTestUser({
      id: 'test-first-usage-flag-existing-user',
      microdollars_used: 0,
      google_user_email: 'first-usage-flag-existing@example.com',
    });
    // Without a prior usage amount the write skips the check, like rows written before the flag.
    await insertUsageWithOverrides({ kilo_user_id: user.id, cost: 0 });
    expect((await findUserById(user.id))?.has_usage).toBe(false);

    const next = await defineMicrodollarUsage();
    const outcome = await saveUsageRelatedDataLocally(
      { ...next.core, kilo_user_id: user.id, cost: 0 },
      next.metadata,
      0,
      user.google_user_email!
    );

    expect(outcome).toMatchObject({ isFirstUsage: false });
    expect(capturedEventCount('first_usage')).toBe(0);
    expect((await findUserById(user.id))?.has_usage).toBe(true);
  });

  test('does not check a user whose request started with prior usage', async () => {
    const user = await insertTestUser({
      id: 'test-first-usage-flag-paid-user',
      microdollars_used: 5000,
      google_user_email: 'first-usage-flag-paid@example.com',
    });
    const { core, metadata } = await defineMicrodollarUsage();

    const outcome = await saveUsageRelatedDataLocally(
      { ...core, kilo_user_id: user.id, cost: 0 },
      metadata,
      5000,
      null
    );

    expect(outcome).toMatchObject({ isFirstUsage: false });
    expect((await findUserById(user.id))?.has_usage).toBe(false);
  });
});
