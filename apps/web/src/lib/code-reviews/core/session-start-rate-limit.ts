import { consumeFixedWindowRateLimit } from '@/lib/fixed-window-rate-limit';

export type SessionStartRateLimitInput = {
  /** Namespace for this flow, so each flow keeps its own budget. */
  keyPrefix: string;
  /** Owner the session starts for: an organization id, or `personal`. */
  ownerScope: string;
  /** Acting user id. */
  userId: string;
  /** Requests allowed per window. */
  limit: number;
  /** Window length in seconds. */
  windowSeconds: number;
};

/**
 * Per-actor cap for flows that start a credit-spending cloud agent session: a Redis fixed window
 * keyed by the acting USER (scoped by org, so members keep separate budgets) and by the window
 * bucket. Delegates counting and key encoding to `consumeFixedWindowRateLimit`, which stores only a
 * digest of the subject. Fails OPEN on any Redis error or missing transaction result.
 *
 * Callers MUST invoke this only after access to the target is proven, so each counter is only
 * ever charged for the acting user's own scope.
 */
export async function isSessionStartRateLimited({
  keyPrefix,
  ownerScope,
  userId,
  limit,
  windowSeconds,
}: SessionStartRateLimitInput): Promise<boolean> {
  const result = await consumeFixedWindowRateLimit({
    name: keyPrefix,
    subject: JSON.stringify([ownerScope, userId]),
    limit,
    windowSeconds,
  });
  return result === 'limited';
}
