import 'server-only';

import { getDeferredRedisClient } from '@kilocode/web-shared/lib/redis';
import { enkryptReservedCreditsRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { EnkryptCreditReservation } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/verdict-cache';

/**
 * Settles one request's reservation entry to its actual spend, even when that exceeds the initial
 * minimum-cost reservation, preserving the entry's original expiry. Zero spend removes the entry.
 * The key is deleted or its expiry reset from the latest remaining entry, so it can never outlive
 * its members.
 */
const RELEASE_CREDITS_SCRIPT = `
local id = ARGV[1]
local reserved = tonumber(ARGV[2])
local spent = tonumber(ARGV[3])
if not reserved or reserved <= 0 or not spent then
  return 0
end
if spent < 0 then
  spent = 0
end
local member = 'r:' .. tostring(reserved) .. ':' .. id
local score = redis.call('ZSCORE', KEYS[1], member)
if not score then
  return 0
end
redis.call('ZREM', KEYS[1], member)
if spent > 0 then
  redis.call('ZADD', KEYS[1], score, 's:' .. tostring(spent) .. ':' .. id)
end
local latest = redis.call('ZREVRANGE', KEYS[1], 0, 0, 'WITHSCORES')
if #latest >= 2 then
  redis.call('PEXPIREAT', KEYS[1], latest[2])
else
  redis.call('DEL', KEYS[1])
end
return spent
`;

export async function releaseEnkryptCredits(
  organizationId: string,
  reservation: EnkryptCreditReservation,
  spentMicrodollars: number
): Promise<void> {
  if (reservation.reservedMicrodollars <= 0 || reservation.reservationId === '') {
    return;
  }
  const spent = Math.max(0, spentMicrodollars);
  try {
    const client = await getDeferredRedisClient();
    await client.eval(
      RELEASE_CREDITS_SCRIPT,
      [enkryptReservedCreditsRedisKey(organizationId)],
      [reservation.reservationId, reservation.reservedMicrodollars, spent]
    );
  } catch (error) {
    warnExceptInTest('[enkrypt-guardrail] credit reservation release failed', {
      organization_id: organizationId,
      reservation_id: reservation.reservationId,
      spent_microdollars: spent,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
