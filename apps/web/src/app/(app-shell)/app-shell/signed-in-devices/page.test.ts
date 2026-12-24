import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as CredentialManagementModule from '@kilocode/web-shared/lib/uts-bff/credential-management';
import type * as MembershipModule from '@kilocode/web-shared/lib/organizations/effective-membership';
import type * as PageModule from './page';
import { shellUser } from '@/tests/helpers/shell-user.helper';

jest.mock('@/lib/app-shell/session', () => ({
  readActiveAppShellSession: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/credential-management', () => ({
  getCredentialCardReference: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/effective-membership', () => ({
  loadEffectiveMembershipNames: jest.fn(),
}));
jest.mock('@/components/auth/SignedInDevicesCard', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    SignedInDevicesCard: jest.fn((_props: Record<string, unknown>) =>
      ReactActual.createElement('output', { 'data-card': 'devices' })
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
const { getCredentialCardReference } = jest.requireMock<typeof CredentialManagementModule>(
  '@kilocode/web-shared/lib/uts-bff/credential-management'
);
const { loadEffectiveMembershipNames } = jest.requireMock<typeof MembershipModule>(
  '@kilocode/web-shared/lib/organizations/effective-membership'
);
const { SignedInDevicesCard } = jest.requireMock<{
  SignedInDevicesCard: jest.Mock;
}>('@/components/auth/SignedInDevicesCard');
const AppShellSignedInDevicesPage = jest.requireActual<typeof PageModule>('./page').default;

const mockActiveSession = jest.mocked(readActiveAppShellSession);
const mockCardReference = jest.mocked(getCredentialCardReference);
const mockMemberships = jest.mocked(loadEffectiveMembershipNames);

const previousReact = Reflect.get(globalThis, 'React');
Reflect.set(globalThis, 'React', React);

function activeSession(utsSessionId: string | null) {
  return {
    session: { userId: 'user-1', webSessionBinding: null, utsSessionId },
    user: shellUser('user-1'),
  };
}

function renderPage() {
  return AppShellSignedInDevicesPage();
}

beforeEach(() => {
  mockActiveSession.mockReset();
  mockCardReference.mockReset();
  mockMemberships.mockReset();
  SignedInDevicesCard.mockClear();
  mockActiveSession.mockResolvedValue(activeSession('uts-session-1'));
  mockCardReference.mockResolvedValue('browser-ref');
  mockMemberships.mockResolvedValue([{ organizationId: 'org-1', name: 'Acme', role: 'owner' }]);
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

describe('AppShellSignedInDevicesPage', () => {
  it('fails closed without a shell session', async () => {
    mockActiveSession.mockResolvedValue(null);

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('Start again from the Kilo App');
    expect(mockCardReference).not.toHaveBeenCalled();
    expect(mockMemberships).not.toHaveBeenCalled();
    expect(SignedInDevicesCard).not.toHaveBeenCalled();
  });

  it('fails closed when the shell session is not bound to a UTS session', async () => {
    mockActiveSession.mockResolvedValue(activeSession(null));

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('Start again from the Kilo App');
    expect(mockCardReference).not.toHaveBeenCalled();
    expect(mockMemberships).not.toHaveBeenCalled();
    expect(SignedInDevicesCard).not.toHaveBeenCalled();
  });

  it('fails closed when the browser credential reference is unavailable', async () => {
    mockCardReference.mockResolvedValue(null);

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('Start again from the Kilo App');
    expect(mockCardReference).toHaveBeenCalledWith('user-1');
    expect(mockMemberships).not.toHaveBeenCalled();
    expect(SignedInDevicesCard).not.toHaveBeenCalled();
  });

  it('renders the devices card without a sign-in escape and with organization names', async () => {
    mockMemberships.mockResolvedValue([
      { organizationId: 'org-1', name: 'Acme', role: 'owner' },
      { organizationId: 'org-2', name: '', role: 'member' },
    ]);

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('data-card="devices"');
    expect(mockCardReference).toHaveBeenCalledWith('user-1');
    expect(SignedInDevicesCard.mock.calls[0]?.[0]).toMatchObject({
      sessionRef: 'browser-ref',
      canSignIn: false,
      organizations: [
        { id: 'org-1', name: 'Acme' },
        { id: 'org-2', name: 'org-2' },
      ],
    });
  });

  it('keeps the devices card available when organization names cannot be loaded', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockMemberships.mockRejectedValue(new Error('unavailable'));

    const html = renderToStaticMarkup(await renderPage());

    expect(html).toContain('data-card="devices"');
    expect(SignedInDevicesCard.mock.calls[0]?.[0]).toMatchObject({
      sessionRef: 'browser-ref',
      canSignIn: false,
      organizations: [],
    });
    consoleError.mockRestore();
  });
});
