import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import Stripe from 'stripe';
import type { Organization, User } from '@kilocode/db/schema';
import { organizations } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter, type CallerForRouterOptions } from '@/routers/router-test-caller';
import { organizationBillingDetailsRouter } from './organization-billing-details-router';

const testRouter = createTRPCRouter({
  organizations: createTRPCRouter({ billingDetails: organizationBillingDetailsRouter }),
});
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);

jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  const client = {
    customers: {
      retrieve: jest.fn(),
      update: jest.fn(),
      listTaxIds: jest.fn(),
      createTaxId: jest.fn(),
      retrieveTaxId: jest.fn(),
      deleteTaxId: jest.fn(),
    },
  };
  return { client, getStripeClient: async () => client };
});

const { client } = jest.requireMock<{ client: Stripe }>('@kilocode/web-shared/lib/stripe-client');

const billingAddress = {
  line1: '1 Main St',
  line2: '',
  city: 'Springfield',
  state: 'CA',
  postal_code: '90210',
  country: 'US',
};

function customer(id: string, overrides: Partial<Stripe.Customer> = {}): Stripe.Customer {
  const resource: Partial<Stripe.Customer> & { id: string; object: 'customer' } = {
    id,
    object: 'customer',
    address: null,
    name: null,
    ...overrides,
  };
  return resource as Stripe.Customer;
}

function taxId(id: string, customerId: string, type = 'eu_vat', value = 'DE123456789') {
  const resource = {
    id,
    object: 'tax_id' as const,
    customer: customerId as string | Stripe.Customer | null,
    type,
    value,
  };
  return resource as Stripe.TaxId;
}

describe('organization billing details router', () => {
  let owner: User;
  let billingManager: User;
  let member: User;
  let parentOwner: User;
  let organization: Organization;
  let parent: Organization;
  let child: Organization;
  let otherOrganization: Organization;

  const organizationCustomerId = 'cus_billing_details_org';
  const childCustomerId = 'cus_billing_details_child';
  const otherCustomerId = 'cus_billing_details_other';

  beforeAll(async () => {
    owner = await insertTestUser();
    billingManager = await insertTestUser();
    member = await insertTestUser();
    parentOwner = await insertTestUser();
    organization = await createTestOrganization('Billing details org', owner.id, 0);
    parent = await createTestOrganization('Billing details parent', parentOwner.id, 0);
    child = await createTestOrganization('Billing details child', owner.id, 0);
    otherOrganization = await createTestOrganization('Billing details other', owner.id, 0);

    await addUserToOrganization(organization.id, billingManager.id, 'billing_manager');
    await addUserToOrganization(organization.id, member.id, 'member');
    await db
      .update(organizations)
      .set({ stripe_customer_id: organizationCustomerId })
      .where(eq(organizations.id, organization.id));
    await db
      .update(organizations)
      .set({ stripe_customer_id: otherCustomerId })
      .where(eq(organizations.id, otherOrganization.id));
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id, stripe_customer_id: childCustomerId })
      .where(eq(organizations.id, child.id));
  });

  afterAll(async () => {
    await db.delete(organizations).where(eq(organizations.id, otherOrganization.id));
    await db.delete(organizations).where(eq(organizations.id, child.id));
    await db.delete(organizations).where(eq(organizations.id, parent.id));
    await db.delete(organizations).where(eq(organizations.id, organization.id));
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns the customer name, address, and tax IDs to a billing manager', async () => {
    jest.mocked(client.customers.retrieve).mockResolvedValue(
      customer(organizationCustomerId, {
        name: 'Acme Inc',
        address: {
          line1: '1 Main St',
          line2: null,
          city: 'Springfield',
          state: 'CA',
          postal_code: '90210',
          country: 'US',
        },
      }) as never
    );
    jest.mocked(client.customers.listTaxIds).mockResolvedValue({
      object: 'list',
      url: '/v1/customers/cus_billing_details_org/tax_ids',
      has_more: false,
      data: [taxId('txi_org', organizationCustomerId)],
    } as never);

    const caller = await createCallerForUser(billingManager.id);
    const result = await caller.organizations.billingDetails.get({
      organizationId: organization.id,
    });

    expect(result).toEqual({
      name: 'Acme Inc',
      address: {
        line1: '1 Main St',
        line2: null,
        city: 'Springfield',
        state: 'CA',
        postal_code: '90210',
        country: 'US',
      },
      taxIds: [{ id: 'txi_org', type: 'eu_vat', value: 'DE123456789' }],
    });
    expect(client.customers.listTaxIds).toHaveBeenCalledWith(organizationCustomerId, {
      limit: 5,
    });
  });

  it('dispatches tax ID retrieval concurrently with the customer retrieval', async () => {
    let resolveRetrieve!: (value: Stripe.Customer) => void;
    let markRetrieveCalled!: () => void;
    const retrieveCalled = new Promise<void>(resolve => {
      markRetrieveCalled = resolve;
    });
    jest.mocked(client.customers.retrieve).mockImplementation(() => {
      markRetrieveCalled();
      return new Promise<Stripe.Customer>(resolve => {
        resolveRetrieve = resolve;
      }) as never;
    });
    jest.mocked(client.customers.listTaxIds).mockResolvedValue({
      object: 'list',
      url: '/v1/customers/cus_billing_details_org/tax_ids',
      has_more: false,
      data: [taxId('txi_org', organizationCustomerId)],
    } as never);

    const caller = await createCallerForUser(owner.id);
    const pending = caller.organizations.billingDetails.get({
      organizationId: organization.id,
    });

    await retrieveCalled;
    expect(client.customers.listTaxIds).toHaveBeenCalledWith(organizationCustomerId, {
      limit: 5,
    });

    resolveRetrieve(customer(organizationCustomerId, { name: 'Acme Inc' }));
    await expect(pending).resolves.toMatchObject({
      name: 'Acme Inc',
      taxIds: [{ id: 'txi_org', type: 'eu_vat', value: 'DE123456789' }],
    });
  });

  it('returns NOT_FOUND for a deleted customer even if tax ID retrieval fails', async () => {
    jest.mocked(client.customers.retrieve).mockResolvedValue({
      id: organizationCustomerId,
      object: 'customer',
      deleted: true,
    } as never);
    jest.mocked(client.customers.listTaxIds).mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        message: 'Tax ID lookups are not allowed',
      })
    );

    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.billingDetails.get({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Stripe customer not found' });
    expect(client.customers.listTaxIds).toHaveBeenCalledWith(organizationCustomerId, {
      limit: 5,
    });
  });

  it('prefers a customer retrieval error over a concurrent tax ID retrieval error', async () => {
    jest.mocked(client.customers.retrieve).mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        message: 'Customer lookup failed',
      })
    );
    jest.mocked(client.customers.listTaxIds).mockRejectedValue(new Error('Tax ID lookup failed'));

    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.billingDetails.get({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Customer lookup failed' });
  });

  it('maps a failed tax ID retrieval for an active customer to BAD_REQUEST', async () => {
    jest
      .mocked(client.customers.retrieve)
      .mockResolvedValue(customer(organizationCustomerId, { name: 'Acme Inc' }) as never);
    jest.mocked(client.customers.listTaxIds).mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        message: 'Tax ID lookups are not allowed',
      })
    );

    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.billingDetails.get({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Tax ID lookups are not allowed' });
  });

  it('rejects an ordinary member', async () => {
    const caller = await createCallerForUser(member.id);

    await expect(
      caller.organizations.billingDetails.get({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(client.customers.retrieve).not.toHaveBeenCalled();
  });

  it('lets an inherited parent owner read, add, and delete tax IDs on a child org', async () => {
    jest
      .mocked(client.customers.retrieve)
      .mockResolvedValue(customer(childCustomerId, { name: 'Child Org' }) as never);
    jest.mocked(client.customers.listTaxIds).mockResolvedValue({
      object: 'list',
      url: '/v1/customers/cus_billing_details_child/tax_ids',
      has_more: false,
      data: [],
    } as never);
    jest
      .mocked(client.customers.createTaxId)
      .mockResolvedValue(taxId('txi_child', childCustomerId) as never);
    jest
      .mocked(client.customers.retrieveTaxId)
      .mockResolvedValue(taxId('txi_child', childCustomerId) as never);

    const caller = await createCallerForUser(parentOwner.id);

    await expect(
      caller.organizations.billingDetails.get({ organizationId: child.id })
    ).resolves.toMatchObject({ name: 'Child Org', taxIds: [] });

    await expect(
      caller.organizations.billingDetails.addTaxId({
        organizationId: child.id,
        type: 'eu_vat',
        value: 'DE123456789',
      })
    ).resolves.toEqual({ id: 'txi_child', type: 'eu_vat', value: 'DE123456789' });

    await expect(
      caller.organizations.billingDetails.deleteTaxId({
        organizationId: child.id,
        taxId: 'txi_child',
      })
    ).resolves.toEqual({ id: 'txi_child' });
    expect(client.customers.retrieveTaxId).toHaveBeenCalledWith(childCustomerId, 'txi_child');
    expect(client.customers.deleteTaxId).toHaveBeenCalledWith(childCustomerId, 'txi_child');
  });

  it('updates the customer legal name and address', async () => {
    jest.mocked(client.customers.update).mockResolvedValue(
      customer(organizationCustomerId, {
        name: 'Acme Holdings Inc',
        address: billingAddress,
      }) as never
    );

    const caller = await createCallerForUser(owner.id);
    await expect(
      caller.organizations.billingDetails.updateCustomer({
        organizationId: organization.id,
        name: 'Acme Holdings Inc',
        address: billingAddress,
      })
    ).resolves.toEqual({ name: 'Acme Holdings Inc', address: billingAddress });

    expect(client.customers.update).toHaveBeenCalledWith(organizationCustomerId, {
      name: 'Acme Holdings Inc',
      address: billingAddress,
    });
  });

  it('refuses to delete a tax ID that belongs to another customer', async () => {
    jest.mocked(client.customers.retrieveTaxId).mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        code: 'resource_missing',
        message: 'No such tax id: txi_other',
      })
    );

    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.billingDetails.deleteTaxId({
        organizationId: organization.id,
        taxId: 'txi_other',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(client.customers.retrieveTaxId).toHaveBeenCalledWith(
      organizationCustomerId,
      'txi_other'
    );
    expect(client.customers.deleteTaxId).not.toHaveBeenCalled();
  });

  it('maps a failed tax ID lookup to BAD_REQUEST', async () => {
    jest.mocked(client.customers.retrieveTaxId).mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        message: 'Tax ID lookups are not allowed',
      })
    );

    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.billingDetails.deleteTaxId({
        organizationId: organization.id,
        taxId: 'txi_org',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Tax ID lookups are not allowed' });
    expect(client.customers.deleteTaxId).not.toHaveBeenCalled();
  });

  it('maps Stripe invalid-request failures to BAD_REQUEST', async () => {
    jest.mocked(client.customers.listTaxIds).mockResolvedValue({
      object: 'list',
      url: '/v1/customers/cus_billing_details_org/tax_ids',
      has_more: false,
      data: [],
    } as never);
    jest.mocked(client.customers.createTaxId).mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        message: 'Invalid tax ID',
      })
    );

    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.billingDetails.addTaxId({
        organizationId: organization.id,
        type: 'eu_vat',
        value: 'not-a-tax-id',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Invalid tax ID' });
  });

  it('enforces the five-tax-ID limit', async () => {
    jest.mocked(client.customers.listTaxIds).mockResolvedValue({
      object: 'list',
      url: '/v1/customers/cus_billing_details_org/tax_ids',
      has_more: false,
      data: Array.from({ length: 5 }, (_, index) => taxId(`txi_${index}`, organizationCustomerId)),
    } as never);

    const caller = await createCallerForUser(owner.id);

    await expect(
      caller.organizations.billingDetails.addTaxId({
        organizationId: organization.id,
        type: 'eu_vat',
        value: 'DE123456789',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(client.customers.createTaxId).not.toHaveBeenCalled();
  });
});
