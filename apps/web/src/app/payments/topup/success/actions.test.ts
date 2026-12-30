import Stripe from 'stripe';

import { db, cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { credit_transactions, organization_memberships, organizations } from '@kilocode/db/schema';
import { and, eq } from 'drizzle-orm';
import {
  addUserToOrganization,
  createOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';
import type * as OrganizationAuthModule from '@/lib/organizations/organization-auth';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { fetchTopUpTransactionForStripeSession } from './actions';
import {
  fetchTopUpTransactionForStripeSession as lookupTopUpTransactionForStripeSession,
  invalidateTopUpSessionCache,
} from './session-lookup';
import type * as CounterRedisModule from '@/tests/helpers/counter-redis.helper';
import { counterRedis } from '@/tests/helpers/counter-redis.helper';

jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: () =>
    jest
      .requireActual<typeof CounterRedisModule>('@/tests/helpers/counter-redis.helper')
      .counterRedis.getClient(),
}));

jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  const stripeMock = {
    checkout: {
      sessions: {
        retrieve: jest.fn(),
      },
    },
  };
  return { getStripeClient: async () => stripeMock, __stripeMock: stripeMock };
});

jest.mock('@kilocode/web-shared/lib/user/server');

jest.mock('@/lib/organizations/organization-auth', () => {
  const actual = jest.requireActual<typeof OrganizationAuthModule>(
    '@/lib/organizations/organization-auth'
  );
  return {
    ...actual,
    getAuthorizedOrgContext: jest.fn((...args: Parameters<typeof actual.getAuthorizedOrgContext>) =>
      actual.getAuthorizedOrgContext(...args)
    ),
  };
});

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedGetAuthorizedOrgContext = jest.mocked(getAuthorizedOrgContext);
const stripeMock = (
  jest.requireMock('@kilocode/web-shared/lib/stripe-client') as {
    __stripeMock: { checkout: { sessions: { retrieve: jest.Mock } } };
  }
).__stripeMock;

function makeSession(params: {
  id?: string;
  metadata?: Record<string, string>;
  paymentStatus?: string;
  paymentIntentId?: string | null;
  latestChargeId?: string | null;
}): Stripe.Checkout.Session {
  const paymentIntentId =
    params.paymentIntentId === undefined ? 'pi_test_1' : params.paymentIntentId;
  return {
    id: params.id ?? 'cs_test_1',
    object: 'checkout.session',
    metadata: params.metadata ?? {},
    payment_status: params.paymentStatus ?? 'paid',
    payment_intent:
      paymentIntentId === null
        ? null
        : {
            id: paymentIntentId,
            object: 'payment_intent',
            latest_charge: params.latestChargeId ?? null,
          },
  } as unknown as Stripe.Checkout.Session;
}

async function insertLedgerRow(params: {
  kiloUserId: string;
  organizationId: string | null;
  stripePaymentId: string;
  createdByKiloUserId?: string | null;
}): Promise<string> {
  const [row] = await db
    .insert(credit_transactions)
    .values({
      kilo_user_id: params.kiloUserId,
      organization_id: params.organizationId,
      amount_microdollars: 20_000_000,
      is_free: false,
      description: 'Top-up via stripe',
      stripe_payment_id: params.stripePaymentId,
      original_baseline_microdollars_used: 0,
      created_by_kilo_user_id: params.createdByKiloUserId ?? null,
    })
    .returning({ id: credit_transactions.id });
  return row.id;
}

beforeEach(() => {
  invalidateTopUpSessionCache();
  counterRedis.reset();
  stripeMock.checkout.sessions.retrieve.mockReset();
  mockedGetUserFromAuth.mockReset();
  mockedGetAuthorizedOrgContext.mockClear();
});

afterEach(async () => {
  await cleanupDbForTest();
});

describe('fetchTopUpTransactionForStripeSession', () => {
  it('returns the redirect fields for the account that created the checkout', async () => {
    const buyer = await insertTestUser();
    const transactionId = await insertLedgerRow({
      kiloUserId: buyer.id,
      organizationId: null,
      stripePaymentId: 'ch_test_owner',
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: buyer, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({
        metadata: { type: 'stripe-checkout-topup', kiloUserId: buyer.id },
        latestChargeId: 'ch_test_owner',
      })
    );

    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'found',
      transaction: { id: transactionId, organizationId: null, amountMicrodollars: 20_000_000 },
    });
  });

  it('matches a ledger row recorded with the payment intent id', async () => {
    const buyer = await insertTestUser();
    const transactionId = await insertLedgerRow({
      kiloUserId: buyer.id,
      organizationId: null,
      stripePaymentId: 'pi_test_intent',
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: buyer, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({
        metadata: { kiloUserId: buyer.id },
        paymentIntentId: 'pi_test_intent',
      })
    );

    const result = await fetchTopUpTransactionForStripeSession('cs_test_1');

    expect(result).toEqual({
      status: 'found',
      transaction: { id: transactionId, organizationId: null, amountMicrodollars: 20_000_000 },
    });
  });

  it('reports pending while the ledger row is still settling', async () => {
    const buyer = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: buyer, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({ metadata: { kiloUserId: buyer.id } })
    );

    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'pending',
    });
  });

  it('returns nothing for a session created by another account', async () => {
    const buyer = await insertTestUser();
    const otherCaller = await insertTestUser();
    await insertLedgerRow({
      kiloUserId: buyer.id,
      organizationId: null,
      stripePaymentId: 'ch_test_other_owner',
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: otherCaller, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({
        metadata: { kiloUserId: buyer.id },
        latestChargeId: 'ch_test_other_owner',
      })
    );

    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'unavailable',
    });
  });

  it('hides a personal purchase from a credential signed for an organization, cached or not', async () => {
    const buyer = await insertTestUser();
    const organization = await createTestOrganization('Signed org', buyer.id, 0);
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({ metadata: { kiloUserId: buyer.id }, paymentIntentId: 'pi_test_signed' })
    );
    const lookUpAs = (signedOrganizationId?: string) => {
      mockedGetUserFromAuth.mockResolvedValue({
        user: buyer,
        authFailedResponse: null,
        ...(signedOrganizationId === undefined ? {} : { signedOrganizationId }),
      });
      return fetchTopUpTransactionForStripeSession('cs_test_1');
    };

    await expect(lookUpAs(organization.id)).resolves.toEqual({ status: 'unavailable' });
    // The refusal is about the credential, so the buyer's own session still resolves it.
    await expect(lookUpAs()).resolves.toEqual({ status: 'pending' });
    await expect(lookUpAs(organization.id)).resolves.toEqual({ status: 'unavailable' });
  });

  it('asks Stripe once about a checkout the caller can never resolve', async () => {
    const buyer = await insertTestUser();
    const caller = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: caller, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockImplementation(async (id: string) => {
      if (id === 'cs_test_foreign') return makeSession({ id, metadata: { kiloUserId: buyer.id } });
      throw new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        code: 'resource_missing',
        message: 'No such checkout.session',
      });
    });

    for (const id of ['cs_test_foreign', 'cs_test_missing']) {
      for (let poll = 0; poll < 3; poll++) {
        await expect(fetchTopUpTransactionForStripeSession(id)).resolves.toEqual({
          status: 'unavailable',
        });
      }
    }
    expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      'authentication',
      new Stripe.errors.StripeAuthenticationError({
        type: 'authentication_error',
        message: 'Invalid API key provided',
      }),
    ],
    [
      'permission',
      new Stripe.errors.StripePermissionError({
        type: 'invalid_request_error',
        message: 'The provided key does not have the required permissions',
      }),
    ],
  ])('finds the purchase once a Stripe %s fault on our side recovers', async (_label, fault) => {
    const buyer = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: buyer, authFailedResponse: null });
    const transactionId = await insertLedgerRow({
      kiloUserId: buyer.id,
      organizationId: null,
      stripePaymentId: 'pi_test_recovered',
    });
    stripeMock.checkout.sessions.retrieve.mockRejectedValueOnce(fault).mockResolvedValue(
      makeSession({
        metadata: { kiloUserId: buyer.id },
        paymentIntentId: 'pi_test_recovered',
      })
    );

    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'pending',
    });
    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'found',
      transaction: { id: transactionId, organizationId: null, amountMicrodollars: 20_000_000 },
    });
  });

  it('caps the Stripe lookups one account can cause, and not another account', async () => {
    const caller = await insertTestUser();
    const other = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: caller, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockImplementation(async (id: string) =>
      makeSession({ id, metadata: { kiloUserId: 'someone-else' } })
    );

    for (let index = 0; index < 30; index++) {
      await fetchTopUpTransactionForStripeSession(`cs_test_scan${index}`);
    }
    await expect(fetchTopUpTransactionForStripeSession('cs_test_scan30')).resolves.toEqual({
      status: 'pending',
    });
    expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(30);

    mockedGetUserFromAuth.mockResolvedValue({ user: other, authFailedResponse: null });
    await fetchTopUpTransactionForStripeSession('cs_test_scan30');
    expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(31);
  });

  it('still shows a purchase to its buyer while the limiter is down', async () => {
    counterRedis.takeDown();
    const buyer = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: buyer, authFailedResponse: null });
    const transactionId = await insertLedgerRow({
      kiloUserId: buyer.id,
      organizationId: null,
      stripePaymentId: 'pi_test_limiter_down',
    });
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({ metadata: { kiloUserId: buyer.id }, paymentIntentId: 'pi_test_limiter_down' })
    );

    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'found',
      transaction: { id: transactionId, organizationId: null, amountMicrodollars: 20_000_000 },
    });
  });

  it('returns nothing for a checkout without an account reference', async () => {
    const caller = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: caller, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(makeSession({ metadata: {} }));

    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'unavailable',
    });
  });

  it('returns nothing for a signed-out caller without retrieving anything', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: { status: 401 } as never,
    });

    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'unavailable',
    });
    expect(stripeMock.checkout.sessions.retrieve).not.toHaveBeenCalled();
  });

  it('returns nothing for a malformed or unknown session id', async () => {
    const caller = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: caller, authFailedResponse: null });

    await expect(fetchTopUpTransactionForStripeSession('not-a-session')).resolves.toEqual({
      status: 'unavailable',
    });
    expect(stripeMock.checkout.sessions.retrieve).not.toHaveBeenCalled();

    stripeMock.checkout.sessions.retrieve.mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        code: 'resource_missing',
        message: 'No such checkout.session',
      })
    );
    await expect(fetchTopUpTransactionForStripeSession('cs_test_unknown')).resolves.toEqual({
      status: 'unavailable',
    });
  });

  it('keeps retrying when Stripe cannot answer for this checkout', async () => {
    const caller = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: caller, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockRejectedValue(
      new Stripe.errors.StripeConnectionError({
        type: 'api_error',
        message: 'An error occurred with our connection to Stripe.',
      })
    );

    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'pending',
    });
  });

  it('resolves an organization purchase for a billing administrator of that organization', async () => {
    const owner = await insertTestUser();
    const billingManager = await insertTestUser();
    const organization = await createTestOrganization('Top-up org', owner.id, 0);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: billingManager.id,
      role: 'billing_manager',
    });
    const transactionId = await insertLedgerRow({
      kiloUserId: owner.id,
      organizationId: organization.id,
      stripePaymentId: 'pi_test_org',
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: billingManager, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({
        metadata: { kiloUserId: owner.id, organizationId: organization.id },
        paymentIntentId: 'pi_test_org',
      })
    );

    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'found',
      transaction: {
        id: transactionId,
        organizationId: organization.id,
        amountMicrodollars: 20_000_000,
      },
    });
  });

  it('resolves an organization purchase for a billing administrator of the parent organization', async () => {
    const owner = await insertTestUser();
    const parentOwner = await insertTestUser();
    const parent = await createTestOrganization('Parent org', parentOwner.id, 0);
    const child = await createOrganization('Child org');
    await db.insert(organization_memberships).values({
      organization_id: child.id,
      kilo_user_id: owner.id,
      role: 'owner',
    });
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));

    const transactionId = await insertLedgerRow({
      kiloUserId: owner.id,
      organizationId: child.id,
      stripePaymentId: 'pi_test_child_org',
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: parentOwner, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({
        metadata: { kiloUserId: owner.id, organizationId: child.id },
        paymentIntentId: 'pi_test_child_org',
      })
    );

    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'found',
      transaction: {
        id: transactionId,
        organizationId: child.id,
        amountMicrodollars: 20_000_000,
      },
    });
  });

  it('returns nothing for an organization purchase to a non-member', async () => {
    const owner = await insertTestUser();
    const outsider = await insertTestUser();
    const organization = await createTestOrganization('Top-up org', owner.id, 0);
    await insertLedgerRow({
      kiloUserId: owner.id,
      organizationId: organization.id,
      stripePaymentId: 'pi_test_org_outsider',
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: outsider, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({
        metadata: { kiloUserId: owner.id, organizationId: organization.id },
        paymentIntentId: 'pi_test_org_outsider',
      })
    );

    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'unavailable',
    });
  });

  it('returns nothing for an organization purchase to staff without a membership', async () => {
    const owner = await insertTestUser();
    const staff = await insertTestUser({ is_admin: true });
    const organization = await createTestOrganization('Top-up org', owner.id, 0);
    await insertLedgerRow({
      kiloUserId: owner.id,
      organizationId: organization.id,
      stripePaymentId: 'pi_test_org_staff_outsider',
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: staff, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({
        metadata: { kiloUserId: owner.id, organizationId: organization.id },
        paymentIntentId: 'pi_test_org_staff_outsider',
      })
    );

    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'unavailable',
    });
  });

  it('reuses cached paid session facts and authenticates once per polling call', async () => {
    const buyer = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: buyer, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({ metadata: { kiloUserId: buyer.id } })
    );

    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'pending',
    });
    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'pending',
    });

    expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(1);
    expect(mockedGetUserFromAuth).toHaveBeenCalledTimes(2);
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      requestMethod: 'POST',
    });
  });

  it('reuses cached session facts for an organization without re-authenticating', async () => {
    const owner = await insertTestUser();
    const billingManager = await insertTestUser();
    const organization = await createTestOrganization('Top-up org', owner.id, 0);
    await addUserToOrganization(organization.id, billingManager.id, 'billing_manager');
    mockedGetUserFromAuth.mockResolvedValue({ user: billingManager, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({
        metadata: { kiloUserId: owner.id, organizationId: organization.id },
        paymentIntentId: 'pi_test_org_pending',
      })
    );

    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'pending',
    });
    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'pending',
    });

    expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(1);
    expect(mockedGetUserFromAuth).toHaveBeenCalledTimes(2);
  });

  it('invalidates a cached organization session when billing access is lost', async () => {
    const owner = await insertTestUser();
    const billingManager = await insertTestUser();
    const organization = await createTestOrganization('Top-up org', owner.id, 0);
    await addUserToOrganization(organization.id, billingManager.id, 'billing_manager');
    mockedGetUserFromAuth.mockResolvedValue({ user: billingManager, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({
        metadata: { kiloUserId: owner.id, organizationId: organization.id },
        paymentIntentId: 'pi_test_org_access',
      })
    );

    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'pending',
    });

    await db
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, organization.id),
          eq(organization_memberships.kilo_user_id, billingManager.id)
        )
      );

    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'unavailable',
    });
    expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(1);

    await addUserToOrganization(organization.id, billingManager.id, 'billing_manager');
    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'pending',
    });
    expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(2);
  });

  it('does not cache sessions that are unpaid, lack payment ids, or hit Stripe errors', async () => {
    const buyer = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: buyer, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({
        id: 'cs_test_unpaid',
        metadata: { kiloUserId: buyer.id },
        paymentStatus: 'open',
        paymentIntentId: 'pi_test_unpaid',
      })
    );

    await expect(fetchTopUpTransactionForStripeSession('cs_test_unpaid')).resolves.toEqual({
      status: 'pending',
    });
    await expect(fetchTopUpTransactionForStripeSession('cs_test_unpaid')).resolves.toEqual({
      status: 'pending',
    });
    expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(2);

    stripeMock.checkout.sessions.retrieve.mockReset();
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({
        id: 'cs_test_no_payment',
        metadata: { kiloUserId: buyer.id },
        paymentIntentId: null,
      })
    );
    await expect(fetchTopUpTransactionForStripeSession('cs_test_no_payment')).resolves.toEqual({
      status: 'pending',
    });
    await expect(fetchTopUpTransactionForStripeSession('cs_test_no_payment')).resolves.toEqual({
      status: 'pending',
    });
    expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(2);

    stripeMock.checkout.sessions.retrieve.mockReset();
    stripeMock.checkout.sessions.retrieve.mockRejectedValue(
      new Stripe.errors.StripeConnectionError({
        type: 'api_error',
        message: 'An error occurred with our connection to Stripe.',
      })
    );
    await expect(fetchTopUpTransactionForStripeSession('cs_test_error')).resolves.toEqual({
      status: 'pending',
    });
    await expect(fetchTopUpTransactionForStripeSession('cs_test_error')).resolves.toEqual({
      status: 'pending',
    });
    expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(2);
  });

  it('expires cached session facts after the configured TTL', async () => {
    const buyer = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: buyer, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({ metadata: { kiloUserId: buyer.id } })
    );
    process.env.STRIPE_SESSION_CACHE_TTL_MS = '1000';
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      await fetchTopUpTransactionForStripeSession('cs_test_1');
      nowSpy.mockReturnValue(1_000_500);
      await fetchTopUpTransactionForStripeSession('cs_test_1');
      expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(1);

      nowSpy.mockReturnValue(1_001_000);
      await fetchTopUpTransactionForStripeSession('cs_test_1');
      expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
      delete process.env.STRIPE_SESSION_CACHE_TTL_MS;
    }
  });

  it('evicts the oldest cached session when the cache reaches its size bound', async () => {
    const buyer = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: buyer, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockImplementation(async (id: string) =>
      makeSession({
        id,
        metadata: { kiloUserId: buyer.id },
        paymentIntentId: `pi_${id}`,
      })
    );
    process.env.STRIPE_SESSION_CACHE_MAX_ENTRIES = '2';
    try {
      await fetchTopUpTransactionForStripeSession('cs_test_1');
      await fetchTopUpTransactionForStripeSession('cs_test_2');
      await fetchTopUpTransactionForStripeSession('cs_test_3');
      expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(3);

      await fetchTopUpTransactionForStripeSession('cs_test_1');
      expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(4);

      await fetchTopUpTransactionForStripeSession('cs_test_3');
      expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(4);
    } finally {
      delete process.env.STRIPE_SESSION_CACHE_MAX_ENTRIES;
    }
  });

  it('keeps cached session facts isolated per user', async () => {
    const buyer = await insertTestUser();
    const otherCaller = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: buyer, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({ metadata: { kiloUserId: buyer.id }, paymentIntentId: 'pi_test_isolated' })
    );

    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'pending',
    });

    mockedGetUserFromAuth.mockResolvedValue({ user: otherCaller, authFailedResponse: null });
    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'unavailable',
    });
    expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(2);

    mockedGetUserFromAuth.mockResolvedValue({ user: buyer, authFailedResponse: null });
    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'pending',
    });
    expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(2);
  });

  it('invalidates cached session facts once the ledger row is found', async () => {
    const buyer = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: buyer, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({ metadata: { kiloUserId: buyer.id }, paymentIntentId: 'pi_test_found' })
    );

    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'pending',
    });
    const transactionId = await insertLedgerRow({
      kiloUserId: buyer.id,
      organizationId: null,
      stripePaymentId: 'pi_test_found',
    });
    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'found',
      transaction: { id: transactionId, organizationId: null, amountMicrodollars: 20_000_000 },
    });
    expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(1);

    await db.delete(credit_transactions).where(eq(credit_transactions.id, transactionId));
    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'pending',
    });
    expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(2);
  });

  it('resolves an organization purchase for staff who hold a real billing role', async () => {
    const owner = await insertTestUser();
    const staff = await insertTestUser({ is_admin: true });
    const organization = await createTestOrganization('Top-up org', owner.id, 0);
    await addUserToOrganization(organization.id, staff.id, 'billing_manager');
    const transactionId = await insertLedgerRow({
      kiloUserId: owner.id,
      organizationId: organization.id,
      stripePaymentId: 'pi_test_org_staff_member',
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: staff, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({
        metadata: { kiloUserId: owner.id, organizationId: organization.id },
        paymentIntentId: 'pi_test_org_staff_member',
      })
    );

    await expect(fetchTopUpTransactionForStripeSession('cs_test_1')).resolves.toEqual({
      status: 'found',
      transaction: {
        id: transactionId,
        organizationId: organization.id,
        amountMicrodollars: 20_000_000,
      },
    });
  });

  it('reuses resolved auth for a personal checkout across cache miss and cache hit', async () => {
    const buyer = await insertTestUser();
    const resolvedAuth = { user: buyer, authFailedResponse: null };
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({
        metadata: { kiloUserId: buyer.id },
        paymentIntentId: 'pi_test_resolved_personal',
      })
    );

    await expect(
      lookupTopUpTransactionForStripeSession('cs_test_resolved', {
        resolvedAuth,
        requestMethod: 'GET',
      })
    ).resolves.toEqual({ status: 'pending' });
    await expect(
      lookupTopUpTransactionForStripeSession('cs_test_resolved', {
        resolvedAuth,
        requestMethod: 'GET',
      })
    ).resolves.toEqual({ status: 'pending' });

    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
    expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(1);

    const transactionId = await insertLedgerRow({
      kiloUserId: buyer.id,
      organizationId: null,
      stripePaymentId: 'pi_test_resolved_personal',
    });

    await expect(
      lookupTopUpTransactionForStripeSession('cs_test_resolved', {
        resolvedAuth,
        requestMethod: 'GET',
      })
    ).resolves.toEqual({
      status: 'found',
      transaction: { id: transactionId, organizationId: null, amountMicrodollars: 20_000_000 },
    });
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
    expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(1);
  });

  it('reuses resolved auth for an organization checkout across cache miss and cache hit', async () => {
    const owner = await insertTestUser();
    const billingManager = await insertTestUser();
    const organization = await createTestOrganization('Top-up org', owner.id, 0);
    await addUserToOrganization(organization.id, billingManager.id, 'billing_manager');
    const resolvedAuth = { user: billingManager, authFailedResponse: null };
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({
        metadata: { kiloUserId: owner.id, organizationId: organization.id },
        paymentIntentId: 'pi_test_resolved_org',
      })
    );

    await expect(
      lookupTopUpTransactionForStripeSession('cs_test_resolved_org', {
        resolvedAuth,
        requestMethod: 'GET',
      })
    ).resolves.toEqual({ status: 'pending' });
    await expect(
      lookupTopUpTransactionForStripeSession('cs_test_resolved_org', {
        resolvedAuth,
        requestMethod: 'GET',
      })
    ).resolves.toEqual({ status: 'pending' });

    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
    expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(1);
  });

  it('propagates GET to authentication and organization authorization on cache miss and hit', async () => {
    const owner = await insertTestUser();
    const billingManager = await insertTestUser();
    const organization = await createTestOrganization('Top-up org', owner.id, 0);
    await addUserToOrganization(organization.id, billingManager.id, 'billing_manager');
    mockedGetUserFromAuth.mockResolvedValue({ user: billingManager, authFailedResponse: null });
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({
        metadata: { kiloUserId: owner.id, organizationId: organization.id },
        paymentIntentId: 'pi_test_get_org',
      })
    );
    await expect(
      lookupTopUpTransactionForStripeSession('cs_test_get_org', { requestMethod: 'GET' })
    ).resolves.toEqual({ status: 'pending' });
    await expect(
      lookupTopUpTransactionForStripeSession('cs_test_get_org', { requestMethod: 'GET' })
    ).resolves.toEqual({ status: 'pending' });

    expect(stripeMock.checkout.sessions.retrieve).toHaveBeenCalledTimes(1);
    expect(mockedGetUserFromAuth).toHaveBeenCalledTimes(2);
    expect(mockedGetUserFromAuth).toHaveBeenNthCalledWith(1, {
      adminOnly: false,
      requestMethod: 'GET',
    });
    expect(mockedGetUserFromAuth).toHaveBeenNthCalledWith(2, {
      adminOnly: false,
      requestMethod: 'GET',
    });
    expect(mockedGetAuthorizedOrgContext).toHaveBeenCalledTimes(2);
    expect(mockedGetAuthorizedOrgContext).toHaveBeenNthCalledWith(
      1,
      organization.id,
      ORGANIZATION_BILLING_ROLES,
      {
        requestMethod: 'GET',
        membershipOnly: true,
        resolvedAuth: { user: billingManager, authFailedResponse: null },
      }
    );
    expect(mockedGetAuthorizedOrgContext).toHaveBeenNthCalledWith(
      2,
      organization.id,
      ORGANIZATION_BILLING_ROLES,
      {
        requestMethod: 'GET',
        membershipOnly: true,
        resolvedAuth: { user: billingManager, authFailedResponse: null },
      }
    );
  });

  it('returns unavailable for a signed-out resolved auth without re-authenticating', async () => {
    await expect(
      lookupTopUpTransactionForStripeSession('cs_test_signed_out', {
        resolvedAuth: { user: null, authFailedResponse: { status: 401 } as never },
        requestMethod: 'GET',
      })
    ).resolves.toEqual({ status: 'unavailable' });

    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
    expect(stripeMock.checkout.sessions.retrieve).not.toHaveBeenCalled();
  });

  it('returns unavailable for a signed organization credential on a personal checkout', async () => {
    const buyer = await insertTestUser();
    const organization = await createTestOrganization('Signed org', buyer.id, 0);
    const signedAuth = {
      user: buyer,
      authFailedResponse: null,
      signedOrganizationId: organization.id,
    };
    stripeMock.checkout.sessions.retrieve.mockResolvedValue(
      makeSession({ metadata: { kiloUserId: buyer.id }, paymentIntentId: 'pi_test_signed_direct' })
    );

    await expect(
      lookupTopUpTransactionForStripeSession('cs_test_signed_direct', {
        resolvedAuth: signedAuth,
        requestMethod: 'GET',
      })
    ).resolves.toEqual({ status: 'unavailable' });

    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
  });
});
