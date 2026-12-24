import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWithInitialAdmissionReplay } from './initial-admission-rpc.js';

const { logFields, info, warn } = vi.hoisted(() => ({
  logFields: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('../logger.js', () => ({
  logger: { withFields: logFields.mockReturnValue({ info, warn }) },
}));

type AdmissionInput = Parameters<typeof createWithInitialAdmissionReplay>[1];
const input = {} as AdmissionInput;
const ack = {
  success: true,
  outcome: 'queued',
  messageId: 'message-1',
  compatibilityDelivery: 'queued',
} as const;
const storageReset = new Error(
  'Internal error while starting up Durable Object storage caused object to be reset; reference = example'
);

async function flushMicrotasks() {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

function setup(...admissions: Array<() => Promise<unknown>>) {
  const createSessionWithInitialAdmission = vi.fn();
  for (const admission of admissions) {
    createSessionWithInitialAdmission.mockImplementationOnce(admission);
  }
  return {
    createSessionWithInitialAdmission,
    getStub: () => ({ createSessionWithInitialAdmission }),
  };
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

describe('initial admission replay', () => {
  it('replays a confirmed storage internal reset once and returns the admitted result', async () => {
    const { getStub, createSessionWithInitialAdmission } = setup(
      async () => {
        throw storageReset;
      },
      async () => ack
    );
    const pending = createWithInitialAdmissionReplay(getStub, input);
    await vi.advanceTimersByTimeAsync(25);
    await expect(pending).resolves.toEqual(ack);
    expect(createSessionWithInitialAdmission).toHaveBeenCalledTimes(2);
    expect(logFields).toHaveBeenCalledWith({
      event: 'initial_admission_rpc',
      cfKind: 'storage_internal_reset',
      addedWaitMs: 25,
      outcome: 'recovered',
    });
    expect(info).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
  });

  it('answers the unconfirmed admission refusal when a storage internal reset persists', async () => {
    const fail = async () => {
      throw storageReset;
    };
    const { getStub, createSessionWithInitialAdmission } = setup(fail, fail);
    const pending = createWithInitialAdmissionReplay(getStub, input).catch(error => error);
    await vi.advanceTimersByTimeAsync(25);
    await expect(pending).resolves.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Initial session admission could not be confirmed',
    });
    expect(createSessionWithInitialAdmission).toHaveBeenCalledTimes(2);
    expect(logFields).toHaveBeenCalledWith({
      event: 'initial_admission_rpc',
      cfKind: 'storage_internal_reset',
      addedWaitMs: 25,
      outcome: 'failed',
    });
    expect(warn).toHaveBeenCalledOnce();
  });

  it('does not replay an incomplete storage startup reset', async () => {
    const incomplete = new Error('Internal error while starting up Durable Object storage');
    const { getStub, createSessionWithInitialAdmission } = setup(async () => {
      throw incomplete;
    });
    await expect(createWithInitialAdmissionReplay(getStub, input)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Initial session admission could not be confirmed',
    });
    expect(createSessionWithInitialAdmission).toHaveBeenCalledOnce();
    expect(logFields).toHaveBeenCalledWith({
      event: 'initial_admission_rpc',
      cfKind: undefined,
      outcome: 'not_replayed',
    });
    expect(warn).toHaveBeenCalledOnce();
  });

  it('does not start admission for an already aborted caller', async () => {
    const controller = new AbortController();
    controller.abort(new Error('client disconnected'));
    const createSessionWithInitialAdmission = vi.fn(async () => ack);
    const getStub = vi.fn(() => ({ createSessionWithInitialAdmission }));

    await expect(
      createWithInitialAdmissionReplay(getStub, input, controller.signal)
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Initial session admission could not be confirmed',
      cause: { error: 'SERVICE_UNAVAILABLE', retryable: false },
    });
    expect(getStub).not.toHaveBeenCalled();
    expect(createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(logFields).toHaveBeenCalledWith({
      event: 'initial_admission_rpc',
      cfKind: undefined,
      outcome: 'cancelled',
    });
    expect(warn).toHaveBeenCalledOnce();
  });

  it('rejects immediately when the caller aborts a pending admission', async () => {
    const controller = new AbortController();
    const stalled = Promise.withResolvers<never>();
    const { getStub, createSessionWithInitialAdmission } = setup(() => stalled.promise);
    const pending = createWithInitialAdmissionReplay(getStub, input, controller.signal).catch(
      error => error
    );
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    expect(createSessionWithInitialAdmission).toHaveBeenCalledOnce();

    controller.abort(new Error('client disconnected'));
    await flushMicrotasks();

    expect(settled).toBe(true);
    await expect(pending).resolves.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Initial session admission could not be confirmed',
      cause: { error: 'SERVICE_UNAVAILABLE', retryable: false },
    });
    expect(createSessionWithInitialAdmission).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(logFields).toHaveBeenCalledWith({
      event: 'initial_admission_rpc',
      cfKind: undefined,
      outcome: 'cancelled',
    });
    expect(warn).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(createSessionWithInitialAdmission).toHaveBeenCalledOnce();
    expect(logFields).toHaveBeenCalledTimes(1);
  });

  it('times out a stalled admission at the default deadline', async () => {
    const { getStub, createSessionWithInitialAdmission } = setup(() => new Promise(() => {}));
    const pending = createWithInitialAdmissionReplay(getStub, input).catch(error => error);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();

    expect(settled).toBe(true);
    const error = await pending;
    expect(error).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Initial session admission could not be confirmed',
      cause: { error: 'SERVICE_UNAVAILABLE', retryable: false },
    });
    const timeoutCause = (error as { cause?: { cause?: { name?: string } } }).cause?.cause;
    expect(timeoutCause?.name).toBe('TimeoutError');
    expect(createSessionWithInitialAdmission).toHaveBeenCalledOnce();
    expect(logFields).toHaveBeenCalledWith({
      event: 'initial_admission_rpc',
      cfKind: undefined,
      outcome: 'timed_out',
    });
    expect(warn).toHaveBeenCalledOnce();
  });

  it('caps a replay RPC at the overall admission deadline', async () => {
    const fail = async () => {
      throw storageReset;
    };
    const { getStub, createSessionWithInitialAdmission } = setup(fail, () => new Promise(() => {}));
    const timeoutMs = 200;
    const pending = createWithInitialAdmissionReplay(
      getStub,
      input,
      undefined,
      undefined,
      undefined,
      timeoutMs
    ).catch(error => error);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(25);
    expect(createSessionWithInitialAdmission).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(timeoutMs - 25 - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();

    expect(settled).toBe(true);
    await expect(pending).resolves.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Initial session admission could not be confirmed',
      cause: { error: 'SERVICE_UNAVAILABLE', retryable: false },
    });
    expect(createSessionWithInitialAdmission).toHaveBeenCalledTimes(2);
    expect(logFields).toHaveBeenLastCalledWith({
      event: 'initial_admission_rpc',
      cfKind: 'storage_internal_reset',
      addedWaitMs: 200,
      outcome: 'timed_out',
    });
    expect(warn).toHaveBeenCalledOnce();
  });

  it('cancels a replay when the caller aborts during its jitter wait', async () => {
    const controller = new AbortController();
    const fail = async () => {
      throw storageReset;
    };
    const { getStub, createSessionWithInitialAdmission } = setup(fail, async () => ack);
    const pending = createWithInitialAdmissionReplay(getStub, input, controller.signal).catch(
      error => error
    );
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(5);
    controller.abort(new Error('client disconnected'));
    await flushMicrotasks();

    expect(settled).toBe(true);
    await expect(pending).resolves.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Initial session admission could not be confirmed',
      cause: { error: 'SERVICE_UNAVAILABLE', retryable: false },
    });
    expect(createSessionWithInitialAdmission).toHaveBeenCalledOnce();
    expect(logFields).toHaveBeenLastCalledWith({
      event: 'initial_admission_rpc',
      cfKind: 'storage_internal_reset',
      addedWaitMs: 5,
      outcome: 'cancelled',
    });
    expect(warn).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(500);
    expect(createSessionWithInitialAdmission).toHaveBeenCalledOnce();
  });
});
