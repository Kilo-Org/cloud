import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { enforceProcedureRateLimit } from '@/routers/procedure-rate-limit';

jest.mock('@kilocode/web-shared/lib/redis', () => ({ getRedisClient: jest.fn() }));

const counters = new Map<string, number>();
const redis = {
  incr: jest.fn(async (key: string) => {
    const next = (counters.get(key) ?? 0) + 1;
    counters.set(key, next);
    return next;
  }),
  expire: jest.fn(async () => 1),
};

const attempt = (subject: string, operation = 'test-operation') =>
  enforceProcedureRateLimit({ operation, subject, limit: 2, windowSeconds: 60 });

describe('enforceProcedureRateLimit', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-07-01T00:00:00.000Z') });
    counters.clear();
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

  it('admits the call when Redis is unavailable', async () => {
    (getRedisClient as jest.Mock).mockRejectedValue(new Error('redis down'));
    await expect(attempt('user-1')).resolves.toBeUndefined();
  });
});
