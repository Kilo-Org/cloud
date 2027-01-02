import { requireOptionalNativeModule } from 'expo';

import { LAUNCHER_NEW_AGENT_URL } from '@/lib/launcher-surfaces';

import type LAUNCHER_SURFACES_CONTRACT from '../../plugins/launcher-surfaces-contract.json';

/**
 * JS wrapper over the local `KiloLauncherSurfaces` native module: the launcher
 * shortcuts the OS shows on the app icon and the quick-settings tile. The
 * native side owns the platform mechanism (Android `ShortcutManager` plus the
 * tile service, iOS Home Screen Quick Actions) and the labels it publishes; the
 * JS side owns which actions exist and where they route.
 *
 * Every export is a silent no-op when the module is absent — an old
 * development client, or a Node test — and never throws into a render or an
 * auth transition.
 */

export const LAUNCHER_SURFACES_MODULE_NAME = 'KiloLauncherSurfaces';

type LauncherSurfacesPayloadKey = keyof typeof LAUNCHER_SURFACES_CONTRACT.payloadKeys;
type LauncherSurfacesNullablePayloadKey =
  keyof typeof LAUNCHER_SURFACES_CONTRACT.nullablePayloadKeys;

export type LauncherSurfacesPayload = {
  [K in LauncherSurfacesPayloadKey]: K extends LauncherSurfacesNullablePayloadKey
    ? string | null
    : string;
};

type LauncherSurfacesModule = {
  setSurfaces: (payloadJson: string) => void;
  clearDynamicSurfaces: () => void;
  /** iOS only: the Quick Action URL that launched a cold start, consumed once. */
  consumePendingLaunchUrl?: () => string | null;
};

const nativeModule = requireOptionalNativeModule<LauncherSurfacesModule>(
  LAUNCHER_SURFACES_MODULE_NAME
);

export const isNativeLauncherSurfacesAvailable: boolean = nativeModule !== null;

/** Publish the shortcut set. A null URL omits that shortcut on both platforms. */
export function publishLauncherSurfaces(payload: LauncherSurfacesPayload): void {
  try {
    nativeModule?.setSurfaces(JSON.stringify(payload));
  } catch {
    // Best effort: an absent or older native side keeps the static shortcuts.
  }
}

/** Drop the dynamic shortcuts and surface a native refusal to the caller. */
export function clearLauncherSurfacesStrict(): void {
  nativeModule?.clearDynamicSurfaces();
}

/** The sign-out path: drop the dynamic shortcuts that leak the prior account. */
export function clearLauncherSurfaces(): void {
  try {
    clearLauncherSurfacesStrict();
  } catch {
    // Best effort: sign-out must complete even when the native clear fails.
  }
}

/**
 * The launch URL a Quick Action cold start left behind, or null. Android has
 * no such function: the tile and shortcut intents arrive as deep links.
 */
export function consumePendingLaunchUrl(): string | null {
  try {
    return nativeModule?.consumePendingLaunchUrl?.() ?? null;
  } catch {
    return null;
  }
}

/**
 * Read-and-clear the parked launch URL, returning only the destination that
 * names no account.
 *
 * A Quick Action tapped while the app is signed out parks its URL natively.
 * This call reads and clears the parked value unconditionally, so the auth
 * paths that call it own the slot whether or not a destination is returned.
 * `LAUNCHER_NEW_AGENT_URL` names no account and is handed back; any other
 * destination belongs to the account that published the shortcut, so it is
 * consumed and discarded here rather than handed back or left for a later
 * reader.
 */
export function takeAccountIndependentLaunchUrl(): string | null {
  const url = consumePendingLaunchUrl();
  return url === LAUNCHER_NEW_AGENT_URL ? url : null;
}
