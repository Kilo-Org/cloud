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
  AuthorizedCliSessionRow,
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

function sessionRow(overrides: Record<string, unknown> = {}) {
  return {
    session_id: kiloSessionId,
    kilo_user_id: userId,
    cloud_agent_session_id: cloudAgentSessionId,
    title: 'Chat',
    organization_id: null,
    git_url: null,
    git_branch: null,
    cloud_agent_worktree_id: null,
    total_cost_microdollars: 0,
    latest_run_status: null,
    latest_run_failure_kind: null,
    latest_run_terminal_at: null,
    pr_from_workspace: false,
    ...overrides,
  };
}

function loadedRow(overrides: Record<string, unknown> = {}): AuthorizedCliSessionRow {
  return { session: sessionRow(overrides) } as unknown as AuthorizedCliSessionRow;
}

function scopeRow(overrides: Record<string, unknown> = {}) {
  return {
    session_id: kiloSessionId,
    organization_id: null,
    ...overrides,
  };
}

function isScopeSelection(selection: unknown): boolean {
  return typeof selection === 'object' && selection !== null && 'session_id' in selection;
}

function selectChain(rows: unknown[]) {
  const limit = async () => rows;
  const where = () => ({ limit });
  return {
    from: () => ({
      leftJoinLateral: () => ({ where }),
      where,
    }),
  };
}

function installRows({
  scope,
  metadata,
  metadataError,
}: {
  scope?: ReturnType<typeof scopeRow>;
  metadata?: ReturnType<typeof loadedRow>;
  metadataError?: unknown;
} = {}) {
  mockSelect.mockImplementation((selection?: unknown) => {
    if (isScopeSelection(selection)) return selectChain(scope ? [scope] : []);
    if (metadataError !== undefined) {
      return {
        from: () => ({
          leftJoinLateral: () => ({
            where: () => ({
              limit: async () => {
                throw metadataError;
              },
            }),
          }),
        }),
      };
    }
    return selectChain(metadata ? [metadata] : []);
  });
}

function scopeSelectCount() {
  return mockSelect.mock.calls.filter(([selection]) => isScopeSelection(selection)).length;
}

function metadataSelectCount() {
  return mockSelect.mock.calls.filter(([selection]) => !isScopeSelection(selection)).length;
}

beforeEach(() => {
  mockSelect.mockReset();
  mockRedirect.mockClear();
  mockGetAuthorizedOrgContext.mockReset();
  mockEnsureOrganizationAccess.mockReset();
  mockCaptureException.mockClear();
});

it('shares the redirect scope lookup with prefetch on same-scope navigation', async () => {
  installRows({ scope: scopeRow(), metadata: loadedRow() });

  const loader = await redirectToSessionScope({
    sessionId: kiloSessionId,
    userId,
    organizationId: null,
    anchorMessageId: null,
  });

  expect(loader).not.toBeNull();
  expect(scopeSelectCount()).toBe(1);
  expect(metadataSelectCount()).toBe(0);
  expect(mockRedirect).not.toHaveBeenCalled();

  await PrefetchedCloudChat({
    sessionId: kiloSessionId,
    organizationId: null,
    prefetchedSession: loader,
    children: null,
  });

  expect(scopeSelectCount()).toBe(1);
  expect(metadataSelectCount()).toBe(1);
});

it('does not query again during prefetch when the session is missing', async () => {
  installRows();

  const loader = await redirectToSessionScope({
    sessionId: kiloSessionId,
    userId,
    organizationId: null,
    anchorMessageId: null,
  });

  expect(loader).toBeNull();
  expect(scopeSelectCount()).toBe(1);
  expect(metadataSelectCount()).toBe(0);

  await PrefetchedCloudChat({
    sessionId: kiloSessionId,
    organizationId: null,
    prefetchedSession: loader,
    children: null,
  });

  expect(scopeSelectCount()).toBe(1);
  expect(metadataSelectCount()).toBe(0);
});

it('redirects a cross-scope session to its owning organization with the anchor', async () => {
  installRows({
    scope: scopeRow({ organization_id: organizationId }),
    metadata: loadedRow({ organization_id: organizationId }),
  });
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
  expect(scopeSelectCount()).toBe(1);
  expect(metadataSelectCount()).toBe(0);
  expect(mockGetAuthorizedOrgContext).toHaveBeenCalledWith(organizationId, undefined, {
    surface: 'server-component',
  });
});

it('forwards the request-resolved auth when authorizing the owning organization', async () => {
  installRows({
    scope: scopeRow({ organization_id: organizationId }),
    metadata: loadedRow({ organization_id: organizationId }),
  });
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
  installRows({
    scope: scopeRow({ organization_id: organizationId }),
    metadata: loadedRow({ organization_id: organizationId }),
  });
  mockGetAuthorizedOrgContext.mockResolvedValue({ success: false });

  const loader = await redirectToSessionScope({
    sessionId: kiloSessionId,
    userId,
    organizationId: null,
    anchorMessageId: null,
  });

  expect(loader).toBeNull();
  expect(mockRedirect).not.toHaveBeenCalled();
  expect(metadataSelectCount()).toBe(0);
});

it('stays without seeding when the scope lookup fails', async () => {
  mockSelect.mockImplementation(() => {
    throw new Error('database unavailable');
  });

  const loader = await redirectToSessionScope({
    sessionId: kiloSessionId,
    userId,
    organizationId: null,
    anchorMessageId: null,
  });

  expect(loader).toBeNull();
  expect(mockRedirect).not.toHaveBeenCalled();
});

it('keeps the page rendered and skips seeding when metadata loading fails', async () => {
  const failure = new Error('metadata join failed');
  installRows({ scope: scopeRow(), metadataError: failure });

  const loader = await redirectToSessionScope({
    sessionId: kiloSessionId,
    userId,
    organizationId: null,
    anchorMessageId: null,
  });

  expect(loader).not.toBeNull();
  expect(metadataSelectCount()).toBe(0);

  await expect(
    PrefetchedCloudChat({
      sessionId: kiloSessionId,
      organizationId: null,
      prefetchedSession: loader,
      children: null,
    })
  ).resolves.toBeDefined();
  expect(mockCaptureException).toHaveBeenCalledWith(failure);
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

it('falls back to a database lookup when the preloaded row is for another session', async () => {
  const mismatched = loadedRow({ session_id: 'ses_other' });
  installRows({ metadata: loadedRow() });
  const ctx = { user: { id: userId } } as Parameters<typeof loadAuthorizedCliSession>[0];

  const loaded = await loadAuthorizedCliSession(ctx, kiloSessionId, null, mismatched);

  expect(metadataSelectCount()).toBe(1);
  expect(loaded?.session.session_id).toBe(kiloSessionId);
});

it('falls back to a database lookup when the preloaded row is for another user', async () => {
  const mismatched = loadedRow({ kilo_user_id: 'oauth/other' });
  installRows({ metadata: loadedRow() });
  const ctx = { user: { id: userId } } as Parameters<typeof loadAuthorizedCliSession>[0];

  const loaded = await loadAuthorizedCliSession(ctx, kiloSessionId, null, mismatched);

  expect(metadataSelectCount()).toBe(1);
  expect(loaded?.session.kilo_user_id).toBe(userId);
});
