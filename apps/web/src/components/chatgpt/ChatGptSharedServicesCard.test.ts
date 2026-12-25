// The client hooks and the dialog primitives are stubbed before the component
// module is loaded: @swc/jest emits the static imports first, so every render
// goes through the fresh-module helper below.
jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children, open }: { children: ReactNode; open?: boolean }) => (open ? children : null),
  DialogTrigger: 'button',
  DialogContent: ({ children }: { children: ReactNode }) => children,
  DialogHeader: ({ children }: { children: ReactNode }) => children,
  DialogTitle: ({ children }: { children: ReactNode }) => children,
  DialogDescription: ({ children }: { children: ReactNode }) => children,
  DialogFooter: ({ children }: { children: ReactNode }) => children,
}));

jest.mock('@kilocode/app-shared/organizations', () => {
  const actual = jest.requireActual(
    '@kilocode/app-shared/organizations'
  ) as typeof AppSharedOrganizations;
  return { ...actual, canManageOrganization: jest.fn(actual.canManageOrganization) };
});

import { describe, expect, it, jest } from '@jest/globals';
import type * as AppSharedOrganizations from '@kilocode/app-shared/organizations';
import type { ReactNode } from 'react';
import type { OpenAiChatGptStatus } from '@/lib/openai-chatgpt/status';
import { CHATGPT_USAGE_SETTINGS_URL } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/usage-limit';
import { ORGANIZATION_ROLES, canManageOrganization } from '@kilocode/app-shared/organizations';
import {
  canManageSharedServices,
  chatGptSharedServicesCardClearErrorPath,
  chatGptSharedServicesCardErrorCode,
  type ChatGptSharedServicesCardViewProps,
} from './ChatGptSharedServicesCard';

const CARD_TITLE = 'ChatGPT for shared services';
const CONNECT_LABEL = 'Connect an OpenAI account';
const USAGE_LINK_SUMMARY = 'View and manage your ChatGPT usage';
const CONNECTED_AT = '2026-09-16T00:00:00.000Z';

async function render(props: ChatGptSharedServicesCardViewProps): Promise<string> {
  jest.resetModules();
  const [card, react, server] = await Promise.all([
    import('./ChatGptSharedServicesCard'),
    import('react'),
    import('react-dom/server'),
  ]);
  return server.renderToStaticMarkup(
    react.createElement(card.ChatGptSharedServicesCardView, props)
  );
}

function connectedStatus(overrides: Partial<OpenAiChatGptStatus> = {}): OpenAiChatGptStatus {
  return {
    state: 'connected',
    email: 'shared@example.com',
    subject: 'subject-1',
    connectedAt: CONNECTED_AT,
    ...overrides,
  } as OpenAiChatGptStatus;
}

describe('ChatGptSharedServicesCard OAuth error query parameter', () => {
  it('reads only the shared-services parameter and ignores the personal or legacy one', () => {
    expect(
      chatGptSharedServicesCardErrorCode(
        new URLSearchParams('openai_shared_services_error=access_denied')
      )
    ).toBe('access_denied');
    expect(
      chatGptSharedServicesCardErrorCode(new URLSearchParams('openai_error=access_denied'))
    ).toBeNull();
  });

  it('clears only its own parameter and preserves unrelated query parameters', () => {
    expect(
      chatGptSharedServicesCardClearErrorPath(
        'org-1',
        new URLSearchParams(
          'openai_shared_services_error=access_denied&openai_error=other&tab=connection'
        )
      )
    ).toBe('/organizations/org-1/byok?openai_error=other&tab=connection');
    expect(
      chatGptSharedServicesCardClearErrorPath(
        'org-1',
        new URLSearchParams('openai_shared_services_error=access_denied')
      )
    ).toBe('/organizations/org-1/byok');
  });
});

describe('ChatGptSharedServicesCardView', () => {
  it('offers the connect action while no account is connected', async () => {
    const html = await render({ status: { state: 'disconnected' } });

    expect(html).toContain(CARD_TITLE);
    expect(html).toContain(CONNECT_LABEL);
    expect(html).toContain('a separate ChatGPT account for code review and other shared services');
    expect(html).not.toContain('bg-primary');
    expect(html).not.toContain(USAGE_LINK_SUMMARY);
  });

  it.each(['__proto__', 'constructor', 'toString', 'unknown'])(
    'shows the generic failure for the returned code %s',
    async authErrorCode => {
      const html = await render({ status: { state: 'disconnected' }, authErrorCode });

      expect(html).toContain('Try again');
      expect(html).not.toContain('function');
    }
  );

  it('names the connected account, its scope, the usage link and a disconnect action', async () => {
    const html = await render({ status: connectedStatus() });

    expect(html).toContain('Connected as shared@example.com');
    expect(html).toContain('It is not your own connection.');
    expect(html).toContain(USAGE_LINK_SUMMARY);
    expect(html).toContain(CHATGPT_USAGE_SETTINGS_URL);
    expect(html).toContain('Disconnect');
    expect(html).not.toContain(CONNECT_LABEL);
  });

  it('shows the Enabled switch beside the Connected badge while enabled', async () => {
    const html = await render({ status: connectedStatus({ enabled: true }) });

    expect(html).toContain('Enabled');
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('>Connected<');
    expect(html).not.toContain('Turned off');
  });

  it('shows the Turned off badge and note, with the switch off, when disabled', async () => {
    const html = await render({ status: connectedStatus({ enabled: false }) });

    expect(html).toContain('>Turned off<');
    expect(html).toContain('Shared services do not use this account until it is turned back on.');
    expect(html).toContain('Enabled');
    expect(html).toContain('aria-checked="false"');
    expect(html).not.toContain('>Connected<');
    expect(html).toContain('Disconnect');
  });

  it('does not show the switch for a failed connection', async () => {
    const html = await render({
      status: { state: 'error', errorMessage: 'Reconnect to continue.' },
    });

    expect(html).not.toContain('Enabled');
  });

  it('offers reconnect and disconnect for a failed connection', async () => {
    const html = await render({
      status: {
        state: 'error',
        errorMessage: 'Your ChatGPT connection has expired. Reconnect to continue.',
      },
    });

    expect(html).toContain('Your ChatGPT connection has expired. Reconnect to continue.');
    expect(html).toContain('Reconnect');
    expect(html).toContain('Disconnect');
  });

  it('shows the reconnect requirement when the connector account is gone', async () => {
    const html = await render({
      status: {
        state: 'reconnect_required',
        email: 'shared@example.com',
        subject: 'subject-1',
        connectedAt: CONNECTED_AT,
        errorMessage:
          'The account that connected the shared-services ChatGPT connection for this organization is no longer available. An organization owner or admin can reconnect it.',
      },
    });

    expect(html).toContain('Needs reconnect');
    expect(html).toContain(
      'The account that connected the shared-services ChatGPT connection for this organization is no longer available. An organization owner or admin can reconnect it.'
    );
    expect(html).toContain('Reconnect');
    expect(html).toContain('Disconnect');
    expect(html).not.toContain(USAGE_LINK_SUMMARY);
  });

  it('falls back to its own reconnect copy when the status carries no message', async () => {
    const html = await render({
      status: { state: 'reconnect_required', email: 'shared@example.com' },
    });

    expect(html).toContain('An organization owner or admin can reconnect it.');
    expect(html).not.toContain(
      'The shared services ChatGPT connection is not available. Reconnect to continue.'
    );
  });

  it('shows the usage-limit message for a current plan limit', async () => {
    const html = await render({
      status: connectedStatus({
        usageLimit: { reachedAt: '2026-09-16T13:00:00.000Z', resetsAt: null, code: null },
      }),
    });

    expect(html).toContain('ChatGPT usage limit reached');
    expect(html).toContain('Review your usage settings in ChatGPT.');
    expect(html).toContain('Buy Kilo credits instead');
  });

  it('hides the usage-limit message once it is dismissed', async () => {
    const html = await render({
      status: connectedStatus({
        usageLimit: { reachedAt: '2026-09-16T13:00:00.000Z', resetsAt: null, code: null },
      }),
      isUsageLimitDismissed: true,
    });

    expect(html).not.toContain('ChatGPT usage limit reached');
  });

  it('reports a load failure with a retry', async () => {
    const html = await render({ status: undefined, hasLoadError: true });

    // The apostrophe is HTML-escaped in the markup, so the stable part is asserted.
    expect(html).toContain('load the shared services connection. Try again.');
    expect(html).toContain('Try again');
  });

  it('reports the live connection when a declined attempt is returned late', async () => {
    const html = await render({
      status: connectedStatus(),
      authErrorCode: 'access_denied',
    });

    expect(html).not.toContain('data-slot="alert"');
    expect(html).toContain('Connected as shared@example.com');
    expect(html).toContain('Disconnect');
    expect(html).not.toContain('ChatGPT was not connected');
  });

  it('renders a returned authorization error as a destructive alert with the specific declined copy', async () => {
    const html = await render({
      status: { state: 'disconnected' },
      authErrorCode: 'access_denied',
    });

    expect(html).toContain('data-slot="alert"');
    expect(html).toContain('ChatGPT was not connected. Try again.');
    expect(html.match(/>Try again</g)).toHaveLength(1);
  });

  it('names the expired linking session for a returned TURNSTILE_REQUIRED code', async () => {
    const html = await render({
      status: { state: 'disconnected' },
      authErrorCode: 'TURNSTILE_REQUIRED',
    });

    expect(html).toContain('ChatGPT was not connected in time. Try again.');
  });

  it('keeps the stored reconnect and disconnect actions beside a returned authorization error', async () => {
    const html = await render({
      status: {
        state: 'reconnect_required',
        email: 'shared@example.com',
        subject: 'subject-1',
        connectedAt: CONNECTED_AT,
      },
      authErrorCode: 'access_denied',
    });

    expect(html).toContain('data-slot="alert"');
    expect(html).toContain('ChatGPT was not connected. Try again.');
    expect(html).toContain('Needs reconnect');
    expect(html).toContain('Reconnect');
    expect(html).toContain('Disconnect');
  });

  it('prioritizes a failed disconnect over a returned authorization error', async () => {
    const html = await render({
      status: connectedStatus(),
      hasDisconnectError: true,
      authErrorCode: 'access_denied',
    });

    expect(html).toContain('disconnect the shared services connection. Try again.');
    expect(html).not.toContain('ChatGPT was not connected');
    expect(html).not.toContain('data-slot="alert"');
  });
});

describe('canManageSharedServices', () => {
  it('matches the canonical organization-management role rule', () => {
    for (const role of ORGANIZATION_ROLES) {
      expect(canManageSharedServices(role)).toBe(canManageOrganization(role));
    }
    expect(canManageSharedServices(undefined)).toBe(canManageOrganization(undefined));
    expect(canManageSharedServices('unknown')).toBe(false);
  });

  it('follows the canonical organization-management role rule when it changes', async () => {
    jest.resetModules();
    const organizations = await import('@kilocode/app-shared/organizations');
    const canManage = jest.mocked(organizations.canManageOrganization);
    canManage.mockReturnValueOnce(true);
    const card = await import('./ChatGptSharedServicesCard');

    expect(card.canManageSharedServices('member')).toBe(true);
    expect(canManage).toHaveBeenCalledWith('member');
  });
});
