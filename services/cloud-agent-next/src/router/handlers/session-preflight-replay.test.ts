import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseSessionMetadata } from '../../persistence/session-metadata.js';
import type { MessageResultRPCResponse } from '../../session/message-result.js';
import { createMessageId } from '../../shared/message-id.js';
import type { TRPCContext } from '../../types.js';
import { router } from '../auth.js';
import { createSessionExecutionV2Handlers } from './session-execution.js';
import { createSessionSendHandlers } from './session-send.js';

vi.mock('../../session-access.js', () => ({
  requireCurrentSessionAccess: vi.fn().mockResolvedValue({ organizationId: null }),
}));
vi.mock('../../model-validation.js', () => ({
  assertKiloModelAvailable: vi.fn().mockResolvedValue(undefined),
}));

const app = router({ ...createSessionSendHandlers(), ...createSessionExecutionV2Handlers() });
const cloudAgentSessionId = 'workspace_12345678-1234-4234-8234-123456789012';
const messageId = createMessageId(1);
const userId = 'user-1';
const prompt = 'Example prompt';
const reset = new Error('Durable Object reset because its code was updated.');
const internal = new Error('internal error; reference = example');
const metadata = parseSessionMetadata({
  metadataSchemaVersion: 2,
  identity: { sessionId: cloudAgentSessionId, userId, createdOnPlatform: 'cloud-agent-web' },
  auth: { kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
  lifecycle: { version: 1, timestamp: 1 },
  agent: { mode: 'code', model: 'test/model' },
  initialMessage: { id: messageId, turn: { type: 'prompt', prompt } },
});

type MetadataRead = () => Promise<typeof metadata | null>;
const fail = (error: Error) => async (): Promise<never> => {
  throw error;
};
const succeed = async () => metadata;
const slowReplay = () =>
  new Promise<typeof metadata>(resolve => setTimeout(() => resolve(metadata), 430));
const overBudgetReplay = () =>
  new Promise<typeof metadata>(resolve => setTimeout(() => resolve(metadata), 480));

function createRouteFixture() {
  const send = vi.fn().mockResolvedValue({ type: 'ok' });
  const makeStub = (read: MetadataRead = succeed) => ({
    getMetadata: vi.fn(read),
    getMessageResult: vi
      .fn<(id: string) => Promise<MessageResultRPCResponse>>()
      .mockResolvedValue({ type: 'message-not-found' }),
    send,
  });
  const id = {};
  const idFromName = vi.fn(() => id);
  const get = vi.fn((_id: object, _options?: DurableObjectNamespaceGetDurableObjectOptions) =>
    makeStub()
  );
  const caller = app.createCaller({
    env: { SANDBOX_SESSION: { idFromName, get } },
    request: new Request('https://worker.test/trpc'),
    userId,
    authToken: 'fixture-token',
  } as unknown as TRPCContext);
  function expectScopedAcquisitions(count: number) {
    const scopedCalls = get.mock.calls.filter(args => args.length === 2);
    expect(scopedCalls).toEqual(Array(count).fill([id, { retry: { maxRetries: 0 } }]));
    expect(idFromName.mock.calls).toEqual(
      Array(get.mock.calls.length).fill([`${userId}:${cloudAgentSessionId}`])
    );
  }
  return { caller, makeStub, send, get, expectScopedAcquisitions };
}

function fixture(firstReplay: MetadataRead, prepared: boolean) {
  const f = createRouteFixture();
  const first = f.makeStub(fail(reset));
  const replay = f.makeStub(firstReplay);
  const result = f.makeStub();
  const second = f.makeStub(fail(internal));
  const secondReplay = f.makeStub();
  f.get.mockReturnValueOnce(first).mockReturnValueOnce(replay);
  if (prepared) f.get.mockReturnValueOnce(result);
  f.get.mockReturnValueOnce(second).mockReturnValueOnce(secondReplay);
  return { ...f, first, replay, result, second, secondReplay };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each(['send', 'sendMessageV2', 'initiateFromKilocodeSessionV2'] as const)(
  '%s metadata replay',
  method => {
    const prepared = method === 'initiateFromKilocodeSessionV2';
    function call(caller: ReturnType<typeof app.createCaller>) {
      switch (method) {
        case 'send':
          return caller.send({ cloudAgentSessionId, message: { id: messageId, prompt } });
        case 'sendMessageV2':
          return caller.sendMessageV2({
            cloudAgentSessionId,
            messageId,
            prompt,
            mode: 'code',
            model: 'test/model',
          });
        case 'initiateFromKilocodeSessionV2':
          return caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId });
      }
    }

    it('recovers a failed metadata preflight read on a fresh stub and reuses it before admitting the prompt', async () => {
      const f = fixture(succeed, prepared);
      const result = call(f.caller).then(
        value => ({ value }),
        (error: unknown) => ({ error })
      );
      await vi.runAllTimersAsync();
      expect(await result).toMatchObject({ value: { messageId, delivery: 'queued' } });
      expect(f.first.getMetadata).toHaveBeenCalledOnce();
      expect(f.replay.getMetadata).toHaveBeenCalledOnce();
      expect(f.second.getMetadata).not.toHaveBeenCalled();
      expect(f.secondReplay.getMetadata).not.toHaveBeenCalled();
      if (prepared) {
        f.expectScopedAcquisitions(3);
        expect(f.get).toHaveBeenCalledTimes(4);
        expect(f.result.getMessageResult).toHaveBeenCalledTimes(1);
      } else {
        f.expectScopedAcquisitions(2);
        expect(f.get).toHaveBeenCalledTimes(3);
        expect(f.result.getMessageResult).not.toHaveBeenCalled();
      }
      expect(f.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId }));
    });

    it(
      prepared
        ? 'shares the remaining budget and returns 503 when the message-result replay exhausts it'
        : 'recovers a slow metadata replay within the budget before admitting the prompt',
      async () => {
        const f = fixture(slowReplay, prepared);
        if (prepared) f.result.getMessageResult.mockRejectedValue(reset);
        const startedAt = Date.now();
        const pending = call(f.caller).then(
          value => ({ value, addedWaitMs: Date.now() - startedAt }),
          (error: unknown) => ({ error, addedWaitMs: Date.now() - startedAt })
        );
        await vi.advanceTimersByTimeAsync(454);
        expect(f.second.getMetadata).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await vi.runAllTimersAsync();
        if (prepared) {
          expect(await pending).toMatchObject({
            error: {
              code: 'SERVICE_UNAVAILABLE',
              message: 'Message result is temporarily unavailable',
            },
            addedWaitMs: 455,
          });
          for (const stub of [f.first, f.replay]) expect(stub.getMetadata).toHaveBeenCalledOnce();
          expect(f.result.getMessageResult).toHaveBeenCalledOnce();
          expect(f.second.getMetadata).not.toHaveBeenCalled();
          expect(f.secondReplay.getMetadata).not.toHaveBeenCalled();
          f.expectScopedAcquisitions(3);
          expect(f.get).toHaveBeenCalledTimes(3);
          expect(f.send).not.toHaveBeenCalled();
        } else {
          expect(await pending).toMatchObject({
            value: { messageId, delivery: 'queued' },
            addedWaitMs: 455,
          });
          for (const stub of [f.first, f.replay]) expect(stub.getMetadata).toHaveBeenCalledOnce();
          expect(f.second.getMetadata).not.toHaveBeenCalled();
          expect(f.secondReplay.getMetadata).not.toHaveBeenCalled();
          f.expectScopedAcquisitions(2);
          expect(f.get).toHaveBeenCalledTimes(3);
          expect(f.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId }));
        }
      }
    );

    it('returns 503 when the metadata replay exceeds the shared budget', async () => {
      const f = fixture(overBudgetReplay, prepared);
      const startedAt = Date.now();
      const pending = call(f.caller).catch((error: unknown) => ({
        error,
        addedWaitMs: Date.now() - startedAt,
      }));
      await vi.advanceTimersByTimeAsync(474);
      expect(f.send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await vi.runAllTimersAsync();
      expect(await pending).toMatchObject({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Session metadata is temporarily unavailable',
        },
        addedWaitMs: 475,
      });
      expect(f.first.getMetadata).toHaveBeenCalledOnce();
      expect(f.replay.getMetadata).toHaveBeenCalledOnce();
      expect(f.result.getMessageResult).not.toHaveBeenCalled();
      expect(f.second.getMetadata).not.toHaveBeenCalled();
      expect(f.secondReplay.getMetadata).not.toHaveBeenCalled();
      f.expectScopedAcquisitions(2);
      expect(f.get).toHaveBeenCalledTimes(2);
      expect(f.send).not.toHaveBeenCalled();
    });
  }
);

function preparedInitiationFixture(firstRead: MetadataRead, replayRead: MetadataRead = succeed) {
  const f = createRouteFixture();
  const first = f.makeStub(firstRead);
  const replay = f.makeStub(replayRead);
  const messageResult = f.makeStub();
  const sendStub = f.makeStub();
  f.get
    .mockReturnValueOnce(first)
    .mockReturnValueOnce(replay)
    .mockReturnValueOnce(messageResult)
    .mockReturnValueOnce(sendStub);
  return { ...f, first, replay, messageResult, sendStub };
}

describe('prepared initiation metadata replay', () => {
  it('reads the session metadata once and replays a confirmed read fault on a fresh stub', async () => {
    const f = preparedInitiationFixture(fail(internal));
    const result = f.caller
      .initiateFromKilocodeSessionV2({ cloudAgentSessionId })
      .catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ messageId, delivery: 'queued' });
    expect(f.first.getMetadata).toHaveBeenCalledOnce();
    expect(f.replay.getMetadata).toHaveBeenCalledOnce();
    expect(f.messageResult.getMetadata).not.toHaveBeenCalled();
    expect(f.messageResult.getMessageResult).toHaveBeenCalledOnce();
    f.expectScopedAcquisitions(3);
    expect(f.get).toHaveBeenCalledTimes(4);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId }));
  });

  it('returns the typed retryable failure when the metadata read keeps failing', async () => {
    const f = preparedInitiationFixture(fail(internal), fail(internal));
    const result = f.caller
      .initiateFromKilocodeSessionV2({ cloudAgentSessionId })
      .catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session metadata is temporarily unavailable',
    });
    expect(f.first.getMetadata).toHaveBeenCalledOnce();
    expect(f.replay.getMetadata).toHaveBeenCalledOnce();
    f.expectScopedAcquisitions(2);
    expect(f.get).toHaveBeenCalledTimes(2);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('does not replay an application failure in the metadata read', async () => {
    const error = new Error('application failure');
    const f = preparedInitiationFixture(fail(error));
    const result = f.caller
      .initiateFromKilocodeSessionV2({ cloudAgentSessionId })
      .catch((cause: unknown) => cause);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', cause: error });
    expect(f.first.getMetadata).toHaveBeenCalledOnce();
    expect(f.replay.getMetadata).not.toHaveBeenCalled();
    f.expectScopedAcquisitions(1);
    expect(f.get).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('throws NOT_FOUND without refetching when the single metadata read returns null', async () => {
    const f = createRouteFixture();
    const empty = f.makeStub();
    empty.getMetadata.mockResolvedValue(null);
    f.get.mockReturnValueOnce(empty);

    await expect(
      f.caller.initiateFromKilocodeSessionV2({ cloudAgentSessionId })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Session not found' });

    expect(empty.getMetadata).toHaveBeenCalledOnce();
    f.expectScopedAcquisitions(1);
    expect(f.get).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
  });
});

describe.each(['send', 'sendMessageV2'] as const)('%s single metadata preflight', method => {
  function call(caller: ReturnType<typeof app.createCaller>) {
    switch (method) {
      case 'send':
        return caller.send({ cloudAgentSessionId, message: { id: messageId, prompt } });
      case 'sendMessageV2':
        return caller.sendMessageV2({
          cloudAgentSessionId,
          messageId,
          prompt,
          mode: 'code',
          model: 'test/model',
        });
    }
  }

  function metadataFixture(read: MetadataRead, replayRead: MetadataRead = succeed) {
    const f = createRouteFixture();
    const first = f.makeStub(read);
    const replayed = f.makeStub(replayRead);
    const sendStub = f.makeStub();
    f.get.mockReturnValueOnce(first).mockReturnValueOnce(replayed).mockReturnValueOnce(sendStub);
    return { ...f, first, replayed, sendStub };
  }

  it('replays a confirmed transient metadata read once on a fresh stub', async () => {
    const f = metadataFixture(fail(internal));
    const result = call(f.caller).then(
      value => ({ value }),
      (error: unknown) => ({ error })
    );
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ value: { messageId, delivery: 'queued' } });
    expect(f.first.getMetadata).toHaveBeenCalledOnce();
    expect(f.replayed.getMetadata).toHaveBeenCalledOnce();
    expect(f.sendStub.getMetadata).not.toHaveBeenCalled();
    f.expectScopedAcquisitions(2);
    expect(f.get).toHaveBeenCalledTimes(3);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId }));
  });

  it('answers the typed retryable 503 when the metadata read replay fails', async () => {
    const f = metadataFixture(fail(internal), fail(internal));
    const result = call(f.caller).then(
      value => ({ value }),
      (error: unknown) => ({ error })
    );
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({
      error: {
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session metadata is temporarily unavailable',
      },
    });
    expect(f.first.getMetadata).toHaveBeenCalledOnce();
    expect(f.replayed.getMetadata).toHaveBeenCalledOnce();
    expect(f.sendStub.getMetadata).not.toHaveBeenCalled();
    f.expectScopedAcquisitions(2);
    expect(f.get).toHaveBeenCalledTimes(2);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('answers 500 for an application error on the metadata read', async () => {
    const applicationError = new Error('application failure');
    const f = metadataFixture(fail(applicationError));
    const result = call(f.caller).then(
      value => ({ value }),
      (error: unknown) => ({ error })
    );
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({
      error: { code: 'INTERNAL_SERVER_ERROR', cause: applicationError },
    });
    expect(f.first.getMetadata).toHaveBeenCalledOnce();
    expect(f.replayed.getMetadata).not.toHaveBeenCalled();
    expect(f.sendStub.getMetadata).not.toHaveBeenCalled();
    f.expectScopedAcquisitions(1);
    expect(f.get).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
  });
});

describe('prepared initiation message result replay', () => {
  const alreadyAdmitted: MessageResultRPCResponse = {
    type: 'found',
    result: { cloudAgentSessionId, messageId, status: 'running', createdAt: 1 },
  };

  it.each([internal, reset])(
    'returns the existing acknowledgment after a confirmed read fault: %s',
    async error => {
      const f = createRouteFixture();
      const first = f.makeStub();
      const replay = f.makeStub();
      first.getMessageResult.mockRejectedValue(error);
      replay.getMessageResult.mockResolvedValue(alreadyAdmitted);
      f.get
        .mockReturnValueOnce(f.makeStub())
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(replay);
      const result = f.caller
        .initiateFromKilocodeSessionV2({ cloudAgentSessionId })
        .catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      expect(await result).toEqual({
        cloudAgentSessionId,
        messageId,
        executionId: messageId,
        status: 'started',
        delivery: 'sent',
        streamUrl: `/stream?cloudAgentSessionId=${cloudAgentSessionId}`,
      });
      f.expectScopedAcquisitions(3);
      expect(first.getMessageResult).toHaveBeenCalledExactlyOnceWith(messageId);
      expect(replay.getMessageResult).toHaveBeenCalledExactlyOnceWith(messageId);
      expect(f.get).toHaveBeenCalledTimes(3);
      expect(f.send).not.toHaveBeenCalled();
    }
  );

  it('returns a safe 503 when the result replay uses up the remaining metadata budget', async () => {
    const f = createRouteFixture();
    const first = f.makeStub();
    const replay = f.makeStub();
    first.getMessageResult.mockRejectedValue(reset);
    replay.getMessageResult.mockImplementation(
      () => new Promise(resolve => setTimeout(() => resolve(alreadyAdmitted), 600))
    );
    f.get
      .mockReturnValueOnce(f.makeStub(fail(internal)))
      .mockReturnValueOnce(
        f.makeStub(() => new Promise(resolve => setTimeout(() => resolve(metadata), 100)))
      )
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(replay);
    const startedAt = Date.now();
    const result = f.caller
      .initiateFromKilocodeSessionV2({ cloudAgentSessionId })
      .catch((error: unknown) => ({
        error,
        addedWaitMs: Date.now() - startedAt,
      }));
    await vi.advanceTimersByTimeAsync(150);
    expect(first.getMessageResult).toHaveBeenCalledExactlyOnceWith(messageId);
    expect(replay.getMessageResult).toHaveBeenCalledExactlyOnceWith(messageId);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({
      error: { code: 'SERVICE_UNAVAILABLE', message: 'Message result is temporarily unavailable' },
      addedWaitMs: 475,
    });
    f.expectScopedAcquisitions(4);
    expect(f.get).toHaveBeenCalledTimes(4);
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each([
    new Error('internal error'),
    Object.assign(new Error('unclassified reset'), { durableObjectReset: true, retryable: true }),
    Object.assign(new Error('application failure'), { retryable: true }),
    Object.assign(new Error(internal.message), { remote: true, retryable: true }),
    Object.assign(new Error(reset.message), { overloaded: true, retryable: true }),
    Object.assign(new Error('Durable Object exceeded its CPU time limit and was reset.'), {
      retryable: true,
    }),
    Object.assign(new Error("Durable Object's isolate exceeded its memory limit and was reset."), {
      retryable: true,
    }),
    Object.assign(
      new Error(
        'Durable Object storage operation exceeded timeout which caused object to be reset.'
      ),
      { retryable: true }
    ),
    new TypeError('The RPC receiver does not implement the method getMessageResult'),
  ])('does not replay excluded failures or admit another prompt: %s', async error => {
    const f = createRouteFixture();
    const first = f.makeStub();
    first.getMessageResult.mockRejectedValue(error);
    f.get.mockReturnValueOnce(f.makeStub()).mockReturnValueOnce(first);
    const result = f.caller
      .initiateFromKilocodeSessionV2({ cloudAgentSessionId })
      .catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', cause: error });
    f.expectScopedAcquisitions(2);
    expect(f.get).toHaveBeenCalledTimes(2);
    expect(first.getMessageResult).toHaveBeenCalledExactlyOnceWith(messageId);
    expect(f.send).not.toHaveBeenCalled();
  });
});
