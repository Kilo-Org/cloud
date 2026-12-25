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
