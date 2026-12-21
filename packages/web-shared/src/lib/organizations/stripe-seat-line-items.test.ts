import { describe, expect, test } from '@jest/globals';
import type Stripe from 'stripe';
import {
  SEAT_PRICE_IDS,
  SEAT_PRODUCT_IDS,
  classifySeatInvoiceLine,
  isPaidSeatInvoiceLine,
  isSeatInvoiceLine,
  isSeatLineItem,
} from '@kilocode/web-shared/lib/organizations/stripe-seat-line-items';

const seatProductIds = [...SEAT_PRODUCT_IDS];
const seatPriceIds = [...SEAT_PRICE_IDS];

function invoiceLine(overrides: {
  price?: string;
  product?: string;
  metadata?: Stripe.Metadata;
  parent?: Stripe.InvoiceLineItem['parent'];
}): Stripe.InvoiceLineItem {
  return {
    id: 'il_test',
    object: 'line_item',
    amount: 1000,
    currency: 'usd',
    pricing:
      overrides.price || overrides.product
        ? {
            type: 'price_details',
            price_details: {
              price: overrides.price ?? 'price_other',
              product: overrides.product ?? 'prod_other',
            },
            unit_amount_decimal: null,
          }
        : null,
    metadata: overrides.metadata ?? {},
    parent: overrides.parent ?? null,
  } as unknown as Stripe.InvoiceLineItem;
}

describe('seat line identifiers', () => {
  test('loads configured seat product and price identifiers', () => {
    expect(seatProductIds.length).toBeGreaterThan(0);
    expect(seatPriceIds.length).toBeGreaterThan(0);
  });

  test.each(seatProductIds)('classifies seat product %s as a seat line', productId => {
    const line = invoiceLine({ product: productId, price: 'price_other' });
    expect(classifySeatInvoiceLine(line)).toBe('seat');
    expect(isSeatInvoiceLine(line)).toBe(true);
    expect(isPaidSeatInvoiceLine(line)).toBe(false);
  });

  test.each(seatPriceIds)('classifies seat price %s as a paid seat line', priceId => {
    const line = invoiceLine({ price: priceId, product: 'prod_other' });
    expect(classifySeatInvoiceLine(line)).toBe('paid_seat');
    expect(isSeatInvoiceLine(line)).toBe(true);
    expect(isPaidSeatInvoiceLine(line)).toBe(true);
  });

  test('recognizes a seat product and price pair as paid seat', () => {
    const line = invoiceLine({ product: seatProductIds[0], price: seatPriceIds[0] });
    expect(classifySeatInvoiceLine(line)).toBe('paid_seat');
  });

  test('rejects add-ons even when they carry seat metadata or subscription item shape', () => {
    const line = invoiceLine({
      product: 'prod_addon',
      price: 'price_addon',
      metadata: { seats: '5', type: 'seats' },
      parent: {
        type: 'subscription_item_details',
        invoice_item_details: null,
        subscription_item_details: {
          invoice_item: null,
          proration: false,
          proration_details: null,
          subscription: 'sub_seat',
          subscription_item: 'si_seat',
        },
      },
    });
    expect(classifySeatInvoiceLine(line)).toBeNull();
    expect(isSeatInvoiceLine(line)).toBe(false);
    expect(isPaidSeatInvoiceLine(line)).toBe(false);
  });

  test('rejects a line without pricing', () => {
    expect(classifySeatInvoiceLine(invoiceLine({}))).toBeNull();
  });

  test('keeps subscription line classification by recognized seat product', () => {
    const item = {
      price: { product: seatProductIds[0], id: seatPriceIds[0] },
    } as unknown as Stripe.SubscriptionItem;
    expect(isSeatLineItem(item)).toBe(true);
    expect(
      isSeatLineItem({
        price: { product: 'prod_addon', id: 'price_addon' },
      } as unknown as Stripe.SubscriptionItem)
    ).toBe(false);
  });
});
