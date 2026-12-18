import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  preflightAndQueuePromptMessageMock,
  preflightRuntimeAuthorizationRecoveryMock,
  replayPreparedInitialMessageIfAlreadyAdmittedMock,
  admitPreparedInitialMessageMock,
  preflightPreparedInitialPromptModelMock,
  requireCurrentSessionAccessMock,
  fetchSessionMetadataMock,
  checkBotRuntimeMock,
  getMetadataMock,
  getSandboxSessionStubMock,
  authorizeBotSessionMock,
} = vi.hoisted(() => ({
  preflightAndQueuePromptMessageMock: vi.fn(),
  preflightRuntimeAuthorizationRecoveryMock: vi.fn(),
  replayPreparedInitialMessageIfAlreadyAdmittedMock: vi.fn(),
  admitPreparedInitialMessageMock: vi.fn(),
  preflightPreparedInitialPromptModelMock: vi.fn(),
  requireCurrentSessionAccessMock: vi.fn(),
  fetchSessionMetadataMock: vi.fn(),
  checkBotRuntimeMock: vi.fn(),
  getMetadataMock: vi.fn(),
  getSandboxSessionStubMock: vi.fn(),
  authorizeBotSessionMock: vi.fn(),
}));

vi.mock('../../session/queue-message.js', () => ({
  preflightAndQueuePromptMessage: preflightAndQueuePromptMessageMock,
  preflightRuntimeAuthorizationRecovery: preflightRuntimeAuthorizationRecoveryMock,
}));
vi.mock('../../session/prepared-session-admission.js', () => ({
  admitPreparedInitialMessage: admitPreparedInitialMessageMock,
  replayPreparedInitialMessageIfAlreadyAdmitted: replayPreparedInitialMessageIfAlreadyAdmittedMock,
}));
vi.mock('../../session/model-preflight.js', () => ({
  preflightPreparedInitialPromptModel: preflightPreparedInitialPromptModelMock,
}));
vi.mock('../../session/metadata.js', async importOriginal => {
  const actual = await importOriginal<typeof MetadataModule>();
  return { ...actual, fetchSessionMetadata: fetchSessionMetadataMock };
});
vi.mock('../../sandbox-session/session-stub.js', () => ({
  getSandboxSessionStub: getSandboxSessionStubMock,
}));
vi.mock('../../bot-work-grant.js', async importOriginal => ({
  ...(await importOriginal<typeof BotWorkGrantModule>()),
  authorizeBotSession: authorizeBotSessionMock,
}));
vi.mock('../../session-access.js', () => ({
  requireCurrentSessionAccess: requireCurrentSessionAccessMock,
}));

import type * as MetadataModule from '../../session/metadata.js';
import type * as BotWorkGrantModule from '../../bot-work-grant.js';
import { router } from '../auth.js';
import type { TRPCContext } from '../../types.js';
import { parseSessionMetadata, type SessionMetadata } from '../../persistence/session-metadata.js';
import { authorizeBotExecution, createSessionExecutionV2Handlers } from './session-execution.js';

const cloudAgentSessionId = 'workspace_12345678-1234-4234-8234-123456789012';
const messageId = 'msg_018f1e2d3c4bAbCdEfGhIjKlMn';

const appRouter = router({ ...createSessionExecutionV2Handlers() });
const context = {
  env: {} as TRPCContext['env'],
  request: new Request('https://worker.test/trpc/sendMessageV2'),
  userId: 'user-1',
  authToken: 'token',
} as TRPCContext;

const storedMetadata = {
  identity: { userId: 'user-1', sessionId: cloudAgentSessionId },
  initialMessage: { id: messageId },
} as unknown as SessionMetadata;
const botMetadata = parseSessionMetadata({
  metadataSchemaVersion: 2,
  identity: { userId: 'user-1', sessionId: cloudAgentSessionId },
  auth: {},
  agent: { model: 'kilo/test/model' },
  lifecycle: { timestamp: 1, version: 1 },
});
const botWorkGrant = {
  binding: {
    grantId: 'e5a9ee5b-d850-44de-98a7-7ce3d320a989',
    subject: 'user-1',
    target: 'installation:3ea229bc-d450-4a9b-972e-1616200747f0',
    organizationId: null,
    purpose: 'slack-bot',
  },
  platform: 'slack',
  token: 'grant-token',
} as const;
const launchBotWorkGrant = {
  ...botWorkGrant,
  launch: { sessionId: cloudAgentSessionId, deadline: 1_900_000_000 },
};

beforeEach(() => {
  preflightAndQueuePromptMessageMock.mockReset().mockResolvedValue({
    cloudAgentSessionId,
    status: 'started',
    streamUrl: `/stream?cloudAgentSessionId=${cloudAgentSessionId}`,
    messageId,
    delivery: 'queued',
  });
  preflightRuntimeAuthorizationRecoveryMock.mockReset().mockResolvedValue(undefined);
  replayPreparedInitialMessageIfAlreadyAdmittedMock.mockReset().mockResolvedValue(undefined);
  admitPreparedInitialMessageMock.mockReset().mockResolvedValue({
    cloudAgentSessionId,
    status: 'started',
    streamUrl: `/stream?cloudAgentSessionId=${cloudAgentSessionId}`,
    messageId,
    delivery: 'queued',
  });
  preflightPreparedInitialPromptModelMock.mockReset().mockResolvedValue(undefined);
  fetchSessionMetadataMock.mockReset().mockResolvedValue(storedMetadata);
  checkBotRuntimeMock.mockReset();
  getMetadataMock.mockReset();
  getSandboxSessionStubMock.mockReset().mockReturnValue({
    checkBotRuntime: checkBotRuntimeMock,
    getMetadata: getMetadataMock,
  });
  authorizeBotSessionMock.mockReset().mockResolvedValue(undefined);
  requireCurrentSessionAccessMock.mockReset().mockResolvedValue({
    kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    organizationId: null,
  });
});

describe('authorizeBotExecution Session DO RPCs', () => {
  it('returns undefined without a bot grant and makes zero Session DO RPCs', async () => {
    await expect(
      authorizeBotExecution(context, cloudAgentSessionId, 'health')
    ).resolves.toBeUndefined();
    expect(getSandboxSessionStubMock).not.toHaveBeenCalled();
    expect(checkBotRuntimeMock).not.toHaveBeenCalled();
    expect(getMetadataMock).not.toHaveBeenCalled();
  });

  it('uses one checkBotRuntime RPC and no getMetadata RPC', async () => {
    checkBotRuntimeMock.mockResolvedValue({ live: true, metadata: botMetadata });
    const botContext = { ...context, botWorkGrant } as TRPCContext;

    await expect(authorizeBotExecution(botContext, cloudAgentSessionId, 'health')).resolves.toEqual(
      botMetadata
    );
    expect(getSandboxSessionStubMock).toHaveBeenCalledTimes(1);
    expect(checkBotRuntimeMock).toHaveBeenCalledExactlyOnceWith(botWorkGrant.binding);
    expect(getMetadataMock).not.toHaveBeenCalled();
    expect(fetchSessionMetadataMock).not.toHaveBeenCalled();
    expect(authorizeBotSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        binding: botWorkGrant.binding,
        sessionId: cloudAgentSessionId,
        phase: 'health',
      })
    );
  });

  it('maps any checkBotRuntime rejection to dependency unavailable', async () => {
    checkBotRuntimeMock.mockRejectedValue(new Error('Durable Object unavailable'));
    const botContext = { ...context, botWorkGrant } as TRPCContext;

    await expect(
      authorizeBotExecution(botContext, cloudAgentSessionId, 'health')
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(getMetadataMock).not.toHaveBeenCalled();
    expect(authorizeBotSessionMock).not.toHaveBeenCalled();
  });

  it('denies an inactive non-webhook grant before parsing metadata or authorizing the session', async () => {
    checkBotRuntimeMock.mockResolvedValue({ live: false, metadata: { invalid: true } });
    const botContext = { ...context, botWorkGrant } as TRPCContext;

    await expect(
      authorizeBotExecution(botContext, cloudAgentSessionId, 'health')
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(checkBotRuntimeMock).toHaveBeenCalledTimes(1);
    expect(getMetadataMock).not.toHaveBeenCalled();
    expect(authorizeBotSessionMock).not.toHaveBeenCalled();
  });

  it('validates checkBotRuntime metadata through the shared metadata parser', async () => {
    checkBotRuntimeMock.mockResolvedValue({ live: true, metadata: { invalid: true } });
    const botContext = { ...context, botWorkGrant } as TRPCContext;

    await expect(
      authorizeBotExecution(botContext, cloudAgentSessionId, 'continue', undefined, true)
    ).rejects.toMatchObject({ name: 'InvalidSessionMetadataError' });
    expect(authorizeBotSessionMock).not.toHaveBeenCalled();
  });

  it('denies metadata whose organization differs from the grant', async () => {
    checkBotRuntimeMock.mockResolvedValue({ live: true, metadata: botMetadata });
    const mismatchedGrant = {
      ...botWorkGrant,
      binding: { ...botWorkGrant.binding, organizationId: '466cbe17-f97e-44c0-9c8a-8dd195986887' },
    };
    const botContext = { ...context, botWorkGrant: mismatchedGrant } as TRPCContext;

    await expect(
      authorizeBotExecution(botContext, cloudAgentSessionId, 'health')
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(authorizeBotSessionMock).not.toHaveBeenCalled();
  });

  it('denies a continue turn that resolves no model', async () => {
    checkBotRuntimeMock.mockResolvedValue({
      live: true,
      metadata: { ...botMetadata, agent: undefined },
    });
    const botContext = { ...context, botWorkGrant } as TRPCContext;

    await expect(
      authorizeBotExecution(botContext, cloudAgentSessionId, 'continue', {
        mode: 'code',
        model: undefined,
        variant: undefined,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(authorizeBotSessionMock).not.toHaveBeenCalled();
  });

  it('validates metadata for a cross-session webhook grant with an inactive runtime', async () => {
    const webhookGrant = {
      ...botWorkGrant,
      platform: 'webhook' as const,
      binding: { ...botWorkGrant.binding, requestId: 'req-webhook' },
      launch: {
        sessionId: 'workspace_5c8759cc-97cb-41a4-a899-c7afe30b169b',
        deadline: 1_900_000_000,
      },
    };
    checkBotRuntimeMock.mockResolvedValue({ live: false, metadata: botMetadata });
    const botContext = { ...context, botWorkGrant: webhookGrant } as TRPCContext;

    await expect(authorizeBotExecution(botContext, cloudAgentSessionId, 'health')).resolves.toEqual(
      botMetadata
    );
    expect(checkBotRuntimeMock).toHaveBeenCalledExactlyOnceWith(webhookGrant.binding);
    expect(getMetadataMock).not.toHaveBeenCalled();
    expect(authorizeBotSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        binding: webhookGrant.binding,
        sessionId: cloudAgentSessionId,
        phase: 'health',
      })
    );
  });
});

describe('initiateFromKilocodeSessionV2 metadata reuse', () => {
  it('reuses bot runtime metadata without fetchSessionMetadata or getMetadata RPCs', async () => {
    checkBotRuntimeMock.mockResolvedValue({ live: true, metadata: botMetadata });
    const caller = appRouter.createCaller({
      ...context,
      botWorkGrant: launchBotWorkGrant,
    } as TRPCContext);

    await expect(
      caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId })
    ).resolves.toMatchObject({ messageId, executionId: messageId });

    expect(checkBotRuntimeMock).toHaveBeenCalledTimes(1);
    expect(getMetadataMock).not.toHaveBeenCalled();
    expect(fetchSessionMetadataMock).not.toHaveBeenCalled();
    const sharedAdmissionContext = expect.objectContaining({
      userId: 'user-1',
      prefetchedMetadata: botMetadata,
    });
    expect(replayPreparedInitialMessageIfAlreadyAdmittedMock).toHaveBeenCalledWith(
      { cloudAgentSessionId },
      sharedAdmissionContext
    );
    expect(preflightRuntimeAuthorizationRecoveryMock).toHaveBeenCalledWith(
      cloudAgentSessionId,
      sharedAdmissionContext
    );
    expect(admitPreparedInitialMessageMock).toHaveBeenCalledWith(
      { cloudAgentSessionId },
      sharedAdmissionContext
    );
  });

  it('fetches session metadata once and threads it through prepared initiation helpers', async () => {
    const caller = appRouter.createCaller(context);

    await expect(
      caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId })
    ).resolves.toMatchObject({ messageId, executionId: messageId });

    expect(fetchSessionMetadataMock).toHaveBeenCalledTimes(1);
    expect(fetchSessionMetadataMock).toHaveBeenCalledWith(
      context.env,
      'user-1',
      cloudAgentSessionId,
      expect.objectContaining({ replay: expect.any(Function) })
    );
    const sharedAdmissionContext = expect.objectContaining({
      userId: 'user-1',
      prefetchedMetadata: storedMetadata,
    });
    expect(replayPreparedInitialMessageIfAlreadyAdmittedMock).toHaveBeenCalledWith(
      { cloudAgentSessionId },
      sharedAdmissionContext
    );
    expect(preflightRuntimeAuthorizationRecoveryMock).toHaveBeenCalledWith(
      cloudAgentSessionId,
      sharedAdmissionContext
    );
    expect(preflightPreparedInitialPromptModelMock).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: storedMetadata })
    );
    expect(admitPreparedInitialMessageMock).toHaveBeenCalledWith(
      { cloudAgentSessionId },
      sharedAdmissionContext
    );
  });
});

describe('sendMessageV2 command overrides', () => {
  it('threads bot runtime metadata into prompt preflight without another metadata RPC', async () => {
    checkBotRuntimeMock.mockResolvedValue({ live: true, metadata: botMetadata });
    const caller = appRouter.createCaller({
      ...context,
      botWorkGrant,
    } as TRPCContext);

    await expect(
      caller.sendMessageV2({
        cloudAgentSessionId,
        messageId,
        payload: { type: 'command', command: 'compact', arguments: '' },
      })
    ).resolves.toMatchObject({ messageId, executionId: messageId });

    expect(checkBotRuntimeMock).toHaveBeenCalledTimes(1);
    expect(getMetadataMock).not.toHaveBeenCalled();
    expect(fetchSessionMetadataMock).not.toHaveBeenCalled();
    expect(preflightAndQueuePromptMessageMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ prefetchedMetadata: botMetadata }),
      'sendMessageV2'
    );
  });

  it('forwards mode, model, and variant through the prompt preflight path', async () => {
    const caller = appRouter.createCaller(context);

    await expect(
      caller.sendMessageV2({
        cloudAgentSessionId,
        messageId,
        payload: {
          type: 'command',
          command: 'compact',
          arguments: '--aggressive',
          mode: 'code',
          model: 'kilo/anthropic/claude-sonnet-4',
          variant: 'high',
        },
      })
    ).resolves.toMatchObject({ messageId, executionId: messageId });

    expect(preflightAndQueuePromptMessageMock).toHaveBeenCalledWith(
      {
        cloudAgentSessionId,
        turn: {
          type: 'command',
          id: messageId,
          command: 'compact',
          arguments: '--aggressive',
          attachments: undefined,
        },
        agent: {
          mode: 'code',
          model: 'kilo/anthropic/claude-sonnet-4',
          variant: 'high',
        },
        finalization: {
          autoCommit: undefined,
          condenseOnComplete: undefined,
        },
      },
      expect.objectContaining({ env: context.env, userId: 'user-1' }),
      'sendMessageV2'
    );
  });

  it('keeps omitted command overrides absent so preflight falls back to the stored model', async () => {
    const caller = appRouter.createCaller(context);

    await caller.sendMessageV2({
      cloudAgentSessionId,
      messageId,
      payload: { type: 'command', command: 'compact', arguments: '' },
    });

    expect(preflightAndQueuePromptMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        turn: expect.objectContaining({ type: 'command', command: 'compact' }),
        agent: { mode: undefined, model: undefined, variant: undefined },
      }),
      expect.anything(),
      'sendMessageV2'
    );
  });
});
