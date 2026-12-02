import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  cli_sessions_v2,
  cloud_agent_worktrees,
  organization_memberships,
  organizations,
  type CliSessionV2,
  type NewCliSessionV2,
  type User,
} from '@kilocode/db/schema';
import { TRPCClientError } from '@trpc/client';
import { and, eq, inArray } from 'drizzle-orm';
import type { createCallerForUser as createCallerForUserType } from './test-utils';
import type * as trpcInit from '@kilocode/web-shared/lib/trpc/init';
import type * as rootModule from './root-router';

const UUID = '12345678-1234-4234-9234-123456789abc';
const PARENT_UUID = '87654321-4321-4321-8321-cba987654321';
const ORGANIZATION_ID = '9a283302-b75d-4375-a1ba-e319a02e18b7';
const OTHER_ORGANIZATION_ID = '4a283302-b75d-4375-a1ba-e319a02e18b7';
const USER_ID = 'oauth/github|worktree-parent-owner';
const OTHER_USER_ID = 'oauth/github|worktree-parent-other';
const ANCHOR_KILO_SESSION_ID = 'ses_anchor_parent_navigation_1';
const PARENT_KILO_SESSION_ID = 'ses_parent_navigation_1';
const ANCHOR_SESSION_ID = `workspace_${UUID}`;
const PARENT_SESSION_ID = `workspace_${PARENT_UUID}`;
const WORKTREE_ID = `worktree_${UUID}`;
const PARENT_WORKTREE_ID = `worktree_${PARENT_UUID}`;
const INITIAL_TIME = '2026-08-26T00:00:00.000Z';

const mockGetSession = jest.fn<(sessionId: string) => Promise<Record<string, unknown>>>();
const mockBrowserSetup = jest.fn<(...args: unknown[]) => unknown>();
const mockReadBrowserAuthority = jest.fn<(...args: unknown[]) => Promise<unknown>>();
type FixtureMint = { kind: 'ok'; value: string } | { kind: 'invalid_session' };
const mockMint = jest.fn<() => Promise<FixtureMint>>();
const mockLegacyMint = jest
  .fn<(...args: unknown[]) => Promise<{ token: string }>>()
  .mockResolvedValue({ token: 'legacy-fixture' });

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/uts-bff/browser-session'
  ),
  browserSessionSetup: (...args: unknown[]) => mockBrowserSetup(...args),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  readBrowserAuthority: (...args: unknown[]) => mockReadBrowserAuthority(...args),
}));

jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: jest.fn(() => ({ getSession: mockGetSession })),
  rethrowCloudAgentError: jest.fn(),
  InsufficientCreditsError: class InsufficientCreditsError extends Error {},
}));

jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: (...args: unknown[]) => mockLegacyMint(...args),
}));

jest.mock('@/lib/auth/kilo-token-signing', () => {
  const actual: Record<string, unknown> = jest.requireActual('@/lib/auth/kilo-token-signing');
  return {
    ...actual,
    generateApiToken: jest.fn(async () => 'api-token'),
  };
});

jest.mock('next/server', () => {
  const actual: Record<string, unknown> = jest.requireActual('next/server');
  return {
    ...actual,
    after: jest.fn(),
  };
});

jest.mock('@/lib/cloud-agent/session-events', () => ({
  notifyCliSessionRenamed: jest.fn(),
}));

jest.mock('@sentry/nextjs', () => {
  const actual: Record<string, unknown> = jest.requireActual('@sentry/nextjs');
  return {
    ...actual,
    captureException: jest.fn(),
  };
});

const baseSession: CliSessionV2 = {
  session_id: ANCHOR_KILO_SESSION_ID,
  kilo_user_id: USER_ID,
  version: 0,
  title: 'Anchor',
  public_id: null,
  parent_session_id: null,
  organization_id: null,
  cloud_agent_session_id: ANCHOR_SESSION_ID,
  profile_id: null,
  cloud_agent_session_scope_id: null,
  cloud_agent_worktree_id: WORKTREE_ID,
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
  created_at: INITIAL_TIME,
  updated_at: INITIAL_TIME,
};

function makeSession(overrides: Partial<NewCliSessionV2> = {}): NewCliSessionV2 {
  return { ...baseSession, ...overrides };
}

async function insertAnchor(overrides: Partial<NewCliSessionV2> = {}) {
  await db.insert(cli_sessions_v2).values(makeSession(overrides));
}

async function insertParent(overrides: Partial<NewCliSessionV2> = {}) {
  await db.insert(cli_sessions_v2).values(
    makeSession({
      session_id: PARENT_KILO_SESSION_ID,
      title: 'Parent chat',
      cloud_agent_session_id: PARENT_SESSION_ID,
      cloud_agent_worktree_id: null,
      ...overrides,
    })
  );
}

async function insertWorktree(overrides: {
  worktreeId: string;
  userId?: string;
  organizationId?: string | null;
  name?: string | null;
  deletionStartedAt?: string | null;
  deletionCompletedAt?: string | null;
}) {
  await db.insert(cloud_agent_worktrees).values({
    worktree_id: overrides.worktreeId,
    kilo_user_id: overrides.userId ?? USER_ID,
    organization_id: overrides.organizationId ?? null,
    name: overrides.name ?? null,
    created_at: INITIAL_TIME,
    deletion_started_at: overrides.deletionStartedAt ?? null,
    deletion_completed_at: overrides.deletionCompletedAt ?? null,
  });
}

function trpcFailure(code: 'FORBIDDEN' | 'NOT_FOUND') {
  return new TRPCClientError(code === 'FORBIDDEN' ? 'denied' : 'missing', {
    result: {
      error: {
        code: -32000,
        message: code,
        data: { code, httpStatus: code === 'FORBIDDEN' ? 403 : 404 },
      },
    },
  });
}

let createCallerForUser: typeof createCallerForUserType;
let user: User;

beforeAll(async () => {
  createCallerForUser = (await import('./test-utils')).createCallerForUser;
  user = await insertTestUser({
    id: USER_ID,
    google_user_email: 'worktree-parent-owner@example.com',
    google_user_name: 'Worktree Parent Owner',
    is_admin: false,
  });
  await insertTestUser({
    id: OTHER_USER_ID,
    google_user_email: 'worktree-parent-other@example.com',
    google_user_name: 'Worktree Parent Other',
    is_admin: false,
  });
  await db.insert(organizations).values([
    { id: ORGANIZATION_ID, name: 'Worktree parent org', created_by_kilo_user_id: user.id },
    {
      id: OTHER_ORGANIZATION_ID,
      name: 'Other worktree parent org',
      created_by_kilo_user_id: user.id,
    },
  ]);
}, 30_000);

beforeEach(async () => {
  jest.clearAllMocks();
  const userIds = [USER_ID, OTHER_USER_ID];
  await db.delete(cli_sessions_v2).where(inArray(cli_sessions_v2.kilo_user_id, userIds));
  await db
    .delete(cloud_agent_worktrees)
    .where(inArray(cloud_agent_worktrees.kilo_user_id, userIds));
  await db
    .delete(organization_memberships)
    .where(inArray(organization_memberships.kilo_user_id, userIds));
  await db.insert(organization_memberships).values([
    { kilo_user_id: USER_ID, organization_id: ORGANIZATION_ID, role: 'member' },
    { kilo_user_id: USER_ID, organization_id: OTHER_ORGANIZATION_ID, role: 'member' },
    { kilo_user_id: OTHER_USER_ID, organization_id: ORGANIZATION_ID, role: 'member' },
  ]);
  mockGetSession.mockReset().mockResolvedValue({ parentCloudAgentSessionId: PARENT_SESSION_ID });
});

describe('cliSessionsV2.worktreeParent', () => {
  it('returns the canonical parent for a personal worktree', async () => {
    await insertAnchor();
    await insertParent();

    const caller = await createCallerForUser(USER_ID);
    const result = await caller.cliSessionsV2.worktreeParent({
      worktreeId: WORKTREE_ID,
      organizationId: null,
    });

    expect(result).toEqual({
      session_id: PARENT_KILO_SESSION_ID,
      title: 'Parent chat',
      organization_id: null,
    });
    expect(mockGetSession).toHaveBeenCalledWith(ANCHOR_SESSION_ID);
  });

  it('returns an organization parent only within the exact organization', async () => {
    await insertAnchor({ organization_id: ORGANIZATION_ID });
    await insertParent({ organization_id: ORGANIZATION_ID });

    const caller = await createCallerForUser(USER_ID);
    const result = await caller.cliSessionsV2.worktreeParent({
      worktreeId: WORKTREE_ID,
      organizationId: ORGANIZATION_ID,
    });

    expect(result).toEqual({
      session_id: PARENT_KILO_SESSION_ID,
      title: 'Parent chat',
      organization_id: ORGANIZATION_ID,
    });
  });

  it('rejects a caller whose organization membership was removed before any Worker read', async () => {
    await db
      .delete(organization_memberships)
      .where(
        and(
          eq(organization_memberships.kilo_user_id, USER_ID),
          eq(organization_memberships.organization_id, ORGANIZATION_ID)
        )
      );

    const caller = await createCallerForUser(USER_ID);
    await expect(
      caller.cliSessionsV2.worktreeParent({
        worktreeId: WORKTREE_ID,
        organizationId: ORGANIZATION_ID,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockGetSession).not.toHaveBeenCalled();
  });

  it('returns null for a worktree owned by another user', async () => {
    await insertAnchor({ kilo_user_id: OTHER_USER_ID });
    await insertParent({ kilo_user_id: OTHER_USER_ID });

    const caller = await createCallerForUser(USER_ID);
    await expect(
      caller.cliSessionsV2.worktreeParent({ worktreeId: WORKTREE_ID, organizationId: null })
    ).resolves.toBeNull();
    expect(mockGetSession).not.toHaveBeenCalled();
  });

  it('returns null when the anchor belongs to a different organization scope', async () => {
    await insertAnchor({ organization_id: ORGANIZATION_ID });
    await insertParent({ organization_id: ORGANIZATION_ID });

    const caller = await createCallerForUser(USER_ID);
    await expect(
      caller.cliSessionsV2.worktreeParent({
        worktreeId: WORKTREE_ID,
        organizationId: OTHER_ORGANIZATION_ID,
      })
    ).resolves.toBeNull();
    expect(mockGetSession).not.toHaveBeenCalled();
  });

  it('returns null without a Worker read when the anchor row is missing', async () => {
    await insertParent();

    const caller = await createCallerForUser(USER_ID);
    await expect(
      caller.cliSessionsV2.worktreeParent({ worktreeId: WORKTREE_ID, organizationId: null })
    ).resolves.toBeNull();
    expect(mockGetSession).not.toHaveBeenCalled();
  });

  it.each([
    [null, ORGANIZATION_ID],
    [ORGANIZATION_ID, OTHER_ORGANIZATION_ID],
  ])(
    'does not expose a parent from another organization scope: %s to %s',
    async (scope, parentScope) => {
      await insertAnchor({ organization_id: scope });
      await insertParent({ organization_id: parentScope });

      const caller = await createCallerForUser(USER_ID);
      await expect(
        caller.cliSessionsV2.worktreeParent({ worktreeId: WORKTREE_ID, organizationId: scope })
      ).resolves.toBeNull();
      expect(mockGetSession).toHaveBeenCalledWith(ANCHOR_SESSION_ID);
    }
  );

  it('does not expose a parent owned by another user', async () => {
    await insertAnchor();
    await insertParent({ kilo_user_id: OTHER_USER_ID });

    const caller = await createCallerForUser(USER_ID);
    await expect(
      caller.cliSessionsV2.worktreeParent({ worktreeId: WORKTREE_ID, organizationId: null })
    ).resolves.toBeNull();
  });

  it('hides the link when the parent root chat was deleted', async () => {
    await insertAnchor();

    const caller = await createCallerForUser(USER_ID);
    await expect(
      caller.cliSessionsV2.worktreeParent({ worktreeId: WORKTREE_ID, organizationId: null })
    ).resolves.toBeNull();
  });

  it('returns null without a Worker read while the worktree is being deleted', async () => {
    await insertAnchor();
    await insertParent();
    await insertWorktree({ worktreeId: WORKTREE_ID, deletionStartedAt: INITIAL_TIME });

    const caller = await createCallerForUser(USER_ID);
    await expect(
      caller.cliSessionsV2.worktreeParent({ worktreeId: WORKTREE_ID, organizationId: null })
    ).resolves.toBeNull();
    expect(mockGetSession).not.toHaveBeenCalled();
  });

  it('returns null when the parent worktree is being deleted', async () => {
    await insertAnchor();
    await insertParent({ cloud_agent_worktree_id: PARENT_WORKTREE_ID });
    await insertWorktree({ worktreeId: PARENT_WORKTREE_ID, deletionStartedAt: INITIAL_TIME });

    const caller = await createCallerForUser(USER_ID);
    await expect(
      caller.cliSessionsV2.worktreeParent({ worktreeId: WORKTREE_ID, organizationId: null })
    ).resolves.toBeNull();
  });

  it.each(['FORBIDDEN', 'NOT_FOUND'] as const)(
    'returns null when the Worker reports %s',
    async code => {
      await insertAnchor();
      await insertParent();
      mockGetSession.mockRejectedValueOnce(trpcFailure(code));

      const caller = await createCallerForUser(USER_ID);
      await expect(
        caller.cliSessionsV2.worktreeParent({ worktreeId: WORKTREE_ID, organizationId: null })
      ).resolves.toBeNull();
    }
  );

  it('rethrows transient Worker failures so the client can retry', async () => {
    await insertAnchor();
    await insertParent();
    mockGetSession.mockRejectedValueOnce(new Error('worker unavailable'));

    const caller = await createCallerForUser(USER_ID);
    await expect(
      caller.cliSessionsV2.worktreeParent({ worktreeId: WORKTREE_ID, organizationId: null })
    ).rejects.toThrow('worker unavailable');
  });

  it('prefers the parent worktree custom name over the parent chat title', async () => {
    await insertAnchor();
    await insertParent({ cloud_agent_worktree_id: PARENT_WORKTREE_ID });
    await insertWorktree({ worktreeId: PARENT_WORKTREE_ID, name: 'Authentication investigation' });

    const caller = await createCallerForUser(USER_ID);
    const result = await caller.cliSessionsV2.worktreeParent({
      worktreeId: WORKTREE_ID,
      organizationId: null,
    });

    expect(result).toEqual({
      session_id: PARENT_KILO_SESSION_ID,
      title: 'Authentication investigation',
      organization_id: null,
    });
  });

  it('returns null when the anchor has no parent lineage', async () => {
    await insertAnchor();
    await insertParent();
    mockGetSession.mockResolvedValueOnce({});

    const caller = await createCallerForUser(USER_ID);
    await expect(
      caller.cliSessionsV2.worktreeParent({ worktreeId: WORKTREE_ID, organizationId: null })
    ).resolves.toBeNull();
  });
});

describe('Cloud Agent personal runtime reads with a live UTS browser session', () => {
  const flag = 'CLOUD_AGENT_RUNTIME_READ_TOKEN_ISSUER';
  const originalFlag = process.env[flag];
  const sid = randomUUID();
  const handle = 'A'.repeat(43);
  const issuer = 'http://127.0.0.1:8800';
  const scope = 'cloud-agent-next:sessions.read';
  const payload = {
    sessionId: ANCHOR_SESSION_ID,
    userId: USER_ID,
    parentCloudAgentSessionId: PARENT_SESSION_ID,
    execution: null,
    timestamp: 123,
    version: 1,
  };
  function createCaller(ctx: trpcInit.TRPCContext) {
    // Load the resolver after this suite has registered its credential-boundary mocks.
    const { createCallerFactory } = jest.requireActual<typeof trpcInit>(
      '@kilocode/web-shared/lib/trpc/init'
    );
    const { rootRouter } = jest.requireActual<typeof rootModule>('./root-router');
    const { cliSessionsV2, cloudAgentNext } = createCallerFactory(rootRouter)(ctx);
    return {
      worktreeParent: cliSessionsV2.worktreeParent,
      getWithRuntimeState: cliSessionsV2.getWithRuntimeState,
      getSession: cloudAgentNext.getSession,
    };
  }

  function browser(overrides: Partial<trpcInit.TRPCContext> = {}): trpcInit.TRPCContext {
    return {
      user,
      browserSessionFamily: 'uts',
      scopedUtsBrowserSession: true,
      webSessionId: sid,
      webSessionPepper: null,
      headersList: new Headers({ cookie: 'synthetic-browser-cookie' }),
      ...overrides,
    };
  }

  beforeEach(async () => {
    process.env[flag] = 'uts';
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      iss: issuer,
      aud: 'cloud-agent-next',
      scope,
      env: 'development',
      client_id: 'kilo-web',
      sub: USER_ID,
      sid,
      iat: now,
      exp: now + 600,
      jti: randomUUID(),
    })
      .setProtectedHeader({ alg: 'HS256' })
      .sign(new Uint8Array(32));
    mockBrowserSetup.mockReturnValue({
      issuer,
      environment: 'development',
      client: { mintAccountToken: mockMint },
    });
    mockReadBrowserAuthority.mockResolvedValue({
      kind: 'current',
      authority: { family: 'uts', user_id: USER_ID },
      credential: `${handle}.none`,
    });
    mockMint.mockResolvedValue({ kind: 'ok', value: token });
    mockGetSession.mockResolvedValue(payload);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalFlag === undefined) delete process.env[flag];
    else process.env[flag] = originalFlag;
  });

  it('sends one exact unbatched getSession GET per router operation and returns the same data', async () => {
    await insertAnchor();
    await insertParent();
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe('http://localhost:8794');
      expect(url.pathname).toBe('/trpc/getSession');
      expect([...url.searchParams.keys()]).toEqual(['input']);
      expect(JSON.parse(url.searchParams.get('input') ?? '')).toEqual({
        cloudAgentSessionId: ANCHOR_SESSION_ID,
      });
      expect(init).toMatchObject({ method: 'GET', redirect: 'error', cache: 'no-store' });
      const headers = new Headers(init?.headers);
      expect(headers.has('cookie')).toBe(false);
      expect(headers.has('x-internal-api-key')).toBe(false);
      const minted = (await mockMint.mock.results.at(-1)?.value) as FixtureMint | undefined;
      expect(
        minted?.kind === 'ok' && headers.get('authorization') === `Bearer ${minted.value}`
      ).toBe(true);
      return Response.json({ result: { data: payload } });
    });
    const caller = createCaller(browser());
    const parent = await caller.worktreeParent({ worktreeId: WORKTREE_ID, organizationId: null });
    const runtime = await caller.getWithRuntimeState({ session_id: ANCHOR_KILO_SESSION_ID });
    const session = await caller.getSession({ cloudAgentSessionId: ANCHOR_SESSION_ID });
    expect(parent).toEqual({
      session_id: PARENT_KILO_SESSION_ID,
      title: 'Parent chat',
      organization_id: null,
    });
    expect(runtime.runtimeState).toEqual(payload);
    expect(session).toEqual(payload);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(mockMint.mock.calls).toEqual([
      [handle, { scope }],
      [handle, { scope }],
      [handle, { scope }],
    ]);
    expect(mockLegacyMint).not.toHaveBeenCalled();

    delete process.env[flag];
    await expect(
      caller.worktreeParent({ worktreeId: WORKTREE_ID, organizationId: null })
    ).resolves.toEqual(parent);
    await expect(
      caller.getWithRuntimeState({ session_id: ANCHOR_KILO_SESSION_ID })
    ).resolves.toEqual(runtime);
    await expect(caller.getSession({ cloudAgentSessionId: ANCHOR_SESSION_ID })).resolves.toEqual(
      session
    );
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(mockGetSession.mock.calls).toEqual([
      [ANCHOR_SESSION_ID],
      [ANCHOR_SESSION_ID],
      [ANCHOR_SESSION_ID],
    ]);
  });

  it.each(['legacy browser', 'unscoped UTS cookie', 'bearer', 'organization'] as const)(
    'keeps legacy issuance and the canonical tenant for the %s cohort when opted in',
    async cohort => {
      const org = cohort === 'organization' ? ORGANIZATION_ID : null;
      await insertAnchor({ organization_id: org });
      await insertParent({ organization_id: org });
      const ctx =
        cohort === 'organization'
          ? browser()
          : cohort === 'unscoped UTS cookie'
            ? browser({ scopedUtsBrowserSession: undefined })
            : {
                user,
                headersList:
                  cohort === 'bearer'
                    ? new Headers({ authorization: 'Bearer synthetic' })
                    : new Headers({ cookie: 'legacy' }),
              };
      const caller = createCaller(ctx);
      await expect(
        caller.worktreeParent({ worktreeId: WORKTREE_ID, organizationId: org })
      ).resolves.toMatchObject({ organization_id: org });
      await expect(
        caller.getWithRuntimeState({ session_id: ANCHOR_KILO_SESSION_ID })
      ).resolves.toMatchObject({ runtimeState: payload });
      if (org === null) {
        await expect(
          caller.getSession({ cloudAgentSessionId: ANCHOR_SESSION_ID })
        ).resolves.toEqual(payload);
      } else {
        await expect(
          caller.getSession({ cloudAgentSessionId: ANCHOR_SESSION_ID })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      }
      const numLegacyReads = org === null ? 3 : 2;
      expect(mockBrowserSetup).not.toHaveBeenCalled();
      expect(mockGetSession.mock.calls).toEqual(
        Array.from({ length: numLegacyReads }, () => [ANCHOR_SESSION_ID])
      );
      expect(mockLegacyMint.mock.calls).toEqual(
        Array.from({ length: numLegacyReads }, () => [
          user,
          'cloud-agent-next',
          {
            headers: ctx.headersList,
            organizationId: org ?? undefined,
            tokenSource: 'cloud-agent',
          },
        ])
      );
    }
  );

  it('rejects foreign runtime and worktree targets before attempting to mint', async () => {
    await insertAnchor({ kilo_user_id: OTHER_USER_ID });
    const caller = createCaller(browser());
    await expect(
      caller.worktreeParent({ worktreeId: WORKTREE_ID, organizationId: null })
    ).resolves.toBeNull();
    await expect(
      caller.getWithRuntimeState({ session_id: ANCHOR_KILO_SESSION_ID })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      caller.getSession({ cloudAgentSessionId: ANCHOR_SESSION_ID })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockBrowserSetup).not.toHaveBeenCalled();
    expect(mockLegacyMint).not.toHaveBeenCalled();
  });

  it('does not return a parent from another tenant even when the anchor read succeeds', async () => {
    await insertAnchor();
    await insertParent({ organization_id: ORGANIZATION_ID });
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ result: { data: payload } }));
    await expect(
      createCaller(browser()).worktreeParent({ worktreeId: WORKTREE_ID, organizationId: null })
    ).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(mockLegacyMint).not.toHaveBeenCalled();
  });

  it.each(['worker refusal', 'mint refusal', 'authorization header'] as const)(
    'fails closed after selection on %s without a legacy mint or retry',
    async cause => {
      await insertAnchor();
      if (cause === 'mint refusal') mockMint.mockResolvedValue({ kind: 'invalid_session' });
      const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
        Response.json(
          {
            error: {
              message: 'denied',
              code: -32001,
              data: { code: 'UNAUTHORIZED', httpStatus: 401 },
            },
          },
          { status: 401 }
        )
      );
      const caller = createCaller(
        browser(
          cause === 'authorization header'
            ? { headersList: new Headers({ authorization: '' }) }
            : {}
        )
      );
      await expect(
        caller.getWithRuntimeState({ session_id: ANCHOR_KILO_SESSION_ID })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(fetch).toHaveBeenCalledTimes(cause === 'worker refusal' ? 1 : 0);
      expect(mockLegacyMint).not.toHaveBeenCalled();
    }
  );
});
