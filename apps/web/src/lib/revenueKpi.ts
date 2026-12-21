import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { getPromoCreditCategories } from '@kilocode/web-shared/lib/promoCreditCategories';
import { has_Payment } from '@kilocode/web-shared/lib/promoCustomerRequirement';
import { sql } from 'drizzle-orm';
import {
  isPaidCreditReportingSql,
  paidCreditPrincipalSql,
} from '@kilocode/web-shared/lib/paidCreditReporting';

const coreMultiplierCategories = [
  'multiplier-promo',
  'fibonacci-topup-bonus',
  'payment-tripled',
  'non-card-payment-promotion',
];
const multiplierCategoriesIncludingFirstTopUp = [
  '20-usd-after-first-top-up',
  'first-topup-bonus',
  ...coreMultiplierCategories,
];

async function getMultiplierCategories(includeFirstTopupCategories: boolean): Promise<string[]> {
  const baseCategories = includeFirstTopupCategories
    ? multiplierCategoriesIncludingFirstTopUp
    : coreMultiplierCategories;
  return (await getPromoCreditCategories())
    .filter(
      c => baseCategories.includes(c.credit_category) || c.customer_requirement === has_Payment
    )
    .map(c => c.credit_category);
}

// Legacy credit fields retain their existing credit_transactions semantics.
// Service-fee fields are a separate settled-assessment series grouped in UTC;
// they do not represent product or gross payment revenue.
export type RevenueKpiData = {
  transaction_day: string;
  paid_transaction_count: number;
  paid_total_dollars: number;
  free_transaction_count: number;
  free_total_dollars: number;
  multiplied_transaction_count: number;
  multiplied_total_dollars: number;
  unmultiplied_transaction_count: number;
  unmultiplied_total_dollars: number;
  collected_service_fee_dollars: number;
  missed_service_fee_dollars: number;
  exempted_service_fee_dollars: number;
  disputed_service_fee_dollars: number;
  service_fee_charged_count: number;
  service_fee_missed_count: number;
  service_fee_exempt_count: number;
};

export type RevenueKpiResponse = {
  data: RevenueKpiData[];
  multiplierCategories: string[];
};

/** Fetch daily legacy credit metrics and separate settled service-fee metrics. */
export async function getRevenueKpiData(
  includeFirstTopupCategories: boolean,
  startDate: string,
  endDate: string
): Promise<RevenueKpiResponse> {
  const multiplierCategories = await getMultiplierCategories(includeFirstTopupCategories);
  const query = sql`
    WITH credit_rows AS (
        SELECT *, ${isPaidCreditReportingSql} AS is_paid_reporting,
            ${paidCreditPrincipalSql} AS paid_principal
        FROM public.credit_transactions
        WHERE created_at >= ${startDate}::date::timestamptz
          AND created_at < (${endDate}::date + 1)::timestamptz
    ), paid_but_multiplied_by_date AS (
        SELECT
            (pt.created_at)::date AS transaction_day,
            COUNT(*) AS transaction_count,
            SUM(pt.amount_microdollars) / 1000000.0 AS total_dollars
        FROM credit_rows pt
        WHERE pt.is_paid_reporting
          AND pt.paid_principal > 0
          AND EXISTS (
              SELECT 1
              FROM public.credit_transactions AS ft
              WHERE ft.kilo_user_id = pt.kilo_user_id
                AND ft.is_free = true
                AND ft.created_at >= pt.created_at - INTERVAL '3 second'
                AND ft.created_at < pt.created_at + INTERVAL '1800 second'
                AND ft.created_at >= ${startDate}::date::timestamptz - INTERVAL '3 second'
                AND ft.created_at < (${endDate}::date + 1)::timestamptz + INTERVAL '1800 second'
                AND ft.credit_category IN (${sql.join(
                  multiplierCategories.map(c => sql`${c}`),
                  sql`, `
                )})
          )
        GROUP BY transaction_day
    ),
    paid_by_date AS (
        SELECT
            (pt.created_at)::date AS transaction_day,
            COUNT(*) AS transaction_count,
            SUM(pt.paid_principal) / 1000000.0 AS total_dollars
        FROM credit_rows pt
        WHERE pt.is_paid_reporting
        GROUP BY transaction_day
    ),
    free_by_date AS (
        SELECT
            (ft.created_at)::date AS transaction_day,
            COUNT(*) AS transaction_count,
            SUM(ft.amount_microdollars) / 1000000.0 AS total_dollars
        FROM credit_rows ft
        WHERE ft.is_free = true AND ft.paid_credit_policy IS NULL
        GROUP BY transaction_day
    ),
    service_fee_by_date AS (
        SELECT
            (sa.settled_at AT TIME ZONE 'UTC')::date AS transaction_day,
            SUM(GREATEST(sa.charged_fee_minor - sa.refunded_fee_minor - sa.disputed_fee_minor, 0)) / 100.0 AS collected_service_fee_dollars,
            COALESCE(SUM(sa.expected_fee_minor) FILTER (WHERE sa.outcome = 'missed'), 0) / 100.0 AS missed_service_fee_dollars,
            COALESCE(SUM(sa.expected_fee_minor) FILTER (WHERE sa.outcome = 'exempt'), 0) / 100.0 AS exempted_service_fee_dollars,
            SUM(sa.disputed_fee_minor) / 100.0 AS disputed_service_fee_dollars,
            COUNT(*) FILTER (WHERE sa.outcome = 'charged') AS service_fee_charged_count,
            COUNT(*) FILTER (WHERE sa.outcome = 'missed') AS service_fee_missed_count,
            COUNT(*) FILTER (WHERE sa.outcome = 'exempt') AS service_fee_exempt_count
        FROM public.stripe_service_fee_assessments sa
        WHERE sa.settled_at IS NOT NULL
          AND sa.settled_at >= (${startDate}::date::timestamp AT TIME ZONE 'UTC')
          AND sa.settled_at < ((${endDate}::date + 1)::timestamp AT TIME ZONE 'UTC')
        GROUP BY transaction_day
    )
    SELECT
        COALESCE(pbd.transaction_day, fbd.transaction_day, sfbd.transaction_day) AS transaction_day,
        COALESCE(pbd.transaction_count, 0) AS paid_transaction_count,
        COALESCE(pbd.total_dollars, 0) AS paid_total_dollars,
        COALESCE(fbd.transaction_count, 0) AS free_transaction_count,
        COALESCE(fbd.total_dollars, 0) AS free_total_dollars,
        COALESCE(pmbd.transaction_count, 0) AS multiplied_transaction_count,
        COALESCE(pmbd.total_dollars, 0) AS multiplied_total_dollars,
        COALESCE(pbd.transaction_count, 0) - COALESCE(pmbd.transaction_count, 0) AS unmultiplied_transaction_count,
        COALESCE(pbd.total_dollars, 0) - COALESCE(pmbd.total_dollars, 0) AS unmultiplied_total_dollars,
        COALESCE(sfbd.collected_service_fee_dollars, 0) AS collected_service_fee_dollars,
        COALESCE(sfbd.missed_service_fee_dollars, 0) AS missed_service_fee_dollars,
        COALESCE(sfbd.exempted_service_fee_dollars, 0) AS exempted_service_fee_dollars,
        COALESCE(sfbd.disputed_service_fee_dollars, 0) AS disputed_service_fee_dollars,
        COALESCE(sfbd.service_fee_charged_count, 0) AS service_fee_charged_count,
        COALESCE(sfbd.service_fee_missed_count, 0) AS service_fee_missed_count,
        COALESCE(sfbd.service_fee_exempt_count, 0) AS service_fee_exempt_count
    FROM paid_by_date pbd
    FULL OUTER JOIN free_by_date fbd ON pbd.transaction_day = fbd.transaction_day
    FULL OUTER JOIN service_fee_by_date sfbd
      ON sfbd.transaction_day = COALESCE(pbd.transaction_day, fbd.transaction_day)
    LEFT JOIN paid_but_multiplied_by_date pmbd
      ON COALESCE(pbd.transaction_day, fbd.transaction_day, sfbd.transaction_day) = pmbd.transaction_day
    WHERE COALESCE(pbd.transaction_day, fbd.transaction_day, sfbd.transaction_day)
      BETWEEN ${startDate}::date AND ${endDate}::date
    ORDER BY COALESCE(pbd.transaction_day, fbd.transaction_day, sfbd.transaction_day) ASC;
  `;

  const result = await readDb.execute(query);

  const data = result.rows.map(row => ({
    transaction_day: row.transaction_day as string,
    paid_transaction_count: Number(row.paid_transaction_count),
    paid_total_dollars: Number(row.paid_total_dollars),
    free_transaction_count: Number(row.free_transaction_count),
    free_total_dollars: Number(row.free_total_dollars),
    multiplied_transaction_count: Number(row.multiplied_transaction_count),
    multiplied_total_dollars: Number(row.multiplied_total_dollars),
    unmultiplied_transaction_count: Number(row.unmultiplied_transaction_count),
    unmultiplied_total_dollars: Number(row.unmultiplied_total_dollars),
    collected_service_fee_dollars: Number(row.collected_service_fee_dollars),
    missed_service_fee_dollars: Number(row.missed_service_fee_dollars),
    exempted_service_fee_dollars: Number(row.exempted_service_fee_dollars),
    disputed_service_fee_dollars: Number(row.disputed_service_fee_dollars),
    service_fee_charged_count: Number(row.service_fee_charged_count),
    service_fee_missed_count: Number(row.service_fee_missed_count),
    service_fee_exempt_count: Number(row.service_fee_exempt_count),
  }));

  return { data, multiplierCategories };
}

const REVENUE_KPI_CACHE_MAX_ENTRIES = 64;
const REVENUE_KPI_CACHE_TTL_MS = 300_000;

type RevenueKpiCacheEntry = {
  value: RevenueKpiResponse;
  expiresAt: number;
};

const revenueKpiCache = new Map<string, RevenueKpiCacheEntry>();
const revenueKpiInFlight = new Map<string, Promise<RevenueKpiResponse>>();
let revenueKpiCacheGeneration = 0;

function revenueKpiCacheKey(
  includeFirstTopupCategories: boolean,
  startDate: string,
  endDate: string
): string {
  return `${includeFirstTopupCategories ? '1' : '0'}:${startDate}:${endDate}`;
}

/** Cached read of getRevenueKpiData with a bounded LRU+TTL cache and single-flight deduplication. */
export async function getCachedRevenueKpiData(
  includeFirstTopupCategories: boolean,
  startDate: string,
  endDate: string
): Promise<RevenueKpiResponse> {
  const key = revenueKpiCacheKey(includeFirstTopupCategories, startDate, endDate);
  const now = Date.now();
  const cached = revenueKpiCache.get(key);
  if (cached) {
    if (cached.expiresAt > now) {
      revenueKpiCache.delete(key);
      revenueKpiCache.set(key, cached);
      return cached.value;
    }
    revenueKpiCache.delete(key);
  }

  const pending = revenueKpiInFlight.get(key);
  if (pending) return pending;

  const generation = revenueKpiCacheGeneration;
  const requestHolder: { current?: Promise<RevenueKpiResponse> } = {};
  const request = (async () => {
    try {
      const value = await getRevenueKpiData(includeFirstTopupCategories, startDate, endDate);
      if (generation === revenueKpiCacheGeneration) {
        if (revenueKpiCache.size >= REVENUE_KPI_CACHE_MAX_ENTRIES) {
          revenueKpiCache.delete(key);
          while (revenueKpiCache.size >= REVENUE_KPI_CACHE_MAX_ENTRIES) {
            const oldestKey = revenueKpiCache.keys().next().value;
            if (oldestKey === undefined) break;
            revenueKpiCache.delete(oldestKey);
          }
        }
        revenueKpiCache.set(key, {
          value,
          expiresAt: Date.now() + REVENUE_KPI_CACHE_TTL_MS,
        });
      }
      return value;
    } finally {
      if (revenueKpiInFlight.get(key) === requestHolder.current) {
        revenueKpiInFlight.delete(key);
      }
    }
  })();

  requestHolder.current = request;
  revenueKpiInFlight.set(key, request);
  return request;
}

/** Clears the cached daily revenue KPI data (or one specific entry). */
export function invalidateRevenueKpiCache(
  includeFirstTopupCategories?: boolean,
  startDate?: string,
  endDate?: string
): void {
  if (
    includeFirstTopupCategories !== undefined &&
    startDate !== undefined &&
    endDate !== undefined
  ) {
    const key = revenueKpiCacheKey(includeFirstTopupCategories, startDate, endDate);
    revenueKpiCache.delete(key);
    revenueKpiInFlight.delete(key);
    revenueKpiCacheGeneration += 1;
    return;
  }
  revenueKpiCache.clear();
  revenueKpiInFlight.clear();
  revenueKpiCacheGeneration += 1;
}
