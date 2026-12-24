const counts = new Map<string, number>();
const sets = new Map<string, Set<string>>();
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

/** Runs one `redis.call(…)` of a script against the in-memory sets. */
function callSetCommand(args: string[]): number {
  const [command, key = '', member = ''] = args;
  const name = counterName(key);
  const members = sets.get(name) ?? new Set<string>();
  switch (command) {
    case 'SCARD':
      return members.size;
    case 'SADD': {
      const added = members.has(member) ? 0 : 1;
      sets.set(name, members.add(member));
      return added;
    }
    case 'EXPIRE':
      return 1;
    default:
      throw new Error(`Unsupported script command: ${command}`);
  }
}

/**
 * Executes the submitted Lua itself, so a suite fails when the script changes meaning. It knows
 * the one-level `if … <= tonumber(…) then … end` form, `redis.call` and `return`, and throws on
 * anything else. It never yields, as Redis runs a script alone.
 */
function runScript(script: string, keys: string[], argv: string[]): number | null {
  const call = (source: string) =>
    callSetCommand(
      source.split(',').map(token => {
        const argument = /^\s*(?:'(\w+)'|(KEYS|ARGV)\[(\d+)\])\s*$/.exec(token);
        if (argument === null) throw new Error(`Unsupported script argument: ${token}`);
        const [, literal, list, index] = argument;
        return literal ?? (list === 'KEYS' ? keys : argv)[Number(index) - 1] ?? '';
      })
    );

  let skipping = false;
  for (const line of script.split('\n').map(text => text.trim())) {
    const condition = /^if redis\.call\((.*)\) <= tonumber\(ARGV\[(\d+)\]\) then$/.exec(line);
    const statement = /^(return )?redis\.call\((.*)\)$/.exec(line);
    if (line === 'end') skipping = false;
    else if (line === '' || skipping) continue;
    else if (condition) {
      skipping = call(condition[1] ?? '') > Number(argv[Number(condition[2]) - 1]);
    } else if (statement) {
      const answer = call(statement[2] ?? '');
      if (statement[1] !== undefined) return answer;
    } else throw new Error(`Unsupported script line: ${line}`);
  }
  return null;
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
    return {
      multi,
      eval: async (script: string, keys: string[], args: (string | number)[]) =>
        runScript(script, keys, args.map(String)),
    };
  },
  /** The size of every stored set. */
  setSizes(): number[] {
    return [...sets.values()].map(members => members.size);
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
