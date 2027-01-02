import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionStubEnv } from '../sandbox-session/session-stub.js';
import { createDOReplayBudget } from '../utils/do-replay-budget.js';
import { readSessionDO } from './session-read-rpc.js';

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
const storageStartupReset = new Error(
  'Internal error while starting up Durable Object storage caused object to be reset; reference = example'
);
const storageInternalReset = new Error(
  'Internal error in Durable Object storage caused object to be reset'
);
const storageWriteReset = new Error(
  'Internal error in Durable Object storage write caused object to be reset; reference = example'
);
const storageDeleteAllReset = new Error(
  'Internal error in Durable Object storage deleteAll() caused object to be reset; reference = example'
);
const networkLost = new Error('Network connection lost.');

function setup(...reads: Array<() => Promise<null>>) {
  const id = {};
  const idFromName = vi.fn(() => id);
  const stubs = reads.map(getMetadata => ({ getMetadata: vi.fn(getMetadata) }));
  const get = vi.fn();
  for (const stub of stubs) get.mockReturnValueOnce(stub);
  const env = { SANDBOX_SESSION: { idFromName, get } } as unknown as SessionStubEnv;
  const read = (budget = createDOReplayBudget()) =>
    readSessionDO(
      env,
      'user-1',
      sessionId,
      'getMetadata',
      async stub => stub.getMetadata(),
      budget
    );
  return { stubs, idFromName, id, get, read };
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

describe('scoped session read', () => {
  it.each([
    [internal, 'internal_error'],
    [reset, 'code_updated_reset'],
    [storageStartupReset, 'storage_internal_reset'],
    [storageInternalReset, 'storage_internal_reset'],
    [storageWriteReset, 'storage_internal_reset'],
    [storageDeleteAllReset, 'storage_internal_reset'],
    [networkLost, 'network_lost'],
  ] as const)('recovers with a fresh stub for the same object: %s', async (error, cfKind) => {
    const { read, get, id, idFromName, stubs } = setup(
      async () => {
        throw error;
      },
      async () => null
    );
    const pending = read();
    await vi.advanceTimersByTimeAsync(24);
    expect(get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBeNull();
    expect(idFromName).toHaveBeenNthCalledWith(1, `user-1:${sessionId}`);
    expect(idFromName).toHaveBeenNthCalledWith(2, `user-1:${sessionId}`);
    expect(get.mock.calls).toEqual(Array(2).fill([id, { retry: { maxRetries: 0 } }]));
    for (const stub of stubs) expect(stub.getMetadata).toHaveBeenCalledTimes(1);
    expect(logFields).toHaveBeenCalledWith({
      event: 'session_read_rpc_replay',
      rpcMethod: 'getMetadata',
      cfKind,
      outcome: 'recovered',
      addedWaitMs: 25,
    });
    expect(info).toHaveBeenCalledTimes(1);
  });

  it.each([
    new Error('application failure'),
    new Error('internal error'),
    Object.assign(new Error('unclassified reset'), { durableObjectReset: true, retryable: true }),
    Object.assign(new Error(internal.message), { remote: true, retryable: true }),
    Object.assign(new Error(internal.message), { overloaded: true, retryable: true }),
    Object.assign(new Error(networkLost.message), { remote: true, retryable: true }),
    Object.assign(new Error(networkLost.message), { overloaded: true, retryable: true }),
    new Error('Network connection lost'),
    new Error('Network connection lost. Retry later.'),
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
    new Error(
      'Internal error in Durable Object storage read caused object to be reset; reference = example'
    ),
    new Error('Internal error while starting up Durable Object storage'),
    new Error(
      'Internal error while starting up Durable Object storage caused object to be reset. Application note'
    ),
    new Error(
      'Internal error in Durable Object storage caused object to be reset. Application note'
    ),
    new Error(
      'Internal error in Durable Object storage write caused object to be reset; reference = '
    ),
    new Error(
      'Internal error in Durable Object storage deleteAll() caused object to be reset; reference = '
    ),
    new TypeError('The RPC receiver does not implement the method getMetadata'),
  ])('does not replay an excluded error: %s', async error => {
    const { read, get } = setup(async () => {
      throw error;
    });
    await expect(read()).rejects.toBe(error);
    expect(get).toHaveBeenCalledTimes(1);
    expect(logFields).not.toHaveBeenCalled();
  });

  it.each([
    [internal, 'internal_error'],
    [storageStartupReset, 'storage_internal_reset'],
    [networkLost, 'network_lost'],
  ] as const)(
    'returns a safe unavailable result after a second eligible error: %s',
    async (error, cfKind) => {
      vi.mocked(Math.random).mockReturnValue(0.999);
      const fail = async () => {
        throw error;
      };
      const { read, get } = setup(fail, fail);
      const response = expect(read()).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session metadata is temporarily unavailable',
      });
      await vi.advanceTimersByTimeAsync(98);
      expect(get).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2);
      await response;
      expect(get).toHaveBeenCalledTimes(2);
      expect(logFields).toHaveBeenCalledWith(
        expect.objectContaining({ cfKind, outcome: 'failed' })
      );
      expect(warn).toHaveBeenCalledTimes(1);
    }
  );

  it('charges jitter and the RPC against the same added-wait budget across dependent reads', async () => {
    const fail = async () => {
      throw internal;
    };
    const { read, get } = setup(
      fail,
      () => new Promise(resolve => setTimeout(() => resolve(null), 400)),
      fail,
      () => new Promise(() => {})
    );
    const budget = createDOReplayBudget();
    const first = read(budget);
    await vi.advanceTimersByTimeAsync(425);
    await expect(first).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    const second = expect(read(budget)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    await vi.advanceTimersByTimeAsync(50);
    await second;
    expect(get).toHaveBeenCalledTimes(4);
    expect(logFields).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: 'timed_out', addedWaitMs: 50 })
    );
  });

  it('does not start a replay after cancellation during jitter', async () => {
    const controller = new AbortController();
    const { read, get } = setup(async () => {
      throw reset;
    });
    const result = expect(read(createDOReplayBudget(controller.signal))).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    await vi.advanceTimersByTimeAsync(5);
    controller.abort();
    await result;
    await vi.advanceTimersByTimeAsync(500);
    expect(get).toHaveBeenCalledOnce();
    expect(logFields).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: 'cancelled', addedWaitMs: 5 })
    );
  });

  it('does not replay if an earlier deadline leaves no room for jitter', async () => {
    const { read, get } = setup(async () => {
      throw reset;
    });
    await expect(read(createDOReplayBudget(undefined, Date.now() + 20))).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(get).toHaveBeenCalledOnce();
    expect(logFields).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: 'timed_out', addedWaitMs: 0 })
    );
  });

  it('skips stub acquisition for an already aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    const { read, get, idFromName } = setup();

    await expect(read(createDOReplayBudget(controller.signal))).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(get).not.toHaveBeenCalled();
    expect(idFromName).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(logFields).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: 'cancelled', addedWaitMs: 0 })
    );
  });

  it('settles promptly when aborted mid-flight without replaying', async () => {
    const controller = new AbortController();
    const stalled = Promise.withResolvers<null>();
    const { read, get } = setup(() => stalled.promise);
    const pending = read(createDOReplayBudget(controller.signal));
    expect(get).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(1);

    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(get).toHaveBeenCalledOnce();
    expect(logFields).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: 'session_read_rpc_replay',
        rpcMethod: 'getMetadata',
        outcome: 'cancelled',
        addedWaitMs: 0,
      })
    );
    expect(vi.getTimerCount()).toBe(0);

    stalled.resolve(null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(get).toHaveBeenCalledOnce();
  });

  it('times out a stalled read at the default call deadline', async () => {
    const { read, get } = setup(() => new Promise<null>(() => {}));
    let settled = false;
    const pending = read();
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    const assertion = expect(pending).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    expect(settled).toBe(true);
    expect(get).toHaveBeenCalledOnce();
    expect(logFields).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: 'timed_out', addedWaitMs: 0 })
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('honors an earlier finite caller deadline for a stalled read', async () => {
    const { read, get } = setup(() => new Promise<null>(() => {}));
    let settled = false;
    const pending = read(createDOReplayBudget(undefined, Date.now() + 50));
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    const assertion = expect(pending).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    await vi.advanceTimersByTimeAsync(49);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    expect(get).toHaveBeenCalledOnce();
    expect(logFields).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: 'timed_out', addedWaitMs: 0 })
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('skips stub acquisition when the caller deadline has already elapsed', async () => {
    const { read, get } = setup(() => new Promise<null>(() => {}));
    await expect(read(createDOReplayBudget(undefined, Date.now() - 1))).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(get).not.toHaveBeenCalled();
    expect(logFields).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: 'timed_out', addedWaitMs: 0 })
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not replay when an abort reason resembles a transient Cloudflare error', async () => {
    const controller = new AbortController();
    const { read, get } = setup(() => new Promise<null>(() => {}));
    const budget = createDOReplayBudget(controller.signal);
    const replay = vi.spyOn(budget, 'replay');
    const pending = read(budget);
    controller.abort(reset);

    await expect(pending).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(get).toHaveBeenCalledOnce();
    expect(replay).not.toHaveBeenCalled();
    expect(logFields).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: 'cancelled', addedWaitMs: 0 })
    );
  });

  it('ignores a late rejection from a timed out read', async () => {
    const stalled = Promise.withResolvers<null>();
    const { read, get } = setup(() => stalled.promise);
    const pending = read();
    const assertion = expect(pending).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;

    stalled.reject(internal);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(get).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([Number.NaN, Number.NEGATIVE_INFINITY])(
    'propagates RangeError for an invalid caller deadline: %s',
    async callerDeadlineAt => {
      const controller = new AbortController();
      controller.abort();
      const { read, get } = setup();
      await expect(
        read(createDOReplayBudget(controller.signal, callerDeadlineAt))
      ).rejects.toBeInstanceOf(RangeError);
      expect(get).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    }
  );
});
