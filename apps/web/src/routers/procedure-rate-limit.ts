import 'server-only';
import { createHash } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { procedureRateLimitRedisKey } from '@kilocode/web-shared/lib/redis-keys';

export type ProcedureRateLimit = {
  /** Names the limited operation; each name has its own counters. */
  operation: string;
  /** Who or what is limited. Hashed, so an email address never reaches a Redis key. */
  subject: string;
  limit: number;
  windowSeconds: number;
};

/**
 * Fixed-window Redis limits. The window bucket is part of each key, so a counter whose `expire`
 * failed cannot block later windows. All limits are checked in one MULTI round trip, using a
 * single timestamp so every key belongs to the same request window. Fails open on Redis errors per
 * `redis.ts` guidance.
 */
export async function enforceProcedureRateLimits(limits: ProcedureRateLimit[]): Promise<void> {
  if (limits.length === 0) return;

  let limited = false;
  try {
    const now = Date.now();
    const redis = await getRedisClient();
    const multi = redis.multi();
    const keys: string[] = [];
    for (const { operation, subject, windowSeconds } of limits) {
      const bucket = Math.floor(now / (windowSeconds * 1000));
      const digest = createHash('sha256').update(subject).digest('hex');
      const key = procedureRateLimitRedisKey(operation, digest, bucket);
      keys.push(key);
      multi.incr(key).expire(key, windowSeconds * 2, 'NX');
    }
    const results = await multi.exec();
    if (!Array.isArray(results)) return;

    for (const [index, entry] of limits.entries()) {
      const count: unknown = results[index * 2];
      if (typeof count === 'number' && count > entry.limit) {
        limited = true;
      }
    }
  } catch {
    return;
  }
  if (limited) {
    throw new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message: 'Too many requests. Please try again later.',
    });
  }
}

/** Fixed-window Redis limit. See {@link enforceProcedureRateLimits}. */
export async function enforceProcedureRateLimit(limit: ProcedureRateLimit): Promise<void> {
  return enforceProcedureRateLimits([limit]);
}
