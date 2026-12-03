import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseSessionMetadata } from '../../persistence/session-metadata.js';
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
const fail =
  (error: Error): MetadataRead =>
  async () => {
    throw error;
  };
const succeed = async () => metadata;
const slowReplay = () =>
  new Promise<typeof metadata>(resolve => setTimeout(() => resolve(metadata), 430));

function fixture(firstReplay: MetadataRead, prepared: boolean) {
  const send = vi.fn().mockResolvedValue({ type: 'ok' });
  const getMessageResult = vi.fn().mockResolvedValue({ type: 'message-not-found' });
  const makeStub = (read: MetadataRead = succeed) => ({
    getMetadata: vi.fn(read),
    getMessageResult,
    send,
  });
  const first = makeStub(fail(reset));
  const replay = makeStub(firstReplay);
  const second = makeStub(fail(internal));
  const secondReplay = makeStub();
  const id = {};
  const idFromName = vi.fn(() => id);
  const get = vi
    .fn((_id: object, _options?: DurableObjectNamespaceGetDurableObjectOptions) => makeStub())
    .mockReturnValueOnce(first)
    .mockReturnValueOnce(replay);
  if (prepared) get.mockReturnValueOnce(makeStub());
  get.mockReturnValueOnce(second).mockReturnValueOnce(secondReplay);
  const caller = app.createCaller({
    env: { SANDBOX_SESSION: { idFromName, get } },
    request: new Request('https://worker.test/trpc'),
    userId,
    authToken: 'fixture-token',
  } as unknown as TRPCContext);
  return {
    caller,
    first,
    replay,
    second,
    secondReplay,
    send,
    getMessageResult,
    get,
    id,
    idFromName,
  };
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
      const scopedCalls = f.get.mock.calls.filter(args => args.length === 2);
      expect(scopedCalls).toEqual(Array(4).fill([f.id, { retry: { maxRetries: 0 } }]));
      expect(f.idFromName.mock.calls).toEqual(
        Array(f.get.mock.calls.length).fill([`${userId}:${cloudAgentSessionId}`])
      );
      expect(f.getMessageResult).toHaveBeenCalledTimes(prepared ? 1 : 0);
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
      expect(f.get.mock.calls.filter(args => args.length === 2)).toHaveLength(3);
      expect(f.secondReplay.getMetadata).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
    });
  }
);
