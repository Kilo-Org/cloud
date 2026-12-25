import { describe, expect, it } from 'vitest';

import {
  ANDROID_DEBUG_CERT_FINGERPRINT,
  ANDROID_PACKAGE_NAME,
  ANDROID_PLAY_INTEGRITY_CERT_FINGERPRINTS,
  ANDROID_RELEASE_CERT_FINGERPRINTS,
  ANDROID_SIGNING_CERT_FINGERPRINTS,
  ANDROID_WEB_PLAY_INTEGRITY_CERT_FINGERPRINTS,
  androidAssetLinksDocument,
  androidPlayIntegrityCertDigestsBase64Url,
  androidReleaseWebAuthnOrigins,
  fingerprintToAndroidWebAuthnOrigin,
  sha256FingerprintToBase64Url,
} from './android-app-identity';

const UPLOAD_FINGERPRINT =
  '39:87:0D:39:0E:45:88:4F:B8:B0:2D:A5:0C:E4:97:9B:EC:67:B2:CF:5F:69:D9:A8:84:79:5E:65:FD:B8:85:E7';
const PLAY_SIGNING_FINGERPRINT =
  '89:8E:D2:CA:DA:01:0D:76:D1:CE:B4:98:A1:40:0D:E4:51:42:D3:E0:47:07:0C:CE:B6:0E:CB:E7:73:38:9D:6B';
const UPLOAD_HASH = 'OYcNOQ5FiE-4sC2lDOSXm-xnss9fadmohHleZf24hec';
const PLAY_SIGNING_HASH = 'iY7SytoBDXbRzrSYoUAN5FFC0-BHBwzOtg7L53M4nWs';
const DEBUG_HASH = '-sYXRdwJA3hvue3mKpYrOZ9zSPC7b4mbgzJmdZEDO5w';

describe('Android app identity', () => {
  it('defines the canonical package name and signing certificate fingerprints', () => {
    expect(ANDROID_PACKAGE_NAME).toBe('com.kilocode.kiloapp');
    expect(ANDROID_SIGNING_CERT_FINGERPRINTS.upload).toBe(UPLOAD_FINGERPRINT);
    expect(ANDROID_SIGNING_CERT_FINGERPRINTS.playSigning).toBe(PLAY_SIGNING_FINGERPRINT);
    expect(ANDROID_RELEASE_CERT_FINGERPRINTS).toEqual([
      UPLOAD_FINGERPRINT,
      PLAY_SIGNING_FINGERPRINT,
    ]);
    expect(ANDROID_PLAY_INTEGRITY_CERT_FINGERPRINTS).toEqual([PLAY_SIGNING_FINGERPRINT]);
    expect(ANDROID_WEB_PLAY_INTEGRITY_CERT_FINGERPRINTS).toEqual([
      PLAY_SIGNING_FINGERPRINT,
      UPLOAD_FINGERPRINT,
    ]);
    expect(ANDROID_DEBUG_CERT_FINGERPRINT).toBe(
      'FA:C6:17:45:DC:09:03:78:6F:B9:ED:E6:2A:96:2B:39:9F:73:48:F0:BB:6F:89:9B:83:32:66:75:91:03:3B:9C'
    );
  });

  it('converts SHA-256 fingerprints to unpadded base64url', () => {
    expect(sha256FingerprintToBase64Url(UPLOAD_FINGERPRINT)).toBe(UPLOAD_HASH);
    expect(sha256FingerprintToBase64Url(PLAY_SIGNING_FINGERPRINT)).toBe(PLAY_SIGNING_HASH);
    expect(sha256FingerprintToBase64Url(ANDROID_DEBUG_CERT_FINGERPRINT)).toBe(DEBUG_HASH);
    expect(sha256FingerprintToBase64Url(UPLOAD_FINGERPRINT.toLowerCase())).toBe(UPLOAD_HASH);
  });

  it('rejects malformed fingerprints', () => {
    expect(() => sha256FingerprintToBase64Url('')).toThrow();
    expect(() => sha256FingerprintToBase64Url('GG')).toThrow();
    expect(() => sha256FingerprintToBase64Url('ABC')).toThrow();
  });

  it('derives Android WebAuthn origins for release certificates', () => {
    expect(fingerprintToAndroidWebAuthnOrigin(UPLOAD_FINGERPRINT)).toBe(
      `android:apk-key-hash:${UPLOAD_HASH}`
    );
    expect(androidReleaseWebAuthnOrigins()).toEqual([
      `android:apk-key-hash:${UPLOAD_HASH}`,
      `android:apk-key-hash:${PLAY_SIGNING_HASH}`,
    ]);
  });

  it('derives Play Integrity base64url digest lists', () => {
    expect(androidPlayIntegrityCertDigestsBase64Url()).toEqual([PLAY_SIGNING_HASH, UPLOAD_HASH]);
    expect(
      androidPlayIntegrityCertDigestsBase64Url(ANDROID_PLAY_INTEGRITY_CERT_FINGERPRINTS)
    ).toEqual([PLAY_SIGNING_HASH]);
  });

  it('builds the Digital Asset Links document from the canonical identity', () => {
    expect(androidAssetLinksDocument()).toEqual([
      {
        relation: [
          'delegate_permission/common.handle_all_urls',
          'delegate_permission/common.get_login_creds',
        ],
        target: {
          namespace: 'android_app',
          package_name: 'com.kilocode.kiloapp',
          sha256_cert_fingerprints: [UPLOAD_FINGERPRINT, PLAY_SIGNING_FINGERPRINT],
        },
      },
    ]);
  });
});
