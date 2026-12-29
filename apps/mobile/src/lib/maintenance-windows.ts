import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { setAccountMetadata } from '@/lib/auth/account-metadata-write';
import * as SecureStore from '@/lib/auth/secure-store';
import { encodeStorageKey, MAINTENANCE_DISMISSED_KEY_PREFIX } from '@/lib/storage-keys';
import { parseTimestamp } from '@/lib/utils';

/** One active or scheduled maintenance window returned by `maintenance.active`. */
export type MaintenanceWindow = inferRouterOutputs<MobileRouter>['maintenance']['active'][number];

/**
 * Stable signature of the active window set. Sorting the ids means the notice
 * opens once per distinct set regardless of query ordering, and any change to
 * the set (a newly scheduled or ended window) produces a new signature.
 */
export function maintenanceWindowSetKey(windows: readonly Pick<MaintenanceWindow, 'id'>[]): string {
  return windows
    .map(window => window.id)
    .sort()
    .join(',');
}

/** Whether a window's start instant is still in the future. */
export function isMaintenanceWindowUpcoming(
  window: Pick<MaintenanceWindow, 'starts_at'>,
  nowMs: number
): boolean {
  return parseTimestamp(window.starts_at).getTime() > nowMs;
}

/**
 * Whether the notice should open for a window-set signature. A dismissal is
 * stored as the signature the user dismissed, so the notice stays closed for
 * that exact set and reopens when the active windows change.
 */
export function shouldOpenMaintenanceNotice(
  signature: string,
  dismissedSignature: string | null
): boolean {
  return dismissedSignature !== signature;
}

/** Epoch-fenced, per-user SecureStore key holding the last dismissed signature. */
export function maintenanceDismissedKey(userId: string): string {
  return encodeStorageKey(MAINTENANCE_DISMISSED_KEY_PREFIX, userId);
}

/**
 * Reads the stored dismissal signature. A read failure is treated as no
 * dismissal so an unreadable record cannot silently suppress the notice.
 */
export async function readMaintenanceDismissedSignature(userId: string): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(maintenanceDismissedKey(userId));
  } catch {
    return null;
  }
}

/** Persists the dismissed signature through the epoch-fenced metadata write. */
export async function recordMaintenanceDismissed(userId: string, signature: string): Promise<void> {
  await setAccountMetadata(maintenanceDismissedKey(userId), signature);
}
