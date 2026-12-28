import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as ActionsModule from './actions';
import type * as PageModule from './page';
import { shellUser } from '@/tests/helpers/shell-user.helper';

jest.mock('@/lib/app-shell/session', () => ({
  readActiveAppShellSession: jest.fn(),
}));
jest.mock('./actions', () => ({
  loadBillingEmail: jest.fn(),
}));
jest.mock('./billing-email-panel', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    BillingEmailPanel: ({ initialEmail }: { initialEmail: string }) =>
      ReactActual.createElement('output', {
        'data-panel': 'billing-email',
        'data-email': initialEmail,
      }),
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
const { loadBillingEmail } = jest.requireMock<typeof ActionsModule>('./actions');
const AppShellBillingEmailPage = jest.requireActual<typeof PageModule>('./page').default;

const mockActiveSession = jest.mocked(readActiveAppShellSession);
const mockLoadBillingEmail = jest.mocked(loadBillingEmail);

const previousReact = Reflect.get(globalThis, 'React');
Reflect.set(globalThis, 'React', React);

const USER_ID = '00000000-0000-4000-8000-000000000001';

function activeSession() {
  return {
    session: { userId: USER_ID, webSessionBinding: null, utsSessionId: 'uts-session' },
    user: shellUser(USER_ID),
  };
}

async function renderPage(): Promise<string> {
  return renderToStaticMarkup(await AppShellBillingEmailPage());
}

beforeEach(() => {
  jest.clearAllMocks();
  mockActiveSession.mockResolvedValue(activeSession() as never);
  mockLoadBillingEmail.mockResolvedValue({
    status: 'ok',
    email: 'owner-billing@example.com',
  });
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

describe('AppShellBillingEmailPage', () => {
  it('renders the billing email editor for an active shell session', async () => {
    const html = await renderPage();

    expect(html).toContain('data-panel="billing-email"');
    expect(html).toContain('data-email="owner-billing@example.com"');
    expect(html).toContain('Billing email');
    expect(mockActiveSession).toHaveBeenCalledTimes(1);
    expect(mockLoadBillingEmail).toHaveBeenCalledTimes(1);
  });

  it('fails closed without loading billing email when the shell session is missing', async () => {
    mockActiveSession.mockResolvedValue(null);

    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).toContain('Start again from the Kilo App');
    expect(mockLoadBillingEmail).not.toHaveBeenCalled();
  });

  it('fails closed when the action reports the shell session ended', async () => {
    mockLoadBillingEmail.mockResolvedValue({ status: 'unauthenticated' });

    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).not.toContain('data-panel="billing-email"');
  });
});
