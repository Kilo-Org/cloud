import { createHash } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  cli_sessions_v2,
  cloud_agent_sessions,
  cloud_agent_session_runs,
  cloud_agent_worktrees,
  github_branch_pull_requests,
  type User,
} from '@kilocode/db/schema';
import { eq, inArray, sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SessionSummary } from '@kilocode/worker-utils/session-sync-internal-contract';
import type { WorktreeSessionManifestEntry } from '@kilocode/session-ingest-contracts';
import type { HostedSummaryRead } from './session-sync-summaries';

const mockGetSummaries =
  jest.fn<
    (
      scope: { userId: string; organizationId: string | null },
      ids: readonly string[]
    ) => Promise<HostedSummaryRead<SessionSummary[]>>
  >();

import type * as WorktreeSessionManifest from './worktree-session-manifest';

const mockReadWorkspaceRegistryRows = jest.fn();
const mockAfter = jest.fn();

jest.mock('next/server', () => ({
  after: (callback: () => void) => mockAfter(callback),
}));

jest.mock('./session-sync-summaries', () => ({
  getHostedSessionSummaries: (...args: Parameters<typeof mockGetSummaries>) =>
    mockGetSummaries(...args),
  logHostedSummaryFallback: jest.fn(),
}));

jest.mock('./worktree-session-manifest', () => {
  const actual = jest.requireActual<typeof WorktreeSessionManifest>('./worktree-session-manifest');
  return {
    ...actual,
    readWorkspaceRegistryRows: (...args: Parameters<typeof actual.readWorkspaceRegistryRows>) => {
      mockReadWorkspaceRegistryRows(...args);
      return actual.readWorkspaceRegistryRows(...args);
    },
  };
});

import type {
  createWorkspaceReadContext as CreateWorkspaceReadContext,
  hydrateWorkspaceSummaries as HydrateWorkspaceSummaries,
  readWorkspaceChatPage as ReadWorkspaceChatPage,
  readWorkspaceDirectory as ReadWorkspaceDirectory,
  readWorkspaceStackDirectory as ReadWorkspaceStackDirectory,
  workspaceDirectoryQuery as WorkspaceDirectoryQuery,
  workspaceStackDirectoryQuery as WorkspaceStackDirectoryQuery,
  workspaceSummaryHydrationQuery as WorkspaceSummaryHydrationQuery,
} from './workspace-read-model-queries';
import type {
  listWorkspaceSummaries as ListWorkspaceSummaries,
  readWorkspaceSummaries as ReadWorkspaceSummaries,
} from './workspace-read-model';

let createWorkspaceReadContext: typeof CreateWorkspaceReadContext;
let readWorkspaceDirectory: typeof ReadWorkspaceDirectory;
let readWorkspaceStackDirectory: typeof ReadWorkspaceStackDirectory;
let readWorkspaceChatPage: typeof ReadWorkspaceChatPage;
let hydrateWorkspaceSummaries: typeof HydrateWorkspaceSummaries;
let listWorkspaceSummaries: typeof ListWorkspaceSummaries;
let readWorkspaceSummaries: typeof ReadWorkspaceSummaries;
let workspaceDirectoryQuery: typeof WorkspaceDirectoryQuery;
let workspaceStackDirectoryQuery: typeof WorkspaceStackDirectoryQuery;
let workspaceSummaryHydrationQuery: typeof WorkspaceSummaryHydrationQuery;

const USER_ID = 'oauth/github|manifest-read-model';
const GIT_URL = 'https://github.com/manifest-tests/repository';
const BRANCH = 'feature/manifest';
const UUID = '11111111-1111-4111-8111-111111111111';
const UUID_LEGACY = '22222222-2222-4222-8222-222222222222';
const WORKTREE = `worktree_${UUID}`;
const LEGACY_WORKTREE = `worktree_${UUID_LEGACY}`;
const CLOUD_1 = `workspace_${UUID}`;
const CLOUD_2 = `workspace_22222222-2222-4222-8222-222222222221`;
const CLOUD_3 = `workspace_33333333-3333-4333-8333-333333333333`;
const SESSION_1 = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const SESSION_2 = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
const SESSION_3 = 'ses_cccccccccccccccccccccccccc';
const SESSION_LEGACY = 'ses_dddddddddddddddddddddddddd';
const NOW = Date.now();
const DAY = 86_400_000;

let user: User;

function at(offset: number): string {
  return new Date(NOW - offset).toISOString();
}

function fixtureSessionId(label: string, index: number): string {
  return `ses_${label}_${String(index).padStart(25 - label.length, '0')}`;
}

function atMicros(offset: number, micros: number): string {
  const microsPart = String(micros).padStart(3, '0');
  return at(offset).replace(
    /\.(\d{3})Z$/,
    (_match, milliseconds: string) => `.${milliseconds}${microsPart}Z`
  );
}

function summary(
  sessionID: string,
  cloudAgentSessionId: string | null,
  overrides: Partial<SessionSummary> = {}
): SessionSummary {
  return {
    sessionID,
    tenant: { type: 'user', id: USER_ID },
    title: `chat ${sessionID}`,
    status: 'idle',
    statusUpdatedAt: NOW - 60_000,
    createdAt: NOW - 3 * DAY,
    updatedAt: NOW - 60_000,
    lastActivityAt: NOW - 60_000,
    cloudAgentSessionId,
    createdOnPlatform: 'cloud-agent-web',
    ...overrides,
  };
}

const summaries = new Map<string, SessionSummary>([
  [
    SESSION_1,
    summary(SESSION_1, CLOUD_1, {
      title: 'Root chat',
      createdAt: NOW - 3 * DAY,
      lastActivityAt: NOW - 2 * 60 * 60_000,
    }),
  ],
  [
    SESSION_2,
    summary(SESSION_2, CLOUD_2, {
      title: 'Busy chat',
      status: 'busy',
      statusUpdatedAt: NOW - 60_000,
      createdAt: NOW - 2 * DAY,
      lastActivityAt: NOW - 60_000,
    }),
  ],
  [
    SESSION_3,
    summary(SESSION_3, CLOUD_3, {
      title: 'Waiting chat',
      status: 'question',
      statusUpdatedAt: NOW - 5 * 60_000,
      createdAt: NOW - DAY,
      lastActivityAt: NOW - 5 * 60_000,
    }),
  ],
]);

async function seed() {
  await db.insert(cloud_agent_worktrees).values([
    {
      worktree_id: WORKTREE,
      kilo_user_id: USER_ID,
      git_url: GIT_URL,
      git_branch: BRANCH,
      base_branch: 'main',
      created_at: at(3 * DAY),
      last_activity_at: at(60_000),
      tab_order: [SESSION_2, SESSION_1],
      closed_session_ids: [SESSION_3],
      session_manifest: [
        { sessionId: SESSION_1, cloudAgentSessionId: CLOUD_1, createdAt: at(3 * DAY) },
        { sessionId: SESSION_2, cloudAgentSessionId: CLOUD_2, createdAt: at(2 * DAY) },
        { sessionId: SESSION_3, cloudAgentSessionId: CLOUD_3, createdAt: at(DAY) },
      ],
    },
    {
      worktree_id: LEGACY_WORKTREE,
      kilo_user_id: USER_ID,
      git_url: GIT_URL,
      git_branch: 'feature/legacy',
      created_at: at(2 * DAY),
    },
  ]);
  await db.insert(github_branch_pull_requests).values({
    git_url: GIT_URL,
    git_branch: BRANCH,
    owned_by_user_id: USER_ID,
    owned_by_organization_id: null,
    pr_url: `${GIT_URL}/pull/7`,
    pr_number: 7,
    pr_state: 'open',
    pr_title: 'Manifest workspace',
    pr_last_synced_at: at(60_000),
  });
  await db.insert(cloud_agent_sessions).values([
    {
      cloud_agent_session_id: CLOUD_1,
      kilo_session_id: SESSION_1,
      initial_message_id: `msg_${UUID}`,
      created_at: at(3 * DAY),
    },
  ]);
  await db.insert(cloud_agent_session_runs).values({
    cloud_agent_session_id: CLOUD_1,
    message_id: 'msg-run-1',
    status: 'accepted',
    queued_at: at(60_000),
  });
  await db.insert(cli_sessions_v2).values({
    session_id: SESSION_LEGACY,
    kilo_user_id: USER_ID,
    version: 2,
    title: 'Legacy chat',
    cloud_agent_session_id: `workspace_${UUID_LEGACY}`,
    cloud_agent_worktree_id: LEGACY_WORKTREE,
    created_on_platform: 'cloud-agent-web',
    created_at: at(2 * DAY),
    updated_at: at(DAY),
  });
}

beforeAll(async () => {
  user = await insertTestUser({ id: USER_ID, is_admin: false });
  expect(user.id).toBe(USER_ID);
  ({
    createWorkspaceReadContext,
    readWorkspaceDirectory,
    readWorkspaceStackDirectory,
    readWorkspaceChatPage,
    hydrateWorkspaceSummaries,
    workspaceDirectoryQuery,
    workspaceStackDirectoryQuery,
    workspaceSummaryHydrationQuery,
  } = await import('./workspace-read-model-queries'));
  ({ listWorkspaceSummaries, readWorkspaceSummaries } = await import('./workspace-read-model'));
});

/** Appends a membership entry, as a PostgreSQL backfill would, without adopting Session Sync. */
async function appendManifestEntry(entry: WorktreeSessionManifestEntry): Promise<void> {
  const [row] = await db
    .select({ sessionManifest: cloud_agent_worktrees.session_manifest })
    .from(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.worktree_id, WORKTREE));
  const manifest = row?.sessionManifest ?? [];
  await db
    .update(cloud_agent_worktrees)
    .set({ session_manifest: [...manifest, entry] })
    .where(eq(cloud_agent_worktrees.worktree_id, WORKTREE));
}

beforeEach(async () => {
  jest.clearAllMocks();
  await db
    .delete(cloud_agent_worktrees)
    .where(inArray(cloud_agent_worktrees.kilo_user_id, [USER_ID]));
  await db
    .delete(github_branch_pull_requests)
    .where(eq(github_branch_pull_requests.owned_by_user_id, USER_ID));
  await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, USER_ID));
  await db
    .delete(cloud_agent_sessions)
    .where(inArray(cloud_agent_sessions.cloud_agent_session_id, [CLOUD_1, CLOUD_2, CLOUD_3]));
  await seed();
  mockGetSummaries.mockImplementation(async (_scope, ids) => ({
    ok: true,
    value: ids.flatMap(id => {
      const found = summaries.get(id);
      return found === undefined ? [] : [found];
    }),
  }));
});

const scope = { userId: USER_ID, organizationId: null };

describe('manifest workspace directory', () => {
  it('reads the workspace chats from the manifest and the legacy workspace from its rows', async () => {
    const rows = await readWorkspaceDirectory(scope, {});
    expect(rows.map(row => row.worktreeId).sort()).toEqual([LEGACY_WORKTREE, WORKTREE].sort());

    const manifest = rows.find(row => row.worktreeId === WORKTREE);
    expect(manifest).toMatchObject({
      branch: BRANCH,
      gitUrl: GIT_URL,
      latest: { sessionId: SESSION_2, title: 'Busy chat', sessionStatus: 'busy' },
      pr: { pr_number: 7, pr_state: 'open' },
    });
    expect(manifest?.active.map(chat => chat.sessionId).sort()).toEqual(
      [SESSION_2, SESSION_3].sort()
    );

    const legacy = rows.find(row => row.worktreeId === LEGACY_WORKTREE);
    expect(legacy?.latest).toMatchObject({ sessionId: SESSION_LEGACY, title: 'Legacy chat' });
  });

  it('flags a manifest chat title only the manifest path knows', async () => {
    const rows = await readWorkspaceDirectory(scope, { search: 'waiting chat' });
    expect(rows.find(row => row.worktreeId === WORKTREE)?.searchMatch).toBe(true);
    expect(rows.find(row => row.worktreeId === LEGACY_WORKTREE)?.searchMatch).toBe(false);
  });

  it('does not hydrate manifest workspaces outside the requested stack', async () => {
    const unrelatedWorktree = 'worktree_99999999-9999-4999-8999-999999999999';
    const unrelatedSession = 'ses_99999999999999999999999999';
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: unrelatedWorktree,
      kilo_user_id: USER_ID,
      git_url: 'https://github.com/manifest-tests/unrelated',
      git_branch: 'feature/unrelated',
      created_at: at(DAY),
      session_manifest: [
        {
          sessionId: unrelatedSession,
          cloudAgentSessionId: 'workspace_99999999-9999-4999-8999-999999999999',
          createdAt: at(DAY),
        },
      ],
    });

    const rows = await readWorkspaceStackDirectory(scope, [WORKTREE], {});
    expect(rows.some(row => row.worktreeId === unrelatedWorktree)).toBe(false);
    const requestedSessionIds = mockGetSummaries.mock.calls.flatMap(call => call[1]);
    expect(requestedSessionIds).toContain(SESSION_1);
    expect(requestedSessionIds).not.toContain(unrelatedSession);
  });

  it('includes a same-repository PR base-ref-linked workspace without a parent', async () => {
    const linkedWorktree = 'worktree_88888888-8888-4888-8888-888888888888';
    const linkedSession = 'ses_88888888888888888888888888';
    await db
      .update(github_branch_pull_requests)
      .set({ pr_base_ref: 'feature/base' })
      .where(eq(github_branch_pull_requests.pr_number, 7));
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: linkedWorktree,
      kilo_user_id: USER_ID,
      git_url: GIT_URL,
      git_branch: 'feature/base',
      created_at: at(DAY),
      session_manifest: [
        {
          sessionId: linkedSession,
          cloudAgentSessionId: 'workspace_88888888-8888-4888-8888-888888888888',
          createdAt: at(DAY),
        },
      ],
    });

    const rows = await readWorkspaceStackDirectory(scope, [WORKTREE], {});
    expect(rows.map(row => row.worktreeId)).toContain(linkedWorktree);
  });

  it('matches a same-repository linked workspace with a differently formatted gitUrl', async () => {
    const linkedWorktree = 'worktree_88888888-8888-4888-8888-888888888888';
    const linkedSession = 'ses_88888888888888888888888888';
    await db
      .update(github_branch_pull_requests)
      .set({ pr_base_ref: 'feature/base' })
      .where(eq(github_branch_pull_requests.pr_number, 7));
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: linkedWorktree,
      kilo_user_id: USER_ID,
      git_url: 'https://GitHub.com/Manifest-Tests/Repository.git',
      git_branch: 'feature/base',
      created_at: at(DAY),
      session_manifest: [
        {
          sessionId: linkedSession,
          cloudAgentSessionId: 'workspace_88888888-8888-4888-8888-888888888888',
          createdAt: at(DAY),
        },
      ],
    });

    const rows = await readWorkspaceStackDirectory(scope, [WORKTREE], {});
    expect(rows.map(row => row.worktreeId)).toContain(linkedWorktree);
  });

  it('matches the stack gitUrl filter against normalized workspace URLs', async () => {
    const unnormalized = 'https://GitHub.com/Manifest-Tests/Repository.git';
    await db
      .update(cloud_agent_worktrees)
      .set({ git_url: unnormalized })
      .where(eq(cloud_agent_worktrees.worktree_id, WORKTREE));

    const rows = await readWorkspaceStackDirectory(scope, [WORKTREE], {
      gitUrl: `${GIT_URL}.git`,
    });
    expect(rows.map(row => row.worktreeId)).toContain(WORKTREE);
    expect(rows.find(row => row.worktreeId === WORKTREE)?.pr).toMatchObject({
      pr_number: 7,
      pr_state: 'open',
    });
  });

  it('links and hydrates a stack stored under a once-normalized PR URL', async () => {
    const raw = 'https://github.com/manifest-tests/repository.git/';
    const onceNormalized = 'https://github.com/manifest-tests/repository.git';
    const linkedWorktree = 'worktree_88888888-8888-4888-8888-888888888888';
    const linkedSession = 'ses_88888888888888888888888888';
    await db
      .update(cloud_agent_worktrees)
      .set({ git_url: raw })
      .where(eq(cloud_agent_worktrees.worktree_id, WORKTREE));
    await db
      .update(github_branch_pull_requests)
      .set({ git_url: onceNormalized, pr_base_ref: 'feature/base' })
      .where(eq(github_branch_pull_requests.pr_number, 7));
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: linkedWorktree,
      kilo_user_id: USER_ID,
      git_url: 'https://github.com/manifest-tests/repository.GIT',
      git_branch: 'feature/base',
      created_at: at(DAY),
      session_manifest: [
        {
          sessionId: linkedSession,
          cloudAgentSessionId: 'workspace_88888888-8888-4888-8888-888888888888',
          createdAt: at(DAY),
        },
      ],
    });

    const rows = await readWorkspaceStackDirectory(scope, [WORKTREE], {});
    expect(rows.map(row => row.worktreeId)).toContain(linkedWorktree);
    expect(rows.find(row => row.worktreeId === WORKTREE)?.pr).toMatchObject({
      pr_number: 7,
      pr_base_ref: 'feature/base',
    });
  });

  it('includes a same-repository child whose PR base is the requested workspace branch', async () => {
    const childWorktree = 'worktree_66666666-6666-4666-8666-666666666666';
    const childSession = fixtureSessionId('prchild', 0);
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: childWorktree,
      kilo_user_id: USER_ID,
      git_url: GIT_URL,
      git_branch: 'feature/child',
      created_at: at(DAY),
      session_manifest: [
        {
          sessionId: childSession,
          cloudAgentSessionId: 'workspace_66666666-6666-4666-8666-666666666666',
          createdAt: at(DAY),
        },
      ],
    });
    await db.insert(github_branch_pull_requests).values({
      git_url: GIT_URL,
      git_branch: 'feature/child',
      owned_by_user_id: USER_ID,
      owned_by_organization_id: null,
      pr_url: `${GIT_URL}/pull/9`,
      pr_number: 9,
      pr_state: 'open',
      pr_title: 'Child workspace',
      pr_base_ref: BRANCH,
      pr_last_synced_at: at(60_000),
    });
    mockGetSummaries.mockImplementation(async (_scope, ids) => ({
      ok: true,
      value: ids.flatMap(id => {
        const found = summaries.get(id);
        if (found) return [found];
        if (id !== childSession) return [];
        return [
          summary(id, 'workspace_66666666-6666-4666-8666-666666666666', {
            title: 'Child chat',
            createdAt: NOW - DAY,
            updatedAt: NOW - DAY,
            lastActivityAt: NOW - DAY,
          }),
        ];
      }),
    }));

    const stack = await readWorkspaceStackDirectory(scope, [WORKTREE], {});
    expect(stack.map(row => row.worktreeId)).toContain(childWorktree);
    const summariesResult = await readWorkspaceSummaries(scope, {
      worktreeIds: [WORKTREE],
      includeAncestors: true,
    });
    expect(summariesResult.workspaces.map(workspace => workspace.worktreeId).sort()).toEqual(
      [WORKTREE, childWorktree].sort()
    );
  });

  it('includes a same-repository workspace linked only by a shared PR stack number', async () => {
    const siblingWorktree = 'worktree_77777777-7777-4777-8777-777777777777';
    const siblingSession = fixtureSessionId('prsibling', 0);
    await db
      .update(github_branch_pull_requests)
      .set({ stack_number: 4, stack_position: 1, stack_size: 2 })
      .where(eq(github_branch_pull_requests.pr_number, 7));
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: siblingWorktree,
      kilo_user_id: USER_ID,
      git_url: GIT_URL,
      git_branch: 'feature/sibling',
      created_at: at(DAY),
      session_manifest: [
        {
          sessionId: siblingSession,
          cloudAgentSessionId: 'workspace_77777777-7777-4777-8777-777777777777',
          createdAt: at(DAY),
        },
      ],
    });
    await db.insert(github_branch_pull_requests).values({
      git_url: GIT_URL,
      git_branch: 'feature/sibling',
      owned_by_user_id: USER_ID,
      owned_by_organization_id: null,
      pr_url: `${GIT_URL}/pull/10`,
      pr_number: 10,
      pr_state: 'open',
      pr_title: 'Sibling workspace',
      stack_number: 4,
      stack_position: 2,
      stack_size: 2,
      pr_last_synced_at: at(60_000),
    });
    mockGetSummaries.mockImplementation(async (_scope, ids) => ({
      ok: true,
      value: ids.flatMap(id => {
        const found = summaries.get(id);
        if (found) return [found];
        if (id !== siblingSession) return [];
        return [
          summary(id, 'workspace_77777777-7777-4777-8777-777777777777', {
            title: 'Sibling chat',
            createdAt: NOW - DAY,
            updatedAt: NOW - DAY,
            lastActivityAt: NOW - DAY,
          }),
        ];
      }),
    }));

    const stack = await readWorkspaceStackDirectory(scope, [WORKTREE], {});
    expect(stack.map(row => row.worktreeId)).toContain(siblingWorktree);
    const summariesResult = await readWorkspaceSummaries(scope, {
      worktreeIds: [WORKTREE],
      includeAncestors: true,
    });
    expect(summariesResult.workspaces.map(workspace => workspace.worktreeId).sort()).toEqual(
      [WORKTREE, siblingWorktree].sort()
    );
    expect(summariesResult.workspaces.every(workspace => workspace.stackRootId === WORKTREE)).toBe(
      true
    );
  });

  it('keeps a registered chat visible while its summary is pending', async () => {
    mockGetSummaries.mockImplementation(async (_scope, ids) => ({
      ok: true,
      value: ids.flatMap(id => {
        if (id === SESSION_2) return [];
        const found = summaries.get(id);
        return found === undefined ? [] : [found];
      }),
    }));

    const rows = await readWorkspaceDirectory(scope);
    expect(rows.some(row => row.worktreeId === WORKTREE)).toBe(true);
    const page = await readWorkspaceChatPage(scope, {
      worktreeId: WORKTREE,
      limit: 10,
      sessionId: SESSION_2,
    });
    expect(page.chats).toHaveLength(1);
    expect(page.chats[0]).toMatchObject({ sessionId: SESSION_2, title: null });
  });

  it('keeps every manifest chat visible when Session Sync cannot answer', async () => {
    mockGetSummaries.mockResolvedValue({
      ok: false,
      failure: { reason: 'timeout', status: null },
    });
    const rows = await readWorkspaceDirectory(scope, {});
    const manifest = rows.find(row => row.worktreeId === WORKTREE);
    expect(manifest?.latest.title).toBeNull();
    expect(manifest?.active).toHaveLength(0);
  });

  it('keeps an older pre-manifest chat beside a newer manifest chat', async () => {
    const oldSession = 'ses_eeeeeeeeeeeeeeeeeeeeeeeeee';
    const oldCloud = 'workspace_44444444-4444-4444-8444-444444444444';
    // A workspace created before the manifest migration: the new chat is in the manifest, the
    // older chat still exists only in cli_sessions_v2 and has no Session Sync summary yet.
    await db.insert(cli_sessions_v2).values({
      session_id: oldSession,
      kilo_user_id: USER_ID,
      version: 2,
      title: 'Older pre-manifest chat',
      cloud_agent_session_id: oldCloud,
      cloud_agent_worktree_id: WORKTREE,
      created_on_platform: 'cloud-agent-web',
      created_at: at(5 * DAY),
      updated_at: at(4 * DAY),
    });

    const [hydrated] = await hydrateWorkspaceSummaries(scope, [WORKTREE]);
    expect(hydrated?.chatCount).toBe(4);

    const page = await readWorkspaceChatPage(scope, { worktreeId: WORKTREE, limit: 10 });
    expect(page.chats.map(chat => chat.sessionId)).toContain(oldSession);
    expect(page.chats.find(chat => chat.sessionId === oldSession)).toMatchObject({
      title: 'Older pre-manifest chat',
      cloudAgentSessionId: oldCloud,
      sessionStatus: null,
    });
  });

  it('keeps a backfilled manifest chat whose summary is missing by reading its legacy row', async () => {
    const sessionId = 'ses_ffffffffffffffffffffffffff';
    const cloudId = 'workspace_55555555-5555-4555-8555-555555555555';
    await appendManifestEntry({
      sessionId,
      cloudAgentSessionId: cloudId,
      createdAt: at(4 * DAY),
    });
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: USER_ID,
      version: 2,
      title: 'Backfilled legacy chat',
      status: 'busy',
      cloud_agent_session_id: cloudId,
      cloud_agent_worktree_id: WORKTREE,
      created_on_platform: 'cloud-agent-web',
      created_at: at(4 * DAY),
      updated_at: at(4 * DAY),
    });

    const page = await readWorkspaceChatPage(scope, {
      worktreeId: WORKTREE,
      limit: 10,
      sessionId,
    });

    expect(page.chats).toHaveLength(1);
    expect(page.chats[0]).toMatchObject({
      sessionId,
      title: 'Backfilled legacy chat',
      cloudAgentSessionId: cloudId,
      sessionStatus: 'busy',
    });
    const [hydrated] = await hydrateWorkspaceSummaries(scope, [WORKTREE]);
    expect(hydrated?.chatCount).toBe(4);
  });

  it('keeps the manifest runtime id when an unadopted summary carries none', async () => {
    const sessionId = 'ses_ffffffffffffffffffffffffff';
    const cloudId = 'workspace_55555555-5555-4555-8555-555555555555';
    await appendManifestEntry({
      sessionId,
      cloudAgentSessionId: cloudId,
      createdAt: at(4 * DAY),
    });
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: USER_ID,
      version: 2,
      title: 'Retired row title',
      cloud_agent_session_id: cloudId,
      cloud_agent_worktree_id: WORKTREE,
      created_on_platform: 'cloud-agent-web',
      created_at: at(4 * DAY),
      updated_at: at(4 * DAY),
    });
    mockGetSummaries.mockImplementation(async (_scope, ids) => ({
      ok: true,
      value: ids.flatMap(id => {
        if (id === sessionId) {
          return [
            summary(sessionId, null, {
              title: 'Adopted without a runtime id',
              status: 'idle',
              createdAt: NOW - 4 * DAY,
              updatedAt: NOW - 4 * DAY,
              lastActivityAt: NOW - 4 * DAY,
            }),
          ];
        }
        const found = summaries.get(id);
        return found === undefined ? [] : [found];
      }),
    }));

    const page = await readWorkspaceChatPage(scope, {
      worktreeId: WORKTREE,
      limit: 10,
      sessionId,
    });

    expect(page.chats).toHaveLength(1);
    expect(page.chats[0]).toMatchObject({
      sessionId,
      title: 'Adopted without a runtime id',
      sessionStatus: 'idle',
      cloudAgentSessionId: cloudId,
    });
  });
});

describe('manifest workspace hydration', () => {
  it('counts open and closed chats and reports an open run', async () => {
    const [hydrated] = await hydrateWorkspaceSummaries(scope, [WORKTREE]);
    expect(hydrated).toMatchObject({
      worktreeId: WORKTREE,
      rootSessionId: SESSION_1,
      rootTitle: 'Root chat',
      latestOpenSessionId: SESSION_2,
      latestOpenCloudAgentSessionId: CLOUD_2,
      chatCount: 3,
      closedChatCount: 1,
      hasOpenRun: true,
    });
    const revision = createHash('sha384')
      .update(`["${WORKTREE}",["${SESSION_3}"],["${SESSION_2}","${SESSION_1}"]]`)
      .digest('hex')
      .slice(0, 32);
    expect(hydrated?.chatTabsRevision).toBe(revision);
    const page = await readWorkspaceChatPage(scope, {
      worktreeId: WORKTREE,
      limit: 1,
      tabState: 'open',
    });
    expect(page.nextCursor?.tabOrderVersion).toBe(revision);
  });

  it('still hydrates the legacy workspace through its rows', async () => {
    const hydrated = await hydrateWorkspaceSummaries(scope, [LEGACY_WORKTREE]);
    const revision = createHash('sha384')
      .update(`["${LEGACY_WORKTREE}", [], []]`)
      .digest('hex')
      .slice(0, 32);
    expect(hydrated[0]).toMatchObject({
      worktreeId: LEGACY_WORKTREE,
      chatCount: 1,
      closedChatCount: 0,
      chatTabsRevision: revision,
    });
  });

  it('falls back to legacy cli_sessions_v2.title when Session Sync summary has no real title', async () => {
    await db.insert(cli_sessions_v2).values({
      session_id: SESSION_1,
      kilo_user_id: USER_ID,
      version: 2,
      title: 'Generated legacy title',
      cloud_agent_session_id: CLOUD_1,
      cloud_agent_worktree_id: WORKTREE,
      created_on_platform: 'cloud-agent-web',
      created_at: at(3 * DAY),
      updated_at: at(60_000),
    });
    mockGetSummaries.mockImplementation(async (_scope, ids) => ({
      ok: true,
      value: ids.flatMap(id => {
        const found = summaries.get(id);
        if (found === undefined) return [];
        return [id === SESSION_1 ? { ...found, title: null } : found];
      }),
    }));

    const [hydrated] = await hydrateWorkspaceSummaries(scope, [WORKTREE]);
    expect(hydrated?.rootTitle).toBe('Generated legacy title');

    const page = await readWorkspaceChatPage(scope, {
      worktreeId: WORKTREE,
      limit: 10,
      sessionId: SESSION_1,
    });
    expect(page.chats[0]?.title).toBe('Generated legacy title');

    // Once Session Sync carries a real title, it takes precedence over the legacy row.
    mockGetSummaries.mockImplementation(async (_scope, ids) => ({
      ok: true,
      value: ids.flatMap(id => {
        const found = summaries.get(id);
        if (found === undefined) return [];
        return [id === SESSION_1 ? { ...found, title: 'Renamed in Session Sync' } : found];
      }),
    }));
    const [renamed] = await hydrateWorkspaceSummaries(scope, [WORKTREE]);
    expect(renamed?.rootTitle).toBe('Renamed in Session Sync');
  });

  it('falls back only on title for legacy chats outside the manifest and keeps cleared Session Sync status', async () => {
    const extraLegacySessionId = 'ses_eeeeeeeeeeeeeeeeeeeeeeeeee';
    const extraCloudAgentId = 'workspace_44444444-4444-4444-8444-444444444444';
    await db.insert(cli_sessions_v2).values({
      session_id: extraLegacySessionId,
      kilo_user_id: USER_ID,
      version: 2,
      title: 'Legacy generated title',
      status: 'question',
      status_updated_at: at(5 * 60_000),
      cloud_agent_session_id: extraCloudAgentId,
      cloud_agent_worktree_id: WORKTREE,
      created_on_platform: 'slack',
      created_at: at(2 * DAY),
      updated_at: at(5 * 60_000),
      last_activity_at: at(10_000),
    });
    mockGetSummaries.mockImplementation(async (_scope, ids) => ({
      ok: true,
      value: ids.flatMap(id => {
        if (id === extraLegacySessionId) {
          return [
            summary(extraLegacySessionId, extraCloudAgentId, {
              title: null,
              status: null,
              statusUpdatedAt: null,
              createdOnPlatform: null,
              lastActivityAt: NOW - 10_000,
            }),
          ];
        }
        const found = summaries.get(id);
        return found === undefined ? [] : [found];
      }),
    }));

    const directory = await readWorkspaceDirectory(scope, { createdOnPlatform: 'slack' });
    const manifestRow = directory.find(row => row.worktreeId === WORKTREE);
    expect(manifestRow?.latest).toMatchObject({
      sessionId: extraLegacySessionId,
      title: 'Legacy generated title',
      sessionStatus: null,
      sessionStatusUpdatedAt: null,
    });
    expect(manifestRow?.active.map(chat => chat.sessionId)).not.toContain(extraLegacySessionId);
    const page = await readWorkspaceChatPage(scope, {
      worktreeId: WORKTREE,
      limit: 10,
      tabState: 'open',
    });
    const extraChat = page.chats.find(chat => chat.sessionId === extraLegacySessionId);
    expect(extraChat).toMatchObject({
      sessionId: extraLegacySessionId,
      title: 'Legacy generated title',
      sessionStatus: null,
      sessionStatusUpdatedAt: null,
    });
  });
});

describe('manifest tab paging', () => {
  it('pages open chats by tab_order then dispatches closed chats', async () => {
    const first = await readWorkspaceChatPage(scope, {
      worktreeId: WORKTREE,
      limit: 1,
      tabState: 'open',
    });
    expect(first.chats.map(chat => chat.sessionId)).toEqual([SESSION_2]);
    expect(first.nextCursor).not.toBeNull();

    const second = await readWorkspaceChatPage(scope, {
      worktreeId: WORKTREE,
      limit: 1,
      tabState: 'open',
      cursor: first.nextCursor!,
    });
    expect(second.chats.map(chat => chat.sessionId)).toEqual([SESSION_1]);
    expect(second.nextCursor).toBeNull();
    // Each page hydrates only its own chats; page two never reads the whole tab strip.
    expect(mockGetSummaries.mock.calls.map(call => call[1])).toEqual([[SESSION_2], [SESSION_1]]);

    const closed = await readWorkspaceChatPage(scope, {
      worktreeId: WORKTREE,
      limit: 10,
      tabState: 'closed',
    });
    expect(closed.chats.map(chat => chat.sessionId)).toEqual([SESSION_3]);
    expect(closed.chats[0]?.tabClosed).toBe(true);
  });

  it('includes an off-page closed session without changing the open page', async () => {
    const page = await readWorkspaceChatPage(scope, {
      worktreeId: WORKTREE,
      limit: 1,
      tabState: 'open',
      includeSessionId: SESSION_3,
    });
    expect(page.chats.map(chat => chat.sessionId)).toEqual([SESSION_2]);
    expect(page.nextCursor).not.toBeNull();
    expect(page.includedChat).toMatchObject({
      sessionId: SESSION_3,
      title: 'Waiting chat',
      tabClosed: true,
      tabPosition: null,
    });
  });

  it('hydrates an on-page included session without duplicating summary ids', async () => {
    mockGetSummaries.mockClear();
    const page = await readWorkspaceChatPage(scope, {
      worktreeId: WORKTREE,
      limit: 10,
      tabState: 'open',
      includeSessionId: SESSION_2,
    });
    expect(page.chats.map(chat => chat.sessionId)).toEqual([SESSION_2, SESSION_1]);
    expect(page.includedChat).toMatchObject({ sessionId: SESSION_2, tabClosed: false });
    expect(mockGetSummaries).toHaveBeenCalledTimes(1);
    const requested = mockGetSummaries.mock.calls[0]?.[1] ?? [];
    expect([...requested].sort()).toEqual([SESSION_1, SESSION_2].sort());
    expect(new Set(requested).size).toBe(requested.length);
  });

  it('includes a pre-manifest legacy chat outside the manifest', async () => {
    const oldSession = 'ses_eeeeeeeeeeeeeeeeeeeeeeeeee';
    const oldCloud = 'workspace_44444444-4444-4444-8444-444444444444';
    await db.insert(cli_sessions_v2).values({
      session_id: oldSession,
      kilo_user_id: USER_ID,
      version: 2,
      title: 'Older pre-manifest include chat',
      cloud_agent_session_id: oldCloud,
      cloud_agent_worktree_id: WORKTREE,
      created_on_platform: 'cloud-agent-web',
      created_at: at(5 * DAY),
      updated_at: at(4 * DAY),
    });
    const page = await readWorkspaceChatPage(scope, {
      worktreeId: WORKTREE,
      limit: 1,
      tabState: 'open',
      includeSessionId: oldSession,
    });
    expect(page.chats.map(chat => chat.sessionId)).toEqual([SESSION_2]);
    expect(page.includedChat).toMatchObject({
      sessionId: oldSession,
      title: 'Older pre-manifest include chat',
      tabClosed: false,
    });
  });

  it('returns a null included chat for missing, other-worktree, and child sessions', async () => {
    const childSession = 'ses_child_include_000000000000';
    await db.insert(cli_sessions_v2).values({
      session_id: childSession,
      kilo_user_id: USER_ID,
      version: 2,
      title: 'Child chat',
      cloud_agent_session_id: 'workspace_66666666-6666-4666-8666-666666666666',
      cloud_agent_worktree_id: WORKTREE,
      parent_session_id: SESSION_LEGACY,
      created_on_platform: 'cloud-agent-web',
      created_at: at(DAY),
      updated_at: at(DAY),
    });
    for (const includeSessionId of [
      'ses_missing_include_0000000000',
      SESSION_LEGACY,
      childSession,
    ]) {
      const page = await readWorkspaceChatPage(scope, {
        worktreeId: WORKTREE,
        limit: 10,
        includeSessionId,
      });
      expect(page.includedChat).toBeNull();
    }
  });

  it('does not send a non-Session-Sync includeSessionId to the summary index', async () => {
    const legacySessionId = 'legacy-include-session-id';
    const page = await readWorkspaceChatPage(scope, {
      worktreeId: WORKTREE,
      limit: 10,
      tabState: 'open',
      includeSessionId: legacySessionId,
    });
    expect(page.includedChat).toBeNull();
    const requestedIds = mockGetSummaries.mock.calls.flatMap(call => call[1]);
    expect(requestedIds).not.toContain(legacySessionId);
  });

  it('returns no includedChat field when includeSessionId is omitted', async () => {
    const page = await readWorkspaceChatPage(scope, {
      worktreeId: WORKTREE,
      limit: 10,
    });
    expect(page).not.toHaveProperty('includedChat');
  });

  it('keeps pre-manifest closed chats when a cursor session is not in closed tabs', async () => {
    const extraSession = 'ses_eeeeeeeeeeeeeeeeeeeeeeeeee';
    await db.insert(cli_sessions_v2).values({
      session_id: extraSession,
      kilo_user_id: USER_ID,
      version: 2,
      title: 'Closed pre-manifest chat',
      cloud_agent_session_id: 'workspace_44444444-4444-4444-8444-444444444444',
      cloud_agent_worktree_id: WORKTREE,
      created_on_platform: 'cloud-agent-web',
      created_at: at(2 * DAY),
      updated_at: at(2 * DAY),
    });
    await db
      .update(cloud_agent_worktrees)
      .set({ closed_session_ids: [SESSION_3, extraSession] })
      .where(eq(cloud_agent_worktrees.worktree_id, WORKTREE));

    const page = await readWorkspaceChatPage(scope, {
      worktreeId: WORKTREE,
      limit: 1,
      tabState: 'closed',
      cursor: { createdAt: at(0), sessionId: SESSION_1 },
    });
    expect(page.chats.map(chat => chat.sessionId)).toEqual([SESSION_3]);
    expect(page.nextCursor).not.toBeNull();
  });

  it('keeps legacy closed chats when a cursor session is not in closed tabs', async () => {
    await db
      .update(cloud_agent_worktrees)
      .set({ closed_session_ids: [SESSION_LEGACY] })
      .where(eq(cloud_agent_worktrees.worktree_id, LEGACY_WORKTREE));

    const page = await readWorkspaceChatPage(scope, {
      worktreeId: LEGACY_WORKTREE,
      limit: 10,
      tabState: 'closed',
      cursor: { createdAt: at(3 * DAY), sessionId: 'ses_00000000000000000000000000' },
    });
    expect(page.chats.map(chat => chat.sessionId)).toEqual([SESSION_LEGACY]);
  });

  it('pages pre-manifest legacy rows with sub-millisecond timestamps consistently', async () => {
    const worktreeId = 'worktree_77777777-7777-4777-8777-777777777777';
    const manifestSessionId = 'ses_77777777777777777777777777';
    const sameMsSessions = [
      'ses_Aaaaaaaaaaaaaaaaaaaaaaaaaa',
      'ses_Bbbbbbbbbbbbbbbbbbbbbbbbbb',
      'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    ] as const;
    // Same millisecond as each other, with microsecond order opposite the code-unit session order.
    const micros = [300, 200, 100];
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: worktreeId,
      kilo_user_id: USER_ID,
      git_url: 'https://github.com/manifest-tests/microseconds',
      git_branch: 'feature/microseconds',
      created_at: at(DAY),
      session_manifest: [
        {
          sessionId: manifestSessionId,
          cloudAgentSessionId: 'workspace_77777777-7777-4777-8777-777777777777',
          createdAt: at(DAY),
        },
      ],
    });
    await db.insert(cli_sessions_v2).values(
      sameMsSessions.map((sessionId, index) => ({
        session_id: sessionId,
        kilo_user_id: USER_ID,
        version: 2,
        title: `Microsecond chat ${index + 1}`,
        cloud_agent_session_id: `workspace_77777777-${String(index + 1).padStart(4, '0')}-4777-8777-777777777777`,
        cloud_agent_worktree_id: worktreeId,
        created_on_platform: 'cloud-agent-web',
        created_at: at(DAY),
        updated_at: at(DAY),
      }))
    );
    for (const [index, sessionId] of sameMsSessions.entries()) {
      const createdAt = atMicros(5 * DAY, micros[index] ?? 0);
      await db.execute(
        sql`UPDATE cli_sessions_v2 SET created_at = ${createdAt}::timestamptz WHERE session_id = ${sessionId}`
      );
    }

    const seen: string[] = [];
    let cursor: { createdAt: string; sessionId: string } | undefined;
    for (let pageNumber = 0; pageNumber < 4; pageNumber += 1) {
      const page = await readWorkspaceChatPage(scope, { worktreeId, limit: 1, cursor });
      seen.push(...page.chats.map(chat => chat.sessionId));
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    expect(seen).toEqual([...sameMsSessions, manifestSessionId]);
    expect(new Set(seen).size).toBe(4);
  });

  it('bounds pre-manifest legacy rows to the requested chat page', async () => {
    const legacyRows = Array.from({ length: 30 }, (_, index) => {
      const suffix = String(index + 1).padStart(26, '0');
      return {
        session_id: `ses_${suffix}`,
        kilo_user_id: USER_ID,
        version: 2,
        title: `Pre-manifest chat ${index + 1}`,
        cloud_agent_session_id: `workspace_${String(index + 1).padStart(8, '0')}-0000-4000-8000-000000000000`,
        cloud_agent_worktree_id: WORKTREE,
        created_on_platform: 'cloud-agent-web',
        created_at: at(4 * DAY + index * 60_000),
        updated_at: at(3 * DAY + index * 60_000),
      };
    });
    await db.insert(cli_sessions_v2).values(legacyRows);

    const dbWithExecute = db as unknown as {
      execute: (...args: unknown[]) => Promise<{ rows?: unknown[] }>;
    };
    const originalExecute = dbWithExecute.execute.bind(db);
    const returnedRowCounts: number[] = [];
    const executeSpy = jest
      .spyOn(dbWithExecute, 'execute')
      .mockImplementation(async (...args: unknown[]) => {
        const result = await originalExecute(...args);
        returnedRowCounts.push(Array.isArray(result.rows) ? result.rows.length : 0);
        return result;
      });
    try {
      const page = await readWorkspaceChatPage(scope, {
        worktreeId: WORKTREE,
        limit: 2,
        tabState: 'open',
      });
      expect(page.chats.map(chat => chat.sessionId)).toEqual([SESSION_2, SESSION_1]);
      expect(page.nextCursor).not.toBeNull();
      expect(returnedRowCounts.length).toBeGreaterThan(0);
      expect(Math.max(...returnedRowCounts)).toBeLessThanOrEqual(3);
    } finally {
      executeSpy.mockRestore();
    }
  });

  it('rejects a cursor whose tab revision changed', async () => {
    const first = await readWorkspaceChatPage(scope, {
      worktreeId: WORKTREE,
      limit: 1,
      tabState: 'open',
    });
    mockGetSummaries.mockClear();
    const dbWithExecute = db as unknown as {
      execute: (...args: unknown[]) => Promise<unknown>;
    };
    const executeSpy = jest.spyOn(dbWithExecute, 'execute');
    try {
      await expect(
        readWorkspaceChatPage(scope, {
          worktreeId: WORKTREE,
          limit: 1,
          tabState: 'open',
          cursor: {
            ...first.nextCursor!,
            tabOrderVersion: '00000000000000000000000000000000',
          },
        })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(executeSpy).not.toHaveBeenCalled();
      expect(mockGetSummaries).not.toHaveBeenCalled();
    } finally {
      executeSpy.mockRestore();
    }
  });

  it('keeps the legacy tab paging for a workspace without a manifest', async () => {
    const page = await readWorkspaceChatPage(scope, {
      worktreeId: LEGACY_WORKTREE,
      limit: 10,
      tabState: 'open',
    });
    expect(page.chats.map(chat => chat.sessionId)).toEqual([SESSION_LEGACY]);
    expect(page).not.toHaveProperty('includedChat');
  });

  it('includes an off-page legacy session in the same SQL query without changing its chats', async () => {
    await db
      .update(cloud_agent_worktrees)
      .set({ closed_session_ids: [SESSION_LEGACY] })
      .where(eq(cloud_agent_worktrees.worktree_id, LEGACY_WORKTREE));

    const page = await readWorkspaceChatPage(scope, {
      worktreeId: LEGACY_WORKTREE,
      limit: 10,
      tabState: 'open',
      includeSessionId: SESSION_LEGACY,
    });
    expect(page.chats).toEqual([]);
    expect(page.includedChat).toMatchObject({
      sessionId: SESSION_LEGACY,
      title: 'Legacy chat',
      tabClosed: true,
    });
  });
});

describe('workspace read model SQL projections', () => {
  it('selects only narrow scalar columns in legacy workspace CTEs', () => {
    const dialect = new PgDialect();
    const directorySql = dialect.sqlToQuery(
      workspaceDirectoryQuery(scope, { search: 'needle' }) as never
    ).sql;
    const stackSql = dialect.sqlToQuery(
      workspaceStackDirectoryQuery(scope, [WORKTREE], {}) as never
    ).sql;
    const hydrationSql = dialect.sqlToQuery(
      workspaceSummaryHydrationQuery(scope, [WORKTREE]) as never
    ).sql;

    for (const text of [directorySql, stackSql, hydrationSql]) {
      expect(text).not.toMatch(/SELECT\s+\*/i);
      for (const column of [
        'session_manifest',
        'runtime_locations',
        'deletion_manifest',
        'deleted_session_ids',
      ]) {
        expect(text).not.toContain(column);
      }
    }
    expect(directorySql).not.toContain('closed_session_ids');
    expect(directorySql).not.toContain('tab_order');
    expect(stackSql).not.toContain('closed_session_ids');
    expect(stackSql).not.toContain('tab_order');
    expect(hydrationSql).toContain('closed_session_ids');
    expect(hydrationSql).toContain('tab_order');
  });

  it('filters manifest workspaces by normalized gitUrl before hydrating summaries', async () => {
    const otherWorktree = 'worktree_66666666-6666-4666-8666-666666666666';
    const otherSession = 'ses_66666666666666666666666666';
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: otherWorktree,
      kilo_user_id: USER_ID,
      git_url: 'https://github.com/manifest-tests/other',
      git_branch: 'feature/other',
      created_at: at(DAY),
      session_manifest: [
        {
          sessionId: otherSession,
          cloudAgentSessionId: 'workspace_66666666-6666-4666-8666-666666666666',
          createdAt: at(DAY),
        },
      ],
    });
    mockGetSummaries.mockClear();

    const rows = await readWorkspaceDirectory(scope, { gitUrl: `${GIT_URL}.git` });
    expect(rows.map(row => row.worktreeId).sort()).toEqual([LEGACY_WORKTREE, WORKTREE].sort());
    const requestedIds = mockGetSummaries.mock.calls.flatMap(call => call[1]);
    expect(requestedIds).toContain(SESSION_1);
    expect(requestedIds).not.toContain(otherSession);
  });

  it('ranks sidebar visibility by hydrated manifest activity past the registry timestamp', async () => {
    const extraIds = Array.from({ length: 51 }, (_, index) => fixtureSessionId('stale', index));
    await db.insert(cloud_agent_worktrees).values(
      Array.from({ length: 51 }, (_, index) => ({
        worktree_id: `worktree_stale_${index}`,
        kilo_user_id: USER_ID,
        git_url: `https://github.com/manifest-tests/stale-${index}`,
        git_branch: `feature/stale-${index}`,
        created_at: at(DAY + index * 60_000),
        last_activity_at: at(DAY + index * 60_000),
        session_manifest: [
          {
            sessionId: extraIds[index]!,
            cloudAgentSessionId: `workspace_stale_${index}`,
            createdAt: at(DAY + index * 60_000),
          },
        ],
      }))
    );
    const targetSession = extraIds[50]!;
    mockGetSummaries.mockImplementation(async (_scope, ids) => ({
      ok: true,
      value: ids.flatMap(id => {
        if (id === targetSession) {
          return [
            summary(id, 'workspace_stale_50', {
              title: 'Stale registry target',
              createdAt: NOW - DAY - 50 * 60_000,
              updatedAt: NOW - 1_000,
              lastActivityAt: NOW - 1_000,
            }),
          ];
        }
        const found = summaries.get(id);
        return found === undefined ? [] : [found];
      }),
    }));

    const result = await listWorkspaceSummaries(scope, { limit: 100 });
    expect(result.workspaces).toHaveLength(50);
    expect(result.destinationTotals.ungrouped).toBe(53);
    expect(result.truncated).toBe(true);
    expect(result.workspaces.map(workspace => workspace.worktreeId)).toContain('worktree_stale_50');
  });

  it('does not stop activity-ordered search before a hydrated recent workspace', async () => {
    const searchIds = Array.from({ length: 12 }, (_, index) => fixtureSessionId('act', index));
    await db.insert(cloud_agent_worktrees).values(
      Array.from({ length: 12 }, (_, index) => ({
        worktree_id: `worktree_act_${index}`,
        kilo_user_id: USER_ID,
        git_url: `https://github.com/manifest-tests/act-${index}`,
        git_branch: `feature/act-${index}`,
        created_at: at(DAY + index * 60_000),
        last_activity_at: at(DAY + index * 60_000),
        session_manifest: [
          {
            sessionId: searchIds[index]!,
            cloudAgentSessionId: `workspace_act_${index}`,
            createdAt: at(DAY + index * 60_000),
          },
        ],
      }))
    );
    mockGetSummaries.mockImplementation(async (_scope, ids) => ({
      ok: true,
      value: ids.flatMap(id => {
        const found = summaries.get(id);
        if (found) return [found];
        if (id.startsWith('ses_act_')) {
          const index = Number(id.slice('ses_act_'.length));
          return [
            summary(id, `workspace_act_${index}`, {
              title: `chat act ${index}`,
              createdAt: NOW - DAY - index * 60_000,
              updatedAt: NOW - DAY - index * 60_000,
              lastActivityAt: index === 11 ? NOW - 1_000 : NOW - DAY - index * 60_000,
            }),
          ];
        }
        return [];
      }),
    }));

    const result = await listWorkspaceSummaries(scope, {
      search: 'chat',
      limit: 2,
      sortMode: 'activity',
    });
    expect(result.workspaces.map(workspace => workspace.worktreeId)).toEqual([
      'worktree_act_11',
      WORKTREE,
    ]);
    expect(result.nextCursor).toBe(2);
    expect(mockGetSummaries).toHaveBeenCalledTimes(1);
  });

  it('keeps a manifest workspace out of the legacy family rows when its checkout is unfiltered', async () => {
    const repo = 'https://github.com/manifest-tests/null-checkout';
    const legacyWorktree = 'worktree_nullfam_legacy';
    const manifestWorktree = 'worktree_nullfam_manifest';
    const manifestSession = fixtureSessionId('nullfam', 0);
    const legacySession = fixtureSessionId('nullfam', 1);
    await db.insert(cloud_agent_worktrees).values([
      {
        worktree_id: legacyWorktree,
        kilo_user_id: USER_ID,
        git_url: repo,
        git_branch: 'feature/legacybase',
        created_at: at(DAY),
        last_activity_at: at(DAY),
      },
      {
        worktree_id: manifestWorktree,
        kilo_user_id: USER_ID,
        git_url: null,
        git_branch: 'feature/legacybase',
        created_at: at(2 * DAY),
        last_activity_at: at(2 * DAY),
        session_manifest: [
          {
            sessionId: manifestSession,
            cloudAgentSessionId: 'workspace_nullfam_manifest',
            createdAt: at(2 * DAY),
          },
        ],
      },
    ]);
    await db.insert(github_branch_pull_requests).values({
      git_url: repo,
      git_branch: 'feature/child',
      owned_by_user_id: USER_ID,
      pr_url: `${repo}/pull/1`,
      pr_number: 1,
      pr_state: 'open',
      pr_title: 'Null checkout child',
      pr_base_ref: 'feature/legacybase',
    });
    await db.insert(cli_sessions_v2).values([
      {
        session_id: legacySession,
        kilo_user_id: USER_ID,
        version: 2,
        title: 'chat legacy nullfam',
        cloud_agent_session_id: 'workspace_nullfam_legacy',
        cloud_agent_worktree_id: legacyWorktree,
        created_on_platform: 'cloud-agent-web',
        created_at: at(DAY),
        updated_at: at(DAY),
        last_activity_at: at(DAY),
      },
      {
        session_id: manifestSession,
        kilo_user_id: USER_ID,
        version: 2,
        title: 'chat manifest nullfam',
        cloud_agent_session_id: 'workspace_nullfam_manifest',
        cloud_agent_worktree_id: manifestWorktree,
        git_url: repo,
        git_branch: 'feature/legacybase',
        created_on_platform: 'cloud-agent-web',
        created_at: at(2 * DAY),
        updated_at: at(2 * DAY),
        last_activity_at: at(2 * DAY),
      },
    ]);

    const result = await listWorkspaceSummaries(scope, {
      search: 'chat',
      gitUrl: repo,
      limit: 100,
    });
    expect(result.workspaces.map(workspace => workspace.worktreeId)).toEqual([legacyWorktree]);
    expect(result.destinationTotals).toEqual({ ungrouped: 1 });
  });

  it('hydrates search candidates in ordered batches until the page is filled', async () => {
    await db.insert(cloud_agent_worktrees).values(
      Array.from({ length: 30 }, (_, index) => ({
        worktree_id: `worktree_search_${index}`,
        kilo_user_id: USER_ID,
        git_url: `https://github.com/manifest-tests/search-${index}`,
        git_branch: `feature/search-${index}`,
        created_at: at(DAY + index * 60_000),
        session_manifest: [
          {
            sessionId: fixtureSessionId('search', index),
            cloudAgentSessionId: `workspace_search_${index}`,
            createdAt: at(DAY + index * 60_000),
          },
        ],
      }))
    );
    mockGetSummaries.mockImplementation(async (_scope, ids) => ({
      ok: true,
      value: ids.flatMap(id => {
        const found = summaries.get(id);
        if (found) return [found];
        if (id.startsWith('ses_search_')) {
          const index = Number(id.slice('ses_search_'.length));
          return [
            summary(id, `workspace_search_${index}`, {
              title: `Needle chat ${index}`,
              createdAt: NOW - DAY - index * 60_000,
              updatedAt: NOW - DAY - index * 60_000,
              lastActivityAt: NOW - DAY - index * 60_000,
            }),
          ];
        }
        return [];
      }),
    }));

    const result = await listWorkspaceSummaries(scope, { search: 'needle', limit: 5 });
    expect(result.workspaces.map(workspace => workspace.worktreeId)).toEqual([
      'worktree_search_0',
      'worktree_search_1',
      'worktree_search_2',
      'worktree_search_3',
      'worktree_search_4',
    ]);
    expect(result.nextCursor).toBe(5);
    const requestedSearchIds = mockGetSummaries.mock.calls
      .flatMap(call => call[1])
      .filter(id => id.startsWith('ses_search_'));
    expect(new Set(requestedSearchIds).size).toBe(6);
  });

  it('continues across search batches so a later matching workspace is not missed', async () => {
    const matchingIndexes = new Set([1, 10, 19]);
    await db.insert(cloud_agent_worktrees).values(
      Array.from({ length: 20 }, (_, index) => ({
        worktree_id: `worktree_sparse_${index}`,
        kilo_user_id: USER_ID,
        git_url: `https://github.com/manifest-tests/sparse-${index}`,
        git_branch: `feature/sparse-${index}`,
        created_at: at(DAY + index * 60_000),
        session_manifest: [
          {
            sessionId: fixtureSessionId('sparse', index),
            cloudAgentSessionId: `workspace_sparse_${index}`,
            createdAt: at(DAY + index * 60_000),
          },
        ],
      }))
    );
    mockGetSummaries.mockImplementation(async (_scope, ids) => ({
      ok: true,
      value: ids.flatMap(id => {
        const found = summaries.get(id);
        if (found) return [found];
        if (id.startsWith('ses_sparse_')) {
          const index = Number(id.slice('ses_sparse_'.length));
          return [
            summary(id, `workspace_sparse_${index}`, {
              title: matchingIndexes.has(index) ? `Needle sparse ${index}` : `Unrelated ${index}`,
              createdAt: NOW - DAY - index * 60_000,
              updatedAt: NOW - DAY - index * 60_000,
              lastActivityAt: NOW - DAY - index * 60_000,
            }),
          ];
        }
        return [];
      }),
    }));

    const result = await listWorkspaceSummaries(scope, { search: 'needle', limit: 2 });
    expect(result.workspaces.map(workspace => workspace.worktreeId)).toEqual([
      'worktree_sparse_1',
      'worktree_sparse_10',
    ]);
    expect(result.nextCursor).toBe(2);
  });
});

describe('workspace read context reuse', () => {
  it('reads the registry and manifest once for standalone wrappers', async () => {
    await readWorkspaceDirectory(scope, {});
    expect(mockReadWorkspaceRegistryRows).toHaveBeenCalledTimes(1);
    expect(mockGetSummaries).toHaveBeenCalledTimes(1);

    jest.clearAllMocks();
    await readWorkspaceStackDirectory(scope, [WORKTREE], {});
    expect(mockReadWorkspaceRegistryRows).toHaveBeenCalledTimes(1);
    expect(mockGetSummaries).toHaveBeenCalledTimes(1);

    jest.clearAllMocks();
    await hydrateWorkspaceSummaries(scope, [WORKTREE]);
    expect(mockReadWorkspaceRegistryRows).toHaveBeenCalledTimes(1);
    expect(mockGetSummaries).toHaveBeenCalledTimes(1);
  });

  it('reuses the registry and manifest loads across listWorkspaceSummaries passes', async () => {
    const result = await listWorkspaceSummaries(scope, {});
    expect(result.workspaces.map(workspace => workspace.worktreeId).sort()).toEqual(
      [LEGACY_WORKTREE, WORKTREE].sort()
    );
    expect(mockReadWorkspaceRegistryRows).toHaveBeenCalledTimes(1);
    expect(mockGetSummaries).toHaveBeenCalledTimes(1);
  });

  it('reuses the registry and manifest loads across readWorkspaceSummaries passes', async () => {
    const result = await readWorkspaceSummaries(scope, { worktreeIds: [WORKTREE] });
    expect(result.workspaces.map(workspace => workspace.worktreeId)).toContain(WORKTREE);
    expect(mockReadWorkspaceRegistryRows).toHaveBeenCalledTimes(1);
    expect(mockGetSummaries).toHaveBeenCalledTimes(1);
  });

  it('keeps a filtered registry read out of the full-scope context', async () => {
    const context = createWorkspaceReadContext();
    await hydrateWorkspaceSummaries(scope, [WORKTREE], context);
    expect(mockReadWorkspaceRegistryRows).toHaveBeenCalledTimes(1);
    expect(mockGetSummaries).toHaveBeenCalledTimes(1);

    mockReadWorkspaceRegistryRows.mockClear();
    mockGetSummaries.mockClear();

    const rows = await readWorkspaceDirectory(scope, {}, context);
    expect(rows.map(row => row.worktreeId).sort()).toEqual([LEGACY_WORKTREE, WORKTREE].sort());
    expect(mockReadWorkspaceRegistryRows).toHaveBeenCalledTimes(1);
    expect(mockGetSummaries).not.toHaveBeenCalled();
  });
});

describe('workspace summary cancellation', () => {
  it('answers a pre-aborted caller before reading the registry or summaries', async () => {
    const controller = new AbortController();
    const abort = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    controller.abort(abort);
    const rejection = await listWorkspaceSummaries(scope, {}, controller.signal).catch(
      error => error
    );
    expect(rejection).toMatchObject({ code: 'CLIENT_CLOSED_REQUEST' });
    expect((rejection as { cause?: unknown }).cause).toBe(abort);
    expect(mockReadWorkspaceRegistryRows).not.toHaveBeenCalled();
    expect(mockGetSummaries).not.toHaveBeenCalled();
    expect(mockAfter).not.toHaveBeenCalled();
  });

  it('stops after an aborted summary read before hydrating or scheduling review work', async () => {
    await db
      .update(github_branch_pull_requests)
      .set({ review_decision_pending: true })
      .where(eq(github_branch_pull_requests.owned_by_user_id, USER_ID));
    const controller = new AbortController();
    const abort = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    mockGetSummaries.mockImplementationOnce(async (_scope, ids) => {
      controller.abort(abort);
      return {
        ok: true,
        value: ids.flatMap(id => {
          const found = summaries.get(id);
          return found === undefined ? [] : [found];
        }),
      };
    });
    const rejection = await listWorkspaceSummaries(scope, {}, controller.signal).catch(
      error => error
    );
    expect(rejection).toMatchObject({ code: 'CLIENT_CLOSED_REQUEST' });
    expect((rejection as { cause?: unknown }).cause).toBe(abort);
    expect(mockAfter).not.toHaveBeenCalled();
  });

  it('stops after an aborted hydration read before building workspaces or scheduling review work', async () => {
    await db
      .update(github_branch_pull_requests)
      .set({ review_decision_pending: true })
      .where(eq(github_branch_pull_requests.owned_by_user_id, USER_ID));
    const controller = new AbortController();
    const abort = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    const dialect = new PgDialect();
    const execute = db.execute.bind(db);
    let abortedDuringHydration = false;
    const executeSpy = jest.spyOn(db, 'execute').mockImplementation((async (
      query: Parameters<typeof db.execute>[0]
    ) => {
      const result = await execute(query);
      if (
        !abortedDuringHydration &&
        dialect.sqlToQuery(query as SQL).sql.includes('workspace_open_runs')
      ) {
        abortedDuringHydration = true;
        controller.abort(abort);
      }
      return result;
    }) as typeof db.execute);
    try {
      const rejection = await listWorkspaceSummaries(scope, {}, controller.signal).catch(
        error => error
      );
      expect(rejection).toMatchObject({ code: 'CLIENT_CLOSED_REQUEST' });
      expect((rejection as { cause?: unknown }).cause).toBe(abort);
      expect(abortedDuringHydration).toBe(true);
      expect(mockAfter).not.toHaveBeenCalled();
    } finally {
      executeSpy.mockRestore();
    }
  });

  it('returns the full summary for a live signal', async () => {
    const controller = new AbortController();
    const result = await listWorkspaceSummaries(scope, {}, controller.signal);
    expect(result.workspaces.map(workspace => workspace.worktreeId).sort()).toEqual(
      [LEGACY_WORKTREE, WORKTREE].sort()
    );
  });
});
