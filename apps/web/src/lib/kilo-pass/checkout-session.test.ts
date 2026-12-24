/**
 * Regression tests for `createOrReuseKiloPassCheckoutSession` durable reporting coupling: the
 * caller's `onSession` hook enqueues inside the checkout transaction for the charged session,
 * whether it was created or reused, with a stable session-derived id. Uses the real test database;
 * the Stripe client is stubbed.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { eq, inArray } from 'drizzle-orm';
import type Stripe from 'stripe';

import { enqueueChargeAttempted } from '@kilocode/web-shared/lib/bouncer/credit-events';
import { checkoutLockPool, db, pool } from '@kilocode/web-shared/lib/drizzle';
import type * as CheckoutSession from '@/lib/kilo-pass/checkout-session';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  bouncer_credit_event_outbox,
  kilo_pass_pause_events,
  kilo_pass_subscriptions,
} from '@kilocode/db/schema';
import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { getStripePriceIdForKiloPass } from '@kilocode/web-shared/lib/kilo-pass/stripe-price-ids.server';
import { buildKiloPassCheckoutMetadata } from '@/lib/kilo-pass/checkout-metadata';

jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  const client = {
    checkout: {
      sessions: { list: jest.fn(), listLineItems: jest.fn(), expire: jest.fn() },
    },
    subscriptions: { list: jest.fn() },
  };
  return { client, getStripeClient: async () => client };
});

jest.mock('@kilocode/web-shared/lib/redis', () => {
  const store = new Map<string, string>();
  const redisClient = {
    eval: jest.fn(async (script: string, keys: string[], args: unknown[]) => {
      const [key] = keys;
      const [token] = args;
      if (script.includes("redis.call('DEL'")) {
        if (store.get(key) !== token) return 0;
        store.delete(key);
        return 1;
      }
      const holder = store.get(key);
      if (holder === undefined) {
        store.set(key, String(token));
        return 1;
      }
      return holder === token ? 1 : 0;
    }),
  };
  const getRedisClient = jest.fn(async () => redisClient);
  return { redisClient, getRedisClient };
});

type StripeClientMock = {
  client: {
    checkout: {
      sessions: {
        list: jest.Mock<() => Promise<{ data: Stripe.Checkout.Session[]; has_more: boolean }>>;
        listLineItems: jest.Mock<() => Promise<{ data: { price: { id: string } }[] }>>;
        expire: jest.Mock<(sessionId: string, options?: unknown) => Promise<unknown>>;
      };
    };
    subscriptions: {
      list: jest.Mock<() => Promise<{ data: Stripe.Subscription[]; has_more: boolean }>>;
    };
  };
};
const stripeClient = jest.requireMock<StripeClientMock>('@kilocode/web-shared/lib/stripe-client');
const mockListSessions = stripeClient.client.checkout.sessions.list;
const mockListLineItems = stripeClient.client.checkout.sessions.listLineItems;
const mockExpireSession = stripeClient.client.checkout.sessions.expire;
const mockListSubscriptions = stripeClient.client.subscriptions.list;

type RedisModuleMock = {
  redisClient: {
    eval: jest.Mock<(script: string, keys: string[], args: unknown[]) => Promise<unknown>>;
  };
  getRedisClient: jest.Mock<() => Promise<unknown>>;
};
const redisMock = jest.requireMock<RedisModuleMock>('@kilocode/web-shared/lib/redis');

beforeEach(() => {
  redisMock.getRedisClient.mockImplementation(async () => redisMock.redisClient);
});

// SWC static imports do not see jest.mock replacements on the same module id, so the SUT is loaded
// after the Stripe client mock is registered; otherwise the real client runs with a test key.
let createOrReuseKiloPassCheckoutSession: typeof CheckoutSession.createOrReuseKiloPassCheckoutSession;

beforeAll(() => {
  ({ createOrReuseKiloPassCheckoutSession } = jest.requireActual<typeof CheckoutSession>(
    '@/lib/kilo-pass/checkout-session'
  ));
});

type CreateSessionMock = () => Promise<CheckoutSession.KiloPassCheckoutSessionForReport>;
type OnSessionMock = Parameters<typeof createOrReuseKiloPassCheckoutSession>[0]['onSession'];

const METADATA = {
  type: 'kilo-pass',
  kiloUserId: 'placeholder',
  tier: KiloPassTier.Tier19,
  cadence: KiloPassCadence.Monthly,
};

function stripeSession(id: string, overrides: Partial<Stripe.Checkout.Session> = {}) {
  return {
    id,
    created: 1_700_000_000,
    url: `https://checkout.stripe.test/${id}`,
    amount_total: 1900,
    metadata: { ...METADATA },
    ...overrides,
  } as unknown as Stripe.Checkout.Session;
}

/** Fixture owners created by this suite, so cleanup is scoped to this suite's rows only. */
const createdUserIds: string[] = [];

function outboxRowsFor(userId: string) {
  return db
    .select()
    .from(bouncer_credit_event_outbox)
    .where(eq(bouncer_credit_event_outbox.user_id, userId));
}

const checkoutLockKey = (userId: string) => `kilo-pass:checkout:${userId}`;

async function tryAcquireAdvisoryLock(userId: string): Promise<{
  acquired: boolean;
  release: () => Promise<void>;
}> {
  const client = await pool.connect();
  const key = checkoutLockKey(userId);
  const result = await client.query<{ locked: boolean }>(
    'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
    [key]
  );
  const acquired = result.rows[0]?.locked === true;
  let released = false;
  return {
    acquired,
    release: async () => {
      if (released) return;
      released = true;
      try {
        if (acquired) {
          await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]);
        }
      } finally {
        client.release();
      }
    },
  };
}

describe('createOrReuseKiloPassCheckoutSession durable reporting', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockListSessions.mockResolvedValue({ data: [], has_more: false });
    mockListLineItems.mockResolvedValue({
      data: [
        {
          price: {
            id: getStripePriceIdForKiloPass({
              tier: KiloPassTier.Tier19,
              cadence: KiloPassCadence.Monthly,
            }),
          },
        },
      ],
    });
    mockListSubscriptions.mockResolvedValue({ data: [], has_more: false });
    mockExpireSession.mockResolvedValue({});
  });

  async function cleanupCreatedUserRows() {
    if (createdUserIds.length === 0) return;
    const subscriptionIds = db
      .select({ id: kilo_pass_subscriptions.id })
      .from(kilo_pass_subscriptions)
      .where(inArray(kilo_pass_subscriptions.kilo_user_id, createdUserIds));
    await db
      .delete(kilo_pass_pause_events)
      .where(inArray(kilo_pass_pause_events.kilo_pass_subscription_id, subscriptionIds));
    await db
      .delete(kilo_pass_subscriptions)
      .where(inArray(kilo_pass_subscriptions.kilo_user_id, createdUserIds));
    await db
      .delete(bouncer_credit_event_outbox)
      .where(inArray(bouncer_credit_event_outbox.user_id, createdUserIds));
    createdUserIds.length = 0;
  }

  afterEach(async () => {
    await cleanupCreatedUserRows();
  });

  afterAll(async () => {
    await cleanupCreatedUserRows();
  });

  async function insertOwner() {
    const user = await insertTestUser();
    createdUserIds.push(user.id);
    return user;
  }

  it('enqueues for a reused session with a stable session-derived id', async () => {
    const user = await insertOwner();
    const session = stripeSession('cs_reused', {
      metadata: { ...METADATA, kiloUserId: user.id },
    });
    mockListSessions.mockResolvedValue({ data: [session], has_more: false });
    const createSession = jest.fn<CreateSessionMock>();

    const result = await createOrReuseKiloPassCheckoutSession({
      userId: user.id,
      stripeCustomerId: 'cus_test',
      metadata: METADATA,
      createSession,
      onSession: (tx, chargeSession) =>
        enqueueChargeAttempted(tx, {
          eventId: `kilo-pass-checkout:${chargeSession.id}`,
          flow: 'kilo_pass',
          userId: user.id,
          amountCents: chargeSession.amountCents ?? chargeSession.amount_total ?? 0,
          accountCreatedAt: '2026-01-01T00:00:00.000Z',
          accountUsedMicrodollars: user.microdollars_used,
        }),
    });

    expect(result.url).toBe('https://checkout.stripe.test/cs_reused');
    expect(createSession).not.toHaveBeenCalled();
    const rows = await outboxRowsFor(user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].event_id).toBe('kilo-pass-checkout:cs_reused');
    expect(rows[0].event_type).toBe('charge.attempted');
  });

  it('enqueues for a created session inside the checkout transaction', async () => {
    const user = await insertOwner();
    mockListSessions.mockResolvedValue({ data: [], has_more: false });
    const createSession = jest.fn<CreateSessionMock>(async () =>
      stripeSession('cs_created', { metadata: { ...METADATA, kiloUserId: user.id } })
    );

    const result = await createOrReuseKiloPassCheckoutSession({
      userId: user.id,
      stripeCustomerId: 'cus_test',
      metadata: METADATA,
      createSession,
      onSession: (tx, chargeSession) =>
        enqueueChargeAttempted(tx, {
          eventId: `kilo-pass-checkout:${chargeSession.id}`,
          flow: 'kilo_pass',
          userId: user.id,
          amountCents: 1900,
          accountCreatedAt: '2026-01-01T00:00:00.000Z',
          accountUsedMicrodollars: user.microdollars_used,
        }),
    });

    expect(result.url).toBe('https://checkout.stripe.test/cs_created');
    expect(createSession).toHaveBeenCalledTimes(1);
    const rows = await outboxRowsFor(user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].event_id).toBe('kilo-pass-checkout:cs_created');
  });

  it('expires an open session that captured different paid credit terms', async () => {
    const user = await insertOwner();
    mockListSessions.mockResolvedValue({
      data: [
        stripeSession('cs_legacy_terms', {
          metadata: { ...METADATA, kiloUserId: user.id, paid_credit_policy: 'legacy' },
        }),
      ],
      has_more: false,
    });
    const createSession = jest.fn<CreateSessionMock>(async () =>
      stripeSession('cs_one_year_terms', {
        metadata: { ...METADATA, kiloUserId: user.id, paid_credit_policy: 'one_year' },
      })
    );

    const result = await createOrReuseKiloPassCheckoutSession({
      userId: user.id,
      stripeCustomerId: 'cus_test',
      metadata: { ...METADATA, kiloUserId: user.id, paid_credit_policy: 'one_year' },
      createSession,
    });

    expect(mockExpireSession).toHaveBeenCalledWith('cs_legacy_terms', expect.anything());
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(result.url).toBe('https://checkout.stripe.test/cs_one_year_terms');
  });

  it.each([
    { label: 'carries a superseded price', lineItems: [{ price: { id: 'price_superseded' } }] },
    { label: 'reports no line item', lineItems: [] },
  ])('expires an open session that $label', async ({ lineItems }) => {
    const user = await insertOwner();
    const metadata = { ...METADATA, kiloUserId: user.id };
    mockListSessions.mockResolvedValue({
      data: [stripeSession('cs_old_price', { metadata })],
      has_more: false,
    });
    mockListLineItems.mockResolvedValue({ data: lineItems });
    const createSession = jest.fn<CreateSessionMock>(async () =>
      stripeSession('cs_new_price', { metadata })
    );

    const result = await createOrReuseKiloPassCheckoutSession({
      userId: user.id,
      stripeCustomerId: 'cus_test',
      metadata,
      createSession,
    });

    expect(mockExpireSession).toHaveBeenCalledWith('cs_old_price', expect.anything());
    expect(result.url).toBe('https://checkout.stripe.test/cs_new_price');
  });

  it('expires an open session created for a different KiloClaw instance', async () => {
    const user = await insertOwner();
    const requestedMetadata = buildKiloPassCheckoutMetadata({
      kiloUserId: user.id,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      affiliateTrackingId: '',
      paidCreditPolicy: 'one_year',
      hosting: {
        plan: 'standard',
        instanceId: 'instance_requested',
        priceVersion: '2026-05-10',
      },
    });
    mockListSessions.mockResolvedValue({
      data: [
        stripeSession('cs_other_instance', {
          metadata: { ...requestedMetadata, kiloclawInstanceId: 'instance_other' },
        }),
      ],
      has_more: false,
    });
    const createSession = jest.fn<CreateSessionMock>(async () =>
      stripeSession('cs_requested_instance', { metadata: { ...requestedMetadata } })
    );

    const result = await createOrReuseKiloPassCheckoutSession({
      userId: user.id,
      stripeCustomerId: 'cus_test',
      metadata: requestedMetadata,
      createSession,
    });

    expect(mockExpireSession).toHaveBeenCalledWith('cs_other_instance', expect.anything());
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(result.url).toBe('https://checkout.stripe.test/cs_requested_instance');
  });

  it('runs Stripe checkout session operations outside the checkout transaction', async () => {
    const user = await insertOwner();
    const mismatchedSession = stripeSession('cs_outside_tx_expired', {
      metadata: { ...METADATA, kiloUserId: user.id, paid_credit_policy: 'legacy' },
    });
    const createdSession = stripeSession('cs_outside_tx_created', {
      metadata: { ...METADATA, kiloUserId: user.id },
    });

    let transactionActive = false;
    let sawTransaction = false;
    let createSessionSawTransaction: boolean | undefined;
    let onSessionSawTransaction = false;
    const originalTransaction = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
    const wrappedTransaction = async (...args: unknown[]) => {
      transactionActive = true;
      sawTransaction = true;
      try {
        return await originalTransaction(...args);
      } finally {
        transactionActive = false;
      }
    };
    const transactionSpy = jest
      .spyOn(db, 'transaction')
      .mockImplementation(wrappedTransaction as never);

    try {
      mockListSessions.mockImplementation(async () => {
        expect(transactionActive).toBe(false);
        return { data: [mismatchedSession], has_more: false };
      });
      mockExpireSession.mockImplementation(async () => {
        expect(transactionActive).toBe(false);
        return {};
      });
      mockListSubscriptions.mockImplementation(async () => {
        expect(transactionActive).toBe(false);
        return { data: [], has_more: false };
      });

      await createOrReuseKiloPassCheckoutSession({
        userId: user.id,
        stripeCustomerId: 'cus_test',
        metadata: METADATA,
        createSession: async () => {
          createSessionSawTransaction = transactionActive;
          return createdSession;
        },
        onSession: async () => {
          onSessionSawTransaction = transactionActive;
        },
      });
    } finally {
      transactionSpy.mockRestore();
    }

    expect(sawTransaction).toBe(true);
    expect(onSessionSawTransaction).toBe(true);
    expect(createSessionSawTransaction).toBe(false);
    expect(mockListSessions).toHaveBeenCalledTimes(1);
    expect(mockExpireSession).toHaveBeenCalledWith('cs_outside_tx_expired', expect.anything());
    expect(mockListSubscriptions).toHaveBeenCalledTimes(1);
  });

  it('runs createSession outside the checkout transaction', async () => {
    const user = await insertOwner();

    let transactionActive = false;
    let sawTransaction = false;
    let createSessionSawTransaction = true;
    const originalTransaction = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
    const wrappedTransaction = async (...args: unknown[]) => {
      transactionActive = true;
      sawTransaction = true;
      try {
        return await originalTransaction(...args);
      } finally {
        transactionActive = false;
      }
    };
    const transactionSpy = jest
      .spyOn(db, 'transaction')
      .mockImplementation(wrappedTransaction as never);

    try {
      mockListSessions.mockResolvedValue({ data: [], has_more: false });
      await createOrReuseKiloPassCheckoutSession({
        userId: user.id,
        stripeCustomerId: 'cus_test',
        metadata: METADATA,
        createSession: async () => {
          createSessionSawTransaction = transactionActive;
          return stripeSession('cs_created_outside_tx', {
            metadata: { ...METADATA, kiloUserId: user.id },
          });
        },
      });
    } finally {
      transactionSpy.mockRestore();
    }

    expect(sawTransaction).toBe(true);
    expect(createSessionSawTransaction).toBe(false);
  });

  it('serializes concurrent checkouts for the same user so the second reuses the created session', async () => {
    const user = await insertOwner();
    const openSessions: Stripe.Checkout.Session[] = [];
    mockListSessions.mockImplementation(async () => ({ data: [...openSessions], has_more: false }));

    const createdSession = stripeSession('cs_concurrent', {
      metadata: { ...METADATA, kiloUserId: user.id },
    });
    const createStarted = Promise.withResolvers<void>();
    const releaseCreate = Promise.withResolvers<void>();
    let createSessionCalls = 0;
    const createSession = jest.fn<CreateSessionMock>(async () => {
      createSessionCalls++;
      createStarted.resolve();
      await releaseCreate.promise;
      openSessions.push(createdSession);
      return createdSession;
    });

    const first = createOrReuseKiloPassCheckoutSession({
      userId: user.id,
      stripeCustomerId: 'cus_test',
      metadata: METADATA,
      createSession,
    });
    await createStarted.promise;
    const second = createOrReuseKiloPassCheckoutSession({
      userId: user.id,
      stripeCustomerId: 'cus_test',
      metadata: METADATA,
      createSession,
    });

    await new Promise(resolve => setImmediate(resolve));
    expect(mockListSessions).toHaveBeenCalledTimes(1);

    releaseCreate.resolve();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(createSessionCalls).toBe(1);
    expect(firstResult.url).toBe('https://checkout.stripe.test/cs_concurrent');
    expect(secondResult.url).toBe('https://checkout.stripe.test/cs_concurrent');
    expect(mockListSessions).toHaveBeenCalledTimes(2);
  });

  it('sets the Redis checkout lock TTL above the tRPC route maxDuration', async () => {
    const user = await insertOwner();
    mockListSessions.mockResolvedValue({ data: [], has_more: false });

    await createOrReuseKiloPassCheckoutSession({
      userId: user.id,
      stripeCustomerId: 'cus_test',
      metadata: METADATA,
      createSession: async () =>
        stripeSession('cs_ttl', { metadata: { ...METADATA, kiloUserId: user.id } }),
    });

    const acquireCall = redisMock.redisClient.eval.mock.calls.find(([script]) =>
      String(script).includes("'SET'")
    );
    // apps/web/src/app/api/trpc/[trpc]/route.ts exports maxDuration = 800.
    expect(Number(acquireCall?.[2]?.[1])).toBeGreaterThan(800_000);
  });

  async function assertCheckoutWaitsForHeldDbLock(params: { userId: string; sessionId: string }) {
    const holder = await tryAcquireAdvisoryLock(params.userId);
    expect(holder.acquired).toBe(true);
    mockListSessions.mockResolvedValue({ data: [], has_more: false });
    const createSession = jest.fn<CreateSessionMock>(async () =>
      stripeSession(params.sessionId, { metadata: { ...METADATA, kiloUserId: params.userId } })
    );

    try {
      const checkout = createOrReuseKiloPassCheckoutSession({
        userId: params.userId,
        stripeCustomerId: 'cus_test',
        metadata: { ...METADATA, kiloUserId: params.userId },
        createSession,
      });
      const settledWhileHeld = await Promise.race([
        checkout.then(
          () => true,
          () => true
        ),
        new Promise<false>(resolve => setTimeout(() => resolve(false), 150)),
      ]);
      expect(settledWhileHeld).toBe(false);
      expect(mockListSessions).not.toHaveBeenCalled();
      expect(createSession).not.toHaveBeenCalled();

      await holder.release();
      const result = await checkout;
      expect(result.url).toBe(`https://checkout.stripe.test/${params.sessionId}`);
      expect(createSession).toHaveBeenCalledTimes(1);

      const probe = await tryAcquireAdvisoryLock(params.userId);
      expect(probe.acquired).toBe(true);
      await probe.release();
    } finally {
      await holder.release();
    }
  }

  it('waits on the Postgres advisory lock fallback while Redis is unavailable', async () => {
    const user = await insertOwner();
    redisMock.getRedisClient.mockImplementationOnce(async () => {
      throw new Error('redis unavailable');
    });
    await assertCheckoutWaitsForHeldDbLock({
      userId: user.id,
      sessionId: 'cs_db_lock_fallback_no_redis',
    });
  });

  it('waits on the Postgres advisory lock fallback when redis.eval fails', async () => {
    const user = await insertOwner();
    const evalMock = redisMock.redisClient.eval;
    const originalEval = evalMock.getMockImplementation();
    evalMock.mockImplementation(async script => {
      if (script.includes("redis.call('DEL'")) return 0;
      throw new Error('redis acquire failed');
    });
    try {
      await assertCheckoutWaitsForHeldDbLock({
        userId: user.id,
        sessionId: 'cs_db_lock_fallback_eval_error',
      });
    } finally {
      if (originalEval) evalMock.mockImplementation(originalEval);
    }
  });

  it('waits on the Postgres advisory lock while holding the Redis lock when a fallback request holds it', async () => {
    const user = await insertOwner();
    await assertCheckoutWaitsForHeldDbLock({
      userId: user.id,
      sessionId: 'cs_db_lock_with_redis',
    });
  });

  it('holds the advisory lock on the dedicated checkout pool without occupying the primary pool', async () => {
    const user = await insertOwner();
    mockListSessions.mockResolvedValue({ data: [], has_more: false });
    let checkoutPoolBusyDuringStripe = -1;
    let primaryPoolBusyDuringStripe = -1;
    const createSession = jest.fn<CreateSessionMock>(async () => {
      checkoutPoolBusyDuringStripe = checkoutLockPool.totalCount - checkoutLockPool.idleCount;
      primaryPoolBusyDuringStripe = pool.totalCount - pool.idleCount;
      return stripeSession('cs_dedicated_lock_pool', {
        metadata: { ...METADATA, kiloUserId: user.id },
      });
    });

    const result = await createOrReuseKiloPassCheckoutSession({
      userId: user.id,
      stripeCustomerId: 'cus_test',
      metadata: { ...METADATA, kiloUserId: user.id },
      createSession,
    });

    expect(result.url).toBe('https://checkout.stripe.test/cs_dedicated_lock_pool');
    expect(checkoutPoolBusyDuringStripe).toBe(1);
    expect(primaryPoolBusyDuringStripe).toBe(0);
  });

  it('holds the Postgres advisory lock across Stripe work when Redis acquires the lock', async () => {
    const user = await insertOwner();
    mockListSessions.mockResolvedValue({ data: [], has_more: false });
    let lockHeldDuringCreate = false;
    const createSession = jest.fn<CreateSessionMock>(async () => {
      const probe = await tryAcquireAdvisoryLock(user.id);
      lockHeldDuringCreate = !probe.acquired;
      await probe.release();
      return stripeSession('cs_db_lock_during_redis_run', {
        metadata: { ...METADATA, kiloUserId: user.id },
      });
    });

    const result = await createOrReuseKiloPassCheckoutSession({
      userId: user.id,
      stripeCustomerId: 'cus_test',
      metadata: { ...METADATA, kiloUserId: user.id },
      createSession,
    });

    expect(lockHeldDuringCreate).toBe(true);
    expect(result.url).toBe('https://checkout.stripe.test/cs_db_lock_during_redis_run');

    const probe = await tryAcquireAdvisoryLock(user.id);
    expect(probe.acquired).toBe(true);
    await probe.release();
  });

  it('times out instead of running unlocked when the Postgres advisory lock stays held', async () => {
    const user = await insertOwner();
    redisMock.getRedisClient.mockImplementationOnce(async () => {
      throw new Error('redis unavailable');
    });
    const holder = await tryAcquireAdvisoryLock(user.id);
    expect(holder.acquired).toBe(true);
    const createSession = jest.fn<CreateSessionMock>();
    const baseNow = Date.now();
    let nowCalls = 0;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => {
      nowCalls++;
      return nowCalls === 1 ? baseNow : baseNow + 60_000;
    });
    try {
      await expect(
        createOrReuseKiloPassCheckoutSession({
          userId: user.id,
          stripeCustomerId: 'cus_test',
          metadata: { ...METADATA, kiloUserId: user.id },
          createSession,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'A Kilo Pass checkout is already in progress. Please try again.',
      });
      expect(mockListSessions).not.toHaveBeenCalled();
      expect(createSession).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
      await holder.release();
    }
  });

  it('bounds a queued in-process checkout by the shared deadline without wedging later requests', async () => {
    const user = await insertOwner();
    mockListSessions.mockResolvedValue({ data: [], has_more: false });
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let createCalls = 0;
    const createSession = jest.fn<CreateSessionMock>(async () => {
      createCalls++;
      const id = createCalls === 1 ? 'cs_in_process_first' : 'cs_in_process_later';
      if (createCalls === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      return stripeSession(id, { metadata: { ...METADATA, kiloUserId: user.id } });
    });

    const first = createOrReuseKiloPassCheckoutSession({
      userId: user.id,
      stripeCustomerId: 'cus_test',
      metadata: { ...METADATA, kiloUserId: user.id },
      createSession,
    });
    await firstStarted.promise;

    const baseNow = Date.now();
    let nowCalls = 0;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => {
      nowCalls++;
      return nowCalls === 1 ? baseNow : baseNow + 60_000;
    });
    try {
      await expect(
        createOrReuseKiloPassCheckoutSession({
          userId: user.id,
          stripeCustomerId: 'cus_test',
          metadata: { ...METADATA, kiloUserId: user.id },
          createSession,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'A Kilo Pass checkout is already in progress. Please try again.',
      });
    } finally {
      nowSpy.mockRestore();
    }

    expect(createCalls).toBe(1);
    expect(mockListSessions).toHaveBeenCalledTimes(1);

    releaseFirst.resolve();
    const firstResult = await first;
    expect(firstResult.url).toBe('https://checkout.stripe.test/cs_in_process_first');

    const laterResult = await createOrReuseKiloPassCheckoutSession({
      userId: user.id,
      stripeCustomerId: 'cus_test',
      metadata: { ...METADATA, kiloUserId: user.id },
      createSession,
    });
    expect(laterResult.url).toBe('https://checkout.stripe.test/cs_in_process_later');
    expect(createCalls).toBe(2);
    expect(mockListSessions).toHaveBeenCalledTimes(2);
  });

  it('holds the Redis lock until run settles when the acquire call fails', async () => {
    const user = await insertOwner();
    const evalMock = redisMock.redisClient.eval;
    const originalEval = evalMock.getMockImplementation();
    let releaseCalls = 0;
    let releaseCallsDuringStripeCall = -1;
    evalMock.mockImplementation(async script => {
      if (script.includes("redis.call('DEL'")) {
        releaseCalls++;
        return 0;
      }
      throw new Error('redis acquire failed');
    });
    mockListSessions.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
      releaseCallsDuringStripeCall = releaseCalls;
      return { data: [], has_more: false };
    });

    try {
      await createOrReuseKiloPassCheckoutSession({
        userId: user.id,
        stripeCustomerId: 'cus_test',
        metadata: { ...METADATA, kiloUserId: user.id },
        createSession: async () =>
          stripeSession('cs_redis_acquire_error', {
            metadata: { ...METADATA, kiloUserId: user.id },
          }),
      });
    } finally {
      if (originalEval) evalMock.mockImplementation(originalEval);
    }

    expect(releaseCallsDuringStripeCall).toBe(0);
    expect(releaseCalls).toBe(1);
  });

  it('expires a newly created session when an active subscription appears before commit', async () => {
    const user = await insertOwner();
    mockListSessions.mockResolvedValue({ data: [], has_more: false });
    const stripeSubId = `sub_active_during_create_${crypto.randomUUID()}`;
    const createSession = jest.fn<CreateSessionMock>(async () => {
      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        started_at: '2026-01-01T00:00:00.000Z',
        ended_at: null,
      });
      return stripeSession('cs_orphan', { metadata: { ...METADATA, kiloUserId: user.id } });
    });

    await expect(
      createOrReuseKiloPassCheckoutSession({
        userId: user.id,
        stripeCustomerId: 'cus_test',
        metadata: METADATA,
        createSession,
      })
    ).rejects.toThrow('You already have an active Kilo Pass subscription.');

    expect(mockExpireSession).toHaveBeenCalledWith('cs_orphan', expect.anything());
  });

  it('expires a newly created session when a past_due subscription appears before commit', async () => {
    const user = await insertOwner();
    mockListSessions.mockResolvedValue({ data: [], has_more: false });
    const stripeSubId = `sub_past_due_during_create_${crypto.randomUUID()}`;
    const createSession = jest.fn<CreateSessionMock>(async () => {
      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubId,
        stripe_subscription_id: stripeSubId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'past_due',
        started_at: '2026-01-01T00:00:00.000Z',
        ended_at: null,
      });
      return stripeSession('cs_orphan_unpaid', { metadata: { ...METADATA, kiloUserId: user.id } });
    });

    await expect(
      createOrReuseKiloPassCheckoutSession({
        userId: user.id,
        stripeCustomerId: 'cus_test',
        metadata: METADATA,
        createSession,
      })
    ).rejects.toThrow(
      'Your existing Kilo Pass subscription has an unpaid invoice. Update your payment method or cancel it before starting a new subscription.'
    );

    expect(mockExpireSession).toHaveBeenCalledWith('cs_orphan_unpaid', expect.anything());
  });

  it('rolls back a failed enqueue and recovers exactly one row when the session is reused', async () => {
    const user = await insertOwner();
    mockListSessions.mockResolvedValueOnce({ data: [], has_more: false });
    const createSession = jest.fn<CreateSessionMock>(async () =>
      stripeSession('cs_retry', { metadata: { ...METADATA, kiloUserId: user.id } })
    );

    let failEnqueue = true;
    const onSession: OnSessionMock = (tx, chargeSession) => {
      if (failEnqueue) {
        failEnqueue = false;
        throw new Error('simulated enqueue failure');
      }
      return enqueueChargeAttempted(tx, {
        eventId: `kilo-pass-checkout:${chargeSession.id}`,
        flow: 'kilo_pass',
        userId: user.id,
        amountCents: 1900,
        accountCreatedAt: '2026-01-01T00:00:00.000Z',
        accountUsedMicrodollars: user.microdollars_used,
      });
    };

    await expect(
      createOrReuseKiloPassCheckoutSession({
        userId: user.id,
        stripeCustomerId: 'cus_test',
        metadata: METADATA,
        createSession,
        onSession,
      })
    ).rejects.toThrow('simulated enqueue failure');
    expect(await outboxRowsFor(user.id)).toHaveLength(0);

    // Retry: the created session is now listed and reused, so the stable id enqueues once.
    mockListSessions.mockResolvedValueOnce({
      data: [stripeSession('cs_retry', { metadata: { ...METADATA, kiloUserId: user.id } })],
      has_more: false,
    });
    await createOrReuseKiloPassCheckoutSession({
      userId: user.id,
      stripeCustomerId: 'cus_test',
      metadata: METADATA,
      createSession,
      onSession,
    });

    const rows = await outboxRowsFor(user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].event_id).toBe('kilo-pass-checkout:cs_retry');
  });

  it('fails closed when open checkout sessions still have more pages after the cap', async () => {
    const user = await insertOwner();
    let page = 0;
    mockListSessions.mockImplementation(async () => {
      page++;
      return {
        data: Array.from({ length: 100 }, (_, index) =>
          stripeSession(`cs_page_${page}_${index}`, {
            metadata: { ...METADATA, kiloUserId: `other_user_${index}` },
          })
        ),
        has_more: true,
      };
    });
    const createSession = jest.fn<CreateSessionMock>();

    await expect(
      createOrReuseKiloPassCheckoutSession({
        userId: user.id,
        stripeCustomerId: 'cus_test',
        metadata: METADATA,
        createSession,
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Unable to verify your existing Kilo Pass subscriptions. Please try again.',
    });

    expect(page).toBe(3);
    expect(createSession).not.toHaveBeenCalled();
  });

  it('fails closed when subscriptions still have more pages after the cap', async () => {
    const user = await insertOwner();
    let page = 0;
    mockListSubscriptions.mockImplementation(async () => {
      page++;
      return {
        data: Array.from(
          { length: 100 },
          (_, index) =>
            ({
              id: `sub_page_${page}_${index}`,
              status: 'canceled',
              metadata: { type: 'other' },
            }) as unknown as Stripe.Subscription
        ),
        has_more: true,
      };
    });
    const createSession = jest.fn<CreateSessionMock>();

    await expect(
      createOrReuseKiloPassCheckoutSession({
        userId: user.id,
        stripeCustomerId: 'cus_test',
        metadata: METADATA,
        createSession,
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Unable to verify your existing Kilo Pass subscriptions. Please try again.',
    });

    expect(page).toBe(3);
    expect(createSession).not.toHaveBeenCalled();
  });

  it('fails closed when has_more is reported without a trailing id', async () => {
    const user = await insertOwner();
    mockListSessions.mockResolvedValueOnce({ data: [], has_more: true });
    const createSession = jest.fn<CreateSessionMock>();

    await expect(
      createOrReuseKiloPassCheckoutSession({
        userId: user.id,
        stripeCustomerId: 'cus_test',
        metadata: METADATA,
        createSession,
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Unable to verify your existing Kilo Pass subscriptions. Please try again.',
    });

    expect(mockListSubscriptions).not.toHaveBeenCalled();
    mockListSessions.mockResolvedValueOnce({ data: [], has_more: false });
    mockListSubscriptions.mockResolvedValueOnce({ data: [], has_more: true });

    await expect(
      createOrReuseKiloPassCheckoutSession({
        userId: user.id,
        stripeCustomerId: 'cus_test',
        metadata: METADATA,
        createSession,
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Unable to verify your existing Kilo Pass subscriptions. Please try again.',
    });

    expect(createSession).not.toHaveBeenCalled();
  });

  it('expires duplicate reusable sessions after scanning every open session page', async () => {
    const user = await insertOwner();
    const firstPageSession = stripeSession('cs_first_page', {
      metadata: { ...METADATA, kiloUserId: user.id },
    });
    const duplicateSession = stripeSession('cs_second_page_duplicate', {
      metadata: { ...METADATA, kiloUserId: user.id },
    });
    let page = 0;
    mockListSessions.mockImplementation(async () => {
      page++;
      if (page === 1) {
        return {
          data: [
            firstPageSession,
            stripeSession('cs_first_page_other', {
              metadata: { ...METADATA, kiloUserId: 'other_user' },
            }),
          ],
          has_more: true,
        };
      }
      return { data: [duplicateSession], has_more: false };
    });
    const createSession = jest.fn<CreateSessionMock>();

    const result = await createOrReuseKiloPassCheckoutSession({
      userId: user.id,
      stripeCustomerId: 'cus_test',
      metadata: METADATA,
      createSession,
    });

    expect(page).toBe(2);
    expect(result.url).toBe('https://checkout.stripe.test/cs_first_page');
    expect(mockExpireSession).toHaveBeenCalledTimes(1);
    expect(mockExpireSession).toHaveBeenCalledWith('cs_second_page_duplicate', expect.anything());
    expect(createSession).not.toHaveBeenCalled();
  });

  it('expires a reusable session when a live Stripe subscription exists', async () => {
    const user = await insertOwner();
    const reusableSession = stripeSession('cs_reuse_blocked', {
      metadata: { ...METADATA, kiloUserId: user.id },
    });
    mockListSessions.mockResolvedValue({ data: [reusableSession], has_more: false });
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: 'sub_live_kilo_pass',
          status: 'active',
          metadata: { type: 'kilo-pass', kiloUserId: user.id },
        } as unknown as Stripe.Subscription,
      ],
      has_more: false,
    });
    const createSession = jest.fn<CreateSessionMock>();

    await expect(
      createOrReuseKiloPassCheckoutSession({
        userId: user.id,
        stripeCustomerId: 'cus_test',
        metadata: METADATA,
        createSession,
      })
    ).rejects.toThrow('You already have an active Kilo Pass subscription.');

    expect(mockExpireSession).toHaveBeenCalledWith('cs_reuse_blocked', expect.anything());
    expect(createSession).not.toHaveBeenCalled();
  });

  it.each(['past_due', 'incomplete'] as const)(
    'uses the unpaid invoice message when the live Stripe subscription is %s',
    async status => {
      const user = await insertOwner();
      mockListSessions.mockResolvedValue({ data: [], has_more: false });
      mockListSubscriptions.mockResolvedValue({
        data: [
          {
            id: `sub_live_${status}`,
            status,
            metadata: { type: 'kilo-pass', kiloUserId: user.id },
          } as unknown as Stripe.Subscription,
        ],
        has_more: false,
      });
      const createSession = jest.fn<CreateSessionMock>();

      await expect(
        createOrReuseKiloPassCheckoutSession({
          userId: user.id,
          stripeCustomerId: 'cus_test',
          metadata: METADATA,
          createSession,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message:
          status === 'incomplete'
            ? 'Your existing Kilo Pass subscription has an unpaid invoice. Finish payment in Stripe before starting a new subscription.'
            : 'Your existing Kilo Pass subscription has an unpaid invoice. Update your payment method or cancel it before starting a new subscription.',
      });
      expect(createSession).not.toHaveBeenCalled();
    }
  );

  it('keeps the active subscription error when expiring a reusable session fails', async () => {
    const user = await insertOwner();
    const reusableSession = stripeSession('cs_reuse_expire_failed', {
      metadata: { ...METADATA, kiloUserId: user.id },
    });
    mockListSessions.mockResolvedValue({ data: [reusableSession], has_more: false });
    mockListSubscriptions.mockResolvedValue({
      data: [
        {
          id: 'sub_live_kilo_pass_expire_failed',
          status: 'active',
          metadata: { type: 'kilo-pass', kiloUserId: user.id },
        } as unknown as Stripe.Subscription,
      ],
      has_more: false,
    });
    mockExpireSession.mockRejectedValue(new Error('Stripe request timed out'));
    const createSession = jest.fn<CreateSessionMock>();

    await expect(
      createOrReuseKiloPassCheckoutSession({
        userId: user.id,
        stripeCustomerId: 'cus_test',
        metadata: METADATA,
        createSession,
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'You already have an active Kilo Pass subscription.',
    });

    expect(mockExpireSession).toHaveBeenCalledWith('cs_reuse_expire_failed', expect.anything());
    expect(createSession).not.toHaveBeenCalled();
  });
});

describe('createOrReuseKiloPassCheckoutSession existing subscription guard', () => {
  const guardUserIds: string[] = [];

  beforeEach(() => {
    jest.clearAllMocks();
    mockListSessions.mockResolvedValue({ data: [], has_more: false });
    mockListSubscriptions.mockResolvedValue({ data: [], has_more: false });
  });

  afterEach(async () => {
    if (guardUserIds.length === 0) return;
    const subscriptionIds = db
      .select({ id: kilo_pass_subscriptions.id })
      .from(kilo_pass_subscriptions)
      .where(inArray(kilo_pass_subscriptions.kilo_user_id, guardUserIds));
    await db
      .delete(kilo_pass_pause_events)
      .where(inArray(kilo_pass_pause_events.kilo_pass_subscription_id, subscriptionIds));
    await db
      .delete(kilo_pass_subscriptions)
      .where(inArray(kilo_pass_subscriptions.kilo_user_id, guardUserIds));
    guardUserIds.length = 0;
  });

  async function insertSubscriptionWithOpenPause(status: 'active' | 'canceled') {
    const user = await insertTestUser();
    guardUserIds.push(user.id);
    const stripeSubscriptionId = `sub_guard_${crypto.randomUUID()}`;
    const [subscription] = await db
      .insert(kilo_pass_subscriptions)
      .values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubscriptionId,
        stripe_subscription_id: stripeSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status,
        started_at: '2026-01-01T00:00:00.000Z',
        ended_at: status === 'canceled' ? '2026-03-01T00:00:00.000Z' : null,
      })
      .returning({ id: kilo_pass_subscriptions.id });
    await db.insert(kilo_pass_pause_events).values({
      kilo_pass_subscription_id: subscription.id,
      paused_at: '2026-02-01T00:00:00.000Z',
      resumes_at: null,
    });
    return user;
  }

  it('allows checkout when the canceled subscription still has an open pause event', async () => {
    const user = await insertSubscriptionWithOpenPause('canceled');
    const createSession = jest.fn<CreateSessionMock>(async () =>
      stripeSession('cs_after_canceled_pause', { metadata: { ...METADATA, kiloUserId: user.id } })
    );

    const result = await createOrReuseKiloPassCheckoutSession({
      userId: user.id,
      stripeCustomerId: 'cus_test',
      metadata: { ...METADATA, kiloUserId: user.id },
      createSession,
    });

    expect(result.url).toBe('https://checkout.stripe.test/cs_after_canceled_pause');
    expect(createSession).toHaveBeenCalledTimes(1);
  });

  async function insertSubscriptionWithStatus(status: 'past_due' | 'incomplete') {
    const user = await insertTestUser();
    guardUserIds.push(user.id);
    const stripeSubscriptionId = `sub_guard_${crypto.randomUUID()}`;
    await db.insert(kilo_pass_subscriptions).values({
      kilo_user_id: user.id,
      provider_subscription_id: stripeSubscriptionId,
      stripe_subscription_id: stripeSubscriptionId,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status,
      started_at: '2026-01-01T00:00:00.000Z',
      ended_at: null,
    });
    return user;
  }

  it.each(['past_due', 'incomplete'] as const)(
    'rejects checkout for a %s subscription with an unpaid invoice message',
    async status => {
      const user = await insertSubscriptionWithStatus(status);
      const createSession = jest.fn<CreateSessionMock>();

      await expect(
        createOrReuseKiloPassCheckoutSession({
          userId: user.id,
          stripeCustomerId: 'cus_test',
          metadata: { ...METADATA, kiloUserId: user.id },
          createSession,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message:
          status === 'incomplete'
            ? 'Your existing Kilo Pass subscription has an unpaid invoice. Finish payment in Stripe before starting a new subscription.'
            : 'Your existing Kilo Pass subscription has an unpaid invoice. Update your payment method or cancel it before starting a new subscription.',
      });
      expect(createSession).not.toHaveBeenCalled();
      expect(mockListSessions).not.toHaveBeenCalled();
    }
  );

  it('blocks checkout when an active subscription has an open pause event', async () => {
    const user = await insertSubscriptionWithOpenPause('active');
    const createSession = jest.fn<CreateSessionMock>();

    await expect(
      createOrReuseKiloPassCheckoutSession({
        userId: user.id,
        stripeCustomerId: 'cus_test',
        metadata: { ...METADATA, kiloUserId: user.id },
        createSession,
      })
    ).rejects.toThrow('You already have an active Kilo Pass subscription.');
    expect(createSession).not.toHaveBeenCalled();
    expect(mockListSessions).not.toHaveBeenCalled();
  });
});
