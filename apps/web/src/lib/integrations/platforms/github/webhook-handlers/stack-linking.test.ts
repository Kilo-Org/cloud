import { Client, db } from '@kilocode/web-shared/lib/drizzle';
import {
  cli_sessions_v2,
  cloud_agent_worktrees,
  github_branch_pull_requests,
  kilocode_users,
} from '@kilocode/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { captureException } from '@sentry/nextjs';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { PullRequestPayload } from '@/lib/integrations/platforms/github/webhook-schemas';
import { generateGitHubInstallationToken } from '@/lib/integrations/platforms/github/adapter';
import { linkStackedPullRequestsFromWebhook } from './stack-linking';
import { upsertCliSessionPullRequestsFromWebhook } from './upsert-cli-session-pull-requests';

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  generateGitHubInstallationToken: jest.fn(async () => ({
    token: 'installation-token',
    expires_at: '2026-01-01T01:00:00.000Z',
  })),
}));

jest.mock('@sentry/nextjs', () => {
  const actual: Record<string, unknown> = jest.requireActual('@sentry/nextjs');
  return { ...actual, captureException: jest.fn() };
});

jest.mock('@kilocode/web-shared/lib/utils.server', () => {
  const actual: Record<string, unknown> = jest.requireActual(
    '@kilocode/web-shared/lib/utils.server'
  );
  return { ...actual, logExceptInTest: jest.fn() };
});

const mockCaptureException = jest.mocked(captureException);
const mockLogExceptInTest = jest.mocked(logExceptInTest);
const mockGenerateInstallationToken = jest.mocked(generateGitHubInstallationToken);

const REPO = 'stack-link-tests/widgets';
const GIT_URL = `https://github.com/${REPO}`;
const OWNER = { kind: 'user' as const, userId: '' };

type SessionSeed = {
  sessionId: string;
  worktreeId: string;
  userId: string;
  prNumber: number;
  branch: string;
  headRef?: string | null;
  verified?: boolean;
  updatedAt?: string;
};

type WorktreeSeed = {
  worktreeId: string;
  userId: string;
  parentWorktreeId?: string | null;
  baseBranch?: string | null;
};

type CacheSeed = {
  userId: string;
  prNumber: number;
  branch: string;
  baseRef?: string | null;
  state?: string;
  stackNumber?: number | null;
  stackPosition?: number | null;
  stackSize?: number | null;
  prObservations?: unknown;
};

type FetchCall = { url: string; init: RequestInit };

function stackResponse(args: {
  status?: number;
  number?: number | null;
  pullRequests?: Array<{ number: number; baseRef?: string | null; updatedAt?: string }>;
  size?: number;
  date?: string;
}): Response {
  const status = args.status ?? 200;
  const body =
    status === 204
      ? null
      : JSON.stringify({
          ...(args.number === undefined ? {} : { number: args.number }),
          ...(args.size === undefined ? {} : { size: args.size }),
          ...(args.pullRequests === undefined
            ? {}
            : {
                pull_requests: args.pullRequests.map(pr => ({
                  number: pr.number,
                  ...(pr.baseRef === undefined ? {} : { base: { ref: pr.baseRef } }),
                  ...(pr.updatedAt === undefined ? {} : { updated_at: pr.updatedAt }),
                })),
              }),
        });
  return new Response(body, {
    status,
    ...(args.date === undefined ? {} : { headers: { date: args.date } }),
  });
}

function fetchSequence(responses: Response[]): {
  fetchImpl: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  let index = 0;
  const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    const response = responses[index++];
    if (!response) throw new Error(`unexpected fetch call ${calls.length}`);
    return response;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function makePayload(args: {
  action?: string;
  prNumber: number;
  headRef: string;
  baseRef?: string;
  updatedAt?: string;
  topLevelStack?: PullRequestPayload['stack'];
}): PullRequestPayload {
  return {
    action: args.action ?? 'opened',
    ...(args.topLevelStack === undefined ? {} : { stack: args.topLevelStack }),
    pull_request: {
      number: args.prNumber,
      title: 'stacked PR',
      state: 'open',
      updated_at: args.updatedAt,
      html_url: `https://github.com/${REPO}/pull/${args.prNumber}`,
      user: { id: 1, login: 'octocat', avatar_url: 'https://example.com/a.png', type: 'User' },
      head: {
        sha: `sha-${args.prNumber}`,
        ref: args.headRef,
        repo: {
          full_name: REPO,
          clone_url: `${GIT_URL}.git`,
          html_url: GIT_URL,
        },
      },
      base: { sha: 'base-sha', ref: args.baseRef ?? 'main' },
    },
    repository: {
      id: 1,
      name: 'widgets',
      full_name: REPO,
      owner: { login: 'stack-link-tests' },
    },
    installation: { id: 1 },
  };
}

describe('linkStackedPullRequestsFromWebhook', () => {
  const userIds: string[] = [];
  const sessionIds: string[] = [];

  beforeAll(async () => {
    const user = await insertTestUser();
    OWNER.userId = user.id;
    userIds.push(user.id);
  });

  afterAll(async () => {
    if (sessionIds.length > 0) {
      await db.delete(cli_sessions_v2).where(inArray(cli_sessions_v2.session_id, sessionIds));
    }
    const worktreeIds = await db
      .select({ id: cloud_agent_worktrees.worktree_id })
      .from(cloud_agent_worktrees)
      .where(inArray(cloud_agent_worktrees.kilo_user_id, userIds));
    if (worktreeIds.length > 0) {
      await db.delete(cloud_agent_worktrees).where(
        inArray(
          cloud_agent_worktrees.worktree_id,
          worktreeIds.map(row => row.id)
        )
      );
    }
    if (userIds.length > 0) {
      await db
        .delete(github_branch_pull_requests)
        .where(inArray(github_branch_pull_requests.owned_by_user_id, userIds));
      await db.delete(kilocode_users).where(inArray(kilocode_users.id, userIds));
    }
  });

  let counter = 0;
  function unique(prefix: string): string {
    counter += 1;
    return `${prefix}-${Date.now()}-${counter}`;
  }

  async function seedWorktree(seed: WorktreeSeed): Promise<void> {
    await db.insert(cloud_agent_worktrees).values({
      worktree_id: seed.worktreeId,
      kilo_user_id: seed.userId,
      organization_id: null,
      parent_worktree_id: seed.parentWorktreeId ?? null,
      base_branch: seed.baseBranch ?? null,
      name: seed.worktreeId,
    });
  }

  async function seedSession(seed: SessionSeed): Promise<void> {
    sessionIds.push(seed.sessionId);
    await db.insert(cli_sessions_v2).values({
      session_id: seed.sessionId,
      kilo_user_id: seed.userId,
      organization_id: null,
      cloud_agent_worktree_id: seed.worktreeId,
      git_url: GIT_URL,
      git_branch: seed.branch,
      pr_url: `${GIT_URL}/pull/${seed.prNumber}`,
      pr_number: seed.prNumber,
      pr_head_ref: seed.headRef === undefined ? seed.branch : seed.headRef,
      pr_head_sha: null,
      pr_link_verified_at: seed.verified === false ? null : '2026-10-01T00:00:00.000Z',
      ...(seed.updatedAt === undefined ? {} : { updated_at: seed.updatedAt }),
    });
  }

  async function seedCache(seed: CacheSeed): Promise<void> {
    await db.insert(github_branch_pull_requests).values({
      git_url: GIT_URL,
      git_branch: seed.branch,
      owned_by_organization_id: null,
      owned_by_user_id: seed.userId,
      pr_url: `${GIT_URL}/pull/${seed.prNumber}`,
      pr_number: seed.prNumber,
      pr_state: seed.state ?? 'open',
      pr_title: `PR ${seed.prNumber}`,
      pr_head_sha: `sha-${seed.prNumber}`,
      pr_base_ref: seed.baseRef ?? null,
      stack_number: seed.stackNumber ?? null,
      stack_position: seed.stackPosition ?? null,
      stack_size: seed.stackSize ?? null,
      ...(seed.prObservations === undefined ? {} : { pr_observations: seed.prObservations }),
    });
  }

  async function measureQueryCount<T>(
    action: () => Promise<T>
  ): Promise<{ result: T; queryCount: number }> {
    const querySpy = jest.spyOn(Client.prototype, 'query');
    try {
      querySpy.mockClear();
      const result = await action();
      return { result, queryCount: querySpy.mock.calls.length };
    } finally {
      querySpy.mockRestore();
    }
  }

  async function readCache(prNumber: number) {
    const [row] = await db
      .select()
      .from(github_branch_pull_requests)
      .where(
        and(
          eq(github_branch_pull_requests.git_url, GIT_URL),
          eq(github_branch_pull_requests.pr_number, prNumber),
          eq(github_branch_pull_requests.owned_by_user_id, OWNER.userId)
        )
      );
    return row;
  }

  it('creates a stack bottom-to-top when the parent has no stack', async () => {
    const parentWorktree = unique('wt-parent');
    const childWorktree = unique('wt-child');
    await seedWorktree({ worktreeId: parentWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-parent'),
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      prNumber: 1001,
      branch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-child'),
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 1002,
      branch: 'feature/child',
    });
    await seedCache({ userId: OWNER.userId, prNumber: 1001, branch: 'feature/parent' });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 1002,
      branch: 'feature/child',
      baseRef: 'feature/parent',
    });

    const { fetchImpl, calls } = fetchSequence([
      stackResponse({
        status: 201,
        number: 44,
        pullRequests: [{ number: 1001 }, { number: 1002 }],
        // A size field must be ignored in favour of the array length.
        size: 99,
      }),
    ]);

    await linkStackedPullRequestsFromWebhook({
      payload: makePayload({ prNumber: 1002, headRef: 'feature/child', baseRef: 'feature/parent' }),
      owner: OWNER,
      installationId: '98765',
      appType: 'standard',
      fetchImpl,
      sleep: async () => {},
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://api.github.com/repos/${REPO}/stacks`);
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      pull_requests: [1001, 1002],
    });
    expect(calls[0].init.signal).toBeDefined();

    const parentRow = await readCache(1001);
    const childRow = await readCache(1002);
    expect(parentRow).toMatchObject({ stack_number: 44, stack_position: 1, stack_size: 2 });
    expect(childRow).toMatchObject({ stack_number: 44, stack_position: 2, stack_size: 2 });
    expect(childRow.pr_base_ref).toBe('feature/parent');
  });

  it('does not overwrite a stack observed after the linking write', async () => {
    const parentWorktree = unique('wt-parent');
    const childWorktree = unique('wt-child');
    await seedWorktree({ worktreeId: parentWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-parent'),
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      prNumber: 1901,
      branch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-child'),
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 1902,
      branch: 'feature/child',
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 1901,
      branch: 'feature/parent',
      prObservations: { stackObservedAt: '2999-01-01T00:00:00.000Z' },
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 1902,
      branch: 'feature/child',
      baseRef: 'feature/parent',
    });

    const { fetchImpl } = fetchSequence([
      stackResponse({
        status: 201,
        number: 74,
        pullRequests: [{ number: 1901 }, { number: 1902 }],
      }),
    ]);

    await linkStackedPullRequestsFromWebhook({
      payload: makePayload({ prNumber: 1902, headRef: 'feature/child', baseRef: 'feature/parent' }),
      owner: OWNER,
      installationId: '98765',
      appType: 'standard',
      fetchImpl,
      sleep: async () => {},
    });

    const parentRow = await readCache(1901);
    const childRow = await readCache(1902);
    expect(parentRow).toMatchObject({
      stack_number: null,
      stack_position: null,
      stack_size: null,
      pr_observations: { stackObservedAt: '2999-01-01T00:00:00.000Z' },
    });
    expect(childRow).toMatchObject({ stack_number: 74, stack_position: 2, stack_size: 2 });
  });

  it('prefers the webhook updated_at over the local clock when the stack response has no timestamps', async () => {
    const parentWorktree = unique('wt-parent');
    const childWorktree = unique('wt-child');
    await seedWorktree({ worktreeId: parentWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-parent'),
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      prNumber: 1931,
      branch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-child'),
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 1932,
      branch: 'feature/child',
    });
    const webhookObservedAt = new Date(Date.now() - 24 * 60 * 60 * 1_000).toISOString();
    const newerObservedAt = new Date(Date.now() - 60 * 60 * 1_000).toISOString();
    await seedCache({
      userId: OWNER.userId,
      prNumber: 1931,
      branch: 'feature/parent',
      baseRef: 'main',
      prObservations: { stackObservedAt: newerObservedAt },
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 1932,
      branch: 'feature/child',
      baseRef: 'feature/parent',
    });

    const { fetchImpl } = fetchSequence([
      stackResponse({
        status: 201,
        number: 77,
        pullRequests: [{ number: 1931 }, { number: 1932 }],
      }),
    ]);

    await linkStackedPullRequestsFromWebhook({
      payload: makePayload({
        prNumber: 1932,
        headRef: 'feature/child',
        baseRef: 'feature/parent',
        updatedAt: webhookObservedAt,
      }),
      owner: OWNER,
      installationId: '98765',
      appType: 'standard',
      fetchImpl,
      sleep: async () => {},
    });

    const parentRow = await readCache(1931);
    expect(parentRow).toMatchObject({
      stack_number: null,
      pr_observations: { stackObservedAt: newerObservedAt },
    });
    const childRow = await readCache(1932);
    expect(childRow).toMatchObject({
      stack_number: 77,
      stack_position: 2,
      stack_size: 2,
      pr_observations: { stackObservedAt: webhookObservedAt },
    });
  });

  it('orders stack membership by the operation time across a newer cache write and delayed edits', async () => {
    const parentWorktree = unique('wt-parent');
    const childWorktree = unique('wt-child');
    await seedWorktree({ worktreeId: parentWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-parent'),
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      prNumber: 1911,
      branch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-child'),
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 1912,
      branch: 'feature/child',
    });
    // The parent was cached after the child event that triggered stack linking.
    await seedCache({
      userId: OWNER.userId,
      prNumber: 1911,
      branch: 'feature/parent',
      baseRef: 'main',
      prObservations: { stackObservedAt: '2026-01-02T10:00:03.000Z' },
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 1912,
      branch: 'feature/child',
      baseRef: 'feature/parent',
      prObservations: { stackObservedAt: '2026-01-02T10:00:00.000Z' },
    });

    const { fetchImpl } = fetchSequence([
      stackResponse({
        status: 201,
        number: 75,
        date: 'Fri, 02 Jan 2026 10:00:05 GMT',
        pullRequests: [{ number: 1911 }, { number: 1912 }],
      }),
    ]);

    await linkStackedPullRequestsFromWebhook({
      payload: makePayload({
        prNumber: 1912,
        headRef: 'feature/child',
        baseRef: 'feature/parent',
        updatedAt: '2026-01-02T10:00:00Z',
      }),
      owner: OWNER,
      installationId: '98765',
      appType: 'standard',
      fetchImpl,
      sleep: async () => {},
    });

    for (const prNumber of [1911, 1912]) {
      const row = await readCache(prNumber);
      expect(row).toMatchObject({
        stack_number: 75,
        pr_observations: { stackObservedAt: '2026-01-02T10:00:05.000Z' },
      });
    }

    // A delayed edit from before the stack existed must not clear the new link.
    await upsertCliSessionPullRequestsFromWebhook(
      makePayload({
        action: 'edited',
        prNumber: 1912,
        headRef: 'feature/child',
        baseRef: 'main',
        updatedAt: '2026-01-02T10:00:02Z',
      }),
      OWNER
    );
    expect(await readCache(1912)).toMatchObject({
      stack_number: 75,
      stack_position: 2,
      stack_size: 2,
      pr_observations: { stackObservedAt: '2026-01-02T10:00:05.000Z' },
    });

    // A genuinely newer unstack delivery still clears it.
    await upsertCliSessionPullRequestsFromWebhook(
      makePayload({
        action: 'edited',
        prNumber: 1912,
        headRef: 'feature/child',
        baseRef: 'main',
        updatedAt: '2026-01-02T10:00:06Z',
      }),
      OWNER
    );
    expect(await readCache(1912)).toMatchObject({
      stack_number: null,
      stack_position: null,
      stack_size: null,
      pr_base_ref: 'main',
    });
  });

  it('leaves a stale stack row base ref and updated_at untouched', async () => {
    const parentWorktree = unique('wt-parent');
    const childWorktree = unique('wt-child');
    await seedWorktree({ worktreeId: parentWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-parent'),
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      prNumber: 1921,
      branch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-child'),
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 1922,
      branch: 'feature/child',
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 1921,
      branch: 'feature/parent',
      baseRef: 'feature/current',
      prObservations: { stackObservedAt: '2999-01-01T00:00:00.000Z' },
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 1922,
      branch: 'feature/child',
      baseRef: 'feature/parent',
    });
    const parentBefore = await readCache(1921);

    const { fetchImpl } = fetchSequence([
      stackResponse({
        status: 201,
        number: 76,
        pullRequests: [
          { number: 1921, baseRef: 'feature/stale' },
          { number: 1922, baseRef: 'feature/parent' },
        ],
      }),
    ]);

    await linkStackedPullRequestsFromWebhook({
      payload: makePayload({
        prNumber: 1922,
        headRef: 'feature/child',
        baseRef: 'feature/parent',
        updatedAt: '2026-01-02T00:00:00Z',
      }),
      owner: OWNER,
      installationId: '98765',
      appType: 'standard',
      fetchImpl,
      sleep: async () => {},
    });

    const parentRow = await readCache(1921);
    expect(parentRow).toMatchObject({
      stack_number: null,
      stack_position: null,
      stack_size: null,
      pr_base_ref: 'feature/current',
      pr_observations: { stackObservedAt: '2999-01-01T00:00:00.000Z' },
      updated_at: parentBefore?.updated_at,
    });
    const childRow = await readCache(1922);
    expect(childRow).toMatchObject({ stack_number: 76, stack_position: 2, stack_size: 2 });
  });

  it('matches the parent by its PR head ref when the cached branch differs', async () => {
    const parentWorktree = unique('wt-parent');
    const childWorktree = unique('wt-child');
    await seedWorktree({ worktreeId: parentWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-parent'),
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      prNumber: 1051,
      branch: 'feature/parent-local',
      headRef: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-child'),
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 1052,
      branch: 'feature/child',
    });
    await seedCache({ userId: OWNER.userId, prNumber: 1051, branch: 'feature/parent-local' });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 1052,
      branch: 'feature/child',
      baseRef: 'feature/parent',
    });

    const { fetchImpl, calls } = fetchSequence([
      stackResponse({
        status: 201,
        number: 45,
        pullRequests: [{ number: 1051 }, { number: 1052 }],
      }),
    ]);

    await linkStackedPullRequestsFromWebhook({
      payload: makePayload({ prNumber: 1052, headRef: 'feature/child', baseRef: 'feature/parent' }),
      owner: OWNER,
      installationId: '98765',
      appType: 'standard',
      fetchImpl,
      sleep: async () => {},
    });

    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ pull_requests: [1051, 1052] });
  });

  it('adds only the child when the parent is the current stack top', async () => {
    const parentWorktree = unique('wt-parent');
    const childWorktree = unique('wt-child');
    await seedWorktree({ worktreeId: parentWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-parent'),
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      prNumber: 1101,
      branch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-child'),
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 1102,
      branch: 'feature/child',
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 1101,
      branch: 'feature/parent',
      stackNumber: 8,
      stackPosition: 1,
      stackSize: 1,
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 1102,
      branch: 'feature/child',
      baseRef: 'feature/parent',
    });

    const { fetchImpl, calls } = fetchSequence([
      stackResponse({
        number: 8,
        pullRequests: [{ number: 1101 }],
      }),
      stackResponse({
        number: 8,
        pullRequests: [{ number: 1101 }, { number: 1102 }],
      }),
    ]);

    await linkStackedPullRequestsFromWebhook({
      payload: makePayload({ prNumber: 1102, headRef: 'feature/child', baseRef: 'feature/parent' }),
      owner: OWNER,
      installationId: '98765',
      appType: 'standard',
      fetchImpl,
      sleep: async () => {},
    });

    expect(calls.map(call => `${call.init.method} ${call.url}`)).toEqual([
      `GET https://api.github.com/repos/${REPO}/stacks/8`,
      `POST https://api.github.com/repos/${REPO}/stacks/8/add`,
    ]);
    expect(JSON.parse(String(calls[1].init.body))).toEqual({ pull_requests: [1102] });
    expect(await readCache(1102)).toMatchObject({
      stack_number: 8,
      stack_position: 2,
      stack_size: 2,
    });
  });

  it('does not add below a parent that is not the stack top', async () => {
    const parentWorktree = unique('wt-parent');
    const childWorktree = unique('wt-child');
    await seedWorktree({ worktreeId: parentWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-parent'),
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      prNumber: 1201,
      branch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-child'),
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 1202,
      branch: 'feature/child',
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 1201,
      branch: 'feature/parent',
      stackNumber: 9,
      stackPosition: 1,
      stackSize: 2,
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 1202,
      branch: 'feature/child',
      baseRef: 'feature/parent',
    });

    mockGenerateInstallationToken.mockClear();
    const { fetchImpl, calls } = fetchSequence([]);

    await linkStackedPullRequestsFromWebhook({
      payload: makePayload({ prNumber: 1202, headRef: 'feature/child', baseRef: 'feature/parent' }),
      owner: OWNER,
      installationId: '98765',
      appType: 'standard',
      fetchImpl,
      sleep: async () => {},
    });

    // The cached position/size already says the parent is not the top, so no
    // request (and no repeated 422) is made for a sibling fork.
    expect(calls).toHaveLength(0);
    expect(mockGenerateInstallationToken).not.toHaveBeenCalled();
  });

  it('skips an already linked child regardless of stale parent metadata', async () => {
    const parentWorktree = unique('wt-parent');
    const childWorktree = unique('wt-child');
    await seedWorktree({ worktreeId: parentWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-parent'),
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      prNumber: 1301,
      branch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-child'),
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 1302,
      branch: 'feature/child',
    });
    // Parent cache says "no stack", child cache already has a stack number.
    await seedCache({ userId: OWNER.userId, prNumber: 1301, branch: 'feature/parent' });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 1302,
      branch: 'feature/child',
      baseRef: 'feature/parent',
      stackNumber: 12,
      stackPosition: 2,
      stackSize: 2,
    });

    mockGenerateInstallationToken.mockClear();
    const { fetchImpl, calls } = fetchSequence([]);

    await linkStackedPullRequestsFromWebhook({
      payload: makePayload({ prNumber: 1302, headRef: 'feature/child', baseRef: 'feature/parent' }),
      owner: OWNER,
      installationId: '98765',
      appType: 'standard',
      fetchImpl,
      sleep: async () => {},
    });

    expect(calls).toHaveLength(0);
    expect(mockGenerateInstallationToken).not.toHaveBeenCalled();
  });

  it('requires the parent session link to be verified', async () => {
    const parentWorktree = unique('wt-parent');
    const childWorktree = unique('wt-child');
    await seedWorktree({ worktreeId: parentWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-parent'),
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      prNumber: 1401,
      branch: 'feature/parent',
      verified: false,
    });
    await seedSession({
      sessionId: unique('ses-child'),
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 1402,
      branch: 'feature/child',
    });
    await seedCache({ userId: OWNER.userId, prNumber: 1401, branch: 'feature/parent' });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 1402,
      branch: 'feature/child',
      baseRef: 'feature/parent',
    });

    mockGenerateInstallationToken.mockClear();
    const { fetchImpl, calls } = fetchSequence([]);

    await linkStackedPullRequestsFromWebhook({
      payload: makePayload({ prNumber: 1402, headRef: 'feature/child', baseRef: 'feature/parent' }),
      owner: OWNER,
      installationId: '98765',
      appType: 'standard',
      fetchImpl,
      sleep: async () => {},
    });

    expect(calls).toHaveLength(0);
    expect(mockGenerateInstallationToken).not.toHaveBeenCalled();
  });

  it('does not link across owners even when the worktree ids and branches match', async () => {
    const other = await insertTestUser();
    userIds.push(other.id);
    const parentWorktree = unique('wt-parent');
    const childWorktree = unique('wt-child');
    await seedWorktree({ worktreeId: parentWorktree, userId: other.id });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-parent'),
      worktreeId: parentWorktree,
      userId: other.id,
      prNumber: 1501,
      branch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-child'),
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 1502,
      branch: 'feature/child',
    });
    await seedCache({
      userId: other.id,
      prNumber: 1501,
      branch: 'feature/parent',
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 1502,
      branch: 'feature/child',
      baseRef: 'feature/parent',
    });

    const { fetchImpl, calls } = fetchSequence([]);

    await linkStackedPullRequestsFromWebhook({
      payload: makePayload({ prNumber: 1502, headRef: 'feature/child', baseRef: 'feature/parent' }),
      owner: OWNER,
      installationId: '98765',
      appType: 'standard',
      fetchImpl,
      sleep: async () => {},
    });

    expect(calls).toHaveLength(0);
  });

  it('retries 409 with bounded 250/500/1000 ms backoff', async () => {
    const parentWorktree = unique('wt-parent');
    const childWorktree = unique('wt-child');
    await seedWorktree({ worktreeId: parentWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-parent'),
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      prNumber: 1601,
      branch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-child'),
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 1602,
      branch: 'feature/child',
    });
    await seedCache({ userId: OWNER.userId, prNumber: 1601, branch: 'feature/parent' });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 1602,
      branch: 'feature/child',
      baseRef: 'feature/parent',
    });

    const sleeps: number[] = [];
    const { fetchImpl, calls } = fetchSequence([
      stackResponse({ status: 409 }),
      stackResponse({ status: 409 }),
      stackResponse({ status: 409 }),
      stackResponse({
        status: 201,
        number: 21,
        pullRequests: [{ number: 1601 }, { number: 1602 }],
      }),
    ]);

    await linkStackedPullRequestsFromWebhook({
      payload: makePayload({ prNumber: 1602, headRef: 'feature/child', baseRef: 'feature/parent' }),
      owner: OWNER,
      installationId: '98765',
      appType: 'standard',
      fetchImpl,
      sleep: async milliseconds => {
        sleeps.push(milliseconds);
      },
    });

    expect(calls).toHaveLength(4);
    expect(sleeps).toEqual([250, 500, 1000]);
    expect(await readCache(1602)).toMatchObject({ stack_number: 21 });
  });

  it('treats 422 as a soft no-op and leaves the cache unchanged', async () => {
    const parentWorktree = unique('wt-parent');
    const childWorktree = unique('wt-child');
    await seedWorktree({ worktreeId: parentWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-parent'),
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      prNumber: 1701,
      branch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-child'),
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 1702,
      branch: 'feature/child',
    });
    await seedCache({ userId: OWNER.userId, prNumber: 1701, branch: 'feature/parent' });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 1702,
      branch: 'feature/child',
      baseRef: 'feature/parent',
    });

    const { fetchImpl } = fetchSequence([stackResponse({ status: 422 })]);

    await expect(
      linkStackedPullRequestsFromWebhook({
        payload: makePayload({
          prNumber: 1702,
          headRef: 'feature/child',
          baseRef: 'feature/parent',
        }),
        owner: OWNER,
        installationId: '98765',
        appType: 'standard',
        fetchImpl,
        sleep: async () => {},
      })
    ).resolves.toBeUndefined();
    expect(await readCache(1702)).toMatchObject({ stack_number: null, stack_position: null });
  });

  it('skips the GitHub API for KiloConnect-Lite', async () => {
    const parentWorktree = unique('wt-parent');
    const childWorktree = unique('wt-child');
    await seedWorktree({ worktreeId: parentWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-parent'),
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      prNumber: 1802,
      branch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-child'),
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 1801,
      branch: 'feature/child',
    });
    await seedCache({ userId: OWNER.userId, prNumber: 1802, branch: 'feature/parent' });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 1801,
      branch: 'feature/child',
      baseRef: 'feature/parent',
    });
    mockGenerateInstallationToken.mockClear();
    const { fetchImpl, calls } = fetchSequence([]);

    await linkStackedPullRequestsFromWebhook({
      payload: makePayload({ prNumber: 1801, headRef: 'feature/child' }),
      owner: OWNER,
      installationId: '98765',
      appType: 'lite',
      fetchImpl,
      sleep: async () => {},
    });

    expect(calls).toHaveLength(0);
    expect(mockGenerateInstallationToken).not.toHaveBeenCalled();
  });

  it('does not mint an installation token when no parent or child worktree exists', async () => {
    const worktree = unique('wt-single');
    await seedWorktree({ worktreeId: worktree, userId: OWNER.userId });
    await seedSession({
      sessionId: unique('ses-single'),
      worktreeId: worktree,
      userId: OWNER.userId,
      prNumber: 1851,
      branch: 'feature/single',
    });
    await seedCache({ userId: OWNER.userId, prNumber: 1851, branch: 'feature/single' });

    mockGenerateInstallationToken.mockClear();
    const { fetchImpl, calls } = fetchSequence([]);

    await linkStackedPullRequestsFromWebhook({
      payload: makePayload({ prNumber: 1851, headRef: 'feature/single' }),
      owner: OWNER,
      installationId: '98765',
      appType: 'standard',
      fetchImpl,
      sleep: async () => {},
    });

    expect(calls).toHaveLength(0);
    expect(mockGenerateInstallationToken).not.toHaveBeenCalled();
  });

  it('links the child when the parent PR becomes verified after the child exists', async () => {
    const parentWorktree = unique('wt-parent');
    const childWorktree = unique('wt-child');
    await seedWorktree({ worktreeId: parentWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-parent'),
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      prNumber: 2001,
      branch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-child'),
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 2002,
      branch: 'feature/child',
    });
    await seedCache({ userId: OWNER.userId, prNumber: 2001, branch: 'feature/parent' });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 2002,
      branch: 'feature/child',
      baseRef: 'feature/parent',
    });

    const { fetchImpl, calls } = fetchSequence([
      stackResponse({
        status: 201,
        number: 55,
        pullRequests: [{ number: 2001 }, { number: 2002 }],
      }),
    ]);

    // The webhook is the parent PR, not the child's.
    await linkStackedPullRequestsFromWebhook({
      payload: makePayload({ prNumber: 2001, headRef: 'feature/parent', baseRef: 'main' }),
      owner: OWNER,
      installationId: '98765',
      appType: 'standard',
      fetchImpl,
      sleep: async () => {},
    });

    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      pull_requests: [2001, 2002],
    });
    expect(await readCache(2002)).toMatchObject({ stack_number: 55, stack_position: 2 });
  });

  it('links after the webhook cache upsert verified the child', async () => {
    const parentWorktree = unique('wt-parent');
    const childWorktree = unique('wt-child');
    await seedWorktree({ worktreeId: parentWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-parent'),
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      prNumber: 2101,
      branch: 'feature/parent',
    });
    const childSessionId = unique('ses-child');
    await seedSession({
      sessionId: childSessionId,
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 2102,
      branch: 'feature/child',
      verified: false,
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 2101,
      branch: 'feature/parent',
    });

    const payload = makePayload({
      prNumber: 2102,
      headRef: 'feature/child',
      baseRef: 'feature/parent',
    });
    await upsertCliSessionPullRequestsFromWebhook(payload, OWNER);

    const { fetchImpl, calls } = fetchSequence([
      stackResponse({
        status: 201,
        number: 66,
        pullRequests: [{ number: 2101 }, { number: 2102 }],
      }),
    ]);

    await linkStackedPullRequestsFromWebhook({
      payload,
      owner: OWNER,
      installationId: '98765',
      appType: 'standard',
      fetchImpl,
      sleep: async () => {},
    });

    expect(calls).toHaveLength(1);
    expect(await readCache(2102)).toMatchObject({
      stack_number: 66,
      stack_position: 2,
      stack_size: 2,
      pr_base_ref: 'feature/parent',
    });
  });

  it('logs an installation-token IP allow-list denial without reporting it as an error', async () => {
    jest.clearAllMocks();
    const parentWorktree = unique('wt-parent-ip-denied');
    const childWorktree = unique('wt-child-ip-denied');
    await seedWorktree({ worktreeId: parentWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/ip-denied',
    });
    await seedSession({
      sessionId: unique('ses-parent-ip-denied'),
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      prNumber: 2201,
      branch: 'feature/ip-denied',
    });
    await seedSession({
      sessionId: unique('ses-child-ip-denied'),
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 2202,
      branch: 'feature/ip-denied-child',
    });
    await seedCache({ userId: OWNER.userId, prNumber: 2201, branch: 'feature/ip-denied' });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 2202,
      branch: 'feature/ip-denied-child',
      baseRef: 'feature/ip-denied',
    });

    const denial = Object.assign(
      new Error(
        'Although you appear to have the correct authorization credentials, the `acme` organization has an IP allow list enabled, and 192.0.2.1 is not permitted.'
      ),
      { status: 403 }
    );
    mockGenerateInstallationToken.mockRejectedValueOnce(denial);

    const { fetchImpl, calls } = fetchSequence([]);

    await linkStackedPullRequestsFromWebhook({
      payload: makePayload({
        prNumber: 2202,
        headRef: 'feature/ip-denied-child',
        baseRef: 'feature/ip-denied',
      }),
      owner: OWNER,
      installationId: '98765',
      appType: 'standard',
      fetchImpl,
      sleep: async () => {},
    });

    expect(calls).toHaveLength(0);
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockLogExceptInTest.mock.calls).toEqual([
      ['{"event":"github.stack_linking_ip_allow_list_denied","reason":"github_ip_allow_list"}'],
    ]);
  });

  it('still reports other installation-token failures as errors', async () => {
    jest.clearAllMocks();
    const parentWorktree = unique('wt-parent-token-failed');
    const childWorktree = unique('wt-child-token-failed');
    await seedWorktree({ worktreeId: parentWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/token-failed',
    });
    await seedSession({
      sessionId: unique('ses-parent-token-failed'),
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      prNumber: 2203,
      branch: 'feature/token-failed',
    });
    await seedSession({
      sessionId: unique('ses-child-token-failed'),
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 2204,
      branch: 'feature/token-failed-child',
    });
    await seedCache({ userId: OWNER.userId, prNumber: 2203, branch: 'feature/token-failed' });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 2204,
      branch: 'feature/token-failed-child',
      baseRef: 'feature/token-failed',
    });

    const failure = Object.assign(new Error('Bad credentials'), { status: 401 });
    mockGenerateInstallationToken.mockRejectedValueOnce(failure);

    const { fetchImpl } = fetchSequence([]);

    await linkStackedPullRequestsFromWebhook({
      payload: makePayload({
        prNumber: 2204,
        headRef: 'feature/token-failed-child',
        baseRef: 'feature/token-failed',
      }),
      owner: OWNER,
      installationId: '98765',
      appType: 'standard',
      fetchImpl,
      sleep: async () => {},
    });

    expect(mockCaptureException).toHaveBeenCalledWith(failure, {
      tags: { source: 'stack_linking' },
      extra: { repo: GIT_URL, prNumber: 2204, ownerKind: 'user' },
    });
    expect(mockLogExceptInTest.mock.calls).toEqual([
      ['stack link: failed', { repo: GIT_URL, pr_number: 2204, error: 'Bad credentials' }],
    ]);
  });

  it('keeps database reads constant across eligible children and parent sessions', async () => {
    const parentWorktree = unique('wt-parent-query');
    await seedWorktree({ worktreeId: parentWorktree, userId: OWNER.userId });
    for (let index = 0; index < 6; index += 1) {
      const prNumber = 3001 + index;
      const branch = `feature/parent-${index}`;
      await seedSession({
        sessionId: unique(`ses-parent-${index}`),
        worktreeId: parentWorktree,
        userId: OWNER.userId,
        prNumber,
        branch,
      });
      await seedCache({ userId: OWNER.userId, prNumber, branch });
    }

    async function seedMismatchedChild(index: number): Promise<void> {
      const childWorktree = unique(`wt-child-query-${index}`);
      await seedWorktree({
        worktreeId: childWorktree,
        userId: OWNER.userId,
        parentWorktreeId: parentWorktree,
        baseBranch: `feature/child-${index}`,
      });
      const prNumber = 3100 + index;
      const branch = `feature/child-${index}`;
      await seedSession({
        sessionId: unique(`ses-child-query-${index}`),
        worktreeId: childWorktree,
        userId: OWNER.userId,
        prNumber,
        branch,
      });
      await seedCache({
        userId: OWNER.userId,
        prNumber,
        branch,
        baseRef: 'feature/does-not-match',
      });
    }

    const { fetchImpl, calls } = fetchSequence([]);
    const payload = makePayload({
      prNumber: 3001,
      headRef: 'feature/parent-0',
      baseRef: 'main',
    });
    const link = () =>
      linkStackedPullRequestsFromWebhook({
        payload,
        owner: OWNER,
        installationId: '98765',
        appType: 'standard',
        fetchImpl,
        sleep: async () => {},
      });

    await seedMismatchedChild(0);
    const oneChild = await measureQueryCount(link);

    for (let index = 1; index < 5; index += 1) {
      await seedMismatchedChild(index);
    }
    const fiveChildren = await measureQueryCount(link);

    expect(calls).toHaveLength(0);
    expect(fiveChildren.queryCount).toBe(oneChild.queryCount);
    expect(fiveChildren.queryCount).toBeLessThanOrEqual(8);
  });

  it('refreshes the parent cache after linking before linking its child', async () => {
    const grandparentWorktree = unique('wt-grandparent');
    const parentWorktree = unique('wt-parent-fresh');
    const childWorktree = unique('wt-child-fresh');
    await seedWorktree({ worktreeId: grandparentWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      parentWorktreeId: grandparentWorktree,
      baseBranch: 'feature/grandparent',
    });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-grandparent'),
      worktreeId: grandparentWorktree,
      userId: OWNER.userId,
      prNumber: 3151,
      branch: 'feature/grandparent',
    });
    await seedSession({
      sessionId: unique('ses-parent-fresh'),
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      prNumber: 3152,
      branch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-child-fresh'),
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 3153,
      branch: 'feature/child',
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 3151,
      branch: 'feature/grandparent',
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 3152,
      branch: 'feature/parent',
      baseRef: 'feature/grandparent',
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 3153,
      branch: 'feature/child',
      baseRef: 'feature/parent',
    });

    mockGenerateInstallationToken.mockClear();
    const { fetchImpl, calls } = fetchSequence([
      stackResponse({
        number: 77,
        pullRequests: [{ number: 3151 }, { number: 3152 }],
      }),
      stackResponse({
        number: 77,
        pullRequests: [{ number: 3151 }, { number: 3152 }],
      }),
      stackResponse({
        number: 77,
        pullRequests: [{ number: 3151 }, { number: 3152 }, { number: 3153 }],
      }),
    ]);

    await linkStackedPullRequestsFromWebhook({
      payload: makePayload({
        prNumber: 3152,
        headRef: 'feature/parent',
        baseRef: 'feature/grandparent',
      }),
      owner: OWNER,
      installationId: '98765',
      appType: 'standard',
      fetchImpl,
      sleep: async () => {},
    });

    expect(calls.map(call => `${call.init.method} ${call.url}`)).toEqual([
      `POST https://api.github.com/repos/${REPO}/stacks`,
      `GET https://api.github.com/repos/${REPO}/stacks/77`,
      `POST https://api.github.com/repos/${REPO}/stacks/77/add`,
    ]);
    expect(JSON.parse(String(calls[2].init.body))).toEqual({ pull_requests: [3153] });
    expect(await readCache(3153)).toMatchObject({
      stack_number: 77,
      stack_position: 3,
      stack_size: 3,
    });
    expect(mockGenerateInstallationToken).toHaveBeenCalledTimes(1);
    expect(mockGenerateInstallationToken).toHaveBeenCalledWith('98765', 'standard');
  });

  it('keeps the newest eight verified sessions per worktree when batching', async () => {
    const rootWorktree = unique('wt-root-cap');
    const busyChildWorktree = unique('wt-child-busy');
    const sparseChildWorktree = unique('wt-child-sparse');
    await seedWorktree({ worktreeId: rootWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: busyChildWorktree,
      userId: OWNER.userId,
      parentWorktreeId: rootWorktree,
      baseBranch: 'feature/busy',
    });
    await seedWorktree({
      worktreeId: sparseChildWorktree,
      userId: OWNER.userId,
      parentWorktreeId: rootWorktree,
      baseBranch: 'feature/sparse',
    });

    // The sparse child's session is older than all of the busy child's sessions,
    // so a single global LIMIT 8 would crowd it out of the batch.
    await seedSession({
      sessionId: unique('ses-sparse'),
      worktreeId: sparseChildWorktree,
      userId: OWNER.userId,
      prNumber: 3300,
      branch: 'feature/sparse',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 3300,
      branch: 'feature/sparse',
      baseRef: 'feature/root',
    });
    for (let index = 0; index < 9; index += 1) {
      const prNumber = 3210 + index;
      const branch = `feature/busy-${index}`;
      await seedSession({
        sessionId: unique(`ses-busy-${index}`),
        worktreeId: busyChildWorktree,
        userId: OWNER.userId,
        prNumber,
        branch,
        updatedAt: `2026-02-01T00:00:0${index}.000Z`,
      });
      await seedCache({
        userId: OWNER.userId,
        prNumber,
        branch,
        baseRef: 'feature/does-not-match',
      });
    }
    await seedSession({
      sessionId: unique('ses-root-cap'),
      worktreeId: rootWorktree,
      userId: OWNER.userId,
      prNumber: 3200,
      branch: 'feature/root',
      updatedAt: '2026-03-01T00:00:00.000Z',
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 3200,
      branch: 'feature/root',
    });

    const { fetchImpl, calls } = fetchSequence([
      stackResponse({
        number: 88,
        pullRequests: [{ number: 3200 }, { number: 3300 }],
      }),
    ]);

    await linkStackedPullRequestsFromWebhook({
      payload: makePayload({
        prNumber: 3200,
        headRef: 'feature/root',
        baseRef: 'main',
      }),
      owner: OWNER,
      installationId: '98765',
      appType: 'standard',
      fetchImpl,
      sleep: async () => {},
    });

    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      pull_requests: [3200, 3300],
    });
    expect(await readCache(3300)).toMatchObject({
      stack_number: 88,
      stack_position: 2,
      stack_size: 2,
    });
  });

  it('logs and reports a GET stack error as a soft no-op', async () => {
    const parentWorktree = unique('wt-parent');
    const childWorktree = unique('wt-child');
    await seedWorktree({ worktreeId: parentWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-parent'),
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      prNumber: 3401,
      branch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-child'),
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 3402,
      branch: 'feature/child',
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 3401,
      branch: 'feature/parent',
      stackNumber: 77,
      stackPosition: 1,
      stackSize: 1,
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 3402,
      branch: 'feature/child',
      baseRef: 'feature/parent',
    });

    mockCaptureException.mockClear();
    mockLogExceptInTest.mockClear();
    const error = new Error('network down');
    const calls: FetchCall[] = [];
    const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      throw error;
    }) as unknown as typeof fetch;

    await expect(
      linkStackedPullRequestsFromWebhook({
        payload: makePayload({
          prNumber: 3402,
          headRef: 'feature/child',
          baseRef: 'feature/parent',
        }),
        owner: OWNER,
        installationId: '98765',
        appType: 'standard',
        fetchImpl,
        sleep: async () => {},
      })
    ).resolves.toBeUndefined();

    expect(calls).toHaveLength(1);
    expect(calls[0].init.method).toBe('GET');
    expect(mockLogExceptInTest).toHaveBeenCalledWith(
      'stack link: request failed',
      expect.objectContaining({
        repo: GIT_URL,
        parent_pr: 3401,
        child_pr: 3402,
        operation: 'get',
        error: 'network down',
      })
    );
    expect(mockCaptureException).toHaveBeenCalledWith(error, {
      tags: { source: 'stack_linking' },
      extra: {
        repo: GIT_URL,
        parentPr: 3401,
        childPr: 3402,
        operation: 'get',
      },
    });
    expect(await readCache(3402)).toMatchObject({ stack_number: null, stack_position: null });
  });

  it('logs a malformed GET stack response as a soft no-op', async () => {
    const parentWorktree = unique('wt-parent');
    const childWorktree = unique('wt-child');
    await seedWorktree({ worktreeId: parentWorktree, userId: OWNER.userId });
    await seedWorktree({
      worktreeId: childWorktree,
      userId: OWNER.userId,
      parentWorktreeId: parentWorktree,
      baseBranch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-parent'),
      worktreeId: parentWorktree,
      userId: OWNER.userId,
      prNumber: 3501,
      branch: 'feature/parent',
    });
    await seedSession({
      sessionId: unique('ses-child'),
      worktreeId: childWorktree,
      userId: OWNER.userId,
      prNumber: 3502,
      branch: 'feature/child',
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 3501,
      branch: 'feature/parent',
      stackNumber: 78,
      stackPosition: 1,
      stackSize: 1,
    });
    await seedCache({
      userId: OWNER.userId,
      prNumber: 3502,
      branch: 'feature/child',
      baseRef: 'feature/parent',
    });

    mockCaptureException.mockClear();
    mockLogExceptInTest.mockClear();
    const { fetchImpl, calls } = fetchSequence([stackResponse({ status: 200 })]);

    await expect(
      linkStackedPullRequestsFromWebhook({
        payload: makePayload({
          prNumber: 3502,
          headRef: 'feature/child',
          baseRef: 'feature/parent',
        }),
        owner: OWNER,
        installationId: '98765',
        appType: 'standard',
        fetchImpl,
        sleep: async () => {},
      })
    ).resolves.toBeUndefined();

    expect(calls).toHaveLength(1);
    expect(calls[0].init.method).toBe('GET');
    expect(mockLogExceptInTest).toHaveBeenCalledWith(
      'stack link: response carried no pull_requests array',
      expect.objectContaining({
        repo: GIT_URL,
        parent_pr: 3501,
        child_pr: 3502,
        operation: 'get',
      })
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(await readCache(3502)).toMatchObject({ stack_number: null, stack_position: null });
  });
});
