import 'server-only';

import { createHash } from 'crypto';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  buildImpactAdvocateRegisterParticipantPayload,
  extractAdvocateReferralCodeFromUpsertResponse,
  getImpactAdvocateProgramId,
  isImpactAdvocateConfigured,
  sendImpactAdvocateRegisterParticipantPayload,
  type ImpactAdvocateDispatchResult,
  type ImpactAdvocateRegisterParticipantPayload,
} from '@/lib/impact/advocate';
import { getUniqueViolationConstraint } from '@/lib/db-errors';
import { normalizeEmailVariants } from '@kilocode/web-shared/lib/email-address';
import { logImpactReferralDebug } from '@/lib/impact/debug';
import {
  IMPACT_REFERRAL_TOUCH_VALIDITY_MS,
  redactLandingPathForLogs,
  type ParsedImpactAffiliateTouch,
  type ParsedImpactReferralTouch,
} from '@/lib/impact/referral-utils';
import {
  RETENTION_TIME_BUDGET_MS,
  batchTimeoutStatement,
  resolveBatchTimeouts,
  runRetentionBatches,
  type RetentionBatchOutcome,
} from '@/lib/retention-batch';
import {
  deleted_user_email_tombstones,
  impact_advocate_participants,
  impact_advocate_registration_attempts,
  impact_attribution_touch_markers,
  impact_attribution_touches,
  referral_codes,
  type User,
} from '@kilocode/db/schema';
import {
  ImpactAdvocateAttemptDeliveryState,
  ImpactAdvocateProgramKey,
  ImpactAdvocateRegistrationState,
  ImpactAttributionTouchProvider,
  ImpactAttributionTouchType,
  type ImpactReferralProduct,
  resolveImpactAdvocateProgramKey,
  resolveImpactReferralProduct,
} from '@kilocode/db/schema-types';
import { and, asc, eq, inArray, lte, ne, or, sql } from 'drizzle-orm';

type DatabaseClient = typeof db | DrizzleTransaction;

type AttributionActor = {
  userId?: string | null;
  anonymousId?: string | null;
};

export type ImpactAdvocateRegistrationDispatchSummary = {
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
};

const IMPACT_ADVOCATE_REGISTRATION_CLAIM_STALE_MS = 15 * 60 * 1000;
const IMPACT_ADVOCATE_REFERRAL_CODE_UNIQUE_CONSTRAINT =
  'UQ_impact_advocate_participants_program_referral_identifier';

function getDatabaseClient(database?: DatabaseClient): DatabaseClient {
  return database ?? db;
}

function buildHashedDedupeKey(parts: Array<string | null | undefined>): string {
  const normalized = parts.map(part => part?.trim() ?? '').join('|');
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function touchMinuteBucket(touchedAt: Date): string {
  return touchedAt.toISOString().slice(0, 16);
}

function touchIdentity(actor: AttributionActor): string {
  if (actor.userId) return `user:${actor.userId}`;
  if (actor.anonymousId) return `anon:${actor.anonymousId}`;
  return 'anonymous:missing';
}

function isImpactAdvocateRegisterParticipantPayload(
  value: Record<string, unknown> | null
): value is ImpactAdvocateRegisterParticipantPayload {
  if (!value) {
    return false;
  }

  // Only assert the SaaSquatch-required fields. Extra keys (e.g. legacy
  // `programId` rows persisted before the endpoint fix) are tolerated here
  // and stripped at send time by sanitizeRegisterParticipantPayloadForWire.
  return (
    typeof value.id === 'string' &&
    typeof value.accountId === 'string' &&
    typeof value.email === 'string' &&
    typeof value.cookies === 'string' &&
    (value.locale === undefined || typeof value.locale === 'string') &&
    (value.countryCode === undefined || typeof value.countryCode === 'string')
  );
}

export function hashNormalizedEmailForDeletionTombstone(normalizedEmail: string): string {
  return createHash('sha256').update(normalizedEmail.trim().toLowerCase(), 'utf8').digest('hex');
}

export async function recordImpactAffiliateTouch(params: {
  database?: DatabaseClient;
  product?: ImpactReferralProduct | null;
  userId?: string | null;
  anonymousId?: string | null;
  touch: ParsedImpactAffiliateTouch;
}): Promise<void> {
  const database = getDatabaseClient(params.database);
  const product = resolveImpactReferralProduct({ product: params.product ?? params.touch.product });
  const dedupeKey = buildHashedDedupeKey([
    product,
    touchIdentity(params),
    ImpactAttributionTouchType.Affiliate,
    ImpactAttributionTouchProvider.ImpactPerformance,
    params.touch.trackingId,
    params.touch.landingPath,
    touchMinuteBucket(params.touch.touchedAt),
  ]);

  const [insertedTouch] = await database
    .insert(impact_attribution_touches)
    .values({
      dedupe_key: dedupeKey,
      product,
      program_key: null,
      anonymous_id: params.anonymousId ?? null,
      user_id: params.userId ?? null,
      touch_type: ImpactAttributionTouchType.Affiliate,
      provider: ImpactAttributionTouchProvider.ImpactPerformance,
      opaque_tracking_value: params.touch.trackingId,
      tracking_value_length: params.touch.trackingValueLength,
      is_tracking_value_accepted: params.touch.isTrackingValueAccepted,
      im_ref: params.touch.trackingId,
      landing_path: params.touch.landingPath,
      utm_source: params.touch.utmSource,
      utm_medium: params.touch.utmMedium,
      utm_campaign: params.touch.utmCampaign,
      utm_term: params.touch.utmTerm,
      utm_content: params.touch.utmContent,
      touched_at: params.touch.touchedAt.toISOString(),
      expires_at: params.touch.expiresAt.toISOString(),
    })
    .onConflictDoNothing({ target: [impact_attribution_touches.dedupe_key] })
    .returning({ id: impact_attribution_touches.id });

  logImpactReferralDebug(
    insertedTouch
      ? 'Recorded Impact affiliate attribution touch'
      : 'Impact affiliate touch already existed',
    {
      userId: params.userId ?? null,
      anonymousIdPresent: Boolean(params.anonymousId?.trim()),
      touchId: insertedTouch?.id ?? null,
      landingPath: redactLandingPathForLogs(params.touch.landingPath),
      trackingValueLength: params.touch.trackingValueLength,
      isTrackingValueAccepted: params.touch.isTrackingValueAccepted,
    }
  );
}

export async function recordImpactReferralTouch(params: {
  database?: DatabaseClient;
  product?: ImpactReferralProduct | null;
  programKey?: ImpactAdvocateProgramKey | null;
  userId?: string | null;
  anonymousId?: string | null;
  touch: ParsedImpactReferralTouch;
}): Promise<void> {
  const database = getDatabaseClient(params.database);
  const programKey = resolveImpactAdvocateProgramKey({
    product: params.product ?? params.touch.product ?? null,
    programKey: params.programKey ?? params.touch.programKey ?? null,
  });
  const product = resolveImpactReferralProduct({
    product: params.product ?? params.touch.product ?? null,
    programKey,
  });
  const dedupeKey = buildHashedDedupeKey([
    product,
    programKey,
    touchIdentity(params),
    ImpactAttributionTouchType.Referral,
    ImpactAttributionTouchProvider.ImpactAdvocate,
    params.touch.opaqueTrackingValue,
    params.touch.rsCode,
    params.touch.landingPath,
    touchMinuteBucket(params.touch.touchedAt),
  ]);

  const [insertedTouch] = await database
    .insert(impact_attribution_touches)
    .values({
      dedupe_key: dedupeKey,
      product,
      program_key: programKey,
      anonymous_id: params.anonymousId ?? null,
      user_id: params.userId ?? null,
      touch_type: ImpactAttributionTouchType.Referral,
      provider: ImpactAttributionTouchProvider.ImpactAdvocate,
      opaque_tracking_value: params.touch.opaqueTrackingValue,
      tracking_value_length: params.touch.trackingValueLength,
      is_tracking_value_accepted: params.touch.isTrackingValueAccepted,
      rs_code: params.touch.rsCode,
      rs_share_medium: params.touch.rsShareMedium,
      rs_engagement_medium: params.touch.rsEngagementMedium,
      landing_path: params.touch.landingPath,
      utm_source: params.touch.utmSource,
      utm_medium: params.touch.utmMedium,
      utm_campaign: params.touch.utmCampaign,
      utm_term: params.touch.utmTerm,
      utm_content: params.touch.utmContent,
      touched_at: params.touch.touchedAt.toISOString(),
      expires_at: params.touch.expiresAt.toISOString(),
    })
    .onConflictDoNothing({ target: [impact_attribution_touches.dedupe_key] })
    .returning({ id: impact_attribution_touches.id });

  logImpactReferralDebug(
    insertedTouch
      ? 'Recorded Impact Advocate referral touch'
      : 'Impact Advocate referral touch already existed',
    {
      userId: params.userId ?? null,
      anonymousIdPresent: Boolean(params.anonymousId?.trim()),
      touchId: insertedTouch?.id ?? null,
      landingPath: redactLandingPathForLogs(params.touch.landingPath),
      rsCodePresent: Boolean(params.touch.rsCode?.trim()),
      trackingValueLength: params.touch.trackingValueLength,
      isTrackingValueAccepted: params.touch.isTrackingValueAccepted,
    }
  );
}

export const IMPACT_ATTRIBUTION_TOUCH_CLEANUP_BATCH_SIZE = 2_500;

/**
 * Extra retention before purging expired touches so webhook deliveries or
 * retries that arrive after a touch expires can still evaluate attribution at
 * the conversion timestamp. Covers Stripe's multi-day webhook retry window.
 */
export const IMPACT_ATTRIBUTION_TOUCH_CLEANUP_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Deletes expired attribution touches in bounded, timeout-protected batches.
 * Both the denormalized `expires_at` and the exact 30-day validity boundary
 * used at conversion time must have passed, plus a webhook-retry grace window,
 * so a touch that conversion-time attribution still treats as valid is never
 * purged early. Before deleting, a compact user/product marker preserves the
 * fact that an accepted product-scoped touch existed so purged touches still
 * suppress the legacy affiliate fallback. Unaccepted touches never enter
 * attribution and leave no marker. Linked referral and conversion history
 * survives because those references clear to NULL on delete.
 */
export async function cleanupExpiredImpactAttributionTouches(
  params: {
    now?: Date;
    maxBatches?: number;
    deadline?: number;
  } = {}
): Promise<RetentionBatchOutcome> {
  const nowMs = params.now?.getTime() ?? Date.now();
  const expiresAtCutoff = new Date(nowMs - IMPACT_ATTRIBUTION_TOUCH_CLEANUP_GRACE_MS).toISOString();
  const touchedAtCutoff = new Date(
    nowMs - IMPACT_REFERRAL_TOUCH_VALIDITY_MS - IMPACT_ATTRIBUTION_TOUCH_CLEANUP_GRACE_MS
  ).toISOString();
  const deadline = params.deadline ?? nowMs + RETENTION_TIME_BUDGET_MS;

  return runRetentionBatches({
    deadline,
    maxBatches: params.maxBatches,
    runBatch: async remainingMs => {
      const timeouts = resolveBatchTimeouts(remainingMs);
      return db.transaction(async tx => {
        await tx.execute(batchTimeoutStatement(timeouts));

        const expiredRows = await tx
          .select({ id: impact_attribution_touches.id })
          .from(impact_attribution_touches)
          .where(
            and(
              lte(impact_attribution_touches.expires_at, expiresAtCutoff),
              lte(impact_attribution_touches.touched_at, touchedAtCutoff)
            )
          )
          .orderBy(asc(impact_attribution_touches.expires_at))
          .limit(IMPACT_ATTRIBUTION_TOUCH_CLEANUP_BATCH_SIZE + 1);

        const batchIds = expiredRows
          .slice(0, IMPACT_ATTRIBUTION_TOUCH_CLEANUP_BATCH_SIZE)
          .map(row => row.id);
        let deletedCount = 0;
        if (batchIds.length > 0) {
          // Derive markers from the rows actually deleted so concurrent updates
          // cannot attach a user or accept a tracking value after marker capture.
          const deletedRows = await tx
            .delete(impact_attribution_touches)
            .where(inArray(impact_attribution_touches.id, batchIds))
            .returning({
              userId: impact_attribution_touches.user_id,
              product: impact_attribution_touches.product,
              isTrackingValueAccepted: impact_attribution_touches.is_tracking_value_accepted,
              touchedAt: impact_attribution_touches.touched_at,
            });
          deletedCount = deletedRows.length;

          const markersByKey = new Map<
            string,
            { user_id: string; product: ImpactReferralProduct; first_touched_at: string }
          >();
          for (const row of deletedRows) {
            if (!row.userId || !row.isTrackingValueAccepted) continue;
            const key = `${row.userId}\u0000${row.product}`;
            const existing = markersByKey.get(key);
            if (!existing || row.touchedAt < existing.first_touched_at) {
              markersByKey.set(key, {
                user_id: row.userId,
                product: row.product,
                first_touched_at: row.touchedAt,
              });
            }
          }
          if (markersByKey.size > 0) {
            await tx
              .insert(impact_attribution_touch_markers)
              .values([...markersByKey.values()])
              .onConflictDoUpdate({
                target: [
                  impact_attribution_touch_markers.user_id,
                  impact_attribution_touch_markers.product,
                ],
                set: {
                  first_touched_at: sql`LEAST(impact_attribution_touch_markers.first_touched_at, EXCLUDED.first_touched_at)`,
                },
              });
          }
        }

        return {
          deletedCount,
          hasMore: expiredRows.length > IMPACT_ATTRIBUTION_TOUCH_CLEANUP_BATCH_SIZE,
        };
      });
    },
  });
}

export const IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_CLEANUP_BATCH_SIZE = 2_500;

/**
 * Deletes completed or terminally failed registration attempts that have passed
 * the retention window, in bounded timeout-protected batches. Active attempts
 * (queued, sending, or failed while the parent participant is retrying) are
 * never deleted. The predicate is re-checked inside the DELETE so a concurrent
 * dispatcher claiming or retrying an attempt cannot lose its row.
 */
export async function cleanupExpiredImpactAdvocateRegistrationAttempts(
  params: {
    now?: Date;
    maxBatches?: number;
    deadline?: number;
  } = {}
): Promise<RetentionBatchOutcome> {
  const nowMs = params.now?.getTime() ?? Date.now();
  const updatedAtCutoff = new Date(
    nowMs - IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_RETENTION_MS
  ).toISOString();
  const deadline = params.deadline ?? nowMs + RETENTION_TIME_BUDGET_MS;

  const eligiblePredicate = () =>
    and(
      lte(impact_advocate_registration_attempts.updated_at, updatedAtCutoff),
      or(
        eq(
          impact_advocate_registration_attempts.delivery_state,
          ImpactAdvocateAttemptDeliveryState.Succeeded
        ),
        and(
          eq(
            impact_advocate_registration_attempts.delivery_state,
            ImpactAdvocateAttemptDeliveryState.Failed
          ),
          ne(
            impact_advocate_participants.registration_state,
            ImpactAdvocateRegistrationState.Retrying
          )
        )
      )
    );

  return runRetentionBatches({
    deadline,
    maxBatches: params.maxBatches,
    runBatch: async remainingMs => {
      const timeouts = resolveBatchTimeouts(remainingMs);
      return db.transaction(async tx => {
        await tx.execute(batchTimeoutStatement(timeouts));

        const candidates = await tx
          .select({ id: impact_advocate_registration_attempts.id })
          .from(impact_advocate_registration_attempts)
          .innerJoin(
            impact_advocate_participants,
            eq(
              impact_advocate_participants.id,
              impact_advocate_registration_attempts.participant_id
            )
          )
          .where(eligiblePredicate())
          .orderBy(
            asc(impact_advocate_registration_attempts.updated_at),
            asc(impact_advocate_registration_attempts.id)
          )
          .limit(IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_CLEANUP_BATCH_SIZE + 1);

        const batchIds = candidates
          .slice(0, IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_CLEANUP_BATCH_SIZE)
          .map(row => row.id);

        let deletedCount = 0;
        if (batchIds.length > 0) {
          const deletedRows = await tx
            .delete(impact_advocate_registration_attempts)
            .where(
              and(
                inArray(impact_advocate_registration_attempts.id, batchIds),
                lte(impact_advocate_registration_attempts.updated_at, updatedAtCutoff),
                or(
                  eq(
                    impact_advocate_registration_attempts.delivery_state,
                    ImpactAdvocateAttemptDeliveryState.Succeeded
                  ),
                  and(
                    eq(
                      impact_advocate_registration_attempts.delivery_state,
                      ImpactAdvocateAttemptDeliveryState.Failed
                    ),
                    sql`${impact_advocate_registration_attempts.participant_id} IN (
                      SELECT ${impact_advocate_participants.id}
                      FROM ${impact_advocate_participants}
                      WHERE ${impact_advocate_participants.registration_state} <> ${ImpactAdvocateRegistrationState.Retrying}
                    )`
                  )
                )
              )
            )
            .returning({ id: impact_advocate_registration_attempts.id });
          deletedCount = deletedRows.length;
        }

        return {
          deletedCount,
          hasMore: candidates.length > IMPACT_ADVOCATE_REGISTRATION_ATTEMPT_CLEANUP_BATCH_SIZE,
        };
      });
    },
  });
}

export async function ensureImpactAdvocateParticipantProfile(params: {
  database?: DatabaseClient;
  programKey?: ImpactAdvocateProgramKey | null;
  user: Pick<User, 'id' | 'google_user_email'>;
  locale?: string | null;
  countryCode?: string | null;
  opaqueReferralIdentifier?: string | null;
}): Promise<{
  id: string;
  registration_state: ImpactAdvocateRegistrationState;
  opaque_referral_identifier: string | null;
}> {
  const database = getDatabaseClient(params.database);
  const programKey = params.programKey ?? ImpactAdvocateProgramKey.KiloPass;
  const isConfigured = isImpactAdvocateConfigured({ programKey });
  const email = params.user.google_user_email;
  const locale = params.locale ?? null;
  const countryCode = params.countryCode ?? null;
  const opaqueReferralIdentifier = params.opaqueReferralIdentifier ?? null;

  // Single conditional upsert: insert a new participant, or update only the
  // tracked profile columns when they actually changed. Registration state and
  // error fields belong to the registration lifecycle and are never rewritten
  // here; an omitted opaque_referral_identifier keeps the stored one.
  const { rows } = await database.execute<{
    id: string;
    registration_state: ImpactAdvocateRegistrationState;
    opaque_referral_identifier: string | null;
  }>(sql`
    WITH upserted AS (
      INSERT INTO impact_advocate_participants (
        program_key,
        user_id,
        advocate_id,
        advocate_account_id,
        opaque_referral_identifier,
        contact_email,
        locale,
        country_code,
        registration_state,
        last_error_code,
        last_error_message
      ) VALUES (
        ${programKey},
        ${params.user.id},
        ${email},
        ${email},
        ${opaqueReferralIdentifier},
        ${email},
        ${locale},
        ${countryCode},
        ${
          isConfigured
            ? ImpactAdvocateRegistrationState.Pending
            : ImpactAdvocateRegistrationState.Failed
        },
        ${isConfigured ? null : 'missing_configuration'},
        ${isConfigured ? null : 'Impact Advocate configuration is incomplete'}
      )
      ON CONFLICT (program_key, user_id) DO UPDATE SET
        advocate_id = EXCLUDED.advocate_id,
        advocate_account_id = EXCLUDED.advocate_account_id,
        contact_email = EXCLUDED.contact_email,
        locale = EXCLUDED.locale,
        country_code = EXCLUDED.country_code,
        opaque_referral_identifier = COALESCE(
          EXCLUDED.opaque_referral_identifier,
          impact_advocate_participants.opaque_referral_identifier
        ),
        updated_at = now()
      WHERE
        impact_advocate_participants.advocate_id IS DISTINCT FROM EXCLUDED.advocate_id
        OR impact_advocate_participants.advocate_account_id IS DISTINCT FROM EXCLUDED.advocate_account_id
        OR impact_advocate_participants.contact_email IS DISTINCT FROM EXCLUDED.contact_email
        OR impact_advocate_participants.locale IS DISTINCT FROM EXCLUDED.locale
        OR impact_advocate_participants.country_code IS DISTINCT FROM EXCLUDED.country_code
        OR (
          EXCLUDED.opaque_referral_identifier IS NOT NULL
          AND impact_advocate_participants.opaque_referral_identifier
            IS DISTINCT FROM EXCLUDED.opaque_referral_identifier
        )
      RETURNING id, registration_state, opaque_referral_identifier
    ),
    existing AS (
      SELECT id, registration_state, opaque_referral_identifier
      FROM impact_advocate_participants
      WHERE program_key = ${programKey}
        AND user_id = ${params.user.id}
        AND NOT EXISTS (SELECT 1 FROM upserted)
      FOR SHARE
    )
    SELECT id, registration_state, opaque_referral_identifier FROM upserted
    UNION ALL
    SELECT id, registration_state, opaque_referral_identifier FROM existing
  `);

  const participant = rows[0];
  if (participant) {
    return participant;
  }

  // The statement returns no row only when the participant did not exist in
  // the statement snapshot (a concurrent initial-insert race): the unchanged
  // profile case is served by the `existing` CTE, which uses `FOR SHARE` so
  // PostgreSQL Read Committed EvalPlanQual observes concurrently committed
  // lifecycle fields (including non-key columns such as registration_state)
  // instead of returning the pre-commit snapshot row. Re-read only for that
  // rare insert race.
  const fallback = await database.query.impact_advocate_participants.findFirst({
    where: and(
      eq(impact_advocate_participants.program_key, programKey),
      eq(impact_advocate_participants.user_id, params.user.id)
    ),
    columns: {
      id: true,
      registration_state: true,
      opaque_referral_identifier: true,
    },
  });

  if (!fallback) {
    throw new Error(`Impact Advocate participant missing for user ${params.user.id}`);
  }

  return fallback;
}

async function queueImpactAdvocateRegistrationAttempt(params: {
  database: DatabaseClient;
  programKey: ImpactAdvocateProgramKey;
  participantId: string;
  user: Pick<User, 'id'>;
  payload: ImpactAdvocateRegisterParticipantPayload;
  dedupeKeyParts: Array<string | null | undefined>;
  cookieValue: string | null;
  cookieValueLength: number;
  isConfigured: boolean;
  nowIso: string;
  attemptLabel: 'participant registration' | 'self-registration';
  trackingValueLength?: number;
  localePresent: boolean;
  countryCode: string | null;
}): Promise<void> {
  const attemptDedupeKey = buildHashedDedupeKey(params.dedupeKeyParts);

  const [insertedAttempt] = await params.database
    .insert(impact_advocate_registration_attempts)
    .values({
      program_key: params.programKey,
      participant_id: params.participantId,
      dedupe_key: attemptDedupeKey,
      opaque_cookie_value: params.cookieValue,
      cookie_value_length: params.cookieValueLength,
      delivery_state: params.isConfigured
        ? ImpactAdvocateAttemptDeliveryState.Queued
        : ImpactAdvocateAttemptDeliveryState.Failed,
      request_payload: params.payload satisfies Record<string, unknown>,
      response_payload: params.isConfigured
        ? null
        : ({ error: 'missing_configuration' } satisfies Record<string, unknown>),
      response_status_code: params.isConfigured ? null : 503,
    })
    .onConflictDoNothing({ target: [impact_advocate_registration_attempts.dedupe_key] })
    .returning({ id: impact_advocate_registration_attempts.id });

  logImpactReferralDebug(
    insertedAttempt
      ? `Queued Impact Advocate ${params.attemptLabel} attempt`
      : `Impact Advocate ${params.attemptLabel} attempt already existed`,
    {
      userId: params.user.id,
      participantId: params.participantId,
      attemptId: insertedAttempt?.id ?? null,
      programKey: params.programKey,
      impactAdvocateConfigured: params.isConfigured,
      ...(params.trackingValueLength === undefined
        ? {}
        : { trackingValueLength: params.trackingValueLength }),
      localePresent: params.localePresent,
      countryCode: params.countryCode,
    }
  );

  if (!insertedAttempt) {
    return;
  }

  await params.database
    .update(impact_advocate_participants)
    .set({
      registration_state: params.isConfigured
        ? ImpactAdvocateRegistrationState.Pending
        : ImpactAdvocateRegistrationState.Failed,
      last_error_code: params.isConfigured ? null : 'missing_configuration',
      last_error_message: params.isConfigured
        ? null
        : 'Impact Advocate configuration is incomplete',
      last_registration_attempt_at: params.nowIso,
    })
    .where(eq(impact_advocate_participants.id, params.participantId));
}

export async function queueImpactAdvocateParticipantRegistration(params: {
  database?: DatabaseClient;
  product?: ImpactReferralProduct | null;
  programKey?: ImpactAdvocateProgramKey | null;
  user: Pick<User, 'id' | 'google_user_email'>;
  referralTouch: ParsedImpactReferralTouch;
  locale?: string | null;
  countryCode?: string | null;
}): Promise<void> {
  if (!params.referralTouch.opaqueTrackingValue) {
    logImpactReferralDebug(
      'Skipped Impact Advocate participant registration queue; missing referral cookie value',
      {
        userId: params.user.id,
        landingPath: redactLandingPathForLogs(params.referralTouch.landingPath),
      }
    );
    return;
  }

  const database = getDatabaseClient(params.database);
  const programKey = resolveImpactAdvocateProgramKey({
    product: params.product ?? params.referralTouch.product ?? null,
    programKey: params.programKey ?? params.referralTouch.programKey ?? null,
  });
  const payload = buildImpactAdvocateRegisterParticipantPayload({
    user: params.user,
    referralCookieValue: params.referralTouch.opaqueTrackingValue,
    locale: params.locale,
    countryCode: params.countryCode,
  });
  const nowIso = new Date().toISOString();
  const isConfigured = isImpactAdvocateConfigured({ programKey });
  const participant = await ensureImpactAdvocateParticipantProfile({
    database,
    programKey,
    user: params.user,
    locale: params.locale,
    countryCode: params.countryCode,
  });

  await queueImpactAdvocateRegistrationAttempt({
    database,
    programKey,
    participantId: participant.id,
    user: params.user,
    payload,
    dedupeKeyParts: [
      'impact-advocate-registration',
      programKey,
      params.user.id,
      params.referralTouch.opaqueTrackingValue,
    ],
    cookieValue: params.referralTouch.opaqueTrackingValue,
    cookieValueLength: params.referralTouch.trackingValueLength,
    isConfigured,
    nowIso,
    attemptLabel: 'participant registration',
    trackingValueLength: params.referralTouch.trackingValueLength,
    localePresent: Boolean(params.locale?.trim()),
    countryCode: params.countryCode ?? null,
  });
}

/**
 * Queue an Upsert User attempt for an advocate-only Kilo user — someone who
 * has not arrived through a referral cookie themselves but is now actively
 * trying to share a referral link (e.g. the user has loaded /claw/refer).
 *
 * Without this, the only Kilo users with `impact_advocate_participants` rows
 * are referees; advocate-only users would have either no row or a row whose
 * `opaque_referral_identifier` was a Kilo-side UUID with no relationship to
 * the SaaSquatch-issued referral code. That UUID can never match an inbound
 * referee touch's `rs_code`, so the conversion lifecycle would resolve
 * `referrerUserId = null` and silently undercount attribution on the Kilo
 * side. See spec rules 11 and 51.
 *
 * Idempotent: deduped by user id, so repeated `/claw/refer` visits don't
 * stack attempts. The dispatcher (dispatchQueuedImpactAdvocateRegistrationAttempts)
 * extracts the SaaSquatch code from the response and writes it to
 * `participants.opaque_referral_identifier` exactly the same way as for
 * referee registrations.
 */
export async function queueImpactAdvocateSelfRegistration(params: {
  database?: DatabaseClient;
  product?: ImpactReferralProduct | null;
  programKey?: ImpactAdvocateProgramKey | null;
  user: Pick<User, 'id' | 'google_user_email'>;
  locale?: string | null;
  countryCode?: string | null;
}): Promise<void> {
  const database = getDatabaseClient(params.database);
  const programKey = resolveImpactAdvocateProgramKey({
    product: params.product ?? null,
    programKey: params.programKey ?? null,
  });
  const isConfigured = isImpactAdvocateConfigured({ programKey });
  const nowIso = new Date().toISOString();

  // Empty cookie envelope — advocate-only users have no inbound attribution.
  // SaaSquatch's Verified Access widget creates such users on the fly when
  // the JWT identifies them; this server-side mirror produces the same
  // outcome and lets us read the referralCodes back from the response.
  const payload = buildImpactAdvocateRegisterParticipantPayload({
    user: params.user,
    referralCookieValue: '',
    locale: params.locale,
    countryCode: params.countryCode,
  });

  const participant = await ensureImpactAdvocateParticipantProfile({
    database,
    programKey,
    user: params.user,
    locale: params.locale,
    countryCode: params.countryCode,
  });

  if (
    participant.registration_state === ImpactAdvocateRegistrationState.Registered &&
    participant.opaque_referral_identifier?.trim()
  ) {
    logImpactReferralDebug(
      'Skipped Impact Advocate self-registration; participant already registered with code',
      {
        userId: params.user.id,
        participantId: participant.id,
      }
    );
    return;
  }

  await queueImpactAdvocateRegistrationAttempt({
    database,
    programKey,
    participantId: participant.id,
    user: params.user,
    payload,
    dedupeKeyParts: ['impact-advocate-self-registration', programKey, params.user.id],
    cookieValue: null,
    cookieValueLength: 0,
    isConfigured,
    nowIso,
    attemptLabel: 'self-registration',
    localePresent: Boolean(params.locale?.trim()),
    countryCode: params.countryCode ?? null,
  });
}

export async function createDeletedUserEmailTombstone(params: {
  database?: DatabaseClient;
  normalizedEmail: string | null;
}): Promise<void> {
  if (!params.normalizedEmail) {
    return;
  }

  const database = getDatabaseClient(params.database);
  const hashes = [
    ...new Set(
      normalizeEmailVariants(params.normalizedEmail).map(hashNormalizedEmailForDeletionTombstone)
    ),
  ];
  await database
    .insert(deleted_user_email_tombstones)
    .values(hashes.map(normalized_email_hash => ({ normalized_email_hash })))
    .onConflictDoNothing({ target: [deleted_user_email_tombstones.normalized_email_hash] });
}

export function localeFromHeaders(headers?: Headers): string | null {
  const acceptLanguage = headers?.get('accept-language')?.trim();
  if (!acceptLanguage) return null;
  return acceptLanguage.split(',')[0]?.trim() || null;
}

export function countryCodeFromHeaders(headers?: Headers): string | null {
  const countryCode = headers?.get('x-vercel-ip-country')?.trim();
  return countryCode ? countryCode : null;
}

/**
 * Prepare referral sharing for an advocate. Inserts the legacy internal
 * `referral_codes` row (kept for internal attribution flows, intentionally
 * separate from the SaaSquatch-issued `opaque_referral_identifier`) and queues
 * idempotent self-registration with the request's locale and country.
 */
export async function prepareImpactAdvocateReferralSharing(params: {
  database?: DatabaseClient;
  programKey: ImpactAdvocateProgramKey;
  user: Pick<User, 'id' | 'google_user_email'>;
  headers?: Headers;
}): Promise<void> {
  const database = getDatabaseClient(params.database);
  await Promise.all([
    database
      .insert(referral_codes)
      .values({ kilo_user_id: params.user.id, code: crypto.randomUUID() })
      .onConflictDoNothing({ target: [referral_codes.kilo_user_id] }),
    queueImpactAdvocateSelfRegistration({
      database,
      programKey: params.programKey,
      user: params.user,
      locale: localeFromHeaders(params.headers),
      countryCode: countryCodeFromHeaders(params.headers),
    }),
  ]);
}

function registrationBackoffDelayMs(attemptCount: number): number {
  const maxDelayMs = 60 * 60 * 1000;
  const initialDelayMs = 60 * 1000;
  return Math.min(initialDelayMs * 2 ** Math.max(attemptCount, 0), maxDelayMs);
}

function nextRegistrationRetryAt(attemptCount: number): string {
  return new Date(Date.now() + registrationBackoffDelayMs(attemptCount)).toISOString();
}

const IMPACT_ADVOCATE_REGISTRATION_DISPATCH_CONCURRENCY = 10;

type ClaimedImpactAdvocateRegistrationAttempt = {
  id: string;
  participant_id: string;
  request_payload: Record<string, unknown> | null;
  response_status_code: number | null;
  attempt_count: number;
  participant_program_key: ImpactAdvocateProgramKey;
  participant_user_id: string;
  created_at: string | Date;
};

type RegistrationAttemptCompletion = {
  row: ClaimedImpactAdvocateRegistrationAttempt;
  outcome: 'delivered' | 'retried' | 'failed';
  attemptDeliveryState: ImpactAdvocateAttemptDeliveryState;
  attemptCount: number;
  completedAt: string;
  nextRetryAt: string | null;
  responseStatusCode: number | null;
  responsePayload: Record<string, unknown>;
  participantRegistrationState: ImpactAdvocateRegistrationState;
  participantRegisteredAt: string | null;
  participantLastErrorCode: string | null;
  participantLastErrorMessage: string | null;
  participantOpaqueReferralIdentifier: string | null;
  advocateCode: string | null;
  programId: string | null;
};

type RegistrationParticipantCompletion = {
  id: string;
  registrationState: ImpactAdvocateRegistrationState;
  registeredAt: string | null;
  lastRegistrationAttemptAt: string;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  opaqueReferralIdentifier: string | null;
};

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const run = async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      const item = items[index];
      if (item === undefined) return;
      results[index] = await worker(item);
    }
  };
  const runnerCount = Math.min(Math.max(concurrency, 1), items.length);
  await Promise.all(Array.from({ length: runnerCount }, () => run()));
  return results;
}

function claimedRowTimestamp(value: string | Date): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

async function updateRegistrationAttemptCompletions(
  database: DatabaseClient,
  completions: RegistrationAttemptCompletion[]
): Promise<void> {
  if (completions.length === 0) return;
  const attemptValues = completions.map(
    completion => sql`(
      ${completion.row.id}::uuid,
      ${completion.attemptDeliveryState}::text,
      ${completion.attemptCount}::int,
      ${completion.nextRetryAt}::timestamptz,
      ${completion.completedAt}::timestamptz,
      ${completion.responseStatusCode}::int,
      ${JSON.stringify(completion.responsePayload)}::jsonb
    )`
  );
  await database.execute(sql`
    UPDATE impact_advocate_registration_attempts AS attempt
    SET delivery_state = v.delivery_state,
        attempt_count = v.attempt_count,
        next_retry_at = v.next_retry_at,
        claimed_at = v.claimed_at,
        response_status_code = v.response_status_code,
        response_payload = v.response_payload,
        updated_at = now()
    FROM (
      VALUES ${sql.join(attemptValues, sql`, `)}
    ) AS v(
      id,
      delivery_state,
      attempt_count,
      next_retry_at,
      claimed_at,
      response_status_code,
      response_payload
    )
    WHERE attempt.id = v.id
  `);
}

async function updateRegistrationParticipantCompletions(
  database: DatabaseClient,
  participantUpdates: RegistrationParticipantCompletion[]
): Promise<void> {
  if (participantUpdates.length === 0) return;
  const participantValues = participantUpdates.map(
    update => sql`(
      ${update.id}::uuid,
      ${update.registrationState}::text,
      ${update.registeredAt}::timestamptz,
      ${update.lastRegistrationAttemptAt}::timestamptz,
      ${update.lastErrorCode}::text,
      ${update.lastErrorMessage}::text,
      ${update.opaqueReferralIdentifier}::text
    )`
  );
  await database.execute(sql`
    UPDATE impact_advocate_participants AS participant
    SET registration_state = v.registration_state,
        registered_at = COALESCE(v.registered_at, participant.registered_at),
        last_registration_attempt_at = v.last_registration_attempt_at,
        last_error_code = v.last_error_code,
        last_error_message = v.last_error_message,
        opaque_referral_identifier = CASE
          WHEN v.opaque_referral_identifier IS NULL THEN participant.opaque_referral_identifier
          WHEN EXISTS (
            SELECT 1
            FROM impact_advocate_participants AS holder
            WHERE holder.program_key = participant.program_key
              AND holder.opaque_referral_identifier = v.opaque_referral_identifier
              AND holder.id <> participant.id
          ) THEN participant.opaque_referral_identifier
          ELSE v.opaque_referral_identifier
        END,
        updated_at = now()
    FROM (
      VALUES ${sql.join(participantValues, sql`, `)}
    ) AS v(
      id,
      registration_state,
      registered_at,
      last_registration_attempt_at,
      last_error_code,
      last_error_message,
      opaque_referral_identifier
    )
    WHERE participant.id = v.id
  `);
}

async function persistSingleRegistrationCompletion(
  completion: RegistrationAttemptCompletion,
  participantUpdate: RegistrationParticipantCompletion | undefined
): Promise<void> {
  const persist = async (update: RegistrationParticipantCompletion | undefined) => {
    await db.transaction(async tx => {
      await updateRegistrationAttemptCompletions(tx, [completion]);
      if (update) {
        await updateRegistrationParticipantCompletions(tx, [update]);
      }
    });
  };

  try {
    await persist(participantUpdate);
  } catch (error) {
    if (
      participantUpdate?.opaqueReferralIdentifier &&
      getUniqueViolationConstraint(error) === IMPACT_ADVOCATE_REFERRAL_CODE_UNIQUE_CONSTRAINT
    ) {
      console.error(
        '[impact-referral] Failed to persist Impact Advocate registration completion; retrying without referral code',
        {
          attemptId: completion.row.id,
          participantId: completion.row.participant_id,
          error: error instanceof Error ? error.message : String(error),
        }
      );
      try {
        await persist({ ...participantUpdate, opaqueReferralIdentifier: null });
      } catch (retryError) {
        console.error(
          '[impact-referral] Failed to persist Impact Advocate registration completion after code retry',
          {
            attemptId: completion.row.id,
            participantId: completion.row.participant_id,
            error: retryError instanceof Error ? retryError.message : String(retryError),
          }
        );
      }
      return;
    }
    console.error('[impact-referral] Failed to persist Impact Advocate registration completion', {
      attemptId: completion.row.id,
      participantId: completion.row.participant_id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function persistRegistrationCompletionRows(params: {
  completions: RegistrationAttemptCompletion[];
  participantUpdates: Map<string, RegistrationParticipantCompletion>;
}): Promise<void> {
  if (params.completions.length === 0) return;

  try {
    await db.transaction(async tx => {
      await updateRegistrationAttemptCompletions(tx, params.completions);
      await updateRegistrationParticipantCompletions(tx, [...params.participantUpdates.values()]);
    });
    return;
  } catch (error) {
    console.error(
      '[impact-referral] Failed to persist Impact Advocate registration completion batch; retrying rows individually',
      {
        batchSize: params.completions.length,
        error: error instanceof Error ? error.message : String(error),
      }
    );
  }

  for (const completion of params.completions) {
    await persistSingleRegistrationCompletion(
      completion,
      params.participantUpdates.get(completion.row.participant_id)
    );
  }
}

export async function dispatchQueuedImpactAdvocateRegistrationAttempts(params?: {
  limit?: number;
}): Promise<ImpactAdvocateRegistrationDispatchSummary> {
  const limit = params?.limit ?? 100;
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const staleClaimedAt = new Date(now - IMPACT_ADVOCATE_REGISTRATION_CLAIM_STALE_MS).toISOString();

  // Atomically claim eligible attempts and return everything the dispatcher
  // needs in one statement. FOR UPDATE SKIP LOCKED keeps concurrent dispatchers
  // from claiming the same rows.
  const { rows: rawClaimedRows } = await db.execute<ClaimedImpactAdvocateRegistrationAttempt>(sql`
    UPDATE impact_advocate_registration_attempts AS attempt
    SET delivery_state = ${ImpactAdvocateAttemptDeliveryState.Sending},
        claimed_at = ${nowIso},
        updated_at = now()
    FROM (
      SELECT
        candidate.id,
        candidate.created_at,
        participant.program_key AS participant_program_key,
        participant.user_id AS participant_user_id
      FROM impact_advocate_registration_attempts AS candidate
      INNER JOIN impact_advocate_participants AS participant
        ON participant.id = candidate.participant_id
      WHERE
        candidate.delivery_state = ${ImpactAdvocateAttemptDeliveryState.Queued}
        OR (
          participant.registration_state = ${ImpactAdvocateRegistrationState.Retrying}
          AND candidate.delivery_state = ${ImpactAdvocateAttemptDeliveryState.Failed}
          AND (
            candidate.next_retry_at IS NULL
            OR candidate.next_retry_at <= ${nowIso}
          )
        )
        OR (
          candidate.delivery_state = ${ImpactAdvocateAttemptDeliveryState.Sending}
          AND candidate.claimed_at <= ${staleClaimedAt}
        )
      ORDER BY candidate.created_at ASC, candidate.id ASC
      LIMIT ${limit}
      FOR UPDATE OF candidate SKIP LOCKED
    ) AS claimed
    WHERE attempt.id = claimed.id
    RETURNING
      attempt.id,
      attempt.participant_id,
      attempt.request_payload,
      attempt.response_status_code,
      attempt.attempt_count,
      attempt.created_at,
      claimed.participant_program_key,
      claimed.participant_user_id
  `);

  const claimedRows = [...rawClaimedRows].sort((left, right) => {
    const leftTime = claimedRowTimestamp(left.created_at);
    const rightTime = claimedRowTimestamp(right.created_at);
    if (leftTime !== rightTime) return leftTime - rightTime;
    return left.id.localeCompare(right.id);
  });

  logImpactReferralDebug('Claimed queued Impact Advocate participant registration attempts', {
    claimed: claimedRows.length,
    limit,
  });

  const sendable: Array<{
    row: ClaimedImpactAdvocateRegistrationAttempt;
    payload: ImpactAdvocateRegisterParticipantPayload;
  }> = [];
  for (const row of claimedRows) {
    const payload = row.request_payload;
    if (isImpactAdvocateRegisterParticipantPayload(payload)) {
      sendable.push({ row, payload });
    }
  }

  const sendResults = await mapWithConcurrency(
    sendable,
    IMPACT_ADVOCATE_REGISTRATION_DISPATCH_CONCURRENCY,
    async ({ row, payload }) => {
      logImpactReferralDebug('Dispatching Impact Advocate participant registration attempt', {
        attemptId: row.id,
        participantId: row.participant_id,
        userId: row.participant_user_id,
        attemptCount: row.attempt_count,
      });

      let result: ImpactAdvocateDispatchResult;
      try {
        result = await sendImpactAdvocateRegisterParticipantPayload(payload, {
          programKey: row.participant_program_key,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logImpactReferralDebug('Impact Advocate participant registration dispatch threw', {
          attemptId: row.id,
          participantId: row.participant_id,
          userId: row.participant_user_id,
          error: message,
        });
        result = { ok: false, failureKind: 'network', error: message };
      }

      logImpactReferralDebug('Impact Advocate participant registration dispatch result', {
        attemptId: row.id,
        participantId: row.participant_id,
        userId: row.participant_user_id,
        ok: result.ok,
        failureKind: result.ok ? null : result.failureKind,
        statusCode: result.statusCode ?? null,
      });

      return result;
    }
  );

  const sendResultsByAttemptId = new Map<string, ImpactAdvocateDispatchResult>();
  for (let index = 0; index < sendable.length; index++) {
    const item = sendable[index];
    const result = sendResults[index];
    if (item && result) {
      sendResultsByAttemptId.set(item.row.id, result);
    }
  }

  const completions: RegistrationAttemptCompletion[] = [];
  for (const row of claimedRows) {
    const result = sendResultsByAttemptId.get(row.id);
    if (!result) {
      const failedAt = new Date().toISOString();
      completions.push({
        row,
        outcome: 'failed',
        attemptDeliveryState: ImpactAdvocateAttemptDeliveryState.Failed,
        attemptCount: row.attempt_count + 1,
        completedAt: failedAt,
        nextRetryAt: null,
        responseStatusCode: row.response_status_code,
        responsePayload: { error: 'missing_request_payload' },
        participantRegistrationState: ImpactAdvocateRegistrationState.Failed,
        participantRegisteredAt: null,
        participantLastErrorCode: 'missing_request_payload',
        participantLastErrorMessage:
          'Impact Advocate registration attempt is missing request_payload',
        participantOpaqueReferralIdentifier: null,
        advocateCode: null,
        programId: null,
      });
      continue;
    }

    const attemptCount = row.attempt_count + 1;
    const completedAt = new Date().toISOString();

    if (result.ok) {
      const programId = getImpactAdvocateProgramId({
        programKey: row.participant_program_key,
      });
      const advocateCode = programId
        ? extractAdvocateReferralCodeFromUpsertResponse(result.responseBody, programId)
        : null;
      completions.push({
        row,
        outcome: 'delivered',
        attemptDeliveryState: ImpactAdvocateAttemptDeliveryState.Succeeded,
        attemptCount,
        completedAt,
        nextRetryAt: null,
        responseStatusCode: result.statusCode ?? null,
        responsePayload: {
          responseBody: result.responseBody ?? null,
        },
        participantRegistrationState: ImpactAdvocateRegistrationState.Registered,
        participantRegisteredAt: completedAt,
        participantLastErrorCode: null,
        participantLastErrorMessage: null,
        participantOpaqueReferralIdentifier: null,
        advocateCode,
        programId,
      });
      continue;
    }

    const isTerminalFailure = result.failureKind === 'http_4xx';
    if (isTerminalFailure) {
      console.error(
        '[impact-referral] Impact Advocate participant registration failed permanently',
        {
          attemptId: row.id,
          participantId: row.participant_id,
          userId: row.participant_user_id,
          statusCode: result.statusCode ?? null,
          failureKind: result.failureKind,
        }
      );
    }

    completions.push({
      row,
      outcome: isTerminalFailure ? 'failed' : 'retried',
      attemptDeliveryState: ImpactAdvocateAttemptDeliveryState.Failed,
      attemptCount,
      completedAt,
      nextRetryAt: isTerminalFailure ? null : nextRegistrationRetryAt(attemptCount),
      responseStatusCode: result.statusCode ?? null,
      responsePayload: {
        failureKind: result.failureKind,
        responseBody: result.responseBody ?? null,
        error: result.error ?? null,
      },
      participantRegistrationState: isTerminalFailure
        ? ImpactAdvocateRegistrationState.Failed
        : ImpactAdvocateRegistrationState.Retrying,
      participantRegisteredAt: null,
      participantLastErrorCode: isTerminalFailure ? 'http_4xx' : result.failureKind,
      participantLastErrorMessage:
        result.error ??
        (result.statusCode
          ? `Impact Advocate registration failed with status ${result.statusCode}`
          : 'Impact Advocate registration failed'),
      participantOpaqueReferralIdentifier: null,
      advocateCode: null,
      programId: null,
    });
  }

  // Pull the SaaSquatch-generated referral codes out of successful responses.
  // A single batched lookup detects collisions with rows already holding a
  // code; intra-batch collisions are resolved deterministically in claim order.
  const codePairKey = (programKey: string, code: string) => `${programKey}\u0000${code}`;
  const codePairs = new Map<
    string,
    { programKey: ImpactAdvocateProgramKey; advocateCode: string }
  >();
  for (const completion of completions) {
    if (completion.outcome !== 'delivered' || !completion.advocateCode) continue;
    const programKey = completion.row.participant_program_key;
    codePairs.set(codePairKey(programKey, completion.advocateCode), {
      programKey,
      advocateCode: completion.advocateCode,
    });
  }

  const existingCodeHolders = new Map<string, { id: string; user_id: string }>();
  if (codePairs.size > 0) {
    const pairs = [...codePairs.values()];
    const { rows: holders } = await db.execute<{
      id: string;
      user_id: string;
      program_key: ImpactAdvocateProgramKey;
      opaque_referral_identifier: string;
    }>(sql`
      SELECT id, user_id, program_key, opaque_referral_identifier
      FROM impact_advocate_participants
      WHERE (program_key, opaque_referral_identifier) IN (${sql.join(
        pairs.map(pair => sql`(${pair.programKey}, ${pair.advocateCode})`),
        sql`, `
      )})
    `);
    for (const holder of holders) {
      existingCodeHolders.set(codePairKey(holder.program_key, holder.opaque_referral_identifier), {
        id: holder.id,
        user_id: holder.user_id,
      });
    }
  }

  const claimedCodes = new Set<string>();
  for (const completion of completions) {
    if (completion.outcome !== 'delivered') continue;
    let advocateCodePersisted = false;
    const advocateCode = completion.advocateCode;
    if (advocateCode) {
      const key = codePairKey(completion.row.participant_program_key, advocateCode);
      const holder = existingCodeHolders.get(key);
      const otherHolder = holder && holder.id !== completion.row.participant_id ? holder : null;
      if (otherHolder || claimedCodes.has(key)) {
        logImpactReferralDebug(
          'Skipped persisting Impact Advocate referral code due to existing holder',
          {
            participantId: completion.row.participant_id,
            conflictingParticipantId: otherHolder?.id ?? null,
            conflictingUserId: otherHolder?.user_id ?? null,
            programId: completion.programId,
          }
        );
      } else {
        completion.participantOpaqueReferralIdentifier = advocateCode;
        claimedCodes.add(key);
        advocateCodePersisted = true;
      }
    }

    logImpactReferralDebug('Parsed Impact Advocate referral code from upsert response', {
      attemptId: completion.row.id,
      participantId: completion.row.participant_id,
      userId: completion.row.participant_user_id,
      programId: completion.programId,
      advocateCodePresent: Boolean(advocateCode),
      advocateCodePersisted,
    });
  }

  const summary: ImpactAdvocateRegistrationDispatchSummary = {
    claimed: claimedRows.length,
    delivered: 0,
    retried: 0,
    failed: 0,
  };
  const participantUpdates = new Map<string, RegistrationParticipantCompletion>();
  for (const completion of completions) {
    if (completion.outcome === 'delivered') {
      summary.delivered += 1;
    } else if (completion.outcome === 'retried') {
      summary.retried += 1;
    } else {
      summary.failed += 1;
    }
    // Deterministic batch order: the last attempt wins the participant state,
    // while success-only fields from earlier attempts in the batch are kept.
    const participantId = completion.row.participant_id;
    const previous = participantUpdates.get(participantId);
    participantUpdates.set(participantId, {
      id: participantId,
      registrationState: completion.participantRegistrationState,
      registeredAt: completion.participantRegisteredAt ?? previous?.registeredAt ?? null,
      lastRegistrationAttemptAt: completion.completedAt,
      lastErrorCode: completion.participantLastErrorCode,
      lastErrorMessage: completion.participantLastErrorMessage,
      opaqueReferralIdentifier:
        completion.participantOpaqueReferralIdentifier ??
        previous?.opaqueReferralIdentifier ??
        null,
    });
  }

  if (completions.length > 0) {
    await persistRegistrationCompletionRows({ completions, participantUpdates });
  }

  return summary;
}
