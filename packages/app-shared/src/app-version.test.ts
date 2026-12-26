import { describe, expect, it } from 'vitest';

import {
  APP_CLIENT_HEADER,
  APP_PLATFORM_HEADER,
  APP_UPDATE_REQUIRED_UPSTREAM_CODE,
  APP_VERSION_HEADER,
  APP_VERSION_MAX_LENGTH,
  APP_VERSION_PATTERN,
  AppMinimumVersionsSchema,
  KNOWN_PLATFORMS,
  MOBILE_CLIENT,
  REQUEST_ID_HEADER,
  REQUEST_ID_PATTERN,
  appPlatformForOs,
  compareAppVersions,
  isAppVersion,
  isAppVersionAtLeast,
  isKnownPlatform,
  isMobileClient,
  isRequestId,
  isVersionBelow,
} from './app-version';

describe('isVersionBelow', () => {
  it('returns true when current is below minimum', () => {
    expect(isVersionBelow('1.0.3', '1.0.4')).toBe(true);
    expect(isVersionBelow('1.9.0', '2.0.0')).toBe(true);
  });

  it('returns false when current equals minimum', () => {
    expect(isVersionBelow('1.0.4', '1.0.4')).toBe(false);
  });

  it('returns false when current is above minimum', () => {
    expect(isVersionBelow('1.0.5', '1.0.4')).toBe(false);
    expect(isVersionBelow('2.0.0', '1.9.9')).toBe(false);
  });

  it('treats a missing segment as 0', () => {
    expect(isVersionBelow('1', '1.0.0')).toBe(false);
    expect(isVersionBelow('1', '1.0.1')).toBe(true);
  });

  it('treats a non-numeric segment as 0', () => {
    // "1.x" coerces to "1.0"
    expect(isVersionBelow('1.x', '1.0.0')).toBe(false);
    expect(isVersionBelow('1.x', '1.1.0')).toBe(true);
    expect(isVersionBelow('1.x', '2.0.0')).toBe(true);
  });
});

describe('compareAppVersions', () => {
  it.each([
    ['1.0.8', '1.0.8', 0],
    ['1.0.8', '1.0.4', 1],
    ['1.0.4', '1.0.8', -1],
    ['1.10.0', '1.9.9', 1],
    ['2.0.0', '1.99.99', 1],
    ['1.0', '1.0.0', 0],
    ['1', '1.0.1', -1],
    ['0.9', '1.0.0', -1],
  ] as const)('compares %s vs %s', (a, b, expected) => {
    expect(compareAppVersions(a, b)).toBe(expected);
  });

  it('treats non-numeric segments as zero instead of throwing', () => {
    expect(compareAppVersions('1.0.x', '1.0.0')).toBe(0);
  });
});

describe('isAppVersionAtLeast', () => {
  it('clears the gate at and above the minimum', () => {
    expect(isAppVersionAtLeast('1.0.6', '1.0.6')).toBe(true);
    expect(isAppVersionAtLeast('1.0.8', '1.0.6')).toBe(true);
    expect(isAppVersionAtLeast('2.0.0', '1.0.6')).toBe(true);
  });

  it('holds the gate below the minimum and for an unknown version', () => {
    expect(isAppVersionAtLeast('1.0.5', '1.0.6')).toBe(false);
    expect(isAppVersionAtLeast('0.9.9', '1.0.6')).toBe(false);
    expect(isAppVersionAtLeast(null, '1.0.6')).toBe(false);
    expect(isAppVersionAtLeast(undefined, '1.0.6')).toBe(false);
    expect(isAppVersionAtLeast('', '1.0.6')).toBe(false);
  });
});

describe('mobile app metadata contract', () => {
  it('owns the wire header names and mobile client value', () => {
    expect(APP_CLIENT_HEADER).toBe('x-kilo-client');
    expect(APP_PLATFORM_HEADER).toBe('x-kilo-app-platform');
    expect(APP_VERSION_HEADER).toBe('x-kilo-app-version');
    expect(MOBILE_CLIENT).toBe('mobile');
    expect(isMobileClient('mobile')).toBe(true);
    expect(isMobileClient('web')).toBe(false);
  });

  it('allowlists exactly ios and android and maps mobile OS names', () => {
    expect(KNOWN_PLATFORMS).toEqual(['ios', 'android']);
    expect(isKnownPlatform('ios')).toBe(true);
    expect(isKnownPlatform('android')).toBe(true);
    expect(isKnownPlatform('web')).toBe(false);
    expect(isKnownPlatform(null)).toBe(false);
    expect(appPlatformForOs('ios')).toBe('ios');
    expect(appPlatformForOs('android')).toBe('android');
    expect(appPlatformForOs('web')).toBe('android');
  });

  it('owns the version shape and 32-character cap', () => {
    expect(APP_VERSION_MAX_LENGTH).toBe(32);
    expect(APP_VERSION_PATTERN.test('1.0.13')).toBe(true);
    expect(isAppVersion('1.0.13')).toBe(true);
    expect(isAppVersion('1.0.13-beta')).toBe(false);
    expect(isAppVersion('')).toBe(false);
    expect(isAppVersion(null)).toBe(false);
  });

  it('owns the minimum-version payload contract and update-required code', () => {
    expect(APP_UPDATE_REQUIRED_UPSTREAM_CODE).toBe('app_update_required');
    expect(AppMinimumVersionsSchema.parse({ ios: '2.0.0', android: '2.0.0' })).toEqual({
      ios: '2.0.0',
      android: '2.0.0',
    });
    expect(AppMinimumVersionsSchema.safeParse({ ios: '2.0.0' }).success).toBe(false);
    expect(AppMinimumVersionsSchema.safeParse({ android: '2.0.0' }).success).toBe(false);
    expect(AppMinimumVersionsSchema.safeParse({ ios: '2.0.0', android: 2 }).success).toBe(false);
    expect(AppMinimumVersionsSchema.safeParse(null).success).toBe(false);
  });

  it('owns the request id header name and validation shape', () => {
    expect(REQUEST_ID_HEADER).toBe('x-kilo-request-id');
    expect(isRequestId('2f1c0d3e-4a5b-6789:00.11_a')).toBe(true);
    expect(REQUEST_ID_PATTERN.test('2f1c0d3e-4a5b-6789:00.11_a')).toBe(true);
    expect(isRequestId('req 123')).toBe(false);
    expect(isRequestId('req/123')).toBe(false);
    expect(isRequestId('a'.repeat(65))).toBe(false);
    expect(isRequestId('')).toBe(false);
    expect(isRequestId(null)).toBe(false);
  });
});
