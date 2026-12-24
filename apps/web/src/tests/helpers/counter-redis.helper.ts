const counts = new Map<string, number>();
const sets = new Map<string, Set<string>>();
let available = true;

type CounterPipeline = {
  incr(key: string): CounterPipeline;
  sadd(key: string, member: string): CounterPipeline;
  scard(key: string): CounterPipeline;
  expire(key: string, seconds: number): CounterPipeline;
  exec(): Promise<number[]>;
};

/** Drops the time bucket, so a suite that crosses a window boundary still counts one window. */
function counterName(key: string): string {
  return key.slice(0, key.lastIndexOf(':'));
}

function setSize(key: string): number {
  return sets.get(counterName(key))?.size ?? 0;
}

function multi(): CounterPipeline {
  const commands: (() => number)[] = [];
  const queue = (command: () => number) => {
    commands.push(command);
    return pipeline;
  };
  const pipeline: CounterPipeline = {
    incr: key =>
      queue(() => {
        const count = (counts.get(counterName(key)) ?? 0) + 1;
        counts.set(counterName(key), count);
        return count;
      }),
    sadd: (key, member) =>
      queue(() => {
        const members = sets.get(counterName(key)) ?? new Set<string>();
        const added = members.has(member) ? 0 : 1;
        sets.set(counterName(key), members.add(member));
        return added;
      }),
    scard: key => queue(() => setSize(key)),
    expire: () => queue(() => 1),
    exec: async () => commands.map(command => command()),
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
    return { multi, scard: async (key: string) => setSize(key) };
  },
  reset() {
    counts.clear();
    sets.clear();
    available = true;
  },
  takeDown() {
    available = false;
  },
};
