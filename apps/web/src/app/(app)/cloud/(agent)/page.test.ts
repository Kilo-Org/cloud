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
    mockGetServerComponentUserOrRedirect.mockResolvedValue({
      auth: { user: { id: 'user-1' } },
      user: { id: 'user-1' },
    });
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

  it('keeps the plain cloud callback without a settings query', async () => {
    mockGetServerComponentUserOrRedirect.mockRejectedValue(new Error('NEXT_REDIRECT'));
    const { default: PersonalCloudPage } = await import('./page');

    await expect(PersonalCloudPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'NEXT_REDIRECT'
    );

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith(
      '/users/sign_in?callbackPath=%2Fcloud'
    );
  });
});

export {};
