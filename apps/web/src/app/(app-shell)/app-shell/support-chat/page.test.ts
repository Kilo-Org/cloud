import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { createHmac } from 'node:crypto';
import { renderToStaticMarkup } from 'react-dom/server';
import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import type * as SecretModule from '@kilocode/web-shared/lib/server-secret';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as PageModule from './page';

jest.mock('@/lib/app-shell/session', () => ({
  requireAppShellUser: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  readServerSecret: jest.fn(),
}));
jest.mock('../components/support-chat-widget', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    SupportChatWidget: ({
      appId,
      email,
      name,
      emailHash,
    }: {
      appId: string;
      email: string;
      name: string;
      emailHash: string;
    }) =>
      ReactActual.createElement(
        'output',
        {
          'data-support-widget': 'ready',
          'data-app-id': appId,
          'data-email': email,
          'data-name': name,
          'data-email-hash': emailHash,
        },
        'Support chat'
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

const { requireAppShellUser } = jest.requireMock<typeof SessionModule>('@/lib/app-shell/session');
const { readServerSecret } = jest.requireMock<typeof SecretModule>(
  '@kilocode/web-shared/lib/server-secret'
);
const AppShellSupportChatPage = jest.requireActual<typeof PageModule>('./page').default;

const mockRequireUser = jest.mocked(requireAppShellUser);
const mockReadSecret = jest.mocked(readServerSecret);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const USER_EMAIL = 'support@example.com';
const USER = {
  id: USER_ID,
  google_user_email: USER_EMAIL,
  google_user_name: 'Support User',
  is_bot: false,
};
const SECRET = '00112233445566778899aabbccddeeff';

const previousReact = Reflect.get(globalThis, 'React');
const previousAppId = process.env.NEXT_PUBLIC_PYLON_APP_ID;
Reflect.set(globalThis, 'React', React);

beforeEach(() => {
  jest.clearAllMocks();
  process.env.NEXT_PUBLIC_PYLON_APP_ID = 'pylon-app';
  mockRequireUser.mockResolvedValue(USER as never);
  mockReadSecret.mockResolvedValue(SECRET);
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
  if (previousAppId === undefined) delete process.env.NEXT_PUBLIC_PYLON_APP_ID;
  else process.env.NEXT_PUBLIC_PYLON_APP_ID = previousAppId;
});

async function renderPage(): Promise<string> {
  return renderToStaticMarkup(await AppShellSupportChatPage());
}

describe('AppShellSupportChatPage', () => {
  it('renders the support widget with the server-minted Pylon identity', async () => {
    const html = await renderPage();
    const expectedHash = createHmac('sha256', Buffer.from(SECRET, 'hex'))
      .update(USER_EMAIL)
      .digest('hex');

    expect(html).toContain('data-support-widget="ready"');
    expect(html).toContain('data-app-id="pylon-app"');
    expect(html).toContain(`data-email="${USER_EMAIL}"`);
    expect(html).toContain('data-name="Support User"');
    expect(html).toContain(`data-email-hash="${expectedHash}"`);
    expect(mockReadSecret).toHaveBeenCalledWith('PYLON_IDENTITY_SECRET');
  });

  it('fails closed when the shell session is missing', async () => {
    mockRequireUser.mockResolvedValue(null);
    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).toContain('Start again from the Kilo App');
    expect(html).toContain(SUPPORT_EMAIL);
    expect(html).not.toContain('data-support-widget');
    expect(mockReadSecret).not.toHaveBeenCalled();
  });

  it('fails closed for a bot account without reading the secret', async () => {
    mockRequireUser.mockResolvedValue({ ...USER, is_bot: true } as never);
    const html = await renderPage();

    expect(html).toContain('data-outcome="failure"');
    expect(html).toContain('Live support chat unavailable');
    expect(html).toContain(SUPPORT_EMAIL);
    expect(html).not.toContain('data-support-widget');
    expect(mockReadSecret).not.toHaveBeenCalled();
  });

  it('fails closed when the Pylon app id is missing', async () => {
    delete process.env.NEXT_PUBLIC_PYLON_APP_ID;
    const html = await renderPage();

    expect(html).toContain('Live support chat unavailable');
    expect(html).toContain(SUPPORT_EMAIL);
    expect(html).not.toContain('data-support-widget');
    expect(mockReadSecret).not.toHaveBeenCalled();
  });

  it('fails closed when the identity secret is missing', async () => {
    mockReadSecret.mockResolvedValue('');
    const html = await renderPage();

    expect(html).toContain('Live support chat unavailable');
    expect(html).toContain(SUPPORT_EMAIL);
    expect(html).not.toContain('data-support-widget');
  });

  it('fails closed when the decoded secret has no bytes', async () => {
    mockReadSecret.mockResolvedValue('zz');
    const html = await renderPage();

    expect(html).toContain('Live support chat unavailable');
    expect(html).not.toContain('data-support-widget');
  });

  it('fails closed when the identity secret cannot be read', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      mockReadSecret.mockRejectedValue(new Error('secrets unavailable'));
      const html = await renderPage();

      expect(html).toContain('Live support chat unavailable');
      expect(html).toContain(SUPPORT_EMAIL);
      expect(html).not.toContain('data-support-widget');
      expect(consoleError).toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });
});
