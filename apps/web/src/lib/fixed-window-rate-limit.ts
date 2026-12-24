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
    // A spent window takes no more members, so a flood cannot grow the set.
    if ((await redis.scard(key)) > rule.limit) return 'limited';
    const result = await redis
      .multi()
      .sadd(key, member)
      .scard(key)
      .expire(key, rule.windowSeconds * 2)
      .exec();
    const count: unknown = Array.isArray(result) ? result[1] : undefined;
    if (typeof count !== 'number') return 'unavailable';
    return count > rule.limit ? 'limited' : 'allowed';
  } catch {
    return 'unavailable';
  }
}
