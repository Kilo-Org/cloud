import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ControlPlanePromptPayload } from '../shared/control-plane-protocol.js';
import type { SessionStubEnv } from '../sandbox-session/session-stub.js';
import { createDOReplayBudget } from '../utils/do-replay-budget.js';
import { sendSessionDO, UNCONFIRMED_MESSAGE_SEND_MESSAGE } from './session-send-rpc.js';

const { logFields, info, warn } = vi.hoisted(() => ({
  logFields: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('../logger.js', () => ({
  logger: { warn: vi.fn(), withFields: logFields.mockReturnValue({ info, warn }) },
}));

const sessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
const internal = new Error('internal error; reference = example');
const reset = new Error('Durable Object reset because its code was updated.');
const intent = {
  messageId: 'msg_fixture_send_1',
  turn: { type: 'prompt', prompt: 'follow up' },
  agent: { mode: 'code', model: 'test/model' },
} as unknown as ControlPlanePromptPayload;

function setup(...sends: Array<(intent: ControlPlanePromptPayload) => Promise<{ type: 'ok' }>>) {
  const id = {};
  const idFromName = vi.fn(() => id);
  const stubs = sends.map(send => ({ send: vi.fn(send) }));
  const get = vi.fn();
  for (const stub of stubs) get.mockReturnValueOnce(stub);
  const env = { SANDBOX_SESSION: { idFromName, get } } as unknown as SessionStubEnv;
  const send = (budget = createDOReplayBudget()) =>
    sendSessionDO(env, 'user-1', sessionId, intent, budget);
  return { stubs, idFromName, id, get, send };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('scoped session send', () => {
  it.each([internal, reset])(
    'replays the same intent on a fresh stub after a confirmed platform failure',
    async error => {
      const { send, get, id, idFromName, stubs } = setup(
        async () => {
          throw error;
        },
        async () => ({ type: 'ok' })
      );
      const pending = send();
      await vi.advanceTimersByTimeAsync(24);
      expect(get).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual({ type: 'ok' });
      expect(idFromName).toHaveBeenNthCalledWith(1, `user-1:${sessionId}`);
      expect(idFromName).toHaveBeenNthCalledWith(2, `user-1:${sessionId}`);
      expect(get.mock.calls).toEqual(Array(2).fill([id]));
      for (const stub of stubs) expect(stub.send).toHaveBeenCalledTimes(1);
      expect(stubs[0]?.send.mock.calls[0]?.[0]).toBe(intent);
      expect(stubs[1]?.send.mock.calls[0]?.[0]).toBe(intent);
      expect(logFields).toHaveBeenCalledWith({
        event: 'session_send_rpc_replay',
        rpcMethod: 'send',
        cfKind: error === internal ? 'internal_error' : 'code_updated_reset',
        outcome: 'recovered',
        addedWaitMs: 25,
      });
      expect(info).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    new Error('application failure'),
    new Error('internal error'),
    new Error('Response lost after admission'),
    Object.assign(new Error('Response lost after admission'), { retryable: true }),
    Object.assign(new Error('unclassified reset'), { durableObjectReset: true, retryable: true }),
    Object.assign(new Error(internal.message), { remote: true, retryable: true }),
    Object.assign(new Error(internal.message), { overloaded: true, retryable: true }),
    Object.assign(new Error('Durable Object exceeded its CPU time limit and was reset.'), {
      retryable: true,
    }),
    new Error("Durable Object's isolate exceeded its memory limit and was reset."),
    Object.assign(
      new Error(
        'Durable Object storage operation exceeded timeout which caused object to be reset.'
      ),
      { retryable: true }
    ),
    new TypeError('The RPC receiver does not implement the method send'),
  ])('does not replay an excluded error: %s', async error => {
    const { send, get } = setup(async () => {
      throw error;
    });
    await expect(send()).rejects.toBe(error);
    expect(get).toHaveBeenCalledTimes(1);
    expect(logFields).not.toHaveBeenCalled();
  });

  it('answers a retryable refusal, not an internal error, after a second failure', async () => {
    vi.mocked(Math.random).mockReturnValue(0.999);
    const fail = async () => {
      throw reset;
    };
    const { send, get, stubs } = setup(fail, fail);
    const response = expect(send()).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: UNCONFIRMED_MESSAGE_SEND_MESSAGE,
      cause: { error: 'SERVICE_UNAVAILABLE', retryable: true },
    });
    await vi.advanceTimersByTimeAsync(100);
    await response;
    expect(get).toHaveBeenCalledTimes(2);
    for (const stub of stubs) expect(stub.send.mock.calls[0]?.[0]).toBe(intent);
    expect(logFields).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed' }));
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('does not start a replay after cancellation during jitter', async () => {
    const controller = new AbortController();
    const { send, get } = setup(async () => {
      throw reset;
    });
    const pending = expect(send(createDOReplayBudget(controller.signal))).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    await vi.advanceTimersByTimeAsync(5);
    controller.abort();
    await pending;
    await vi.advanceTimersByTimeAsync(500);
    expect(get).toHaveBeenCalledOnce();
    expect(logFields).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: 'cancelled', addedWaitMs: 5 })
    );
  });
});
