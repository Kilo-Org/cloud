import { NextRequest } from 'next/server';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { organizations } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { findOrganizationPayerFamily } from '@kilocode/worker-utils/account-access';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { decideCheckoutCharge } from '@kilocode/web-shared/lib/bouncer/charge-gate';
import { getStripeTopUpCheckoutUrl } from '@/lib/stripe';
import { getOrCreateStripeCustomerIdForOrganization } from '@/lib/organizations/organization-billing';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/worker-utils/account-access', () => ({
  ...jest.requireActual('@kilocode/worker-utils/account-access'),
  findOrganizationPayerFamily: jest.fn(),
}));
jest.mock('@/lib/stripe', () => ({ getStripeTopUpCheckoutUrl: jest.fn() }));
jest.mock('@/lib/organizations/organization-billing', () => ({
  getOrCreateStripeCustomerIdForOrganization: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/bouncer/charge-gate', () => ({
  CHARGE_GATE_BLOCKED_MESSAGE: 'blocked',
  decideCheckoutCharge: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedCheckoutUrl = jest.mocked(getStripeTopUpCheckoutUrl);
const mockedCustomerId = jest.mocked(getOrCreateStripeCustomerIdForOrganization);
const mockedChargeGate = jest.mocked(decideCheckoutCharge);
const mockedFindPayerFamily = jest.mocked(findOrganizationPayerFamily);

const CHECKOUT_URL = 'https://checkout.example.test/session';

function postTopUp(organizationId: string): Promise<Response> {
  return POST(
    new NextRequest(`http://localhost/payments/topup?amount=20&organization-id=${organizationId}`, {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin' },
    })
  );
}

function postPersonalTopUp(
  query = '',
  headers: Record<string, string> = { 'sec-fetch-site': 'same-origin' }
): Promise<Response> {
  return POST(
    new NextRequest(`https://app.example.test/payments/topup?amount=20${query}`, {
      method: 'POST',
      headers,
    })
  );
}

async function organizationOf(): Promise<string> {
  const owner = await insertTestUser();
  return (await createTestOrganization('Top-up org', owner.id, 0)).id;
}

beforeEach(() => {
  jest.resetAllMocks();
  mockedChargeGate.mockResolvedValue(null);
  mockedCustomerId.mockResolvedValue('cus_test_org');
  mockedCheckoutUrl.mockResolvedValue(CHECKOUT_URL);
});

afterEach(async () => {
  await cleanupDbForTest();
});

it('refuses a cross-site form before authenticating or starting a checkout', async () => {
  const response = await postPersonalTopUp('', {
    'sec-fetch-site': 'cross-site',
    origin: 'https://evil.example',
    host: 'app.example.test',
  });

  expect(response.status).toBe(403);
  expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
  expect(mockedCheckoutUrl).not.toHaveBeenCalled();
});

describe('POST /payments/topup for an organization', () => {
  it('starts a checkout for a billing manager of the organization', async () => {
    const organizationId = await organizationOf();
    const billingManager = await insertTestUser();
    await addUserToOrganization(organizationId, billingManager.id, 'billing_manager');
    mockedGetUserFromAuth.mockResolvedValue({ user: billingManager, authFailedResponse: null });

    const response = await postTopUp(organizationId);

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(CHECKOUT_URL);
  });

  it('refuses a plain member and creates no checkout', async () => {
    const organizationId = await organizationOf();
    const member = await insertTestUser();
    await addUserToOrganization(organizationId, member.id, 'member');
    mockedGetUserFromAuth.mockResolvedValue({ user: member, authFailedResponse: null });

    const response = await postTopUp(organizationId);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'Organization not found' });
    expect(mockedCheckoutUrl).not.toHaveBeenCalled();
  });

  it('refuses staff without a membership and creates no Stripe customer or checkout', async () => {
    const organizationId = await organizationOf();
    const staff = await insertTestUser({ is_admin: true });
    mockedGetUserFromAuth.mockResolvedValue({ user: staff, authFailedResponse: null });

    const response = await postTopUp(organizationId);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'Organization not found' });
    expect(mockedCustomerId).not.toHaveBeenCalled();
    expect(mockedCheckoutUrl).not.toHaveBeenCalled();
  });

  it('starts a checkout for staff who hold a real billing role', async () => {
    const organizationId = await organizationOf();
    const staff = await insertTestUser({ is_admin: true });
    await addUserToOrganization(organizationId, staff.id, 'billing_manager');
    mockedGetUserFromAuth.mockResolvedValue({ user: staff, authFailedResponse: null });

    const response = await postTopUp(organizationId);

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(CHECKOUT_URL);
  });

  it('starts a checkout for a token bound to the requested organization', async () => {
    const organizationId = await organizationOf();
    const billingManager = await insertTestUser();
    await addUserToOrganization(organizationId, billingManager.id, 'billing_manager');
    mockedGetUserFromAuth.mockResolvedValue({
      user: billingManager,
      authFailedResponse: null,
      signedOrganizationId: organizationId,
    });

    const response = await postTopUp(organizationId);

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(CHECKOUT_URL);
  });

  it('folds payer family resolution into authorization and gates before creating a Stripe customer', async () => {
    const organizationId = await organizationOf();
    await db
      .update(organizations)
      .set({
        created_at: '2024-02-03T04:05:06.000Z',
        microdollars_used: 54_321,
        total_microdollars_acquired: 100_000,
      })
      .where(eq(organizations.id, organizationId));
    const [storedOrganization] = await db
      .select({ created_at: organizations.created_at })
      .from(organizations)
      .where(eq(organizations.id, organizationId));
    const billingManager = await insertTestUser();
    await addUserToOrganization(organizationId, billingManager.id, 'billing_manager');
    mockedGetUserFromAuth.mockResolvedValue({ user: billingManager, authFailedResponse: null });

    const response = await postTopUp(organizationId);

    expect(response.status).toBe(303);
    expect(mockedGetUserFromAuth).toHaveBeenCalledTimes(1);
    expect(mockedFindPayerFamily).not.toHaveBeenCalled();
    const expectedPayerFamily = expect.objectContaining({
      payerRootOrganizationId: organizationId,
      payerMicrodollarsUsed: 54_321,
      payerTotalMicrodollarsAcquired: 100_000,
    });
    expect(mockedChargeGate).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: billingManager.id,
        organizationId,
        payerFamily: expectedPayerFamily,
      })
    );
    expect(mockedChargeGate.mock.invocationCallOrder[0]).toBeLessThan(
      mockedCustomerId.mock.invocationCallOrder[0]
    );
    expect(mockedCustomerId).toHaveBeenCalledWith(organizationId, undefined, {
      organization: expect.objectContaining({ id: organizationId }),
      payerFamily: expectedPayerFamily,
    });
    expect(mockedCheckoutUrl).toHaveBeenCalledWith(
      billingManager.id,
      'cus_test_org',
      20,
      'web',
      organizationId,
      null,
      expect.objectContaining({
        accountCreatedAt: storedOrganization?.created_at,
        accountUsedMicrodollars: 54_321,
      }),
      expectedPayerFamily
    );
  });

  it('resolves payer family for a child organization with the parent root and summed totals', async () => {
    const owner = await insertTestUser();
    const parent = await createTestOrganization('Parent top-up org', owner.id, 0);
    await db
      .update(organizations)
      .set({ microdollars_used: 100, total_microdollars_acquired: 500 })
      .where(eq(organizations.id, parent.id));
    const [child] = await db
      .insert(organizations)
      .values({
        name: 'Child top-up org',
        parent_organization_id: parent.id,
        microdollars_used: 25,
        total_microdollars_acquired: 50,
      })
      .returning();
    const billingManager = await insertTestUser();
    await addUserToOrganization(child.id, billingManager.id, 'billing_manager');
    mockedGetUserFromAuth.mockResolvedValue({ user: billingManager, authFailedResponse: null });

    const response = await postTopUp(child.id);

    expect(response.status).toBe(303);
    expect(mockedFindPayerFamily).not.toHaveBeenCalled();
    const expectedPayerFamily = expect.objectContaining({
      payerRootOrganizationId: parent.id,
      payerMicrodollarsUsed: 125,
      payerTotalMicrodollarsAcquired: 550,
    });
    expect(mockedChargeGate).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: child.id, payerFamily: expectedPayerFamily })
    );
    expect(mockedCustomerId).toHaveBeenCalledWith(child.id, undefined, {
      organization: expect.objectContaining({ id: child.id }),
      payerFamily: expectedPayerFamily,
    });
    expect(mockedCheckoutUrl).toHaveBeenCalledWith(
      billingManager.id,
      'cus_test_org',
      20,
      'web',
      child.id,
      null,
      expect.anything(),
      expectedPayerFamily
    );
  });

  it('does not create a Stripe customer when Bouncer blocks the checkout', async () => {
    const organizationId = await organizationOf();
    const billingManager = await insertTestUser();
    await addUserToOrganization(organizationId, billingManager.id, 'billing_manager');
    mockedGetUserFromAuth.mockResolvedValue({ user: billingManager, authFailedResponse: null });
    mockedChargeGate.mockResolvedValue({
      enforced: true,
      flags: [],
      code: 'charge_blocked',
    });

    const response = await postTopUp(organizationId);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'blocked' });
    expect(mockedCustomerId).not.toHaveBeenCalled();
    expect(mockedCheckoutUrl).not.toHaveBeenCalled();
  });

  it('reuses an existing organization stripe_customer_id without creating a customer', async () => {
    const organizationId = await organizationOf();
    await db
      .update(organizations)
      .set({ stripe_customer_id: 'cus_existing_org' })
      .where(eq(organizations.id, organizationId));
    const billingManager = await insertTestUser();
    await addUserToOrganization(organizationId, billingManager.id, 'billing_manager');
    mockedGetUserFromAuth.mockResolvedValue({ user: billingManager, authFailedResponse: null });

    const response = await postTopUp(organizationId);

    expect(response.status).toBe(303);
    expect(mockedCustomerId).not.toHaveBeenCalled();
    expect(mockedFindPayerFamily).not.toHaveBeenCalled();
    expect(mockedCheckoutUrl).toHaveBeenCalledWith(
      billingManager.id,
      'cus_existing_org',
      20,
      'web',
      organizationId,
      null,
      expect.anything(),
      expect.objectContaining({ payerRootOrganizationId: organizationId })
    );
  });

  it('refuses an organization-scoped token when the requested organization differs', async () => {
    const organizationId = await organizationOf();
    const billingManager = await insertTestUser();
    await addUserToOrganization(organizationId, billingManager.id, 'billing_manager');
    mockedGetUserFromAuth.mockResolvedValue({
      user: billingManager,
      authFailedResponse: null,
      signedOrganizationId: '00000000-0000-0000-0000-000000000001',
    });

    const response = await postTopUp(organizationId);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockedChargeGate).not.toHaveBeenCalled();
    expect(mockedCustomerId).not.toHaveBeenCalled();
    expect(mockedCheckoutUrl).not.toHaveBeenCalled();
  });
});

describe('POST /payments/topup for a personal account', () => {
  it.each([
    ['omitted', ''],
    ['empty', '&organization-id='],
  ])('refuses an organization-scoped token when organization-id is %s', async (_label, query) => {
    const user = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      signedOrganizationId: '00000000-0000-0000-0000-000000000001',
    });

    const response = await postPersonalTopUp(query);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockedChargeGate).not.toHaveBeenCalled();
    expect(mockedCheckoutUrl).not.toHaveBeenCalled();
  });

  it('starts a personal checkout when the credential is not organization-scoped', async () => {
    const user = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user, authFailedResponse: null });

    const response = await postPersonalTopUp();

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(CHECKOUT_URL);
    expect(mockedFindPayerFamily).not.toHaveBeenCalled();
    expect(mockedChargeGate.mock.calls[0]?.[0]).not.toHaveProperty('payerFamily');
    expect(mockedCheckoutUrl).toHaveBeenCalledWith(
      user.id,
      user.stripe_customer_id,
      20,
      'web',
      null,
      null,
      expect.anything(),
      undefined
    );
  });
});
