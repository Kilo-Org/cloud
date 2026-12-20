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

import { revokeSigningKeyInput } from './page';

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
