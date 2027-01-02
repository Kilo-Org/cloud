import type { EnkryptFailureCategory, EnkryptSyncCounts } from '@kilocode/db/schema-types';

export function enkryptSyncCountMetadata(counts: EnkryptSyncCounts | null | undefined) {
  return {
    fetched_count: counts?.fetchedCount,
    rejected_count: counts?.rejectedCount,
    matched_count: counts?.matchedCount,
    unmatched_count: counts?.unmatchedCount,
    ambiguous_count: counts?.ambiguousCount,
    updated_count: counts?.updatedCount,
  };
}

export class EnkryptSyncError extends Error {
  readonly category: EnkryptFailureCategory;
  readonly counts: EnkryptSyncCounts | undefined;
  readonly httpStatus: number | undefined;

  constructor(
    category: EnkryptFailureCategory,
    options: { counts?: EnkryptSyncCounts; httpStatus?: number } = {}
  ) {
    super('Enkrypt synchronization failed');
    this.name = 'EnkryptSyncError';
    this.category = category;
    this.counts = options.counts;
    this.httpStatus = options.httpStatus;
  }
}
