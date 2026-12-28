import { beforeEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import type * as RuntimeAuthorizationModule from '@kilocode/worker-utils/runtime-authorization';
import type * as SecretsModule from '../secrets.js';
import { logger } from '../logger.js';
import type { Env } from '../types.js';

const { describeWorkspace, reauthorize, createAuthorization, readSecret, sealAuthorization } =
  vi.hoisted(() => ({
    describeWorkspace: vi.fn(),
    reauthorize: vi.fn(),
    createAuthorization: vi.fn(),
    readSecret: vi.fn(),
    sealAuthorization: vi.fn(),
  }));
vi.mock('../control-plane/workspace/workspace-stub.js', () => ({
  getWorkspaceStub: () => ({ describe: describeWorkspace, reauthorize }),
}));
vi.mock('@kilocode/worker-utils/runtime-authorization', async importActual => ({
  ...(await importActual<typeof RuntimeAuthorizationModule>()),
  createRuntimeAuthorization: createAuthorization,
  sealRuntimeAuthorization: sealAuthorization,
}));

vi.mock('../secrets.js', async importActual => ({
  ...(await importActual<typeof SecretsModule>()),
  readCloudAgentNextSecret: readSecret,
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
}

function track(promise: Promise<void>) {
  let outcome: 'pending' | 'fulfilled' | 'rejected' = 'pending';
  let resolvedValue: unknown;
  const done = promise.then(
    value => {
      outcome = 'fulfilled';
      resolvedValue = value;
    },
    () => {
      outcome = 'rejected';
    }
  );
  return {
    settled: () => outcome !== 'pending',
    outcome: () => outcome,
    resolvedValue: () => resolvedValue,
    promise,
    done,
  };
}

async function expectFulfilled(tracked: ReturnType<typeof track>): Promise<void> {
  expect(tracked.outcome()).toBe('fulfilled');
  expect(tracked.resolvedValue()).toBeUndefined();
  await expect(tracked.promise).resolves.toBeUndefined();
}

type LogLine = { level: string; fields: Record<string, unknown>; message: string };

function captureLogs() {
  const lines: LogLine[] = [];
  const spy = vi.spyOn(logger, 'withFields').mockImplementation(((
    fields: Record<string, unknown>
  ) => ({
    info: (message: string) => lines.push({ level: 'info', fields, message }),
    warn: (message: string) => lines.push({ level: 'warn', fields, message }),
    error: (message: string) => lines.push({ level: 'error', fields, message }),
  })) as unknown as typeof logger.withFields);
  return {
    lines,
    restore: () => spy.mockRestore(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  invalidateAllWorkspaceAuthorityStatuses();
  readSecret.mockReset().mockResolvedValue('fixture-secret');
  sealAuthorization.mockReset().mockResolvedValue('fresh-workspace-seal');
  describeWorkspace.mockReset().mockResolvedValue({
    state: 'expired',
    authorizationId: '12345678-1234-4234-8234-123456789abc',
    worktreeId: 'worktree_12345678-1234-4234-8234-123456789abc',
    organizationId: null,
    delegationExpiresAt: null,
  });
  createAuthorization.mockReset().mockResolvedValue({
    authorization: {
      id: 'fresh',
      delegationExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
    token: 'runtime',
  });
  reauthorize.mockReset().mockResolvedValue({ status: 'renewed' });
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

  it('logs typed signing-secret read refusals without failing the send', async () => {
    const logs = captureLogs();
    try {
      readSecret.mockRejectedValueOnce(
        new SecretUnavailableError('unavailable', { secretName: 'NEXTAUTH_SECRET' })
      );
      await expect(
        renewWorkspaceAuthorityForUserSend({
          env,
          userId,
          authToken: userAdmission,
          workspaceSessionId,
        })
      ).resolves.toBeUndefined();
      expect(createAuthorization).not.toHaveBeenCalled();
      expect(reauthorize).not.toHaveBeenCalled();
      expect(logs.lines).toContainEqual({
        level: 'warn',
        message: 'Workspace Cloud Agent authority renewal signing secret unavailable',
        fields: {
          workspaceSessionId,
          secretReason: 'unavailable',
          retryable: true,
          error: 'SecretUnavailableError',
        },
      });
    } finally {
      logs.restore();
    }
  });

  it('logs unclassified signing-secret read failures with bounded fields only', async () => {
    const logs = captureLogs();
    try {
      readSecret.mockRejectedValueOnce(new Error('raw secret failure detail'));
      await expect(
        renewWorkspaceAuthorityForUserSend({
          env,
          userId,
          authToken: userAdmission,
          workspaceSessionId,
        })
      ).resolves.toBeUndefined();
      expect(createAuthorization).not.toHaveBeenCalled();
      expect(reauthorize).not.toHaveBeenCalled();
      expect(logs.lines).toContainEqual({
        level: 'warn',
        message: 'Workspace Cloud Agent authority renewal signing secret unavailable',
        fields: {
          workspaceSessionId,
          secretReason: 'unclassified',
          retryable: false,
          error: 'Error',
        },
      });
      expect(JSON.stringify(logs.lines)).not.toContain('raw secret failure detail');
    } finally {
      logs.restore();
    }
  });

  it('logs an empty signing secret without failing the send', async () => {
    const logs = captureLogs();
    try {
      readSecret.mockResolvedValueOnce('');
      await expect(
        renewWorkspaceAuthorityForUserSend({
          env,
          userId,
          authToken: userAdmission,
          workspaceSessionId,
        })
      ).resolves.toBeUndefined();
      expect(createAuthorization).not.toHaveBeenCalled();
      expect(reauthorize).not.toHaveBeenCalled();
      expect(logs.lines).toContainEqual({
        level: 'warn',
        message: 'Workspace Cloud Agent authority renewal signing secret unavailable',
        fields: {
          workspaceSessionId,
          secretReason: 'empty',
          retryable: false,
          error: 'EmptySecret',
        },
      });
    } finally {
      logs.restore();
    }
  });

  it('does not log a signing-secret warning after invalidation cancels the renewal', async () => {
    vi.useFakeTimers();
    const logs = captureLogs();
    try {
      const readGate = deferred<string>();
      readSecret.mockReturnValueOnce(readGate.promise);
      const renewal = track(
        renewWorkspaceAuthorityForUserSend({
          env,
          userId,
          authToken: userAdmission,
          decodedClaims: jwt.decode(userAdmission),
          workspaceSessionId,
        })
      );
      await flushMicrotasks();
      expect(readSecret).toHaveBeenCalledTimes(1);

      invalidateWorkspaceAuthorityStatus(userId, workspaceSessionId);
      await flushMicrotasks();
      await expectFulfilled(renewal);

      readGate.reject(new SecretUnavailableError('denied', { secretName: 'NEXTAUTH_SECRET' }));
      await flushMicrotasks();
      expect(logs.lines.filter(line => 'secretReason' in line.fields)).toEqual([]);
    } finally {
      logs.restore();
      vi.useRealTimers();
    }
  });

  it('does not log a signing-secret warning after the renewal times out', async () => {
    vi.useFakeTimers();
    const logs = captureLogs();
    try {
      const readGate = deferred<string>();
      readSecret.mockReturnValueOnce(readGate.promise);
      const renewal = track(
        renewWorkspaceAuthorityForUserSend({
          env,
          userId,
          authToken: userAdmission,
          decodedClaims: jwt.decode(userAdmission),
          workspaceSessionId,
        })
      );
      await flushMicrotasks();
      expect(readSecret).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5_000);
      await flushMicrotasks();
      await expectFulfilled(renewal);

      readGate.reject(new Error('late signing-secret failure'));
      await flushMicrotasks();
      expect(logs.lines.filter(line => 'secretReason' in line.fields)).toEqual([]);
    } finally {
      logs.restore();
      vi.useRealTimers();
    }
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

  it('bounds a hung workspace describe RPC, coalesces concurrent sends, and recovers after timeout', async () => {
    vi.useFakeTimers();
    try {
      describeWorkspace.mockImplementationOnce(() => new Promise<never>(() => {}));
      const send = () =>
        renewWorkspaceAuthorityForUserSend({
          env,
          userId,
          authToken: userAdmission,
          decodedClaims: jwt.decode(userAdmission),
          workspaceSessionId,
        });
      const first = track(send());
      const second = track(send());
      await flushMicrotasks();
      expect(describeWorkspace).toHaveBeenCalledTimes(1);
      expect(first.settled()).toBe(false);
      expect(second.settled()).toBe(false);

      await vi.advanceTimersByTimeAsync(4_999);
      await flushMicrotasks();
      expect(first.settled()).toBe(false);
      expect(second.settled()).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      await expectFulfilled(first);
      await expectFulfilled(second);
      expect(createAuthorization).not.toHaveBeenCalled();
      expect(reauthorize).not.toHaveBeenCalled();

      describeWorkspace.mockResolvedValue({
        state: 'active',
        authorizationId: 'authorization-1',
        worktreeId: null,
        organizationId: null,
        delegationExpiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
      });
      await send();
      expect(describeWorkspace).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out a stalled workspace describe and ignores its late result', async () => {
    vi.useFakeTimers();
    try {
      const describeGate = deferred<unknown>();
      describeWorkspace.mockReturnValueOnce(describeGate.promise);
      const renewal = track(
        renewWorkspaceAuthorityForUserSend({
          env,
          userId,
          authToken: userAdmission,
          decodedClaims: jwt.decode(userAdmission),
          workspaceSessionId,
        })
      );
      await flushMicrotasks();
      expect(describeWorkspace).toHaveBeenCalledTimes(1);
      expect(renewal.settled()).toBe(false);

      await vi.advanceTimersByTimeAsync(5_000);
      await flushMicrotasks();
      await expectFulfilled(renewal);
      expect(readSecret).not.toHaveBeenCalled();
      expect(createAuthorization).not.toHaveBeenCalled();
      expect(reauthorize).not.toHaveBeenCalled();

      describeGate.resolve({
        state: 'expired',
        authorizationId: '12345678-1234-4234-8234-123456789abc',
        worktreeId: null,
        organizationId: null,
        delegationExpiresAt: null,
      });
      await flushMicrotasks();
      expect(readSecret).not.toHaveBeenCalled();
      expect(createAuthorization).not.toHaveBeenCalled();
      expect(reauthorize).not.toHaveBeenCalled();

      describeWorkspace.mockResolvedValue({
        state: 'active',
        authorizationId: 'authorization-1',
        worktreeId: null,
        organizationId: null,
        delegationExpiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
      });
      await renewWorkspaceAuthorityForUserSend({
        env,
        userId,
        authToken: userAdmission,
        decodedClaims: jwt.decode(userAdmission),
        workspaceSessionId,
      });
      expect(describeWorkspace).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out a stalled secret read and ignores its late resolution', async () => {
    vi.useFakeTimers();
    try {
      const secretGate = deferred<string>();
      readSecret.mockReturnValueOnce(secretGate.promise);
      const renewal = track(
        renewWorkspaceAuthorityForUserSend({
          env,
          userId,
          authToken: userAdmission,
          decodedClaims: jwt.decode(userAdmission),
          workspaceSessionId,
        })
      );
      await flushMicrotasks();
      expect(describeWorkspace).toHaveBeenCalledTimes(1);
      expect(readSecret).toHaveBeenCalledTimes(1);
      expect(createAuthorization).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(5_000);
      await flushMicrotasks();
      await expectFulfilled(renewal);
      expect(createAuthorization).not.toHaveBeenCalled();

      secretGate.resolve('late-secret');
      await flushMicrotasks();
      expect(createAuthorization).not.toHaveBeenCalled();
      expect(sealAuthorization).not.toHaveBeenCalled();
      expect(reauthorize).not.toHaveBeenCalled();

      describeWorkspace.mockResolvedValue({
        state: 'active',
        authorizationId: 'authorization-1',
        worktreeId: null,
        organizationId: null,
        delegationExpiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
      });
      await renewWorkspaceAuthorityForUserSend({
        env,
        userId,
        authToken: userAdmission,
        decodedClaims: jwt.decode(userAdmission),
        workspaceSessionId,
      });
      expect(describeWorkspace).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out a stalled seal and ignores its late result', async () => {
    vi.useFakeTimers();
    try {
      const sealGate = deferred<string>();
      sealAuthorization.mockReturnValueOnce(sealGate.promise);
      const renewal = track(
        renewWorkspaceAuthorityForUserSend({
          env,
          userId,
          authToken: userAdmission,
          decodedClaims: jwt.decode(userAdmission),
          workspaceSessionId,
        })
      );
      await flushMicrotasks();
      expect(createAuthorization).toHaveBeenCalledTimes(1);
      expect(sealAuthorization).toHaveBeenCalledTimes(1);
      expect(reauthorize).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(5_000);
      await flushMicrotasks();
      await expectFulfilled(renewal);
      expect(reauthorize).not.toHaveBeenCalled();

      sealGate.resolve('late-seal');
      await flushMicrotasks();
      expect(reauthorize).not.toHaveBeenCalled();

      describeWorkspace.mockResolvedValue({
        state: 'active',
        authorizationId: 'authorization-1',
        worktreeId: null,
        organizationId: null,
        delegationExpiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
      });
      await renewWorkspaceAuthorityForUserSend({
        env,
        userId,
        authToken: userAdmission,
        decodedClaims: jwt.decode(userAdmission),
        workspaceSessionId,
      });
      expect(describeWorkspace).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out a stalled runtime-authorization DB read and ignores its late resolution', async () => {
    vi.useFakeTimers();
    try {
      const createdGate = deferred<{
        authorization: { id: string; delegationExpiresAt: string };
        token: string;
      }>();
      createAuthorization.mockReturnValueOnce(createdGate.promise);
      const renewal = track(
        renewWorkspaceAuthorityForUserSend({
          env,
          userId,
          authToken: userAdmission,
          decodedClaims: jwt.decode(userAdmission),
          workspaceSessionId,
        })
      );
      await flushMicrotasks();
      expect(createAuthorization).toHaveBeenCalledTimes(1);
      expect(reauthorize).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(5_000);
      await flushMicrotasks();
      await expectFulfilled(renewal);
      expect(reauthorize).not.toHaveBeenCalled();

      createdGate.resolve({
        authorization: {
          id: 'late-authorization',
          delegationExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        },
        token: 'runtime',
      });
      await flushMicrotasks();
      expect(sealAuthorization).not.toHaveBeenCalled();
      expect(reauthorize).not.toHaveBeenCalled();

      describeWorkspace.mockResolvedValue({
        state: 'active',
        authorizationId: 'authorization-1',
        worktreeId: null,
        organizationId: null,
        delegationExpiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
      });
      await renewWorkspaceAuthorityForUserSend({
        env,
        userId,
        authToken: userAdmission,
        decodedClaims: jwt.decode(userAdmission),
        workspaceSessionId,
      });
      expect(describeWorkspace).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out a stalled reauthorize RPC and ignores its late result without caching it', async () => {
    vi.useFakeTimers();
    try {
      const reauthorizeGate = deferred<{ status: 'renewed' }>();
      reauthorize.mockReturnValueOnce(reauthorizeGate.promise);
      const renewal = track(
        renewWorkspaceAuthorityForUserSend({
          env,
          userId,
          authToken: userAdmission,
          decodedClaims: jwt.decode(userAdmission),
          workspaceSessionId,
        })
      );
      await flushMicrotasks();
      expect(reauthorize).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5_000);
      await flushMicrotasks();
      await expectFulfilled(renewal);

      reauthorizeGate.resolve({ status: 'renewed' });
      await flushMicrotasks();

      describeWorkspace.mockResolvedValue({
        state: 'active',
        authorizationId: 'authorization-1',
        worktreeId: null,
        organizationId: null,
        delegationExpiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
      });
      await renewWorkspaceAuthorityForUserSend({
        env,
        userId,
        authToken: userAdmission,
        decodedClaims: jwt.decode(userAdmission),
        workspaceSessionId,
      });
      expect(describeWorkspace).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns immediately for a pre-aborted caller signal without issuing RPCs', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      renewWorkspaceAuthorityForUserSend({
        env,
        userId,
        authToken: userAdmission,
        decodedClaims: jwt.decode(userAdmission),
        workspaceSessionId,
        signal: controller.signal,
      })
    ).resolves.toBeUndefined();
    expect(describeWorkspace).not.toHaveBeenCalled();
    expect(createAuthorization).not.toHaveBeenCalled();
    expect(reauthorize).not.toHaveBeenCalled();
  });

  it('unblocks only an aborted caller while a coalesced renewal continues for peers', async () => {
    const describeGate = deferred<unknown>();
    describeWorkspace.mockReturnValueOnce(describeGate.promise);
    const controller = new AbortController();
    const shared = renewWorkspaceAuthorityForUserSend({
      env,
      userId,
      authToken: userAdmission,
      decodedClaims: jwt.decode(userAdmission),
      workspaceSessionId,
    });
    const cancelled = track(
      renewWorkspaceAuthorityForUserSend({
        env,
        userId,
        authToken: userAdmission,
        decodedClaims: jwt.decode(userAdmission),
        workspaceSessionId,
        signal: controller.signal,
      })
    );
    await flushMicrotasks();
    expect(describeWorkspace).toHaveBeenCalledTimes(1);

    controller.abort();
    await flushMicrotasks();
    await expectFulfilled(cancelled);

    let sharedSettled = false;
    void shared.then(() => {
      sharedSettled = true;
    });
    await flushMicrotasks();
    expect(sharedSettled).toBe(false);

    describeGate.resolve({
      state: 'active',
      authorizationId: 'authorization-1',
      worktreeId: null,
      organizationId: null,
      delegationExpiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
    });
    await shared;
    await cancelled.done;
    await renewWorkspaceAuthorityForUserSend({
      env,
      userId,
      authToken: userAdmission,
      decodedClaims: jwt.decode(userAdmission),
      workspaceSessionId,
    });
    expect(describeWorkspace).toHaveBeenCalledTimes(1);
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

  it('does not cache a renewal result after its workspace was invalidated', async () => {
    const describeGate = deferred<unknown>();
    describeWorkspace.mockReturnValueOnce(describeGate.promise);
    const first = renewWorkspaceAuthorityForUserSend({
      env,
      userId,
      authToken: userAdmission,
      decodedClaims: jwt.decode(userAdmission),
      workspaceSessionId,
    });
    invalidateWorkspaceAuthorityStatus(userId, workspaceSessionId);
    describeGate.resolve({
      state: 'active',
      authorizationId: 'authorization-1',
      worktreeId: null,
      organizationId: null,
      delegationExpiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
    });
    await first;

    describeWorkspace.mockResolvedValue({
      state: 'active',
      authorizationId: 'authorization-2',
      worktreeId: null,
      organizationId: null,
      delegationExpiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
    });
    await renewWorkspaceAuthorityForUserSend({
      env,
      userId,
      authToken: userAdmission,
      decodedClaims: jwt.decode(userAdmission),
      workspaceSessionId,
    });
    expect(describeWorkspace).toHaveBeenCalledTimes(2);
  });

  it('keeps a replacement renewal coalesced after an invalidated renewal settles', async () => {
    const firstGate = deferred<unknown>();
    const secondGate = deferred<unknown>();
    describeWorkspace
      .mockReturnValueOnce(firstGate.promise)
      .mockReturnValueOnce(secondGate.promise);
    const send = () =>
      renewWorkspaceAuthorityForUserSend({
        env,
        userId,
        authToken: userAdmission,
        decodedClaims: jwt.decode(userAdmission),
        workspaceSessionId,
      });
    const first = send();
    invalidateWorkspaceAuthorityStatus(userId, workspaceSessionId);
    const second = send();
    expect(describeWorkspace).toHaveBeenCalledTimes(2);

    firstGate.resolve({
      state: 'active',
      authorizationId: 'authorization-1',
      worktreeId: null,
      organizationId: null,
      delegationExpiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
    });
    await first;

    const third = send();
    expect(describeWorkspace).toHaveBeenCalledTimes(2);

    secondGate.resolve({
      state: 'active',
      authorizationId: 'authorization-2',
      worktreeId: null,
      organizationId: null,
      delegationExpiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
    });
    await Promise.all([second, third]);
    expect(describeWorkspace).toHaveBeenCalledTimes(2);

    await send();
    expect(describeWorkspace).toHaveBeenCalledTimes(2);
  });

  it('does not let a superseded refusal delete a newer cached active status', async () => {
    const reauthorizeGate = deferred<{ status: 'denied' }>();
    reauthorize.mockReturnValueOnce(reauthorizeGate.promise);
    const first = renewWorkspaceAuthorityForUserSend({
      env,
      userId,
      authToken: userAdmission,
      decodedClaims: jwt.decode(userAdmission),
      workspaceSessionId,
    });
    await flushMicrotasks();
    expect(reauthorize).toHaveBeenCalledTimes(1);

    invalidateWorkspaceAuthorityStatus(userId, workspaceSessionId);
    describeWorkspace.mockResolvedValue({
      state: 'active',
      authorizationId: 'authorization-2',
      worktreeId: null,
      organizationId: null,
      delegationExpiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
    });
    await renewWorkspaceAuthorityForUserSend({
      env,
      userId,
      authToken: userAdmission,
      decodedClaims: jwt.decode(userAdmission),
      workspaceSessionId,
    });
    expect(describeWorkspace).toHaveBeenCalledTimes(2);

    reauthorizeGate.resolve({ status: 'denied' });
    await first;

    await renewWorkspaceAuthorityForUserSend({
      env,
      userId,
      authToken: userAdmission,
      decodedClaims: jwt.decode(userAdmission),
      workspaceSessionId,
    });
    expect(describeWorkspace).toHaveBeenCalledTimes(2);
  });

  it('aborts an in-flight renewal on invalidation and prevents late describe results from reauthorizing', async () => {
    vi.useFakeTimers();
    try {
      const describeGate = deferred<unknown>();
      describeWorkspace.mockReturnValueOnce(describeGate.promise);
      const renewal = track(
        renewWorkspaceAuthorityForUserSend({
          env,
          userId,
          authToken: userAdmission,
          decodedClaims: jwt.decode(userAdmission),
          workspaceSessionId,
        })
      );
      await flushMicrotasks();
      expect(describeWorkspace).toHaveBeenCalledTimes(1);
      expect(renewal.settled()).toBe(false);

      invalidateWorkspaceAuthorityStatus(userId, workspaceSessionId);
      await flushMicrotasks();
      await expectFulfilled(renewal);

      describeGate.resolve({
        state: 'expired',
        authorizationId: '12345678-1234-4234-8234-123456789abc',
        worktreeId: null,
        organizationId: null,
        delegationExpiresAt: null,
      });
      await flushMicrotasks();
      expect(readSecret).not.toHaveBeenCalled();
      expect(createAuthorization).not.toHaveBeenCalled();
      expect(sealAuthorization).not.toHaveBeenCalled();
      expect(reauthorize).not.toHaveBeenCalled();

      describeWorkspace.mockResolvedValue({
        state: 'active',
        authorizationId: 'authorization-2',
        worktreeId: null,
        organizationId: null,
        delegationExpiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
      });
      await renewWorkspaceAuthorityForUserSend({
        env,
        userId,
        authToken: userAdmission,
        decodedClaims: jwt.decode(userAdmission),
        workspaceSessionId,
      });
      expect(describeWorkspace).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a superseded renewal mid-flight before it can seal or reauthorize', async () => {
    vi.useFakeTimers();
    try {
      const createdGate = deferred<{
        authorization: { id: string; delegationExpiresAt: string };
        token: string;
      }>();
      createAuthorization.mockReturnValueOnce(createdGate.promise);
      const renewal = track(
        renewWorkspaceAuthorityForUserSend({
          env,
          userId,
          authToken: userAdmission,
          decodedClaims: jwt.decode(userAdmission),
          workspaceSessionId,
        })
      );
      await flushMicrotasks();
      expect(createAuthorization).toHaveBeenCalledTimes(1);
      expect(sealAuthorization).not.toHaveBeenCalled();
      expect(reauthorize).not.toHaveBeenCalled();

      invalidateWorkspaceAuthorityStatus(userId, workspaceSessionId);
      await flushMicrotasks();
      await expectFulfilled(renewal);

      createdGate.resolve({
        authorization: {
          id: 'superseded-authorization',
          delegationExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        },
        token: 'runtime',
      });
      await flushMicrotasks();
      expect(sealAuthorization).not.toHaveBeenCalled();
      expect(reauthorize).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
