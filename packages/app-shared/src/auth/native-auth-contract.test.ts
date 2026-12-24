import { describe, expect, it } from 'vitest';

import {
  ADMISSION_RECOVERY_HINTS,
  ADMISSION_RECOVERY_UNKNOWN_KEY,
  AdmissionChallengeResponseSchema,
  DEV_SENTINEL_PAYLOAD,
  PASSKEY_MANAGEMENT_OPERATIONS,
  PENDING_LINK_FAILURE_FALLBACK,
  PENDING_LINK_FAILURE_REASONS,
  parseAdmissionRecoveryHint,
  parsePendingLinkFailureReason,
  passkeyManagementOperationSchema,
} from './native-auth-contract';

describe('admission wire contract', () => {
  it('keeps the wire dev sentinel literal', () => {
    expect(DEV_SENTINEL_PAYLOAD).toBe('native-admission-dev-sentinel');
  });

  it('parses a non-empty challenge and strips extra fields', () => {
    expect(
      AdmissionChallengeResponseSchema.parse({ challenge: 'server-challenge', extra: true })
    ).toEqual({ challenge: 'server-challenge' });
  });

  it.each([{}, { challenge: '' }])('rejects %o', body => {
    expect(() => AdmissionChallengeResponseSchema.parse(body)).toThrow();
  });
});

describe('admission recovery hints', () => {
  it('keeps the exact wire string and hint list', () => {
    expect(ADMISSION_RECOVERY_UNKNOWN_KEY).toBe('IOS_ASSERTION_UNKNOWN_KEY');
    expect(ADMISSION_RECOVERY_HINTS).toEqual(['IOS_ASSERTION_UNKNOWN_KEY']);
  });

  it('parses the known hint', () => {
    expect(parseAdmissionRecoveryHint('IOS_ASSERTION_UNKNOWN_KEY')).toBe(
      'IOS_ASSERTION_UNKNOWN_KEY'
    );
  });

  it.each([
    ['an unknown hint', 'SOMETHING_ELSE'],
    ['a number', 42],
    ['null', null],
    ['an object', { hint: 'IOS_ASSERTION_UNKNOWN_KEY' }],
  ])('drops %s', (_label, value) => {
    expect(parseAdmissionRecoveryHint(value)).toBeUndefined();
  });
});

describe('passkey management operations', () => {
  it('pins the exact wire values', () => {
    expect(PASSKEY_MANAGEMENT_OPERATIONS).toEqual(['enroll', 'rename', 'remove']);
  });

  it.each(PASSKEY_MANAGEMENT_OPERATIONS)('accepts %s unchanged', operation => {
    expect(passkeyManagementOperationSchema.parse(operation)).toBe(operation);
  });

  it('rejects an unknown operation', () => {
    expect(passkeyManagementOperationSchema.safeParse('delete').success).toBe(false);
  });
});

describe('pending link failure reasons', () => {
  it('keeps the exact wire list', () => {
    expect(PENDING_LINK_FAILURE_REASONS).toEqual([
      'EXPIRED',
      'WRONG_ACCOUNT',
      'ACCOUNT-ALREADY-LINKED',
      'PROVIDER-ALREADY-LINKED',
      'LINKING-FAILED',
    ]);
  });

  it.each(PENDING_LINK_FAILURE_REASONS)('accepts %s unchanged', reason => {
    expect(parsePendingLinkFailureReason(reason)).toBe(reason);
  });

  it.each([
    ['an unknown reason', 'SOMETHING-NEW'],
    ['an empty string', ''],
    ['a non-string', 42],
    ['undefined', undefined],
  ])('coerces %s to the generic failure', (_label, value) => {
    expect(parsePendingLinkFailureReason(value)).toBe(PENDING_LINK_FAILURE_FALLBACK);
    expect(parsePendingLinkFailureReason(value)).toBe('LINKING-FAILED');
  });
});
