import type { EnkryptSyncCounts } from '@kilocode/db/schema-types';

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
