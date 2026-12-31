/** Where a paid credit grant came from, keyed for the row to render. */
export const CREDIT_PURCHASE_CHANNELS = ['card', 'app_store', 'google_play', 'other'] as const;

export type CreditPurchaseChannel = (typeof CREDIT_PURCHASE_CHANNELS)[number];

/**
 * Classifies a paid grant's recorded source into the store or payment channel
 * that sold it, so web and mobile label the purchase row the same way.
 */
export function creditPurchaseChannel(creditSource: string | null): CreditPurchaseChannel {
  // A legacy top-up recorded before the column existed has no channel, and it
  // is still a card purchase: the receipt lookup decides whether a receipt
  // exists at all.
  switch (creditSource) {
    case 'apple': {
      return 'app_store';
    }
    case 'google_play': {
      return 'google_play';
    }
    case 'stripe':
    case null: {
      return 'card';
    }
    default: {
      return 'other';
    }
  }
}
