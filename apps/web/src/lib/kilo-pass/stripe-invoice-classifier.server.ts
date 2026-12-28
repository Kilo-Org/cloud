import 'server-only';

import type Stripe from 'stripe';

import { getKnownStripePriceIdsForKiloPass } from '@kilocode/web-shared/lib/kilo-pass/stripe-price-ids.server';
import { getKiloPassMetadataFromStripeMetadata } from '@kilocode/web-shared/lib/kilo-pass/stripe-handlers-metadata';
import { getOrganizationKiloPassMetadata } from '@kilocode/web-shared/lib/kilo-pass-org/stripe-metadata';
import { isServiceFeeInvoiceLine } from '@kilocode/web-shared/lib/service-fees/stripe-lines';

function getInvoiceLinePriceIds(invoice: Stripe.Invoice): string[] {
  const ids: string[] = [];
  const lines = invoice.lines?.data ?? [];

  for (const line of lines) {
    if (isServiceFeeInvoiceLine(line)) continue;
    const priceId = line.pricing?.price_details?.price ?? null;
    if (priceId) ids.push(priceId);
  }

  return ids;
}

/**
 * Strong Kilo Pass invoice classifier: match invoice line-item `price.id` against our known Kilo
 * Pass price IDs.
 */
export function invoiceLooksLikeKiloPassByPriceId(invoice: Stripe.Invoice): boolean {
  const invoiceLinePriceIds = getInvoiceLinePriceIds(invoice);
  if (invoiceLinePriceIds.length === 0) return false;

  const knownIds = getKnownStripePriceIdsForKiloPass();
  const knownIdSet = new Set(knownIds);

  return invoiceLinePriceIds.some(id => knownIdSet.has(id));
}

/** Organization Pass metadata wins because it intentionally reuses personal Pass prices. */
export function invoiceLooksLikeOrganizationKiloPass(invoice: Stripe.Invoice): boolean {
  return getOrganizationKiloPassMetadata(invoice.parent?.subscription_details?.metadata) !== null;
}

export type KiloPassInvoiceKind = 'organization' | 'personal';

/**
 * Single source of truth for routing and handling Kilo Pass invoices. Organization metadata
 * always wins because organization Pass intentionally reuses personal Pass price IDs.
 */
export function classifyKiloPassInvoice(invoice: Stripe.Invoice): KiloPassInvoiceKind | null {
  if (invoiceLooksLikeOrganizationKiloPass(invoice)) return 'organization';

  if (
    invoiceLooksLikeKiloPassByPriceId(invoice) ||
    getKiloPassMetadataFromStripeMetadata(invoice.parent?.subscription_details?.metadata) !== null
  ) {
    return 'personal';
  }

  return null;
}
