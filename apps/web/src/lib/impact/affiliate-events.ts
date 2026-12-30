import 'server-only';

import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  IMPACT_ACTION_TRACKER_IDS,
  IMPACT_ORDER_ID_MACRO,
  type ImpactConversionPayload,
  type ImpactDispatchResult,
  buildSalePayload,
  buildSignUpPayload,
  buildTrialEndPayload,
  buildTrialStartPayload,
  hashEmailForImpact,
  isImpactConfigured,
  resolveImpactSubmissionUri,
  reverseImpactAction,
  sendImpactConversionPayload,
} from '@/lib/impact';
import { logImpactReferralDebug } from '@/lib/impact/debug';
import { sentryLogger, warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  kilocode_users,
  type AffiliateEventPayloadJson,
  type UserAffiliateEvent,
  pending_impact_sale_reversals,
  user_affiliate_attributions,
  user_affiliate_events,
} from '@kilocode/db/schema';
import type {
  AffiliateEventDeliveryState,
  AffiliateEventType,
  AffiliateProvider,
} from '@kilocode/db/schema-types';
import { and, asc, desc, eq, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';

const logInfo = sentryLogger('affiliate-events', 'info');
const logWarning = sentryLogger('affiliate-events', 'warning');
const logError = sentryLogger('affiliate-events', 'error');

const DEFAULT_CLAIM_LIMIT = 100;
const STALE_CLAIM_WINDOW_MS = 15 * 60 * 1000;
const MAX_RETRY_BACKOFF_MS = 60 * 60 * 1000;
const INITIAL_RETRY_BACKOFF_MS = 60 * 1000;
const IMPACT_PARENT_PROCESSING_DELAY_MS = 5 * 60 * 1000;
const PENDING_SALE_REVERSAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PENDING_SALE_REVERSAL_BATCH_LIMIT = 100;
const AFFILIATE_EVENT_DISPATCH_CONCURRENCY = 10;

type DatabaseClient = typeof db | DrizzleTransaction;

type AffiliateEventInsertValues = Omit<
  typeof user_affiliate_events.$inferInsert,
  'delivery_state'
> & {
  delivery_state?: AffiliateEventDeliveryState | SQL;
};

type AffiliateEventDispatchSummary = {
  reclaimed: number;
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
  unblocked: number;
};

type AffiliateEventLogFields = {
  affiliate_event_id: string;
  affiliate_parent_event_id: string | null;
  affiliate_provider: AffiliateProvider;
  affiliate_event_type: AffiliateEventType;
  affiliate_dedupe_key: string;
  user_id: string;
  delivery_state: AffiliateEventDeliveryState;
  attempt_count: number;
  dispatch_source?: 'cron';
  action_tracker_id?: number;
  order_id?: string;
  tracking_id_present?: boolean;
  failure_kind?: 'http_4xx' | 'http_5xx' | 'network' | 'submission_failed';
  status_code?: number;
  stripe_charge_id?: string | null;
  impact_action_id?: string | null;
  dispute_id?: string | null;
};

type AffiliateEventRow = Pick<
  UserAffiliateEvent,
  | 'id'
  | 'user_id'
  | 'provider'
  | 'event_type'
  | 'dedupe_key'
  | 'parent_event_id'
  | 'delivery_state'
  | 'payload_json'
  | 'stripe_charge_id'
  | 'impact_action_id'
  | 'impact_submission_uri'
  | 'attempt_count'
  | 'next_retry_at'
  | 'claimed_at'
  | 'created_at'
>;

type RecordAffiliateAttributionAndQueueParentParams = {
  database?: DatabaseClient;
  userId: string;
  provider: AffiliateProvider;
  trackingId: string;
  customerEmail: string;
  eventDate: Date;
};

type RecordAffiliateAttributionIfAbsentAndQueueParentResult = {
  attributionInserted: boolean;
  event: AffiliateEventRow | null;
};

type FindOrCreateParentEventParams = {
  database?: DatabaseClient;
  userId: string;
  provider: AffiliateProvider;
  trackingId: string;
  customerEmailHash: string;
  eventDate: Date;
};

type EnqueueAffiliateEventForUserParams = {
  database?: DatabaseClient;
  userId: string;
  provider: AffiliateProvider;
  eventType: Exclude<AffiliateEventType, 'signup' | 'sale_reversal'>;
  dedupeKey: string;
  eventDate: Date;
  orderId: string;
  amount?: number;
  currencyCode?: string;
  itemCategory?: string;
  itemName?: string;
  itemSku?: string;
  promoCode?: string;
  stripeChargeId?: string;
};

type EnqueueImpactSaleReversalForChargeParams = {
  database?: DatabaseClient;
  stripeChargeId: string;
  disputeId: string;
  amount: number;
  currency: string;
  eventDate: Date;
};

type ImpactResolutionFailureKind = 'http_4xx' | 'http_5xx' | 'network' | 'submission_failed';

function getDatabaseClient(database?: DatabaseClient): DatabaseClient {
  return database ?? db;
}

function getParentEventType(provider: AffiliateProvider): AffiliateEventType {
  switch (provider) {
    case 'impact':
      return 'signup';
  }
}

function getActionTrackerId(
  provider: AffiliateProvider,
  eventType: AffiliateEventType
): number | undefined {
  if (provider !== 'impact') return undefined;

  switch (eventType) {
    case 'signup':
      return IMPACT_ACTION_TRACKER_IDS.signUp;
    case 'trial_start':
      return IMPACT_ACTION_TRACKER_IDS.trialStart;
    case 'trial_end':
      return IMPACT_ACTION_TRACKER_IDS.trialEnd;
    case 'sale':
      return IMPACT_ACTION_TRACKER_IDS.sale;
    case 'sale_reversal':
      return undefined;
  }
}

function buildAffiliateEventLogFields(event: AffiliateEventRow): AffiliateEventLogFields {
  const trackingId = event.payload_json.trackingId?.trim();

  return {
    affiliate_event_id: event.id,
    affiliate_parent_event_id: event.parent_event_id,
    affiliate_provider: event.provider,
    affiliate_event_type: event.event_type,
    affiliate_dedupe_key: event.dedupe_key,
    user_id: event.user_id,
    delivery_state: event.delivery_state,
    attempt_count: event.attempt_count,
    action_tracker_id: getActionTrackerId(event.provider, event.event_type),
    order_id: event.payload_json.orderId,
    tracking_id_present: Boolean(trackingId),
    stripe_charge_id: event.stripe_charge_id ?? event.payload_json.stripeChargeId ?? null,
    impact_action_id: event.impact_action_id ?? event.payload_json.impactActionId ?? null,
    dispute_id: event.payload_json.disputeId ?? null,
  };
}

function buildAffiliateEventPayload(params: {
  trackingId: string;
  customerId: string;
  customerEmailHash: string;
  eventDate: Date;
  orderId: string;
  amount?: number;
  currencyCode?: string;
  itemCategory?: string;
  itemName?: string;
  itemSku?: string;
  promoCode?: string;
  stripeChargeId?: string;
  impactActionId?: string;
  impactSubmissionUri?: string;
  disputeId?: string;
}): AffiliateEventPayloadJson {
  return {
    trackingId: params.trackingId,
    customerId: params.customerId,
    customerEmailHash: params.customerEmailHash,
    orderId: params.orderId,
    eventDate: params.eventDate.toISOString(),
    amount: params.amount ?? null,
    currencyCode: params.currencyCode ?? null,
    itemCategory: params.itemCategory ?? null,
    itemName: params.itemName ?? null,
    itemSku: params.itemSku ?? null,
    promoCode: params.promoCode ?? null,
    stripeChargeId: params.stripeChargeId ?? null,
    impactActionId: params.impactActionId ?? null,
    impactSubmissionUri: params.impactSubmissionUri ?? null,
    disputeId: params.disputeId ?? null,
  };
}

function buildParentEventDedupeKey(userId: string, provider: AffiliateProvider): string {
  return `affiliate:${provider}:${getParentEventType(provider)}:${userId}`;
}

export function buildAffiliateEventDedupeKey(params: {
  provider: AffiliateProvider;
  eventType: Exclude<AffiliateEventType, 'signup'>;
  entityId: string;
}): string {
  return `affiliate:${params.provider}:${params.eventType}:${params.entityId}`;
}

function computeNextRetryAt(attemptCount: number): string {
  const nextBackoffMs = Math.min(
    INITIAL_RETRY_BACKOFF_MS * 2 ** attemptCount,
    MAX_RETRY_BACKOFF_MS
  );
  return new Date(Date.now() + nextBackoffMs).toISOString();
}

function eventHasImpactMapping(event: AffiliateEventRow): boolean {
  return Boolean(getImpactActionId(event) || getImpactSubmissionUri(event));
}

function getImpactActionId(event: AffiliateEventRow): string | null {
  return event.impact_action_id ?? event.payload_json.impactActionId ?? null;
}

function getImpactSubmissionUri(event: AffiliateEventRow): string | null {
  return event.impact_submission_uri ?? event.payload_json.impactSubmissionUri ?? null;
}

function buildAffiliateEventReturningWithInsertedFlag() {
  return {
    id: user_affiliate_events.id,
    user_id: user_affiliate_events.user_id,
    provider: user_affiliate_events.provider,
    event_type: user_affiliate_events.event_type,
    dedupe_key: user_affiliate_events.dedupe_key,
    parent_event_id: user_affiliate_events.parent_event_id,
    delivery_state: user_affiliate_events.delivery_state,
    payload_json: user_affiliate_events.payload_json,
    stripe_charge_id: user_affiliate_events.stripe_charge_id,
    impact_action_id: user_affiliate_events.impact_action_id,
    impact_submission_uri: user_affiliate_events.impact_submission_uri,
    attempt_count: user_affiliate_events.attempt_count,
    next_retry_at: user_affiliate_events.next_retry_at,
    claimed_at: user_affiliate_events.claimed_at,
    created_at: user_affiliate_events.created_at,
    inserted: sql<boolean>`(xmax = 0)`,
  };
}

async function upsertAffiliateEventByDedupeKey(
  database: DatabaseClient,
  values: AffiliateEventInsertValues
): Promise<{ event: AffiliateEventRow; inserted: boolean }> {
  const [row] = await database
    .insert(user_affiliate_events)
    .values(values)
    .onConflictDoUpdate({
      target: [user_affiliate_events.dedupe_key],
      set: { dedupe_key: sql`${user_affiliate_events.dedupe_key}` },
    })
    .returning(buildAffiliateEventReturningWithInsertedFlag());

  if (!row) {
    throw new Error(`Affiliate event missing after upsert: ${values.dedupe_key}`);
  }

  const { inserted, ...event } = row;
  return { event, inserted };
}

function buildSaleReversalInsertValues(params: {
  parentSaleEvent: AffiliateEventRow;
  dedupeKey: string;
  stripeChargeId: string;
  disputeId: string;
  amount: number;
  currency: string;
  eventDate: Date;
}): {
  mappingAvailable: boolean;
  values: AffiliateEventInsertValues;
} {
  const { parentSaleEvent } = params;
  const mappingAvailable = eventHasImpactMapping(parentSaleEvent);
  return {
    mappingAvailable,
    values: {
      user_id: parentSaleEvent.user_id,
      provider: 'impact',
      event_type: 'sale_reversal',
      dedupe_key: params.dedupeKey,
      parent_event_id: parentSaleEvent.id,
      delivery_state: mappingAvailable ? 'queued' : 'blocked',
      payload_json: buildAffiliateEventPayload({
        trackingId: parentSaleEvent.payload_json.trackingId ?? '',
        customerId: parentSaleEvent.payload_json.customerId ?? parentSaleEvent.user_id,
        customerEmailHash: parentSaleEvent.payload_json.customerEmailHash ?? '',
        orderId: parentSaleEvent.payload_json.orderId,
        eventDate: params.eventDate,
        amount: params.amount,
        currencyCode: params.currency,
        stripeChargeId: params.stripeChargeId,
        impactActionId: getImpactActionId(parentSaleEvent) ?? undefined,
        disputeId: params.disputeId,
      }),
      stripe_charge_id: params.stripeChargeId,
      impact_action_id: getImpactActionId(parentSaleEvent),
    },
  };
}

async function markAffiliateEventDelivered(
  database: DatabaseClient,
  event: AffiliateEventRow,
  params?: {
    clearClaimedAt?: boolean;
    impactMapping?: {
      impactActionId?: string | null;
      impactSubmissionUri?: string | null;
    };
  }
): Promise<AffiliateEventRow> {
  const mapping = params?.impactMapping;
  const nextPayload = mapping
    ? ({
        ...event.payload_json,
        impactActionId: mapping.impactActionId ?? event.payload_json.impactActionId ?? null,
        impactSubmissionUri:
          mapping.impactSubmissionUri ?? event.payload_json.impactSubmissionUri ?? null,
      } satisfies AffiliateEventPayloadJson)
    : event.payload_json;
  const completionTimestamp = params?.clearClaimedAt ? null : new Date().toISOString();

  const updateValues: {
    delivery_state: 'delivered';
    next_retry_at: null;
    claimed_at: string | null;
    impact_action_id?: string | null;
    impact_submission_uri?: string | null;
    payload_json?: AffiliateEventPayloadJson;
  } = {
    delivery_state: 'delivered',
    next_retry_at: null,
    claimed_at: completionTimestamp,
  };
  if (mapping) {
    updateValues.impact_action_id = mapping.impactActionId ?? event.impact_action_id ?? null;
    updateValues.impact_submission_uri =
      mapping.impactSubmissionUri ?? event.impact_submission_uri ?? null;
    updateValues.payload_json = nextPayload;
  }

  const [updated] = await database
    .update(user_affiliate_events)
    .set(updateValues)
    .where(eq(user_affiliate_events.id, event.id))
    .returning({
      id: user_affiliate_events.id,
      user_id: user_affiliate_events.user_id,
      provider: user_affiliate_events.provider,
      event_type: user_affiliate_events.event_type,
      dedupe_key: user_affiliate_events.dedupe_key,
      parent_event_id: user_affiliate_events.parent_event_id,
      delivery_state: user_affiliate_events.delivery_state,
      payload_json: user_affiliate_events.payload_json,
      stripe_charge_id: user_affiliate_events.stripe_charge_id,
      impact_action_id: user_affiliate_events.impact_action_id,
      impact_submission_uri: user_affiliate_events.impact_submission_uri,
      attempt_count: user_affiliate_events.attempt_count,
      next_retry_at: user_affiliate_events.next_retry_at,
      claimed_at: user_affiliate_events.claimed_at,
      created_at: user_affiliate_events.created_at,
    });

  return (
    updated ?? {
      ...event,
      delivery_state: 'delivered',
      next_retry_at: null,
      claimed_at: completionTimestamp,
      impact_action_id: mapping
        ? (mapping.impactActionId ?? event.impact_action_id ?? null)
        : event.impact_action_id,
      impact_submission_uri: mapping
        ? (mapping.impactSubmissionUri ?? event.impact_submission_uri ?? null)
        : event.impact_submission_uri,
      payload_json: nextPayload,
    }
  );
}

async function updateAffiliateEventImpactMapping(
  database: DatabaseClient,
  event: AffiliateEventRow,
  params: {
    impactActionId?: string | null;
    impactSubmissionUri?: string | null;
  }
): Promise<AffiliateEventRow> {
  const nextPayload = {
    ...event.payload_json,
    impactActionId: params.impactActionId ?? event.payload_json.impactActionId ?? null,
    impactSubmissionUri:
      params.impactSubmissionUri ?? event.payload_json.impactSubmissionUri ?? null,
  } satisfies AffiliateEventPayloadJson;

  const [updated] = await database
    .update(user_affiliate_events)
    .set({
      impact_action_id: params.impactActionId ?? event.impact_action_id ?? null,
      impact_submission_uri: params.impactSubmissionUri ?? event.impact_submission_uri ?? null,
      payload_json: nextPayload,
    })
    .where(eq(user_affiliate_events.id, event.id))
    .returning({
      id: user_affiliate_events.id,
      user_id: user_affiliate_events.user_id,
      provider: user_affiliate_events.provider,
      event_type: user_affiliate_events.event_type,
      dedupe_key: user_affiliate_events.dedupe_key,
      parent_event_id: user_affiliate_events.parent_event_id,
      delivery_state: user_affiliate_events.delivery_state,
      payload_json: user_affiliate_events.payload_json,
      stripe_charge_id: user_affiliate_events.stripe_charge_id,
      impact_action_id: user_affiliate_events.impact_action_id,
      impact_submission_uri: user_affiliate_events.impact_submission_uri,
      attempt_count: user_affiliate_events.attempt_count,
      next_retry_at: user_affiliate_events.next_retry_at,
      claimed_at: user_affiliate_events.claimed_at,
      created_at: user_affiliate_events.created_at,
    });

  return updated ?? { ...event, payload_json: nextPayload };
}

async function requeueAffiliateEvent(
  database: DatabaseClient,
  eventId: string,
  nextRetryAt: string
): Promise<number> {
  const [updated] = await database
    .update(user_affiliate_events)
    .set({
      delivery_state: 'queued',
      attempt_count: sql`${user_affiliate_events.attempt_count} + 1`,
      next_retry_at: nextRetryAt,
      claimed_at: null,
    })
    .where(eq(user_affiliate_events.id, eventId))
    .returning({ attempt_count: user_affiliate_events.attempt_count });

  return updated?.attempt_count ?? 0;
}

async function failAffiliateEvent(database: DatabaseClient, eventId: string): Promise<number> {
  const [updated] = await database
    .update(user_affiliate_events)
    .set({
      delivery_state: 'failed',
      attempt_count: sql`${user_affiliate_events.attempt_count} + 1`,
      claimed_at: null,
    })
    .where(eq(user_affiliate_events.id, eventId))
    .returning({ attempt_count: user_affiliate_events.attempt_count });

  return updated?.attempt_count ?? 0;
}

async function promoteBlockedChildren(
  database: DatabaseClient,
  parentEventId: string
): Promise<AffiliateEventRow[]> {
  const result = await database.execute<AffiliateEventRow>(sql`
    UPDATE ${user_affiliate_events}
    SET
      ${sql.identifier(user_affiliate_events.delivery_state.name)} = 'queued',
      ${sql.identifier(user_affiliate_events.next_retry_at.name)} = NULL,
      ${sql.identifier(user_affiliate_events.claimed_at.name)} = NULL
    WHERE ${user_affiliate_events.parent_event_id} = ${parentEventId}::uuid
      AND ${user_affiliate_events.delivery_state} = 'blocked'
      AND EXISTS (
        SELECT 1
        FROM ${user_affiliate_events} AS parent_event
        WHERE parent_event.id = ${parentEventId}::uuid
          AND (
            ${user_affiliate_events.event_type} = 'sale_reversal'
            OR parent_event.provider <> 'impact'
            OR parent_event.event_type <> 'signup'
            OR parent_event.claimed_at IS NOT NULL
          )
      )
      AND (
        ${user_affiliate_events.event_type} <> 'sale_reversal'
        OR EXISTS (
          SELECT 1
          FROM ${user_affiliate_events} AS parent_event
          WHERE parent_event.id = ${parentEventId}::uuid
            AND (
              parent_event.impact_action_id IS NOT NULL
              OR parent_event.impact_submission_uri IS NOT NULL
            )
        )
      )
    RETURNING
      ${user_affiliate_events.id},
      ${user_affiliate_events.user_id},
      ${user_affiliate_events.provider},
      ${user_affiliate_events.event_type},
      ${user_affiliate_events.dedupe_key},
      ${user_affiliate_events.parent_event_id},
      ${user_affiliate_events.delivery_state},
      ${user_affiliate_events.payload_json},
      ${user_affiliate_events.stripe_charge_id},
      ${user_affiliate_events.impact_action_id},
      ${user_affiliate_events.impact_submission_uri},
      ${user_affiliate_events.attempt_count},
      ${user_affiliate_events.next_retry_at},
      ${user_affiliate_events.claimed_at},
      ${user_affiliate_events.created_at}
  `);

  return result.rows;
}

async function reconcileBlockedChildrenWithDeliveredParents(
  database: DatabaseClient
): Promise<AffiliateEventRow[]> {
  const result = await database.execute<AffiliateEventRow>(sql`
    UPDATE ${user_affiliate_events}
    SET
      ${sql.identifier(user_affiliate_events.delivery_state.name)} = 'queued',
      ${sql.identifier(user_affiliate_events.next_retry_at.name)} = NULL,
      ${sql.identifier(user_affiliate_events.claimed_at.name)} = NULL
    WHERE ${user_affiliate_events.delivery_state} = 'blocked'
      AND EXISTS (
        SELECT 1
        FROM ${user_affiliate_events} AS parent_event
        WHERE parent_event.id = ${user_affiliate_events.parent_event_id}
          AND parent_event.delivery_state = 'delivered'
          AND (
            ${user_affiliate_events.event_type} = 'sale_reversal'
            OR parent_event.provider <> 'impact'
            OR parent_event.event_type <> 'signup'
            OR parent_event.claimed_at IS NOT NULL
          )
          AND (
            ${user_affiliate_events.event_type} <> 'sale_reversal'
            OR parent_event.impact_action_id IS NOT NULL
            OR parent_event.impact_submission_uri IS NOT NULL
          )
      )
    RETURNING
      ${user_affiliate_events.id},
      ${user_affiliate_events.user_id},
      ${user_affiliate_events.provider},
      ${user_affiliate_events.event_type},
      ${user_affiliate_events.dedupe_key},
      ${user_affiliate_events.parent_event_id},
      ${user_affiliate_events.delivery_state},
      ${user_affiliate_events.payload_json},
      ${user_affiliate_events.stripe_charge_id},
      ${user_affiliate_events.impact_action_id},
      ${user_affiliate_events.impact_submission_uri},
      ${user_affiliate_events.attempt_count},
      ${user_affiliate_events.next_retry_at},
      ${user_affiliate_events.claimed_at},
      ${user_affiliate_events.created_at}
  `);

  return result.rows;
}

async function failBlockedSaleReversalChildrenWithFailedParents(
  database: DatabaseClient
): Promise<AffiliateEventRow[]> {
  const result = await database.execute<AffiliateEventRow>(sql`
    UPDATE ${user_affiliate_events}
    SET
      ${sql.identifier(user_affiliate_events.delivery_state.name)} = 'failed',
      ${sql.identifier(user_affiliate_events.attempt_count.name)} = ${user_affiliate_events.attempt_count} + 1,
      ${sql.identifier(user_affiliate_events.claimed_at.name)} = NULL
    WHERE ${user_affiliate_events.delivery_state} = 'blocked'
      AND ${user_affiliate_events.event_type} = 'sale_reversal'
      AND EXISTS (
        SELECT 1
        FROM ${user_affiliate_events} AS parent_event
        WHERE parent_event.id = ${user_affiliate_events.parent_event_id}
          AND parent_event.delivery_state = 'failed'
      )
    RETURNING
      ${user_affiliate_events.id},
      ${user_affiliate_events.user_id},
      ${user_affiliate_events.provider},
      ${user_affiliate_events.event_type},
      ${user_affiliate_events.dedupe_key},
      ${user_affiliate_events.parent_event_id},
      ${user_affiliate_events.delivery_state},
      ${user_affiliate_events.payload_json},
      ${user_affiliate_events.stripe_charge_id},
      ${user_affiliate_events.impact_action_id},
      ${user_affiliate_events.impact_submission_uri},
      ${user_affiliate_events.attempt_count},
      ${user_affiliate_events.next_retry_at},
      ${user_affiliate_events.claimed_at},
      ${user_affiliate_events.created_at}
  `);

  return result.rows;
}

async function reclaimStaleSendingEvents(database: DatabaseClient): Promise<AffiliateEventRow[]> {
  const staleBefore = new Date(Date.now() - STALE_CLAIM_WINDOW_MS).toISOString();
  const result = await database.execute<AffiliateEventRow>(sql`
    UPDATE ${user_affiliate_events}
    SET
      ${sql.identifier(user_affiliate_events.delivery_state.name)} = 'queued',
      ${sql.identifier(user_affiliate_events.claimed_at.name)} = NULL
    WHERE ${user_affiliate_events.delivery_state} = 'sending'
      AND ${user_affiliate_events.claimed_at} <= ${staleBefore}::timestamptz
    RETURNING
      ${user_affiliate_events.id},
      ${user_affiliate_events.user_id},
      ${user_affiliate_events.provider},
      ${user_affiliate_events.event_type},
      ${user_affiliate_events.dedupe_key},
      ${user_affiliate_events.parent_event_id},
      ${user_affiliate_events.delivery_state},
      ${user_affiliate_events.payload_json},
      ${user_affiliate_events.stripe_charge_id},
      ${user_affiliate_events.impact_action_id},
      ${user_affiliate_events.impact_submission_uri},
      ${user_affiliate_events.attempt_count},
      ${user_affiliate_events.next_retry_at},
      ${user_affiliate_events.claimed_at},
      ${user_affiliate_events.created_at}
  `);

  return result.rows;
}

async function claimQueuedEvents(
  database: DatabaseClient,
  limit: number
): Promise<AffiliateEventRow[]> {
  const impactParentProcessedBefore = new Date(
    Date.now() - IMPACT_PARENT_PROCESSING_DELAY_MS
  ).toISOString();
  const result = await database.execute<AffiliateEventRow>(sql`
    UPDATE ${user_affiliate_events}
    SET
      ${sql.identifier(user_affiliate_events.delivery_state.name)} = 'sending',
      ${sql.identifier(user_affiliate_events.claimed_at.name)} = now()
    WHERE ${user_affiliate_events.id} IN (
      SELECT ${user_affiliate_events.id}
      FROM ${user_affiliate_events}
      WHERE ${user_affiliate_events.delivery_state} = 'queued'
        AND coalesce(${user_affiliate_events.next_retry_at}, '-infinity'::timestamptz) <= now()
        AND (
          ${user_affiliate_events.parent_event_id} IS NULL
          OR EXISTS (
            SELECT 1
            FROM ${user_affiliate_events} AS parent_event
            WHERE parent_event.id = ${user_affiliate_events.parent_event_id}
              AND parent_event.delivery_state = 'delivered'
              AND (
                ${user_affiliate_events.event_type} = 'sale_reversal'
                OR parent_event.provider <> 'impact'
                OR parent_event.event_type <> 'signup'
                OR (
                  parent_event.claimed_at IS NOT NULL
                  AND parent_event.claimed_at <= ${impactParentProcessedBefore}::timestamptz
                )
              )
          )
        )
      ORDER BY ${user_affiliate_events.created_at} ASC, ${user_affiliate_events.id} ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING
      ${user_affiliate_events.id},
      ${user_affiliate_events.user_id},
      ${user_affiliate_events.provider},
      ${user_affiliate_events.event_type},
      ${user_affiliate_events.dedupe_key},
      ${user_affiliate_events.parent_event_id},
      ${user_affiliate_events.delivery_state},
      ${user_affiliate_events.payload_json},
      ${user_affiliate_events.stripe_charge_id},
      ${user_affiliate_events.impact_action_id},
      ${user_affiliate_events.impact_submission_uri},
      ${user_affiliate_events.attempt_count},
      ${user_affiliate_events.next_retry_at},
      ${user_affiliate_events.claimed_at},
      ${user_affiliate_events.created_at}
  `);

  return result.rows;
}

function buildImpactConversionPayloadForEvent(event: AffiliateEventRow): ImpactConversionPayload {
  const eventDate = new Date(event.payload_json.eventDate);

  switch (event.provider) {
    case 'impact': {
      switch (event.event_type) {
        case 'signup':
          return buildSignUpPayload({
            trackingId: event.payload_json.trackingId,
            customerId: event.payload_json.customerId ?? event.user_id,
            customerEmailHash: event.payload_json.customerEmailHash ?? '',
            eventDate,
          });
        case 'trial_start':
          return buildTrialStartPayload({
            trackingId: event.payload_json.trackingId,
            customerId: event.payload_json.customerId ?? event.user_id,
            customerEmailHash: event.payload_json.customerEmailHash ?? '',
            eventDate,
          });
        case 'trial_end':
          return buildTrialEndPayload({
            trackingId: event.payload_json.trackingId,
            customerId: event.payload_json.customerId ?? event.user_id,
            customerEmailHash: event.payload_json.customerEmailHash ?? '',
            eventDate,
          });
        case 'sale':
          return buildSalePayload({
            trackingId: event.payload_json.trackingId,
            customerId: event.payload_json.customerId ?? event.user_id,
            customerEmailHash: event.payload_json.customerEmailHash ?? '',
            orderId: event.payload_json.orderId,
            amount: event.payload_json.amount ?? 0,
            currencyCode: event.payload_json.currencyCode ?? 'usd',
            eventDate,
            itemCategory: event.payload_json.itemCategory ?? '',
            itemName: event.payload_json.itemName ?? '',
            itemSku: event.payload_json.itemSku ?? undefined,
            promoCode: event.payload_json.promoCode ?? undefined,
          });
        case 'sale_reversal':
          break;
      }
    }
  }

  throw new Error(
    `Unsupported affiliate provider/event combination: ${event.provider}/${event.event_type}`
  );
}

async function getImpactSaleEventByChargeId(
  database: DatabaseClient,
  stripeChargeId: string
): Promise<AffiliateEventRow | null> {
  const [event] = await database
    .select()
    .from(user_affiliate_events)
    .where(
      and(
        eq(user_affiliate_events.provider, 'impact'),
        eq(user_affiliate_events.event_type, 'sale'),
        eq(user_affiliate_events.stripe_charge_id, stripeChargeId)
      )
    )
    .orderBy(desc(user_affiliate_events.created_at), desc(user_affiliate_events.id))
    .limit(1);

  return event ?? null;
}

async function failBlockedSaleReversalChildrenForParent(
  database: DatabaseClient,
  parentEventId: string
): Promise<AffiliateEventRow[]> {
  const result = await database.execute<AffiliateEventRow>(sql`
    UPDATE ${user_affiliate_events}
    SET
      ${sql.identifier(user_affiliate_events.delivery_state.name)} = 'failed',
      ${sql.identifier(user_affiliate_events.attempt_count.name)} = ${user_affiliate_events.attempt_count} + 1,
      ${sql.identifier(user_affiliate_events.claimed_at.name)} = NULL
    WHERE ${user_affiliate_events.delivery_state} = 'blocked'
      AND ${user_affiliate_events.event_type} = 'sale_reversal'
      AND ${user_affiliate_events.parent_event_id} = ${parentEventId}::uuid
    RETURNING
      ${user_affiliate_events.id},
      ${user_affiliate_events.user_id},
      ${user_affiliate_events.provider},
      ${user_affiliate_events.event_type},
      ${user_affiliate_events.dedupe_key},
      ${user_affiliate_events.parent_event_id},
      ${user_affiliate_events.delivery_state},
      ${user_affiliate_events.payload_json},
      ${user_affiliate_events.stripe_charge_id},
      ${user_affiliate_events.impact_action_id},
      ${user_affiliate_events.impact_submission_uri},
      ${user_affiliate_events.attempt_count},
      ${user_affiliate_events.next_retry_at},
      ${user_affiliate_events.claimed_at},
      ${user_affiliate_events.created_at}
  `);

  return result.rows;
}

export async function findOrCreateParentEvent(
  params: FindOrCreateParentEventParams
): Promise<AffiliateEventRow> {
  const database = getDatabaseClient(params.database);
  const dedupeKey = buildParentEventDedupeKey(params.userId, params.provider);

  const { event, inserted } = await upsertAffiliateEventByDedupeKey(database, {
    user_id: params.userId,
    provider: params.provider,
    event_type: getParentEventType(params.provider),
    dedupe_key: dedupeKey,
    delivery_state: 'queued',
    payload_json: buildAffiliateEventPayload({
      trackingId: params.trackingId,
      customerId: params.userId,
      customerEmailHash: params.customerEmailHash,
      eventDate: params.eventDate,
      orderId: IMPACT_ORDER_ID_MACRO,
    }),
  });
  logInfo(inserted ? 'Enqueued affiliate parent event' : 'Affiliate parent event already exists', {
    ...buildAffiliateEventLogFields(event),
  });
  logImpactReferralDebug(
    inserted ? 'Enqueued affiliate parent event' : 'Affiliate parent event already exists',
    buildAffiliateEventLogFields(event)
  );
  return event;
}

export async function recordAffiliateAttributionAndQueueParentEvent(
  params: RecordAffiliateAttributionAndQueueParentParams
): Promise<AffiliateEventRow | null> {
  const database = getDatabaseClient(params.database);
  const trackingId = params.trackingId.trim();

  logImpactReferralDebug('Recording affiliate attribution and queueing parent event', {
    userId: params.userId,
    affiliateProvider: params.provider,
    trackingIdPresent: Boolean(trackingId),
    trackingIdLength: trackingId.length,
  });

  if (!trackingId) {
    logWarning('Skipped affiliate attribution enqueue because tracking ID was empty', {
      user_id: params.userId,
      affiliate_provider: params.provider,
    });
    logImpactReferralDebug('Skipped affiliate attribution enqueue because tracking ID was empty', {
      userId: params.userId,
      affiliateProvider: params.provider,
    });
    return null;
  }

  await database
    .insert(user_affiliate_attributions)
    .values({
      user_id: params.userId,
      provider: params.provider,
      tracking_id: trackingId,
    })
    .onConflictDoNothing({
      target: [user_affiliate_attributions.user_id, user_affiliate_attributions.provider],
    });

  return await findOrCreateParentEvent({
    database,
    userId: params.userId,
    provider: params.provider,
    trackingId,
    customerEmailHash: hashEmailForImpact(params.customerEmail),
    eventDate: params.eventDate,
  });
}

export async function recordAffiliateAttributionIfAbsentAndQueueParentEvent(
  params: RecordAffiliateAttributionAndQueueParentParams
): Promise<RecordAffiliateAttributionIfAbsentAndQueueParentResult> {
  const database = getDatabaseClient(params.database);
  const trackingId = params.trackingId.trim();

  logImpactReferralDebug('Recording affiliate attribution and queueing parent event', {
    userId: params.userId,
    affiliateProvider: params.provider,
    trackingIdPresent: Boolean(trackingId),
    trackingIdLength: trackingId.length,
  });

  if (!trackingId) {
    logWarning('Skipped affiliate attribution enqueue because tracking ID was empty', {
      user_id: params.userId,
      affiliate_provider: params.provider,
    });
    logImpactReferralDebug('Skipped affiliate attribution enqueue because tracking ID was empty', {
      userId: params.userId,
      affiliateProvider: params.provider,
    });
    return { attributionInserted: false, event: null };
  }

  const eventType = getParentEventType(params.provider);
  const dedupeKey = buildParentEventDedupeKey(params.userId, params.provider);
  const payloadJson = JSON.stringify(
    buildAffiliateEventPayload({
      trackingId,
      customerId: params.userId,
      customerEmailHash: hashEmailForImpact(params.customerEmail),
      eventDate: params.eventDate,
      orderId: IMPACT_ORDER_ID_MACRO,
    })
  );

  const result = await database.execute<{
    attribution_inserted: boolean;
    event_inserted: boolean | null;
    id: string | null;
    user_id: string | null;
    provider: AffiliateProvider | null;
    event_type: AffiliateEventType | null;
    dedupe_key: string | null;
    parent_event_id: string | null;
    delivery_state: AffiliateEventDeliveryState | null;
    payload_json: AffiliateEventRow['payload_json'] | null;
    stripe_charge_id: string | null;
    impact_action_id: string | null;
    impact_submission_uri: string | null;
    attempt_count: number | null;
    next_retry_at: string | null;
    claimed_at: string | null;
    created_at: string | null;
  }>(sql`
    WITH inserted_attribution AS (
      INSERT INTO ${user_affiliate_attributions} (user_id, provider, tracking_id)
      VALUES (${params.userId}, ${params.provider}, ${trackingId})
      ON CONFLICT (user_id, provider) DO NOTHING
      RETURNING user_id
    ),
    upserted_event AS (
      INSERT INTO ${user_affiliate_events} (
        user_id,
        provider,
        event_type,
        dedupe_key,
        delivery_state,
        payload_json
      )
      SELECT
        ${params.userId},
        ${params.provider},
        ${eventType},
        ${dedupeKey},
        'queued',
        ${payloadJson}::jsonb
      FROM inserted_attribution
      ON CONFLICT (dedupe_key) DO UPDATE
        SET dedupe_key = ${user_affiliate_events.dedupe_key}
      RETURNING
        id,
        user_id,
        provider,
        event_type,
        dedupe_key,
        parent_event_id,
        delivery_state,
        payload_json,
        stripe_charge_id,
        impact_action_id,
        impact_submission_uri,
        attempt_count,
        next_retry_at,
        claimed_at,
        created_at,
        (xmax = 0) AS inserted
    )
    SELECT
      EXISTS (SELECT 1 FROM inserted_attribution) AS attribution_inserted,
      ue.inserted AS event_inserted,
      ue.id,
      ue.user_id,
      ue.provider,
      ue.event_type,
      ue.dedupe_key,
      ue.parent_event_id,
      ue.delivery_state,
      ue.payload_json,
      ue.stripe_charge_id,
      ue.impact_action_id,
      ue.impact_submission_uri,
      ue.attempt_count,
      ue.next_retry_at,
      ue.claimed_at,
      ue.created_at
    FROM (SELECT 1) AS anchor
    LEFT JOIN upserted_event ue ON TRUE
  `);

  const row = result.rows[0];
  if (!row) {
    throw new Error(`Affiliate attribution result missing: ${dedupeKey}`);
  }

  if (!row.attribution_inserted || row.id === null) {
    logInfo('Affiliate attribution already exists', {
      user_id: params.userId,
      affiliate_provider: params.provider,
    });
    logImpactReferralDebug('Affiliate attribution already exists', {
      userId: params.userId,
      affiliateProvider: params.provider,
    });
    return { attributionInserted: false, event: null };
  }

  const event: AffiliateEventRow = {
    id: row.id,
    user_id: row.user_id as string,
    provider: row.provider as AffiliateProvider,
    event_type: row.event_type as AffiliateEventType,
    dedupe_key: row.dedupe_key as string,
    parent_event_id: row.parent_event_id,
    delivery_state: row.delivery_state as AffiliateEventDeliveryState,
    payload_json: row.payload_json as AffiliateEventRow['payload_json'],
    stripe_charge_id: row.stripe_charge_id,
    impact_action_id: row.impact_action_id,
    impact_submission_uri: row.impact_submission_uri,
    attempt_count: row.attempt_count as number,
    next_retry_at: row.next_retry_at,
    claimed_at: row.claimed_at,
    created_at: row.created_at as string,
  };

  const inserted = Boolean(row.event_inserted);
  logInfo(inserted ? 'Enqueued affiliate parent event' : 'Affiliate parent event already exists', {
    ...buildAffiliateEventLogFields(event),
  });
  logImpactReferralDebug(
    inserted ? 'Enqueued affiliate parent event' : 'Affiliate parent event already exists',
    buildAffiliateEventLogFields(event)
  );

  return { attributionInserted: true, event };
}

export async function enqueueAffiliateEventForUser(
  params: EnqueueAffiliateEventForUserParams
): Promise<AffiliateEventRow | null> {
  const database = getDatabaseClient(params.database);
  const [userRow] = await database
    .select({
      google_user_email: kilocode_users.google_user_email,
      attribution_tracking_id: user_affiliate_attributions.tracking_id,
      attribution_created_at: user_affiliate_attributions.created_at,
    })
    .from(kilocode_users)
    .leftJoin(
      user_affiliate_attributions,
      and(
        eq(user_affiliate_attributions.user_id, kilocode_users.id),
        eq(user_affiliate_attributions.provider, params.provider)
      )
    )
    .where(eq(kilocode_users.id, params.userId))
    .limit(1);

  if (!userRow) {
    logWarning('Skipped affiliate child enqueue because user was missing', {
      user_id: params.userId,
      affiliate_provider: params.provider,
      affiliate_event_type: params.eventType,
      affiliate_dedupe_key: params.dedupeKey,
    });
    logImpactReferralDebug('Skipped affiliate child enqueue because user was missing', {
      userId: params.userId,
      affiliateProvider: params.provider,
      affiliateEventType: params.eventType,
      affiliateDedupeKey: params.dedupeKey,
    });
    return null;
  }

  const attributionTrackingId = userRow.attribution_tracking_id;
  const attributionCreatedAt = userRow.attribution_created_at;
  if (attributionTrackingId === null || attributionCreatedAt === null) {
    logImpactReferralDebug('Skipped affiliate child enqueue because attribution row was missing', {
      userId: params.userId,
      affiliateProvider: params.provider,
      affiliateEventType: params.eventType,
      affiliateDedupeKey: params.dedupeKey,
    });
    return null;
  }

  const customerEmailHash = hashEmailForImpact(userRow.google_user_email);

  const parentEvent = await findOrCreateParentEvent({
    database,
    userId: params.userId,
    provider: params.provider,
    trackingId: attributionTrackingId,
    customerEmailHash,
    eventDate: new Date(attributionCreatedAt),
  });

  const { event, inserted } = await upsertAffiliateEventByDedupeKey(database, {
    user_id: params.userId,
    provider: params.provider,
    event_type: params.eventType,
    dedupe_key: params.dedupeKey,
    parent_event_id: parentEvent.id,
    delivery_state: sql<AffiliateEventDeliveryState>`
      CASE
        WHEN EXISTS (
          SELECT 1
          FROM ${user_affiliate_events}
          WHERE ${user_affiliate_events.id} = ${parentEvent.id}::uuid
            AND ${user_affiliate_events.delivery_state} = 'delivered'
            AND (
              ${user_affiliate_events.provider} <> 'impact'
              OR ${user_affiliate_events.event_type} <> 'signup'
              OR ${user_affiliate_events.claimed_at} IS NOT NULL
            )
        )
        THEN 'queued'
        ELSE 'blocked'
      END
    `,
    payload_json: buildAffiliateEventPayload({
      trackingId: attributionTrackingId,
      customerId: params.userId,
      customerEmailHash,
      eventDate: params.eventDate,
      orderId: params.orderId,
      amount: params.amount,
      currencyCode: params.currencyCode,
      itemCategory: params.itemCategory,
      itemName: params.itemName,
      itemSku: params.itemSku,
      promoCode: params.promoCode,
      stripeChargeId: params.stripeChargeId,
    }),
    stripe_charge_id: params.stripeChargeId ?? null,
  });

  logInfo(inserted ? 'Enqueued affiliate child event' : 'Affiliate child event already exists', {
    ...buildAffiliateEventLogFields(event),
  });
  logImpactReferralDebug(
    inserted ? 'Enqueued affiliate child event' : 'Affiliate child event already exists',
    buildAffiliateEventLogFields(event)
  );
  return event;
}

export async function enqueueImpactSaleReversalForCharge(
  params: EnqueueImpactSaleReversalForChargeParams
): Promise<AffiliateEventRow | null> {
  const database = getDatabaseClient(params.database);
  const parentSaleEvent = await getImpactSaleEventByChargeId(database, params.stripeChargeId);

  if (!parentSaleEvent) {
    await persistPendingSaleReversal(database, params);
    logInfo(
      'Impact sale reversal deferred because sale row is not yet recorded; will reconcile on dispatch',
      {
        affiliate_provider: 'impact',
        affiliate_event_type: 'sale_reversal',
        stripe_charge_id: params.stripeChargeId,
        dispute_id: params.disputeId,
      }
    );
    return null;
  }

  const dedupeKey = `affiliate:impact:sale_reversal:${params.stripeChargeId}`;
  const mappingAvailable = eventHasImpactMapping(parentSaleEvent);

  if (parentSaleEvent.delivery_state === 'delivered' && !mappingAvailable) {
    logWarning(
      'Impact sale reversal requires manual follow-up because delivered sale mapping is missing',
      {
        ...buildAffiliateEventLogFields(parentSaleEvent),
        affiliate_event_type: 'sale_reversal',
        affiliate_dedupe_key: dedupeKey,
        stripe_charge_id: params.stripeChargeId,
        dispute_id: params.disputeId,
      }
    );
    return null;
  }

  const { event, inserted } = await upsertAffiliateEventByDedupeKey(
    database,
    buildSaleReversalInsertValues({
      parentSaleEvent,
      dedupeKey,
      stripeChargeId: params.stripeChargeId,
      disputeId: params.disputeId,
      amount: params.amount,
      currency: params.currency,
      eventDate: params.eventDate,
    }).values
  );
  logInfo(
    inserted ? 'Enqueued Impact sale reversal event' : 'Impact sale reversal event already exists',
    {
      ...buildAffiliateEventLogFields(event),
    }
  );
  return event;
}

async function persistPendingSaleReversal(
  database: DatabaseClient,
  params: EnqueueImpactSaleReversalForChargeParams
): Promise<void> {
  await database
    .insert(pending_impact_sale_reversals)
    .values({
      stripe_charge_id: params.stripeChargeId,
      dispute_id: params.disputeId,
      amount: params.amount,
      currency: params.currency,
      event_date: params.eventDate.toISOString(),
    })
    .onConflictDoNothing({
      target: [pending_impact_sale_reversals.stripe_charge_id],
    });
}

async function reconcilePendingSaleReversals(
  database: DatabaseClient
): Promise<{ materialized: number }> {
  const expiredBefore = new Date(Date.now() - PENDING_SALE_REVERSAL_TTL_MS).toISOString();
  await database
    .delete(pending_impact_sale_reversals)
    .where(lt(pending_impact_sale_reversals.created_at, expiredBefore));

  const backoffMs = sql`least(
    ${INITIAL_RETRY_BACKOFF_MS} * power(2, least(${pending_impact_sale_reversals.attempt_count}, 30)),
    ${MAX_RETRY_BACKOFF_MS}
  )`;
  const pendingRows = await database
    .select()
    .from(pending_impact_sale_reversals)
    .where(
      or(
        isNull(pending_impact_sale_reversals.last_attempt_at),
        sql`${pending_impact_sale_reversals.last_attempt_at} <= now() - (${backoffMs} * interval '1 millisecond')`
      )
    )
    .orderBy(asc(pending_impact_sale_reversals.created_at))
    .limit(PENDING_SALE_REVERSAL_BATCH_LIMIT);
  if (pendingRows.length === 0) {
    return { materialized: 0 };
  }

  const chargeIds = pendingRows.map(pending => pending.stripe_charge_id);

  const saleEvents = await database
    .select()
    .from(user_affiliate_events)
    .where(
      and(
        eq(user_affiliate_events.provider, 'impact'),
        eq(user_affiliate_events.event_type, 'sale'),
        inArray(user_affiliate_events.stripe_charge_id, chargeIds)
      )
    )
    .orderBy(asc(user_affiliate_events.created_at), asc(user_affiliate_events.id));
  const saleEventByChargeId = new Map<string, AffiliateEventRow>();
  for (const saleEvent of saleEvents) {
    if (saleEvent.stripe_charge_id) {
      saleEventByChargeId.set(saleEvent.stripe_charge_id, saleEvent);
    }
  }

  await database
    .update(pending_impact_sale_reversals)
    .set({
      attempt_count: sql`${pending_impact_sale_reversals.attempt_count} + 1`,
      last_attempt_at: new Date().toISOString(),
    })
    .where(inArray(pending_impact_sale_reversals.stripe_charge_id, chargeIds));

  const materializableReversals: Array<{
    dedupeKey: string;
    values: AffiliateEventInsertValues;
  }> = [];
  const resolvedChargeIds: string[] = [];

  for (const pending of pendingRows) {
    const parentSaleEvent = saleEventByChargeId.get(pending.stripe_charge_id);

    if (!parentSaleEvent) {
      warnExceptInTest('Pending Impact sale reversal still waiting for sale row', {
        source: 'affiliate-events',
        affiliate_provider: 'impact',
        affiliate_event_type: 'sale_reversal',
        stripe_charge_id: pending.stripe_charge_id,
        dispute_id: pending.dispute_id,
      });
      continue;
    }

    const dedupeKey = `affiliate:impact:sale_reversal:${pending.stripe_charge_id}`;
    const { mappingAvailable, values } = buildSaleReversalInsertValues({
      parentSaleEvent,
      dedupeKey,
      stripeChargeId: pending.stripe_charge_id,
      disputeId: pending.dispute_id,
      amount: pending.amount,
      currency: pending.currency,
      eventDate: new Date(pending.event_date),
    });

    if (parentSaleEvent.delivery_state === 'delivered' && !mappingAvailable) {
      logWarning(
        'Impact sale reversal requires manual follow-up because delivered sale mapping is missing',
        {
          ...buildAffiliateEventLogFields(parentSaleEvent),
          affiliate_event_type: 'sale_reversal',
          affiliate_dedupe_key: dedupeKey,
          stripe_charge_id: pending.stripe_charge_id,
          dispute_id: pending.dispute_id,
        }
      );
      resolvedChargeIds.push(pending.stripe_charge_id);
      continue;
    }

    materializableReversals.push({ dedupeKey, values });
    resolvedChargeIds.push(pending.stripe_charge_id);
  }

  let materialized = 0;
  if (materializableReversals.length > 0) {
    const upsertedRows = await database
      .insert(user_affiliate_events)
      .values(materializableReversals.map(reversal => reversal.values))
      .onConflictDoUpdate({
        target: [user_affiliate_events.dedupe_key],
        set: { dedupe_key: sql`${user_affiliate_events.dedupe_key}` },
      })
      .returning(buildAffiliateEventReturningWithInsertedFlag());
    const upsertedByDedupeKey = new Map(upsertedRows.map(row => [row.dedupe_key, row]));

    for (const reversal of materializableReversals) {
      const row = upsertedByDedupeKey.get(reversal.dedupeKey);
      if (!row) {
        continue;
      }
      const { inserted, ...event } = row;
      materialized += 1;
      logInfo(
        inserted
          ? 'Enqueued Impact sale reversal event'
          : 'Impact sale reversal event already exists',
        {
          ...buildAffiliateEventLogFields(event),
        }
      );
    }
  }

  if (resolvedChargeIds.length > 0) {
    // Delete the placeholders for materialized reversals and terminal parent states as well,
    // so a delivered sale with missing Impact mapping does not re-trigger the follow-up warning.
    await database
      .delete(pending_impact_sale_reversals)
      .where(inArray(pending_impact_sale_reversals.stripe_charge_id, resolvedChargeIds));
  }

  return { materialized };
}

async function handleRetryableFailure(
  database: DatabaseClient,
  event: AffiliateEventRow,
  failureKind: Exclude<ImpactResolutionFailureKind, 'http_4xx' | 'submission_failed'>,
  statusCode?: number
): Promise<{ attemptCount: number; nextRetryAt: string }> {
  const nextRetryAt = computeNextRetryAt(event.attempt_count);
  const nextAttemptCount = await requeueAffiliateEvent(database, event.id, nextRetryAt);

  logWarning('Affiliate event delivery scheduled for retry', {
    ...buildAffiliateEventLogFields({
      ...event,
      delivery_state: 'queued',
      attempt_count: nextAttemptCount,
      next_retry_at: nextRetryAt,
      claimed_at: null,
    }),
    dispatch_source: 'cron',
    failure_kind: failureKind,
    status_code: statusCode,
  });

  return {
    attemptCount: nextAttemptCount,
    nextRetryAt,
  };
}

async function handlePermanentFailure(
  database: DatabaseClient,
  event: AffiliateEventRow,
  failureKind: 'http_4xx' | 'submission_failed',
  params?: { statusCode?: number; error?: string }
): Promise<number> {
  const nextAttemptCount = await failAffiliateEvent(database, event.id);

  logError('Affiliate event delivery failed permanently', {
    ...buildAffiliateEventLogFields({
      ...event,
      delivery_state: 'failed',
      attempt_count: nextAttemptCount,
    }),
    dispatch_source: 'cron',
    failure_kind: failureKind,
    status_code: params?.statusCode,
    error: params?.error,
  });

  if (event.event_type === 'sale') {
    const failedChildren = await failBlockedSaleReversalChildrenForParent(database, event.id);
    for (const childEvent of failedChildren) {
      logWarning('Blocked Impact sale reversal failed because parent sale failed', {
        ...buildAffiliateEventLogFields(childEvent),
        dispatch_source: 'cron',
      });
    }
  }

  return nextAttemptCount;
}

async function dispatchSaleReversalEvent(
  database: DatabaseClient,
  event: AffiliateEventRow,
  parentEvent: AffiliateEventRow | null
): Promise<'delivered' | 'retried' | 'failed'> {
  if (!parentEvent) {
    await handlePermanentFailure(database, event, 'submission_failed', {
      error: 'Parent sale event missing for reversal',
    });
    return 'failed';
  }

  if (parentEvent.delivery_state === 'failed') {
    await handlePermanentFailure(database, event, 'submission_failed', {
      error: 'Parent sale event failed before reversal could dispatch',
    });
    return 'failed';
  }

  let hydratedParentEvent = parentEvent;
  let impactActionId = getImpactActionId(hydratedParentEvent);
  const parentSubmissionUri = getImpactSubmissionUri(hydratedParentEvent);

  if (!impactActionId && parentSubmissionUri) {
    logInfo('Resolving queued Impact sale submission before reversal dispatch', {
      ...buildAffiliateEventLogFields(event),
      affiliate_parent_event_id: hydratedParentEvent.id,
      impact_action_id: null,
    });

    const resolution = await resolveImpactSubmissionUri(parentSubmissionUri);
    if (resolution.ok && resolution.status === 'resolved') {
      hydratedParentEvent = await updateAffiliateEventImpactMapping(database, hydratedParentEvent, {
        impactActionId: resolution.actionId,
      });
      impactActionId = resolution.actionId;

      logInfo('Resolved queued Impact submission to sale action ID', {
        ...buildAffiliateEventLogFields(hydratedParentEvent),
        dispatch_source: 'cron',
      });
    } else if (resolution.ok && resolution.status === 'pending') {
      await handleRetryableFailure(database, event, 'network');
      logWarning('Impact sale reversal waiting for queued sale submission to finish', {
        ...buildAffiliateEventLogFields(event),
        dispatch_source: 'cron',
      });
      return 'retried';
    } else if (
      !resolution.ok &&
      (resolution.failureKind === 'http_5xx' || resolution.failureKind === 'network')
    ) {
      await handleRetryableFailure(database, event, resolution.failureKind, resolution.statusCode);
      return 'retried';
    } else {
      await handlePermanentFailure(database, event, 'submission_failed', {
        error: resolution.ok ? 'Impact submission resolved without action ID' : resolution.error,
        statusCode: resolution.ok ? undefined : resolution.statusCode,
      });
      logWarning('Impact sale reversal requires manual follow-up because action mapping failed', {
        ...buildAffiliateEventLogFields(event),
        dispatch_source: 'cron',
      });
      return 'failed';
    }
  }

  if (!impactActionId) {
    await handlePermanentFailure(database, event, 'submission_failed', {
      error: 'Impact sale reversal missing action mapping',
    });
    logWarning('Impact sale reversal requires manual follow-up because action mapping is missing', {
      ...buildAffiliateEventLogFields(event),
      dispatch_source: 'cron',
    });
    return 'failed';
  }

  const reversalResult = await reverseImpactAction({
    actionId: impactActionId,
  });

  if (reversalResult.ok) {
    const deliveredEvent = await markAffiliateEventDelivered(database, event, {
      clearClaimedAt: reversalResult.skipped === 'unconfigured',
      impactMapping: {
        impactActionId,
        impactSubmissionUri:
          reversalResult.delivery === 'queued' ? reversalResult.submissionUri : null,
      },
    });

    logInfo(
      reversalResult.skipped === 'unconfigured'
        ? 'Skipped Impact sale reversal because Impact is unconfigured'
        : 'Delivered Impact sale reversal',
      {
        ...buildAffiliateEventLogFields(deliveredEvent),
        dispatch_source: 'cron',
      }
    );
    return 'delivered';
  }

  if (
    reversalResult.failureKind === 'http_4xx' ||
    reversalResult.failureKind === 'submission_failed'
  ) {
    await handlePermanentFailure(database, event, reversalResult.failureKind, {
      statusCode: reversalResult.statusCode,
      error: reversalResult.error,
    });
    logWarning('Impact sale reversal requires manual follow-up after permanent failure', {
      ...buildAffiliateEventLogFields(event),
      dispatch_source: 'cron',
    });
    return 'failed';
  }

  await handleRetryableFailure(
    database,
    event,
    reversalResult.failureKind,
    reversalResult.statusCode
  );
  return 'retried';
}

async function processClaimedAffiliateEvent(
  database: DatabaseClient,
  event: AffiliateEventRow,
  summary: AffiliateEventDispatchSummary,
  parentSaleEvent: AffiliateEventRow | null
): Promise<void> {
  if (event.event_type === 'sale_reversal') {
    const reversalOutcome = await dispatchSaleReversalEvent(database, event, parentSaleEvent);
    if (reversalOutcome === 'delivered') {
      summary.delivered += 1;
    } else if (reversalOutcome === 'retried') {
      summary.retried += 1;
    } else {
      summary.failed += 1;
    }
    return;
  }

  const impactPayload = buildImpactConversionPayloadForEvent(event);
  const result: ImpactDispatchResult = await sendImpactConversionPayload(impactPayload);
  if (result.ok) {
    const impactMapping =
      event.event_type === 'sale' && result.delivery === 'immediate'
        ? { impactActionId: result.actionId, impactSubmissionUri: null }
        : event.event_type === 'sale' && result.delivery === 'queued'
          ? { impactSubmissionUri: result.submissionUri }
          : undefined;

    const deliveredEvent = await markAffiliateEventDelivered(database, event, {
      clearClaimedAt: result.skipped === 'unconfigured',
      impactMapping,
    });
    summary.delivered += 1;

    logInfo(
      result.skipped === 'unconfigured'
        ? 'Skipped affiliate event delivery because Impact is unconfigured'
        : 'Delivered affiliate event',
      {
        ...buildAffiliateEventLogFields(deliveredEvent),
        dispatch_source: 'cron',
      }
    );
    logImpactReferralDebug(
      result.skipped === 'unconfigured'
        ? 'Skipped affiliate event delivery because Impact is unconfigured'
        : 'Delivered affiliate event',
      {
        ...buildAffiliateEventLogFields(deliveredEvent),
        dispatch_source: 'cron',
        delivery: result.skipped ?? result.delivery ?? null,
      }
    );

    if (event.event_type === getParentEventType(event.provider) || event.event_type === 'sale') {
      const unblockedChildren = await promoteBlockedChildren(database, event.id);
      summary.unblocked += unblockedChildren.length;
      for (const childEvent of unblockedChildren) {
        logInfo('Unblocked affiliate child event', {
          ...buildAffiliateEventLogFields(childEvent),
          dispatch_source: 'cron',
        });
      }
    }

    return;
  }

  if (result.failureKind === 'http_4xx' || result.failureKind === 'submission_failed') {
    logImpactReferralDebug('Affiliate event delivery failed permanently', {
      ...buildAffiliateEventLogFields(event),
      dispatch_source: 'cron',
      failureKind: result.failureKind,
      statusCode: result.statusCode ?? null,
    });
    await handlePermanentFailure(database, event, result.failureKind, {
      statusCode: result.statusCode,
      error: result.error,
    });
    summary.failed += 1;
    return;
  }

  logImpactReferralDebug('Affiliate event delivery scheduled for retry', {
    ...buildAffiliateEventLogFields(event),
    dispatch_source: 'cron',
    failureKind: result.failureKind,
    statusCode: result.statusCode ?? null,
  });
  await handleRetryableFailure(database, event, result.failureKind, result.statusCode);
  summary.retried += 1;
}

export async function dispatchQueuedAffiliateEvents(params?: {
  database?: DatabaseClient;
  limit?: number;
}): Promise<AffiliateEventDispatchSummary> {
  const database = getDatabaseClient(params?.database);
  const limit = params?.limit ?? DEFAULT_CLAIM_LIMIT;
  logImpactReferralDebug('Processing affiliate event dispatch queue', {
    limit,
    impactConfigured: isImpactConfigured(),
  });
  const summary: AffiliateEventDispatchSummary = {
    reclaimed: 0,
    claimed: 0,
    delivered: 0,
    retried: 0,
    failed: 0,
    unblocked: 0,
  };

  const impactConfigured = isImpactConfigured();
  if (!impactConfigured) {
    logInfo(
      'Processing affiliate event dispatch as a no-op because Impact credentials are not configured',
      {
        dispatch_source: 'cron',
      }
    );
  }

  const reclaimed = await reclaimStaleSendingEvents(database);
  summary.reclaimed = reclaimed.length;
  for (const event of reclaimed) {
    logWarning('Reclaimed stale affiliate event claim', {
      ...buildAffiliateEventLogFields(event),
      dispatch_source: 'cron',
    });
  }

  const failedBlockedChildren = await failBlockedSaleReversalChildrenWithFailedParents(database);
  summary.failed += failedBlockedChildren.length;
  for (const childEvent of failedBlockedChildren) {
    logWarning('Blocked Impact sale reversal failed because parent sale is terminal', {
      ...buildAffiliateEventLogFields(childEvent),
      dispatch_source: 'cron',
    });
  }

  const reconciledChildren = await reconcileBlockedChildrenWithDeliveredParents(database);
  summary.unblocked += reconciledChildren.length;
  for (const childEvent of reconciledChildren) {
    logWarning('Recovered blocked affiliate child event after parent delivery', {
      ...buildAffiliateEventLogFields(childEvent),
      dispatch_source: 'cron',
    });
  }

  const { materialized: materializedReversals } = await reconcilePendingSaleReversals(database);
  if (materializedReversals > 0) {
    logInfo('Materialized deferred Impact sale reversals once sale rows appeared', {
      dispatch_source: 'cron',
      materialized_count: materializedReversals,
    });
  }

  let remaining = limit;
  while (remaining > 0) {
    const claimedEvents = await claimQueuedEvents(database, remaining);
    if (claimedEvents.length === 0) {
      break;
    }

    summary.claimed += claimedEvents.length;
    remaining -= claimedEvents.length;

    for (const event of claimedEvents) {
      logInfo('Claimed affiliate event for dispatch', {
        ...buildAffiliateEventLogFields(event),
        dispatch_source: 'cron',
      });
      logImpactReferralDebug('Claimed affiliate event for dispatch', {
        ...buildAffiliateEventLogFields(event),
        dispatch_source: 'cron',
      });
    }

    const parentSaleEventByReversalId = new Map<string, AffiliateEventRow>();
    const reversalParentIds = [
      ...new Set(
        claimedEvents.flatMap(event =>
          event.event_type === 'sale_reversal' && event.parent_event_id
            ? [event.parent_event_id]
            : []
        )
      ),
    ];
    if (reversalParentIds.length > 0) {
      const parentEvents = await database
        .select()
        .from(user_affiliate_events)
        .where(inArray(user_affiliate_events.id, reversalParentIds));
      for (const parentEvent of parentEvents) {
        parentSaleEventByReversalId.set(parentEvent.id, parentEvent);
      }
    }

    const workerCount = Math.min(AFFILIATE_EVENT_DISPATCH_CONCURRENCY, claimedEvents.length);
    let nextEventIndex = 0;
    const workers = Array.from({ length: workerCount }, async () => {
      while (nextEventIndex < claimedEvents.length) {
        const event = claimedEvents[nextEventIndex];
        nextEventIndex += 1;
        if (!event) {
          continue;
        }
        const parentSaleEvent =
          event.event_type === 'sale_reversal' && event.parent_event_id
            ? (parentSaleEventByReversalId.get(event.parent_event_id) ?? null)
            : null;
        await processClaimedAffiliateEvent(database, event, summary, parentSaleEvent);
      }
    });
    await Promise.all(workers);
  }

  return summary;
}
