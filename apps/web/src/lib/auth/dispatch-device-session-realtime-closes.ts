/**
 * Cron drainer for the durable device-session realtime-close outbox (T4-4).
 *
 * One pass: reclaim stale claims, claim due rows, send each close, and mark
 * delivered/retry/failed through the claim-fenced helpers in
 * `@kilocode/db/device-session-realtime-outbox`. The send itself lives in
 * `device-session-realtime.ts` (`dispatchClaimedDeviceSessionRealtimeClose`)
 * so the scheduled immediate attempt and this drainer share one path.
 */
import 'server-only';

import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  claimDueDeviceSessionRealtimeCloses,
  reclaimStaleDeviceSessionRealtimeCloses,
} from '@kilocode/db/device-session-realtime-outbox';
import { dispatchClaimedDeviceSessionRealtimeClose } from './device-session-realtime';

const DEFAULT_CLAIM_LIMIT = 100;

export type DeviceSessionRealtimeCloseDispatchSummary = {
  reclaimed: number;
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
};

/**
 * Drains the realtime-close outbox in one cron pass and returns a per-step
 * summary for the cron route.
 */
export async function dispatchQueuedDeviceSessionRealtimeCloses(params?: {
  limit?: number;
}): Promise<DeviceSessionRealtimeCloseDispatchSummary> {
  const reclaimed = await reclaimStaleDeviceSessionRealtimeCloses(db);

  const counts = { delivered: 0, retried: 0, failed: 0 };
  let claimedTotal = 0;
  let remaining = params?.limit ?? DEFAULT_CLAIM_LIMIT;
  while (remaining > 0) {
    const claimed = await claimDueDeviceSessionRealtimeCloses(db, remaining);
    if (claimed.length === 0) break;
    claimedTotal += claimed.length;
    remaining -= claimed.length;
    for (const row of claimed) {
      counts[await dispatchClaimedDeviceSessionRealtimeClose(row)] += 1;
    }
  }

  return { reclaimed: reclaimed.length, claimed: claimedTotal, ...counts };
}
