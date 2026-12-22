import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import type { FraudFingerprintLookupResponse } from 'stytch';
import { Client, envs } from 'stytch';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import type { User } from '@kilocode/db/schema';
import { kilocode_users, stytch_fingerprints } from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';
import { blockUser } from '@/lib/user/block';
import { getFraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import { captureException } from '@sentry/nextjs';
import { updateStytchValidation } from '@kilocode/web-shared/lib/customerInfo';
import { domainIsRestrictedFromStytchFreeCredits } from './domainIsRestrictedFromStytchFreeCredits';
import { grantCreditForCategory } from '@kilocode/web-shared/lib/promotionalCredits';
import PostHogClient from '@kilocode/web-shared/lib/posthog';

const NEXT_PUBLIC_STYTCH_PROJECT_ENV = getEnvVariable('NEXT_PUBLIC_STYTCH_PROJECT_ENV');
const STYTCH_PROJECT_ID = getEnvVariable('STYTCH_PROJECT_ID');

let cachedClient: { secret: string; client: Client } | undefined;

/** The Stytch client for this request's secret, rebuilt when the read secret changes. */
async function getStytchClient(): Promise<Client> {
  const secret = await readServerSecret('STYTCH_PROJECT_SECRET').catch(() => {
    throw new Error('Stytch credential unavailable');
  });
  if (cachedClient?.secret === secret) return cachedClient.client;
  const client = new Client({
    project_id: STYTCH_PROJECT_ID,
    secret,
    env: NEXT_PUBLIC_STYTCH_PROJECT_ENV === 'test' ? envs.test : envs.live,
  });
  cachedClient = { secret, client };
  return client;
}

export type StytchStatusResult = {
  status: boolean | null;
  isFirstValidation: boolean;
};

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
      captureException(err, {
        //missing telemetry_id just means hacker or adblocker: expected non-problematic error
        level:
          err.status_code === 404 && err.error_type === 'telemetry_id_not_found' ? 'info' : 'error',
        tags: { source: 'stytch_fingerprint_lookup' },
        extra: { telemetryId, email: user.google_user_email },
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
  const existingFingerprints = await connection.query.stytch_fingerprints.findMany({
    where: eq(stytch_fingerprints.visitor_fingerprint, visitorFingerprint),
    columns: { kilo_user_id: true },
  });

  const fingerprintsOfOtherUsers = existingFingerprints.filter(
    fingerprint => fingerprint.kilo_user_id !== kiloUserId
  );

  if (existingFingerprints.length > 0 && fingerprintsOfOtherUsers.length > 0) {
    if (process.env.NODE_ENV !== 'test')
      console.log('SECURITY: fingerprint found for other users:', {
        kiloUserId,
        visitorFingerprint,
        fingerprintsOfOtherUsers: fingerprintsOfOtherUsers.map(fp => fp.kilo_user_id).join(', '),
      });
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
    console.log(
      `SECURITY: Auto-approving Stytch validation for ${user.google_user_email} in dev mode`
    );
  } else if (inDevModeAndStytchFailEmail) {
    console.log(
      `SECURITY: Auto-failing Stytch validation for ${user.google_user_email} in dev mode`
    );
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
      console.log('SECURITY: saving fingerprint:', stytchFingerprint);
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
        email: user.google_user_email,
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
          stytch_city: stytchFingerprint.http_x_vercel_ip_city,
          stytch_country: stytchFingerprint.http_x_vercel_ip_country,
          stytch_user_agent: stytchFingerprint.http_user_agent,
        },
      },
    });
  } catch (error) {
    captureException(error, {
      tags: { source: 'posthog_capture_stytch_created_db' },
    });
  }

  return { kilo_free_tier_allowed, updatedValidation };
}

/**
 * Structured signup attribution. Discriminated union so each source can
 * carry its own payload (openclaw has none today; credit-campaign carries
 * the slug needed for DB lookup).
 */
export type SignupSource =
  | { kind: 'openclaw-security-advisor' }
  | { kind: 'credit-campaign'; slug: string }
  | null;

/**
 * Handles signup promotion logic for users who pass both Turnstile and
 * Stytch validation. The automatic welcome credit was removed; this
 * function now only grants product-specific signup bonuses based on
 * `signupSource`.
 */
export async function handleSignupPromotion(
  user: User,
  passedValidations: boolean,
  signupSource: SignupSource = null
): Promise<void> {
  if (!passedValidations) return;

  if (signupSource?.kind === 'openclaw-security-advisor') {
    try {
      await grantCreditForCategory(user, {
        credit_category: 'openclaw-security-advisor-signup-bonus',
        counts_as_selfservice: false,
      });
    } catch (error) {
      captureException(error, {
        tags: {
          source: 'signup_promotion_credit_grant',
          credit_category: 'openclaw-security-advisor-signup-bonus',
        },
        extra: { userId: user.id, email: user.google_user_email, signupSource },
      });
    }
  }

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
