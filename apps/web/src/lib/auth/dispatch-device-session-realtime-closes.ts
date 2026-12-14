/**
 * Cron drainer for the durable device-session realtime-close outbox (T4-4).
 *
 * One pass: reclaim stale claims, claim due rows in small sub-batches, send
 * each close with bounded concurrency inside a wall-clock budget, mark
 * delivered/retry/failed through the claim-fenced helpers in
 * `@kilocode/db/device-session-realtime-outbox`, then purge terminal rows
 * past retention. The send itself lives in `device-session-realtime.ts`
 * (`dispatchClaimedDeviceSessionRealtimeCloses`) so the scheduled immediate
 * attempt and this drainer share one path, including per-row isolation.
 */
import 'server-only';

import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  claimDueDeviceSessionRealtimeCloses,
  purgeTerminalDeviceSessionRealtimeCloses,
  reclaimStaleDeviceSessionRealtimeCloses,
} from '@kilocode/db/device-session-realtime-outbox';
import { dispatchClaimedDeviceSessionRealtimeCloses } from './device-session-realtime';

const DEFAULT_CLAIM_LIMIT = 100;
/** Rows claimed per sub-batch, so a pass that hits its budget strands at most one sub-batch. */
const CLAIM_SUB_BATCH_SIZE = 25;
/** Wall-clock budget for one cron pass; each delivery has its own 5s timeout. */
const DEFAULT_BUDGET_MS = 45_000;

export type DeviceSessionRealtimeCloseDispatchSummary = {
  reclaimed: number;
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
  deliveredPurged: number;
  failedPurged: number;
};

/**
 * Drains the realtime-close outbox in one cron pass and returns a per-step
 * summary for the cron route. Never claims more rows than the budget can
 * plausibly send: sub-batches stop at the deadline, so rows are not stranded
 * in `sending` when the platform would otherwise kill the invocation.
 */
export async function dispatchQueuedDeviceSessionRealtimeCloses(params?: {
  limit?: number;
  budgetMs?: number;
}): Promise<DeviceSessionRealtimeCloseDispatchSummary> {
  const deadlineAt = Date.now() + (params?.budgetMs ?? DEFAULT_BUDGET_MS);
  const reclaimed = await reclaimStaleDeviceSessionRealtimeCloses(db);

  const counts = { delivered: 0, retried: 0, failed: 0 };
  let claimedTotal = 0;
  let remaining = params?.limit ?? DEFAULT_CLAIM_LIMIT;
  while (remaining > 0 && Date.now() < deadlineAt) {
    const claimed = await claimDueDeviceSessionRealtimeCloses(
      db,
      Math.min(CLAIM_SUB_BATCH_SIZE, remaining)
    );
    if (claimed.length === 0) break;
    claimedTotal += claimed.length;
    remaining -= claimed.length;
    const batchCounts = await dispatchClaimedDeviceSessionRealtimeCloses(claimed, deadlineAt);
    counts.delivered += batchCounts.delivered;
    counts.retried += batchCounts.retried;
    counts.failed += batchCounts.failed;
  }

  const purged =
    Date.now() < deadlineAt
      ? await purgeTerminalDeviceSessionRealtimeCloses(db)
      : { deliveredPurged: 0, failedPurged: 0 };
  return { reclaimed: reclaimed.length, claimed: claimedTotal, ...counts, ...purged };
}
