import React from 'react';
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type * as ChatPageModule from '@/app/(app)/cloud/(agent)/chat/page';
import type { PrefetchedCloudChat as PrefetchedCloudChatComponent } from './PrefetchedCloudChat';

Object.assign(globalThis, { React });

const sessionId = 'ses_12345678901234567890123456';

const user = {
  id: 'user-1',
  blocked_at: null,
  blocked_reason: null,
};

const mockGetUserFromAuth = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetUserFromAuthOrRedirect = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockUserOrRedirect = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetWithRuntimeState = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetSessionMessagesPage = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockCloudPage = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockReadCliSessionRuntimeState = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockCaptureException = jest.fn();
const mockSessionRows: unknown[] = [];

const mockDbSelect = jest.fn(() => {
  const chain = {
    from: jest.fn(() => chain),
    where: jest.fn(() => chain),
    limit: jest.fn(async () => mockSessionRows),
  };
  return chain;
});
const mockDb = { select: mockDbSelect };

jest.mock('@sentry/nextjs', () => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  const actual = jest.requireActual<typeof import('@sentry/nextjs')>('@sentry/nextjs');
  return {
    ...actual,
    captureException: mockCaptureException,
    captureMessage: jest.fn(),
    setTag: jest.fn(),
  };
});

jest.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));

jest.mock('next/navigation', () => ({
  redirect: jest.fn((url: string) => {
    throw new Error(`redirect:${url}`);
  }),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: (...args: unknown[]) => mockGetUserFromAuth(...args),
  getUserFromAuthOrRedirect: (...args: unknown[]) => mockGetUserFromAuthOrRedirect(...args),
  userOrRedirect: (...args: unknown[]) => mockUserOrRedirect(...args),
  freshStaffSessionRefusal: () => null,
  refreshUtsPasskeyVerifiedAt: async (value: unknown) => value,
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  const actual = jest.requireActual<typeof import('@kilocode/web-shared/lib/drizzle')>(
    '@kilocode/web-shared/lib/drizzle'
  );
  return { ...actual, db: mockDb };
});

jest.mock('@/lib/organizations/organization-auth', () => ({
  getAuthorizedOrgContext: jest.fn(),
}));

jest.mock('@/lib/cloud-agent-next/session-runtime-state', () => ({
  readCliSessionRuntimeState: (...args: unknown[]) => mockReadCliSessionRuntimeState(...args),
}));

jest.mock('@/routers/root-router', () => ({
  rootRouter: {
    createCaller: () => ({
      cliSessionsV2: {
        getWithRuntimeState: (...args: unknown[]) => mockGetWithRuntimeState(...args),
        getSessionMessagesPage: (...args: unknown[]) => mockGetSessionMessagesPage(...args),
      },
      cloudAgentNext: {
        getSessionMessagesPage: (...args: unknown[]) => mockCloudPage(...args),
      },
      organizations: {
        cloudAgentNext: {
          getSessionMessagesPage: (...args: unknown[]) => mockCloudPage(...args),
        },
      },
    }),
  },
}));

jest.mock('@/components/cloud-agent-next/server/read-known-models', () => ({
  readKnownModels: jest.fn(async () => []),
}));

jest.mock('@/components/cloud-agent-next/LegacySessionViewer', () => ({
  LegacySessionViewer: () => null,
}));

jest.mock('@/app/(app)/cloud/(agent)/chat/CloudChatPageWrapperNext', () => ({
  CloudChatPageWrapperNext: () => null,
}));

let PersonalCloudChatPage: typeof ChatPageModule.default;
let PrefetchedCloudChat: typeof PrefetchedCloudChatComponent;

beforeAll(async () => {
  ({ default: PersonalCloudChatPage } = await import('@/app/(app)/cloud/(agent)/chat/page'));
  ({ PrefetchedCloudChat } = await import('./PrefetchedCloudChat'));
});

async function renderPrefetch(element: { type: unknown; props: unknown }) {
  if (element.type === PrefetchedCloudChat) {
    await (element.type as typeof PrefetchedCloudChat)(
      element.props as Parameters<typeof PrefetchedCloudChat>[0]
    );
  }
  return element;
}

const fetchedSession = {
  session_id: sessionId,
  organization_id: null,
  cloud_agent_session_id: null,
  title: null,
  git_url: null,
  git_branch: null,
  cloud_agent_worktree_id: null,
  runtimeState: null,
  associatedPr: null,
  total_cost_microdollars: 0,
};

describe('PersonalCloudChatPage prefetch setup', () => {
  beforeEach(() => {
    mockGetUserFromAuth.mockReset();
    mockGetUserFromAuthOrRedirect.mockReset();
    mockUserOrRedirect.mockReset();
    mockGetWithRuntimeState.mockReset();
    mockGetSessionMessagesPage.mockReset();
    mockCloudPage.mockReset();
    mockReadCliSessionRuntimeState.mockReset();
    mockCaptureException.mockReset();
    mockDbSelect.mockClear();
    mockSessionRows.splice(0, mockSessionRows.length);
    mockSessionRows.push({
      session_id: sessionId,
      organization_id: null,
      cloud_agent_session_id: null,
    });

    mockGetUserFromAuth.mockResolvedValue({ user, authFailedResponse: null });
    mockGetUserFromAuthOrRedirect.mockResolvedValue(user);
    mockUserOrRedirect.mockImplementation(async auth => (auth as { user: typeof user }).user);
    mockGetWithRuntimeState.mockResolvedValue(fetchedSession);
    mockGetSessionMessagesPage.mockResolvedValue({
      kiloSessionId: sessionId,
      history: { messages: [], nextCursor: null, omittedItemCount: 0 },
    });
    mockReadCliSessionRuntimeState.mockResolvedValue(null);
  });

  it('reads auth once and the primary session row once when seeding the chat', async () => {
    const element = await PersonalCloudChatPage({ searchParams: Promise.resolve({ sessionId }) });
    await renderPrefetch(element);

    expect(element).toBeTruthy();
    expect(mockGetUserFromAuth).toHaveBeenCalledTimes(1);
    expect(mockGetUserFromAuthOrRedirect).not.toHaveBeenCalled();
    expect(mockDbSelect).toHaveBeenCalledTimes(1);
    expect(mockGetWithRuntimeState).not.toHaveBeenCalled();
    expect(mockReadCliSessionRuntimeState).toHaveBeenCalledWith(
      expect.objectContaining({ user }),
      expect.objectContaining({
        session_id: sessionId,
        organization_id: null,
        cloud_agent_session_id: null,
      })
    );
    expect(mockGetSessionMessagesPage).toHaveBeenCalledTimes(1);
  });

  it('skips prefetch work when the session is absent or out of scope', async () => {
    mockSessionRows.splice(0, mockSessionRows.length);

    const element = await PersonalCloudChatPage({ searchParams: Promise.resolve({ sessionId }) });
    await renderPrefetch(element);

    expect(element).toBeTruthy();
    expect(mockGetUserFromAuth).toHaveBeenCalledTimes(1);
    expect(mockDbSelect).toHaveBeenCalledTimes(1);
    expect(mockGetWithRuntimeState).not.toHaveBeenCalled();
    expect(mockReadCliSessionRuntimeState).not.toHaveBeenCalled();
    expect(mockGetSessionMessagesPage).not.toHaveBeenCalled();
  });
});
