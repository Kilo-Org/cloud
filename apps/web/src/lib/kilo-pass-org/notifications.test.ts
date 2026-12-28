import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

type SendEmailResult = { sent: true } | { sent: false; reason?: string };
const mockSendEmail =
  jest.fn<
    (
      email: string,
      options: { organizationId: string; organizationName: string }
    ) => Promise<SendEmailResult>
  >();
const mockCaptureException = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('@kilocode/web-shared/lib/email', () => ({
  sendKiloPassOrgBlockedEmail: mockSendEmail,
}));

type DeliveryRow = {
  deliveryId: string;
  recipientUserId: string;
  email: string;
  organizationId: string;
  organizationName: string;
};

type OutcomeUpdate = {
  values: Record<string, unknown>;
};

let deliveries: DeliveryRow[] = [];
let claimedIds: string[] = [];
let outcomeUpdates: OutcomeUpdate[] = [];
let deleteCallCount = 0;
let failingUpdateStatuses = new Set<string>();
let claimSql = '';
const dialect = new PgDialect();

function makeDelivery(index: number): DeliveryRow {
  return {
    deliveryId: `delivery-${index}`,
    recipientUserId: `user-${index}`,
    email: `user${index}@example.com`,
    organizationId: 'org-1',
    organizationName: 'Test Org',
  };
}

const deliverySelectChain = {
  from: () => deliverySelectChain,
  innerJoin: () => deliverySelectChain,
  where: async () => deliveries,
};

const database = {
  execute: async (statement: SQL) => {
    claimSql = dialect.sqlToQuery(statement).sql;
    return { rows: claimedIds.map(id => ({ id })) };
  },
  select: () => deliverySelectChain,
  update: () => ({
    set: (values: Record<string, unknown>) => ({
      where: async () => {
        outcomeUpdates.push({ values });
        const status = values.status;
        if (typeof status === 'string' && failingUpdateStatuses.has(status)) {
          throw new Error(`failed to update deliveries to ${status}`);
        }
      },
    }),
  }),
  delete: () => ({
    where: async () => {
      deleteCallCount++;
    },
  }),
};

async function dispatch() {
  // The jest.mock factories read bindings that initialize after a static import
  // would evaluate the module, so load it lazily.
  const { dispatchOrganizationPassBlockedNotifications } = await import('./notifications');
  return dispatchOrganizationPassBlockedNotifications(
    database as unknown as Parameters<typeof dispatchOrganizationPassBlockedNotifications>[0]
  );
}

describe('dispatchOrganizationPassBlockedNotifications', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    deliveries = [];
    claimedIds = [];
    outcomeUpdates = [];
    deleteCallCount = 0;
    failingUpdateStatuses = new Set();
    claimSql = '';
  });

  test('claims eligible deliveries atomically with lease and attempt accounting', async () => {
    deliveries = [makeDelivery(0)];
    claimedIds = ['delivery-0'];
    mockSendEmail.mockResolvedValue({ sent: true });

    await expect(dispatch()).resolves.toEqual({ examined: 1, sent: 1, failed: 0 });

    const setClause = /\bset\b([\s\S]*?)\bwhere\b/i.exec(claimSql)?.[1] ?? '';
    expect(setClause).toMatch(/status/i);
    expect(setClause).toMatch(/lease_expires_at/i);
    expect(setClause).toMatch(/attempt_count[\s\S]*\+\s*1/i);
    expect(claimSql).toMatch(/for update skip locked/i);
    expect(claimSql).toMatch(/returning/i);
  });

  test('bounds send concurrency and batches sent delivery updates', async () => {
    deliveries = Array.from({ length: 25 }, (_, index) => makeDelivery(index));
    claimedIds = deliveries.map(delivery => delivery.deliveryId);
    let activeSends = 0;
    let maxActiveSends = 0;
    mockSendEmail.mockImplementation(async () => {
      activeSends++;
      maxActiveSends = Math.max(maxActiveSends, activeSends);
      await new Promise(resolve => setTimeout(resolve, 2));
      activeSends--;
      return { sent: true };
    });

    await expect(dispatch()).resolves.toEqual({ examined: 25, sent: 25, failed: 0 });

    expect(maxActiveSends).toBe(10);
    expect(outcomeUpdates).toHaveLength(1);
    expect(outcomeUpdates[0]?.values).toMatchObject({
      status: 'sent',
      lease_expires_at: null,
    });
  });

  test('batches mixed outcomes by status and isolates per-delivery failures', async () => {
    const mixedDeliveries = Array.from({ length: 6 }, (_, index) => makeDelivery(index));
    deliveries = mixedDeliveries;
    claimedIds = mixedDeliveries.map(delivery => delivery.deliveryId);
    mockSendEmail.mockImplementation(async email => {
      if (email.includes('user0') || email.includes('user1')) return { sent: true };
      if (email.includes('user2') || email.includes('user3')) {
        return { sent: false, reason: 'provider_not_configured' };
      }
      throw new Error('provider timeout');
    });

    await expect(dispatch()).resolves.toEqual({ examined: 6, sent: 2, failed: 4 });

    expect(outcomeUpdates.map(update => update.values.status)).toEqual([
      'sent',
      'failed',
      'pending',
    ]);
    expect(mockCaptureException).toHaveBeenCalledTimes(2);
    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { source: 'kilo-pass-org-blocked-notification' },
      extra: {
        deliveryId: expect.any(String),
        organizationId: 'org-1',
        recipientUserId: expect.any(String),
      },
    });
  });

  test('deletes claimed deliveries that are no longer authorized', async () => {
    const authorized = makeDelivery(1);
    deliveries = [authorized];
    claimedIds = ['delivery-0', authorized.deliveryId];
    mockSendEmail.mockResolvedValue({ sent: true });

    await expect(dispatch()).resolves.toEqual({ examined: 2, sent: 1, failed: 0 });

    expect(deleteCallCount).toBe(1);
  });

  test('counts failed sent updates and still persists other outcome resets', async () => {
    const mixedDeliveries = Array.from({ length: 4 }, (_, index) => makeDelivery(index));
    deliveries = mixedDeliveries;
    claimedIds = mixedDeliveries.map(delivery => delivery.deliveryId);
    failingUpdateStatuses.add('sent');
    mockSendEmail.mockImplementation(async email => {
      if (email.includes('user0') || email.includes('user1')) return { sent: true };
      if (email.includes('user2')) return { sent: false, reason: 'provider_not_configured' };
      throw new Error('provider timeout');
    });

    await expect(dispatch()).resolves.toEqual({ examined: 4, sent: 0, failed: 4 });

    expect(outcomeUpdates.map(update => update.values.status)).toEqual([
      'sent',
      'failed',
      'pending',
    ]);
    expect(mockCaptureException).toHaveBeenCalledTimes(2);
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'failed to update deliveries to sent' }),
      expect.objectContaining({
        tags: { source: 'kilo-pass-org-blocked-notification', failure: 'claim-reset' },
      })
    );
  });

  test('captures claim reset update errors without throwing', async () => {
    const mixedDeliveries = [makeDelivery(0), makeDelivery(1)];
    deliveries = mixedDeliveries;
    claimedIds = mixedDeliveries.map(delivery => delivery.deliveryId);
    failingUpdateStatuses.add('failed');
    failingUpdateStatuses.add('pending');
    mockSendEmail.mockImplementation(async email => {
      if (email.includes('user0')) return { sent: false, reason: 'provider_not_configured' };
      throw new Error('provider timeout');
    });

    await expect(dispatch()).resolves.toEqual({ examined: 2, sent: 0, failed: 2 });

    expect(outcomeUpdates.map(update => update.values.status)).toEqual(['failed', 'pending']);
    expect(mockCaptureException).toHaveBeenCalledTimes(3);
  });
});
