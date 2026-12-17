import type Stripe from 'stripe';

import { assertNonNegativeSafeInteger } from '@kilocode/web-shared/lib/service-fees/values';

export const SERVICE_FEE_REFUND_PRODUCT_METADATA_KEY = 'serviceFeeRefundProductMinor';
export const SERVICE_FEE_REFUND_FEE_METADATA_KEY = 'serviceFeeRefundFeeMinor';

const PAGE_SIZE = 100;
const COUNTED_REFUND_STATUSES = new Set(['succeeded', 'pending']);
const DEAD_REFUND_STATUSES = new Set(['failed', 'canceled']);

/** A refund that moved, or is moving, money: the statuses fee allocation sums. */
export function isCountedRefund(refund: Pick<Stripe.Refund, 'status'>): boolean {
  return COUNTED_REFUND_STATUSES.has(refund.status ?? '');
}

/**
 * A refund that has not failed or been canceled, including ones that still
 * need customer action. Use this wherever an unfinished refund must block a
 * duplicate or count against a fee-only decision.
 */
export function isLiveRefund(refund: Pick<Stripe.Refund, 'status'>): boolean {
  return !DEAD_REFUND_STATUSES.has(refund.status ?? '');
}

export type ServiceFeeRefundPage<T> = {
  data: T[];
  has_more: boolean;
};

export type ServiceFeeRefundLister = {
  refunds: {
    list(params: {
      charge: string;
      limit?: number;
      starting_after?: string;
    }): Promise<ServiceFeeRefundPage<Stripe.Refund>>;
  };
};

export type ServiceFeeRefundAllocation = {
  productMinor: number;
  feeMinor: number;
};

export function buildServiceFeeRefundAllocationMetadata(allocation: ServiceFeeRefundAllocation): {
  [SERVICE_FEE_REFUND_PRODUCT_METADATA_KEY]: string;
  [SERVICE_FEE_REFUND_FEE_METADATA_KEY]: string;
} {
  assertNonNegativeSafeInteger(allocation.productMinor, 'productMinor');
  assertNonNegativeSafeInteger(allocation.feeMinor, 'feeMinor');
  return {
    [SERVICE_FEE_REFUND_PRODUCT_METADATA_KEY]: String(allocation.productMinor),
    [SERVICE_FEE_REFUND_FEE_METADATA_KEY]: String(allocation.feeMinor),
  };
}

export function parseServiceFeeRefundAllocationMetadata(
  metadata: Stripe.Metadata | Stripe.MetadataParam | null | undefined
): ServiceFeeRefundAllocation | null {
  if (!metadata) return null;
  const productMinor = parseMinorMetadata(metadata[SERVICE_FEE_REFUND_PRODUCT_METADATA_KEY]);
  const feeMinor = parseMinorMetadata(metadata[SERVICE_FEE_REFUND_FEE_METADATA_KEY]);
  if (productMinor === null || feeMinor === null) return null;
  return { productMinor, feeMinor };
}

export async function listAllChargeRefunds(
  stripe: ServiceFeeRefundLister,
  chargeId: string
): Promise<Stripe.Refund[]> {
  const rows: Stripe.Refund[] = [];
  let startingAfter: string | undefined;

  for (;;) {
    const page = await stripe.refunds.list({
      charge: chargeId,
      limit: PAGE_SIZE,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    rows.push(...page.data);
    if (!page.has_more) return rows;
    const cursor = page.data.at(-1)?.id;
    if (!cursor) {
      throw new Error('stripe page is marked has_more without a cursor');
    }
    startingAfter = cursor;
  }
}

/**
 * Returns the live refunds on one charge that are verified fee-only refunds.
 * Verification uses authoritative charge and fee evidence: the charge must
 * have a positive refunded amount that is not the full charge and is covered
 * by its live refunds, every candidate refund must match its allocation
 * metadata with productMinor 0 and feeMinor positive equal to the refund
 * amount, and the cumulative fee refunds must not exceed the charged fee.
 * An over-cap or inconsistent refund set verifies no refunds.
 */
export function getVerifiedServiceFeeOnlyRefundIds(params: {
  charge: Pick<Stripe.Charge, 'amount' | 'amount_refunded'>;
  chargedFeeMinor: number;
  refunds: readonly Stripe.Refund[];
}): ReadonlySet<string> {
  const { charge, chargedFeeMinor, refunds } = params;
  if (
    !Number.isSafeInteger(chargedFeeMinor) ||
    chargedFeeMinor <= 0 ||
    !Number.isFinite(charge.amount) ||
    charge.amount <= 0 ||
    !Number.isFinite(charge.amount_refunded) ||
    charge.amount_refunded <= 0 ||
    charge.amount_refunded >= charge.amount
  ) {
    return new Set();
  }

  const live = refunds.filter(isLiveRefund);
  if (live.length === 0) return new Set();

  let liveRefundTotalMinor = 0;
  for (const refund of live) {
    liveRefundTotalMinor +=
      typeof refund.amount === 'number' && Number.isFinite(refund.amount)
        ? Math.max(0, refund.amount)
        : 0;
  }
  if (charge.amount_refunded > liveRefundTotalMinor) return new Set();

  let feeRefundedMinor = 0;
  const verified = new Set<string>();
  for (const refund of live) {
    const allocation = parseServiceFeeRefundAllocationMetadata(refund.metadata);
    if (
      !allocation ||
      allocation.productMinor !== 0 ||
      allocation.feeMinor <= 0 ||
      refund.amount !== allocation.feeMinor
    ) {
      continue;
    }
    feeRefundedMinor += refund.amount;
    verified.add(refund.id);
  }
  if (verified.size === 0 || feeRefundedMinor > chargedFeeMinor) return new Set();
  return verified;
}

/**
 * True when every live refund on the charge is a verified fee-only refund.
 * Ambiguous, unverified, or over-cap refunds return false.
 */
export function isServiceFeeOnlyRefundedChargeEvidence(params: {
  charge: Pick<Stripe.Charge, 'amount' | 'amount_refunded'>;
  chargedFeeMinor: number;
  refunds: readonly Stripe.Refund[];
}): boolean {
  const liveCount = params.refunds.filter(isLiveRefund).length;
  if (liveCount === 0) return false;
  return getVerifiedServiceFeeOnlyRefundIds(params).size === liveCount;
}

/**
 * True when the charge's refunds returned only service fee and left the
 * purchase intact, so they must not trigger adverse-payment handling. Every
 * live refund must claim fee only in its metadata and its amount must equal
 * that fee, the fee refunds together cannot exceed the charged fee, and the
 * charge cannot be fully refunded.
 */
export async function isServiceFeeOnlyRefundedCharge(params: {
  charge: Pick<Stripe.Charge, 'id' | 'amount' | 'amount_refunded'>;
  chargedFeeMinor: number;
  stripe: ServiceFeeRefundLister;
}): Promise<boolean> {
  if (params.chargedFeeMinor <= 0 || params.charge.amount_refunded >= params.charge.amount) {
    return false;
  }
  const refunds = await listAllChargeRefunds(params.stripe, params.charge.id);
  return isServiceFeeOnlyRefundedChargeEvidence({
    charge: params.charge,
    chargedFeeMinor: params.chargedFeeMinor,
    refunds,
  });
}

function parseMinorMetadata(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
  return parsed;
}
