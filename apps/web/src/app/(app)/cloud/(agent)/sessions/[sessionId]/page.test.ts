import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockGetServerComponentUserOrRedirect =
  jest.fn<
    (redirect?: string) => Promise<{ auth: Record<string, unknown>; user: Record<string, unknown> }>
  >();
const mockRedirect = jest.fn();
const mockRouterReplace = jest.fn();
const mockCreateTRPCContext =
  jest.fn<(opts?: Record<string, unknown>) => Promise<Record<string, unknown>>>();
const mockGetSession = jest.fn<(input: { session_id: string }) => Promise<unknown>>();
const mockGetResumeTarget = jest.fn<(input: { session_id: string }) => Promise<unknown>>();
const mockCreateCaller = jest.fn<
  (context: unknown) => {
    get: typeof mockGetSession;
    getResumeTarget: typeof mockGetResumeTarget;
  }
>();
const mockQueryOptions =
  jest.fn<
    (
      input: { session_id: string },
      options?: { retry?: (failureCount: number, error: unknown) => boolean }
    ) => { queryKey: unknown[]; queryFn: () => Promise<unknown> }
  >();
const mockUseQuery = jest.fn<
  () => {
    data?: unknown;
    error?: unknown;
    isLoading: boolean;
    isFetching: boolean;
    refetch: () => Promise<unknown>;
  }
>();

jest.mock('next/navigation', () => ({
  redirect: mockRedirect,
  useRouter: () => ({ replace: mockRouterReplace }),
}));

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children?: React.ReactNode }) =>
    React.createElement('a', { href }, children),
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('span', null, children),
}));

jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentUserOrRedirect: mockGetServerComponentUserOrRedirect,
}));

jest.mock('@/components/cloud-agent-next/LegacySessionViewer', () => ({
  LegacySessionViewer: ({ sessionId }: { sessionId: string }) =>
    React.createElement('div', { 'data-legacy-session': sessionId }),
}));

jest.mock('@/routers/cli-sessions-v2-router', () => ({
  cliSessionsV2Router: { createCaller: mockCreateCaller },
}));

jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    cliSessionsV2: {
      getResumeTarget: {
        queryOptions: mockQueryOptions,
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: mockUseQuery,
}));

function errorWithCode(code: string, extraData: Record<string, unknown> = {}) {
  return new TRPCError({
    code: code as ConstructorParameters<typeof TRPCError>[0]['code'],
    message: code,
    ...(Object.keys(extraData).length > 0 ? { cause: extraData } : {}),
  });
}

function withErrorData(error: TRPCError, data: Record<string, unknown>) {
  Object.defineProperty(error, 'data', {
    value: { code: error.code, ...data },
    configurable: true,
  });
  return error;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGetServerComponentUserOrRedirect.mockResolvedValue({
    auth: { user: { id: 'user-1' } },
    user: { id: 'user-1' },
  });
  mockCreateTRPCContext.mockResolvedValue({ ctx: true });
  mockCreateCaller.mockReturnValue({ get: mockGetSession, getResumeTarget: mockGetResumeTarget });
  mockQueryOptions.mockReturnValue({ queryKey: ['session'], queryFn: async () => null });
  mockUseQuery.mockReturnValue({
    data: undefined,
    error: undefined,
    isLoading: false,
    isFetching: false,
    refetch: jest.fn<() => Promise<unknown>>(),
  });
});

describe('SessionResumePage', () => {
  it('keeps the session and anchor in the sign-in callback when signed out', async () => {
    mockGetServerComponentUserOrRedirect.mockRejectedValue(new Error('NEXT_REDIRECT'));
    const { default: SessionResumePage } = await import('./page');

    await expect(
      SessionResumePage({
        params: Promise.resolve({ sessionId: 'ses_1' }),
        searchParams: Promise.resolve({ at: 'msg_2' }),
      })
    ).rejects.toThrow('NEXT_REDIRECT');

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith(
      '/users/sign_in?callbackPath=%2Fcloud%2Fsessions%2Fses_1%3Fat%3Dmsg_2'
    );
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockGetSession).not.toHaveBeenCalled();
    expect(mockGetResumeTarget).not.toHaveBeenCalled();
  });

  it('renders the legacy viewer without resolving non-ses sessions', async () => {
    const { default: SessionResumePage } = await import('./page');

    const element = await SessionResumePage({
      params: Promise.resolve({ sessionId: 'legacy-1' }),
      searchParams: Promise.resolve({}),
    });

    expect(renderToStaticMarkup(element)).toContain('data-legacy-session="legacy-1"');
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockGetSession).not.toHaveBeenCalled();
    expect(mockGetResumeTarget).not.toHaveBeenCalled();
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  it('redirects accessible sessions server-side and preserves the anchor', async () => {
    mockGetResumeTarget.mockResolvedValue({
      session_id: 'ses_1',
      organization_id: null,
    });
    const { default: SessionResumePage } = await import('./page');

    await SessionResumePage({
      params: Promise.resolve({ sessionId: 'ses_1' }),
      searchParams: Promise.resolve({ at: 'msg_2' }),
    });

    expect(mockCreateTRPCContext).toHaveBeenCalledWith({
      resolvedAuth: { user: { id: 'user-1' } },
    });
    expect(mockCreateCaller).toHaveBeenCalledWith({ ctx: true });
    expect(mockGetResumeTarget).toHaveBeenCalledWith({ session_id: 'ses_1' });
    expect(mockGetSession).not.toHaveBeenCalled();
    expect(mockRedirect).toHaveBeenCalledWith('/cloud/chat?sessionId=ses_1&at=msg_2');
  });

  it('redirects organization sessions to their organization chat', async () => {
    mockGetResumeTarget.mockResolvedValue({
      session_id: 'ses_org',
      organization_id: 'org-9',
    });
    const { default: SessionResumePage } = await import('./page');

    await SessionResumePage({
      params: Promise.resolve({ sessionId: 'ses_org' }),
      searchParams: Promise.resolve({}),
    });

    expect(mockRedirect).toHaveBeenCalledWith('/organizations/org-9/cloud/chat?sessionId=ses_org');
  });

  it('renders the Not found refusal directly for NOT_FOUND', async () => {
    mockGetResumeTarget.mockRejectedValue(errorWithCode('NOT_FOUND'));
    const { default: SessionResumePage } = await import('./page');

    const element = await SessionResumePage({
      params: Promise.resolve({ sessionId: 'ses_missing' }),
      searchParams: Promise.resolve({}),
    });
    const html = renderToStaticMarkup(element);

    expect(html).toContain('Not found');
    expect(html).toContain('This item may have been removed or is no longer available.');
    expect(html).toContain('href="/cloud/sessions"');
    expect(mockRedirect).not.toHaveBeenCalled();
    expect(mockQueryOptions).not.toHaveBeenCalled();
  });

  it('renders the Access denied refusal directly for UNAUTHORIZED', async () => {
    mockGetResumeTarget.mockRejectedValue(withErrorData(errorWithCode('UNAUTHORIZED'), {}));
    const { default: SessionResumePage } = await import('./page');

    const element = await SessionResumePage({
      params: Promise.resolve({ sessionId: 'ses_other' }),
      searchParams: Promise.resolve({}),
    });
    const html = renderToStaticMarkup(element);

    expect(html).toContain('Access denied');
    expect(html).toContain('You don&#x27;t have permission to view this.');
    expect(html).toContain('href="/cloud/sessions"');
    expect(mockRedirect).not.toHaveBeenCalled();
    expect(mockQueryOptions).not.toHaveBeenCalled();
  });

  it('falls back to the client gate on transient server errors', async () => {
    mockGetResumeTarget.mockRejectedValue(errorWithCode('INTERNAL_SERVER_ERROR'));
    const { default: SessionResumePage } = await import('./page');
    const { SessionResumeGate } = await import('./SessionResumeGate');

    const element = await SessionResumePage({
      params: Promise.resolve({ sessionId: 'ses_1' }),
      searchParams: Promise.resolve({ at: 'msg_2' }),
    });

    expect(React.isValidElement(element)).toBe(true);
    expect((element as React.ReactElement).type).toBe(SessionResumeGate);
    expect((element as React.ReactElement<{ anchorMessageId: string }>).props.anchorMessageId).toBe(
      'msg_2'
    );
    expect(mockRedirect).not.toHaveBeenCalled();
  });
});

describe('SessionResumeGate retry policy', () => {
  let retry: ((failureCount: number, error: unknown) => boolean) | undefined;

  beforeEach(async () => {
    retry = undefined;
    mockQueryOptions.mockImplementation((_input, options) => {
      retry = options?.retry;
      return { queryKey: ['session'], queryFn: async () => null };
    });
    const { SessionResumeGate } = await import('./SessionResumeGate');
    renderToStaticMarkup(
      React.createElement(SessionResumeGate, { sessionId: 'ses_1', anchorMessageId: null })
    );
  });

  it('does not retry terminal refusal codes', () => {
    expect(retry?.(0, withErrorData(errorWithCode('NOT_FOUND'), {}))).toBe(false);
    expect(retry?.(0, withErrorData(errorWithCode('UNAUTHORIZED'), {}))).toBe(false);
    expect(retry?.(0, withErrorData(errorWithCode('FORBIDDEN'), {}))).toBe(false);
  });

  it('does not retry expired sign-in errors', () => {
    const error = withErrorData(errorWithCode('UNAUTHORIZED'), { authRequired: true });
    expect(retry?.(0, error)).toBe(false);
  });

  it('retries transient failures up to three times', () => {
    expect(retry?.(0, withErrorData(errorWithCode('INTERNAL_SERVER_ERROR'), {}))).toBe(true);
    expect(retry?.(2, withErrorData(errorWithCode('INTERNAL_SERVER_ERROR'), {}))).toBe(true);
    expect(retry?.(3, withErrorData(errorWithCode('INTERNAL_SERVER_ERROR'), {}))).toBe(false);
  });
});

export {};
