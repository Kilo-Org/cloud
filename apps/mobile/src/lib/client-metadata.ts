import * as Application from 'expo-application';
import { Platform } from 'react-native';

import {
  APP_CLIENT_HEADER,
  APP_PLATFORM_HEADER,
  APP_VERSION_HEADER,
  appPlatformForOs,
  MOBILE_CLIENT,
} from '@kilocode/app-shared/app-version';

/**
 * Client metadata headers sent on every mobile request so the server can
 * enforce the force-update policy. Kept out of `auth-header.ts` because that
 * module is pure (no native imports) and several unit suites depend on it.
 *
 * The `User-Agent` names the app with the same `Kilo-Code/<version>` product
 * token the CLI sends, so device-session rows record a readable client instead
 * of the platform HTTP library's default (OkHttp on Android). Every request
 * path that mints or refreshes a session (auth posts, the device-auth poll,
 * both tRPC links) spreads this helper, so a new sign-in path cannot omit it.
 */
export function buildClientMetadataHeaders() {
  const version = Application.nativeApplicationVersion ?? '';
  const platform = appPlatformForOs(Platform.OS);
  return {
    'User-Agent': `Kilo-Code/${version} (${platform})`,
    [APP_CLIENT_HEADER]: MOBILE_CLIENT,
    [APP_PLATFORM_HEADER]: platform,
    [APP_VERSION_HEADER]: version,
  } satisfies Record<string, string>;
}
