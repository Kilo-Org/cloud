import { describe, expect, it } from '@jest/globals';
import {
  PASSKEY_ENROLLMENT_ERROR_CODES,
  passkeyEnrollmentOptionsSchema,
  passkeyEnrollmentRefusalSchema,
  passkeyEnrollmentSentSchema,
} from './passkey-enrollment-codes';

describe('passkey enrollment wire contract', () => {
  it('keeps the browser refusal codes stable and unique', () => {
    expect(PASSKEY_ENROLLMENT_ERROR_CODES).toEqual({
      reauthRequired: 'REAUTH_REQUIRED',
      emailCodeRequired: 'EMAIL_CODE_REQUIRED',
      emailCodeInvalid: 'EMAIL_CODE_INVALID',
      emailCodeExpired: 'EMAIL_CODE_EXPIRED',
      emailCodeLocked: 'EMAIL_CODE_LOCKED',
      emailCodeCooldown: 'EMAIL_CODE_COOLDOWN',
      emailCodeHourlyLimit: 'EMAIL_CODE_HOURLY_LIMIT',
      emailDeliveryFailed: 'EMAIL_DELIVERY_FAILED',
    });
    const codes = Object.values(PASSKEY_ENROLLMENT_ERROR_CODES);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('accepts generic route refusals and typed enrollment refusals', () => {
    expect(passkeyEnrollmentRefusalSchema.safeParse({ error: 'RATE_LIMITED' }).success).toBe(true);
    expect(passkeyEnrollmentRefusalSchema.safeParse({ error: 'INVALID_REQUEST' }).success).toBe(
      true
    );
    expect(
      passkeyEnrollmentRefusalSchema.safeParse({
        error: PASSKEY_ENROLLMENT_ERROR_CODES.emailCodeInvalid,
        attemptsLeft: 3,
      }).success
    ).toBe(true);
    expect(
      passkeyEnrollmentRefusalSchema.safeParse({
        error: PASSKEY_ENROLLMENT_ERROR_CODES.emailCodeLocked,
        retryAfterSeconds: 900,
      }).success
    ).toBe(true);
    expect(
      passkeyEnrollmentRefusalSchema.safeParse({
        error: PASSKEY_ENROLLMENT_ERROR_CODES.emailCodeLocked,
        retryAfterSeconds: 0,
      }).success
    ).toBe(false);
    expect(passkeyEnrollmentRefusalSchema.safeParse({}).success).toBe(false);
  });

  it('keeps sent-code and registration-options identifiers as strings', () => {
    expect(
      passkeyEnrollmentSentSchema.safeParse({
        emailCodeId: 'fixture-code-id',
        expiresInSeconds: 600,
        email: 'user@example.com',
      }).success
    ).toBe(true);
    expect(
      passkeyEnrollmentSentSchema.safeParse({
        emailCodeId: 'fixture-code-id',
        expiresInSeconds: 0,
        email: 'user@example.com',
      }).success
    ).toBe(false);
    expect(
      passkeyEnrollmentSentSchema.safeParse({
        emailCodeId: 42,
        expiresInSeconds: 600,
        email: 'user@example.com',
      }).success
    ).toBe(false);

    expect(
      passkeyEnrollmentOptionsSchema.safeParse({
        challengeId: 'fixture-challenge-id',
        options: { challenge: 'fixture', rp: { id: 'example.com', name: 'Example' } },
      }).success
    ).toBe(true);
    expect(
      passkeyEnrollmentOptionsSchema.safeParse({
        challengeId: 'fixture-challenge-id',
        options: null,
      }).success
    ).toBe(false);
    expect(
      passkeyEnrollmentOptionsSchema.safeParse({
        challengeId: 'fixture-challenge-id',
        options: [],
      }).success
    ).toBe(false);
    expect(
      passkeyEnrollmentOptionsSchema.safeParse({
        challengeId: '',
        options: { challenge: 'fixture', rp: { id: 'example.com', name: 'Example' } },
      }).success
    ).toBe(false);
  });
});
