import { describe, expect, it } from 'vitest';
import { UtsOrgsListResponseSchema, signInAdmissionOf } from './orgs';
import {
  UTS_ORGS_PURPOSE_HEADER,
  UTS_ORGS_PURPOSE_SIGNIN,
  UTS_PENDING_WORKOS_INVITE_HEADER,
  UTS_SIGNIN_ADMISSION_EXPLICIT,
  UTS_SIGNIN_ADMISSION_HEADER,
  UtsSignInAdmissionSchema,
  type UtsSignInAdmission,
} from './signin-admission';

const ORG = '3d594650-3436-4d3f-9c1d-0f7b6f9a1f2e';
const item = {
  id: ORG,
  name: 'Acme',
  role: 'member' as const,
  ssoEnforcement: 'required' as const,
};

describe('the sign-in admission contract', () => {
  it('names the four verdicts and refuses every other spelling', () => {
    for (const verdict of ['member', 'invited', 'denied', 'unavailable'] as const) {
      expect(UtsSignInAdmissionSchema.parse(verdict)).toBe(verdict);
    }
    for (const verdict of ['pending_workos_invite', 'not_member', 'ok', '']) {
      expect(UtsSignInAdmissionSchema.safeParse(verdict).success).toBe(false);
    }
  });

  it('names the negotiation and legacy wire headers', () => {
    expect(UTS_ORGS_PURPOSE_HEADER).toBe('x-uts-orgs-purpose');
    expect(UTS_ORGS_PURPOSE_SIGNIN).toBe('signin');
    expect(UTS_SIGNIN_ADMISSION_HEADER).toBe('x-uts-signin-admission');
    expect(UTS_SIGNIN_ADMISSION_EXPLICIT).toBe('explicit-v1');
    expect(UTS_PENDING_WORKOS_INVITE_HEADER).toBe('x-uts-pending-workos-invite');
  });

  it('accepts an explicit verdict only on the outcome that can carry it', () => {
    expect(
      UtsOrgsListResponseSchema.parse({
        outcome: 'ok',
        organizations: [item],
        signInAdmission: 'member',
      })
    ).toMatchObject({ signInAdmission: 'member' });
    for (const signInAdmission of ['member', 'invited', 'denied'] as const) {
      expect(
        UtsOrgsListResponseSchema.safeParse({
          outcome: 'ok',
          organizations: [],
          signInAdmission,
        }).success
      ).toBe(true);
    }
    expect(
      UtsOrgsListResponseSchema.parse({ outcome: 'not_found', signInAdmission: 'denied' })
    ).toEqual({ outcome: 'not_found', signInAdmission: 'denied' });
    expect(
      UtsOrgsListResponseSchema.parse({ outcome: 'retry', signInAdmission: 'unavailable' })
    ).toEqual({ outcome: 'retry', signInAdmission: 'unavailable' });
    for (const body of [
      { outcome: 'ok', organizations: [], signInAdmission: 'unavailable' },
      { outcome: 'ok', organizations: [], signInAdmission: 'pending_workos_invite' },
      { outcome: 'not_found', signInAdmission: 'member' },
      { outcome: 'not_found', signInAdmission: 'invited' },
      { outcome: 'retry', signInAdmission: 'denied' },
      { outcome: 'retry', signInAdmission: 'member' },
    ]) {
      expect(UtsOrgsListResponseSchema.safeParse(body).success).toBe(false);
    }
  });

  it('still accepts a legacy answer with no verdict field, as an old reader parses it', () => {
    expect(UtsOrgsListResponseSchema.parse({ outcome: 'ok', organizations: [item] })).toEqual({
      outcome: 'ok',
      organizations: [item],
    });
    expect(UtsOrgsListResponseSchema.parse({ outcome: 'not_found' })).toEqual({
      outcome: 'not_found',
    });
    expect(UtsOrgsListResponseSchema.parse({ outcome: 'retry' })).toEqual({ outcome: 'retry' });
  });
});

describe('signInAdmissionOf', () => {
  const explicitCases: ReadonlyArray<[string, unknown, boolean, UtsSignInAdmission]> = [
    [
      'member it lists',
      { outcome: 'ok', organizations: [item], signInAdmission: 'member' },
      false,
      'member',
    ],
    [
      'invited it does not list',
      { outcome: 'ok', organizations: [], signInAdmission: 'invited' },
      false,
      'invited',
    ],
    [
      'denied it does not list, header notwithstanding',
      { outcome: 'ok', organizations: [], signInAdmission: 'denied' },
      true,
      'denied',
    ],
    [
      'denied on a missing account',
      { outcome: 'not_found', signInAdmission: 'denied' },
      false,
      'denied',
    ],
    [
      'unavailable on a retry',
      { outcome: 'retry', signInAdmission: 'unavailable' },
      false,
      'unavailable',
    ],
  ];
  it.each(explicitCases)('reads an explicit %s as %s', (_label, body, legacyInvite, expected) => {
    expect(signInAdmissionOf(UtsOrgsListResponseSchema.parse(body), ORG, legacyInvite)).toBe(
      expected
    );
  });

  const legacyCases: ReadonlyArray<[string, unknown, boolean, UtsSignInAdmission]> = [
    ['a listed membership', { outcome: 'ok', organizations: [item] }, false, 'member'],
    [
      'a pending-invite header with no membership',
      { outcome: 'ok', organizations: [] },
      true,
      'invited',
    ],
    ['no membership and no header', { outcome: 'ok', organizations: [] }, false, 'denied'],
    ['a missing account, header or not', { outcome: 'not_found' }, true, 'denied'],
    ['a retry', { outcome: 'retry' }, true, 'unavailable'],
  ];
  it.each(legacyCases)(
    'translates the legacy pairing for %s as %s',
    (_label, body, legacyInvite, expected) => {
      expect(signInAdmissionOf(UtsOrgsListResponseSchema.parse(body), ORG, legacyInvite)).toBe(
        expected
      );
    }
  );

  it('matches the organization case-insensitively, as the route canonicalizes it', () => {
    const response = UtsOrgsListResponseSchema.parse({ outcome: 'ok', organizations: [item] });
    expect(signInAdmissionOf(response, ORG.toUpperCase(), false)).toBe('member');
  });

  it('answers unavailable for an explicit verdict that contradicts its own list', () => {
    for (const body of [
      { outcome: 'ok', organizations: [], signInAdmission: 'member' },
      { outcome: 'ok', organizations: [item], signInAdmission: 'invited' },
      { outcome: 'ok', organizations: [item], signInAdmission: 'denied' },
    ]) {
      expect(signInAdmissionOf(UtsOrgsListResponseSchema.parse(body), ORG, true)).toBe(
        'unavailable'
      );
    }
  });
});
