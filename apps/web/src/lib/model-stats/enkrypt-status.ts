import 'server-only';

import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { serverSecretFromSts } from '@kilocode/web-shared/lib/server-secret';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { enkrypt_sync_state } from '@kilocode/db/schema';
import {
  ENKRYPT_STALE_AFTER_MS,
  EnkryptSyncStateSnapshotSchema,
  areEnkryptSyncCountsConsistent,
} from '@kilocode/db/schema-types';
import type { EnkryptFailureCategory, EnkryptSyncCounts } from '@kilocode/db/schema-types';
import { eq } from 'drizzle-orm';

export type EnkryptSyncHealthReason =
  | EnkryptFailureCategory
  | 'stale'
  | 'never_succeeded'
  | 'monitor_error';

export type EnkryptSyncHealth = {
  status: 'healthy' | 'degraded' | 'stale' | 'never_succeeded' | 'unavailable';
  reason: EnkryptSyncHealthReason | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  counts: EnkryptSyncCounts | null;
  lastSuccessCounts: EnkryptSyncCounts | null;
  baselineMatchedCount: number | null;
};

export function enkryptCountMetadata(counts: EnkryptSyncCounts | null | undefined) {
  return {
    fetched_count: counts?.fetchedCount,
    rejected_count: counts?.rejectedCount,
    matched_count: counts?.matchedCount,
    unmatched_count: counts?.unmatchedCount,
    ambiguous_count: counts?.ambiguousCount,
    updated_count: counts?.updatedCount,
  };
}

function emptyHealth(
  status: EnkryptSyncHealth['status'],
  reason: EnkryptSyncHealthReason | null
): EnkryptSyncHealth {
  return {
    status,
    reason,
    lastAttemptAt: null,
    lastSuccessAt: null,
    counts: null,
    lastSuccessCounts: null,
    baselineMatchedCount: null,
  };
}

export async function getEnkryptSyncHealth(): Promise<EnkryptSyncHealth> {
  const configured =
    serverSecretFromSts('ENKRYPT_API_KEY') || Boolean(getEnvVariable('ENKRYPT_API_KEY').trim());
  try {
    const [row] = await db
      .select({
        last_attempt_at: enkrypt_sync_state.last_attempt_at,
        last_completed_at: enkrypt_sync_state.last_completed_at,
        last_success_at: enkrypt_sync_state.last_success_at,
        last_outcome: enkrypt_sync_state.last_outcome,
        last_failure_category: enkrypt_sync_state.last_failure_category,
        last_counts: enkrypt_sync_state.last_counts,
        last_success_counts: enkrypt_sync_state.last_success_counts,
        baseline_matched_count: enkrypt_sync_state.baseline_matched_count,
      })
      .from(enkrypt_sync_state)
      .where(eq(enkrypt_sync_state.job_name, 'enkrypt'));
    if (!row) {
      return configured
        ? emptyHealth('never_succeeded', 'never_succeeded')
        : emptyHealth('degraded', 'configuration');
    }
    const now = Date.now();
    const parsed = EnkryptSyncStateSnapshotSchema.safeParse(row);
    if (!parsed.success) return emptyHealth('unavailable', 'monitor_error');
    const state = parsed.data;
    if (
      [state.last_attempt_at, state.last_completed_at, state.last_success_at].some(
        value => value !== null && Date.parse(value) > now
      ) ||
      (state.last_success_at !== null &&
        (state.last_success_counts === null ||
          !areEnkryptSyncCountsConsistent(state.last_success_counts) ||
          state.baseline_matched_count === null ||
          state.baseline_matched_count < state.last_success_counts.matchedCount)) ||
      (state.last_outcome === 'succeeded' && state.last_success_at === null) ||
      (state.last_outcome === 'failed' && state.last_failure_category === null)
    ) {
      return emptyHealth('unavailable', 'monitor_error');
    }

    let status: EnkryptSyncHealth['status'] = 'healthy';
    let reason: EnkryptSyncHealthReason | null = null;
    if (!configured) {
      status = 'degraded';
      reason = 'configuration';
    } else if (state.last_success_at === null) {
      status = state.last_outcome === 'failed' ? 'degraded' : 'never_succeeded';
      reason = state.last_outcome === 'failed' ? state.last_failure_category : 'never_succeeded';
    } else if (now - Date.parse(state.last_success_at) >= ENKRYPT_STALE_AFTER_MS) {
      status = 'stale';
      reason = 'stale';
    } else if (state.last_outcome === 'failed') {
      status = 'degraded';
      reason = state.last_failure_category;
    }
    return {
      status,
      reason,
      lastAttemptAt: state.last_attempt_at,
      lastSuccessAt: state.last_success_at,
      counts: state.last_counts,
      lastSuccessCounts: state.last_success_counts,
      baselineMatchedCount: state.baseline_matched_count,
    };
  } catch {
    return emptyHealth('unavailable', 'monitor_error');
  }
}
