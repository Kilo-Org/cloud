export {
  UNIVERSAL_LINK_ROUTES,
  parseKiloWebPath,
  webPathToAppPath,
  resolveIncomingUrl,
  aasaComponents,
  androidPathPatterns,
} from './routes';

export type { UniversalLinkRoute, AasaComponent } from './routes';

export {
  SESSION_RESUME_ANCHOR_PARAM,
  sessionResumeUrl,
  resolveIncomingResume,
  anchorPosition,
} from './resume-link';

export type { SessionResumeTarget, IncomingResume } from './resume-link';

export {
  ANDROID_APP_PACKAGE_NAME,
  ANDROID_UPLOAD_CERT_FINGERPRINT,
  ANDROID_PLAY_SIGNING_CERT_FINGERPRINT,
  ANDROID_RELEASE_CERT_FINGERPRINTS,
  ANDROID_DEBUG_CERT_FINGERPRINT,
  ANDROID_UPLOAD_CERT_DIGEST,
  ANDROID_PLAY_SIGNING_CERT_DIGEST,
  ANDROID_ASSET_LINKS,
  bytesToBase64Url,
  fingerprintToBase64Url,
  fingerprintToAndroidOrigin,
} from './android-app-identity';
