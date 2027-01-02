/* eslint-disable import/first -- the fakes must be installed before the modules under test load */

const mockSelect = jest.fn();
const mockRedirect = jest.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});
const mockGetAuthorizedOrgContext =
  jest.fn<(...args: unknown[]) => Promise<{ success: boolean }>>();
const mockEnsureOrganizationAccess = jest.fn<(...args: unknown[]) => Promise<void>>();
const mockCaptureException = jest.fn();

jest.mock('next/navigation', () => ({ redirect: (url: string) => mockRedirect(url) }));
jest.mock('@sentry/nextjs', () => ({
  ...(jest.requireActual('@sentry/nextjs') as Record<string, unknown>),
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/drizzle'
  ) as Record<string, unknown>;
  return {
    ...actual,
    db: { select: (...args: unknown[]) => mockSelect(...args) },
  };
});
jest.mock('@kilocode/web-shared/lib/trpc/init', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/trpc/init'
  ) as Record<string, unknown>;
  return {
    ...actual,
    createTRPCContext: jest.fn(async () => ({ user: { id: 'oauth/test' } })),
  };
});
jest.mock('@/lib/organizations/organization-auth', () => ({
  getAuthorizedOrgContext: (...args: unknown[]) => mockGetAuthorizedOrgContext(...args),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/routers/organizations/utils'
  ) as Record<string, unknown>;
  return {
    ...actual,
    ensureOrganizationAccess: (...args: unknown[]) => mockEnsureOrganizationAccess(...args),
  };
});
jest.mock('@/routers/cloud-agent-next-router', () => ({
  readCloudAgentSessionMessagesPageForSession: jest.fn(async () => ({
    kind: 'invalid_data',
    message: 'not used',
  })),
}));
jest.mock('@/routers/organizations/organization-cloud-agent-next-router', () => ({
  readOrganizationCloudAgentSessionMessagesPage: jest.fn(async () => ({
    kind: 'invalid_data',
    message: 'not used',
  })),
}));
jest.mock('@/routers/cli-sessions-v2-router', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@/routers/cli-sessions-v2-router'
  ) as Record<string, unknown>;
  return {
    ...actual,
    buildCliSessionWithRuntimeState: jest.fn((row: { session: Record<string, unknown> }) => ({
      ...row.session,
      runtimeState: null,
      associatedPr: null,
    })),
    readCliSessionRuntimeState: jest.fn(async () => null),
    readCliSessionMessagesPageForSession: jest.fn(async () => {
      throw new Error('unexpected session-ingest read');
    }),
  };
});

import React from 'react';
import { beforeAll, beforeEach, expect, it, jest } from '@jest/globals';
import type { PrefetchedCloudChat as PrefetchedCloudChatComponent } from './PrefetchedCloudChat';
import type { redirectToSessionScope as redirectToSessionScopeComponent } from './redirect-to-session-scope';
import type {
  PrefetchedCliSession,
  loadAuthorizedCliSession as loadAuthorizedCliSessionComponent,
} from '@/routers/cli-sessions-v2-router';

Object.assign(globalThis, { React });

let PrefetchedCloudChat: typeof PrefetchedCloudChatComponent;
let redirectToSessionScope: typeof redirectToSessionScopeComponent;
let loadAuthorizedCliSession: typeof loadAuthorizedCliSessionComponent;

beforeAll(async () => {
  ({ PrefetchedCloudChat } = await import('./PrefetchedCloudChat'));
  ({ redirectToSessionScope } = await import('./redirect-to-session-scope'));
  ({ loadAuthorizedCliSession } = await import('@/routers/cli-sessions-v2-router'));
});

const kiloSessionId = 'ses_12345678901234567890123456';
const cloudAgentSessionId = 'workspace_test_session_1';
const userId = 'oauth/test';
const organizationId = 'org_test_1';

function sessionRow(overrides: Record<string, unknown> = {}): PrefetchedCliSession {
  return {
    session_id: kiloSessionId,
    kilo_user_id: userId,
    organization_id: null,
    cloud_agent_session_id: cloudAgentSessionId,
    cloud_agent_worktree_id: null,
    parent_session_id: null,
    ...overrides,
  } as PrefetchedCliSession;
}

function loadedRow(overrides: Record<string, unknown> = {}): PrefetchedCliSession {
  return sessionRow(overrides);
}

let lateralJoinCount = 0;

function selectChain(rows: unknown[]) {
  const limit = async () => rows;
  const where = () => ({ limit });
  return {
    from: () => ({
      leftJoinLateral: () => {
        lateralJoinCount += 1;
        return { where };
      },
      where,
    }),
  };
}

function installRows({
  row,
  error,
}: {
  row?: PrefetchedCliSession;
  error?: unknown;
} = {}) {
  mockSelect.mockImplementation(() => {
    if (error !== undefined) {
      return {
        from: () => ({
          leftJoinLateral: () => {
            lateralJoinCount += 1;
            return {
              where: () => ({
                limit: async () => {
                  throw error;
                },
              }),
            };
          },
          where: () => ({
            limit: async () => {
              throw error;
            },
          }),
        }),
      };
    }
    return selectChain(row ? [row] : []);
  });
}

beforeEach(() => {
  mockSelect.mockReset();
  mockRedirect.mockClear();
  mockGetAuthorizedOrgContext.mockReset();
  mockEnsureOrganizationAccess.mockReset();
  mockCaptureException.mockClear();
  lateralJoinCount = 0;
});

it('reuses the redirect scope lookup with prefetch on same-scope navigation', async () => {
  const row = sessionRow();
  installRows({ row });

  const prefetched = await redirectToSessionScope({
    sessionId: kiloSessionId,
    userId,
    organizationId: null,
    anchorMessageId: null,
  });

  expect(prefetched).toEqual(row);
  expect(mockSelect).toHaveBeenCalledTimes(1);
  expect(Object.keys(mockSelect.mock.calls[0]?.[0] as Record<string, unknown>).sort()).toEqual([
    'cloud_agent_session_id',
    'cloud_agent_worktree_id',
    'kilo_user_id',
    'organization_id',
    'parent_session_id',
    'session_id',
  ]);
  expect(lateralJoinCount).toBe(0);
  expect(mockRedirect).not.toHaveBeenCalled();

  await PrefetchedCloudChat({
    sessionId: kiloSessionId,
    organizationId: null,
    prefetchedSession: prefetched,
    children: null,
  });

  expect(mockSelect).toHaveBeenCalledTimes(1);
  expect(lateralJoinCount).toBe(0);
});

it('does not query again during prefetch when the session is missing', async () => {
  installRows();

  const prefetched = await redirectToSessionScope({
    sessionId: kiloSessionId,
    userId,
    organizationId: null,
    anchorMessageId: null,
  });

  expect(prefetched).toBeNull();
  expect(mockSelect).toHaveBeenCalledTimes(1);
  expect(lateralJoinCount).toBe(0);

  await PrefetchedCloudChat({
    sessionId: kiloSessionId,
    organizationId: null,
    prefetchedSession: prefetched,
    children: null,
  });

  expect(mockSelect).toHaveBeenCalledTimes(1);
  expect(lateralJoinCount).toBe(0);
});

it('redirects a cross-scope session to its owning organization with the anchor', async () => {
  installRows({ row: sessionRow({ organization_id: organizationId }) });
  mockGetAuthorizedOrgContext.mockResolvedValue({ success: true });

  await expect(
    redirectToSessionScope({
      sessionId: kiloSessionId,
      userId,
      organizationId: null,
      anchorMessageId: 'msg_42',
    })
  ).rejects.toThrow(
    `NEXT_REDIRECT:/organizations/${organizationId}/cloud/chat?sessionId=${kiloSessionId}&at=msg_42`
  );
  expect(mockSelect).toHaveBeenCalledTimes(1);
  expect(lateralJoinCount).toBe(0);
  expect(mockGetAuthorizedOrgContext).toHaveBeenCalledWith(organizationId, undefined, {
    surface: 'server-component',
  });
});

it('forwards the request-resolved auth when authorizing the owning organization', async () => {
  installRows({ row: sessionRow({ organization_id: organizationId }) });
  mockGetAuthorizedOrgContext.mockResolvedValue({ success: true });
  const resolvedAuth = { user: { id: userId }, authFailedResponse: null } as never;

  await expect(
    redirectToSessionScope({
      sessionId: kiloSessionId,
      userId,
      organizationId: null,
      anchorMessageId: null,
      resolvedAuth,
    })
  ).rejects.toThrow(
    `NEXT_REDIRECT:/organizations/${organizationId}/cloud/chat?sessionId=${kiloSessionId}`
  );
  expect(mockGetAuthorizedOrgContext).toHaveBeenCalledWith(organizationId, undefined, {
    surface: 'server-component',
    resolvedAuth,
  });
});

it('stays without seeding when the user cannot open the owning organization', async () => {
  installRows({ row: sessionRow({ organization_id: organizationId }) });
  mockGetAuthorizedOrgContext.mockResolvedValue({ success: false });

  const prefetched = await redirectToSessionScope({
    sessionId: kiloSessionId,
    userId,
    organizationId: null,
    anchorMessageId: null,
  });

  expect(prefetched).toBeNull();
  expect(mockRedirect).not.toHaveBeenCalled();
  expect(mockSelect).toHaveBeenCalledTimes(1);
  expect(lateralJoinCount).toBe(0);
});

it('stays without seeding when the scope lookup fails', async () => {
  const failure = new Error('database unavailable');
  mockSelect.mockImplementation(() => {
    throw failure;
  });

  const prefetched = await redirectToSessionScope({
    sessionId: kiloSessionId,
    userId,
    organizationId: null,
    anchorMessageId: null,
  });

  expect(prefetched).toBeNull();
  expect(mockRedirect).not.toHaveBeenCalled();
  expect(mockCaptureException).toHaveBeenCalledWith(failure);
});

it('keeps the page rendered and skips seeding when the fallback lookup fails', async () => {
  const failure = new Error('session lookup failed');
  installRows({ error: failure });

  await expect(
    PrefetchedCloudChat({
      sessionId: kiloSessionId,
      organizationId: null,
      prefetchedSession: undefined,
      children: null,
    })
  ).resolves.toBeDefined();
  expect(mockCaptureException).toHaveBeenCalledWith(failure);
  expect(mockSelect).toHaveBeenCalledTimes(1);
  expect(lateralJoinCount).toBe(0);
});

it('still enforces tenant authorization when reusing a preloaded organization row', async () => {
  const preloaded = loadedRow({ organization_id: organizationId });
  const ctx = {
    user: { id: userId },
    signedOrganizationId: organizationId,
  } as Parameters<typeof loadAuthorizedCliSession>[0];

  const loaded = await loadAuthorizedCliSession(ctx, kiloSessionId, organizationId, preloaded);

  expect(loaded).toBe(preloaded);
  expect(mockSelect).not.toHaveBeenCalled();
  expect(mockEnsureOrganizationAccess).toHaveBeenCalledTimes(1);
  expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(expect.anything(), organizationId);
});

it('does not reuse a preloaded organization row when tenant authorization fails', async () => {
  const preloaded = loadedRow({ organization_id: organizationId });
  const ctx = {
    user: { id: userId },
    signedOrganizationId: organizationId,
  } as Parameters<typeof loadAuthorizedCliSession>[0];
  const denied = new Error('organization access denied');
  mockEnsureOrganizationAccess.mockRejectedValue(denied);

  await expect(
    loadAuthorizedCliSession(ctx, kiloSessionId, organizationId, preloaded)
  ).rejects.toBe(denied);
  expect(mockSelect).not.toHaveBeenCalled();
});

it('returns null when a preloaded row belongs to another account scope', async () => {
  const preloaded = loadedRow({ organization_id: organizationId });
  const ctx = {
    user: { id: userId },
    signedOrganizationId: organizationId,
  } as Parameters<typeof loadAuthorizedCliSession>[0];

  const loaded = await loadAuthorizedCliSession(ctx, kiloSessionId, null, preloaded);

  expect(loaded).toBeNull();
  expect(mockSelect).not.toHaveBeenCalled();
  expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
});

it('falls back to a database lookup when the preloaded row is for another session', async () => {
  const mismatched = loadedRow({ session_id: 'ses_other' });
  installRows({ row: loadedRow() });
  const ctx = { user: { id: userId } } as Parameters<typeof loadAuthorizedCliSession>[0];

  const loaded = await loadAuthorizedCliSession(ctx, kiloSessionId, null, mismatched);

  expect(mockSelect).toHaveBeenCalledTimes(1);
  expect(lateralJoinCount).toBe(0);
  expect(loaded?.session_id).toBe(kiloSessionId);
});

it('falls back to a database lookup when the preloaded row is for another user', async () => {
  const mismatched = loadedRow({ kilo_user_id: 'oauth/other' });
  installRows({ row: loadedRow() });
  const ctx = { user: { id: userId } } as Parameters<typeof loadAuthorizedCliSession>[0];

  const loaded = await loadAuthorizedCliSession(ctx, kiloSessionId, null, mismatched);

  expect(mockSelect).toHaveBeenCalledTimes(1);
  expect(lateralJoinCount).toBe(0);
  expect(loaded?.kilo_user_id).toBe(userId);
});
