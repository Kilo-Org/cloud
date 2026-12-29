import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ControlPlaneSessionCreateResult } from '../control-plane/session/session-do.js';
import { runWithTraceContext } from '../trace.js';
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

function setup(...admissions: Array<() => Promise<ControlPlaneSessionCreateResult>>) {
  const createSessionWithInitialAdmission = vi.fn<() => Promise<ControlPlaneSessionCreateResult>>();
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
  it('forwards the ambient callback trace context with the grouped input', async () => {
    const traceparent = `00-${'4'.repeat(32)}-${'5'.repeat(16)}-01`;
    const { getStub, createSessionWithInitialAdmission } = setup(async () => ack);
    await runWithTraceContext(
      { traceparent, tracestate: 'kilo=test', traceId: '4'.repeat(32) },
      () => createWithInitialAdmissionReplay(getStub, input)
    );
    expect(createSessionWithInitialAdmission).toHaveBeenCalledWith(input, undefined, undefined, {
      traceparent,
      tracestate: 'kilo=test',
    });
  });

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

  it('allows a full session creation replay to exceed the standard read budget', async () => {
    const { getStub, createSessionWithInitialAdmission } = setup(
      async () => {
        throw storageReset;
      },
      () => new Promise(resolve => setTimeout(() => resolve(ack), 600))
    );
    const pending = createWithInitialAdmissionReplay(getStub, input);
    await vi.advanceTimersByTimeAsync(25);
    expect(createSessionWithInitialAdmission).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(600);
    await expect(pending).resolves.toEqual(ack);
    expect(logFields).toHaveBeenLastCalledWith(
      expect.objectContaining({ addedWaitMs: 625, outcome: 'recovered' })
    );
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
});

describe('initial admission call bounds', () => {
  const unconfirmed = {
    code: 'SERVICE_UNAVAILABLE',
    message: 'Initial session admission could not be confirmed',
    cause: expect.objectContaining({ retryable: false }),
  };

  it('does not acquire a stub or dispatch when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('request already cancelled'));
    const { getStub, createSessionWithInitialAdmission } = setup(async () => ack);
    const acquireStub = vi.fn(getStub);

    await expect(
      createWithInitialAdmissionReplay(acquireStub, input, controller.signal)
    ).rejects.toMatchObject(unconfirmed);

    expect(acquireStub).not.toHaveBeenCalled();
    expect(createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns unconfirmed promptly on a mid-flight abort and does not replay', async () => {
    const controller = new AbortController();
    const dispatched = Promise.withResolvers<void>();
    const hung = Promise.withResolvers<ControlPlaneSessionCreateResult>();
    const createSessionWithInitialAdmission = vi.fn<() => Promise<ControlPlaneSessionCreateResult>>(
      () => {
        dispatched.resolve();
        return hung.promise;
      }
    );
    const getStub = () => ({ createSessionWithInitialAdmission });
    const outcome = createWithInitialAdmissionReplay(getStub, input, controller.signal).then(
      value => ({ status: 'fulfilled' as const, value }),
      error => ({ status: 'rejected' as const, error })
    );

    await dispatched.promise;
    controller.abort(new Error('client disconnected'));

    await expect(outcome).resolves.toMatchObject({ status: 'rejected', error: unconfirmed });
    expect(createSessionWithInitialAdmission).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(createSessionWithInitialAdmission).toHaveBeenCalledOnce();

    hung.resolve(ack);
    await Promise.resolve();
  });

  it('bounds a hung first call without a signal and ignores a late success', async () => {
    const hung = Promise.withResolvers<ControlPlaneSessionCreateResult>();
    const { getStub, createSessionWithInitialAdmission } = setup(() => hung.promise);
    let settled = false;
    const outcome = createWithInitialAdmissionReplay(getStub, input).then(
      value => {
        settled = true;
        return { status: 'fulfilled' as const, value };
      },
      error => {
        settled = true;
        return { status: 'rejected' as const, error };
      }
    );

    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBe(false);
    expect(createSessionWithInitialAdmission).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(1);
    await expect(outcome).resolves.toMatchObject({ status: 'rejected', error: unconfirmed });
    expect(createSessionWithInitialAdmission).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(createSessionWithInitialAdmission).toHaveBeenCalledOnce();

    hung.resolve(ack);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(createSessionWithInitialAdmission).toHaveBeenCalledOnce();
  });

  it('ignores a late rejection after the first-call deadline', async () => {
    const hung = Promise.withResolvers<ControlPlaneSessionCreateResult>();
    const { getStub, createSessionWithInitialAdmission } = setup(() => hung.promise);
    const outcome = createWithInitialAdmissionReplay(getStub, input).then(
      value => ({ status: 'fulfilled' as const, value }),
      error => ({ status: 'rejected' as const, error })
    );

    await vi.advanceTimersByTimeAsync(30_000);
    await expect(outcome).resolves.toMatchObject({ status: 'rejected', error: unconfirmed });

    hung.reject(storageReset);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(createSessionWithInitialAdmission).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels a dispatched replay and leaks no timer or abort listener', async () => {
    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
    const replayDispatched = Promise.withResolvers<void>();
    const hungReplay = Promise.withResolvers<ControlPlaneSessionCreateResult>();
    const createSessionWithInitialAdmission = vi
      .fn<() => Promise<ControlPlaneSessionCreateResult>>()
      .mockImplementationOnce(async () => {
        throw storageReset;
      })
      .mockImplementationOnce(() => {
        replayDispatched.resolve();
        return hungReplay.promise;
      });
    const getStub = () => ({ createSessionWithInitialAdmission });
    const outcome = createWithInitialAdmissionReplay(getStub, input, controller.signal).then(
      value => ({ status: 'fulfilled' as const, value }),
      error => ({ status: 'rejected' as const, error })
    );

    await vi.advanceTimersByTimeAsync(25);
    await replayDispatched.promise;
    expect(createSessionWithInitialAdmission).toHaveBeenCalledTimes(2);

    controller.abort(new Error('caller cancelled during replay'));

    await expect(outcome).resolves.toMatchObject({ status: 'rejected', error: unconfirmed });
    expect(createSessionWithInitialAdmission).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(removeListener).toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(createSessionWithInitialAdmission).toHaveBeenCalledTimes(2);
    hungReplay.resolve(ack);
    await Promise.resolve();
  });

  it('clears the first-call deadline timer and abort listener after success', async () => {
    const controller = new AbortController();
    const addListener = vi.spyOn(controller.signal, 'addEventListener');
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
    const { getStub } = setup(async () => ack);

    await expect(
      createWithInitialAdmissionReplay(getStub, input, controller.signal)
    ).resolves.toEqual(ack);

    expect(vi.getTimerCount()).toBe(0);
    const abortListener = addListener.mock.calls.find(([type]) => type === 'abort')?.[1];
    expect(abortListener).toEqual(expect.any(Function));
    expect(removeListener).toHaveBeenCalledWith('abort', abortListener);
  });
});
