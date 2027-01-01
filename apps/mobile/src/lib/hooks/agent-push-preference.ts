import {
  NOTIFICATION_PREFERENCE_DEFAULTS,
  type NotificationPreviews,
} from '@kilocode/notifications';
import { hashKey, type QueryClient } from '@tanstack/react-query';

import {
  NOTIFICATION_CATEGORY_KEYS as CANONICAL_NOTIFICATION_CATEGORY_KEYS,
  type NotificationCategoryKey as CanonicalNotificationCategoryKey,
} from '@kilocode/notifications/schemas';

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  assertCurrentMutationEpoch,
  isCurrentMutationEpoch,
} from '@/lib/hooks/mutation-auth-fence';
import { nextMutationGeneration } from '@/lib/hooks/mutation-generations';

/**
 * Pure logic for the per-user notification-preference settings (S3 — the
 * dedicated Notifications screen with category toggles + master gate).
 *
 * The preferences are per-user, cross-device, and server-resolved: a successful
 * query with no row means every category is enabled (default ON). The same row
 * also exposes a `agentUpdates` value that mirrors the legacy `agentPushEnabled`
 * column, so this module accepts any one of the category keys when applying a
 * per-category optimistic flip.
 */
export const DEFAULT_NOTIFICATION_PREFERENCE = NOTIFICATION_PREFERENCE_DEFAULTS.agentUpdates;

/** tRPC keys for the per-category toggles on the dedicated Notifications screen. */
export type NotificationCategoryKey = Exclude<
  CanonicalNotificationCategoryKey,
  'chatMessages' | 'kiloclawActivity'
>;

export const NOTIFICATION_CATEGORY_KEYS: readonly NotificationCategoryKey[] =
  CANONICAL_NOTIFICATION_CATEGORY_KEYS.filter(
    (key): key is NotificationCategoryKey => key !== 'chatMessages' && key !== 'kiloclawActivity'
  );

/** Full shape of a single row in the tRPC cache for `getNotificationPreferences`. */
export type NotificationPreferences = Readonly<
  Record<NotificationCategoryKey, boolean> & {
    agentPushEnabled: boolean;
    notificationPreviews?: NotificationPreviews;
  }
>;

type NotificationPreferencesSnapshot =
  | NotificationPreferences
  | Readonly<{ agentPushEnabled: boolean }>
  | undefined;

type EditableArgs = Readonly<{ hasData: boolean; isPending: boolean }>;

/** A snapshot has the full per-category shape once any category key is present. */
function isFullSnapshot(
  snapshot: NotificationPreferencesSnapshot
): snapshot is NotificationPreferences {
  return snapshot != null && NOTIFICATION_CATEGORY_KEYS.some(key => key in snapshot);
}

/** A snapshot is the legacy 1-key shape only when it carries `agentPushEnabled`
 *  without any of the new per-category keys. */
function isLegacySnapshot(
  snapshot: NotificationPreferencesSnapshot
): snapshot is Readonly<{ agentPushEnabled: boolean }> {
  return snapshot != null && 'agentPushEnabled' in snapshot && !isFullSnapshot(snapshot);
}

/** Can the user flip the switch from the rendered row right now? */
export function deriveAgentPushEditable(args: EditableArgs): boolean {
  return args.hasData && !args.isPending;
}

/** Can the dedicated screen show the master "Enable notifications" CTA? */
export function deriveShowEnableCta(notificationsEnabled: boolean): boolean {
  return !notificationsEnabled;
}

type GateSettledArgs = Readonly<{
  permissionSettled: boolean;
  permissionGranted: boolean;
  pushTokensSettled: boolean;
  deviceTokenSettled: boolean;
}>;

/**
 * Whether the master push gate has enough settled inputs to render the real
 * Switch / Enable CTA without a transient wrong value or layout flap.
 *
 * Short-circuits when permission is denied (or errored → granted is falsy):
 * token queries are irrelevant to a closed gate, and `deviceToken` is
 * `enabled: permissionGranted` so it would never settle while denied.
 */
export function deriveGateSettled({
  permissionSettled,
  permissionGranted,
  pushTokensSettled,
  deviceTokenSettled,
}: GateSettledArgs): boolean {
  if (!permissionSettled) {
    return false;
  }
  if (!permissionGranted) {
    return true;
  }
  return pushTokensSettled && deviceTokenSettled;
}

function defaultPreferences(
  overrides: Partial<NotificationPreferences> = {}
): NotificationPreferences {
  const defaults = Object.fromEntries(
    NOTIFICATION_CATEGORY_KEYS.map(key => [key, NOTIFICATION_PREFERENCE_DEFAULTS[key]])
  ) as Record<NotificationCategoryKey, boolean>;
  return {
    ...defaults,
    agentPushEnabled: NOTIFICATION_PREFERENCE_DEFAULTS.agentUpdates,
    ...overrides,
  };
}

/** Set one category's value, keeping the legacy `agentPushEnabled` alias in sync. */
function withCategoryValue(
  snapshot: NotificationPreferences,
  category: NotificationCategoryKey,
  next: boolean
): NotificationPreferences {
  const updated: NotificationPreferences = { ...snapshot, [category]: next };
  return category === 'agentUpdates' ? { ...updated, agentPushEnabled: next } : updated;
}

function readFromSnapshot(snapshot: NotificationPreferencesSnapshot): NotificationPreferences {
  if (!snapshot) {
    return defaultPreferences();
  }
  if (isLegacySnapshot(snapshot)) {
    return defaultPreferences({
      agentUpdates: snapshot.agentPushEnabled,
      agentPushEnabled: snapshot.agentPushEnabled,
    });
  }
  return snapshot;
}

/**
 * Read a single category's optimistic value from cache. Falls back to the
 * default-ON semantics (no row ⇒ enabled) when the cache is empty or only
 * holds the legacy `agentPushEnabled` snapshot.
 */
export function readAgentPushPreference(
  queryClient: Pick<QueryClient, 'getQueryData'>,
  queryKey: readonly unknown[],
  category: NotificationCategoryKey = 'agentUpdates'
): boolean {
  const snapshot = queryClient.getQueryData(queryKey) as NotificationPreferencesSnapshot;
  return readFromSnapshot(snapshot)[category];
}

/**
 * Read a single category's value, or `undefined` while the server-resolved row
 * has not loaded. {@link readAgentPushPreference}'s default-ON fallback is right
 * for a rendered control (a user with no stored row really has the category on),
 * but a caller that *acts* on the value must not read an unloaded cache as ON:
 * the app-owned needs-input carrier would then alert a category the user turned
 * off after a restart. `undefined` means "not loaded yet — withhold".
 */
export function readAgentPushPreferenceIfLoaded(
  queryClient: Pick<QueryClient, 'getQueryData'>,
  queryKey: readonly unknown[],
  category: NotificationCategoryKey = 'agentUpdates'
): boolean | undefined {
  const snapshot = queryClient.getQueryData(queryKey) as NotificationPreferencesSnapshot;
  if (snapshot === undefined) {
    return undefined;
  }
  return readFromSnapshot(snapshot)[category];
}

/**
 * The user's message-preview choice, or `undefined` while the server-resolved
 * row has not loaded. A caller that acts on it treats `undefined` as the
 * server's own default (`generic`): a legacy snapshot that predates the column
 * carries no choice either, so it reads the same way instead of claiming the
 * content-revealing value.
 */
export function readNotificationPreviewsIfLoaded(
  queryClient: Pick<QueryClient, 'getQueryData'>,
  queryKey: readonly unknown[]
): NotificationPreferences['notificationPreviews'] {
  const snapshot = queryClient.getQueryData(queryKey) as NotificationPreferencesSnapshot;
  if (snapshot === undefined) {
    return undefined;
  }
  // Neither a legacy snapshot nor a row from a server that predates the column
  // carries a choice, so both read as unloaded rather than as `full`.
  return readFromSnapshot(snapshot).notificationPreviews;
}

type OptimisticArgs = Readonly<{
  queryClient: Pick<QueryClient, 'cancelQueries' | 'getQueryData' | 'setQueryData'>;
  queryKey: readonly unknown[];
  next: boolean;
  category: NotificationCategoryKey;
  epoch?: number;
}>;

type OptimisticContext = Readonly<{
  previous: NotificationPreferencesSnapshot;
  // Generation stamped atomically with the optimistic write, so a later
  // rollback only fires when this write is still the latest one.
  generation: number;
  // Auth epoch that made the write. A rollback settling after sign-out or an
  // account switch must not write the previous account's snapshot into the
  // next account's cache.
  epoch: number;
  // When the legacy single-key snapshot was the cache value, also remember
  // whether we materialized it into the full per-category shape so the
  // rollback can restore the original shape.
  previousWasLegacy: boolean;
  // The category this write flipped and the exact snapshot it wrote. Rollback
  // uses both to keep a concurrent change to another field (for example a
  // saved `notificationPreviews`) instead of restoring a stale snapshot.
  category: NotificationCategoryKey;
  optimistic: NotificationPreferences;
}>;

/** Apply the optimistic flip for a single category. */
export async function applyAgentPushOptimistic(args: OptimisticArgs): Promise<OptimisticContext> {
  // Capture the originating epoch synchronously and fence both sides of the
  // await so an account switch or sign-out while cancellation is pending
  // cannot re-stamp the write under the next account's epoch.
  const epoch = args.epoch ?? currentAuthEpoch();
  assertCurrentMutationEpoch(epoch);
  await args.queryClient.cancelQueries({ queryKey: args.queryKey });
  assertCurrentMutationEpoch(epoch);
  // Stamp after the last await, in the same synchronous block as the cache
  // write below. Stamping before the await lets a second mutation take the
  // newer generation while this one still owns the newer cache write.
  const generation = nextMutationGeneration(hashKey(args.queryKey));
  const rawPrevious = args.queryClient.getQueryData(
    args.queryKey
  ) as NotificationPreferencesSnapshot;
  const previousWasLegacy = isLegacySnapshot(rawPrevious);
  // Seed an empty cache or promote a legacy snapshot into the full per-category
  // shape before flipping the requested category.
  const base = readFromSnapshot(rawPrevious);
  const optimistic = withCategoryValue(base, args.category, args.next);
  args.queryClient.setQueryData(args.queryKey, optimistic);
  return {
    previous: rawPrevious,
    previousWasLegacy,
    generation,
    epoch,
    category: args.category,
    optimistic,
  };
}

function snapshotsAreEqual(
  a: NotificationPreferencesSnapshot,
  b: NotificationPreferencesSnapshot
): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  const aRecord = a as Readonly<Record<string, unknown>>;
  const bRecord = b as Readonly<Record<string, unknown>>;
  const aKeys = Object.keys(aRecord);
  const bKeys = Object.keys(bRecord);
  return (
    aKeys.length === bKeys.length &&
    aKeys.every(key => Object.hasOwn(bRecord, key) && aRecord[key] === bRecord[key])
  );
}

type RollbackArgs = Readonly<{
  queryClient: Pick<QueryClient, 'getQueryData' | 'setQueryData' | 'removeQueries'>;
  queryKey: readonly unknown[];
  context: OptimisticContext | undefined;
}>;

/**
 * Restore the previous snapshot. When there was no previous cache entry,
 * remove the optimistic entry so the next read falls back to the default-ON
 * semantics (no row ⇒ enabled) instead of leaving the optimistic value in
 * place. When the previous cache held the legacy `agentPushEnabled`-only
 * shape, restore that exact shape (drop the promoted per-category fields).
 * Only the category this mutation flipped is reverted, so a concurrent write
 * to another category or field (for example a server-confirmed
 * `notificationPreviews` save) is kept. When reverting the category returns
 * the cache to the state it held before this write, restore the exact
 * previous shape (absent or legacy) instead of a promoted full row.
 *
 * A rollback that settles after an account switch or while sign-out is active
 * is a no-op: the query cache is shared by accounts, so restoring the previous
 * account's snapshot would corrupt the current account's cache.
 *
 * If `context` itself is undefined (e.g. the caller never set a pending
 * category, so onMutate short-circuited), this is a defensive no-op rather
 * than an unconditional `removeQueries` — we must not destroy an existing
 * valid cache entry just because rollback was invoked without a context.
 */
export function rollbackAgentPushOptimistic(args: RollbackArgs): void {
  const context = args.context;
  if (!context || !isCurrentMutationEpoch(context.epoch)) {
    return;
  }
  const current = args.queryClient.getQueryData(args.queryKey) as
    | NotificationPreferencesSnapshot
    | undefined;
  if (!isFullSnapshot(current)) {
    return;
  }
  // A newer optimistic write to this category owns the current value; leave
  // it for that mutation to reconcile.
  if (current[context.category] !== context.optimistic[context.category]) {
    return;
  }
  const previous = readFromSnapshot(context.previous);
  const revertedBase: NotificationPreferences = {
    ...current,
    [context.category]: previous[context.category],
  };
  const reverted =
    context.category === 'agentUpdates'
      ? { ...revertedBase, agentPushEnabled: previous.agentPushEnabled }
      : revertedBase;
  // Reverting the only pending flip restores the pre-mutation semantic state:
  // restore the exact previous snapshot so absent and legacy shapes round-trip
  // identically instead of leaving a materialized row.
  if (snapshotsAreEqual(reverted, previous)) {
    if (context.previous) {
      args.queryClient.setQueryData(args.queryKey, context.previous);
      return;
    }
    args.queryClient.removeQueries({ queryKey: args.queryKey });
    return;
  }
  args.queryClient.setQueryData(args.queryKey, reverted);
}
