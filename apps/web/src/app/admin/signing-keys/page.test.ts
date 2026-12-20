jest.mock('@/lib/trpc/utils', () => ({ useTRPC: jest.fn() }));
jest.mock('@/app/admin/useAdminPermissions', () => ({ useAdminPermissions: jest.fn() }));
jest.mock('@/components/admin/step-up/UtsStepUpButton', () => ({
  UtsStepUpButton: jest.fn(() => null),
}));
jest.mock('@/components/admin/step-up/StepUpSignInAgainButton', () => ({
  REAUTH_REQUIRED_PARAM: 'reauth_required',
  reauthRequiredFromSearch: jest.fn(() => false),
}));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import { canSubmitSigningKeyRevoke, revokeSigningKeyInput, signingKeyPageAccess } from './page';

const KID = `uts-token-03-${'A'.repeat(43)}`;

describe('revokeSigningKeyInput', () => {
  it('accepts a valid key id and reason after trimming whitespace', () => {
    expect(revokeSigningKeyInput(`  ${KID}  `, '  key material exposed  ')).toEqual({
      kid: KID,
      reason: 'key material exposed',
    });
  });

  it('refuses a malformed key id or an empty or oversized reason', () => {
    for (const [kid, reason] of [
      ['', 'reason'],
      ['not-a-kid', 'reason'],
      [`uts-token-16-${'A'.repeat(43)}`, 'reason'],
      [KID, '   '],
      [KID, 'r'.repeat(501)],
    ] as const) {
      expect(revokeSigningKeyInput(kid, reason)).toBeNull();
    }
  });
});

describe('signingKeyPageAccess', () => {
  it('surfaces a permission check failure as an error state distinct from loading', () => {
    expect(
      signingKeyPageAccess({ isError: true, isPermissionResolved: false, isSuperadmin: false })
    ).toBe('error');
    expect(
      signingKeyPageAccess({ isError: false, isPermissionResolved: false, isSuperadmin: false })
    ).toBe('loading');
    expect(
      signingKeyPageAccess({ isError: false, isPermissionResolved: true, isSuperadmin: false })
    ).toBe('denied');
    expect(
      signingKeyPageAccess({ isError: false, isPermissionResolved: true, isSuperadmin: true })
    ).toBe('ready');
  });
});

describe('canSubmitSigningKeyRevoke', () => {
  it('blocks submission while step-up or re-authentication is required', () => {
    const base = {
      isSuperadmin: true,
      isPending: false,
      stepUpRequired: false,
      reauthRequired: false,
    };
    expect(canSubmitSigningKeyRevoke(base)).toBe(true);
    expect(canSubmitSigningKeyRevoke({ ...base, stepUpRequired: true })).toBe(false);
    expect(canSubmitSigningKeyRevoke({ ...base, reauthRequired: true })).toBe(false);
  });
});
