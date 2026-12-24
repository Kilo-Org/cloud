import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as CredentialManagementModule from '@kilocode/web-shared/lib/uts-bff/credential-management';
import type * as PageModule from './page';
import { shellUser } from '@/tests/helpers/shell-user.helper';

jest.mock('@/lib/app-shell/session', () => ({
  readActiveAppShellSession: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/credential-management', () => ({
  getCredentialCardReference: jest.fn(),
  getSandboxCredentialAccess: jest.fn(),
}));
jest.mock('@/components/auth/AccountCredentialsCard', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    AccountCredentialsCard: jest.fn((_props: Record<string, unknown>) =>
      ReactActual.createElement('output', { 'data-card': 'credentials' })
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
const { getCredentialCardReference, getSandboxCredentialAccess } = jest.requireMock<
  typeof CredentialManagementModule
>('@kilocode/web-shared/lib/uts-bff/credential-management');
const { AccountCredentialsCard } = jest.requireMock<{
  AccountCredentialsCard: jest.Mock;
}>('@/components/auth/AccountCredentialsCard');
const AppShellPersonalAccessTokensPage = jest.requireActual<typeof PageModule>('./page').default;

const mockActiveSession = jest.mocked(readActiveAppShellSession);
const mockCardReference = jest.mocked(getCredentialCardReference);
const mockSandboxAccess = jest.mocked(getSandboxCredentialAccess);

const previousReact = Reflect.get(globalThis, 'React');
Reflect.set(globalThis, 'React', React);

const SANDBOX_ACCESS = {
  personal: true,
  organizations: [{ id: 'org-1', name: 'Acme', sandboxEnabled: false }],
};

function activeSession(utsSessionId: string | null) {
  return {
    session: { userId: 'user-1', webSessionBinding: null, utsSessionId },
    user: shellUser('user-1'),
  };
}

function renderPage() {
  return AppShellPersonalAccessTokensPage();
}

beforeEach(() => {
  mockActiveSession.mockReset();
  mockCardReference.mockReset();
  mockSandboxAccess.mockReset();
  AccountCredentialsCard.mockClear();
  mockActiveSession.mockResolvedValue(activeSession('uts-session-1'));
  mockCardReference.mockResolvedValue('browser-ref');
  mockSandboxAccess.mockResolvedValue(SANDBOX_ACCESS);
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

describe('AppShellPersonalAccessTokensPage', () => {
  it('fails closed without a shell session', async () => {
    mockActiveSession.mockResolvedValue(null);

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('Start again from the Kilo App');
    expect(mockCardReference).not.toHaveBeenCalled();
    expect(mockSandboxAccess).not.toHaveBeenCalled();
    expect(AccountCredentialsCard).not.toHaveBeenCalled();
  });

  it('fails closed when the shell session is not bound to a UTS session', async () => {
    mockActiveSession.mockResolvedValue(activeSession(null));

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('Start again from the Kilo App');
    expect(mockCardReference).not.toHaveBeenCalled();
    expect(mockSandboxAccess).not.toHaveBeenCalled();
    expect(AccountCredentialsCard).not.toHaveBeenCalled();
  });

  it('fails closed when the browser credential reference is unavailable', async () => {
    mockCardReference.mockResolvedValue(null);

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('Start again from the Kilo App');
    expect(mockCardReference).toHaveBeenCalledWith('user-1');
    expect(mockSandboxAccess).not.toHaveBeenCalled();
    expect(AccountCredentialsCard).not.toHaveBeenCalled();
  });

  it('renders the credential card without a sign-in escape and with sandbox access', async () => {
    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('data-card="credentials"');
    expect(mockCardReference).toHaveBeenCalledWith('user-1');
    expect(mockSandboxAccess).toHaveBeenCalledWith('user-1');
    expect(AccountCredentialsCard.mock.calls[0]?.[0]).toMatchObject({
      sessionRef: 'browser-ref',
      canSignIn: false,
      sandboxAccess: SANDBOX_ACCESS,
    });
  });
});
