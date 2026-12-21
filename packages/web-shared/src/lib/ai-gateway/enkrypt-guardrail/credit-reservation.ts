import 'server-only';

import { getDeferredRedisClient } from '@kilocode/web-shared/lib/redis';
import { enkryptReservedCreditsRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

/** A request's Enkrypt credit hold, settled to the actual debit once its scans finish. */
export type EnkryptCreditReservation = {
  /** This request's unique, independently expiring reservation entry in Redis. */
  reservationId: string;
  /** Microdollars reserved in Redis for this request's scans; 0 when Redis was unavailable. */
  reservedMicrodollars: number;
  /** Most Enkrypt calls this request may make across its blocking and log-only scans. */
  maxCalls: number;
};

/**
 * Settles one request's reservation entry to its actual spend, preserving the entry's original
 * expiry. Zero spend removes the entry. The reservation is matched by its id alone, so it can be
 * released even when the reservation amount was never learned from a lost reply. The key is
 * deleted or its expiry reset from the latest remaining entry, so it can never outlive its members.
 */
const RELEASE_CREDITS_SCRIPT = `
local id = ARGV[1]
local spent = tonumber(ARGV[2])
if not id or id == '' or not spent then
  return 0
end
if spent < 0 then
  spent = 0
end
local entries = redis.call('ZRANGE', KEYS[1], 0, -1, 'WITHSCORES')
local index = 1
local member = nil
local score = nil
local found = false
while index <= #entries and not found do
  local candidate = entries[index]
  local state, amountText, memberId = string.match(candidate, '^([rs]):([^:]+):(.+)$')
  if state == 'r' and memberId == id then
    member = candidate
    score = entries[index + 1]
    found = true
  end
  index = index + 2
end
if not member then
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

/**
 * Releases spent holds as their actual Enkrypt debit posts, without attributing unrelated balance
 * changes to them. The oldest holds are reduced first, and an unmatched debit is ignored.
 */
const RECONCILE_DEBIT_SCRIPT = `
local debit = tonumber(ARGV[1])
if not debit or debit <= 0 then
  return 0
end
local nowParts = redis.call('TIME')
local now = tonumber(nowParts[1]) * 1000 + math.floor(tonumber(nowParts[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
local entries = redis.call('ZRANGE', KEYS[1], 0, -1, 'WITHSCORES')
local index = 1
local remaining = debit
while index <= #entries and remaining > 0 do
  local member = entries[index]
  local score = entries[index + 1]
  local state, amountText, id = string.match(member, '^([rs]):([^:]+):(.+)$')
  if state == 's' then
    local amount = tonumber(amountText)
    if amount then
      redis.call('ZREM', KEYS[1], member)
      if amount > remaining then
        redis.call('ZADD', KEYS[1], score, 's:' .. tostring(amount - remaining) .. ':' .. id)
        remaining = 0
      else
        remaining = remaining - amount
      end
    end
  end
  index = index + 2
end
local latest = redis.call('ZREVRANGE', KEYS[1], 0, 0, 'WITHSCORES')
if #latest >= 2 then
  redis.call('PEXPIREAT', KEYS[1], latest[2])
else
  redis.call('DEL', KEYS[1])
end
return debit - remaining
`;

export async function releaseEnkryptCredits(
  organizationId: string,
  reservation: EnkryptCreditReservation,
  spentMicrodollars: number
): Promise<void> {
  if (reservation.reservationId === '') {
    return;
  }
  const spent = Math.max(0, spentMicrodollars);
  try {
    const client = await getDeferredRedisClient();
    await client.eval(
      RELEASE_CREDITS_SCRIPT,
      [enkryptReservedCreditsRedisKey(organizationId)],
      [reservation.reservationId, spent]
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

export async function reconcileEnkryptCreditsDebit(
  organizationId: string,
  debitedMicrodollars: number
): Promise<void> {
  if (debitedMicrodollars <= 0) {
    return;
  }
  try {
    const client = await getDeferredRedisClient();
    await client.eval(
      RECONCILE_DEBIT_SCRIPT,
      [enkryptReservedCreditsRedisKey(organizationId)],
      [Math.floor(debitedMicrodollars)]
    );
  } catch (error) {
    warnExceptInTest('[enkrypt-guardrail] credit debit reconciliation failed', {
      organization_id: organizationId,
      debited_microdollars: debitedMicrodollars,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
