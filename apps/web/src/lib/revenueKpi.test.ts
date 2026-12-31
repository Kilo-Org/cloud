import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
  credit_transactions,
  organization_service_fee_exemptions,
  stripe_service_fee_assessments,
} from '@kilocode/db/schema';
import { format } from 'date-fns';

import { cleanupDbForTest, db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  getCachedRevenueKpiData,
  getRevenueKpiData,
  invalidateRevenueKpiCache,
  type RevenueKpiData,
} from '@/lib/revenueKpi';
import { SERVICE_FEE_VERSION } from '@kilocode/web-shared/lib/service-fees/constants';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

beforeEach(async () => {
  await cleanupDbForTest();
  invalidateRevenueKpiCache();
});

afterEach(() => {
  invalidateRevenueKpiCache();
  jest.restoreAllMocks();
});

function collectSqlStrings(value: unknown, seen = new WeakSet<object>()): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(item => collectSqlStrings(item, seen));
  if (value && typeof value === 'object') {
    if (seen.has(value)) return [];
    seen.add(value);
    return Object.values(value as Record<string, unknown>).flatMap(item =>
      collectSqlStrings(item, seen)
    );
  }
  return [];
}

function dayKey(row: RevenueKpiData): string {
  const value = row.transaction_day as unknown;
  return value instanceof Date ? format(value, 'yyyy-MM-dd') : String(value).slice(0, 10);
}

function baseAssessment(
  overrides: Partial<typeof stripe_service_fee_assessments.$inferInsert>
): typeof stripe_service_fee_assessments.$inferInsert {
  return {
    assessment_key: `test-${crypto.randomUUID()}`,
    version: SERVICE_FEE_VERSION,
    flow: 'personal_top_up',
    outcome: 'charged',
    currency: 'usd',
    eligibility_created_at: '2025-01-10T09:00:00.000Z',
    eligible_subtotal_minor: 10000,
    expected_fee_minor: 500,
    ...overrides,
  };
}

describe('getRevenueKpiData service fee reporting', () => {
  test('keeps credit revenue semantics and reports settled fee metrics separately', async () => {
    const user = await insertTestUser();
    const admin = await insertTestUser();
    const organization = await createOrganization(`Org ${crypto.randomUUID()}`, admin.id);
    const [exemption] = await db
      .insert(organization_service_fee_exemptions)
      .values({
        organization_id: organization.id,
        is_exempt: true,
        reason: 'Founding partner exemption',
      })
      .returning();

    await db.insert(stripe_service_fee_assessments).values([
      baseAssessment({
        kilo_user_id: user.id,
        stripe_charge_id: 'ch_matched',
        charged_fee_minor: 500,
        gross_paid_minor: 10500,
        settled_product_minor: 10000,
        settled_at: '2025-01-10T10:00:00.000Z',
      }),
      // Refund plus full-charge dispute overlap. Collected fee clamps at zero
      // per assessment rather than allowing this row to subtract from another.
      baseAssessment({
        kilo_user_id: user.id,
        eligible_subtotal_minor: 20000,
        expected_fee_minor: 1000,
        charged_fee_minor: 1000,
        gross_paid_minor: 21000,
        settled_product_minor: 20000,
        refunded_product_minor: 4000,
        refunded_fee_minor: 200,
        disputed_fee_minor: 1000,
        settled_at: '2025-01-11T04:30:00.000Z',
      }),
      baseAssessment({
        kilo_user_id: user.id,
        eligible_subtotal_minor: 5000,
        expected_fee_minor: 250,
        charged_fee_minor: 250,
        gross_paid_minor: 5250,
        settled_product_minor: 5000,
        settled_at: '2025-01-11T06:00:00.000Z',
      }),
      baseAssessment({
        kilo_user_id: user.id,
        outcome: 'missed',
        failure_code: 'stripe_fee_line_attach_failed',
        settled_product_minor: 10000,
        gross_paid_minor: 10000,
        settled_at: '2025-01-12T00:30:00.000Z',
      }),
      baseAssessment({
        flow: 'organization_top_up',
        kilo_user_id: null,
        organization_id: organization.id,
        outcome: 'exempt',
        exemption_id: exemption.id,
        eligible_subtotal_minor: 5000,
        expected_fee_minor: 250,
        settled_product_minor: 5000,
        gross_paid_minor: 5000,
        settled_at: '2025-01-12T01:00:00.000Z',
      }),
      baseAssessment({
        kilo_user_id: user.id,
        eligibility_created_at: '2025-01-13T09:00:00.000Z',
        stripe_invoice_fee_line_item_id: 'il_unsettled_fee_line',
        charged_fee_minor: 9999,
      }),
    ]);

    await db.insert(credit_transactions).values([
      // Assessment-backed credits remain in every legacy credit series.
      {
        kilo_user_id: user.id,
        amount_microdollars: 100_000_000,
        is_free: false,
        stripe_payment_id: 'ch_matched',
        created_at: '2025-01-10T10:05:00.000Z',
      },
      {
        kilo_user_id: user.id,
        amount_microdollars: 50_000_000,
        is_free: false,
        stripe_payment_id: 'ch_legacy_only',
        created_at: '2025-01-10T12:00:00.000Z',
      },
      {
        kilo_user_id: user.id,
        amount_microdollars: -25_000_000,
        is_free: false,
        credit_category: 'credits_expired',
        created_at: '2025-01-10T13:00:00.000Z',
      },
    ]);

    const { data } = await getRevenueKpiData(false, '2025-01-09', '2025-01-13');
    const byDay = new Map(data.map(row => [dayKey(row), row]));

    expect([...byDay.keys()]).toEqual(['2025-01-10', '2025-01-11', '2025-01-12']);
    expect(byDay.get('2025-01-10')).toMatchObject({
      paid_transaction_count: 2,
      paid_total_dollars: 150,
      collected_service_fee_dollars: 5,
      service_fee_charged_count: 1,
    });
    expect(byDay.get('2025-01-11')).toMatchObject({
      paid_transaction_count: 0,
      collected_service_fee_dollars: 2.5,
      disputed_service_fee_dollars: 10,
      service_fee_charged_count: 2,
    });
    expect(byDay.get('2025-01-12')).toMatchObject({
      collected_service_fee_dollars: 0,
      missed_service_fee_dollars: 5,
      exempted_service_fee_dollars: 2.5,
      service_fee_charged_count: 0,
      service_fee_missed_count: 1,
      service_fee_exempt_count: 1,
    });
  });

  test('creates a fee-only UTC day without inventing product revenue', async () => {
    const user = await insertTestUser();

    await db.insert(stripe_service_fee_assessments).values(
      baseAssessment({
        flow: 'personal_kilo_pass',
        kilo_user_id: user.id,
        charged_fee_minor: 245,
        gross_paid_minor: 5145,
        settled_product_minor: 4900,
        settled_at: '2025-03-01T04:30:00.000Z',
      })
    );

    const { data } = await getRevenueKpiData(false, '2025-03-01', '2025-03-01');

    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      paid_transaction_count: 0,
      paid_total_dollars: 0,
      collected_service_fee_dollars: 2.45,
      service_fee_charged_count: 1,
    });
  });

  test('keeps cross-boundary multiplier matches while pushing date bounds', async () => {
    const user = await insertTestUser();

    await db.insert(credit_transactions).values([
      {
        kilo_user_id: user.id,
        amount_microdollars: 100_000_000,
        is_free: false,
        stripe_payment_id: 'ch_cross_boundary',
        created_at: '2025-06-02T23:59:58.000Z',
      },
      {
        kilo_user_id: user.id,
        amount_microdollars: 1_000_000,
        is_free: true,
        credit_category: 'multiplier-promo',
        created_at: '2025-06-03T00:00:02.000Z',
      },
      {
        kilo_user_id: user.id,
        amount_microdollars: 50_000_000,
        is_free: false,
        stripe_payment_id: 'ch_outside_range',
        created_at: '2025-06-01T12:00:00.000Z',
      },
    ]);
    const executeSpy = jest.spyOn(readDb, 'execute');

    const { data } = await getRevenueKpiData(false, '2025-06-02', '2025-06-03');
    const byDay = new Map(data.map(row => [dayKey(row), row]));

    expect([...byDay.keys()]).toEqual(['2025-06-02', '2025-06-03']);
    expect(byDay.get('2025-06-02')).toMatchObject({
      paid_transaction_count: 1,
      multiplied_transaction_count: 1,
      multiplied_total_dollars: 100,
      unmultiplied_transaction_count: 0,
    });
    expect(byDay.get('2025-06-03')).toMatchObject({
      free_transaction_count: 1,
      free_total_dollars: 1,
    });
    const sqlText = collectSqlStrings(executeSpy.mock.calls[0]?.[0]).join(' ');
    expect(sqlText).toMatch(/FROM public\.credit_transactions\s+WHERE created_at >=/);
    expect(sqlText).toContain('EXISTS (');
    expect(sqlText).not.toMatch(/SELECT\s+\*\s*,/);
    expect(sqlText).toMatch(
      /WITH credit_rows AS \(\s*SELECT\s+created_at,\s+kilo_user_id,\s+amount_microdollars,\s+is_free,\s+paid_credit_policy,\s+[\s\S]*?AS is_paid_reporting,\s+[\s\S]*?AS paid_principal\s+FROM public\.credit_transactions/
    );
  });

  test('reports multiplier and first top-up categories from the promo catalogue', async () => {
    const core = await getRevenueKpiData(false, '2025-06-02', '2025-06-03');
    expect(core.multiplierCategories).toContain('multiplier-promo');
    expect(core.multiplierCategories).toContain('payment-tripled');
    expect(core.multiplierCategories).toContain('fibonacci-topup-bonus');
    expect(core.multiplierCategories).toContain('non-card-payment-promotion');
    expect(core.multiplierCategories).not.toContain('20-usd-after-first-top-up');
    expect(core.multiplierCategories).not.toContain('first-topup-bonus');
    expect(core.firstTopupMultiplierCategories).toEqual([
      '20-usd-after-first-top-up',
      'first-topup-bonus',
    ]);

    const includingFirstTopup = await getRevenueKpiData(true, '2025-06-02', '2025-06-03');
    expect(includingFirstTopup.multiplierCategories).toContain('20-usd-after-first-top-up');
    expect(includingFirstTopup.multiplierCategories).toContain('first-topup-bonus');
    expect(includingFirstTopup.firstTopupMultiplierCategories).toEqual([
      '20-usd-after-first-top-up',
      'first-topup-bonus',
    ]);
  });

  test('returns zero-valued service fee fields for legacy-only ranges', async () => {
    const user = await insertTestUser();

    await db.insert(credit_transactions).values({
      kilo_user_id: user.id,
      amount_microdollars: 25_000_000,
      is_free: false,
      stripe_payment_id: 'ch_legacy_only',
      created_at: '2025-02-01T12:00:00.000Z',
    });

    const { data } = await getRevenueKpiData(false, '2025-02-01', '2025-02-01');

    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      paid_total_dollars: 25,
      collected_service_fee_dollars: 0,
      missed_service_fee_dollars: 0,
      exempted_service_fee_dollars: 0,
      disputed_service_fee_dollars: 0,
      service_fee_charged_count: 0,
      service_fee_missed_count: 0,
      service_fee_exempt_count: 0,
    });
  });
});

describe('getCachedRevenueKpiData', () => {
  test('caches identical reads, deduplicates in-flight requests, and invalidates', async () => {
    const executeSpy = jest.spyOn(readDb, 'execute');

    const [first, concurrent] = await Promise.all([
      getCachedRevenueKpiData(false, '2025-04-01', '2025-04-01'),
      getCachedRevenueKpiData(false, '2025-04-01', '2025-04-01'),
    ]);
    const cached = await getCachedRevenueKpiData(false, '2025-04-01', '2025-04-01');

    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(concurrent).toBe(first);
    expect(cached).toBe(first);

    invalidateRevenueKpiCache();
    await getCachedRevenueKpiData(false, '2025-04-01', '2025-04-01');
    expect(executeSpy).toHaveBeenCalledTimes(2);
  });

  test('expires entries after the TTL and never caches rejected queries', async () => {
    const executeSpy = jest.spyOn(readDb, 'execute');
    let now = Date.UTC(2025, 3, 1);
    jest.spyOn(Date, 'now').mockImplementation(() => now);

    await getCachedRevenueKpiData(false, '2025-04-01', '2025-04-01');
    now += 300_001;
    await getCachedRevenueKpiData(false, '2025-04-01', '2025-04-01');
    expect(executeSpy).toHaveBeenCalledTimes(2);

    invalidateRevenueKpiCache();
    executeSpy.mockRejectedValueOnce(new Error('read replica unavailable'));
    await expect(getCachedRevenueKpiData(false, '2025-04-01', '2025-04-01')).rejects.toThrow(
      'read replica unavailable'
    );
    executeSpy.mockRestore();
    const freshSpy = jest.spyOn(readDb, 'execute');
    await getCachedRevenueKpiData(false, '2025-04-01', '2025-04-01');
    expect(freshSpy).toHaveBeenCalledTimes(1);
  });
});
