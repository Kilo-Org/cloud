import { describe, test, expect, beforeEach, jest } from '@jest/globals';

const dbSelectMock = jest.fn<() => unknown>();
const getStripeClientMock = jest.fn<() => Promise<unknown>>();
const getOrganizationPaymentTrustMetadataMock =
  jest.fn<(organizationId: string) => Promise<Record<string, string>>>();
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

jest.mock('@kilocode/web-shared/lib/stripe-client', () => ({
  getStripeClient: () => getStripeClientMock(),
}));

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
      payerFamilyRootOrganizationId: 'root_1',
    });
    retrieveMock.mockResolvedValue({
      id: 'cus_1',
      metadata: { organizationId: 'org_1', payerFamilyRootOrganizationId: 'root_1' },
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
      payerFamilyRootOrganizationId: 'root_1',
    });
    retrieveMock.mockResolvedValue({ id: 'cus_1', metadata: { organizationId: 'org_1' } });

    await backfill({ execute: true, batchSize: 50 });

    expect(updateMock).toHaveBeenCalledWith('cus_1', {
      metadata: { payerFamilyRootOrganizationId: 'root_1' },
    });
    expect(logSpy).toHaveBeenCalledWith('Updating cus_1: payerFamilyRootOrganizationId=root_1');
    expect(logSpy).toHaveBeenCalledWith('Updated: 1');
  });

  test('reports changes without updating in dry-run mode', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    setPages([[{ organizationId: 'org_1', stripeCustomerId: 'cus_1' }]]);
    getOrganizationPaymentTrustMetadataMock.mockResolvedValue({
      payerFamilyRootOrganizationId: 'root_1',
    });
    retrieveMock.mockResolvedValue({ id: 'cus_1', metadata: { organizationId: 'org_1' } });

    await backfill({ execute: false, batchSize: 50 });

    expect(updateMock).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith('Would update cus_1: payerFamilyRootOrganizationId=root_1');
    expect(logSpy).toHaveBeenCalledWith('Would update: 1');
  });

  test('counts deleted and missing Stripe customers without failing', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    setPages([
      [
        { organizationId: 'org_1', stripeCustomerId: 'cus_deleted' },
        { organizationId: 'org_2', stripeCustomerId: 'cus_missing' },
      ],
    ]);
    getOrganizationPaymentTrustMetadataMock.mockResolvedValue({
      payerFamilyRootOrganizationId: 'root_1',
    });
    retrieveMock.mockImplementation(async (id: string) => {
      if (id === 'cus_deleted') return { id, deleted: true };
      throw new Error('No such customer: cus_missing');
    });

    await backfill({ execute: true, batchSize: 50 });

    expect(updateMock).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith('Customer missing in Stripe: 2');
    expect(logSpy).toHaveBeenCalledWith('Failed: 0');
    expect(process.exitCode).toBeUndefined();
  });
});
