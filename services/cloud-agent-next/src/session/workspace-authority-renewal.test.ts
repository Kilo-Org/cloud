import { beforeEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import type * as RuntimeAuthorizationModule from '@kilocode/worker-utils/runtime-authorization';
import type { Env } from '../types.js';

const { describeWorkspace, reauthorize, createAuthorization } = vi.hoisted(() => ({
  describeWorkspace: vi.fn(),
  reauthorize: vi.fn(),
  createAuthorization: vi.fn(),
}));
vi.mock('../control-plane/workspace/workspace-stub.js', () => ({
  getWorkspaceStub: () => ({ describe: describeWorkspace, reauthorize }),
}));
vi.mock('@kilocode/worker-utils/runtime-authorization', async importActual => ({
  ...(await importActual<typeof RuntimeAuthorizationModule>()),
  createRuntimeAuthorization: createAuthorization,
  sealRuntimeAuthorization: async () => 'fresh-workspace-seal',
}));

vi.mock('../secrets.js', () => ({
  readCloudAgentNextSecret: async () => 'fixture-secret',
}));

const {
  invalidateAllWorkspaceAuthorityStatuses,
  invalidateWorkspaceAuthorityStatus,
  renewWorkspaceAuthorityForUserSend,
} = await import('./workspace-authority-renewal.js');

const userId = 'oauth/owner';
const workspaceSessionId = 'workspace_12345678-1234-4234-8234-123456789abc';
const env = {
  HYPERDRIVE: { connectionString: 'postgres://fixture' },
  ENVIRONMENT: 'production',
} as unknown as Env;

function token(claims: Record<string, unknown>): string {
  return jwt.sign(claims, 'fixture');
}

const userAdmission = token({
  aud: 'cloud-agent-next',
  tokenPurpose: 'human-api',
  runtimeAdmission: { source: 'user', authorizationUserId: userId, authorizationPepper: null },
});

beforeEach(() => {
  vi.clearAllMocks();
  invalidateAllWorkspaceAuthorityStatuses();
  describeWorkspace.mockResolvedValue({
    state: 'expired',
    authorizationId: '12345678-1234-4234-8234-123456789abc',
    worktreeId: 'worktree_12345678-1234-4234-8234-123456789abc',
    organizationId: null,
    delegationExpiresAt: null,
  });
  createAuthorization.mockResolvedValue({
    authorization: {
      id: 'fresh',
      delegationExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
    token: 'runtime',
  });
  reauthorize.mockResolvedValue({ status: 'renewed' });
});

describe('workspace authority renewal on a user send', () => {
  it('renews an expired workspace from the owner credential, bound to the workspace', async () => {
    await renewWorkspaceAuthorityForUserSend({
      env,
      userId,
      authToken: userAdmission,
      workspaceSessionId,
    });
    expect(createAuthorization).toHaveBeenCalledWith(
      expect.objectContaining({
        token: userAdmission,
        resourceKind: 'cloud-agent-next',
        resourceId: workspaceSessionId,
      })
    );
    expect(createAuthorization.mock.calls[0][0]).not.toHaveProperty('organizationId');
    expect(reauthorize).toHaveBeenCalledWith({
      expectedAuthorizationId: '12345678-1234-4234-8234-123456789abc',
      runtimeAuthorizationSeal: 'fresh-workspace-seal',
    });
  });

  it('binds an organization workspace renewal to that organization', async () => {
    describeWorkspace.mockResolvedValue({
      state: 'expired',
      authorizationId: '12345678-1234-4234-8234-123456789abc',
      worktreeId: null,
      organizationId: 'org-1',
    });
    await renewWorkspaceAuthorityForUserSend({
      env,
      userId,
      authToken: userAdmission,
      workspaceSessionId,
    });
    expect(createAuthorization).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-1' })
    );
  });

  it.each(['active', 'revoked', 'deleted', 'unestablished'] as const)(
    'leaves a %s workspace unchanged',
    async state => {
      describeWorkspace.mockResolvedValue({
        state,
        authorizationId: state === 'active' || state === 'revoked' ? 'id' : null,
        worktreeId: null,
        organizationId: null,
      });
      await renewWorkspaceAuthorityForUserSend({
        env,
        userId,
        authToken: userAdmission,
        workspaceSessionId,
      });
      expect(createAuthorization).not.toHaveBeenCalled();
      expect(reauthorize).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['a Cloud Agent authority', { aud: 'cloud-agent-next', cloudAgentAuthority: {} }],
    ['a delegated runtime token', { aud: 'kilo-api', runtimeAuthorization: { id: 'x' } }],
    [
      'an automation admission',
      { aud: 'cloud-agent-next', runtimeAdmission: { source: 'automation' } },
    ],
    ['a legacy token', { kiloUserId: userId }],
  ])('never renews from %s', async (_name, claims) => {
    await renewWorkspaceAuthorityForUserSend({
      env,
      userId,
      authToken: token(claims),
      workspaceSessionId,
    });
    expect(describeWorkspace).not.toHaveBeenCalled();
  });

  it('does not fail the send when renewal is unavailable', async () => {
    createAuthorization.mockRejectedValue(new Error('membership unavailable'));
    await expect(
      renewWorkspaceAuthorityForUserSend({
        env,
        userId,
        authToken: userAdmission,
        workspaceSessionId,
      })
    ).resolves.toBeUndefined();
    expect(reauthorize).not.toHaveBeenCalled();
  });

  it('does nothing for a chat that cannot launch children', async () => {
    await renewWorkspaceAuthorityForUserSend({
      env,
      userId,
      authToken: userAdmission,
      workspaceSessionId: undefined,
    });
    expect(describeWorkspace).not.toHaveBeenCalled();
  });

  it('awaits the renewal commit before resolving even when waitUntil is available', async () => {
    let finish!: (value: unknown) => void;
    describeWorkspace.mockReturnValueOnce(
      new Promise(resolve => {
        finish = resolve;
      })
    );
    const waitUntil = vi.fn();
    let settled = false;
    const renewal = renewWorkspaceAuthorityForUserSend({
      env,
      ctx: { waitUntil },
      userId,
      authToken: userAdmission,
      workspaceSessionId,
    }).then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    finish({
      state: 'expired',
      authorizationId: '12345678-1234-4234-8234-123456789abc',
      worktreeId: 'worktree_12345678-1234-4234-8234-123456789abc',
      organizationId: null,
      delegationExpiresAt: null,
    });
    await renewal;
    expect(settled).toBe(true);
    expect(reauthorize).toHaveBeenCalledOnce();
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('caches active workspace descriptions and bounds eviction to 1024 entries', async () => {
    const active = {
      state: 'active' as const,
      authorizationId: 'authorization-1',
      worktreeId: null,
      organizationId: null,
      delegationExpiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
    };
    describeWorkspace.mockResolvedValue(active);
    const decodedClaims = jwt.decode(userAdmission);
    const send = (workspace: string) =>
      renewWorkspaceAuthorityForUserSend({
        env,
        userId,
        authToken: userAdmission,
        decodedClaims,
        workspaceSessionId: workspace,
      });
    await send(workspaceSessionId);
    await send(workspaceSessionId);
    expect(describeWorkspace).toHaveBeenCalledTimes(1);
    for (let index = 0; index < 1024; index++) {
      await send(`workspace_${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`);
    }
    await send(workspaceSessionId);
    expect(describeWorkspace).toHaveBeenCalledTimes(1026);
  });

  it('invalidates a cached workspace description explicitly', async () => {
    describeWorkspace.mockResolvedValue({
      state: 'active',
      authorizationId: 'authorization-1',
      worktreeId: null,
      organizationId: null,
      delegationExpiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
    });
    const send = () =>
      renewWorkspaceAuthorityForUserSend({
        env,
        userId,
        authToken: userAdmission,
        workspaceSessionId,
      });
    await send();
    await send();
    expect(describeWorkspace).toHaveBeenCalledTimes(1);
    invalidateWorkspaceAuthorityStatus(userId, workspaceSessionId);
    await send();
    expect(describeWorkspace).toHaveBeenCalledTimes(2);
  });

  it('does not cache a transient renewal failure', async () => {
    createAuthorization.mockRejectedValueOnce(new Error('membership unavailable'));
    const send = () =>
      renewWorkspaceAuthorityForUserSend({
        env,
        userId,
        authToken: userAdmission,
        workspaceSessionId,
      });
    await send();
    describeWorkspace.mockResolvedValue({
      state: 'active',
      authorizationId: 'authorization-1',
      worktreeId: null,
      organizationId: null,
      delegationExpiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
    });
    await send();
    expect(describeWorkspace).toHaveBeenCalledTimes(2);
  });

  it('does not serve a cached active status after its delegation expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = new Date('2026-01-01T00:00:00.000Z');
      vi.setSystemTime(start);
      const active = {
        state: 'active' as const,
        authorizationId: 'authorization-1',
        worktreeId: null,
        organizationId: null,
        delegationExpiresAt: new Date(start.getTime() + 1_000).toISOString(),
      };
      describeWorkspace.mockResolvedValue(active);
      const send = () =>
        renewWorkspaceAuthorityForUserSend({
          env,
          userId,
          authToken: userAdmission,
          decodedClaims: jwt.decode(userAdmission),
          workspaceSessionId,
        });
      await send();
      expect(describeWorkspace).toHaveBeenCalledTimes(1);
      vi.setSystemTime(start.getTime() + 500);
      await send();
      expect(describeWorkspace).toHaveBeenCalledTimes(1);
      vi.setSystemTime(start.getTime() + 1_000);
      describeWorkspace.mockResolvedValue({ ...active, state: 'expired' });
      await send();
      expect(describeWorkspace).toHaveBeenCalledTimes(2);
      expect(createAuthorization).toHaveBeenCalledTimes(1);
      expect(reauthorize).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an unrelated workspace renewal cached and coalesced after another is invalidated', async () => {
    const otherWorkspace = 'workspace_22345678-1234-4234-8234-123456789abc';
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => {
      finish = resolve;
    });
    describeWorkspace.mockReturnValueOnce(pending);
    const send = (workspace: string) =>
      renewWorkspaceAuthorityForUserSend({
        env,
        userId,
        authToken: userAdmission,
        decodedClaims: jwt.decode(userAdmission),
        workspaceSessionId: workspace,
      });
    const first = send(otherWorkspace);
    const second = send(otherWorkspace);
    invalidateWorkspaceAuthorityStatus(userId, workspaceSessionId);
    const third = send(otherWorkspace);
    expect(describeWorkspace).toHaveBeenCalledTimes(1);
    finish({
      state: 'active',
      authorizationId: 'authorization-1',
      worktreeId: null,
      organizationId: null,
      delegationExpiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
    });
    await Promise.all([first, second, third]);
    await send(otherWorkspace);
    expect(describeWorkspace).toHaveBeenCalledTimes(1);
  });
});
