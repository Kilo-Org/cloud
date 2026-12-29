import type { ReactNode } from 'react';
import type { User } from '@kilocode/db/schema';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

const mockCachedUserOrRedirect = jest.fn<
  Promise<{ auth: unknown; user: User }>,
  [loggedOutRedirectUrl?: string]
>();
const mockUncachedUserOrRedirect = jest.fn<Promise<User>, [loggedOutRedirectUrl?: string]>();

jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentUserOrRedirect: mockCachedUserOrRedirect,
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: mockUncachedUserOrRedirect,
}));

describe('SubscriptionsLayout', () => {
  const redirectSentinel = new Error('NEXT_REDIRECT');

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders subscription pages when authenticated', async () => {
    mockCachedUserOrRedirect.mockResolvedValue({ auth: {}, user: defineTestUser() });

    const { default: SubscriptionsLayout } = await import('@/app/(app)/subscriptions/layout');
    const children = 'subscriptions content' as ReactNode;

    await expect(SubscriptionsLayout({ children })).resolves.toBe(children);
    expect(mockCachedUserOrRedirect).toHaveBeenCalledTimes(1);
    expect(mockCachedUserOrRedirect).toHaveBeenCalledWith();
    expect(mockUncachedUserOrRedirect).not.toHaveBeenCalled();
  });

  it('propagates a redirect sentinel when unauthenticated', async () => {
    mockCachedUserOrRedirect.mockRejectedValue(redirectSentinel);

    const { default: SubscriptionsLayout } = await import('@/app/(app)/subscriptions/layout');
    const children = 'subscriptions content' as ReactNode;

    await expect(SubscriptionsLayout({ children })).rejects.toBe(redirectSentinel);
    expect(mockCachedUserOrRedirect).toHaveBeenCalledTimes(1);
    expect(mockUncachedUserOrRedirect).not.toHaveBeenCalled();
  });
});
