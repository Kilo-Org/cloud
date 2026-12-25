import type Stripe from 'stripe';

const PAGE_SIZE = 100;
const TARGET_MATCHING = 25;
const MAX_SCANNED_PAGES = 5;
const MULTI_SUBSCRIPTION_CURSOR_PREFIX = 'kpsub2:';
const LEGACY_MULTI_SUBSCRIPTION_CURSOR_PREFIX = 'kpsub1:';

type SubscriptionCursorEntry = {
  subscriptionId: string;
  startingAfter: string | null;
  done: boolean;
};

type ListInvoices = (params: Stripe.InvoiceListParams) => Promise<{
  data: Stripe.Invoice[];
  has_more: boolean;
}>;

function matchesItemIds(invoice: Stripe.Invoice, itemIds: ReadonlySet<string>) {
  return invoice.lines.data.some(line => {
    const itemId = line.parent?.subscription_item_details?.subscription_item;
    return typeof itemId === 'string' && itemIds.has(itemId);
  });
}

function encodeMultiSubscriptionCursor(entries: SubscriptionCursorEntry[]) {
  const payload = entries.map(({ subscriptionId, startingAfter, done }) => [
    subscriptionId,
    startingAfter,
    done,
  ]);
  return `${MULTI_SUBSCRIPTION_CURSOR_PREFIX}${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
}

function decodeMultiSubscriptionCursor(
  cursor: string | undefined,
  subscriptionIds: readonly string[]
): SubscriptionCursorEntry[] {
  const fresh = (): SubscriptionCursorEntry[] =>
    subscriptionIds.map(subscriptionId => ({ subscriptionId, startingAfter: null, done: false }));
  if (!cursor) {
    return fresh();
  }

  const known = new Set(subscriptionIds);

  if (cursor.startsWith(LEGACY_MULTI_SUBSCRIPTION_CURSOR_PREFIX)) {
    try {
      const decoded = JSON.parse(
        Buffer.from(
          cursor.slice(LEGACY_MULTI_SUBSCRIPTION_CURSOR_PREFIX.length),
          'base64url'
        ).toString('utf8')
      );
      if (!Array.isArray(decoded)) {
        return fresh();
      }
      const seen = new Set<string>();
      const pending: SubscriptionCursorEntry[] = [];
      for (const entry of decoded) {
        if (!Array.isArray(entry) || entry.length !== 2) {
          return fresh();
        }
        const [subscriptionId, startingAfter] = entry;
        if (
          typeof subscriptionId !== 'string' ||
          !known.has(subscriptionId) ||
          seen.has(subscriptionId) ||
          (startingAfter !== null && typeof startingAfter !== 'string')
        ) {
          return fresh();
        }
        seen.add(subscriptionId);
        pending.push({ subscriptionId, startingAfter, done: false });
      }
      // Legacy cursors only listed unfinished subscriptions, so any subscription
      // absent from the cursor had already been fully scanned.
      const resulting = [...pending];
      const pendingIds = new Set(pending.map(entry => entry.subscriptionId));
      for (const subscriptionId of subscriptionIds) {
        if (!pendingIds.has(subscriptionId)) {
          resulting.push({ subscriptionId, startingAfter: null, done: true });
        }
      }
      return resulting;
    } catch {
      return fresh();
    }
  }

  if (!cursor.startsWith(MULTI_SUBSCRIPTION_CURSOR_PREFIX)) {
    return fresh();
  }
  try {
    const decoded = JSON.parse(
      Buffer.from(cursor.slice(MULTI_SUBSCRIPTION_CURSOR_PREFIX.length), 'base64url').toString(
        'utf8'
      )
    );
    if (!Array.isArray(decoded)) {
      return fresh();
    }
    const seen = new Set<string>();
    const entries: SubscriptionCursorEntry[] = [];
    for (const entry of decoded) {
      if (!Array.isArray(entry) || entry.length !== 3) {
        return fresh();
      }
      const [subscriptionId, startingAfter, done] = entry;
      if (
        typeof subscriptionId !== 'string' ||
        !known.has(subscriptionId) ||
        seen.has(subscriptionId) ||
        (startingAfter !== null && typeof startingAfter !== 'string') ||
        typeof done !== 'boolean'
      ) {
        return fresh();
      }
      seen.add(subscriptionId);
      entries.push({ subscriptionId, startingAfter, done });
    }
    for (const subscriptionId of subscriptionIds) {
      if (!seen.has(subscriptionId)) {
        entries.push({ subscriptionId, startingAfter: null, done: false });
      }
    }
    return entries;
  } catch {
    return fresh();
  }
}

async function listScopedInvoices(input: {
  customerId: string;
  itemIds: ReadonlySet<string>;
  subscriptionIds: readonly string[];
  cursor?: string;
  listInvoices: ListInvoices;
}) {
  const matching: Stripe.Invoice[] = [];
  let scannedPages = 0;

  const [onlySubscription] = input.subscriptionIds;
  if (input.subscriptionIds.length === 1 && onlySubscription) {
    const subscription = onlySubscription;
    let startingAfter = input.cursor;
    let hasMore = false;
    let cursor: string | null = null;

    do {
      const page = await input.listInvoices({
        customer: input.customerId,
        subscription,
        limit: PAGE_SIZE,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      });
      scannedPages += 1;
      matching.push(...page.data.filter(invoice => matchesItemIds(invoice, input.itemIds)));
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

  const entries = decodeMultiSubscriptionCursor(input.cursor, input.subscriptionIds);
  while (matching.length < TARGET_MATCHING && scannedPages < MAX_SCANNED_PAGES) {
    const nextIndex = entries.findIndex(entry => !entry.done);
    if (nextIndex === -1) {
      break;
    }
    const current = entries[nextIndex];
    if (!current) {
      break;
    }
    const page = await input.listInvoices({
      customer: input.customerId,
      subscription: current.subscriptionId,
      limit: PAGE_SIZE,
      ...(current.startingAfter ? { starting_after: current.startingAfter } : {}),
    });
    scannedPages += 1;
    matching.push(...page.data.filter(invoice => matchesItemIds(invoice, input.itemIds)));
    const lastId = page.data.at(-1)?.id ?? null;
    entries[nextIndex] =
      page.has_more && lastId
        ? { ...current, startingAfter: lastId, done: false }
        : { ...current, startingAfter: null, done: true };
  }

  const hasMore = entries.some(entry => !entry.done);
  return {
    invoices: matching,
    hasMore,
    cursor: hasMore ? encodeMultiSubscriptionCursor(entries) : null,
  };
}

export async function listKiloPassOrganizationInvoices(input: {
  customerId: string;
  itemIds: ReadonlySet<string>;
  subscriptionIds?: readonly string[];
  cursor?: string;
  listInvoices: ListInvoices;
}) {
  if (input.itemIds.size === 0) {
    return { invoices: [], hasMore: false, cursor: null };
  }

  const subscriptionIds =
    input.subscriptionIds && input.subscriptionIds.length > 0
      ? [...new Set(input.subscriptionIds)]
      : null;
  if (subscriptionIds) {
    return listScopedInvoices({ ...input, subscriptionIds });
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
    matching.push(...page.data.filter(invoice => matchesItemIds(invoice, input.itemIds)));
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
