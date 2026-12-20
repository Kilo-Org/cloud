import 'server-only';

import { randomUUID } from 'node:crypto';
import type { NextResponse } from 'next/server';
import {
  isOrganizationBot,
  organizationBotUsageUserId,
} from '@kilocode/web-shared/lib/ai-gateway/organization-bot';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { accountBalanceMicrodollars } from '@kilocode/worker-utils/account-access';
import { isAutoTopUpInFlight } from '@kilocode/web-shared/lib/autoTopUpInFlight';
import { topUpInProgressResponse } from '@kilocode/web-shared/lib/ai-gateway/credits-blocked-responses';
import type { GatewayCaller } from '@kilocode/web-shared/lib/ai-gateway/gateway-admission';
import type {
  BalanceAndOrgSettings,
  BalancePayer,
} from '@kilocode/web-shared/lib/organizations/organization-usage';
import { enkryptOrganizationCreditsRequiredResponse } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/responses';
import {
  enkryptInputGuardrailAppliesTo,
  enkryptInputGuardrailGroupId,
  resolveEnkryptInputGuardrail,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/settings';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import {
  enkryptReservedCreditsBalanceRedisKey,
  enkryptReservedCreditsRedisKey,
} from '@kilocode/web-shared/lib/redis-keys';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type {
  EnkryptCreditReservation,
  EnkryptGuardrailRequest,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/verdict-cache';
import {
  ENKRYPT_MAX_CALLS_PER_REQUEST,
  ENKRYPT_MIN_CALL_COST_MICRODOLLARS,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/usage';
import { ENKRYPT_GUARDRAIL_TIMEOUT_MS } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/report';

type EnkryptInputGuardrailScope = Pick<
  EnkryptGuardrailRequest,
  'organizationId' | 'kiloUserId' | 'config'
> & {
  creditReservation: EnkryptCreditReservation;
};

type EnkryptGuardrailAdmission =
  | { kind: 'admitted'; inputGuardrail: EnkryptInputGuardrailScope | null }
  | { kind: 'rejected'; response: NextResponse };

/** How long asynchronous guardrail billing may lag behind the scan that reserved credits. */
const ENKRYPT_BILLING_LAG_MS = 5 * 60_000;

/** Bounded TTL of an organization's credit reservation, covering the scan and billing lag. */
export const ENKRYPT_CREDIT_RESERVATION_TTL_MS =
  ENKRYPT_GUARDRAIL_TIMEOUT_MS + ENKRYPT_BILLING_LAG_MS;

/**
 * The key is a sorted set with one member per active or spent reservation, `state:amount:id`,
 * scored by its own expiry timestamp. `r` entries are in-flight reservations; `s` entries are
 * spent holds kept until the debit becomes visible in the organization balance, with expiry as a
 * backstop for billing lag. Expired entries are pruned by score, so a steady stream of new
 * reservations never extends the hold of an older spent reservation past its billing-lag window.
 *
 * The balance key is the last organization balance seen by this script. A balance drop since then
 * is a debit the balance read now reflects, so it releases spent holds up to that drop before
 * available balance is computed.
 */
const RESERVE_CREDITS_SCRIPT = `
local nowParts = redis.call('TIME')
local now = tonumber(nowParts[1]) * 1000 + math.floor(tonumber(nowParts[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
local balance = tonumber(ARGV[1])
local previous = redis.call('GET', KEYS[2])
if previous then
  local visible = tonumber(previous) - balance
  if visible and visible > 0 then
    local entries = redis.call('ZRANGE', KEYS[1], 0, -1, 'WITHSCORES')
    local index = 1
    while index <= #entries and visible > 0 do
      local member = entries[index]
      local state, amountText, id = string.match(member, '^([rs]):([^:]+):(.+)$')
      if state == 's' then
        local amount = tonumber(amountText)
        if amount then
          redis.call('ZREM', KEYS[1], member)
          if amount > visible then
            redis.call('ZADD', KEYS[1], entries[index + 1], 's:' .. tostring(amount - visible) .. ':' .. id)
            visible = 0
          else
            visible = visible - amount
          end
        end
      end
      index = index + 2
    end
  end
end
local current = 0
for _, member in ipairs(redis.call('ZRANGE', KEYS[1], 0, -1)) do
  local state, amountText, id = string.match(member, '^([rs]):([^:]+):(.+)$')
  local amount = tonumber(amountText)
  if amount then
    current = current + amount
  end
end
local available = balance - current
local minCost = tonumber(ARGV[3])
local units = math.floor(available / minCost)
if units <= 0 then
  if redis.call('ZCARD', KEYS[1]) == 0 then
    redis.call('DEL', KEYS[1])
    redis.call('DEL', KEYS[2])
  else
    redis.call('SET', KEYS[2], tostring(balance))
    local latest = redis.call('ZREVRANGE', KEYS[1], 0, 0, 'WITHSCORES')
    if #latest >= 2 then
      redis.call('PEXPIREAT', KEYS[2], latest[2])
    end
  end
  return 0
end
local reserve = math.min(tonumber(ARGV[2]), units * minCost)
local expiry = now + tonumber(ARGV[4])
local expiryString = string.format('%.0f', expiry)
redis.call('ZADD', KEYS[1], expiryString, 'r:' .. tostring(reserve) .. ':' .. ARGV[5])
local latest = redis.call('ZREVRANGE', KEYS[1], 0, 0, 'WITHSCORES')
redis.call('PEXPIREAT', KEYS[1], latest[2])
redis.call('SET', KEYS[2], tostring(balance))
redis.call('PEXPIREAT', KEYS[2], latest[2])
return reserve
`;

function parseReservedMicrodollars(reply: unknown): number | null {
  const value =
    typeof reply === 'number'
      ? reply
      : typeof reply === 'string' && reply.trim() !== ''
        ? Number(reply)
        : Number.NaN;
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

/**
 * Reserves up to one request's maximum call budget (clamped by the organization's unreserved
 * balance) atomically in Redis. Redis failures degrade to the full per-request call cap so the
 * minimum-balance and call-cap protections still apply without Redis.
 */
async function reserveEnkryptCredits(
  organizationId: string,
  balanceMicrodollars: number
): Promise<EnkryptCreditReservation> {
  const maxCalls = ENKRYPT_MAX_CALLS_PER_REQUEST;
  const desiredMicrodollars = maxCalls * ENKRYPT_MIN_CALL_COST_MICRODOLLARS;
  const reservationId = randomUUID();
  const fallback: EnkryptCreditReservation = {
    reservationId,
    reservedMicrodollars: 0,
    maxCalls: Math.max(
      0,
      Math.min(maxCalls, Math.floor(balanceMicrodollars / ENKRYPT_MIN_CALL_COST_MICRODOLLARS))
    ),
  };
  try {
    const client = await getRedisClient();
    const reply = await client.eval(
      RESERVE_CREDITS_SCRIPT,
      [
        enkryptReservedCreditsRedisKey(organizationId),
        enkryptReservedCreditsBalanceRedisKey(organizationId),
      ],
      [
        balanceMicrodollars,
        desiredMicrodollars,
        ENKRYPT_MIN_CALL_COST_MICRODOLLARS,
        ENKRYPT_CREDIT_RESERVATION_TTL_MS,
        reservationId,
      ]
    );
    const reservedMicrodollars = parseReservedMicrodollars(reply);
    if (reservedMicrodollars === null) {
      warnExceptInTest('[enkrypt-guardrail] credit reservation returned an invalid value', {
        organization_id: organizationId,
      });
      return fallback;
    }
    return {
      reservationId,
      reservedMicrodollars,
      maxCalls: Math.min(
        maxCalls,
        Math.floor(reservedMicrodollars / ENKRYPT_MIN_CALL_COST_MICRODOLLARS)
      ),
    };
  } catch (error) {
    warnExceptInTest('[enkrypt-guardrail] credit reservation failed; using the default call cap', {
      organization_id: organizationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return fallback;
  }
}

function organizationBalanceMicrodollars(payer: BalancePayer | undefined): number {
  if (!payer) return 0;
  return accountBalanceMicrodollars({
    total_microdollars_acquired: payer.totalMicrodollarsAcquired,
    microdollars_used: payer.microdollarsUsed,
  });
}

/**
 * A guardrail limited to a group applies when the member's groups cannot be read, so a failed
 * lookup scans rather than letting requests through unchecked.
 */
async function isInEnkryptInputGuardrailGroup(
  organizationId: string,
  settings: BalanceAndOrgSettings['settings'],
  memberGroupIds: () => Promise<readonly string[]>
): Promise<boolean> {
  if (enkryptInputGuardrailGroupId(settings) === null) return true;
  try {
    return enkryptInputGuardrailAppliesTo(settings, await memberGroupIds());
  } catch (error) {
    warnExceptInTest('[enkrypt-guardrail] member groups unavailable; scanning the request', {
      organization_id: organizationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

/**
 * An organization with an input guardrail must have at least one Enkrypt credit, and enough
 * unreserved balance to reserve its call budget, before Enkrypt is called, even when the request
 * itself is free, BYOK, or exempt from paid-usage checks. The check uses the organization balance,
 * not the member's allowance. An input guardrail limited to a group that the member is not in does
 * not apply to them.
 */
export async function admitEnkryptGuardrail(
  caller: GatewayCaller,
  account: Pick<BalanceAndOrgSettings, 'settings' | 'payer'>,
  memberGroupIds: () => Promise<readonly string[]>
): Promise<EnkryptGuardrailAdmission> {
  if (caller.kind !== 'signed-in' || !caller.organizationId) {
    return { kind: 'admitted', inputGuardrail: null };
  }
  const { organizationId, user } = caller;
  const principalKiloUserId =
    isOrganizationBot(caller.botId) && caller.organizationId
      ? organizationBotUsageUserId(caller.organizationId)
      : user.id;
  const resolvedInputConfig = resolveEnkryptInputGuardrail(organizationId, account.settings);
  const inputConfig =
    resolvedInputConfig &&
    (await isInEnkryptInputGuardrailGroup(organizationId, account.settings, memberGroupIds))
      ? resolvedInputConfig
      : null;
  const balanceMicrodollars = organizationBalanceMicrodollars(account.payer);

  const reject = async (): Promise<EnkryptGuardrailAdmission> => {
    const response = (await isAutoTopUpInFlight({
      userId: principalKiloUserId,
      organizationId,
    }))
      ? topUpInProgressResponse()
      : enkryptOrganizationCreditsRequiredResponse(
          organizationId,
          fromMicrodollars(balanceMicrodollars)
        );
    return { kind: 'rejected', response };
  };

  if (inputConfig !== null && balanceMicrodollars < ENKRYPT_MIN_CALL_COST_MICRODOLLARS) {
    return reject();
  }
  if (inputConfig === null) {
    return { kind: 'admitted', inputGuardrail: null };
  }
  const creditReservation = await reserveEnkryptCredits(organizationId, balanceMicrodollars);
  if (creditReservation.maxCalls <= 0) {
    return reject();
  }
  return {
    kind: 'admitted',
    inputGuardrail: {
      organizationId,
      kiloUserId: principalKiloUserId,
      config: inputConfig,
      creditReservation,
    },
  };
}
