import 'server-only';
import { createHash } from 'node:crypto';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { fixedWindowRateLimitRedisKey } from '@kilocode/web-shared/lib/redis-keys';

export type FixedWindowRateLimit = {
  /** Namespace of the guarded flow, so each flow keeps its own budget. */
  name: string;
  /** Who is counted: an account id or a client address. Only its digest is stored. */
  subject: string;
  limit: number;
  windowSeconds: number;
};

/**
 * `unavailable` means Redis could not answer. Each caller decides whether that refuses the request
 * or lets it proceed.
 */
export type FixedWindowRateLimitResult = 'allowed' | 'limited' | 'unavailable';

function windowKey({ name, subject, windowSeconds }: FixedWindowRateLimit) {
  const bucket = Math.floor(Date.now() / (windowSeconds * 1000));
  const digest = createHash('sha256').update(subject).digest('hex');
  return fixedWindowRateLimitRedisKey(name, digest, bucket);
}

/** Counts one attempt and reports whether it is still within the window's limit. */
export async function consumeFixedWindowRateLimit(
  rule: FixedWindowRateLimit
): Promise<FixedWindowRateLimitResult> {
  try {
    const key = windowKey(rule);
    const redis = await getRedisClient();
    const result = await redis
      .multi()
      .incr(key)
      .expire(key, rule.windowSeconds * 2)
      .exec();
    const count: unknown = Array.isArray(result) ? result[0] : undefined;
    if (typeof count !== 'number') return 'unavailable';
    return count > rule.limit ? 'limited' : 'allowed';
  } catch {
    return 'unavailable';
  }
}

/**
 * Adds a member unless the set is already over the limit, and answers the set's size. Redis runs a
 * script alone, so the set never holds more than one member over the limit, however many requests
 * arrive together.
 */
const ADD_WITHIN_LIMIT_SCRIPT = `
if redis.call('SCARD', KEYS[1]) <= tonumber(ARGV[1]) then
  redis.call('SADD', KEYS[1], ARGV[2])
  redis.call('EXPIRE', KEYS[1], ARGV[3])
end
return redis.call('SCARD', KEYS[1])
`;

/**
 * Counts the distinct values one subject presents in the window. The add and the count are one
 * atomic step, so concurrent requests share the limit, while repeating a value costs nothing. Only
 * a digest of the value, salted with the subject, is stored.
 */
export async function consumeDistinctFixedWindowRateLimit(
  rule: FixedWindowRateLimit,
  value: string
): Promise<FixedWindowRateLimitResult> {
  try {
    const key = windowKey(rule);
    const member = createHash('sha256')
      .update(JSON.stringify([rule.subject, value]))
      .digest('hex');
    const redis = await getRedisClient();
    const count: unknown = await redis.eval(
      ADD_WITHIN_LIMIT_SCRIPT,
      [key],
      [rule.limit, member, rule.windowSeconds * 2]
    );
    if (typeof count !== 'number') return 'unavailable';
    return count > rule.limit ? 'limited' : 'allowed';
  } catch {
    return 'unavailable';
  }
}
