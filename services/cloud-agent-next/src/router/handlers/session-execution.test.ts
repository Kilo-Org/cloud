import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ModelPreflightModule from '../../session/model-preflight.js';

const {
  preflightAndQueuePromptMessageMock,
  replayPreparedInitialMessageIfAlreadyAdmittedMock,
  admitPreparedInitialMessageMock,
  preflightPreparedInitialPromptModelMock,
  requireCurrentSessionAccessMock,
  fetchSessionMetadataMock,
  checkBotRuntimeMock,
  getMetadataMock,
  getSandboxSessionStubMock,
  authorizeBotSessionMock,
  assertPrefetchedMetadataIdentityMock,
  inspectRuntimeAuthorizationStatusMock,
  completeRuntimeAuthorizationRecoveryMock,
  renewWorkspaceAuthorityForUserSendMock,
} = vi.hoisted(() => ({
  preflightAndQueuePromptMessageMock: vi.fn(),
  replayPreparedInitialMessageIfAlreadyAdmittedMock: vi.fn(),
  admitPreparedInitialMessageMock: vi.fn(),
  preflightPreparedInitialPromptModelMock: vi.fn(),
  requireCurrentSessionAccessMock: vi.fn(),
  fetchSessionMetadataMock: vi.fn(),
  checkBotRuntimeMock: vi.fn(),
  getMetadataMock: vi.fn(),
  getSandboxSessionStubMock: vi.fn(),
  authorizeBotSessionMock: vi.fn(),
  assertPrefetchedMetadataIdentityMock: vi.fn(),
  inspectRuntimeAuthorizationStatusMock: vi.fn(),
  completeRuntimeAuthorizationRecoveryMock: vi.fn(),
  renewWorkspaceAuthorityForUserSendMock: vi.fn(),
}));

vi.mock('../../session/queue-message.js', () => ({
  preflightAndQueuePromptMessage: preflightAndQueuePromptMessageMock,
  assertPrefetchedMetadataIdentity: assertPrefetchedMetadataIdentityMock,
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
vi.mock('../../session/model-preflight.js', async importOriginal => ({
  ...(await importOriginal<typeof ModelPreflightModule>()),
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
  prepareBotExecutionAuthorization,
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
  assertPrefetchedMetadataIdentityMock.mockReset();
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

  it('returns validated metadata before the authorization settles and awaits it for callers', async () => {
    const gate = deferred<void>();
    checkBotRuntimeMock.mockResolvedValue({ live: true, metadata: botMetadata });
    authorizeBotSessionMock.mockReturnValue(gate.promise);
    const botContext = { ...context, botWorkGrant } as TRPCContext;

    const prepared = await prepareBotExecutionAuthorization(
      botContext,
      cloudAgentSessionId,
      'health'
    );
    expect(prepared.metadata).toEqual(botMetadata);

    let settled = false;
    const wrapped = authorizeBotExecution(botContext, cloudAgentSessionId, 'health').then(value => {
      settled = true;
      return value;
    });
    await vi.waitFor(() => expect(authorizeBotSessionMock).toHaveBeenCalledTimes(2));
    expect(settled).toBe(false);

    gate.resolve();
    await expect(wrapped).resolves.toEqual(botMetadata);
    expect(authorizeBotSessionMock).toHaveBeenCalledTimes(2);
  });

  it('propagates bot authorization failure from authorizeBotExecution', async () => {
    const gate = deferred<void>();
    checkBotRuntimeMock.mockResolvedValue({ live: true, metadata: botMetadata });
    authorizeBotSessionMock.mockReturnValue(gate.promise);
    const botContext = { ...context, botWorkGrant } as TRPCContext;

    const authorization = authorizeBotExecution(botContext, cloudAgentSessionId, 'health');
    await vi.waitFor(() => expect(authorizeBotSessionMock).toHaveBeenCalledTimes(1));
    gate.reject(new TRPCError({ code: 'FORBIDDEN', message: 'Bot authorization denied' }));

    await expect(authorization).rejects.toMatchObject({ code: 'FORBIDDEN' });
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
    expect(completeRuntimeAuthorizationRecoveryMock).not.toHaveBeenCalled();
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
    expect(completeRuntimeAuthorizationRecoveryMock).not.toHaveBeenCalled();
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

  it('starts replay probing and runtime-authorization inspection before either settles', async () => {
    const replayGate = deferred<unknown>();
    const inspectGate = deferred<unknown>();
    replayPreparedInitialMessageIfAlreadyAdmittedMock.mockReturnValue(replayGate.promise);
    inspectRuntimeAuthorizationStatusMock.mockReturnValue(inspectGate.promise);
    const caller = appRouter.createCaller(context);

    const initiation = caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId });
    await vi.waitFor(() => {
      expect(replayPreparedInitialMessageIfAlreadyAdmittedMock).toHaveBeenCalledOnce();
      expect(inspectRuntimeAuthorizationStatusMock).toHaveBeenCalledOnce();
    });
    expect(completeRuntimeAuthorizationRecoveryMock).not.toHaveBeenCalled();
    expect(renewWorkspaceAuthorityForUserSendMock).not.toHaveBeenCalled();
    expect(admitPreparedInitialMessageMock).not.toHaveBeenCalled();

    replayGate.resolve(undefined);
    inspectGate.resolve({ workspaceSessionId: undefined, decodedClaims: null });
    await expect(initiation).resolves.toMatchObject({ messageId, executionId: messageId });
  });

  it('returns a replay hit without waiting for inspection to settle', async () => {
    const inspectGate = deferred<unknown>();
    replayPreparedInitialMessageIfAlreadyAdmittedMock.mockResolvedValue({
      cloudAgentSessionId,
      status: 'started',
      streamUrl: `/stream?cloudAgentSessionId=${cloudAgentSessionId}`,
      messageId,
      delivery: 'queued',
    });
    inspectRuntimeAuthorizationStatusMock.mockReturnValue(inspectGate.promise);
    const caller = appRouter.createCaller(context);

    await expect(
      caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId })
    ).resolves.toMatchObject({ messageId, executionId: messageId });
    expect(inspectRuntimeAuthorizationStatusMock).toHaveBeenCalledTimes(1);

    inspectGate.reject(new Error('late inspection failure'));
    await Promise.resolve();
  });

  it('returns a replay hit without recovery or later stages when inspection rejects', async () => {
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

  it('keeps replay rejection ahead of inspection rejection', async () => {
    replayPreparedInitialMessageIfAlreadyAdmittedMock.mockRejectedValue(
      new Error('replay read failed')
    );
    inspectRuntimeAuthorizationStatusMock.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'Runtime authorization denied' })
    );
    const caller = appRouter.createCaller(context);

    await expect(caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId })).rejects.toThrow(
      'replay read failed'
    );
    expect(completeRuntimeAuthorizationRecoveryMock).not.toHaveBeenCalled();
    expect(renewWorkspaceAuthorityForUserSendMock).not.toHaveBeenCalled();
    expect(preflightPreparedInitialPromptModelMock).not.toHaveBeenCalled();
    expect(admitPreparedInitialMessageMock).not.toHaveBeenCalled();
  });

  it('recovers an expired authorization with the prefetched metadata', async () => {
    const inspection = {
      workspaceSessionId: 'workspace_parent',
      decodedClaims: null,
      expectedOldId: 'authorization-1',
    };
    inspectRuntimeAuthorizationStatusMock.mockResolvedValue(inspection);
    const caller = appRouter.createCaller(context);

    await caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId });

    expect(completeRuntimeAuthorizationRecoveryMock).toHaveBeenCalledWith(
      cloudAgentSessionId,
      expect.objectContaining({ userId: 'user-1', prefetchedMetadata: storedMetadata }),
      inspection,
      storedMetadata
    );
    expect(renewWorkspaceAuthorityForUserSendMock).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceSessionId: 'workspace_parent' })
    );
    expect(admitPreparedInitialMessageMock).toHaveBeenCalledOnce();
  });

  it('overlaps workspace renewal and model preflight and keeps renewal errors first', async () => {
    const renewalGate = deferred<void>();
    const modelGate = deferred<void>();
    renewWorkspaceAuthorityForUserSendMock.mockReturnValue(renewalGate.promise);
    preflightPreparedInitialPromptModelMock.mockReturnValue(modelGate.promise);
    const caller = appRouter.createCaller(context);

    const initiation = caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId });
    await vi.waitFor(() => {
      expect(renewWorkspaceAuthorityForUserSendMock).toHaveBeenCalledOnce();
      expect(preflightPreparedInitialPromptModelMock).toHaveBeenCalledOnce();
    });
    expect(admitPreparedInitialMessageMock).not.toHaveBeenCalled();

    renewalGate.reject(new Error('renewal failed'));
    modelGate.reject(new Error('model failed'));
    await expect(initiation).rejects.toThrow('renewal failed');
    expect(admitPreparedInitialMessageMock).not.toHaveBeenCalled();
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

  it('passes pending bot authorization into prompt admission', async () => {
    const gate = deferred<void>();
    checkBotRuntimeMock.mockResolvedValue({ live: true, metadata: botMetadata });
    authorizeBotSessionMock.mockReturnValueOnce(gate.promise);
    const caller = appRouter.createCaller({
      ...context,
      botWorkGrant,
    } as TRPCContext);

    await caller.sendMessageV2({
      cloudAgentSessionId,
      messageId,
      payload: { type: 'command', command: 'compact', arguments: '' },
    });

    const admissionContext = preflightAndQueuePromptMessageMock.mock.calls[0]?.[1] as {
      pendingAuthorization?: Promise<void>;
    };
    expect(admissionContext.pendingAuthorization).toBeInstanceOf(Promise);
    let settled = false;
    const observed = admissionContext.pendingAuthorization?.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    gate.resolve();
    await observed;
    expect(settled).toBe(true);
  });
});
