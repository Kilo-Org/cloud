import { encodeCloudAgentRootSessionsCursor } from '@kilocode/session-ingest-contracts';
import { describe, expect, it, vi } from 'vitest';
import type { HostedTenant } from '../../hosted-tenant.js';
import type { Env, TRPCContext } from '../../types.js';
import { router } from '../auth.js';
import { listHostedSessions } from './hosted-session-list.js';

const userId = 'oauth/google:hosted-session-owner';
const sessionId = 'ses_12345678901234567890123456';
const cursor = encodeCloudAgentRootSessionsCursor({
  updatedAt: '2026-10-18 22:31:14.123456+00',
  sessionId,
});

/**
 * The handler reads Session Sync, so this fixture records the tenant it asks for. An unbound
 * credential asks for no tenant (personal plus accessible organizations), a bound one asks for its
 * exact tenant: the personal index or one organization.
 */
const hostedRoots = vi.hoisted(() => ({
  params: [] as Array<Record<string, unknown>>,
  contexts: [] as Array<unknown>,
  page: { items: [] as unknown[], nextCursor: null as string | null },
}));

const organizationAccess = vi.hoisted(() => ({
  getPgDb: vi.fn(),
  hasOrganizationAccess: vi.fn(),
}));

vi.mock('../../session-sync-root-sessions.js', () => ({
  listHostedRootSessions: async (_env: unknown, ctx: unknown, params: Record<string, unknown>) => {
    hostedRoots.params.push(params);
    hostedRoots.contexts.push(ctx);
    return hostedRoots.page;
  },
}));

vi.mock('../../db/pg', () => ({ getPgDb: organizationAccess.getPgDb }));

vi.mock('@kilocode/worker-utils', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, hasOrganizationAccess: organizationAccess.hasOrganizationAccess };
});

function fixture(
  options: {
    legacyTokenOrganizationId?: string;
    hostedTenant?: HostedTenant;
    botId?: string;
    executionCtx?: TRPCContext['executionCtx'];
  } = {}
) {
  hostedRoots.params = [];
  hostedRoots.contexts = [];
  organizationAccess.getPgDb.mockReset();
  organizationAccess.getPgDb.mockReturnValue('pg-db');
  organizationAccess.hasOrganizationAccess.mockReset();
  organizationAccess.hasOrganizationAccess.mockResolvedValue(true);
  hostedRoots.page = {
    items: [
      {
        kiloSessionId: sessionId,
        cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
        workspaceId: 'worktree_11111111-1111-4111-8111-111111111111',
        userId: 'untrusted-service-owner',
        organizationId: null,
        title: 'Hosted session',
        gitUrl: 'https://github.com/kilo-org/cloud',
        gitBranch: 'feature/hosted-session-list',
        profileId: '22222222-2222-4222-8222-222222222222',
        createdOnPlatform: 'cloud-agent-web',
        created: 1_760_000_000_000,
        updated: 1_760_000_001_000,
      },
    ],
    nextCursor: cursor,
  };
  const listCloudAgentRootSessions = vi.fn(() => {
    throw new Error('Hosted session discovery must read Session Sync, not the retired list');
  });
  const durableObjectAccess = vi.fn(() => {
    throw new Error('Hosted session discovery must not access Durable Objects');
  });
  const ctx = {
    env: {
      SESSION_INGEST: { listCloudAgentRootSessions },
      CLOUD_AGENT_SESSION: { idFromName: durableObjectAccess, get: durableObjectAccess },
      SANDBOX_SESSION: { idFromName: durableObjectAccess, get: durableObjectAccess },
    } as unknown as Env,
    userId,
    authToken: 'authenticated-user-token',
    request: new Request('https://worker.test/trpc/listHostedSessions'),
    ...(options.legacyTokenOrganizationId === undefined
      ? {}
      : { legacyTokenOrganizationId: options.legacyTokenOrganizationId }),
    ...(options.hostedTenant === undefined ? {} : { hostedTenant: options.hostedTenant }),
    ...(options.botId === undefined ? {} : { botId: options.botId }),
    ...(options.executionCtx === undefined ? {} : { executionCtx: options.executionCtx }),
  } satisfies TRPCContext;
  return {
    caller: router({ listHostedSessions }).createCaller(ctx),
    durableObjectAccess,
  };
}

describe('listHostedSessions', () => {
  it('rejects a bot credential before checking organization access or querying root sessions', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const test = fixture({
      botId: 'bot_11111111-1111-4111-8111-111111111111',
      hostedTenant: { organizationId },
    });

    await expect(test.caller.listHostedSessions({ limit: 25, cursor })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(organizationAccess.hasOrganizationAccess).not.toHaveBeenCalled();
    expect(hostedRoots.params).toEqual([]);
    expect(test.durableObjectAccess).not.toHaveBeenCalled();
  });

  it('projects only the authenticated user into passive paginated discovery', async () => {
    const test = fixture();

    await expect(test.caller.listHostedSessions({ limit: 25, cursor })).resolves.toMatchObject({
      items: [
        {
          kiloSessionId: sessionId,
          workspaceId: 'worktree_11111111-1111-4111-8111-111111111111',
          userId,
        },
      ],
      nextCursor: cursor,
    });
    // An unbound credential keeps the base rule: personal roots plus accessible organizations.
    expect(hostedRoots.params).toEqual([{ userId, organizationId: undefined, limit: 25, cursor }]);
    expect(organizationAccess.hasOrganizationAccess).not.toHaveBeenCalled();
    expect(test.durableObjectAccess).not.toHaveBeenCalled();
  });

  it('reads the personal index for a personal-bound hosted token', async () => {
    const test = fixture({ hostedTenant: { organizationId: null } });

    await expect(test.caller.listHostedSessions({ limit: 25, cursor })).resolves.toMatchObject({
      nextCursor: cursor,
    });
    expect(hostedRoots.params).toEqual([{ userId, organizationId: null, limit: 25, cursor }]);
    expect(organizationAccess.hasOrganizationAccess).not.toHaveBeenCalled();
  });

  it('reads exactly the organization of an organization-bound hosted token', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const test = fixture({ hostedTenant: { organizationId } });

    await expect(test.caller.listHostedSessions({ limit: 25, cursor })).resolves.toMatchObject({
      nextCursor: cursor,
    });
    expect(hostedRoots.params).toEqual([{ userId, organizationId, limit: 25, cursor }]);
    expect(organizationAccess.hasOrganizationAccess).toHaveBeenCalledWith('pg-db', {
      kiloUserId: userId,
      organizationId,
    });
    expect(test.durableObjectAccess).not.toHaveBeenCalled();
  });

  it('rejects an organization-bound hosted token that lost organization membership', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const test = fixture({ hostedTenant: { organizationId } });
    organizationAccess.hasOrganizationAccess.mockResolvedValue(false);

    await expect(test.caller.listHostedSessions({ limit: 25, cursor })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(organizationAccess.hasOrganizationAccess).toHaveBeenCalledWith('pg-db', {
      kiloUserId: userId,
      organizationId,
    });
    expect(hostedRoots.params).toEqual([]);
  });

  it('reads exactly the organization of an organization-bound legacy token', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const test = fixture({ legacyTokenOrganizationId: organizationId });

    await expect(test.caller.listHostedSessions({ limit: 25, cursor })).resolves.toMatchObject({
      nextCursor: cursor,
    });
    expect(hostedRoots.params).toEqual([{ userId, organizationId, limit: 25, cursor }]);
    expect(organizationAccess.hasOrganizationAccess).toHaveBeenCalledWith('pg-db', {
      kiloUserId: userId,
      organizationId,
    });
    expect(test.durableObjectAccess).not.toHaveBeenCalled();
  });

  it('rejects an organization-bound legacy token that lost organization membership', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const test = fixture({ legacyTokenOrganizationId: organizationId });
    organizationAccess.hasOrganizationAccess.mockResolvedValue(false);

    await expect(test.caller.listHostedSessions({ limit: 25, cursor })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(organizationAccess.hasOrganizationAccess).toHaveBeenCalledWith('pg-db', {
      kiloUserId: userId,
      organizationId,
    });
    expect(hostedRoots.params).toEqual([]);
  });

  it('forwards the execution context so STS token renewals run in the background', async () => {
    const executionCtx = { waitUntil: vi.fn() } as unknown as TRPCContext['executionCtx'];
    const test = fixture({ executionCtx });

    await expect(test.caller.listHostedSessions({ limit: 25, cursor })).resolves.toMatchObject({
      nextCursor: cursor,
    });
    expect(hostedRoots.contexts).toEqual([executionCtx]);
  });

  it('passes no execution context when the caller has none', async () => {
    const test = fixture();

    await expect(test.caller.listHostedSessions({ limit: 25, cursor })).resolves.toMatchObject({
      nextCursor: cursor,
    });
    expect(hostedRoots.contexts).toEqual([undefined]);
  });

  it('rejects a client-supplied owner and invalid cursor before reading any root source', async () => {
    const test = fixture();

    await expect(
      test.caller.listHostedSessions({ limit: 25, cursor: 'not-a-cursor', userId } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(hostedRoots.params).toEqual([]);
    expect(test.durableObjectAccess).not.toHaveBeenCalled();
  });
});
