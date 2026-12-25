/**
 * Single source of truth for the Android app's package identity and signing
 * certificate fingerprints.
 *
 * Digital Asset Links, passkey `android:apk-key-hash:` origins, Play Integrity
 * certificate digests, and deployment manifests all derive from these values.
 * The static `apps/web/public/.well-known/assetlinks.json` file is served as-is
 * and its tests assert it deep-equals `ANDROID_ASSET_LINKS`.
 */

/** Android application id shared by release, debug, and Play Store builds. */
export const ANDROID_APP_PACKAGE_NAME = 'com.kilocode.kiloapp';

/** EAS upload certificate: covers internal-distribution and dev-client builds. */
export const ANDROID_UPLOAD_CERT_FINGERPRINT =
  '39:87:0D:39:0E:45:88:4F:B8:B0:2D:A5:0C:E4:97:9B:EC:67:B2:CF:5F:69:D9:A8:84:79:5E:65:FD:B8:85:E7';

/** Google Play app signing certificate: covers everything installed from the store. */
export const ANDROID_PLAY_SIGNING_CERT_FINGERPRINT =
  '89:8E:D2:CA:DA:01:0D:76:D1:CE:B4:98:A1:40:0D:E4:51:42:D3:E0:47:07:0C:CE:B6:0E:CB:E7:73:38:9D:6B';

/** Release certificates published through Digital Asset Links, in served order. */
export const ANDROID_RELEASE_CERT_FINGERPRINTS = [
  ANDROID_UPLOAD_CERT_FINGERPRINT,
  ANDROID_PLAY_SIGNING_CERT_FINGERPRINT,
] as const;

/**
 * The certificate the CI dev client is signed with. Its origin is accepted only
 * outside production, so a debug-signed build cannot use a production credential.
 */
export const ANDROID_DEBUG_CERT_FINGERPRINT =
  'FA:C6:17:45:DC:09:03:78:6F:B9:ED:E6:2A:96:2B:39:9F:73:48:F0:BB:6F:89:9B:83:32:66:75:91:03:3B:9C';

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;

function fingerprintToBytes(fingerprint: string): Uint8Array {
  const hex = fingerprint.replace(/:/g, '');
  if (!SHA256_HEX_RE.test(hex)) {
    throw new Error(`Invalid SHA-256 certificate fingerprint: ${fingerprint}`);
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/** Encode bytes as unpadded base64url using only ES2022 primitives. */
export function bytesToBase64Url(bytes: Uint8Array): string {
  let encoded = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index];
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    if (first === undefined) break;
    encoded += BASE64URL_ALPHABET.charAt(first >> 2);
    encoded += BASE64URL_ALPHABET.charAt(((first & 0x03) << 4) | ((second ?? 0) >> 4));
    if (second === undefined) break;
    encoded += BASE64URL_ALPHABET.charAt(((second & 0x0f) << 2) | ((third ?? 0) >> 6));
    if (third === undefined) break;
    encoded += BASE64URL_ALPHABET.charAt(third & 0x3f);
  }
  return encoded;
}

/**
 * The unpadded base64url SHA-256 digest of a colon-delimited certificate
 * fingerprint. Play Integrity reports this form of the app signing certificate.
 */
export function fingerprintToBase64Url(fingerprint: string): string {
  return bytesToBase64Url(fingerprintToBytes(fingerprint));
}

/**
 * Android platform authenticators report their origin as
 * `android:apk-key-hash:<hash>`, where `<hash>` is the unpadded base64url
 * SHA-256 of the calling app's signing certificate.
 */
export function fingerprintToAndroidOrigin(fingerprint: string): string {
  return `android:apk-key-hash:${fingerprintToBase64Url(fingerprint)}`;
}

export const ANDROID_UPLOAD_CERT_DIGEST = fingerprintToBase64Url(ANDROID_UPLOAD_CERT_FINGERPRINT);
export const ANDROID_PLAY_SIGNING_CERT_DIGEST = fingerprintToBase64Url(
  ANDROID_PLAY_SIGNING_CERT_FINGERPRINT
);

/**
 * The served Digital Asset Links document. `apps/web/public/.well-known/assetlinks.json`
 * must stay byte-compatible with this value.
 */
export const ANDROID_ASSET_LINKS = [
  {
    relation: [
      'delegate_permission/common.handle_all_urls',
      'delegate_permission/common.get_login_creds',
    ],
    target: {
      namespace: 'android_app',
      package_name: ANDROID_APP_PACKAGE_NAME,
      sha256_cert_fingerprints: [...ANDROID_RELEASE_CERT_FINGERPRINTS],
    },
  },
] as const;
