import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import { TRPCError } from '@trpc/server';
import { AuthContextError } from '@kilocode/web-shared/lib/trpc/transport';

const mockGetUserFromAuthOrRedirect = jest.fn();
const mockCreateTRPCContext = jest.fn();
const mockResolveCliSessionResumeTarget = jest.fn();
const mockRedirect = jest.fn((url: string): never => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: mockGetUserFromAuthOrRedirect,
}));

jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));

jest.mock('@/routers/cli-sessions-v2-router', () => ({
  resolveCliSessionResumeTarget: mockResolveCliSessionResumeTarget,
}));

jest.mock('next/navigation', () => ({
  redirect: mockRedirect,
}));

jest.mock('@/components/cloud-agent-next/LegacySessionViewer', () => ({
  LegacySessionViewer: ({ sessionId }: { sessionId: string }) =>
    React.createElement('div', { 'data-testid': 'legacy-viewer' }, sessionId),
}));

jest.mock('@/app/(app)/cloud/(agent)/sessions/[sessionId]/SessionResumeGate', () => ({
  SessionResumeGate: ({
    sessionId,
    anchorMessageId,
    initialFailed,
  }: {
    sessionId: string;
    anchorMessageId: string | null;
    initialFailed?: boolean;
  }) =>
    React.createElement('div', {
      'data-testid': 'resume-gate',
      'data-session-id': sessionId,
      'data-anchor': anchorMessageId,
      'data-initial-failed': String(initialFailed === true),
    }),
}));

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) =>
    React.createElement('a', { href }, children),
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => React.createElement('button', { onClick, disabled }, children),
}));

type PageProps = {
  params: Promise<{ sessionId: string }>;
  searchParams: Promise<{ at?: string }>;
};

const SESSION_ID = 'ses_123';
const ANCHOR = 'msg_9';

async function loadPage() {
  return (await import('@/app/(app)/cloud/(agent)/sessions/[sessionId]/page')).default;
}

function props(sessionId = SESSION_ID, at: string | undefined = ANCHOR): PageProps {
  return {
    params: Promise.resolve({ sessionId }),
    searchParams: Promise.resolve(at === undefined ? {} : { at }),
  };
}

function renderPageElement(element: React.ReactElement): string {
  return renderToStaticMarkup(element);
}

describe('SessionResumePage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserFromAuthOrRedirect.mockResolvedValue({ id: 'user-1' });
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
    mockResolveCliSessionResumeTarget.mockResolvedValue({
      session_id: SESSION_ID,
      organization_id: null,
    });
  });

  it('preserves the encoded at anchor in the signed-out callback before resolving', async () => {
    mockGetUserFromAuthOrRedirect.mockRejectedValue(new Error('NEXT_REDIRECT'));
    const SessionResumePage = await loadPage();

    await expect(SessionResumePage(props())).rejects.toThrow('NEXT_REDIRECT');

    expect(mockGetUserFromAuthOrRedirect).toHaveBeenCalledWith(
      '/users/sign_in?callbackPath=%2Fcloud%2Fsessions%2Fses_123%3Fat%3Dmsg_9'
    );
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockResolveCliSessionResumeTarget).not.toHaveBeenCalled();
  });

  it('renders the legacy viewer without resolving a target for legacy session ids', async () => {
    const SessionResumePage = await loadPage();
    const html = renderPageElement(await SessionResumePage(props('legacy-session-id', undefined)));

    expect(html).toContain('data-testid="legacy-viewer"');
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockResolveCliSessionResumeTarget).not.toHaveBeenCalled();
  });

  it('redirects a personal session server-side with the anchor preserved', async () => {
    const SessionResumePage = await loadPage();

    await expect(SessionResumePage(props())).rejects.toThrow(
      'NEXT_REDIRECT:/cloud/chat?sessionId=ses_123&at=msg_9'
    );
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockResolveCliSessionResumeTarget).toHaveBeenCalledWith(
      { user: { id: 'user-1' } },
      SESSION_ID
    );
  });

  it('redirects an organization session to its organization chat', async () => {
    mockResolveCliSessionResumeTarget.mockResolvedValue({
      session_id: SESSION_ID,
      organization_id: 'org-456',
    });
    const SessionResumePage = await loadPage();

    await expect(SessionResumePage(props())).rejects.toThrow(
      'NEXT_REDIRECT:/organizations/org-456/cloud/chat?sessionId=ses_123&at=msg_9'
    );
  });

  it('renders the refusal panel server-side for terminal denials without the gate', async () => {
    const SessionResumePage = await loadPage();
    for (const [code, heading] of [
      ['NOT_FOUND', 'Not found'],
      ['UNAUTHORIZED', 'Access denied'],
      ['FORBIDDEN', 'Access denied'],
    ] as const) {
      mockResolveCliSessionResumeTarget.mockRejectedValueOnce(
        new TRPCError({ code, message: 'denied' })
      );
      const html = renderPageElement(await SessionResumePage(props()));
      const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);

      expect(document.querySelector('h1')?.textContent).toBe(heading);
      expect(document.querySelector('a')?.getAttribute('href')).toBe('/cloud/sessions');
      expect(document.querySelector('[data-testid="resume-gate"]')).toBeNull();
      expect(mockRedirect).not.toHaveBeenCalled();
    }
  });

  it('redirects to sign-in when the context auth expired', async () => {
    mockResolveCliSessionResumeTarget.mockRejectedValue(
      new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'auth context expired',
        cause: new AuthContextError(),
      })
    );
    const SessionResumePage = await loadPage();

    await expect(SessionResumePage(props())).rejects.toThrow(
      'NEXT_REDIRECT:/users/sign_in?callbackPath=%2Fcloud%2Fsessions%2Fses_123%3Fat%3Dmsg_9'
    );
  });

  it('falls back to the retry gate with initialFailed on transient server errors', async () => {
    mockResolveCliSessionResumeTarget.mockRejectedValue(
      new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Session Sync timed out' })
    );
    const SessionResumePage = await loadPage();
    const html = renderPageElement(await SessionResumePage(props()));
    const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    const gate = document.querySelector('[data-testid="resume-gate"]');

    expect(gate).not.toBeNull();
    expect(gate?.getAttribute('data-initial-failed')).toBe('true');
    expect(gate?.getAttribute('data-anchor')).toBe(ANCHOR);
    expect(mockRedirect).not.toHaveBeenCalled();
  });
});
