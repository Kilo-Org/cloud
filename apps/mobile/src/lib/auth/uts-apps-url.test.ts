import { beforeEach, describe, expect, it, vi } from 'vitest';

import { utsConnectedAppsUrl } from './uts-apps-url';

const mocks = vi.hoisted(() => ({
  mobileUtsConfig: vi.fn(),
}));

vi.mock('./uts-config', () => ({
  mobileUtsConfig: mocks.mobileUtsConfig,
}));

beforeEach(() => {
  mocks.mobileUtsConfig.mockReset();
  mocks.mobileUtsConfig.mockReturnValue({ issuer: 'https://issuer.example.test' });
});

describe('utsConnectedAppsUrl', () => {
  it('binds the connected-apps page to the given account', () => {
    expect(utsConnectedAppsUrl('user-1')).toBe(
      'https://issuer.example.test/signin/apps?account=user-1'
    );
  });

  it('omits the account query when no account id is provided or it is blank', () => {
    expect(utsConnectedAppsUrl()).toBe('https://issuer.example.test/signin/apps');
    expect(utsConnectedAppsUrl('   ')).toBe('https://issuer.example.test/signin/apps');
  });

  it('returns null when the build has no UTS issuer', () => {
    mocks.mobileUtsConfig.mockImplementation(() => {
      throw new Error('Mobile sign-in is unavailable for this API environment or scope set');
    });

    expect(utsConnectedAppsUrl('user-1')).toBeNull();
  });
});
