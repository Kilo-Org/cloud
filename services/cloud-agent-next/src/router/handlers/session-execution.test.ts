import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  preflightAndQueuePromptMessageMock,
  preflightRuntimeAuthorizationRecoveryMock,
  replayPreparedInitialMessageIfAlreadyAdmittedMock,
  admitPreparedInitialMessageMock,
  preflightPreparedInitialPromptModelMock,
  requireCurrentSessionAccessMock,
  fetchSessionMetadataMock,
} = vi.hoisted(() => ({
  preflightAndQueuePromptMessageMock: vi.fn(),
  preflightRuntimeAuthorizationRecoveryMock: vi.fn(),
  replayPreparedInitialMessageIfAlreadyAdmittedMock: vi.fn(),
  admitPreparedInitialMessageMock: vi.fn(),
  preflightPreparedInitialPromptModelMock: vi.fn(),
  requireCurrentSessionAccessMock: vi.fn(),
  fetchSessionMetadataMock: vi.fn(),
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
vi.mock('../../session/metadata.js', () => ({
  fetchSessionMetadata: fetchSessionMetadataMock,
}));
vi.mock('../../session-access.js', () => ({
  requireCurrentSessionAccess: requireCurrentSessionAccessMock,
}));

import { router } from '../auth.js';
import type { TRPCContext } from '../../types.js';
import type { SessionMetadata } from '../../persistence/session-metadata.js';
import { createSessionExecutionV2Handlers } from './session-execution.js';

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
  requireCurrentSessionAccessMock.mockReset().mockResolvedValue({
    kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    organizationId: null,
  });
});

describe('initiateFromKilocodeSessionV2 metadata reuse', () => {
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
