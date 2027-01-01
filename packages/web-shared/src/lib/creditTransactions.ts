import { eq, desc, and, isNull, exists, inArray, notExists, or } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { db, readDb, sql } from './drizzle';
import { CREDIT_EXPIRATION_CLOSURE_CATEGORIES } from '@kilocode/db/credit-expiration';
import type { Organization } from '@kilocode/db/schema';
import {
  credit_transactions,
  kilo_pass_issuance_items,
  kilo_pass_org_issuance_snapshots,
  kilocode_users,
} from '@kilocode/db/schema';
import { isPaidCreditReportingSql, paidCreditPrincipalSql } from './paidCreditReporting';
import { isPromotionalGrantEligibleForExpiryEdit } from './creditAdjustments';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '../types/pagination';
import { excludeOrganizationConsumptionTransactionsSql } from '@kilocode/worker-utils/organization-consumption';
import type {
  AdminCreditTransaction,
  AdminCreditTransactionsSummary,
} from '../types/admin-credit-transactions';

export type {
  AdminCreditTransaction,
  AdminCreditTransactionsSummary,
} from '../types/admin-credit-transactions';

export {
  ORGANIZATION_CONSUMPTION_CREDIT_CATEGORY_PREFIX,
  ORGANIZATION_CONSUMPTION_CREDIT_CATEGORY_LIKE_PATTERN,
  isOrganizationConsumptionCreditCategory,
  excludeOrganizationConsumptionTransactionsSql,
} from '@kilocode/worker-utils/organization-consumption';

export type CreditSummary = {
  total_promotional_musd: number;
  total_purchased_musd: number;
  credit_transaction_count: number;
};

export async function getCreditTransactionsSummaryByUserId(
  kiloUserId: string
): Promise<CreditSummary> {
  const { rows } = await db.execute(
    sql`
    select
      coalesce(sum(amount_microdollars) filter (where is_free and paid_credit_policy is null),0) :: bigint total_promotional_musd,
      coalesce(sum(${paidCreditPrincipalSql}) filter (where ${isPaidCreditReportingSql}),0) :: bigint total_purchased_musd,
      count(*) as credit_transaction_count
    from public.credit_transactions
    where kilo_user_id = ${kiloUserId}
      and organization_id is null
  `
  );
  const result = rows[0] as {
    total_promotional_musd: string;
    total_purchased_musd: string;
    credit_transaction_count: string;
  };

  return {
    total_promotional_musd: Number(result.total_promotional_musd),
    total_purchased_musd: Number(result.total_purchased_musd),
    credit_transaction_count: Number(result.credit_transaction_count),
  };
}

export async function getCreditTransactionsSummaryForOrganization(
  organizationId: Organization['id']
): Promise<CreditSummary> {
  // Same visibility rule as the paged list below: the per-request accounting
  // entries (`kpo:consumption:*`) are internal bookkeeping, so the count and
  // the balances report only grants, purchases, transfers and adjustments.
  // Excluding them here is intended, not an oversight; keep both filters in step.
  const { rows } = await db.execute(
    sql`
    select
      coalesce(sum(amount_microdollars) filter (where is_free and paid_credit_policy is null),0) :: bigint total_promotional_musd,
      coalesce(sum(${paidCreditPrincipalSql}) filter (where ${isPaidCreditReportingSql}),0) :: bigint total_purchased_musd,
      count(*) as credit_transaction_count
    from public.credit_transactions
    where organization_id = ${organizationId}
      and ${excludeOrganizationConsumptionTransactionsSql()}
  `
  );
  const result = rows[0] as {
    total_promotional_musd: string;
    total_purchased_musd: string;
    credit_transaction_count: string;
  };

  return {
    total_promotional_musd: Number(result.total_promotional_musd),
    total_purchased_musd: Number(result.total_purchased_musd),
    credit_transaction_count: Number(result.credit_transaction_count),
  };
}

export type CreditInfo = {
  balance: number;
  isDepleted: boolean;
  hasPendingPayments: boolean;
};

export type UserPaymentsSummary = Awaited<ReturnType<typeof summarizeUserPayments>>;
export async function summarizeUserPayments(kiloUserId: string, fromDb: typeof db = readDb) {
  return (
    await fromDb
      .select({
        payments_count: sql<number>`count(*)::int`,
        payments_total_microdollars: sql<number>`coalesce(sum(${credit_transactions.amount_microdollars}), 0)::float`,
      })
      .from(credit_transactions)
      .where(
        and(
          eq(credit_transactions.kilo_user_id, kiloUserId),
          sql`${credit_transactions.is_free} = false`,
          isNull(credit_transactions.organization_id),
          sql`${credit_transactions.amount_microdollars} > 0`,
          notExists(
            fromDb
              .select({ id: kilo_pass_issuance_items.id })
              .from(kilo_pass_issuance_items)
              .where(eq(kilo_pass_issuance_items.credit_transaction_id, credit_transactions.id))
          ),
          or(
            isNull(credit_transactions.stripe_payment_id),
            sql`NOT starts_with(${credit_transactions.stripe_payment_id}, 'kilo-pass-base-upgrade-topup:')`
          )
        )
      )
  )[0];
}

// old form: array capped at 100, no cursor; remove when every client pages.
export async function getCreditTransactionsForOrganization(organizationId: Organization['id']) {
  return db
    .select({
      id: credit_transactions.id,
      kilo_user_id: credit_transactions.kilo_user_id,
      amount_microdollars: credit_transactions.amount_microdollars,
      expiration_baseline_microdollars_used:
        credit_transactions.expiration_baseline_microdollars_used,
      original_baseline_microdollars_used: credit_transactions.original_baseline_microdollars_used,
      consumed_microdollars: credit_transactions.consumed_microdollars,
      retired_microdollars: credit_transactions.retired_microdollars,
      paid_credit_policy: credit_transactions.paid_credit_policy,
      credit_source: credit_transactions.credit_source,
      source_transaction_id: credit_transactions.source_transaction_id,
      is_free: credit_transactions.is_free,
      description: credit_transactions.description,
      original_transaction_id: credit_transactions.original_transaction_id,
      stripe_payment_id: credit_transactions.stripe_payment_id,
      coinbase_credit_block_id: credit_transactions.coinbase_credit_block_id,
      credit_category: credit_transactions.credit_category,
      expiry_date: credit_transactions.expiry_date,
      created_at: credit_transactions.created_at,
      organization_id: credit_transactions.organization_id,
      check_category_uniqueness: credit_transactions.check_category_uniqueness,
    })
    .from(credit_transactions)
    .where(
      and(
        eq(credit_transactions.organization_id, organizationId),
        excludeOrganizationConsumptionTransactionsSql(credit_transactions.credit_category)
      )
    )
    .orderBy(desc(credit_transactions.created_at))
    .limit(100);
}

const CREDIT_TRANSACTIONS_PAGE_SIZE = DEFAULT_PAGE_SIZE;

type OrganizationCreditTransaction = Awaited<
  ReturnType<typeof getCreditTransactionsForOrganization>
>[number];

export type CreditTransactionsPage = {
  entries: OrganizationCreditTransaction[];
  nextCursor: string | null;
  hasMore: boolean;
  summary?: CreditSummary;
};

export type CreditTransactionsPageOptions = {
  includeSummary?: boolean;
};

/**
 * Opaque keyset cursor: the ordering key of the last row a page returned,
 * as `<created_at>|<id>`. An OFFSET cursor is not stable here — the ledger
 * grows at the head, so a row inserted between two requests shifts every
 * later page and page 2 repeats a row page 1 already showed.
 *
 * `created_at` is read in `mode: 'string'`, so the value keeps the full
 * Postgres microsecond precision a JS `Date` would round away.
 */
function encodeLedgerCursor(row: { created_at: string; id: string }): string {
  return `${row.created_at}|${row.id}`;
}

// `created_at` is selected in `mode: 'string'`, so a cursor carries it exactly as
// Postgres renders a `timestamptz`: `2026-10-22 10:49:31.051648+00`, or `+05:30`
// for a half-hour offset.
const LEDGER_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?[+-](\d{2})(?::?(\d{2}))?$/;
const LEDGER_CURSOR_ID = z.uuid();

function isLedgerTimestamp(value: string): boolean {
  const match = LEDGER_TIMESTAMP_PATTERN.exec(value);
  if (!match) {
    return false;
  }
  const [, year, month, day, hour, minute, second, fraction = '', offsetHour, offsetMinute = '00'] =
    match;
  if (Number(offsetHour) > 15 || Number(offsetMinute) > 59) {
    return false;
  }
  // `Date.UTC` normalizes out-of-range fields where the database cast rejects them
  // (`2026-02-30` becomes March 2, `24:00` the next day), so the wall clock has to
  // survive a round trip before the value can be handed to the query.
  const wallClock = new Date(
    Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second),
      Number(fraction.padEnd(3, '0').slice(0, 3))
    )
  );
  return (
    wallClock.getUTCFullYear() === Number(year) &&
    wallClock.getUTCMonth() === Number(month) - 1 &&
    wallClock.getUTCDate() === Number(day) &&
    wallClock.getUTCHours() === Number(hour) &&
    wallClock.getUTCMinutes() === Number(minute) &&
    wallClock.getUTCSeconds() === Number(second)
  );
}

function decodeLedgerCursor(cursor: string): { createdAt: string; id: string } | null {
  const separator = cursor.indexOf('|');
  if (separator <= 0 || separator === cursor.length - 1) {
    return null;
  }
  const createdAt = cursor.slice(0, separator);
  const id = cursor.slice(separator + 1);
  if (!isLedgerTimestamp(createdAt) || !LEDGER_CURSOR_ID.safeParse(id).success) {
    return null;
  }
  return { createdAt, id };
}

export function isValidCreditTransactionsCursor(cursor: string): boolean {
  return decodeLedgerCursor(cursor) !== null;
}

export async function getCreditTransactionsForOrganizationPage(
  organizationId: Organization['id'],
  cursor?: string | null,
  options: CreditTransactionsPageOptions = {}
): Promise<CreditTransactionsPage> {
  const includeSummary = options.includeSummary !== false;
  // A malformed cursor reads as "start from the top" rather than throwing: the
  // value is opaque to the client and a stale one must not break the screen.
  const decoded = cursor ? decodeLedgerCursor(cursor) : null;
  const [transactions, summary] = await Promise.all([
    db
      .select({
        id: credit_transactions.id,
        kilo_user_id: credit_transactions.kilo_user_id,
        amount_microdollars: credit_transactions.amount_microdollars,
        expiration_baseline_microdollars_used:
          credit_transactions.expiration_baseline_microdollars_used,
        original_baseline_microdollars_used:
          credit_transactions.original_baseline_microdollars_used,
        consumed_microdollars: credit_transactions.consumed_microdollars,
        retired_microdollars: credit_transactions.retired_microdollars,
        paid_credit_policy: credit_transactions.paid_credit_policy,
        credit_source: credit_transactions.credit_source,
        source_transaction_id: credit_transactions.source_transaction_id,
        is_free: credit_transactions.is_free,
        description: credit_transactions.description,
        original_transaction_id: credit_transactions.original_transaction_id,
        stripe_payment_id: credit_transactions.stripe_payment_id,
        coinbase_credit_block_id: credit_transactions.coinbase_credit_block_id,
        credit_category: credit_transactions.credit_category,
        expiry_date: credit_transactions.expiry_date,
        created_at: credit_transactions.created_at,
        organization_id: credit_transactions.organization_id,
        check_category_uniqueness: credit_transactions.check_category_uniqueness,
      })
      .from(credit_transactions)
      .where(
        and(
          eq(credit_transactions.organization_id, organizationId),
          // Visibility rule for the organization readers that list transactions
          // in this module: the per-request accounting entries
          // (`kpo:consumption:*`) are internal bookkeeping, so the paged list,
          // its summary and the admin list show only grants, purchases,
          // transfers and adjustments. A page therefore ends when the visible
          // rows run out, which can be before the organization's total row
          // count. That is intended, not a lost page. The paid-history checks
          // below are outside this rule and read the table unfiltered.
          excludeOrganizationConsumptionTransactionsSql(credit_transactions.credit_category),
          // Row-value comparison in the same (created_at desc, id desc) order,
          // so later pages stay disjoint from the ones already shown.
          decoded
            ? sql`(${credit_transactions.created_at}, ${credit_transactions.id}) < (${decoded.createdAt}::timestamptz, ${decoded.id}::uuid)`
            : undefined
        )
      )
      .orderBy(desc(credit_transactions.created_at), desc(credit_transactions.id))
      .limit(CREDIT_TRANSACTIONS_PAGE_SIZE + 1),
    includeSummary ? getCreditTransactionsSummaryForOrganization(organizationId) : undefined,
  ]);

  const hasMore = transactions.length > CREDIT_TRANSACTIONS_PAGE_SIZE;
  const rawEntries = transactions.slice(0, CREDIT_TRANSACTIONS_PAGE_SIZE);
  const lastEntry = rawEntries.at(-1);

  return {
    // Normalize Postgres timestamptz strings to ISO before they reach the
    // browser: non-ISO output (e.g. `2026-10-22 10:49:31+00`) is not portable
    // to client-side `new Date` parsing. The cursor keeps the raw value so its
    // Postgres cast remains microsecond-exact.
    entries: rawEntries.map(entry => ({
      ...entry,
      created_at: new Date(entry.created_at).toISOString(),
      expiry_date: entry.expiry_date ? new Date(entry.expiry_date).toISOString() : null,
    })),
    nextCursor: hasMore && lastEntry ? encodeLedgerCursor(lastEntry) : null,
    hasMore,
    ...(includeSummary && summary ? { summary } : {}),
  };
}

export const ADMIN_CREDIT_TRANSACTIONS_DEFAULT_PAGE_SIZE = DEFAULT_PAGE_SIZE;
export const ADMIN_CREDIT_TRANSACTIONS_MAX_PAGE_SIZE = MAX_PAGE_SIZE;

export type AdminUserCreditTransaction = AdminCreditTransaction;

export type AdminCreditTransactionsPage = {
  entries: AdminUserCreditTransaction[];
  nextCursor: string | null;
  hasMore: boolean;
  summary: AdminCreditTransactionsSummary | null;
};

export async function getAdminCreditTransactionsForUserPage(
  kiloUserId: string,
  options: { cursor?: string | null; limit?: number; includeSummary?: boolean } = {}
): Promise<AdminCreditTransactionsPage> {
  const pageSize = options.limit ?? ADMIN_CREDIT_TRANSACTIONS_DEFAULT_PAGE_SIZE;
  const decoded = options.cursor ? decodeLedgerCursor(options.cursor) : null;
  const includeSummary = options.includeSummary !== false;

  // Bound the base table scan first, then join the creator only for the
  // selected page rows so join work stays O(page) instead of O(history).
  const pageRows = db
    .select({
      id: credit_transactions.id,
      amount_microdollars: credit_transactions.amount_microdollars,
      expiration_baseline_microdollars_used:
        credit_transactions.expiration_baseline_microdollars_used,
      is_free: credit_transactions.is_free,
      description: credit_transactions.description,
      stripe_payment_id: credit_transactions.stripe_payment_id,
      credit_category: credit_transactions.credit_category,
      expiry_date: credit_transactions.expiry_date,
      paid_credit_policy: credit_transactions.paid_credit_policy,
      credit_source: credit_transactions.credit_source,
      created_at: credit_transactions.created_at,
      created_by_kilo_user_id: credit_transactions.created_by_kilo_user_id,
    })
    .from(credit_transactions)
    .where(
      and(
        eq(credit_transactions.kilo_user_id, kiloUserId),
        isNull(credit_transactions.organization_id),
        decoded
          ? sql`(${credit_transactions.created_at}, ${credit_transactions.id}) < (${decoded.createdAt}::timestamptz, ${decoded.id}::uuid)`
          : undefined
      )
    )
    .orderBy(desc(credit_transactions.created_at), desc(credit_transactions.id))
    .limit(pageSize + 1)
    .as('credit_transactions_page');

  const [transactions, summaryRows] = await Promise.all([
    db
      .select({
        id: pageRows.id,
        amount_microdollars: pageRows.amount_microdollars,
        expiration_baseline_microdollars_used: pageRows.expiration_baseline_microdollars_used,
        is_free: pageRows.is_free,
        description: pageRows.description,
        stripe_payment_id: pageRows.stripe_payment_id,
        credit_category: pageRows.credit_category,
        expiry_date: pageRows.expiry_date,
        paid_credit_policy: pageRows.paid_credit_policy,
        credit_source: pageRows.credit_source,
        created_at: pageRows.created_at,
        created_by_kilo_user_id: pageRows.created_by_kilo_user_id,
        created_by_user_name: kilocode_users.google_user_name,
        created_by_user_email: kilocode_users.google_user_email,
      })
      .from(pageRows)
      .leftJoin(kilocode_users, eq(pageRows.created_by_kilo_user_id, kilocode_users.id))
      .orderBy(desc(pageRows.created_at), desc(pageRows.id)),
    includeSummary
      ? db
          .select({
            total_count: sql<number>`count(*)::int`,
            total_microdollars: sql<number>`coalesce(sum(${credit_transactions.amount_microdollars}), 0)::float`,
          })
          .from(credit_transactions)
          .where(
            and(
              eq(credit_transactions.kilo_user_id, kiloUserId),
              isNull(credit_transactions.organization_id)
            )
          )
      : Promise.resolve([]),
  ]);

  const hasMore = transactions.length > pageSize;
  const rawEntries = transactions.slice(0, pageSize);
  const lastEntry = rawEntries.at(-1);
  const summaryRow = summaryRows[0];

  return {
    entries: rawEntries.map(entry => ({
      ...entry,
      created_at: new Date(entry.created_at).toISOString(),
      expiry_date: entry.expiry_date ? new Date(entry.expiry_date).toISOString() : null,
    })),
    nextCursor: hasMore && lastEntry ? encodeLedgerCursor(lastEntry) : null,
    hasMore,
    summary: includeSummary
      ? {
          total_count: Number(summaryRow?.total_count ?? 0),
          total_microdollars: Number(summaryRow?.total_microdollars ?? 0),
        }
      : null,
  };
}

export const ADMIN_ORG_CREDIT_TRANSACTIONS_DEFAULT_LIMIT = 10;

export async function getAdminCreditTransactionsForOrganization(
  organizationId: Organization['id'],
  options: { limit?: number } = {}
) {
  const limit = options.limit ?? ADMIN_ORG_CREDIT_TRANSACTIONS_DEFAULT_LIMIT;

  // Bound the base table scan first, then join the creator only for the
  // selected rows so join work stays O(limit) instead of O(history).
  const closures = alias(credit_transactions, 'admin_org_credit_closures');
  const pageRows = db
    .select({
      id: credit_transactions.id,
      amount_microdollars: credit_transactions.amount_microdollars,
      consumed_microdollars: credit_transactions.consumed_microdollars,
      retired_microdollars: credit_transactions.retired_microdollars,
      expiration_baseline_microdollars_used:
        credit_transactions.expiration_baseline_microdollars_used,
      is_free: credit_transactions.is_free,
      paid_credit_policy: credit_transactions.paid_credit_policy,
      credit_source: credit_transactions.credit_source,
      description: credit_transactions.description,
      stripe_payment_id: credit_transactions.stripe_payment_id,
      coinbase_credit_block_id: credit_transactions.coinbase_credit_block_id,
      credit_category: credit_transactions.credit_category,
      expiry_date: credit_transactions.expiry_date,
      created_at: credit_transactions.created_at,
      created_by_kilo_user_id: credit_transactions.created_by_kilo_user_id,
    })
    .from(credit_transactions)
    .where(
      and(
        eq(credit_transactions.organization_id, organizationId),
        excludeOrganizationConsumptionTransactionsSql(credit_transactions.credit_category)
      )
    )
    .orderBy(desc(credit_transactions.created_at), desc(credit_transactions.id))
    .limit(limit)
    .as('credit_transactions_page');

  const [transactions, countRows] = await Promise.all([
    db
      .select({
        id: pageRows.id,
        amount_microdollars: pageRows.amount_microdollars,
        consumed_microdollars: pageRows.consumed_microdollars,
        retired_microdollars: pageRows.retired_microdollars,
        expiration_baseline_microdollars_used: pageRows.expiration_baseline_microdollars_used,
        is_free: pageRows.is_free,
        paid_credit_policy: pageRows.paid_credit_policy,
        credit_source: pageRows.credit_source,
        description: pageRows.description,
        stripe_payment_id: pageRows.stripe_payment_id,
        coinbase_credit_block_id: pageRows.coinbase_credit_block_id,
        credit_category: pageRows.credit_category,
        expiry_date: pageRows.expiry_date,
        is_closed: sql<boolean>`${exists(
          db
            .select({ id: closures.id })
            .from(closures)
            .where(
              and(
                eq(closures.organization_id, organizationId),
                eq(closures.original_transaction_id, pageRows.id),
                inArray(closures.credit_category, [...CREDIT_EXPIRATION_CLOSURE_CATEGORIES])
              )
            )
        )}`,
        is_kilo_pass_base: sql<boolean>`${exists(
          db
            .select({ id: kilo_pass_org_issuance_snapshots.id })
            .from(kilo_pass_org_issuance_snapshots)
            .where(eq(kilo_pass_org_issuance_snapshots.base_credit_transaction_id, pageRows.id))
        )}`,
        created_at: pageRows.created_at,
        created_by_kilo_user_id: pageRows.created_by_kilo_user_id,
        created_by_user_name: kilocode_users.google_user_name,
        created_by_user_email: kilocode_users.google_user_email,
      })
      .from(pageRows)
      .leftJoin(kilocode_users, eq(pageRows.created_by_kilo_user_id, kilocode_users.id))
      .orderBy(desc(pageRows.created_at), desc(pageRows.id)),
    db
      .select({
        total_count: sql<number>`count(*)::int`,
      })
      .from(credit_transactions)
      .where(
        and(
          eq(credit_transactions.organization_id, organizationId),
          excludeOrganizationConsumptionTransactionsSql(credit_transactions.credit_category)
        )
      ),
  ]);

  const nowMs = Date.now();
  return {
    transactions: transactions.map(
      ({ coinbase_credit_block_id, is_kilo_pass_base, ...transaction }) => {
        const isClosed = Boolean(transaction.is_closed);
        const expiryIso = transaction.expiry_date
          ? new Date(transaction.expiry_date).toISOString()
          : null;
        const canEditExpiry =
          isPromotionalGrantEligibleForExpiryEdit({
            amount_microdollars: transaction.amount_microdollars,
            is_free: transaction.is_free,
            paid_credit_policy: transaction.paid_credit_policy,
            credit_source: transaction.credit_source,
            credit_category: transaction.credit_category,
            stripe_payment_id: transaction.stripe_payment_id,
            coinbase_credit_block_id,
            is_kilo_pass_base: Boolean(is_kilo_pass_base),
          }) &&
          !isClosed &&
          transaction.consumed_microdollars + transaction.retired_microdollars <
            transaction.amount_microdollars &&
          (expiryIso === null || new Date(expiryIso).getTime() > nowMs);

        return {
          ...transaction,
          is_closed: isClosed,
          can_edit_expiry: canEditExpiry,
          created_at: new Date(transaction.created_at).toISOString(),
          expiry_date: expiryIso,
        };
      }
    ),
    total_count: Number(countRows[0]?.total_count ?? 0),
  };
}

function paidOrganizationCondition(organizationIds: readonly Organization['id'][]) {
  return and(
    inArray(credit_transactions.organization_id, [...organizationIds]),
    eq(credit_transactions.is_free, false)
  );
}

export async function hasUserPaidPersonallyWithNoPaidOrganization(
  kiloUserId: string,
  directOrganizationIds: readonly Organization['id'][]
): Promise<boolean> {
  const personalNonFreeTransaction = db
    .select({ id: credit_transactions.id })
    .from(credit_transactions)
    .where(
      and(
        eq(credit_transactions.kilo_user_id, kiloUserId),
        eq(credit_transactions.is_free, false),
        isNull(credit_transactions.organization_id)
      )
    );
  const noPaidOrganization =
    directOrganizationIds.length === 0
      ? sql`true`
      : notExists(
          db
            .select({ id: credit_transactions.id })
            .from(credit_transactions)
            .where(paidOrganizationCondition(directOrganizationIds))
        );
  const { rows } = await db.execute(
    sql`select (case when ${exists(personalNonFreeTransaction)} then ${noPaidOrganization} else false end) as "eligible"`
  );
  return z.object({ eligible: z.boolean() }).parse(rows[0]).eligible;
}

export async function hasOrganizationEverPaid(
  organizationId: Organization['id']
): Promise<boolean> {
  const result = await db.query.credit_transactions.findFirst({
    where: paidOrganizationCondition([organizationId]),
    columns: { id: true },
  });
  return result !== undefined;
}
