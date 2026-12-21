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
import {
  getDeferredRedisClient,
  getRedisClient,
  type RedisClient,
} from '@kilocode/web-shared/lib/redis';
import { enkryptReservedCreditsRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { EnkryptGuardrailRequest } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/verdict-cache';
import {
  ENKRYPT_MAX_CALLS_PER_REQUEST,
  ENKRYPT_MIN_CALL_COST_MICRODOLLARS,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/usage';
import { ENKRYPT_LIMIT_BOUNDS } from '@kilocode/web-shared/lib/ai-gateway/gateway-config';
import {
  releaseEnkryptCredits,
  type EnkryptCreditReservation,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/credit-reservation';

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

/**
 * Bounded TTL of an organization's credit reservation, covering the longest allowed scan and the
 * billing lag that spent holds cover.
 */
export const ENKRYPT_CREDIT_RESERVATION_TTL_MS =
  ENKRYPT_LIMIT_BOUNDS.timeout_ms.max + ENKRYPT_BILLING_LAG_MS;

/**
 * The key is a sorted set with one member per active or spent reservation, `state:amount:id`,
 * scored by its own expiry timestamp. `r` entries are in-flight reservations; `s` entries are
 * spent holds kept until their Enkrypt debit posts, with expiry as a backstop for billing lag.
 * Expired entries are pruned by score, so a steady stream of new reservations never extends the
 * hold of an older spent reservation past its billing-lag window.
 *
 * The script is idempotent by reservation id: a retried command for a reservation that already
 * committed returns its committed amount instead of adding a second entry.
 */
const RESERVE_CREDITS_SCRIPT = `
local nowParts = redis.call('TIME')
local now = tonumber(nowParts[1]) * 1000 + math.floor(tonumber(nowParts[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
local existing = redis.call('ZRANGE', KEYS[1], 0, -1)
for _, member in ipairs(existing) do
  local state, amountText, id = string.match(member, '^([rs]):([^:]+):(.+)$')
  if state == 'r' and id == ARGV[5] then
    local amount = tonumber(amountText)
    if amount then
      return amount
    end
  end
end
local current = 0
for _, member in ipairs(existing) do
  local state, amountText, id = string.match(member, '^([rs]):([^:]+):(.+)$')
  local amount = tonumber(amountText)
  if amount then
    current = current + amount
  end
end
local balance = tonumber(ARGV[1])
local available = balance - current
local minCost = tonumber(ARGV[3])
local units = math.floor(available / minCost)
if units <= 0 then
  if redis.call('ZCARD', KEYS[1]) == 0 then
    redis.call('DEL', KEYS[1])
  end
  return 0
end
local reserve = math.min(tonumber(ARGV[2]), units * minCost)
local expiry = now + tonumber(ARGV[4])
local expiryString = string.format('%.0f', expiry)
redis.call('ZADD', KEYS[1], expiryString, 'r:' .. tostring(reserve) .. ':' .. ARGV[5])
local latest = redis.call('ZREVRANGE', KEYS[1], 0, 0, 'WITHSCORES')
redis.call('PEXPIREAT', KEYS[1], latest[2])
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
 * balance) atomically in Redis. A failed reply is retried with the same id, so a command that
 * committed despite a lost reply returns its committed amount instead of reserving twice or
 * overstating the call cap. A timed-out or invalid reply is released by id and rejected, since
 * its committed amount is unknown. Other Redis failures degrade to the per-request call cap
 * bounded by the balance.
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
  const keys = [enkryptReservedCreditsRedisKey(organizationId)];
  const args = [
    balanceMicrodollars,
    desiredMicrodollars,
    ENKRYPT_MIN_CALL_COST_MICRODOLLARS,
    ENKRYPT_CREDIT_RESERVATION_TTL_MS,
    reservationId,
  ];
  let reservedMicrodollars: number | null = null;
  let scriptExecuted = false;
  let possiblyCommitted = false;
  let failureMessage: string | undefined;
  const attempt = async (getClient: () => Promise<RedisClient>): Promise<boolean> => {
    try {
      const client = await getClient();
      const reply = await client.eval(RESERVE_CREDITS_SCRIPT, keys, args);
      scriptExecuted = true;
      reservedMicrodollars = parseReservedMicrodollars(reply);
      return reservedMicrodollars !== null;
    } catch (error) {
      failureMessage = error instanceof Error ? error.message : String(error);
      if (
        error instanceof Error &&
        (error.name === 'TimeoutError' || error.name === 'AbortError')
      ) {
        possiblyCommitted = true;
      }
      return false;
    }
  };
  if (!(await attempt(getRedisClient)) && reservedMicrodollars === null) {
    await attempt(getDeferredRedisClient);
  }
  if (reservedMicrodollars === null) {
    const ambiguous = scriptExecuted || possiblyCommitted;
    const result = ambiguous ? { ...fallback, maxCalls: 0 } : fallback;
    if (ambiguous) {
      await releaseEnkryptCredits(organizationId, result, 0);
    }
    if (failureMessage !== undefined) {
      warnExceptInTest('[enkrypt-guardrail] credit reservation failed', {
        organization_id: organizationId,
        error: failureMessage,
      });
    } else {
      warnExceptInTest('[enkrypt-guardrail] credit reservation returned an invalid value', {
        organization_id: organizationId,
      });
    }
    return result;
  }
  return {
    reservationId,
    reservedMicrodollars,
    maxCalls: Math.min(
      maxCalls,
      Math.floor(reservedMicrodollars / ENKRYPT_MIN_CALL_COST_MICRODOLLARS)
    ),
  };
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
    if (creditReservation.reservedMicrodollars > 0) {
      await releaseEnkryptCredits(organizationId, creditReservation, 0);
    }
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
