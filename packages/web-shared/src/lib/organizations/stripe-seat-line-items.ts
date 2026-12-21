import type Stripe from 'stripe';
import {
  STRIPE_ENTERPRISE_ANNUAL_PRICE_ID,
  STRIPE_ENTERPRISE_MONTHLY_PRICE_ID,
  STRIPE_ENTERPRISE_SUBSCRIPTION_PRODUCT_ID,
  STRIPE_TEAMS_ANNUAL_PRICE_ID,
  STRIPE_TEAMS_MONTHLY_PRICE_ID,
  STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID,
} from '@kilocode/web-shared/lib/config.server';

function nonEmpty(values: Array<string | undefined>): string[] {
  return values.filter((value): value is string => value != null && value.trim() !== '');
}

export const SEAT_PRODUCT_IDS = new Set(
  nonEmpty([STRIPE_TEAMS_SUBSCRIPTION_PRODUCT_ID, STRIPE_ENTERPRISE_SUBSCRIPTION_PRODUCT_ID])
);

export const SEAT_PRICE_IDS = new Set(
  nonEmpty([
    STRIPE_TEAMS_MONTHLY_PRICE_ID,
    STRIPE_TEAMS_ANNUAL_PRICE_ID,
    STRIPE_ENTERPRISE_MONTHLY_PRICE_ID,
    STRIPE_ENTERPRISE_ANNUAL_PRICE_ID,
  ])
);

export function isSeatLineItem(item: Stripe.SubscriptionItem): boolean {
  const productId = item.price.product;
  return typeof productId === 'string' && SEAT_PRODUCT_IDS.has(productId);
}

export type SeatInvoiceLineClassification = 'paid_seat' | 'seat';

/**
 * Classifies an invoice line by recognized seat product and price identifiers.
 * A recognized paid seat price identifies a paid seat line even when the
 * product identifier is absent. A recognized seat product identifies a seat
 * line whose price is not one of the configured paid seat prices, such as a
 * promotional seat. Other lines, including add-ons, are not seat lines.
 *
 * Subscription item shape and organization seat purchases are never used.
 */
export function classifySeatInvoiceLine(
  line: Stripe.InvoiceLineItem
): SeatInvoiceLineClassification | null {
  const priceId = line.pricing?.price_details?.price ?? null;
  if (priceId && SEAT_PRICE_IDS.has(priceId)) {
    return 'paid_seat';
  }
  const productId = line.pricing?.price_details?.product ?? null;
  if (productId && SEAT_PRODUCT_IDS.has(productId)) {
    return 'seat';
  }
  return null;
}

export function isSeatInvoiceLine(line: Stripe.InvoiceLineItem): boolean {
  return classifySeatInvoiceLine(line) !== null;
}

export function isPaidSeatInvoiceLine(line: Stripe.InvoiceLineItem): boolean {
  return classifySeatInvoiceLine(line) === 'paid_seat';
}
