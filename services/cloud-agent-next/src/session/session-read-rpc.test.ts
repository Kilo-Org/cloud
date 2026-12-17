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
});
