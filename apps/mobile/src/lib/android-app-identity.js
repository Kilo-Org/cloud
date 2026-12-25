// @ts-check
/**
 * The Android app package identity read at config time.
 *
 * Plain .js because the Expo config loader and scripts/assert-expo-config.mjs
 * cannot consume workspace TypeScript (same reason env-keys.js and
 * universal-link-paths.js exist). Drift from
 * `@kilocode/app-shared/universal-links` and `google-services.json` is caught
 * by android-app-identity.test.ts.
 */

/** Android application id shared by release, debug, and Play Store builds. */
export const ANDROID_APP_PACKAGE_NAME = 'com.kilocode.kiloapp';
