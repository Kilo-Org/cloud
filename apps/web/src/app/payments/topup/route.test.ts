import { NextRequest } from 'next/server';
import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { decideCheckoutCharge } from '@kilocode/web-shared/lib/bouncer/charge-gate';
import { getStripeTopUpCheckoutUrl } from '@/lib/stripe';
import { getOrCreateStripeCustomerIdForOrganization } from '@/lib/organizations/organization-billing';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/user/server');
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

const CHECKOUT_URL = 'https://checkout.example.test/session';

function postTopUp(organizationId: string): Promise<Response> {
  return POST(
    new NextRequest(`http://localhost/payments/topup?amount=20&organization-id=${organizationId}`, {
      method: 'POST',
    })
  );
}

function postPersonalTopUp(query = ''): Promise<Response> {
  return POST(
    new NextRequest(`https://app.example.test/payments/topup?amount=20${query}`, {
      method: 'POST',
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
    expect(mockedCheckoutUrl).toHaveBeenCalledWith(
      user.id,
      user.stripe_customer_id,
      20,
      'web',
      null,
      null,
      expect.anything()
    );
  });
});
