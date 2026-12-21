import type { Event } from '@workos-inc/node';

type EventDataFor<N extends string> = Extract<Event, { event: N }>['data'];

type DirectoryIdFieldFor<N extends string> = [EventDataFor<N>] extends [never]
  ? never
  : 'directoryId' extends keyof EventDataFor<N>
    ? 'directoryId'
    : 'id' extends keyof EventDataFor<N>
      ? 'id'
      : never;

/**
 * Single source of truth for the Directory Sync event taxonomy: which events
 * the Events API allowlist requests, which field carries the directory id, and
 * which dispatcher kind handles the event.
 *
 * The ten entries match both the SDK's `EventName` union and the published
 * catalog at https://workos.com/docs/events. The SDK also names
 * `dsync.token.created` and `dsync.token.revoked`; they stay out because their
 * payload describes a directory token, which no route here accepts, so listing
 * them would only return events this worker has to park.
 */
export const DSYNC_EVENT_TAXONOMY = {
  'dsync.activated': {
    kind: 'activateDirectory',
    directoryIdField: 'id' as const satisfies DirectoryIdFieldFor<'dsync.activated'>,
  },
  'dsync.deleted': {
    kind: 'deleteDirectory',
    directoryIdField: 'id' as const satisfies DirectoryIdFieldFor<'dsync.deleted'>,
  },
  'dsync.user.created': {
    kind: 'upsertUser',
    directoryIdField: 'directoryId' as const satisfies DirectoryIdFieldFor<'dsync.user.created'>,
  },
  'dsync.user.updated': {
    kind: 'upsertUser',
    directoryIdField: 'directoryId' as const satisfies DirectoryIdFieldFor<'dsync.user.updated'>,
  },
  'dsync.user.deleted': {
    kind: 'revokeUser',
    directoryIdField: 'directoryId' as const satisfies DirectoryIdFieldFor<'dsync.user.deleted'>,
  },
  'dsync.group.created': {
    kind: 'upsertGroup',
    directoryIdField: 'directoryId' as const satisfies DirectoryIdFieldFor<'dsync.group.created'>,
  },
  'dsync.group.updated': {
    kind: 'upsertGroup',
    directoryIdField: 'directoryId' as const satisfies DirectoryIdFieldFor<'dsync.group.updated'>,
  },
  'dsync.group.deleted': {
    kind: 'deleteGroup',
    directoryIdField: 'directoryId' as const satisfies DirectoryIdFieldFor<'dsync.group.deleted'>,
  },
  'dsync.group.user_added': {
    kind: 'addMembership',
    directoryIdField:
      'directoryId' as const satisfies DirectoryIdFieldFor<'dsync.group.user_added'>,
  },
  'dsync.group.user_removed': {
    kind: 'removeMembership',
    directoryIdField:
      'directoryId' as const satisfies DirectoryIdFieldFor<'dsync.group.user_removed'>,
  },
} as const;

export type DsyncEventName = keyof typeof DSYNC_EVENT_TAXONOMY;
export type DsyncDispatchKind = (typeof DSYNC_EVENT_TAXONOMY)[DsyncEventName]['kind'];
export type DirectoryIdField = 'id' | 'directoryId';

/**
 * The Events API `events` allowlist, derived from the taxonomy keys in order.
 * Listing them is required: the Events API rejects a request with no `events`
 * filter, and the filter is an allowlist, so an event type missing here is
 * never returned.
 */
export const DSYNC_EVENTS = Object.keys(DSYNC_EVENT_TAXONOMY) as DsyncEventName[];

export function isDsyncEventName(value: string): value is DsyncEventName {
  return Object.prototype.hasOwnProperty.call(DSYNC_EVENT_TAXONOMY, value);
}

export function dsyncDispatchKindOf(value: string): DsyncDispatchKind | null {
  return isDsyncEventName(value) ? DSYNC_EVENT_TAXONOMY[value].kind : null;
}

/** Only an activation binds a directory's organization. */
export function isDsyncActivation(eventName: string): boolean {
  return dsyncDispatchKindOf(eventName) === 'activateDirectory';
}

/**
 * The directory an event belongs to, which is what the loop's per-directory
 * conflict window is keyed on.
 *
 * An activation and a disconnect carry the directory itself, so their `id` is
 * the directory; every other event carries the directory it belongs to. Null for
 * an event type outside the taxonomy, which the Events API never returns
 * because it filters on `DSYNC_EVENTS`: the loop then keeps its per-event budget
 * rather than throwing into the poll's catch.
 */
export function directoryIdOf(event: Event): string | null {
  if (!isDsyncEventName(event.event)) return null;
  const { directoryIdField } = DSYNC_EVENT_TAXONOMY[event.event];
  const value = (event.data as Partial<Record<DirectoryIdField, unknown>>)[directoryIdField];
  return typeof value === 'string' ? value : null;
}
