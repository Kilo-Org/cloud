import { describe, expect, it } from 'vitest';

import {
  ANDROID_APP_PACKAGE_NAME,
  ANDROID_ASSET_LINKS,
  ANDROID_DEBUG_CERT_FINGERPRINT,
  ANDROID_PLAY_SIGNING_CERT_DIGEST,
  ANDROID_PLAY_SIGNING_CERT_FINGERPRINT,
  ANDROID_RELEASE_CERT_FINGERPRINTS,
  ANDROID_UPLOAD_CERT_DIGEST,
  ANDROID_UPLOAD_CERT_FINGERPRINT,
  bytesToBase64Url,
  fingerprintToAndroidOrigin,
  fingerprintToBase64Url,
} from './android-app-identity';
import * as universalLinks from './index';

describe('Android app identity', () => {
  it('pins the canonical package name and release/debug signing fingerprints', () => {
    expect(ANDROID_APP_PACKAGE_NAME).toBe('com.kilocode.kiloapp');
    expect(ANDROID_UPLOAD_CERT_FINGERPRINT).toBe(
      '39:87:0D:39:0E:45:88:4F:B8:B0:2D:A5:0C:E4:97:9B:EC:67:B2:CF:5F:69:D9:A8:84:79:5E:65:FD:B8:85:E7'
    );
    expect(ANDROID_PLAY_SIGNING_CERT_FINGERPRINT).toBe(
      '89:8E:D2:CA:DA:01:0D:76:D1:CE:B4:98:A1:40:0D:E4:51:42:D3:E0:47:07:0C:CE:B6:0E:CB:E7:73:38:9D:6B'
    );
    expect(ANDROID_RELEASE_CERT_FINGERPRINTS).toEqual([
      ANDROID_UPLOAD_CERT_FINGERPRINT,
      ANDROID_PLAY_SIGNING_CERT_FINGERPRINT,
    ]);
    expect(ANDROID_DEBUG_CERT_FINGERPRINT).toBe(
      'FA:C6:17:45:DC:09:03:78:6F:B9:ED:E6:2A:96:2B:39:9F:73:48:F0:BB:6F:89:9B:83:32:66:75:91:03:3B:9C'
    );
  });

  it('derives the Play Integrity base64url digests and passkey origins', () => {
    expect(ANDROID_UPLOAD_CERT_DIGEST).toBe('OYcNOQ5FiE-4sC2lDOSXm-xnss9fadmohHleZf24hec');
    expect(ANDROID_PLAY_SIGNING_CERT_DIGEST).toBe('iY7SytoBDXbRzrSYoUAN5FFC0-BHBwzOtg7L53M4nWs');
    expect(fingerprintToBase64Url(ANDROID_UPLOAD_CERT_FINGERPRINT)).toBe(
      ANDROID_UPLOAD_CERT_DIGEST
    );
    expect(fingerprintToAndroidOrigin(ANDROID_UPLOAD_CERT_FINGERPRINT)).toBe(
      'android:apk-key-hash:OYcNOQ5FiE-4sC2lDOSXm-xnss9fadmohHleZf24hec'
    );
    expect(fingerprintToAndroidOrigin(ANDROID_PLAY_SIGNING_CERT_FINGERPRINT)).toBe(
      'android:apk-key-hash:iY7SytoBDXbRzrSYoUAN5FFC0-BHBwzOtg7L53M4nWs'
    );
    expect(fingerprintToAndroidOrigin(ANDROID_DEBUG_CERT_FINGERPRINT)).toBe(
      'android:apk-key-hash:-sYXRdwJA3hvue3mKpYrOZ9zSPC7b4mbgzJmdZEDO5w'
    );
  });

  it('encodes unpadded base64url without Node buffers', () => {
    expect(bytesToBase64Url(new Uint8Array([]))).toBe('');
    expect(bytesToBase64Url(new Uint8Array([0xfb]))).toBe('-w');
    expect(bytesToBase64Url(new Uint8Array([0xff, 0xfe]))).toBe('__4');
    expect(bytesToBase64Url(new Uint8Array([0x61, 0x62, 0x63]))).toBe('YWJj');
  });

  it('rejects a malformed certificate fingerprint', () => {
    expect(() => fingerprintToAndroidOrigin('not-a-fingerprint')).toThrow(
      'Invalid SHA-256 certificate fingerprint'
    );
  });

  it('builds the served Digital Asset Links document', () => {
    expect(ANDROID_ASSET_LINKS).toEqual([
      {
        relation: [
          'delegate_permission/common.handle_all_urls',
          'delegate_permission/common.get_login_creds',
        ],
        target: {
          namespace: 'android_app',
          package_name: 'com.kilocode.kiloapp',
          sha256_cert_fingerprints: [
            '39:87:0D:39:0E:45:88:4F:B8:B0:2D:A5:0C:E4:97:9B:EC:67:B2:CF:5F:69:D9:A8:84:79:5E:65:FD:B8:85:E7',
            '89:8E:D2:CA:DA:01:0D:76:D1:CE:B4:98:A1:40:0D:E4:51:42:D3:E0:47:07:0C:CE:B6:0E:CB:E7:73:38:9D:6B',
          ],
        },
      },
    ]);
  });

  it('re-exports the Android identity from the universal-links entry point', () => {
    expect(universalLinks.ANDROID_APP_PACKAGE_NAME).toBe(ANDROID_APP_PACKAGE_NAME);
    expect(universalLinks.ANDROID_ASSET_LINKS).toBe(ANDROID_ASSET_LINKS);
    expect(universalLinks.fingerprintToAndroidOrigin).toBe(fingerprintToAndroidOrigin);
  });
});
