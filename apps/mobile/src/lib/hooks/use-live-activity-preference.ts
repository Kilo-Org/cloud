import * as SecureStore from 'expo-secure-store';
import { useSyncExternalStore } from 'react';

import {
  readGatedValueForUpdate,
  subscribeToWidgetStoreClassApplied,
} from '@/lib/auth/secure-store-gated';
import { type StoredValueRead } from '@/lib/auth/secure-store-value';
import { setLiveActivityEnabledValue } from '@/lib/glanceable/live-activity-switch';
import { createSecureStorePreference } from '@/lib/hooks/secure-store-preference';
import { LIVE_ACTIVITY_KEY } from '@/lib/storage-keys';

/**
 * The in-app escape hatch for the Active Agents Live Activity.
 *
 * Separate from the per-app switch in Settings, which ActivityKit owns: this
 * one lets someone keep Live Activities for every other app and stop only
 * Kilo's. Both must allow it for the activity to start — see `ios-sink`.
 *
 * Default-on: only the exact stored string 'false' turns it off, so a missing
 * or unreadable value keeps the behavior the app ships with.
 */
function parseLiveActivityEnabled(raw: string | null): boolean {
  return raw !== 'false';
}

/**
 * Read the stored switch the way a background press does: through the widget
 * store's marker proof, so an item written with its class is readable while
 * the device is locked and an absence is trusted only once the upgrade covers
 * it. An unreadable answer leaves the value unconfirmed.
 */
function readStoredLiveActivityEnabled(): Promise<StoredValueRead> {
  return readGatedValueForUpdate(
    () => ({ getItemAsync: key => SecureStore.getItemAsync(key) }),
    LIVE_ACTIVITY_KEY
  );
}

const store = createSecureStorePreference<boolean>({
  key: LIVE_ACTIVITY_KEY,
  defaultValue: true,
  parse: parseLiveActivityEnabled,
  serialize: value => (value ? 'true' : 'false'),
  read: readStoredLiveActivityEnabled,
});

// Mirror the confirmed persisted value into the React-Native-free holder the
// sink reads. An unconfirmed store carries the default, which must fail closed
// rather than turn a Live Activity on; this subscription keeps the holder in
// step with every emit — including the one the read settles with — so a later
// unconfirmed emit cannot undo the fail-closed value and a confirmed read
// restores the stored choice.
const syncLiveActivityEnabled = (): void => {
  if (store.getIsConfirmed()) {
    setLiveActivityEnabledValue(store.get());
    return;
  }
  // Fail closed without announcing a transition: an unconfirmed value is not a
  // user switch-off, and the platform subscribers would end running surfaces.
  setLiveActivityEnabledValue(false, { notify: false });
};
store.subscribe(syncLiveActivityEnabled);
syncLiveActivityEnabled();
// The upgrade marker landing is what lets an absence read as a confirmed
// default, so re-read a switch that failed before the foreground upgrade wrote it.
subscribeToWidgetStoreClassApplied(() => {
  void refreshLiveActivityPreference();
});

export function clearLiveActivityPreference() {
  store.clear();
  // A clear leaves the store unconfirmed at its default; wait for its delete
  // to land before re-reading so the refresh cannot observe the old value,
  // then mirror the reset default instead of staying fail-closed off.
  void (async () => {
    await store.whenCleared();
    await refreshLiveActivityPreference();
  })();
}

export function setLiveActivityEnabled(value: boolean) {
  store.set(value);
}

/** The stored Live Activity value for callers with no React tree (the settings registry). */
export function getLiveActivityEnabled(): boolean {
  return store.getRequested();
}

/**
 * Re-read a switch the last read left unconfirmed, e.g. after the widget-store
 * upgrade lands its marker or the app returns to the foreground, and re-sync
 * the sink mirror from the confirmed state.
 */
export async function refreshLiveActivityPreference(): Promise<void> {
  // Wait out an in-flight read first: a marker that lands while that read is out
  // would otherwise be observed by a refresh that then skipped the re-read.
  await store.whenLoaded();
  await store.refresh();
  syncLiveActivityEnabled();
}

/**
 * Await the stored switch and report whether its value was confirmed from
 * storage. A locked keychain, a failed read, or an absence the upgrade marker
 * does not yet cover resolves `false`; a caller gating an action must refuse
 * unless this is `true`.
 */
export async function whenLiveActivityPreferenceLoaded(): Promise<boolean> {
  await store.whenLoaded();
  if (!store.getIsConfirmed()) {
    await store.refresh();
  }
  return store.getIsConfirmed();
}

export function useLiveActivityPreference() {
  const liveActivityEnabled = useSyncExternalStore(store.subscribe, store.get);
  const hasLoaded = useSyncExternalStore(store.subscribe, store.getHasLoaded);
  return { liveActivityEnabled, hasLoaded, setLiveActivityEnabled };
}
