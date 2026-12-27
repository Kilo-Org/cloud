import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as UserServerModule from '@kilocode/web-shared/lib/user/server';
import type * as CredentialManagementModule from '@kilocode/web-shared/lib/uts-bff/credential-management';
import type * as AccountPatsPrefetchModule from '@/lib/auth/account-pats-prefetch';
import type * as PageModule from './page';
import { shellUser } from '@/tests/helpers/shell-user.helper';

const mockHeaders = jest.fn<() => Promise<Headers>>();

jest.mock('next/headers', () => ({ headers: () => mockHeaders() }));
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
jest.mock('@/lib/auth/account-pats-prefetch', () => ({
  prefetchAccountPats: jest.fn(),
}));
jest.mock('@/components/auth/AccountCredentialsCard', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    AccountCredentialsCard: jest.fn((props: Record<string, unknown>) =>
      ReactActual.createElement('output', {
        'data-card': 'credentials',
        'data-session-ref': String(props.sessionRef),
        'data-can-sign-in': String(props.canSignIn),
      })
    ),
  };
});
jest.mock('../components/shell-outcome', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    ShellOutcome: ({
      kind,
      title,
      description,
    }: {
      kind: string;
      title: string;
      description: string;
    }) => ReactActual.createElement('output', { 'data-outcome': kind }, `${title}: ${description}`),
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
const { prefetchAccountPats } = jest.requireMock<typeof AccountPatsPrefetchModule>(
  '@/lib/auth/account-pats-prefetch'
);
const { AccountCredentialsCard } = jest.requireMock<{
  AccountCredentialsCard: jest.Mock;
}>('@/components/auth/AccountCredentialsCard');
const AppShellPersonalAccessTokensPage = jest.requireActual<typeof PageModule>('./page').default;

const mockActiveSession = jest.mocked(readActiveAppShellSession);
const mockGetAuth = jest.mocked(getUserFromSessionForCredentialIssuance);
const mockGetCardReference = jest.mocked(getCredentialCardReference);
const mockGetSandboxAccess = jest.mocked(getSandboxCredentialAccess);
const mockPrefetchPats = jest.mocked(prefetchAccountPats);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const USER = shellUser(USER_ID);

const previousReact = Reflect.get(globalThis, 'React');
Reflect.set(globalThis, 'React', React);

let requestHeaders: Headers;

function activeSession() {
  return {
    session: { userId: USER_ID, webSessionBinding: null, utsSessionId: 'uts-session' },
    user: USER,
  };
}

async function renderPage(): Promise<string> {
  return renderToStaticMarkup(await AppShellPersonalAccessTokensPage());
}

beforeEach(() => {
  jest.clearAllMocks();
  requestHeaders = new Headers({ cookie: 'kilo_session=browser-cookie' });
  mockHeaders.mockResolvedValue(requestHeaders);
  mockActiveSession.mockResolvedValue(activeSession() as never);
  mockGetAuth.mockResolvedValue({
    user: USER,
    browserSessionFamily: 'uts',
    utsBrowserSession: { sessionId: 'uts-session', userId: USER_ID },
  } as never);
  mockGetCardReference.mockResolvedValue('session-ref-1' as never);
  mockGetSandboxAccess.mockResolvedValue({
    personal: true,
    organizations: [],
  } as never);
  mockPrefetchPats.mockResolvedValue(null as never);
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

describe('AppShellPersonalAccessTokensPage', () => {
  it('renders the credential card with sign-in disabled for a matching UTS browser session', async () => {
    const html = await renderPage();

    expect(html).toContain('data-card="credentials"');
    expect(html).toContain('data-session-ref="session-ref-1"');
    expect(html).toContain('data-can-sign-in="false"');
    expect(mockGetAuth).toHaveBeenCalledWith({ requestHeaders });
    expect(mockGetCardReference).toHaveBeenCalledWith(USER_ID, expect.any(Object));
    expect(mockGetSandboxAccess).toHaveBeenCalledWith(USER_ID);
    expect(mockPrefetchPats).toHaveBeenCalledWith({
      userId: USER_ID,
      auth: expect.any(Object),
      sessionRef: 'session-ref-1',
      cookieHeader: 'kilo_session=browser-cookie',
    });
    expect(AccountCredentialsCard).toHaveBeenCalledTimes(1);
    expect(AccountCredentialsCard.mock.calls[0]?.[0]).toMatchObject({
      sessionRef: 'session-ref-1',
      canSignIn: false,
    });
  });

  it('fails closed when the shell session is missing', async () => {
    mockActiveSession.mockResolvedValue(null);

    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).not.toContain('data-card="credentials"');
    expect(mockGetAuth).not.toHaveBeenCalled();
    expect(mockGetCardReference).not.toHaveBeenCalled();
    expect(mockGetSandboxAccess).not.toHaveBeenCalled();
    expect(mockPrefetchPats).not.toHaveBeenCalled();
    expect(AccountCredentialsCard).not.toHaveBeenCalled();
  });

  it('fails closed when the browser session belongs to another user', async () => {
    mockGetAuth.mockResolvedValue({
      user: shellUser('00000000-0000-4000-8000-000000000002'),
      browserSessionFamily: 'uts',
    } as never);

    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).not.toContain('data-card="credentials"');
    expect(mockGetCardReference).not.toHaveBeenCalled();
    expect(mockGetSandboxAccess).not.toHaveBeenCalled();
    expect(AccountCredentialsCard).not.toHaveBeenCalled();
  });

  it('fails closed when the browser session is not a UTS session', async () => {
    mockGetAuth.mockResolvedValue({
      user: USER,
      browserSessionFamily: undefined,
    } as never);

    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).not.toContain('data-card="credentials"');
    expect(mockGetCardReference).not.toHaveBeenCalled();
    expect(mockGetSandboxAccess).not.toHaveBeenCalled();
    expect(AccountCredentialsCard).not.toHaveBeenCalled();
  });

  it('fails closed when the credential card reference is not live', async () => {
    mockGetCardReference.mockResolvedValue(null);

    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).not.toContain('data-card="credentials"');
    expect(mockGetSandboxAccess).not.toHaveBeenCalled();
    expect(mockPrefetchPats).not.toHaveBeenCalled();
    expect(AccountCredentialsCard).not.toHaveBeenCalled();
  });
});
