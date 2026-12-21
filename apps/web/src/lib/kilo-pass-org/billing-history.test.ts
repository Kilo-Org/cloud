import { describe, expect, it, jest } from '@jest/globals';
import type Stripe from 'stripe';
import { listKiloPassOrganizationInvoices } from './billing-history';

function invoice(id: string, itemId: string) {
  return {
    id,
    lines: {
      data: [
        {
          parent: { subscription_item_details: { subscription_item: itemId } },
        },
      ],
    },
  } as Stripe.Invoice;
}

describe('organization Kilo Pass billing history', () => {
  it('omits seat-only invoices and scans subsequent pages for pass invoices', async () => {
    const listInvoices = jest
      .fn<
        (params: Stripe.InvoiceListParams) => Promise<{ data: Stripe.Invoice[]; has_more: boolean }>
      >()
      .mockResolvedValueOnce({ data: [invoice('in_seats', 'si_seats')], has_more: true })
      .mockResolvedValueOnce({ data: [invoice('in_pass', 'si_pass')], has_more: false });

    const result = await listKiloPassOrganizationInvoices({
      customerId: 'cus_1',
      itemIds: new Set(['si_pass']),
      listInvoices,
    });

    expect(result.invoices.map(entry => entry.id)).toEqual(['in_pass']);
    expect(result).toMatchObject({ hasMore: false, cursor: null });
    expect(listInvoices).toHaveBeenNthCalledWith(2, {
      customer: 'cus_1',
      limit: 100,
      starting_after: 'in_seats',
    });
  });

  it('requests the maximum Stripe page size', async () => {
    const listInvoices = jest
      .fn<
        (params: Stripe.InvoiceListParams) => Promise<{ data: Stripe.Invoice[]; has_more: boolean }>
      >()
      .mockResolvedValueOnce({ data: [invoice('in_pass', 'si_pass')], has_more: false });

    await listKiloPassOrganizationInvoices({
      customerId: 'cus_1',
      itemIds: new Set(['si_pass']),
      listInvoices,
    });

    expect(listInvoices).toHaveBeenCalledWith({
      customer: 'cus_1',
      limit: 100,
    });
  });

  it('caps scanned pages and preserves cursor pagination continuity', async () => {
    const listInvoices =
      jest.fn<
        (params: Stripe.InvoiceListParams) => Promise<{ data: Stripe.Invoice[]; has_more: boolean }>
      >();
    for (let page = 0; page < 20; page += 1) {
      listInvoices.mockResolvedValueOnce({
        data: [invoice(`in_${page}`, 'si_seats')],
        has_more: true,
      });
    }

    const result = await listKiloPassOrganizationInvoices({
      customerId: 'cus_1',
      itemIds: new Set(['si_pass']),
      listInvoices,
    });

    expect(listInvoices).toHaveBeenCalledTimes(5);
    expect(result).toEqual({ invoices: [], hasMore: true, cursor: 'in_4' });
    expect(listInvoices).toHaveBeenNthCalledWith(5, {
      customer: 'cus_1',
      limit: 100,
      starting_after: 'in_3',
    });
  });

  it('stops early once enough matching invoices are collected', async () => {
    const listInvoices = jest
      .fn<
        (params: Stripe.InvoiceListParams) => Promise<{ data: Stripe.Invoice[]; has_more: boolean }>
      >()
      .mockResolvedValueOnce({
        data: Array.from({ length: 25 }, (_, index) => invoice(`in_${index}`, 'si_pass')),
        has_more: true,
      });

    const result = await listKiloPassOrganizationInvoices({
      customerId: 'cus_1',
      itemIds: new Set(['si_pass']),
      listInvoices,
    });

    expect(listInvoices).toHaveBeenCalledTimes(1);
    expect(result.invoices).toHaveLength(25);
    expect(result).toEqual({
      invoices: expect.any(Array),
      hasMore: true,
      cursor: 'in_24',
    });
  });

  it('returns hasMore false and cursor null for an empty final page', async () => {
    const listInvoices = jest
      .fn<
        (params: Stripe.InvoiceListParams) => Promise<{ data: Stripe.Invoice[]; has_more: boolean }>
      >()
      .mockResolvedValueOnce({ data: [], has_more: true });

    const result = await listKiloPassOrganizationInvoices({
      customerId: 'cus_1',
      itemIds: new Set(['si_pass']),
      listInvoices,
    });

    expect(listInvoices).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ invoices: [], hasMore: false, cursor: null });
  });

  it('short-circuits without calling Stripe when itemIds is empty', async () => {
    const listInvoices =
      jest.fn<
        (params: Stripe.InvoiceListParams) => Promise<{ data: Stripe.Invoice[]; has_more: boolean }>
      >();

    const result = await listKiloPassOrganizationInvoices({
      customerId: 'cus_1',
      itemIds: new Set(),
      listInvoices,
    });

    expect(listInvoices).not.toHaveBeenCalled();
    expect(result).toEqual({ invoices: [], hasMore: false, cursor: null });
  });
});
