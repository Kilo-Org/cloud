import { credit_transactions as creditTransactionsTable, organizations } from '@kilocode/db/schema';
import {
  processOrganizationExpirations,
  processOrganizationExpirationsBatch,
  fetchExpiringTransactionsForOrganization,
} from './creditExpiration';
import { db, pool } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';

async function createTestOrg(
  ownerId: string,
  overrides: Partial<typeof organizations.$inferInsert> = {}
) {
  const org = await createOrganization(`test-org-${randomUUID().slice(0, 8)}`, ownerId);
  if (Object.keys(overrides).length > 0) {
    await db.update(organizations).set(overrides).where(eq(organizations.id, org.id));
  }
  return await db.query.organizations.findFirst({ where: eq(organizations.id, org.id) });
}

describe('fetchExpiringTransactionsForOrganization', () => {
  let ownerId: string;
  let orgId: string;

  beforeAll(async () => {
    const owner = await insertTestUser({
      google_user_email: `fetch-exp-org-${Date.now()}@example.com`,
    });
    ownerId = owner.id;
  });

  beforeEach(async () => {
    const org = await createTestOrg(ownerId);
    orgId = org!.id;
  });

  afterEach(async () => {
    await db
      .delete(creditTransactionsTable)
      .where(eq(creditTransactionsTable.organization_id, orgId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
  });

  it('returns transactions with expiry dates for the org', async () => {
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      amount_microdollars: 5_000_000,
      is_free: true,
      expiry_date: '2024-02-01T00:00:00Z',
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
      description: 'Expiring org credits',
    });

    const result = await fetchExpiringTransactionsForOrganization(orgId);
    expect(result).toHaveLength(1);
    expect(result[0].amount_microdollars).toBe(5_000_000);
    expect(new Date(result[0].expiry_date!).toISOString()).toBe('2024-02-01T00:00:00.000Z');
  });

  it.each([
    { category: 'credits_expired', matchesOrganization: true, closed: true },
    { category: 'accounting_adjustment', matchesOrganization: true, closed: false },
    { category: 'orb_credit_expired', matchesOrganization: true, closed: true },
    { category: 'orb_credit_voided', matchesOrganization: true, closed: true },
    { category: null, matchesOrganization: true, closed: false },
    { category: 'credits_expired', matchesOrganization: false, closed: false },
  ])(
    'matches expiration organization and category ($category, organization match: $matchesOrganization)',
    async ({ category, matchesOrganization, closed }) => {
      const otherOrg = matchesOrganization ? null : await createTestOrg(ownerId);
      if (!matchesOrganization && !otherOrg) throw new Error('Expected another organization');
      const originalId = randomUUID();
      try {
        await db.insert(creditTransactionsTable).values([
          {
            id: originalId,
            kilo_user_id: ownerId,
            organization_id: orgId,
            amount_microdollars: 5_000_000,
            is_free: true,
            expiry_date: '2024-01-10T00:00:00Z',
            expiration_baseline_microdollars_used: 0,
            original_baseline_microdollars_used: 0,
          },
          {
            kilo_user_id: ownerId,
            organization_id: otherOrg?.id ?? orgId,
            amount_microdollars: -5_000_000,
            is_free: true,
            credit_category: category,
            original_transaction_id: originalId,
            original_baseline_microdollars_used: 0,
          },
        ]);
        const result = await fetchExpiringTransactionsForOrganization(orgId);
        expect(result.map(transaction => transaction.id)).toEqual(closed ? [] : [originalId]);
      } finally {
        if (otherOrg) {
          await db
            .delete(creditTransactionsTable)
            .where(eq(creditTransactionsTable.organization_id, otherOrg.id));
          await db.delete(organizations).where(eq(organizations.id, otherOrg.id));
        }
      }
    }
  );

  it('does not return transactions without expiry dates', async () => {
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      amount_microdollars: 5_000_000,
      is_free: true,
      expiry_date: null,
      original_baseline_microdollars_used: 0,
      description: 'Non-expiring credits',
    });

    const result = await fetchExpiringTransactionsForOrganization(orgId);
    expect(result).toHaveLength(0);
  });

  it('does not return transactions from other orgs', async () => {
    const otherOrg = await createTestOrg(ownerId);
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: otherOrg!.id,
      amount_microdollars: 5_000_000,
      is_free: true,
      expiry_date: '2024-02-01T00:00:00Z',
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
      description: 'Other org credits',
    });

    const result = await fetchExpiringTransactionsForOrganization(orgId);
    expect(result).toHaveLength(0);

    // cleanup
    await db
      .delete(creditTransactionsTable)
      .where(eq(creditTransactionsTable.organization_id, otherOrg!.id));
    await db.delete(organizations).where(eq(organizations.id, otherOrg!.id));
  });

  it('returns empty when org has no expiring transactions', async () => {
    const result = await fetchExpiringTransactionsForOrganization(orgId);
    expect(result).toHaveLength(0);
  });
});

describe('processOrganizationExpirations', () => {
  let ownerId: string;
  let orgId: string;

  beforeAll(async () => {
    const owner = await insertTestUser({
      google_user_email: `proc-exp-org-${Date.now()}@example.com`,
    });
    ownerId = owner.id;
  });

  beforeEach(async () => {
    const org = await createTestOrg(ownerId, {
      total_microdollars_acquired: 10_000_000,
      microdollars_used: 3_000_000,
      microdollars_balance: 7_000_000,
      next_credit_expiration_at: '2024-01-10T00:00:00Z',
    });
    orgId = org!.id;
  });

  afterEach(async () => {
    await db
      .delete(creditTransactionsTable)
      .where(eq(creditTransactionsTable.organization_id, orgId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
  });

  it('creates expiration transaction and updates org columns', async () => {
    const txnId = randomUUID();
    await db.insert(creditTransactionsTable).values({
      id: txnId,
      kilo_user_id: ownerId,
      organization_id: orgId,
      amount_microdollars: 10_000_000,
      is_free: true,
      expiry_date: '2024-01-10T00:00:00Z',
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
      description: 'Expiring credits',
    });

    const result = await processOrganizationExpirations(orgId, new Date('2024-01-15T00:00:00Z'));

    expect(result).not.toBeNull();
    // total_acquired should decrease by the expired amount (10M - 3M used = 7M expired)
    expect(result!.total_microdollars_acquired).toBe(10_000_000 - 7_000_000);

    // Verify expiration transaction in DB
    const expirations = await db
      .select()
      .from(creditTransactionsTable)
      .where(eq(creditTransactionsTable.credit_category, 'credits_expired'));
    expect(expirations).toHaveLength(1);
    expect(expirations[0].amount_microdollars).toBe(-7_000_000);
    expect(expirations[0].original_transaction_id).toBe(txnId);
    expect(expirations[0].organization_id).toBe(orgId);
    expect(expirations[0].kilo_user_id).toBe('system');

    // Verify org columns updated
    const updatedOrg = await db.query.organizations.findFirst({
      where: eq(organizations.id, orgId),
    });
    expect(updatedOrg!.total_microdollars_acquired).toBe(3_000_000);
    expect(updatedOrg!.microdollars_balance).toBe(0); // 3M acquired - 3M used
    expect(updatedOrg!.next_credit_expiration_at).toBeNull();
  });

  it('expires against current persisted usage rather than a prior caller snapshot', async () => {
    const txnId = randomUUID();
    await db.insert(creditTransactionsTable).values({
      id: txnId,
      kilo_user_id: ownerId,
      organization_id: orgId,
      amount_microdollars: 10_000_000,
      is_free: true,
      expiry_date: '2024-01-10T00:00:00Z',
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
      description: 'Expiring credits',
    });

    await db
      .update(organizations)
      .set({ microdollars_used: 8_000_000, microdollars_balance: 2_000_000 })
      .where(eq(organizations.id, orgId));

    const now = new Date('2024-01-15T00:00:00Z');
    const result = await processOrganizationExpirations(orgId, now);

    expect(result).toEqual({
      microdollars_used: 8_000_000,
      total_microdollars_acquired: 8_000_000,
      next_credit_expiration_at: null,
    });

    const committed = await db
      .select()
      .from(creditTransactionsTable)
      .where(eq(creditTransactionsTable.credit_category, 'credits_expired'));
    expect(committed).toHaveLength(1);
    expect(committed[0].amount_microdollars).toBe(-2_000_000);
    expect(committed[0].original_baseline_microdollars_used).toBe(8_000_000);
    expect(committed[0].organization_id).toBe(orgId);

    const updatedOrg = await db.query.organizations.findFirst({
      where: eq(organizations.id, orgId),
    });
    expect(updatedOrg!.total_microdollars_acquired).toBe(8_000_000);
    expect(updatedOrg!.microdollars_balance).toBe(0);
    expect(updatedOrg!.next_credit_expiration_at).toBeNull();
  });

  it('updates next_credit_expiration_at to next unprocessed expiry', async () => {
    await db.insert(creditTransactionsTable).values([
      {
        kilo_user_id: ownerId,
        organization_id: orgId,
        amount_microdollars: 5_000_000,
        is_free: true,
        expiry_date: '2024-01-10T00:00:00Z',
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
        description: 'Expires first',
      },
      {
        kilo_user_id: ownerId,
        organization_id: orgId,
        amount_microdollars: 5_000_000,
        is_free: true,
        expiry_date: '2024-02-15T00:00:00Z',
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
        description: 'Expires later',
      },
    ]);

    await processOrganizationExpirations(orgId, new Date('2024-01-15T00:00:00Z'));

    const updatedOrg = await db.query.organizations.findFirst({
      where: eq(organizations.id, orgId),
    });
    expect(new Date(updatedOrg!.next_credit_expiration_at!).toISOString()).toBe(
      '2024-02-15T00:00:00.000Z'
    );
  });

  it('returns current state and corrects a stale hint when no expirations are due', async () => {
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      amount_microdollars: 10_000_000,
      is_free: true,
      expiry_date: '2024-03-01T00:00:00Z',
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
      description: 'Future expiry',
    });

    const result = await processOrganizationExpirations(orgId, new Date('2024-01-15T00:00:00Z'));

    expect(result.microdollars_used).toBe(3_000_000);
    expect(result.total_microdollars_acquired).toBe(10_000_000);
    expect(new Date(result.next_credit_expiration_at!).toISOString()).toBe(
      '2024-03-01T00:00:00.000Z'
    );
  });

  it('is idempotent — calling twice does not duplicate', async () => {
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      amount_microdollars: 10_000_000,
      is_free: true,
      expiry_date: '2024-01-10T00:00:00Z',
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
      description: 'Expiring credits',
    });

    const now = new Date('2024-01-15T00:00:00Z');

    const result1 = await processOrganizationExpirations(orgId, now);
    expect(result1).not.toBeNull();

    const result2 = await processOrganizationExpirations(orgId, now);
    expect(result2).toEqual(result1);

    const expirations = await db
      .select()
      .from(creditTransactionsTable)
      .where(eq(creditTransactionsTable.credit_category, 'credits_expired'));
    expect(expirations).toHaveLength(1);
  });

  it('treats a legacy closure row without an organization id as already closed', async () => {
    const originalId = randomUUID();
    await db.insert(creditTransactionsTable).values([
      {
        id: originalId,
        kilo_user_id: ownerId,
        organization_id: orgId,
        amount_microdollars: 10_000_000,
        is_free: true,
        expiry_date: '2024-01-10T00:00:00Z',
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
        description: 'Legacy expiring credits',
      },
      {
        kilo_user_id: 'system',
        organization_id: null,
        amount_microdollars: -7_000_000,
        is_free: true,
        credit_category: 'credits_expired',
        original_transaction_id: originalId,
        original_baseline_microdollars_used: 0,
      },
    ]);

    try {
      const result = await processOrganizationExpirations(orgId, new Date('2024-01-15T00:00:00Z'));

      expect(result.total_microdollars_acquired).toBe(10_000_000);
      expect(result.next_credit_expiration_at).toBeNull();
      const expirations = await db
        .select()
        .from(creditTransactionsTable)
        .where(eq(creditTransactionsTable.credit_category, 'credits_expired'));
      expect(expirations).toHaveLength(1);
      expect(expirations[0].original_transaction_id).toBe(originalId);
    } finally {
      await db
        .delete(creditTransactionsTable)
        .where(eq(creditTransactionsTable.original_transaction_id, originalId));
    }
  });

  it('returns the same committed state to concurrent callers without duplicate expirations', async () => {
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      amount_microdollars: 10_000_000,
      is_free: true,
      expiry_date: '2024-01-10T00:00:00Z',
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
      description: 'Expiring credits',
    });

    const now = new Date('2024-01-15T00:00:00Z');

    const [r1, r2] = await Promise.all([
      processOrganizationExpirations(orgId, now),
      processOrganizationExpirations(orgId, now),
    ]);

    expect(r1).toEqual(r2);
    expect(r1).toEqual({
      microdollars_used: 3_000_000,
      total_microdollars_acquired: 3_000_000,
      next_credit_expiration_at: null,
    });

    const expirations = await db
      .select()
      .from(creditTransactionsTable)
      .where(eq(creditTransactionsTable.credit_category, 'credits_expired'));
    expect(expirations).toHaveLength(1);
  });

  it('handles partial expiry correctly', async () => {
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      amount_microdollars: 10_000_000,
      is_free: true,
      expiry_date: '2024-01-10T00:00:00Z',
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
      description: 'Partial expiry',
    });
    await db
      .update(organizations)
      .set({ microdollars_used: 7_000_000, microdollars_balance: 3_000_000 })
      .where(eq(organizations.id, orgId));

    const result = await processOrganizationExpirations(orgId, new Date('2024-01-15T00:00:00Z'));

    expect(result).not.toBeNull();
    expect(result!.total_microdollars_acquired).toBe(10_000_000 - 3_000_000);

    const expirations = await db
      .select()
      .from(creditTransactionsTable)
      .where(eq(creditTransactionsTable.credit_category, 'credits_expired'));
    expect(expirations).toHaveLength(1);
    expect(expirations[0].amount_microdollars).toBe(-3_000_000);
  });

  it('creates zero-amount expiration and returns the refreshed pointer when credits are fully consumed', async () => {
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      amount_microdollars: 5_000_000,
      is_free: true,
      expiry_date: '2024-01-10T00:00:00Z',
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
      description: 'Fully consumed',
    });
    await db
      .update(organizations)
      .set({ microdollars_used: 8_000_000, microdollars_balance: 2_000_000 })
      .where(eq(organizations.id, orgId));

    const result = await processOrganizationExpirations(orgId, new Date('2024-01-15T00:00:00Z'));

    expect(result).toEqual({
      total_microdollars_acquired: 10_000_000,
      microdollars_used: 8_000_000,
      next_credit_expiration_at: null,
    });
    const org = await db.query.organizations.findFirst({ where: eq(organizations.id, orgId) });
    expect(org).toMatchObject({
      total_microdollars_acquired: 10_000_000,
      microdollars_balance: 2_000_000,
      next_credit_expiration_at: null,
    });

    const expirations = await db
      .select()
      .from(creditTransactionsTable)
      .where(eq(creditTransactionsTable.credit_category, 'credits_expired'));
    expect(expirations).toHaveLength(1);
    expect(expirations[0].amount_microdollars).toBe(0);
  });
});

describe('processOrganizationExpirationsBatch', () => {
  let ownerId: string;
  const orgIds: string[] = [];

  beforeAll(async () => {
    const owner = await insertTestUser({
      google_user_email: `batch-exp-org-${Date.now()}@example.com`,
    });
    ownerId = owner.id;
  });

  afterEach(async () => {
    if (orgIds.length === 0) return;
    await db
      .delete(creditTransactionsTable)
      .where(inArray(creditTransactionsTable.organization_id, orgIds));
    await db.delete(organizations).where(inArray(organizations.id, orgIds));
    orgIds.length = 0;
  });

  async function insertOrganization(overrides: Partial<typeof organizations.$inferInsert>) {
    const org = await createTestOrg(ownerId, overrides);
    orgIds.push(org!.id);
    return org!;
  }

  it('ignores fully exhausted earlier lots when refreshing next_credit_expiration_at', async () => {
    const org = await insertOrganization({
      total_microdollars_acquired: 10_000_000,
      microdollars_used: 5_000_000,
      microdollars_balance: 5_000_000,
      next_credit_expiration_at: '2024-01-10T00:00:00Z',
    });
    await db.insert(creditTransactionsTable).values([
      {
        kilo_user_id: ownerId,
        organization_id: org.id,
        amount_microdollars: 5_000_000,
        consumed_microdollars: 5_000_000,
        is_free: true,
        expiry_date: '2024-02-01T00:00:00Z',
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
      },
      {
        kilo_user_id: ownerId,
        organization_id: org.id,
        amount_microdollars: 5_000_000,
        is_free: true,
        expiry_date: '2024-03-01T00:00:00Z',
        expiration_baseline_microdollars_used: 5_000_000,
        original_baseline_microdollars_used: 0,
      },
    ]);

    const result = await processOrganizationExpirationsBatch(
      [org],
      new Date('2024-01-15T00:00:00Z')
    );

    expect(new Date(result.get(org.id)!.next_credit_expiration_at ?? '').toISOString()).toBe(
      '2024-03-01T00:00:00.000Z'
    );
    const updatedOrg = await db.query.organizations.findFirst({
      where: eq(organizations.id, org.id),
    });
    expect(new Date(updatedOrg!.next_credit_expiration_at ?? '').toISOString()).toBe(
      '2024-03-01T00:00:00.000Z'
    );
  });

  it('processes multiple organizations and returns current state for every organization', async () => {
    const dueOrg = await insertOrganization({
      total_microdollars_acquired: 10_000_000,
      microdollars_used: 3_000_000,
      microdollars_balance: 7_000_000,
      next_credit_expiration_at: '2024-01-10T00:00:00Z',
    });
    const futureOrg = await insertOrganization({
      total_microdollars_acquired: 5_000_000,
      microdollars_balance: 5_000_000,
      next_credit_expiration_at: '2024-03-01T00:00:00Z',
    });
    await db.insert(creditTransactionsTable).values([
      {
        kilo_user_id: ownerId,
        organization_id: dueOrg.id,
        amount_microdollars: 10_000_000,
        is_free: true,
        expiry_date: '2024-01-10T00:00:00Z',
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
      },
      {
        kilo_user_id: ownerId,
        organization_id: futureOrg.id,
        amount_microdollars: 5_000_000,
        is_free: true,
        expiry_date: '2024-03-01T00:00:00Z',
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
      },
    ]);

    const result = await processOrganizationExpirationsBatch(
      [dueOrg, futureOrg],
      new Date('2024-01-15T00:00:00Z')
    );

    expect(result.get(dueOrg.id)).toEqual({
      microdollars_used: 3_000_000,
      total_microdollars_acquired: 3_000_000,
      next_credit_expiration_at: null,
    });
    expect(result.get(futureOrg.id)?.total_microdollars_acquired).toBe(5_000_000);
    expect(new Date(result.get(futureOrg.id)!.next_credit_expiration_at!).toISOString()).toBe(
      '2024-03-01T00:00:00.000Z'
    );
  });

  it('preserves baseline shifting independently for each organization', async () => {
    const firstOrg = await insertOrganization({
      total_microdollars_acquired: 10_000_000,
      microdollars_used: 3_000_000,
      microdollars_balance: 7_000_000,
      next_credit_expiration_at: '2024-01-10T00:00:00Z',
    });
    const secondOrg = await insertOrganization({
      total_microdollars_acquired: 8_000_000,
      microdollars_used: 0,
      microdollars_balance: 8_000_000,
      next_credit_expiration_at: '2024-01-10T00:00:00Z',
    });
    const futureTransactionId = randomUUID();
    await db.insert(creditTransactionsTable).values([
      {
        kilo_user_id: ownerId,
        organization_id: firstOrg.id,
        amount_microdollars: 5_000_000,
        is_free: true,
        expiry_date: '2024-01-10T00:00:00Z',
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
      },
      {
        id: futureTransactionId,
        kilo_user_id: ownerId,
        organization_id: firstOrg.id,
        amount_microdollars: 5_000_000,
        is_free: true,
        expiry_date: '2024-02-10T00:00:00Z',
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
      },
      {
        kilo_user_id: ownerId,
        organization_id: secondOrg.id,
        amount_microdollars: 8_000_000,
        is_free: true,
        expiry_date: '2024-01-10T00:00:00Z',
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
      },
    ]);

    await processOrganizationExpirationsBatch(
      [firstOrg, secondOrg],
      new Date('2024-01-15T00:00:00Z')
    );

    const futureTransaction = await db.query.credit_transactions.findFirst({
      where: eq(creditTransactionsTable.id, futureTransactionId),
    });
    expect(futureTransaction!.expiration_baseline_microdollars_used).toBe(3_000_000);
    const expirations = await db
      .select()
      .from(creditTransactionsTable)
      .where(eq(creditTransactionsTable.credit_category, 'credits_expired'));
    expect(expirations).toHaveLength(2);
    expect(expirations.map(transaction => transaction.organization_id).sort()).toEqual(
      [firstOrg.id, secondOrg.id].sort()
    );
  });

  it('is concurrent-safe, idempotent, and returns current persisted state', async () => {
    const org = await insertOrganization({
      total_microdollars_acquired: 10_000_000,
      microdollars_used: 3_000_000,
      microdollars_balance: 7_000_000,
      next_credit_expiration_at: '2024-01-10T00:00:00Z',
    });
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: org.id,
      amount_microdollars: 10_000_000,
      is_free: true,
      expiry_date: '2024-01-10T00:00:00Z',
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
    });
    const now = new Date('2024-01-15T00:00:00Z');

    const [first, concurrent] = await Promise.all([
      processOrganizationExpirationsBatch([org], now),
      processOrganizationExpirationsBatch([org], now),
    ]);
    const second = await processOrganizationExpirationsBatch([org], now);

    expect(concurrent).toEqual(first);
    expect(second).toEqual(first);
    const expirations = await db
      .select()
      .from(creditTransactionsTable)
      .where(eq(creditTransactionsTable.credit_category, 'credits_expired'));
    expect(expirations).toHaveLength(1);
  });

  it('clears a stale expiry hint when no open expiring transactions remain', async () => {
    const org = await insertOrganization({
      total_microdollars_acquired: 5_000_000,
      microdollars_balance: 5_000_000,
      next_credit_expiration_at: '2024-01-10T00:00:00Z',
    });

    const result = await processOrganizationExpirationsBatch(
      [org],
      new Date('2024-01-15T00:00:00Z')
    );

    expect(result.get(org.id)).toEqual({
      microdollars_used: 0,
      total_microdollars_acquired: 5_000_000,
      next_credit_expiration_at: null,
    });
  });

  it.each(['orb_credit_expired', 'orb_credit_voided'] as const)(
    'does not expire a lot already closed by %s',
    async closureCategory => {
      const org = await insertOrganization({
        total_microdollars_acquired: 5_000_000,
        microdollars_balance: 5_000_000,
        next_credit_expiration_at: '2024-01-10T00:00:00Z',
      });
      const closedLotId = randomUUID();
      await db.insert(creditTransactionsTable).values([
        {
          id: closedLotId,
          kilo_user_id: ownerId,
          organization_id: org.id,
          amount_microdollars: 5_000_000,
          is_free: true,
          expiry_date: '2024-01-10T00:00:00Z',
          expiration_baseline_microdollars_used: 0,
          original_baseline_microdollars_used: 0,
        },
        {
          kilo_user_id: ownerId,
          organization_id: org.id,
          amount_microdollars: -5_000_000,
          is_free: true,
          credit_category: closureCategory,
          original_transaction_id: closedLotId,
        },
        {
          kilo_user_id: ownerId,
          organization_id: org.id,
          amount_microdollars: 5_000_000,
          is_free: false,
        },
      ]);

      const result = await processOrganizationExpirationsBatch(
        [org],
        new Date('2024-01-15T00:00:00Z')
      );

      expect(result.get(org.id)).toEqual({
        microdollars_used: 0,
        total_microdollars_acquired: 5_000_000,
        next_credit_expiration_at: null,
      });
      const expirations = await db
        .select()
        .from(creditTransactionsTable)
        .where(
          and(
            eq(creditTransactionsTable.organization_id, org.id),
            eq(creditTransactionsTable.credit_category, 'credits_expired')
          )
        );
      expect(expirations).toHaveLength(0);
    }
  );

  it('retries with current usage when the caller snapshot loses an optimistic race', async () => {
    const staleOrg = await insertOrganization({
      total_microdollars_acquired: 10_000_000,
      microdollars_used: 0,
      microdollars_balance: 10_000_000,
      next_credit_expiration_at: '2024-01-10T00:00:00Z',
    });
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: staleOrg.id,
      amount_microdollars: 10_000_000,
      is_free: true,
      expiry_date: '2024-01-10T00:00:00Z',
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
    });
    await db
      .update(organizations)
      .set({ microdollars_used: 3_000_000, microdollars_balance: 7_000_000 })
      .where(eq(organizations.id, staleOrg.id));

    const result = await processOrganizationExpirationsBatch(
      [staleOrg],
      new Date('2024-01-15T00:00:00Z')
    );

    expect(result.get(staleOrg.id)).toEqual({
      microdollars_used: 3_000_000,
      total_microdollars_acquired: 3_000_000,
      next_credit_expiration_at: null,
    });
  });

  it('retries with current acquired credits after a concurrent grant', async () => {
    const staleOrg = await insertOrganization({
      total_microdollars_acquired: 10_000_000,
      microdollars_used: 0,
      microdollars_balance: 10_000_000,
      next_credit_expiration_at: '2024-01-10T00:00:00Z',
    });
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: staleOrg.id,
      amount_microdollars: 10_000_000,
      is_free: true,
      expiry_date: '2024-01-10T00:00:00Z',
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
    });
    await db
      .update(organizations)
      .set({ total_microdollars_acquired: 12_000_000, microdollars_balance: 12_000_000 })
      .where(eq(organizations.id, staleOrg.id));

    const result = await processOrganizationExpirationsBatch(
      [staleOrg],
      new Date('2024-01-15T00:00:00Z')
    );

    expect(result.get(staleOrg.id)).toEqual({
      microdollars_used: 0,
      total_microdollars_acquired: 2_000_000,
      next_credit_expiration_at: null,
    });
  });

  it('returns current persisted state when conflict retries are exhausted', async () => {
    const staleOrg = await insertOrganization({
      total_microdollars_acquired: 10_000_000,
      microdollars_used: 0,
      microdollars_balance: 10_000_000,
      next_credit_expiration_at: '2024-01-10T00:00:00Z',
    });
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: staleOrg.id,
      amount_microdollars: 10_000_000,
      is_free: true,
      expiry_date: '2024-01-10T00:00:00Z',
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
    });
    await db
      .update(organizations)
      .set({ microdollars_used: 3_000_000, microdollars_balance: 7_000_000 })
      .where(eq(organizations.id, staleOrg.id));

    const result = await processOrganizationExpirationsBatch(
      [staleOrg],
      new Date('2024-01-15T00:00:00Z'),
      0
    );

    expect(result.get(staleOrg.id)).toEqual({
      microdollars_used: 3_000_000,
      total_microdollars_acquired: 10_000_000,
      next_credit_expiration_at: expect.any(String),
    });
  });

  it('bumps updated_at when expiring organization credits', async () => {
    const org = await insertOrganization({
      total_microdollars_acquired: 10_000_000,
      microdollars_used: 0,
      microdollars_balance: 10_000_000,
      next_credit_expiration_at: '2024-01-10T00:00:00Z',
    });
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: org.id,
      amount_microdollars: 10_000_000,
      is_free: true,
      expiry_date: '2024-01-10T00:00:00Z',
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
    });
    const oldUpdatedAt = new Date('2020-01-01T00:00:00.000Z');
    await db.execute(sql`
      UPDATE organizations
      SET updated_at = ${oldUpdatedAt.toISOString()}::timestamptz
      WHERE id = ${org.id}::uuid
    `);

    await processOrganizationExpirationsBatch([org], new Date('2024-01-15T00:00:00Z'));

    const updated = await db.query.organizations.findFirst({
      where: eq(organizations.id, org.id),
    });
    expect(new Date(updated!.updated_at).getTime()).toBeGreaterThan(oldUpdatedAt.getTime());
  });

  it('locks affected organizations in id order before the batch update', async () => {
    const first = await insertOrganization({
      total_microdollars_acquired: 10_000_000,
      microdollars_used: 0,
      microdollars_balance: 10_000_000,
      next_credit_expiration_at: '2024-01-10T00:00:00Z',
    });
    const second = await insertOrganization({
      total_microdollars_acquired: 10_000_000,
      microdollars_used: 0,
      microdollars_balance: 10_000_000,
      next_credit_expiration_at: '2024-01-10T00:00:00Z',
    });
    await db.insert(creditTransactionsTable).values(
      [first, second].map(org => ({
        kilo_user_id: ownerId,
        organization_id: org.id,
        amount_microdollars: 10_000_000,
        is_free: true,
        expiry_date: '2024-01-10T00:00:00Z',
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
      }))
    );
    const lower = first.id < second.id ? first : second;
    const higher = lower === first ? second : first;
    const blocker = await pool.connect();
    let blockerInTransaction = false;
    let batchPromise: Promise<unknown> | undefined;
    try {
      await blocker.query('BEGIN');
      blockerInTransaction = true;
      await blocker.query('SELECT id FROM organizations WHERE id = $1 FOR NO KEY UPDATE', [
        lower.id,
      ]);
      const { rows } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      // Submit the higher id first: an UPDATE driven by recordset order would lock it first.
      batchPromise = processOrganizationExpirationsBatch(
        [higher, lower],
        new Date('2024-01-15T00:00:00Z')
      );
      let batchBlocked = false;
      const waitDeadline = Date.now() + 10_000;
      while (!batchBlocked && Date.now() < waitDeadline) {
        const { rows: blocked } = await pool.query<{ blocked: boolean }>(
          `SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE $1::int = ANY(pg_blocking_pids(pid))
              AND wait_event_type = 'Lock'
          ) AS blocked`,
          [rows[0].pid]
        );
        batchBlocked = blocked[0]?.blocked ?? false;
        if (!batchBlocked) await new Promise(resolve => setTimeout(resolve, 20));
      }
      if (!batchBlocked) throw new Error('batch did not wait for the held lock');
      // While waiting on the lower id, the batch must not already hold the higher id.
      const check = await db.transaction(async tx => {
        const result = await tx.execute<{ id: string }>(sql`
          SELECT id FROM organizations
          WHERE id = ${higher.id}::uuid
          FOR NO KEY UPDATE NOWAIT
        `);
        return result.rows.length;
      });
      expect(check).toBe(1);
      await blocker.query('COMMIT');
      blockerInTransaction = false;
      await batchPromise;
    } finally {
      if (blockerInTransaction) {
        await blocker.query('ROLLBACK').catch(() => undefined);
      }
      blocker.release();
      await batchPromise?.catch(() => undefined);
    }
  });
});
