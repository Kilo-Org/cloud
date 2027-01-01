import React from 'react';
import { PrefetchedCloudChat } from '@/components/cloud-agent-next/server/PrefetchedCloudChat';
import { createTRPCContext, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import type * as TRPCInit from '@kilocode/web-shared/lib/trpc/init';
import {
  createBearerCallerForRouter,
  createCallerForRouter,
  createSessionCallerForRouter,
  type RouterCaller,
} from '@/routers/router-test-caller';
import {
  OFF_NETWORK_ADDRESS,
  withAdminStepUpEnabled,
  withEnforcedAdminNetwork,
} from '@/tests/helpers/admin-network.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  cli_session_retirements,
  cli_sessions_v2,
  github_branch_pull_requests,
  kilocode_users,
  organizations,
  organization_memberships,
  platform_integrations,
  shared_cloud_agent_sessions,
} from '@kilocode/db/schema';
import { eq, and, inArray } from 'drizzle-orm';
import type { User, Organization } from '@kilocode/db/schema';
import type { KiloSdkStoredMessage } from '@kilocode/session-ingest-contracts';
import {
  MAX_KILO_SDK_MESSAGES_CURSOR_LENGTH,
  SESSION_TITLE_MAX_LENGTH,
} from '@kilocode/session-ingest-contracts';
import * as githubAdapter from '@/lib/integrations/platforms/github/adapter';
import type * as GitHubAdapterModule from '@/lib/integrations/platforms/github/adapter';
import {
  createEmptyPrObservations,
  type PrObservations,
} from '@/lib/integrations/platforms/github/pr-observations';
import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';

import {
  SESSION_MESSAGES_WAIT_POLL_MS,
  cliSessionsV2Router,
  getPrLinkVerificationKey,
  parseGitHubOwnerRepo,
  parseGitHubPrUrl,
  previewStatusSessionFields,
  projectAssociatedPr,
  resumeTargetSessionFields,
  shareIdentitySessionFields,
} from '@/routers/cli-sessions-v2-router';
import * as sessionSyncSummaries from '@/lib/cloud-agent/session-sync-summaries';
import type {
  fetchSessionDiff as FetchSessionDiffType,
  fetchSessionMessagesPage as FetchSessionMessagesPageType,
  fetchSharedSession as FetchSharedSessionType,
} from '@/lib/session-ingest-client';
import {
  SessionIngestUnavailableError,
  sessionIngestResponseHeaders,
} from '@/lib/session-ingest-client';
import { notifyCliSessionRenamed } from '@/lib/cloud-agent/session-events';
import type * as ResourceDelegation from '@/lib/auth/resource-delegation';
import { createControlTokenForRequest } from '@/lib/auth/resource-delegation';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  ServiceFetchTimeoutError,
} from '@/lib/bounded-service-fetch';
import { captureException } from '@sentry/nextjs';
import { sessionIngestUserCredential } from '@/lib/auth/interactive-session-ingest';
import {
  SessionIngestCredentialUnavailableError,
  isExpectedSessionIngestCredentialFailure,
} from '@kilocode/web-shared/lib/trpc/session-ingest-credential-unavailable';

const testRouter = createTRPCRouter({ cliSessionsV2: cliSessionsV2Router });

// Mock the cloud agent client for watermark and runtime-state tests.
const mockGetSession = jest.fn().mockRejectedValue(new Error('not mocked'));
// The nullable read mirrors the real client: a caller that treats absence as a
// value delegates to `getSession`, and a test that covers the absent-session
// answer resolves null explicitly.
const readSessionIfPresent = (sessionId: string, organizationId?: string) =>
  organizationId === undefined
    ? mockGetSession(sessionId)
    : mockGetSession(sessionId, organizationId);
const mockGetSessionIfPresent = jest.fn(readSessionIfPresent);
const mockGetPreparationAttempts = jest.fn().mockResolvedValue([]);
const mockDeleteCloudAgentSession = jest.fn().mockResolvedValue({ success: true });
const mockDeleteHostedWorkspaceSession = jest.fn().mockResolvedValue({
  success: true,
  workspaceId: 'worktree_12345678-1234-4234-9234-123456789abc',
  sessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
});

jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: jest.fn(() => ({
    getSession: mockGetSession,
    getSessionIfPresent: mockGetSessionIfPresent,
    getPreparationAttempts: mockGetPreparationAttempts,
    deleteSession: mockDeleteCloudAgentSession,
    deleteHostedWorkspaceSession: mockDeleteHostedWorkspaceSession,
  })),
  rethrowCloudAgentError: jest.fn(),
  InsufficientCreditsError: class InsufficientCreditsError extends Error {
    constructor(message = 'Insufficient credits') {
      super(message);
      this.name = 'InsufficientCreditsError';
    }
  },
}));

jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: jest.fn(async () => ({ token: 'test-cloud-agent-control-token' })),
}));

jest.mock('@kilocode/web-shared/lib/trpc/init', () => {
  const actual = jest.requireActual<typeof TRPCInit>('@kilocode/web-shared/lib/trpc/init');
  return { ...actual, createTRPCContext: jest.fn(actual.createTRPCContext) };
});

jest.mock('@/lib/auth/kilo-token-signing', () => {
  const actual: Record<string, unknown> = jest.requireActual('@/lib/auth/kilo-token-signing');
  return {
    ...actual,
    generateApiToken: jest.fn(async () => 'test-api-token'),
    generateInternalServiceToken: jest.fn(async () => 'test-internal-token'),
  };
});

jest.mock('@kilocode/web-shared/lib/config.server', () => {
  const actual: Record<string, unknown> = jest.requireActual(
    '@kilocode/web-shared/lib/config.server'
  );
  return {
    ...actual,
    SESSION_INGEST_WORKER_URL: 'https://test-ingest.example.com',
  };
});

// `after()` requires a Next request scope. Capture callbacks for tests that run outside it.
const afterCallbacks: Array<() => void | Promise<void>> = [];
jest.mock('next/server', () => {
  return {
    ...(jest.requireActual('next/server') as Record<string, unknown>),
    after: (fn: () => void | Promise<void>) => {
      afterCallbacks.push(fn);
    },
  };
});

jest.mock('@/lib/cloud-agent/session-events', () => ({
  notifyCliSessionRenamed: jest.fn().mockResolvedValue({ delivered: true }),
  queueWorkspaceUpdates: jest.fn(),
}));

jest.mock('@sentry/nextjs', () => {
  const actual: Record<string, unknown> = jest.requireActual('@sentry/nextjs');
  return {
    ...actual,
    captureException: jest.fn(),
  };
});

// SWC compiles ESM exports as non-configurable, so `jest.spyOn` on re-exported
// module members fails. Replace `fetchPullRequestByNumber` on the already-mocked
// adapter module with a fresh `jest.fn()` so individual tests can drive it.
jest.mock('@/lib/integrations/platforms/github/adapter', () => {
  const actual = jest.requireActual<typeof GitHubAdapterModule>(
    '@/lib/integrations/platforms/github/adapter'
  );
  return {
    ...actual,
    fetchPullRequestByNumber: jest.fn(),
    toGitHubRateLimitError: jest.fn(actual.toGitHubRateLimitError),
  };
});

jest.mock('@/lib/integrations/platforms/github/pr-refresh-budget', () => ({
  claimPrRefresh: jest.fn(async () => ({ allowed: true })),
  deferPrRefresh: jest.fn(async () => undefined),
}));

jest.mock('@/lib/integrations/platforms/github/pr-status', () => ({
  fetchPullRequestObservations: jest.fn(),
}));

// Same trick for the paginated session-message client. The web router only
// calls `fetchSessionMessagesPage`; the rest of the module keeps its real
// implementation via `requireActual`.
jest.mock('@/lib/session-ingest-client', () => {
  const actual: Record<string, unknown> = jest.requireActual('@/lib/session-ingest-client');
  return {
    ...actual,
    fetchSessionMessagesPage: jest.fn(),
    fetchSessionDiff: jest.fn(),
    fetchSharedSession: jest.fn(),
  };
});

// Keeps the real credential helper by default, so every other suite still sees
// the legacy user id; one deadline test drives a slow mint through the mock.
jest.mock('@/lib/auth/interactive-session-ingest', () => {
  const actual: Record<string, unknown> = jest.requireActual(
    '@/lib/auth/interactive-session-ingest'
  );
  return {
    ...actual,
    sessionIngestUserCredential: jest.fn(
      actual.sessionIngestUserCredential as (...args: unknown[]) => unknown
    ),
  };
});

// SWC compiles ESM exports as non-configurable, so individual tests replace
// these wrappers instead of spying on the module namespace.
jest.mock('@/lib/cloud-agent/session-sync-summaries', () => {
  const actual: Record<string, unknown> = jest.requireActual(
    '@/lib/cloud-agent/session-sync-summaries'
  );
  return {
    ...actual,
    hostedSummariesConfigured: jest.fn(actual.hostedSummariesConfigured as () => boolean),
    lookupHostedSessionSummary: jest.fn(
      actual.lookupHostedSessionSummary as (...args: unknown[]) => unknown
    ),
  };
});

const mockedNotifyCliSessionRenamed = notifyCliSessionRenamed as jest.MockedFunction<
  typeof notifyCliSessionRenamed
>;
const mockedCaptureException = captureException as jest.MockedFunction<typeof captureException>;

async function flushAfterCallbacks(): Promise<void> {
  const pending = afterCallbacks.splice(0);
  await Promise.all(pending.map(fn => Promise.resolve(fn())));
}

const mockedFetchPullRequestByNumber =
  githubAdapter.fetchPullRequestByNumber as jest.MockedFunction<
    typeof githubAdapter.fetchPullRequestByNumber
  >;
const mockedFetchPullRequestObservations = (
  jest.requireMock('@/lib/integrations/platforms/github/pr-status') as {
    fetchPullRequestObservations: jest.Mock;
  }
).fetchPullRequestObservations;

let regularUser: User;
let otherUser: User;
let adminUser: User;
let testOrganization: Organization;

describe('projectAssociatedPr', () => {
  const row = {
    session_id: 'ses_projection',
    updated_at: '2026-01-01T00:00:00.000Z',
    git_url: 'https://github.com/kilo/repo',
    pr_url: null,
    pr_number: null,
    pr_state: null,
    pr_title: null,
    pr_head_sha: null,
    pr_last_synced_at: null,
    pr_review_decision: null,
    review_decision_pending: null,
    session_pr_platform: 'github',
    session_pr_url: 'https://github.com/kilo/repo/pull/42',
    session_pr_number: 42,
    session_pr_head_ref: 'feature',
    session_pr_head_sha: null,
    session_pr_verified_at: '2026-01-01T00:00:00.000Z',
  };

  it('omits the optional verification key for an already verified link', () => {
    const session = projectAssociatedPr(row);
    expect(Object.keys(session).sort()).toEqual(
      ['session_id', 'updated_at', 'git_url', 'associatedPr'].sort()
    );
    expect(session).not.toHaveProperty('prLinkVerificationKey');
    expect(session.associatedPr).toMatchObject({ number: 42, platform: 'github' });
  });

  it('includes the verification key for an unverified candidate', () => {
    const session = projectAssociatedPr({ ...row, session_pr_verified_at: null });
    expect(session.prLinkVerificationKey).toMatch(/^[a-f0-9]{64}$/);
    expect(session.associatedPr).toBeNull();
  });

  it('omits the optional verification key when there is no stored link', () => {
    const session = projectAssociatedPr({
      ...row,
      session_pr_url: null,
      session_pr_number: null,
      session_pr_verified_at: null,
    });
    expect(session).not.toHaveProperty('prLinkVerificationKey');
    expect(session.associatedPr).toBeNull();
  });
});

describe('getPrLinkVerificationKey', () => {
  const candidate = {
    platform: 'github',
    pr_url: 'https://github.com/kilo/repo/pull/77',
    pr_number: 77,
    pr_link_verified_at: null,
    git_url: 'https://github.com/kilo/repo',
    pr_head_ref: 'feature/list-x',
    pr_head_sha: 'cafef00d',
  };

  it.each([
    'https://github.com/Kilo/Repo.git',
    'git@github.com:Kilo/Repo.git',
    'ssh://git@github.com/Kilo/Repo.git',
  ])('detects an unverified GitHub link matching repository %s', git_url => {
    expect(getPrLinkVerificationKey({ ...candidate, git_url })).toEqual(expect.any(String));
  });

  it('accepts a PR URL subpath without requiring head evidence', () => {
    expect(
      getPrLinkVerificationKey({
        ...candidate,
        pr_url: `${candidate.pr_url}/files?diff=split#top`,
        pr_head_ref: null,
        pr_head_sha: null,
      })
    ).toEqual(expect.any(String));
  });

  it.each([
    { platform: null },
    { platform: 'gitlab' },
    { pr_link_verified_at: '2026-01-01 00:00:00+00' },
    { pr_url: null },
    { pr_url: 'not a URL' },
    { pr_url: 'https://gitlab.com/kilo/repo/pull/77' },
    { pr_url: 'https://github.com/kilo/other/pull/77' },
    { pr_url: 'https://github.com/kilo/repo/pull/78' },
    { pr_number: null },
    { pr_number: 0 },
    { pr_number: -1 },
    { pr_number: 77.5 },
    { pr_number: 2_147_483_648 },
    { git_url: null },
    { git_url: 'not a repository' },
    { git_url: 'https://github.com/kilo/repo/nested' },
  ])('rejects non-candidate evidence %j', overrides => {
    expect(getPrLinkVerificationKey({ ...candidate, ...overrides })).toBeUndefined();
  });

  it.each([
    { pr_url: `${candidate.pr_url}/files` },
    { pr_url: 'https://github.com/kilo/repo/pull/78', pr_number: 78 },
    { git_url: 'git@github.com:kilo/repo.git' },
    { pr_head_ref: 'feature/new-head' },
    { pr_head_sha: 'new-sha' },
  ])('changes the opaque key when stored link or head evidence changes: %j', overrides => {
    const key = getPrLinkVerificationKey(candidate);
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(getPrLinkVerificationKey({ ...candidate, ...overrides })).not.toBe(key);
    expect(getPrLinkVerificationKey({ ...candidate })).toBe(key);
  });
});

describe('cli-sessions-v2-router', () => {
  beforeEach(() => {
    afterCallbacks.length = 0;
    mockedNotifyCliSessionRenamed.mockReset().mockResolvedValue({ delivered: true });
    mockDeleteCloudAgentSession.mockReset().mockResolvedValue({ success: true });
    mockDeleteHostedWorkspaceSession.mockReset().mockResolvedValue({
      success: true,
      workspaceId: 'worktree_12345678-1234-4234-9234-123456789abc',
      sessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
    });
    mockedCaptureException.mockClear();
  });

  beforeAll(async () => {
    regularUser = await insertTestUser({
      google_user_email: 'cli-sessions-v2-user@example.com',
      google_user_name: 'CLI Sessions V2 User',
      is_admin: false,
    });

    otherUser = await insertTestUser({
      google_user_email: 'cli-sessions-v2-other@example.com',
      google_user_name: 'CLI Sessions V2 Other User',
      is_admin: false,
    });

    adminUser = await insertTestUser({
      google_user_email: 'cli-sessions-v2-admin@example.com',
      google_user_name: 'CLI Sessions V2 Admin',
      is_admin: true,
    });

    const [org] = await db
      .insert(organizations)
      .values({
        name: 'CLI Sessions V2 Test Org',
        created_by_kilo_user_id: regularUser.id,
      })
      .returning();
    testOrganization = org;
  });

  describe('getSessionMessages', () => {
    const sessionId = 'ses_snapshot_metadata_test_1234';
    let fetchSpy: jest.SpyInstance;

    beforeEach(async () => {
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        kilo_user_id: regularUser.id,
        created_on_platform: 'cloud-agent',
      });
      fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            info: {
              id: sessionId,
              model: {
                providerID: 'anthropic',
                id: 'claude-sonnet-4',
                variant: 'thinking',
              },
            },
            messages: [{ info: { id: 'msg_1', role: 'user' }, parts: [] }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
    });

    afterEach(async () => {
      fetchSpy.mockRestore();
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
    });

    it('returns validated snapshot info together with messages', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessionsV2.getSessionMessages({
        session_id: sessionId,
      });

      expect(result).toEqual({
        info: {
          id: sessionId,
          model: {
            providerID: 'anthropic',
            id: 'claude-sonnet-4',
            variant: 'thinking',
          },
        },
        messages: [{ info: { id: 'msg_1', role: 'user' }, parts: [] }],
      });
    });

    it('projects every grouped snapshot path into the distinct public chat directory', async () => {
      const privateDirectory =
        '/srv/runtime/private/worktrees/worktree_12345678-1234-4234-9234-123456789abc';
      const publicDirectory = `/cloud-agent/sessions/${sessionId}`;
      await db
        .update(cli_sessions_v2)
        .set({ cloud_agent_worktree_id: 'worktree_12345678-1234-4234-9234-123456789abc' })
        .where(eq(cli_sessions_v2.session_id, sessionId));
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            info: {
              id: sessionId,
              directory: privateDirectory,
              path: `${privateDirectory}/session.json`,
              summary: { diffs: [{ file: `${privateDirectory}/src/app.ts` }] },
              permission: [{ pattern: `${privateDirectory}/src` }],
            },
            messages: [
              {
                info: {
                  id: 'msg_assistant',
                  role: 'assistant',
                  path: { cwd: privateDirectory, root: privateDirectory },
                },
                parts: [
                  {
                    id: 'prt_file',
                    type: 'file',
                    url: `file://${privateDirectory}/attachment.txt`,
                    source: { type: 'file', path: `${privateDirectory}/attachment.txt` },
                  },
                  {
                    id: 'prt_tool',
                    type: 'tool',
                    state: {
                      status: 'completed',
                      input: {
                        filePath: `${privateDirectory}/services/cloud-agent-next/.dev.vars.example`,
                      },
                      output: `Updated ${privateDirectory}/src/app.ts and src/relative.ts`,
                      metadata: {
                        filediff: {
                          file: `${privateDirectory}/services/cloud-agent-next/.dev.vars.example`,
                        },
                        outputs: [
                          `${privateDirectory}/result.txt`,
                          {
                            output: `Read ${privateDirectory}/nested.txt`,
                            relative: 'src/relative.ts',
                          },
                        ],
                      },
                      attachments: [
                        {
                          id: 'prt_nested',
                          type: 'file',
                          url: `file://${privateDirectory}/nested.txt`,
                          source: { type: 'symbol', path: `${privateDirectory}/nested.ts` },
                        },
                      ],
                    },
                  },
                  {
                    id: 'prt_patch',
                    type: 'patch',
                    files: [`${privateDirectory}/src/app.ts`, 'relative.ts'],
                  },
                  {
                    id: 'prt_text',
                    type: 'text',
                    text: `Read ${privateDirectory}/src/app.ts and src/relative.ts`,
                  },
                ],
              },
              {
                info: {
                  id: 'msg_user',
                  role: 'user',
                  editorContext: {
                    visibleFiles: [`${privateDirectory}/visible.ts`],
                    openTabs: [`${privateDirectory}/open.ts`],
                    activeFile: `${privateDirectory}/active.ts`,
                  },
                  summary: { diffs: [{ file: `${privateDirectory}/summary.ts` }] },
                },
                parts: [],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessionsV2.getSessionMessages({ session_id: sessionId });

      expect(result.info).toMatchObject({
        directory: publicDirectory,
        path: `${publicDirectory}/session.json`,
        summary: { diffs: [{ file: `${publicDirectory}/src/app.ts` }] },
        permission: [{ pattern: `${publicDirectory}/src` }],
      });
      expect(result.messages[0]).toMatchObject({
        info: { path: { cwd: publicDirectory, root: publicDirectory } },
        parts: [
          { url: '', source: { path: `${publicDirectory}/attachment.txt` } },
          {
            state: {
              input: { filePath: `${publicDirectory}/services/cloud-agent-next/.dev.vars.example` },
              output: `Updated ${publicDirectory}/src/app.ts and src/relative.ts`,
              metadata: {
                filediff: {
                  file: `${publicDirectory}/services/cloud-agent-next/.dev.vars.example`,
                },
                outputs: [
                  `${publicDirectory}/result.txt`,
                  { output: `Read ${publicDirectory}/nested.txt`, relative: 'src/relative.ts' },
                ],
              },
              attachments: [{ url: '', source: { path: `${publicDirectory}/nested.ts` } }],
            },
          },
          { files: [`${publicDirectory}/src/app.ts`, 'relative.ts'] },
          { text: `Read ${publicDirectory}/src/app.ts and src/relative.ts` },
        ],
      });
      expect(result.messages[1]).toMatchObject({
        info: {
          editorContext: {
            visibleFiles: [`${publicDirectory}/visible.ts`],
            openTabs: [`${publicDirectory}/open.ts`],
            activeFile: `${publicDirectory}/active.ts`,
          },
          summary: { diffs: [{ file: `${publicDirectory}/summary.ts` }] },
        },
      });
      expect(JSON.stringify(result)).not.toContain(privateDirectory);
    });

    it.each([
      ['src/relative.ts', 'src/relative.ts'],
      ['/workspace/app/src/app.ts', `/cloud-agent/sessions/${sessionId}/src/app.ts`],
      [
        '/workspace/app/sessions/ses_abc/src/app.ts',
        `/cloud-agent/sessions/${sessionId}/src/app.ts`,
      ],
      [
        '/workspace/app/worktrees/worktree_abc/src/app.ts',
        `/cloud-agent/sessions/${sessionId}/src/app.ts`,
      ],
      [
        '/workspace/user-1/worktrees/worktree_abc/src/app.ts',
        `/cloud-agent/sessions/${sessionId}/src/app.ts`,
      ],
      [
        '/workspace/org-1/user-1/sessions/ses_abc/src/app.ts',
        `/cloud-agent/sessions/${sessionId}/src/app.ts`,
      ],
      ['/workspace/application/src/app.ts', `/cloud-agent/sessions/${sessionId}`],
      ['/workspace/app/../private/app.ts', `/cloud-agent/sessions/${sessionId}`],
      [
        `/cloud-agent/sessions/${sessionId}/src/app.ts`,
        `/cloud-agent/sessions/${sessionId}/src/app.ts`,
      ],
      [
        `/cloud-agent/sessions/${sessionId}/../../private/app.ts`,
        `/cloud-agent/sessions/${sessionId}`,
      ],
      [`/cloud-agent/sessions/${sessionId}-other/src/app.ts`, `/cloud-agent/sessions/${sessionId}`],
      ['/unrecognized/private/src/app.ts', `/cloud-agent/sessions/${sessionId}`],
      ['C:\\private\\src\\app.ts', `/cloud-agent/sessions/${sessionId}`],
      ['\\\\server\\private\\src\\app.ts', `/cloud-agent/sessions/${sessionId}`],
    ])('projects grouped snapshot file path %s to %s', async (path, expected) => {
      await db
        .update(cli_sessions_v2)
        .set({ cloud_agent_worktree_id: 'worktree_12345678-1234-4234-9234-123456789abc' })
        .where(eq(cli_sessions_v2.session_id, sessionId));
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            info: { id: sessionId, summary: { diffs: [{ file: path }] } },
            messages: [
              {
                info: { id: 'msg_assistant', role: 'assistant' },
                parts: [
                  { id: 'prt_patch', type: 'patch', files: [path] },
                  {
                    id: 'prt_read',
                    type: 'tool',
                    tool: 'read',
                    state: {
                      input: {
                        filePath: path,
                        file_path: path,
                        directory: path,
                        cwd: path,
                        root: path,
                        workdir: path,
                        movePath: path,
                      },
                    },
                  },
                  {
                    id: 'prt_grep',
                    type: 'tool',
                    tool: 'grep',
                    state: { input: { path, pattern: 'needle' } },
                  },
                  {
                    id: 'prt_glob',
                    type: 'tool',
                    tool: 'glob',
                    state: { input: { path, pattern: '**/*.ts' } },
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const result = await caller.cliSessionsV2.getSessionMessages({ session_id: sessionId });

      expect(result.info).toMatchObject({ summary: { diffs: [{ file: expected }] } });
      expect(result.messages[0].parts[0]).toMatchObject({ files: [expected] });
      expect(result.messages[0].parts[1]).toMatchObject({
        state: {
          input: {
            filePath: expected,
            file_path: expected,
            directory: expected,
            cwd: expected,
            root: expected,
            workdir: expected,
            movePath: expected,
          },
        },
      });
      expect(result.messages[0].parts[2]).toMatchObject({
        state: { input: { path: expected, pattern: 'needle' } },
      });
      expect(result.messages[0].parts[3]).toMatchObject({
        state: { input: { path: expected, pattern: '**/*.ts' } },
      });
    });

    it.each([true, false])(
      'uses validated snapshot metadata rather than discovering prefixes in free text (metadata=%s)',
      async hasDirectoryMetadata => {
        const privateDirectory =
          '/srv/runtime/private/worktrees/worktree_12345678-1234-4234-9234-123456789abc';
        await db
          .update(cli_sessions_v2)
          .set({ cloud_agent_worktree_id: 'worktree_12345678-1234-4234-9234-123456789abc' })
          .where(eq(cli_sessions_v2.session_id, sessionId));
        fetchSpy.mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              info: { id: sessionId, directory: hasDirectoryMetadata ? privateDirectory : '/' },
              messages: [
                {
                  info: { id: 'msg_user', role: 'user' },
                  parts: [
                    { id: 'prt_text', type: 'text', text: `Read ${privateDirectory}/file.txt` },
                  ],
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const result = await caller.cliSessionsV2.getSessionMessages({ session_id: sessionId });

        expect(result.messages[0].parts[0]).toMatchObject({
          text: `Read ${hasDirectoryMetadata ? `/cloud-agent/sessions/${sessionId}` : privateDirectory}/file.txt`,
        });
      }
    );

    it('preserves private-path fields unchanged for legacy ungrouped snapshots', async () => {
      const privateDirectory = '/legacy/unchanged/workspace';
      const snapshot = {
        info: { id: sessionId, directory: privateDirectory },
        messages: [
          {
            info: {
              id: 'msg_legacy',
              role: 'assistant',
              path: { cwd: privateDirectory, root: privateDirectory },
            },
            parts: [
              {
                id: 'prt_legacy',
                type: 'file',
                url: `file://${privateDirectory}/legacy.txt`,
              },
            ],
          },
        ],
      };
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify(snapshot), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.cliSessionsV2.getSessionMessages({ session_id: sessionId })
      ).resolves.toEqual(snapshot);
    });

    it('keeps a grouped sibling without persisted history blank and writable', async () => {
      await db
        .update(cli_sessions_v2)
        .set({ cloud_agent_worktree_id: 'worktree_12345678-1234-4234-9234-123456789abc' })
        .where(eq(cli_sessions_v2.session_id, sessionId));
      fetchSpy.mockResolvedValueOnce(new Response(null, { status: 404 }));
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.cliSessionsV2.getSessionMessages({ session_id: sessionId })
      ).resolves.toEqual({ info: {}, messages: [] });
    });

    it('does not fetch a snapshot for a session owned by another user', async () => {
      const caller = await createCallerForRouter(testRouter, otherUser.id);

      await expect(
        caller.cliSessionsV2.getSessionMessages({ session_id: sessionId })
      ).rejects.toThrow('Session not found');
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('getSessionMessagesPage', () => {
    const sessionId = 'ses_messages_page_test_1234';
    const privateDirectory =
      '/srv/runtime/private/worktrees/worktree_12345678-1234-4234-9234-123456789abc';
    let fetchSessionMessagesPage: jest.MockedFunction<typeof FetchSessionMessagesPageType>;

    function privateAssistantMessage(directory = privateDirectory): KiloSdkStoredMessage {
      return {
        info: {
          id: 'msg_assistant_01',
          sessionID: sessionId,
          role: 'assistant',
          time: { created: 1761000000100 },
          parentID: 'msg_user_01',
          modelID: 'kilo/test-model',
          providerID: 'openrouter',
          mode: 'code',
          agent: 'code',
          path: { cwd: directory, root: directory },
          cost: 0,
          tokens: {
            input: 1,
            output: 1,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
        },
        parts: [
          {
            id: 'prt_file_01',
            sessionID: sessionId,
            messageID: 'msg_assistant_01',
            type: 'file',
            mime: 'text/plain',
            url: `file://${directory}/attachment.txt`,
            source: {
              type: 'file',
              text: { value: 'attachment', start: 0, end: 10 },
              path: `${directory}/attachment.txt`,
            },
          },
          {
            id: 'prt_patch_01',
            sessionID: sessionId,
            messageID: 'msg_assistant_01',
            type: 'patch',
            hash: 'patch',
            files: [`${directory}/src/app.ts`, 'relative.ts'],
          },
          {
            id: 'prt_tool_01',
            sessionID: sessionId,
            messageID: 'msg_assistant_01',
            type: 'tool',
            callID: 'call_read',
            tool: 'read',
            state: {
              status: 'completed',
              input: { filePath: `${directory}/src/app.ts` },
              output: `Read ${directory}/src/app.ts and src/relative.ts`,
              title: 'Read file',
              time: { start: 1761000000100, end: 1761000000200 },
              metadata: {
                filediff: { file: `${directory}/src/app.ts` },
                outputs: [
                  `${directory}/result.txt`,
                  { output: `Read ${directory}/nested.txt`, relative: 'src/relative.ts' },
                ],
              },
            },
          },
          {
            id: 'prt_text_01',
            sessionID: sessionId,
            messageID: 'msg_assistant_01',
            type: 'text',
            text: `Updated ${directory}/src/app.ts and src/relative.ts`,
          },
        ],
      };
    }

    beforeEach(async () => {
      const { fetchSessionMessagesPage: imported } = jest.requireMock(
        '@/lib/session-ingest-client'
      ) as {
        fetchSessionMessagesPage: jest.MockedFunction<typeof FetchSessionMessagesPageType>;
      };
      fetchSessionMessagesPage = imported;
      fetchSessionMessagesPage.mockReset();
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        kilo_user_id: regularUser.id,
        created_on_platform: 'cloud-agent',
      });
    });

    afterEach(async () => {
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
    });

    it('returns the bounded transcript without live metadata for a retired runtime ID', async () => {
      await db
        .update(cli_sessions_v2)
        .set({ cloud_agent_session_id: 'agent_11111111-1111-4111-8111-111111111111' })
        .where(eq(cli_sessions_v2.session_id, sessionId));
      jest.mocked(createControlTokenForRequest).mockClear();
      mockGetSession.mockClear();
      mockGetPreparationAttempts.mockClear();
      const history = {
        messages: [
          {
            info: {
              id: 'msg_user_01',
              sessionID: sessionId,
              role: 'user' as const,
              time: { created: 1761000000100 },
              agent: 'build',
              model: {
                providerID: 'openrouter',
                modelID: 'anthropic/claude-sonnet-4',
              },
            },
            parts: [
              {
                id: 'prt_user_01',
                sessionID: sessionId,
                messageID: 'msg_user_01',
                type: 'text' as const,
                text: 'hello',
              },
            ],
          },
        ],
        nextCursor: 'opaque-cursor',
        omittedItemCount: 0,
      };
      fetchSessionMessagesPage.mockResolvedValueOnce({
        kiloSessionId: sessionId,
        history,
      });

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.getSessionMessagesPage({
        session_id: sessionId,
        limit: 50,
      });

      expect(result).toEqual({
        kiloSessionId: sessionId,
        history,
        watermarkEventId: null,
        parentSessionId: null,
        preparationAttempts: [],
      });
      expect(createControlTokenForRequest).not.toHaveBeenCalled();
      expect(mockGetSession).not.toHaveBeenCalled();
      expect(mockGetPreparationAttempts).not.toHaveBeenCalled();
      expect(fetchSessionMessagesPage).toHaveBeenCalledWith(sessionId, regularUser.id, {
        limit: 50,
        budgetMs: expect.any(Number),
      });
    });

    it('caps the transcript read at the remaining mobile procedure window', async () => {
      fetchSessionMessagesPage.mockResolvedValueOnce({
        kiloSessionId: sessionId,
        history: { messages: [], nextCursor: null, omittedItemCount: 0 },
      });
      const caller = await createCallerForRouter(testRouter, regularUser.id, {
        controlPlaneStartedAt: performance.now() - 7_000,
      });

      await caller.cliSessionsV2.getSessionMessagesPage({ session_id: sessionId, limit: 50 });

      const options = fetchSessionMessagesPage.mock.calls[0]?.[2] as
        | { budgetMs?: number }
        | undefined;
      expect(options?.budgetMs).toBeGreaterThan(0);
      expect(options?.budgetMs).toBeLessThanOrEqual(1_100);
    });

    describe('waitForContentMs', () => {
      const persistedHistory = {
        messages: [
          {
            info: {
              id: 'msg_user_01',
              sessionID: sessionId,
              role: 'user' as const,
              time: { created: 1761000000100 },
              agent: 'build',
              model: {
                providerID: 'openrouter',
                modelID: 'anthropic/claude-sonnet-4',
              },
            },
            parts: [
              {
                id: 'prt_user_01',
                sessionID: sessionId,
                messageID: 'msg_user_01',
                type: 'text' as const,
                text: 'hello',
              },
            ],
          },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      };

      it('keeps the immediate single-shot read when wait is omitted, zero, or a cursor page', async () => {
        const validCursor = btoa(
          JSON.stringify({ id: 'msg_user_01', time: 1761000000100 })
        ).replace(/=+$/, '');
        const cases = [
          { session_id: sessionId, limit: 50 },
          { session_id: sessionId, limit: 50, waitForContentMs: 0 },
          {
            session_id: sessionId,
            limit: 50,
            cursor: validCursor,
            waitForContentMs: 8000,
          },
        ];
        for (const input of cases) {
          fetchSessionMessagesPage.mockResolvedValueOnce({
            kiloSessionId: sessionId,
            history: null,
          });
          const caller = await createCallerForRouter(testRouter, regularUser.id);
          jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
          try {
            const pending = caller.cliSessionsV2.getSessionMessagesPage(input);
            await jest.advanceTimersByTimeAsync(8000);
            await expect(pending).resolves.toMatchObject({ history: null });
            expect(fetchSessionMessagesPage).toHaveBeenCalledTimes(1);
          } finally {
            jest.useRealTimers();
          }
          fetchSessionMessagesPage.mockReset();
        }
      });

      it('does not wait when the initial page already carries persisted messages', async () => {
        fetchSessionMessagesPage.mockResolvedValueOnce({
          kiloSessionId: sessionId,
          history: persistedHistory,
        });
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
        try {
          const pending = caller.cliSessionsV2.getSessionMessagesPage({
            session_id: sessionId,
            limit: 50,
            waitForContentMs: 8000,
          });
          await jest.advanceTimersByTimeAsync(8000);
          const result = await pending;
          expect(result.history).toEqual(persistedHistory);
          expect(fetchSessionMessagesPage).toHaveBeenCalledTimes(1);
        } finally {
          jest.useRealTimers();
        }
      });

      it('waits server-side until persisted messages appear and stops after one extra read', async () => {
        const initialReadStarted = Promise.withResolvers<void>();
        fetchSessionMessagesPage
          .mockImplementationOnce(async () => {
            initialReadStarted.resolve();
            return { kiloSessionId: sessionId, history: null };
          })
          .mockResolvedValueOnce({ kiloSessionId: sessionId, history: persistedHistory });
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
        try {
          const pending = caller.cliSessionsV2.getSessionMessagesPage({
            session_id: sessionId,
            limit: 50,
            waitForContentMs: 8000,
          });
          await initialReadStarted.promise;
          await new Promise(resolve => setImmediate(resolve));
          await jest.advanceTimersByTimeAsync(SESSION_MESSAGES_WAIT_POLL_MS);
          const result = await pending;
          expect(result.history).toEqual(persistedHistory);
          expect(fetchSessionMessagesPage).toHaveBeenCalledTimes(2);
        } finally {
          jest.useRealTimers();
        }
      });

      it('stops waiting after the requested window when no content appears', async () => {
        const initialReadStarted = Promise.withResolvers<void>();
        fetchSessionMessagesPage.mockImplementation(async () => {
          initialReadStarted.resolve();
          return { kiloSessionId: sessionId, history: null };
        });
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
        try {
          const pending = caller.cliSessionsV2.getSessionMessagesPage({
            session_id: sessionId,
            limit: 50,
            waitForContentMs: 1000,
          });
          await initialReadStarted.promise;
          await new Promise(resolve => setImmediate(resolve));
          await jest.advanceTimersByTimeAsync(1000);
          const result = await pending;
          expect(result.history).toBeNull();
          expect(fetchSessionMessagesPage).toHaveBeenCalledTimes(
            1 + 1000 / SESSION_MESSAGES_WAIT_POLL_MS
          );
        } finally {
          jest.useRealTimers();
        }
      });

      it('bounds the wait by a tighter mobile caller read budget', async () => {
        const initialReadStarted = Promise.withResolvers<void>();
        fetchSessionMessagesPage.mockImplementation(async () => {
          initialReadStarted.resolve();
          return { kiloSessionId: sessionId, history: null };
        });
        const caller = await createCallerForRouter(testRouter, regularUser.id, {
          controlPlaneStartedAt: performance.now() - 3_000,
        });
        jest.useFakeTimers({
          doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'performance'],
        });
        try {
          const pending = caller.cliSessionsV2.getSessionMessagesPage({
            session_id: sessionId,
            limit: 50,
            waitForContentMs: 8000,
          });
          await initialReadStarted.promise;
          await new Promise(resolve => setImmediate(resolve));
          await jest.advanceTimersByTimeAsync(8000);
          const result = await pending;
          expect(result.history).toBeNull();
          expect(fetchSessionMessagesPage.mock.calls.length).toBeGreaterThan(1);
          expect(fetchSessionMessagesPage.mock.calls.length).toBeLessThan(25);
        } finally {
          jest.useRealTimers();
        }
      });

      it('stops waiting immediately when the caller aborts', async () => {
        const initialReadStarted = Promise.withResolvers<void>();
        fetchSessionMessagesPage.mockImplementationOnce(async () => {
          initialReadStarted.resolve();
          return { kiloSessionId: sessionId, history: null };
        });
        const controller = new AbortController();
        const reason = new Error('snapshot cancelled');
        const caller = await createCallerForRouter(testRouter, regularUser.id, {
          signal: controller.signal,
        });
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
        try {
          const pending = caller.cliSessionsV2
            .getSessionMessagesPage({
              session_id: sessionId,
              limit: 50,
              waitForContentMs: 8000,
            })
            .catch(error => error);
          await initialReadStarted.promise;
          await new Promise(resolve => setImmediate(resolve));
          controller.abort(reason);
          const rejection = await pending;
          expect(rejection).toBeInstanceOf(TRPCError);
          expect(rejection).toMatchObject({
            code: 'CLIENT_CLOSED_REQUEST',
            cause: reason,
          });
          await jest.advanceTimersByTimeAsync(8000);
          expect(fetchSessionMessagesPage).toHaveBeenCalledTimes(1);
        } finally {
          jest.useRealTimers();
        }
      });

      it.each([
        ['null', { sessionMetadata: null }],
        ['omitted', {}],
      ] as const)(
        'keeps the initial session goal when a later wait poll has %s metadata',
        async (_metadataKind, nextMetadata) => {
          const goal = { text: 'Ship the bounded wait', status: 'paused' as const };
          const initialReadStarted = Promise.withResolvers<void>();
          fetchSessionMessagesPage
            .mockImplementationOnce(async () => {
              initialReadStarted.resolve();
              return {
                kiloSessionId: sessionId,
                history: { messages: [], nextCursor: null, omittedItemCount: 0 },
                sessionMetadata: { 'kilo.goal': goal, 'kilo.secret': '/srv/private' },
              };
            })
            .mockResolvedValueOnce({
              kiloSessionId: sessionId,
              history: { messages: [], nextCursor: null, omittedItemCount: 0 },
              ...nextMetadata,
            });
          const caller = await createCallerForRouter(testRouter, regularUser.id);
          jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
          try {
            const pending = caller.cliSessionsV2.getSessionMessagesPage({
              session_id: sessionId,
              limit: 50,
              waitForContentMs: SESSION_MESSAGES_WAIT_POLL_MS,
            });
            await initialReadStarted.promise;
            await new Promise(resolve => setImmediate(resolve));
            await jest.advanceTimersByTimeAsync(SESSION_MESSAGES_WAIT_POLL_MS);
            const result = await pending;
            expect(fetchSessionMessagesPage).toHaveBeenCalledTimes(2);
            expect(result).toMatchObject({ sessionGoal: goal });
            expect(result).not.toHaveProperty('sessionMetadata');
          } finally {
            jest.useRealTimers();
          }
        }
      );

      it('keeps the initial preparation attempts when a wait poll stream-state read fails open', async () => {
        const cloudAgentSessionId = 'workspace_22222222-2222-4222-8222-222222222222';
        const attempt = {
          id: 'attempt-1',
          triggerMessageId: 'msg-1',
          status: 'completed' as const,
          startedAt: 1000,
          completedAt: 2000,
          revision: 3,
          steps: [],
        };
        await db
          .update(cli_sessions_v2)
          .set({ cloud_agent_session_id: cloudAgentSessionId })
          .where(eq(cli_sessions_v2.session_id, sessionId));
        mockGetSession.mockReset().mockResolvedValue({ latestEventId: null });
        mockGetPreparationAttempts
          .mockReset()
          .mockResolvedValueOnce([attempt])
          .mockRejectedValueOnce(new Error('preparation attempts unavailable'));
        jest.mocked(createControlTokenForRequest).mockClear();

        const initialReadStarted = Promise.withResolvers<void>();
        fetchSessionMessagesPage
          .mockImplementationOnce(async () => {
            initialReadStarted.resolve();
            return {
              kiloSessionId: sessionId,
              history: { messages: [], nextCursor: null, omittedItemCount: 0 },
            };
          })
          .mockResolvedValueOnce({
            kiloSessionId: sessionId,
            history: persistedHistory,
          });
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
        try {
          const pending = caller.cliSessionsV2.getSessionMessagesPage({
            session_id: sessionId,
            limit: 50,
            waitForContentMs: 8000,
          });
          await initialReadStarted.promise;
          await new Promise(resolve => setImmediate(resolve));
          await jest.advanceTimersByTimeAsync(SESSION_MESSAGES_WAIT_POLL_MS);
          const result = await pending;
          expect(fetchSessionMessagesPage).toHaveBeenCalledTimes(2);
          expect(result).toMatchObject({
            history: persistedHistory,
            preparationAttempts: [attempt],
          });
        } finally {
          jest.useRealTimers();
          mockGetSession.mockReset().mockRejectedValue(new Error('not mocked'));
          mockGetPreparationAttempts.mockReset().mockResolvedValue([]);
        }
      });

      it('rejects a wait outside the shared maximum', async () => {
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        await expect(
          caller.cliSessionsV2.getSessionMessagesPage({
            session_id: sessionId,
            limit: 50,
            waitForContentMs: 8001,
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
        expect(fetchSessionMessagesPage).not.toHaveBeenCalled();
      });
    });

    it('maps two exhausted connects to the retryable SERVICE_UNAVAILABLE', async () => {
      fetchSessionMessagesPage.mockRejectedValueOnce(
        new ServiceFetchTimeoutError(8_000, 8_000, 'fetch_headers')
      );

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await expect(
        caller.cliSessionsV2.getSessionMessagesPage({ session_id: sessionId, limit: 50 })
      ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    });

    it('answers a caller abort as CLIENT_CLOSED_REQUEST without logging an upstream failure', async () => {
      const controller = new AbortController();
      const abort = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
      const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      fetchSessionMessagesPage.mockImplementationOnce(async () => {
        controller.abort(abort);
        throw abort;
      });
      try {
        const caller = await createCallerForRouter(testRouter, regularUser.id, {
          signal: controller.signal,
        });

        const rejection = await caller.cliSessionsV2
          .getSessionMessagesPage({ session_id: sessionId, limit: 50 })
          .catch(error => error);

        expect(rejection).toBeInstanceOf(TRPCError);
        expect(rejection).toMatchObject({ code: 'CLIENT_CLOSED_REQUEST' });
        expect((rejection as TRPCError).cause).toBe(abort);
        expect(errorLog).not.toHaveBeenCalled();
        expect(
          log.mock.calls.filter(([line]) => String(line).includes('session_ingest_timeout'))
        ).toEqual([]);
      } finally {
        log.mockRestore();
        errorLog.mockRestore();
      }
    });

    describe.each(['direct', 'prefetch'] as const)('%s transcript read', surface => {
      it.each(['credential', 'fetch_headers', 'response_body'] as const)(
        'recovers from a %s timeout without losing history',
        async stage => {
          const stalled = Promise.withResolvers<void>();
          const body = new ReadableStream<Uint8Array>(
            {
              pull: () => {
                stalled.resolve();
              },
            },
            { highWaterMark: 0 }
          );
          if (stage === 'credential') {
            jest.mocked(sessionIngestUserCredential).mockImplementationOnce(() => {
              stalled.resolve();
              return new Promise(() => {});
            });
          }
          const { fetchSessionMessagesPage: readPage } = jest.requireActual<{
            fetchSessionMessagesPage: typeof FetchSessionMessagesPageType;
          }>('@/lib/session-ingest-client');
          fetchSessionMessagesPage.mockImplementation(readPage);
          const history = {
            messages: [privateAssistantMessage('/example/workspace')],
            nextCursor: null,
            omittedItemCount: 0,
          };
          const upstream = jest
            .spyOn(global, 'fetch')
            .mockImplementation(async () =>
              Response.json({ success: true, kiloSessionId: sessionId, history })
            );
          if (stage === 'fetch_headers') {
            upstream.mockImplementationOnce(() => {
              stalled.resolve();
              return new Promise(() => {});
            });
          } else if (stage === 'response_body') {
            upstream.mockResolvedValueOnce(new Response(body));
          }
          const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
          const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
          jest.mocked(captureException).mockClear();
          const url = new URL('http://localhost/api/trpc/cliSessionsV2.getSessionMessagesPage');
          url.searchParams.set('input', JSON.stringify({ session_id: sessionId }));
          const headersList = new Headers({
            'x-kilo-client': 'mobile',
            'x-kilo-app-platform': 'ios',
            'x-kilo-app-version': '99.0.0',
          });

          const requestPage = () =>
            fetchRequestHandler({
              endpoint: '/api/trpc',
              req: new Request(url, { headers: headersList }),
              router: testRouter,
              createContext: () => ({ user: regularUser, headersList }),
            });
          jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
          const afterCallbackStart = afterCallbacks.length;
          try {
            if (surface === 'prefetch') {
              Object.assign(globalThis, { React });
              jest.mocked(createTRPCContext).mockResolvedValueOnce({ user: regularUser });
              const chat = PrefetchedCloudChat({ sessionId, organizationId: null, children: null });
              expect(await Promise.race([stalled.promise, chat])).toBeUndefined();
              await jest.advanceTimersByTimeAsync(1_500);
              expect((await chat).props.state.queries).toEqual([]);
              expect(afterCallbacks.length).toBe(afterCallbackStart);
              expect(
                log.mock.calls.filter(([line]) => String(line).includes('session_ingest_timeout'))
              ).toEqual([]);
            } else {
              const pending = requestPage();
              expect(await Promise.race([stalled.promise, pending])).toBeUndefined();
              await jest.advanceTimersByTimeAsync(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
              const response = await pending;
              expect(response.status).toBe(503);
              expect(await response.json()).toMatchObject({
                error: {
                  message: 'Failed to fetch session messages page',
                  data: { code: 'SERVICE_UNAVAILABLE' },
                },
              });
              expect(
                log.mock.calls.filter(([line]) => String(line).includes('session_ingest_timeout'))
              ).toEqual([
                [
                  JSON.stringify({
                    type: 'session_ingest_timeout',
                    route: '/api/session/:sessionId/messages',
                    stage,
                    budget: 'control_plane_upstream',
                    durationMs: CONTROL_PLANE_UPSTREAM_BUDGET_MS,
                    outcome: 'timeout',
                  }),
                ],
              ]);
            }

            expect(errorLog).not.toHaveBeenCalled();
            expect(captureException).not.toHaveBeenCalled();

            const retry = await requestPage();
            expect(retry.status).toBe(200);
            expect(await retry.json()).toMatchObject({
              result: { data: { history } },
            });
          } finally {
            afterCallbacks.splice(afterCallbackStart);
            jest.useRealTimers();
            upstream.mockRestore();
            log.mockRestore();
            errorLog.mockRestore();
          }
        }
      );
    });

    it('shares one upstream deadline between the credential mint and the page fetch', async () => {
      await db
        .update(cli_sessions_v2)
        .set({ cloud_agent_session_id: 'workspace_11111111-1111-4111-8111-111111111111' })
        .where(eq(cli_sessions_v2.session_id, sessionId));
      const mintStarted = Promise.withResolvers<void>();
      const credential = jest.requireMock('@/lib/auth/interactive-session-ingest') as {
        sessionIngestUserCredential: jest.Mock;
      };
      credential.sessionIngestUserCredential.mockImplementationOnce(async () => {
        mintStarted.resolve();
        // Virtual time: the fake clock below owns this delay, so the suite
        // never waits 5 s of wall time.
        const slowMint = Promise.withResolvers<void>();
        setTimeout(slowMint.resolve, 5_000);
        await slowMint.promise;
        return regularUser.id;
      });
      let streamStateStarted = false;
      mockGetSession.mockImplementationOnce(async () => {
        streamStateStarted = true;
        return { latestEventId: null };
      });

      const { fetchSessionMessagesPage: readPage } = jest.requireActual<{
        fetchSessionMessagesPage: typeof FetchSessionMessagesPageType;
      }>('@/lib/session-ingest-client');
      fetchSessionMessagesPage.mockImplementationOnce(readPage);
      const fetchStarted = Promise.withResolvers<void>();
      const neverAnswers = Promise.withResolvers<Response>();
      const upstream = jest.spyOn(global, 'fetch').mockImplementation(() => {
        fetchStarted.resolve();
        return neverAnswers.promise;
      });
      const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const url = new URL('http://localhost/api/trpc/cliSessionsV2.getSessionMessagesPage');
      url.searchParams.set('input', JSON.stringify({ session_id: sessionId }));
      const headersList = new Headers();

      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      try {
        const pending = fetchRequestHandler({
          endpoint: '/api/trpc',
          req: new Request(url, { headers: headersList }),
          router: testRouter,
          createContext: () => ({ user: regularUser, headersList }),
        });
        let settled = false;
        void pending.then(() => {
          settled = true;
        });

        await mintStarted.promise;
        // The independent stream-state read is already in flight while the
        // mint is still pending instead of waiting behind it.
        const flushed = Promise.withResolvers<void>();
        setImmediate(flushed.resolve);
        await flushed.promise;
        expect(streamStateStarted).toBe(true);

        // A 5 s mint leaves the fetch only the 3 s left of the shared budget,
        // so the whole read settles at 8 s instead of 5 s + a fresh 8 s.
        await jest.advanceTimersByTimeAsync(5_000);
        await fetchStarted.promise;
        expect(upstream).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(2_999);
        expect(settled).toBe(false);
        await jest.advanceTimersByTimeAsync(1);

        const response = await pending;
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({
          error: { data: { code: 'SERVICE_UNAVAILABLE' } },
        });
        expect(log).toHaveBeenCalledWith(expect.stringContaining('"durationMs":8000'));
      } finally {
        jest.useRealTimers();
        upstream.mockRestore();
        log.mockRestore();
        errorLog.mockRestore();
        mockGetSession.mockReset();
        mockGetSession.mockRejectedValue(new Error('not mocked'));
        await db
          .update(cli_sessions_v2)
          .set({ cloud_agent_session_id: null })
          .where(eq(cli_sessions_v2.session_id, sessionId));
      }
    });

    it('projects the parent session id so a client needs no second session read', async () => {
      const parentSessionId = 'ses_messages_page_parent_1234';
      await db.insert(cli_sessions_v2).values({
        session_id: parentSessionId,
        kilo_user_id: regularUser.id,
        created_on_platform: 'cloud-agent',
      });
      await db
        .update(cli_sessions_v2)
        .set({ parent_session_id: parentSessionId })
        .where(eq(cli_sessions_v2.session_id, sessionId));
      fetchSessionMessagesPage.mockResolvedValueOnce({
        kiloSessionId: sessionId,
        history: { messages: [], nextCursor: null, omittedItemCount: 0 },
      });

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await expect(
        caller.cliSessionsV2.getSessionMessagesPage({ session_id: sessionId, limit: 50 })
      ).resolves.toEqual({
        kiloSessionId: sessionId,
        history: { messages: [], nextCursor: null, omittedItemCount: 0 },
        watermarkEventId: null,
        parentSessionId,
        preparationAttempts: [],
      });
      await db
        .update(cli_sessions_v2)
        .set({ parent_session_id: null })
        .where(eq(cli_sessions_v2.session_id, sessionId));
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, parentSessionId));
    });

    it('projects grouped paginated assistant and attachment paths into their own public directory', async () => {
      await db
        .update(cli_sessions_v2)
        .set({ cloud_agent_worktree_id: 'worktree_12345678-1234-4234-9234-123456789abc' })
        .where(eq(cli_sessions_v2.session_id, sessionId));
      const message = privateAssistantMessage();
      fetchSessionMessagesPage.mockResolvedValueOnce({
        kiloSessionId: sessionId,
        history: {
          messages: [message],
          nextCursor: 'opaque-next-cursor',
          omittedItemCount: 2,
        },
      });
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const publicDirectory = `/cloud-agent/sessions/${sessionId}`;

      const result = await caller.cliSessionsV2.getSessionMessagesPage({
        session_id: sessionId,
        limit: 50,
      });

      expect(result).toMatchObject({
        kiloSessionId: sessionId,
        history: {
          messages: [
            {
              info: { path: { cwd: publicDirectory, root: publicDirectory } },
              parts: [
                { url: '', source: { path: `${publicDirectory}/attachment.txt` } },
                { files: [`${publicDirectory}/src/app.ts`, 'relative.ts'] },
                {
                  state: {
                    input: { filePath: `${publicDirectory}/src/app.ts` },
                    output: `Read ${publicDirectory}/src/app.ts and src/relative.ts`,
                    metadata: {
                      filediff: { file: `${publicDirectory}/src/app.ts` },
                      outputs: [
                        `${publicDirectory}/result.txt`,
                        {
                          output: `Read ${publicDirectory}/nested.txt`,
                          relative: 'src/relative.ts',
                        },
                      ],
                    },
                  },
                },
                { text: `Updated ${publicDirectory}/src/app.ts and src/relative.ts` },
              ],
            },
          ],
          nextCursor: 'opaque-next-cursor',
          omittedItemCount: 2,
        },
        watermarkEventId: null,
        parentSessionId: null,
        preparationAttempts: [],
      });
      expect(JSON.stringify(result)).not.toContain(privateDirectory);
      expect(message).toEqual(privateAssistantMessage());
    });

    it.each([
      '/workspace/app',
      '/workspace/user-1/worktrees/worktree_abc',
      '/workspace/org-1/user-1/sessions/ses_abc',
    ])(
      'preserves known workspace filenames in grouped paginated history from %s',
      async directory => {
        await db
          .update(cli_sessions_v2)
          .set({ cloud_agent_worktree_id: 'worktree_12345678-1234-4234-9234-123456789abc' })
          .where(eq(cli_sessions_v2.session_id, sessionId));
        const message = privateAssistantMessage(directory);
        fetchSessionMessagesPage.mockResolvedValueOnce({
          kiloSessionId: sessionId,
          history: { messages: [message], nextCursor: null, omittedItemCount: 0 },
        });
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const result = await caller.cliSessionsV2.getSessionMessagesPage({ session_id: sessionId });
        const publicDirectory = `/cloud-agent/sessions/${sessionId}`;

        expect(result.history).toMatchObject({
          messages: [
            {
              parts: [
                { url: '', source: { path: `${publicDirectory}/attachment.txt` } },
                { files: [`${publicDirectory}/src/app.ts`, 'relative.ts'] },
                {
                  state: {
                    input: { filePath: `${publicDirectory}/src/app.ts` },
                    output: `Read ${directory}/src/app.ts and src/relative.ts`,
                  },
                },
                { text: `Updated ${directory}/src/app.ts and src/relative.ts` },
              ],
            },
          ],
        });
        expect(message).toEqual(privateAssistantMessage(directory));
      }
    );

    it('preserves private-path fields unchanged for ungrouped paginated history', async () => {
      const message = privateAssistantMessage();
      const history = { messages: [message], nextCursor: null, omittedItemCount: 0 };
      fetchSessionMessagesPage.mockResolvedValueOnce({ kiloSessionId: sessionId, history });
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.cliSessionsV2.getSessionMessagesPage({ session_id: sessionId, limit: 50 })
      ).resolves.toEqual({
        kiloSessionId: sessionId,
        history,
        watermarkEventId: null,
        parentSessionId: null,
        preparationAttempts: [],
      });
    });

    it.each([null, { kind: 'retryable_failure' as const, phase: 'page_parts' as const }])(
      'preserves grouped absent or failed history without fabricating a transcript: %j',
      async history => {
        await db
          .update(cli_sessions_v2)
          .set({ cloud_agent_worktree_id: 'worktree_12345678-1234-4234-9234-123456789abc' })
          .where(eq(cli_sessions_v2.session_id, sessionId));
        fetchSessionMessagesPage.mockResolvedValueOnce({ kiloSessionId: sessionId, history });
        const caller = await createCallerForRouter(testRouter, regularUser.id);

        await expect(
          caller.cliSessionsV2.getSessionMessagesPage({ session_id: sessionId, limit: 50 })
        ).resolves.toEqual({
          kiloSessionId: sessionId,
          history,
          watermarkEventId: null,
          parentSessionId: null,
          preparationAttempts: [],
        });
      }
    );

    it('forwards the continuation cursor to the client', async () => {
      fetchSessionMessagesPage.mockResolvedValueOnce({
        kiloSessionId: sessionId,
        history: { messages: [], nextCursor: null, omittedItemCount: 0 },
      });

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const validCursor = btoa(JSON.stringify({ id: 'msg_user_01', time: 1761000000100 })).replace(
        /=+$/,
        ''
      );
      await caller.cliSessionsV2.getSessionMessagesPage({
        session_id: sessionId,
        limit: 25,
        cursor: validCursor,
      });

      expect(fetchSessionMessagesPage).toHaveBeenCalledWith(sessionId, regularUser.id, {
        limit: 25,
        before: validCursor,
        budgetMs: expect.any(Number),
      });
    });

    it('defaults an omitted limit to 50 before calling the client (bounded request)', async () => {
      fetchSessionMessagesPage.mockResolvedValueOnce({
        kiloSessionId: sessionId,
        history: { messages: [], nextCursor: null, omittedItemCount: 0 },
      });

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await caller.cliSessionsV2.getSessionMessagesPage({
        session_id: sessionId,
      });

      // The tRPC input schema must fill in the shared default before the
      // client is called so the worker's bounded reader always sees a
      // positive limit and never falls back to the legacy unbounded scan.
      expect(fetchSessionMessagesPage).toHaveBeenCalledWith(sessionId, regularUser.id, {
        limit: 50,
        budgetMs: expect.any(Number),
      });
    });

    it('defaults an omitted limit to 50 and forwards a cursor that would otherwise be cursor-only', async () => {
      fetchSessionMessagesPage.mockResolvedValueOnce({
        kiloSessionId: sessionId,
        history: { messages: [], nextCursor: null, omittedItemCount: 0 },
      });

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const validCursor = btoa(JSON.stringify({ id: 'msg_user_01', time: 1761000000100 })).replace(
        /=+$/,
        ''
      );
      await caller.cliSessionsV2.getSessionMessagesPage({
        session_id: sessionId,
        cursor: validCursor,
      });

      expect(fetchSessionMessagesPage).toHaveBeenCalledWith(sessionId, regularUser.id, {
        limit: 50,
        before: validCursor,
        budgetMs: expect.any(Number),
      });
    });

    it('projects the session goal from the snapshot metadata and never leaks the raw metadata', async () => {
      const goal = { text: 'Ship p7 objective', status: 'paused' as const };
      fetchSessionMessagesPage.mockResolvedValueOnce({
        kiloSessionId: sessionId,
        history: { messages: [], nextCursor: null, omittedItemCount: 0 },
        sessionMetadata: { 'kilo.goal': goal, 'kilo.somethingPrivate': '/srv/secret' },
      });

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.getSessionMessagesPage({
        session_id: sessionId,
        limit: 50,
      });

      expect(result).toEqual({
        kiloSessionId: sessionId,
        history: { messages: [], nextCursor: null, omittedItemCount: 0 },
        watermarkEventId: null,
        parentSessionId: null,
        preparationAttempts: [],
        sessionGoal: goal,
      });
      expect(result).not.toHaveProperty('sessionMetadata');
    });

    it('preserves retryable_failure so the UI can offer Retry', async () => {
      const history = {
        kind: 'retryable_failure' as const,
        phase: 'page_parts' as const,
      };
      fetchSessionMessagesPage.mockResolvedValueOnce({
        kiloSessionId: sessionId,
        history,
      });

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.getSessionMessagesPage({
        session_id: sessionId,
        limit: 10,
      });

      expect(result).toEqual({
        kiloSessionId: sessionId,
        history,
        watermarkEventId: null,
        parentSessionId: null,
        preparationAttempts: [],
      });
    });

    it('preserves too_large and invalid_data as non-retryable outcomes', async () => {
      for (const history of [
        {
          kind: 'too_large' as const,
          maximumBytes: 8 * 1024 * 1024,
          phase: 'message_scan' as const,
        },
        { kind: 'invalid_data' as const },
      ]) {
        fetchSessionMessagesPage.mockReset();
        fetchSessionMessagesPage.mockResolvedValueOnce({
          kiloSessionId: sessionId,
          history,
        });
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const result = await caller.cliSessionsV2.getSessionMessagesPage({
          session_id: sessionId,
          limit: 10,
        });
        expect(result).toEqual({
          kiloSessionId: sessionId,
          history,
          watermarkEventId: null,
          parentSessionId: null,
          preparationAttempts: [],
        });
      }
    });

    it('returns an empty page for a valid session without persisted messages', async () => {
      fetchSessionMessagesPage.mockResolvedValueOnce({
        kiloSessionId: sessionId,
        history: { messages: [], nextCursor: null, omittedItemCount: 0 },
      });

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.getSessionMessagesPage({
        session_id: sessionId,
        limit: 50,
      });

      expect(result).toEqual({
        kiloSessionId: sessionId,
        history: { messages: [], nextCursor: null, omittedItemCount: 0 },
        watermarkEventId: null,
        parentSessionId: null,
        preparationAttempts: [],
      });
    });

    it('rejects a session owned by another user before calling the client', async () => {
      const caller = await createCallerForRouter(testRouter, otherUser.id);

      await expect(
        caller.cliSessionsV2.getSessionMessagesPage({
          session_id: sessionId,
          limit: 50,
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(fetchSessionMessagesPage).not.toHaveBeenCalled();
    });

    it('rejects a session the user no longer has organization access to', async () => {
      const orgSessionId = 'ses_messages_page_org_test_12345';
      await db.insert(organization_memberships).values({
        organization_id: testOrganization.id,
        kilo_user_id: regularUser.id,
        role: 'member',
      });
      await db.insert(cli_sessions_v2).values({
        session_id: orgSessionId,
        kilo_user_id: regularUser.id,
        organization_id: testOrganization.id,
        created_on_platform: 'cloud-agent',
      });

      try {
        // Simulate losing membership without re-creating it in afterEach.
        await db
          .delete(organization_memberships)
          .where(
            and(
              eq(organization_memberships.organization_id, testOrganization.id),
              eq(organization_memberships.kilo_user_id, regularUser.id)
            )
          );

        const caller = await createCallerForRouter(testRouter, regularUser.id);
        await expect(
          caller.cliSessionsV2.getSessionMessagesPage({
            session_id: orgSessionId,
            limit: 50,
          })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
        expect(fetchSessionMessagesPage).not.toHaveBeenCalled();
      } finally {
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, orgSessionId));
      }
    });

    it('rejects a positive limit above the shared maximum before calling the client', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.cliSessionsV2.getSessionMessagesPage({
          session_id: sessionId,
          limit: 101,
        })
      ).rejects.toThrow();
      expect(fetchSessionMessagesPage).not.toHaveBeenCalled();
    });

    it('rejects limit=0 (the generic endpoint is always bounded) before calling the client', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.cliSessionsV2.getSessionMessagesPage({
          session_id: sessionId,
          limit: 0,
        })
      ).rejects.toThrow();
      expect(fetchSessionMessagesPage).not.toHaveBeenCalled();
    });

    it('rejects limit=0 even when a cursor is supplied', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const validCursor = btoa(JSON.stringify({ id: 'msg_user_01', time: 1761000000100 })).replace(
        /=+$/,
        ''
      );

      await expect(
        caller.cliSessionsV2.getSessionMessagesPage({
          session_id: sessionId,
          limit: 0,
          cursor: validCursor,
        })
      ).rejects.toThrow();
      expect(fetchSessionMessagesPage).not.toHaveBeenCalled();
    });

    it('maps a client throw to a stable INTERNAL_SERVER_ERROR (no client retry inference)', async () => {
      const clientError = new Error(
        'Session ingest messages page failed: 500 Internal Server Error'
      );
      fetchSessionMessagesPage.mockRejectedValueOnce(clientError);

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const rejection = await caller.cliSessionsV2
        .getSessionMessagesPage({ session_id: sessionId, limit: 50 })
        .catch(err => err);
      // The router must surface a stable, tRPC-shaped error so the mobile
      // client can map it without inferring retry semantics from the worker
      // message text. Assert a TRPCError with a stable message so we don't
      // depend on Sentry's tRPC middleware's default fallback.
      expect(rejection).toBeInstanceOf(TRPCError);
      expect(rejection).toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to fetch session messages page',
      });
    });

    it('maps a budget expiry to the retryable SERVICE_UNAVAILABLE', async () => {
      // The worker did not answer inside the control-plane budget. That is a
      // stalled upstream, not a defect here, so the client must see the
      // retryable code instead of INTERNAL_SERVER_ERROR.
      const timeoutError = new ServiceFetchTimeoutError(8000);
      fetchSessionMessagesPage.mockRejectedValueOnce(timeoutError);

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const rejection = await caller.cliSessionsV2
        .getSessionMessagesPage({ session_id: sessionId, limit: 50 })
        .catch(err => err);

      expect(rejection).toBeInstanceOf(TRPCError);
      expect(rejection).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Failed to fetch session messages page',
      });
      // The timeout stays attributable rather than being swallowed.
      expect(rejection.cause).toBe(timeoutError);
    });

    it('records a retryable worker 503 in one line without a session or input value', async () => {
      const unavailable = new SessionIngestUnavailableError(7);
      fetchSessionMessagesPage.mockRejectedValueOnce(unavailable);
      const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);

      try {
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const rejection = await caller.cliSessionsV2
          .getSessionMessagesPage({ session_id: sessionId, limit: 50 })
          .catch(err => err);

        expect(rejection).toMatchObject({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Failed to fetch session messages page',
        });
        expect(rejection.cause).toBe(unavailable);
        expect(log).toHaveBeenCalledTimes(1);
        const line = String(log.mock.calls[0]?.[0]);
        expect(JSON.parse(line)).toEqual({
          type: 'session_ingest_unavailable',
          procedure: 'cliSessionsV2.getSessionMessagesPage',
          endpoint: 'messagesPage',
          cause: 'SessionIngestUnavailableError',
          retryAfterSeconds: 7,
        });
        expect(line).not.toContain(sessionId);
        expect(line).not.toContain(regularUser.id);
        expect(errorLog).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
        errorLog.mockRestore();
      }
    });

    it('rejects a continuation cursor without a positive limit', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.cliSessionsV2.getSessionMessagesPage({
          session_id: sessionId,
          cursor: 'bad',
        })
      ).rejects.toThrow();
      expect(fetchSessionMessagesPage).not.toHaveBeenCalled();
    });

    it('rejects a malformed continuation cursor before calling the client', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.cliSessionsV2.getSessionMessagesPage({
          session_id: sessionId,
          limit: 10,
          cursor: 'not-a-real-cursor',
        })
      ).rejects.toThrow();
      expect(fetchSessionMessagesPage).not.toHaveBeenCalled();
    });

    it('rejects an over-length continuation cursor before calling the client', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.cliSessionsV2.getSessionMessagesPage({
          session_id: sessionId,
          limit: 10,
          cursor: 'A'.repeat(MAX_KILO_SDK_MESSAGES_CURSOR_LENGTH + 1),
        })
      ).rejects.toThrow();
      expect(fetchSessionMessagesPage).not.toHaveBeenCalled();
    });

    it('rejects a session id that matches no owned row before calling the client', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.cliSessionsV2.getSessionMessagesPage({
          session_id: 'not-a-session',
          limit: 50,
        })
      ).rejects.toThrow();
      expect(fetchSessionMessagesPage).not.toHaveBeenCalled();
    });

    it.each([
      'ses_123/other',
      'ses_123 456',
      'ses_123\u0000456',
      'ses_123:456',
      'a'.repeat(256),
      '',
    ])(
      'rejects the session id %j at the tRPC boundary before calling the client',
      async session_id => {
        const caller = await createCallerForRouter(testRouter, regularUser.id);

        await expect(
          caller.cliSessionsV2.getSessionMessagesPage({ session_id, limit: 50 })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
        expect(fetchSessionMessagesPage).not.toHaveBeenCalled();
      }
    );

    it.each(['xmw2l780h18', '0b6f5a9e-9a0e-4dbb-9a4a-2a0d9c6f5e11'])(
      'forwards the stored session id %s to the reader and returns its page',
      async stored_id => {
        await db.insert(cli_sessions_v2).values({
          session_id: stored_id,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
        });

        try {
          fetchSessionMessagesPage.mockResolvedValueOnce({
            kiloSessionId: stored_id,
            history: null,
          });
          const caller = await createCallerForRouter(testRouter, regularUser.id);

          await expect(
            caller.cliSessionsV2.getSessionMessagesPage({ session_id: stored_id, limit: 50 })
          ).resolves.toEqual({
            kiloSessionId: stored_id,
            history: null,
            watermarkEventId: null,
            parentSessionId: null,
            preparationAttempts: [],
          });
          expect(fetchSessionMessagesPage).toHaveBeenCalledWith(stored_id, regularUser.id, {
            limit: 50,
            budgetMs: expect.any(Number),
          });
        } finally {
          await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, stored_id));
        }
      }
    );

    describe('watermark', () => {
      const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
      const watermarkSessionId = 'ses_watermark_test_123456';

      beforeEach(async () => {
        mockGetSession.mockReset().mockRejectedValue(new Error('not mocked'));
        mockGetPreparationAttempts.mockClear();
        jest.mocked(createControlTokenForRequest).mockClear();
        await db.insert(cli_sessions_v2).values({
          session_id: watermarkSessionId,
          cloud_agent_session_id: cloudAgentSessionId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
        });
      });

      afterEach(async () => {
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, watermarkSessionId));
      });

      it('carries a present watermark on the initial page response', async () => {
        mockGetSession.mockResolvedValue({ latestEventId: 42 });
        fetchSessionMessagesPage.mockResolvedValueOnce({
          kiloSessionId: watermarkSessionId,
          history: { messages: [], nextCursor: null, omittedItemCount: 0 },
        });

        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const result = await caller.cliSessionsV2.getSessionMessagesPage({
          session_id: watermarkSessionId,
          limit: 50,
        });

        expect(result).toEqual({
          kiloSessionId: watermarkSessionId,
          history: { messages: [], nextCursor: null, omittedItemCount: 0 },
          watermarkEventId: 42,
          parentSessionId: null,
          preparationAttempts: [],
        });
        expect(mockGetSession).toHaveBeenCalledWith(cloudAgentSessionId);
        // Verify both the watermark and the page were fetched.
        expect(fetchSessionMessagesPage).toHaveBeenCalled();
      });

      it('carries null watermark when the DO has no events', async () => {
        mockGetSession.mockResolvedValue({ latestEventId: null });
        fetchSessionMessagesPage.mockResolvedValueOnce({
          kiloSessionId: watermarkSessionId,
          history: { messages: [], nextCursor: null, omittedItemCount: 0 },
        });

        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const result = await caller.cliSessionsV2.getSessionMessagesPage({
          session_id: watermarkSessionId,
          limit: 50,
        });

        expect(result).toEqual({
          kiloSessionId: watermarkSessionId,
          history: { messages: [], nextCursor: null, omittedItemCount: 0 },
          watermarkEventId: null,
          parentSessionId: null,
          preparationAttempts: [],
        });
      });

      it('fails open: a watermark read failure returns null and page still succeeds', async () => {
        mockGetSession.mockRejectedValue(new Error('DO unreachable'));
        fetchSessionMessagesPage.mockResolvedValueOnce({
          kiloSessionId: watermarkSessionId,
          history: { messages: [], nextCursor: null, omittedItemCount: 0 },
        });

        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const result = await caller.cliSessionsV2.getSessionMessagesPage({
          session_id: watermarkSessionId,
          limit: 50,
        });

        // The page must succeed with null watermark — no INTERNAL_SERVER_ERROR.
        expect(result).toEqual({
          kiloSessionId: watermarkSessionId,
          history: { messages: [], nextCursor: null, omittedItemCount: 0 },
          watermarkEventId: null,
          parentSessionId: null,
          preparationAttempts: [],
        });
      });

      it('carries the preparation attempts and fails open to none', async () => {
        const attempt = {
          id: 'attempt-1',
          triggerMessageId: 'msg-1',
          status: 'completed',
          startedAt: 1000,
          completedAt: 2000,
          revision: 3,
          steps: [],
        };
        mockGetSession.mockResolvedValue({ latestEventId: 42 });
        mockGetPreparationAttempts.mockResolvedValueOnce([attempt]);
        fetchSessionMessagesPage.mockResolvedValue({
          kiloSessionId: watermarkSessionId,
          history: { messages: [], nextCursor: null, omittedItemCount: 0 },
        });
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const read = () =>
          caller.cliSessionsV2.getSessionMessagesPage({
            session_id: watermarkSessionId,
            limit: 50,
          });

        await expect(read()).resolves.toMatchObject({ preparationAttempts: [attempt] });
        expect(mockGetPreparationAttempts).toHaveBeenCalledWith(cloudAgentSessionId);

        mockGetPreparationAttempts.mockRejectedValueOnce(new Error('No procedure found'));
        await expect(read()).resolves.toMatchObject({
          watermarkEventId: 42,
          parentSessionId: null,
          preparationAttempts: [],
        });
      });

      it('skips the watermark read when the session has no cloud_agent_session_id', async () => {
        // Remove the CA session ID and test that no watermark fetch happens.
        await db
          .update(cli_sessions_v2)
          .set({ cloud_agent_session_id: null })
          .where(eq(cli_sessions_v2.session_id, watermarkSessionId));

        fetchSessionMessagesPage.mockResolvedValueOnce({
          kiloSessionId: watermarkSessionId,
          history: { messages: [], nextCursor: null, omittedItemCount: 0 },
        });

        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const result = await caller.cliSessionsV2.getSessionMessagesPage({
          session_id: watermarkSessionId,
          limit: 50,
        });

        expect(mockGetSession).not.toHaveBeenCalled();
        expect(result).toEqual({
          kiloSessionId: watermarkSessionId,
          history: { messages: [], nextCursor: null, omittedItemCount: 0 },
          watermarkEventId: null,
          parentSessionId: null,
          preparationAttempts: [],
        });
      });

      it('skips live stream metadata on cursor pages for supported runtimes', async () => {
        fetchSessionMessagesPage.mockResolvedValueOnce({
          kiloSessionId: watermarkSessionId,
          history: { messages: [], nextCursor: null, omittedItemCount: 0 },
        });

        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const validCursor = btoa(
          JSON.stringify({ id: 'msg_user_01', time: 1761000000100 })
        ).replace(/=+$/, '');
        const result = await caller.cliSessionsV2.getSessionMessagesPage({
          session_id: watermarkSessionId,
          limit: 50,
          cursor: validCursor,
        });

        expect(createControlTokenForRequest).not.toHaveBeenCalled();
        expect(mockGetSession).not.toHaveBeenCalled();
        expect(mockGetPreparationAttempts).not.toHaveBeenCalled();
        expect(result).toMatchObject({ watermarkEventId: null, preparationAttempts: [] });
      });

      it('stops a content wait as soon as a non-null watermark appears', async () => {
        mockGetSession
          .mockResolvedValueOnce({ latestEventId: null })
          .mockResolvedValue({ latestEventId: 7 });
        const initialReadStarted = Promise.withResolvers<void>();
        fetchSessionMessagesPage.mockImplementation(async () => {
          initialReadStarted.resolve();
          return {
            kiloSessionId: watermarkSessionId,
            history: { messages: [], nextCursor: null, omittedItemCount: 0 },
          };
        });
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
        try {
          const pending = caller.cliSessionsV2.getSessionMessagesPage({
            session_id: watermarkSessionId,
            limit: 50,
            waitForContentMs: 8000,
          });
          await initialReadStarted.promise;
          await new Promise(resolve => setImmediate(resolve));
          await jest.advanceTimersByTimeAsync(SESSION_MESSAGES_WAIT_POLL_MS);
          const result = await pending;
          expect(result).toMatchObject({
            history: { messages: [], nextCursor: null, omittedItemCount: 0 },
            watermarkEventId: 7,
          });
          expect(fetchSessionMessagesPage).toHaveBeenCalledTimes(2);
        } finally {
          jest.useRealTimers();
        }
      });

      it('starts fetchSessionMessagesPage while getSession is still unresolved (concurrency proof)', async () => {
        // A deferred getSession proves the router starts the worker page fetch
        // concurrently with the watermark read instead of awaiting the
        // watermark round trip first.
        let resolveGetSession!: (value: { latestEventId: number }) => void;
        const getSessionPromise = new Promise<{ latestEventId: number }>(resolve => {
          resolveGetSession = resolve;
        });
        mockGetSession.mockReturnValue(getSessionPromise);

        let fetchPageCalled = false;
        fetchSessionMessagesPage.mockImplementationOnce(async () => {
          fetchPageCalled = true;
          return {
            kiloSessionId: watermarkSessionId,
            history: { messages: [], nextCursor: null, omittedItemCount: 0 },
          };
        });

        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const resultPromise = caller.cliSessionsV2.getSessionMessagesPage({
          session_id: watermarkSessionId,
          limit: 50,
        });

        // Wait until both operations have started. The watermark read stays
        // pending (its deferred promise is unresolved), so a serial
        // implementation would never call fetchSessionMessagesPage here.
        const deadline = Date.now() + 2000;
        while (
          (!fetchPageCalled || mockGetSession.mock.calls.length === 0) &&
          Date.now() < deadline
        ) {
          await new Promise(r => setTimeout(r, 5));
        }

        expect(mockGetSession).toHaveBeenCalledWith(cloudAgentSessionId);
        expect(fetchPageCalled).toBe(true);

        // Resolve the watermark read and confirm it is still merged into the
        // page response.
        resolveGetSession({ latestEventId: 99 });
        const result = await resultPromise;
        expect(result).toEqual({
          kiloSessionId: watermarkSessionId,
          history: { messages: [], nextCursor: null, omittedItemCount: 0 },
          watermarkEventId: 99,
          parentSessionId: null,
          preparationAttempts: [],
        });
      });

      it('maps a page failure to INTERNAL_SERVER_ERROR while the watermark read is still pending', async () => {
        // The page fetch rejects while the concurrent watermark read is still
        // in flight. The error contract must be unchanged, and the pending
        // watermark read must settle without becoming an unhandled rejection.
        let resolveGetSession!: (value: { latestEventId: number }) => void;
        mockGetSession.mockReturnValue(
          new Promise<{ latestEventId: number }>(resolve => {
            resolveGetSession = resolve;
          })
        );
        fetchSessionMessagesPage.mockRejectedValueOnce(new Error('worker down'));

        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const rejection = await caller.cliSessionsV2
          .getSessionMessagesPage({ session_id: watermarkSessionId, limit: 50 })
          .catch(err => err);

        expect(rejection).toBeInstanceOf(TRPCError);
        expect(rejection).toMatchObject({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to fetch session messages page',
        });

        // Let the still-pending watermark read settle cleanly.
        resolveGetSession({ latestEventId: 7 });
        await new Promise(r => setTimeout(r, 0));
      });
    });
  });

  describe('getSessionDiff', () => {
    const sessionId = 'ses_session_diff_test_1234';
    let fetchSessionDiff: jest.MockedFunction<typeof FetchSessionDiffType>;

    beforeEach(async () => {
      ({ fetchSessionDiff } = jest.requireMock('@/lib/session-ingest-client') as {
        fetchSessionDiff: jest.MockedFunction<typeof FetchSessionDiffType>;
      });
      fetchSessionDiff.mockReset();
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        kilo_user_id: regularUser.id,
        created_on_platform: 'cloud-agent',
      });
    });

    afterEach(async () => {
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
    });

    it('does not read the diff of a session owned by another user', async () => {
      const caller = await createCallerForRouter(testRouter, otherUser.id);

      await expect(caller.cliSessionsV2.getSessionDiff({ session_id: sessionId })).rejects.toThrow(
        'Session not found'
      );
      expect(fetchSessionDiff).not.toHaveBeenCalled();
    });

    it('maps stored files and the oversized outcome to typed results', async () => {
      const files = [
        {
          file: 'src/a.ts',
          patch: 'diff --git a/src/a.ts b/src/a.ts\n',
          additions: 1,
          deletions: 0,
        },
      ];
      fetchSessionDiff
        .mockResolvedValueOnce({ kind: 'value', files })
        .mockResolvedValueOnce({ kind: 'too_large', maximumBytes: 1 });
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(caller.cliSessionsV2.getSessionDiff({ session_id: sessionId })).resolves.toEqual(
        { kind: 'files', files }
      );
      await expect(caller.cliSessionsV2.getSessionDiff({ session_id: sessionId })).resolves.toEqual(
        { kind: 'too_large' }
      );
    });

    it('maps retryable and invalid stored diff outcomes to typed errors', async () => {
      fetchSessionDiff
        .mockResolvedValueOnce({ kind: 'retryable_failure' })
        .mockResolvedValueOnce({ kind: 'invalid_data' });
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.cliSessionsV2.getSessionDiff({ session_id: sessionId })
      ).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session diff temporarily unavailable',
      });
      await expect(
        caller.cliSessionsV2.getSessionDiff({ session_id: sessionId })
      ).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Session diff read failed: invalid_data',
      });
    });

    it('rejects a permanently missing stored diff as NOT_FOUND', async () => {
      fetchSessionDiff.mockResolvedValueOnce({ kind: 'missing' });
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.cliSessionsV2.getSessionDiff({ session_id: sessionId })
      ).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: 'Session diff not found',
      });
    });

    it('maps a budget expiry to the retryable SERVICE_UNAVAILABLE', async () => {
      fetchSessionDiff.mockRejectedValueOnce(new ServiceFetchTimeoutError(8000));
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.cliSessionsV2.getSessionDiff({ session_id: sessionId })
      ).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Failed to fetch session diff',
      });
    });
  });

  describe('runtime session deletion', () => {
    const sessionId = 'ses_runtime_delete_grouped_1234';
    const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
    let fetchSpy: jest.SpyInstance;

    beforeEach(async () => {
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        kilo_user_id: regularUser.id,
        cloud_agent_session_id: cloudAgentSessionId,
        created_on_platform: 'cloud-agent-web',
      });
      fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    });

    afterEach(async () => {
      fetchSpy.mockRestore();
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
    });

    it.each([
      [
        'reports unsuccessful deletion',
        () => mockDeleteCloudAgentSession.mockResolvedValueOnce({ success: false }),
      ],
      [
        'throws an operational failure',
        () => mockDeleteCloudAgentSession.mockRejectedValueOnce(new Error('Worker unavailable')),
      ],
      [
        'returns an untyped 404',
        () =>
          mockDeleteCloudAgentSession.mockRejectedValueOnce(
            Object.assign(new TRPCClientError('Worker route missing'), {
              data: { httpStatus: 404 },
            })
          ),
      ],
    ])('retains ownership for retry when Cloud Agent %s', async (_, failDeletion) => {
      failDeletion();
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(caller.cliSessionsV2.delete({ session_id: sessionId })).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Cloud Agent could not confirm session deletion',
      });

      expect(mockDeleteCloudAgentSession).toHaveBeenCalledWith(cloudAgentSessionId, sessionId);
      expect(fetchSpy).not.toHaveBeenCalledWith(
        `https://test-ingest.example.com/api/session/${encodeURIComponent(sessionId)}`,
        expect.objectContaining({ method: 'DELETE' })
      );
      expect(jest.mocked(captureException)).toHaveBeenCalled();
    });

    it('retries deletion without removing ownership while bot revocation is pending', async () => {
      const message = 'bot_runtime_revocation_pending';
      mockDeleteCloudAgentSession.mockRejectedValueOnce(
        Object.assign(new TRPCClientError(message), {
          data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 },
        })
      );
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const input = { session_id: sessionId };
      const ingestUrl = `https://test-ingest.example.com/api/session/${encodeURIComponent(sessionId)}`;

      await expect(caller.cliSessionsV2.delete(input)).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message,
      });
      expect(fetchSpy).not.toHaveBeenCalledWith(
        ingestUrl,
        expect.objectContaining({ method: 'DELETE' })
      );

      await expect(caller.cliSessionsV2.delete(input)).resolves.toEqual({
        success: true,
        session_id: sessionId,
        cleanup: 'complete',
      });
      expect(fetchSpy).toHaveBeenCalledWith(
        ingestUrl,
        expect.objectContaining({ method: 'DELETE' })
      );
    });

    it('preserves committed ingest deletion with pending cleanup', async () => {
      await db
        .update(cli_sessions_v2)
        .set({ cloud_agent_session_id: null })
        .where(eq(cli_sessions_v2.session_id, sessionId));
      fetchSpy.mockResolvedValueOnce(
        Response.json({ success: true, cleanup: 'pending' }, { status: 202 })
      );
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await expect(caller.cliSessionsV2.delete({ session_id: sessionId })).resolves.toEqual({
        success: true,
        session_id: sessionId,
        cleanup: 'pending',
      });
    });

    it.each([false, true])(
      'checks root absence after a worker refusal (removed: %s)',
      async removed => {
        await db
          .update(cli_sessions_v2)
          .set({ cloud_agent_session_id: null })
          .where(eq(cli_sessions_v2.session_id, sessionId));
        fetchSpy.mockImplementationOnce(async () => {
          if (removed)
            await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
          return Response.json({ success: false, error: 'session_not_found' }, { status: 404 });
        });
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const result = caller.cliSessionsV2.delete({ session_id: sessionId });
        if (removed) {
          await expect(result).resolves.toEqual({
            success: true,
            session_id: sessionId,
            cleanup: 'pending',
          });
        } else {
          await expect(result).rejects.toMatchObject({ code: 'NOT_FOUND' });
        }
      }
    );

    it.each([false, true])(
      'rejects a scoped retry without an owner-bound retirement (another owner: %s)',
      async foreign => {
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
        const other = foreign ? await insertTestUser() : null;
        if (other) {
          await db.insert(cli_session_retirements).values({
            kilo_user_id: other.id,
            session_id: sessionId,
            erase_root_session_id: sessionId,
          });
        }
        try {
          fetchSpy.mockResolvedValueOnce(
            Response.json({ success: false, error: 'session_not_found' }, { status: 404 })
          );
          await jest.mocked(sessionIngestUserCredential).withImplementation(
            async () => ({ token: 'scoped-fixture' }),
            async () => {
              const caller = await createCallerForRouter(testRouter, regularUser.id);
              await expect(
                caller.cliSessionsV2.delete({ session_id: sessionId })
              ).rejects.toMatchObject({ code: 'NOT_FOUND' });
            }
          );
          expect(fetchSpy).not.toHaveBeenCalled();
        } finally {
          if (other)
            await db
              .delete(cli_session_retirements)
              .where(
                and(
                  eq(cli_session_retirements.kilo_user_id, other.id),
                  eq(cli_session_retirements.session_id, sessionId)
                )
              );
        }
      }
    );

    it.each([false, true])(
      'delegates a retry for an owned retired root (scoped: %s)',
      async scoped => {
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
        const owner = and(
          eq(cli_session_retirements.kilo_user_id, regularUser.id),
          eq(cli_session_retirements.session_id, sessionId)
        );
        await db.insert(cli_session_retirements).values({
          kilo_user_id: regularUser.id,
          session_id: sessionId,
          erase_root_session_id: sessionId,
        });
        try {
          fetchSpy.mockResolvedValueOnce(
            Response.json({ success: true, cleanup: 'pending' }, { status: 202 })
          );
          await jest.mocked(sessionIngestUserCredential).withImplementation(
            async () => (scoped ? { token: 'scoped-fixture' } : regularUser.id),
            async () => {
              const caller = await createCallerForRouter(testRouter, regularUser.id);
              await expect(caller.cliSessionsV2.delete({ session_id: sessionId })).resolves.toEqual(
                { success: true, session_id: sessionId, cleanup: 'pending' }
              );
            }
          );
        } finally {
          await db.delete(cli_session_retirements).where(owner);
        }
      }
    );

    it('continues idempotent ownership cleanup after a typed runtime NOT_FOUND', async () => {
      const error = new TRPCClientError('Runtime session not found', {
        result: {
          error: {
            code: -32004,
            message: 'Runtime session not found',
            data: { code: 'NOT_FOUND', httpStatus: 404 },
          },
        },
      });
      mockDeleteCloudAgentSession.mockRejectedValueOnce(error);
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(caller.cliSessionsV2.delete({ session_id: sessionId })).resolves.toEqual({
        success: true,
        session_id: sessionId,
        cleanup: 'complete',
      });

      expect(mockDeleteCloudAgentSession).toHaveBeenCalledWith(cloudAgentSessionId, sessionId);
      expect(fetchSpy).toHaveBeenCalledWith(
        `https://test-ingest.example.com/api/session/${encodeURIComponent(sessionId)}`,
        expect.objectContaining({ method: 'DELETE' })
      );
    });

    it('forwards the worker workspace conflict so the client can cascade', async () => {
      // The ingest client maps the worker's 409 to `CONFLICT` carrying the
      // worker's error token. The app reads both to delete the workspace next,
      // so this hop must not replace them with a generic failure.
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'workspace_requires_root_session' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        })
      );
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(caller.cliSessionsV2.delete({ session_id: sessionId })).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'workspace_requires_root_session',
      });
    });

    it('maps an ingest delete budget expiry to the retryable answer', async () => {
      // The ingest delete is the last hop of a mutation the caller already
      // completed. A worker that never answers must read as retryable upstream,
      // not as an internal defect. `fetchWithinBudget` rejects with this error
      // when the hop outlives `CONTROL_PLANE_UPSTREAM_BUDGET_MS`.
      fetchSpy.mockRejectedValueOnce(new ServiceFetchTimeoutError(8000));
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(caller.cliSessionsV2.delete({ session_id: sessionId })).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Failed to delete session',
      });
    });

    it('deletes a legacy agent session through ingest without a runtime call', async () => {
      await db
        .update(cli_sessions_v2)
        .set({ cloud_agent_session_id: 'agent_12345678-1234-4234-9234-123456789abc' })
        .where(eq(cli_sessions_v2.session_id, sessionId));
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(caller.cliSessionsV2.delete({ session_id: sessionId })).resolves.toEqual({
        success: true,
        session_id: sessionId,
        cleanup: 'complete',
      });

      expect(mockDeleteCloudAgentSession).not.toHaveBeenCalled();
      expect(fetchSpy).toHaveBeenCalledWith(
        `https://test-ingest.example.com/api/session/${encodeURIComponent(sessionId)}`,
        expect.objectContaining({ method: 'DELETE' })
      );
    });
  });

  describe('session authorization', () => {
    const organizationSessionId = 'ses_read_auth_org_1234';
    const cloudAgentSessionId = 'cloud-agent-read-auth-org-1234';

    async function removeCreatorMembership() {
      await db
        .delete(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, testOrganization.id),
            eq(organization_memberships.kilo_user_id, regularUser.id)
          )
        );
    }

    beforeEach(async () => {
      await db.insert(organization_memberships).values({
        organization_id: testOrganization.id,
        kilo_user_id: regularUser.id,
        role: 'member',
      });
      await db.insert(cli_sessions_v2).values({
        session_id: organizationSessionId,
        cloud_agent_session_id: cloudAgentSessionId,
        kilo_user_id: regularUser.id,
        organization_id: testOrganization.id,
        created_on_platform: 'cloud-agent',
      });
    });

    afterEach(async () => {
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, organizationSessionId));
      await removeCreatorMembership();
    });

    function signedCaller(organizationId = testOrganization.id) {
      return cliSessionsV2Router.createCaller({
        user: regularUser,
        userBearerFamily: 'uts',
        signedOrganizationId: organizationId,
      });
    }

    it('refuses unguarded and organization worktree deletes before forwarding a UTS bearer', async () => {
      const caller = cliSessionsV2Router.createCaller({
        user: regularUser,
        userBearerFamily: 'uts',
        userBearerClientId: 'kilo-mobile',
      });
      const worktreeId = `worktree_${crypto.randomUUID()}` as const;
      const guarded = { worktreeId, onlyIfSoleSessionId: 'ses_12345678901234567890123456' };
      const forbidden = { code: 'FORBIDDEN' };
      jest.mocked(createControlTokenForRequest).mockClear();
      await expect(
        caller.deleteWorktree({ worktreeId, organizationId: null })
      ).rejects.toMatchObject(forbidden);
      await expect(
        caller.deleteWorktree({ ...guarded, organizationId: testOrganization.id })
      ).rejects.toMatchObject(forbidden);
      await expect(
        signedCaller().deleteWorktree({ ...guarded, organizationId: null })
      ).rejects.toMatchObject(forbidden);
      expect(createControlTokenForRequest).not.toHaveBeenCalled();
    });

    it('binds stored-session reads and writes to the organization the credential signs', async () => {
      const personalSessionId = 'ses_signed_scope_personal';
      await db.insert(cli_sessions_v2).values({
        session_id: personalSessionId,
        kilo_user_id: regularUser.id,
        created_on_platform: 'cloud-agent',
      });
      try {
        const caller = signedCaller();
        await expect(caller.get({ session_id: organizationSessionId })).resolves.toMatchObject({
          organization_id: testOrganization.id,
        });
        await expect(
          signedCaller(crypto.randomUUID()).get({ session_id: organizationSessionId })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });

        const input = { session_id: personalSessionId };
        const refusal = {
          code: 'FORBIDDEN',
          message: 'Organization does not match the credential',
        };
        await expect(caller.get(input)).rejects.toMatchObject(refusal);
        await expect(caller.getWithRuntimeState(input)).rejects.toMatchObject(refusal);
        await expect(caller.rename({ ...input, title: 'Wrong tenant' })).rejects.toMatchObject(
          refusal
        );
        await expect(caller.share(input)).rejects.toMatchObject(refusal);
        await expect(caller.delete(input)).rejects.toMatchObject(refusal);
      } finally {
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, personalSessionId));
      }
    });

    it.each(['uts', undefined] as const)(
      'pins lists, search and recent repositories to the signed organization (bearer family %s)',
      async userBearerFamily => {
        const title = 'signed-tenant-search';
        const gitUrl = 'https://github.com/test/signed-tenant';
        const updatedSince = '2026-01-01T00:00:00.000Z';
        await db
          .update(cli_sessions_v2)
          .set({ title, git_url: gitUrl })
          .where(eq(cli_sessions_v2.session_id, organizationSessionId));
        const caller = cliSessionsV2Router.createCaller({
          user: regularUser,
          userBearerFamily,
          signedOrganizationId: testOrganization.id,
        });
        const listed = await caller.list({});
        expect(listed.cliSessions.map(row => row.session_id)).toEqual([organizationSessionId]);
        const searched = await caller.search({ search_string: title });
        expect(searched.results.map(row => row.session_id)).toEqual([organizationSessionId]);
        const recent = await caller.recentRepositories({ updatedSince });
        expect(recent.repositories.map(row => row.gitUrl)).toEqual([gitUrl]);
        await expect(caller.list({ organizationId: testOrganization.id })).resolves.toEqual(listed);
        await expect(
          caller.search({ search_string: title, organizationId: testOrganization.id })
        ).resolves.toEqual(searched);
        await expect(
          caller.recentRepositories({ updatedSince, organizationId: testOrganization.id })
        ).resolves.toEqual(recent);

        for (const organizationId of [null, crypto.randomUUID()]) {
          await expect(caller.list({ organizationId })).rejects.toMatchObject({
            code: 'FORBIDDEN',
          });
          await expect(
            caller.search({ search_string: title, organizationId })
          ).rejects.toMatchObject({ code: 'FORBIDDEN' });
          await expect(
            caller.recentRepositories({ updatedSince, organizationId })
          ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        }
      }
    );

    it.each([{ userBearerFamily: 'uts' }, { utsPersonalScopeOnly: true }] as const)(
      'limits unbound UTS and personal delegated callers to personal history: %j',
      async authority => {
        const personalId = 'ses_history_scope_personal';
        const title = 'personal-tenant-search';
        const gitUrl = 'https://github.com/test/personal-tenant';
        const updatedSince = '2026-01-01T00:00:00.000Z';
        const organizationId = testOrganization.id;
        await db.insert(cli_sessions_v2).values({
          session_id: personalId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
          title,
          git_url: gitUrl,
        });
        try {
          await db
            .update(cli_sessions_v2)
            .set({ title, git_url: 'https://github.com/test/org-tenant' })
            .where(eq(cli_sessions_v2.session_id, organizationSessionId));
          const caller = cliSessionsV2Router.createCaller({ user: regularUser, ...authority });
          expect((await caller.list({})).cliSessions.map(row => row.session_id)).toContain(
            personalId
          );
          expect(
            (await caller.search({ search_string: title })).results.map(row => row.session_id)
          ).toEqual([personalId]);
          expect(
            (await caller.recentRepositories({ updatedSince })).repositories.map(row => row.gitUrl)
          ).not.toContain('https://github.com/test/org-tenant');
          await expect(caller.get({ session_id: organizationSessionId })).rejects.toMatchObject({
            code: 'FORBIDDEN',
          });
          await expect(caller.list({ organizationId })).rejects.toMatchObject({
            code: 'FORBIDDEN',
          });
        } finally {
          await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, personalId));
        }
      }
    );

    it('isolates CLI session list, messages and diff by signed tenant', async () => {
      const [otherOrg] = await db
        .insert(organizations)
        .values({ name: 'Other CLI Session Tenant', created_by_kilo_user_id: regularUser.id })
        .returning();
      const personalSessionId = 'ses_cli_signed_personal';
      const otherOrgSessionId = 'ses_cli_signed_other_org';
      const { fetchSessionDiff } = jest.requireMock('@/lib/session-ingest-client') as {
        fetchSessionDiff: jest.MockedFunction<typeof FetchSessionDiffType>;
      };
      const fetchSpy = jest.spyOn(global, 'fetch');
      try {
        await db.insert(organization_memberships).values({
          organization_id: otherOrg.id,
          kilo_user_id: regularUser.id,
          role: 'member',
        });
        await db.insert(cli_sessions_v2).values([
          {
            session_id: personalSessionId,
            kilo_user_id: regularUser.id,
            created_on_platform: 'cloud-agent',
          },
          {
            session_id: otherOrgSessionId,
            kilo_user_id: regularUser.id,
            organization_id: otherOrg.id,
            created_on_platform: 'cloud-agent',
          },
        ]);

        const signed = signedCaller();
        const personal = cliSessionsV2Router.createCaller({
          user: regularUser,
          userBearerFamily: 'uts',
        });

        for (const [caller, ownSessionId, deniedSessions, deniedOrgs] of [
          [
            signed,
            organizationSessionId,
            [otherOrgSessionId, personalSessionId],
            [otherOrg.id, null],
          ],
          [
            personal,
            personalSessionId,
            [organizationSessionId, otherOrgSessionId],
            [testOrganization.id, otherOrg.id],
          ],
        ] as const) {
          expect((await caller.list({})).cliSessions.map(row => row.session_id)).toEqual([
            ownSessionId,
          ]);
          const snapshot = {
            info: { id: ownSessionId },
            messages: [{ info: { id: 'msg_1', role: 'user' }, parts: [] }],
          };
          fetchSpy.mockResolvedValueOnce(Response.json(snapshot));
          fetchSessionDiff.mockResolvedValueOnce({ kind: 'value', files: [] });
          await expect(caller.getSessionMessages({ session_id: ownSessionId })).resolves.toEqual(
            snapshot
          );
          await expect(caller.getSessionDiff({ session_id: ownSessionId })).resolves.toEqual({
            kind: 'files',
            files: [],
          });
          for (const organizationId of deniedOrgs) {
            await expect(caller.list({ organizationId })).rejects.toMatchObject({
              code: 'FORBIDDEN',
            });
          }
          for (const session_id of deniedSessions) {
            await expect(caller.getSessionMessages({ session_id })).rejects.toMatchObject({
              code: 'FORBIDDEN',
            });
            await expect(caller.getSessionDiff({ session_id })).rejects.toMatchObject({
              code: 'FORBIDDEN',
            });
          }
        }
      } finally {
        fetchSpy.mockRestore();
        fetchSessionDiff.mockReset();
        await db
          .delete(cli_sessions_v2)
          .where(inArray(cli_sessions_v2.session_id, [personalSessionId, otherOrgSessionId]));
        await db
          .delete(organization_memberships)
          .where(eq(organization_memberships.organization_id, otherOrg.id));
        await db.delete(organizations).where(eq(organizations.id, otherOrg.id));
      }
    });

    it('refuses cross-tenant worktree reads and writes before choosing a workspace', async () => {
      const caller = signedCaller();
      const worktreeId = 'worktree_12345678-1234-4234-9234-123456789abc' as const;
      const refusal = { code: 'FORBIDDEN', message: 'Organization does not match the credential' };
      for (const organizationId of [null, crypto.randomUUID()]) {
        const scope = { organizationId, worktreeId };
        const details = { organizationId, worktreeIds: [worktreeId] };
        await expect(caller.worktreeDetails(details)).rejects.toMatchObject(refusal);
        await expect(caller.worktreeParent(scope)).rejects.toMatchObject(refusal);
        await expect(caller.listWorkspaces({ organizationId })).rejects.toMatchObject(refusal);
        await expect(caller.workspaceSummaries(details)).rejects.toMatchObject(refusal);
        await expect(caller.workspaceChats(scope)).rejects.toMatchObject(refusal);
        await expect(
          caller.renameWorktree({ ...scope, name: 'Wrong tenant' })
        ).rejects.toMatchObject(refusal);
        await expect(caller.deleteWorktree(scope)).rejects.toMatchObject(refusal);
      }
    });

    it('list omits organization sessions after their creator loses membership', async () => {
      const personalSessionId = 'ses_read_auth_personal_1234';
      await db.insert(cli_sessions_v2).values({
        session_id: personalSessionId,
        kilo_user_id: regularUser.id,
        created_on_platform: 'cloud-agent',
      });

      try {
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const beforeRemoval = await caller.cliSessionsV2.list({});
        expect(beforeRemoval.cliSessions.map(session => session.session_id)).toEqual(
          expect.arrayContaining([organizationSessionId, personalSessionId])
        );

        await removeCreatorMembership();

        const afterRemoval = await caller.cliSessionsV2.list({});
        expect(afterRemoval.cliSessions.map(session => session.session_id)).toContain(
          personalSessionId
        );
        expect(afterRemoval.cliSessions.map(session => session.session_id)).not.toContain(
          organizationSessionId
        );
      } finally {
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, personalSessionId));
      }
    });

    it('omits soft-deleted organizations in listings and hides their worktrees', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      try {
        await db
          .update(organizations)
          .set({ deleted_at: new Date().toISOString() })
          .where(eq(organizations.id, testOrganization.id));

        const result = await caller.cliSessionsV2.list({});
        expect(result.cliSessions.map(session => session.session_id)).not.toContain(
          organizationSessionId
        );

        const scoped = signedCaller();
        const organizationId = testOrganization.id;
        const worktreeId = 'worktree_12345678-1234-4234-9234-123456789abc' as const;
        await expect(
          scoped.worktreeDetails({ organizationId, worktreeIds: [worktreeId] })
        ).resolves.toEqual({ worktrees: {} });
        await expect(
          scoped.renameWorktree({ organizationId, worktreeId, name: 'Unavailable workspace' })
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      } finally {
        await db
          .update(organizations)
          .set({ deleted_at: null })
          .where(eq(organizations.id, testOrganization.id));
      }
    });

    describe('platform-admin view without organization membership', () => {
      const adminOrganizationSessionId = 'ses_read_auth_admin_1234';
      const adminPersonalSessionId = 'ses_read_auth_admin_personal_1234';
      const adminOrganizationGitUrl = 'https://github.com/kilo/admin-organization-repository';
      const searchTitle = 'admin-cross-org-search';
      const updatedSince = '2026-01-01T00:00:00.000Z';

      beforeEach(async () => {
        await db.insert(cli_sessions_v2).values([
          {
            session_id: adminOrganizationSessionId,
            kilo_user_id: adminUser.id,
            organization_id: testOrganization.id,
            created_on_platform: 'cloud-agent',
            title: searchTitle,
            git_url: adminOrganizationGitUrl,
          },
          {
            session_id: adminPersonalSessionId,
            kilo_user_id: adminUser.id,
            created_on_platform: 'cloud-agent',
            title: searchTitle,
          },
        ]);
        // Another member's session in the same organization.
        await db
          .update(cli_sessions_v2)
          .set({ title: searchTitle })
          .where(eq(cli_sessions_v2.session_id, organizationSessionId));
      });

      afterEach(async () => {
        await db
          .delete(cli_sessions_v2)
          .where(
            inArray(cli_sessions_v2.session_id, [
              adminOrganizationSessionId,
              adminPersonalSessionId,
            ])
          );
      });

      function expectOrdinaryRows(sessionIds: string[]) {
        expect(sessionIds).toContain(adminPersonalSessionId);
        expect(sessionIds).not.toContain(adminOrganizationSessionId);
        expect(sessionIds).not.toContain(organizationSessionId);
      }

      async function expectOrdinaryDefaultView(caller: RouterCaller<typeof testRouter>) {
        const listed = await caller.cliSessionsV2.list({});
        expectOrdinaryRows(listed.cliSessions.map(session => session.session_id));

        const searched = await caller.cliSessionsV2.search({ search_string: searchTitle });
        expect(searched.results.map(session => session.session_id)).toEqual([
          adminPersonalSessionId,
        ]);

        const recent = await caller.cliSessionsV2.recentRepositories({ updatedSince });
        expect(recent.repositories.map(repository => repository.gitUrl)).not.toContain(
          adminOrganizationGitUrl
        );
      }

      it('keeps the membership predicate for a bearer caller', async () => {
        await expectOrdinaryDefaultView(
          await createBearerCallerForRouter(testRouter, adminUser.id)
        );
      });

      it('serves the ordinary default view to an off-network browser session without a proof', async () => {
        await withEnforcedAdminNetwork(() =>
          withAdminStepUpEnabled(async () => {
            const caller = await createSessionCallerForRouter(testRouter, adminUser.id, {
              headers: OFF_NETWORK_ADDRESS,
            });
            await expectOrdinaryDefaultView(caller);
          })
        );
      });

      it('serves the same ordinary default view with support access on', async () => {
        await expectOrdinaryDefaultView(
          await createSessionCallerForRouter(testRouter, adminUser.id)
        );
      });

      it('refuses an explicit organization view from an off-network browser session', async () => {
        await withEnforcedAdminNetwork(async () => {
          const caller = await createSessionCallerForRouter(testRouter, adminUser.id, {
            headers: OFF_NETWORK_ADDRESS,
          });
          const refusal = {
            code: 'FORBIDDEN',
            message: expect.stringContaining('Cloudflare WARP'),
          };
          const organizationId = testOrganization.id;

          await expect(caller.cliSessionsV2.list({ organizationId })).rejects.toMatchObject(
            refusal
          );
          await expect(
            caller.cliSessionsV2.search({ search_string: searchTitle, organizationId })
          ).rejects.toMatchObject(refusal);
          await expect(
            caller.cliSessionsV2.recentRepositories({ updatedSince, organizationId })
          ).rejects.toMatchObject(refusal);
        });
      });

      it('refuses an explicit organization view without a support grant', async () => {
        await withAdminStepUpEnabled(async () => {
          const caller = await createSessionCallerForRouter(testRouter, adminUser.id);
          await expect(
            caller.cliSessionsV2.list({ organizationId: testOrganization.id })
          ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        });
      });

      it('refuses an explicit organization view from a bearer caller', async () => {
        const caller = await createBearerCallerForRouter(testRouter, adminUser.id);

        await expect(
          caller.cliSessionsV2.list({ organizationId: testOrganization.id })
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          cause: expect.objectContaining({ code: 'BEARER_NOT_ALLOWED' }),
        });
      });
    });

    it('rejects a search row offset beyond the bounded page window', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await expect(
        caller.cliSessionsV2.search({ search_string: 'bounded', cursor: 1_000_000 })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('search omits organization sessions after their creator loses membership', async () => {
      await db
        .update(cli_sessions_v2)
        .set({ title: 'removed-member-search-result' })
        .where(eq(cli_sessions_v2.session_id, organizationSessionId));
      await removeCreatorMembership();

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({
        search_string: 'removed-member-search-result',
      });

      expect(result.results).toEqual([]);
    });

    it('recentRepositories omits organization sessions after their creator loses membership', async () => {
      const personalSessionId = 'ses_recent_repo_personal_1234';
      const personalGitUrl = 'https://github.com/kilo/personal-repository';
      const organizationGitUrl = 'https://github.com/kilo/organization-repository';
      await db
        .update(cli_sessions_v2)
        .set({ git_url: organizationGitUrl })
        .where(eq(cli_sessions_v2.session_id, organizationSessionId));
      await db.insert(cli_sessions_v2).values({
        session_id: personalSessionId,
        kilo_user_id: regularUser.id,
        created_on_platform: 'cloud-agent',
        git_url: personalGitUrl,
      });

      try {
        await removeCreatorMembership();

        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const result = await caller.cliSessionsV2.recentRepositories({
          updatedSince: '2026-01-01T00:00:00.000Z',
        });
        const gitUrls = result.repositories.map(repository => repository.gitUrl);

        expect(gitUrls).toContain(personalGitUrl);
        expect(gitUrls).not.toContain(organizationGitUrl);
      } finally {
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, personalSessionId));
      }
    });

    it('delete rejects an organization session before cleanup after its creator loses membership', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      try {
        await removeCreatorMembership();

        const caller = await createCallerForRouter(testRouter, regularUser.id);
        await expect(
          caller.cliSessionsV2.delete({ session_id: organizationSessionId })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('rename permits a current organization member', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.rename({
        session_id: organizationSessionId,
        title: 'renamed by current member',
      });

      expect(result.title).toBe('renamed by current member');
    });

    it('rename always overwrites the title, whether it is still the creation placeholder or an existing (e.g. agent-generated) title', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      // Session starts with title NULL (the creation placeholder) — rename must succeed.
      const [beforeAnyTitle] = await db
        .select({ title: cli_sessions_v2.title })
        .from(cli_sessions_v2)
        .where(eq(cli_sessions_v2.session_id, organizationSessionId));
      expect(beforeAnyTitle?.title).toBeNull();

      const firstRename = await caller.cliSessionsV2.rename({
        session_id: organizationSessionId,
        title: 'agent-generated title',
      });
      expect(firstRename.title).toBe('agent-generated title');

      // A subsequent user rename must overwrite an already non-null (agent-generated) title too.
      const secondRename = await caller.cliSessionsV2.rename({
        session_id: organizationSessionId,
        title: 'user renamed title',
      });
      expect(secondRename.title).toBe('user renamed title');

      const [persisted] = await db
        .select({ title: cli_sessions_v2.title })
        .from(cli_sessions_v2)
        .where(eq(cli_sessions_v2.session_id, organizationSessionId));
      expect(persisted?.title).toBe('user renamed title');
    });

    it('rename accepts the shared maximum title length and rejects one character more', async () => {
      expect(SESSION_TITLE_MAX_LENGTH).toBe(200);

      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.cliSessionsV2.rename({
          session_id: organizationSessionId,
          title: 'x'.repeat(200),
        })
      ).resolves.toEqual({ title: 'x'.repeat(200) });

      await expect(
        caller.cliSessionsV2.rename({
          session_id: organizationSessionId,
          title: 'x'.repeat(201),
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('rename rejects an organization session after its creator loses membership', async () => {
      const originalTitle = 'organization session title';
      await db
        .update(cli_sessions_v2)
        .set({ title: originalTitle })
        .where(eq(cli_sessions_v2.session_id, organizationSessionId));
      await removeCreatorMembership();

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await expect(
        caller.cliSessionsV2.rename({
          session_id: organizationSessionId,
          title: 'renamed after removal',
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

      const [session] = await db
        .select({ title: cli_sessions_v2.title })
        .from(cli_sessions_v2)
        .where(eq(cli_sessions_v2.session_id, organizationSessionId));
      expect(session?.title).toBe(originalTitle);
    });

    it('share rejects an organization session before publishing after its creator loses membership', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ success: true, share_token: 'test.share.token' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      try {
        await removeCreatorMembership();

        const caller = await createCallerForRouter(testRouter, regularUser.id);
        await expect(
          caller.cliSessionsV2.share({ session_id: organizationSessionId })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('get rejects an organization session after its creator loses membership', async () => {
      await removeCreatorMembership();

      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.cliSessionsV2.get({ session_id: organizationSessionId })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });

    it('get answers a spent mobile budget retryably instead of reading the session', async () => {
      // The mobile procedure budget must not be consumed by this read: the
      // caller sees a retryable answer instead of an opaque internal error.
      const caller = await createCallerForRouter(testRouter, regularUser.id, {
        controlPlaneStartedAt: performance.now() - 9_900,
      });

      await expect(
        caller.cliSessionsV2.get({ session_id: organizationSessionId })
      ).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session details took too long to load. Try again.',
      });
    });

    it('get distinguishes a session owned by another account from one that does not exist', async () => {
      // The session exists (created for regularUser in beforeEach) but the
      // caller is a different signed-in account: an access denial, not a
      // missing row. The session-resume gate and the mobile session route
      // render these two denials with different copy, so the lookup must say
      // which one happened.
      const caller = await createCallerForRouter(testRouter, otherUser.id);

      await expect(
        caller.cliSessionsV2.get({ session_id: organizationSessionId })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

      await expect(
        caller.cliSessionsV2.get({ session_id: 'ses_never_ingested_unknown_id' })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('get returns the owner row when the same session_id exists for two accounts', async () => {
      // `cli_sessions_v2`'s primary key is `(session_id, kilo_user_id)`, so a
      // lookup on `session_id` alone can match more than one row. The owner's
      // row must win even when the other account's row is the one the lookup
      // reads first — a first-row lookup denied the owner their own session.
      // The colliding account's id sorts before every other test user's, so it
      // is the row a plain `limit(1)` returns, whichever plan the database
      // picks.
      const collidingUserId = '0000-cli-sessions-v2-collision';
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, organizationSessionId));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, collidingUserId));
      await insertTestUser({
        id: collidingUserId,
        google_user_email: 'cli-sessions-v2-collision@example.com',
        google_user_name: 'CLI Sessions V2 Collision User',
      });
      await db.insert(cli_sessions_v2).values([
        {
          session_id: organizationSessionId,
          kilo_user_id: collidingUserId,
          created_on_platform: 'cloud-agent',
        },
        {
          session_id: organizationSessionId,
          kilo_user_id: regularUser.id,
          organization_id: testOrganization.id,
          created_on_platform: 'cloud-agent',
        },
      ]);

      try {
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const session = await caller.cliSessionsV2.get({ session_id: organizationSessionId });

        expect(session.kilo_user_id).toBe(regularUser.id);
      } finally {
        await db
          .delete(cli_sessions_v2)
          .where(eq(cli_sessions_v2.session_id, organizationSessionId));
        await db.delete(kilocode_users).where(eq(kilocode_users.id, collidingUserId));
      }
    });

    it('getByCloudAgentSessionId accepts a stored cloud-agent session id at the 256-character boundary', async () => {
      const sessionId = 'ses_read_auth_long_cloud_agent_id';
      const longId = 'stored-id-'.repeat(28).slice(0, 256);
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        cloud_agent_session_id: longId,
        kilo_user_id: regularUser.id,
        created_on_platform: 'cloud-agent',
      });

      try {
        const caller = await createCallerForRouter(testRouter, regularUser.id);

        await expect(
          caller.cliSessionsV2.getByCloudAgentSessionId({ cloud_agent_session_id: longId })
        ).resolves.toMatchObject({ session_id: sessionId, cloud_agent_session_id: longId });
      } finally {
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
      }
    });

    it('getByCloudAgentSessionId rejects an organization session after its creator loses membership', async () => {
      await removeCreatorMembership();

      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.cliSessionsV2.getByCloudAgentSessionId({
          cloud_agent_session_id: cloudAgentSessionId,
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });

    it('getSessionMessages rejects an organization session before fetching messages after its creator loses membership', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ info: {}, messages: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      try {
        await removeCreatorMembership();

        const caller = await createCallerForRouter(testRouter, regularUser.id);

        await expect(
          caller.cliSessionsV2.getSessionMessages({
            session_id: organizationSessionId,
          })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('getResumeTarget selects only the identity and tenant columns and returns only the target ids', async () => {
      expect(Object.keys(resumeTargetSessionFields)).toEqual([
        'session_id',
        'kilo_user_id',
        'organization_id',
        'cloud_agent_session_id',
      ]);

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const target = await caller.cliSessionsV2.getResumeTarget({
        session_id: organizationSessionId,
      });

      expect(target).toEqual({
        session_id: organizationSessionId,
        organization_id: testOrganization.id,
      });
      expect(Object.keys(target).sort()).toEqual(['organization_id', 'session_id']);
    });

    it('getResumeTarget preserves NOT_FOUND, UNAUTHORIZED and tenant refusals', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await expect(
        caller.cliSessionsV2.getResumeTarget({ session_id: 'ses_never_ingested_unknown_id' })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });

      const otherCaller = await createCallerForRouter(testRouter, otherUser.id);
      await expect(
        otherCaller.cliSessionsV2.getResumeTarget({ session_id: organizationSessionId })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

      const wrongTenant = cliSessionsV2Router.createCaller({
        user: regularUser,
        userBearerFamily: 'uts',
        signedOrganizationId: crypto.randomUUID(),
      });
      await expect(
        wrongTenant.getResumeTarget({ session_id: organizationSessionId })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('getResumeTarget resolves an owned hosted summary without a legacy row', async () => {
      const hostedSessionId = 'ses_hosted_resume_target_1234';
      const organizationId = testOrganization.id;
      const configured = jest.mocked(sessionSyncSummaries.hostedSummariesConfigured);
      configured.mockReturnValueOnce(true);
      const lookup = jest.mocked(sessionSyncSummaries.lookupHostedSessionSummary);
      lookup.mockResolvedValueOnce({
        ok: true,
        value: {
          sessionID: hostedSessionId,
          tenant: { type: 'organization', id: organizationId },
          title: null,
          status: null,
          statusUpdatedAt: null,
          createdAt: 0,
          updatedAt: 0,
          lastActivityAt: 0,
          cloudAgentSessionId: 'workspace_hosted_resume_target',
          createdOnPlatform: 'cloud-agent',
        },
      });

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await expect(
        caller.cliSessionsV2.getResumeTarget({ session_id: hostedSessionId })
      ).resolves.toEqual({
        session_id: hostedSessionId,
        organization_id: organizationId,
      });
      expect(lookup).toHaveBeenCalledWith(
        { userId: regularUser.id, organizationId: null },
        { sessionId: hostedSessionId }
      );
    });

    it('getPreviewStatus selects only the narrow preview columns and returns only five fields', async () => {
      expect(Object.keys(previewStatusSessionFields)).toEqual([
        'session_id',
        'kilo_user_id',
        'organization_id',
        'cloud_agent_session_id',
        'status',
        'status_updated_at',
        'last_activity_at',
        'updated_at',
        'total_cost_microdollars',
      ]);
      const statusUpdatedAt = '2026-07-01T00:00:01.000Z';
      const lastActivityAt = '2026-07-01T00:00:02.000Z';
      const updatedAt = '2026-07-01T00:00:03.000Z';
      await db
        .update(cli_sessions_v2)
        .set({
          status: 'running',
          status_updated_at: statusUpdatedAt,
          last_activity_at: lastActivityAt,
          updated_at: updatedAt,
          total_cost_microdollars: 4200,
        })
        .where(eq(cli_sessions_v2.session_id, organizationSessionId));

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const preview = await caller.cliSessionsV2.getPreviewStatus({
        session_id: organizationSessionId,
      });
      const [stored] = await db
        .select(previewStatusSessionFields)
        .from(cli_sessions_v2)
        .where(eq(cli_sessions_v2.session_id, organizationSessionId));

      expect(preview).toEqual({
        status: 'running',
        status_updated_at: stored.status_updated_at,
        last_activity_at: stored.last_activity_at,
        updated_at: stored.updated_at,
        total_cost_microdollars: 4200,
      });
      expect(preview.status_updated_at).not.toBeNull();
      expect(preview.last_activity_at).not.toBeNull();
      expect(Object.keys(preview).sort()).toEqual([
        'last_activity_at',
        'status',
        'status_updated_at',
        'total_cost_microdollars',
        'updated_at',
      ]);
    });

    it('getPreviewStatus preserves NOT_FOUND, UNAUTHORIZED and tenant refusals', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await expect(
        caller.cliSessionsV2.getPreviewStatus({ session_id: 'ses_never_ingested_unknown_id' })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });

      const otherCaller = await createCallerForRouter(testRouter, otherUser.id);
      await expect(
        otherCaller.cliSessionsV2.getPreviewStatus({ session_id: organizationSessionId })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

      const wrongTenant = cliSessionsV2Router.createCaller({
        user: regularUser,
        userBearerFamily: 'uts',
        signedOrganizationId: crypto.randomUUID(),
      });
      await expect(
        wrongTenant.getPreviewStatus({ session_id: organizationSessionId })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('getPreviewStatus resolves a hosted summary with legacy-session cost fallback', async () => {
      const statusUpdatedAt = Date.UTC(2026, 6, 1, 0, 0, 1);
      const lastActivityAt = Date.UTC(2026, 6, 1, 0, 0, 2);
      const updatedAt = Date.UTC(2026, 6, 1, 0, 0, 3);
      await db
        .update(cli_sessions_v2)
        .set({ total_cost_microdollars: 4200 })
        .where(eq(cli_sessions_v2.session_id, organizationSessionId));
      const configured = jest.mocked(sessionSyncSummaries.hostedSummariesConfigured);
      configured.mockReturnValueOnce(true);
      const lookup = jest.mocked(sessionSyncSummaries.lookupHostedSessionSummary);
      lookup.mockResolvedValueOnce({
        ok: true,
        value: {
          sessionID: organizationSessionId,
          tenant: { type: 'organization', id: testOrganization.id },
          title: null,
          status: 'question',
          statusUpdatedAt,
          createdAt: 0,
          updatedAt,
          lastActivityAt,
          cloudAgentSessionId: 'workspace_hosted_preview_status',
          createdOnPlatform: 'cloud-agent',
        },
      });

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await expect(
        caller.cliSessionsV2.getPreviewStatus({ session_id: organizationSessionId })
      ).resolves.toEqual({
        status: 'question',
        status_updated_at: new Date(statusUpdatedAt).toISOString(),
        last_activity_at: new Date(lastActivityAt).toISOString(),
        updated_at: new Date(updatedAt).toISOString(),
        total_cost_microdollars: 4200,
      });
      expect(lookup).toHaveBeenCalledWith(
        { userId: regularUser.id, organizationId: null },
        { sessionId: organizationSessionId }
      );
    });

    it('getShareIdentity selects only the share-identity columns and returns only public_id', async () => {
      expect(Object.keys(shareIdentitySessionFields)).toEqual([
        'session_id',
        'kilo_user_id',
        'organization_id',
        'cloud_agent_session_id',
        'public_id',
      ]);
      const publicId = crypto.randomUUID();
      await db
        .update(cli_sessions_v2)
        .set({ public_id: publicId })
        .where(eq(cli_sessions_v2.session_id, organizationSessionId));

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const identity = await caller.cliSessionsV2.getShareIdentity({
        session_id: organizationSessionId,
      });

      expect(identity).toEqual({ public_id: publicId });
      expect(Object.keys(identity)).toEqual(['public_id']);
    });

    it('getShareIdentity preserves NOT_FOUND, UNAUTHORIZED and tenant refusals', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await expect(
        caller.cliSessionsV2.getShareIdentity({ session_id: 'ses_never_ingested_unknown_id' })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });

      const otherCaller = await createCallerForRouter(testRouter, otherUser.id);
      await expect(
        otherCaller.cliSessionsV2.getShareIdentity({ session_id: organizationSessionId })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

      const wrongTenant = cliSessionsV2Router.createCaller({
        user: regularUser,
        userBearerFamily: 'uts',
        signedOrganizationId: crypto.randomUUID(),
      });
      await expect(
        wrongTenant.getShareIdentity({ session_id: organizationSessionId })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('getShareIdentity resolves a hosted summary from the shared session table', async () => {
      const hostedSessionId = 'ses_hosted_share_identity_1234';
      const hostedCloudAgentSessionId = 'workspace_hosted_share_identity';
      const publicId = crypto.randomUUID();
      const revokedPublicId = crypto.randomUUID();
      await db.insert(shared_cloud_agent_sessions).values([
        {
          public_id: revokedPublicId,
          kilo_user_id: regularUser.id,
          organization_id: testOrganization.id,
          session_id: hostedSessionId,
          cloud_agent_session_id: hostedCloudAgentSessionId,
          created_at: '2026-07-01T00:00:00.000Z',
          revoked_at: '2026-07-01T00:00:01.000Z',
        },
        {
          public_id: publicId,
          kilo_user_id: regularUser.id,
          organization_id: testOrganization.id,
          session_id: hostedSessionId,
          cloud_agent_session_id: hostedCloudAgentSessionId,
          created_at: '2026-07-01T00:00:02.000Z',
        },
      ]);
      try {
        const configured = jest.mocked(sessionSyncSummaries.hostedSummariesConfigured);
        configured.mockReturnValueOnce(true);
        const lookup = jest.mocked(sessionSyncSummaries.lookupHostedSessionSummary);
        lookup.mockResolvedValueOnce({
          ok: true,
          value: {
            sessionID: hostedSessionId,
            tenant: { type: 'organization', id: testOrganization.id },
            title: null,
            status: 'running',
            statusUpdatedAt: null,
            createdAt: 0,
            updatedAt: 0,
            lastActivityAt: 0,
            cloudAgentSessionId: hostedCloudAgentSessionId,
            createdOnPlatform: 'cloud-agent',
          },
        });

        const caller = await createCallerForRouter(testRouter, regularUser.id);
        await expect(
          caller.cliSessionsV2.getShareIdentity({ session_id: hostedSessionId })
        ).resolves.toEqual({ public_id: publicId });
        expect(lookup).toHaveBeenCalledWith(
          { userId: regularUser.id, organizationId: null },
          { sessionId: hostedSessionId }
        );
      } finally {
        await db
          .delete(shared_cloud_agent_sessions)
          .where(eq(shared_cloud_agent_sessions.cloud_agent_session_id, hostedCloudAgentSessionId));
      }
    });

    it('getShareIdentity falls back to the legacy row when a hosted lookup misses', async () => {
      const publicId = crypto.randomUUID();
      await db
        .update(cli_sessions_v2)
        .set({ public_id: publicId })
        .where(eq(cli_sessions_v2.session_id, organizationSessionId));
      const configured = jest.mocked(sessionSyncSummaries.hostedSummariesConfigured);
      configured.mockReturnValueOnce(true);
      const lookup = jest.mocked(sessionSyncSummaries.lookupHostedSessionSummary);
      lookup.mockResolvedValueOnce({ ok: true, value: null });

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await expect(
        caller.cliSessionsV2.getShareIdentity({ session_id: organizationSessionId })
      ).resolves.toEqual({ public_id: publicId });
    });

    it('getPreviewStatus leaves hosted cost null when no legacy row remains', async () => {
      const hostedSessionId = 'ses_hosted_preview_status_1234';
      const statusUpdatedAt = Date.UTC(2026, 6, 1, 0, 0, 1);
      const lastActivityAt = Date.UTC(2026, 6, 1, 0, 0, 2);
      const updatedAt = Date.UTC(2026, 6, 1, 0, 0, 3);
      const configured = jest.mocked(sessionSyncSummaries.hostedSummariesConfigured);
      configured.mockReturnValueOnce(true);
      const lookup = jest.mocked(sessionSyncSummaries.lookupHostedSessionSummary);
      lookup.mockResolvedValueOnce({
        ok: true,
        value: {
          sessionID: hostedSessionId,
          tenant: { type: 'organization', id: testOrganization.id },
          title: null,
          status: 'running',
          statusUpdatedAt,
          createdAt: 0,
          updatedAt,
          lastActivityAt,
          cloudAgentSessionId: 'workspace_hosted_preview_status_missing',
          createdOnPlatform: 'cloud-agent',
        },
      });

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await expect(
        caller.cliSessionsV2.getPreviewStatus({ session_id: hostedSessionId })
      ).resolves.toEqual({
        status: 'running',
        status_updated_at: new Date(statusUpdatedAt).toISOString(),
        last_activity_at: new Date(lastActivityAt).toISOString(),
        updated_at: new Date(updatedAt).toISOString(),
        total_cost_microdollars: null,
      });
    });
  });

  describe('parseGitHubOwnerRepo', () => {
    it('parses https URLs', () => {
      expect(parseGitHubOwnerRepo('https://github.com/Kilo/repo')).toEqual({
        owner: 'Kilo',
        repo: 'repo',
      });
    });
    it('strips trailing .git', () => {
      expect(parseGitHubOwnerRepo('https://github.com/kilo/repo.git')).toEqual({
        owner: 'kilo',
        repo: 'repo',
      });
    });
    it('strips trailing .git after trailing slashes', () => {
      expect(parseGitHubOwnerRepo('https://github.com/kilo/repo.git/')).toEqual({
        owner: 'kilo',
        repo: 'repo',
      });
      expect(parseGitHubOwnerRepo('https://github.com/kilo/repo/')).toEqual({
        owner: 'kilo',
        repo: 'repo',
      });
      expect(parseGitHubOwnerRepo('git@github.com:kilo/repo.git/')).toEqual({
        owner: 'kilo',
        repo: 'repo',
      });
    });
    it('parses ssh URLs', () => {
      expect(parseGitHubOwnerRepo('git@github.com:kilo/repo.git')).toEqual({
        owner: 'kilo',
        repo: 'repo',
      });
    });
    it('parses ssh:// URLs', () => {
      expect(parseGitHubOwnerRepo('ssh://git@github.com/kilo/repo.git')).toEqual({
        owner: 'kilo',
        repo: 'repo',
      });
    });
    it('rejects non-GitHub hosts', () => {
      expect(parseGitHubOwnerRepo('https://gitlab.com/kilo/repo')).toBeNull();
      expect(parseGitHubOwnerRepo('git@gitlab.com:kilo/repo.git')).toBeNull();
    });
    it('rejects URLs that do not resolve to owner/repo', () => {
      expect(parseGitHubOwnerRepo('https://github.com/kilo')).toBeNull();
      expect(parseGitHubOwnerRepo('https://github.com/kilo/repo/tree/main')).toBeNull();
      expect(parseGitHubOwnerRepo('https://github.com/kilo/repo/.git')).toBeNull();
      expect(parseGitHubOwnerRepo('https://github.com/kilo/..')).toBeNull();
      expect(parseGitHubOwnerRepo('git@github.com:kilo/..')).toBeNull();
      expect(parseGitHubOwnerRepo('not-a-url')).toBeNull();
    });
    it('rejects owner and repo values outside GitHub name charset for every URL form', () => {
      expect(parseGitHubOwnerRepo('https://github.com/acme.corp/repo')).toBeNull();
      expect(parseGitHubOwnerRepo('https://github.com/kilo/repo[1]')).toBeNull();
      expect(parseGitHubOwnerRepo('git@github.com:acme corp/repo.git')).toBeNull();
      expect(parseGitHubOwnerRepo('git@github.com:kilo/repo;1.git')).toBeNull();
      expect(parseGitHubOwnerRepo('ssh://git@github.com/acme.corp/repo.git')).toBeNull();
      expect(parseGitHubOwnerRepo('ssh://git@github.com/kilo/repo[1].git')).toBeNull();
    });
  });

  describe('parseGitHubPrUrl', () => {
    it('parses https PR URLs', () => {
      expect(parseGitHubPrUrl('https://github.com/Kilo/repo/pull/42')).toEqual({
        owner: 'Kilo',
        repo: 'repo',
        number: 42,
      });
    });
    it('parses trailing subpaths, query strings, fragments, and trailing slashes (matching the mobile parser)', () => {
      expect(parseGitHubPrUrl('https://github.com/Kilo/repo/pull/42/files')).toEqual({
        owner: 'Kilo',
        repo: 'repo',
        number: 42,
      });
      expect(parseGitHubPrUrl('https://github.com/Kilo/repo/pull/42/files?diff=split')).toEqual({
        owner: 'Kilo',
        repo: 'repo',
        number: 42,
      });
      expect(parseGitHubPrUrl('https://github.com/Kilo/repo/pull/42#issuecomment-123')).toEqual({
        owner: 'Kilo',
        repo: 'repo',
        number: 42,
      });
      expect(parseGitHubPrUrl('https://github.com/Kilo/repo/pull/42/')).toEqual({
        owner: 'Kilo',
        repo: 'repo',
        number: 42,
      });
    });
    it('rejects URLs that are not PR URLs', () => {
      expect(parseGitHubPrUrl('https://github.com/kilo/repo')).toBeNull();
      expect(parseGitHubPrUrl('https://github.com/kilo/repo/tree/main')).toBeNull();
      expect(parseGitHubPrUrl('https://gitlab.com/kilo/repo/pull/42')).toBeNull();
      expect(parseGitHubPrUrl('https://github.com/kilo/repo/pull/abc')).toBeNull();
      expect(parseGitHubPrUrl('not-a-url')).toBeNull();
    });
    it('rejects owner and repo values outside GitHub name charset', () => {
      expect(parseGitHubPrUrl('https://github.com/acme.corp/repo/pull/42')).toBeNull();
      expect(parseGitHubPrUrl('https://github.com/kilo/repo[1]/pull/42')).toBeNull();
      expect(parseGitHubPrUrl('git@github.com:acme corp/repo/pull/42')).toBeNull();
      expect(parseGitHubPrUrl('https://github.com/kilo/re po/pull/42')).toBeNull();
    });
  });

  describe('getWithRuntimeState stored runtime identifiers', () => {
    const sessionId = 'ses_stored_runtime_identifier';

    afterEach(async () => {
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
      mockGetSession.mockReset();
      mockGetSession.mockRejectedValue(new Error('not mocked'));
      mockGetSessionIfPresent.mockReset();
      mockGetSessionIfPresent.mockImplementation(readSessionIfPresent);
    });

    it.each([
      '11111111-1111-4111-8111-111111111111',
      'agent_legacy',
      'agent_11111111-1111-4111-8111-111111111111',
    ])(
      'returns historical metadata for unsupported runtime identifier %s',
      async cloudAgentSessionId => {
        await db.insert(cli_sessions_v2).values({
          session_id: sessionId,
          kilo_user_id: regularUser.id,
          title: 'Stored conversation',
          created_on_platform: 'cloud-agent',
          cloud_agent_session_id: cloudAgentSessionId,
        });
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const result = await caller.cliSessionsV2.getWithRuntimeState({ session_id: sessionId });
        expect(result).toMatchObject({
          session_id: sessionId,
          title: 'Stored conversation',
          cloud_agent_session_id: cloudAgentSessionId,
          runtimeState: null,
        });
      }
    );

    it.each(['workspace'])(
      'preserves runtime failures for current %s identifiers',
      async prefix => {
        await db.insert(cli_sessions_v2).values({
          session_id: sessionId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
          cloud_agent_session_id: `${prefix}_11111111-1111-4111-8111-111111111111`,
        });
        mockGetSession.mockRejectedValue(new Error('Runtime unavailable'));
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        await expect(
          caller.cliSessionsV2.getWithRuntimeState({ session_id: sessionId })
        ).rejects.toMatchObject({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to fetch session runtime state',
        });
      }
    );

    function workerTrpcError(code: string, httpStatus: number, retryable: boolean) {
      return new TRPCClientError(`Worker ${code}`, {
        result: {
          error: {
            code: -32603,
            message: `Worker ${code}`,
            data: { code, httpStatus, clientError: { code, message: code, retryable } },
          },
        },
      });
    }

    async function insertWorkspaceSession() {
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        kilo_user_id: regularUser.id,
        created_on_platform: 'cloud-agent',
        cloud_agent_session_id: 'workspace_11111111-1111-4111-8111-111111111111',
      });
    }

    const headersTimeout = Object.assign(new Error('Headers Timeout Error'), {
      name: 'HeadersTimeoutError',
    });

    it.each([
      [
        'a worker SERVICE_UNAVAILABLE envelope',
        () => workerTrpcError('SERVICE_UNAVAILABLE', 503, true),
      ],
      ['a worker TIMEOUT envelope', () => workerTrpcError('TIMEOUT', 408, true)],
      ['a worker 504 response', () => workerTrpcError('UNKNOWN', 504, false)],
      [
        'a fetch failure',
        () => TRPCClientError.from(new TypeError('fetch failed', { cause: headersTimeout })),
      ],
      ['a headers timeout', () => TRPCClientError.from(headersTimeout)],
      [
        'an AbortSignal timeout',
        () =>
          TRPCClientError.from(
            new Error('The operation was aborted', {
              cause: new DOMException('The operation timed out', 'TimeoutError'),
            })
          ),
      ],
      [
        'a non-Error abort cause',
        () =>
          TRPCClientError.from(
            new Error('The operation was aborted', {
              cause: { name: 'AbortError', message: 'This operation was aborted' },
            })
          ),
      ],
    ])('reports %s as temporarily unavailable', async (_label, createError) => {
      await insertWorkspaceSession();
      mockGetSession.mockRejectedValue(createError());
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await expect(
        caller.cliSessionsV2.getWithRuntimeState({ session_id: sessionId })
      ).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session runtime state is temporarily unavailable',
      });
    });

    it.each([
      [
        'a worker INTERNAL_SERVER_ERROR envelope',
        () => workerTrpcError('INTERNAL_SERVER_ERROR', 500, true),
      ],
      [
        'an unparseable worker response',
        () =>
          TRPCClientError.from(
            Object.assign(new Error('Unable to transform response from server'), {
              name: 'TransformResultError',
            })
          ),
      ],
    ])('keeps %s as an internal error', async (_label, createError) => {
      await insertWorkspaceSession();
      mockGetSession.mockRejectedValue(createError());
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await expect(
        caller.cliSessionsV2.getWithRuntimeState({ session_id: sessionId })
      ).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to fetch session runtime state',
      });
    });

    it('returns metadata without runtime state when the worker no longer keeps the session', async () => {
      await insertWorkspaceSession();
      mockGetSessionIfPresent.mockResolvedValueOnce(null);
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await expect(
        caller.cliSessionsV2.getWithRuntimeState({ session_id: sessionId })
      ).resolves.toMatchObject({ session_id: sessionId, runtimeState: null });
      expect(mockGetSession).not.toHaveBeenCalled();
    });

    it('returns metadata without runtime state when the worker reports NOT_FOUND', async () => {
      await insertWorkspaceSession();
      mockGetSessionIfPresent.mockRejectedValueOnce(workerTrpcError('NOT_FOUND', 404, false));
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await expect(
        caller.cliSessionsV2.getWithRuntimeState({ session_id: sessionId })
      ).resolves.toMatchObject({ session_id: sessionId, runtimeState: null });
    });

    it.each([
      [403, 'FORBIDDEN', 'This organization requires SSO sign-in'],
      [503, 'SERVICE_UNAVAILABLE', 'Organization SSO policy is unavailable'],
    ] as const)(
      'propagates %s %s from createControlTokenForRequest without converting to INTERNAL_SERVER_ERROR',
      async (status, code, message) => {
        await insertWorkspaceSession();
        const { TypedResourceDelegationError } = jest.requireActual<typeof ResourceDelegation>(
          '@/lib/auth/resource-delegation'
        );
        const delegationError = new TypedResourceDelegationError(
          status,
          status === 403 ? 'FORBIDDEN' : 'MIGRATION_UNAVAILABLE',
          message
        );
        jest.mocked(createControlTokenForRequest).mockRejectedValueOnce(delegationError);
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        await expect(
          caller.cliSessionsV2.getWithRuntimeState({ session_id: sessionId })
        ).rejects.toMatchObject({ code, message });
        expect(mockGetSessionIfPresent).not.toHaveBeenCalled();
      }
    );

    it('checks ownership before reading runtime state', async () => {
      await insertWorkspaceSession();
      mockGetSession.mockRejectedValue(workerTrpcError('SERVICE_UNAVAILABLE', 503, true));
      const caller = await createCallerForRouter(testRouter, otherUser.id);
      await expect(
        caller.cliSessionsV2.getWithRuntimeState({ session_id: sessionId })
      ).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
        message: 'You do not have access to this session',
      });
      expect(mockGetSession).not.toHaveBeenCalled();
    });
  });

  describe('getWithRuntimeState associatedPr', () => {
    const sessionWithPr = 'ses_assoc_pr_present_1234';
    const sessionWithoutPr = 'ses_assoc_pr_absent_1234';
    const sessionBranchOnly = 'ses_assoc_pr_branch_only_1234';
    const sessionUnverified = 'ses_assoc_pr_unverified_1234';
    const CACHE_GIT_URL = 'https://github.com/kilo/repo';
    const VERIFIED_AT = '2026-01-01T00:00:00.000Z';

    beforeEach(async () => {
      await db.insert(cli_sessions_v2).values([
        {
          session_id: sessionWithPr,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
          git_url: CACHE_GIT_URL,
          git_branch: 'feature/x',
          platform: 'github',
          pr_url: 'https://github.com/kilo/repo/pull/42',
          pr_number: 42,
          pr_head_ref: 'feature/x',
          pr_head_sha: 'deadbeefcafe',
          pr_link_verified_at: VERIFIED_AT,
        },
        {
          session_id: sessionWithoutPr,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
          git_url: CACHE_GIT_URL,
          git_branch: 'feature/y',
        },
        // Same repo + branch as the cache row, but no verified link of its own.
        {
          session_id: sessionBranchOnly,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
          git_url: CACHE_GIT_URL,
          git_branch: 'feature/x',
        },
        // Stored link that has not passed GitHub verification: must not render.
        {
          session_id: sessionUnverified,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
          git_url: CACHE_GIT_URL,
          git_branch: 'feature/x',
          platform: 'github',
          pr_url: 'https://github.com/kilo/repo/pull/42',
          pr_number: 42,
        },
      ]);
      await db.insert(github_branch_pull_requests).values({
        git_url: CACHE_GIT_URL,
        git_branch: 'feature/x',
        owned_by_user_id: regularUser.id,
        pr_url: 'https://github.com/kilo/repo/pull/42',
        pr_number: 42,
        pr_state: 'open',
        pr_title: 'Add feature X',
        pr_head_sha: 'deadbeefcafe',
      });
    });

    afterEach(async () => {
      await db
        .delete(github_branch_pull_requests)
        .where(
          and(
            eq(github_branch_pull_requests.git_url, CACHE_GIT_URL),
            eq(github_branch_pull_requests.owned_by_user_id, regularUser.id)
          )
        );
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionWithPr));
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionWithoutPr));
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionBranchOnly));
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionUnverified));
    });

    it('returns associatedPr when the session has its own verified link', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.getWithRuntimeState({
        session_id: sessionWithPr,
      });

      expect(result.associatedPr).toMatchObject({
        url: 'https://github.com/kilo/repo/pull/42',
        number: 42,
        state: 'open',
        title: 'Add feature X',
        headSha: 'deadbeefcafe',
      });
      expect(typeof result.associatedPr?.lastSyncedAt).toBe('string');
    });

    it('returns compact webhook observations without exposing raw evidence', async () => {
      const head = 'a'.repeat(40);
      await db
        .update(github_branch_pull_requests)
        .set({
          pr_head_sha: head,
          pr_observations: {
            version: 1,
            headSha: head,
            checks: [
              { key: 'check:1:test', id: '1', attempt: 1, at: null, phase: 2, failed: true },
            ],
            threads: [{ rootId: '2', threadId: null, state: 'unresolved' }],
            threadsObserved: true,
            threadsUnknown: false,
            checksTruncated: false,
            threadsTruncated: false,
          },
        })
        .where(
          and(
            eq(github_branch_pull_requests.git_url, CACHE_GIT_URL),
            eq(github_branch_pull_requests.owned_by_user_id, regularUser.id)
          )
        );
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.getWithRuntimeState({ session_id: sessionWithPr });
      expect(result.associatedPr?.observations).toEqual({
        checks: {
          total: 1,
          failed: 1,
          passed: 0,
          pending: 0,
          skipped: 0,
          unknown: 0,
          complete: false,
        },
        unresolvedThreads: 1,
        threadsComplete: false,
        truncated: false,
      });
      expect(result).not.toHaveProperty('pr_observations');
    });

    it('returns null associatedPr when the session has no stored link', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.getWithRuntimeState({
        session_id: sessionWithoutPr,
      });
      expect(result.associatedPr).toBeNull();
    });

    it('shows no PR for a session with no link even when its branch has a cache row', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.getWithRuntimeState({
        session_id: sessionBranchOnly,
      });
      expect(result.associatedPr).toBeNull();
    });

    it('shows no PR for a stored link that has not been verified', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.getWithRuntimeState({
        session_id: sessionUnverified,
      });
      // An unverified link is a guess. It must never render a badge or an
      // Open-on-GitHub link, even when the branch cache row exists.
      expect(result.associatedPr).toBeNull();
    });

    it('does not leak PR metadata across tenants on the same (git_url, git_branch)', async () => {
      // Cache row belongs to regularUser. otherUser has a session on the
      // same repo+branch but a different tenant → the JOIN must miss.
      const crossTenantSessionId = 'ses_assoc_pr_cross_tenant_1234';
      await db.insert(cli_sessions_v2).values({
        session_id: crossTenantSessionId,
        kilo_user_id: otherUser.id,
        created_on_platform: 'cloud-agent',
        git_url: CACHE_GIT_URL,
        git_branch: 'feature/x',
      });
      try {
        const caller = await createCallerForRouter(testRouter, otherUser.id);
        const result = await caller.cliSessionsV2.getWithRuntimeState({
          session_id: crossTenantSessionId,
        });
        expect(result.associatedPr).toBeNull();
      } finally {
        await db
          .delete(cli_sessions_v2)
          .where(eq(cli_sessions_v2.session_id, crossTenantSessionId));
      }
    });

    it('does not show another user’s PR to an older session on the reused branch', async () => {
      // otherUser opened pull/700 on the same branch name. regularUser's old
      // session has no verified link, so it must show nothing.
      const otherPrSessionId = 'ses_assoc_pr_other_user_1234';
      await db.insert(cli_sessions_v2).values({
        session_id: otherPrSessionId,
        kilo_user_id: otherUser.id,
        created_on_platform: 'cloud-agent',
        git_url: CACHE_GIT_URL,
        git_branch: 'feature/x',
        platform: 'github',
        pr_url: 'https://github.com/kilo/repo/pull/700',
        pr_number: 700,
        pr_link_verified_at: VERIFIED_AT,
      });
      await db.insert(github_branch_pull_requests).values({
        git_url: CACHE_GIT_URL,
        git_branch: 'feature/x',
        owned_by_user_id: otherUser.id,
        pr_url: 'https://github.com/kilo/repo/pull/700',
        pr_number: 700,
        pr_state: 'open',
        pr_title: 'Someone else',
        pr_head_sha: 'other',
      });
      try {
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const result = await caller.cliSessionsV2.getWithRuntimeState({
          session_id: sessionBranchOnly,
        });
        expect(result.associatedPr).toBeNull();
      } finally {
        await db
          .delete(github_branch_pull_requests)
          .where(eq(github_branch_pull_requests.owned_by_user_id, otherUser.id));
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, otherPrSessionId));
      }
    });

    it('distinguishes a session owned by another user from a missing one', async () => {
      const caller = await createCallerForRouter(testRouter, otherUser.id);
      await expect(
        caller.cliSessionsV2.getWithRuntimeState({ session_id: sessionWithPr })
      ).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
        message: 'You do not have access to this session',
      });
      await expect(
        caller.cliSessionsV2.getWithRuntimeState({
          session_id: 'ses_never_ingested_unknown_id',
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Session not found' });
    });

    it('rejects org-scoped reads for a user who is no longer an org member', async () => {
      const [otherOrg] = await db
        .insert(organizations)
        .values({
          name: 'Get Runtime State Org Access Test',
          created_by_kilo_user_id: regularUser.id,
        })
        .returning();

      // Stale session row ties regularUser to an org they do not belong to.
      // A `kilo_user_id` match alone must not be enough to return cached PR data.
      await db
        .update(cli_sessions_v2)
        .set({ organization_id: otherOrg.id })
        .where(eq(cli_sessions_v2.session_id, sessionWithPr));

      try {
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        await expect(
          caller.cliSessionsV2.getWithRuntimeState({
            session_id: sessionWithPr,
          })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      } finally {
        await db
          .update(cli_sessions_v2)
          .set({ organization_id: null })
          .where(eq(cli_sessions_v2.session_id, sessionWithPr));
        await db.delete(organizations).where(eq(organizations.id, otherOrg.id));
      }
    });

    it('uses live cache fields when the session link matches the branch cache', async () => {
      // Give sessionWithPr a stored link that matches the cache row (pull/42).
      await db
        .update(cli_sessions_v2)
        .set({
          platform: 'github',
          pr_url: 'https://github.com/kilo/repo/pull/42',
          pr_number: 42,
        })
        .where(eq(cli_sessions_v2.session_id, sessionWithPr));

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.getWithRuntimeState({
        session_id: sessionWithPr,
      });

      expect(result.associatedPr).toMatchObject({
        url: 'https://github.com/kilo/repo/pull/42',
        number: 42,
        state: 'open',
        title: 'Add feature X',
        headSha: 'deadbeefcafe',
        platform: 'github',
      });
    });

    it('uses live cache fields when the stored link has a trailing subpath', async () => {
      // Stored link names the same PR (pull/42) as the cache row, with a
      // trailing subpath. Raw string equality fails; normalized comparison wins.
      await db
        .update(cli_sessions_v2)
        .set({
          platform: 'github',
          pr_url: 'https://github.com/kilo/repo/pull/42/files',
          pr_number: 42,
        })
        .where(eq(cli_sessions_v2.session_id, sessionWithPr));

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.getWithRuntimeState({
        session_id: sessionWithPr,
      });

      expect(result.associatedPr).toMatchObject({
        url: 'https://github.com/kilo/repo/pull/42',
        number: 42,
        state: 'open',
        title: 'Add feature X',
        headSha: 'deadbeefcafe',
        platform: 'github',
      });
    });

    it('uses live cache fields when the stored link has mixed-case owner/repo', async () => {
      // Stored link names the same PR (pull/42) as the canonical lowercase
      // cache URL, but with mixed-case owner/repo. Owner and repo compare
      // case-insensitively.
      await db
        .update(cli_sessions_v2)
        .set({
          platform: 'github',
          pr_url: 'https://github.com/Kilo/Repo/pull/42',
          pr_number: 42,
        })
        .where(eq(cli_sessions_v2.session_id, sessionWithPr));

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.getWithRuntimeState({
        session_id: sessionWithPr,
      });

      expect(result.associatedPr).toMatchObject({
        url: 'https://github.com/kilo/repo/pull/42',
        number: 42,
        state: 'open',
        title: 'Add feature X',
        headSha: 'deadbeefcafe',
        platform: 'github',
      });
    });

    it('returns the session partial (not the other PR) when the session link disagrees with the branch cache', async () => {
      // Session link points at a different PR than the branch cache (pull/42).
      await db
        .update(cli_sessions_v2)
        .set({
          platform: 'github',
          pr_url: 'https://github.com/kilo/repo/pull/999',
          pr_number: 999,
        })
        .where(eq(cli_sessions_v2.session_id, sessionWithPr));

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.getWithRuntimeState({
        session_id: sessionWithPr,
      });

      expect(result.associatedPr).toMatchObject({
        url: 'https://github.com/kilo/repo/pull/999',
        number: 999,
        state: 'unknown',
        title: null,
        headSha: null,
        reviewDecision: null,
        reviewDecisionPending: true,
        observations: null,
        platform: 'github',
      });
    });

    it('shows no PR for a session with no link even when its branch has a cache row', async () => {
      // sessionBranchOnly sits on feature/x, which has a cache row (pull/42),
      // but has no verified link of its own: no branch-name fallback.
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.getWithRuntimeState({
        session_id: sessionBranchOnly,
      });

      expect(result.associatedPr).toBeNull();
    });
  });

  describe('list / search associatedPr', () => {
    // Same fixtures as the getWithRuntimeState block: one session with its own
    // verified link + matching cache row, one without. Both sessions are recent
    // so they fall inside the default `updatedSince` window of `list`.
    const sessionWithPr = 'ses_list_pr_present_5678';
    const sessionWithoutPr = 'ses_list_pr_absent_5678';
    const sessionBranchOnly = 'ses_list_pr_branch_only_5678';
    const sessionUnverified = 'ses_list_pr_unverified_5678';
    const CACHE_GIT_URL = 'https://github.com/kilo/repo';
    const VERIFIED_AT = '2026-01-01T00:00:00.000Z';

    beforeEach(async () => {
      await db.insert(cli_sessions_v2).values([
        {
          session_id: sessionWithPr,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
          git_url: CACHE_GIT_URL,
          git_branch: 'feature/list-x',
          title: 'session with PR',
          platform: 'github',
          pr_url: 'https://github.com/kilo/repo/pull/77',
          pr_number: 77,
          pr_head_ref: 'feature/list-x',
          pr_head_sha: 'cafef00d',
          pr_link_verified_at: VERIFIED_AT,
        },
        {
          session_id: sessionWithoutPr,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
          git_url: CACHE_GIT_URL,
          git_branch: 'feature/list-y',
          title: 'session without PR',
        },
        {
          session_id: sessionBranchOnly,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
          git_url: CACHE_GIT_URL,
          git_branch: 'feature/list-x',
          title: 'session branch only',
        },
        {
          session_id: sessionUnverified,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
          git_url: CACHE_GIT_URL,
          git_branch: 'feature/list-x',
          title: 'session unverified link',
          platform: 'github',
          pr_url: 'https://github.com/kilo/repo/pull/77',
          pr_number: 77,
        },
      ]);
      await db.insert(github_branch_pull_requests).values({
        git_url: CACHE_GIT_URL,
        git_branch: 'feature/list-x',
        owned_by_user_id: regularUser.id,
        pr_url: 'https://github.com/kilo/repo/pull/77',
        pr_number: 77,
        pr_state: 'open',
        pr_title: 'List endpoint feature',
        pr_head_sha: 'cafef00d',
      });
    });

    afterEach(async () => {
      await db
        .delete(github_branch_pull_requests)
        .where(
          and(
            eq(github_branch_pull_requests.git_url, CACHE_GIT_URL),
            eq(github_branch_pull_requests.owned_by_user_id, regularUser.id)
          )
        );
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionWithPr));
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionWithoutPr));
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionBranchOnly));
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionUnverified));
    });

    it('list returns associatedPr per row: live for a verified link, nothing for an unverified one', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.list({});

      const withPr = result.cliSessions.find(s => s.session_id === sessionWithPr);
      const withoutPr = result.cliSessions.find(s => s.session_id === sessionWithoutPr);
      const branchOnly = result.cliSessions.find(s => s.session_id === sessionBranchOnly);
      const unverified = result.cliSessions.find(s => s.session_id === sessionUnverified);

      expect(withPr?.associatedPr).toMatchObject({
        url: 'https://github.com/kilo/repo/pull/77',
        number: 77,
        state: 'open',
        title: 'List endpoint feature',
        headSha: 'cafef00d',
        reviewDecision: null,
      });
      expect(typeof withPr?.associatedPr?.lastSyncedAt).toBe('string');
      expect(withoutPr?.associatedPr).toBeNull();
      // Branch name + repo + tenant is not evidence.
      expect(branchOnly?.associatedPr).toBeNull();
      // An unverified stored link must not render a badge or an Open-on-GitHub
      // link, even when the branch cache row exists.
      expect(unverified?.associatedPr).toBeNull();
      expect(unverified?.prLinkVerificationKey).toEqual(expect.any(String));
      expect(withPr?.prLinkVerificationKey).toBeUndefined();
      expect(withoutPr?.prLinkVerificationKey).toBeUndefined();
      expect(branchOnly?.prLinkVerificationKey).toBeUndefined();
      expect(unverified).not.toHaveProperty('session_pr_url');
      expect(unverified).not.toHaveProperty('session_pr_head_ref');
      expect(unverified).not.toHaveProperty('session_pr_head_sha');
    });

    it('search and get emit the same candidate key as list without displaying an unverified PR', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const list = await caller.cliSessionsV2.list({});
      const search = await caller.cliSessionsV2.search({
        search_string: 'session unverified link',
      });
      const session = await caller.cliSessionsV2.get({ session_id: sessionUnverified });
      const listRow = list.cliSessions.find(row => row.session_id === sessionUnverified);
      const searchRow = search.results.find(row => row.session_id === sessionUnverified);

      expect(listRow?.prLinkVerificationKey).toEqual(expect.any(String));
      expect(searchRow?.prLinkVerificationKey).toBe(listRow?.prLinkVerificationKey);
      expect(session.prLinkVerificationKey).toBe(listRow?.prLinkVerificationKey);
      expect(searchRow?.associatedPr).toBeNull();
    });

    it('list returns live cache fields when the stored link has a trailing subpath', async () => {
      // Stored link names the same PR (pull/77) as the cache row, with a
      // trailing subpath. Normalized comparison must yield live cache fields.
      await db
        .update(cli_sessions_v2)
        .set({
          platform: 'github',
          pr_url: 'https://github.com/kilo/repo/pull/77/files',
          pr_number: 77,
        })
        .where(eq(cli_sessions_v2.session_id, sessionWithPr));

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.list({});

      const row = result.cliSessions.find(s => s.session_id === sessionWithPr);
      expect(row?.associatedPr).toMatchObject({
        url: 'https://github.com/kilo/repo/pull/77',
        number: 77,
        state: 'open',
        title: 'List endpoint feature',
        headSha: 'cafef00d',
      });
    });

    it('search returns live cache fields when the stored link has a trailing subpath', async () => {
      await db
        .update(cli_sessions_v2)
        .set({
          platform: 'github',
          pr_url: 'https://github.com/kilo/repo/pull/77/files',
          pr_number: 77,
        })
        .where(eq(cli_sessions_v2.session_id, sessionWithPr));

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({
        search_string: 'session',
      });

      const row = result.results.find(s => s.session_id === sessionWithPr);
      expect(row?.associatedPr).toMatchObject({ number: 77, state: 'open' });
    });

    it.each([
      'git@github.com:Kilo/Repo.git',
      'ssh://git@github.com/Kilo/Repo.git',
      'https://token@github.com/Kilo/Repo.git',
    ])('list normalizes git URL filter %s', async gitUrl => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.list({ gitUrl });

      expect(result.cliSessions.map(session => session.session_id)).toEqual(
        expect.arrayContaining([sessionWithPr, sessionWithoutPr])
      );
    });

    it('search normalizes git URL filters', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({
        search_string: 'session',
        gitUrl: 'git@github.com:Kilo/Repo.git',
      });

      expect(result.results.map(session => session.session_id)).toEqual(
        expect.arrayContaining([sessionWithPr, sessionWithoutPr])
      );
    });

    it('list exposes reviewDecision when the cache row has it set', async () => {
      // Update the existing cache row to have an approved review decision.
      await db
        .update(github_branch_pull_requests)
        .set({ pr_review_decision: 'approved' })
        .where(
          and(
            eq(github_branch_pull_requests.git_url, CACHE_GIT_URL),
            eq(github_branch_pull_requests.owned_by_user_id, regularUser.id)
          )
        );

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.list({});
      const withPr = result.cliSessions.find(s => s.session_id === sessionWithPr);

      expect(withPr?.associatedPr?.reviewDecision).toBe('approved');

      // Reset back to null for subsequent tests.
      await db
        .update(github_branch_pull_requests)
        .set({ pr_review_decision: null })
        .where(
          and(
            eq(github_branch_pull_requests.git_url, CACHE_GIT_URL),
            eq(github_branch_pull_requests.owned_by_user_id, regularUser.id)
          )
        );
    });

    it('list exposes reviewDecisionPending so the client can poll while a fetch is in flight', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      // Default cache row has review_decision_pending=false.
      const beforeFlag = await caller.cliSessionsV2.list({});
      const beforeRow = beforeFlag.cliSessions.find(s => s.session_id === sessionWithPr);
      expect(beforeRow?.associatedPr?.reviewDecisionPending).toBe(false);

      // Flip the flag the way a webhook upsert does.
      await db
        .update(github_branch_pull_requests)
        .set({ review_decision_pending: true })
        .where(
          and(
            eq(github_branch_pull_requests.git_url, CACHE_GIT_URL),
            eq(github_branch_pull_requests.owned_by_user_id, regularUser.id)
          )
        );

      const afterFlag = await caller.cliSessionsV2.list({});
      const afterRow = afterFlag.cliSessions.find(s => s.session_id === sessionWithPr);
      expect(afterRow?.associatedPr?.reviewDecisionPending).toBe(true);

      // Reset for subsequent tests.
      await db
        .update(github_branch_pull_requests)
        .set({ review_decision_pending: false })
        .where(
          and(
            eq(github_branch_pull_requests.git_url, CACHE_GIT_URL),
            eq(github_branch_pull_requests.owned_by_user_id, regularUser.id)
          )
        );
    });

    it('list does not leak PR metadata across tenants on the same (git_url, git_branch)', async () => {
      // Same repo+branch as the cache row, but for otherUser → JOIN must miss.
      const crossTenantSessionId = 'ses_list_pr_cross_tenant_5678';
      await db.insert(cli_sessions_v2).values({
        session_id: crossTenantSessionId,
        kilo_user_id: otherUser.id,
        created_on_platform: 'cloud-agent',
        git_url: CACHE_GIT_URL,
        git_branch: 'feature/list-x',
        title: 'cross-tenant session',
      });
      try {
        const caller = await createCallerForRouter(testRouter, otherUser.id);
        const result = await caller.cliSessionsV2.list({});
        const row = result.cliSessions.find(s => s.session_id === crossTenantSessionId);
        expect(row?.associatedPr).toBeNull();
      } finally {
        await db
          .delete(cli_sessions_v2)
          .where(eq(cli_sessions_v2.session_id, crossTenantSessionId));
      }
    });

    it('search returns associatedPr per row matching the search string', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({
        search_string: 'session',
      });

      const withPr = result.results.find(s => s.session_id === sessionWithPr);
      const withoutPr = result.results.find(s => s.session_id === sessionWithoutPr);

      expect(withPr?.associatedPr).toMatchObject({ number: 77, state: 'open' });
      expect(withoutPr?.associatedPr).toBeNull();
    });

    it('list returns the session partial (not the other cache PR) when the stored link disagrees', async () => {
      // Session link points at a different PR than the branch cache (pull/77).
      await db
        .update(cli_sessions_v2)
        .set({
          platform: 'github',
          pr_url: 'https://github.com/kilo/repo/pull/999',
          pr_number: 999,
        })
        .where(eq(cli_sessions_v2.session_id, sessionWithPr));

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.list({});

      const row = result.cliSessions.find(s => s.session_id === sessionWithPr);

      expect(row?.associatedPr).toMatchObject({
        url: 'https://github.com/kilo/repo/pull/999',
        number: 999,
        state: 'unknown',
        title: null,
        headSha: null,
        reviewDecision: null,
        reviewDecisionPending: false,
        observations: null,
        platform: 'github',
      });
    });

    it('search returns the session partial (not the other cache PR) when the stored link disagrees', async () => {
      await db
        .update(cli_sessions_v2)
        .set({
          platform: 'github',
          pr_url: 'https://github.com/kilo/repo/pull/999',
          pr_number: 999,
        })
        .where(eq(cli_sessions_v2.session_id, sessionWithPr));

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({
        search_string: 'session',
      });

      const row = result.results.find(s => s.session_id === sessionWithPr);

      expect(row?.associatedPr).toMatchObject({
        url: 'https://github.com/kilo/repo/pull/999',
        number: 999,
        state: 'unknown',
        reviewDecisionPending: false,
        observations: null,
        platform: 'github',
      });
    });

    it('list shows each of several sessions on one repo+branch only its own PR', async () => {
      // Two sessions share one repo + branch name but each has its own verified
      // link and its own cache row. The join is by PR identity, so neither
      // session can pick up the other's PR.
      const secondSessionId = 'ses_list_pr_same_branch_5678';
      await db.insert(cli_sessions_v2).values({
        session_id: secondSessionId,
        kilo_user_id: regularUser.id,
        created_on_platform: 'cloud-agent',
        git_url: CACHE_GIT_URL,
        git_branch: 'feature/list-x',
        title: 'second session same branch',
        platform: 'github',
        pr_url: 'https://github.com/kilo/repo/pull/88',
        pr_number: 88,
        pr_link_verified_at: VERIFIED_AT,
      });
      await db.insert(github_branch_pull_requests).values({
        git_url: CACHE_GIT_URL,
        git_branch: 'feature/list-x',
        owned_by_user_id: regularUser.id,
        pr_url: 'https://github.com/kilo/repo/pull/88',
        pr_number: 88,
        pr_state: 'closed',
        pr_title: 'Second session PR',
        pr_head_sha: 'secondsha',
      });

      try {
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const result = await caller.cliSessionsV2.list({});

        const ids = result.cliSessions.map(s => s.session_id);
        expect(ids.filter(id => id === sessionWithPr)).toHaveLength(1);
        expect(ids.filter(id => id === secondSessionId)).toHaveLength(1);
        expect(
          result.cliSessions.find(s => s.session_id === sessionWithPr)?.associatedPr
        ).toMatchObject({ number: 77 });
        expect(
          result.cliSessions.find(s => s.session_id === secondSessionId)?.associatedPr
        ).toMatchObject({ number: 88, state: 'closed' });
      } finally {
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, secondSessionId));
        await db
          .delete(github_branch_pull_requests)
          .where(eq(github_branch_pull_requests.pr_number, 88));
      }
    });

    it('search shows each of several sessions on one repo+branch only its own PR', async () => {
      const secondSessionId = 'ses_search_pr_same_branch_5678';
      await db.insert(cli_sessions_v2).values({
        session_id: secondSessionId,
        kilo_user_id: regularUser.id,
        created_on_platform: 'cloud-agent',
        git_url: CACHE_GIT_URL,
        git_branch: 'feature/list-x',
        title: 'second session same branch',
        platform: 'github',
        pr_url: 'https://github.com/kilo/repo/pull/88',
        pr_number: 88,
        pr_link_verified_at: VERIFIED_AT,
      });
      await db.insert(github_branch_pull_requests).values({
        git_url: CACHE_GIT_URL,
        git_branch: 'feature/list-x',
        owned_by_user_id: regularUser.id,
        pr_url: 'https://github.com/kilo/repo/pull/88',
        pr_number: 88,
        pr_state: 'closed',
        pr_title: 'Second session PR',
        pr_head_sha: 'secondsha',
      });

      try {
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const result = await caller.cliSessionsV2.search({ search_string: 'session' });

        expect(
          result.results.find(s => s.session_id === sessionWithPr)?.associatedPr
        ).toMatchObject({ number: 77 });
        expect(
          result.results.find(s => s.session_id === secondSessionId)?.associatedPr
        ).toMatchObject({ number: 88, state: 'closed' });
      } finally {
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, secondSessionId));
        await db
          .delete(github_branch_pull_requests)
          .where(eq(github_branch_pull_requests.pr_number, 88));
      }
    });

    it('list shows no PR for a session whose branch name is reused in another repo', async () => {
      const otherRepoSessionId = 'ses_list_pr_other_repo_5678';
      await db.insert(cli_sessions_v2).values({
        session_id: otherRepoSessionId,
        kilo_user_id: regularUser.id,
        created_on_platform: 'cloud-agent',
        git_url: 'https://github.com/kilo/other-repo',
        git_branch: 'feature/list-x',
        title: 'other repo same branch',
      });
      try {
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        const result = await caller.cliSessionsV2.list({});
        expect(
          result.cliSessions.find(s => s.session_id === otherRepoSessionId)?.associatedPr
        ).toBeNull();
      } finally {
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, otherRepoSessionId));
      }
    });
  });

  describe('search provenance', () => {
    const sessionByUrl = 'ses_search_prov_url_0001';
    const sessionByBranch = 'ses_search_prov_branch_0001';
    const sessionByPr = 'ses_search_prov_pr_0001';
    const sessionTitleOnly = 'ses_search_prov_title_0001';
    const allProvIds = [sessionByUrl, sessionByBranch, sessionByPr, sessionTitleOnly];
    const CACHE_GIT_URL = 'https://github.com/kilo/search-provenance-repo';

    beforeEach(async () => {
      await db.insert(cli_sessions_v2).values([
        {
          session_id: sessionByUrl,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
          title: 'url session',
          git_url: 'https://github.com/kilo/alpha-repo',
          git_branch: 'main',
        },
        {
          session_id: sessionByBranch,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
          title: 'branch session',
          git_url: 'https://github.com/kilo/beta-repo',
          git_branch: 'feature/awesome-work',
        },
        {
          session_id: sessionByPr,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
          title: 'pr session',
          git_url: CACHE_GIT_URL,
          git_branch: 'feature/pr-x',
          platform: 'github',
          pr_url: 'https://github.com/kilo/search-provenance-repo/pull/42',
          pr_number: 42,
          pr_link_verified_at: '2026-01-01T00:00:00.000Z',
        },
        {
          session_id: sessionTitleOnly,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
          title: 'title only session',
          git_url: 'https://github.com/kilo/gamma-repo',
          git_branch: 'main',
        },
      ]);
      await db.insert(github_branch_pull_requests).values({
        git_url: CACHE_GIT_URL,
        git_branch: 'feature/pr-x',
        owned_by_user_id: regularUser.id,
        pr_url: 'https://github.com/kilo/search-provenance-repo/pull/42',
        pr_number: 42,
        pr_state: 'open',
        pr_title: 'Searchable PR title',
        pr_head_sha: 'beef42',
      });
    });

    afterEach(async () => {
      await db
        .delete(github_branch_pull_requests)
        .where(
          and(
            eq(github_branch_pull_requests.git_url, CACHE_GIT_URL),
            eq(github_branch_pull_requests.owned_by_user_id, regularUser.id)
          )
        );
      await db.delete(cli_sessions_v2).where(inArray(cli_sessions_v2.session_id, allProvIds));
    });

    it('matches by git_url substring', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({ search_string: 'alpha-repo' });
      expect(result.results.map(s => s.session_id)).toEqual([sessionByUrl]);
    });

    it('matches by git_branch substring', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({ search_string: 'awesome-work' });
      expect(result.results.map(s => s.session_id)).toEqual([sessionByBranch]);
    });

    it('matches by pr_title substring', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({ search_string: 'Searchable PR' });
      expect(result.results.map(s => s.session_id)).toEqual([sessionByPr]);
    });

    it('matches by exact pr_number 42', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({ search_string: '42' });
      expect(result.results.map(s => s.session_id)).toEqual([sessionByPr]);
    });

    it('matches by #42 after stripping one leading hash', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({ search_string: '#42' });
      expect(result.results.map(s => s.session_id)).toEqual([sessionByPr]);
    });

    it('does not match a title-only session with no provenance for 42', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({ search_string: '42' });
      expect(result.results.map(s => s.session_id)).not.toContain(sessionTitleOnly);
    });

    it('returns no matches for a hash-only needle', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({ search_string: '#' });
      expect(result.results).toEqual([]);
    });

    it('returns no matches for a whitespace-only needle', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({ search_string: '  ' });
      expect(result.results).toEqual([]);
    });

    describe('stored branch needle', () => {
      const encodedBranchId = 'ses_search_branch_encoded_0001';
      const plainBranchId = 'ses_search_branch_plain_0001';
      const malformedBranchId = 'ses_search_branch_malformed_0001';
      const ampBranchId = 'ses_search_branch_amp_0001';
      const branchIds = [encodedBranchId, plainBranchId, malformedBranchId, ampBranchId];

      beforeEach(async () => {
        await db.insert(cli_sessions_v2).values([
          {
            session_id: encodedBranchId,
            kilo_user_id: regularUser.id,
            created_on_platform: 'cloud-agent',
            title: 'encoded branch row',
            git_url: 'https://github.com/kilo/branch-decode-repo',
            git_branch: 'fix/%E8%AB%8B%E6%B1%82%E6%9B%B8',
          },
          {
            session_id: plainBranchId,
            kilo_user_id: regularUser.id,
            created_on_platform: 'cloud-agent',
            title: 'plain branch row',
            git_url: 'https://github.com/kilo/branch-decode-repo',
            git_branch: 'fix/checkout-retries',
          },
          {
            session_id: malformedBranchId,
            kilo_user_id: regularUser.id,
            created_on_platform: 'cloud-agent',
            title: 'malformed branch row',
            git_url: 'https://github.com/kilo/branch-decode-repo',
            git_branch: 'fix/100%',
          },
          {
            session_id: ampBranchId,
            kilo_user_id: regularUser.id,
            created_on_platform: 'cloud-agent',
            title: 'encoded ampersand branch row',
            git_url: 'https://github.com/kilo/branch-decode-repo',
            git_branch: 'fix/a%26b',
          },
        ]);
      });

      afterEach(async () => {
        await db.delete(cli_sessions_v2).where(inArray(cli_sessions_v2.session_id, branchIds));
      });

      it('matches the decoded branch the row paints, and the stored branch', async () => {
        const caller = await createCallerForRouter(testRouter, regularUser.id);

        // The row paints `fix/請求書`, so both the branch text a person reads
        // and the stored percent-encoded ref must find the row.
        const decoded = await caller.cliSessionsV2.search({ search_string: '請求書' });
        expect(decoded.results.map(s => s.session_id)).toEqual([encodedBranchId]);
        const readable = await caller.cliSessionsV2.search({ search_string: 'fix/請求書' });
        expect(readable.results.map(s => s.session_id)).toEqual([encodedBranchId]);

        // The unrelated branch stays out of both, and still matches its own.
        expect(decoded.results.map(s => s.session_id)).not.toContain(plainBranchId);
        expect(readable.results.map(s => s.session_id)).not.toContain(plainBranchId);
        const plain = await caller.cliSessionsV2.search({ search_string: 'checkout' });
        expect(plain.results.map(s => s.session_id)).toEqual([plainBranchId]);

        // A lone `%` is stored literally, so the raw arm still matches it.
        const malformed = await caller.cliSessionsV2.search({ search_string: '100%' });
        expect(malformed.results.map(s => s.session_id)).toEqual([malformedBranchId]);
      });

      it('matches a stored escape of an ASCII character the row paints decoded', async () => {
        const caller = await createCallerForRouter(testRouter, regularUser.id);

        // The row paints `fix/a&b` while the ref stores `fix/a%26b`, so the
        // encoded arm must be the decoder's inverse, not `encodeURI`, which
        // leaves `&` literal and would miss this row.
        const amp = await caller.cliSessionsV2.search({ search_string: 'a&b' });
        expect(amp.results.map(s => s.session_id)).toEqual([ampBranchId]);

        const readable = await caller.cliSessionsV2.search({ search_string: 'fix/a&b' });
        expect(readable.results.map(s => s.session_id)).toEqual([ampBranchId]);

        // The stored form still matches through the raw arm.
        const stored = await caller.cliSessionsV2.search({ search_string: 'a%26b' });
        expect(stored.results.map(s => s.session_id)).toEqual([ampBranchId]);
      });
    });
  });

  describe('refreshAssociatedPullRequest', () => {
    const sessionId = 'ses_refresh_pr_1234';
    // Session git_url is stored in the canonical normalized shape that the
    // queue-consumer would persist for a new session, so the identity-scoped
    // cache upsert can match.
    const SESSION_GIT_URL = 'https://github.com/kilo/repo';
    const SESSION_BRANCH = 'feature/z';
    // The session's stored PR link, set by the CLI when it links a PR.
    const SESSION_PR_URL = 'https://github.com/kilo/repo/pull/7';
    const SESSION_PR_NUMBER = 7;
    let integrationId: string;

    // The GitHub facts a correct fetch returns for the session's own PR.
    type PrFacts = NonNullable<Awaited<ReturnType<typeof githubAdapter.fetchPullRequestByNumber>>>;
    function ownPrFacts(overrides: Partial<PrFacts> = {}): PrFacts {
      return {
        number: SESSION_PR_NUMBER,
        htmlUrl: SESSION_PR_URL,
        state: 'open',
        title: 'Feature Z',
        headSha: 'abc123',
        updatedAt: '2026-01-01T00:00:00Z',
        baseRepoFullName: 'kilo/repo',
        headRepoFullName: 'kilo/repo',
        headRef: SESSION_BRANCH,
        baseRef: 'main',
        stackNumber: 2,
        stackPosition: 1,
        stackSize: 3,
        ...overrides,
      };
    }

    async function readCacheRows(opts: { orgId?: string | null } = {}) {
      const tenantClause = opts.orgId
        ? eq(github_branch_pull_requests.owned_by_organization_id, opts.orgId)
        : eq(github_branch_pull_requests.owned_by_user_id, regularUser.id);
      return db
        .select()
        .from(github_branch_pull_requests)
        .where(
          and(
            eq(github_branch_pull_requests.git_url, SESSION_GIT_URL),
            eq(github_branch_pull_requests.git_branch, SESSION_BRANCH),
            tenantClause
          )
        );
    }

    beforeEach(async () => {
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        kilo_user_id: regularUser.id,
        created_on_platform: 'cloud-agent',
        git_url: SESSION_GIT_URL,
        git_branch: SESSION_BRANCH,
        platform: 'github',
        pr_url: SESSION_PR_URL,
        pr_number: SESSION_PR_NUMBER,
        pr_head_ref: SESSION_BRANCH,
      });

      const [integration] = await db
        .insert(platform_integrations)
        .values({
          owned_by_user_id: regularUser.id,
          platform: 'github',
          github_connection_role: 'workflow',
          integration_type: 'app',
          platform_installation_id: '12345',
          github_app_type: 'standard',
          integration_status: 'active',
        })
        .returning({ id: platform_integrations.id });
      integrationId = integration.id;

      mockedFetchPullRequestByNumber.mockReset();
      mockedFetchPullRequestObservations.mockReset().mockResolvedValue({
        observations: createEmptyPrObservations(),
        reviewDecision: 'approved',
        reviewDecisionFetched: true,
      });
    });

    afterEach(async () => {
      // Clean up cache rows under both possible tenants (some tests switch
      // the session's organization_id mid-test).
      await db
        .delete(github_branch_pull_requests)
        .where(
          and(
            eq(github_branch_pull_requests.git_url, SESSION_GIT_URL),
            eq(github_branch_pull_requests.git_branch, SESSION_BRANCH)
          )
        );
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
      await db.delete(platform_integrations).where(eq(platform_integrations.id, integrationId));
    });

    it("verifies and shows the session's own PR with live state and review decision", async () => {
      await db
        .update(cli_sessions_v2)
        .set({ pr_head_sha: 'abc123' })
        .where(eq(cli_sessions_v2.session_id, sessionId));
      const fetched = ownPrFacts();
      mockedFetchPullRequestByNumber.mockResolvedValue(fetched);

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.refreshAssociatedPullRequest({
        sessionId,
      });

      expect(mockedFetchPullRequestByNumber).toHaveBeenCalledTimes(1);
      expect(mockedFetchPullRequestByNumber).toHaveBeenCalledWith({
        installationId: 12345,
        owner: 'kilo',
        repo: 'repo',
        number: 7,
        appType: 'standard',
        includeCommits: true,
        expectedHeadSha: 'abc123',
        signal: expect.any(AbortSignal),
      });
      expect(mockedFetchPullRequestObservations).toHaveBeenCalledTimes(1);
      expect(mockedFetchPullRequestObservations).toHaveBeenCalledWith({
        installationId: '12345',
        integrationId,
        owner: 'kilo',
        repo: 'repo',
        number: 7,
        appType: 'standard',
        pullRequest: fetched,
        existing: null,
        signal: expect.any(AbortSignal),
      });
      expect(mockedFetchPullRequestObservations.mock.calls[0][0].pullRequest).toBe(fetched);
      expect(result.associatedPr).toMatchObject({
        url: SESSION_PR_URL,
        number: 7,
        state: 'open',
        title: 'Feature Z',
        headSha: 'abc123',
        reviewDecision: 'approved',
        reviewDecisionPending: false,
        observations: null,
        platform: 'github',
        baseRef: 'main',
        stackNumber: 2,
        stackPosition: 1,
        stackSize: 3,
      });

      const [persisted] = await readCacheRows();
      expect(persisted).toMatchObject({
        git_url: SESSION_GIT_URL,
        owned_by_user_id: regularUser.id,
        owned_by_organization_id: null,
        pr_url: SESSION_PR_URL,
        pr_number: 7,
        pr_state: 'open',
      });

      const [sessionRow] = await db
        .select({ verifiedAt: cli_sessions_v2.pr_link_verified_at })
        .from(cli_sessions_v2)
        .where(eq(cli_sessions_v2.session_id, sessionId));
      expect(sessionRow.verifiedAt).not.toBeNull();
    });

    it('persists fetched observations and returns their derived summary', async () => {
      const head = 'd'.repeat(40);
      await db
        .update(cli_sessions_v2)
        .set({ pr_head_sha: head })
        .where(eq(cli_sessions_v2.session_id, sessionId));
      const observations: PrObservations = {
        ...createEmptyPrObservations(),
        headSha: head,
        checksObserved: true,
        checksComplete: true,
        checks: [
          {
            key: 'check:1:ci',
            id: '1',
            attempt: 1,
            at: null,
            phase: 2,
            failed: false,
            outcome: 'passed',
          },
        ],
        threadsObserved: true,
        threadsComplete: true,
        threads: [{ rootId: '2', threadId: 'thread-1', state: 'unresolved' }],
      };
      mockedFetchPullRequestByNumber.mockResolvedValue(ownPrFacts({ headSha: head }));
      mockedFetchPullRequestObservations.mockResolvedValue({
        observations,
        reviewDecision: 'approved',
        reviewDecisionFetched: true,
      });

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.refreshAssociatedPullRequest({ sessionId });

      expect(result.associatedPr?.observations).toEqual({
        checks: {
          total: 1,
          failed: 0,
          passed: 1,
          pending: 0,
          skipped: 0,
          unknown: 0,
          complete: true,
        },
        unresolvedThreads: 1,
        truncated: false,
        threadsComplete: true,
      });
      const [persisted] = await readCacheRows();
      expect(persisted.pr_observations).toEqual({
        ...observations,
        stackObservedAt: '2026-01-01T00:00:00.000Z',
      });
      expect(persisted.pr_head_sha).toBe(head);
    });

    it('preserves an existing review decision when the observation helper cannot fetch reviews', async () => {
      await db
        .update(cli_sessions_v2)
        .set({ pr_link_verified_at: new Date().toISOString() })
        .where(eq(cli_sessions_v2.session_id, sessionId));
      await db.insert(github_branch_pull_requests).values({
        git_url: SESSION_GIT_URL,
        git_branch: SESSION_BRANCH,
        owned_by_user_id: regularUser.id,
        pr_url: SESSION_PR_URL,
        pr_number: SESSION_PR_NUMBER,
        pr_state: 'open',
        pr_title: 'Existing cache title',
        pr_head_sha: 'old-sha',
        pr_review_decision: 'approved',
        pr_last_synced_at: new Date(Date.now() - 90_000).toISOString(),
      });
      const fetched = ownPrFacts();
      mockedFetchPullRequestByNumber.mockResolvedValue(fetched);
      mockedFetchPullRequestObservations.mockResolvedValue({
        observations: createEmptyPrObservations(),
        reviewDecision: null,
        reviewDecisionFetched: false,
      });

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.refreshAssociatedPullRequest({ sessionId });

      expect(result.associatedPr?.reviewDecision).toBe('approved');
      const [persisted] = await readCacheRows();
      expect(persisted).toMatchObject({
        pr_head_sha: fetched.headSha,
        pr_review_decision: 'approved',
      });
    });

    it('rejects a PR whose head repository is a fork', async () => {
      mockedFetchPullRequestByNumber.mockResolvedValue(
        ownPrFacts({ headRepoFullName: 'forkowner/repo' })
      );

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.refreshAssociatedPullRequest({ sessionId });

      expect(result.associatedPr).toBeNull();
      expect(await readCacheRows()).toHaveLength(0);
      const [sessionRow] = await db
        .select({ verifiedAt: cli_sessions_v2.pr_link_verified_at })
        .from(cli_sessions_v2)
        .where(eq(cli_sessions_v2.session_id, sessionId));
      expect(sessionRow.verifiedAt).toBeNull();
    });

    it('rejects a PR opened from a different head ref', async () => {
      mockedFetchPullRequestByNumber.mockResolvedValue(
        ownPrFacts({ headRef: 'someone-elses-branch' })
      );

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.refreshAssociatedPullRequest({ sessionId });

      expect(result.associatedPr).toBeNull();
      expect(await readCacheRows()).toHaveLength(0);
    });

    it('rejects a stored link whose URL names another repository without calling GitHub', async () => {
      await db
        .update(cli_sessions_v2)
        .set({ pr_url: 'https://github.com/other/thing/pull/7' })
        .where(eq(cli_sessions_v2.session_id, sessionId));

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.refreshAssociatedPullRequest({ sessionId });

      expect(mockedFetchPullRequestByNumber).not.toHaveBeenCalled();
      expect(result.associatedPr).toBeNull();
      expect(await readCacheRows()).toHaveLength(0);
    });

    it('rejects when GitHub does not confirm the session head SHA', async () => {
      await db
        .update(cli_sessions_v2)
        .set({ pr_head_sha: 'session-sha' })
        .where(eq(cli_sessions_v2.session_id, sessionId));
      mockedFetchPullRequestByNumber.mockResolvedValue(
        ownPrFacts({ headSha: 'other-head', commitShas: ['a', 'b'] })
      );

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.refreshAssociatedPullRequest({ sessionId });

      expect(result.associatedPr).toBeNull();
      expect(await readCacheRows()).toHaveLength(0);
    });

    it('accepts when the session head SHA is one of the PR commits', async () => {
      await db
        .update(cli_sessions_v2)
        .set({ pr_head_sha: 'session-sha' })
        .where(eq(cli_sessions_v2.session_id, sessionId));
      mockedFetchPullRequestByNumber.mockResolvedValue(
        ownPrFacts({ headSha: 'other-head', commitShas: ['a', 'session-sha'] })
      );

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.refreshAssociatedPullRequest({ sessionId });

      expect(result.associatedPr).toMatchObject({ number: 7, state: 'open' });
      expect(await readCacheRows()).toHaveLength(1);
    });

    it('verifies the PR when its head ref is the branch the session reported pushing', async () => {
      // The session recorded `feature/z` as its branch but pushed the PR from
      // `feature/pushed`, which is the branch the CLI reported with the link.
      const pushedBranch = 'feature/pushed';
      await db
        .update(cli_sessions_v2)
        .set({ pr_head_ref: pushedBranch, pr_head_sha: 'abc123' })
        .where(eq(cli_sessions_v2.session_id, sessionId));
      mockedFetchPullRequestByNumber.mockResolvedValue(
        ownPrFacts({ headRef: pushedBranch, headSha: 'abc123' })
      );

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.refreshAssociatedPullRequest({ sessionId });

      expect(result.associatedPr).toMatchObject({ number: 7, state: 'open' });
      expect(await readCacheRows()).toHaveLength(1);
      const [sessionRow] = await db
        .select({ verifiedAt: cli_sessions_v2.pr_link_verified_at })
        .from(cli_sessions_v2)
        .where(eq(cli_sessions_v2.session_id, sessionId));
      expect(sessionRow.verifiedAt).not.toBeNull();
    });

    it('returns null for a non-GitHub session without calling GitHub', async () => {
      await db
        .update(cli_sessions_v2)
        .set({ platform: 'gitlab' })
        .where(eq(cli_sessions_v2.session_id, sessionId));

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.refreshAssociatedPullRequest({
        sessionId,
      });

      expect(mockedFetchPullRequestByNumber).not.toHaveBeenCalled();
      expect(result.associatedPr).toBeNull();
    });

    it('shows nothing and does not call GitHub when the repo/branch identity is missing', async () => {
      await db
        .update(cli_sessions_v2)
        .set({ git_url: null, git_branch: null })
        .where(eq(cli_sessions_v2.session_id, sessionId));

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.refreshAssociatedPullRequest({
        sessionId,
      });

      expect(mockedFetchPullRequestByNumber).not.toHaveBeenCalled();
      expect(result.associatedPr).toBeNull();
      expect(await readCacheRows()).toHaveLength(0);
    });

    it('keeps one cache row per PR identity across repeated refreshes', async () => {
      mockedFetchPullRequestByNumber.mockResolvedValue(ownPrFacts({ headSha: 's1' }));

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await caller.cliSessionsV2.refreshAssociatedPullRequest({ sessionId });

      // Move pr_last_synced_at back so the throttle releases, then refresh again.
      await db
        .update(github_branch_pull_requests)
        .set({ pr_last_synced_at: new Date(Date.now() - 90_000).toISOString() })
        .where(
          and(
            eq(github_branch_pull_requests.git_url, SESSION_GIT_URL),
            eq(github_branch_pull_requests.owned_by_user_id, regularUser.id)
          )
        );

      mockedFetchPullRequestByNumber.mockResolvedValue(ownPrFacts({ headSha: 's2' }));
      await caller.cliSessionsV2.refreshAssociatedPullRequest({ sessionId });

      const rows = await readCacheRows();
      expect(rows).toHaveLength(1);
      expect(rows[0].pr_head_sha).toBe('s2');
    });

    it('keeps a different branch-cache PR and adds the session PR keyed by identity', async () => {
      // The cache already holds a DIFFERENT PR (99) on the same branch.
      await db.insert(github_branch_pull_requests).values({
        git_url: SESSION_GIT_URL,
        git_branch: SESSION_BRANCH,
        owned_by_user_id: regularUser.id,
        pr_url: 'https://github.com/kilo/repo/pull/99',
        pr_number: 99,
        pr_state: 'open',
        pr_title: 'other PR',
        pr_head_sha: 'other-sha',
        pr_last_synced_at: new Date(Date.now() - 90_000).toISOString(),
      });

      mockedFetchPullRequestByNumber.mockResolvedValue(ownPrFacts());

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.refreshAssociatedPullRequest({
        sessionId,
      });

      expect(result.associatedPr).toMatchObject({
        url: SESSION_PR_URL,
        number: 7,
        state: 'open',
      });

      // Both PRs coexist: the identity-keyed cache row for PR 7 is added and
      // the unrelated PR 99 row is untouched.
      const rows = await readCacheRows();
      expect(rows).toHaveLength(2);
      const byNumber = new Map(rows.map(row => [row.pr_number, row]));
      expect(byNumber.get(7)).toMatchObject({ pr_url: SESSION_PR_URL, pr_number: 7 });
      expect(byNumber.get(99)).toMatchObject({ pr_url: 'https://github.com/kilo/repo/pull/99' });
    });

    it('short-circuits on the recent-sync throttle when the session link is verified and matches', async () => {
      await db
        .update(cli_sessions_v2)
        .set({ pr_link_verified_at: new Date().toISOString() })
        .where(eq(cli_sessions_v2.session_id, sessionId));
      await db.insert(github_branch_pull_requests).values({
        git_url: SESSION_GIT_URL,
        git_branch: SESSION_BRANCH,
        owned_by_user_id: regularUser.id,
        pr_url: SESSION_PR_URL,
        pr_number: 7,
        pr_state: 'open',
        pr_title: 'recent',
        pr_head_sha: 'fresh',
      });

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.refreshAssociatedPullRequest({
        sessionId,
      });

      expect(mockedFetchPullRequestByNumber).not.toHaveBeenCalled();
      expect(result.associatedPr).toMatchObject({ number: 7, state: 'open' });
    });

    it('updates the matching cache row when the stored link has a trailing subpath', async () => {
      // Cache row holds the same PR (canonical URL) with stale fields.
      await db.insert(github_branch_pull_requests).values({
        git_url: SESSION_GIT_URL,
        git_branch: SESSION_BRANCH,
        owned_by_user_id: regularUser.id,
        pr_url: SESSION_PR_URL,
        pr_number: 7,
        pr_state: 'open',
        pr_title: 'stale',
        pr_head_sha: 'old-sha',
        pr_last_synced_at: new Date(Date.now() - 90_000).toISOString(),
      });

      // Session stores a subpath link that names the same PR.
      await db
        .update(cli_sessions_v2)
        .set({ pr_url: 'https://github.com/kilo/repo/pull/7/files' })
        .where(eq(cli_sessions_v2.session_id, sessionId));

      mockedFetchPullRequestByNumber.mockResolvedValue(ownPrFacts({ headSha: 'new-sha' }));

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.refreshAssociatedPullRequest({
        sessionId,
      });

      expect(result.associatedPr).toMatchObject({ number: 7, state: 'open' });

      const rows = await readCacheRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        pr_url: SESSION_PR_URL,
        pr_number: 7,
        pr_head_sha: 'new-sha',
      });
    });

    it('maps GitHubRateLimitError to TOO_MANY_REQUESTS', async () => {
      const resetAt = new Date('2099-01-01T00:00:00Z');
      mockedFetchPullRequestByNumber.mockRejectedValue(
        new githubAdapter.GitHubRateLimitError(resetAt)
      );

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      await expect(
        caller.cliSessionsV2.refreshAssociatedPullRequest({ sessionId })
      ).rejects.toMatchObject({
        code: 'TOO_MANY_REQUESTS',
      });
    });

    it('throws NOT_FOUND when the session belongs to a different user', async () => {
      const caller = await createCallerForRouter(testRouter, otherUser.id);
      await expect(
        caller.cliSessionsV2.refreshAssociatedPullRequest({ sessionId })
      ).rejects.toThrow('Session not found');
      expect(mockedFetchPullRequestByNumber).not.toHaveBeenCalled();
    });

    it('rejects org-scoped refreshes for a user who is not a current org member', async () => {
      const [otherOrg] = await db
        .insert(organizations)
        .values({
          name: 'Refresh PR Org Access Test',
          created_by_kilo_user_id: regularUser.id,
        })
        .returning();

      // Session row ties regularUser to the org even though they have no
      // membership row — simulates stale access after org removal.
      await db
        .update(cli_sessions_v2)
        .set({ organization_id: otherOrg.id })
        .where(eq(cli_sessions_v2.session_id, sessionId));

      try {
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        await expect(
          caller.cliSessionsV2.refreshAssociatedPullRequest({ sessionId })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
        expect(mockedFetchPullRequestByNumber).not.toHaveBeenCalled();
      } finally {
        await db
          .update(cli_sessions_v2)
          .set({ organization_id: null })
          .where(eq(cli_sessions_v2.session_id, sessionId));
        await db.delete(organizations).where(eq(organizations.id, otherOrg.id));
      }
    });

    it('rejects org-scoped refreshes for a non-member even when the PR row is fresh enough to hit the throttle', async () => {
      const [otherOrg] = await db
        .insert(organizations)
        .values({
          name: 'Refresh PR Throttle Bypass Test',
          created_by_kilo_user_id: regularUser.id,
        })
        .returning();

      await db
        .update(cli_sessions_v2)
        .set({
          organization_id: otherOrg.id,
          pr_link_verified_at: new Date().toISOString(),
        })
        .where(eq(cli_sessions_v2.session_id, sessionId));

      // Fresh cache row owned by the *org* that would normally short-circuit
      // via the throttle.
      await db.insert(github_branch_pull_requests).values({
        git_url: SESSION_GIT_URL,
        git_branch: SESSION_BRANCH,
        owned_by_organization_id: otherOrg.id,
        pr_url: 'https://github.com/kilo/repo/pull/42',
        pr_number: 42,
        pr_state: 'open',
        pr_title: 'Should not leak',
        pr_head_sha: 'leaky-sha',
      });

      try {
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        // Must throw UNAUTHORIZED — the throttle must not bypass the org
        // membership re-check, even when cached PR metadata is available.
        await expect(
          caller.cliSessionsV2.refreshAssociatedPullRequest({ sessionId })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
        expect(mockedFetchPullRequestByNumber).not.toHaveBeenCalled();
      } finally {
        await db
          .update(cli_sessions_v2)
          .set({ organization_id: null, pr_link_verified_at: null })
          .where(eq(cli_sessions_v2.session_id, sessionId));
        await db.delete(organizations).where(eq(organizations.id, otherOrg.id));
      }
    });
  });

  describe('search ordering', () => {
    const olderCreatedNewerUpdated = 'ses_search_sort_old_created';
    const newerCreatedOlderUpdated = 'ses_search_sort_new_created';
    const searchableTitle = 'mobile-search-sort-fixture';

    beforeEach(async () => {
      await db.insert(cli_sessions_v2).values([
        {
          session_id: olderCreatedNewerUpdated,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
          title: searchableTitle,
          created_at: '2026-01-01T10:00:00.000Z',
          updated_at: '2026-01-04T10:00:00.000Z',
        },
        {
          session_id: newerCreatedOlderUpdated,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
          title: searchableTitle,
          created_at: '2026-01-03T10:00:00.000Z',
          updated_at: '2026-01-02T10:00:00.000Z',
        },
      ]);
    });

    afterEach(async () => {
      await db
        .delete(cli_sessions_v2)
        .where(
          inArray(cli_sessions_v2.session_id, [olderCreatedNewerUpdated, newerCreatedOlderUpdated])
        );
    });

    it('defaults search to updated_at descending', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({
        search_string: searchableTitle,
      });

      expect(result.results.map(session => session.session_id)).toEqual([
        olderCreatedNewerUpdated,
        newerCreatedOlderUpdated,
      ]);
    });

    it('orders search by created_at descending when requested', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({
        search_string: searchableTitle,
        orderBy: 'created_at',
      });

      expect(result.results.map(session => session.session_id)).toEqual([
        newerCreatedOlderUpdated,
        olderCreatedNewerUpdated,
      ]);
    });
  });

  describe('search cursor paging', () => {
    const needle = 'cursor-paging-search-fixture';
    const sessionA = 'ses_cursor_paging_a_0001';
    const sessionB = 'ses_cursor_paging_b_0001';
    const sessionC = 'ses_cursor_paging_c_0001';
    const allIds = [sessionA, sessionB, sessionC];

    beforeEach(async () => {
      await db.insert(cli_sessions_v2).values([
        {
          session_id: sessionA,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
          title: `${needle} alpha`,
          updated_at: '2026-01-03T10:00:00.000Z',
        },
        {
          session_id: sessionB,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
          title: `${needle} beta`,
          updated_at: '2026-01-02T10:00:00.000Z',
        },
        {
          session_id: sessionC,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cloud-agent',
          title: `${needle} gamma`,
          updated_at: '2026-01-01T10:00:00.000Z',
        },
      ]);
    });

    afterEach(async () => {
      await db.delete(cli_sessions_v2).where(inArray(cli_sessions_v2.session_id, allIds));
    });

    it('returns the first page with nextCursor pointing at the remaining rows', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({ search_string: needle, limit: 2 });

      expect(result.results).toHaveLength(2);
      expect(result.offset).toBe(0);
      expect(result.nextCursor).toBe(2);
      // Default sort is updated_at descending.
      expect(result.results.map(s => s.session_id)).toEqual([sessionA, sessionB]);
    });

    it('returns the remaining row with nextCursor null on the cursor page', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const page1 = await caller.cliSessionsV2.search({ search_string: needle, limit: 2 });
      const page1Ids = new Set(page1.results.map(s => s.session_id));

      const page2 = await caller.cliSessionsV2.search({
        search_string: needle,
        limit: 2,
        cursor: 2,
      });

      expect(page2.results).toHaveLength(1);
      expect(page2.offset).toBe(2);
      expect(page2.nextCursor).toBeNull();
      expect(page1Ids.has(page2.results[0].session_id)).toBe(false);
      expect(page2.results[0].session_id).toBe(sessionC);
    });

    it('prefers cursor over legacy offset when both arrive', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({
        search_string: needle,
        limit: 2,
        cursor: 2,
        offset: 0,
      });

      expect(result.offset).toBe(2);
      expect(result.results).toHaveLength(1);
    });

    it('offsets from zero when only legacy offset is supplied', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({
        search_string: needle,
        limit: 2,
        offset: 0,
      });

      expect(result.results).toHaveLength(2);
      expect(result.offset).toBe(0);
    });

    it('returns null nextCursor on a page past the last row', async () => {
      // A cursor beyond the result set yields an empty page. `hasMore` is
      // false there, so paging stops instead of handing back the same cursor.
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({
        search_string: needle,
        limit: 2,
        cursor: 4,
      });

      expect(result.results).toEqual([]);
      expect(result.nextCursor).toBeNull();
    });
  });

  describe('list / search hide never-ingested placeholders', () => {
    // Bare POST /api/session placeholders: title/status/cost NULL and platform
    // still at the column default 'unknown'. Content may still exist in DO/R2;
    // the four-column conjunction is only a list/search visibility predicate.
    const placeholderId = 'ses_hide_placeholder_bare_0001';
    const titledUnknownId = 'ses_hide_placeholder_titled_0001';
    const statusUnknownId = 'ses_hide_placeholder_status_0001';
    const costOnlyZeroId = 'ses_hide_placeholder_cost0_0001';
    const normalCliId = 'ses_hide_placeholder_cli_0001';
    const allSessionIds = [
      placeholderId,
      titledUnknownId,
      statusUnknownId,
      costOnlyZeroId,
      normalCliId,
    ];

    beforeEach(async () => {
      const baseTime = Date.parse('2026-06-01T12:00:00.000Z');
      await db.insert(cli_sessions_v2).values([
        {
          session_id: placeholderId,
          kilo_user_id: regularUser.id,
          // defaults: created_on_platform 'unknown', title/status/cost NULL
          created_at: new Date(baseTime).toISOString(),
          updated_at: new Date(baseTime).toISOString(),
        },
        {
          session_id: titledUnknownId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'unknown',
          title: 'titled but still unknown platform',
          created_at: new Date(baseTime + 1000).toISOString(),
          updated_at: new Date(baseTime + 1000).toISOString(),
        },
        {
          session_id: statusUnknownId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'unknown',
          status: 'running',
          created_at: new Date(baseTime + 2000).toISOString(),
          updated_at: new Date(baseTime + 2000).toISOString(),
        },
        {
          session_id: costOnlyZeroId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'unknown',
          // Metrics emission can persist 0 (writer clamps with Math.max(0, …))
          // while no metadata projection ever succeeded.
          total_cost_microdollars: 0,
          created_at: new Date(baseTime + 3000).toISOString(),
          updated_at: new Date(baseTime + 3000).toISOString(),
        },
        {
          session_id: normalCliId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cli',
          title: 'normal cli session',
          status: 'completed',
          created_at: new Date(baseTime + 4000).toISOString(),
          updated_at: new Date(baseTime + 4000).toISOString(),
        },
      ]);
    });

    afterEach(async () => {
      await db.delete(cli_sessions_v2).where(inArray(cli_sessions_v2.session_id, allSessionIds));
    });

    it('list omits bare placeholder rows', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.list({});
      const ids = result.cliSessions.map(session => session.session_id);

      expect(ids).not.toContain(placeholderId);
    });

    it('list returns a row with a title even when platform is still unknown', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.list({});
      const ids = result.cliSessions.map(session => session.session_id);

      expect(ids).toContain(titledUnknownId);
    });

    it('list returns a row with a status even when title is null and platform is unknown', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.list({});
      const ids = result.cliSessions.map(session => session.session_id);

      expect(ids).toContain(statusUnknownId);
    });

    it('list returns a row with only total_cost_microdollars set (including zero)', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.list({});
      const ids = result.cliSessions.map(session => session.session_id);

      expect(ids).toContain(costOnlyZeroId);
      const costOnly = result.cliSessions.find(session => session.session_id === costOnlyZeroId);
      expect(costOnly?.total_cost_microdollars).toBe(0);
    });

    it('list returns a normal cli session and keeps pagination stable with placeholders interleaved', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      // Fixtures are ordered by created_at; placeholders sit between visible
      // rows. limit=2 over created_at should page only visible rows.
      const page1 = await caller.cliSessionsV2.list({
        limit: 2,
        orderBy: 'created_at',
      });
      const page1Ids = page1.cliSessions.map(session => session.session_id);

      expect(page1Ids).toEqual([normalCliId, costOnlyZeroId]);
      expect(page1Ids).not.toContain(placeholderId);
      expect(page1.nextCursor).not.toBeNull();

      const page2 = await caller.cliSessionsV2.list({
        limit: 2,
        orderBy: 'created_at',
        cursor: page1.nextCursor!,
      });
      const page2Ids = page2.cliSessions.map(session => session.session_id);

      expect(page2Ids).toEqual([statusUnknownId, titledUnknownId]);
      expect(page2Ids).not.toContain(placeholderId);
    });

    it('search by exact session_id does not return a bare placeholder', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({
        search_string: placeholderId,
      });

      expect(result.results.map(session => session.session_id)).not.toContain(placeholderId);
    });
  });

  describe('list / search sharedOnly', () => {
    const sharedId = 'ses_shared_only_published_0001';
    const unsharedId = 'ses_shared_only_private_0001';
    const sharedPublicId = '11111111-1111-4111-8111-111111111111';

    beforeEach(async () => {
      await db.insert(cli_sessions_v2).values([
        {
          session_id: sharedId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cli',
          title: 'published session',
          public_id: sharedPublicId,
        },
        {
          session_id: unsharedId,
          kilo_user_id: regularUser.id,
          created_on_platform: 'cli',
          title: 'private session',
        },
      ]);
    });

    afterEach(async () => {
      await db
        .delete(cli_sessions_v2)
        .where(inArray(cli_sessions_v2.session_id, [sharedId, unsharedId]));
    });

    it('list with sharedOnly returns only sessions that have a public_id', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.list({ sharedOnly: true });
      const ids = result.cliSessions.map(session => session.session_id);

      expect(ids).toContain(sharedId);
      expect(ids).not.toContain(unsharedId);
      expect(
        result.cliSessions.find(session => session.session_id === sharedId)
      ).not.toHaveProperty('public_id');
    });

    it('search with sharedOnly returns only sessions that have a public_id', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.search({
        search_string: 'session',
        sharedOnly: true,
      });
      const ids = result.results.map(session => session.session_id);

      expect(ids).toContain(sharedId);
      expect(ids).not.toContain(unsharedId);
      expect(result.results.find(session => session.session_id === sharedId)).not.toHaveProperty(
        'public_id'
      );
    });
  });

  describe('share result', () => {
    const sessionId = 'ses_share_public_id_0001';

    beforeEach(async () => {
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        kilo_user_id: regularUser.id,
        title: 'Shared session',
      });
    });

    afterEach(async () => {
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
    });

    it('returns the public_id the worker wrote beside the token', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            success: true,
            share_token: 'test.share.token',
            public_id: '22222222-2222-4222-8222-222222222222',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
      try {
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        await expect(caller.cliSessionsV2.share({ session_id: sessionId })).resolves.toEqual({
          share_token: 'test.share.token',
          public_id: '22222222-2222-4222-8222-222222222222',
        });
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  describe('getSharedSession', () => {
    let fetchSharedSession: jest.MockedFunction<typeof FetchSharedSessionType>;

    beforeEach(() => {
      const { fetchSharedSession: imported } = jest.requireMock('@/lib/session-ingest-client') as {
        fetchSharedSession: jest.MockedFunction<typeof FetchSharedSessionType>;
      };
      fetchSharedSession = imported;
      fetchSharedSession.mockReset();
    });

    it('maps retryable unavailability to SERVICE_UNAVAILABLE with its Retry-After', async () => {
      fetchSharedSession.mockRejectedValueOnce(new SessionIngestUnavailableError(7));
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const rejection = await caller.cliSessionsV2
        .getSharedSession({ share_token: 'share.jwt.token' })
        .catch(caught => caught);

      expect(rejection).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Failed to fetch shared session',
      });
      expect(rejection.cause).toBeInstanceOf(SessionIngestUnavailableError);
      expect(sessionIngestResponseHeaders([rejection])).toEqual({ 'Retry-After': '7' });
    });

    it('maps an upstream timeout to SERVICE_UNAVAILABLE', async () => {
      fetchSharedSession.mockRejectedValueOnce(new ServiceFetchTimeoutError(8000));
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      const rejection = await caller.cliSessionsV2
        .getSharedSession({ share_token: 'share.jwt.token' })
        .catch(caught => caught);

      expect(rejection).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Failed to fetch shared session',
      });
      expect(rejection.cause).toBeInstanceOf(ServiceFetchTimeoutError);
    });
  });

  describe('share size result', () => {
    const sessionId = 'ses_share_oversized_info_0001';
    beforeEach(async () => {
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        kilo_user_id: regularUser.id,
        title: 'Large session',
      });
    });

    afterEach(async () => {
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
    });

    it('returns PAYLOAD_TOO_LARGE with the size message from an HTTP 413', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ success: false, error: 'share_snapshot_too_large' }), {
          status: 413,
        })
      );
      try {
        const caller = await createCallerForRouter(testRouter, regularUser.id);
        await expect(caller.cliSessionsV2.share({ session_id: sessionId })).rejects.toMatchObject({
          code: 'PAYLOAD_TOO_LARGE',
          message: 'Session details are too large to share. Existing links are unchanged.',
        });
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  describe('unshare', () => {
    const sessionId = 'ses_unshare_owner_only_0001';

    beforeEach(async () => {
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        kilo_user_id: regularUser.id,
        created_on_platform: 'cli',
        title: 'shared session',
        public_id: '22222222-2222-4222-8222-222222222222',
      });
    });

    afterEach(async () => {
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
    });

    it('is owner-only and maps worker 404 to not found', async () => {
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ success: false, error: 'session_not_found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      try {
        const otherCaller = await createCallerForRouter(testRouter, otherUser.id);
        await expect(
          otherCaller.cliSessionsV2.unshare({ session_id: sessionId })
        ).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
        expect(fetchSpy).not.toHaveBeenCalled();

        const ownerCaller = await createCallerForRouter(testRouter, regularUser.id);
        await expect(
          ownerCaller.cliSessionsV2.unshare({ session_id: sessionId })
        ).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
        expect(fetchSpy).toHaveBeenCalledWith(
          `https://test-ingest.example.com/api/session/${encodeURIComponent(sessionId)}/unshare`,
          expect.objectContaining({ method: 'POST' })
        );
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  describe('rename CLI notify', () => {
    const sessionId = 'ses_rename_notify_test_abc12';

    beforeEach(async () => {
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        kilo_user_id: regularUser.id,
        created_on_platform: 'cli',
        title: 'original title',
      });
    });

    afterEach(async () => {
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
    });

    it('notifies session-ingest with the renamed sessionId, title, and user after success', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.rename({
        session_id: sessionId,
        title: 'web renamed title',
      });

      expect(result).toEqual({ title: 'web renamed title' });
      expect(mockedNotifyCliSessionRenamed).not.toHaveBeenCalled();

      await flushAfterCallbacks();

      expect(mockedNotifyCliSessionRenamed).toHaveBeenCalledTimes(1);
      expect(mockedNotifyCliSessionRenamed).toHaveBeenCalledWith({
        sessionId,
        title: 'web renamed title',
        organizationId: null,
        credential: regularUser.id,
      });
    });

    it('still returns the renamed title when the CLI notify helper fails', async () => {
      const notifyError = new Error('ingest unavailable');
      mockedNotifyCliSessionRenamed.mockRejectedValue(notifyError);

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.rename({
        session_id: sessionId,
        title: 'still renamed',
      });

      expect(result).toEqual({ title: 'still renamed' });

      await flushAfterCallbacks();

      expect(mockedNotifyCliSessionRenamed).toHaveBeenCalledWith({
        sessionId,
        title: 'still renamed',
        organizationId: null,
        credential: regularUser.id,
      });
      expect(mockedCaptureException).toHaveBeenCalledWith(
        notifyError,
        expect.objectContaining({
          tags: { source: 'cli-sessions-v2-router', endpoint: 'rename-notify' },
          extra: { sessionId },
        })
      );

      const [persisted] = await db
        .select({ title: cli_sessions_v2.title })
        .from(cli_sessions_v2)
        .where(eq(cli_sessions_v2.session_id, sessionId));
      expect(persisted?.title).toBe('still renamed');
    });

    it('reports a rate-limited credential as its own error instead of the dropped caller answer', async () => {
      const rateLimited = new SessionIngestCredentialUnavailableError('mint', 'rate_limited', 34);
      jest.mocked(sessionIngestUserCredential).mockRejectedValueOnce(rateLimited);

      const caller = await createCallerForRouter(testRouter, regularUser.id);
      const result = await caller.cliSessionsV2.rename({
        session_id: sessionId,
        title: 'rate limited rename',
      });

      expect(result).toEqual({ title: 'rate limited rename' });
      await flushAfterCallbacks();

      expect(mockedNotifyCliSessionRenamed).not.toHaveBeenCalled();
      expect(mockedCaptureException).toHaveBeenCalledTimes(1);
      const [captured, context] = mockedCaptureException.mock.calls[0]!;
      expect((captured as Error).name).toBe('SessionIngestRenameNotifySkippedError');
      expect((captured as Error).cause).toBe(rateLimited);
      expect(context).toEqual({
        tags: {
          source: 'cli-sessions-v2-router',
          endpoint: 'rename-notify',
          credential_stage: 'mint',
          credential_reason: 'rate_limited',
        },
        extra: { sessionId },
      });
      // The server Sentry beforeSend evaluates this value: the report is not the class
      // it drops for the caller's expected answer.
      expect(isExpectedSessionIngestCredentialFailure(captured)).toBe(false);
    });

    it('does not notify when the session is not found', async () => {
      const caller = await createCallerForRouter(testRouter, regularUser.id);

      await expect(
        caller.cliSessionsV2.rename({
          session_id: 'ses_does_not_exist_zzzzzz',
          title: 'nope',
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });

      await flushAfterCallbacks();
      expect(mockedNotifyCliSessionRenamed).not.toHaveBeenCalled();
    });
  });
});
