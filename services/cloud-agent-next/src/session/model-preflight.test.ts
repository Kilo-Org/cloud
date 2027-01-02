import { randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { getSandboxSessionStub, type SessionStub } from '../sandbox-session/session-stub.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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

  const activeAuthorizationId = '22222222-2222-4222-8222-222222222222';
  function activeRuntimeToken(options: { expMs?: number; aud?: string; id?: string } = {}): string {
    return jwt.sign(
      {
        sub: 'user-1',
        runtimeAuthorization: {
          id: options.id ?? activeAuthorizationId,
          resourceKind: 'cloud-agent-next',
          resourceId: metadata.identity.sessionId,
        },
        aud: options.aud ?? 'kilo-api',
        exp: Math.floor((options.expMs ?? Date.now() + 10 * 60_000) / 1000),
      },
      randomBytes(32).toString('hex')
    );
  }

  it('reuses an active stored runtime authorization without a Session DO lookup', async () => {
    const token = activeRuntimeToken();
    vi.mocked(fetchSessionMetadata).mockResolvedValue({
      ...metadata,
      auth: { kilocodeToken: token },
    });

    await preflightExistingPromptModel({
      env,
      userId: 'user-1',
      cloudAgentSessionId: metadata.identity.sessionId,
      procedure: 'send',
      activeRuntimeAuthorizationId: activeAuthorizationId,
    });

    expect(getSandboxSessionStub).not.toHaveBeenCalled();
    expect(getRuntimeToken).not.toHaveBeenCalled();
    expect(assertKiloModelAvailable).toHaveBeenCalledWith(
      expect.objectContaining({ originalToken: token })
    );
  });

  it('uses the per-destination stored authorization when reusing an active one', async () => {
    const apiToken = activeRuntimeToken();
    const gatewayToken = activeRuntimeToken({ aud: 'kilo-gateway', id: 'other-id' });
    vi.mocked(fetchSessionMetadata).mockResolvedValue({
      ...metadata,
      auth: {
        kilocodeToken: gatewayToken,
        runtimeTokens: {
          'kilo-api': apiToken,
          'kilo-gateway': gatewayToken,
          'session-ingest': gatewayToken,
        },
      },
    });

    await preflightExistingPromptModel({
      env,
      userId: 'user-1',
      cloudAgentSessionId: metadata.identity.sessionId,
      procedure: 'send',
      activeRuntimeAuthorizationId: activeAuthorizationId,
    });

    expect(getRuntimeToken).not.toHaveBeenCalled();
    expect(assertKiloModelAvailable).toHaveBeenCalledWith(
      expect.objectContaining({ originalToken: apiToken })
    );
  });

  it('still calls the DO for a factory-grant session even with an active authorization id', async () => {
    const token = activeRuntimeToken();
    vi.mocked(fetchSessionMetadata).mockResolvedValue({
      ...metadata,
      auth: { kilocodeToken: token, factoryGrantId: 'grant-1' },
    });
    getRuntimeToken.mockResolvedValue('factory-api-value');

    await preflightExistingPromptModel({
      env,
      userId: 'user-1',
      cloudAgentSessionId: metadata.identity.sessionId,
      procedure: 'send',
      activeRuntimeAuthorizationId: activeAuthorizationId,
    });

    expect(getRuntimeToken).toHaveBeenCalledWith('kilo-api', 'return-revoked');
    expect(assertKiloModelAvailable).toHaveBeenCalledWith(
      expect.objectContaining({ originalToken: 'factory-api-value' })
    );
  });

  it.each([
    ['unchecked', undefined, activeRuntimeToken()],
    ['mismatched authorization id', 'other-authorization', activeRuntimeToken()],
    ['near expiry', activeAuthorizationId, activeRuntimeToken({ expMs: Date.now() + 4 * 60_000 })],
    ['wrong audience', activeAuthorizationId, activeRuntimeToken({ aud: 'kilo-gateway' })],
  ])('falls back to the DO when the stored authorization is %s', async (_case, activeId, token) => {
    vi.mocked(fetchSessionMetadata).mockResolvedValue({
      ...metadata,
      auth: { kilocodeToken: token },
    });
    getRuntimeToken.mockResolvedValue('renewed-api-value');

    await preflightExistingPromptModel({
      env,
      userId: 'user-1',
      cloudAgentSessionId: metadata.identity.sessionId,
      procedure: 'send',
      ...(activeId === undefined ? {} : { activeRuntimeAuthorizationId: activeId }),
    });

    expect(getRuntimeToken).toHaveBeenCalledWith('kilo-api', 'return-revoked');
    expect(assertKiloModelAvailable).toHaveBeenCalledWith(
      expect.objectContaining({ originalToken: 'renewed-api-value' })
    );
  });

  it.each([preflightExistingPromptModel, preflightPreparedInitialPromptModel])(
    'renews the expired backing token before prompt validation',
    async preflight => {
      getRuntimeToken.mockResolvedValue('renewed-api-value');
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
        expect.objectContaining({ originalToken: 'renewed-api-value' })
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
    using backoff = vi.spyOn(globalThis, 'setTimeout');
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
    expect(backoff).not.toHaveBeenCalled();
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
