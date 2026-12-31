// @ts-check
/** iOS application identity, mirroring IOS_TEAM_ID, IOS_BUNDLE_ID, and
 *  IOS_APP_ID in packages/app-shared/src/universal-links/ios-app-identity.ts.
 *  Plain .js because the Expo config loader and scripts/assert-expo-config.mjs
 *  cannot consume workspace TS. Drift is CI-caught by
 *  src/lib/universal-link-paths.test.ts — keep the two in sync there.
 *  Checked by the mobile typecheck via the app.config.ts import. */
export const IOS_TEAM_ID = 'X96D76J65Z';
export const IOS_BUNDLE_ID = 'com.kilocode.kiloapp';
export const IOS_APP_ID = `${IOS_TEAM_ID}.${IOS_BUNDLE_ID}`;
