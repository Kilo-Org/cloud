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
  readAppShellSession: jest.fn(),
  loadAppShellUser: jest.fn(),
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

const { readAppShellSession, loadAppShellUser } =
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
  AccountCredentialsCard: jest.Mock<(props: Record<string, unknown>) => React.ReactNode>;
}>('@/components/auth/AccountCredentialsCard');
const AppShellPersonalAccessTokensPage = jest.requireActual<typeof PageModule>('./page').default;

const mockReadAppShellSession = jest.mocked(readAppShellSession);
const mockLoadAppShellUser = jest.mocked(loadAppShellUser);
const mockGetAuth = jest.mocked(getUserFromSessionForCredentialIssuance);
const mockGetCardReference = jest.mocked(getCredentialCardReference);
const mockGetSandboxAccess = jest.mocked(getSandboxCredentialAccess);
const mockPrefetchPats = jest.mocked(prefetchAccountPats);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const USER = shellUser(USER_ID);

const previousReact = Reflect.get(globalThis, 'React');
Reflect.set(globalThis, 'React', React);

let requestHeaders: Headers;

const SHELL_SESSION = { userId: USER_ID, webSessionBinding: null, utsSessionId: 'uts-session' };

function activeLookup() {
  return { status: 'active' as const, user: USER };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function renderPage(): Promise<string> {
  return renderToStaticMarkup(await AppShellPersonalAccessTokensPage());
}

beforeEach(() => {
  jest.clearAllMocks();
  requestHeaders = new Headers({ cookie: 'kilo_session=browser-cookie' });
  mockHeaders.mockResolvedValue(requestHeaders);
  mockReadAppShellSession.mockResolvedValue(SHELL_SESSION as never);
  mockLoadAppShellUser.mockResolvedValue(activeLookup() as never);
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
    expect(mockLoadAppShellUser).toHaveBeenCalledWith(SHELL_SESSION, {
      cookieHeader: 'kilo_session=browser-cookie',
    });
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
      sandboxAccess: { personal: true, organizations: [] },
    });
    expect(AccountCredentialsCard.mock.calls[0]?.[0]?.initialKeys).toBeUndefined();
    expect(AccountCredentialsCard.mock.calls[0]?.[0]?.initialKeysFetchedAt).toBeUndefined();
  });

  it('forwards the prefetched token list and its fetch time to the credential card', async () => {
    const keys = [{ id: 'pat-1' }] as never;
    const fetchedAt = 1_700_000_000_000;
    mockPrefetchPats.mockResolvedValue({ keys, fetchedAt });

    await renderPage();

    expect(AccountCredentialsCard).toHaveBeenCalledTimes(1);
    expect(AccountCredentialsCard.mock.calls[0]?.[0]).toMatchObject({
      sessionRef: 'session-ref-1',
      canSignIn: false,
      sandboxAccess: { personal: true, organizations: [] },
      initialKeys: keys,
      initialKeysFetchedAt: fetchedAt,
    });
  });

  it('reads request headers before async session I/O', async () => {
    let phase: 'render' | 'after' = 'render';
    mockHeaders.mockImplementation(async () => {
      if (phase === 'after') throw new Error('headers() called during after()');
      return requestHeaders;
    });
    mockReadAppShellSession.mockImplementation(async () => {
      phase = 'after';
      return SHELL_SESSION as never;
    });

    await renderPage();

    expect(mockHeaders).toHaveBeenCalledTimes(1);
    expect(mockLoadAppShellUser).toHaveBeenCalledWith(SHELL_SESSION, {
      cookieHeader: 'kilo_session=browser-cookie',
    });
    expect(mockGetAuth).toHaveBeenCalledWith({ requestHeaders });
  });

  it('starts the shell user lookup and browser session check concurrently', async () => {
    const loadDeferred = deferred<never>();
    const authDeferred = deferred<never>();
    let loadStarted = false;
    let authStarted = false;
    mockLoadAppShellUser.mockImplementation(() => {
      loadStarted = true;
      return loadDeferred.promise;
    });
    mockGetAuth.mockImplementation(() => {
      authStarted = true;
      return authDeferred.promise;
    });

    const rendering = renderPage();
    for (let i = 0; i < 10 && !(loadStarted && authStarted); i++) {
      await Promise.resolve();
    }

    expect(loadStarted).toBe(true);
    expect(authStarted).toBe(true);

    loadDeferred.resolve(activeLookup() as never);
    authDeferred.resolve({
      user: USER,
      browserSessionFamily: 'uts',
      utsBrowserSession: { sessionId: 'uts-session', userId: USER_ID },
    } as never);

    const html = await rendering;
    expect(html).toContain('data-card="credentials"');
  });

  it('fails closed for an inactive shell user before an unavailable check', async () => {
    mockLoadAppShellUser.mockResolvedValue({ status: 'revoked' } as never);
    mockGetAuth.mockResolvedValue({
      user: null,
      sessionCheckUnavailable: { retryAfterSeconds: 7 },
    } as never);

    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).not.toContain('role="status"');
    expect(html).not.toContain('Try again in 7 seconds.');
    expect(html).not.toContain('data-card="credentials"');
    expect(mockGetCardReference).not.toHaveBeenCalled();
    expect(mockGetSandboxAccess).not.toHaveBeenCalled();
    expect(mockPrefetchPats).not.toHaveBeenCalled();
    expect(AccountCredentialsCard).not.toHaveBeenCalled();
  });

  it('keeps a retry message when the browser session cannot be checked', async () => {
    mockGetAuth.mockResolvedValue({
      user: null,
      sessionCheckUnavailable: { retryAfterSeconds: 7 },
    } as never);

    const html = await renderPage();

    expect(html).toContain('role="status"');
    expect(html).toContain('Try again in 7 seconds.');
    expect(html).not.toContain('data-outcome="failure"');
    expect(html).not.toContain('data-card="credentials"');
    expect(mockGetCardReference).not.toHaveBeenCalled();
    expect(mockGetSandboxAccess).not.toHaveBeenCalled();
    expect(AccountCredentialsCard).not.toHaveBeenCalled();
  });

  it('keeps a retry message without a wait time when the session check has none', async () => {
    mockGetAuth.mockResolvedValue({
      user: null,
      sessionCheckUnavailable: { retryAfterSeconds: null },
    } as never);

    const html = await renderPage();

    expect(html).toContain('role="status"');
    expect(html).toContain('Try again in a moment.');
    expect(html).not.toContain('data-outcome="failure"');
  });

  it('fails closed when the shell session is missing', async () => {
    mockReadAppShellSession.mockResolvedValue(null);

    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).not.toContain('data-card="credentials"');
    expect(mockLoadAppShellUser).not.toHaveBeenCalled();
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
