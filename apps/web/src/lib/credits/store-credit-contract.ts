import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

import type { KiloPassPaymentProvider } from '@kilocode/web-shared/lib/kilo-pass/enums';

/**
 * Persisted store-credit ledger and audit contracts. Writers, readers, and
 * classifiers all consume these definitions so changes to the stored formats
 * cannot silently break refund/reversal pairing, email eligibility, or
 * credit-history classification.
 */

export const STORE_CREDIT_REFUND_CATEGORY_PREFIX = 'store-credit-refund';
export const STORE_CREDIT_REFUND_REVERSAL_CATEGORY_PREFIX = 'store-credit-refund-reversal';
export const STORE_CREDIT_PACK_AUDIT_KIND = 'store_credit_pack';

const STORE_CREDIT_PACK_AUDIT_KEYS = {
  kind: 'kind',
  paymentProvider: 'paymentProvider',
  productId: 'productId',
  providerTransactionId: 'providerTransactionId',
  environment: 'environment',
  amountUsd: 'amountUsd',
  firstCreditPackPurchase: 'firstCreditPackPurchase',
} as const;

export const STORE_CREDIT_PACK_PRODUCTION_ENVIRONMENT = 'Production';

export type StoreCreditPackAuditPayload = {
  kind: typeof STORE_CREDIT_PACK_AUDIT_KIND;
  paymentProvider: KiloPassPaymentProvider;
  productId: string;
  providerTransactionId: string;
  environment: string;
  amountUsd: number;
  firstCreditPackPurchase?: true;
};

function categoryFor(
  prefix: string,
  params: { paymentProvider: KiloPassPaymentProvider; providerTransactionId: string; cycle: number }
): string {
  const base = `${prefix}:${params.paymentProvider}:${params.providerTransactionId}`;
  return params.cycle <= 1 ? base : `${base}:${params.cycle}`;
}

/**
 * The uniqueness key of a refund clawback on a store credit pack, scoped to the
 * purchase (`<provider>:<providerTransactionId>`), since one pack is one
 * purchase. A purchase the store refunds, reverses, and refunds again gets one
 * clawback per refund cycle, numbered from the first.
 */
export function storeCreditRefundCategory(params: {
  paymentProvider: KiloPassPaymentProvider;
  providerTransactionId: string;
  cycle: number;
}): string {
  return categoryFor(STORE_CREDIT_REFUND_CATEGORY_PREFIX, params);
}

/** The mirror key of the compensating grant that reinstates such a clawback. */
export function storeCreditRefundReversalCategory(params: {
  paymentProvider: KiloPassPaymentProvider;
  providerTransactionId: string;
  cycle: number;
}): string {
  return categoryFor(STORE_CREDIT_REFUND_REVERSAL_CATEGORY_PREFIX, params);
}

/** SQL prefix shared by a purchase's cycle-numbered clawback categories. */
export function storeCreditRefundCategoryPrefixSql(
  paymentProvider: SQLWrapper | string,
  providerTransactionId: SQLWrapper | string
): SQL {
  return sql`${`${STORE_CREDIT_REFUND_CATEGORY_PREFIX}:`} || ${paymentProvider} || ':' || ${providerTransactionId}`;
}

/** SQL expression deriving a clawback's mirror restoration category. */
export function storeCreditRefundReversalCategoryFromClawbackSql(
  clawbackCategory: SQLWrapper
): SQL {
  return sql`${`${STORE_CREDIT_REFUND_REVERSAL_CATEGORY_PREFIX}:`} || substr(${clawbackCategory}, length(${`${STORE_CREDIT_REFUND_CATEGORY_PREFIX}:`}) + 1)`;
}

/**
 * Extracts the provider from a persisted store refund clawback category.
 * Reversal categories never match because their prefix does not end in `:` at
 * the refund prefix boundary.
 */
export function parseStoreCreditRefundCategory(
  creditCategory: string | null
): { provider: string } | null {
  if (creditCategory === null) return null;
  const prefix = `${STORE_CREDIT_REFUND_CATEGORY_PREFIX}:`;
  if (!creditCategory.startsWith(prefix)) return null;
  const rest = creditCategory.slice(prefix.length);
  const separator = rest.indexOf(':');
  if (separator <= 0) return null;
  return { provider: rest.slice(0, separator) };
}

export function createStoreCreditPackAuditPayload(params: {
  paymentProvider: KiloPassPaymentProvider;
  productId: string;
  providerTransactionId: string;
  environment: string;
  amountUsd: number;
  firstCreditPackPurchase: boolean;
}): StoreCreditPackAuditPayload {
  return {
    [STORE_CREDIT_PACK_AUDIT_KEYS.kind]: STORE_CREDIT_PACK_AUDIT_KIND,
    [STORE_CREDIT_PACK_AUDIT_KEYS.paymentProvider]: params.paymentProvider,
    [STORE_CREDIT_PACK_AUDIT_KEYS.productId]: params.productId,
    [STORE_CREDIT_PACK_AUDIT_KEYS.providerTransactionId]: params.providerTransactionId,
    [STORE_CREDIT_PACK_AUDIT_KEYS.environment]: params.environment,
    [STORE_CREDIT_PACK_AUDIT_KEYS.amountUsd]: params.amountUsd,
    ...(params.firstCreditPackPurchase
      ? { [STORE_CREDIT_PACK_AUDIT_KEYS.firstCreditPackPurchase]: true as const }
      : {}),
  };
}

/** JSONB containment predicate for store-credit pack audit payloads. */
export function storeCreditPackAuditMatchesSql(
  payloadColumn: SQLWrapper,
  match: {
    environment?: typeof STORE_CREDIT_PACK_PRODUCTION_ENVIRONMENT;
    firstCreditPackPurchase?: true;
  } = {}
): SQL {
  const expected: Record<string, unknown> = {
    [STORE_CREDIT_PACK_AUDIT_KEYS.kind]: STORE_CREDIT_PACK_AUDIT_KIND,
  };
  if (match.environment !== undefined) {
    expected[STORE_CREDIT_PACK_AUDIT_KEYS.environment] = match.environment;
  }
  if (match.firstCreditPackPurchase !== undefined) {
    expected[STORE_CREDIT_PACK_AUDIT_KEYS.firstCreditPackPurchase] = match.firstCreditPackPurchase;
  }
  return sql`${payloadColumn} @> ${JSON.stringify(expected)}::jsonb`;
}
