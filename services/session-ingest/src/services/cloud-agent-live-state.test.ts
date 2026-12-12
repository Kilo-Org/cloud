import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublishCloudAgentLiveStateRequest } from '@kilocode/session-ingest-contracts';

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(() => ({})),
}));

vi.mock('@kilocode/worker-utils/cloud-agent-session-access', () => ({
  queryAccessibleCloudAgentSessionWorktree: vi.fn(),
  queryRetiringHostedSession: vi.fn(),
  resolveWorktreeAccess: vi.fn(),
}));

vi.mock('./session-access', () => ({
  resolveAccessibleKiloSession: vi.fn(),
}));

vi.mock('../dos/UserConnectionDO', () => ({
  getUserConnectionDO: vi.fn(),
}));

import {
  queryAccessibleCloudAgentSessionWorktree,
  queryRetiringHostedSession,
  resolveWorktreeAccess,
} from '@kilocode/worker-utils/cloud-agent-session-access';
import { getUserConnectionDO } from '../dos/UserConnectionDO';
import { publishAuthorizedCloudAgentLiveState } from './cloud-agent-live-state';
import { resolveAccessibleKiloSession } from './session-access';
import type { Env } from '../env';
import type { SessionEventPayload } from '../types/user-connection-protocol';

const kiloUserId = 'user-1';
const kiloSessionId = 'ses_12345678901234567890123456';
const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
const organizationId = '11111111-1111-4111-8111-111111111111';

const env = {
  HYPERDRIVE: { connectionString: 'postgres://unused' },
  SESSION_SYNC: { fetch: vi.fn() },
  STS: {},
} as unknown as Env;

const ctx = { waitUntil: vi.fn() };
const notifySessionEvent = vi.fn(async (_event: SessionEventPayload) => ({ delivered: 2 }));

function request(overrides: {
  identity?: Partial<PublishCloudAgentLiveStateRequest['identity']>;
  update?: PublishCloudAgentLiveStateRequest['update'];
}): PublishCloudAgentLiveStateRequest {
  return {
    version: 1,
    identity: {
      kiloUserId,
      kiloSessionId,
      cloudAgentSessionId,
      organizationId,
      worktreeId,
      ...overrides.identity,
    },
    update: overrides.update ?? { kind: 'wakeup', cloudAgentSessionId },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.mocked(getUserConnectionDO).mockReturnValue({
    notifySessionEvent,
  } as unknown as ReturnType<typeof getUserConnectionDO>);
  vi.mocked(queryAccessibleCloudAgentSessionWorktree).mockResolvedValue({
    kiloSessionId,
    organizationId,
    worktreeId,
  });
  vi.mocked(queryRetiringHostedSession).mockResolvedValue(false);
  vi.mocked(resolveWorktreeAccess).mockResolvedValue({
    worktreeId,
    kiloUserId,
    organizationId,
  });
  vi.mocked(resolveAccessibleKiloSession).mockResolvedValue(null);
});

describe('publishAuthorizedCloudAgentLiveState', () => {
  it('fans an authorized publication out to the exact owner with its tenant', async () => {
    const outcome = await publishAuthorizedCloudAgentLiveState(env, ctx, request({}));

    expect(outcome).toBe('published');
    expect(queryAccessibleCloudAgentSessionWorktree).toHaveBeenCalledWith(
      {},
      {
        kiloUserId,
        cloudAgentSessionId,
        expectedOrganizationId: organizationId,
      }
    );
    expect(resolveWorktreeAccess).toHaveBeenCalledWith(
      {},
      {
        kiloUserId,
        worktreeId,
        organizationId,
      }
    );
    expect(notifySessionEvent).toHaveBeenCalledWith({
      type: 'cloud.wakeup.updated',
      data: { v: 1, cloudAgentSessionId, organizationId },
    });
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
  });

  it('refuses a frame whose Cloud Agent id differs from its identity', async () => {
    const outcome = await publishAuthorizedCloudAgentLiveState(
      env,
      ctx,
      request({
        identity: { cloudAgentSessionId: 'workspace_22222222-2222-4222-8222-222222222222' },
      })
    );

    expect(outcome).toBe('refused');
    expect(queryAccessibleCloudAgentSessionWorktree).not.toHaveBeenCalled();
    expect(notifySessionEvent).not.toHaveBeenCalled();
  });

  it('refuses a sandbox frame that names another workspace than its identity', async () => {
    const outcome = await publishAuthorizedCloudAgentLiveState(
      env,
      ctx,
      request({
        update: {
          kind: 'sandbox-status',
          cloudAgentSessionId,
          worktreeId: 'worktree_22222222-2222-4222-8222-222222222222',
          sandbox: { status: 'active' },
        },
      })
    );

    expect(outcome).toBe('refused');
    expect(notifySessionEvent).not.toHaveBeenCalled();
  });

  it('resolves only a rowless standalone chat through Session Sync', async () => {
    vi.mocked(queryAccessibleCloudAgentSessionWorktree).mockResolvedValue(null);

    const outcome = await publishAuthorizedCloudAgentLiveState(
      env,
      ctx,
      request({ identity: { worktreeId: null, organizationId: null } })
    );

    expect(outcome).toBe('refused');
    expect(resolveAccessibleKiloSession).toHaveBeenCalledWith(env, {
      kiloUserId,
      kiloSessionId,
      expectedOrganizationId: null,
      expectedCloudAgentSessionScopeId: cloudAgentSessionId,
    });
    expect(notifySessionEvent).not.toHaveBeenCalled();
  });

  it('refuses a workspace publication when no row or manifest carries the chat', async () => {
    vi.mocked(queryAccessibleCloudAgentSessionWorktree).mockResolvedValue(null);
    vi.mocked(resolveAccessibleKiloSession).mockResolvedValue({
      kiloSessionId,
      organizationId,
      cloudAgentSessionScopeId: cloudAgentSessionId,
    });

    const outcome = await publishAuthorizedCloudAgentLiveState(env, ctx, request({}));

    expect(outcome).toBe('refused');
    expect(resolveAccessibleKiloSession).not.toHaveBeenCalled();
    expect(notifySessionEvent).not.toHaveBeenCalled();
  });

  it('refuses a chat that belongs to another workspace of the same owner', async () => {
    const otherWorktreeId = 'worktree_22222222-2222-4222-8222-222222222222';
    vi.mocked(queryAccessibleCloudAgentSessionWorktree).mockResolvedValue({
      kiloSessionId,
      organizationId,
      worktreeId: otherWorktreeId,
    });

    const outcome = await publishAuthorizedCloudAgentLiveState(env, ctx, request({}));

    expect(outcome).toBe('refused');
    expect(resolveWorktreeAccess).not.toHaveBeenCalled();
    expect(queryRetiringHostedSession).not.toHaveBeenCalled();
    expect(notifySessionEvent).not.toHaveBeenCalled();
  });

  it('refuses a manifest session that names a Kilo session id of another chat', async () => {
    vi.mocked(queryAccessibleCloudAgentSessionWorktree).mockResolvedValue({
      kiloSessionId: 'ses_22222222222222222222222222',
      organizationId,
      worktreeId,
    });

    const outcome = await publishAuthorizedCloudAgentLiveState(env, ctx, request({}));

    expect(outcome).toBe('refused');
    expect(notifySessionEvent).not.toHaveBeenCalled();
  });

  it('refuses a stored session in another tenant', async () => {
    vi.mocked(queryAccessibleCloudAgentSessionWorktree).mockResolvedValue({
      kiloSessionId,
      organizationId: '22222222-2222-4222-8222-222222222222',
      worktreeId,
    });

    const outcome = await publishAuthorizedCloudAgentLiveState(env, ctx, request({}));

    expect(outcome).toBe('refused');
    expect(notifySessionEvent).not.toHaveBeenCalled();
  });

  it('refuses a revoked session even when a stale row still answers', async () => {
    vi.mocked(queryRetiringHostedSession).mockResolvedValue(true);

    const outcome = await publishAuthorizedCloudAgentLiveState(env, ctx, request({}));

    expect(outcome).toBe('refused');
    expect(notifySessionEvent).not.toHaveBeenCalled();
  });

  it('refuses a workspace the owner no longer reaches', async () => {
    vi.mocked(resolveWorktreeAccess).mockResolvedValue(null);

    const outcome = await publishAuthorizedCloudAgentLiveState(env, ctx, request({}));

    expect(outcome).toBe('refused');
    expect(notifySessionEvent).not.toHaveBeenCalled();
  });

  it('resolves a rowless standalone hosted chat through Session Sync', async () => {
    vi.mocked(queryAccessibleCloudAgentSessionWorktree).mockResolvedValue(null);
    vi.mocked(resolveAccessibleKiloSession).mockResolvedValue({
      kiloSessionId,
      organizationId: null,
      cloudAgentSessionScopeId: cloudAgentSessionId,
    });

    const outcome = await publishAuthorizedCloudAgentLiveState(
      env,
      ctx,
      request({
        identity: { worktreeId: null, organizationId: null },
        update: { kind: 'background-activity', cloudAgentSessionId },
      })
    );

    expect(outcome).toBe('published');
    expect(notifySessionEvent).toHaveBeenCalledWith({
      type: 'cloud.background.activity.changed',
      data: { v: 1, cloudAgentSessionId, organizationId: null },
    });
  });

  it('keeps the sandbox snapshot on a personal frame and routes an organization frame', async () => {
    vi.mocked(queryAccessibleCloudAgentSessionWorktree).mockResolvedValue({
      kiloSessionId,
      organizationId: null,
      worktreeId,
    });
    await publishAuthorizedCloudAgentLiveState(
      env,
      ctx,
      request({
        identity: { organizationId: null, worktreeId },
        update: {
          kind: 'sandbox-status',
          cloudAgentSessionId,
          worktreeId,
          sandbox: { status: 'active', observedAt: 1 },
        },
      })
    );
    expect(notifySessionEvent.mock.calls[0]?.[0]).toMatchObject({
      type: 'cloud.sandbox.status',
      data: { organizationId: null, sandbox: { status: 'active', observedAt: 1 } },
    });

    notifySessionEvent.mockClear();
    vi.mocked(queryAccessibleCloudAgentSessionWorktree).mockResolvedValue({
      kiloSessionId,
      organizationId,
      worktreeId,
    });
    await publishAuthorizedCloudAgentLiveState(
      env,
      ctx,
      request({
        update: {
          kind: 'sandbox-status',
          cloudAgentSessionId,
          worktreeId,
          sandbox: { status: 'active', observedAt: 2 },
        },
      })
    );
    const routed = notifySessionEvent.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(routed.data).toEqual({
      v: 1,
      cloudAgentSessionId,
      worktreeId,
      organizationId,
    });
    expect('sandbox' in routed.data).toBe(false);
  });

  it('accepts a duplicate delivery and a late snapshot as independent replacements', async () => {
    await publishAuthorizedCloudAgentLiveState(env, ctx, request({}));
    await publishAuthorizedCloudAgentLiveState(env, ctx, request({}));
    expect(notifySessionEvent).toHaveBeenCalledTimes(2);

    vi.mocked(queryAccessibleCloudAgentSessionWorktree).mockResolvedValue({
      kiloSessionId,
      organizationId: null,
      worktreeId,
    });
    const newer = request({
      identity: { organizationId: null },
      update: {
        kind: 'sandbox-status',
        cloudAgentSessionId,
        worktreeId,
        sandbox: { status: 'active', observedAt: 2 },
      },
    });
    const older = request({
      identity: { organizationId: null },
      update: {
        kind: 'sandbox-status',
        cloudAgentSessionId,
        worktreeId,
        sandbox: { status: 'active', observedAt: 1 },
      },
    });
    await publishAuthorizedCloudAgentLiveState(env, ctx, newer);
    await publishAuthorizedCloudAgentLiveState(env, ctx, older);

    expect(notifySessionEvent).toHaveBeenCalledTimes(4);
    const lateFrame = notifySessionEvent.mock.calls[3];
    if (lateFrame === undefined) throw new Error('missing late delivery');
    expect(
      (lateFrame[0] as { data: { sandbox: { observedAt: number } } }).data.sandbox.observedAt
    ).toBe(1);
  });

  it('turns the token-scoped roster frame into a tenant read trigger only', async () => {
    vi.mocked(queryAccessibleCloudAgentSessionWorktree).mockResolvedValue({
      kiloSessionId,
      organizationId: null,
      worktreeId: null,
    });
    await publishAuthorizedCloudAgentLiveState(
      env,
      ctx,
      request({
        identity: { worktreeId: null, organizationId: null },
        update: { kind: 'roster', cloudAgentSessionId },
      })
    );

    expect(notifySessionEvent).toHaveBeenCalledWith({
      type: 'cloud.roster.changed',
      data: { v: 1, organizationId: null, worktreeId: null },
    });
  });

  it('names the authorized workspace on a roster frame', async () => {
    await publishAuthorizedCloudAgentLiveState(
      env,
      ctx,
      request({ update: { kind: 'roster', cloudAgentSessionId } })
    );

    expect(notifySessionEvent).toHaveBeenCalledWith({
      type: 'cloud.roster.changed',
      data: { v: 1, organizationId, worktreeId },
    });
  });

  it('drops an oversized frame without a fan-out', async () => {
    const outcome = await publishAuthorizedCloudAgentLiveState(
      env,
      ctx,
      request({
        update: {
          kind: 'sandbox-status',
          cloudAgentSessionId,
          worktreeId,
          sandbox: { blob: 'x'.repeat(40_000) },
        },
      })
    );

    expect(outcome).toBe('too_large');
    expect(notifySessionEvent).not.toHaveBeenCalled();
  });
});
