const mockGetCloudUserOrRedirect = jest.fn();

jest.mock('@/components/cloud-agent-next/server/request-auth', () => ({
  getCloudUserOrRedirect: mockGetCloudUserOrRedirect,
}));

jest.mock('@/components/cloud-agent-next/NewSessionPanel', () => ({
  NewSessionPanel: () => null,
}));

describe('PersonalCloudPage sign-in callback', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockGetCloudUserOrRedirect.mockResolvedValue({ id: 'user-1' });
  });

  it('preserves the personal profile deep link across sign-in', async () => {
    mockGetCloudUserOrRedirect.mockRejectedValue(new Error('NEXT_REDIRECT'));
    const { default: PersonalCloudPage } = await import('./page');

    await expect(
      PersonalCloudPage({ searchParams: Promise.resolve({ settings: 'profiles' }) })
    ).rejects.toThrow('NEXT_REDIRECT');

    expect(mockGetCloudUserOrRedirect).toHaveBeenCalledWith(
      '/users/sign_in?callbackPath=%2Fcloud%3Fsettings%3Dprofiles'
    );
  });

  it('preserves the bare settings query across sign-in', async () => {
    mockGetCloudUserOrRedirect.mockRejectedValue(new Error('NEXT_REDIRECT'));
    const { default: PersonalCloudPage } = await import('./page');

    await expect(
      PersonalCloudPage({ searchParams: Promise.resolve({ settings: '' }) })
    ).rejects.toThrow('NEXT_REDIRECT');

    expect(mockGetCloudUserOrRedirect).toHaveBeenCalledWith(
      '/users/sign_in?callbackPath=%2Fcloud%3Fsettings%3D'
    );
  });

  it('keeps the plain cloud callback without a settings query', async () => {
    mockGetCloudUserOrRedirect.mockRejectedValue(new Error('NEXT_REDIRECT'));
    const { default: PersonalCloudPage } = await import('./page');

    await expect(PersonalCloudPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'NEXT_REDIRECT'
    );

    expect(mockGetCloudUserOrRedirect).toHaveBeenCalledWith('/users/sign_in?callbackPath=%2Fcloud');
  });
});
