import * as React from 'react';
import { getUserFromAuth, getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import {
  acceptOrganizationInvite,
  ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { getServerSession } from 'next-auth';
import AcceptInvitePage from './page';

jest.mock('@/lib/user/next-auth-options', () => ({ authOptions: {} }));
jest.mock('@/lib/user', () => ({ ensureHasValidStytch: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
  getUserFromAuthOrRedirect: jest.fn(),
}));
jest.mock('next-auth', () => ({ getServerSession: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  acceptOrganizationInvite: jest.fn(),
  ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED: 'sso-session-required',
}));

describe('accept invite page', () => {
  beforeEach(() => {
    Object.assign(globalThis, { React });
    jest.mocked(getUserFromAuthOrRedirect).mockResolvedValue({ id: 'user-id' } as never);
    jest.mocked(getServerSession).mockResolvedValue(null as never);
  });

  test.each([
    [ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED, true],
    ['Invitation is for a different email address', false],
    ['Invitation has expired', false],
  ])('uses the acceptance reason to select the sign-in action', async (error, requireSso) => {
    jest.mocked(acceptOrganizationInvite).mockResolvedValue({ success: false, error });
    const page = await AcceptInvitePage({ params: Promise.resolve({ token: 'invite-token' }) });
    const card = page.props.children;
    const button = card.props.children[2];
    expect(button.props).toEqual({ callbackPath: '/users/accept-invite/invite-token', requireSso });
    expect(getUserFromAuthOrRedirect).toHaveBeenCalledWith(
      '/users/sign_in?callbackPath=%2Fusers%2Faccept-invite%2Finvite-token'
    );
  });
});

describe('invitation provenance where UTS browser sessions are on', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.UTS_BROWSER_SESSIONS = 'on';
    jest.mocked(getUserFromAuthOrRedirect).mockResolvedValue({ id: 'user-id' } as never);
    jest
      .mocked(acceptOrganizationInvite)
      .mockResolvedValue({ success: false, error: 'Invitation has expired' });
    jest.mocked(getServerSession).mockResolvedValue({
      authProvider: 'google',
      ssoSourceOrganizationId: 'org-of-a-nextauth-cookie',
    } as never);
  });

  afterEach(() => {
    delete process.env.UTS_BROWSER_SESSIONS;
  });

  async function provenance() {
    await AcceptInvitePage({ params: Promise.resolve({ token: 'invite-token' }) });
    return jest.mocked(acceptOrganizationInvite).mock.calls.at(-1)?.[2];
  }

  test('a UTS session gives its own SSO organization, never a NextAuth cookie of the browser', async () => {
    jest.mocked(getUserFromAuth).mockResolvedValue({
      user: { id: 'user-id' },
      browserSessionFamily: 'uts',
      ssoSourceOrganizationId: 'org-1',
    } as never);

    expect(await provenance()).toEqual({ provider: 'workos', ssoSourceOrganizationId: 'org-1' });
    expect(getServerSession).not.toHaveBeenCalled();
  });

  test.each<[string, unknown]>([
    [
      'a UTS session that signed in without SSO',
      { user: { id: 'user-id' }, browserSessionFamily: 'uts' },
    ],
    ['a session this read did not admit', { user: null }],
    [
      'a session admitted for another account',
      { user: { id: 'other-id' }, browserSessionFamily: 'uts', ssoSourceOrganizationId: 'org-1' },
    ],
  ])('%s gives no provenance', async (_, auth) => {
    jest.mocked(getUserFromAuth).mockResolvedValue(auth as never);

    expect(await provenance()).toEqual({});
    expect(getServerSession).not.toHaveBeenCalled();
  });

  test('a NextAuth session of the same account keeps its own provenance', async () => {
    jest.mocked(getUserFromAuth).mockResolvedValue({ user: { id: 'user-id' } } as never);

    expect(await provenance()).toEqual({
      provider: 'google',
      ssoSourceOrganizationId: 'org-of-a-nextauth-cookie',
    });
  });
});
