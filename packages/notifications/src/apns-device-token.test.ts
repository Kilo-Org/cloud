import { describe, expect, it } from 'vitest';

import {
  APNS_DEVICE_TOKEN_ANY_CASE_PATTERN,
  APNS_DEVICE_TOKEN_PATTERN,
  canonicalizeApnsDeviceToken,
  isApnsDeviceToken,
  isValidApnsDeviceToken,
} from './apns-device-token';

const LOWERCASE_TOKEN = 'a'.repeat(64);
const UPPERCASE_TOKEN = 'A'.repeat(64);
const MIXED_CASE_TOKEN = `${'a'.repeat(31)}${'F'.repeat(33)}`;
const EXPO_TOKEN = 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]';

describe('APNs device tokens', () => {
  it('matches canonical lowercase hex tokens of length 32..512', () => {
    expect(APNS_DEVICE_TOKEN_PATTERN.test('0'.repeat(32))).toBe(true);
    expect(APNS_DEVICE_TOKEN_PATTERN.test(LOWERCASE_TOKEN)).toBe(true);
    expect(APNS_DEVICE_TOKEN_PATTERN.test('f'.repeat(512))).toBe(true);
    expect(APNS_DEVICE_TOKEN_PATTERN.test('a'.repeat(31))).toBe(false);
    expect(APNS_DEVICE_TOKEN_PATTERN.test('a'.repeat(513))).toBe(false);
    expect(APNS_DEVICE_TOKEN_PATTERN.test(UPPERCASE_TOKEN)).toBe(false);
    expect(APNS_DEVICE_TOKEN_PATTERN.test('g'.repeat(64))).toBe(false);

    expect(isValidApnsDeviceToken(LOWERCASE_TOKEN)).toBe(true);
    expect(isValidApnsDeviceToken(UPPERCASE_TOKEN)).toBe(false);
    expect(isValidApnsDeviceToken(EXPO_TOKEN)).toBe(false);
  });

  it('matches any-case hex tokens of length 32..512', () => {
    expect(APNS_DEVICE_TOKEN_ANY_CASE_PATTERN.test('A'.repeat(32))).toBe(true);
    expect(APNS_DEVICE_TOKEN_ANY_CASE_PATTERN.test(MIXED_CASE_TOKEN)).toBe(true);
    expect(APNS_DEVICE_TOKEN_ANY_CASE_PATTERN.test('A'.repeat(512))).toBe(true);
    expect(APNS_DEVICE_TOKEN_ANY_CASE_PATTERN.test('A'.repeat(31))).toBe(false);
    expect(APNS_DEVICE_TOKEN_ANY_CASE_PATTERN.test('A'.repeat(513))).toBe(false);
    expect(APNS_DEVICE_TOKEN_ANY_CASE_PATTERN.test(EXPO_TOKEN)).toBe(false);

    expect(isApnsDeviceToken(UPPERCASE_TOKEN)).toBe(true);
    expect(isApnsDeviceToken(MIXED_CASE_TOKEN)).toBe(true);
    expect(isApnsDeviceToken(EXPO_TOKEN)).toBe(false);
  });

  it('lowercases APNs hex tokens and leaves non-APNs tokens untouched', () => {
    expect(canonicalizeApnsDeviceToken(UPPERCASE_TOKEN)).toBe(LOWERCASE_TOKEN);
    expect(canonicalizeApnsDeviceToken(MIXED_CASE_TOKEN)).toBe(
      `${'a'.repeat(31)}${'f'.repeat(33)}`
    );
    expect(canonicalizeApnsDeviceToken(LOWERCASE_TOKEN)).toBe(LOWERCASE_TOKEN);
    expect(canonicalizeApnsDeviceToken(EXPO_TOKEN)).toBe(EXPO_TOKEN);
    expect(canonicalizeApnsDeviceToken('A'.repeat(31))).toBe('A'.repeat(31));
  });
});
