import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import {
  enforceProcedureRateLimit,
  enforceProcedureRateLimits,
} from '@/routers/procedure-rate-limit';

jest.mock('@kilocode/web-shared/lib/redis', () => ({ getRedisClient: jest.fn() }));

const counters = new Map<string, number>();
const ttlExpiries = new Map<string, number>();
const directIncr = jest.fn(async (key: string) => nextCount(key));
const directExpire = jest.fn(async () => 1);
let batchCount = 0;
let batchIncrKeys: string[] = [];
let batchExpireCalls: Array<{ key: string; seconds: number; mode: string | undefined }> = [];

function nextCount(key: string): number {
  const next = (counters.get(key) ?? 0) + 1;
  counters.set(key, next);
  return next;
}

function nextExpire(key: string, seconds: number, mode: string | undefined): number {
  if (mode === 'NX' && ttlExpiries.has(key)) return 0;
  ttlExpiries.set(key, Date.now() + seconds * 1000);
  return 1;
}

type MockMultiChain = {
  incr: (key: string) => MockMultiChain;
  expire: (key: string, seconds: number, mode?: string) => MockMultiChain;
  exec: () => Promise<unknown[]>;
};

const redis = {
  incr: directIncr,
  expire: directExpire,
  multi: jest.fn(() => {
    const commands: Array<() => number> = [];
    const chain = {
      incr: (key: string) => {
        batchIncrKeys.push(key);
        commands.push(() => nextCount(key));
        return chain;
      },
      expire: (key: string, seconds: number, mode?: string) => {
        batchExpireCalls.push({ key, seconds, mode });
        commands.push(() => nextExpire(key, seconds, mode));
        return chain;
      },
      exec: async () => {
        batchCount++;
        return commands.map(command => command());
      },
    };
    return chain;
  }),
};

const attempt = (subject: string, operation = 'test-operation') =>
  enforceProcedureRateLimit({ operation, subject, limit: 2, windowSeconds: 60 });

const limits = [
  { operation: 'test-operation', subject: 'user-1', limit: 2, windowSeconds: 60 },
  { operation: 'second-operation', subject: 'user-1', limit: 2, windowSeconds: 60 },
];

describe('enforceProcedureRateLimit', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-07-01T00:00:00.000Z') });
    counters.clear();
    ttlExpiries.clear();
    batchCount = 0;
    batchIncrKeys = [];
    batchExpireCalls = [];
    jest.clearAllMocks();
    (getRedisClient as jest.Mock).mockResolvedValue(redis);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('refuses the call past the limit until the next window', async () => {
    await attempt('user-1');
    await attempt('user-1');
    await expect(attempt('user-1')).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });

    jest.setSystemTime(new Date('2026-07-01T00:01:00.000Z'));
    await expect(attempt('user-1')).resolves.toBeUndefined();
  });

  it('counts subjects and operations separately', async () => {
    await attempt('user-1');
    await attempt('user-1');
    await expect(attempt('user-2')).resolves.toBeUndefined();
    await expect(attempt('user-1', 'other-operation')).resolves.toBeUndefined();
  });

  it('keeps the subject out of the key', async () => {
    await attempt('person@example.com');
    expect([...counters.keys()].join()).not.toContain('person@example.com');
  });

  it('batches INCR and NX EXPIRE into one MULTI round trip', async () => {
    await attempt('user-1');

    expect(batchCount).toBe(1);
    expect(batchIncrKeys).toHaveLength(1);
    expect(batchExpireCalls).toEqual([{ key: batchIncrKeys[0], seconds: 120, mode: 'NX' }]);
    expect(directIncr).not.toHaveBeenCalled();
    expect(directExpire).not.toHaveBeenCalled();
  });

  it('does not extend an existing bucket TTL within the same window', async () => {
    await attempt('user-1');
    const originalExpiry = ttlExpiries.get(batchIncrKeys[0]!);

    jest.setSystemTime(new Date('2026-07-01T00:00:30.000Z'));
    await attempt('user-1');

    expect(batchCount).toBe(2);
    expect(batchExpireCalls).toHaveLength(2);
    expect(batchExpireCalls.every(call => call.mode === 'NX')).toBe(true);
    expect(ttlExpiries.get(batchIncrKeys[0]!)).toBe(originalExpiry);
  });

  it('batches multiple limits into one round trip with a shared timestamp', async () => {
    await enforceProcedureRateLimits(limits);

    expect(getRedisClient).toHaveBeenCalledTimes(1);
    expect(batchCount).toBe(1);
    expect(batchIncrKeys).toHaveLength(2);
    expect(batchExpireCalls).toHaveLength(2);
    expect(batchExpireCalls.every(call => call.mode === 'NX')).toBe(true);
    expect(directIncr).not.toHaveBeenCalled();
    expect(directExpire).not.toHaveBeenCalled();
  });

  it('throws when any numeric INCR reply exceeds its limit even if a sibling reply is malformed', async () => {
    const chain: MockMultiChain = {
      incr: jest.fn(() => chain),
      expire: jest.fn(() => chain),
      exec: jest.fn(async () => [3, 1, 'not-a-number', 1]),
    };
    redis.multi.mockReturnValueOnce(chain as never);

    await expect(enforceProcedureRateLimits(limits)).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
  });

  it('returns without touching Redis when given no limits', async () => {
    await expect(enforceProcedureRateLimits([])).resolves.toBeUndefined();
    expect(getRedisClient).not.toHaveBeenCalled();
    expect(redis.multi).not.toHaveBeenCalled();
    expect(directIncr).not.toHaveBeenCalled();
    expect(directExpire).not.toHaveBeenCalled();
  });

  it('admits the call when Redis is unavailable', async () => {
    (getRedisClient as jest.Mock).mockRejectedValue(new Error('redis down'));
    await expect(attempt('user-1')).resolves.toBeUndefined();
  });

  it('admits the call when Redis returns a malformed or missing reply', async () => {
    const chain: MockMultiChain = {
      incr: jest.fn(() => chain),
      expire: jest.fn(() => chain),
      exec: jest.fn(async () => ['not-a-number', 1]),
    };
    redis.multi.mockReturnValueOnce(chain as never);

    await expect(attempt('user-1')).resolves.toBeUndefined();
  });

  it('admits the call when the MULTI request fails', async () => {
    redis.multi.mockReturnValueOnce({
      incr() {
        return this;
      },
      expire() {
        return this;
      },
      exec: async () => {
        throw new Error('redis down');
      },
    } as never);

    await expect(attempt('user-1')).resolves.toBeUndefined();
  });
});
