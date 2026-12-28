jest.mock('@/lib/trpc/utils', () => ({ useTRPC: jest.fn() }));
jest.mock('@/app/admin/useAdminPermissions', () => ({ useAdminPermissions: jest.fn() }));
jest.mock('@/components/auth/UtsSessionProvider', () => ({ useBrowserViewer: jest.fn() }));
jest.mock('@/components/admin/step-up/StepUpSignInAgainButton', () => ({
  REAUTH_REQUIRED_PARAM: 'reauth',
  reauthRequiredFromSearch: jest.fn(() => false),
}));
jest.mock('@/components/admin/step-up/UtsStepUpButton', () => ({
  UtsStepUpButton: jest.fn(() => null),
}));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import { resolveVisibleRevealedToken } from './page';

const revealed = {
  token: 'kilo_irp_db_fixture',
  service: 'db' as const,
  viewerKey: 'viewer-a',
};

describe('resolveVisibleRevealedToken', () => {
  it('shows the token only to the minting viewer while permission holds', () => {
    expect(resolveVisibleRevealedToken(revealed, 'viewer-a', true)).toBe(revealed);
  });

  it.each([
    ['sign-out (no viewer)', undefined, true],
    ['a different viewer', 'viewer-b', true],
    ['permission loss', 'viewer-a', false],
  ])('hides the token on %s', (_label, viewerKey, canUse) => {
    expect(resolveVisibleRevealedToken(revealed, viewerKey, canUse)).toBeNull();
  });

  it('hides a token minted before the viewer resolved', () => {
    expect(
      resolveVisibleRevealedToken({ ...revealed, viewerKey: undefined }, 'viewer-a', true)
    ).toBeNull();
    expect(resolveVisibleRevealedToken(revealed, undefined, false)).toBeNull();
    expect(resolveVisibleRevealedToken(null, 'viewer-a', true)).toBeNull();
  });
});
