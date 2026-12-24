/**
 * Read side of the Kilo Pass credit ledger: a newest-first, keyset-paginated
 * page of one subscription's issued credits and upgrade adjustments.
 *
 * The ledger combines its sources in one SQL UNION ALL ordered by
 * `(created_at DESC, id DESC)`. Each branch and the outer query apply the same
 * `LIMIT (limit + 1)` and, after a cursor, the keyset predicate
 * `(created_at, id) < (cursorCreatedAt, cursorId)`. The cursor carries a
 * PostgreSQL timestamptz as UTC text with microsecond precision because
 * normalizing through a JS Date truncates microseconds and silently skips rows
 * that share a millisecond.
 */

import { sql, type SQL } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import {
  credit_transactions,
  kilo_pass_audit_log,
  kilo_pass_issuance_items,
  kilo_pass_issuances,
  kilo_pass_store_purchases,
} from '@kilocode/db/schema';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
  KiloPassIssuanceItemKind,
  KiloPassPaymentProvider,
} from '@kilocode/web-shared/lib/kilo-pass/enums';

export const KILO_PASS_CREDIT_HISTORY_DEFAULT_LIMIT = 25;
export const KILO_PASS_CREDIT_HISTORY_MAX_LIMIT = 100;

export type KiloPassCreditHistoryCursor = {
  createdAt: string;
  id: string;
};

export type KiloPassCreditHistoryEntry = {
  id: string;
  date: string;
  amountUsd: number;
  kind: KiloPassIssuanceItemKind;
  description: string;
  expiryDate: string | null;
};

export type KiloPassCreditHistoryPage = {
  entries: KiloPassCreditHistoryEntry[];
  hasMore: boolean;
  cursor: string | null;
};

export type KiloPassCreditHistoryQueryParams = {
  kiloUserId: string;
  subscriptionId: string;
  paymentProvider: KiloPassPaymentProvider;
  cursor: KiloPassCreditHistoryCursor | null;
  limit: number;
};

export type KiloPassCreditHistoryPageParams = {
  kiloUserId: string;
  subscriptionId: string;
  paymentProvider: KiloPassPaymentProvider;
  cursor?: string | null;
  limit?: number;
};

type CreditHistorySqlRow = {
  id: string;
  kind: string;
  amount_usd: string | number | null;
  amount_microdollars: string | number | bigint | null;
  created_at_precise: string;
  description: string | null;
  expiry_date: string | null;
};

const CURSOR_SEPARATOR = '|';
const CURSOR_TIMESTAMP_PATTERN = /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const CURSOR_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function invalidCursorError(): TRPCError {
  return new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid credit history cursor.' });
}

function isValidUtcTimestamp(value: string): boolean {
  if (!CURSOR_TIMESTAMP_PATTERN.test(value)) return false;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return false;
  // Date normalizes impossible dates (for example February 31) instead of rejecting them.
  return parsed.toISOString().slice(0, 19) === value.slice(0, 19);
}

export function encodeCreditHistoryCursor(cursor: KiloPassCreditHistoryCursor): string {
  return `${cursor.createdAt}${CURSOR_SEPARATOR}${cursor.id}`;
}

export function decodeCreditHistoryCursor(cursor: string): KiloPassCreditHistoryCursor {
  const separatorIndex = cursor.indexOf(CURSOR_SEPARATOR);
  if (separatorIndex <= 0) throw invalidCursorError();

  const createdAt = cursor.slice(0, separatorIndex);
  const id = cursor.slice(separatorIndex + 1);
  if (!isValidUtcTimestamp(createdAt) || !CURSOR_ID_PATTERN.test(id)) {
    throw invalidCursorError();
  }

  return { createdAt, id };
}

function roundToCents(usd: number): number {
  return Math.round(usd * 100) / 100;
}

function utcTimestampTextSql(column: SQL): SQL<string> {
  return sql<string>`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

function keysetPredicateSql(params: {
  createdAt: SQL;
  id: SQL;
  cursor: KiloPassCreditHistoryCursor | null;
}): SQL {
  if (!params.cursor) return sql`true`;
  return sql`(${params.createdAt}, ${params.id}) < (${params.cursor.createdAt}::timestamptz, ${params.cursor.id}::uuid)`;
}

function issuanceItemsBranch(params: {
  subscriptionId: string;
  cursor: KiloPassCreditHistoryCursor | null;
  fetchLimit: number;
}): SQL {
  return sql`(
    SELECT
      ${kilo_pass_issuance_items.id} AS id,
      ${kilo_pass_issuance_items.kind} AS kind,
      ${kilo_pass_issuance_items.amount_usd} AS amount_usd,
      NULL::bigint AS amount_microdollars,
      ${credit_transactions.created_at} AS created_at,
      ${utcTimestampTextSql(sql`${credit_transactions.created_at}`)} AS created_at_precise,
      ${credit_transactions.description} AS description,
      ${credit_transactions.expiry_date}::text AS expiry_date
    FROM ${kilo_pass_issuance_items}
    INNER JOIN ${kilo_pass_issuances}
      ON ${kilo_pass_issuance_items.kilo_pass_issuance_id} = ${kilo_pass_issuances.id}
    INNER JOIN ${credit_transactions}
      ON ${kilo_pass_issuance_items.credit_transaction_id} = ${credit_transactions.id}
    WHERE ${kilo_pass_issuances.kilo_pass_subscription_id} = ${params.subscriptionId}::uuid
      AND ${keysetPredicateSql({
        createdAt: sql`${credit_transactions.created_at}`,
        id: sql`${kilo_pass_issuance_items.id}`,
        cursor: params.cursor,
      })}
    ORDER BY ${credit_transactions.created_at} DESC, ${kilo_pass_issuance_items.id} DESC
    LIMIT ${params.fetchLimit}
  )`;
}

function auditUpgradeTopUpsBranch(params: {
  subscriptionId: string;
  cursor: KiloPassCreditHistoryCursor | null;
  fetchLimit: number;
}): SQL {
  return sql`(
    SELECT
      ${credit_transactions.id} AS id,
      ${KiloPassIssuanceItemKind.Base}::text AS kind,
      NULL::numeric AS amount_usd,
      ${credit_transactions.amount_microdollars} AS amount_microdollars,
      ${credit_transactions.created_at} AS created_at,
      ${utcTimestampTextSql(sql`${credit_transactions.created_at}`)} AS created_at_precise,
      ${credit_transactions.description} AS description,
      ${credit_transactions.expiry_date}::text AS expiry_date
    FROM ${kilo_pass_audit_log}
    INNER JOIN ${credit_transactions}
      ON ${kilo_pass_audit_log.related_credit_transaction_id} = ${credit_transactions.id}
    WHERE ${kilo_pass_audit_log.kilo_pass_subscription_id} = ${params.subscriptionId}::uuid
      AND ${kilo_pass_audit_log.action} = ${KiloPassAuditLogAction.BaseCreditsIssued}
      AND ${kilo_pass_audit_log.result} = ${KiloPassAuditLogResult.Success}
      AND starts_with(${credit_transactions.stripe_payment_id}, 'kilo-pass-base-upgrade-topup:')
      AND ${keysetPredicateSql({
        createdAt: sql`${credit_transactions.created_at}`,
        id: sql`${credit_transactions.id}`,
        cursor: params.cursor,
      })}
    ORDER BY ${credit_transactions.created_at} DESC, ${credit_transactions.id} DESC
    LIMIT ${params.fetchLimit}
  )`;
}

function storeUpgradePrefixes() {
  const providerTransactionCreditPrefix = sql<string>`('kilo-pass:' || ${kilo_pass_store_purchases.payment_provider} || ':' || ${kilo_pass_store_purchases.provider_transaction_id})`;
  const upgradeRefundCategory = sql<string>`('kilo-pass-upgrade-refund:' || ${kilo_pass_store_purchases.payment_provider} || ':' || ${kilo_pass_store_purchases.provider_transaction_id})`;
  const upgradeBonusCategoryPrefix = sql<string>`('kilo-pass-upgrade-bonus-reversal:' || ${kilo_pass_store_purchases.payment_provider} || ':' || ${kilo_pass_store_purchases.provider_transaction_id} || ':%')`;
  const upgradePromoCategoryPrefix = sql<string>`('kilo-pass-upgrade-bonus-reversal:' || ${kilo_pass_store_purchases.payment_provider} || ':' || ${kilo_pass_store_purchases.provider_transaction_id} || ':' || ${KiloPassIssuanceItemKind.PromoFirstMonth50Pct}::text || ':%')`;

  return {
    providerTransactionCreditPrefix,
    upgradeRefundCategory,
    upgradeBonusCategoryPrefix,
    upgradePromoCategoryPrefix,
  };
}

function displacedBaseBranch(params: {
  kiloUserId: string;
  subscriptionId: string;
  paymentProvider: KiloPassPaymentProvider;
  cursor: KiloPassCreditHistoryCursor | null;
  fetchLimit: number;
}): SQL {
  const { providerTransactionCreditPrefix } = storeUpgradePrefixes();

  return sql`(
    SELECT
      ${credit_transactions.id} AS id,
      ${KiloPassIssuanceItemKind.Base}::text AS kind,
      NULL::numeric AS amount_usd,
      ${credit_transactions.amount_microdollars} AS amount_microdollars,
      ${credit_transactions.created_at} AS created_at,
      ${utcTimestampTextSql(sql`${credit_transactions.created_at}`)} AS created_at_precise,
      ${credit_transactions.description} AS description,
      ${credit_transactions.expiry_date}::text AS expiry_date
    FROM ${credit_transactions}
    INNER JOIN ${kilo_pass_store_purchases}
      ON ${kilo_pass_store_purchases.kilo_pass_subscription_id} = ${params.subscriptionId}::uuid
      AND ${kilo_pass_store_purchases.kilo_user_id} = ${params.kiloUserId}
      AND ${kilo_pass_store_purchases.payment_provider} = ${params.paymentProvider}
      AND ${credit_transactions.stripe_payment_id} = ${providerTransactionCreditPrefix}
    WHERE ${credit_transactions.kilo_user_id} = ${params.kiloUserId}
      AND ${credit_transactions.organization_id} IS NULL
      AND ${credit_transactions.amount_microdollars} > 0
      AND NOT EXISTS (
        SELECT 1
        FROM ${kilo_pass_issuance_items}
        WHERE ${kilo_pass_issuance_items.credit_transaction_id} = ${credit_transactions.id}
      )
      AND ${keysetPredicateSql({
        createdAt: sql`${credit_transactions.created_at}`,
        id: sql`${credit_transactions.id}`,
        cursor: params.cursor,
      })}
    ORDER BY ${credit_transactions.created_at} DESC, ${credit_transactions.id} DESC
    LIMIT ${params.fetchLimit}
  )`;
}

function storeUpgradeAdjustmentsBranch(params: {
  kiloUserId: string;
  subscriptionId: string;
  paymentProvider: KiloPassPaymentProvider;
  cursor: KiloPassCreditHistoryCursor | null;
  fetchLimit: number;
}): SQL {
  const { upgradeRefundCategory, upgradeBonusCategoryPrefix, upgradePromoCategoryPrefix } =
    storeUpgradePrefixes();

  return sql`(
    SELECT
      ${credit_transactions.id} AS id,
      (CASE
        WHEN ${credit_transactions.credit_category} LIKE ${upgradePromoCategoryPrefix}
          THEN ${KiloPassIssuanceItemKind.PromoFirstMonth50Pct}::text
        WHEN ${credit_transactions.credit_category} LIKE ${upgradeBonusCategoryPrefix}
          THEN ${KiloPassIssuanceItemKind.Bonus}::text
        ELSE ${KiloPassIssuanceItemKind.Base}::text
      END) AS kind,
      NULL::numeric AS amount_usd,
      ${credit_transactions.amount_microdollars} AS amount_microdollars,
      ${credit_transactions.created_at} AS created_at,
      ${utcTimestampTextSql(sql`${credit_transactions.created_at}`)} AS created_at_precise,
      ${credit_transactions.description} AS description,
      ${credit_transactions.expiry_date}::text AS expiry_date
    FROM ${credit_transactions}
    INNER JOIN ${kilo_pass_store_purchases}
      ON ${kilo_pass_store_purchases.kilo_pass_subscription_id} = ${params.subscriptionId}::uuid
      AND ${kilo_pass_store_purchases.kilo_user_id} = ${params.kiloUserId}
      AND ${kilo_pass_store_purchases.payment_provider} = ${params.paymentProvider}
      AND (${credit_transactions.credit_category} = ${upgradeRefundCategory}
        OR ${credit_transactions.credit_category} LIKE ${upgradeBonusCategoryPrefix})
    WHERE ${credit_transactions.kilo_user_id} = ${params.kiloUserId}
      AND ${credit_transactions.organization_id} IS NULL
      AND ${keysetPredicateSql({
        createdAt: sql`${credit_transactions.created_at}`,
        id: sql`${credit_transactions.id}`,
        cursor: params.cursor,
      })}
    ORDER BY ${credit_transactions.created_at} DESC, ${credit_transactions.id} DESC
    LIMIT ${params.fetchLimit}
  )`;
}

export function buildKiloPassCreditHistoryQuery(params: KiloPassCreditHistoryQueryParams): SQL {
  const fetchLimit = params.limit + 1;
  const branches = [
    issuanceItemsBranch({
      subscriptionId: params.subscriptionId,
      cursor: params.cursor,
      fetchLimit,
    }),
    auditUpgradeTopUpsBranch({
      subscriptionId: params.subscriptionId,
      cursor: params.cursor,
      fetchLimit,
    }),
  ];

  if (params.paymentProvider !== KiloPassPaymentProvider.Stripe) {
    branches.push(
      displacedBaseBranch({
        kiloUserId: params.kiloUserId,
        subscriptionId: params.subscriptionId,
        paymentProvider: params.paymentProvider,
        cursor: params.cursor,
        fetchLimit,
      }),
      storeUpgradeAdjustmentsBranch({
        kiloUserId: params.kiloUserId,
        subscriptionId: params.subscriptionId,
        paymentProvider: params.paymentProvider,
        cursor: params.cursor,
        fetchLimit,
      })
    );
  }

  return sql`
    SELECT
      history.id,
      history.kind,
      history.amount_usd,
      history.amount_microdollars,
      history.created_at_precise,
      history.description,
      history.expiry_date
    FROM (${sql.join(branches, sql` UNION ALL `)}) AS history
    ORDER BY history.created_at DESC, history.id DESC
    LIMIT ${fetchLimit}
  `;
}

function toCreditHistoryEntry(row: CreditHistorySqlRow): KiloPassCreditHistoryEntry {
  const kind = row.kind as KiloPassIssuanceItemKind;
  const amountUsd =
    row.amount_usd !== null && row.amount_usd !== undefined
      ? Number(row.amount_usd)
      : roundToCents(fromMicrodollars(Number(row.amount_microdollars ?? 0)));

  return {
    id: row.id,
    date: new Date(row.created_at_precise).toISOString(),
    amountUsd,
    kind,
    description: row.description ?? `${kind} credits`,
    expiryDate: row.expiry_date,
  };
}

export async function getKiloPassCreditHistoryPage(
  params: KiloPassCreditHistoryPageParams
): Promise<KiloPassCreditHistoryPage> {
  const cursor = params.cursor != null ? decodeCreditHistoryCursor(params.cursor) : null;
  const limit = Math.min(
    Math.max(1, params.limit ?? KILO_PASS_CREDIT_HISTORY_DEFAULT_LIMIT),
    KILO_PASS_CREDIT_HISTORY_MAX_LIMIT
  );
  const query = buildKiloPassCreditHistoryQuery({
    kiloUserId: params.kiloUserId,
    subscriptionId: params.subscriptionId,
    paymentProvider: params.paymentProvider,
    cursor,
    limit,
  });
  const { rows } = await db.execute<CreditHistorySqlRow>(query);
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows.at(-1);

  return {
    entries: pageRows.map(toCreditHistoryEntry),
    hasMore,
    cursor:
      hasMore && last
        ? encodeCreditHistoryCursor({ createdAt: last.created_at_precise, id: last.id })
        : null,
  };
}
