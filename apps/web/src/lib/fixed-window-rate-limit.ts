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

/** Reports whether the window's limit is already spent, without counting an attempt. */
export async function peekFixedWindowRateLimit(
  rule: FixedWindowRateLimit
): Promise<FixedWindowRateLimitResult> {
  try {
    const redis = await getRedisClient();
    const count = Number((await redis.get<string>(windowKey(rule))) ?? 0);
    if (!Number.isFinite(count)) return 'unavailable';
    return count >= rule.limit ? 'limited' : 'allowed';
  } catch {
    return 'unavailable';
  }
}
