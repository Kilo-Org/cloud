import type Stripe from 'stripe';

const PAGE_SIZE = 100;
const TARGET_MATCHING = 25;
const MAX_SCANNED_PAGES = 5;

export async function listKiloPassOrganizationInvoices(input: {
  customerId: string;
  itemIds: ReadonlySet<string>;
  cursor?: string;
  listInvoices: (params: Stripe.InvoiceListParams) => Promise<{
    data: Stripe.Invoice[];
    has_more: boolean;
  }>;
}) {
  if (input.itemIds.size === 0) {
    return { invoices: [], hasMore: false, cursor: null };
  }

  const matching: Stripe.Invoice[] = [];
  let startingAfter = input.cursor;
  let hasMore = false;
  let cursor: string | null = null;
  let scannedPages = 0;

  do {
    const page = await input.listInvoices({
      customer: input.customerId,
      limit: PAGE_SIZE,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    scannedPages += 1;
    matching.push(
      ...page.data.filter(invoice =>
        invoice.lines.data.some(line => {
          const itemId = line.parent?.subscription_item_details?.subscription_item;
          return typeof itemId === 'string' && input.itemIds.has(itemId);
        })
      )
    );
    hasMore = page.has_more;
    cursor = page.data.at(-1)?.id ?? null;
    startingAfter = cursor ?? undefined;
  } while (
    matching.length < TARGET_MATCHING &&
    hasMore &&
    cursor &&
    scannedPages < MAX_SCANNED_PAGES
  );

  return {
    invoices: matching,
    hasMore: hasMore && cursor !== null,
    cursor: hasMore ? cursor : null,
  };
}
