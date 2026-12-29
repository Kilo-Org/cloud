import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNCONFIRMED_MESSAGE_SEND_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';
import type { ControlPlaneSendResult } from '../control-plane/session/session-do.js';
import type { ControlPlanePromptPayload } from '../shared/control-plane-protocol.js';
import { createDOReplayBudget } from '../utils/do-replay-budget.js';
import { runWithTraceContext } from '../trace.js';
import { sendSessionDO, type SessionSendEnv } from './session-send-rpc.js';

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

function setupEnv(
  envExtras: Partial<Pick<SessionSendEnv, 'ENVIRONMENT' | 'DEV_FAULT_SESSION_SEND_RESET'>>,
  sends: Array<(intent: ControlPlanePromptPayload) => Promise<ControlPlaneSendResult>>
) {
  const id = {};
  const idFromName = vi.fn(() => id);
  const stubs = sends.map(send => ({ send: vi.fn(send) }));
  const get = vi.fn();
  for (const stub of stubs) get.mockReturnValueOnce(stub);
  const env = {
    SANDBOX_SESSION: { idFromName, get },
    ...envExtras,
  } as unknown as SessionSendEnv;
  const send = (budget = createDOReplayBudget()) =>
    sendSessionDO(env, 'user-1', sessionId, intent, budget);
  return { stubs, idFromName, id, get, send };
}

function setup(
  ...sends: Array<(intent: ControlPlanePromptPayload) => Promise<ControlPlaneSendResult>>
) {
  return setupEnv({}, sends);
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

  it('forwards the ambient request trace context beside the intent', async () => {
    const traceparent = `00-${'4'.repeat(32)}-${'5'.repeat(16)}-01`;
    const { send, stubs } = setup(async () => ({ type: 'ok' }));
    await runWithTraceContext(
      { traceparent, tracestate: 'kilo=test', traceId: '4'.repeat(32) },
      () => send()
    );
    expect(stubs[0]?.send).toHaveBeenCalledWith(intent, {
      traceparent,
      tracestate: 'kilo=test',
    });
  });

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

  it.each(['queue-full', 'session-not-found'] as const)(
    'returns a definite %s refusal from the replay unchanged',
    async refusal => {
      const { send } = setup(
        async () => {
          throw reset;
        },
        async () => ({ type: refusal })
      );
      const pending = send();
      await vi.advanceTimersByTimeAsync(25);
      await expect(pending).resolves.toEqual({ type: refusal });
      expect(logFields).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'recovered' }));
    }
  );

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

describe('development-only reset seam', () => {
  const ok = async () => ({ type: 'ok' as const });

  it('is inert outside development', async () => {
    const { send, get, stubs } = setupEnv(
      { ENVIRONMENT: 'production', DEV_FAULT_SESSION_SEND_RESET: 'twice' },
      [ok, ok]
    );
    await expect(send()).resolves.toEqual({ type: 'ok' });
    expect(get).toHaveBeenCalledTimes(1);
    expect(stubs[0]?.send).toHaveBeenCalledTimes(1);
    expect(logFields).not.toHaveBeenCalled();
  });

  it('raises the reset after the first send so the replay returns the stored result', async () => {
    const { send, get, stubs } = setupEnv(
      { ENVIRONMENT: 'development', DEV_FAULT_SESSION_SEND_RESET: 'once' },
      [ok, ok]
    );
    const pending = send();
    await vi.advanceTimersByTimeAsync(25);
    await expect(pending).resolves.toEqual({ type: 'ok' });
    expect(get).toHaveBeenCalledTimes(2);
    for (const stub of stubs) expect(stub.send).toHaveBeenCalledTimes(1);
    expect(logFields).toHaveBeenCalledWith({
      event: 'session_send_rpc_replay',
      rpcMethod: 'send',
      cfKind: 'code_updated_reset',
      outcome: 'recovered',
      addedWaitMs: 25,
    });
  });

  it('raises the reset after the replay too, so the caller answers the retryable refusal', async () => {
    const { send, get } = setupEnv(
      { ENVIRONMENT: 'development', DEV_FAULT_SESSION_SEND_RESET: 'twice' },
      [ok, ok]
    );
    const pending = expect(send()).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: UNCONFIRMED_MESSAGE_SEND_MESSAGE,
      cause: { error: 'SERVICE_UNAVAILABLE', retryable: true },
    });
    await vi.advanceTimersByTimeAsync(25);
    await pending;
    expect(get).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
