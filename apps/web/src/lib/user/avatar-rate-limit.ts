import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { avatarUploadRateLimitRedisKey } from '@kilocode/web-shared/lib/redis-keys';

export const AVATAR_UPLOAD_RATE_LIMIT = 10;
export const AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS = 3600;

/**
 * Per-user fixed-window Redis rate limit for self-serve profile avatar uploads (10/hour).
 * Embedding the window bucket in the key makes it self-healing even if `expire` fails
 * after `incr`. Fails open on Redis errors per `redis.ts` guidance.
 */
export async function isAvatarUploadRateLimited(userId: string): Promise<boolean> {
  try {
    const windowMs = AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS * 1000;
    const bucket = Math.floor(Date.now() / windowMs);
    const key = avatarUploadRateLimitRedisKey(userId, bucket);
    const redis = await getRedisClient();
    const count = await redis.incr(key);
    if (count === 1) {
      await redis.expire(key, AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS * 2);
    }
    return count > AVATAR_UPLOAD_RATE_LIMIT;
  } catch {
    return false;
  }
}
