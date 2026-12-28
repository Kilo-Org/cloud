const mockGetServerComponentUserOrRedirect = jest.fn();
const mockHeaders = jest.fn();

jest.mock('next/headers', () => ({
  headers: mockHeaders,
}));

jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentUserOrRedirect: mockGetServerComponentUserOrRedirect,
}));

jest.mock('./CloudChatPageWrapperNext', () => ({
  CloudChatPageWrapperNext: () => null,
}));

jest.mock('@/components/cloud-agent-next/LegacySessionViewer', () => ({
  LegacySessionViewer: () => null,
}));

jest.mock('@/components/cloud-agent-next/server/PrefetchedCloudChat', () => ({
  PrefetchedCloudChat: () => null,
}));

jest.mock('@/components/cloud-agent-next/server/read-known-models', () => ({
  readKnownModels: jest.fn(async () => []),
}));

jest.mock('@/components/cloud-agent-next/server/redirect-to-session-scope', () => ({
  redirectToSessionScope: jest.fn(),
}));

describe('PersonalCloudChatPage sign-in callback', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockHeaders.mockResolvedValue(
      new Headers({
        'x-pathname': '/cloud/chat',
        'x-search': '?sessionId=ses_1&at=msg_2',
      })
    );
    mockGetServerComponentUserOrRedirect.mockResolvedValue({
      auth: { user: { id: 'user-1' } },
      user: { id: 'user-1' },
    });
  });

  it('preserves the session and anchor query across sign-in', async () => {
    mockGetServerComponentUserOrRedirect.mockRejectedValue(new Error('NEXT_REDIRECT'));
    const { default: PersonalCloudChatPage } = await import('./page');

    await expect(
      PersonalCloudChatPage({
        searchParams: Promise.resolve({ sessionId: 'ses_1', at: 'msg_2' }),
      })
    ).rejects.toThrow('NEXT_REDIRECT');

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith(
      '/users/sign_in?callbackPath=%2Fcloud%2Fchat%3FsessionId%3Dses_1%26at%3Dmsg_2'
    );
  });

  it('keeps the plain chat callback when no query state is present', async () => {
    mockHeaders.mockResolvedValue(new Headers({ 'x-pathname': '/cloud/chat' }));
    mockGetServerComponentUserOrRedirect.mockRejectedValue(new Error('NEXT_REDIRECT'));
    const { default: PersonalCloudChatPage } = await import('./page');

    await expect(PersonalCloudChatPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'NEXT_REDIRECT'
    );

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith(
      '/users/sign_in?callbackPath=%2Fcloud%2Fchat'
    );
  });
});

export {};
