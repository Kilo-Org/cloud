import type * as ExpoWidgets from 'expo-widgets';
import { Platform } from 'react-native';

/**
 * How long a native switch reading may be reused while the app stays active.
 * The switch only changes while the user is away in Settings, and returning to
 * the foreground invalidates this entry explicitly.
 */
export const LIVE_ACTIVITIES_SYSTEM_SWITCH_TTL_MS = 1000;

/**
 * One bounded cache slot: the last reading and its read timestamp. Reads during
 * streaming renders and sink gates share this value instead of re-requiring the
 * native module and crossing the bridge every time.
 */
let cachedSystemSwitch: Readonly<{ value: boolean; readAt: number }> | null = null;

/** Force the next read to ask the native switch, e.g. on foreground return. */
export function invalidateLiveActivitiesSystemSwitchCache(): void {
  cachedSystemSwitch = null;
}

function readLiveActivitiesAllowedBySystem(): boolean {
  try {
    // Lazy require keeps expo-widgets' native module out of the settings
    // screen's import graph, the same reason the sink registry defers Sentry.
    // eslint-disable-next-line typescript-eslint/no-require-imports, typescript-eslint/no-var-requires, unicorn/prefer-module -- lazy native load
    const { areLiveActivitiesEnabled } = require('expo-widgets') as typeof ExpoWidgets;
    return areLiveActivitiesEnabled();
  } catch {
    // An older binary without the patched native function: assume allowed and
    // let `start` be the authority, which is the behavior that shipped before.
    return true;
  }
}

/**
 * The per-app "Live Activities" switch in Settings.
 *
 * ActivityKit refuses `start` when it is off, so the app used to learn the
 * state only from a failed start. Reading it directly lets the notifications
 * screen show the truth before anything is attempted.
 */
export function liveActivitiesAllowedBySystem(): boolean {
  if (Platform.OS !== 'ios') {
    return false;
  }
  const now = Date.now();
  if (
    cachedSystemSwitch !== null &&
    now >= cachedSystemSwitch.readAt &&
    now - cachedSystemSwitch.readAt < LIVE_ACTIVITIES_SYSTEM_SWITCH_TTL_MS
  ) {
    return cachedSystemSwitch.value;
  }
  const value = readLiveActivitiesAllowedBySystem();
  cachedSystemSwitch = { value, readAt: now };
  return value;
}
