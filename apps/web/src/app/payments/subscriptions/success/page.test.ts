import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TRPCError } from '@trpc/server';

const mockGetServerComponentUserOrRedirect = jest.fn<() => Promise<unknown>>();
const mockRedirect = jest.fn<(url: string) => void>();
const mockCreateTRPCContext = jest.fn<(opts: { resolvedAuth: unknown }) => Promise<unknown>>();
const mockGetByStripeSessionId =
  jest.fn<(input: { organizationId: string; sessionId: string }) => Promise<{ status: string }>>();
const mockCreateCaller = jest.fn<
  (context: unknown) => {
    getByStripeSessionId: typeof mockGetByStripeSessionId;
  }
>();

class RedirectSignal extends Error {
  constructor(readonly url: string) {
    super(`NEXT_REDIRECT:${url}`);
  }
}

jest.mock('next/navigation', () => ({
  redirect: (url: string) => {
    mockRedirect(url);
    throw new RedirectSignal(url);
  },
}));
jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentUserOrRedirect: mockGetServerComponentUserOrRedirect,
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));
jest.mock('@/routers/organizations/organization-subscription-router', () => ({
  organizationsSubscriptionRouter: { createCaller: mockCreateCaller },
}));
jest.mock('@/components/payment/StripeSessionStatusChecker', () => ({
  StripeSessionStatusChecker: ({
    organizationId,
    sessionId,
  }: {
    organizationId: string;
    sessionId: string;
  }) => React.createElement('div', { 'data-checker': `${organizationId}:${sessionId}` }),
}));

const pagePromise = import('./page');

const organizationId = '00000000-0000-4000-8000-00000000000a';
const sessionId = 'cs_test_1';
const resolvedAuth = { user: { id: 'user-1' }, authFailedResponse: null };

async function renderPage(overrides: Record<string, string> = {}) {
  const { default: Page } = await pagePromise;
  return Page({
    searchParams: Promise.resolve({
      subscription_session_id: sessionId,
      organizationId,
      ...overrides,
    }),
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGetServerComponentUserOrRedirect.mockResolvedValue({
    auth: resolvedAuth,
    user: { id: 'user-1' },
  });
  mockCreateTRPCContext.mockResolvedValue({ context: true });
  mockCreateCaller.mockReturnValue({ getByStripeSessionId: mockGetByStripeSessionId });
  mockGetByStripeSessionId.mockResolvedValue({ status: 'paid' });
});

describe('SubscriptionSuccessPage', () => {
  test('resolves auth once and redirects on a verified checkout', async () => {
    await expect(renderPage()).rejects.toBeInstanceOf(RedirectSignal);

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledTimes(1);
    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith();
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth });
    expect(mockCreateCaller).toHaveBeenCalledWith({ context: true });
    expect(mockGetByStripeSessionId).toHaveBeenCalledWith({ organizationId, sessionId });
    expect(mockRedirect).toHaveBeenCalledTimes(1);
    expect(mockRedirect).toHaveBeenCalledWith(`/organizations/${organizationId}`);
  });

  test.each(['NOT_FOUND', 'UNAUTHORIZED', 'FORBIDDEN', 'BAD_REQUEST'])(
    'redirects to the organization on terminal %s',
    async code => {
      mockGetByStripeSessionId.mockRejectedValue(
        new TRPCError({
          code: code as ConstructorParameters<typeof TRPCError>[0]['code'],
          message: code,
        })
      );

      await expect(renderPage()).rejects.toBeInstanceOf(RedirectSignal);

      expect(mockRedirect).toHaveBeenCalledWith(`/organizations/${organizationId}`);
    }
  );

  test.each([
    'TIMEOUT',
    'TOO_MANY_REQUESTS',
    'INTERNAL_SERVER_ERROR',
    'BAD_GATEWAY',
    'SERVICE_UNAVAILABLE',
    'GATEWAY_TIMEOUT',
  ])('keeps the client retry surface on transient %s', async code => {
    mockGetByStripeSessionId.mockRejectedValue(
      new TRPCError({
        code: code as ConstructorParameters<typeof TRPCError>[0]['code'],
        message: code,
      })
    );

    const element = await renderPage();

    expect(mockRedirect).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(element)).toContain(`${organizationId}:${sessionId}`);
  });

  test('redirects to the safe organization list for an invalid organizationId', async () => {
    await expect(renderPage({ organizationId: '../settings' })).rejects.toBeInstanceOf(
      RedirectSignal
    );

    expect(mockRedirect).toHaveBeenCalledTimes(1);
    expect(mockRedirect).toHaveBeenCalledWith('/organizations');
    expect(mockGetByStripeSessionId).not.toHaveBeenCalled();
  });

  test('rejects a non-RFC UUID organizationId before looking up the session', async () => {
    await expect(
      renderPage({ organizationId: '00000000-0000-0000-0000-000000000001' })
    ).rejects.toBeInstanceOf(RedirectSignal);

    expect(mockRedirect).toHaveBeenCalledTimes(1);
    expect(mockRedirect).toHaveBeenCalledWith('/organizations');
    expect(mockGetByStripeSessionId).not.toHaveBeenCalled();
  });

  test('canonicalizes an uppercase organizationId before lookup and redirect', async () => {
    const uppercaseOrganizationId = organizationId.toUpperCase();
    expect(uppercaseOrganizationId).not.toBe(organizationId);

    await expect(renderPage({ organizationId: uppercaseOrganizationId })).rejects.toBeInstanceOf(
      RedirectSignal
    );

    expect(mockGetByStripeSessionId).toHaveBeenCalledWith({ organizationId, sessionId });
    expect(mockRedirect).toHaveBeenCalledWith(`/organizations/${organizationId}`);
  });

  test('keeps the client retry surface on a non-tRPC transport failure', async () => {
    mockGetByStripeSessionId.mockRejectedValue(new Error('Stripe connection reset'));

    const element = await renderPage();

    expect(mockRedirect).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(element)).toContain(`${organizationId}:${sessionId}`);
  });

  test('keeps the client retry surface when context creation fails with a non-tRPC error', async () => {
    mockCreateTRPCContext.mockRejectedValue(new Error('Database connection reset'));

    const element = await renderPage();

    expect(mockRedirect).not.toHaveBeenCalled();
    expect(mockCreateCaller).not.toHaveBeenCalled();
    expect(mockGetByStripeSessionId).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(element)).toContain(`${organizationId}:${sessionId}`);
  });
});
