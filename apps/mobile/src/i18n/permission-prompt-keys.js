// @ts-check
/**
 * The Info.plist usage description keys iOS can draw for this app. Expo's
 * `withLocales` plugin writes one `<tag>.lproj/InfoPlist.strings` per language
 * from the config's top-level `locales` field; these are the keys it must hold.
 *
 * Plain .js so the Expo config loader, the mobile typecheck, and the plain-Node
 * artifact inspector all read the same list without TypeScript type stripping.
 *
 * @type {readonly [
 *   'NSCameraUsageDescription',
 *   'NSPhotoLibraryUsageDescription',
 *   'NSLocalNetworkUsageDescription',
 *   'NSMicrophoneUsageDescription',
 *   'NSSpeechRecognitionUsageDescription',
 *   'NSFaceIDUsageDescription',
 *   'NSUserTrackingUsageDescription',
 * ]}
 */
export const PERMISSION_PROMPT_PLIST_KEYS = [
  'NSCameraUsageDescription',
  'NSPhotoLibraryUsageDescription',
  'NSLocalNetworkUsageDescription',
  'NSMicrophoneUsageDescription',
  'NSSpeechRecognitionUsageDescription',
  'NSFaceIDUsageDescription',
  'NSUserTrackingUsageDescription',
];
