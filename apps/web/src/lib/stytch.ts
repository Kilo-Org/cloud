import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import type { FraudFingerprintLookupResponse } from 'stytch';
import { Client, envs } from 'stytch';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import type { User } from '@kilocode/db/schema';
import { kilocode_users, stytch_fingerprints } from '@kilocode/db/schema';
import { and, eq, ne, sql } from 'drizzle-orm';
import { blockUser } from '@/lib/user/block';
import { getFraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import { captureException } from '@sentry/nextjs';
import { updateStytchValidation } from '@kilocode/web-shared/lib/customerInfo';
import { domainIsRestrictedFromStytchFreeCredits } from './domainIsRestrictedFromStytchFreeCredits';
import PostHogClient from '@kilocode/web-shared/lib/posthog';

const NEXT_PUBLIC_STYTCH_PROJECT_ENV = getEnvVariable('NEXT_PUBLIC_STYTCH_PROJECT_ENV');
const STYTCH_PROJECT_ID = getEnvVariable('STYTCH_PROJECT_ID');

let cachedClient: { secret: string; client: Client } | undefined;

/** The Stytch client for this request's secret, rebuilt when the read secret changes. */
function stytchLoopbackBaseUrl(
  name: 'STYTCH_API_BASE_URL' | 'STYTCH_FRAUD_API_BASE_URL'
): string | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return undefined;
  const url = new URL(raw);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    !loopback ||
    url.username !== '' ||
    url.password !== '' ||
    (url.pathname !== '' && url.pathname !== '/')
  ) {
    throw new Error(`${name} must be a loopback http(s) origin`);
  }
  return url.origin;
}

async function getStytchClient(): Promise<Client> {
  const secret = await readServerSecret('STYTCH_PROJECT_SECRET').catch(() => {
    throw new Error('Stytch credential unavailable');
  });
  const customBaseUrl = stytchLoopbackBaseUrl('STYTCH_API_BASE_URL');
  const fraudBaseUrl = stytchLoopbackBaseUrl('STYTCH_FRAUD_API_BASE_URL');
  const cacheKey = `${secret}\0${customBaseUrl ?? ''}\0${fraudBaseUrl ?? ''}`;
  if (cachedClient?.secret === cacheKey) return cachedClient.client;
  const client = new Client({
    project_id: STYTCH_PROJECT_ID,
    secret,
    ...(customBaseUrl === undefined
      ? { env: NEXT_PUBLIC_STYTCH_PROJECT_ENV === 'test' ? envs.test : envs.live }
      : { custom_base_url: customBaseUrl }),
    ...(fraudBaseUrl === undefined ? {} : { fraud_env: `${fraudBaseUrl}/` }),
  });
  cachedClient = { secret: cacheKey, client };
  return client;
}

export type StytchStatusResult = {
  status: boolean | null;
  isFirstValidation: boolean;
};

type StytchErrorClassification = {
  statusCode?: number;
  errorType?: string;
};

function classifyStytchError(error: unknown): StytchErrorClassification {
  if (typeof error !== 'object' || error === null) return {};
  const candidate = error as { status_code?: unknown; error_type?: unknown };
  const statusCode =
    typeof candidate.status_code === 'number' && Number.isFinite(candidate.status_code)
      ? candidate.status_code
      : undefined;
  const errorType =
    typeof candidate.error_type === 'string' && /^[a-z0-9_]{1,64}$/i.test(candidate.error_type)
      ? candidate.error_type
      : undefined;
  return { statusCode, errorType };
}

/**
 * Raw SDK errors can echo request metadata (emails, telemetry IDs, headers), so
 * telemetry receives a fresh error carrying only non-identifying classification.
 */
function sanitizeErrorForTelemetry(error: unknown, context: string): Error {
  const { statusCode, errorType } = classifyStytchError(error);
  const details = [
    statusCode !== undefined ? `status_code=${statusCode}` : undefined,
    errorType !== undefined ? `error_type=${errorType}` : undefined,
  ].filter((detail): detail is string => detail !== undefined);
  return new Error(
    details.length > 0 ? `${context} failed (${details.join(', ')})` : `${context} failed`
  );
}

export const getStytchStatus = async (
  user: User,
  telemetryId: string | null,
  headers: Headers
): Promise<StytchStatusResult> => {
  if (user.has_validation_stytch !== null) {
    return { status: user.has_validation_stytch, isFirstValidation: false };
  }
  if (!telemetryId) return { status: null, isFirstValidation: false };

  const fingerprintData = await (
    await getStytchClient()
  ).fraud.fingerprint
    .lookup({
      telemetry_id: telemetryId,
      external_metadata: { external_id: user.google_user_email },
    })
    .catch(err => {
      const { statusCode, errorType } = classifyStytchError(err);
      const tags: Record<string, string> = { source: 'stytch_fingerprint_lookup' };
      if (statusCode !== undefined) tags.status_code = String(statusCode);
      if (errorType !== undefined) tags.error_type = errorType;
      captureException(sanitizeErrorForTelemetry(err, 'Stytch fingerprint lookup'), {
        //missing telemetry_id just means hacker or adblocker: expected non-problematic error
        level: statusCode === 404 && errorType === 'telemetry_id_not_found' ? 'info' : 'error',
        tags,
      });
      return null;
    });
  if (!fingerprintData) {
    return { status: null, isFirstValidation: false }; //404
  }
  const { kilo_free_tier_allowed, updatedValidation } = await saveFingerprints(
    user,
    fingerprintData,
    headers
  );

  if (updatedValidation) {
    return { status: kilo_free_tier_allowed, isFirstValidation: true };
  }

  const persistedUser = await db.query.kilocode_users.findFirst({
    where: eq(kilocode_users.id, user.id),
    columns: { has_validation_stytch: true },
  });
  return { status: persistedUser?.has_validation_stytch ?? null, isFirstValidation: false };
};

export async function getStoredFingerprint(kiloUserId: string) {
  return await db.query.stytch_fingerprints.findFirst({
    where: eq(stytch_fingerprints.kilo_user_id, kiloUserId),
  });
}

export async function isKnownFingerprintOfOtherUser(
  kiloUserId: string,
  visitorFingerprint: string,
  connection: DrizzleConnection = db
): Promise<boolean> {
  const otherUserMatches = await connection
    .select({ matched: sql<number>`1` })
    .from(stytch_fingerprints)
    .where(
      and(
        eq(stytch_fingerprints.visitor_fingerprint, visitorFingerprint),
        ne(stytch_fingerprints.kilo_user_id, kiloUserId)
      )
    )
    .limit(1);

  if (otherUserMatches.length > 0) {
    if (process.env.NODE_ENV !== 'test') console.log('SECURITY: fingerprint found for other users');
    return true;
  }

  return false;
}

export function emailLocalPartHasTooManyDigits(email: string): boolean {
  const localPart = email.split('@')[0] ?? '';
  const digitCount = (localPart.match(/\d/g) ?? []).length;
  return digitCount > 3;
}

export async function saveFingerprints(
  user: User,
  fingerprintData: FraudFingerprintLookupResponse,
  headers: Headers
) {
  const { verdict, fingerprints } = fingerprintData;
  const fraudDetectionHeaders = getFraudDetectionHeaders(headers);

  const inDevModeAndStytchPassEmail =
    process.env.NODE_ENV === 'development' &&
    user.google_user_email.toLowerCase().includes('stytchpass');

  const inDevModeAndStytchFailEmail =
    process.env.NODE_ENV === 'development' &&
    user.google_user_email.toLowerCase().includes('stytchfail');

  if (inDevModeAndStytchPassEmail) {
    console.log('SECURITY: Auto-approving Stytch validation in dev mode', { userId: user.id });
  } else if (inDevModeAndStytchFailEmail) {
    console.log('SECURITY: Auto-failing Stytch validation in dev mode', { userId: user.id });
  }

  // Evaluate non-fingerprint eligibility rules before taking the advisory
  // lock so it guards only the visitor-fingerprint check and insert.
  const nonFingerprintChecksPassed =
    !inDevModeAndStytchFailEmail &&
    !inDevModeAndStytchPassEmail &&
    verdict.action === 'ALLOW' &&
    !emailLocalPartHasTooManyDigits(user.google_user_email) &&
    !(await domainIsRestrictedFromStytchFreeCredits(user));

  const visitorFingerprintLockKey = `stytch-visitor-fingerprint:${fingerprints.visitor_fingerprint}`;
  const { kilo_free_tier_allowed, stytchFingerprint } = await db.transaction(async tx => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${visitorFingerprintLockKey}, 0))`
    );

    const kilo_free_tier_allowed = inDevModeAndStytchFailEmail
      ? false
      : inDevModeAndStytchPassEmail ||
        (nonFingerprintChecksPassed &&
          !(await isKnownFingerprintOfOtherUser(user.id, fingerprints.visitor_fingerprint, tx)));

    const stytchFingerprint = {
      ...fraudDetectionHeaders,
      ...fingerprints,
      kilo_user_id: user.id,
      verdict_action: verdict.action,
      detected_device_type: verdict.detected_device_type,
      is_authentic_device: verdict.is_authentic_device,
      reasons: verdict.reasons,
      created_at: new Date(fingerprintData.created_at).toISOString(),
      status_code: fingerprintData.status_code,
      fingerprint_data: fingerprintData,
      kilo_free_tier_allowed,
    };
    if (process.env.NODE_ENV !== 'test')
      console.log('SECURITY: saving fingerprint:', {
        verdict_action: stytchFingerprint.verdict_action,
        detected_device_type: stytchFingerprint.detected_device_type,
        is_authentic_device: stytchFingerprint.is_authentic_device,
        reasons: stytchFingerprint.reasons,
        kilo_free_tier_allowed: stytchFingerprint.kilo_free_tier_allowed,
      });
    await tx.insert(stytch_fingerprints).values(stytchFingerprint);

    return { kilo_free_tier_allowed, stytchFingerprint };
  });

  const updatedValidation = await updateStytchValidation(user, {
    ...user,
    has_validation_stytch: kilo_free_tier_allowed,
  });

  // Autoban users blocked by Stytch for smart rate limit abuse
  if (verdict.action === 'BLOCK' && verdict.reasons.includes('SMART_RATE_LIMIT_BANNED')) {
    await blockUser({
      kiloUserId: user.id,
      reason: 'autoban: stytch SMART_RATE_LIMIT_BANNED',
    });
    if (process.env.NODE_ENV !== 'test')
      console.log('SECURITY: autobanned user for SMART_RATE_LIMIT_BANNED:', {
        userId: user.id,
      });
  }

  // User created event in PostHog
  try {
    const posthogClient = PostHogClient();
    if (process.env.NEXT_PUBLIC_POSTHOG_DEBUG) {
      posthogClient.debug();
    }

    posthogClient.capture({
      event: 'stytch_created_db',
      distinctId: stytchFingerprint.kilo_user_id,
      properties: {
        user_id: stytchFingerprint.kilo_user_id,
        $set_once: {
          stytch_verdict_action: stytchFingerprint.verdict_action,
          stytch_device_type: stytchFingerprint.detected_device_type,
          stytch_device_authentic: stytchFingerprint.is_authentic_device,
          stytch_block_reasons: stytchFingerprint.reasons,
          stytch_free_tier_allowed: stytchFingerprint.kilo_free_tier_allowed,
        },
      },
    });
  } catch (error) {
    captureException(sanitizeErrorForTelemetry(error, 'PostHog stytch_created_db capture'), {
      tags: { source: 'posthog_capture_stytch_created_db' },
    });
  }

  return { kilo_free_tier_allowed, updatedValidation };
}

/** Structured signup attribution; credit-campaign carries the slug needed for DB lookup. */
export type SignupSource = { kind: 'credit-campaign'; slug: string } | null;

/**
 * Handles signup promotion logic for users who pass both Turnstile and
 * Stytch validation. The automatic welcome credit was removed; this
 * function now only grants signup campaign bonuses based on `signupSource`.
 */
export async function handleSignupPromotion(
  user: User,
  passedValidations: boolean,
  signupSource: SignupSource = null
): Promise<void> {
  if (!passedValidations) return;

  if (signupSource?.kind === 'credit-campaign') {
    const { grantCreditCampaignBonus } = await import('@/lib/credit-campaigns');
    const result = await grantCreditCampaignBonus(user, signupSource.slug);
    if (!result.granted && result.reason === 'error') {
      // Internal error from the grant path already captured via Sentry
      // inside grantCreditCampaignBonus. Eligibility-fail reasons
      // (not-found, inactive, ended, capped) are expected business
      // states, not errors — no extra reporting.
    }
  }
}
