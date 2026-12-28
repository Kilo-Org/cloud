import {
  type GatedReadStore,
  readGatedValueForUpdate,
  widgetSecureStore,
} from '@/lib/auth/secure-store-gated';
import { APP_UNLOCK_ENABLED_KEY } from '@/lib/storage-keys';

/**
 * The App Lock preference as the background approving surfaces read it.
 *
 * A Live Activity, Live Update, or Home widget press can run outside the
 * mounted app tree while the device is locked, where the default keychain class
 * can answer `null` for an item it will not hand over. The preference is stored
 * with the lock-readable widget class and read through the widget store's
 * marker, so an absent value is read as disabled only once the upgrade marker
 * covers it. Any other unreadable answer returns `'unreadable'` and leaves the
 * approval unanswered.
 */
export type AppUnlockPreference = 'enabled' | 'disabled' | 'unreadable';

let storeForTests: GatedReadStore | null = null;

function resolveStore(): GatedReadStore {
  return storeForTests ?? widgetSecureStore();
}

export async function readAppUnlockPreference(): Promise<AppUnlockPreference> {
  const read = await readGatedValueForUpdate(resolveStore, APP_UNLOCK_ENABLED_KEY);
  if (read.status === 'unreadable') {
    return 'unreadable';
  }
  return read.value === 'enabled' ? 'enabled' : 'disabled';
}

export function _setAppUnlockPreferenceStoreForTests(store: GatedReadStore | null): void {
  storeForTests = store;
}
