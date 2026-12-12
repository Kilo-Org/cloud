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

type MetadataRead = () => Promise<typeof metadata>;
const fail = (error: Error) => async (): Promise<never> => {
  throw error;
};
const succeed = async () => metadata;
const slowReplay = () =>
  new Promise<typeof metadata>(resolve => setTimeout(() => resolve(metadata), 430));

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

    it('recovers each failed preflight read on a fresh stub before admitting the prompt', async () => {
      const f = fixture(succeed, prepared);
      const result = call(f.caller).then(
        value => ({ value }),
        (error: unknown) => ({ error })
      );
      await vi.runAllTimersAsync();
      expect(await result).toMatchObject({ value: { messageId, delivery: 'queued' } });
      for (const stub of [f.first, f.replay, f.second, f.secondReplay]) {
        expect(stub.getMetadata).toHaveBeenCalledOnce();
      }
      f.expectScopedAcquisitions(prepared ? 6 : 5);
      expect(f.result.getMessageResult).toHaveBeenCalledTimes(prepared ? 1 : 0);
      expect(f.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId }));
    });

    it('shares the remaining budget and returns 503 before admitting any prompt', async () => {
      const f = fixture(slowReplay, prepared);
      const startedAt = Date.now();
      const pending = call(f.caller).catch((error: unknown) => ({
        error,
        addedWaitMs: Date.now() - startedAt,
      }));
      await vi.advanceTimersByTimeAsync(454);
      expect(f.second.getMetadata).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await vi.runAllTimersAsync();
      expect(await pending).toMatchObject({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Session metadata is temporarily unavailable',
        },
        addedWaitMs: 455,
      });
      for (const stub of [f.first, f.replay, f.second])
        expect(stub.getMetadata).toHaveBeenCalledOnce();
      f.expectScopedAcquisitions(prepared ? 4 : 3);
      expect(f.secondReplay.getMetadata).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
    });
  }
);

function preparedAdmissionFixture(firstAdmissionRead: MetadataRead, replayRead?: MetadataRead) {
  const f = createRouteFixture();
  const metadataRead = f.makeStub();
  const messageResult = f.makeStub();
  const modelPreflight = f.makeStub();
  const admission = f.makeStub(firstAdmissionRead);
  const admissionReplay = f.makeStub(replayRead);
  f.get
    .mockReturnValueOnce(metadataRead)
    .mockReturnValueOnce(messageResult)
    .mockReturnValueOnce(modelPreflight)
    .mockReturnValueOnce(admission)
    .mockReturnValueOnce(admissionReplay);
  return { ...f, metadataRead, messageResult, modelPreflight, admission, admissionReplay };
}

describe('prepared admission metadata replay', () => {
  it('reads the stored initial turn again after a confirmed read fault', async () => {
    const f = preparedAdmissionFixture(fail(internal));
    const result = f.caller
      .initiateFromKilocodeSessionV2({ cloudAgentSessionId })
      .catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ messageId, delivery: 'queued' });
    expect(f.admission.getMetadata).toHaveBeenCalledOnce();
    expect(f.admissionReplay.getMetadata).toHaveBeenCalledOnce();
    f.expectScopedAcquisitions(5);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId }));
  });

  it('returns the typed retryable failure when the admission read keeps failing', async () => {
    const f = preparedAdmissionFixture(fail(internal), fail(internal));
    const result = f.caller
      .initiateFromKilocodeSessionV2({ cloudAgentSessionId })
      .catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session metadata is temporarily unavailable',
    });
    expect(f.admissionReplay.getMetadata).toHaveBeenCalledOnce();
    f.expectScopedAcquisitions(5);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('does not replay an application failure in the admission read', async () => {
    const error = new Error('application failure');
    const f = preparedAdmissionFixture(fail(error));
    const result = f.caller
      .initiateFromKilocodeSessionV2({ cloudAgentSessionId })
      .catch((cause: unknown) => cause);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', cause: error });
    f.expectScopedAcquisitions(4);
    expect(f.admissionReplay.getMetadata).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });
});

describe.each(['send', 'sendMessageV2'] as const)('%s admission metadata replay', method => {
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

  function admissionFixture(admission: MetadataRead, admissionReplay: MetadataRead = succeed) {
    const f = createRouteFixture();
    const runtime = f.makeStub();
    const model = f.makeStub();
    const first = f.makeStub(admission);
    const replayed = f.makeStub(admissionReplay);
    f.get
      .mockReturnValueOnce(runtime)
      .mockReturnValueOnce(model)
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(replayed);
    return { ...f, runtime, model, first, replayed };
  }

  it('replays a confirmed transient admission read once on a fresh stub', async () => {
    const f = admissionFixture(fail(internal));
    const result = call(f.caller).then(
      value => ({ value }),
      (error: unknown) => ({ error })
    );
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ value: { messageId, delivery: 'queued' } });
    for (const stub of [f.runtime, f.model, f.first, f.replayed]) {
      expect(stub.getMetadata).toHaveBeenCalledOnce();
    }
    f.expectScopedAcquisitions(4);
    expect(f.get).toHaveBeenCalledTimes(5);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId }));
  });

  it('answers the typed retryable 503 when the admission read replay fails', async () => {
    const f = admissionFixture(fail(internal), fail(internal));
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
    f.expectScopedAcquisitions(4);
    expect(f.get).toHaveBeenCalledTimes(4);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('answers 500 for an application error on the admission read', async () => {
    const applicationError = new Error('application failure');
    const f = admissionFixture(fail(applicationError));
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
    f.expectScopedAcquisitions(3);
    expect(f.get).toHaveBeenCalledTimes(3);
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
