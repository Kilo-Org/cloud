import jwt from 'jsonwebtoken';
import { getSandboxSessionStub, type SessionStub } from '../sandbox-session/session-stub.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchSessionMetadata } from './metadata.js';
import { assertKiloModelAvailable } from '../model-validation.js';
import type { PersistenceEnv, CloudAgentSessionState } from '../persistence/types.js';
import {
  preflightExistingPromptModel,
  preflightPreparedInitialPromptModel,
  preflightSessionRuntime,
} from './model-preflight.js';
import { CLOUDFLARE_RUNTIME_RETIRED_MESSAGE } from '../persistence/session-metadata.js';
import type { RuntimeTokenPreflightOutcome } from '../control-plane/session/session-do.js';
import type { RuntimeTokenDestination } from '@kilocode/worker-utils/runtime-authorization-contract';
import { RuntimeAuthorizationExpiredError } from '@kilocode/worker-utils/runtime-authorization';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import { createDOReplayBudget, type DOReplayBudget } from '../utils/do-replay-budget.js';

vi.mock('../sandbox-session/session-stub.js', () => ({
  getSandboxSessionStub: vi.fn(),
}));
vi.mock('./metadata.js', () => ({ fetchSessionMetadata: vi.fn() }));
vi.mock('../model-validation.js', () => ({ assertKiloModelAvailable: vi.fn() }));

const metadata: CloudAgentSessionState = {
  metadataSchemaVersion: 2,
  identity: {
    sessionId: 'agent_12345678-1234-1234-1234-123456789abc',
    userId: 'user-1',
    orgId: 'org-1',
    createdOnPlatform: 'cloud-agent-web',
  },
  auth: { kilocodeToken: 'stored-token' },
  agent: { model: 'stored/model' },
  initialMessage: {
    turn: { type: 'prompt', prompt: 'start' },
  },
  lifecycle: { version: 1, timestamp: 1 },
};

const env = {} as PersistenceEnv;

describe('model preflight for stored sessions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchSessionMetadata).mockResolvedValue(metadata);
    vi.mocked(assertKiloModelAvailable).mockResolvedValue(undefined);
  });

  it.each([
    { workspace: { sandboxId: 'dind-abcdef' as const } },
    { workspace: { sandboxId: 'ses-abcdef' as const, devcontainerRequested: true } },
    {
      devcontainer: {
        workspacePath: '/repo',
        innerWorkspaceFolder: '/repo',
        wrapperPort: 3000,
        configPath: '.devcontainer/devcontainer.json',
      },
    },
  ])('rejects retired metadata before auth renewal or catalog checks: %j', async legacy => {
    vi.mocked(fetchSessionMetadata).mockResolvedValue({ ...metadata, ...legacy });
    const input = {
      env,
      userId: 'user-1',
      cloudAgentSessionId: metadata.identity.sessionId,
      procedure: 'resume',
    };
    for (const preflight of [
      preflightSessionRuntime,
      preflightExistingPromptModel,
      preflightPreparedInitialPromptModel,
    ]) {
      await expect(preflight(input)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('Devcontainer support has been retired'),
      });
    }
    expect(getSandboxSessionStub).not.toHaveBeenCalled();
    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
  });

  it('rejects a retired Cloudflare runtime before auth renewal or catalog checks', async () => {
    vi.mocked(fetchSessionMetadata).mockResolvedValue({
      ...metadata,
      workspace: { sandboxId: 'ses-abcdef', sandboxProvider: 'cloudflare' },
    });
    const input = {
      env,
      userId: 'user-1',
      cloudAgentSessionId: metadata.identity.sessionId,
      procedure: 'resume',
    };
    for (const preflight of [
      preflightSessionRuntime,
      preflightExistingPromptModel,
      preflightPreparedInitialPromptModel,
    ]) {
      await expect(preflight(input)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: CLOUDFLARE_RUNTIME_RETIRED_MESSAGE,
      });
    }
    expect(getSandboxSessionStub).not.toHaveBeenCalled();
    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
  });

  it('reuses prefetched metadata without another metadata read', async () => {
    await preflightExistingPromptModel({
      env,
      userId: 'user-1',
      cloudAgentSessionId: metadata.identity.sessionId,
      procedure: 'send',
      metadata,
    });

    expect(fetchSessionMetadata).not.toHaveBeenCalled();
    expect(assertKiloModelAvailable).toHaveBeenCalledWith(
      expect.objectContaining({ submittedModel: 'stored/model' })
    );
  });

  it('still rejects retired prefetched metadata', async () => {
    await expect(
      preflightSessionRuntime({
        env,
        userId: 'user-1',
        cloudAgentSessionId: metadata.identity.sessionId,
        procedure: 'send',
        metadata: {
          ...metadata,
          workspace: { sandboxId: 'ses-abcdef', sandboxProvider: 'cloudflare' },
        },
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: CLOUDFLARE_RUNTIME_RETIRED_MESSAGE,
    });
    expect(fetchSessionMetadata).not.toHaveBeenCalled();
  });

  it('rejects prefetched metadata whose identity does not match the request', async () => {
    await expect(
      preflightExistingPromptModel({
        env,
        userId: 'other-user',
        cloudAgentSessionId: metadata.identity.sessionId,
        procedure: 'send',
        metadata,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fetchSessionMetadata).not.toHaveBeenCalled();
    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
  });

  it('validates an explicit continuation model in stored runtime context', async () => {
    await preflightExistingPromptModel({
      env,
      userId: 'user-1',
      cloudAgentSessionId: metadata.identity.sessionId,
      requestedModel: 'override/model',
      procedure: 'send',
    });

    expect(getSandboxSessionStub).not.toHaveBeenCalled();
    expect(assertKiloModelAvailable).toHaveBeenCalledWith({
      env,
      submittedModel: 'override/model',
      originalToken: 'stored-token',
      originalOrganizationId: 'org-1',
      createdOnPlatform: 'cloud-agent-web',
      procedure: 'send',
    });
  });

  it('validates the stored default when a prompt continuation has no override', async () => {
    await preflightExistingPromptModel({
      env,
      userId: 'user-1',
      cloudAgentSessionId: metadata.identity.sessionId,
      procedure: 'send',
    });

    expect(assertKiloModelAvailable).toHaveBeenCalledWith(
      expect.objectContaining({ submittedModel: 'stored/model' })
    );
  });

  it('preserves session-not-found behavior before validating', async () => {
    vi.mocked(fetchSessionMetadata).mockResolvedValue(null);

    await expect(
      preflightExistingPromptModel({
        env,
        userId: 'user-1',
        cloudAgentSessionId: metadata.identity.sessionId,
        procedure: 'send',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Session not found' });
    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
  });

  it('cancels an in-flight metadata read when the caller signal aborts', async () => {
    const controller = new AbortController();
    vi.mocked(fetchSessionMetadata).mockReturnValue(new Promise(() => {}));

    const pending = preflightSessionRuntime({
      env,
      userId: 'user-1',
      cloudAgentSessionId: metadata.identity.sessionId,
      procedure: 'send',
      signal: controller.signal,
    });
    const rejection = expect(pending).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Could not check model availability for this session',
    });
    controller.abort();
    await rejection;
    expect(fetchSessionMetadata).toHaveBeenCalledTimes(1);
    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
  });

  it('does not start the metadata read when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    vi.mocked(fetchSessionMetadata).mockReturnValue(new Promise(() => {}));

    await expect(
      preflightSessionRuntime({
        env,
        userId: 'user-1',
        cloudAgentSessionId: metadata.identity.sessionId,
        procedure: 'send',
        signal: controller.signal,
      })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Could not check model availability for this session',
    });
    expect(fetchSessionMetadata).not.toHaveBeenCalled();
  });

  it('validates prepared prompt initiation using its stored default', async () => {
    await preflightPreparedInitialPromptModel({
      env,
      userId: 'user-1',
      cloudAgentSessionId: metadata.identity.sessionId,
      procedure: 'initiateFromKilocodeSessionV2',
    });

    expect(assertKiloModelAvailable).toHaveBeenCalledWith(
      expect.objectContaining({ submittedModel: 'stored/model' })
    );
  });

  it('leaves command-based prepared initiation to runtime validation', async () => {
    vi.mocked(fetchSessionMetadata).mockResolvedValue({
      ...metadata,
      initialMessage: {
        turn: { type: 'command', command: 'compact', arguments: '' },
      },
    });

    await preflightPreparedInitialPromptModel({
      env,
      userId: 'user-1',
      cloudAgentSessionId: metadata.identity.sessionId,
      procedure: 'initiateFromKilocodeSessionV2',
    });

    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
  });

  it('leaves incomplete legacy prepared metadata for admission to reject', async () => {
    vi.mocked(fetchSessionMetadata).mockResolvedValue({
      ...metadata,
      initialMessage: { id: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn' },
    });

    await preflightPreparedInitialPromptModel({
      env,
      userId: 'user-1',
      cloudAgentSessionId: metadata.identity.sessionId,
      procedure: 'initiateFromKilocodeSessionV2',
    });

    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
  });
});

describe('modern preflight token renewal', () => {
  const getRuntimeToken =
    vi.fn<
      (
        destination: RuntimeTokenDestination,
        revocation: 'return-revoked'
      ) => Promise<RuntimeTokenPreflightOutcome>
    >();
  const expiredToken = jwt.sign(
    { runtimeAuthorization: { id: '11111111-1111-4111-8111-111111111111' }, exp: 1 },
    'test-secret'
  );
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchSessionMetadata).mockResolvedValue({
      ...metadata,
      auth: { kilocodeToken: expiredToken },
    });
    vi.mocked(getSandboxSessionStub).mockReturnValue({ getRuntimeToken } as unknown as SessionStub);
  });

  it.each([preflightExistingPromptModel, preflightPreparedInitialPromptModel])(
    'renews the expired backing token before prompt validation',
    async preflight => {
      getRuntimeToken.mockResolvedValue('renewed-token');
      await preflight({
        env,
        userId: 'user-1',
        cloudAgentSessionId: metadata.identity.sessionId,
        procedure: 'send',
      });
      expect(getSandboxSessionStub).toHaveBeenCalledWith(
        env,
        'user-1',
        metadata.identity.sessionId
      );
      expect(getRuntimeToken).toHaveBeenCalledTimes(1);
      expect(getRuntimeToken).toHaveBeenCalledWith('kilo-api', 'return-revoked');
      expect(assertKiloModelAvailable).toHaveBeenCalledWith(
        expect.objectContaining({ originalToken: 'renewed-token' })
      );
    }
  );

  it('asks a personal session for its gateway token', async () => {
    getRuntimeToken.mockResolvedValue('renewed-gateway-token');
    vi.mocked(fetchSessionMetadata).mockResolvedValue({
      ...metadata,
      identity: { ...metadata.identity, orgId: undefined },
      auth: { kilocodeToken: expiredToken },
    });
    await preflightExistingPromptModel({
      env,
      userId: 'user-1',
      cloudAgentSessionId: metadata.identity.sessionId,
      procedure: 'send',
    });
    expect(getRuntimeToken).toHaveBeenCalledWith('kilo-gateway', 'return-revoked');
    expect(assertKiloModelAvailable).toHaveBeenCalledWith(
      expect.objectContaining({ originalToken: 'renewed-gateway-token' })
    );
  });

  it('rejects revoked authorization without retrying or checking the catalog', async () => {
    getRuntimeToken.mockResolvedValue({ type: 'revoked' });
    await expect(
      preflightExistingPromptModel({
        env,
        userId: 'user-1',
        cloudAgentSessionId: metadata.identity.sessionId,
        procedure: 'send',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Runtime authorization denied' });
    expect(getRuntimeToken).toHaveBeenCalledTimes(1);
    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
  });

  it.each([
    new RuntimeAuthorizationExpiredError(),
    new Error('issuer unavailable'),
    new Error('internal error'),
  ])('preserves unrecognized renewal failure: %s', async failure => {
    getRuntimeToken.mockRejectedValue(failure);
    await expect(
      preflightExistingPromptModel({
        env,
        userId: 'user-1',
        cloudAgentSessionId: metadata.identity.sessionId,
        procedure: 'send',
      })
    ).rejects.toBe(failure);
    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
  });

  it('does not add backoff or another attempt on a deployment reset', async () => {
    using timers = vi.spyOn(globalThis, 'setTimeout');
    getRuntimeToken.mockRejectedValue(
      new Error('Durable Object reset because its code was updated.')
    );

    await expect(
      preflightPreparedInitialPromptModel({
        env,
        userId: 'user-1',
        cloudAgentSessionId: metadata.identity.sessionId,
        procedure: 'initiateFromKilocodeSessionV2',
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    // Only the single deadline timer is scheduled; no retry or backoff attempt follows.
    expect(timers).toHaveBeenCalledTimes(1);
    expect(getRuntimeToken).toHaveBeenCalledTimes(1);
    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
  });

  it('fails closed when the owning session returns no credential', async () => {
    getRuntimeToken.mockResolvedValue(null);
    await expect(
      preflightExistingPromptModel({
        env,
        userId: 'user-1',
        cloudAgentSessionId: metadata.identity.sessionId,
        procedure: 'send',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
  });

  it('treats an unavailable secret-read outcome as a retryable service unavailable', async () => {
    getRuntimeToken.mockResolvedValue({ type: 'unavailable' });
    await expect(
      preflightExistingPromptModel({
        env,
        userId: 'user-1',
        cloudAgentSessionId: metadata.identity.sessionId,
        procedure: 'send',
      })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Could not check model availability for this session',
    });
    expect(getRuntimeToken).toHaveBeenCalledTimes(1);
    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
  });

  it('classifies a transient secret-read rejection as retryable service unavailable', async () => {
    const failure = new SecretUnavailableError('unavailable');
    getRuntimeToken.mockRejectedValue(failure);
    await expect(
      preflightExistingPromptModel({
        env,
        userId: 'user-1',
        cloudAgentSessionId: metadata.identity.sessionId,
        procedure: 'send',
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
  });

  it.each(['denied', 'missing', 'not_granted'] as const)(
    'rethrows a non-retryable secret-read failure: %s',
    async reason => {
      const failure = new SecretUnavailableError(reason);
      getRuntimeToken.mockRejectedValue(failure);
      await expect(
        preflightExistingPromptModel({
          env,
          userId: 'user-1',
          cloudAgentSessionId: metadata.identity.sessionId,
          procedure: 'send',
        })
      ).rejects.toBe(failure);
      expect(assertKiloModelAvailable).not.toHaveBeenCalled();
    }
  );

  it.each([undefined, 'org-1'] as const)(
    'skips model-catalog preflight for botRuntime sessions (orgId=%s)',
    async orgId => {
      const botMetadata: CloudAgentSessionState = {
        ...metadata,
        identity: {
          ...metadata.identity,
          ...(orgId === undefined ? { orgId: undefined } : { orgId }),
          createdOnPlatform: 'slack',
        },
        auth: { kilocodeToken: 'bot-uts-inference-lease', botRuntime: true },
      };
      vi.mocked(fetchSessionMetadata).mockResolvedValue(botMetadata);

      await expect(
        preflightExistingPromptModel({
          env,
          userId: 'user-1',
          cloudAgentSessionId: botMetadata.identity.sessionId,
          requestedModel: 'upstage/solar-mini-4-5-free',
          procedure: 'sendMessageV2',
        })
      ).resolves.toBeUndefined();
      await expect(
        preflightPreparedInitialPromptModel({
          env,
          userId: 'user-1',
          cloudAgentSessionId: botMetadata.identity.sessionId,
          procedure: 'initiateFromKilocodeSessionV2',
        })
      ).resolves.toBeUndefined();

      expect(getSandboxSessionStub).not.toHaveBeenCalled();
      expect(assertKiloModelAvailable).not.toHaveBeenCalled();
    }
  );
});

describe('bounded runtime token preflight', () => {
  const getRuntimeToken =
    vi.fn<
      (
        destination: RuntimeTokenDestination,
        revocation: 'return-revoked'
      ) => Promise<RuntimeTokenPreflightOutcome>
    >();
  const renewalMetadata: CloudAgentSessionState = {
    ...metadata,
    auth: { kilocodeToken: 'stored-token', factoryGrantId: 'grant-1' },
  };
  const preflight = (options: { signal?: AbortSignal; replayBudget?: DOReplayBudget } = {}) =>
    preflightExistingPromptModel({
      env,
      userId: 'user-1',
      cloudAgentSessionId: metadata.identity.sessionId,
      procedure: 'send',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.replayBudget === undefined ? {} : { replayBudget: options.replayBudget }),
    });

  function trackPreflight(options: { signal?: AbortSignal; replayBudget?: DOReplayBudget } = {}) {
    let settled = false;
    let failure: unknown;
    const pending = preflight(options).catch(error => {
      settled = true;
      failure = error;
      return undefined;
    });
    return {
      pending,
      isSettled: () => settled,
      failure: () => failure,
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.mocked(fetchSessionMetadata).mockResolvedValue(renewalMetadata);
    vi.mocked(assertKiloModelAvailable).mockResolvedValue(undefined);
    vi.mocked(getSandboxSessionStub).mockReturnValue({ getRuntimeToken } as unknown as SessionStub);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reuses one signal when the caller and replay-budget signals are identical', async () => {
    const controller = new AbortController();
    getRuntimeToken.mockResolvedValue('renewed-token');
    const anySpy = vi.spyOn(AbortSignal, 'any');
    try {
      await preflight({
        signal: controller.signal,
        replayBudget: createDOReplayBudget(controller.signal),
      });
      expect(anySpy).not.toHaveBeenCalled();
    } finally {
      anySpy.mockRestore();
    }
  });

  it('rejects a stalled runtime-token RPC at the 5s default deadline', async () => {
    getRuntimeToken.mockReturnValue(new Promise(() => {}));
    const tracked = trackPreflight();

    await vi.advanceTimersByTimeAsync(4_999);
    expect(tracked.isSettled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(tracked.isSettled()).toBe(true);
    expect(tracked.failure()).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Could not check model availability for this session',
    });
    await tracked.pending;
    expect(getRuntimeToken).toHaveBeenCalledTimes(1);
    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
  });

  it('bounds the runtime-token RPC by an earlier caller replay-budget deadline', async () => {
    const controller = new AbortController();
    const replayBudget = createDOReplayBudget(controller.signal, Date.now() + 120);
    getRuntimeToken.mockReturnValue(new Promise(() => {}));
    const tracked = trackPreflight({ replayBudget });

    await vi.advanceTimersByTimeAsync(119);
    expect(tracked.isSettled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(tracked.isSettled()).toBe(true);
    expect(tracked.failure()).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Could not check model availability for this session',
    });
    await tracked.pending;
    expect(getRuntimeToken).toHaveBeenCalledTimes(1);
    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
  });

  it('rejects promptly when the replay-budget signal aborts mid-call', async () => {
    const controller = new AbortController();
    const replayBudget = createDOReplayBudget(controller.signal);
    getRuntimeToken.mockReturnValue(new Promise(() => {}));
    const tracked = trackPreflight({ replayBudget });

    await vi.advanceTimersByTimeAsync(100);
    expect(tracked.isSettled()).toBe(false);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(tracked.isSettled()).toBe(true);
    expect(tracked.failure()).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Could not check model availability for this session',
    });
    await tracked.pending;
    expect(getRuntimeToken).toHaveBeenCalledTimes(1);
    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
  });

  it('rejects promptly when the caller abort signal aborts mid-call', async () => {
    const controller = new AbortController();
    getRuntimeToken.mockReturnValue(new Promise(() => {}));
    const tracked = trackPreflight({ signal: controller.signal });

    await vi.advanceTimersByTimeAsync(100);
    expect(tracked.isSettled()).toBe(false);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(tracked.isSettled()).toBe(true);
    expect(tracked.failure()).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Could not check model availability for this session',
    });
    await tracked.pending;
    expect(getRuntimeToken).toHaveBeenCalledTimes(1);
    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
  });

  it('does not start the runtime-token RPC when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const tracked = trackPreflight({ signal: controller.signal });

    await vi.advanceTimersByTimeAsync(0);
    expect(tracked.isSettled()).toBe(true);
    expect(tracked.failure()).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Could not check model availability for this session',
    });
    await tracked.pending;
    expect(getRuntimeToken).not.toHaveBeenCalled();
    expect(assertKiloModelAvailable).not.toHaveBeenCalled();
  });

  it.each(['resolve', 'reject'] as const)(
    'ignores a late RPC %s after the deadline and does not validate the catalog',
    async outcome => {
      const deferred = Promise.withResolvers<RuntimeTokenPreflightOutcome>();
      getRuntimeToken.mockReturnValue(deferred.promise);
      const tracked = trackPreflight();

      await vi.advanceTimersByTimeAsync(5_000);
      expect(tracked.isSettled()).toBe(true);
      await tracked.pending;

      if (outcome === 'resolve') deferred.resolve('late-token');
      else deferred.reject(new Error('late failure'));
      await vi.advanceTimersByTimeAsync(0);

      expect(assertKiloModelAvailable).not.toHaveBeenCalled();
    }
  );
});
