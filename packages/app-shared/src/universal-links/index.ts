export {
  UNIVERSAL_LINK_ROUTES,
  KILO_WEB_HOST,
  KILO_WEB_ORIGIN,
  parseKiloWebPath,
  webPathToAppPath,
  resolveIncomingUrl,
  aasaComponents,
  androidPathPatterns,
} from './routes';

export type { UniversalLinkRoute, AasaComponent } from './routes';

export {
  ANDROID_PACKAGE_NAME,
  ANDROID_SIGNING_CERT_FINGERPRINTS,
  ANDROID_DEBUG_CERT_FINGERPRINT,
  ANDROID_RELEASE_CERT_FINGERPRINTS,
  ANDROID_PLAY_INTEGRITY_CERT_FINGERPRINTS,
  ANDROID_WEB_PLAY_INTEGRITY_CERT_FINGERPRINTS,
  sha256FingerprintToBase64Url,
  fingerprintToAndroidWebAuthnOrigin,
  androidReleaseWebAuthnOrigins,
  androidPlayIntegrityCertDigestsBase64Url,
  androidAssetLinksDocument,
} from './android-app-identity';

export type { AndroidAssetLink } from './android-app-identity';

export {
  IOS_TEAM_ID,
  IOS_BUNDLE_IDENTIFIER,
  IOS_APP_ID,
  appleAppSiteAssociationDocument,
} from './ios-app-identity';

export type { AppleAppSiteAssociation } from './ios-app-identity';

export {
  SESSION_RESUME_ANCHOR_PARAM,
  sessionResumeUrl,
  resolveIncomingResume,
  anchorPosition,
} from './resume-link';

export type { SessionResumeTarget, IncomingResume } from './resume-link';

export { redactSharePaths } from './share-path-redaction';

export type { SharePathPlaceholders } from './share-path-redaction';
