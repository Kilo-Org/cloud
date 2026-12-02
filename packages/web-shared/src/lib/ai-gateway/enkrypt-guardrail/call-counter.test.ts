import { setImmediate as flushPromises } from 'node:timers/promises';
import {
  countEnkryptCalls,
  createEnkryptCallRateLimiter,
  createEnkryptCallRecorder,
  ENKRYPT_CALL_COUNT_TTL_SECONDS,
  ENKRYPT_CALL_RATE_REFRESH_MS,
  ENKRYPT_CALL_COUNT_WINDOW_MINUTES,
  getEnkryptCallCounts,
  recordEnkryptCalls,
  type EnkryptCallCountStore,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/call-counter';
import {
  getDeferredRedisClient,
  getRedisClient,
  type RedisClient,
} from '@kilocode/web-shared/lib/redis';
import { enkryptCallsMinuteRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { Redis } from '@upstash/redis';

jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: jest.fn(),
  getDeferredRedisClient: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/utils.server'),
  warnExceptInTest: jest.fn(),
}));

beforeEach(() => {
  jest.mocked(getDeferredRedisClient).mockReset();
  jest.mocked(getRedisClient).mockReset();
  jest.mocked(warnExceptInTest).mockClear();
});

function memoryStore() {
  const counts = new Map<string, number>();
  const expiries = new Map<string, number>();
  let pipelines = 0;
  const store: EnkryptCallCountStore = {
    pipeline() {
      pipelines++;
      const commands: Array<() => void> = [];
      return {
        incrby(key: string, increment: number) {
          commands.push(() => counts.set(key, (counts.get(key) ?? 0) + increment));
        },
        expire(key: string, seconds: number) {
          commands.push(() => expiries.set(key, seconds));
        },
        async exec() {
          for (const command of commands) command();
        },
      };
    },
    async mget(keys: string[]) {
      return keys.map(key => (counts.has(key) ? String(counts.get(key)) : null));
    },
  };
  return { store, counts, expiries, pipelines: () => pipelines };
}

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 10, 20, 12, 30, 45);
const MINUTE_OF_NOW = Math.floor(NOW / MINUTE);
const DETECT_URL = 'https://api.enkryptai.com/guardrails/detect';

describe('Enkrypt call counter', () => {
  afterEach(() => jest.useRealTimers());

  it('adds counts to their minute buckets in one pipeline, with a TTL past the read window', async () => {
    expect(ENKRYPT_CALL_COUNT_TTL_SECONDS).toBeGreaterThan(
      ENKRYPT_CALL_COUNT_WINDOW_MINUTES * 60 + 60
    );
    const { store, counts, expiries, pipelines } = memoryStore();
    await recordEnkryptCalls(
      new Map([
        [MINUTE_OF_NOW, 2],
        [MINUTE_OF_NOW + 1, 1],
      ]),
      store
    );
    await recordEnkryptCalls(new Map([[MINUTE_OF_NOW, 3]]), store);

    expect(Object.fromEntries(counts)).toEqual({
      [`enkrypt:calls:v1:${MINUTE_OF_NOW}`]: 5,
      [`enkrypt:calls:v1:${MINUTE_OF_NOW + 1}`]: 1,
    });
    expect([...expiries.values()]).toEqual([
      ENKRYPT_CALL_COUNT_TTL_SECONDS,
      ENKRYPT_CALL_COUNT_TTL_SECONDS,
    ]);
    expect(pipelines()).toBe(2);
  });

  it('writes nothing without calls', async () => {
    const { store, pipelines } = memoryStore();
    await expect(recordEnkryptCalls(new Map(), store)).resolves.toBe(false);
    await expect(recordEnkryptCalls(new Map())).resolves.toBe(false);
    expect(pipelines()).toBe(0);
    expect(getDeferredRedisClient).not.toHaveBeenCalled();
  });

  it.each([
    ['fails', new Error('redis down'), 'failed; counts lost'],
    [
      'times out',
      new DOMException('The operation timed out.', 'TimeoutError'),
      'timed out; counts may be lost',
    ],
    [
      'is aborted',
      new DOMException('The operation was aborted.', 'AbortError'),
      'failed; counts lost',
    ],
  ])('never rejects when the write %s', async (_, error, category) => {
    const store: EnkryptCallCountStore = {
      pipeline: () => ({
        incrby: () => {},
        expire: () => {},
        exec: () => Promise.reject(error),
      }),
      mget: async () => [],
    };
    await expect(recordEnkryptCalls(new Map([[MINUTE_OF_NOW, 1]]), store)).resolves.toBe(false);
    const warning = `[enkrypt-guardrail] call count write ${category}`;
    expect(warnExceptInTest).toHaveBeenCalledWith(warning, { calls: 1 });
  });

  it('uses the deferred client and reports a failed credential read', async () => {
    const { store, pipelines } = memoryStore();
    const getter = jest.mocked(getDeferredRedisClient);
    getter
      .mockResolvedValueOnce(store as RedisClient)
      .mockRejectedValueOnce(new Error('token read failed'));
    const calls = new Map([[MINUTE_OF_NOW, 1]]);

    await expect(recordEnkryptCalls(calls)).resolves.toBe(true);
    await expect(recordEnkryptCalls(calls)).resolves.toBe(false);
    expect(pipelines()).toBe(1);
    expect(getter).toHaveBeenCalledTimes(2);
    expect(getRedisClient).not.toHaveBeenCalled();
  });

  it('writes calls as they start, batching those of a tick and those during a write', async () => {
    const { store, counts, pipelines } = memoryStore();
    const exec = Promise.withResolvers<void>();
    const pipeline = store.pipeline.bind(store);
    let held = true;
    store.pipeline = () => {
      const commands = pipeline();
      return {
        ...commands,
        exec: async () => {
          if (held) await exec.promise;
          return commands.exec();
        },
      };
    };
    const recorder = createEnkryptCallRecorder(store, { recorded: () => {} });

    const first = recorder.add(MINUTE_OF_NOW);
    expect(recorder.add(MINUTE_OF_NOW)).toBe(first);
    await flushPromises();
    expect(pipelines()).toBe(1);

    // Calls that start while the first write is in flight wait for the next one.
    const second = recorder.add(MINUTE_OF_NOW);
    expect(recorder.add(MINUTE_OF_NOW + 1)).toBe(second);
    await flushPromises();
    expect(pipelines()).toBe(1);

    held = false;
    exec.resolve();
    await Promise.all([first, second]);
    expect(pipelines()).toBe(2);
    expect(Object.fromEntries(counts)).toEqual({
      [`enkrypt:calls:v1:${MINUTE_OF_NOW}`]: 3,
      [`enkrypt:calls:v1:${MINUTE_OF_NOW + 1}`]: 1,
    });
  });

  it('counts each fetch in the minute it starts, and resolves once their writes settled', async () => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'] });
    const added: number[] = [];
    const write = Promise.withResolvers<void>();
    const recorder = {
      add: (minute: number) => {
        added.push(minute);
        return write.promise;
      },
    };
    const response = new Response('{}');
    const baseFetch = jest.fn(async () => response);
    const counter = countEnkryptCalls(baseFetch as unknown as typeof fetch, recorder);

    await expect(counter.written()).resolves.toBeUndefined();
    await expect(counter.fetch(DETECT_URL, { method: 'POST' })).resolves.toBe(response);
    jest.setSystemTime(NOW + MINUTE);
    await counter.fetch(DETECT_URL, { method: 'POST' });
    expect(baseFetch).toHaveBeenCalledTimes(2);
    expect(added).toEqual([MINUTE_OF_NOW, MINUTE_OF_NOW + 1]);

    let written = false;
    void counter.written().then(() => (written = true));
    await flushPromises();
    expect(written).toBe(false);
    write.resolve();
    await flushPromises();
    expect(written).toBe(true);
  });

  it('returns the complete minutes before the current one, oldest first, zero when empty', async () => {
    const { store } = memoryStore();
    await recordEnkryptCalls(
      new Map([
        [MINUTE_OF_NOW - 3, 4],
        [MINUTE_OF_NOW - 1, 1],
        [MINUTE_OF_NOW, 7],
      ]),
      store
    );

    const counts = await getEnkryptCallCounts(NOW, 4, store);
    const currentStart = MINUTE_OF_NOW * MINUTE;
    expect(counts.bucketStarts).toEqual([
      currentStart - 4 * MINUTE,
      currentStart - 3 * MINUTE,
      currentStart - 2 * MINUTE,
      currentStart - MINUTE,
    ]);
    expect(counts.calls).toEqual([0, 4, 0, 1]);
  });

  it('reads historical counts with the request client or propagates the error', async () => {
    const { store, counts } = memoryStore();
    counts.set(enkryptCallsMinuteRedisKey(MINUTE_OF_NOW - 1), 4);
    const error = new Error('token read failed');
    const getter = jest.mocked(getRedisClient);
    getter.mockResolvedValueOnce(store as RedisClient).mockRejectedValueOnce(error);

    await expect(getEnkryptCallCounts(NOW, 1)).resolves.toEqual({
      bucketStarts: [(MINUTE_OF_NOW - 1) * MINUTE],
      calls: [4],
    });
    await expect(getEnkryptCallCounts(NOW, 1)).rejects.toBe(error);
    expect(getDeferredRedisClient).not.toHaveBeenCalled();
  });
});

describe('Enkrypt call rate limiter', () => {
  function rateStore(values: Record<string, string | null> = {}) {
    const get = jest.fn(async (key: string) => values[key] ?? null);
    return { store: { get }, get, values };
  }

  it('admits calls up to the limit within a minute, counting its own', async () => {
    let now = NOW;
    const { store } = rateStore();
    const limiter = createEnkryptCallRateLimiter(store, () => now);

    expect([1, 2, 3].map(() => limiter.tryAcquire(2))).toEqual([true, true, false]);
    await flushPromises();
    now += 1_000;
    expect(limiter.tryAcquire(2)).toBe(false);
  });

  it('adds the shared count of the minute, read in the background from Redis', async () => {
    let now = NOW;
    const key = enkryptCallsMinuteRedisKey(Math.floor(NOW / MINUTE));
    const { store, get, values } = rateStore({ [key]: '8' });
    const limiter = createEnkryptCallRateLimiter(store, () => now);

    // The first decision does not wait for the read.
    expect(limiter.tryAcquire(10)).toBe(true);
    await flushPromises();
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(key);

    // 8 shared calls, which do not yet include this instance's flushed call, plus its own one.
    expect(limiter.tryAcquire(10)).toBe(true);
    expect(limiter.tryAcquire(10)).toBe(false);
    expect(get).toHaveBeenCalledTimes(1);

    // Once this instance's calls are written, a later read counts them only once.
    limiter.recorded(new Map([[Math.floor(NOW / MINUTE), 2]]));
    values[key] = '10';
    now += ENKRYPT_CALL_RATE_REFRESH_MS;
    limiter.tryAcquire(20);
    await flushPromises();
    expect(get).toHaveBeenCalledTimes(2);
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(() => limiter.tryAcquire(20))).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      false,
    ]);
  });

  it('refreshes lazily and keeps the last count after a Redis getter timeout', async () => {
    let now = NOW;
    const key = enkryptCallsMinuteRedisKey(MINUTE_OF_NOW);
    const { store, get, values } = rateStore({ [key]: '8' });
    const client = store as unknown as RedisClient;
    const read = Promise.withResolvers<RedisClient>();
    const getter = jest.mocked(getRedisClient);
    getter
      .mockReturnValueOnce(read.promise)
      .mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))
      .mockResolvedValueOnce(client);
    const limiter = createEnkryptCallRateLimiter(undefined, () => now);

    expect(getter).not.toHaveBeenCalled();
    expect(limiter.tryAcquire(10)).toBe(true);
    await flushPromises();
    expect(getter).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
    expect(limiter.tryAcquire(10)).toBe(true);
    read.resolve(client);
    await flushPromises();
    expect(get).toHaveBeenCalledWith(key);
    expect(limiter.tryAcquire(10)).toBe(false);

    now += ENKRYPT_CALL_RATE_REFRESH_MS;
    expect(limiter.tryAcquire(10)).toBe(false);
    await flushPromises();
    expect(warnExceptInTest).toHaveBeenCalledWith(
      '[enkrypt-guardrail] call rate count read timed out; using the last count'
    );
    expect(get).toHaveBeenCalledTimes(1);
    expect(limiter.tryAcquire(10)).toBe(false);

    values[key] = null;
    now += ENKRYPT_CALL_RATE_REFRESH_MS;
    expect(limiter.tryAcquire(10)).toBe(false);
    await flushPromises();
    expect(get).toHaveBeenCalledTimes(2);
    expect(limiter.tryAcquire(10)).toBe(true);
  });

  it('keeps counting its own calls that a read does not include yet', async () => {
    let now = NOW;
    const { store, get } = rateStore();
    const limiter = createEnkryptCallRateLimiter(store, () => now);

    expect(limiter.tryAcquire(1)).toBe(true);
    await flushPromises();
    now += ENKRYPT_CALL_RATE_REFRESH_MS;
    // The call's count is not written yet, so the shared count read now does not include it.
    expect(limiter.tryAcquire(1)).toBe(false);
    await flushPromises();
    expect(get).toHaveBeenCalledTimes(2);

    expect(limiter.tryAcquire(1)).toBe(false);
  });

  it('ignores written calls of an earlier minute', async () => {
    let now = NOW;
    const { store } = rateStore();
    const limiter = createEnkryptCallRateLimiter(store, () => now);
    limiter.tryAcquire(2);
    now += MINUTE;
    limiter.tryAcquire(2);
    limiter.recorded(new Map([[Math.floor(NOW / MINUTE), 1]]));
    now += ENKRYPT_CALL_RATE_REFRESH_MS;
    limiter.tryAcquire(2);
    await flushPromises();

    expect(limiter.tryAcquire(2)).toBe(false);
  });

  it('starts every minute afresh', async () => {
    let now = NOW;
    const key = enkryptCallsMinuteRedisKey(Math.floor(NOW / MINUTE));
    const { store, get } = rateStore({ [key]: '100' });
    const limiter = createEnkryptCallRateLimiter(store, () => now);
    limiter.tryAcquire(5);
    await flushPromises();
    expect(limiter.tryAcquire(5)).toBe(false);

    now += MINUTE;
    expect(limiter.tryAcquire(5)).toBe(true);
    await flushPromises();
    expect(get).toHaveBeenLastCalledWith(enkryptCallsMinuteRedisKey(Math.floor(now / MINUTE)));
  });

  it('keeps admitting by its own count when Redis fails', async () => {
    const store = {
      get: jest.fn(async () => {
        throw new Error('redis down');
      }),
    };
    const limiter = createEnkryptCallRateLimiter(store, () => NOW);

    expect(limiter.tryAcquire(2)).toBe(true);
    await flushPromises();
    expect(limiter.tryAcquire(2)).toBe(true);
    expect(limiter.tryAcquire(2)).toBe(false);
  });

  it('ignores a read that finishes after its minute ended', async () => {
    let now = NOW;
    const key = enkryptCallsMinuteRedisKey(Math.floor(NOW / MINUTE));
    let resolve: (value: string) => void = () => {};
    const store = {
      get: jest.fn(
        (requested: string) =>
          new Promise<string | null>(done => {
            if (requested === key) resolve = done;
            else done(null);
          })
      ),
    };
    const limiter = createEnkryptCallRateLimiter(store, () => now);
    limiter.tryAcquire(5);
    now += MINUTE;
    resolve('100');
    await flushPromises();

    expect(limiter.tryAcquire(5)).toBe(true);
  });
});

it('does not include the malformed Redis URL in refresh or write warnings', async () => {
  const url = 'not-a-redis-url/fixture-token';
  const buildClient = async () => new Redis({ url, token: 'fixture-redis-token' });
  jest.mocked(getRedisClient).mockImplementationOnce(buildClient);
  jest.mocked(getDeferredRedisClient).mockImplementationOnce(buildClient);
  const limiter = createEnkryptCallRateLimiter(undefined, () => NOW);
  const counter = countEnkryptCalls(
    async () => new Response(),
    createEnkryptCallRecorder(undefined, limiter)
  );

  expect(limiter.tryAcquire(2)).toBe(true);
  await flushPromises();
  await counter.fetch(DETECT_URL);
  await counter.written();

  expect(jest.mocked(warnExceptInTest).mock.calls).toEqual([
    ['[enkrypt-guardrail] call rate count read failed; using the last count'],
    ['[enkrypt-guardrail] call count write failed; counts lost', { calls: 1 }],
  ]);
});

describe('Enkrypt call recorder and rate limiter', () => {
  it('tells the limiter about calls only once their counts are written', async () => {
    const limiter = { recorded: jest.fn() };
    const { store } = memoryStore();
    const recorder = createEnkryptCallRecorder(store, limiter);
    void recorder.add(MINUTE_OF_NOW);
    await recorder.add(MINUTE_OF_NOW);
    expect(limiter.recorded).toHaveBeenCalledWith(new Map([[MINUTE_OF_NOW, 2]]));

    let down = true;
    const flaky: EnkryptCallCountStore = {
      ...store,
      pipeline: () => {
        const commands = store.pipeline();
        return {
          ...commands,
          exec: () => (down ? Promise.reject(new Error('redis down')) : commands.exec()),
        };
      },
    };
    const flakyRecorder = createEnkryptCallRecorder(flaky, limiter);
    await expect(flakyRecorder.add(MINUTE_OF_NOW)).resolves.toBeUndefined();
    expect(limiter.recorded).toHaveBeenCalledTimes(1);

    // A failed write does not hold back the next one.
    down = false;
    await flakyRecorder.add(MINUTE_OF_NOW);
    expect(limiter.recorded).toHaveBeenLastCalledWith(new Map([[MINUTE_OF_NOW, 1]]));
  });

  it('keeps writing after a write rejects unexpectedly', async () => {
    const { store, counts } = memoryStore();
    const recorded = jest.fn().mockImplementationOnce(() => {
      throw new Error('unexpected');
    });
    const recorder = createEnkryptCallRecorder(store, { recorded });

    await expect(recorder.add(MINUTE_OF_NOW)).resolves.toBeUndefined();
    await recorder.add(MINUTE_OF_NOW);
    expect(recorded).toHaveBeenCalledTimes(2);
    expect(counts.get(enkryptCallsMinuteRedisKey(MINUTE_OF_NOW))).toBe(2);
  });
});
