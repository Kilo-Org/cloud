import { PR_REVIEW_RECENTS_KEY } from '@/lib/storage-keys';

import {
  type ClearedScopeStatus,
  type ClearFenceStatus,
  createPrReviewStoreFence,
  type LegacyMigrationMarkerStatus,
  type StoreFenceKv,
} from './pr-review-store-fence';

/** The encrypted-KV calls this module uses, kept structural so the lazy import
 * never pulls the native SQLCipher chain into this module's types. */
export type RecentPrsKv = StoreFenceKv;

export type { ClearFenceStatus, ClearedScopeStatus, LegacyMigrationMarkerStatus };

const fence = createPrReviewStoreFence(PR_REVIEW_RECENTS_KEY);

export const readLegacyMigrationMarker = fence.readLegacyMigrationMarker;
export const markLegacyMigration = fence.markLegacyMigration;
export const writeClearFence = fence.writeClearFence;
export const readClearFence = fence.readClearFence;
export const clearClearFence = fence.clearClearFence;
export const clearedScopeStatus = fence.clearedScopeStatus;
