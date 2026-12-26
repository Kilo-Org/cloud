import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

jest.mock('@kilocode/web-shared/lib/posthog', () => {
  const mockGetFeatureFlag = jest.fn();
  const mockGetFeatureFlagPayload = jest.fn();

  return {
    __esModule: true,
    default: jest.fn(() => ({
      getFeatureFlag: mockGetFeatureFlag,
      getFeatureFlagPayload: mockGetFeatureFlagPayload,
    })),
    mockGetFeatureFlag,
    mockGetFeatureFlagPayload,
  };
});

jest.mock('@sentry/nextjs', () => {
  const mockCaptureException = jest.fn();
  const mockStartSpan = jest.fn(async (_context: unknown, callback: () => Promise<unknown>) => {
    return await callback();
  });

  return {
    captureException: mockCaptureException,
    startSpan: mockStartSpan,
    mockCaptureException,
  };
});

jest.mock('@kilocode/web-shared/lib/redis', () => {
  const store = new Map<string, string>();
  const redisClient = {
    store,
    get: jest.fn(async (key: string): Promise<string | null> => store.get(key) ?? null),
    set: jest.fn(async (key: string, value: string): Promise<'OK'> => {
      store.set(key, value);
      return 'OK';
    }),
  };
  return {
    redisClient,
    getReplicaReadRedisClient: jest.fn(async () => redisClient),
    getDeferredRedisClient: jest.fn(async () => redisClient),
  };
});

jest.mock('@vercel/functions', () => ({
  waitUntil: jest.fn(),
}));

import { waitUntil } from '@vercel/functions';
import {
  isFeatureFlagEnabled,
  isFeatureFlagEnabledOrDevelopment,
  isReleaseToggleEnabled,
  readFeatureFlagPayload,
  readFeatureFlagValue,
  resetFeatureFlagCache,
} from '@kilocode/web-shared/lib/posthog-feature-flags';

const posthogMock: {
  mockGetFeatureFlag: jest.Mock;
  mockGetFeatureFlagPayload: jest.Mock;
} = jest.requireMock('@kilocode/web-shared/lib/posthog');

const sentryMock: {
  mockCaptureException: jest.Mock;
} = jest.requireMock('@sentry/nextjs');

const { mockGetFeatureFlag, mockGetFeatureFlagPayload } = posthogMock;
const { mockCaptureException } = sentryMock;

const redisMock: {
  redisClient: {
    store: Map<string, string>;
    get: jest.Mock;
    set: jest.Mock;
  };
  getReplicaReadRedisClient: jest.Mock;
  getDeferredRedisClient: jest.Mock;
} = jest.requireMock('@kilocode/web-shared/lib/redis');

const mockRedis = redisMock.redisClient;
const mockGetReplicaReadRedisClient = redisMock.getReplicaReadRedisClient;
const mockGetDeferredRedisClient = redisMock.getDeferredRedisClient;
const mockWaitUntil = jest.mocked(waitUntil);

const ambientRedisUrl = process.env.UPSTASH_REDIS_REST_URL;
const ambientKvRedisUrl = process.env.KV_REST_API_URL;

beforeEach(() => {
  jest.clearAllMocks();
  jest.useRealTimers();
  resetFeatureFlagCache();
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.KV_REST_API_URL;
  mockRedis.store.clear();
  mockRedis.get.mockReset();
  mockRedis.get.mockImplementation(async (key: string) => mockRedis.store.get(key) ?? null);
  mockRedis.set.mockReset();
  mockRedis.set.mockImplementation(async (key: string, value: string) => {
    mockRedis.store.set(key, value);
    return 'OK';
  });
  mockGetReplicaReadRedisClient.mockClear();
  mockGetDeferredRedisClient.mockClear();
});

afterEach(() => {
  if (ambientRedisUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
  else process.env.UPSTASH_REDIS_REST_URL = ambientRedisUrl;
  if (ambientKvRedisUrl === undefined) delete process.env.KV_REST_API_URL;
  else process.env.KV_REST_API_URL = ambientKvRedisUrl;
});

async function drainWaitUntil(): Promise<void> {
  for (const [task] of mockWaitUntil.mock.calls) {
    await Promise.resolve(task);
  }
  mockWaitUntil.mockClear();
}

test('an unavailable payload is distinct from an evaluated flag with no payload', async () => {
  mockGetFeatureFlagPayload.mockResolvedValueOnce(undefined).mockResolvedValueOnce(null);
  await expect(readFeatureFlagPayload('unavailable')).resolves.toEqual({ status: 'unavailable' });
  await expect(readFeatureFlagPayload('no-payload')).resolves.toEqual({
    status: 'ok',
    payload: null,
  });
});

describe('isFeatureFlagEnabledOrDevelopment', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('returns true without querying PostHog in development', async () => {
    const replacedEnv = jest.replaceProperty(process, 'env', {
      ...process.env,
      NODE_ENV: 'development',
    });

    try {
      await expect(
        isFeatureFlagEnabledOrDevelopment('cloud-agent-devcontainer', 'user-1')
      ).resolves.toBe(true);
      expect(mockGetFeatureFlag).not.toHaveBeenCalled();
    } finally {
      replacedEnv.restore();
    }
  });

  test('queries PostHog outside development', async () => {
    const replacedEnv = jest.replaceProperty(process, 'env', {
      ...process.env,
      NODE_ENV: 'production',
    });
    mockGetFeatureFlag.mockResolvedValueOnce(true);

    try {
      await expect(
        isFeatureFlagEnabledOrDevelopment('cloud-agent-devcontainer', 'user-2')
      ).resolves.toBe(true);
      expect(mockGetFeatureFlag).toHaveBeenCalledWith('cloud-agent-devcontainer', 'user-2', {
        personProperties: undefined,
      });
    } finally {
      replacedEnv.restore();
    }
  });
});

describe('isReleaseToggleEnabled', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('returns true only when PostHog flag value is boolean true', async () => {
    mockGetFeatureFlag.mockResolvedValueOnce(true);

    await expect(isReleaseToggleEnabled('kiloclaw', 'user-1')).resolves.toBe(true);
    expect(mockGetFeatureFlag).toHaveBeenCalledWith('kiloclaw', 'user-1', {
      personProperties: undefined,
    });
  });

  test('passes person properties to the SDK for targeted release toggles', async () => {
    mockGetFeatureFlag.mockResolvedValueOnce(true);
    await expect(
      isReleaseToggleEnabled('employee-feature', 'employee', { email: 'employee@kilocode.ai' })
    ).resolves.toBe(true);
    expect(mockGetFeatureFlag).toHaveBeenCalledWith('employee-feature', 'employee', {
      personProperties: { email: 'employee@kilocode.ai' },
    });
  });

  test('returns false when PostHog flag value is boolean false', async () => {
    mockGetFeatureFlag.mockResolvedValueOnce(false);

    await expect(isReleaseToggleEnabled('kiloclaw', 'user-2')).resolves.toBe(false);
  });

  test('returns false for multivariate string values', async () => {
    mockGetFeatureFlag.mockResolvedValueOnce('enabled-variant');

    await expect(isReleaseToggleEnabled('kiloclaw', 'user-3')).resolves.toBe(false);
  });

  test('returns false when PostHog throws', async () => {
    mockGetFeatureFlag.mockRejectedValueOnce(new Error('posthog failure'));

    await expect(isReleaseToggleEnabled('kiloclaw', 'user-4')).resolves.toBe(false);
    expect(mockCaptureException).toHaveBeenCalled();
  });
});

describe('shared flag cache', () => {
  test('reuses one resolved value for sequential reads inside the TTL', async () => {
    mockGetFeatureFlag.mockResolvedValue(true);

    await expect(isFeatureFlagEnabled('cached-flag', 'user-a')).resolves.toBe(true);
    await expect(isFeatureFlagEnabled('cached-flag', 'user-a')).resolves.toBe(true);
    await expect(isFeatureFlagEnabled('cached-flag', 'user-a')).resolves.toBe(true);

    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(1);
  });

  test('reads PostHog again once the cached value is older than the TTL', async () => {
    jest.useFakeTimers();
    mockGetFeatureFlag.mockResolvedValue(true);

    await isFeatureFlagEnabled('expiring-flag', 'user-b');
    jest.setSystemTime(Date.now() + 29_999);
    await isFeatureFlagEnabled('expiring-flag', 'user-b');
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(1);

    jest.setSystemTime(Date.now() + 1);
    await isFeatureFlagEnabled('expiring-flag', 'user-b');
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(2);
  });

  test('shares one read between concurrent callers of the same key', async () => {
    const read = Promise.withResolvers<unknown>();
    mockGetFeatureFlag.mockReturnValue(read.promise);

    const first = isFeatureFlagEnabled('deduped-flag', 'user-c');
    const second = isFeatureFlagEnabled('deduped-flag', 'user-c');
    read.resolve(true);

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(1);
  });

  test('keeps distinct ids and person properties in separate cache entries', async () => {
    mockGetFeatureFlag.mockResolvedValue(true);

    await isFeatureFlagEnabled('scoped-flag', 'user-d');
    await isFeatureFlagEnabled('scoped-flag', 'user-e');
    await isReleaseToggleEnabled('scoped-flag', 'user-d', { plan: 'team' });
    await isReleaseToggleEnabled('scoped-flag', 'user-d', { plan: 'enterprise' });

    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(4);
  });

  test('applies the caller default when PostHog does not answer within the deadline', async () => {
    jest.useFakeTimers();
    mockGetFeatureFlag.mockReturnValue(new Promise(() => {}));

    const read = isReleaseToggleEnabled('slow-flag', 'user-f');
    await jest.advanceTimersByTimeAsync(1_000);

    await expect(read).resolves.toBe(false);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('did not answer') }),
      expect.objectContaining({
        tags: { source: 'posthog_feature_flag_boolean_enabled' },
      })
    );
  });

  test('reports one deadline failure per window and reads again after it', async () => {
    jest.useFakeTimers();
    mockGetFeatureFlag.mockReturnValue(new Promise(() => {}));

    const first = isReleaseToggleEnabled('stalled-flag', 'user-g');
    await jest.advanceTimersByTimeAsync(1_000);
    await first;

    const second = isReleaseToggleEnabled('stalled-flag', 'user-g');
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(second).resolves.toBe(false);
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);

    jest.setSystemTime(Date.now() + 30_001);
    const third = isFeatureFlagEnabled('stalled-flag', 'user-g');
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(third).resolves.toBe(false);
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(2);
  });

  test('masks a key for the 10 s first-miss window instead of 30 s', async () => {
    jest.useFakeTimers();
    mockGetFeatureFlag.mockReturnValue(new Promise(() => {}));

    const first = isReleaseToggleEnabled('first-miss-flag', 'user-h');
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(first).resolves.toBe(false);
    const missedAt = Date.now();
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);

    jest.setSystemTime(missedAt + 9_999);
    await expect(isReleaseToggleEnabled('first-miss-flag', 'user-h')).resolves.toBe(false);
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(1);

    jest.setSystemTime(missedAt + 10_001);
    const afterWindow = isReleaseToggleEnabled('first-miss-flag', 'user-h');
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(afterWindow).resolves.toBe(false);
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(2);
  });

  test('opens the 30 s window after a second consecutive miss', async () => {
    jest.useFakeTimers();
    mockGetFeatureFlag.mockReturnValue(new Promise(() => {}));

    const first = isReleaseToggleEnabled('stalled-twice-flag', 'user-i');
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(first).resolves.toBe(false);
    const firstMissAt = Date.now();
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(1);

    // The read after the first window misses too, which opens the longer window.
    jest.setSystemTime(firstMissAt + 10_001);
    const second = isReleaseToggleEnabled('stalled-twice-flag', 'user-i');
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(second).resolves.toBe(false);
    const secondMissAt = Date.now();
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(2);

    jest.setSystemTime(secondMissAt + 29_000);
    await expect(isReleaseToggleEnabled('stalled-twice-flag', 'user-i')).resolves.toBe(false);
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(2);
    // The second miss falls inside the flag name's report window, so only the
    // first miss reported; the cache backoff still keeps the second miss.
    expect(mockCaptureException).toHaveBeenCalledTimes(1);

    jest.setSystemTime(secondMissAt + 30_001);
    const third = isReleaseToggleEnabled('stalled-twice-flag', 'user-i');
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(third).resolves.toBe(false);
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(3);
  });

  test('resets the miss count after a successful read', async () => {
    jest.useFakeTimers();
    mockGetFeatureFlag.mockReturnValue(new Promise(() => {}));

    const first = isReleaseToggleEnabled('recovering-flag', 'user-j');
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(first).resolves.toBe(false);
    const firstMissAt = Date.now();

    // The read after the first window succeeds, so the streak ends here.
    jest.setSystemTime(firstMissAt + 10_001);
    mockGetFeatureFlag.mockResolvedValueOnce(true);
    await expect(isReleaseToggleEnabled('recovering-flag', 'user-j')).resolves.toBe(true);
    const recoveredAt = Date.now();
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(2);

    // The resolved value serves its TTL, then the next read misses. That miss
    // starts a new streak, so it masks for 10 s rather than 30 s.
    jest.setSystemTime(recoveredAt + 30_001);
    const nextMiss = isReleaseToggleEnabled('recovering-flag', 'user-j');
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(nextMiss).resolves.toBe(false);
    const missedAt = Date.now();
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(3);

    jest.setSystemTime(missedAt + 9_999);
    await expect(isReleaseToggleEnabled('recovering-flag', 'user-j')).resolves.toBe(false);
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(3);

    jest.setSystemTime(missedAt + 10_001);
    const afterWindow = isReleaseToggleEnabled('recovering-flag', 'user-j');
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(afterWindow).resolves.toBe(false);
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(4);
  });

  test('evicts a settled key before the oldest in-flight read', async () => {
    const pinned = Promise.withResolvers<unknown>();
    mockGetFeatureFlag.mockReturnValueOnce(pinned.promise);
    mockGetFeatureFlag.mockResolvedValue(true);

    const pinnedFirst = isFeatureFlagEnabled('pinned-flag', 'user-pinned');
    for (let index = 0; index < 500; index++) {
      await isFeatureFlagEnabled('burst-flag', `user-${index}`);
    }

    const pinnedSecond = isFeatureFlagEnabled('pinned-flag', 'user-pinned');
    pinned.resolve(true);

    await expect(Promise.all([pinnedFirst, pinnedSecond])).resolves.toEqual([true, true]);
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(501);
  });

  test('evicts the least recently used key so the cache stays bounded', async () => {
    mockGetFeatureFlag.mockResolvedValue(true);

    for (let index = 0; index < 501; index++) {
      await isFeatureFlagEnabled('bounded-flag', `user-${index}`);
    }
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(501);

    await isFeatureFlagEnabled('bounded-flag', 'user-0');
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(502);
  });
});

describe('failure report throttle', () => {
  // These cases leave fake timers installed; the suite's afterAll hook needs
  // real ones to run its shutdown.
  afterEach(() => {
    jest.useRealTimers();
  });

  test('reports one failure for two distinct ids of the same flag in one window', async () => {
    jest.useFakeTimers();
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mockGetFeatureFlag.mockReturnValue(new Promise(() => {}));

      const first = isReleaseToggleEnabled('survey-credits', 'user-one');
      await jest.advanceTimersByTimeAsync(1_000);
      await expect(first).resolves.toBe(false);

      // A different distinct id is a different cache key, so it reads and misses
      // on its own, but it must not add a second report for the same flag name.
      const second = isReleaseToggleEnabled('survey-credits', 'user-two');
      await jest.advanceTimersByTimeAsync(1_000);
      await expect(second).resolves.toBe(false);

      expect(mockGetFeatureFlag).toHaveBeenCalledTimes(2);
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledWith(
        'Error checking boolean feature flag:',
        'survey-credits',
        expect.objectContaining({ message: expect.stringContaining('did not answer') })
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  test('reports each flag name independently', async () => {
    jest.useFakeTimers();
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mockGetFeatureFlag.mockReturnValue(new Promise(() => {}));

      const first = isReleaseToggleEnabled('survey-credits', 'user-one');
      await jest.advanceTimersByTimeAsync(1_000);
      await expect(first).resolves.toBe(false);

      const second = isReleaseToggleEnabled('cloud-data-export-ui', 'user-two');
      await jest.advanceTimersByTimeAsync(1_000);
      await expect(second).resolves.toBe(false);

      expect(mockGetFeatureFlag).toHaveBeenCalledTimes(2);
      expect(mockCaptureException).toHaveBeenCalledTimes(2);
      expect(consoleError).toHaveBeenCalledTimes(2);
      expect(consoleError).toHaveBeenNthCalledWith(
        2,
        'Error checking boolean feature flag:',
        'cloud-data-export-ui',
        expect.anything()
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  test('reports the same flag name again once its window has passed', async () => {
    jest.useFakeTimers();
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mockGetFeatureFlag.mockReturnValue(new Promise(() => {}));

      const first = isReleaseToggleEnabled('survey-credits', 'user-one');
      await jest.advanceTimersByTimeAsync(1_000);
      await expect(first).resolves.toBe(false);
      const firstReportedAt = Date.now();
      expect(mockCaptureException).toHaveBeenCalledTimes(1);

      jest.setSystemTime(firstReportedAt + 30_001);
      const afterWindow = isReleaseToggleEnabled('survey-credits', 'user-three');
      await jest.advanceTimersByTimeAsync(1_000);
      await expect(afterWindow).resolves.toBe(false);

      expect(mockCaptureException).toHaveBeenCalledTimes(2);
      expect(consoleError).toHaveBeenCalledTimes(2);
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe('shared Redis L2 flag cache', () => {
  beforeEach(() => {
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example.test';
  });

  test('serves a cached Redis value from a cold instance and preserves its readAt', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    mockGetFeatureFlag.mockResolvedValueOnce(true);

    await expect(isFeatureFlagEnabled('l2-flag', 'user-l2')).resolves.toBe(true);
    await drainWaitUntil();

    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(1);
    expect(mockRedis.set).toHaveBeenCalledWith(
      expect.stringMatching(/^posthog-feature-flag:v1:[0-9a-f]{64}$/),
      expect.any(String),
      { ex: 30 }
    );

    jest.setSystemTime(Date.now() + 20_000);
    resetFeatureFlagCache();
    mockGetFeatureFlag.mockClear();
    mockRedis.get.mockClear();
    mockRedis.set.mockClear();

    await expect(isFeatureFlagEnabled('l2-flag', 'user-l2')).resolves.toBe(true);
    expect(mockGetFeatureFlag).not.toHaveBeenCalled();
    expect(mockRedis.get).toHaveBeenCalledTimes(1);
    expect(mockRedis.set).not.toHaveBeenCalled();
    expect(mockWaitUntil).not.toHaveBeenCalled();

    // L1 reuses the original readAt, so it expires at readAt + 30 s, not now + 30 s.
    jest.setSystemTime(Date.now() + 9_999);
    await expect(isFeatureFlagEnabled('l2-flag', 'user-l2')).resolves.toBe(true);
    expect(mockGetFeatureFlag).not.toHaveBeenCalled();
    expect(mockRedis.get).toHaveBeenCalledTimes(1);

    jest.setSystemTime(Date.now() + 1);
    mockGetFeatureFlag.mockResolvedValueOnce(true);
    await expect(isFeatureFlagEnabled('l2-flag', 'user-l2')).resolves.toBe(true);
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(1);
    expect(mockRedis.get).toHaveBeenCalledTimes(2);
    await drainWaitUntil();
  });

  test('round-trips every cacheable answer shape without losing null', async () => {
    const cases: Array<{
      name: string;
      payload: boolean;
      mockValue: unknown;
      read: () => Promise<unknown>;
      expected: unknown;
    }> = [
      {
        name: 'true',
        payload: false,
        mockValue: true,
        read: () => isFeatureFlagEnabled('rt-true', 'user-rt'),
        expected: true,
      },
      {
        name: 'false',
        payload: false,
        mockValue: false,
        read: () => isFeatureFlagEnabled('rt-false', 'user-rt'),
        expected: false,
      },
      {
        name: 'string variant',
        payload: false,
        mockValue: 'variant',
        read: () => readFeatureFlagValue('rt-string', 'user-rt'),
        expected: 'variant',
      },
      {
        name: 'null payload',
        payload: true,
        mockValue: null,
        read: () => readFeatureFlagPayload('rt-null'),
        expected: { status: 'ok', payload: null },
      },
      {
        name: 'object payload',
        payload: true,
        mockValue: { a: 1 },
        read: () => readFeatureFlagPayload('rt-object'),
        expected: { status: 'ok', payload: { a: 1 } },
      },
    ];

    for (const entry of cases) {
      mockRedis.store.clear();
      resetFeatureFlagCache();
      if (entry.payload) mockGetFeatureFlagPayload.mockResolvedValueOnce(entry.mockValue);
      else mockGetFeatureFlag.mockResolvedValueOnce(entry.mockValue);

      await expect(entry.read()).resolves.toEqual(entry.expected);
      await drainWaitUntil();
      expect(mockRedis.store.size).toBe(1);

      resetFeatureFlagCache();
      mockGetFeatureFlag.mockClear();
      mockGetFeatureFlagPayload.mockClear();
      await expect(entry.read()).resolves.toEqual(entry.expected);
      expect(mockGetFeatureFlag).not.toHaveBeenCalled();
      expect(mockGetFeatureFlagPayload).not.toHaveBeenCalled();
    }
  });

  test('does not cache an undefined flag value in Redis', async () => {
    mockGetFeatureFlag.mockResolvedValue(undefined);

    await expect(readFeatureFlagValue('l2-undef-value', 'user-undef')).resolves.toBeUndefined();
    await drainWaitUntil();
    expect(mockRedis.set).not.toHaveBeenCalled();
    expect(mockRedis.store.size).toBe(0);

    resetFeatureFlagCache();
    mockGetFeatureFlag.mockClear();
    await expect(readFeatureFlagValue('l2-undef-value', 'user-undef')).resolves.toBeUndefined();
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(1);
    expect(mockRedis.get).toHaveBeenCalledTimes(2);
    await drainWaitUntil();
  });

  test('does not cache an undefined payload in Redis', async () => {
    mockGetFeatureFlagPayload.mockResolvedValue(undefined);

    await expect(readFeatureFlagPayload('l2-undef-payload')).resolves.toEqual({
      status: 'unavailable',
    });
    await drainWaitUntil();
    expect(mockRedis.set).not.toHaveBeenCalled();
    expect(mockRedis.store.size).toBe(0);

    resetFeatureFlagCache();
    mockGetFeatureFlagPayload.mockClear();
    await expect(readFeatureFlagPayload('l2-undef-payload')).resolves.toEqual({
      status: 'unavailable',
    });
    expect(mockGetFeatureFlagPayload).toHaveBeenCalledTimes(1);
    expect(mockRedis.get).toHaveBeenCalledTimes(2);
    await drainWaitUntil();
  });

  test('never writes a failed PostHog read to Redis', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mockGetFeatureFlag.mockRejectedValueOnce(new Error('posthog failure'));
      await expect(isReleaseToggleEnabled('l2-failure', 'user-failure')).resolves.toBe(false);
      await drainWaitUntil();

      expect(mockRedis.set).not.toHaveBeenCalled();
      expect(mockRedis.store.size).toBe(0);
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
    } finally {
      consoleError.mockRestore();
    }
  });

  test('never writes a timed-out PostHog read to Redis', async () => {
    jest.useFakeTimers();
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mockGetFeatureFlag.mockReturnValue(new Promise(() => {}));
      const read = isReleaseToggleEnabled('l2-timeout', 'user-timeout');
      await jest.advanceTimersByTimeAsync(1_000);
      await expect(read).resolves.toBe(false);
      await drainWaitUntil();

      expect(mockRedis.set).not.toHaveBeenCalled();
      expect(mockRedis.store.size).toBe(0);
    } finally {
      consoleError.mockRestore();
    }
  });

  test('falls back to PostHog when the Redis client or read fails', async () => {
    mockGetReplicaReadRedisClient.mockRejectedValueOnce(new Error('not configured'));
    mockGetFeatureFlag.mockResolvedValueOnce(true);
    await expect(isFeatureFlagEnabled('l2-client-error', 'user-1')).resolves.toBe(true);
    await drainWaitUntil();

    mockRedis.get.mockRejectedValueOnce(new Error('timeout'));
    mockGetFeatureFlag.mockResolvedValueOnce(false);
    await expect(isFeatureFlagEnabled('l2-get-error', 'user-1')).resolves.toBe(false);
    await drainWaitUntil();

    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(2);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  test('returns the flag when the Redis write fails', async () => {
    mockGetFeatureFlag.mockResolvedValueOnce(true);
    mockRedis.set.mockRejectedValueOnce(new Error('write failed'));
    await expect(isFeatureFlagEnabled('l2-write-error', 'user-1')).resolves.toBe(true);
    await drainWaitUntil();

    mockGetFeatureFlag.mockResolvedValueOnce(false);
    mockGetDeferredRedisClient.mockRejectedValueOnce(new Error('client failed'));
    await expect(isFeatureFlagEnabled('l2-write-client-error', 'user-1')).resolves.toBe(false);
    await drainWaitUntil();

    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(2);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  test.each([
    { name: 'not JSON', corrupt: () => 'not-json' },
    {
      name: 'wrong version',
      corrupt: () =>
        JSON.stringify({ v: 2, readAt: Date.now(), answer: { read: 'value', value: true } }),
    },
    {
      name: 'null value',
      corrupt: () =>
        JSON.stringify({ v: 1, readAt: Date.now(), answer: { read: 'value', value: null } }),
    },
  ])('ignores a malformed Redis entry: $name', async ({ corrupt }) => {
    mockGetFeatureFlag.mockResolvedValueOnce(true);
    await isFeatureFlagEnabled('l2-malformed', 'user-malformed');
    await drainWaitUntil();
    const key = [...mockRedis.store.keys()][0];
    if (key === undefined) throw new Error('expected a stored Redis entry');
    mockRedis.store.set(key, corrupt());

    resetFeatureFlagCache();
    mockGetFeatureFlag.mockClear();
    mockGetFeatureFlag.mockResolvedValueOnce(false);
    await expect(isFeatureFlagEnabled('l2-malformed', 'user-malformed')).resolves.toBe(false);
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(1);
    await drainWaitUntil();
  });

  test.each(['value', 'payload'] as const)(
    'rejects a fresh Redis entry missing its %s',
    async read => {
      if (read === 'value') {
        mockGetFeatureFlag.mockResolvedValueOnce(true);
        await isFeatureFlagEnabled('l2-missing-value', 'user-missing');
      } else {
        mockGetFeatureFlagPayload.mockResolvedValueOnce({ a: 1 });
        await readFeatureFlagPayload('l2-missing-payload');
      }
      await drainWaitUntil();
      const key = [...mockRedis.store.keys()][0];
      if (key === undefined) throw new Error('expected a stored Redis entry');
      mockRedis.store.set(key, JSON.stringify({ v: 1, readAt: Date.now(), answer: { read } }));
      resetFeatureFlagCache();
      mockGetFeatureFlag.mockClear();
      mockGetFeatureFlagPayload.mockClear();

      if (read === 'value') {
        mockGetFeatureFlag.mockResolvedValueOnce(false);
        await expect(isFeatureFlagEnabled('l2-missing-value', 'user-missing')).resolves.toBe(false);
        expect(mockGetFeatureFlag).toHaveBeenCalledTimes(1);
      } else {
        mockGetFeatureFlagPayload.mockResolvedValueOnce(null);
        await expect(readFeatureFlagPayload('l2-missing-payload')).resolves.toEqual({
          status: 'ok',
          payload: null,
        });
        expect(mockGetFeatureFlagPayload).toHaveBeenCalledTimes(1);
      }
      await drainWaitUntil();
    }
  );

  test('bounds a stalled Redis lookup and keeps the PostHog fallback within the 1s deadline', async () => {
    jest.useFakeTimers();
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mockGetReplicaReadRedisClient.mockReturnValueOnce(new Promise(() => {}));
      mockGetFeatureFlag.mockReturnValue(new Promise(() => {}));
      const read = isReleaseToggleEnabled('l2-stalled', 'user-stalled');

      await jest.advanceTimersByTimeAsync(199);
      expect(mockGetFeatureFlag).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(mockGetFeatureFlag).toHaveBeenCalledTimes(1);

      const settled = jest.fn();
      void read.then(settled);
      await jest.advanceTimersByTimeAsync(799);
      expect(settled).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      await expect(read).resolves.toBe(false);
      expect(settled).toHaveBeenCalledWith(false);
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException.mock.calls[0]?.[0]).toEqual(
        new Error('PostHog flag read did not answer within 800ms')
      );
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      consoleError.mockRestore();
    }
  });

  test('ignores a Redis entry older than the flag TTL', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    mockGetFeatureFlag.mockResolvedValueOnce(true);
    await isFeatureFlagEnabled('l2-stale', 'user-stale');
    await drainWaitUntil();

    jest.setSystemTime(Date.now() + 30_000);
    resetFeatureFlagCache();
    mockGetFeatureFlag.mockClear();
    mockGetFeatureFlag.mockResolvedValueOnce(false);
    await expect(isFeatureFlagEnabled('l2-stale', 'user-stale')).resolves.toBe(false);
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(1);
    expect(mockRedis.get).toHaveBeenCalledTimes(2);
    await drainWaitUntil();
  });

  test('ignores a Redis entry with a future readAt', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    mockGetFeatureFlag.mockResolvedValueOnce(true);
    await isFeatureFlagEnabled('l2-future', 'user-future');
    await drainWaitUntil();
    const key = [...mockRedis.store.keys()][0];
    if (key === undefined) throw new Error('expected a stored Redis entry');
    const stored = JSON.parse(mockRedis.store.get(key) ?? '{}') as {
      v: number;
      readAt: number;
      answer: unknown;
    };
    mockRedis.store.set(key, JSON.stringify({ ...stored, readAt: stored.readAt + 10_000 }));

    resetFeatureFlagCache();
    mockGetFeatureFlag.mockClear();
    mockGetFeatureFlag.mockResolvedValueOnce(false);
    await expect(isFeatureFlagEnabled('l2-future', 'user-future')).resolves.toBe(false);
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(1);
    await drainWaitUntil();
  });

  test('hashes the Redis key without exposing the distinct id or person properties', async () => {
    mockGetFeatureFlag.mockResolvedValueOnce(true);
    await expect(
      isReleaseToggleEnabled('secret-flag-name', 'user-secret-id', {
        email: 'person@example.com',
        plan: 'team',
      })
    ).resolves.toBe(true);
    await drainWaitUntil();

    expect(mockRedis.set).toHaveBeenCalledTimes(1);
    const key = mockRedis.set.mock.calls[0]?.[0] as string;
    expect(key).toMatch(/^posthog-feature-flag:v1:[0-9a-f]{64}$/);
    for (const canary of ['secret-flag-name', 'user-secret-id', 'person@example.com', 'plan']) {
      expect(key).not.toContain(canary);
    }
    expect(mockRedis.get.mock.calls[0]?.[0]).toBe(key);
  });

  test('shares one Redis read between concurrent misses on one instance', async () => {
    const posthogRead = Promise.withResolvers<unknown>();
    mockGetFeatureFlag.mockReturnValue(posthogRead.promise);

    const first = isFeatureFlagEnabled('l2-deduped', 'user-l2-deduped');
    const second = isFeatureFlagEnabled('l2-deduped', 'user-l2-deduped');
    posthogRead.resolve(true);

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(mockRedis.get).toHaveBeenCalledTimes(1);
    expect(mockGetFeatureFlag).toHaveBeenCalledTimes(1);
    await drainWaitUntil();
  });

  test('uses Redis when only KV_REST_API_URL is configured', async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    process.env.KV_REST_API_URL = 'https://kv.example.test';
    mockGetFeatureFlag.mockResolvedValueOnce(true);

    await expect(isFeatureFlagEnabled('l2-kv', 'user-kv')).resolves.toBe(true);
    await drainWaitUntil();
    expect(mockRedis.get).toHaveBeenCalledTimes(1);
    expect(mockRedis.set).toHaveBeenCalledTimes(1);
  });

  test('does not touch Redis when no Redis URL is configured', async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    mockGetFeatureFlag.mockResolvedValue(true);

    await expect(isFeatureFlagEnabled('l2-disabled', 'user-disabled')).resolves.toBe(true);
    expect(mockRedis.get).not.toHaveBeenCalled();
    expect(mockRedis.set).not.toHaveBeenCalled();
    expect(mockGetReplicaReadRedisClient).not.toHaveBeenCalled();
    expect(mockGetDeferredRedisClient).not.toHaveBeenCalled();
    expect(mockWaitUntil).not.toHaveBeenCalled();
  });
});
