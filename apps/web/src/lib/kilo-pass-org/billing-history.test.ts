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

  it('scopes listing by subscription id and preserves raw invoice cursors', async () => {
    const listInvoices = jest
      .fn<
        (params: Stripe.InvoiceListParams) => Promise<{ data: Stripe.Invoice[]; has_more: boolean }>
      >()
      .mockResolvedValueOnce({
        data: Array.from({ length: 25 }, (_, index) => invoice(`in_${index}`, 'si_pass')),
        has_more: true,
      })
      .mockResolvedValueOnce({ data: [invoice('in_25', 'si_pass')], has_more: false });

    const first = await listKiloPassOrganizationInvoices({
      customerId: 'cus_1',
      itemIds: new Set(['si_pass']),
      subscriptionIds: ['sub_1'],
      listInvoices,
    });

    expect(listInvoices).toHaveBeenCalledWith({
      customer: 'cus_1',
      subscription: 'sub_1',
      limit: 100,
    });
    expect(first.invoices).toHaveLength(25);
    expect(first).toMatchObject({ hasMore: true, cursor: 'in_24' });

    const second = await listKiloPassOrganizationInvoices({
      customerId: 'cus_1',
      itemIds: new Set(['si_pass']),
      subscriptionIds: ['sub_1'],
      cursor: first.cursor ?? undefined,
      listInvoices,
    });

    expect(listInvoices).toHaveBeenNthCalledWith(2, {
      customer: 'cus_1',
      subscription: 'sub_1',
      limit: 100,
      starting_after: 'in_24',
    });
    expect(second.invoices.map(entry => entry.id)).toEqual(['in_25']);
    expect(second).toEqual({
      invoices: expect.any(Array),
      hasMore: false,
      cursor: null,
    });
  });

  it('paginates multiple subscriptions in sequence without skipping or repeating invoices', async () => {
    const listInvoices = jest
      .fn<
        (params: Stripe.InvoiceListParams) => Promise<{ data: Stripe.Invoice[]; has_more: boolean }>
      >()
      .mockResolvedValueOnce({ data: [invoice('in_b1', 'si_pass_b')], has_more: false })
      .mockResolvedValueOnce({ data: [invoice('in_a1', 'si_seats')], has_more: true })
      .mockResolvedValueOnce({ data: [invoice('in_a2', 'si_pass_a')], has_more: false });

    const result = await listKiloPassOrganizationInvoices({
      customerId: 'cus_1',
      itemIds: new Set(['si_pass_a', 'si_pass_b']),
      subscriptionIds: ['sub_b', 'sub_a'],
      listInvoices,
    });

    expect(listInvoices).toHaveBeenCalledTimes(3);
    expect(listInvoices).toHaveBeenNthCalledWith(1, {
      customer: 'cus_1',
      subscription: 'sub_b',
      limit: 100,
    });
    expect(listInvoices).toHaveBeenNthCalledWith(2, {
      customer: 'cus_1',
      subscription: 'sub_a',
      limit: 100,
    });
    expect(listInvoices).toHaveBeenNthCalledWith(3, {
      customer: 'cus_1',
      subscription: 'sub_a',
      limit: 100,
      starting_after: 'in_a1',
    });
    expect(result.invoices.map(entry => entry.id)).toEqual(['in_b1', 'in_a2']);
    expect(result).toMatchObject({ hasMore: false, cursor: null });
  });

  it('caps multi-subscription pagination and carries an opaque cursor across the boundary', async () => {
    const listInvoices =
      jest.fn<
        (params: Stripe.InvoiceListParams) => Promise<{ data: Stripe.Invoice[]; has_more: boolean }>
      >();
    for (let page = 0; page < 5; page += 1) {
      listInvoices.mockResolvedValueOnce({
        data: [invoice(`in_a${page}`, 'si_seats')],
        has_more: true,
      });
    }
    listInvoices
      .mockResolvedValueOnce({ data: [invoice('in_a5', 'si_pass_a')], has_more: false })
      .mockResolvedValueOnce({ data: [invoice('in_b1', 'si_pass_b')], has_more: false });

    const first = await listKiloPassOrganizationInvoices({
      customerId: 'cus_1',
      itemIds: new Set(['si_pass_a', 'si_pass_b']),
      subscriptionIds: ['sub_a', 'sub_b'],
      listInvoices,
    });

    expect(listInvoices).toHaveBeenCalledTimes(5);
    expect(first.invoices).toEqual([]);
    expect(first.hasMore).toBe(true);
    expect(first.cursor).toEqual(expect.any(String));
    expect(first.cursor).not.toBe('in_a4');

    const second = await listKiloPassOrganizationInvoices({
      customerId: 'cus_1',
      itemIds: new Set(['si_pass_a', 'si_pass_b']),
      subscriptionIds: ['sub_a', 'sub_b'],
      cursor: first.cursor ?? undefined,
      listInvoices,
    });

    expect(listInvoices).toHaveBeenNthCalledWith(6, {
      customer: 'cus_1',
      subscription: 'sub_a',
      limit: 100,
      starting_after: 'in_a4',
    });
    expect(listInvoices).toHaveBeenNthCalledWith(7, {
      customer: 'cus_1',
      subscription: 'sub_b',
      limit: 100,
    });
    expect(second.invoices.map(entry => entry.id)).toEqual(['in_a5', 'in_b1']);
    expect(second).toMatchObject({ hasMore: false, cursor: null });
  });

  it('does not rescan a completed subscription when resuming from an opaque cursor', async () => {
    const listInvoices =
      jest.fn<
        (params: Stripe.InvoiceListParams) => Promise<{ data: Stripe.Invoice[]; has_more: boolean }>
      >();
    for (let page = 0; page < 4; page += 1) {
      listInvoices.mockResolvedValueOnce({
        data: [invoice(`in_a${page}`, 'si_seats')],
        has_more: true,
      });
    }
    listInvoices
      .mockResolvedValueOnce({ data: [invoice('in_a4', 'si_pass_a')], has_more: false })
      .mockResolvedValueOnce({ data: [invoice('in_b1', 'si_pass_b')], has_more: false });

    const first = await listKiloPassOrganizationInvoices({
      customerId: 'cus_1',
      itemIds: new Set(['si_pass_a', 'si_pass_b']),
      subscriptionIds: ['sub_a', 'sub_b'],
      listInvoices,
    });

    expect(listInvoices).toHaveBeenCalledTimes(5);
    expect(first.invoices.map(entry => entry.id)).toEqual(['in_a4']);
    expect(first).toMatchObject({ hasMore: true, cursor: expect.any(String) });

    const second = await listKiloPassOrganizationInvoices({
      customerId: 'cus_1',
      itemIds: new Set(['si_pass_a', 'si_pass_b']),
      subscriptionIds: ['sub_a', 'sub_b'],
      cursor: first.cursor ?? undefined,
      listInvoices,
    });

    expect(listInvoices).toHaveBeenCalledTimes(6);
    expect(listInvoices).toHaveBeenNthCalledWith(6, {
      customer: 'cus_1',
      subscription: 'sub_b',
      limit: 100,
    });
    expect(second.invoices.map(entry => entry.id)).toEqual(['in_b1']);
    expect(second).toMatchObject({ hasMore: false, cursor: null });
  });
});
