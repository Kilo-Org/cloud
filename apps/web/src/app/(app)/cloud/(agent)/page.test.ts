import React from 'react';

Object.assign(globalThis, { React });

const mockGetServerComponentUserOrRedirect = jest.fn();

jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentUserOrRedirect: mockGetServerComponentUserOrRedirect,
}));

jest.mock('@/components/cloud-agent-next/NewSessionPanel', () => ({
  NewSessionPanel: () => null,
}));

describe('PersonalCloudPage sign-in callback', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it('uses the shared request auth helper with the default callback', async () => {
    mockGetServerComponentUserOrRedirect.mockResolvedValue({
      auth: { user: { id: 'user-1' }, authFailedResponse: null },
      user: { id: 'user-1' },
    });
    const { default: PersonalCloudPage } = await import('./page');

    await PersonalCloudPage({ searchParams: Promise.resolve({}) });

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith(
      '/users/sign_in?callbackPath=%2Fcloud'
    );
  });

  it('preserves the personal profile deep link across sign-in', async () => {
    mockGetServerComponentUserOrRedirect.mockRejectedValue(new Error('NEXT_REDIRECT'));
    const { default: PersonalCloudPage } = await import('./page');

    await expect(
      PersonalCloudPage({ searchParams: Promise.resolve({ settings: 'profiles' }) })
    ).rejects.toThrow('NEXT_REDIRECT');

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith(
      '/users/sign_in?callbackPath=%2Fcloud%3Fsettings%3Dprofiles'
    );
  });

  it('preserves the bare settings query across sign-in', async () => {
    mockGetServerComponentUserOrRedirect.mockRejectedValue(new Error('NEXT_REDIRECT'));
    const { default: PersonalCloudPage } = await import('./page');

    await expect(
      PersonalCloudPage({ searchParams: Promise.resolve({ settings: '' }) })
    ).rejects.toThrow('NEXT_REDIRECT');

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith(
      '/users/sign_in?callbackPath=%2Fcloud%3Fsettings%3D'
    );
  });
});
