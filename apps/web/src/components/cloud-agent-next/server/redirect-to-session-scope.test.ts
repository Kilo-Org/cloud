/* eslint-disable import/first -- the fakes must be installed before the modules under test load */

const mockSelect = jest.fn();
const mockRedirect = jest.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});
const mockGetAuthorizedOrgContext =
  jest.fn<(...args: unknown[]) => Promise<{ success: boolean }>>();
const mockEnsureOrganizationAccess = jest.fn();

jest.mock('next/navigation', () => ({ redirect: (url: string) => mockRedirect(url) }));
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

function installSessionRows(...rows: (ReturnType<typeof loadedRow> | undefined)[]) {
  const present = rows.filter((row): row is ReturnType<typeof loadedRow> => row !== undefined);
  mockSelect.mockImplementation(() => {
    const limit = jest.fn(async () => present);
    const where = jest.fn(() => ({ limit }));
    const leftJoinLateral = jest.fn(() => ({ where }));
    const from = jest.fn(() => ({ leftJoinLateral, where }));
    return { from };
  });
}

beforeEach(() => {
  mockSelect.mockReset();
  mockRedirect.mockClear();
  mockGetAuthorizedOrgContext.mockReset();
  mockEnsureOrganizationAccess.mockReset();
});

it('shares the redirect scope lookup with prefetch on same-scope navigation', async () => {
  installSessionRows(loadedRow());

  const loaded = await redirectToSessionScope({
    sessionId: kiloSessionId,
    userId,
    organizationId: null,
    anchorMessageId: null,
  });

  expect(loaded?.session.session_id).toBe(kiloSessionId);
  expect(mockSelect).toHaveBeenCalledTimes(1);
  expect(mockRedirect).not.toHaveBeenCalled();

  await PrefetchedCloudChat({
    sessionId: kiloSessionId,
    organizationId: null,
    prefetchedSession: loaded,
    children: null,
  });

  expect(mockSelect).toHaveBeenCalledTimes(1);
});

it('does not query again during prefetch when the session is missing', async () => {
  installSessionRows();

  const loaded = await redirectToSessionScope({
    sessionId: kiloSessionId,
    userId,
    organizationId: null,
    anchorMessageId: null,
  });

  expect(loaded).toBeNull();
  expect(mockSelect).toHaveBeenCalledTimes(1);

  await PrefetchedCloudChat({
    sessionId: kiloSessionId,
    organizationId: null,
    prefetchedSession: null,
    children: null,
  });

  expect(mockSelect).toHaveBeenCalledTimes(1);
});

it('redirects a cross-scope session to its owning organization with the anchor', async () => {
  installSessionRows(loadedRow({ organization_id: organizationId }));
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
  expect(mockGetAuthorizedOrgContext).toHaveBeenCalledWith(organizationId, undefined, {
    surface: 'server-component',
  });
});

it('stays without seeding when the user cannot open the owning organization', async () => {
  installSessionRows(loadedRow({ organization_id: organizationId }));
  mockGetAuthorizedOrgContext.mockResolvedValue({ success: false });

  const loaded = await redirectToSessionScope({
    sessionId: kiloSessionId,
    userId,
    organizationId: null,
    anchorMessageId: null,
  });

  expect(loaded).toBeNull();
  expect(mockRedirect).not.toHaveBeenCalled();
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
});

it('falls back to a database lookup when the preloaded row is for another session', async () => {
  const mismatched = loadedRow({ session_id: 'ses_other' });
  installSessionRows(loadedRow());
  const ctx = { user: { id: userId } } as Parameters<typeof loadAuthorizedCliSession>[0];

  const loaded = await loadAuthorizedCliSession(ctx, kiloSessionId, null, mismatched);

  expect(mockSelect).toHaveBeenCalledTimes(1);
  expect(loaded?.session.session_id).toBe(kiloSessionId);
});
