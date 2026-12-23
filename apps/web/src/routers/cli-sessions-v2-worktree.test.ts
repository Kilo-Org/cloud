import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  cli_sessions_v2,
  cloud_agent_sessions,
  cloud_agent_session_runs,
  cloud_agent_worktrees,
  github_branch_pull_requests,
  organization_memberships,
  organization_sso_domains,
  organizations,
  operation_ledgers,
  type CliSessionV2,
  type NewCliSessionV2,
  type NewCloudAgentSessionRun,
  type User,
} from '@kilocode/db/schema';
import type { CloudAgentWorktreeId } from '@kilocode/session-ingest-contracts';
import { TRPCClientError } from '@trpc/client';
import type * as TrpcServerModule from '@trpc/server';
import { and, eq, inArray, isNotNull, or, sql } from 'drizzle-orm';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type { cliSessionsV2Router } from './cli-sessions-v2-router';
import type {
  DeleteWorktreeInput,
  DeleteWorktreeOutput,
} from '@/lib/cloud-agent-next/cloud-agent-client';

import type {
  deleteScopedHostedWorkspaceSession,
  deleteScopedSession,
} from '@/lib/cloud-agent-next/scoped-personal-delete';
import type { triggerBatchReviewDecisionFetchIfNeeded } from '@/lib/integrations/platforms/github/batch-review-decisions';

const UUID = '12345678-1234-4234-9234-123456789abc';
const ORGANIZATION_ID = '9a283301-b75d-4375-a1ba-e319a02e18b7';
const OTHER_ORGANIZATION_ID = '4a283301-b75d-4375-a1ba-e319a02e18b7';
const SESSION_ID = 'ses_12345678901234567890123456';
const WORKSPACE_ID = `workspace_${UUID}`;
const WORKTREE_ID = `worktree_${UUID}` as const;
const USER_ID = 'oauth/github|worktree-owner';
const OTHER_USER_ID = 'oauth/github|other-worktree-owner';
const INITIAL_TIME = '2026-08-26T00:00:00.000Z';
const LATER_TIME = '2026-08-26T01:00:00.000Z';
const GIT_URL = 'https://github.com/worktree-tests/repository';
const BRANCH = 'feature/worktree';
const PR_URL = `${GIT_URL}/pull/42`;

const mockRuntimeDelete =
  jest.fn<(sessionId: string, kiloSessionId?: string) => Promise<{ success: boolean }>>();
const mockHostedRuntimeDelete = jest.fn<
  (input: {
    workspaceId: string;
    sessionId: string;
    kiloSessionId?: string;
    operationKey: string;
  }) => Promise<{
    success: true;
    workspaceId: string;
    sessionId: string;
    cleanup: 'complete' | 'pending';
  }>
>();
const mockScopedHostedDelete = jest.fn<typeof deleteScopedHostedWorkspaceSession>();
const mockScopedSessionDelete = jest.fn<typeof deleteScopedSession>();
const mockWorktreeDelete = jest.fn<(input: DeleteWorktreeInput) => Promise<DeleteWorktreeOutput>>();
const mockDeleteScopedSoleWorktree =
  jest.fn<(ctx: TRPCContext, input: DeleteWorktreeInput) => Promise<DeleteWorktreeOutput>>();
const mockGetRuntimeSession = jest.fn<(sessionId: string) => Promise<Record<string, unknown>>>();
const mockDeleteSessionIngest =
  jest.fn<
    (
      sessionId: string,
      userId: string,
      options?: { personalCloudSessionId: string }
    ) => Promise<void>
  >();
const mockFetchSessionSnapshot = jest.fn<() => Promise<null>>();
const mockCaptureException = jest.fn();
const afterCallbacks: Array<() => void | Promise<void>> = [];
const mockBatchReviewDecisionFetch = jest.fn<typeof triggerBatchReviewDecisionFetchIfNeeded>();
const mockGenerateCloudAgentToken = jest.fn((_user: User) => 'cloud-agent-token');
const mockCreateCloudAgentNextClient = jest.fn((_token: string) => ({
  deleteSession: mockRuntimeDelete,
  deleteHostedWorkspaceSession: mockHostedRuntimeDelete,
  deleteWorktree: mockWorktreeDelete,
  getSession: mockGetRuntimeSession,
  getSessionIfPresent: mockGetRuntimeSession,
}));

jest.mock('@kilocode/web-shared/lib/trpc/init', () => {
  const { initTRPC } = jest.requireActual<typeof TrpcServerModule>('@trpc/server');
  const trpc = initTRPC.context<TRPCContext>().create();

  return {
    baseProcedure: trpc.procedure,
    createTRPCRouter: trpc.router,
    createCallerFactory: trpc.createCallerFactory,
  };
});

jest.mock('@sentry/nextjs', () => ({
  captureException: mockCaptureException,
}));

jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: mockCreateCloudAgentNextClient,
}));

jest.mock('@/lib/cloud-agent-next/scoped-sole-worktree-delete', () => ({
  deleteScopedSoleWorktree: mockDeleteScopedSoleWorktree,
}));

jest.mock('@/lib/cloud-agent-next/scoped-personal-delete', () => ({
  hostedWorkspaceSessionDeleteOperationKey: jest.fn(() => UUID),
  deleteScopedHostedWorkspaceSession: mockScopedHostedDelete,
  deleteScopedSession: mockScopedSessionDelete,
}));

jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateApiToken: jest.fn(async () => 'cloud-agent-token'),
}));

jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: jest.fn(async (user: User) => ({
    token: mockGenerateCloudAgentToken(user),
  })),
}));

jest.mock('@/lib/session-ingest-client', () => ({
  fetchSessionSnapshot: mockFetchSessionSnapshot,
  fetchSessionMessagesPage: jest.fn(),
  deleteSession: mockDeleteSessionIngest,
  shareSession: jest.fn(),
  unshareSession: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/admin/admin-access-log', () => ({
  recordKiloAdminElevation: jest.fn(),
  UNSCOPED_TARGET: 'unscoped',
}));

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  fetchPullRequestByNumber: jest.fn(),
  fetchPullRequestReviewDecision: jest.fn(),
  GitHubRateLimitError: class GitHubRateLimitError extends Error {},
}));

jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationForOwner: jest.fn(),
}));

jest.mock('@/lib/integrations/platforms/github/batch-review-decisions', () => ({
  triggerBatchReviewDecisionFetchIfNeeded: mockBatchReviewDecisionFetch,
}));

jest.mock('@/lib/cloud-agent/session-events', () => ({
  notifyCliSessionRenamed: jest.fn(),
  queueWorkspaceUpdates: jest.fn(),
}));

// A manifest-only workspace takes its titles and status from Session Sync; this suite fixes the
// answer so the database shape stays the subject. A test may override it to model a chat the
// summary index has not adopted.
jest.mock('@/lib/cloud-agent/session-sync-summaries', () => {
  const actual = jest.requireActual('@/lib/cloud-agent/session-sync-summaries') as Record<
    string,
    unknown
  >;
  return {
    ...actual,
    hostedSummariesConfigured: jest.fn(() => false),
    getHostedSessionSummaries: jest.fn(async (_scope: unknown, ids: readonly string[]) => ({
      ok: true,
      value: ids.map(id => ({
        sessionID: id,
        tenant: { type: 'user', id: 'user-1' },
        title: `title ${id}`,
        status: 'idle',
        statusUpdatedAt: null,
        createdAt: 1,
        updatedAt: 2,
        lastActivityAt: 2,
        cloudAgentSessionId: null,
        createdOnPlatform: 'cloud-agent-web',
      })),
    })),
  };
});

jest.mock('next/server', () => ({
  after: (callback: () => void | Promise<void>) => {
    afterCallbacks.push(callback);
  },
}));

/** A Session Sync summary for one chat, for a test whose workspace becomes manifest-backed. */
function hostedSummary(sessionID: string, title: string) {
  return {
    sessionID,
    tenant: { type: 'user', id: 'user-1' },
    title,
    status: 'idle',
    statusUpdatedAt: null,
    createdAt: 1,
    updatedAt: 2,
    lastActivityAt: 2,
    cloudAgentSessionId: null,
    createdOnPlatform: 'cloud-agent-web',
  };
}

/** The next exact-id summary read answers these titles instead of the suite default. */
function mockHostedSummariesOnce(summaries: readonly unknown[]): void {
  jest
    .requireMock<{
      getHostedSessionSummaries: jest.Mock<
        (scope: unknown, ids: readonly string[]) => Promise<{ ok: true; value: unknown[] }>
      >;
    }>('@/lib/cloud-agent/session-sync-summaries')
    .getHostedSessionSummaries.mockResolvedValueOnce({ ok: true, value: [...summaries] });
}

type WorktreeCaller = ReturnType<typeof cliSessionsV2Router.createCaller>;
let createCaller: (ctx: TRPCContext) => WorktreeCaller;
let user: User;
let otherUser: User;

const ownershipRow = {
  session_id: SESSION_ID,
  kilo_user_id: USER_ID,
  version: 0,
  title: 'Grouped worktree session',
  public_id: null,
  parent_session_id: null,
  organization_id: null,
  cloud_agent_session_id: WORKSPACE_ID,
  profile_id: null,
  cloud_agent_session_scope_id: null,
  cloud_agent_worktree_id: WORKTREE_ID,
  ingest_scope_revision: null,
  created_on_platform: 'cloud-agent-web',
  git_url: null,
  git_branch: null,
  platform: null,
  pr_url: null,
  pr_number: null,
  pr_head_ref: null,
  pr_head_sha: null,
  pr_link_verified_at: null,
  status: null,
  status_updated_at: null,
  status_transition_id: null,
  last_activity_at: null,
  total_cost_microdollars: null,
  live_summary: null,
  briefing_excerpt: null,
  briefing_excerpt_scope_changed_at: null,
  live_roster_fence: null,
  live_roster_claim_incarnation: null,
  live_roster_claim_fence: null,
  live_roster_lease_expires_at: null,
  created_at: INITIAL_TIME,
  updated_at: INITIAL_TIME,
} satisfies CliSessionV2;

function makeSession(overrides: Partial<NewCliSessionV2> = {}): NewCliSessionV2 {
  return {
    ...ownershipRow,
    session_id: `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`,
    cloud_agent_session_id: `workspace_${crypto.randomUUID()}`,
    created_at: LATER_TIME,
    updated_at: LATER_TIME,
    ...overrides,
  };
}

function newWorktreeId(): CloudAgentWorktreeId {
  return `worktree_${crypto.randomUUID()}`;
}

async function insertSession(overrides: Partial<NewCliSessionV2> = {}) {
  const [session] = await db.insert(cli_sessions_v2).values(makeSession(overrides)).returning();
  return session;
}

async function readWorktree() {
  const [worktree] = await db
    .select()
    .from(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.worktree_id, WORKTREE_ID));
  return worktree;
}

async function readSessions() {
  return db
    .select()
    .from(cli_sessions_v2)
    .where(eq(cli_sessions_v2.cloud_agent_worktree_id, WORKTREE_ID))
    .orderBy(cli_sessions_v2.session_id);
}

beforeAll(async () => {
  user = await insertTestUser({ id: USER_ID, is_admin: false });
  otherUser = await insertTestUser({ id: OTHER_USER_ID, is_admin: false });
  await db.insert(organizations).values([
    { id: ORGANIZATION_ID, name: 'Worktree organization', created_by_kilo_user_id: USER_ID },
    {
      id: OTHER_ORGANIZATION_ID,
      name: 'Other worktree organization',
      created_by_kilo_user_id: USER_ID,
    },
  ]);
  const { createCallerFactory } = await import('@kilocode/web-shared/lib/trpc/init');
  const { cliSessionsV2Router } = await import('./cli-sessions-v2-router');
  createCaller = createCallerFactory(cliSessionsV2Router);
});

beforeEach(async () => {
  jest.clearAllMocks();
  afterCallbacks.length = 0;
  const userIds = [USER_ID, OTHER_USER_ID];
  await db
    .delete(cloud_agent_sessions)
    .where(
      inArray(
        cloud_agent_sessions.kilo_session_id,
        db
          .select({ sessionId: cli_sessions_v2.session_id })
          .from(cli_sessions_v2)
          .where(inArray(cli_sessions_v2.kilo_user_id, userIds))
      )
    );
  await db
    .delete(cli_sessions_v2)
    .where(
      and(
        inArray(cli_sessions_v2.kilo_user_id, userIds),
        isNotNull(cli_sessions_v2.parent_session_id)
      )
    );
  await db.delete(cli_sessions_v2).where(inArray(cli_sessions_v2.kilo_user_id, userIds));
  await db.delete(operation_ledgers).where(inArray(operation_ledgers.kilo_user_id, userIds));
  await db
    .delete(cloud_agent_worktrees)
    .where(inArray(cloud_agent_worktrees.kilo_user_id, userIds));
  await db
    .delete(github_branch_pull_requests)
    .where(
      or(
        inArray(github_branch_pull_requests.owned_by_user_id, userIds),
        inArray(github_branch_pull_requests.owned_by_organization_id, [
          ORGANIZATION_ID,
          OTHER_ORGANIZATION_ID,
        ])
      )
    );
  await db
    .update(organizations)
    .set({ deleted_at: null })
    .where(eq(organizations.id, ORGANIZATION_ID));
  await db
    .delete(organization_memberships)
    .where(inArray(organization_memberships.kilo_user_id, userIds));
  await db.insert(organization_memberships).values([
    { kilo_user_id: USER_ID, organization_id: ORGANIZATION_ID, role: 'member' },
    { kilo_user_id: USER_ID, organization_id: OTHER_ORGANIZATION_ID, role: 'member' },
    { kilo_user_id: OTHER_USER_ID, organization_id: ORGANIZATION_ID, role: 'member' },
  ]);
  await db.insert(cli_sessions_v2).values(ownershipRow);
  mockRuntimeDelete.mockReset().mockResolvedValue({ success: true });
  mockHostedRuntimeDelete.mockReset().mockResolvedValue({
    success: true,
    workspaceId: WORKTREE_ID,
    sessionId: WORKSPACE_ID,
    cleanup: 'complete',
  });
  mockWorktreeDelete
    .mockReset()
    .mockResolvedValue({ success: true, deletedSessionIds: [SESSION_ID], cleanup: 'complete' });
  mockGetRuntimeSession.mockReset().mockRejectedValue(new Error('Runtime not configured'));
  mockDeleteSessionIngest.mockReset().mockImplementation(async (sessionId, userId) => {
    await db
      .delete(cli_sessions_v2)
      .where(
        and(eq(cli_sessions_v2.session_id, sessionId), eq(cli_sessions_v2.kilo_user_id, userId))
      );
  });
  mockFetchSessionSnapshot.mockReset().mockResolvedValue(null);
});

describe('cliSessionsV2 worktree projections and session deletion', () => {
  it('projects personal worktree rows without including other owners or organization scopes', async () => {
    await insertSession({ kilo_user_id: OTHER_USER_ID });
    await insertSession({ organization_id: ORGANIZATION_ID });
    const result = await createCaller({ user }).list({
      organizationId: null,
      worktreeId: WORKTREE_ID,
    });

    expect(result.cliSessions).toEqual([
      expect.objectContaining({ session_id: SESSION_ID, cloud_agent_worktree_id: WORKTREE_ID }),
    ]);
    expect(result.cliSessions[0]).not.toHaveProperty('workspacePath');
  });

  it('retains exact organization authorization when filtering sibling lists', async () => {
    const orgSession = await insertSession({ organization_id: ORGANIZATION_ID });
    await insertSession({ organization_id: OTHER_ORGANIZATION_ID });
    const result = await createCaller({ user }).list({
      organizationId: ORGANIZATION_ID,
      worktreeId: WORKTREE_ID,
    });

    expect(result.cliSessions.map(session => session.session_id)).toEqual([orgSession.session_id]);
  });

  it('projects and filters the canonical worktree during search', async () => {
    await insertSession({ cloud_agent_worktree_id: newWorktreeId() });
    const result = await createCaller({ user }).search({
      search_string: 'Grouped',
      organizationId: null,
      worktreeId: WORKTREE_ID,
    });

    expect(result.results).toEqual([
      expect.objectContaining({ session_id: SESSION_ID, cloud_agent_worktree_id: WORKTREE_ID }),
    ]);
    expect(result.nextCursor).toBeNull();
  });

  it('returns the ownership worktree in runtime state without exposing the private checkout path', async () => {
    mockGetRuntimeSession.mockResolvedValueOnce({
      sessionId: WORKSPACE_ID,
      userId: USER_ID,
      execution: null,
      timestamp: 1,
      version: 1,
      workspacePath: '/private/shared-checkout',
    });
    const result = await createCaller({ user }).getWithRuntimeState({ session_id: SESSION_ID });

    expect(result.cloud_agent_worktree_id).toBe(WORKTREE_ID);
    expect(result).not.toHaveProperty('workspacePath');
    expect(result.runtimeState).not.toHaveProperty('workspacePath');
  });

  it('preserves the empty-history fallback for a lazily created sibling', async () => {
    await expect(
      createCaller({ user }).getSessionMessages({ session_id: SESSION_ID })
    ).resolves.toEqual({
      info: {},
      messages: [],
    });
    expect(mockGetRuntimeSession).not.toHaveBeenCalled();
  });

  it.each(['kilo/assigned', 'feature/selected'])(
    'returns assigned branch %s before preparation or CLI metadata arrives',
    async branchName => {
      mockGetRuntimeSession.mockResolvedValueOnce({
        sessionId: WORKSPACE_ID,
        userId: USER_ID,
        branchName,
        execution: null,
        timestamp: 1,
        version: 1,
      });

      const result = await createCaller({ user }).getWithRuntimeState({ session_id: SESSION_ID });

      expect(result.git_branch).toBe(branchName);
      expect(result.runtimeState?.branchName).toBe(branchName);
      expect(result.runtimeState?.preparedAt).toBeUndefined();
    }
  );

  it('preserves a reported branch switch instead of replacing it with the assignment', async () => {
    await db
      .update(cli_sessions_v2)
      .set({ git_branch: 'feature/switched' })
      .where(eq(cli_sessions_v2.session_id, SESSION_ID));
    mockGetRuntimeSession.mockResolvedValueOnce({
      sessionId: WORKSPACE_ID,
      userId: USER_ID,
      branchName: 'kilo/assigned',
      execution: null,
      timestamp: 1,
      version: 1,
    });

    const result = await createCaller({ user }).getWithRuntimeState({ session_id: SESSION_ID });

    expect(result.git_branch).toBe('feature/switched');
  });

  it('does not mistake a legacy upstream branch for a known assignment', async () => {
    mockGetRuntimeSession.mockResolvedValueOnce({
      sessionId: WORKSPACE_ID,
      userId: USER_ID,
      upstreamBranch: 'main',
      execution: null,
      timestamp: 1,
      version: 1,
    });

    const result = await createCaller({ user }).getWithRuntimeState({ session_id: SESSION_ID });

    expect(result.git_branch).toBeNull();
  });

  it('preserves ownership when the authoritative hosted delete fails', async () => {
    mockHostedRuntimeDelete.mockRejectedValueOnce(new Error('Worker unavailable'));
    await expect(createCaller({ user }).delete({ session_id: SESSION_ID })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to clean up cloud-agent session',
    });

    expect(await readSessions()).toHaveLength(1);
    expect(mockDeleteSessionIngest).not.toHaveBeenCalled();
    expect(mockCaptureException).toHaveBeenCalled();
  });

  it('delegates workspace-root deletion to the authoritative operation', async () => {
    await expect(createCaller({ user }).delete({ session_id: SESSION_ID })).resolves.toEqual({
      success: true,
      session_id: SESSION_ID,
      cleanup: 'complete',
    });

    expect(mockHostedRuntimeDelete).toHaveBeenCalledWith({
      workspaceId: WORKTREE_ID,
      sessionId: WORKSPACE_ID,
      kiloSessionId: SESSION_ID,
      operationKey: expect.any(String),
    });
    expect(mockRuntimeDelete).not.toHaveBeenCalled();
    expect(mockDeleteSessionIngest).not.toHaveBeenCalled();
  });

  it('forwards the caller operation key to the authoritative hosted delete', async () => {
    await expect(
      createCaller({ user }).delete({ session_id: SESSION_ID, operationKey: UUID })
    ).resolves.toEqual({
      success: true,
      session_id: SESSION_ID,
      cleanup: 'complete',
    });

    expect(mockHostedRuntimeDelete).toHaveBeenCalledWith({
      workspaceId: WORKTREE_ID,
      sessionId: WORKSPACE_ID,
      kiloSessionId: SESSION_ID,
      operationKey: UUID,
    });
  });

  it('passes pending hosted cleanup through without a second runtime or ingest delete', async () => {
    mockHostedRuntimeDelete.mockResolvedValueOnce({
      success: true,
      workspaceId: WORKTREE_ID,
      sessionId: WORKSPACE_ID,
      cleanup: 'pending',
    });

    await expect(createCaller({ user }).delete({ session_id: SESSION_ID })).resolves.toEqual({
      success: true,
      session_id: SESSION_ID,
      cleanup: 'pending',
    });

    expect(mockRuntimeDelete).not.toHaveBeenCalled();
    expect(mockDeleteSessionIngest).not.toHaveBeenCalled();
  });

  it('answers a rowless retry from the committed hosted delete ledger', async () => {
    const { sql } = await import('drizzle-orm');
    await db
      .delete(cli_sessions_v2)
      .where(
        and(eq(cli_sessions_v2.session_id, SESSION_ID), eq(cli_sessions_v2.kilo_user_id, user.id))
      );
    await db.insert(operation_ledgers).values({
      kilo_user_id: user.id,
      domain: 'session',
      intent: 'delete_hosted_session',
      operation_key: `delete_hosted:${SESSION_ID}`,
      taxonomy: 'safe-retry',
      status: 'admitted',
      canonical_result: { kiloSessionId: SESSION_ID, eraseCommitted: true, hostedBindings: [] },
      lease_expires_at: sql`now() + interval '2 minutes'`,
      expires_at: sql`now() + interval '30 days'`,
    });

    await expect(createCaller({ user }).delete({ session_id: SESSION_ID })).resolves.toEqual({
      success: true,
      session_id: SESSION_ID,
      cleanup: 'pending',
    });

    expect(mockRuntimeDelete).not.toHaveBeenCalled();
    expect(mockDeleteSessionIngest).not.toHaveBeenCalled();
  });

  it('refuses a personal-only bearer an organization deletion from the ledger', async () => {
    const { sql } = await import('drizzle-orm');
    await db
      .delete(cli_sessions_v2)
      .where(
        and(eq(cli_sessions_v2.session_id, SESSION_ID), eq(cli_sessions_v2.kilo_user_id, user.id))
      );
    await db.insert(operation_ledgers).values({
      kilo_user_id: user.id,
      domain: 'session',
      intent: 'delete_hosted_session',
      operation_key: `delete_hosted:${SESSION_ID}`,
      organization_id: ORGANIZATION_ID,
      taxonomy: 'safe-retry',
      status: 'completed',
      canonical_result: { kiloSessionId: SESSION_ID, eraseCommitted: true, hostedBindings: [] },
      lease_expires_at: sql`now() + interval '2 minutes'`,
      expires_at: sql`now() + interval '30 days'`,
    });

    await expect(
      createCaller({ user, userBearerFamily: 'uts' }).delete({ session_id: SESSION_ID })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('surfaces a final-root conflict before deleting the ownership row', async () => {
    mockHostedRuntimeDelete.mockRejectedValueOnce(
      new TRPCClientError('workspace_requires_root_session', {
        result: {
          error: {
            code: -32603,
            message: 'workspace_requires_root_session',
            data: { code: 'CONFLICT' },
          },
        },
      })
    );

    await expect(createCaller({ user }).delete({ session_id: SESSION_ID })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'workspace_requires_root_session',
    });

    expect(await readSessions()).toHaveLength(1);
    expect(mockDeleteSessionIngest).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('forwards a retryable ingest delete without a diagnostic capture', async () => {
    mockHostedRuntimeDelete.mockRejectedValueOnce(
      new TRPCClientError('session_delete_retry', {
        result: {
          error: {
            code: -32603,
            message: 'session_delete_retry',
            data: { code: 'CONFLICT' },
          },
        },
      })
    );

    await expect(createCaller({ user }).delete({ session_id: SESSION_ID })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'session_delete_retry',
    });

    expect(await readSessions()).toHaveLength(1);
    expect(mockDeleteSessionIngest).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('rejects an authorization failure before falling back to ingest cleanup', async () => {
    mockHostedRuntimeDelete.mockRejectedValueOnce(
      new TRPCClientError('Session access denied', {
        result: {
          error: {
            code: -32603,
            message: 'Session access denied',
            data: { code: 'FORBIDDEN' },
          },
        },
      })
    );

    await expect(createCaller({ user }).delete({ session_id: SESSION_ID })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Session access denied',
    });

    expect(await readSessions()).toHaveLength(1);
    expect(mockDeleteSessionIngest).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('falls back to ingest cleanup when the authoritative operation reports not found', async () => {
    mockHostedRuntimeDelete.mockRejectedValueOnce(
      new TRPCClientError('workspace_not_found', {
        result: {
          error: {
            code: -32603,
            message: 'workspace_not_found',
            data: { code: 'NOT_FOUND' },
          },
        },
      })
    );

    await expect(createCaller({ user }).delete({ session_id: SESSION_ID })).resolves.toEqual({
      success: true,
      session_id: SESSION_ID,
      cleanup: 'complete',
    });

    expect(mockDeleteSessionIngest).toHaveBeenCalledWith(SESSION_ID, user.id);
    expect(mockRuntimeDelete).not.toHaveBeenCalled();
  });

  it('does not fall back after refusing the scoped hosted deletion', async () => {
    mockScopedHostedDelete.mockRejectedValueOnce(new Error('scoped delete refused'));
    const caller = createCaller({ user, scopedUtsBrowserSession: true });
    const browserKey = '12345678-1234-4234-9234-123456789abd';
    await expect(
      caller.delete({ session_id: SESSION_ID, operationKey: browserKey })
    ).rejects.toThrow('scoped delete refused');
    expect(mockScopedHostedDelete).toHaveBeenCalledWith(expect.anything(), {
      workspaceId: WORKTREE_ID,
      sessionId: WORKSPACE_ID,
      kiloSessionId: SESSION_ID,
      operationKey: UUID,
    });
    expect(mockHostedRuntimeDelete).not.toHaveBeenCalled();
    expect(mockDeleteSessionIngest).not.toHaveBeenCalled();
  });

  it('keeps the Ingest row retryable until scoped runtime teardown is acknowledged', async () => {
    await db
      .update(cli_sessions_v2)
      .set({ cloud_agent_worktree_id: null })
      .where(eq(cli_sessions_v2.session_id, SESSION_ID));
    const caller = createCaller({ user, scopedUtsBrowserSession: true });
    mockScopedSessionDelete.mockRejectedValueOnce(new Error('acknowledgment lost'));
    await expect(caller.delete({ session_id: SESSION_ID })).rejects.toThrow('acknowledgment lost');
    expect(mockDeleteSessionIngest).not.toHaveBeenCalled();
    mockScopedSessionDelete.mockResolvedValueOnce({ success: true });
    await expect(caller.delete({ session_id: SESSION_ID })).resolves.toMatchObject({
      cleanup: 'complete',
    });
    expect(mockScopedSessionDelete).toHaveBeenNthCalledWith(2, expect.anything(), {
      sessionId: WORKSPACE_ID,
      kiloSessionId: SESSION_ID,
    });
    expect(mockRuntimeDelete).not.toHaveBeenCalled();
    expect(mockDeleteSessionIngest).toHaveBeenCalledWith(SESSION_ID, USER_ID, {
      personalCloudSessionId: WORKSPACE_ID,
    });
  });

  it('reports hosted cleanup as pending across browser keys until the durable acknowledgment', async () => {
    try {
      await db
        .delete(cli_sessions_v2)
        .where(
          and(eq(cli_sessions_v2.session_id, SESSION_ID), eq(cli_sessions_v2.kilo_user_id, USER_ID))
        );
      const deadline = new Date(Date.now() + 60_000).toISOString();
      await db.insert(operation_ledgers).values({
        operation_key: UUID,
        kilo_user_id: USER_ID,
        domain: 'session',
        intent: 'delete_workspace_session',
        resource_key: WORKTREE_ID,
        taxonomy: 'safe-retry',
        status: 'reconcile_pending',
        expires_at: deadline,
        lease_expires_at: deadline,
        canonical_result: {
          cloudAgentSessionId: WORKSPACE_ID,
          kiloSessionId: SESSION_ID,
          generation: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        },
      });
      const caller = createCaller({ user, scopedUtsBrowserSession: true });
      const browserKey = '12345678-1234-4234-9234-123456789abd';
      await expect(
        caller.delete({ session_id: SESSION_ID, operationKey: browserKey })
      ).resolves.toEqual({
        success: true,
        session_id: SESSION_ID,
        cleanup: 'pending',
      });
      await db
        .update(operation_ledgers)
        .set({ status: 'completed' })
        .where(
          and(
            eq(operation_ledgers.operation_key, UUID),
            eq(operation_ledgers.kilo_user_id, USER_ID)
          )
        );
      await expect(caller.delete({ session_id: SESSION_ID })).resolves.toEqual({
        success: true,
        session_id: SESSION_ID,
        cleanup: 'complete',
      });
      expect(mockScopedHostedDelete).not.toHaveBeenCalled();
      expect(mockHostedRuntimeDelete).not.toHaveBeenCalled();
      expect(mockDeleteSessionIngest).not.toHaveBeenCalled();
    } finally {
      await db
        .delete(operation_ledgers)
        .where(
          and(
            eq(operation_ledgers.operation_key, UUID),
            eq(operation_ledgers.kilo_user_id, USER_ID)
          )
        );
    }
  });

  describe('legacy runtime deletion', () => {
    async function readLegacySession() {
      const [session] = await db
        .select()
        .from(cli_sessions_v2)
        .where(
          and(eq(cli_sessions_v2.session_id, SESSION_ID), eq(cli_sessions_v2.kilo_user_id, USER_ID))
        );
      return session;
    }

    async function makeLegacySession() {
      await db
        .update(cli_sessions_v2)
        .set({ cloud_agent_worktree_id: null })
        .where(eq(cli_sessions_v2.session_id, SESSION_ID));
    }

    it.each([
      [
        'an unsuccessful Worker response',
        () => mockRuntimeDelete.mockResolvedValueOnce({ success: false }),
      ],
      [
        'a generic Worker failure',
        () => mockRuntimeDelete.mockRejectedValueOnce(new Error('Worker unavailable')),
      ],
    ])('retains ownership and skips ingest cleanup after %s', async (_label, arrangeFailure) => {
      await makeLegacySession();
      arrangeFailure();

      await expect(createCaller({ user }).delete({ session_id: SESSION_ID })).rejects.toMatchObject(
        {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Cloud Agent could not confirm session deletion',
        }
      );

      expect(mockHostedRuntimeDelete).not.toHaveBeenCalled();
      expect(mockRuntimeDelete).toHaveBeenCalledWith(WORKSPACE_ID, SESSION_ID);
      expect(mockDeleteSessionIngest).not.toHaveBeenCalled();
      expect(mockCaptureException).toHaveBeenCalled();
      expect(await readLegacySession()).toBeDefined();
    });

    it('reports complete cleanup when legacy runtime deletion succeeds', async () => {
      await makeLegacySession();

      await expect(createCaller({ user }).delete({ session_id: SESSION_ID })).resolves.toEqual({
        success: true,
        session_id: SESSION_ID,
        cleanup: 'complete',
      });

      expect(mockRuntimeDelete).toHaveBeenCalledWith(WORKSPACE_ID, SESSION_ID);
      expect(mockDeleteSessionIngest).toHaveBeenCalledWith(SESSION_ID, user.id);
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it('reports complete cleanup after a typed runtime NOT_FOUND', async () => {
      await makeLegacySession();
      mockRuntimeDelete.mockRejectedValueOnce(
        new TRPCClientError('workspace_not_found', {
          result: {
            error: {
              code: -32603,
              message: 'workspace_not_found',
              data: { code: 'NOT_FOUND' },
            },
          },
        })
      );

      await expect(createCaller({ user }).delete({ session_id: SESSION_ID })).resolves.toEqual({
        success: true,
        session_id: SESSION_ID,
        cleanup: 'complete',
      });

      expect(mockDeleteSessionIngest).toHaveBeenCalledWith(SESSION_ID, user.id);
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it.each(['CONFLICT', 'FORBIDDEN', 'UNAUTHORIZED'] as const)(
      'rejects a hard %s failure before ingest cleanup',
      async code => {
        await makeLegacySession();
        mockRuntimeDelete.mockRejectedValueOnce(
          new TRPCClientError('runtime deletion rejected', {
            result: {
              error: {
                code: -32603,
                message: 'runtime deletion rejected',
                data: { code },
              },
            },
          })
        );

        await expect(
          createCaller({ user }).delete({ session_id: SESSION_ID })
        ).rejects.toMatchObject({ code });

        expect(await readLegacySession()).toMatchObject({
          session_id: SESSION_ID,
          cloud_agent_worktree_id: null,
        });
        expect(mockDeleteSessionIngest).not.toHaveBeenCalled();
        expect(mockCaptureException).not.toHaveBeenCalled();
      }
    );
  });
});

describe('cliSessionsV2 latest run outcomes', () => {
  const UNRELATED_SESSION_ID = `ses_${'f'.repeat(26)}`;
  const UNRELATED_WORKSPACE_ID = 'workspace_ffffffff-ffff-4fff-8fff-ffffffffffff';
  const UNRELATED_TERMINAL_AT = '2027-01-01T01:00:00.000Z';

  async function insertUnrelatedFailedRun() {
    await insertSession({
      session_id: UNRELATED_SESSION_ID,
      cloud_agent_session_id: UNRELATED_WORKSPACE_ID,
    });
    await db.insert(cloud_agent_sessions).values({
      cloud_agent_session_id: UNRELATED_WORKSPACE_ID,
      kilo_session_id: UNRELATED_SESSION_ID,
      initial_message_id: 'msg_unrelated_initial',
      created_at: INITIAL_TIME,
    });
    await db.insert(cloud_agent_session_runs).values({
      cloud_agent_session_id: UNRELATED_WORKSPACE_ID,
      message_id: 'msg_unrelated_latest',
      status: 'failed',
      failure_code: 'assistant_error',
      queued_at: '2027-01-01T00:00:00.000Z',
      terminal_at: UNRELATED_TERMINAL_AT,
    });
  }

  async function insertRuns(runs: Omit<NewCloudAgentSessionRun, 'cloud_agent_session_id'>[]) {
    await db.insert(cloud_agent_sessions).values({
      cloud_agent_session_id: WORKSPACE_ID,
      kilo_session_id: SESSION_ID,
      initial_message_id: 'msg_initial',
      created_at: INITIAL_TIME,
    });
    await db
      .insert(cloud_agent_session_runs)
      .values(runs.map(run => ({ ...run, cloud_agent_session_id: WORKSPACE_ID })));
  }

  it.each([
    { status: 'failed', failure_code: 'assistant_error', kind: 'failed' },
    { status: 'failed', failure_code: null, kind: 'failed' },
    { status: 'interrupted', failure_code: 'system_interrupt', kind: 'system_interrupted' },
    { status: 'interrupted', failure_code: 'container_shutdown', kind: 'system_interrupted' },
    { status: 'interrupted', failure_code: 'user_interrupt', kind: null },
    { status: 'interrupted', failure_code: null, kind: null },
    { status: 'completed', failure_code: null, kind: null },
    { status: 'queued', failure_code: null, kind: null },
    { status: 'accepted', failure_code: null, kind: null },
  ] satisfies {
    status: NewCloudAgentSessionRun['status'];
    failure_code: NewCloudAgentSessionRun['failure_code'];
    kind: 'failed' | 'system_interrupted' | null;
  }[])(
    'projects $status / $failure_code from the latest run across sidebar reads',
    async ({ status, failure_code, kind }) => {
      await insertRuns([
        {
          message_id: 'msg_old',
          status: 'failed',
          failure_code: 'assistant_error',
          queued_at: INITIAL_TIME,
          terminal_at: '2026-08-27T00:00:00.000Z',
        },
        {
          message_id: 'msg_latest',
          status,
          failure_code,
          queued_at: LATER_TIME,
          terminal_at:
            status === 'queued' || status === 'accepted' ? null : '2026-08-26 01:16:12.945+00',
        },
      ]);
      const caller = createCaller({ user });
      const expected = {
        latest_run_status: status,
        latest_run_failure_kind: kind,
        latest_run_terminal_at:
          status === 'queued' || status === 'accepted' ? null : '2026-08-26T01:16:12.945Z',
      };
      const list = await caller.list({ organizationId: null });
      const search = await caller.search({ search_string: 'Grouped', organizationId: null });
      const details = await caller.worktreeDetails({
        worktreeIds: [WORKTREE_ID],
        organizationId: null,
      });

      expect(list.cliSessions).toEqual([expect.objectContaining(expected)]);
      expect(search.results).toEqual([expect.objectContaining(expected)]);
      expect(details.worktrees[WORKTREE_ID].sessions).toEqual([expect.objectContaining(expected)]);
      expect(await caller.get({ session_id: SESSION_ID })).toMatchObject(expected);
      expect(
        await caller.getByCloudAgentSessionId({ cloud_agent_session_id: WORKSPACE_ID })
      ).toMatchObject(expected);
      expect(mockGetRuntimeSession).not.toHaveBeenCalled();
    }
  );

  it('returns the requested runtime older completed outcome, not a newer unrelated failure, from single-table reads', async () => {
    await insertRuns([
      {
        message_id: 'msg_requested_latest',
        status: 'completed',
        failure_code: null,
        queued_at: LATER_TIME,
        terminal_at: '2026-08-26T02:00:00.000Z',
      },
    ]);
    await insertUnrelatedFailedRun();

    const expected = {
      latest_run_status: 'completed',
      latest_run_failure_kind: null,
      latest_run_terminal_at: '2026-08-26T02:00:00.000Z',
    };
    const caller = createCaller({ user });
    expect(await caller.get({ session_id: SESSION_ID })).toMatchObject(expected);
    expect(
      await caller.getByCloudAgentSessionId({ cloud_agent_session_id: WORKSPACE_ID })
    ).toMatchObject(expected);

    mockGetRuntimeSession.mockResolvedValueOnce({
      sessionId: WORKSPACE_ID,
      userId: USER_ID,
      execution: null,
      timestamp: 1,
      version: 1,
    });
    expect(await caller.getWithRuntimeState({ session_id: SESSION_ID })).toMatchObject(expected);
  });

  it('returns null run fields for a local session alongside an unrelated failed runtime', async () => {
    const localSessionId = `ses_${'e'.repeat(26)}`;
    await insertSession({ session_id: localSessionId, cloud_agent_session_id: null });
    await insertUnrelatedFailedRun();

    expect(await createCaller({ user }).get({ session_id: localSessionId })).toMatchObject({
      latest_run_status: null,
      latest_run_failure_kind: null,
      latest_run_terminal_at: null,
    });
  });

  it('returns null run fields for a runtime with no runs alongside an unrelated failed runtime', async () => {
    await db.insert(cloud_agent_sessions).values({
      cloud_agent_session_id: WORKSPACE_ID,
      kilo_session_id: SESSION_ID,
      initial_message_id: 'msg_initial',
      created_at: INITIAL_TIME,
    });
    await insertUnrelatedFailedRun();

    const expected = {
      latest_run_status: null,
      latest_run_failure_kind: null,
      latest_run_terminal_at: null,
    };
    const caller = createCaller({ user });
    expect(await caller.get({ session_id: SESSION_ID })).toMatchObject(expected);
    expect(
      await caller.getByCloudAgentSessionId({ cloud_agent_session_id: WORKSPACE_ID })
    ).toMatchObject(expected);
  });

  it('returns a workspace whose chats exist only in the manifest', async () => {
    const manifestWorktreeId = 'worktree_cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const manifestSessionId = 'ses_cccccccccccccccccccccccccc';
    const manifestCloudId = 'workspace_cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: manifestWorktreeId,
      kilo_user_id: user.id,
      name: 'Manifest only workspace',
      git_url: 'https://github.com/o/r',
      git_branch: 'feature/manifest',
      session_manifest: [
        {
          sessionId: manifestSessionId,
          cloudAgentSessionId: manifestCloudId,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });

    const details = await createCaller({ user }).worktreeDetails({
      worktreeIds: [manifestWorktreeId],
      organizationId: null,
    });

    expect(details.worktrees[manifestWorktreeId]).toMatchObject({
      name: 'Manifest only workspace',
      branch: 'feature/manifest',
      sessions: [
        expect.objectContaining({
          sessionId: manifestSessionId,
          sessionStatus: 'idle',
        }),
      ],
    });
  });

  it('keeps a PG-only backfilled chat with its legacy status and workspace title', async () => {
    const backfilledWorktreeId = newWorktreeId();
    const backfilledSessionId = 'ses_dddddddddddddddddddddddddd';
    const backfilledCloudId = 'workspace_dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: backfilledWorktreeId,
      kilo_user_id: user.id,
      name: 'Backfilled workspace',
      git_url: 'https://github.com/o/r',
      git_branch: 'feature/backfill',
      session_manifest: [
        {
          sessionId: backfilledSessionId,
          cloudAgentSessionId: backfilledCloudId,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    // The manifest names the chat but Session Sync never adopted it, so only its scoped legacy
    // row carries the title and status the sidebar already shows.
    await insertSession({
      session_id: backfilledSessionId,
      cloud_agent_session_id: backfilledCloudId,
      cloud_agent_worktree_id: backfilledWorktreeId,
      status: 'idle',
      title: 'Delta legacy title',
    });
    // This suite registers its module mocks before it imports the router, so the mock module is
    // read through the registry rather than a static import that would load the real one.
    jest
      .requireMock<{
        getHostedSessionSummaries: jest.Mock<
          (scope: unknown, ids: readonly string[]) => Promise<{ ok: true; value: unknown[] }>
        >;
      }>('@/lib/cloud-agent/session-sync-summaries')
      .getHostedSessionSummaries.mockResolvedValueOnce({ ok: true, value: [] });

    const details = await createCaller({ user }).worktreeDetails({
      worktreeIds: [backfilledWorktreeId],
      organizationId: null,
    });

    const worktree = details.worktrees[backfilledWorktreeId];
    expect(worktree.sessions).toEqual([
      expect.objectContaining({ sessionId: backfilledSessionId, sessionStatus: 'idle' }),
    ]);
    expect(worktree.defaultTitle).toBe('Delta legacy title');
  });

  it('titles a workspace from its earliest chat, not from a later summarized one', async () => {
    const titledWorktreeId = newWorktreeId();
    const firstSessionId = 'ses_dddddddddddddddddddddddddd';
    const laterSessionId = 'ses_eeeeeeeeeeeeeeeeeeeeeeeeee';
    const firstCloudId = 'workspace_dddddddd-dddd-4ddd-8ddd-dddddddddd01';
    const laterCloudId = 'workspace_dddddddd-dddd-4ddd-8ddd-dddddddddd02';
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: titledWorktreeId,
      kilo_user_id: user.id,
      git_url: 'https://github.com/o/r',
      git_branch: 'feature/title',
      session_manifest: [
        {
          sessionId: firstSessionId,
          cloudAgentSessionId: firstCloudId,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        {
          sessionId: laterSessionId,
          cloudAgentSessionId: laterCloudId,
          createdAt: '2026-01-02T00:00:00.000Z',
        },
      ],
    });
    await insertSession({
      session_id: firstSessionId,
      cloud_agent_session_id: firstCloudId,
      cloud_agent_worktree_id: titledWorktreeId,
      status: 'idle',
      title: 'First legacy title',
    });
    // Only the later chat has a summary; the earliest chat is still waiting for its own.
    jest
      .requireMock<{
        getHostedSessionSummaries: jest.Mock<
          (scope: unknown, ids: readonly string[]) => Promise<{ ok: true; value: unknown[] }>
        >;
      }>('@/lib/cloud-agent/session-sync-summaries')
      .getHostedSessionSummaries.mockResolvedValueOnce({
        ok: true,
        value: [
          {
            sessionID: laterSessionId,
            tenant: { type: 'user', id: 'user-1' },
            title: 'Later chat title',
            status: 'idle',
            statusUpdatedAt: null,
            createdAt: 2,
            updatedAt: 3,
            lastActivityAt: 3,
            cloudAgentSessionId: laterCloudId,
            createdOnPlatform: 'cloud-agent-web',
          },
        ],
      });

    const details = await createCaller({ user }).worktreeDetails({
      worktreeIds: [titledWorktreeId],
      organizationId: null,
    });

    expect(details.worktrees[titledWorktreeId].defaultTitle).toBe('First legacy title');
  });

  it('keeps an older legacy root beside a newer manifest chat on a partially backfilled workspace', async () => {
    const manifestWorktreeId = newWorktreeId();
    const manifestSessionId = 'ses_cccccccccccccccccccccccccc';
    const manifestCloudId = 'workspace_cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const olderSessionId = 'ses_eeeeeeeeeeeeeeeeeeeeeeeeee';
    const olderCloudId = 'workspace_eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: manifestWorktreeId,
      kilo_user_id: user.id,
      git_url: 'https://github.com/o/r',
      git_branch: 'feature/partial',
      session_manifest: [
        {
          sessionId: manifestSessionId,
          cloudAgentSessionId: manifestCloudId,
          createdAt: '2026-01-02T00:00:00.000Z',
        },
      ],
    });
    // The manifest chat also has a stale legacy row; the manifest/Session Sync answer wins.
    await insertSession({
      session_id: manifestSessionId,
      cloud_agent_session_id: manifestCloudId,
      cloud_agent_worktree_id: manifestWorktreeId,
      status: 'busy',
      title: 'Stale legacy title',
    });
    await insertSession({
      session_id: olderSessionId,
      cloud_agent_session_id: olderCloudId,
      cloud_agent_worktree_id: manifestWorktreeId,
      status: 'question',
      title: 'Older pre-manifest chat',
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    });

    const details = await createCaller({ user }).worktreeDetails({
      worktreeIds: [manifestWorktreeId],
      organizationId: null,
    });

    const sessions = details.worktrees[manifestWorktreeId].sessions;
    expect(sessions.find(session => session.sessionId === manifestSessionId)).toMatchObject({
      sessionStatus: 'idle',
    });
    expect(sessions.find(session => session.sessionId === olderSessionId)).toMatchObject({
      sessionStatus: 'question',
    });
    expect(sessions).toHaveLength(2);
  });

  it('returns nulls without run telemetry or a cloud session and isolates sibling outcomes', async () => {
    const sibling = await insertSession({ cloud_agent_session_id: null });
    await insertRuns([{ message_id: 'msg_failed', status: 'failed', queued_at: INITIAL_TIME }]);
    const caller = createCaller({ user });
    const details = await caller.worktreeDetails({
      worktreeIds: [WORKTREE_ID],
      organizationId: null,
    });
    expect(details.worktrees[WORKTREE_ID].sessions).toContainEqual(
      expect.objectContaining({
        sessionId: sibling.session_id,
        latest_run_status: null,
        latest_run_failure_kind: null,
        latest_run_terminal_at: null,
      })
    );
    await db
      .delete(cloud_agent_sessions)
      .where(eq(cloud_agent_sessions.cloud_agent_session_id, WORKSPACE_ID));
    expect(
      await caller.getByCloudAgentSessionId({ cloud_agent_session_id: WORKSPACE_ID })
    ).toMatchObject({
      latest_run_status: null,
      latest_run_failure_kind: null,
      latest_run_terminal_at: null,
    });
  });

  it('sorts unknown queue timestamps last and breaks equal timestamps deterministically', async () => {
    await insertRuns([
      { message_id: 'msg_unknown', status: 'failed', queued_at: null },
      { message_id: 'msg_a', status: 'failed', queued_at: LATER_TIME },
      { message_id: 'msg_z', status: 'completed', queued_at: LATER_TIME },
    ]);
    expect(
      await createCaller({ user }).getByCloudAgentSessionId({
        cloud_agent_session_id: WORKSPACE_ID,
      })
    ).toMatchObject({
      latest_run_status: 'completed',
      latest_run_failure_kind: null,
      latest_run_terminal_at: null,
    });
  });

  it('preserves a terminal failure and ISO timestamp despite a stale persisted busy status', async () => {
    await insertRuns([
      {
        message_id: 'msg_failed',
        status: 'failed',
        queued_at: INITIAL_TIME,
        terminal_at: '2026-08-26 01:16:12.945+00',
      },
    ]);
    await db
      .update(cli_sessions_v2)
      .set({
        pr_url: PR_URL,
        pr_number: 42,
        platform: 'github',
        pr_link_verified_at: INITIAL_TIME,
        status: 'busy',
        status_updated_at: '2026-08-26 01:15:12.945+00',
      })
      .where(eq(cli_sessions_v2.session_id, SESSION_ID));
    mockGetRuntimeSession.mockResolvedValueOnce({
      sessionId: WORKSPACE_ID,
      userId: USER_ID,
      execution: null,
      timestamp: 1,
      version: 1,
    });
    expect(
      await createCaller({ user }).getWithRuntimeState({ session_id: SESSION_ID })
    ).toMatchObject({
      latest_run_status: 'failed',
      latest_run_failure_kind: 'failed',
      latest_run_terminal_at: '2026-08-26T01:16:12.945Z',
    });
    const details = await createCaller({ user }).worktreeDetails({
      worktreeIds: [WORKTREE_ID],
      organizationId: null,
    });
    expect(details.worktrees[WORKTREE_ID].prSession).toMatchObject({
      session_id: SESSION_ID,
      latest_run_status: 'failed',
      latest_run_failure_kind: 'failed',
      latest_run_terminal_at: '2026-08-26T01:16:12.945Z',
    });
    expect(details.worktrees[WORKTREE_ID].sessions).toContainEqual(
      expect.objectContaining({
        sessionId: SESSION_ID,
        sessionStatus: 'busy',
        sessionStatusUpdatedAt: '2026-08-26T01:15:12.945Z',
        latest_run_terminal_at: '2026-08-26T01:16:12.945Z',
      })
    );
  });
});

describe('cliSessionsV2 worktreeDetails and persistent names', () => {
  it('returns defaults for existing worktrees without metadata and omits unknown or foreign groups', async () => {
    const foreignId = newWorktreeId();
    await insertSession({ kilo_user_id: OTHER_USER_ID, cloud_agent_worktree_id: foreignId });
    const result = await createCaller({ user }).worktreeDetails({
      worktreeIds: [WORKTREE_ID, WORKTREE_ID, newWorktreeId(), foreignId],
      organizationId: null,
    });

    expect(result).toEqual({
      worktrees: {
        [WORKTREE_ID]: {
          name: null,
          defaultTitle: ownershipRow.title,
          branch: null,
          folderId: null,
          sidebarPosition: null,
          parentWorktreeId: null,
          baseBranch: null,
          baseSha: null,
          createdAt: new Date(ownershipRow.created_at).toISOString(),
          prSession: null,
          sessions: [
            {
              sessionId: SESSION_ID,
              sessionStatus: null,
              sessionStatusUpdatedAt: null,
              latest_run_status: null,
              latest_run_failure_kind: null,
              latest_run_terminal_at: null,
              updatedAt: new Date(ownershipRow.updated_at).toISOString(),
            },
          ],
        },
      },
    });
    expect(await readWorktree()).toBeUndefined();
  });

  it('returns activity membership only for owned roots in the exact current scope', async () => {
    const sibling = await insertSession({
      status: 'busy',
      status_updated_at: '2026-04-29 01:16:12.945+00',
      updated_at: '2026-04-29 01:17:12.945+00',
    });
    await insertSession({ kilo_user_id: OTHER_USER_ID, status: 'question' });
    await insertSession({ organization_id: ORGANIZATION_ID, status: 'permission' });
    await insertSession({ organization_id: OTHER_ORGANIZATION_ID, status: 'question' });
    await insertSession({ parent_session_id: SESSION_ID, status: 'permission' });
    const otherWorktreeId = newWorktreeId();
    const otherWorktreeSession = await insertSession({
      cloud_agent_worktree_id: otherWorktreeId,
      status: 'retry',
    });

    const details = await createCaller({ user }).worktreeDetails({
      worktreeIds: [WORKTREE_ID, otherWorktreeId],
      organizationId: null,
    });

    expect(details.worktrees[WORKTREE_ID].sessions).toEqual(
      [
        {
          sessionId: SESSION_ID,
          sessionStatus: null,
          sessionStatusUpdatedAt: null,
          latest_run_status: null,
          latest_run_failure_kind: null,
          latest_run_terminal_at: null,
          updatedAt: new Date(ownershipRow.updated_at).toISOString(),
        },
        {
          sessionId: sibling.session_id,
          sessionStatus: 'busy',
          sessionStatusUpdatedAt: '2026-04-29T01:16:12.945Z',
          latest_run_status: null,
          latest_run_failure_kind: null,
          latest_run_terminal_at: null,
          updatedAt: '2026-04-29T01:17:12.945Z',
        },
      ].sort((a, b) => a.sessionId.localeCompare(b.sessionId))
    );
    expect(details.worktrees[otherWorktreeId].sessions).toEqual([
      {
        sessionId: otherWorktreeSession.session_id,
        sessionStatus: 'retry',
        sessionStatusUpdatedAt: null,
        latest_run_status: null,
        latest_run_failure_kind: null,
        latest_run_terminal_at: null,
        updatedAt: new Date(otherWorktreeSession.updated_at).toISOString(),
      },
    ]);
    expect(mockFetchSessionSnapshot).not.toHaveBeenCalled();
    expect(mockGetRuntimeSession).not.toHaveBeenCalled();
  });

  it('derives the first root from full history rather than recent, searched, filtered, or capped rows', async () => {
    await db
      .update(cli_sessions_v2)
      .set({
        title: 'Original worktree purpose',
        created_on_platform: 'cli',
        git_url: 'https://github.com/worktree-tests/original',
        created_at: '2020-01-01T00:00:00.000Z',
        updated_at: '2020-01-01T00:00:00.000Z',
        status: 'question',
        status_updated_at: '2020-01-01 00:00:00+00',
      })
      .where(eq(cli_sessions_v2.session_id, SESSION_ID));
    await db.insert(cli_sessions_v2).values(
      Array.from({ length: 205 }, () =>
        makeSession({
          title: 'Visible sibling',
          git_url: GIT_URL,
        })
      )
    );
    const caller = createCaller({ user });
    const recent = await caller.list({
      organizationId: null,
      worktreeId: WORKTREE_ID,
      limit: 200,
      createdOnPlatform: 'cloud-agent-web',
      gitUrl: GIT_URL,
      updatedSince: INITIAL_TIME,
    });
    const search = await caller.search({
      search_string: 'Visible',
      organizationId: null,
      limit: 50,
    });
    const details = await caller.worktreeDetails({
      worktreeIds: [WORKTREE_ID],
      organizationId: null,
    });

    expect(recent.cliSessions).toHaveLength(200);
    expect(recent.cliSessions.some(session => session.session_id === SESSION_ID)).toBe(false);
    expect(search.results.some(session => session.session_id === SESSION_ID)).toBe(false);
    expect(details.worktrees[WORKTREE_ID].defaultTitle).toBe('Original worktree purpose');
    expect(details.worktrees[WORKTREE_ID].sessions).toHaveLength(206);
    expect(details.worktrees[WORKTREE_ID].sessions).toContainEqual({
      sessionId: SESSION_ID,
      sessionStatus: 'question',
      sessionStatusUpdatedAt: '2020-01-01T00:00:00.000Z',
      latest_run_status: null,
      latest_run_failure_kind: null,
      latest_run_terminal_at: null,
      updatedAt: '2020-01-01T00:00:00.000Z',
    });
    expect(mockFetchSessionSnapshot).not.toHaveBeenCalled();
  });

  it.each([null, '', '  \t\n', `New session - ${INITIAL_TIME}`, `Child session - ${INITIAL_TIME}`])(
    'does not use a later real title when the first title is %p',
    async title => {
      await db
        .update(cli_sessions_v2)
        .set({ title })
        .where(eq(cli_sessions_v2.session_id, SESSION_ID));
      await insertSession({ title: 'Later real title' });

      const details = await createCaller({ user }).worktreeDetails({
        worktreeIds: [WORKTREE_ID],
        organizationId: null,
      });

      expect(details.worktrees[WORKTREE_ID]).toMatchObject({
        name: null,
        defaultTitle: null,
        prSession: null,
      });
    }
  );

  it.each(['New session - implementation plan', `New session - ${INITIAL_TIME} notes`])(
    'does not suppress a real title that only resembles a CLI placeholder: %s',
    async title => {
      await db
        .update(cli_sessions_v2)
        .set({ title })
        .where(eq(cli_sessions_v2.session_id, SESSION_ID));
      const details = await createCaller({ user }).worktreeDetails({
        worktreeIds: [WORKTREE_ID],
        organizationId: null,
      });
      expect(details.worktrees[WORKTREE_ID].defaultTitle).toBe(title);
    }
  );

  it('keeps a hidden first placeholder authoritative and observes its later real title without caching', async () => {
    await db
      .update(cli_sessions_v2)
      .set({ title: null, created_on_platform: 'unknown' })
      .where(eq(cli_sessions_v2.session_id, SESSION_ID));
    const sibling = await insertSession({ title: 'Visible sibling' });
    const caller = createCaller({ user });
    const list = await caller.list({ organizationId: null, worktreeId: WORKTREE_ID });
    expect(list.cliSessions.map(session => session.session_id)).toEqual([sibling.session_id]);
    expect(
      (await caller.worktreeDetails({ worktreeIds: [WORKTREE_ID], organizationId: null }))
        .worktrees[WORKTREE_ID].defaultTitle
    ).toBeNull();

    await db
      .update(cli_sessions_v2)
      .set({ title: 'Generated first title' })
      .where(eq(cli_sessions_v2.session_id, SESSION_ID));
    expect(
      (
        await createCaller({ user }).worktreeDetails({
          worktreeIds: [WORKTREE_ID],
          organizationId: null,
        })
      ).worktrees[WORKTREE_ID].defaultTitle
    ).toBe('Generated first title');
  });

  it('breaks creation ties by session ID, ignores child titles, and advances only when the first root is removed', async () => {
    const tied = await insertSession({
      session_id: 'ses_00000000000000000000000000',
      title: 'First tied root',
      created_at: INITIAL_TIME,
    });
    await insertSession({
      parent_session_id: SESSION_ID,
      title: 'Child must not name the worktree',
      created_at: '2020-01-01T00:00:00.000Z',
    });
    const caller = createCaller({ user });
    expect(
      (await caller.worktreeDetails({ worktreeIds: [WORKTREE_ID], organizationId: null }))
        .worktrees[WORKTREE_ID].defaultTitle
    ).toBe(tied.title);

    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, tied.session_id));
    expect(
      (await caller.worktreeDetails({ worktreeIds: [WORKTREE_ID], organizationId: null }))
        .worktrees[WORKTREE_ID].defaultTitle
    ).toBe(ownershipRow.title);
  });

  it('persists trimmed worktree names for OAuth owners independently of chat titles, timestamps, and later title promotion', async () => {
    await insertSession({ title: 'Independent sibling' });
    const before = await readSessions();
    const caller = createCaller({ user });
    await expect(
      caller.renameWorktree({
        worktreeId: WORKTREE_ID,
        organizationId: null,
        name: '  Custom worktree name  ',
      })
    ).resolves.toEqual({ name: 'Custom worktree name' });

    const persisted = await readWorktree();
    expect(persisted).toMatchObject({
      worktree_id: WORKTREE_ID,
      kilo_user_id: USER_ID,
      organization_id: null,
      name: 'Custom worktree name',
    });
    expect(await readSessions()).toEqual(before);
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
    expect(user.total_microdollars_acquired).toBe(0);

    await db
      .update(cli_sessions_v2)
      .set({ title: 'New automatic first title' })
      .where(eq(cli_sessions_v2.session_id, SESSION_ID));
    // The rename above created the workspace manifest, so the detail read now takes its title
    // from Session Sync; in production that summary carries the renamed chat title.
    mockHostedSummariesOnce([hostedSummary(SESSION_ID, 'New automatic first title')]);
    const reloaded = await createCaller({ user }).worktreeDetails({
      worktreeIds: [WORKTREE_ID],
      organizationId: null,
    });
    expect(reloaded.worktrees[WORKTREE_ID]).toMatchObject({
      name: 'Custom worktree name',
      defaultTitle: 'New automatic first title',
      prSession: null,
    });

    await db
      .update(cloud_agent_worktrees)
      .set({ updated_at: INITIAL_TIME })
      .where(eq(cloud_agent_worktrees.worktree_id, WORKTREE_ID));
    await caller.renameWorktree({
      worktreeId: WORKTREE_ID,
      organizationId: null,
      name: 'Second name',
    });
    const renamed = await readWorktree();
    expect(renamed.created_at).toBe(persisted.created_at);
    expect(new Date(renamed.updated_at).getTime()).toBeGreaterThan(
      new Date(INITIAL_TIME).getTime()
    );
    expect(renamed.name).toBe('Second name');
  });

  it.each([null, ORGANIZATION_ID])(
    'backdates lazy rename metadata to the oldest authorized member (organization=%s)',
    async organizationId => {
      await db
        .update(cli_sessions_v2)
        .set({ organization_id: organizationId })
        .where(eq(cli_sessions_v2.session_id, SESSION_ID));
      const oldest = await insertSession({
        organization_id: organizationId,
        cloud_agent_session_id: 'agent_legacy_session',
        created_at: '2020-01-02 03:04:05.678+00',
      });
      await insertSession({
        kilo_user_id: OTHER_USER_ID,
        organization_id: organizationId,
        created_at: '2010-01-01T00:00:00.000Z',
      });
      await insertSession({
        organization_id: organizationId === null ? ORGANIZATION_ID : null,
        created_at: '2010-01-01T00:00:00.000Z',
      });
      await insertSession({
        organization_id: organizationId,
        parent_session_id: oldest.session_id,
        cloud_agent_session_id: null,
        cloud_agent_session_scope_id: 'agent_legacy_session',
      });
      const sessionsBeforeRename = await readSessions();
      expect(await readWorktree()).toBeUndefined();

      await expect(
        createCaller({ user }).renameWorktree({
          worktreeId: WORKTREE_ID,
          organizationId,
          name: 'Historical worktree',
        })
      ).resolves.toEqual({ name: 'Historical worktree' });

      const worktree = await readWorktree();
      expect(worktree).toMatchObject({
        kilo_user_id: USER_ID,
        organization_id: organizationId,
        name: 'Historical worktree',
        session_manifest: [
          {
            sessionId: oldest.session_id,
            cloudAgentSessionId: 'agent_legacy_session',
            createdAt: '2020-01-02T03:04:05.678Z',
          },
          { sessionId: SESSION_ID, cloudAgentSessionId: WORKSPACE_ID, createdAt: INITIAL_TIME },
        ],
      });
      expect(worktree.created_at).toBe(oldest.created_at);
      expect(await readSessions()).toEqual(sessionsBeforeRename);
    }
  );

  it('safely serializes concurrent first renames without duplicating metadata or changing ownership', async () => {
    const caller = createCaller({ user });
    const results = await Promise.all(
      ['First name', 'Second name'].map(name =>
        caller.renameWorktree({
          worktreeId: WORKTREE_ID,
          organizationId: null,
          name,
        })
      )
    );

    expect(results).toEqual([{ name: 'First name' }, { name: 'Second name' }]);
    const worktree = await readWorktree();
    expect(['First name', 'Second name']).toContain(worktree.name);
    expect(worktree).toMatchObject({ kilo_user_id: USER_ID, organization_id: null });
    expect((await readSessions())[0].title).toBe(ownershipRow.title);
  });

  it('rolls back a first rename when the last root is concurrently deleted', async () => {
    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const deletion = db.transaction(async tx => {
      await tx.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, SESSION_ID));
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      locked.resolve(rows[0].pid);
      await release.promise;
    });
    const pid = await locked.promise;
    const rename = createCaller({ user }).renameWorktree({
      worktreeId: WORKTREE_ID,
      organizationId: null,
      name: 'Disappearing worktree',
    });
    const result = Promise.allSettled([rename]);
    try {
      let blocked = false;
      for (let attempt = 0; attempt < 2_000 && !blocked; attempt++) {
        const { rows } = await db.execute(sql`
          SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
          AND wait_event_type = 'Lock' AND ${pid} = ANY(pg_blocking_pids(pid))
        `);
        blocked = rows.length > 0;
      }
      expect(blocked).toBe(true);
    } finally {
      release.resolve();
      await deletion;
      await result;
    }
    await expect(rename).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await readWorktree()).toBeUndefined();
  });

  it('requires an existing owned worktree and never inserts metadata for a foreign or missing group', async () => {
    const missingId = newWorktreeId();
    await expect(
      createCaller({ user: otherUser }).renameWorktree({
        worktreeId: WORKTREE_ID,
        organizationId: null,
        name: 'Stolen name',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      createCaller({ user }).renameWorktree({
        worktreeId: missingId,
        organizationId: null,
        name: 'Missing name',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      createCaller({ user }).renameWorktree({
        worktreeId: missingId,
        organizationId: crypto.randomUUID(),
        name: 'Missing organization',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(
      await db
        .select()
        .from(cloud_agent_worktrees)
        .where(inArray(cloud_agent_worktrees.worktree_id, [WORKTREE_ID, missingId]))
    ).toEqual([]);
  });

  it.each([
    { kilo_user_id: OTHER_USER_ID, organization_id: null },
    { kilo_user_id: USER_ID, organization_id: ORGANIZATION_ID },
  ])('never claims or exposes conflicting immutable metadata: %p', async owner => {
    await db
      .insert(cloud_agent_worktrees)
      .values({ worktree_id: WORKTREE_ID, ...owner, name: 'Private name' });
    const before = await readWorktree();
    const caller = createCaller({ user });

    await expect(
      caller.renameWorktree({ worktreeId: WORKTREE_ID, organizationId: null, name: 'Wrong name' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      caller.worktreeDetails({ worktreeIds: [WORKTREE_ID], organizationId: null })
    ).resolves.toEqual({ worktrees: {} });
    expect(await readWorktree()).toEqual(before);
  });

  it('enforces owner and exact personal/organization scope for worktree reads and renames', async () => {
    const orgWorktreeId = newWorktreeId();
    const orgSession = await insertSession({
      cloud_agent_worktree_id: orgWorktreeId,
      organization_id: ORGANIZATION_ID,
      title: 'Organization first chat',
    });
    const caller = createCaller({ user });
    await caller.renameWorktree({
      worktreeId: orgWorktreeId,
      organizationId: ORGANIZATION_ID,
      name: 'Organization name',
    });

    expect(
      (
        await caller.worktreeDetails({
          worktreeIds: [WORKTREE_ID, orgWorktreeId],
          organizationId: null,
        })
      ).worktrees
    ).toEqual({
      [WORKTREE_ID]: {
        name: null,
        defaultTitle: ownershipRow.title,
        branch: null,
        folderId: null,
        sidebarPosition: null,
        parentWorktreeId: null,
        baseBranch: null,
        baseSha: null,
        createdAt: new Date(ownershipRow.created_at).toISOString(),
        prSession: null,
        sessions: [
          {
            sessionId: SESSION_ID,
            sessionStatus: null,
            sessionStatusUpdatedAt: null,
            latest_run_status: null,
            latest_run_failure_kind: null,
            latest_run_terminal_at: null,
            updatedAt: new Date(ownershipRow.updated_at).toISOString(),
          },
        ],
      },
    });
    // The rename created the organization workspace manifest; its detail title now comes from the
    // Session Sync summary, which carries the chat title.
    mockHostedSummariesOnce([hostedSummary(orgSession.session_id, 'Organization first chat')]);
    expect(
      (
        await caller.worktreeDetails({
          worktreeIds: [WORKTREE_ID, orgWorktreeId],
          organizationId: ORGANIZATION_ID,
        })
      ).worktrees
    ).toEqual({
      [orgWorktreeId]: expect.objectContaining({
        name: 'Organization name',
        defaultTitle: 'Organization first chat',
        prSession: null,
      }),
    });
    for (const organizationId of [null, OTHER_ORGANIZATION_ID]) {
      await expect(
        caller.renameWorktree({ worktreeId: orgWorktreeId, organizationId, name: 'Wrong scope' })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    await expect(
      caller.renameWorktree({
        worktreeId: WORKTREE_ID,
        organizationId: ORGANIZATION_ID,
        name: 'Wrong scope',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      createCaller({ user: otherUser }).worktreeDetails({
        worktreeIds: [orgWorktreeId],
        organizationId: ORGANIZATION_ID,
      })
    ).resolves.toEqual({ worktrees: {} });
    await expect(
      createCaller({ user: otherUser }).renameWorktree({
        worktreeId: orgWorktreeId,
        organizationId: ORGANIZATION_ID,
        name: 'Other member',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it.each(['removed membership', 'deleted organization'])(
    'soft-hides a worktree with %s even for a Kilo admin',
    async loss => {
      await db
        .update(cli_sessions_v2)
        .set({ organization_id: ORGANIZATION_ID })
        .where(eq(cli_sessions_v2.session_id, SESSION_ID));
      await createCaller({ user }).renameWorktree({
        worktreeId: WORKTREE_ID,
        organizationId: ORGANIZATION_ID,
        name: 'Owned org group',
      });
      if (loss === 'deleted organization') {
        await db
          .update(organizations)
          .set({ deleted_at: INITIAL_TIME })
          .where(eq(organizations.id, ORGANIZATION_ID));
      } else {
        await db
          .delete(organization_memberships)
          .where(
            and(
              eq(organization_memberships.kilo_user_id, USER_ID),
              eq(organization_memberships.organization_id, ORGANIZATION_ID)
            )
          );
      }

      for (const currentUser of [user, { ...user, is_admin: true }]) {
        const caller = createCaller({ user: currentUser });
        await expect(
          caller.worktreeDetails({ worktreeIds: [WORKTREE_ID], organizationId: ORGANIZATION_ID })
        ).resolves.toEqual({ worktrees: {} });
        await expect(
          caller.renameWorktree({
            worktreeId: WORKTREE_ID,
            organizationId: ORGANIZATION_ID,
            name: 'No longer authorized',
          })
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      }
      expect((await readWorktree()).name).toBe('Owned org group');
    }
  );

  it('enforces the live SSO policy for a member reading or renaming an SSO organization worktree', async () => {
    const orgWorktreeId = newWorktreeId();
    await insertSession({
      cloud_agent_worktree_id: orgWorktreeId,
      organization_id: ORGANIZATION_ID,
      title: 'SSO organization first chat',
    });
    const caller = createCaller({ user });
    await caller.renameWorktree({
      worktreeId: orgWorktreeId,
      organizationId: ORGANIZATION_ID,
      name: 'SSO organization group',
    });
    await db.insert(organization_sso_domains).values({
      organization_id: ORGANIZATION_ID,
      domain: `worktree-sso-${crypto.randomUUID()}.example.test`,
    });
    try {
      await expect(
        caller.worktreeDetails({ worktreeIds: [orgWorktreeId], organizationId: ORGANIZATION_ID })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'This organization requires SSO sign-in',
      });
      await expect(
        caller.renameWorktree({
          worktreeId: orgWorktreeId,
          organizationId: ORGANIZATION_ID,
          name: 'Renamed before SSO sign-in',
        })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'This organization requires SSO sign-in',
      });
    } finally {
      await db
        .delete(organization_sso_domains)
        .where(eq(organization_sso_domains.organization_id, ORGANIZATION_ID));
    }
  });

  it('enforces the live SSO policy for inherited parent-organization access to a child worktree', async () => {
    const [parent] = await db
      .insert(organizations)
      .values({
        name: 'Inherited SSO parent organization',
        created_by_kilo_user_id: USER_ID,
      })
      .returning({ id: organizations.id });
    const [child] = await db
      .insert(organizations)
      .values({
        name: 'Inherited SSO child organization',
        created_by_kilo_user_id: USER_ID,
        parent_organization_id: parent.id,
      })
      .returning({ id: organizations.id });
    const inheritedWorktreeId = newWorktreeId();
    const inheritedSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
    const inheritedCloudSessionId = `workspace_${crypto.randomUUID()}`;
    await db.insert(organization_memberships).values({
      kilo_user_id: USER_ID,
      organization_id: parent.id,
      role: 'owner',
    });
    await db.insert(organization_sso_domains).values({
      organization_id: parent.id,
      domain: `inherited-worktree-sso-${crypto.randomUUID()}.example.test`,
    });
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: inheritedWorktreeId,
      kilo_user_id: USER_ID,
      organization_id: child.id,
      name: 'Inherited child workspace',
      session_manifest: [
        {
          sessionId: inheritedSessionId,
          cloudAgentSessionId: inheritedCloudSessionId,
          createdAt: INITIAL_TIME,
        },
      ],
    });
    try {
      const caller = createCaller({ user });
      await expect(
        caller.worktreeDetails({
          worktreeIds: [inheritedWorktreeId],
          organizationId: child.id,
        })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'This organization requires SSO sign-in',
      });
      await expect(
        caller.renameWorktree({
          worktreeId: inheritedWorktreeId,
          organizationId: child.id,
          name: 'Renamed before SSO sign-in',
        })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'This organization requires SSO sign-in',
      });
    } finally {
      await db
        .delete(cloud_agent_worktrees)
        .where(eq(cloud_agent_worktrees.worktree_id, inheritedWorktreeId));
      await db
        .delete(organization_memberships)
        .where(inArray(organization_memberships.organization_id, [parent.id, child.id]));
      await db.delete(organizations).where(eq(organizations.id, child.id));
      await db.delete(organizations).where(eq(organizations.id, parent.id));
    }
  });

  it.each([false, true])(
    'refuses renames and hides deleting metadata (completed=%s)',
    async completed => {
      await db.insert(cloud_agent_worktrees).values({
        worktree_id: WORKTREE_ID,
        kilo_user_id: USER_ID,
        name: completed ? null : 'Preserved pending name',
        deletion_started_at: INITIAL_TIME,
        deletion_completed_at: completed ? LATER_TIME : null,
      });
      const before = await readWorktree();
      const caller = createCaller({ user });

      await expect(
        caller.renameWorktree({
          worktreeId: WORKTREE_ID,
          organizationId: null,
          name: 'Resurrected name',
        })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(
        caller.worktreeDetails({ worktreeIds: [WORKTREE_ID], organizationId: null })
      ).resolves.toEqual({ worktrees: {} });
      expect(await readWorktree()).toEqual(before);
    }
  );
});

describe('cliSessionsV2 worktree PR projection', () => {
  it.each([null, ORGANIZATION_ID])(
    'refreshes a historical search-only pending PR through the existing tenant batch (organization=%s)',
    async organizationId => {
      await db
        .update(cli_sessions_v2)
        .set({
          organization_id: organizationId,
          title: 'Historical pending PR',
          git_url: GIT_URL,
          git_branch: BRANCH,
          platform: 'github',
          pr_url: PR_URL,
          pr_number: 42,
          pr_head_ref: BRANCH,
          pr_link_verified_at: INITIAL_TIME,
          created_at: '2020-01-01T00:00:00.000Z',
          updated_at: '2020-01-01T00:00:00.000Z',
        })
        .where(eq(cli_sessions_v2.session_id, SESSION_ID));
      await db.insert(github_branch_pull_requests).values({
        git_url: GIT_URL,
        git_branch: BRANCH,
        owned_by_user_id: organizationId === null ? USER_ID : null,
        owned_by_organization_id: organizationId,
        pr_url: PR_URL,
        pr_number: 42,
        pr_state: 'open',
        review_decision_pending: true,
      });
      const caller = createCaller({ user });
      const search = await caller.search({ search_string: 'Historical pending', organizationId });
      expect(search.results.map(session => session.session_id)).toEqual([SESSION_ID]);
      expect(afterCallbacks).toHaveLength(0);
      await expect(
        createCaller({ user: otherUser }).worktreeDetails({
          worktreeIds: [WORKTREE_ID],
          organizationId,
        })
      ).resolves.toEqual({ worktrees: {} });
      expect(afterCallbacks).toHaveLength(0);

      const batch = Promise.withResolvers<void>();
      mockBatchReviewDecisionFetch.mockReturnValueOnce(batch.promise);
      const details = await caller.worktreeDetails({ worktreeIds: [WORKTREE_ID], organizationId });
      expect(details.worktrees[WORKTREE_ID].prSession?.associatedPr?.reviewDecisionPending).toBe(
        true
      );
      expect(mockBatchReviewDecisionFetch).not.toHaveBeenCalled();
      expect(afterCallbacks).toHaveLength(1);
      expect(afterCallbacks.shift()?.()).toBe(batch.promise);
      expect(mockBatchReviewDecisionFetch).toHaveBeenCalledTimes(1);
      expect(mockBatchReviewDecisionFetch).toHaveBeenCalledWith(true, {
        userId: USER_ID,
        organizationId,
      });
      batch.resolve();

      const listBatch = Promise.withResolvers<void>();
      mockBatchReviewDecisionFetch.mockReturnValueOnce(listBatch.promise);
      await caller.list({ worktreeId: WORKTREE_ID, organizationId, fetchReviewDecision: true });
      expect(mockBatchReviewDecisionFetch).toHaveBeenCalledTimes(1);
      expect(afterCallbacks).toHaveLength(1);
      expect(afterCallbacks.shift()?.()).toBe(listBatch.promise);
      expect(mockBatchReviewDecisionFetch).toHaveBeenNthCalledWith(2, true, {
        userId: USER_ID,
        organizationId,
      });
      listBatch.resolve();

      await db
        .update(github_branch_pull_requests)
        .set({ review_decision_pending: false, pr_review_decision: 'approved' })
        .where(eq(github_branch_pull_requests.git_url, GIT_URL));
      const refreshed = await caller.worktreeDetails({
        worktreeIds: [WORKTREE_ID],
        organizationId,
      });
      expect(refreshed.worktrees[WORKTREE_ID].prSession?.associatedPr).toMatchObject({
        reviewDecision: 'approved',
        reviewDecisionPending: false,
        observations: null,
      });
      expect(afterCallbacks).toHaveLength(0);
    }
  );

  it('does not schedule a batch for empty, non-pending, or no-longer-authorized worktrees', async () => {
    const caller = createCaller({ user });
    await caller.worktreeDetails({ worktreeIds: [], organizationId: null });
    await caller.worktreeDetails({ worktreeIds: [WORKTREE_ID], organizationId: null });
    expect(afterCallbacks).toHaveLength(0);
    await db
      .update(cli_sessions_v2)
      .set({ organization_id: ORGANIZATION_ID, git_url: GIT_URL, git_branch: BRANCH })
      .where(eq(cli_sessions_v2.session_id, SESSION_ID));
    await db.insert(github_branch_pull_requests).values({
      git_url: GIT_URL,
      git_branch: BRANCH,
      owned_by_organization_id: ORGANIZATION_ID,
      pr_url: PR_URL,
      pr_number: 42,
      pr_state: 'open',
      review_decision_pending: true,
    });
    await db
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, ORGANIZATION_ID),
          eq(organization_memberships.kilo_user_id, USER_ID)
        )
      );

    await expect(
      caller.worktreeDetails({ worktreeIds: [WORKTREE_ID], organizationId: ORGANIZATION_ID })
    ).resolves.toEqual({ worktrees: {} });
    expect(afterCallbacks).toHaveLength(0);
    expect(mockBatchReviewDecisionFetch).not.toHaveBeenCalled();
  });

  it('selects an older real PR source beyond the 200-session sidebar cap', async () => {
    await db
      .update(cli_sessions_v2)
      .set({
        pr_url: PR_URL,
        pr_number: 42,
        platform: 'github',
        pr_head_ref: BRANCH,
        pr_link_verified_at: INITIAL_TIME,
        updated_at: INITIAL_TIME,
        total_cost_microdollars: 123,
      })
      .where(eq(cli_sessions_v2.session_id, SESSION_ID));
    await db
      .insert(cli_sessions_v2)
      .values(Array.from({ length: 205 }, () => makeSession({ title: 'Newer chat without PR' })));
    const caller = createCaller({ user });
    expect(
      (
        await caller.list({ organizationId: null, worktreeId: WORKTREE_ID, limit: 200 })
      ).cliSessions.some(session => session.session_id === SESSION_ID)
    ).toBe(false);

    const details = await caller.worktreeDetails({
      worktreeIds: [WORKTREE_ID],
      organizationId: null,
    });
    const prSession = details.worktrees[WORKTREE_ID].prSession;
    expect(prSession).toMatchObject({
      session_id: SESSION_ID,
      title: ownershipRow.title,
      total_cost_microdollars: 123,
      associatedPr: {
        url: PR_URL,
        number: 42,
        state: 'unknown',
        title: null,
        reviewDecisionPending: false,
        observations: null,
        platform: 'github',
      },
    });
    expect(Object.keys(prSession ?? {}).sort()).toEqual(
      [
        'session_id',
        'title',
        'cloud_agent_session_id',
        'cloud_agent_worktree_id',
        'parent_session_id',
        'organization_id',
        'created_on_platform',
        'git_url',
        'git_branch',
        'status',
        'status_updated_at',
        'latest_run_status',
        'latest_run_failure_kind',
        'latest_run_terminal_at',
        'created_at',
        'updated_at',
        'last_activity_at',
        'version',
        'total_cost_microdollars',
        'associatedPr',
      ].sort()
    );
    expect(mockGetRuntimeSession).not.toHaveBeenCalled();
  });

  it('selects the most recently updated PR-bearing root with a stable session-ID tie-break', async () => {
    await db
      .update(cli_sessions_v2)
      .set({
        pr_url: `${GIT_URL}/pull/1`,
        pr_number: 1,
        platform: 'github',
        pr_head_ref: BRANCH,
        pr_link_verified_at: INITIAL_TIME,
        updated_at: INITIAL_TIME,
      })
      .where(eq(cli_sessions_v2.session_id, SESSION_ID));
    const winner = await insertSession({
      session_id: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      pr_url: PR_URL,
      pr_number: 42,
      platform: 'github',
      pr_head_ref: BRANCH,
      pr_link_verified_at: INITIAL_TIME,
    });
    await insertSession({
      session_id: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb',
      pr_url: `${GIT_URL}/pull/43`,
      pr_number: 43,
      platform: 'github',
      pr_head_ref: BRANCH,
      pr_link_verified_at: INITIAL_TIME,
    });
    await insertSession({ updated_at: '2026-08-26T02:00:00.000Z' });
    await insertSession({
      parent_session_id: SESSION_ID,
      pr_url: `${GIT_URL}/pull/99`,
      pr_number: 99,
      platform: 'github',
      pr_head_ref: BRANCH,
      pr_link_verified_at: INITIAL_TIME,
      updated_at: '2026-08-26T03:00:00.000Z',
    });

    const details = await createCaller({ user }).worktreeDetails({
      worktreeIds: [WORKTREE_ID],
      organizationId: null,
    });
    expect(details.worktrees[WORKTREE_ID].prSession?.session_id).toBe(winner.session_id);
    expect(details.worktrees[WORKTREE_ID].prSession?.associatedPr?.number).toBe(42);
  });

  it('uses live cache fields for the verified session link and preserves pending review flags with normalized DB timestamps', async () => {
    const timestamp = '2026-04-29 01:16:12.945+00';
    const isoTimestamp = '2026-04-29T01:16:12.945Z';
    await db
      .update(cli_sessions_v2)
      .set({
        git_url: GIT_URL,
        git_branch: BRANCH,
        platform: 'github',
        pr_url: PR_URL,
        pr_number: 42,
        pr_head_ref: BRANCH,
        pr_link_verified_at: timestamp,
        created_at: timestamp,
        updated_at: timestamp,
        status_updated_at: timestamp,
      })
      .where(eq(cli_sessions_v2.session_id, SESSION_ID));
    await db.insert(github_branch_pull_requests).values({
      git_url: GIT_URL,
      git_branch: BRANCH,
      owned_by_user_id: USER_ID,
      pr_url: PR_URL,
      pr_number: 42,
      pr_state: 'open',
      pr_title: 'Cached pull request',
      pr_head_sha: 'abc123',
      pr_review_decision: 'approved',
      review_decision_pending: true,
      pr_last_synced_at: timestamp,
    });
    const details = await createCaller({ user }).worktreeDetails({
      worktreeIds: [WORKTREE_ID],
      organizationId: null,
    });

    expect(details.worktrees[WORKTREE_ID].prSession).toMatchObject({
      session_id: SESSION_ID,
      created_at: isoTimestamp,
      updated_at: isoTimestamp,
      status_updated_at: isoTimestamp,
      associatedPr: {
        url: PR_URL,
        number: 42,
        state: 'open',
        title: 'Cached pull request',
        headSha: 'abc123',
        reviewDecision: 'approved',
        reviewDecisionPending: true,
        observations: null,
        lastSyncedAt: isoTimestamp,
        platform: 'github',
      },
    });
  });

  it('prefers a stored PR link to a different branch-cache PR instead of copying the wrong PR fields', async () => {
    await db
      .update(cli_sessions_v2)
      .set({
        git_url: GIT_URL,
        git_branch: BRANCH,
        platform: 'github',
        pr_url: PR_URL,
        pr_number: 42,
        pr_head_ref: BRANCH,
        pr_link_verified_at: INITIAL_TIME,
        updated_at: INITIAL_TIME,
      })
      .where(eq(cli_sessions_v2.session_id, SESSION_ID));
    await db.insert(github_branch_pull_requests).values({
      git_url: GIT_URL,
      git_branch: BRANCH,
      owned_by_user_id: USER_ID,
      pr_url: `${GIT_URL}/pull/99`,
      pr_number: 99,
      pr_state: 'closed',
      pr_title: 'Wrong PR',
      review_decision_pending: true,
    });
    const caller = createCaller({ user });
    const details = await caller.worktreeDetails({
      worktreeIds: [WORKTREE_ID],
      organizationId: null,
    });
    const list = await caller.list({ worktreeId: WORKTREE_ID, organizationId: null });

    expect(details.worktrees[WORKTREE_ID].prSession?.associatedPr).toEqual(
      list.cliSessions[0].associatedPr
    );
    expect(details.worktrees[WORKTREE_ID].prSession?.associatedPr).toMatchObject({
      url: PR_URL,
      number: 42,
      state: 'unknown',
      title: null,
      reviewDecisionPending: false,
      observations: null,
    });
  });

  it('uses live cache fields for the same stored PR even with URL subpaths and query strings', async () => {
    await db
      .update(cli_sessions_v2)
      .set({
        git_url: GIT_URL,
        git_branch: BRANCH,
        platform: 'github',
        pr_url: `${PR_URL}/files?view=all`,
        pr_number: 42,
        pr_head_ref: BRANCH,
        pr_link_verified_at: INITIAL_TIME,
        updated_at: INITIAL_TIME,
      })
      .where(eq(cli_sessions_v2.session_id, SESSION_ID));
    await db.insert(github_branch_pull_requests).values({
      git_url: GIT_URL,
      git_branch: BRANCH,
      owned_by_user_id: USER_ID,
      pr_url: PR_URL,
      pr_number: 42,
      pr_state: 'merged',
      pr_title: 'Same linked PR',
      pr_review_decision: 'approved',
    });

    const details = await createCaller({ user }).worktreeDetails({
      worktreeIds: [WORKTREE_ID],
      organizationId: null,
    });
    expect(details.worktrees[WORKTREE_ID].prSession?.associatedPr).toMatchObject({
      url: PR_URL,
      state: 'merged',
      title: 'Same linked PR',
      reviewDecision: 'approved',
    });
  });

  it('correlates branch-cache PRs with the exact personal or organization tenant', async () => {
    const orgWorktreeId = newWorktreeId();
    await db
      .update(cli_sessions_v2)
      .set({ git_url: GIT_URL, git_branch: BRANCH, updated_at: INITIAL_TIME })
      .where(eq(cli_sessions_v2.session_id, SESSION_ID));
    const orgSession = await insertSession({
      organization_id: ORGANIZATION_ID,
      cloud_agent_worktree_id: orgWorktreeId,
      git_url: GIT_URL,
      git_branch: BRANCH,
      platform: 'github',
      pr_url: PR_URL,
      pr_number: 42,
      pr_head_ref: BRANCH,
      pr_link_verified_at: INITIAL_TIME,
    });
    await db.insert(github_branch_pull_requests).values([
      {
        git_url: GIT_URL,
        git_branch: BRANCH,
        owned_by_user_id: OTHER_USER_ID,
        pr_url: `${GIT_URL}/pull/99`,
        pr_number: 99,
        pr_state: 'open',
      },
      {
        git_url: GIT_URL,
        git_branch: BRANCH,
        owned_by_organization_id: ORGANIZATION_ID,
        pr_url: PR_URL,
        pr_number: 42,
        pr_state: 'open',
      },
    ]);
    const caller = createCaller({ user });
    expect(
      (await caller.worktreeDetails({ worktreeIds: [WORKTREE_ID], organizationId: null }))
        .worktrees[WORKTREE_ID].prSession
    ).toBeNull();
    const orgDetails = await caller.worktreeDetails({
      worktreeIds: [WORKTREE_ID, orgWorktreeId],
      organizationId: ORGANIZATION_ID,
    });
    expect(Object.keys(orgDetails.worktrees)).toEqual([orgWorktreeId]);
    expect(orgDetails.worktrees[orgWorktreeId].prSession).toMatchObject({
      session_id: orgSession.session_id,
      associatedPr: { number: 42 },
    });
  });
});

describe('cliSessionsV2 worktree name search', () => {
  it('matches persistent names case-insensitively and treats %, underscore, and backslash literally', async () => {
    const sibling = await insertSession({ title: 'Independent sibling' });
    const otherWorktreeId = newWorktreeId();
    await insertSession({ cloud_agent_worktree_id: otherWorktreeId });
    const caller = createCaller({ user });
    await caller.renameWorktree({
      worktreeId: WORKTREE_ID,
      organizationId: null,
      name: 'Release 100%_Ready\\now',
    });
    await caller.renameWorktree({
      worktreeId: otherWorktreeId,
      organizationId: null,
      name: 'Release 100XXReadyXnow',
    });

    const result = await caller.search({ search_string: '%_READY\\', organizationId: null });
    expect(result.results.map(session => session.session_id).sort()).toEqual(
      [SESSION_ID, sibling.session_id].sort()
    );
    expect(result.results.every(session => session.cloud_agent_worktree_id === WORKTREE_ID)).toBe(
      true
    );
    await caller.renameWorktree({
      worktreeId: WORKTREE_ID,
      organizationId: null,
      name: 'Renamed release',
    });
    expect(
      (await caller.search({ search_string: '%_READY\\', organizationId: null })).results
    ).toEqual([]);
    expect(
      (await caller.search({ search_string: 'RENAMED RELEASE', organizationId: null })).results
    ).toHaveLength(2);
  });

  it.each([
    { kilo_user_id: OTHER_USER_ID, organization_id: null },
    { kilo_user_id: USER_ID, organization_id: ORGANIZATION_ID },
  ])('does not match a worktree name from another owner or scope: %p', async owner => {
    await db
      .insert(cloud_agent_worktrees)
      .values({ worktree_id: WORKTREE_ID, ...owner, name: 'Private worktree name' });
    expect(
      (
        await createCaller({ user }).search({
          search_string: 'Private worktree name',
          organizationId: null,
        })
      ).results
    ).toEqual([]);
  });

  it('keeps exact organization and worktree filters for names and hides names after membership removal', async () => {
    const orgWorktreeId = newWorktreeId();
    const orgSession = await insertSession({
      cloud_agent_worktree_id: orgWorktreeId,
      organization_id: ORGANIZATION_ID,
    });
    const caller = createCaller({ user });
    await caller.renameWorktree({
      worktreeId: WORKTREE_ID,
      organizationId: null,
      name: 'Shared search name',
    });
    await caller.renameWorktree({
      worktreeId: orgWorktreeId,
      organizationId: ORGANIZATION_ID,
      name: 'Shared search name',
    });

    expect(
      (
        await caller.search({ search_string: 'Shared search name', organizationId: null })
      ).results.map(session => session.session_id)
    ).toEqual([SESSION_ID]);
    expect(
      (
        await caller.search({
          search_string: 'Shared search name',
          organizationId: ORGANIZATION_ID,
          worktreeId: orgWorktreeId,
        })
      ).results.map(session => session.session_id)
    ).toEqual([orgSession.session_id]);
    await db
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.kilo_user_id, USER_ID),
          eq(organization_memberships.organization_id, ORGANIZATION_ID)
        )
      );
    expect(
      (await caller.search({ search_string: 'Shared search name' })).results.map(
        session => session.session_id
      )
    ).toEqual([SESSION_ID]);
  });

  it('does not use a deleting worktree name for matching', async () => {
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: WORKTREE_ID,
      kilo_user_id: USER_ID,
      name: 'Deleting name',
      deletion_started_at: INITIAL_TIME,
    });
    expect(
      (
        await createCaller({ user }).search({
          search_string: 'Deleting name',
          organizationId: null,
        })
      ).results
    ).toEqual([]);
  });
});

describe('cliSessionsV2 worktree API validation', () => {
  it.each(['worktree_invalid', 'worktree_../../private', `workspace_${UUID}`])(
    'rejects noncanonical worktree IDs across filters and operations: %s',
    async value => {
      const worktreeId = value as CloudAgentWorktreeId;
      const caller = createCaller({ user });
      await expect(caller.list({ worktreeId })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(caller.search({ search_string: 'Grouped', worktreeId })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      await expect(
        caller.worktreeDetails({ worktreeIds: [worktreeId], organizationId: null })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(
        caller.renameWorktree({ worktreeId, organizationId: null, name: 'Valid name' })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(
        caller.deleteWorktree({ worktreeId, organizationId: null })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(await readWorktree()).toBeUndefined();
      expect(mockWorktreeDelete).not.toHaveBeenCalled();
    }
  );

  it.each(['', '  \n\t', 'x'.repeat(201)])('rejects an invalid worktree name: %p', async name => {
    await expect(
      createCaller({ user }).renameWorktree({ worktreeId: WORKTREE_ID, organizationId: null, name })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(await readWorktree()).toBeUndefined();
  });

  it('validates name length after trimming', async () => {
    await expect(
      createCaller({ user }).renameWorktree({
        worktreeId: WORKTREE_ID,
        organizationId: null,
        name: `  ${'x'.repeat(200)}  `,
      })
    ).resolves.toEqual({ name: 'x'.repeat(200) });
  });

  it('bounds the batch before deduplication and permits empty requests', async () => {
    const caller = createCaller({ user });
    await expect(
      caller.worktreeDetails({
        worktreeIds: Array.from({ length: 201 }, () => WORKTREE_ID),
        organizationId: null,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.worktreeDetails({ worktreeIds: [], organizationId: null })
    ).resolves.toEqual({ worktrees: {} });
    expect(
      Object.keys(
        (
          await caller.worktreeDetails({
            worktreeIds: Array.from({ length: 200 }, () => WORKTREE_ID),
            organizationId: null,
          })
        ).worktrees
      )
    ).toEqual([WORKTREE_ID]);
  });

  it.each([undefined, 'not-an-organization-id'])(
    'requires an explicit valid organization scope: %p',
    async organizationId => {
      const caller = createCaller({ user });
      await expect(
        caller.worktreeDetails({ worktreeIds: [WORKTREE_ID], organizationId } as Parameters<
          WorktreeCaller['worktreeDetails']
        >[0])
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(
        caller.renameWorktree({
          worktreeId: WORKTREE_ID,
          organizationId,
          name: 'Valid name',
        } as Parameters<WorktreeCaller['renameWorktree']>[0])
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(
        caller.deleteWorktree({ worktreeId: WORKTREE_ID, organizationId } as Parameters<
          WorktreeCaller['deleteWorktree']
        >[0])
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockWorktreeDelete).not.toHaveBeenCalled();
    }
  );
});

describe('cliSessionsV2 deleteWorktree adapter', () => {
  it('selects only guarded personal scoped-cookie deletes and never retries with legacy', async () => {
    const guarded = {
      worktreeId: WORKTREE_ID,
      organizationId: null,
      onlyIfSoleSessionId: SESSION_ID,
    };
    const scopedContext = { user, scopedUtsBrowserSession: true as const };
    const conflict = TRPCClientError.from({
      error: { code: -32009, message: 'worktree_membership_changed', data: { code: 'CONFLICT' } },
    });
    const result: DeleteWorktreeOutput = {
      success: true,
      deletedSessionIds: [SESSION_ID],
      cleanup: 'pending',
    };
    try {
      mockDeleteScopedSoleWorktree.mockResolvedValue(result);
      await expect(createCaller(scopedContext).deleteWorktree(guarded)).resolves.toEqual(result);
      expect(mockDeleteScopedSoleWorktree).toHaveBeenLastCalledWith(scopedContext, {
        worktreeId: WORKTREE_ID,
        onlyIfSoleSessionId: SESSION_ID,
      });

      await createCaller({ user, browserSessionFamily: 'uts' }).deleteWorktree(guarded);
      await createCaller({
        user,
        headersList: new Headers({ authorization: 'Bearer fixture' }),
      }).deleteWorktree(guarded);
      await createCaller(scopedContext).deleteWorktree({
        ...guarded,
        organizationId: ORGANIZATION_ID,
      });
      await createCaller(scopedContext).deleteWorktree({
        worktreeId: WORKTREE_ID,
        organizationId: null,
      });
      expect(mockGenerateCloudAgentToken).toHaveBeenCalledTimes(4);
      expect(mockDeleteScopedSoleWorktree).toHaveBeenCalledTimes(1);

      mockDeleteScopedSoleWorktree.mockRejectedValueOnce(conflict);
      await expect(createCaller(scopedContext).deleteWorktree(guarded)).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'worktree_membership_changed',
      });
      expect(mockGenerateCloudAgentToken).toHaveBeenCalledTimes(4);
      expect(mockDeleteSessionIngest).not.toHaveBeenCalled();
    } finally {
      mockDeleteScopedSoleWorktree.mockReset();
    }
  });

  it.each([null, ORGANIZATION_ID])(
    'forwards the authenticated exact scope without per-session deletion: %p',
    async organizationId => {
      const deletedSessionIds = Array.from({ length: 205 }, (_, index) => `ses_deleted_${index}`);
      mockWorktreeDelete.mockResolvedValueOnce({
        success: true,
        deletedSessionIds,
        cleanup: 'complete',
      });
      const caller = createCaller({
        user,
        headersList: new Headers({ 'x-client-source': 'browser' }),
      });

      await expect(
        caller.deleteWorktree({ worktreeId: WORKTREE_ID, organizationId })
      ).resolves.toEqual({ success: true, deletedSessionIds, cleanup: 'complete' });
      expect(mockGenerateCloudAgentToken).toHaveBeenCalledWith(user);
      expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('cloud-agent-token');
      expect(mockWorktreeDelete).toHaveBeenCalledTimes(1);
      expect(mockWorktreeDelete).toHaveBeenCalledWith({
        worktreeId: WORKTREE_ID,
        ...(organizationId === null ? {} : { kilocodeOrganizationId: organizationId }),
      });
      expect(mockRuntimeDelete).not.toHaveBeenCalled();
      expect(mockDeleteSessionIngest).not.toHaveBeenCalled();
      expect(await readSessions()).toHaveLength(1);
    }
  );

  it('forwards onlyIfSoleSessionId only when the caller supplies it', async () => {
    const caller = createCaller({ user });

    await caller.deleteWorktree({ worktreeId: WORKTREE_ID, organizationId: null });
    await caller.deleteWorktree({
      worktreeId: WORKTREE_ID,
      organizationId: null,
      onlyIfSoleSessionId: SESSION_ID,
    });

    expect(mockWorktreeDelete).toHaveBeenNthCalledWith(1, {
      worktreeId: WORKTREE_ID,
    });
    expect(mockWorktreeDelete).toHaveBeenNthCalledWith(2, {
      worktreeId: WORKTREE_ID,
      onlyIfSoleSessionId: SESSION_ID,
    });
  });

  it('propagates pending worktree cleanup without per-session deletion', async () => {
    mockWorktreeDelete.mockResolvedValueOnce({
      success: true,
      deletedSessionIds: [SESSION_ID],
      cleanup: 'pending',
    });

    await expect(
      createCaller({ user }).deleteWorktree({ worktreeId: WORKTREE_ID, organizationId: null })
    ).resolves.toEqual({
      success: true,
      deletedSessionIds: [SESSION_ID],
      cleanup: 'pending',
    });

    expect(mockDeleteSessionIngest).not.toHaveBeenCalled();
    expect(mockRuntimeDelete).not.toHaveBeenCalled();
  });

  it.each([
    ['CONFLICT', 409, 'worktree_deletion_pending'],
    ['SERVICE_UNAVAILABLE', 503, 'worktree_cleanup_failed'],
    ['NOT_FOUND', 404, 'Worktree not found'],
    ['FORBIDDEN', 403, 'Worktree access denied'],
  ])(
    'preserves Worker %s failures rather than returning success',
    async (code, httpStatus, message) => {
      const error = new TRPCClientError(message, {
        result: { error: { code: -32000, message, data: { code, httpStatus } } },
      });
      mockWorktreeDelete.mockRejectedValueOnce(error);
      const before = await readSessions();

      await expect(
        createCaller({ user }).deleteWorktree({ worktreeId: WORKTREE_ID, organizationId: null })
      ).rejects.toMatchObject({ code, message });
      expect(await readSessions()).toEqual(before);
      expect(mockDeleteSessionIngest).not.toHaveBeenCalled();
      expect(mockRuntimeDelete).not.toHaveBeenCalled();
    }
  );

  it('rejects transport failures and unconfirmed Worker output', async () => {
    const caller = createCaller({ user });
    mockWorktreeDelete.mockRejectedValueOnce(new Error('Worker unavailable'));
    await expect(
      caller.deleteWorktree({ worktreeId: WORKTREE_ID, organizationId: null })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    mockWorktreeDelete.mockResolvedValueOnce({
      success: false,
      deletedSessionIds: [],
      cleanup: 'complete',
    } as unknown as DeleteWorktreeOutput);
    await expect(
      caller.deleteWorktree({ worktreeId: WORKTREE_ID, organizationId: null })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(await readSessions()).toHaveLength(1);
  });

  it.each([null, ORGANIZATION_ID])(
    'allows an authenticated same-owner retry after sessions are gone and only a tombstone remains: %p',
    async organizationId => {
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, SESSION_ID));
      await db.insert(cloud_agent_worktrees).values({
        worktree_id: WORKTREE_ID,
        kilo_user_id: USER_ID,
        organization_id: organizationId,
        deletion_started_at: INITIAL_TIME,
        deletion_completed_at: LATER_TIME,
        deleted_session_ids: [SESSION_ID],
      });
      const before = await readWorktree();
      const caller = createCaller({ user });
      await expect(
        caller.deleteWorktree({ worktreeId: WORKTREE_ID, organizationId })
      ).resolves.toEqual({
        success: true,
        deletedSessionIds: [SESSION_ID],
        cleanup: 'complete',
      });
      await expect(
        createCaller({ user }).deleteWorktree({ worktreeId: WORKTREE_ID, organizationId })
      ).resolves.toEqual({
        success: true,
        deletedSessionIds: [SESSION_ID],
        cleanup: 'complete',
      });
      expect(mockWorktreeDelete).toHaveBeenCalledTimes(2);
      expect(await readWorktree()).toEqual(before);
      expect(await readSessions()).toEqual([]);
    }
  );
});

describe('cliSessionsV2 Cloud Agent workspace PR', () => {
  async function insertWorkspace(
    overrides: Partial<typeof cloud_agent_worktrees.$inferInsert> = {}
  ) {
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: WORKTREE_ID,
      kilo_user_id: USER_ID,
      organization_id: null,
      git_url: GIT_URL,
      git_branch: BRANCH,
      ...overrides,
    });
  }

  async function insertPr(
    prNumber: number,
    overrides: Partial<typeof github_branch_pull_requests.$inferInsert> = {}
  ) {
    await db.insert(github_branch_pull_requests).values({
      git_url: GIT_URL,
      git_branch: BRANCH,
      owned_by_user_id: USER_ID,
      pr_url: `${GIT_URL}/pull/${prNumber}`,
      pr_number: prNumber,
      pr_state: 'open',
      pr_title: `PR ${prNumber}`,
      review_decision_pending: false,
      ...overrides,
    });
  }

  async function listedPr(sessionId = SESSION_ID) {
    const result = await createCaller({ user }).list({
      organizationId: null,
      worktreeId: WORKTREE_ID,
    });
    return result.cliSessions.find(session => session.session_id === sessionId)?.associatedPr;
  }

  it('shows a PR on the workspace branch on every chat without a link of its own', async () => {
    await insertWorkspace();
    await insertPr(42);
    const sibling = await insertSession();

    expect(await listedPr()).toMatchObject({ number: 42, state: 'open', title: 'PR 42' });
    expect(await listedPr(sibling.session_id)).toMatchObject({ number: 42, state: 'open' });
    const details = await createCaller({ user }).worktreeDetails({
      worktreeIds: [WORKTREE_ID],
      organizationId: null,
    });
    expect(details.worktrees[WORKTREE_ID].prSession?.associatedPr).toMatchObject({ number: 42 });
  });

  it('shows the workspace PR in runtime state without a link verification key', async () => {
    await insertWorkspace();
    await insertPr(42);
    mockGetRuntimeSession.mockResolvedValueOnce({
      sessionId: WORKSPACE_ID,
      userId: USER_ID,
      execution: null,
      timestamp: 1,
      version: 1,
    });

    const result = await createCaller({ user }).getWithRuntimeState({ session_id: SESSION_ID });

    expect(result.associatedPr).toMatchObject({ number: 42, state: 'open', title: 'PR 42' });
    expect(result.prLinkVerificationKey).toBeUndefined();
  });

  it('prefers the open PR on the branch over an older merged one', async () => {
    await insertWorkspace();
    await insertPr(41, { pr_state: 'merged' });
    await insertPr(43);

    expect(await listedPr()).toMatchObject({ number: 43, state: 'open' });
  });

  it('still shows a merged PR when it is the only PR on the branch', async () => {
    await insertWorkspace();
    await insertPr(41, { pr_state: 'merged' });

    expect(await listedPr()).toMatchObject({ number: 41, state: 'merged' });
  });

  it('shows no PR for another branch, another tenant, or a deleting workspace', async () => {
    await insertWorkspace();
    await insertPr(44, { git_branch: 'other-branch' });
    await insertPr(45, { owned_by_user_id: OTHER_USER_ID });
    expect(await listedPr()).toBeNull();

    await insertPr(46);
    await db
      .update(cloud_agent_worktrees)
      .set({ deletion_started_at: LATER_TIME })
      .where(eq(cloud_agent_worktrees.worktree_id, WORKTREE_ID));
    const details = await createCaller({ user }).worktreeDetails({
      worktreeIds: [WORKTREE_ID],
      organizationId: null,
    });
    expect(details.worktrees[WORKTREE_ID]).toBeUndefined();
  });

  it("prefers the workspace PR over a chat's own verified link to a closed PR", async () => {
    await insertWorkspace();
    await insertPr(47);
    await insertPr(30, { git_branch: 'old-branch', pr_state: 'closed' });
    await db
      .update(cli_sessions_v2)
      .set({
        git_url: GIT_URL,
        platform: 'github',
        pr_url: `${GIT_URL}/pull/30`,
        pr_number: 30,
        pr_link_verified_at: INITIAL_TIME,
      })
      .where(eq(cli_sessions_v2.session_id, SESSION_ID));

    expect(await listedPr()).toMatchObject({ number: 47, state: 'open' });
  });

  it("keeps a local session's own verified link and ignores branch-only PRs", async () => {
    await insertPr(48, { git_branch: 'local-branch' });
    const local = await insertSession({
      cloud_agent_worktree_id: null,
      cloud_agent_session_id: null,
      created_on_platform: 'cli',
      git_url: GIT_URL,
      git_branch: 'local-branch',
    });
    const result = await createCaller({ user }).list({ organizationId: null });
    expect(
      result.cliSessions.find(session => session.session_id === local.session_id)?.associatedPr
    ).toBeNull();
  });
});
