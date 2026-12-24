import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWithInitialAdmissionReplay,
  INITIAL_ADMISSION_RPC_TIMEOUT_MS,
} from './initial-admission-rpc.js';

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

  it('rejects an already aborted signal without dispatching the admission RPC', async () => {
    const { getStub, createSessionWithInitialAdmission } = setup(async () => ack);
    const controller = new AbortController();
    const reason = new DOMException('client disconnected', 'AbortError');
    controller.abort(reason);
    const attempt = createWithInitialAdmissionReplay(getStub, input, controller.signal);
    const error = await attempt.catch(caught => caught);
    expect(error).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Initial session admission could not be confirmed',
      cause: { error: 'SERVICE_UNAVAILABLE', retryable: false, cause: reason },
    });
    expect(createSessionWithInitialAdmission).not.toHaveBeenCalled();
    expect(logFields).toHaveBeenCalledWith({
      event: 'initial_admission_rpc',
      cfKind: undefined,
      outcome: 'cancelled',
    });
    expect(warn).toHaveBeenCalledOnce();
  });

  it('unwinds a stalled admission RPC when the caller aborts mid-flight', async () => {
    let dispatched = false;
    const { getStub, createSessionWithInitialAdmission } = setup(() => {
      dispatched = true;
      return new Promise(() => {});
    });
    const controller = new AbortController();
    const reason = new DOMException('client disconnected', 'AbortError');
    const attempt = createWithInitialAdmissionReplay(getStub, input, controller.signal);
    const pending = attempt.catch(error => error);
    const settled = vi.fn();
    void pending.then(settled);
    expect(dispatched).toBe(true);
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledOnce();
    await expect(pending).resolves.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Initial session admission could not be confirmed',
      cause: { error: 'SERVICE_UNAVAILABLE', retryable: false, cause: reason },
    });
    expect(createSessionWithInitialAdmission).toHaveBeenCalledOnce();
    expect(logFields).toHaveBeenCalledWith({
      event: 'initial_admission_rpc',
      cfKind: undefined,
      outcome: 'cancelled',
    });
    expect(warn).toHaveBeenCalledOnce();
  });

  it('rejects a stalled admission RPC at the default deadline without replay', async () => {
    const { getStub, createSessionWithInitialAdmission } = setup(() => new Promise(() => {}));
    const pending = createWithInitialAdmissionReplay(getStub, input).catch(error => error);
    const settled = vi.fn();
    void pending.then(settled);
    await vi.advanceTimersByTimeAsync(INITIAL_ADMISSION_RPC_TIMEOUT_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledOnce();
    const error = await pending;
    expect(error).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Initial session admission could not be confirmed',
    });
    expect(error.cause.cause).toMatchObject({ name: 'TimeoutError' });
    expect(createSessionWithInitialAdmission).toHaveBeenCalledOnce();
    expect(logFields).toHaveBeenCalledWith({
      event: 'initial_admission_rpc',
      cfKind: undefined,
      outcome: 'timed_out',
    });
    expect(warn).toHaveBeenCalledOnce();
  });

  it('bounds a replay triggered by a late transient error by the initial call deadline', async () => {
    const { getStub, createSessionWithInitialAdmission } = setup(
      async () => {
        throw storageReset;
      },
      () => new Promise(() => {})
    );
    const attempt = createWithInitialAdmissionReplay(
      getStub,
      input,
      undefined,
      undefined,
      undefined,
      50
    );
    const pending = attempt.catch(error => error);
    const settled = vi.fn();
    void pending.then(settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(createSessionWithInitialAdmission).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(25);
    expect(createSessionWithInitialAdmission).toHaveBeenCalledTimes(2);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25);
    expect(settled).toHaveBeenCalledOnce();
    const error = await pending;
    expect(error).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Initial session admission could not be confirmed',
    });
    expect(error.cause.cause).toMatchObject({ name: 'TimeoutError' });
    expect(logFields).toHaveBeenCalledWith({
      event: 'initial_admission_rpc',
      cfKind: 'storage_internal_reset',
      addedWaitMs: 50,
      outcome: 'timed_out',
    });
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects invalid timeout override %s before dispatching',
    async timeoutMs => {
      const { getStub, createSessionWithInitialAdmission } = setup(async () => ack);
      await expect(
        createWithInitialAdmissionReplay(getStub, input, undefined, undefined, undefined, timeoutMs)
      ).rejects.toBeInstanceOf(RangeError);
      expect(createSessionWithInitialAdmission).not.toHaveBeenCalled();
      expect(logFields).not.toHaveBeenCalled();
    }
  );
});
