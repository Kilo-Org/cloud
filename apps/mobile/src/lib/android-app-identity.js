// @ts-check
/** Android application package name, mirroring ANDROID_PACKAGE_NAME in
 *  packages/app-shared/src/universal-links/android-app-identity.ts.
 *  Plain .js because the Expo config loader and scripts/assert-expo-config.mjs
 *  cannot consume workspace TS. Drift is CI-caught by
 *  src/lib/universal-link-paths.test.ts — keep the two in sync there.
 *  Checked by the mobile typecheck via the app.config.ts import. */
export const ANDROID_PACKAGE_NAME = 'com.kilocode.kiloapp';
