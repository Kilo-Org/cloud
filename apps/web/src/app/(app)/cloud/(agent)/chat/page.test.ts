const mockHeaders = jest.fn(async () => new Headers({ 'x-test': '1' }));
const mockGetUserFromAuth = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockUserOrRedirect = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockCreateTRPCContextFromAuth = jest.fn<(...args: unknown[]) => unknown>();
const mockCreateTRPCContext = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockRedirectToSessionScope = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockReadKnownModels = jest.fn<(...args: unknown[]) => Promise<unknown[]>>(async () => []);
const mockPrefetchedCloudChat = jest.fn((props: { children: unknown }) => props.children);

jest.mock('next/headers', () => ({ headers: () => mockHeaders() }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: (...args: unknown[]) => mockGetUserFromAuth(...args),
  userOrRedirect: (...args: unknown[]) => mockUserOrRedirect(...args),
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContextFromAuth: (...args: unknown[]) => mockCreateTRPCContextFromAuth(...args),
  createTRPCContext: (...args: unknown[]) => mockCreateTRPCContext(...args),
}));
jest.mock('@/components/cloud-agent-next/server/redirect-to-session-scope', () => ({
  redirectToSessionScope: (...args: unknown[]) => mockRedirectToSessionScope(...args),
}));
jest.mock('@/components/cloud-agent-next/server/PrefetchedCloudChat', () => ({
  PrefetchedCloudChat: (props: { children: unknown }) => mockPrefetchedCloudChat(props),
}));
jest.mock('@/components/cloud-agent-next/server/read-known-models', () => ({
  readKnownModels: (...args: unknown[]) => mockReadKnownModels(...args),
}));
jest.mock('./CloudChatPageWrapperNext', () => ({
  CloudChatPageWrapperNext: () => null,
}));
jest.mock('@/components/cloud-agent-next/LegacySessionViewer', () => ({
  LegacySessionViewer: () => null,
}));

import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type PersonalCloudChatPageComponent from './page';

const previousReact = Reflect.get(globalThis, 'React');
const user = { id: 'oauth/test' };
let PersonalCloudChatPage: typeof PersonalCloudChatPageComponent;

beforeAll(async () => {
  Reflect.set(globalThis, 'React', React);
  ({ default: PersonalCloudChatPage } = await import('./page'));
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

beforeEach(() => {
  mockHeaders.mockClear();
  mockGetUserFromAuth.mockReset();
  mockUserOrRedirect.mockReset();
  mockCreateTRPCContextFromAuth.mockReset();
  mockCreateTRPCContext.mockReset();
  mockRedirectToSessionScope.mockReset();
  mockReadKnownModels.mockClear();
  mockPrefetchedCloudChat.mockClear();

  mockGetUserFromAuth.mockResolvedValue({ user });
  mockUserOrRedirect.mockResolvedValue(user);
  mockCreateTRPCContextFromAuth.mockReturnValue({ user });
});

describe('PersonalCloudChatPage', () => {
  it('authenticates once and passes the built context and loaded session row to prefetch', async () => {
    const requestHeaders = await mockHeaders();
    const auth = { user };
    const context = { user };
    const sessionRow = {
      session: { session_id: 'ses_12345678901234567890123456', kilo_user_id: user.id },
    };
    mockGetUserFromAuth.mockResolvedValue(auth);
    mockCreateTRPCContextFromAuth.mockReturnValue(context);
    mockRedirectToSessionScope.mockResolvedValue(sessionRow);

    const element = await PersonalCloudChatPage({
      searchParams: Promise.resolve({ sessionId: 'ses_12345678901234567890123456', at: 'msg_1' }),
    });
    renderToStaticMarkup(element);

    expect(mockGetUserFromAuth).toHaveBeenCalledTimes(1);
    expect(mockGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      DANGEROUS_allowBlockedUsers: true,
      requestHeaders,
    });
    expect(mockUserOrRedirect).toHaveBeenCalledWith(
      auth,
      '/users/sign_in?callbackPath=/cloud/chat',
      { requestHeaders }
    );
    expect(mockCreateTRPCContextFromAuth).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContextFromAuth).toHaveBeenCalledWith(auth, {
      headersList: requestHeaders,
    });
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockRedirectToSessionScope).toHaveBeenCalledWith({
      sessionId: 'ses_12345678901234567890123456',
      userId: user.id,
      organizationId: null,
      anchorMessageId: 'msg_1',
    });
    expect(mockPrefetchedCloudChat).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'ses_12345678901234567890123456',
        organizationId: null,
        trpcContext: context,
        prefetchedSession: sessionRow,
      })
    );
  });

  it('keeps the sign-in redirect behavior without building a context', async () => {
    const redirectError = new Error('NEXT_REDIRECT:/users/sign_in');
    mockGetUserFromAuth.mockResolvedValue({ user: null });
    mockUserOrRedirect.mockRejectedValue(redirectError);

    await expect(
      PersonalCloudChatPage({
        searchParams: Promise.resolve({ sessionId: 'ses_12345678901234567890123456' }),
      })
    ).rejects.toBe(redirectError);

    expect(mockCreateTRPCContextFromAuth).not.toHaveBeenCalled();
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockRedirectToSessionScope).not.toHaveBeenCalled();
    expect(mockPrefetchedCloudChat).not.toHaveBeenCalled();
  });
});
