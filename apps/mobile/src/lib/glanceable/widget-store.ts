import {
  type GatedSecureStore,
  LOCK_READABLE_METADATA_KEYS,
  upgradeGatedValue,
  WIDGET_STORE_CLASS_MARKER,
  widgetSecureStore,
  widgetStoreClassApplied,
  widgetStoreDefaultClass,
  writeGatedValue,
} from '@/lib/auth/secure-store-gated';
import { chainSave } from '@/lib/hooks/save-chain';
import { APP_UNLOCK_ENABLED_KEY, LIVE_ACTIVITY_KEY } from '@/lib/storage-keys';

/**
 * The SecureStore items of the Home widget, the glanceable mirror, the followed
 * session cards, the two identity hints the glanceable fences compare, the App
 * Lock preference, and the Live Activity switch.
 *
 * None of them is a credential: they carry counts, statuses, timestamps, an
 * opaque scope key, two account ids and two device preferences. A push and a
 * background task mirror, read and fence them while the phone is locked, so the
 * widget store writes them `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`, and an install
 * that stored them under the expo-secure-store default (`WHEN_UNLOCKED`) is
 * upgraded by `migrateWidgetStoreAccessibility` the first time the app runs
 * unlocked.
 */

export const HOME_WIDGET_DATA_KEY = 'home-widget-data';
export const GLANCEABLE_SNAPSHOT_KEY = 'glanceable-snapshot';
/** The previous release wrote the scope key beside the snapshot; this is read only. */
export const GLANCEABLE_LEGACY_SCOPE_KEY = 'glanceable-scope-key';
export const SESSION_CARD_SCOPE_KEY = 'glanceable-session-card-scopes';
/** The tokens each followed session's row was written with, so an unfollow can name its row. */
export const SESSION_TOKEN_IDENTITY_KEY = 'glanceable-session-token-identities';
/** The waiting ask the glanceable action buttons name; read by headless initialisers while locked. */
export const GLANCEABLE_WAITING_ASK_KEY = 'glanceable-waiting-ask';

/** Every item the widget store owns, so the upgrade covers all of them. */
const WIDGET_STORE_KEYS = [
  HOME_WIDGET_DATA_KEY,
  GLANCEABLE_SNAPSHOT_KEY,
  GLANCEABLE_LEGACY_SCOPE_KEY,
  SESSION_CARD_SCOPE_KEY,
  SESSION_TOKEN_IDENTITY_KEY,
  // The waiting-ask mirror is read by a headless approval and a push wake while
  // the device is locked, so it carries the same lock-readable class.
  GLANCEABLE_WAITING_ASK_KEY,
  // The App Lock preference is read by a background approval while the device
  // is locked, so it carries the same lock-readable class as the widget items.
  APP_UNLOCK_ENABLED_KEY,
  // The Live Activity switch is read by a background press while the device is
  // locked, so it carries the same class too.
  LIVE_ACTIVITY_KEY,
  // The two identity hints are written by `lib/auth/account-metadata-write` with
  // this store's class; the upgrade owns that class for every item, so it
  // upgrades them too.
  ...LOCK_READABLE_METADATA_KEYS,
] as const;

// The identity hints, the App Lock preference, and the Live Activity switch
// have owners with their own per-key serializer.
const lockReadableKeys: ReadonlySet<string> = new Set([
  ...LOCK_READABLE_METADATA_KEYS,
  APP_UNLOCK_ENABLED_KEY,
  LIVE_ACTIVITY_KEY,
]);

/**
 * Upgrade one item, on the chain its owner serializes on.
 *
 * The two identity hints and the Live Activity switch belong to
 * `lib/auth/account-metadata-write`, and the App Lock preference belongs to
 * `lib/app-unlock-context`; their writes chain on `chainSave`, so their rewrite
 * joins that chain: a sign-out delete, an organization save, or a preference
 * toggle that lands meanwhile is either the value this read repeats or the
 * value that wins after it, never an older value restored over it. The other
 * items have no writer outside this module and are serialized by
 * `upgradeGatedValue`'s own per-key queue.
 */
function upgradeWidgetStoreItem(
  resolveStore: () => GatedSecureStore,
  resolveDefaultClassStore: () => GatedSecureStore,
  key: string
): Promise<boolean> {
  if (lockReadableKeys.has(key)) {
    return chainSave(key, () => upgradeGatedValue(resolveStore, key, resolveDefaultClassStore));
  }
  return upgradeGatedValue(resolveStore, key, resolveDefaultClassStore);
}

/**
 * Rewrite every widget item with the class `widgetSecureStore` writes, once.
 *
 * An earlier release wrote these items `WHEN_UNLOCKED`, so a background push
 * could not read them on a locked phone. Each record is read and written back
 * through the widget store: an overwrite that carries the class upgrades the
 * item in place, and it also re-adds a record an older expo-secure-store wrote
 * under its legacy service, which the current read still accepts.
 *
 * The marker is the whole point. It is written with the same class and only
 * after every item, so its presence is what lets an absent record read as absent
 * rather than unreadable (`lib/auth/secure-store-gated`). An empty read counts as
 * done only after a default-class canary write proves the device is unlocked, so
 * a pass that starts or runs on with the screen locked never records an item it
 * could not read; the marker stays unwritten and the next unlocked start
 * finishes the upgrade, which is the safe direction.
 */
export async function migrateWidgetStoreAccessibility(
  resolveStore: () => GatedSecureStore = widgetSecureStore,
  resolveDefaultClassStore: () => GatedSecureStore = widgetStoreDefaultClass
): Promise<void> {
  if (await widgetStoreClassApplied(resolveStore)) {
    return;
  }
  for (const key of WIDGET_STORE_KEYS) {
    // eslint-disable-next-line no-await-in-loop -- one item at a time: a device that has not been unlocked since boot refuses every call, and the upgrade must stop after the first refusal instead of firing the rest of them
    if (!(await upgradeWidgetStoreItem(resolveStore, resolveDefaultClassStore, key))) {
      return;
    }
  }
  await writeGatedValue(
    resolveStore,
    WIDGET_STORE_CLASS_MARKER.key,
    WIDGET_STORE_CLASS_MARKER.value
  );
}
