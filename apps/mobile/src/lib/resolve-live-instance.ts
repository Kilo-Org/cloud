import { type InstancePickerInstance } from '@/lib/picker-bridge';

/**
 * Freshness window for the route's `listInstances` cache. Matches the query's
 * `staleTime`: within this window a cached list is still considered live
 * enough to skip the pre-spawn refetch when it resolves the selection.
 */
export const REMOTE_INSTANCE_LIST_STALE_TIME_MS = 5000;

/**
 * Whether an instance-list timestamp is within the shared freshness window.
 * Unknown (`undefined`/`0`) or expired timestamps are stale, so callers
 * refetch.
 */
export function isFreshInstanceList(dataUpdatedAt: number | undefined, now = Date.now()): boolean {
  return (
    dataUpdatedAt !== undefined &&
    dataUpdatedAt > 0 &&
    now - dataUpdatedAt < REMOTE_INSTANCE_LIST_STALE_TIME_MS
  );
}

/**
 * Resolve the selected live row from a cached instance list only when that
 * list's timestamp is within the stale window. Unknown (`undefined`/`0`) or
 * expired timestamps return `null`, so the caller refetches.
 */
export function resolveFreshLiveInstance(
  dataUpdatedAt: number | undefined,
  selected: InstancePickerInstance,
  instances: InstancePickerInstance[]
): InstancePickerInstance | null {
  if (!isFreshInstanceList(dataUpdatedAt)) {
    return null;
  }
  return resolveLiveInstance(selected, instances);
}

/**
 * Resolve the live instance row for a selection against a freshly refetched
 * instance list.
 *
 * `connectionId` is the only server-assigned connection identifier; `name`
 * and `projectName` are peer-controlled display metadata and do not identify a
 * host. A selection whose `connectionId` is absent (including a host that
 * reconnected with a new `connectionId`) fails closed rather than matching
 * another peer's display metadata.
 */
export function resolveLiveInstance(
  selected: InstancePickerInstance,
  instances: InstancePickerInstance[]
): InstancePickerInstance | null {
  return instances.find(instance => instance.connectionId === selected.connectionId) ?? null;
}
