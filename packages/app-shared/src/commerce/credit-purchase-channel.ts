/** Where a paid credit grant came from, keyed for the row to label. */
export const CREDIT_PURCHASE_CHANNELS = ['card', 'app_store', 'google_play', 'other'] as const;

export type CreditPurchaseChannel = (typeof CREDIT_PURCHASE_CHANNELS)[number];

export function creditPurchaseChannel(creditSource: string | null): CreditPurchaseChannel {
  // A legacy top-up recorded before the column existed is still a card purchase.
  if (creditSource === 'apple') return 'app_store';
  if (creditSource === 'google_play') return 'google_play';
  if (creditSource === 'stripe' || creditSource === null) return 'card';
  return 'other';
}
