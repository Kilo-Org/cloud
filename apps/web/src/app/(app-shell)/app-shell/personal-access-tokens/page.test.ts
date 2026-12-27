import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as UserServerModule from '@kilocode/web-shared/lib/user/server';
import type * as CredentialManagementModule from '@kilocode/web-shared/lib/uts-bff/credential-management';
import type * as PageModule from './page';
import { shellUser } from '@/tests/helpers/shell-user.helper';

jest.mock('@/lib/app-shell/session', () => ({
  readActiveAppShellSession: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/credential-management', () => ({
  getCredentialCardReference: jest.fn(),
  getSandboxCredentialAccess: jest.fn(),
}));
jest.mock('@/components/auth/AccountCredentialsCard', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    AccountCredentialsCard: jest.fn((_props: Record<string, unknown>) =>
      ReactActual.createElement('output', { 'data-card': 'personal-access-tokens' })
    ),
  };
});
jest.mock('../components/shell-outcome', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    ShellOutcome: ({ title, description }: { title: string; description: string }) =>
      ReactActual.createElement(
        'output',
        { 'data-outcome': 'failure' },
        `${title}: ${description}`
      ),
  };
});

const { readActiveAppShellSession } =
  jest.requireMock<typeof SessionModule>('@/lib/app-shell/session');
const { getUserFromSessionForCredentialIssuance } = jest.requireMock<typeof UserServerModule>(
  '@kilocode/web-shared/lib/user/server'
);
const { getCredentialCardReference, getSandboxCredentialAccess } = jest.requireMock<
  typeof CredentialManagementModule
>('@kilocode/web-shared/lib/uts-bff/credential-management');
const { AccountCredentialsCard } = jest.requireMock<{
  AccountCredentialsCard: jest.Mock;
}>('@/components/auth/AccountCredentialsCard');
const AppShellPersonalAccessTokensPage = jest.requireActual<typeof PageModule>('./page').default;

const mockActiveSession = jest.mocked(readActiveAppShellSession);
const mockCredentialIssuanceAuth = jest.mocked(getUserFromSessionForCredentialIssuance);
const mockCardReference = jest.mocked(getCredentialCardReference);
const mockSandboxAccess = jest.mocked(getSandboxCredentialAccess);

const previousReact = Reflect.get(globalThis, 'React');
Reflect.set(globalThis, 'React', React);

const SANDBOX_ACCESS = { personal: true, organizations: [] };
const BROWSER_AUTH = { user: { id: 'user-1' }, browserSessionFamily: 'uts' as const };

function activeSession() {
  return {
    session: { userId: 'user-1', webSessionBinding: null, utsSessionId: 'session-1' },
    user: shellUser('user-1'),
  };
}

async function renderPage(): Promise<string> {
  return renderToStaticMarkup(await AppShellPersonalAccessTokensPage());
}

beforeEach(() => {
  jest.clearAllMocks();
  mockActiveSession.mockResolvedValue(activeSession());
  mockCredentialIssuanceAuth.mockResolvedValue(BROWSER_AUTH as never);
  mockCardReference.mockResolvedValue('browser-ref');
  mockSandboxAccess.mockResolvedValue(SANDBOX_ACCESS);
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

describe('AppShellPersonalAccessTokensPage', () => {
  it('renders the credential card for an active shell session without a shell sign-in redirect', async () => {
    const html = await renderPage();

    expect(html).toContain('data-card="personal-access-tokens"');
    expect(mockCredentialIssuanceAuth).toHaveBeenCalledTimes(1);
    expect(mockCardReference).toHaveBeenCalledWith('user-1', BROWSER_AUTH);
    expect(mockSandboxAccess).toHaveBeenCalledWith('user-1');
    expect(AccountCredentialsCard).toHaveBeenCalledTimes(1);
    expect(AccountCredentialsCard.mock.calls[0]?.[0]).toMatchObject({
      sessionRef: 'browser-ref',
      canSignIn: false,
      sandboxAccess: SANDBOX_ACCESS,
    });
  });

  it('renders a failure outcome without reading a browser session when the shell session is absent', async () => {
    mockActiveSession.mockResolvedValue(null);

    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).toContain('Start again from the Kilo App');
    expect(mockCredentialIssuanceAuth).not.toHaveBeenCalled();
    expect(mockCardReference).not.toHaveBeenCalled();
    expect(mockSandboxAccess).not.toHaveBeenCalled();
    expect(AccountCredentialsCard).not.toHaveBeenCalled();
  });

  it('keeps sessionRef null when the browser session does not match the shell account', async () => {
    const mismatchedAuth = { user: { id: 'user-2' }, browserSessionFamily: 'uts' as const };
    mockCredentialIssuanceAuth.mockResolvedValue(mismatchedAuth as never);
    mockCardReference.mockResolvedValue(null);

    const html = await renderPage();

    expect(html).toContain('data-card="personal-access-tokens"');
    expect(mockCardReference).toHaveBeenCalledWith('user-1', mismatchedAuth);
    expect(AccountCredentialsCard.mock.calls[0]?.[0]).toMatchObject({
      sessionRef: null,
      canSignIn: false,
    });
  });
});
