import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  preflightAndQueuePromptMessageMock,
  inspectRuntimeAuthorizationStatusMock,
  completeRuntimeAuthorizationRecoveryMock,
  replayPreparedInitialMessageIfAlreadyAdmittedMock,
  admitPreparedInitialMessageMock,
  preflightPreparedInitialPromptModelMock,
  renewWorkspaceAuthorityForUserSendMock,
  requireCurrentSessionAccessMock,
  fetchSessionMetadataMock,
  checkBotRuntimeMock,
  getMetadataMock,
  getSandboxSessionStubMock,
  authorizeBotSessionMock,
} = vi.hoisted(() => ({
  preflightAndQueuePromptMessageMock: vi.fn(),
  inspectRuntimeAuthorizationStatusMock: vi.fn(),
  completeRuntimeAuthorizationRecoveryMock: vi.fn(),
  replayPreparedInitialMessageIfAlreadyAdmittedMock: vi.fn(),
  admitPreparedInitialMessageMock: vi.fn(),
  preflightPreparedInitialPromptModelMock: vi.fn(),
  renewWorkspaceAuthorityForUserSendMock: vi.fn(),
  requireCurrentSessionAccessMock: vi.fn(),
  fetchSessionMetadataMock: vi.fn(),
  checkBotRuntimeMock: vi.fn(),
  getMetadataMock: vi.fn(),
  getSandboxSessionStubMock: vi.fn(),
  authorizeBotSessionMock: vi.fn(),
}));

vi.mock('../../session/queue-message.js', () => ({
  preflightAndQueuePromptMessage: preflightAndQueuePromptMessageMock,
  inspectRuntimeAuthorizationStatus: inspectRuntimeAuthorizationStatusMock,
  completeRuntimeAuthorizationRecovery: completeRuntimeAuthorizationRecoveryMock,
}));
vi.mock('../../session/workspace-authority-renewal.js', () => ({
  renewWorkspaceAuthorityForUserSend: renewWorkspaceAuthorityForUserSendMock,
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
import {
  authorizeBotExecution,
  createSessionExecutionV2Handlers,
  startBotExecutionAuthorization,
} from './session-execution.js';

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
  inspectRuntimeAuthorizationStatusMock.mockReset().mockResolvedValue({
    workspaceSessionId: undefined,
    decodedClaims: null,
  });
  completeRuntimeAuthorizationRecoveryMock.mockReset().mockResolvedValue(undefined);
  renewWorkspaceAuthorityForUserSendMock.mockReset().mockResolvedValue(undefined);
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

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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
    expect(inspectRuntimeAuthorizationStatusMock).toHaveBeenCalledWith(
      cloudAgentSessionId,
      sharedAdmissionContext
    );
    expect(completeRuntimeAuthorizationRecoveryMock).toHaveBeenCalledWith(
      cloudAgentSessionId,
      sharedAdmissionContext,
      { workspaceSessionId: undefined, decodedClaims: null },
      botMetadata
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
    expect(inspectRuntimeAuthorizationStatusMock).toHaveBeenCalledWith(
      cloudAgentSessionId,
      sharedAdmissionContext
    );
    expect(completeRuntimeAuthorizationRecoveryMock).toHaveBeenCalledWith(
      cloudAgentSessionId,
      sharedAdmissionContext,
      { workspaceSessionId: undefined, decodedClaims: null },
      storedMetadata
    );
    expect(preflightPreparedInitialPromptModelMock).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: storedMetadata })
    );
    expect(admitPreparedInitialMessageMock).toHaveBeenCalledWith(
      { cloudAgentSessionId },
      sharedAdmissionContext
    );
  });

  it('starts the non-bot metadata read while session access is still pending', async () => {
    const access = deferred<Awaited<ReturnType<typeof requireCurrentSessionAccessMock>>>();
    requireCurrentSessionAccessMock.mockReturnValue(access.promise);
    const caller = appRouter.createCaller(context);

    const initiation = caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId });
    await vi.waitFor(() => expect(requireCurrentSessionAccessMock).toHaveBeenCalledTimes(1));
    expect(fetchSessionMetadataMock).toHaveBeenCalledTimes(1);
    expect(replayPreparedInitialMessageIfAlreadyAdmittedMock).not.toHaveBeenCalled();

    access.resolve({
      kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      organizationId: null,
    });
    await expect(initiation).resolves.toMatchObject({ messageId, executionId: messageId });
    expect(replayPreparedInitialMessageIfAlreadyAdmittedMock).toHaveBeenCalledTimes(1);
  });

  it('refuses unauthorized access without waiting for pending metadata or running later stages', async () => {
    const metadataRead = deferred<SessionMetadata | null>();
    fetchSessionMetadataMock.mockReturnValue(metadataRead.promise);
    requireCurrentSessionAccessMock.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' })
    );
    const caller = appRouter.createCaller(context);

    await expect(
      caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(fetchSessionMetadataMock).toHaveBeenCalledTimes(1);
    expect(replayPreparedInitialMessageIfAlreadyAdmittedMock).not.toHaveBeenCalled();
    expect(inspectRuntimeAuthorizationStatusMock).not.toHaveBeenCalled();
    expect(completeRuntimeAuthorizationRecoveryMock).not.toHaveBeenCalled();
    expect(preflightPreparedInitialPromptModelMock).not.toHaveBeenCalled();
    expect(admitPreparedInitialMessageMock).not.toHaveBeenCalled();
    metadataRead.resolve(null);
  });

  it('denies a bot launch with nullish runtime metadata without a fallback metadata read', async () => {
    checkBotRuntimeMock.mockResolvedValue({ live: true, metadata: null });
    const caller = appRouter.createCaller({
      ...context,
      botWorkGrant: launchBotWorkGrant,
    } as TRPCContext);

    await expect(
      caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(checkBotRuntimeMock).toHaveBeenCalledTimes(1);
    expect(fetchSessionMetadataMock).not.toHaveBeenCalled();
    expect(replayPreparedInitialMessageIfAlreadyAdmittedMock).not.toHaveBeenCalled();
    expect(inspectRuntimeAuthorizationStatusMock).not.toHaveBeenCalled();
    expect(completeRuntimeAuthorizationRecoveryMock).not.toHaveBeenCalled();
    expect(preflightPreparedInitialPromptModelMock).not.toHaveBeenCalled();
    expect(admitPreparedInitialMessageMock).not.toHaveBeenCalled();
  });

  it('keeps the access refusal when metadata also fails', async () => {
    const access = deferred<Awaited<ReturnType<typeof requireCurrentSessionAccessMock>>>();
    const metadataRead = deferred<SessionMetadata | null>();
    fetchSessionMetadataMock.mockReturnValue(metadataRead.promise);
    requireCurrentSessionAccessMock.mockReturnValue(access.promise);
    const caller = appRouter.createCaller(context);

    const initiation = caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId });
    await vi.waitFor(() => expect(fetchSessionMetadataMock).toHaveBeenCalledTimes(1));
    metadataRead.reject(new Error('metadata read failed'));
    access.reject(new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' }));

    await expect(initiation).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(replayPreparedInitialMessageIfAlreadyAdmittedMock).not.toHaveBeenCalled();
    expect(inspectRuntimeAuthorizationStatusMock).not.toHaveBeenCalled();
    expect(completeRuntimeAuthorizationRecoveryMock).not.toHaveBeenCalled();
    expect(preflightPreparedInitialPromptModelMock).not.toHaveBeenCalled();
    expect(admitPreparedInitialMessageMock).not.toHaveBeenCalled();
  });

  it('propagates a metadata read failure after access succeeds', async () => {
    const metadataRead = deferred<SessionMetadata | null>();
    fetchSessionMetadataMock.mockReturnValue(metadataRead.promise);
    const caller = appRouter.createCaller(context);

    const initiation = caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId });
    await vi.waitFor(() => expect(requireCurrentSessionAccessMock).toHaveBeenCalledTimes(1));
    metadataRead.reject(new Error('metadata read failed'));

    await expect(initiation).rejects.toThrow('metadata read failed');
    expect(replayPreparedInitialMessageIfAlreadyAdmittedMock).not.toHaveBeenCalled();
    expect(inspectRuntimeAuthorizationStatusMock).not.toHaveBeenCalled();
    expect(completeRuntimeAuthorizationRecoveryMock).not.toHaveBeenCalled();
    expect(preflightPreparedInitialPromptModelMock).not.toHaveBeenCalled();
    expect(admitPreparedInitialMessageMock).not.toHaveBeenCalled();
  });

  it('returns a replay acknowledgment without running later preflight stages', async () => {
    replayPreparedInitialMessageIfAlreadyAdmittedMock.mockResolvedValue({
      cloudAgentSessionId,
      status: 'started',
      streamUrl: `/stream?cloudAgentSessionId=${cloudAgentSessionId}`,
      messageId,
      delivery: 'queued',
    });
    const caller = appRouter.createCaller(context);

    await expect(
      caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId })
    ).resolves.toMatchObject({ messageId, executionId: messageId });

    expect(fetchSessionMetadataMock).toHaveBeenCalledTimes(1);
    expect(replayPreparedInitialMessageIfAlreadyAdmittedMock).toHaveBeenCalledTimes(1);
    expect(inspectRuntimeAuthorizationStatusMock).toHaveBeenCalledTimes(1);
    expect(completeRuntimeAuthorizationRecoveryMock).not.toHaveBeenCalled();
    expect(renewWorkspaceAuthorityForUserSendMock).not.toHaveBeenCalled();
    expect(preflightPreparedInitialPromptModelMock).not.toHaveBeenCalled();
    expect(admitPreparedInitialMessageMock).not.toHaveBeenCalled();
  });

  it('returns not found before a concurrent runtime-authorization error', async () => {
    fetchSessionMetadataMock.mockResolvedValue(null);
    inspectRuntimeAuthorizationStatusMock.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'Runtime authorization denied' })
    );
    const caller = appRouter.createCaller(context);

    await expect(
      caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(inspectRuntimeAuthorizationStatusMock).toHaveBeenCalledTimes(1);
    expect(completeRuntimeAuthorizationRecoveryMock).not.toHaveBeenCalled();
    expect(renewWorkspaceAuthorityForUserSendMock).not.toHaveBeenCalled();
    expect(preflightPreparedInitialPromptModelMock).not.toHaveBeenCalled();
    expect(admitPreparedInitialMessageMock).not.toHaveBeenCalled();
  });

  it('rejects retired metadata before a concurrent runtime-authorization error', async () => {
    const retiredMetadata = {
      ...botMetadata,
      workspace: { sandboxId: 'dind-retired' },
    } as unknown as SessionMetadata;
    fetchSessionMetadataMock.mockResolvedValue(retiredMetadata);
    inspectRuntimeAuthorizationStatusMock.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'Runtime authorization denied' })
    );
    const caller = appRouter.createCaller(context);

    await expect(
      caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(inspectRuntimeAuthorizationStatusMock).toHaveBeenCalledTimes(1);
    expect(completeRuntimeAuthorizationRecoveryMock).not.toHaveBeenCalled();
    expect(renewWorkspaceAuthorityForUserSendMock).not.toHaveBeenCalled();
    expect(preflightPreparedInitialPromptModelMock).not.toHaveBeenCalled();
    expect(admitPreparedInitialMessageMock).not.toHaveBeenCalled();
  });

  it('denies a discord run stream without an initial message before recovery or renewal', async () => {
    checkBotRuntimeMock.mockResolvedValue({ live: true, metadata: botMetadata });
    const caller = appRouter.createCaller({
      ...context,
      botWorkGrant: { ...launchBotWorkGrant, platform: 'discord' },
    } as TRPCContext);

    await expect(
      caller.initiateFromKilocodeSessionV2({
        cloudAgentSessionId,
        discordRunStream: true,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(completeRuntimeAuthorizationRecoveryMock).not.toHaveBeenCalled();
    expect(renewWorkspaceAuthorityForUserSendMock).not.toHaveBeenCalled();
    expect(preflightPreparedInitialPromptModelMock).not.toHaveBeenCalled();
    expect(admitPreparedInitialMessageMock).not.toHaveBeenCalled();
  });

  it('lets a replay hit win over a concurrent runtime-authorization error', async () => {
    replayPreparedInitialMessageIfAlreadyAdmittedMock.mockResolvedValue({
      cloudAgentSessionId,
      status: 'started',
      streamUrl: `/stream?cloudAgentSessionId=${cloudAgentSessionId}`,
      messageId,
      delivery: 'queued',
    });
    inspectRuntimeAuthorizationStatusMock.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'Runtime authorization denied' })
    );
    const caller = appRouter.createCaller(context);

    await expect(
      caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId })
    ).resolves.toMatchObject({ messageId, executionId: messageId });

    expect(inspectRuntimeAuthorizationStatusMock).toHaveBeenCalledTimes(1);
    expect(completeRuntimeAuthorizationRecoveryMock).not.toHaveBeenCalled();
    expect(renewWorkspaceAuthorityForUserSendMock).not.toHaveBeenCalled();
    expect(preflightPreparedInitialPromptModelMock).not.toHaveBeenCalled();
    expect(admitPreparedInitialMessageMock).not.toHaveBeenCalled();
  });

  it('returns a replay hit without waiting for a pending runtime-authorization inspection', async () => {
    const inspectionGate = deferred<{ workspaceSessionId: undefined; decodedClaims: null }>();
    replayPreparedInitialMessageIfAlreadyAdmittedMock.mockResolvedValue({
      cloudAgentSessionId,
      status: 'started',
      streamUrl: `/stream?cloudAgentSessionId=${cloudAgentSessionId}`,
      messageId,
      delivery: 'queued',
    });
    inspectRuntimeAuthorizationStatusMock.mockReturnValue(inspectionGate.promise);
    const caller = appRouter.createCaller(context);

    await expect(
      caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId })
    ).resolves.toMatchObject({ messageId, executionId: messageId });

    expect(inspectRuntimeAuthorizationStatusMock).toHaveBeenCalledTimes(1);
    expect(completeRuntimeAuthorizationRecoveryMock).not.toHaveBeenCalled();
    inspectionGate.reject(new Error('late runtime inspection failure'));
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  it('runs replay and runtime inspection concurrently, recovering before overlapping renewal and model preflight', async () => {
    const replayGate = deferred<undefined>();
    const inspectionGate = deferred<{ workspaceSessionId: undefined; decodedClaims: null }>();
    let replayStarted = false;
    let inspectionStarted = false;
    replayPreparedInitialMessageIfAlreadyAdmittedMock.mockImplementation(() => {
      replayStarted = true;
      return replayGate.promise;
    });
    inspectRuntimeAuthorizationStatusMock.mockImplementation(() => {
      inspectionStarted = true;
      return inspectionGate.promise;
    });
    const caller = appRouter.createCaller(context);

    const initiation = caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId });
    await vi.waitFor(() => expect(requireCurrentSessionAccessMock).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(replayPreparedInitialMessageIfAlreadyAdmittedMock).toHaveBeenCalled()
    );
    expect(replayStarted).toBe(true);
    expect(inspectionStarted).toBe(true);
    expect(completeRuntimeAuthorizationRecoveryMock).not.toHaveBeenCalled();

    const inspection = { workspaceSessionId: undefined, decodedClaims: null };
    replayGate.resolve(undefined);
    inspectionGate.resolve(inspection);
    await expect(initiation).resolves.toMatchObject({ messageId, executionId: messageId });
    expect(completeRuntimeAuthorizationRecoveryMock.mock.invocationCallOrder[0]).toBeLessThan(
      renewWorkspaceAuthorityForUserSendMock.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    );
  });

  it('keeps a workspace renewal failure ahead of a concurrent model preflight failure', async () => {
    renewWorkspaceAuthorityForUserSendMock.mockRejectedValue(new Error('renewal failed'));
    preflightPreparedInitialPromptModelMock.mockRejectedValue(new Error('model failed'));
    const caller = appRouter.createCaller(context);

    await expect(caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId })).rejects.toThrow(
      'renewal failed'
    );
    expect(admitPreparedInitialMessageMock).not.toHaveBeenCalled();
  });

  it('denies a still-pending bot authorization before replay returns a hit', async () => {
    const authGate = deferred<void>();
    checkBotRuntimeMock.mockResolvedValue({ live: true, metadata: botMetadata });
    authorizeBotSessionMock.mockReturnValue(authGate.promise);
    replayPreparedInitialMessageIfAlreadyAdmittedMock.mockResolvedValue({
      cloudAgentSessionId,
      status: 'started',
      streamUrl: `/stream?cloudAgentSessionId=${cloudAgentSessionId}`,
      messageId,
      delivery: 'queued',
    });
    const caller = appRouter.createCaller({
      ...context,
      botWorkGrant: launchBotWorkGrant,
    } as TRPCContext);

    const initiation = caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId });
    await vi.waitFor(() =>
      expect(replayPreparedInitialMessageIfAlreadyAdmittedMock).toHaveBeenCalled()
    );
    authGate.reject(new TRPCError({ code: 'FORBIDDEN', message: 'Bot work grant denied' }));

    await expect(initiation).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(admitPreparedInitialMessageMock).not.toHaveBeenCalled();
  });

  it('returns session metadata while bot authorization is still pending', async () => {
    const authGate = deferred<void>();
    checkBotRuntimeMock.mockResolvedValue({ live: true, metadata: botMetadata });
    authorizeBotSessionMock.mockReturnValue(authGate.promise);
    const botContext = { ...context, botWorkGrant } as TRPCContext;

    const started = await startBotExecutionAuthorization(botContext, cloudAgentSessionId, 'health');
    expect(started.metadata).toEqual(botMetadata);
    expect(started.authorization).toBeInstanceOf(Promise);
    expect(authorizeBotSessionMock).toHaveBeenCalledTimes(1);

    authGate.reject(new TRPCError({ code: 'FORBIDDEN', message: 'Bot work grant denied' }));
    await expect(started.authorization).rejects.toMatchObject({ code: 'FORBIDDEN' });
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
