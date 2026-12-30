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
 * Resolve the live instance row for a press-time selection against a freshly
 * refetched instance list.
 *
 * A host reboot reconnects its CLI with the same instance `name` and
 * `projectName` but a new `connectionId`. The selector keeps the old
 * `connectionId`; the refetched list carries the live one. This helper maps
 * the selection onto the live row.
 */
export function resolveLiveInstance(
  selected: InstancePickerInstance,
  instances: InstancePickerInstance[]
): InstancePickerInstance | null {
  const sameConnectionId = instances.find(
    instance => instance.connectionId === selected.connectionId
  );
  if (sameConnectionId) {
    return sameConnectionId;
  }

  const sameHost = instances.find(
    instance => instance.name === selected.name && instance.projectName === selected.projectName
  );
  return sameHost ?? null;
}
