import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
import jwt from 'jsonwebtoken';

import type * as ModelPreflightModule from './model-preflight.js';
import type * as MetadataModule from './metadata.js';
import type { SessionMetadata } from '../persistence/session-metadata.js';
import type { Env } from '../types.js';
import type { SessionId } from '../types/ids.js';
import type { CustomerBillingFailure, SessionMessageAdmissionResult } from '../execution/types.js';
import { QUEUED_MESSAGE_LIMIT } from '../control-plane/session/messages.js';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import {
  SESSION_READ_UNAVAILABLE_MESSAGES,
  UNCONFIRMED_MESSAGE_SEND_MESSAGE,
} from '@kilocode/app-shared/cloud-agent-error';

vi.mock('./model-preflight.js', async importOriginal => ({
  ...(await importOriginal<typeof ModelPreflightModule>()),
  preflightExistingPromptModel: vi.fn(),
  preflightSessionRuntime: vi.fn(),
}));

const fetchSessionMetadata = vi.hoisted(() => vi.fn());

vi.mock('./metadata.js', () => ({ fetchSessionMetadata }));

vi.mock('@kilocode/worker-utils/runtime-authorization', () => ({
  createRuntimeAuthorization: vi.fn(async () => ({
    authorization: { id: 'authorization-1' },
    tokens: {
      'kilo-api': 'runtime-token',
      'kilo-gateway': 'gateway-runtime-token',
      'session-ingest': 'ingest-runtime-token',
    },
  })),
  sealRuntimeAuthorization: vi.fn(async () => 'runtime-seal'),
}));

vi.mock('../execution/attachment-prompt-parts.js', () => ({
  buildSignedPromptAttachments: vi.fn(async () => []),
}));

const sandboxV1AdmissionMocks = vi.hoisted(() => ({
  assertSandboxV1Enabled: vi.fn(),
  assertWorkspaceEntitled: vi.fn(),
  requireSandbox: vi.fn(),
}));

vi.mock('../v1/admission.js', () => ({
  assertSandboxV1Enabled: sandboxV1AdmissionMocks.assertSandboxV1Enabled,
  assertWorkspaceEntitled: sandboxV1AdmissionMocks.assertWorkspaceEntitled,
}));

vi.mock('../v1/workspaces.js', () => ({
  requireSandbox: sandboxV1AdmissionMocks.requireSandbox,
}));

import {
  pendingQueueFullAdmissionFailure,
  preflightAndQueuePromptMessage,
  preflightRuntimeAuthorizationRecovery,
  projectAdmissionToPublicAck,
  throwAdmissionError,
  type QueueMessageInput,
} from './queue-message.js';
import { preflightExistingPromptModel, preflightSessionRuntime } from './model-preflight.js';
import { RETRYABLE_RESULT_CODES } from '../shared/retryable-result-codes.js';
import { V1Failure } from '../v1/errors.js';
import { ISOLATED_REPOSITORY_MODEL } from '../kilo/isolated-repository-gateway.js';
import type { SandboxHandle } from '../v1/workspaces.js';

const metadata = {
  metadataSchemaVersion: 2,
  identity: {
    sessionId: 'workspace_12345678-1234-1234-1234-123456789abc',
    userId: 'user_abc',
    createdOnPlatform: 'cloud-agent-web',
  },
  agent: { mode: 'code', model: 'test/model' },
} as unknown as SessionMetadata;

function makeEnv(stub: unknown): Env {
  return {
    NEXTAUTH_SECRET: 'secret',
    SANDBOX_SESSION: {
      idFromName: vi.fn((name: string) => ({ toString: () => name })),
      get: vi.fn(() => stub),
    },
  } as unknown as Env;
}

function makeSend(result: unknown) {
  return vi.fn().mockResolvedValue(result);
}

const promptInput: QueueMessageInput = {
  cloudAgentSessionId: 'workspace_existing',
  turn: { type: 'prompt', prompt: 'follow up' },
};

const sandboxWorktreeId = 'worktree_11111111-1111-4111-8111-111111111111';

function sandboxMetadata(
  overrides: {
    identity?: {
      sessionId?: string;
      userId?: string;
      createdOnPlatform?: string;
      billingOrigin?: string;
    };
    agent?: { mode?: string; model?: string };
    workspace?: { worktreeId?: string };
  } = {}
): SessionMetadata {
  return {
    ...metadata,
    identity: {
      sessionId: 'workspace_sandbox',
      userId: 'user_abc',
      createdOnPlatform: 'sandbox-v1',
      billingOrigin: 'sandbox-v1',
      ...overrides.identity,
    },
    agent: overrides.agent ?? { mode: 'code', model: ISOLATED_REPOSITORY_MODEL },
    workspace: overrides.workspace ?? { worktreeId: sandboxWorktreeId },
  } as unknown as SessionMetadata;
}

function sandboxHandle(repositoryPolicy?: 'isolated-read-only'): SandboxHandle {
  return {
    runtime: { workspace: { spec: repositoryPolicy === undefined ? {} : { repositoryPolicy } } },
  } as unknown as SandboxHandle;
}

const sandboxPromptInput: QueueMessageInput = {
  cloudAgentSessionId: 'workspace_sandbox',
  turn: { type: 'prompt', prompt: 'follow up' },
  agent: { model: ISOLATED_REPOSITORY_MODEL },
};

function useSandboxMetadata(sessionMetadata = sandboxMetadata()) {
  const send = makeSend({ type: 'ok' });
  const env = makeEnv({ send }) as Env;
  vi.mocked(fetchSessionMetadata).mockResolvedValue(sessionMetadata);
  vi.mocked(preflightSessionRuntime).mockResolvedValue(sessionMetadata);
  return { send, env, sessionMetadata };
}

beforeEach(() => {
  vi.mocked(fetchSessionMetadata).mockReset().mockResolvedValue(metadata);
  vi.mocked(preflightExistingPromptModel).mockReset().mockResolvedValue(undefined);
  vi.mocked(preflightSessionRuntime).mockReset().mockResolvedValue(undefined);
  sandboxV1AdmissionMocks.assertSandboxV1Enabled.mockReset();
  sandboxV1AdmissionMocks.assertWorkspaceEntitled.mockReset().mockResolvedValue(undefined);
  sandboxV1AdmissionMocks.requireSandbox.mockReset().mockResolvedValue(sandboxHandle());
});

afterEach(() => {
  vi.useRealTimers();
});

describe('preflightAndQueuePromptMessage', () => {
  it('runs stored-session, runtime-authorization and model preflight before the send RPC and projects a queued acknowledgment', async () => {
    const send = makeSend({ type: 'ok' });
    const env = makeEnv({ send }) as Env;

    await expect(
      preflightAndQueuePromptMessage(
        {
          ...promptInput,
          turn: { type: 'prompt', id: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn', prompt: 'follow up' },
          agent: { model: 'kilo/anthropic/claude-sonnet-4' },
        },
        { env, userId: 'user_abc' },
        'send'
      )
    ).resolves.toMatchObject({
      cloudAgentSessionId: 'workspace_existing',
      status: 'started',
      streamUrl: '/stream?cloudAgentSessionId=workspace_existing',
      delivery: 'queued',
      messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
    });

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
        turn: { type: 'prompt', prompt: 'follow up' },
      })
    );

    expect(preflightSessionRuntime).toHaveBeenCalledWith({
      env,
      userId: 'user_abc',
      cloudAgentSessionId: 'workspace_existing',
      procedure: 'send',
      replayBudget: expect.any(Object),
    });
    expect(preflightExistingPromptModel).toHaveBeenCalledWith({
      env,
      userId: 'user_abc',
      cloudAgentSessionId: 'workspace_existing',
      requestedModel: 'kilo/anthropic/claude-sonnet-4',
      procedure: 'send',
      replayBudget: expect.any(Object),
    });
    expect(vi.mocked(preflightExistingPromptModel).mock.invocationCallOrder[0]).toBeLessThan(
      send.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    );
    expect(send).toHaveBeenCalledOnce();
  });

  it('reuses prefetched metadata across preflight and queue admission', async () => {
    const send = makeSend({ type: 'ok' });
    const env = makeEnv({ send }) as Env;
    const prefetchedMetadata = {
      ...metadata,
      identity: { ...metadata.identity, sessionId: 'workspace_existing' },
    };

    await preflightAndQueuePromptMessage(
      { cloudAgentSessionId: 'workspace_existing', turn: { type: 'prompt', prompt: 'hi' } },
      { env, userId: 'user_abc', prefetchedMetadata },
      'send'
    );

    expect(preflightSessionRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: prefetchedMetadata })
    );
    expect(preflightExistingPromptModel).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: prefetchedMetadata })
    );
    expect(fetchSessionMetadata).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
  });

  it('rejects prefetched metadata with a mismatched identity', async () => {
    const send = makeSend({ type: 'ok' });
    const env = makeEnv({ send }) as Env;

    await expect(
      preflightAndQueuePromptMessage(
        { cloudAgentSessionId: 'workspace_existing', turn: { type: 'prompt', prompt: 'hi' } },
        { env, userId: 'user_abc', prefetchedMetadata: metadata },
        'send'
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(fetchSessionMetadata).not.toHaveBeenCalled();
    expect(preflightSessionRuntime).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['prompt', 'command'] as const)(
    'sends a %s once when a lost response is reported as retryable',
    async type => {
      const sent: string[] = [];
      const error = Object.assign(new Error('Response lost after admission'), {
        retryable: true,
      });
      const send = vi.fn(async (payload: { messageId: string }) => {
        sent.push(payload.messageId);
        throw error;
      });

      await expect(
        preflightAndQueuePromptMessage(
          {
            cloudAgentSessionId: 'workspace_existing',
            turn:
              type === 'prompt'
                ? { type, prompt: 'hello' }
                : { type, command: 'review', arguments: '--all' },
          },
          { env: makeEnv({ send }) as Env, userId: 'user_abc' },
          'send'
        )
      ).rejects.toBe(error);

      expect(send).toHaveBeenCalledOnce();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatch(/^msg_/);
    }
  );

  it('returns the queued acknowledgment when a reset interrupts the send after admission', async () => {
    // The first send stands for an admission that committed and then lost the
    // reply to a deploy reset; the replay must repeat the same message id.
    const reset = new Error('Durable Object reset because its code was updated.');
    const sent: string[] = [];
    const send = vi.fn(async (payload: { messageId: string }) => {
      sent.push(payload.messageId);
      if (sent.length === 1) throw reset;
      return { type: 'ok' };
    });
    const replayBudget = {
      async replay<T>(operation: () => Promise<T>) {
        try {
          return { outcome: 'recovered' as const, addedWaitMs: 1, value: await operation() };
        } catch (cause) {
          return { outcome: 'failed' as const, addedWaitMs: 1, cause };
        }
      },
    };

    const ack = await preflightAndQueuePromptMessage(
      promptInput,
      { env: makeEnv({ send }) as Env, userId: 'user_abc', replayBudget },
      'send'
    );

    expect(ack).toMatchObject({
      cloudAgentSessionId: 'workspace_existing',
      status: 'started',
      delivery: 'queued',
      messageId: sent[0],
    });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
  });

  it('recovers a confirmed reset of the runtime-authorization status read through the replay budget', async () => {
    const reset = new Error('Durable Object reset because its code was updated.');
    const currentAuthToken = jwt.sign({ tokenPurpose: 'cloud-agent' }, 'test-secret');
    const getRuntimeAuthorizationStatus = vi
      .fn()
      .mockRejectedValueOnce(reset)
      .mockResolvedValueOnce({ state: 'active' });
    const send = makeSend({ type: 'ok' });
    const env = makeEnv({ getRuntimeAuthorizationStatus, send }) as Env;
    let replays = 0;
    const replayBudget = {
      async replay<T>(operation: () => Promise<T>) {
        replays += 1;
        return { outcome: 'recovered' as const, addedWaitMs: 1, value: await operation() };
      },
    };

    await expect(
      preflightAndQueuePromptMessage(
        promptInput,
        { env, userId: 'user_abc', authToken: currentAuthToken, replayBudget },
        'send'
      )
    ).resolves.toMatchObject({ delivery: 'queued' });

    expect(replays).toBe(1);
    expect(getRuntimeAuthorizationStatus).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledOnce();
  });

  it('answers a retryable 503 when the runtime-authorization status replay fails', async () => {
    const reset = new Error('Durable Object reset because its code was updated.');
    const currentAuthToken = jwt.sign({ tokenPurpose: 'cloud-agent' }, 'test-secret');
    const getRuntimeAuthorizationStatus = vi.fn().mockRejectedValue(reset);
    const send = makeSend({ type: 'ok' });
    const env = makeEnv({ getRuntimeAuthorizationStatus, send }) as Env;
    const replayBudget = {
      async replay<T>(_operation: () => Promise<T>) {
        return { outcome: 'failed' as const, addedWaitMs: 1, cause: reset };
      },
    };

    await expect(
      preflightAndQueuePromptMessage(
        promptInput,
        { env, userId: 'user_abc', authToken: currentAuthToken, replayBudget },
        'send'
      )
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: SESSION_READ_UNAVAILABLE_MESSAGES.getRuntimeAuthorizationStatus,
    });

    expect(getRuntimeAuthorizationStatus).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });

  it('overlaps pending bot authorization with Wave A reads and refuses before any write', async () => {
    const metadataGate = Promise.withResolvers<SessionMetadata>();
    const statusGate = Promise.withResolvers<{ state: 'active' }>();
    const authGate = Promise.withResolvers<void>();
    const getRuntimeAuthorizationStatus = vi.fn(() => statusGate.promise);
    const send = makeSend({ type: 'ok' });
    const currentAuthToken = jwt.sign({ aud: 'cloud-agent' }, 'fixture-signing');
    vi.mocked(preflightSessionRuntime).mockReturnValue(metadataGate.promise);

    const pending = preflightAndQueuePromptMessage(
      promptInput,
      {
        env: makeEnv({ getRuntimeAuthorizationStatus, send }) as Env,
        userId: 'user_abc',
        authToken: currentAuthToken,
        pendingAuthorization: authGate.promise,
      },
      'send'
    );
    await vi.waitFor(() => {
      expect(preflightSessionRuntime).toHaveBeenCalledOnce();
      expect(getRuntimeAuthorizationStatus).toHaveBeenCalledOnce();
    });
    expect(preflightExistingPromptModel).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    authGate.reject(new TRPCError({ code: 'FORBIDDEN', message: 'Bot runtime stopped' }));
    metadataGate.resolve(metadata);
    statusGate.resolve({ state: 'active' });

    await expect(pending).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Bot runtime stopped',
    });
    expect(preflightExistingPromptModel).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('forwards the composed canonical message payload to the Durable Object', async () => {
    const send = makeSend({ type: 'ok' });

    await preflightAndQueuePromptMessage(
      {
        cloudAgentSessionId: 'workspace_payload',
        turn: {
          type: 'prompt',
          prompt: 'inspect the screenshot',
          attachments: {
            path: '123e4567-e89b-12d3-a456-426614174000',
            files: ['123e4567-e89b-12d3-a456-426614174001.png'],
          },
        },
        agent: { mode: 'plan', model: 'queued-model', variant: 'thinking' },
        finalization: { autoCommit: true, condenseOnComplete: false },
      },
      { env: makeEnv({ send }) as Env, userId: 'user_payload', botId: 'bot_payload' },
      'send'
    );

    expect(send).toHaveBeenCalledWith({
      messageId: expect.stringMatching(/^msg_/),
      turn: {
        type: 'prompt',
        prompt: 'inspect the screenshot',
      },
      agent: { mode: 'plan', model: 'queued-model', variant: 'thinking' },
      finalization: { autoCommit: true, condenseOnComplete: false },
    });
  });

  it('maps a V2 session-not-found send to 404', async () => {
    const send = makeSend({ type: 'session-not-found' });

    await expect(
      preflightAndQueuePromptMessage(
        promptInput,
        { env: makeEnv({ send }) as Env, userId: 'u' },
        'send'
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Session not found' });
  });

  it('maps a V2 queue-full send to the retryable 429 PENDING_QUEUE_FULL', async () => {
    const send = makeSend({ type: 'queue-full' });

    const error = await preflightAndQueuePromptMessage(
      promptInput,
      {
        env: makeEnv({ send }) as Env,
        userId: 'user_abc',
      },
      'send'
    ).catch(error => error);

    expect(error).toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      message: `Pending message queue is full (${QUEUED_MESSAGE_LIMIT})`,
      cause: { error: 'PENDING_QUEUE_FULL', retryable: true },
    });
  });

  it('returns NOT_FOUND when stored metadata is missing', async () => {
    vi.mocked(fetchSessionMetadata).mockResolvedValue(null);
    const send = makeSend({ type: 'ok' });

    await expect(
      preflightAndQueuePromptMessage(
        promptInput,
        { env: makeEnv({ send }) as Env, userId: 'user_abc' },
        'send'
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Session not found' });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('caller signal fallback when replayBudget is omitted', () => {
  it('aborts a stalled runtime-authorization read via ctx.signal', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const getRuntimeAuthorizationStatus = vi.fn(() => {
      started.resolve();
      return new Promise(() => {});
    });
    const send = makeSend({ type: 'ok' });
    const env = makeEnv({ getRuntimeAuthorizationStatus, send }) as Env;

    const pending = preflightAndQueuePromptMessage(
      promptInput,
      { env, userId: 'user_abc', requireRuntimeAuthorization: true, signal: controller.signal },
      'send'
    );
    await started.promise;
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: SESSION_READ_UNAVAILABLE_MESSAGES.getRuntimeAuthorizationStatus,
    });
    expect(getRuntimeAuthorizationStatus).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts a stalled metadata read through preflight via ctx.signal', async () => {
    const actualMetadata = await vi.importActual<typeof MetadataModule>('./metadata.js');
    const actualPreflight =
      await vi.importActual<typeof ModelPreflightModule>('./model-preflight.js');
    vi.useFakeTimers();
    vi.mocked(fetchSessionMetadata).mockImplementation(actualMetadata.fetchSessionMetadata);
    vi.mocked(preflightSessionRuntime).mockImplementation(actualPreflight.preflightSessionRuntime);
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const getMetadata = vi.fn(() => {
      started.resolve();
      return new Promise(() => {});
    });
    const send = makeSend({ type: 'ok' });
    const env = makeEnv({ getMetadata, send }) as Env;

    const pending = preflightAndQueuePromptMessage(
      promptInput,
      { env, userId: 'user_abc', signal: controller.signal },
      'send'
    );
    await started.promise;
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: SESSION_READ_UNAVAILABLE_MESSAGES.getMetadata,
    });
    expect(vi.mocked(preflightSessionRuntime).mock.calls[0]?.[0].replayBudget?.signal).toBe(
      controller.signal
    );
    expect(getMetadata).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds a stalled metadata read at the default deadline without a caller signal', async () => {
    const actualMetadata = await vi.importActual<typeof MetadataModule>('./metadata.js');
    const actualPreflight =
      await vi.importActual<typeof ModelPreflightModule>('./model-preflight.js');
    vi.useFakeTimers();
    vi.mocked(fetchSessionMetadata).mockImplementation(actualMetadata.fetchSessionMetadata);
    vi.mocked(preflightSessionRuntime).mockImplementation(actualPreflight.preflightSessionRuntime);
    const started = Promise.withResolvers<void>();
    const getMetadata = vi.fn(() => {
      started.resolve();
      return new Promise(() => {});
    });
    const send = makeSend({ type: 'ok' });
    const env = makeEnv({ getMetadata, send }) as Env;

    const pending = preflightAndQueuePromptMessage(
      promptInput,
      { env, userId: 'user_abc' },
      'send'
    );
    await started.promise;
    const assertion = expect(pending).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: SESSION_READ_UNAVAILABLE_MESSAGES.getMetadata,
    });
    expect(vi.mocked(preflightSessionRuntime).mock.calls[0]?.[0].replayBudget).toMatchObject({
      callerDeadlineAt: Infinity,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    expect(getMetadata).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts a stalled send via ctx.signal without replaying', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const send = vi.fn(() => {
      started.resolve();
      return new Promise(() => {});
    });
    const env = makeEnv({ send }) as Env;

    const pending = preflightAndQueuePromptMessage(
      promptInput,
      { env, userId: 'user_abc', signal: controller.signal },
      'send'
    );
    await started.promise;
    const budget = vi.mocked(preflightSessionRuntime).mock.calls[0]?.[0].replayBudget;
    expect(budget?.signal).toBe(controller.signal);
    const replay = vi.spyOn(budget!, 'replay');
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: UNCONFIRMED_MESSAGE_SEND_MESSAGE,
    });
    expect(send).toHaveBeenCalledOnce();
    expect(replay).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('skips DO RPCs when ctx.signal is already aborted', async () => {
    const actualMetadata = await vi.importActual<typeof MetadataModule>('./metadata.js');
    const actualPreflight =
      await vi.importActual<typeof ModelPreflightModule>('./model-preflight.js');
    vi.useFakeTimers();
    vi.mocked(fetchSessionMetadata).mockImplementation(actualMetadata.fetchSessionMetadata);
    vi.mocked(preflightSessionRuntime).mockImplementation(actualPreflight.preflightSessionRuntime);
    const controller = new AbortController();
    controller.abort();
    const getRuntimeAuthorizationStatus = vi.fn();
    const send = makeSend({ type: 'ok' });
    const env = makeEnv({ getRuntimeAuthorizationStatus, send }) as Env;

    await expect(
      preflightAndQueuePromptMessage(
        promptInput,
        { env, userId: 'user_abc', requireRuntimeAuthorization: true, signal: controller.signal },
        'send'
      )
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(getRuntimeAuthorizationStatus).not.toHaveBeenCalled();
    expect(env.SANDBOX_SESSION.get).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('sandbox-v1 admission on shared prompt admission', () => {
  it.each([
    ['createdOnPlatform', { createdOnPlatform: 'sandbox-v1', billingOrigin: undefined }],
    ['billingOrigin', { createdOnPlatform: undefined, billingOrigin: 'sandbox-v1' }],
  ])('refuses a %s sandbox-v1 session when the rollout is disabled', async (_label, identity) => {
    const { send, env } = useSandboxMetadata(sandboxMetadata({ identity }));
    const failure = new V1Failure(
      403,
      'sandbox_v1_not_enabled',
      'The sandbox API is not enabled for this account'
    );
    sandboxV1AdmissionMocks.assertSandboxV1Enabled.mockImplementation(() => {
      throw failure;
    });

    await expect(
      preflightAndQueuePromptMessage(sandboxPromptInput, { env, userId: 'user_abc' }, 'send')
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: failure.message,
      cause: failure,
    });
    expect(sandboxV1AdmissionMocks.requireSandbox).not.toHaveBeenCalled();
    expect(preflightExistingPromptModel).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('fails closed when a sandbox-v1 session has no workspace placement', async () => {
    const { send, env } = useSandboxMetadata(sandboxMetadata({ workspace: {} }));

    await expect(
      preflightAndQueuePromptMessage(sandboxPromptInput, { env, userId: 'user_abc' }, 'send')
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'The workspace has no adopted placement',
    });
    expect(sandboxV1AdmissionMocks.assertSandboxV1Enabled).toHaveBeenCalledWith(env, {
      userId: 'user_abc',
      orgId: null,
    });
    expect(sandboxV1AdmissionMocks.requireSandbox).not.toHaveBeenCalled();
    expect(preflightExistingPromptModel).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses an unentitled sandbox-v1 workspace before model preflight and queueing', async () => {
    const { send, env } = useSandboxMetadata();
    const failure = new V1Failure(
      403,
      'byoc_or_paid_compute_required',
      'Sandbox compute requires a ready BYOC connection or paid managed compute'
    );
    sandboxV1AdmissionMocks.assertWorkspaceEntitled.mockRejectedValue(failure);

    await expect(
      preflightAndQueuePromptMessage(sandboxPromptInput, { env, userId: 'user_abc' }, 'send')
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: failure.message,
      cause: failure,
    });
    expect(sandboxV1AdmissionMocks.requireSandbox).toHaveBeenCalledWith(
      env,
      { principal: { userId: 'user_abc', orgId: null } },
      sandboxWorktreeId
    );
    expect(preflightExistingPromptModel).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses an explicit disallowed model on an isolated read-only workspace before queueing', async () => {
    const { send, env } = useSandboxMetadata();
    sandboxV1AdmissionMocks.requireSandbox.mockResolvedValue(sandboxHandle('isolated-read-only'));

    await expect(
      preflightAndQueuePromptMessage(
        { ...sandboxPromptInput, agent: { model: 'other/model' } },
        { env, userId: 'user_abc' },
        'send'
      )
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: `Isolated repository sandboxes require ${ISOLATED_REPOSITORY_MODEL}`,
    });
    expect(sandboxV1AdmissionMocks.assertWorkspaceEntitled).not.toHaveBeenCalled();
    expect(preflightExistingPromptModel).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses the stored disallowed model on an isolated read-only workspace before queueing', async () => {
    const { send, env } = useSandboxMetadata(
      sandboxMetadata({ agent: { mode: 'code', model: 'other/model' } })
    );
    sandboxV1AdmissionMocks.requireSandbox.mockResolvedValue(sandboxHandle('isolated-read-only'));

    await expect(
      preflightAndQueuePromptMessage(
        {
          cloudAgentSessionId: sandboxPromptInput.cloudAgentSessionId,
          turn: sandboxPromptInput.turn,
        },
        { env, userId: 'user_abc' },
        'send'
      )
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: `Isolated repository sandboxes require ${ISOLATED_REPOSITORY_MODEL}`,
    });
    expect(sandboxV1AdmissionMocks.assertWorkspaceEntitled).not.toHaveBeenCalled();
    expect(preflightExistingPromptModel).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('admits an isolated read-only workspace request that uses the required model', async () => {
    const handle = sandboxHandle('isolated-read-only');
    sandboxV1AdmissionMocks.requireSandbox.mockResolvedValue(handle);
    const { send, env } = useSandboxMetadata();

    await expect(
      preflightAndQueuePromptMessage(sandboxPromptInput, { env, userId: 'user_abc' }, 'send')
    ).resolves.toMatchObject({ delivery: 'queued' });
    expect(sandboxV1AdmissionMocks.assertSandboxV1Enabled).toHaveBeenCalledWith(env, {
      userId: 'user_abc',
      orgId: null,
    });
    expect(sandboxV1AdmissionMocks.requireSandbox).toHaveBeenCalledWith(
      env,
      { principal: { userId: 'user_abc', orgId: null } },
      sandboxWorktreeId
    );
    expect(sandboxV1AdmissionMocks.assertWorkspaceEntitled).toHaveBeenCalledWith(
      env,
      { userId: 'user_abc', orgId: null },
      handle.runtime?.workspace
    );
    expect(preflightExistingPromptModel).toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
    expect(sandboxV1AdmissionMocks.requireSandbox.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(preflightExistingPromptModel).mock.invocationCallOrder[0] ??
        Number.POSITIVE_INFINITY
    );
  });

  it('skips sandbox-v1 checks when /v1 admission already verified the request', async () => {
    const { send, env } = useSandboxMetadata();

    await expect(
      preflightAndQueuePromptMessage(
        sandboxPromptInput,
        { env, userId: 'user_abc', sandboxV1AdmissionVerified: true },
        'send'
      )
    ).resolves.toMatchObject({ delivery: 'queued' });
    expect(sandboxV1AdmissionMocks.assertSandboxV1Enabled).not.toHaveBeenCalled();
    expect(sandboxV1AdmissionMocks.requireSandbox).not.toHaveBeenCalled();
    expect(sandboxV1AdmissionMocks.assertWorkspaceEntitled).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
  });

  it('skips sandbox-v1 checks for non-sandbox sessions', async () => {
    const send = makeSend({ type: 'ok' });
    const env = makeEnv({ send }) as Env;
    vi.mocked(fetchSessionMetadata).mockResolvedValue(metadata);
    vi.mocked(preflightSessionRuntime).mockResolvedValue(metadata);

    await expect(
      preflightAndQueuePromptMessage(promptInput, { env, userId: 'user_abc' }, 'send')
    ).resolves.toMatchObject({ delivery: 'queued' });
    expect(sandboxV1AdmissionMocks.assertSandboxV1Enabled).not.toHaveBeenCalled();
    expect(sandboxV1AdmissionMocks.requireSandbox).not.toHaveBeenCalled();
    expect(sandboxV1AdmissionMocks.assertWorkspaceEntitled).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([
    [400, 'BAD_REQUEST'],
    [401, 'UNAUTHORIZED'],
    [402, 'PAYMENT_REQUIRED'],
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [409, 'CONFLICT'],
    [413, 'PAYLOAD_TOO_LARGE'],
    [429, 'TOO_MANY_REQUESTS'],
    [503, 'SERVICE_UNAVAILABLE'],
  ] as const)('maps an admission refusal status %s to %s', async (status, code) => {
    const { send, env } = useSandboxMetadata();
    const failure = new V1Failure(status, 'sandbox_v1_refused', 'Admission refused');
    sandboxV1AdmissionMocks.assertSandboxV1Enabled.mockImplementation(() => {
      throw failure;
    });

    await expect(
      preflightAndQueuePromptMessage(sandboxPromptInput, { env, userId: 'user_abc' }, 'send')
    ).rejects.toMatchObject({
      code,
      message: 'Admission refused',
      cause: failure,
    });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('projectAdmissionToPublicAck', () => {
  it('projects an already runtime-accepted replay as sent at the public seam', () => {
    expect(
      projectAdmissionToPublicAck('workspace_y' as SessionId, {
        success: true,
        outcome: 'queued',
        compatibilityDelivery: 'sent',
        messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
      })
    ).toMatchObject({ status: 'started', delivery: 'sent' });
  });
});

describe('throwAdmissionError', () => {
  function capture(result: Extract<SessionMessageAdmissionResult, { success: false }>): TRPCError {
    try {
      throwAdmissionError(result);
    } catch (error) {
      if (error instanceof TRPCError) return error;
      throw error;
    }
    throw new Error('expected throwAdmissionError to throw');
  }

  it('maps NOT_FOUND and BAD_REQUEST to permanent client errors', () => {
    expect(capture({ success: false, code: 'NOT_FOUND', error: 'gone' })).toMatchObject({
      code: 'NOT_FOUND',
      cause: { error: 'NOT_FOUND', retryable: false },
    });
    expect(capture({ success: false, code: 'BAD_REQUEST', error: 'nope' })).toMatchObject({
      code: 'BAD_REQUEST',
      cause: { error: 'BAD_REQUEST', retryable: false },
    });
  });

  it.each([
    ['PAYMENT_REQUIRED', 'PAYMENT_REQUIRED', 'INSUFFICIENT_CREDITS', false],
    ['COMPUTE_STOPPING', 'CONFLICT', 'COMPUTE_STOPPING', true],
    ['BILLING_UNAVAILABLE', 'SERVICE_UNAVAILABLE', 'BILLING_UNAVAILABLE', true],
  ] as const)(
    'preserves %s billing failure details and retryability',
    (resultCode, trpcCode, billingCode, retryable) => {
      const billingFailure: CustomerBillingFailure = {
        code: billingCode,
        payer: { type: 'org', id: 'org_abc' },
        retryable,
        remainingMicrodollars: 1,
        minimumRequiredMicrodollars: 5,
      };

      expect(
        capture({
          success: false,
          code: resultCode,
          error: 'Compute billing rejected admission',
          billingFailure,
          failureBoundary: 'admission',
        })
      ).toMatchObject({
        code: trpcCode,
        cause: { error: resultCode, retryable, billingFailure },
      });
    }
  );

  it('maps PENDING_QUEUE_FULL to a retryable TOO_MANY_REQUESTS error', () => {
    expect(capture(pendingQueueFullAdmissionFailure())).toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      message: `Pending message queue is full (${QUEUED_MESSAGE_LIMIT})`,
      cause: { error: 'PENDING_QUEUE_FULL', retryable: true },
    });
  });

  it('maps INTERNAL to an explicitly retryable 500 error', () => {
    expect(capture({ success: false, code: 'INTERNAL', error: 'boom' })).toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'boom',
      cause: { error: 'INTERNAL', retryable: true },
    });
  });

  it('maps retryable SANDBOX_CONNECT_FAILED to SERVICE_UNAVAILABLE', () => {
    expect(
      capture({ success: false, code: 'SANDBOX_CONNECT_FAILED', error: 'transient' })
    ).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'transient',
      cause: { error: 'SANDBOX_CONNECT_FAILED', retryable: true },
    });
  });

  it.each(RETRYABLE_RESULT_CODES.map(code => [code] as const))(
    'maps canonical retryable code %s to a retryable SERVICE_UNAVAILABLE',
    code => {
      expect(capture({ success: false, code, error: 'transient' })).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'transient',
        cause: { error: code, retryable: true },
      });
    }
  );

  it.each([
    'SANDBOX_CONNECT_FAILED',
    'WORKSPACE_SETUP_FAILED',
    'KILO_SERVER_FAILED',
    'WRAPPER_START_FAILED',
    'WRAPPER_FINALIZING',
  ] as const)('maps canonical literal retryable code %s to SERVICE_UNAVAILABLE', code => {
    expect(capture({ success: false, code, error: 'transient' })).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'transient',
      cause: { error: code, retryable: true },
    });
  });
});

describe('required runtime authorization without a caller credential', () => {
  function envWithAuthState(state: unknown) {
    const stub = {
      getRuntimeAuthorizationStatus: vi.fn().mockResolvedValue(state),
      send: makeSend({ type: 'ok' }),
    };
    return { env: makeEnv(stub) as Env, stub };
  }

  it('admits an active delegation without renewing workspace authority', async () => {
    const { env, stub } = envWithAuthState({
      state: 'active',
      workspaceSessionId: 'workspace_parent',
    });
    await expect(
      preflightAndQueuePromptMessage(
        promptInput,
        { env, userId: 'user_abc', requireRuntimeAuthorization: true },
        'workspace_session_callback'
      )
    ).resolves.toMatchObject({ delivery: 'queued' });
    expect(stub.getRuntimeAuthorizationStatus).toHaveBeenCalledOnce();
    expect(stub.send).toHaveBeenCalledOnce();
  });

  it('forwards the confirmed active authorization id to model preflight', async () => {
    const { env } = envWithAuthState({ state: 'active', id: 'authorization-1' });
    await expect(
      preflightAndQueuePromptMessage(
        promptInput,
        { env, userId: 'user_abc', requireRuntimeAuthorization: true },
        'workspace_session_callback'
      )
    ).resolves.toMatchObject({ delivery: 'queued' });
    expect(preflightExistingPromptModel).toHaveBeenCalledWith(
      expect.objectContaining({ activeRuntimeAuthorizationId: 'authorization-1' })
    );
  });

  it('omits the active authorization id for legacy and id-less statuses', async () => {
    const legacy = envWithAuthState({ state: 'legacy' });
    await preflightAndQueuePromptMessage(
      promptInput,
      { env: legacy.env, userId: 'user_abc', requireRuntimeAuthorization: true },
      'workspace_session_callback'
    );
    expect(vi.mocked(preflightExistingPromptModel).mock.calls.at(-1)?.[0]).not.toHaveProperty(
      'activeRuntimeAuthorizationId'
    );

    vi.mocked(preflightExistingPromptModel).mockClear();
    const activeWithoutId = envWithAuthState({ state: 'active' });
    await preflightAndQueuePromptMessage(
      promptInput,
      { env: activeWithoutId.env, userId: 'user_abc', requireRuntimeAuthorization: true },
      'workspace_session_callback'
    );
    expect(vi.mocked(preflightExistingPromptModel).mock.calls.at(-1)?.[0]).not.toHaveProperty(
      'activeRuntimeAuthorizationId'
    );
  });

  it('admits a legacy credential-compatibility authorization', async () => {
    const { env, stub } = envWithAuthState({ state: 'legacy' });
    await expect(
      preflightAndQueuePromptMessage(
        promptInput,
        { env, userId: 'user_abc', requireRuntimeAuthorization: true },
        'workspace_session_callback'
      )
    ).resolves.toMatchObject({ delivery: 'queued' });
    expect(stub.send).toHaveBeenCalledOnce();
  });

  it('rejects a revoked runtime authorization before queueing', async () => {
    const { env, stub } = envWithAuthState({ state: 'revoked' });
    await expect(
      preflightAndQueuePromptMessage(
        promptInput,
        { env, userId: 'user_abc', requireRuntimeAuthorization: true },
        'workspace_session_callback'
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Runtime authorization denied' });
    expect(stub.send).not.toHaveBeenCalled();
  });

  it('rejects an expired runtime authorization before queueing', async () => {
    const { env, stub } = envWithAuthState({
      state: 'expired',
      id: 'authorization-1',
      workspaceSessionId: 'workspace_parent',
    });
    await expect(
      preflightAndQueuePromptMessage(
        promptInput,
        { env, userId: 'user_abc', requireRuntimeAuthorization: true },
        'workspace_session_callback'
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Runtime authorization expired' });
    expect(stub.send).not.toHaveBeenCalled();
  });
});

describe('preflightRuntimeAuthorizationRecovery', () => {
  const currentAuthToken = jwt.sign({ tokenPurpose: 'cloud-agent' }, 'test-secret');
  const recoverExpiredRuntimeAuthorization = vi.fn();

  function authEnv(state: unknown) {
    const stub = {
      getRuntimeAuthorizationStatus: vi.fn().mockResolvedValue(state),
      recoverExpiredRuntimeAuthorization,
    };
    return {
      ...makeEnv(stub),
      HYPERDRIVE: { connectionString: 'postgres://test' },
    } as unknown as Env;
  }

  beforeEach(() => {
    recoverExpiredRuntimeAuthorization.mockReset().mockResolvedValue({ status: 'recovered' });
  });

  it('does nothing for an active authorization', async () => {
    await preflightRuntimeAuthorizationRecovery('workspace_a', {
      env: authEnv({ state: 'active', id: 'authorization-1' }),
      userId: 'user_abc',
      authToken: currentAuthToken,
    });

    expect(recoverExpiredRuntimeAuthorization).not.toHaveBeenCalled();
  });

  it('does nothing for the legacy credential-compatibility status', async () => {
    const env = authEnv({ state: 'legacy' });

    await expect(
      preflightRuntimeAuthorizationRecovery('workspace_legacy', {
        env,
        userId: 'user_abc',
        authToken: currentAuthToken,
      })
    ).resolves.toBeUndefined();

    expect(recoverExpiredRuntimeAuthorization).not.toHaveBeenCalled();
  });

  it('rejects a revoked authorization with FORBIDDEN', async () => {
    await expect(
      preflightRuntimeAuthorizationRecovery('workspace_a', {
        env: authEnv({ state: 'revoked' }),
        userId: 'user_abc',
        authToken: currentAuthToken,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Runtime authorization denied' });
  });

  it('rejects a revoked authorization before the queue and emits no hosted outcome event', async () => {
    const send = makeSend({ type: 'ok' });
    const stub = {
      getRuntimeAuthorizationStatus: vi.fn().mockResolvedValue({ state: 'revoked' }),
      send,
    };
    const env = {
      ...makeEnv(stub),
      HYPERDRIVE: { connectionString: 'postgres://test' },
    } as unknown as Env;
    const logs: Record<string, unknown>[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((entry: unknown) => {
      logs.push(entry as Record<string, unknown>);
    });
    try {
      await expect(
        preflightAndQueuePromptMessage(
          promptInput,
          { env, userId: 'user_abc', authToken: currentAuthToken },
          'send'
        )
      ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Runtime authorization denied' });
    } finally {
      spy.mockRestore();
    }
    expect(send).not.toHaveBeenCalled();
    expect(logs.some(entry => entry.reason === 'stored_authorization_revoked')).toBe(true);
    expect(
      logs.some(
        entry =>
          typeof entry.event === 'string' && entry.event.startsWith('cloud_agent_next_hosted_')
      )
    ).toBe(false);
  });

  it('keeps an optional workspace renewal failure out of the hosted send outcome', async () => {
    const userAdmissionToken = jwt.sign(
      {
        aud: 'cloud-agent-next',
        tokenPurpose: 'human-api',
        runtimeAdmission: {
          source: 'user',
          authorizationUserId: 'user_abc',
          authorizationPepper: null,
        },
      },
      'test-secret'
    );
    const logs: Record<string, unknown>[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((entry: unknown) => {
      logs.push(entry as Record<string, unknown>);
    });
    try {
      await preflightRuntimeAuthorizationRecovery('workspace_a', {
        env: authEnv({ state: 'active', workspaceSessionId: 'workspace_b' }),
        userId: 'user_abc',
        authToken: userAdmissionToken,
      });
    } finally {
      spy.mockRestore();
    }
    expect(logs.some(entry => entry.workspaceSessionId === 'workspace_b')).toBe(true);
    expect(
      logs.some(
        entry =>
          typeof entry.event === 'string' && entry.event.startsWith('cloud_agent_next_hosted_')
      )
    ).toBe(false);
  });

  it('mints and commits a fresh authorization when the delegation expired', async () => {
    await preflightRuntimeAuthorizationRecovery('workspace_a', {
      env: authEnv({ state: 'expired', id: 'authorization-1' }),
      userId: 'user_abc',
      authToken: currentAuthToken,
    });

    expect(recoverExpiredRuntimeAuthorization).toHaveBeenCalledWith({
      ownerId: 'user_abc',
      expectedOldId: 'authorization-1',
      runtimeAuthorizationSeal: 'runtime-seal',
      runtimeToken: 'runtime-token',
      runtimeTokens: {
        'kilo-api': 'runtime-token',
        'kilo-gateway': 'gateway-runtime-token',
        'session-ingest': 'ingest-runtime-token',
      },
    });
  });

  it('maps a retryable secret-read failure to SERVICE_UNAVAILABLE', async () => {
    const env = authEnv({ state: 'expired', id: 'authorization-1' });
    env.NEXTAUTH_SECRET = {
      get: async () => {
        throw new SecretUnavailableError('unavailable');
      },
    } as unknown as Env['NEXTAUTH_SECRET'];

    await expect(
      preflightRuntimeAuthorizationRecovery('workspace_a', {
        env,
        userId: 'user_abc',
        authToken: currentAuthToken,
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(recoverExpiredRuntimeAuthorization).not.toHaveBeenCalled();
  });

  it('maps an unavailable recovery to SERVICE_UNAVAILABLE', async () => {
    recoverExpiredRuntimeAuthorization.mockResolvedValue({ status: 'unavailable' });

    await expect(
      preflightRuntimeAuthorizationRecovery('workspace_a', {
        env: authEnv({ state: 'expired', id: 'authorization-1' }),
        userId: 'user_abc',
        authToken: currentAuthToken,
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('maps a non-retryable secret-read failure to INTERNAL_SERVER_ERROR', async () => {
    const env = authEnv({ state: 'expired', id: 'authorization-1' });
    env.NEXTAUTH_SECRET = {
      get: async () => {
        throw new SecretUnavailableError('denied');
      },
    } as unknown as Env['NEXTAUTH_SECRET'];

    await expect(
      preflightRuntimeAuthorizationRecovery('workspace_a', {
        env,
        userId: 'user_abc',
        authToken: currentAuthToken,
      })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(recoverExpiredRuntimeAuthorization).not.toHaveBeenCalled();
  });

  it('maps a denied recovery to FORBIDDEN', async () => {
    recoverExpiredRuntimeAuthorization.mockResolvedValue({ status: 'denied' });

    await expect(
      preflightRuntimeAuthorizationRecovery('workspace_a', {
        env: authEnv({ state: 'expired', id: 'authorization-1' }),
        userId: 'user_abc',
        authToken: currentAuthToken,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('maps a busy or retry recovery to CONFLICT', async () => {
    recoverExpiredRuntimeAuthorization.mockResolvedValue({ status: 'busy' });

    await expect(
      preflightRuntimeAuthorizationRecovery('workspace_a', {
        env: authEnv({ state: 'expired', id: 'authorization-1' }),
        userId: 'user_abc',
        authToken: currentAuthToken,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('rejects a non-workspace ID before reading runtime authorization', async () => {
    const env = authEnv({ state: 'active' });
    const getSession = vi.spyOn(env.SANDBOX_SESSION, 'get');

    await expect(
      preflightRuntimeAuthorizationRecovery('agent_existing', {
        env,
        userId: 'user_abc',
        authToken: currentAuthToken,
      })
    ).rejects.toBeInstanceOf(TRPCError);

    expect(getSession).not.toHaveBeenCalled();
  });

  it('reuses prefetched metadata instead of refetching when recovering expired authorization', async () => {
    const prefetchedMetadata = {
      ...metadata,
      identity: { ...metadata.identity, sessionId: 'workspace_a' },
    } as SessionMetadata;

    await preflightRuntimeAuthorizationRecovery('workspace_a', {
      env: authEnv({ state: 'expired', id: 'authorization-1' }),
      userId: 'user_abc',
      authToken: currentAuthToken,
      prefetchedMetadata,
    });

    expect(fetchSessionMetadata).not.toHaveBeenCalled();
    expect(recoverExpiredRuntimeAuthorization).toHaveBeenCalled();
  });

  it('rejects prefetched metadata with a mismatched identity before reading runtime authorization', async () => {
    const env = authEnv({ state: 'active' });
    const getSession = vi.spyOn(env.SANDBOX_SESSION, 'get');

    await expect(
      preflightRuntimeAuthorizationRecovery('workspace_existing', {
        env,
        userId: 'user_abc',
        authToken: currentAuthToken,
        prefetchedMetadata: metadata,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(fetchSessionMetadata).not.toHaveBeenCalled();
    expect(getSession).not.toHaveBeenCalled();
  });
});
