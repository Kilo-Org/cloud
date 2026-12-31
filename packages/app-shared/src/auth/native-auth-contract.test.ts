import { describe, expect, it } from 'vitest';

import {
  ADMISSION_PLATFORMS,
  ADMISSION_RECOVERY_HINTS,
  ADMISSION_RECOVERY_UNKNOWN_KEY,
  ADMISSION_REQUIRED,
  AdmissionChallengeRequestSchema,
  AdmissionChallengeResponseSchema,
  DEV_SENTINEL_PAYLOAD,
  PENDING_LINK_FAILURE_FALLBACK,
  PENDING_LINK_FAILURE_REASONS,
  PendingLinkOfferSchema,
  REFRESH_REFUSAL_CODES,
  RefreshRefusalBodySchema,
  parseAdmissionRecoveryHint,
  parsePendingLinkFailureReason,
} from './native-auth-contract';

describe('admission wire contract', () => {
  it('keeps the admission-required wire error code literal', () => {
    expect(ADMISSION_REQUIRED).toBe('ADMISSION_REQUIRED');
  });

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

  it('keeps the exact admission platform list', () => {
    expect(ADMISSION_PLATFORMS).toEqual(['ios', 'android']);
  });

  it.each(ADMISSION_PLATFORMS)('accepts %s platform and strips extra fields', platform => {
    expect(AdmissionChallengeRequestSchema.parse({ platform, extra: true })).toEqual({ platform });
  });

  it.each([
    ['missing', {}],
    ['empty', { platform: '' }],
    ['unrecognized', { platform: 'windows' }],
    ['non-string', { platform: 42 }],
  ])('rejects %s platform', (_label, body) => {
    expect(AdmissionChallengeRequestSchema.safeParse(body).success).toBe(false);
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

describe('native refresh refusal bodies', () => {
  it('keeps the exact frozen wire codes', () => {
    expect(REFRESH_REFUSAL_CODES).toEqual([
      'INVALID_REFRESH_TOKEN',
      'SESSION_REVOKED',
      'USER_BLOCKED',
    ]);
  });

  it.each(REFRESH_REFUSAL_CODES)('accepts %s', code => {
    expect(RefreshRefusalBodySchema.parse({ error: code })).toEqual({ error: code });
  });

  it.each([
    ['unknown code', { error: 'INVALID_REQUEST' }],
    ['missing error', {}],
    ['non-string code', { error: 42 }],
  ])('rejects %s', (_label, body) => {
    expect(RefreshRefusalBodySchema.safeParse(body).success).toBe(false);
  });
});

describe('pending link offer schema', () => {
  const offer = {
    token: 'link-token',
    provider: 'github',
    email: 'person@example.com',
    methods: ['google', 'passkey'],
    emailCode: true,
    expiresAt: '2026-11-09T12:15:00.000Z',
  };

  it('accepts the contract shape and strips extra fields', () => {
    expect(PendingLinkOfferSchema.parse({ ...offer, extra: true })).toEqual(offer);
  });

  it('accepts an offset timestamp and an empty method list', () => {
    expect(
      PendingLinkOfferSchema.parse({
        ...offer,
        methods: [],
        expiresAt: '2026-11-09T13:15:00+01:00',
      })
    ).toMatchObject({ methods: [], expiresAt: '2026-11-09T13:15:00+01:00' });
  });

  it.each([
    ['an empty token', { ...offer, token: '' }],
    ['a missing provider', { ...offer, provider: undefined }],
    ['an empty method', { ...offer, methods: [''] }],
    ['a non-boolean emailCode', { ...offer, emailCode: 'yes' }],
    ['a method list that is not an array', { ...offer, methods: 'google' }],
    ['a non-ISO expiry', { ...offer, expiresAt: 'in 15 minutes' }],
    ['a numeric expiry', { ...offer, expiresAt: 1_700_000_000_000 }],
  ])('rejects %s', (_label, body) => {
    expect(PendingLinkOfferSchema.safeParse(body).success).toBe(false);
  });
});
