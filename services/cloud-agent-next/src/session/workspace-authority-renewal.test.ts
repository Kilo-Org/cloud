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
  });
  createAuthorization.mockResolvedValue({ authorization: { id: 'fresh' }, token: 'runtime' });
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

  it('offloads renewal through waitUntil without awaiting describe()', async () => {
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
    });
    void renewal.then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(true);
    expect(waitUntil).toHaveBeenCalledOnce();
    const task = waitUntil.mock.calls[0]?.[0] as Promise<void> | undefined;
    finish({ state: 'active', authorizationId: 'id', worktreeId: null, organizationId: null });
    await task;
  });

  it('caches active workspace descriptions and bounds eviction to 1024 entries', async () => {
    const active = {
      state: 'active' as const,
      authorizationId: 'authorization-1',
      worktreeId: null,
      organizationId: null,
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
    });
    await send();
    expect(describeWorkspace).toHaveBeenCalledTimes(2);
  });
});
