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

  it.each([
    { label: 'organization session', orgId: 'org-1', audience: 'kilo-api' },
    { label: 'personal session', orgId: undefined, audience: 'kilo-gateway' },
  ])(
    'reuses a fresh audience-matching runtime authorization for a non-factory $label without an RPC',
    async ({ orgId, audience }) => {
      const freshToken = jwt.sign(
        {
          runtimeAuthorization: { id: '00000000-0000-4000-8000-000000000021' },
          aud: audience,
          exp: Math.floor((Date.now() + 10 * 60_000) / 1000),
        },
        'fixture'
      );
      vi.mocked(fetchSessionMetadata).mockResolvedValue({
        ...metadata,
        identity: {
          ...metadata.identity,
          ...(orgId === undefined ? { orgId: undefined } : { orgId }),
        },
        auth: { kilocodeToken: freshToken },
      });

      await preflightExistingPromptModel({
        env,
        userId: 'user-1',
        cloudAgentSessionId: metadata.identity.sessionId,
        procedure: 'send',
      });

      expect(getSandboxSessionStub).not.toHaveBeenCalled();
      expect(getRuntimeToken).not.toHaveBeenCalled();
      expect(assertKiloModelAvailable).toHaveBeenCalledWith(
        expect.objectContaining({ originalToken: freshToken })
      );
    }
  );

  it.each([
    {
      label: 'near expiry',
      authorization: { id: '00000000-0000-4000-8000-000000000022' },
      aud: 'kilo-api',
      expOffsetMs: 5 * 60_000,
    },
    {
      label: 'wrong audience',
      authorization: { id: '00000000-0000-4000-8000-000000000022' },
      aud: 'kilo-gateway',
      expOffsetMs: 10 * 60_000,
    },
    {
      label: 'missing authorization id',
      authorization: {},
      aud: 'kilo-api',
      expOffsetMs: 10 * 60_000,
    },
  ])('still asks the owning session for a runtime authorization at $label', async caseInput => {
    const token = jwt.sign(
      {
        runtimeAuthorization: caseInput.authorization,
        aud: caseInput.aud,
        exp: Math.floor((Date.now() + caseInput.expOffsetMs) / 1000),
      },
      'fixture'
    );
    vi.mocked(fetchSessionMetadata).mockResolvedValue({
      ...metadata,
      auth: { kilocodeToken: token },
    });
    getRuntimeToken.mockResolvedValue('renewed-fixture');

    await preflightExistingPromptModel({
      env,
      userId: 'user-1',
      cloudAgentSessionId: metadata.identity.sessionId,
      procedure: 'send',
    });

    expect(getRuntimeToken).toHaveBeenCalledWith('kilo-api', 'return-revoked');
    expect(assertKiloModelAvailable).toHaveBeenCalledWith(
      expect.objectContaining({ originalToken: 'renewed-fixture' })
    );
  });

  it('still asks the owning session for a factory-grant authorization even when it is fresh', async () => {
    const freshToken = jwt.sign(
      {
        runtimeAuthorization: { id: '00000000-0000-4000-8000-000000000023' },
        aud: 'kilo-api',
        exp: Math.floor((Date.now() + 10 * 60_000) / 1000),
      },
      'fixture'
    );
    vi.mocked(fetchSessionMetadata).mockResolvedValue({
      ...metadata,
      auth: {
        kilocodeToken: freshToken,
        factoryGrantId: '00000000-0000-4000-8000-000000000001',
      },
    });
    getRuntimeToken.mockResolvedValue('granted-fixture');

    await preflightExistingPromptModel({
      env,
      userId: 'user-1',
      cloudAgentSessionId: metadata.identity.sessionId,
      procedure: 'send',
    });

    expect(getRuntimeToken).toHaveBeenCalledWith('kilo-api', 'return-revoked');
    expect(assertKiloModelAvailable).toHaveBeenCalledWith(
      expect.objectContaining({ originalToken: 'granted-fixture' })
    );
  });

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
