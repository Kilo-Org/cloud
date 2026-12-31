/**
 * Canonical Android app identity and signing certificate fingerprints.
 *
 * This module is platform-agnostic TypeScript with no Node-only imports so the
 * web app, the React Native app, and Cloudflare Workers can all derive the same
 * package name, WebAuthn `android:apk-key-hash:` origins, Play Integrity cert
 * digests, and Digital Asset Links document from one source of truth.
 */

import { ANDROID_PACKAGE_NAME } from './mobile-contract.js';
export { ANDROID_PACKAGE_NAME };

export const ANDROID_SIGNING_CERT_FINGERPRINTS = {
  /** EAS upload certificate: covers internal-distribution and dev-client builds. */
  upload:
    '39:87:0D:39:0E:45:88:4F:B8:B0:2D:A5:0C:E4:97:9B:EC:67:B2:CF:5F:69:D9:A8:84:79:5E:65:FD:B8:85:E7',
  /** Google Play app signing certificate: covers everything installed from the store. */
  playSigning:
    '89:8E:D2:CA:DA:01:0D:76:D1:CE:B4:98:A1:40:0D:E4:51:42:D3:E0:47:07:0C:CE:B6:0E:CB:E7:73:38:9D:6B',
} as const;

/**
 * The certificate the CI dev client is signed with. It is a debug key, so its
 * origin is accepted only outside production: a debug-signed build must never
 * be able to register or use a production credential.
 */
export const ANDROID_DEBUG_CERT_FINGERPRINT =
  'FA:C6:17:45:DC:09:03:78:6F:B9:ED:E6:2A:96:2B:39:9F:73:48:F0:BB:6F:89:9B:83:32:66:75:91:03:3B:9C';

/** Release certificates published through Digital Asset Links and WebAuthn. */
export const ANDROID_RELEASE_CERT_FINGERPRINTS = [
  ANDROID_SIGNING_CERT_FINGERPRINTS.upload,
  ANDROID_SIGNING_CERT_FINGERPRINTS.playSigning,
] as const;

/** Certificates the UTS worker accepts for Play Integrity attestation. */
export const ANDROID_PLAY_INTEGRITY_CERT_FINGERPRINTS = [
  ANDROID_SIGNING_CERT_FINGERPRINTS.playSigning,
] as const;

/** Certificates the web deployment accepts for Play Integrity attestation. */
export const ANDROID_WEB_PLAY_INTEGRITY_CERT_FINGERPRINTS = [
  ANDROID_SIGNING_CERT_FINGERPRINTS.playSigning,
  ANDROID_SIGNING_CERT_FINGERPRINTS.upload,
] as const;

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Convert a colon-separated SHA-256 certificate fingerprint to unpadded base64url. */
export function sha256FingerprintToBase64Url(fingerprint: string): string {
  const hex = fingerprint.replace(/:/g, '').toUpperCase();
  if (hex.length === 0 || hex.length % 2 !== 0 || /[^0-9A-F]/.test(hex)) {
    throw new Error(`Invalid SHA-256 certificate fingerprint: ${fingerprint}`);
  }

  let output = '';
  let value = 0;
  let bits = 0;
  for (let index = 0; index < hex.length; index += 2) {
    value = (value << 8) | Number.parseInt(hex.slice(index, index + 2), 16);
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      output += BASE64URL_ALPHABET[(value >> bits) & 0x3f];
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) {
    output += BASE64URL_ALPHABET[(value << (6 - bits)) & 0x3f];
  }
  return output;
}

/** Android platform authenticators report their origin as `android:apk-key-hash:<hash>`. */
export function fingerprintToAndroidWebAuthnOrigin(fingerprint: string): string {
  return `android:apk-key-hash:${sha256FingerprintToBase64Url(fingerprint)}`;
}

/** Accepted Android WebAuthn origins for published release certificates. */
export function androidReleaseWebAuthnOrigins(): string[] {
  return ANDROID_RELEASE_CERT_FINGERPRINTS.map(fingerprintToAndroidWebAuthnOrigin);
}

/** Base64url SHA-256 digests for Play Integrity certificate digest configuration. */
export function androidPlayIntegrityCertDigestsBase64Url(
  fingerprints: readonly string[] = ANDROID_WEB_PLAY_INTEGRITY_CERT_FINGERPRINTS
): string[] {
  return fingerprints.map(sha256FingerprintToBase64Url);
}

export type AndroidAssetLink = {
  relation: string[];
  target: {
    namespace: 'android_app';
    package_name: string;
    sha256_cert_fingerprints: string[];
  };
};

/** The Digital Asset Links document served at `/.well-known/assetlinks.json`. */
export function androidAssetLinksDocument(): AndroidAssetLink[] {
  return [
    {
      relation: [
        'delegate_permission/common.handle_all_urls',
        'delegate_permission/common.get_login_creds',
      ],
      target: {
        namespace: 'android_app',
        package_name: ANDROID_PACKAGE_NAME,
        sha256_cert_fingerprints: [...ANDROID_RELEASE_CERT_FINGERPRINTS],
      },
    },
  ];
}
