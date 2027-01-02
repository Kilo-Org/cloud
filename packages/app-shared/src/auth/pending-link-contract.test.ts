import { describe, expect, it } from 'vitest';

import { PENDING_LINK_FAILURES } from './native-auth-contract';
import {
  PENDING_LINK_ERROR_CODES,
  PENDING_LINK_KINDS,
  PendingLinkClientSummarySchema,
  PendingLinkCompleteResponseSchema,
  PendingLinkEmailCodeResponseSchema,
  PendingLinkErrorResponseSchema,
  PendingLinkKindSchema,
  PendingLinkOfferWireSchema,
  PendingLinkVerifyResponseSchema,
} from './pending-link-contract';

describe('PENDING_LINK_ERROR_CODES', () => {
  it('pins every wire error-code string', () => {
    expect(PENDING_LINK_ERROR_CODES).toEqual({
      expired: 'EXPIRED',
      wrongAccount: 'WRONG_ACCOUNT',
      accountAlreadyLinked: 'ACCOUNT-ALREADY-LINKED',
      providerAlreadyLinked: 'PROVIDER-ALREADY-LINKED',
      linkingFailed: 'LINKING-FAILED',
      sessionRequired: 'SESSION_REQUIRED',
      sessionUnavailable: 'SESSION_UNAVAILABLE',
      codeNotRequested: 'CODE_NOT_REQUESTED',
      codeInProgress: 'CODE_IN_PROGRESS',
      invalidCode: 'INVALID_CODE',
      tooManyAttempts: 'TOO_MANY_ATTEMPTS',
      tooManyCodes: 'TOO_MANY_CODES',
      rateLimited: 'RATE_LIMITED',
      emailCodeNotAllowed: 'EMAIL_CODE_NOT_ALLOWED',
      emailDeliveryFailed: 'EMAIL_DELIVERY_FAILED',
      blocked: 'BLOCKED',
      invalidOrigin: 'INVALID_ORIGIN',
      payloadTooLarge: 'PAYLOAD_TOO_LARGE',
      invalidRequest: 'INVALID_REQUEST',
    });
  });

  it('reuses the shared failure reasons without duplicating their strings', () => {
    expect(PENDING_LINK_ERROR_CODES.expired).toBe(PENDING_LINK_FAILURES.expired);
    expect(PENDING_LINK_ERROR_CODES.wrongAccount).toBe(PENDING_LINK_FAILURES.wrongAccount);
    expect(PENDING_LINK_ERROR_CODES.accountAlreadyLinked).toBe(
      PENDING_LINK_FAILURES.accountAlreadyLinked
    );
    expect(PENDING_LINK_ERROR_CODES.providerAlreadyLinked).toBe(
      PENDING_LINK_FAILURES.providerAlreadyLinked
    );
    expect(PENDING_LINK_ERROR_CODES.linkingFailed).toBe(PENDING_LINK_FAILURES.linkingFailed);
  });

  it('defines each wire code once with a unique value', () => {
    const values = Object.values(PENDING_LINK_ERROR_CODES);
    expect(new Set(values).size).toBe(values.length);
  });
});

describe('pending-link kind schema', () => {
  it('accepts every declared kind and rejects others', () => {
    for (const kind of PENDING_LINK_KINDS) {
      expect(PendingLinkKindSchema.parse(kind)).toBe(kind);
    }
    expect(PendingLinkKindSchema.safeParse('other').success).toBe(false);
  });
});

describe('PendingLinkClientSummarySchema', () => {
  const base = {
    provider: 'github',
    email: 'claimed@example.com',
    displayName: 'Claimed Name',
    kind: 'existing_account',
    emailCode: true,
    expiresAt: '2026-12-26T12:00:00.000Z',
  };

  it('accepts a pre-proof summary without account identifiers', () => {
    const parsed = PendingLinkClientSummarySchema.parse({ ...base, proven: false });
    expect(parsed).toEqual({ ...base, proven: false });
    expect(parsed).not.toHaveProperty('accountEmail');
    expect(parsed).not.toHaveProperty('methods');
  });

  it('rejects a pre-proof summary carrying accountEmail or methods', () => {
    expect(
      PendingLinkClientSummarySchema.safeParse({
        ...base,
        proven: false,
        accountEmail: 'owner@example.com',
      }).success
    ).toBe(false);
    expect(
      PendingLinkClientSummarySchema.safeParse({ ...base, proven: false, methods: ['google'] })
        .success
    ).toBe(false);
  });

  it('requires accountEmail and methods on a proven summary', () => {
    expect(PendingLinkClientSummarySchema.safeParse({ ...base, proven: true }).success).toBe(false);
    expect(
      PendingLinkClientSummarySchema.safeParse({
        ...base,
        proven: true,
        accountEmail: 'owner@example.com',
      }).success
    ).toBe(false);

    const parsed = PendingLinkClientSummarySchema.parse({
      ...base,
      proven: true,
      accountEmail: 'owner@example.com',
      methods: ['google'],
    });
    expect(parsed).toEqual({
      ...base,
      proven: true,
      accountEmail: 'owner@example.com',
      methods: ['google'],
    });
  });

  it('rejects an unknown provider id', () => {
    expect(
      PendingLinkClientSummarySchema.safeParse({
        ...base,
        proven: false,
        provider: 'not-a-provider',
      }).success
    ).toBe(false);
  });
});

describe('pending-link response schemas', () => {
  it('accepts the complete and email-code success payloads', () => {
    expect(PendingLinkCompleteResponseSchema.parse({ redirectTo: '/users/after-sign-in' })).toEqual(
      { redirectTo: '/users/after-sign-in' }
    );
    expect(PendingLinkEmailCodeResponseSchema.parse({ sent: true })).toEqual({ sent: true });
    expect(PendingLinkEmailCodeResponseSchema.safeParse({ sent: false }).success).toBe(false);
  });

  it('keeps provider optional on verify responses', () => {
    expect(
      PendingLinkVerifyResponseSchema.parse({
        callbackUrl: '/users/after-sign-in',
      })
    ).toEqual({ callbackUrl: '/users/after-sign-in' });
    expect(
      PendingLinkVerifyResponseSchema.parse({
        callbackUrl: '/users/after-sign-in',
        provider: 'github',
      })
    ).toEqual({ callbackUrl: '/users/after-sign-in', provider: 'github' });
  });

  it('accepts error responses with optional message and attemptsLeft', () => {
    expect(PendingLinkErrorResponseSchema.parse({ error: 'EXPIRED' })).toEqual({
      error: 'EXPIRED',
    });
    expect(
      PendingLinkErrorResponseSchema.parse({
        error: 'TOO_MANY_CODES',
        message: 'No more codes can be sent for this request.',
      })
    ).toEqual({ error: 'TOO_MANY_CODES', message: 'No more codes can be sent for this request.' });
    expect(
      PendingLinkErrorResponseSchema.parse({ error: 'INVALID_CODE', attemptsLeft: 3 })
    ).toEqual({ error: 'INVALID_CODE', attemptsLeft: 3 });
  });
});

describe('PendingLinkOfferWireSchema', () => {
  const base = {
    token: 'link-token',
    provider: 'github',
    email: 'person@example.com',
    methods: ['google', 'passkey'],
    emailCode: true,
    expiresAt: '2026-11-09T12:15:00.000Z',
  };

  it('accepts UTC and offset timestamps as well as empty methods', () => {
    expect(PendingLinkOfferWireSchema.parse(base)).toEqual(base);
    expect(
      PendingLinkOfferWireSchema.parse({
        ...base,
        methods: [],
        expiresAt: '2026-11-09T13:15:00+01:00',
      })
    ).toMatchObject({ methods: [], expiresAt: '2026-11-09T13:15:00+01:00' });
  });

  it('accepts unknown future provider ids so older clients keep routing unknown methods', () => {
    expect(
      PendingLinkOfferWireSchema.parse({
        ...base,
        provider: 'future-provider',
        methods: ['future-provider'],
      })
    ).toMatchObject({ provider: 'future-provider', methods: ['future-provider'] });
  });

  it('strips extra fields the server may add later', () => {
    const parsed = PendingLinkOfferWireSchema.parse({ ...base, futureField: true });
    expect(parsed).toEqual(base);
    expect(parsed).not.toHaveProperty('futureField');
  });

  it.each([
    ['an empty token', { ...base, token: '' }],
    ['an empty provider', { ...base, provider: '' }],
    ['an empty email', { ...base, email: '' }],
    ['an empty methods entry', { ...base, methods: ['google', ''] }],
    ['a non-boolean emailCode', { ...base, emailCode: 'yes' }],
    ['a non-ISO expiry', { ...base, expiresAt: 'in 15 minutes' }],
    ['a numeric expiry', { ...base, expiresAt: 1_700_000_000_000 }],
  ])('rejects %s', (_label, body) => {
    expect(PendingLinkOfferWireSchema.safeParse(body).success).toBe(false);
  });
});
