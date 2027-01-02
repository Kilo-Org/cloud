import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as PageModule from './page';

jest.mock('@/lib/app-shell/session', () => ({
  requireAppShellUser: jest.fn(),
}));
jest.mock('@/lib/app-shell/guards', () => ({
  readSearchParam: (
    search: Record<string, string | string[] | undefined>,
    key: string
  ): string | undefined => {
    const value = search[key];
    return Array.isArray(value) ? value[0] : value;
  },
}));
jest.mock('@kilocode/web-shared/lib/auth/claude/config', () => ({
  CLAUDE_SIGN_IN_CLIENT_ID: 'client-id',
}));
jest.mock('@/components/profile/LoginMethodsWrapper', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    LoginMethodsWrapper: (props: {
      primaryEmail: string;
      callbackPath?: string;
      shell?: boolean;
    }) =>
      ReactActual.createElement('output', {
        'data-login-methods': 'true',
        'data-primary-email': props.primaryEmail,
        'data-callback-path': String(props.callbackPath),
        'data-shell': String(props.shell),
      }),
  };
});
jest.mock('../components/shell-outcome', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    ShellOutcome: ({ kind, title }: { kind: string; title: string }) =>
      ReactActual.createElement('output', { 'data-outcome': kind }, title),
  };
});

const previousReact = Reflect.get(globalThis, 'React');
Reflect.set(globalThis, 'React', React);

let AppShellConnectedAccountsPage!: typeof PageModule.default;

beforeAll(async () => {
  const { requireAppShellUser } = jest.requireMock<{
    requireAppShellUser: jest.Mock<() => Promise<unknown>>;
  }>('@/lib/app-shell/session');
  requireAppShellUser.mockResolvedValue({ google_user_email: 'user@example.com' });
  AppShellConnectedAccountsPage = jest.requireActual<typeof PageModule>('./page').default;
});

afterAll(() => {
  Reflect.set(globalThis, 'React', previousReact);
});

async function render(search: Record<string, string | string[] | undefined>) {
  const element = await AppShellConnectedAccountsPage({
    searchParams: Promise.resolve(search),
  });
  return renderToStaticMarkup(element);
}

describe('AppShellConnectedAccountsPage', () => {
  it('renders a success outcome for a canonical linked provider', async () => {
    const html = await render({ linked: 'github' });
    expect(html).toContain('data-outcome="success"');
    expect(html).toContain('Sign-in method linked');
  });

  it('gives error precedence over a valid linked provider', async () => {
    const html = await render({ linked: 'github', error: 'state_mismatch' });
    expect(html).toContain('data-outcome="failure"');
    expect(html).toContain('Sign-in method not linked');
  });

  it('does not render a success outcome for an unknown linked provider', async () => {
    const html = await render({ linked: 'not-a-provider' });
    expect(html).not.toContain('data-outcome="success"');
    expect(html).toContain('data-login-methods="true"');
  });

  it('does not render a success outcome for an empty linked value', async () => {
    const html = await render({ linked: '' });
    expect(html).not.toContain('data-outcome="success"');
    expect(html).toContain('data-login-methods="true"');
  });

  it('preserves the shell boundary contract for the login methods wrapper', async () => {
    const html = await render({});
    expect(html).toContain('data-callback-path="/app-shell/connected-accounts"');
    expect(html).toContain('data-shell="true"');
  });
});
