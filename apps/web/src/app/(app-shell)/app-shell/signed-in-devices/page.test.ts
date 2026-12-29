import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as UserServerModule from '@kilocode/web-shared/lib/user/server';
import type * as CredentialManagementModule from '@kilocode/web-shared/lib/uts-bff/credential-management';
import type * as EffectiveMembershipModule from '@kilocode/web-shared/lib/organizations/effective-membership';
import type * as SignedInDevicesPrefetchModule from '@/lib/auth/signed-in-devices-prefetch';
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
}));
jest.mock('@kilocode/web-shared/lib/organizations/effective-membership', () => ({
  loadEffectiveMembershipNames: jest.fn(),
}));
jest.mock('@/lib/auth/signed-in-devices-prefetch', () => ({
  prefetchSignedInDevices: jest.fn(),
}));
jest.mock('@/components/auth/SignedInDevicesCard', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    SignedInDevicesCard: jest.fn((props: Record<string, unknown>) =>
      ReactActual.createElement('output', {
        'data-card': 'devices',
        'data-session-ref': String(props.sessionRef),
        'data-can-sign-in': String(props.canSignIn),
        'data-organizations': JSON.stringify(props.organizations),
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
const { getCredentialCardReference } = jest.requireMock<typeof CredentialManagementModule>(
  '@kilocode/web-shared/lib/uts-bff/credential-management'
);
const { loadEffectiveMembershipNames } = jest.requireMock<typeof EffectiveMembershipModule>(
  '@kilocode/web-shared/lib/organizations/effective-membership'
);
const { prefetchSignedInDevices } = jest.requireMock<typeof SignedInDevicesPrefetchModule>(
  '@/lib/auth/signed-in-devices-prefetch'
);
const { SignedInDevicesCard } = jest.requireMock<{
  SignedInDevicesCard: jest.Mock<(props: Record<string, unknown>) => React.ReactNode>;
}>('@/components/auth/SignedInDevicesCard');
const AppShellSignedInDevicesPage = jest.requireActual<typeof PageModule>('./page').default;

const mockActiveSession = jest.mocked(readActiveAppShellSession);
const mockGetAuth = jest.mocked(getUserFromSessionForCredentialIssuance);
const mockGetCardReference = jest.mocked(getCredentialCardReference);
const mockLoadMemberships = jest.mocked(loadEffectiveMembershipNames);
const mockPrefetchDevices = jest.mocked(prefetchSignedInDevices);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000002';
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
  const element = await AppShellSignedInDevicesPage();
  return renderToStaticMarkup(
    React.createElement(QueryClientProvider, { client: new QueryClient() }, element)
  );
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
  mockLoadMemberships.mockResolvedValue([
    { organizationId: ORGANIZATION_ID, name: 'Example Org' },
  ] as never);
  mockPrefetchDevices.mockResolvedValue(undefined as never);
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

describe('AppShellSignedInDevicesPage', () => {
  it('renders the signed-in devices card with sign-in disabled for a matching UTS browser session', async () => {
    const html = await renderPage();

    expect(html).toContain('data-card="devices"');
    expect(html).toContain('data-session-ref="session-ref-1"');
    expect(html).toContain('data-can-sign-in="false"');
    expect(html).toContain(ORGANIZATION_ID);
    expect(mockGetAuth).toHaveBeenCalledWith({ requestHeaders });
    expect(mockGetCardReference).toHaveBeenCalledWith(USER_ID, expect.any(Object));
    expect(mockPrefetchDevices).toHaveBeenCalledWith(expect.any(Object), {
      userId: USER_ID,
      auth: expect.any(Object),
      sessionRef: 'session-ref-1',
      cookieHeader: 'kilo_session=browser-cookie',
    });
    expect(mockLoadMemberships).toHaveBeenCalledWith(USER_ID);
    expect(SignedInDevicesCard).toHaveBeenCalledTimes(1);
    expect(SignedInDevicesCard.mock.calls[0]?.[0]).toMatchObject({
      sessionRef: 'session-ref-1',
      canSignIn: false,
    });
  });

  it('falls back to an empty organization list when membership names fail to load', async () => {
    mockLoadMemberships.mockRejectedValue(new Error('membership read failed'));
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const html = await renderPage();

      expect(html).toContain('data-card="devices"');
      expect(SignedInDevicesCard.mock.calls[0]?.[0]).toMatchObject({
        sessionRef: 'session-ref-1',
        canSignIn: false,
        organizations: [],
      });
    } finally {
      consoleError.mockRestore();
    }
  });

  it('reads request headers before async session I/O', async () => {
    let phase: 'render' | 'after' = 'render';
    mockHeaders.mockImplementation(async () => {
      if (phase === 'after') throw new Error('headers() called during after()');
      return requestHeaders;
    });
    mockActiveSession.mockImplementation(async () => {
      phase = 'after';
      return activeSession() as never;
    });

    await renderPage();

    expect(mockHeaders).toHaveBeenCalledTimes(1);
    expect(mockGetAuth).toHaveBeenCalledWith({ requestHeaders });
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
    expect(html).not.toContain('data-card="devices"');
    expect(mockGetCardReference).not.toHaveBeenCalled();
    expect(mockLoadMemberships).not.toHaveBeenCalled();
    expect(mockPrefetchDevices).not.toHaveBeenCalled();
    expect(SignedInDevicesCard).not.toHaveBeenCalled();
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
    expect(mockGetCardReference).not.toHaveBeenCalled();
    expect(mockLoadMemberships).not.toHaveBeenCalled();
    expect(mockPrefetchDevices).not.toHaveBeenCalled();
    expect(SignedInDevicesCard).not.toHaveBeenCalled();
  });

  it('fails closed when the shell session is missing', async () => {
    mockActiveSession.mockResolvedValue(null);

    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).not.toContain('data-card="devices"');
    expect(mockGetAuth).not.toHaveBeenCalled();
    expect(mockGetCardReference).not.toHaveBeenCalled();
    expect(mockLoadMemberships).not.toHaveBeenCalled();
    expect(mockPrefetchDevices).not.toHaveBeenCalled();
    expect(SignedInDevicesCard).not.toHaveBeenCalled();
  });

  it('fails closed when the browser session belongs to another user', async () => {
    mockGetAuth.mockResolvedValue({
      user: shellUser('00000000-0000-4000-8000-000000000003'),
      browserSessionFamily: 'uts',
    } as never);

    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).not.toContain('data-card="devices"');
    expect(mockGetCardReference).not.toHaveBeenCalled();
    expect(mockLoadMemberships).not.toHaveBeenCalled();
    expect(mockPrefetchDevices).not.toHaveBeenCalled();
    expect(SignedInDevicesCard).not.toHaveBeenCalled();
  });

  it('fails closed when the browser session is not a UTS session', async () => {
    mockGetAuth.mockResolvedValue({
      user: USER,
      browserSessionFamily: undefined,
    } as never);

    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).not.toContain('data-card="devices"');
    expect(mockGetCardReference).not.toHaveBeenCalled();
    expect(mockLoadMemberships).not.toHaveBeenCalled();
    expect(mockPrefetchDevices).not.toHaveBeenCalled();
    expect(SignedInDevicesCard).not.toHaveBeenCalled();
  });

  it('fails closed when the card reference is not live', async () => {
    mockGetCardReference.mockResolvedValue(null);

    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).not.toContain('data-card="devices"');
    expect(mockLoadMemberships).not.toHaveBeenCalled();
    expect(mockPrefetchDevices).not.toHaveBeenCalled();
    expect(SignedInDevicesCard).not.toHaveBeenCalled();
  });
});
