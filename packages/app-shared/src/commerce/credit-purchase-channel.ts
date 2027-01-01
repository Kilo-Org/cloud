/** How a paid credit purchase was paid for, deciding which receipt action to show. */
export const CREDIT_PURCHASE_CHANNELS = ['card', 'app_store', 'google_play', 'other'] as const;

export type CreditPurchaseChannel = (typeof CREDIT_PURCHASE_CHANNELS)[number];

/**
 * Classifies a credit row's recorded source into its purchase channel. A legacy
 * top-up recorded before the source column existed has no channel (`null`), and
 * it is still a card purchase: the receipt lookup decides whether a receipt
 * exists at all.
 */
export function creditPurchaseChannel(creditSource: string | null): CreditPurchaseChannel {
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
