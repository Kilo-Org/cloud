import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import type * as StripeClient from '@kilocode/web-shared/lib/stripe-client';

const dbSelectMock = jest.fn<() => unknown>();
const getStripeClientMock = jest.fn<() => Promise<unknown>>();
const getOrganizationPaymentTrustMetadataMock =
  jest.fn<(organizationId: string) => Promise<{ rootOrganizationId: string }>>();
const retrieveMock = jest.fn<(id: string) => Promise<unknown>>();
const updateMock = jest.fn<(id: string, params: unknown) => Promise<unknown>>();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: () => dbSelectMock() },
  closeAllDrizzleConnections: jest.fn(),
}));

jest.mock('@kilocode/db/schema', () => ({
  organizations: {
    id: 'organizations.id',
    stripe_customer_id: 'organizations.stripe_customer_id',
    deleted_at: 'organizations.deleted_at',
  },
}));

jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  const actual = jest.requireActual<typeof StripeClient>('@kilocode/web-shared/lib/stripe-client');
  return {
    ...actual,
    getStripeClient: () => getStripeClientMock(),
  };
});

jest.mock('@/lib/organizations/organization-billing', () => ({
  getOrganizationPaymentTrustMetadata: (organizationId: string) =>
    getOrganizationPaymentTrustMetadataMock(organizationId),
}));

let backfill: (options: { execute: boolean; batchSize: number }) => Promise<void>;

async function loadBackfill() {
  ({ backfill } = await import('./d2026-12-02_backfill-organization-stripe-trust-metadata'));
}

function setPages(pages: Array<Array<{ organizationId: string; stripeCustomerId: string }>>) {
  let call = 0;
  dbSelectMock.mockImplementation(() => ({
    from: () => ({
      where: () => ({
        orderBy: () => ({
          limit: () => Promise.resolve(pages[call++] ?? []),
        }),
      }),
    }),
  }));
}

describe('organization stripe trust metadata backfill', () => {
  beforeEach(async () => {
    dbSelectMock.mockReset();
    getStripeClientMock.mockReset().mockResolvedValue({
      customers: { retrieve: retrieveMock, update: updateMock },
    });
    getOrganizationPaymentTrustMetadataMock.mockReset();
    retrieveMock.mockReset();
    updateMock.mockReset().mockResolvedValue({});
    process.exitCode = undefined;
    await loadBackfill();
  });

  test('skips customers that already match every canonical trust metadata entry', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    setPages([[{ organizationId: 'org_1', stripeCustomerId: 'cus_1' }]]);
    getOrganizationPaymentTrustMetadataMock.mockResolvedValue({
      rootOrganizationId: 'root_1',
    });
    retrieveMock.mockResolvedValue({
      id: 'cus_1',
      metadata: { organizationId: 'org_1', rootOrganizationId: 'root_1' },
    });

    await backfill({ execute: true, batchSize: 50 });

    expect(getOrganizationPaymentTrustMetadataMock).toHaveBeenCalledWith('org_1');
    expect(updateMock).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith('Already current: 1');
  });

  test('updates stale customers using the canonical trust metadata object', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    setPages([[{ organizationId: 'org_1', stripeCustomerId: 'cus_1' }]]);
    getOrganizationPaymentTrustMetadataMock.mockResolvedValue({
      rootOrganizationId: 'root_1',
    });
    retrieveMock.mockResolvedValue({ id: 'cus_1', metadata: { organizationId: 'org_1' } });

    await backfill({ execute: true, batchSize: 50 });

    expect(updateMock).toHaveBeenCalledWith('cus_1', {
      metadata: { rootOrganizationId: 'root_1' },
    });
    expect(logSpy).toHaveBeenCalledWith('Updating cus_1: rootOrganizationId=root_1');
    expect(logSpy).toHaveBeenCalledWith('Updated: 1');
  });

  test('reports changes without updating in dry-run mode', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    setPages([[{ organizationId: 'org_1', stripeCustomerId: 'cus_1' }]]);
    getOrganizationPaymentTrustMetadataMock.mockResolvedValue({
      rootOrganizationId: 'root_1',
    });
    retrieveMock.mockResolvedValue({ id: 'cus_1', metadata: { organizationId: 'org_1' } });

    await backfill({ execute: false, batchSize: 50 });

    expect(updateMock).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith('Would update cus_1: rootOrganizationId=root_1');
    expect(logSpy).toHaveBeenCalledWith('Would update: 1');
  });

  test('records errors that are not missing-customer errors', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    setPages([[{ organizationId: 'org_1', stripeCustomerId: 'cus_error' }]]);
    retrieveMock.mockRejectedValue(new Error('No such customer: cus_error'));

    await backfill({ execute: true, batchSize: 50 });

    expect(logSpy).toHaveBeenCalledWith('Customer missing in Stripe: 0');
    expect(logSpy).toHaveBeenCalledWith('Failed: 1');
    expect(errorSpy).toHaveBeenCalledWith('✗ Failed cus_error: No such customer: cus_error');
    expect(process.exitCode).toBe(1);
  });

  test('counts deleted and missing Stripe customers without failing', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    setPages([
      [
        { organizationId: 'org_1', stripeCustomerId: 'cus_deleted' },
        { organizationId: 'org_2', stripeCustomerId: 'cus_missing' },
        { organizationId: 'org_3', stripeCustomerId: 'cus_missing_structured' },
      ],
    ]);
    getOrganizationPaymentTrustMetadataMock.mockResolvedValue({
      rootOrganizationId: 'root_1',
    });
    retrieveMock.mockImplementation(async (id: string) => {
      if (id === 'cus_deleted') return { id, deleted: true };
      if (id === 'cus_missing_structured') {
        throw { type: 'StripeInvalidRequestError', code: 'resource_missing', message: 'Absent' };
      }
      throw { type: 'StripeInvalidRequestError', message: 'No such customer: cus_missing' };
    });

    await backfill({ execute: true, batchSize: 50 });

    expect(updateMock).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith('Customer missing in Stripe: 3');
    expect(logSpy).toHaveBeenCalledWith('Failed: 0');
    expect(process.exitCode).toBeUndefined();
  });
});
