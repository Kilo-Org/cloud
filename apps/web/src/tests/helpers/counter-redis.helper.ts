const counts = new Map<string, number>();
let available = true;

type CounterPipeline = {
  incr(key: string): CounterPipeline;
  expire(key: string, seconds: number): CounterPipeline;
  exec(): Promise<number[]>;
};

/** Drops the time bucket, so a suite that crosses a window boundary still counts one window. */
function counterName(key: string): string {
  return key.slice(0, key.lastIndexOf(':'));
}

function multi(): CounterPipeline {
  let target = '';
  const pipeline: CounterPipeline = {
    incr(key) {
      target = counterName(key);
      return pipeline;
    },
    expire: () => pipeline,
    async exec() {
      const count = (counts.get(target) ?? 0) + 1;
      counts.set(target, count);
      return [count, 1];
    },
  };
  return pipeline;
}

/**
 * An in-memory stand-in for the counter commands of `getRedisClient()`. A suite installs it with
 * `jest.mock` on `@kilocode/web-shared/lib/redis` and resets it before each test.
 */
export const counterRedis = {
  async getClient() {
    if (!available) throw new Error('Redis unavailable');
    return { multi, get: async (key: string) => counts.get(counterName(key))?.toString() ?? null };
  },
  reset() {
    counts.clear();
    available = true;
  },
  takeDown() {
    available = false;
  },
};
