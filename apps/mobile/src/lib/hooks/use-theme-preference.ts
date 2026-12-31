import { useSyncExternalStore } from 'react';
import { Appearance } from 'react-native';

import { createSecureStorePreference } from '@/lib/hooks/secure-store-preference';
import { THEME_PREFERENCE_KEY } from '@/lib/storage-keys';
import { THEME_PREFERENCES, type ThemePreference } from '@/lib/theme-preferences';

export { THEME_PREFERENCES, type ThemePreference } from '@/lib/theme-preferences';

const store = createSecureStorePreference<ThemePreference>({
  key: THEME_PREFERENCE_KEY,
  defaultValue: 'system',
  parse: raw => THEME_PREFERENCES.find(value => value === raw) ?? 'system',
  serialize: value => value,
});

// Reconcile Appearance on every durable store emission, including failed-write reverts.
store.subscribe(() => {
  applyThemePreference(store.get());
});

export function colorSchemeForPreference(pref: ThemePreference): 'light' | 'dark' | null {
  if (pref === 'system') {
    return null;
  }
  return pref;
}

function applyThemePreference(pref: ThemePreference): void {
  // ColorSchemeName = 'light' | 'dark' | 'unspecified' — there is no null sentinel,
  // so the pure helper's `null` (meaning "follow the system") becomes 'unspecified'
  // at the Appearance boundary.
  applyColorScheme(colorSchemeForPreference(pref) ?? 'unspecified');
}

function applyColorScheme(scheme: 'light' | 'dark' | 'unspecified'): void {
  // Partial test mocks may omit the method; production always provides it.
  // Optional call only guards the absent method; failures inside it still surface.
  const appearance = Appearance as Partial<typeof Appearance> | undefined;
  appearance?.setColorScheme?.(scheme);
}

/** The stored theme preference for callers with no React tree (the settings registry). */
export function getThemePreference(): ThemePreference {
  return store.getRequested();
}

export function setThemePreference(pref: ThemePreference): void {
  // Appearance first, then the store emit: notifying subscribers and then
  // changing the scheme updates useColorScheme on components still mounting
  // from that emit (LogBox: "Can't perform a React state update on a
  // component that hasn't mounted yet" over the tab bar).
  applyThemePreference(pref);
  store.set(pref);
}

export function useThemePreference() {
  const preference = useSyncExternalStore(store.subscribe, store.get);
  const hasLoaded = useSyncExternalStore(store.subscribe, store.getHasLoaded);
  return { preference, hasLoaded };
}
