import {
  credit_transactions as creditTransactionsTable,
  organizations,
  microdollar_usage,
  exa_usage_log,
  enkrypt_usage_v2,
  kilo_pass_org_agreements,
  kilo_pass_org_allocation_plan_rows,
  kilo_pass_org_audit_records,
  kilo_pass_org_issuance_snapshots,
  kilo_pass_org_qualifying_spend_events,
} from '@kilocode/db/schema';
import { recomputeOrganizationBalances } from './recomputeOrganizationBalances';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { defineMicrodollarUsage } from '@kilocode/web-shared/tests/helpers/microdollar-usage.helper';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { insertUsageRecord } from '@kilocode/web-shared/lib/ai-gateway/processUsage';
import {
  MICRODOLLARS_PER_ENKRYPT_CREDIT,
  recordEnkryptUsageLocally,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/usage';
import type { EnkryptUsageWrite } from '@kilocode/usage-contracts';
import { recordExaUsage } from './exa-usage';
import { activatePaidAgreement, createPendingAgreement } from './kilo-pass-org/service';
import { and, eq, inArray, like } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';

jest.mock('next/server', () => ({
  ...jest.requireActual('next/server'),
  after: jest.fn(),
}));

async function createTestOrg(
  ownerId: string,
  overrides: Partial<typeof organizations.$inferInsert> = {}
) {
  const org = await createOrganization(`test-org-${randomUUID().slice(0, 8)}`, ownerId);
  if (Object.keys(overrides).length > 0) {
    await db.update(organizations).set(overrides).where(eq(organizations.id, org.id));
  }
  return (await db.query.organizations.findFirst({ where: eq(organizations.id, org.id) }))!;
}

function trackSelectConcurrency() {
  const originalSelect = db.select.bind(db);
  let active = 0;
  let maxActive = 0;
  let started = 0;

  const wrap = <T extends object>(builder: T): T =>
    new Proxy(builder, {
      get(target, prop, receiver) {
        if (prop === 'then') {
          const then = Reflect.get(target, prop, receiver);
          if (typeof then !== 'function') return then;
          return (onFulfilled?: unknown, onRejected?: unknown) =>
            new Promise<unknown>((resolve, reject) => {
              started += 1;
              active += 1;
              maxActive = Math.max(maxActive, active);
              let settled = false;
              const finish = () => {
                if (settled) return;
                settled = true;
                active -= 1;
              };
              try {
                then.call(
                  target,
                  (value: unknown) => {
                    finish();
                    try {
                      resolve(typeof onFulfilled === 'function' ? onFulfilled(value) : value);
                    } catch (error) {
                      reject(error);
                    }
                  },
                  (error: unknown) => {
                    finish();
                    try {
                      reject(typeof onRejected === 'function' ? onRejected(error) : error);
                    } catch (rejection) {
                      reject(rejection);
                    }
                  }
                );
              } catch (error) {
                finish();
                reject(error);
              }
            });
        }
        const value = Reflect.get(target, prop, receiver);
        if (typeof value === 'function') {
          return (...methodArgs: unknown[]) => {
            const result = value.apply(target, methodArgs);
            if (result === target) return receiver;
            if (
              result !== null &&
              typeof result === 'object' &&
              typeof Reflect.get(result, 'then') === 'function'
            ) {
              return wrap(result);
            }
            return result;
          };
        }
        return value;
      },
    });

  const spy = jest.spyOn(db, 'select').mockImplementation(((
    ...args: Parameters<typeof db.select>
  ) => {
    const builder = originalSelect(...args);
    return wrap(builder);
  }) as typeof db.select);

  return { spy, stats: () => ({ active, maxActive, started }) };
}

describe('recomputeOrganizationBalances', () => {
  let ownerId: string;
  let orgId: string;

  beforeAll(async () => {
    const owner = await insertTestUser({
      google_user_email: `recompute-org-${Date.now()}@example.com`,
    });
    ownerId = owner.id;
  });

  afterEach(async () => {
    if (orgId) {
      await db
        .delete(creditTransactionsTable)
        .where(eq(creditTransactionsTable.organization_id, orgId));
      await db.delete(microdollar_usage).where(eq(microdollar_usage.organization_id, orgId));
      await db.delete(exa_usage_log).where(eq(exa_usage_log.organization_id, orgId));
      await db.delete(organizations).where(eq(organizations.id, orgId));
    }
  });

  it('returns failure for non-existent organization', async () => {
    const result = await recomputeOrganizationBalances({
      organizationId: '00000000-0000-0000-0000-000000000000',
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBe('Organization not found');
    }
  });

  it('recomputes microdollars_used from usage records', async () => {
    const org = await createTestOrg(ownerId, {
      total_microdollars_acquired: 10_000_000,
      microdollars_used: 999, // intentionally wrong
      microdollars_balance: 10_000_000 - 999,
    });
    orgId = org.id;

    // Insert usage records totaling 3M
    await db.insert(microdollar_usage).values([
      {
        kilo_user_id: ownerId,
        organization_id: orgId,
        cost: 1_000_000,
        input_tokens: 100,
        output_tokens: 50,
        cache_write_tokens: 0,
        cache_hit_tokens: 0,
        created_at: '2024-01-01T00:00:00Z',
      },
      {
        kilo_user_id: ownerId,
        organization_id: orgId,
        cost: 2_000_000,
        input_tokens: 200,
        output_tokens: 100,
        cache_write_tokens: 0,
        cache_hit_tokens: 0,
        created_at: '2024-01-02T00:00:00Z',
      },
    ]);

    // Insert a credit transaction matching the org's total_acquired
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      amount_microdollars: 10_000_000,
      is_free: true,
      original_baseline_microdollars_used: 0,
      description: 'Initial grant',
      created_at: '2023-12-01T00:00:00Z',
    });

    const result = await recomputeOrganizationBalances({ organizationId: orgId });
    expect(result.success).toBe(true);

    const updatedOrg = await db.query.organizations.findFirst({
      where: eq(organizations.id, orgId),
    });
    expect(updatedOrg!.microdollars_used).toBe(3_000_000);
    // Balance should be preserved: original balance was 10M - 999 = 9_999_001
    // So new total_acquired = 9_999_001 + 3_000_000 = 12_999_001
    // But there's an accounting adjustment to reconcile with the 10M credit transaction
    const balance = updatedOrg!.total_microdollars_acquired - updatedOrg!.microdollars_used;
    expect(updatedOrg!.microdollars_balance).toBe(balance);
  });

  it('handles org with zero transactions and zero usage', async () => {
    const org = await createTestOrg(ownerId, {
      total_microdollars_acquired: 0,
      microdollars_used: 0,
      microdollars_balance: 0,
    });
    orgId = org.id;

    const result = await recomputeOrganizationBalances({ organizationId: orgId });
    expect(result.success).toBe(true);

    const updatedOrg = await db.query.organizations.findFirst({
      where: eq(organizations.id, orgId),
    });
    expect(updatedOrg!.microdollars_used).toBe(0);
    expect(updatedOrg!.total_microdollars_acquired).toBe(0);
    expect(updatedOrg!.microdollars_balance).toBe(0);
  });

  it('dry run computes updates but does not apply them', async () => {
    const org = await createTestOrg(ownerId, {
      total_microdollars_acquired: 10_000_000,
      microdollars_used: 999,
      microdollars_balance: 10_000_000 - 999,
    });
    orgId = org.id;

    await db.insert(microdollar_usage).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      cost: 5_000_000,
      input_tokens: 100,
      output_tokens: 50,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
    });

    const result = await recomputeOrganizationBalances({ organizationId: orgId, dryRun: true });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.org_update.microdollars_used).toBe(5_000_000);
    }

    // Org should NOT be updated
    const unchangedOrg = await db.query.organizations.findFirst({
      where: eq(organizations.id, orgId),
    });
    expect(unchangedOrg!.microdollars_used).toBe(999);
  });

  it('inserts accounting_adjustment when ledger diverges from cached balance', async () => {
    const org = await createTestOrg(ownerId, {
      total_microdollars_acquired: 10_000_000,
      microdollars_used: 0,
      microdollars_balance: 10_000_000,
    });
    orgId = org.id;

    // Credit transaction sum is 8M but org says 10M acquired — 2M discrepancy
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      amount_microdollars: 8_000_000,
      is_free: true,
      original_baseline_microdollars_used: 0,
      description: 'Grant',
      created_at: '2024-01-01T00:00:00Z',
    });

    const result = await recomputeOrganizationBalances({ organizationId: orgId });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.accounting_error_mUsd).toBe(2_000_000);
    }

    // Check that an accounting_adjustment transaction was inserted
    const adjustments = await db
      .select()
      .from(creditTransactionsTable)
      .where(eq(creditTransactionsTable.credit_category, 'accounting_adjustment'));
    expect(adjustments).toHaveLength(1);
    expect(adjustments[0].amount_microdollars).toBe(2_000_000);
    expect(adjustments[0].organization_id).toBe(orgId);
  });

  it('does not insert accounting_adjustment when ledger matches', async () => {
    const org = await createTestOrg(ownerId, {
      total_microdollars_acquired: 10_000_000,
      microdollars_used: 0,
      microdollars_balance: 10_000_000,
    });
    orgId = org.id;

    // Credit transaction sum matches org total_acquired
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      amount_microdollars: 10_000_000,
      is_free: true,
      original_baseline_microdollars_used: 0,
      description: 'Grant',
      created_at: '2024-01-01T00:00:00Z',
    });

    const result = await recomputeOrganizationBalances({ organizationId: orgId });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.accounting_error_mUsd).toBe(0);
    }

    const adjustments = await db
      .select()
      .from(creditTransactionsTable)
      .where(eq(creditTransactionsTable.credit_category, 'accounting_adjustment'));
    expect(adjustments).toHaveLength(0);
  });

  it('preserves user-visible balance', async () => {
    // Org has 10M acquired, 2M used → balance 8M
    // But microdollars_used is wrong (says 999)
    // After recompute, balance should still be 8M (10M - 2M cached)
    // Wait — the function preserves current_balance = total_acquired - microdollars_used
    // So it preserves 10M - 999 = 9_999_001 as the balance
    const org = await createTestOrg(ownerId, {
      total_microdollars_acquired: 10_000_000,
      microdollars_used: 2_000_000,
      microdollars_balance: 8_000_000,
    });
    orgId = org.id;

    // Insert usage records totaling 3M (different from cached 2M)
    await db.insert(microdollar_usage).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      cost: 3_000_000,
      input_tokens: 100,
      output_tokens: 50,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
    });

    // Insert credit transaction matching what total_acquired should be after balance preservation
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      amount_microdollars: 10_000_000,
      is_free: true,
      original_baseline_microdollars_used: 0,
      description: 'Grant',
      created_at: '2024-01-01T00:00:00Z',
    });

    const balanceBefore = 10_000_000 - 2_000_000; // 8M

    const result = await recomputeOrganizationBalances({ organizationId: orgId });
    expect(result.success).toBe(true);

    const updatedOrg = await db.query.organizations.findFirst({
      where: eq(organizations.id, orgId),
    });
    // microdollars_used corrected to 3M
    expect(updatedOrg!.microdollars_used).toBe(3_000_000);
    // Balance preserved: was 8M, now total_acquired = 8M + 3M = 11M, balance = 11M - 3M = 8M
    const balanceAfter = updatedOrg!.total_microdollars_acquired - updatedOrg!.microdollars_used;
    expect(balanceAfter).toBe(balanceBefore);
    expect(updatedOrg!.microdollars_balance).toBe(balanceBefore);
  });

  it('sets microdollars_balance = total_acquired - used', async () => {
    const org = await createTestOrg(ownerId, {
      total_microdollars_acquired: 5_000_000,
      microdollars_used: 1_000_000,
      microdollars_balance: 1_234_567,
    });
    orgId = org.id;

    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      amount_microdollars: 5_000_000,
      is_free: true,
      original_baseline_microdollars_used: 0,
      description: 'Grant',
      created_at: '2024-01-01T00:00:00Z',
    });

    await db.insert(microdollar_usage).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      cost: 1_000_000,
      input_tokens: 100,
      output_tokens: 50,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
      created_at: '2024-01-02T00:00:00Z',
    });

    const result = await recomputeOrganizationBalances({ organizationId: orgId });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error);
    expect(result.accounting_error_mUsd).toBe(0);

    const updatedOrg = await db.query.organizations.findFirst({
      where: eq(organizations.id, orgId),
    });
    expect(updatedOrg!.total_microdollars_acquired).toBe(5_000_000);
    expect(updatedOrg!.microdollars_used).toBe(1_000_000);
    expect(updatedOrg!.microdollars_balance).toBe(4_000_000);
  });

  it('includes Exa charged usage in recomputed microdollars_used', async () => {
    const org = await createTestOrg(ownerId, {
      total_microdollars_acquired: 100_000_000,
      microdollars_used: 5_000_000, // $2 LLM + $3 Exa
      microdollars_balance: 95_000_000,
    });
    orgId = org.id;

    // Credit: $100
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      amount_microdollars: 100_000_000,
      is_free: true,
      original_baseline_microdollars_used: 0,
      description: 'Grant',
      created_at: '2024-01-01T00:00:00Z',
    });

    // LLM usage: $2
    await db.insert(microdollar_usage).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      cost: 2_000_000,
      input_tokens: 100,
      output_tokens: 50,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
      created_at: '2024-02-01T00:00:00Z',
    });

    // Exa charged usage: $3 for this org, two requests
    await db.insert(exa_usage_log).values([
      {
        kilo_user_id: ownerId,
        organization_id: orgId,
        path: '/search',
        cost_microdollars: 2_000_000,
        charged_to_balance: true,
      },
      {
        kilo_user_id: ownerId,
        organization_id: orgId,
        path: '/search',
        cost_microdollars: 1_000_000,
        charged_to_balance: true,
      },
    ]);

    const result = await recomputeOrganizationBalances({ organizationId: orgId });
    expect(result.success).toBe(true);

    const updatedOrg = await db.query.organizations.findFirst({
      where: eq(organizations.id, orgId),
    });
    // Recomputed microdollars_used should be LLM ($2) + Exa ($3) = $5
    expect(updatedOrg!.microdollars_used).toBe(5_000_000);
  });

  it('ignores non-positive Exa usage rows when summing charges', async () => {
    const org = await createTestOrg(ownerId, {
      total_microdollars_acquired: 5_000_000,
      microdollars_used: 1_000_000,
      microdollars_balance: 4_000_000,
    });
    orgId = org.id;

    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      amount_microdollars: 5_000_000,
      is_free: true,
      original_baseline_microdollars_used: 0,
      created_at: '2024-01-01T00:00:00Z',
    });
    await db.insert(exa_usage_log).values([
      {
        kilo_user_id: ownerId,
        organization_id: orgId,
        path: '/search',
        cost_microdollars: 1_000_000,
        charged_to_balance: true,
      },
      {
        kilo_user_id: ownerId,
        organization_id: orgId,
        path: '/search',
        cost_microdollars: 0,
        charged_to_balance: true,
      },
      {
        kilo_user_id: ownerId,
        organization_id: orgId,
        path: '/search',
        cost_microdollars: -500_000,
        charged_to_balance: true,
      },
    ]);

    const result = await recomputeOrganizationBalances({
      organizationId: orgId,
      dryRun: true,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.org_update.microdollars_used).toBe(1_000_000);
  });

  it('fetches the five per-organization history queries concurrently', async () => {
    const org = await createTestOrg(ownerId, {
      total_microdollars_acquired: 1_000_000,
      microdollars_used: 0,
      microdollars_balance: 1_000_000,
    });
    orgId = org.id;

    const { spy, stats } = trackSelectConcurrency();
    try {
      const result = await recomputeOrganizationBalances({
        organizationId: org.id,
        organization: org,
        dryRun: true,
      });
      expect(result.success).toBe(true);
    } finally {
      spy.mockRestore();
    }

    expect(stats()).toEqual({ active: 0, maxActive: 5, started: 5 });
  });

  it('does not re-query the organization when the caller supplies it', async () => {
    const org = await createTestOrg(ownerId, {
      total_microdollars_acquired: 1_000_000,
      microdollars_used: 0,
      microdollars_balance: 1_000_000,
    });
    orgId = org.id;

    const findFirst = jest.spyOn(db.query.organizations, 'findFirst');
    try {
      const result = await recomputeOrganizationBalances({
        organizationId: org.id,
        organization: org,
        dryRun: true,
      });
      expect(result.success).toBe(true);
      expect(findFirst).not.toHaveBeenCalled();
    } finally {
      findFirst.mockRestore();
    }
  });

  it('reconstructs baselines with strict created_at boundaries when usage ties a transaction timestamp', async () => {
    const org = await createTestOrg(ownerId, {
      total_microdollars_acquired: 2_000,
      microdollars_used: 150,
      microdollars_balance: 1_850,
    });
    orgId = org.id;

    const tiedTimestamp = '2025-01-01T00:00:00.000000Z';
    const laterTimestamp = '2025-01-02T00:00:00.000000Z';
    await db.insert(microdollar_usage).values([
      {
        kilo_user_id: ownerId,
        organization_id: orgId,
        cost: 100,
        input_tokens: 1,
        output_tokens: 1,
        cache_write_tokens: 0,
        cache_hit_tokens: 0,
        created_at: tiedTimestamp,
      },
      {
        kilo_user_id: ownerId,
        organization_id: orgId,
        cost: 50,
        input_tokens: 1,
        output_tokens: 1,
        cache_write_tokens: 0,
        cache_hit_tokens: 0,
        created_at: laterTimestamp,
      },
    ]);
    const inserted = await db
      .insert(creditTransactionsTable)
      .values([
        {
          kilo_user_id: ownerId,
          organization_id: orgId,
          amount_microdollars: 1_000,
          is_free: true,
          created_at: tiedTimestamp,
        },
        {
          kilo_user_id: ownerId,
          organization_id: orgId,
          amount_microdollars: 1_000,
          is_free: true,
          created_at: laterTimestamp,
        },
      ])
      .returning({ id: creditTransactionsTable.id });
    const [tiedTxn, laterTxn] = inserted;

    const result = await recomputeOrganizationBalances({
      organizationId: orgId,
      dryRun: true,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    const baselines = new Map(
      result.updatesForOriginalBaseline.map(update => [update.id, update.baseline])
    );
    expect(baselines.get(tiedTxn.id)).toBe(0);
    expect(baselines.get(laterTxn.id)).toBe(100);
  });

  it('reuses repair boundaries across bucket queries when a transaction arrives mid-run', async () => {
    const org = await createTestOrg(ownerId, {
      total_microdollars_acquired: 2_000,
      microdollars_used: 100,
      microdollars_balance: 1_900,
    });
    orgId = org.id;

    await db.insert(microdollar_usage).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      cost: 100,
      input_tokens: 1,
      output_tokens: 1,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
      created_at: '2025-01-02T00:00:00.000000Z',
    });
    const lots = await db
      .insert(creditTransactionsTable)
      .values([
        {
          kilo_user_id: ownerId,
          organization_id: orgId,
          amount_microdollars: 1_000,
          is_free: true,
          created_at: '2025-01-01T00:00:00.000000Z',
        },
        {
          kilo_user_id: ownerId,
          organization_id: orgId,
          amount_microdollars: 1_000,
          is_free: true,
          created_at: '2025-01-10T00:00:00.000000Z',
        },
      ])
      .returning({ id: creditTransactionsTable.id });

    const originalExecute = db.execute.bind(db);
    let inserted = false;
    const executeSpy = jest.spyOn(db, 'execute').mockImplementation((async (
      query: Parameters<typeof db.execute>[0]
    ) => {
      const result = await originalExecute(query);
      if (!inserted) {
        inserted = true;
        await db.insert(creditTransactionsTable).values({
          kilo_user_id: ownerId,
          organization_id: orgId,
          amount_microdollars: 1_000,
          is_free: true,
          credit_source: 'grant',
          original_baseline_microdollars_used: 0,
          created_at: '2025-01-05T00:00:00.000000Z',
        });
      }
      return result;
    }) as typeof db.execute);

    let result: Awaited<ReturnType<typeof recomputeOrganizationBalances>> | undefined;
    try {
      result = await recomputeOrganizationBalances({
        organizationId: orgId,
        dryRun: true,
      });
    } finally {
      executeSpy.mockRestore();
    }

    expect(inserted).toBe(true);
    expect(result?.success).toBe(true);
    if (!result || !result.success) return;
    const baselines = new Map(
      result.updatesForOriginalBaseline.map(update => [update.id, update.baseline])
    );
    expect(baselines.get(lots[0].id)).toBe(0);
    expect(baselines.get(lots[1].id)).toBe(100);
  });

  it('runs only the five phase-one aggregates for normalized lots with no drift', async () => {
    const org = await createTestOrg(ownerId, {
      total_microdollars_acquired: 1_000,
      microdollars_used: 200,
      microdollars_balance: 800,
    });
    orgId = org.id;

    await db.insert(microdollar_usage).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      cost: 200,
      input_tokens: 1,
      output_tokens: 1,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
      created_at: '2025-02-01T00:00:00.000Z',
    });
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      amount_microdollars: 1_000,
      is_free: true,
      consumed_microdollars: 100,
      original_baseline_microdollars_used: 0,
      expiration_baseline_microdollars_used: 0,
      created_at: '2025-01-01T00:00:00.000Z',
    });

    const { spy, stats } = trackSelectConcurrency();
    let result: Awaited<ReturnType<typeof recomputeOrganizationBalances>> | undefined;
    try {
      result = await recomputeOrganizationBalances({
        organizationId: orgId,
        organization: org,
        dryRun: true,
      });
    } finally {
      spy.mockRestore();
    }

    expect(result?.success).toBe(true);
    if (!result || !result.success) return;
    expect(stats()).toEqual({ active: 0, maxActive: 5, started: 5 });
    expect(result.updatesForOriginalBaseline).toEqual([]);
    expect(result.updatesForExpirationBaseline).toEqual([]);
  });

  it('shifts expiration baselines for positive normalized lots when usage drifts', async () => {
    const org = await createTestOrg(ownerId, {
      total_microdollars_acquired: 1_000,
      microdollars_used: 0,
      microdollars_balance: 1_000,
    });
    orgId = org.id;

    await db.insert(microdollar_usage).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      cost: 200,
      input_tokens: 1,
      output_tokens: 1,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
      created_at: '2025-02-01T00:00:00.000Z',
    });
    const lots = await db
      .insert(creditTransactionsTable)
      .values([
        {
          kilo_user_id: ownerId,
          organization_id: orgId,
          amount_microdollars: 500,
          is_free: true,
          consumed_microdollars: 100,
          original_baseline_microdollars_used: 0,
          expiration_baseline_microdollars_used: 10,
          created_at: '2025-01-01T00:00:00.000Z',
        },
        {
          kilo_user_id: ownerId,
          organization_id: orgId,
          amount_microdollars: 500,
          is_free: true,
          consumed_microdollars: 100,
          original_baseline_microdollars_used: 0,
          expiration_baseline_microdollars_used: null,
          created_at: '2025-01-02T00:00:00.000Z',
        },
      ])
      .returning({ id: creditTransactionsTable.id });

    const result = await recomputeOrganizationBalances({
      organizationId: orgId,
      dryRun: true,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.updatesForOriginalBaseline).toEqual([]);
    const expirations = new Map(
      result.updatesForExpirationBaseline.map(update => [update.id, update])
    );
    expect(expirations.get(lots[0].id)).toEqual({
      id: lots[0].id,
      baseline: 210,
      db: 10,
    });
    expect(expirations.get(lots[1].id)).toEqual({
      id: lots[1].id,
      baseline: 200,
      db: null,
    });
  });

  it('replays computeExpiration for legacy untracked expiring lots', async () => {
    const org = await createTestOrg(ownerId, {
      total_microdollars_acquired: 1_000,
      microdollars_used: 150,
      microdollars_balance: 850,
    });
    orgId = org.id;

    await db.insert(microdollar_usage).values([
      {
        kilo_user_id: ownerId,
        organization_id: orgId,
        cost: 50,
        input_tokens: 1,
        output_tokens: 1,
        cache_write_tokens: 0,
        cache_hit_tokens: 0,
        created_at: '2024-01-05T00:00:00.000Z',
      },
      {
        kilo_user_id: ownerId,
        organization_id: orgId,
        cost: 100,
        input_tokens: 1,
        output_tokens: 1,
        cache_write_tokens: 0,
        cache_hit_tokens: 0,
        created_at: '2024-01-15T00:00:00.000Z',
      },
    ]);
    const lots = await db
      .insert(creditTransactionsTable)
      .values([
        {
          kilo_user_id: ownerId,
          organization_id: orgId,
          amount_microdollars: 100,
          is_free: true,
          description: 'early lot',
          expiry_date: '2024-02-01T00:00:00.000Z',
          created_at: '2024-01-01T00:00:00.000Z',
        },
        {
          kilo_user_id: ownerId,
          organization_id: orgId,
          amount_microdollars: 100,
          is_free: true,
          description: 'later lot',
          expiry_date: '2024-03-01T00:00:00.000Z',
          created_at: '2024-01-10T00:00:00.000Z',
        },
      ])
      .returning({ id: creditTransactionsTable.id });
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: ownerId,
      organization_id: orgId,
      amount_microdollars: 0,
      is_free: true,
      description: 'processed expiration marker',
      credit_category: 'credits_expired',
      original_transaction_id: lots[0].id,
      created_at: '2024-03-02T00:00:00.000Z',
    });

    const result = await recomputeOrganizationBalances({
      organizationId: orgId,
      dryRun: true,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.updatesForExpirationBaseline).toEqual([
      { id: lots[1].id, baseline: 100, db: null },
    ]);
    const originals = new Map(
      result.updatesForOriginalBaseline.map(update => [update.id, update.baseline])
    );
    expect(originals.get(lots[0].id)).toBe(0);
    expect(originals.get(lots[1].id)).toBe(50);
  });
});

describe('recomputeOrganizationBalances after live usage writes', () => {
  const organizationIds: string[] = [];
  const agreementIds: string[] = [];

  const llmCost = 2_000;
  const exaCost = 3_000;
  const enkryptCredits = 7;
  const enkryptCharge = enkryptCredits * MICRODOLLARS_PER_ENKRYPT_CREDIT;

  afterEach(async () => {
    const ids = organizationIds.splice(0);
    const agreements = agreementIds.splice(0);
    if (ids.length === 0) return;
    await db
      .delete(kilo_pass_org_qualifying_spend_events)
      .where(
        inArray(kilo_pass_org_qualifying_spend_events.allocation_container_organization_id, ids)
      );
    await db
      .delete(kilo_pass_org_issuance_snapshots)
      .where(inArray(kilo_pass_org_issuance_snapshots.allocation_container_organization_id, ids));
    if (agreements.length > 0) {
      await db
        .delete(kilo_pass_org_audit_records)
        .where(inArray(kilo_pass_org_audit_records.agreement_id, agreements));
    }
    await db
      .delete(kilo_pass_org_allocation_plan_rows)
      .where(inArray(kilo_pass_org_allocation_plan_rows.allocation_container_organization_id, ids));
    await db
      .delete(kilo_pass_org_agreements)
      .where(inArray(kilo_pass_org_agreements.parent_organization_id, ids));
    await db
      .delete(creditTransactionsTable)
      .where(inArray(creditTransactionsTable.organization_id, ids));
    await db.delete(microdollar_usage).where(inArray(microdollar_usage.organization_id, ids));
    await db.delete(exa_usage_log).where(inArray(exa_usage_log.organization_id, ids));
    await db
      .delete(enkrypt_usage_v2)
      .where(
        inArray(
          enkrypt_usage_v2.organization_numeric_id,
          db
            .select({ id: organizations.organization_numeric_id })
            .from(organizations)
            .where(inArray(organizations.id, ids))
        )
      );
    await db.delete(organizations).where(inArray(organizations.id, ids));
  });

  async function ordinaryOrganization() {
    const owner = await insertTestUser();
    const organization = await createTestOrganization(
      `recompute-live-${randomUUID()}`,
      owner.id,
      0
    );
    organizationIds.push(organization.id);
    return { owner, organization };
  }

  async function kiloPassOrganization() {
    const now = new Date();
    const window = {
      start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
      end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
    };
    const { owner, organization } = await ordinaryOrganization();
    const agreement = await createPendingAgreement({
      parentOrganizationId: organization.id,
      actorUserId: owner.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 1,
      issuanceAnchorAt: window.start,
      providerSubscriptionId: `sub_${randomUUID()}`,
      providerSeatAddOnItemId: `si_${randomUUID()}`,
      initialAllocations: [],
    });
    agreementIds.push(agreement.agreementId);
    await activatePaidAgreement({
      agreementId: agreement.agreementId,
      recipientUserId: owner.id,
      paidFrom: window.start,
      paidUntil: window.end,
      paidSeatCount: 1,
      firstWindow: window,
      isBridge: false,
    });
    return { owner, organization };
  }

  function enkryptWrite(
    organizationId: string,
    kiloUserId: string,
    creditsCost: number | null
  ): EnkryptUsageWrite {
    return {
      id: randomUUID(),
      occurredAt: new Date().toISOString(),
      organizationId,
      kiloUserId,
      sessionId: null,
      microdollarUsageId: randomUUID(),
      requestedModel: 'anthropic/claude-sonnet-4.5',
      projectId: null,
      decision: 'allowed',
      creditsCost,
      addedLatencyMs: null,
      guardrail: 'input',
    };
  }

  async function writeLlmExaAndEnkryptUsage(organizationId: string, kiloUserId: string) {
    const { core, metadata } = await defineMicrodollarUsage();
    const llmOutcome = await insertUsageRecord(
      {
        ...core,
        kilo_user_id: kiloUserId,
        organization_id: organizationId,
        cost: llmCost,
        created_at: new Date().toISOString(),
      },
      metadata
    );
    expect(llmOutcome).toMatchObject({ wasRedelivery: false });
    await expect(
      recordExaUsage({
        id: randomUUID(),
        occurredAt: new Date().toISOString(),
        userId: kiloUserId,
        organizationId,
        path: '/search',
        costMicrodollars: exaCost,
        chargedToBalance: true,
        freeAllowanceMicrodollars: 0,
      })
    ).resolves.toBe('recorded');
    await expect(
      recordEnkryptUsageLocally(enkryptWrite(organizationId, kiloUserId, enkryptCredits))
    ).resolves.toBe('recorded');
  }

  async function balanceColumns(organizationId: string) {
    const [row] = await db
      .select({
        microdollars_used: organizations.microdollars_used,
        total_microdollars_acquired: organizations.total_microdollars_acquired,
        microdollars_balance: organizations.microdollars_balance,
      })
      .from(organizations)
      .where(eq(organizations.id, organizationId));
    return row;
  }

  async function organizationLedger(organizationId: string) {
    return db
      .select({
        id: creditTransactionsTable.id,
        amount: creditTransactionsTable.amount_microdollars,
        category: creditTransactionsTable.credit_category,
      })
      .from(creditTransactionsTable)
      .where(eq(creditTransactionsTable.organization_id, organizationId))
      .orderBy(creditTransactionsTable.id);
  }

  it('keeps the balance the live writers produced for an ordinary organization', async () => {
    const { owner, organization } = await ordinaryOrganization();
    await writeLlmExaAndEnkryptUsage(organization.id, owner.id);
    const live = await balanceColumns(organization.id);
    expect(live.microdollars_used).toBe(llmCost + exaCost + enkryptCharge);

    const result = await recomputeOrganizationBalances({ organizationId: organization.id });

    expect(result).toMatchObject({ success: true, accounting_error_mUsd: 0 });
    expect(await balanceColumns(organization.id)).toEqual(live);
  });

  it('keeps the usage the live writers produced for a Kilo Pass allocation container', async () => {
    const { owner, organization } = await kiloPassOrganization();
    await writeLlmExaAndEnkryptUsage(organization.id, owner.id);
    const enkryptDebits = await db
      .select({ amount: creditTransactionsTable.amount_microdollars })
      .from(creditTransactionsTable)
      .where(
        and(
          eq(creditTransactionsTable.organization_id, organization.id),
          like(creditTransactionsTable.credit_category, 'kpo:consumption:enkrypt-guardrail:%')
        )
      );
    expect(enkryptDebits).toEqual([{ amount: -enkryptCharge }]);
    const live = await balanceColumns(organization.id);
    expect(live.microdollars_used).toBe(llmCost + exaCost + enkryptCharge);

    const ledgerBefore = await organizationLedger(organization.id);

    for (let run = 0; run < 2; run++) {
      const result = await recomputeOrganizationBalances({ organizationId: organization.id });

      expect(result).toMatchObject({ success: true, accounting_error_mUsd: 0 });
      expect(await balanceColumns(organization.id)).toEqual(live);
      expect(await organizationLedger(organization.id)).toEqual(ledgerBefore);
    }
  });

  it('still reconciles genuine credits alongside Kilo Pass consumption debits', async () => {
    const { owner, organization } = await kiloPassOrganization();
    await writeLlmExaAndEnkryptUsage(organization.id, owner.id);
    const grant = 5_000_000;
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: owner.id,
      organization_id: organization.id,
      amount_microdollars: grant,
      is_free: true,
      description: 'genuine grant missing from cached total',
    });
    const live = await balanceColumns(organization.id);

    const result = await recomputeOrganizationBalances({ organizationId: organization.id });

    expect(result).toMatchObject({ success: true, accounting_error_mUsd: -grant });
    expect(await balanceColumns(organization.id)).toEqual(live);
  });

  it('still counts a positive credit that carries a consumption category', async () => {
    const { owner, organization } = await kiloPassOrganization();
    await writeLlmExaAndEnkryptUsage(organization.id, owner.id);
    const credit = 1_000_000;
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: owner.id,
      organization_id: organization.id,
      amount_microdollars: credit,
      is_free: true,
      description: 'positive row with a consumption prefix',
      credit_category: `kpo:consumption:ai-gateway:${randomUUID()}`,
    });

    const result = await recomputeOrganizationBalances({ organizationId: organization.id });

    expect(result).toMatchObject({ success: true, accounting_error_mUsd: -credit });
  });

  it('leaves an organization with only zero-charge Enkrypt usage unchanged', async () => {
    const { owner, organization } = await ordinaryOrganization();
    for (const creditsCost of [null, 0]) {
      await expect(
        recordEnkryptUsageLocally(enkryptWrite(organization.id, owner.id, creditsCost))
      ).resolves.toBe('recorded');
    }
    const live = await balanceColumns(organization.id);
    expect(live).toEqual({
      microdollars_used: 0,
      total_microdollars_acquired: 0,
      microdollars_balance: 0,
    });

    const result = await recomputeOrganizationBalances({ organizationId: organization.id });

    expect(result).toMatchObject({ success: true, accounting_error_mUsd: 0 });
    expect(await balanceColumns(organization.id)).toEqual(live);
  });
});
