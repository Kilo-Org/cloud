import type { User } from '@kilocode/db/schema';
import CustomerSourceSurveyPage from './page';

const mockRedirect = jest.fn<never, [string]>(url => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});
jest.mock('next/navigation', () => ({
  redirect: (...args: [string]) => mockRedirect(...args),
}));

const mockGetUserFromAuthOrRedirect = jest.fn<Promise<User>, [string?]>();
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: (...args: [string?]) => mockGetUserFromAuthOrRedirect(...args),
}));

function makeUser(overrides: Partial<User> = {}): User {
  return {
    has_validation_stytch: null,
    customer_source: null,
    ...overrides,
  } as User;
}

async function renderPage(searchParams: Record<string, string | string[] | undefined> = {}) {
  await expect(
    CustomerSourceSurveyPage({
      searchParams: Promise.resolve(searchParams),
      params: Promise.resolve(undefined),
    })
  ).rejects.toThrow('NEXT_REDIRECT');
}

describe('GET /customer-source-survey', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('gates authentication through getUserFromAuthOrRedirect', async () => {
    mockGetUserFromAuthOrRedirect.mockResolvedValue(makeUser());

    await renderPage();

    expect(mockGetUserFromAuthOrRedirect).toHaveBeenCalledWith('/users/sign_in');
  });

  describe('unverified users', () => {
    it('routes to account verification without a callback', async () => {
      mockGetUserFromAuthOrRedirect.mockResolvedValue(makeUser({ has_validation_stytch: null }));

      await renderPage();

      expect(mockRedirect).toHaveBeenCalledWith('/account-verification');
    });

    it('preserves a valid callback on the account-verification hop', async () => {
      mockGetUserFromAuthOrRedirect.mockResolvedValue(makeUser({ has_validation_stytch: null }));

      await renderPage({ callbackPath: '/get-started' });

      expect(mockRedirect).toHaveBeenCalledWith(
        '/account-verification?callbackPath=%2Fget-started'
      );
    });

    it('preserves a campaign callback on the account-verification hop', async () => {
      mockGetUserFromAuthOrRedirect.mockResolvedValue(makeUser({ has_validation_stytch: null }));

      await renderPage({ callbackPath: '/c/summit' });

      expect(mockRedirect).toHaveBeenCalledWith('/account-verification?callbackPath=%2Fc%2Fsummit');
    });

    it.each<[string, Record<string, string | string[] | undefined>]>([
      ['external callback', { callbackPath: 'https://example.com' }],
      ['array callback', { callbackPath: ['/get-started', '/profile'] }],
    ])('drops an invalid %s', async (_name, searchParams) => {
      mockGetUserFromAuthOrRedirect.mockResolvedValue(makeUser({ has_validation_stytch: null }));

      await renderPage(searchParams);

      expect(mockRedirect).toHaveBeenCalledWith('/account-verification');
    });
  });

  describe('verified users', () => {
    it('redirects to a valid callback', async () => {
      mockGetUserFromAuthOrRedirect.mockResolvedValue(makeUser({ has_validation_stytch: true }));

      await renderPage({ callbackPath: '/claw' });

      expect(mockRedirect).toHaveBeenCalledWith('/claw');
    });

    it('routes app-claimed callbacks through the app-link interstitial', async () => {
      mockGetUserFromAuthOrRedirect.mockResolvedValue(makeUser({ has_validation_stytch: true }));

      await renderPage({ callbackPath: '/organizations/org-123' });

      expect(mockRedirect).toHaveBeenCalledWith('/users/continue?to=%2Forganizations%2Forg-123');
    });

    it('strips campaign callbacks to /get-started', async () => {
      mockGetUserFromAuthOrRedirect.mockResolvedValue(makeUser({ has_validation_stytch: true }));

      await renderPage({ callbackPath: '/c/summit' });

      expect(mockRedirect).toHaveBeenCalledWith('/get-started');
    });

    it.each([true, false])(
      'uses the canonical destination for has_validation_stytch=%s',
      async status => {
        mockGetUserFromAuthOrRedirect.mockResolvedValue(
          makeUser({ has_validation_stytch: status })
        );

        await renderPage();

        expect(mockRedirect).toHaveBeenCalledWith('/get-started');
      }
    );

    it.each<[string, string | string[]]>([
      ['external callback', 'https://example.com'],
      ['array callback', ['/claw']],
    ])('ignores an invalid %s and lands on /get-started', async (_name, callbackPath) => {
      mockGetUserFromAuthOrRedirect.mockResolvedValue(makeUser({ has_validation_stytch: true }));

      await renderPage({ callbackPath });

      expect(mockRedirect).toHaveBeenCalledWith('/get-started');
    });
  });
});
