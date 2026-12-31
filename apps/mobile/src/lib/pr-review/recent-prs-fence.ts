import { PR_REVIEW_RECENTS_KEY } from '@/lib/storage-keys';

import { createPrReviewStoreFence, type PrReviewStoreKv } from './pr-review-store-fence';

/** The encrypted-KV calls this module uses, kept structural so the lazy import
 * never pulls the native SQLCipher chain into this module's types. */
export type RecentPrsKv = PrReviewStoreKv;

/** The shared recents account-boundary state machine. */
export const recentsStoreFence = createPrReviewStoreFence({
  baseKey: PR_REVIEW_RECENTS_KEY,
  dataScopes: [PR_REVIEW_RECENTS_KEY],
});

export const {
  readLegacyMigrationMarker,
  markLegacyMigration,
  writeClearFence,
  readClearFence,
  clearClearFence,
  clearedScopeStatus,
} = recentsStoreFence;
