import 'server-only';
import { createHash } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { procedureRateLimitRedisKey } from '@kilocode/web-shared/lib/redis-keys';

type ProcedureRateLimit = {
  /** Names the limited operation; each name has its own counters. */
  operation: string;
  /** Who or what is limited. Hashed, so an email address never reaches a Redis key. */
  subject: string;
  limit: number;
  windowSeconds: number;
};

/**
 * Fixed-window Redis limit. The window bucket is part of the key, so a counter whose `expire`
 * failed cannot block later windows. Fails open on Redis errors per `redis.ts` guidance.
 */
export async function enforceProcedureRateLimit({
  operation,
  subject,
  limit,
  windowSeconds,
}: ProcedureRateLimit): Promise<void> {
  let count: number;
  try {
    const bucket = Math.floor(Date.now() / (windowSeconds * 1000));
    const digest = createHash('sha256').update(subject).digest('hex');
    const key = procedureRateLimitRedisKey(operation, digest, bucket);
    const redis = await getRedisClient();
    count = await redis.incr(key);
    if (count === 1) {
      await redis.expire(key, windowSeconds * 2);
    }
  } catch {
    return;
  }
  if (count > limit) {
    throw new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message: 'Too many requests. Please try again later.',
    });
  }
}
