import 'server-only';

import { and, asc, eq, inArray, sql } from 'drizzle-orm';

import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import {
  isImpactConfigured,
  sendImpactConversionPayload,
  type ImpactConversionPayload,
  type ImpactDispatchResult,
} from '@/lib/impact';
import {
  isImpactAdvocateConfigured,
  sendImpactAdvocateRewardLookupPayload,
  sendImpactAdvocateRewardRedemptionPayload,
  type ImpactAdvocateDispatchResult,
} from '@/lib/impact/advocate';
import { logImpactReferralDebug } from '@/lib/impact/debug';
import {
  impact_advocate_reward_redemptions,
  impact_conversion_reports,
  impact_referral_rewards,
  kilocode_users,
} from '@kilocode/db/schema';
import {
  ImpactAdvocateProgramKey,
  ImpactAdvocateRewardRedemptionState,
  ImpactConversionReportState,
  ImpactReferralProduct,
  ImpactReferralRewardKind,
  ImpactReferralRewardStatus,
  getImpactAdvocateProgramKeyForProduct,
} from '@kilocode/db/schema-types';

/**
 * Delivery of queued Impact referral work: Impact Performance conversion
 * reports and Impact Advocate reward redemptions. Both are database-backed
 * outboxes drained by the affiliate-events cron, and both are shared by every
 * referral product, so eligibility and reward decisions deliberately live in
 * the product modules rather than here.
 */

type DatabaseClient = typeof db | DrizzleTransaction;

const IMPACT_ADVOCATE_KILO_PASS_REWARD_UNIT = 'Kilo Pass Bonus Credits';

/** Local reward statuses that can still be fulfilled, so Impact reporting may follow. */
const REDEEMABLE_KILO_PASS_REWARD_STATUSES: ImpactReferralRewardStatus[] = [
  ImpactReferralRewardStatus.Pending,
  ImpactReferralRewardStatus.Earned,
  ImpactReferralRewardStatus.Applied,
];

function isRedeemableReferralRewardStatus(status: ImpactReferralRewardStatus): boolean {
  return REDEEMABLE_KILO_PASS_REWARD_STATUSES.includes(status);
}

/**
 * A blocked redemption is terminal and non-retryable, so the payout stops until
 * someone acts. Report it to Sentry with non-sensitive identifiers only.
 */
const logBlockedRewardRedemption = sentryLogger(
  'impact_advocate_reward_redemption_blocked',
  'error'
);

export type ImpactConversionReportDispatchSummary = {
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
};

export type ImpactAdvocateRewardRedemptionDispatchSummary = {
  claimed: number;
  redeemed: number;
  retried: number;
  failed: number;
};

export type AdverseReferralPaymentReason = 'chargeback' | 'refund' | 'fraud';

function outboxBackoffDelayMs(attemptCount: number): number {
  const maxDelayMs = 60 * 60 * 1000;
  const initialDelayMs = 60 * 1000;
  return Math.min(initialDelayMs * 2 ** Math.max(attemptCount, 0), maxDelayMs);
}

function nextOutboxRetryAt(attemptCount: number): string {
  return new Date(Date.now() + outboxBackoffDelayMs(attemptCount)).toISOString();
}

function nextOutboxClaimExpiresAt(): string {
  return new Date(Date.now() + 15 * 60 * 1000).toISOString();
}

export function getRewardBearingReferralConfigurationState() {
  const impactPerformanceConfigured = isImpactConfigured();
  const impactAdvocateConfigured = isImpactAdvocateConfigured({
    product: ImpactReferralProduct.KiloPass,
  });

  return {
    impactPerformanceConfigured,
    impactAdvocateConfigured,
    isConfigured: impactPerformanceConfigured && impactAdvocateConfigured,
  };
}

export function logRewardBearingReferralConfigurationFailure(params: {
  sourcePaymentId?: string;
  conversionId?: string;
  rewardId?: string;
  userId?: string;
}): void {
  const configurationState = getRewardBearingReferralConfigurationState();
  console.error('[impact-referrals] reward-bearing referral configuration is incomplete', {
    ...params,
    impactPerformanceConfigured: configurationState.impactPerformanceConfigured,
    impactAdvocateConfigured: configurationState.impactAdvocateConfigured,
  });
}

function getObjectProperty(record: unknown, key: string): unknown {
  if (typeof record !== 'object' || record === null) {
    return undefined;
  }

  if (!Object.prototype.hasOwnProperty.call(record, key)) {
    return undefined;
  }

  return Reflect.get(record, key);
}

function getCaseInsensitiveObjectProperty(record: unknown, key: string): unknown {
  if (typeof record !== 'object' || record === null) {
    return undefined;
  }

  const keys = Object.keys(record);
  const matchedKey = keys.find(candidate => candidate.toLowerCase() === key.toLowerCase());
  return matchedKey ? Reflect.get(record, matchedKey) : undefined;
}

function getStringProperty(record: unknown, keys: string[]): string | null {
  for (const key of keys) {
    const value = getCaseInsensitiveObjectProperty(record, key);
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function getNumberProperty(record: unknown, keys: string[]): number | null {
  for (const key of keys) {
    const value = getCaseInsensitiveObjectProperty(record, key);
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function rewardHasUnit(reward: unknown, unit: string): boolean {
  const unitValue =
    getStringProperty(reward, ['unit', 'Unit', 'currency']) ??
    getStringProperty(getCaseInsensitiveObjectProperty(reward, 'credit'), ['unit', 'Unit']) ??
    getStringProperty(getCaseInsensitiveObjectProperty(reward, 'value'), ['unit', 'Unit']);
  return !unitValue || unitValue.toLowerCase() === unit.toLowerCase();
}

function rewardHasAmount(reward: unknown, amount: number): boolean {
  const amountValue =
    getNumberProperty(reward, ['amount', 'Amount', 'remainingAmount', 'RemainingAmount']) ??
    getNumberProperty(getCaseInsensitiveObjectProperty(reward, 'credit'), ['amount', 'Amount']) ??
    getNumberProperty(getCaseInsensitiveObjectProperty(reward, 'value'), ['amount', 'Amount']);
  return amountValue === null || amountValue >= amount;
}

function rewardIsCredit(reward: unknown): boolean {
  const type = getStringProperty(reward, ['type', 'Type', 'rewardType', 'RewardType']);
  return !type || type.toUpperCase() === 'CREDIT';
}

function rewardIsRedeemable(reward: unknown): boolean {
  const status = getStringProperty(reward, ['status', 'Status', 'state', 'State']);
  if (status) {
    const normalizedStatus = status.toUpperCase().replaceAll(' ', '_');
    if (
      normalizedStatus === 'REDEEMED' ||
      normalizedStatus === 'CANCELLED' ||
      normalizedStatus === 'CANCELED'
    ) {
      return false;
    }
  }

  const redeemed = getCaseInsensitiveObjectProperty(reward, 'redeemed');
  if (redeemed === true) return false;

  const terminalTimestamps = [
    'redeemedAt',
    'dateRedeemed',
    'cancelledAt',
    'canceledAt',
    'dateCancelled',
    'dateCanceled',
  ];
  return !terminalTimestamps.some(key => Boolean(getCaseInsensitiveObjectProperty(reward, key)));
}

function getImpactAdvocateRewardId(reward: unknown): string | null {
  return getStringProperty(reward, ['id', 'Id', 'ID', 'rewardId', 'RewardId']);
}

function selectImpactAdvocateRewardId(params: {
  rewards: unknown[];
  amount: number;
  unit: string;
  excludeRewardIds?: ReadonlySet<string>;
}): string | null {
  for (const reward of params.rewards) {
    const rewardId = getImpactAdvocateRewardId(reward);
    if (
      rewardId &&
      !params.excludeRewardIds?.has(rewardId) &&
      rewardIsCredit(reward) &&
      rewardHasUnit(reward, params.unit) &&
      rewardHasAmount(reward, params.amount) &&
      rewardIsRedeemable(reward)
    ) {
      return rewardId;
    }
  }

  return null;
}

function isAlreadyRedeemedResponse(responseBody: string | null | undefined): boolean {
  const normalized = responseBody?.toLowerCase() ?? '';
  return normalized.includes('already') && normalized.includes('redeem');
}

type ImpactAdvocateRewardRedemptionCandidate = {
  id: string;
  beneficiaryUserId: string;
  rewardAmountUsd: number | null;
  status: ImpactReferralRewardStatus;
  product: ImpactReferralProduct;
  rewardKind: ImpactReferralRewardKind;
  email: string;
};

function buildImpactAdvocateRewardRedemptionValues(
  reward: ImpactAdvocateRewardRedemptionCandidate
): typeof impact_advocate_reward_redemptions.$inferInsert | null {
  const isRedeemableKiloPassReward =
    reward.product === ImpactReferralProduct.KiloPass &&
    reward.rewardKind === ImpactReferralRewardKind.KiloPassBonus &&
    isRedeemableReferralRewardStatus(reward.status) &&
    reward.rewardAmountUsd !== null &&
    reward.rewardAmountUsd > 0;

  if (!isRedeemableKiloPassReward) {
    return null;
  }

  const accountId = reward.email.trim();
  if (!accountId) {
    console.error('[impact-referrals] missing beneficiary email for Impact reward redemption', {
      rewardId: reward.id,
      beneficiaryUserId: reward.beneficiaryUserId,
    });
    return null;
  }

  return {
    reward_id: reward.id,
    dedupe_key: `impact-advocate-reward-redemption:${reward.id}`,
    beneficiary_user_id: reward.beneficiaryUserId,
    state: ImpactAdvocateRewardRedemptionState.Queued,
    request_payload: {
      programKey: getImpactAdvocateProgramKeyForProduct(reward.product),
      lookup: {
        accountId,
        userId: accountId,
        rewardTypeFilter: 'CREDIT',
      },
      redemption: {
        amount: reward.rewardAmountUsd,
        unit: IMPACT_ADVOCATE_KILO_PASS_REWARD_UNIT,
      },
    } satisfies Record<string, unknown>,
  };
}

/**
 * Queue Impact Advocate reward redemption so Impact reporting matches local
 * allocation state. Redemption is reporting-only: it never gates local reward
 * eligibility, application, cancellation, or reversal.
 */
export async function queueImpactAdvocateRewardRedemption(params: {
  rewardId: string;
  database: DatabaseClient;
}): Promise<void> {
  const [reward] = await params.database
    .select({
      id: impact_referral_rewards.id,
      beneficiaryUserId: impact_referral_rewards.beneficiary_user_id,
      rewardAmountUsd: impact_referral_rewards.reward_amount_usd,
      status: impact_referral_rewards.status,
      product: impact_referral_rewards.product,
      rewardKind: impact_referral_rewards.reward_kind,
      email: kilocode_users.google_user_email,
    })
    .from(impact_referral_rewards)
    .innerJoin(kilocode_users, eq(kilocode_users.id, impact_referral_rewards.beneficiary_user_id))
    .where(eq(impact_referral_rewards.id, params.rewardId))
    .limit(1);

  if (!reward) {
    return;
  }

  const values = buildImpactAdvocateRewardRedemptionValues(reward);
  if (!values) {
    return;
  }

  await params.database
    .insert(impact_advocate_reward_redemptions)
    .values(values)
    .onConflictDoNothing({ target: [impact_advocate_reward_redemptions.reward_id] });
}

type ImpactAdvocateRewardRedemptionRequestPayload = {
  programKey: typeof ImpactAdvocateProgramKey.KiloPass;
  lookup: {
    accountId: string;
    userId: string;
    rewardTypeFilter: 'CREDIT';
  };
  redemption: {
    amount: number;
    unit: string;
  };
};

function isImpactConversionPayload(payload: unknown): payload is ImpactConversionPayload {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    typeof getObjectProperty(payload, 'CampaignId') === 'string' &&
    typeof getObjectProperty(payload, 'ActionTrackerId') === 'number' &&
    typeof getObjectProperty(payload, 'EventDate') === 'string' &&
    typeof getObjectProperty(payload, 'OrderId') === 'string'
  );
}

function isRewardRedemptionRequestPayload(
  payload: unknown
): payload is ImpactAdvocateRewardRedemptionRequestPayload {
  const lookup = getObjectProperty(payload, 'lookup');
  const redemption = getObjectProperty(payload, 'redemption');
  return (
    typeof lookup === 'object' &&
    lookup !== null &&
    typeof redemption === 'object' &&
    redemption !== null &&
    getObjectProperty(payload, 'programKey') === ImpactAdvocateProgramKey.KiloPass &&
    typeof getObjectProperty(lookup, 'accountId') === 'string' &&
    typeof getObjectProperty(lookup, 'userId') === 'string' &&
    getObjectProperty(lookup, 'rewardTypeFilter') === 'CREDIT' &&
    typeof getObjectProperty(redemption, 'amount') === 'number' &&
    typeof getObjectProperty(redemption, 'unit') === 'string'
  );
}

/**
 * Rows queued before the KiloClaw referral program was retired carry either no
 * program key or the KiloClaw one. They must never be redeemed against another
 * program, so they terminate instead of being retried forever.
 */
function targetsRetiredAdvocateProgram(payload: unknown): boolean {
  const programKey = getObjectProperty(payload, 'programKey');
  return programKey === undefined || programKey === ImpactAdvocateProgramKey.KiloClaw;
}

function buildFailurePayload(result: ImpactAdvocateDispatchResult): Record<string, unknown> {
  return {
    failureKind: result.ok ? null : result.failureKind,
    responseBody: result.responseBody ?? null,
    error: result.ok ? null : (result.error ?? null),
  };
}

const IMPACT_ADVOCATE_REWARD_REDEMPTION_DISPATCH_CONCURRENCY = 10;
const IMPACT_CONVERSION_REPORT_DISPATCH_CONCURRENCY = 10;

function settleWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  if (items.length === 0) return Promise.resolve([]);
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let nextIndex = 0;
  const run = async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      const item = items[index];
      if (item === undefined) return;
      try {
        results[index] = { status: 'fulfilled', value: await worker(item) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  };
  const runnerCount = Math.min(Math.max(concurrency, 1), items.length);
  return Promise.all(Array.from({ length: runnerCount }, () => run())).then(() => results);
}

type ClaimedImpactAdvocateRewardRedemptionRow = {
  id: string;
  reward_id: string;
  beneficiary_user_id: string;
  impact_reward_id: string | null;
  request_payload: unknown;
  attempt_count: number;
  created_at: string | Date;
};

type ReadyImpactAdvocateLookup = {
  candidate: {
    row: ClaimedImpactAdvocateRewardRedemptionRow;
    attemptCount: number;
    payload: ImpactAdvocateRewardRedemptionRequestPayload;
  };
  impactRewardId: string;
  persistedImpactRewardId: string | null;
  lookupResult: ImpactAdvocateDispatchResult;
};

type ImpactAdvocateRewardRedemptionCompletion = {
  id: string;
  outcome: 'redeemed' | 'retried' | 'failed';
  state: ImpactAdvocateRewardRedemptionState;
  attemptCount: number;
  setNextRetryAt: boolean;
  nextRetryAt: string | null;
  setResponseStatusCode: boolean;
  responseStatusCode: number | null;
  setLookupResponsePayload: boolean;
  lookupResponsePayload: Record<string, unknown> | null;
  setRedeemResponsePayload: boolean;
  redeemResponsePayload: Record<string, unknown> | null;
  impactRewardId: string | null;
  redeemedAt: string | null;
};

type ImpactRewardIdSelection = {
  redemptionId: string;
  impactRewardId: string;
  lookupResponsePayload: Record<string, unknown>;
};

function claimedRowTimestamp(value: string | Date): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

function buildRewardRedemptionFailureCompletion(params: {
  redemptionId: string;
  attemptCount: number;
  result: ImpactAdvocateDispatchResult;
  stage: 'lookup' | 'redeem';
  terminal?: boolean;
}): ImpactAdvocateRewardRedemptionCompletion {
  const terminal =
    params.terminal ?? (!params.result.ok && params.result.failureKind === 'http_4xx');
  const responsePayload = buildFailurePayload(params.result);

  if (terminal) {
    console.error('[impact-referrals] Impact Advocate reward redemption failed permanently', {
      redemptionId: params.redemptionId,
      stage: params.stage,
      statusCode: params.result.ok ? null : (params.result.statusCode ?? null),
      failureKind: params.result.ok ? null : params.result.failureKind,
    });
  }

  const isLookup = params.stage === 'lookup';
  return {
    id: params.redemptionId,
    outcome: terminal ? 'failed' : 'retried',
    state: terminal
      ? ImpactAdvocateRewardRedemptionState.Failed
      : ImpactAdvocateRewardRedemptionState.Retrying,
    attemptCount: params.attemptCount,
    setNextRetryAt: true,
    nextRetryAt: terminal ? null : nextOutboxRetryAt(params.attemptCount),
    setResponseStatusCode: true,
    responseStatusCode: params.result.ok ? null : (params.result.statusCode ?? null),
    setLookupResponsePayload: isLookup,
    lookupResponsePayload: isLookup ? responsePayload : null,
    setRedeemResponsePayload: !isLookup,
    redeemResponsePayload: isLookup ? null : responsePayload,
    impactRewardId: null,
    redeemedAt: null,
  };
}

const IMPACT_ADVOCATE_REWARD_SELECTION_LOCK_PREFIX = 'impact-advocate-reward-selection';

type PersistedImpactRewardReservationRow = {
  id: string;
  impact_reward_id: string;
  request_payload: unknown;
};

function impactAdvocateKey(payload: ImpactAdvocateRewardRedemptionRequestPayload): string {
  return `${payload.programKey}\u0000${payload.lookup.accountId}`;
}

function impactAdvocateSelectionLockKey(
  payload: ImpactAdvocateRewardRedemptionRequestPayload
): string {
  return `${IMPACT_ADVOCATE_REWARD_SELECTION_LOCK_PREFIX}:${payload.programKey}:${payload.lookup.accountId}`;
}

function addReservedImpactRewardId(
  reservedByAdvocate: Map<string, Set<string>>,
  advocateKey: string,
  impactRewardId: string
): void {
  let reserved = reservedByAdvocate.get(advocateKey);
  if (!reserved) {
    reserved = new Set<string>();
    reservedByAdvocate.set(advocateKey, reserved);
  }
  reserved.add(impactRewardId);
}

/**
 * Serialize reward selection per advocate across concurrent dispatcher
 * invocations. Materializing distinct 64-bit hash lock IDs in ascending order
 * acquires every batch lock in one round-trip without deadlocking when two
 * batches overlap on multiple advocates.
 */
async function lockImpactAdvocateRewardSelections(
  database: DatabaseClient,
  lockKeys: string[]
): Promise<void> {
  if (lockKeys.length === 0) return;
  const lockKeyValues = lockKeys.map(key => sql`(${key}::text)`);
  await database.execute(sql`
    WITH ordered_locks AS MATERIALIZED (
      SELECT DISTINCT hashtextextended(v.lock_key, 0) AS lock_id
      FROM (
        VALUES ${sql.join(lockKeyValues, sql`, `)}
      ) AS v(lock_key)
      ORDER BY lock_id
    )
    SELECT pg_advisory_xact_lock(lock_id)
    FROM ordered_locks
  `);
}

/**
 * Load every persisted Impact reward ID for the batch's beneficiaries under
 * the advocate advisory lock so sibling rows waiting in retry backoff, claimed
 * by another batch, or already redeemed cannot have their Impact reward
 * selected a second time.
 */
async function loadPersistedImpactRewardIds(
  database: DatabaseClient,
  beneficiaryUserIds: string[]
): Promise<{
  reservedByAdvocate: Map<string, Set<string>>;
  persistedByRedemptionId: Map<string, string>;
}> {
  const reservedByAdvocate = new Map<string, Set<string>>();
  const persistedByRedemptionId = new Map<string, string>();
  if (beneficiaryUserIds.length === 0) {
    return { reservedByAdvocate, persistedByRedemptionId };
  }

  const beneficiaryIdValues = beneficiaryUserIds.map(id => sql`${id}`);
  const { rows } = await database.execute<PersistedImpactRewardReservationRow>(sql`
    SELECT ${impact_advocate_reward_redemptions.id},
           ${impact_advocate_reward_redemptions.impact_reward_id},
           ${impact_advocate_reward_redemptions.request_payload}
    FROM ${impact_advocate_reward_redemptions}
    WHERE ${impact_advocate_reward_redemptions.beneficiary_user_id} IN (${sql.join(beneficiaryIdValues, sql`, `)})
      AND ${impact_advocate_reward_redemptions.impact_reward_id} IS NOT NULL
      AND btrim(${impact_advocate_reward_redemptions.impact_reward_id}) <> ''
  `);

  for (const row of rows) {
    const impactRewardId = row.impact_reward_id?.trim();
    if (!impactRewardId || !isRewardRedemptionRequestPayload(row.request_payload)) {
      continue;
    }
    persistedByRedemptionId.set(row.id, impactRewardId);
    addReservedImpactRewardId(
      reservedByAdvocate,
      impactAdvocateKey(row.request_payload),
      impactRewardId
    );
  }

  return { reservedByAdvocate, persistedByRedemptionId };
}

async function persistSelectedImpactRewardIds(
  database: DatabaseClient,
  selections: ImpactRewardIdSelection[]
): Promise<void> {
  if (selections.length === 0) return;
  const values = selections.map(
    selection => sql`(
      ${selection.redemptionId}::uuid,
      ${selection.impactRewardId}::text,
      ${JSON.stringify(selection.lookupResponsePayload)}::jsonb
    )`
  );
  await database.execute(sql`
    UPDATE ${impact_advocate_reward_redemptions} AS redemption
    SET impact_reward_id = v.impact_reward_id,
        lookup_response_payload = v.lookup_response_payload,
        updated_at = now()
    FROM (
      VALUES ${sql.join(values, sql`, `)}
    ) AS v(id, impact_reward_id, lookup_response_payload)
    WHERE redemption.id = v.id
      AND (
        redemption.impact_reward_id IS NULL
        OR btrim(redemption.impact_reward_id) = ''
      )
  `);
}

async function persistRewardRedemptionCompletions(
  completions: ImpactAdvocateRewardRedemptionCompletion[]
): Promise<void> {
  if (completions.length === 0) return;
  const values = completions.map(
    completion => sql`(
      ${completion.id}::uuid,
      ${completion.state}::text,
      ${completion.attemptCount}::int,
      ${completion.setNextRetryAt}::boolean,
      ${completion.nextRetryAt}::timestamptz,
      ${completion.setResponseStatusCode}::boolean,
      ${completion.responseStatusCode}::int,
      ${completion.setLookupResponsePayload}::boolean,
      ${
        completion.lookupResponsePayload === null
          ? null
          : JSON.stringify(completion.lookupResponsePayload)
      }::jsonb,
      ${completion.setRedeemResponsePayload}::boolean,
      ${
        completion.redeemResponsePayload === null
          ? null
          : JSON.stringify(completion.redeemResponsePayload)
      }::jsonb,
      ${completion.impactRewardId}::text,
      ${completion.redeemedAt}::timestamptz
    )`
  );
  await db.execute(sql`
    UPDATE ${impact_advocate_reward_redemptions} AS redemption
    SET state = v.state,
        attempt_count = v.attempt_count,
        next_retry_at = CASE
          WHEN v.set_next_retry_at THEN v.next_retry_at
          ELSE redemption.next_retry_at
        END,
        response_status_code = CASE
          WHEN v.set_response_status_code THEN v.response_status_code
          ELSE redemption.response_status_code
        END,
        lookup_response_payload = CASE
          WHEN v.set_lookup_response_payload THEN v.lookup_response_payload
          ELSE redemption.lookup_response_payload
        END,
        redeem_response_payload = CASE
          WHEN v.set_redeem_response_payload THEN v.redeem_response_payload
          ELSE redemption.redeem_response_payload
        END,
        impact_reward_id = COALESCE(v.impact_reward_id, redemption.impact_reward_id),
        redeemed_at = COALESCE(v.redeemed_at, redemption.redeemed_at),
        updated_at = now()
    FROM (
      VALUES ${sql.join(values, sql`, `)}
    ) AS v(
      id,
      state,
      attempt_count,
      set_next_retry_at,
      next_retry_at,
      set_response_status_code,
      response_status_code,
      set_lookup_response_payload,
      lookup_response_payload,
      set_redeem_response_payload,
      redeem_response_payload,
      impact_reward_id,
      redeemed_at
    )
    WHERE redemption.id = v.id
  `);
}

async function queueMissingImpactAdvocateRewardRedemptions(limit: number): Promise<void> {
  if (limit <= 0) {
    return;
  }

  const rows = await db
    .select({
      id: impact_referral_rewards.id,
      beneficiaryUserId: impact_referral_rewards.beneficiary_user_id,
      rewardAmountUsd: impact_referral_rewards.reward_amount_usd,
      status: impact_referral_rewards.status,
      product: impact_referral_rewards.product,
      rewardKind: impact_referral_rewards.reward_kind,
      email: kilocode_users.google_user_email,
    })
    .from(impact_referral_rewards)
    .innerJoin(kilocode_users, eq(kilocode_users.id, impact_referral_rewards.beneficiary_user_id))
    .where(
      and(
        eq(impact_referral_rewards.product, ImpactReferralProduct.KiloPass),
        eq(impact_referral_rewards.reward_kind, ImpactReferralRewardKind.KiloPassBonus),
        inArray(impact_referral_rewards.status, REDEEMABLE_KILO_PASS_REWARD_STATUSES),
        sql`${impact_referral_rewards.reward_amount_usd} > 0`,
        sql`NOT EXISTS (
          SELECT 1
          FROM ${impact_advocate_reward_redemptions}
          WHERE ${impact_advocate_reward_redemptions.reward_id} = ${impact_referral_rewards.id}
        )`
      )
    )
    .orderBy(asc(impact_referral_rewards.earned_at), asc(impact_referral_rewards.created_at))
    .limit(limit);

  const values = rows
    .map(buildImpactAdvocateRewardRedemptionValues)
    .filter((row): row is NonNullable<typeof row> => row !== null);
  if (values.length === 0) {
    return;
  }

  await db
    .insert(impact_advocate_reward_redemptions)
    .values(values)
    .onConflictDoNothing({ target: [impact_advocate_reward_redemptions.reward_id] });
}

export async function dispatchQueuedImpactAdvocateRewardRedemptions(params?: {
  limit?: number;
}): Promise<ImpactAdvocateRewardRedemptionDispatchSummary> {
  const limit = params?.limit ?? 100;
  await queueMissingImpactAdvocateRewardRedemptions(limit);
  const nowIso = new Date().toISOString();
  const { rows: rawClaimedRows } = await db.execute<ClaimedImpactAdvocateRewardRedemptionRow>(sql`
    WITH claimed AS (
      SELECT candidate.id
      FROM ${impact_advocate_reward_redemptions} AS candidate
      WHERE (
          candidate.state = ${ImpactAdvocateRewardRedemptionState.Queued}
          OR candidate.state = ${ImpactAdvocateRewardRedemptionState.Retrying}
        )
        AND (
          candidate.next_retry_at IS NULL
          OR candidate.next_retry_at <= ${nowIso}
        )
      ORDER BY candidate.created_at, candidate.id
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE ${impact_advocate_reward_redemptions} AS redemption
    SET state = ${ImpactAdvocateRewardRedemptionState.Retrying},
        next_retry_at = ${nextOutboxClaimExpiresAt()},
        updated_at = now()
    FROM claimed
    WHERE redemption.id = claimed.id
    RETURNING
      redemption.id,
      redemption.reward_id,
      redemption.beneficiary_user_id,
      redemption.impact_reward_id,
      redemption.request_payload,
      redemption.attempt_count,
      redemption.created_at
  `);

  const claimedRows = [...rawClaimedRows].sort((left, right) => {
    const leftTime = claimedRowTimestamp(left.created_at);
    const rightTime = claimedRowTimestamp(right.created_at);
    if (leftTime !== rightTime) return leftTime - rightTime;
    return left.id.localeCompare(right.id);
  });

  const summary: ImpactAdvocateRewardRedemptionDispatchSummary = {
    claimed: claimedRows.length,
    redeemed: 0,
    retried: 0,
    failed: 0,
  };

  if (claimedRows.length === 0) {
    return summary;
  }

  // One bulk lookup keeps the dispatcher's database work constant as the batch grows.
  const rewardIds = [...new Set(claimedRows.map(row => row.reward_id))];
  const rewardRows = await db
    .select({
      id: impact_referral_rewards.id,
      status: impact_referral_rewards.status,
    })
    .from(impact_referral_rewards)
    .where(inArray(impact_referral_rewards.id, rewardIds));
  const rewardStatusById = new Map(rewardRows.map(row => [row.id, row.status]));

  const completions: ImpactAdvocateRewardRedemptionCompletion[] = [];
  const lookupCandidates: Array<{
    row: ClaimedImpactAdvocateRewardRedemptionRow;
    attemptCount: number;
    payload: ImpactAdvocateRewardRedemptionRequestPayload;
  }> = [];

  for (const row of claimedRows) {
    const attemptCount = row.attempt_count + 1;
    if (!isRewardRedemptionRequestPayload(row.request_payload)) {
      const error = targetsRetiredAdvocateProgram(row.request_payload)
        ? 'retired_advocate_program'
        : row.request_payload === null
          ? 'missing_request_payload'
          : 'invalid_request_payload';
      completions.push({
        id: row.id,
        outcome: 'failed',
        state: ImpactAdvocateRewardRedemptionState.Failed,
        attemptCount,
        setNextRetryAt: false,
        nextRetryAt: null,
        setResponseStatusCode: false,
        responseStatusCode: null,
        setLookupResponsePayload: false,
        lookupResponsePayload: null,
        setRedeemResponsePayload: true,
        redeemResponsePayload: { error },
        impactRewardId: null,
        redeemedAt: null,
      });
      continue;
    }

    const rewardStatus = rewardStatusById.get(row.reward_id);
    if (rewardStatus === undefined || !isRedeemableReferralRewardStatus(rewardStatus)) {
      completions.push({
        id: row.id,
        outcome: 'failed',
        state: ImpactAdvocateRewardRedemptionState.Failed,
        attemptCount,
        setNextRetryAt: true,
        nextRetryAt: null,
        setResponseStatusCode: true,
        responseStatusCode: null,
        setLookupResponsePayload: false,
        lookupResponsePayload: null,
        setRedeemResponsePayload: true,
        redeemResponsePayload: {
          error: rewardStatus ? 'referral_reward_not_redeemable' : 'referral_reward_not_found',
          rewardStatus: rewardStatus ?? null,
        },
        impactRewardId: null,
        redeemedAt: null,
      });
      logBlockedRewardRedemption('impact_advocate_reward_redeem_stopped_by_local_state', {
        redemptionId: row.id,
        rewardId: row.reward_id,
        rewardStatus: rewardStatus ?? null,
      });
      continue;
    }

    lookupCandidates.push({ row, attemptCount, payload: row.request_payload });
  }

  const lookupSettled = await settleWithConcurrency(
    lookupCandidates,
    IMPACT_ADVOCATE_REWARD_REDEMPTION_DISPATCH_CONCURRENCY,
    async candidate => {
      const lookupResult = await sendImpactAdvocateRewardLookupPayload(candidate.payload.lookup, {
        programKey: candidate.payload.programKey,
      });
      if (!lookupResult.ok) {
        return {
          kind: 'completion' as const,
          completion: buildRewardRedemptionFailureCompletion({
            redemptionId: candidate.row.id,
            attemptCount: candidate.attemptCount,
            result: lookupResult,
            stage: 'lookup',
          }),
        };
      }

      return {
        kind: 'lookup' as const,
        candidate,
        persistedImpactRewardId: candidate.row.impact_reward_id?.trim() || null,
        lookupResult,
      };
    }
  );
  let unexpectedError: unknown;
  let hasUnexpectedError = false;
  const lookupOutcomes: Array<
    Exclude<(typeof lookupSettled)[number], { status: 'rejected' }>['value']
  > = [];
  for (const settled of lookupSettled) {
    if (settled.status === 'fulfilled') {
      lookupOutcomes.push(settled.value);
    } else if (!hasUnexpectedError) {
      unexpectedError = settled.reason;
      hasUnexpectedError = true;
    }
  }

  const readyLookups: ReadyImpactAdvocateLookup[] = [];
  const selectionOutcomes: Array<Extract<(typeof lookupOutcomes)[number], { kind: 'lookup' }>> = [];

  for (const outcome of lookupOutcomes) {
    if (outcome.kind === 'completion') {
      completions.push(outcome.completion);
      continue;
    }
    if (outcome.persistedImpactRewardId) {
      readyLookups.push({
        candidate: outcome.candidate,
        impactRewardId: outcome.persistedImpactRewardId,
        persistedImpactRewardId: outcome.persistedImpactRewardId,
        lookupResult: outcome.lookupResult,
      });
      continue;
    }
    selectionOutcomes.push(outcome);
  }

  // Rows for the same advocate share one Impact reward pool. Serialize new
  // reward selection per advocate with transaction-scoped advisory locks, load
  // all persisted reward IDs across backoff/concurrent/completed rows, and
  // persist newly selected IDs before releasing the lock or calling redeem.
  if (selectionOutcomes.length > 0) {
    const selectionResult = await db.transaction(async tx => {
      const lockKeys = [
        ...new Set(
          selectionOutcomes.map(outcome =>
            impactAdvocateSelectionLockKey(outcome.candidate.payload)
          )
        ),
      ];
      await lockImpactAdvocateRewardSelections(tx, lockKeys);

      const beneficiaryUserIds = [
        ...new Set(selectionOutcomes.map(outcome => outcome.candidate.row.beneficiary_user_id)),
      ];
      const { reservedByAdvocate, persistedByRedemptionId } = await loadPersistedImpactRewardIds(
        tx,
        beneficiaryUserIds
      );

      for (const row of claimedRows) {
        if (!isRewardRedemptionRequestPayload(row.request_payload)) continue;
        const persistedImpactRewardId = row.impact_reward_id?.trim();
        if (!persistedImpactRewardId) continue;
        addReservedImpactRewardId(
          reservedByAdvocate,
          impactAdvocateKey(row.request_payload),
          persistedImpactRewardId
        );
      }

      const selectedReadyLookups: ReadyImpactAdvocateLookup[] = [];
      const selectionCompletions: ImpactAdvocateRewardRedemptionCompletion[] = [];
      const selectedImpactRewardIds: ImpactRewardIdSelection[] = [];

      for (const outcome of selectionOutcomes) {
        const { candidate, lookupResult } = outcome;
        const advocateKey = impactAdvocateKey(candidate.payload);
        const existingPersistedImpactRewardId =
          persistedByRedemptionId.get(candidate.row.id) ?? null;
        if (existingPersistedImpactRewardId) {
          selectedReadyLookups.push({
            candidate,
            impactRewardId: existingPersistedImpactRewardId,
            persistedImpactRewardId: existingPersistedImpactRewardId,
            lookupResult,
          });
          continue;
        }

        const impactRewardId = selectImpactAdvocateRewardId({
          rewards: lookupResult.rewards ?? [],
          amount: candidate.payload.redemption.amount,
          unit: candidate.payload.redemption.unit,
          excludeRewardIds: reservedByAdvocate.get(advocateKey),
        });
        if (!impactRewardId) {
          selectionCompletions.push({
            id: candidate.row.id,
            outcome: 'retried',
            state: ImpactAdvocateRewardRedemptionState.Retrying,
            attemptCount: candidate.attemptCount,
            setNextRetryAt: true,
            nextRetryAt: nextOutboxRetryAt(candidate.attemptCount),
            setResponseStatusCode: true,
            responseStatusCode: lookupResult.statusCode ?? null,
            setLookupResponsePayload: true,
            lookupResponsePayload: {
              error: 'impact_reward_not_found',
              responseBody: lookupResult.responseBody ?? null,
            },
            setRedeemResponsePayload: false,
            redeemResponsePayload: null,
            impactRewardId: null,
            redeemedAt: null,
          });
          continue;
        }

        addReservedImpactRewardId(reservedByAdvocate, advocateKey, impactRewardId);
        selectedReadyLookups.push({
          candidate,
          impactRewardId,
          persistedImpactRewardId: null,
          lookupResult,
        });
        selectedImpactRewardIds.push({
          redemptionId: candidate.row.id,
          impactRewardId,
          lookupResponsePayload: {
            selectedRewardId: impactRewardId,
            responseBody: lookupResult.responseBody ?? null,
          },
        });
      }

      await persistSelectedImpactRewardIds(tx, selectedImpactRewardIds);

      return {
        selectedReadyLookups,
        selectionCompletions,
      };
    });

    readyLookups.push(...selectionResult.selectedReadyLookups);
    completions.push(...selectionResult.selectionCompletions);
  }

  const redeemSettled = await settleWithConcurrency(
    readyLookups,
    IMPACT_ADVOCATE_REWARD_REDEMPTION_DISPATCH_CONCURRENCY,
    async item => {
      const redeemResult = await sendImpactAdvocateRewardRedemptionPayload(
        {
          rewardId: item.impactRewardId,
          ...item.candidate.payload.redemption,
        },
        { programKey: item.candidate.payload.programKey }
      );
      const isIdempotentAlreadyRedeemed =
        !redeemResult.ok &&
        item.persistedImpactRewardId === item.impactRewardId &&
        isAlreadyRedeemedResponse(redeemResult.responseBody);
      if (!redeemResult.ok && !isIdempotentAlreadyRedeemed) {
        return buildRewardRedemptionFailureCompletion({
          redemptionId: item.candidate.row.id,
          attemptCount: item.candidate.attemptCount,
          result: redeemResult,
          stage: 'redeem',
        });
      }

      return {
        id: item.candidate.row.id,
        outcome: 'redeemed' as const,
        state: ImpactAdvocateRewardRedemptionState.Redeemed,
        attemptCount: item.candidate.attemptCount,
        setNextRetryAt: true,
        nextRetryAt: null,
        setResponseStatusCode: true,
        responseStatusCode: redeemResult.statusCode ?? null,
        setLookupResponsePayload: true,
        lookupResponsePayload: {
          selectedRewardId: item.impactRewardId,
          responseBody: item.lookupResult.responseBody ?? null,
        },
        setRedeemResponsePayload: true,
        redeemResponsePayload: redeemResult.ok
          ? { responseBody: redeemResult.responseBody ?? null }
          : { alreadyRedeemed: true, responseBody: redeemResult.responseBody ?? null },
        impactRewardId: item.impactRewardId,
        redeemedAt: new Date().toISOString(),
      };
    }
  );
  for (const settled of redeemSettled) {
    if (settled.status === 'fulfilled') {
      completions.push(settled.value);
    } else if (!hasUnexpectedError) {
      unexpectedError = settled.reason;
      hasUnexpectedError = true;
    }
  }

  // One batched completion update for every claimed row keeps the dispatcher's
  // write work constant and leaves untouched payload/timestamp columns intact.
  await persistRewardRedemptionCompletions(completions);

  if (hasUnexpectedError) {
    throw unexpectedError;
  }

  for (const completion of completions) {
    if (completion.outcome === 'redeemed') {
      summary.redeemed++;
    } else if (completion.outcome === 'retried') {
      summary.retried++;
    } else {
      summary.failed++;
    }
  }

  return summary;
}

async function getImpactConversionReportById(
  reportId: string,
  database: DatabaseClient
): Promise<typeof impact_conversion_reports.$inferSelect | null> {
  const report = await database.query.impact_conversion_reports.findFirst({
    where: eq(impact_conversion_reports.id, reportId),
  });
  return report ?? null;
}

type ImpactConversionReportDispatchSource = Pick<
  typeof impact_conversion_reports.$inferSelect,
  'id' | 'conversion_id' | 'attempt_count' | 'request_payload'
>;

async function persistImpactConversionReportResult(params: {
  report: Pick<ImpactConversionReportDispatchSource, 'id' | 'conversion_id' | 'attempt_count'>;
  result: ImpactDispatchResult;
}): Promise<void> {
  const { report } = params;
  const attemptCount = report.attempt_count + 1;
  if (params.result.ok) {
    if ('skipped' in params.result) {
      logRewardBearingReferralConfigurationFailure({
        conversionId: report.conversion_id ?? undefined,
      });
      await db
        .update(impact_conversion_reports)
        .set({
          state: ImpactConversionReportState.Failed,
          attempt_count: attemptCount,
          next_retry_at: null,
          delivered_at: null,
          response_status_code: null,
          response_payload: {
            error: 'missing_reward_bearing_referral_configuration',
            delivery: params.result.skipped,
            responseBody: params.result.responseBody ?? null,
          } satisfies Record<string, unknown>,
        })
        .where(eq(impact_conversion_reports.id, report.id));
      return;
    }

    await db
      .update(impact_conversion_reports)
      .set({
        state: ImpactConversionReportState.Delivered,
        attempt_count: attemptCount,
        next_retry_at: null,
        delivered_at: new Date().toISOString(),
        response_status_code: null,
        response_payload: {
          delivery: params.result.delivery ?? null,
          responseBody: params.result.responseBody ?? null,
          ...('actionId' in params.result ? { actionId: params.result.actionId } : {}),
          ...('submissionUri' in params.result
            ? { submissionUri: params.result.submissionUri }
            : {}),
        } satisfies Record<string, unknown>,
      })
      .where(eq(impact_conversion_reports.id, report.id));
    return;
  }

  const isTerminalFailure = params.result.failureKind === 'http_4xx';
  if (isTerminalFailure) {
    console.error('[impact-referrals] Impact conversion report failed permanently', {
      reportId: report.id,
      conversionId: report.conversion_id,
      statusCode: params.result.statusCode ?? null,
      failureKind: params.result.failureKind,
    });
  }

  await db
    .update(impact_conversion_reports)
    .set({
      state: isTerminalFailure
        ? ImpactConversionReportState.Failed
        : ImpactConversionReportState.Retrying,
      attempt_count: attemptCount,
      next_retry_at: isTerminalFailure ? null : nextOutboxRetryAt(attemptCount),
      response_status_code: params.result.statusCode ?? null,
      response_payload: {
        failureKind: params.result.failureKind,
        responseBody: params.result.responseBody ?? null,
        error: params.result.error ?? null,
      } satisfies Record<string, unknown>,
    })
    .where(eq(impact_conversion_reports.id, report.id));
}

export async function dispatchImpactConversionReportById(
  reportId: string
): Promise<'delivered' | 'retried' | 'failed'> {
  logImpactReferralDebug('Dispatching Impact referral conversion report', {
    reportId,
  });

  const report = await getImpactConversionReportById(reportId, db);
  if (!report) {
    logImpactReferralDebug('Impact referral conversion report missing before dispatch', {
      reportId,
    });
    return 'failed';
  }

  return dispatchImpactConversionReport(report);
}

async function dispatchImpactConversionReport(
  report: ImpactConversionReportDispatchSource
): Promise<'delivered' | 'retried' | 'failed'> {
  if (!isImpactConversionPayload(report.request_payload)) {
    await db
      .update(impact_conversion_reports)
      .set({
        state: ImpactConversionReportState.Failed,
        response_payload: {
          error:
            report.request_payload === null ? 'missing_request_payload' : 'invalid_request_payload',
        } satisfies Record<string, unknown>,
      })
      .where(eq(impact_conversion_reports.id, report.id));
    return 'failed';
  }
  const payload = report.request_payload;

  const result = await sendImpactConversionPayload(payload);
  await persistImpactConversionReportResult({ report, result });
  const outcome = result.ok
    ? 'delivered'
    : result.failureKind === 'http_4xx'
      ? 'failed'
      : 'retried';
  logImpactReferralDebug('Impact referral conversion report dispatch result', {
    reportId: report.id,
    conversionId: report.conversion_id,
    outcome,
    ok: result.ok,
    failureKind: result.ok ? null : result.failureKind,
    statusCode: result.ok ? null : (result.statusCode ?? null),
  });
  return outcome;
}

type ImpactConversionReportCompletion = {
  id: string;
  outcome: 'delivered' | 'retried' | 'failed';
  state: ImpactConversionReportState;
  setAttemptCount: boolean;
  attemptCount: number;
  setNextRetryAt: boolean;
  nextRetryAt: string | null;
  setDeliveredAt: boolean;
  deliveredAt: string | null;
  setResponseStatusCode: boolean;
  responseStatusCode: number | null;
  responsePayload: Record<string, unknown>;
};

function buildImpactConversionReportResultCompletion(params: {
  report: Pick<ImpactConversionReportDispatchSource, 'id' | 'attempt_count'>;
  result: ImpactDispatchResult;
}): ImpactConversionReportCompletion {
  const { report } = params;
  const attemptCount = report.attempt_count + 1;
  if (params.result.ok) {
    if ('skipped' in params.result) {
      return {
        id: report.id,
        outcome: 'delivered',
        state: ImpactConversionReportState.Failed,
        setAttemptCount: true,
        attemptCount,
        setNextRetryAt: true,
        nextRetryAt: null,
        setDeliveredAt: true,
        deliveredAt: null,
        setResponseStatusCode: true,
        responseStatusCode: null,
        responsePayload: {
          error: 'missing_reward_bearing_referral_configuration',
          delivery: params.result.skipped,
          responseBody: params.result.responseBody ?? null,
        },
      };
    }

    return {
      id: report.id,
      outcome: 'delivered',
      state: ImpactConversionReportState.Delivered,
      setAttemptCount: true,
      attemptCount,
      setNextRetryAt: true,
      nextRetryAt: null,
      setDeliveredAt: true,
      deliveredAt: new Date().toISOString(),
      setResponseStatusCode: true,
      responseStatusCode: null,
      responsePayload: {
        delivery: params.result.delivery ?? null,
        responseBody: params.result.responseBody ?? null,
        ...('actionId' in params.result ? { actionId: params.result.actionId } : {}),
        ...('submissionUri' in params.result ? { submissionUri: params.result.submissionUri } : {}),
      },
    };
  }

  const isTerminalFailure = params.result.failureKind === 'http_4xx';
  return {
    id: report.id,
    outcome: isTerminalFailure ? 'failed' : 'retried',
    state: isTerminalFailure
      ? ImpactConversionReportState.Failed
      : ImpactConversionReportState.Retrying,
    setAttemptCount: true,
    attemptCount,
    setNextRetryAt: true,
    nextRetryAt: isTerminalFailure ? null : nextOutboxRetryAt(attemptCount),
    setDeliveredAt: false,
    deliveredAt: null,
    setResponseStatusCode: true,
    responseStatusCode: params.result.statusCode ?? null,
    responsePayload: {
      failureKind: params.result.failureKind,
      responseBody: params.result.responseBody ?? null,
      error: params.result.error ?? null,
    },
  };
}

async function persistImpactConversionReportCompletions(
  completions: ImpactConversionReportCompletion[]
): Promise<void> {
  if (completions.length === 0) return;
  const values = completions.map(
    completion => sql`(
      ${completion.id}::uuid,
      ${completion.state}::text,
      ${completion.setAttemptCount}::boolean,
      ${completion.attemptCount}::int,
      ${completion.setNextRetryAt}::boolean,
      ${completion.nextRetryAt}::timestamptz,
      ${completion.setDeliveredAt}::boolean,
      ${completion.deliveredAt}::timestamptz,
      ${completion.setResponseStatusCode}::boolean,
      ${completion.responseStatusCode}::int,
      ${JSON.stringify(completion.responsePayload)}::jsonb
    )`
  );
  await db.execute(sql`
    UPDATE ${impact_conversion_reports} AS report
    SET state = v.state,
        attempt_count = CASE
          WHEN v.set_attempt_count THEN v.attempt_count ELSE report.attempt_count
        END,
        next_retry_at = CASE
          WHEN v.set_next_retry_at THEN v.next_retry_at ELSE report.next_retry_at
        END,
        delivered_at = CASE
          WHEN v.set_delivered_at THEN v.delivered_at ELSE report.delivered_at
        END,
        response_status_code = CASE
          WHEN v.set_response_status_code THEN v.response_status_code ELSE report.response_status_code
        END,
        response_payload = v.response_payload,
        updated_at = now()
    FROM (
      VALUES ${sql.join(values, sql`, `)}
    ) AS v(
      id,
      state,
      set_attempt_count,
      attempt_count,
      set_next_retry_at,
      next_retry_at,
      set_delivered_at,
      delivered_at,
      set_response_status_code,
      response_status_code,
      response_payload
    )
    WHERE report.id = v.id
  `);
}

async function dispatchQueuedImpactConversionReport(
  report: ImpactConversionReportDispatchSource
): Promise<ImpactConversionReportCompletion> {
  logImpactReferralDebug('Dispatching Impact referral conversion report', {
    reportId: report.id,
  });

  if (!isImpactConversionPayload(report.request_payload)) {
    return {
      id: report.id,
      outcome: 'failed',
      state: ImpactConversionReportState.Failed,
      setAttemptCount: false,
      attemptCount: 0,
      setNextRetryAt: false,
      nextRetryAt: null,
      setDeliveredAt: false,
      deliveredAt: null,
      setResponseStatusCode: false,
      responseStatusCode: null,
      responsePayload: {
        error:
          report.request_payload === null ? 'missing_request_payload' : 'invalid_request_payload',
      },
    };
  }

  const payload = report.request_payload;
  const result = await sendImpactConversionPayload(payload);
  if (result.ok && 'skipped' in result) {
    logRewardBearingReferralConfigurationFailure({
      conversionId: report.conversion_id ?? undefined,
    });
  }
  const isTerminalFailure = !result.ok && result.failureKind === 'http_4xx';
  if (isTerminalFailure) {
    console.error('[impact-referrals] Impact conversion report failed permanently', {
      reportId: report.id,
      conversionId: report.conversion_id,
      statusCode: result.statusCode ?? null,
      failureKind: result.failureKind,
    });
  }
  const completion = buildImpactConversionReportResultCompletion({ report, result });
  logImpactReferralDebug('Impact referral conversion report dispatch result', {
    reportId: report.id,
    conversionId: report.conversion_id,
    outcome: completion.outcome,
    ok: result.ok,
    failureKind: result.ok ? null : result.failureKind,
    statusCode: result.ok ? null : (result.statusCode ?? null),
  });
  return completion;
}

export async function dispatchQueuedImpactConversionReports(params?: {
  limit?: number;
}): Promise<ImpactConversionReportDispatchSummary> {
  const limit = params?.limit ?? 100;
  const nowIso = new Date().toISOString();
  const { rows } = await db.execute<ImpactConversionReportDispatchSource>(sql`
    WITH claimed AS (
      SELECT candidate.id
      FROM ${impact_conversion_reports} AS candidate
      WHERE (
          candidate.state = ${ImpactConversionReportState.Queued}
          OR candidate.state = ${ImpactConversionReportState.Retrying}
        )
        AND (
          candidate.next_retry_at IS NULL
          OR candidate.next_retry_at <= ${nowIso}
        )
      ORDER BY candidate.created_at, candidate.id
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE ${impact_conversion_reports} AS report
    SET state = ${ImpactConversionReportState.Retrying},
        next_retry_at = ${nextOutboxClaimExpiresAt()},
        updated_at = now()
    FROM claimed
    WHERE report.id = claimed.id
    RETURNING report.id, report.conversion_id, report.request_payload, report.attempt_count
  `);

  const summary: ImpactConversionReportDispatchSummary = {
    claimed: rows.length,
    delivered: 0,
    retried: 0,
    failed: 0,
  };

  const settled = await settleWithConcurrency(
    rows,
    IMPACT_CONVERSION_REPORT_DISPATCH_CONCURRENCY,
    dispatchQueuedImpactConversionReport
  );
  const completions: ImpactConversionReportCompletion[] = [];
  let unexpectedError: unknown;
  let hasUnexpectedError = false;
  for (const result of settled) {
    if (result.status === 'fulfilled') {
      completions.push(result.value);
    } else if (!hasUnexpectedError) {
      unexpectedError = result.reason;
      hasUnexpectedError = true;
    }
  }

  await persistImpactConversionReportCompletions(completions);

  if (hasUnexpectedError) {
    throw unexpectedError;
  }

  for (const completion of completions) {
    if (completion.outcome === 'delivered') {
      summary.delivered++;
    } else if (completion.outcome === 'retried') {
      summary.retried++;
    } else {
      summary.failed++;
    }
  }

  return summary;
}
