import {
  NOTIFICATION_CATEGORY_KEYS,
  NOTIFICATION_PREFERENCE_COLUMNS,
  NOTIFICATION_PREFERENCE_DEFAULTS,
  NotificationPreferenceUpdateSchema,
} from '@kilocode/notifications';
import { PASSKEY_MANAGEMENT_ERROR_CODES } from '@kilocode/app-shared/auth';
import { STORED_SESSION_ID_MAX_LENGTH } from '@kilocode/session-ingest-contracts';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { TimePeriodSchema } from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  KILO_API_MCP_CALL_SCOPE,
  KILO_API_UTS_SCOPES,
  UTS_BROWSER_METHOD_ADD_DEFAULT_RETURN_PATH,
  UtsOAuthProviderSchema,
  describePasskeyAuthenticator,
  utsAppReturnPath,
} from '@kilocode/uts-contracts';
import type { NotificationCategoryKey } from '@kilocode/notifications/schemas';
import {
  browserSessionSetup,
  startUtsBrowserMethodAdd,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { getPaidCreditPolicyPresentation } from '@kilocode/web-shared/lib/paidCreditPolicy';
import { PAID_CREDIT_EXPIRATION_EFFECTIVE_AT } from '@kilocode/web-shared/lib/paidCreditPolicy.server';
import { invalidateDeviceSession } from '@kilocode/web-shared/lib/auth/device-session-cache';
import {
  enqueueUserAuthority,
  revokeInternalReadProxyForSubjects,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  assertUserCanBeSoftDeleted,
  checkAuthProviderUnlink,
  getUserAuthProviders,
  SoftDeletePreconditionError,
  unlinkAuthProviderFromUser,
} from '@/lib/user';
import { capitalize } from '@/lib/utils';
import {
  MAX_SELF_SERVE_DISPLAY_NAME_LENGTH,
  validateEditableDisplayName,
} from '@/lib/user/profile-image-url';
import {
  buildManagedAvatarUrl,
  MAX_AVATAR_BASE64_LENGTH,
  validateAvatarUpload,
} from '@/lib/user/avatar';
import { isAvatarUploadRateLimited } from '@/lib/user/avatar-rate-limit';
import {
  sendAccountDeletionConfirmationEmail,
  sendAccountDeletionSupportNotification,
  sendSignInCodeEmail,
  sendSignInMethodChangeCodeEmail,
} from '@kilocode/web-shared/lib/email';
import {
  AUTH_PROVIDER_DISPLAY_NAMES,
  utsProviderIdForWebProvider,
} from '@kilocode/web-shared/lib/auth/constants';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import {
  pushRegistrationVersionMatchesSql,
  pushRegistrationVersionSql,
  registrationVersionMatchesSql,
  registrationVersionSql,
} from '@kilocode/db';
import {
  consumeSignInMethodChangeCode,
  createSignInMethodChangeCode,
  deleteSignInMethodChangeCode,
  SIGN_IN_METHOD_CHANGE_CODE_EXPIRY_MINUTES,
  type SignInMethodChangeCodeBinding,
} from '@/lib/auth/sign-in-method-change-email-code';
import {
  currentSecurityNoticeRequest,
  recognisedClientLabel,
  scheduleSecurityNotice,
} from '@/lib/security-notices';
import {
  consumeSignInCode,
  createSignInCode,
  deleteSignInCode,
  findEmailCodeChallengePurpose,
  releaseSignInCode,
  reserveSignInCode,
} from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import { MAGIC_LINK_TOKEN_PURPOSE } from '@kilocode/web-shared/lib/auth/email-code-policy';
import {
  deletePasskey as deleteOwnedPasskey,
  listPasskeysForUser,
  removeHeldPasskey,
  renamePasskey as renameOwnedPasskey,
} from '@/lib/auth/passkey';
import {
  consumePasskeyManagementAuthorization,
  passkeyManagementBindingOf,
  validatePasskeyManagementAuthorization,
} from '@/lib/auth/passkey-management';
import {
  requiresWebAuthorityHold,
  WebAuthorityHoldUnavailable,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import {
  hasPendingDeletionRequest,
  isBlockedAccount,
} from '@kilocode/web-shared/lib/user/account-status';
import { performGdprRemoval } from '@/lib/user/gdpr-removal';
import { createAccountLinkingSession } from '@/lib/account-linking-session';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { servesUtsBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-signin';
import { UpstreamApiError } from '@kilocode/web-shared/lib/trpc/transport';
import {
  authorizeSignInMethodChange,
  recordSignInMethodChange,
  type SignInMethodChange,
} from '@/lib/auth/sign-in-method-change';
import type { SsoDomainAuthority } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  SIGN_IN_METHOD_CHANGE_REFUSAL_CODES,
  SIGN_IN_METHOD_CHANGE_REFUSAL_MESSAGES,
  type SignInMethodChangeRefusal,
} from '@/lib/auth/sign-in-method-change-codes';
import {
  auditAuthProcedure,
  markAuthAuditLockout,
  type AuthAuditAttempt,
} from '@/lib/auth/auth-audit';
import { TRPCError } from '@trpc/server';
import { captureException } from '@sentry/nextjs';
import { cookies, headers } from 'next/headers';
import * as z from 'zod';
import {
  assertNoTrpcError,
  successResult,
  type SuccessResult,
} from '@kilocode/web-shared/lib/maybe-result';
import { isBrowserSessionCredential } from '@kilocode/web-shared/lib/admin/privileged-access';
import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import {
  listNotificationHistory,
  NOTIFICATION_HISTORY_MAX_PAGE_SIZE,
} from '@/lib/notification-history';
import {
  kilocode_users,
  microdollar_usage,
  credit_transactions,
  device_sessions,
  auto_top_up_configs,
  user_auth_provider,
  user_avatars,
  kiloclaw_instances,
  kiloclaw_subscriptions,
  user_notification_preferences,
  user_push_tokens,
  user_activity_tokens,
  agent_configs,
  passkey_credentials,
  cli_sessions_v2,
  coding_plan_subscriptions,
} from '@kilocode/db/schema';
import { eq, and, isNull, inArray, or, sql, gt, desc, isNotNull, ne } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import crypto from 'crypto';
import { checkDiscordGuildMembership } from '@/lib/integrations/discord-guild-membership';
import { AuthProviderIdSchema, isAccountLinkingProvider } from '@/lib/auth/provider-metadata';
import { openAiChatGptConnectRequiredRoles } from '@/lib/auth/openai/chatgpt-connection';
import { openAiChatGptByokPath } from '@/lib/auth/openai/connect';
import {
  buildOpenAiConnectAuthorization,
  openAiConnectCookieName,
  openAiConnectCorrelationKey,
  STANDALONE_OPENAI_CONNECT_LIFETIME_SECONDS,
  type OpenAiConnectAuthorization,
  type StandaloneOpenAiConnectFacts,
} from '@/lib/auth/openai/connect-oauth';
import { scheduleDeviceSessionRealtimeClose } from '@/lib/auth/device-session-realtime';
import { classifyDeviceSessionClient } from '@/lib/auth/device-session-client';
import {
  assertOrganizationSso,
  assertSignedOrganizationScope,
  assertSignedOrganizationTarget,
  ensureMemberOrganizationAccess,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  endUtsBrowserSessionsOf,
  requiresUtsSignOutConfirmation,
} from '@/lib/auth/uts-sign-out-everywhere';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import {
  browserReservationIsLive,
  readBrowserAuthority,
  storeBrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { createAutoTopUpSetupCheckoutSession, getStripeInvoicesPage } from '@/lib/stripe';
import {
  reportChargeAttempted,
  ipCountryFromHeaders,
  ja4FromHeaders,
} from '@kilocode/web-shared/lib/bouncer/credit-events';
import { assertChargeAllowed } from '@kilocode/web-shared/lib/bouncer/charge-gate';
import {
  invalidatePaymentMethodInfoCache,
  retrievePaymentMethodInfo,
} from '@/lib/stripePaymentMethodInfo';
import type { AutoTopUpAmountCents } from '@kilocode/web-shared/lib/autoTopUpConstants';
import {
  AUTO_TOP_UP_ATTEMPT_LOCK_TIMEOUT_SECONDS,
  AutoTopUpAmountCentsSchema,
  DEFAULT_AUTO_TOP_UP_AMOUNT_CENTS,
} from '@kilocode/web-shared/lib/autoTopUpConstants';
import {
  getCreditBlocks,
  computeExpiringCreditGroups,
  creditGrantReasonOf,
  deductionOf,
  CreditGrantReasonSchema,
  CreditDeductionReasonSchema,
} from '@/lib/getCreditBlocks';
import { loadOpenExpiringCreditTransactions } from '@/lib/open-expiring-credits';
import type { CreditTransactionForBlocks } from '@kilocode/web-shared/lib/creditExpiration';
import { createPromoCreditCategoryDisplayLookup } from '@kilocode/web-shared/lib/promoCreditCategories';
import { getCodingPlanPrice } from '@/lib/coding-plans/pricing';
import { resolveStripeReceiptUrl } from '@kilocode/web-shared/lib/credits';
import { getBalanceForUser } from '@kilocode/web-shared/lib/user/balance';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { getUserOrganizationsWithSeats } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  hasWebSessionSignOutAttempt,
  readWebSessionPepper,
  revokeWebSessions,
} from '@kilocode/web-shared/lib/web-session-revocation';
import { newPepperRotation } from '@kilocode/web-shared/lib/auth/pepper-rotation';
import { legacyDeliveryTokenCleanupCtes, revokeUserSessions } from '@/lib/user/session-revocation';
import { refreshGlanceableScope } from '@kilocode/web-shared/lib/notifications-worker-client';
import { lockActivityToken } from '@/lib/activity-token-lock';
import { lockPushToken, withVerifiedForeignTakeover } from '@/lib/delivery-registration-owners';
import { canonicalizeApnsDeviceToken, isApnsDeviceToken } from '@/lib/apns-device-token';
import {
  canonicalizeStoredActivityTokens,
  storedActivityTokenDiffers,
  storedActivityTokenIn,
  storedActivityTokenMatches,
} from '@/lib/activity-token-store';

const ACCOUNT_DELETION_COOLDOWN_MS = 60 * 60 * 1000; // 1 hour
const CREDIT_PURCHASE_HISTORY_PAGE_SIZE = 25;
const CREDIT_DEDUCTION_HISTORY_PAGE_SIZE = 25;
const CREDIT_GRANT_HISTORY_LIMIT = 100;
/** The description a Stripe automatic top-up writes on its own grant row. */
const AUTO_TOP_UP_DESCRIPTION = 'Auto top-up via stripe';
const PERSONAL_TOP_UP_DESCRIPTIONS = ['Top-up via stripe', AUTO_TOP_UP_DESCRIPTION];

const registrationVersion = z.object({ id: z.uuid(), updatedAt: z.string().min(1).max(64) });

/**
 * The `sid` (UTS grant) a delivery registration is stamped with: the verified UTS bearer's own,
 * lowercased as UTS answers it, or null for a legacy bearer. A UTS delivery grant always carries
 * one (its scope requires a session).
 */
function deliveryGrantSid(
  ctx: Pick<TRPCContext, 'userBearerFamily' | 'userBearerSid'>
): string | null {
  if (ctx.userBearerFamily !== 'uts') return null;
  if (ctx.userBearerSid === undefined) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'A delivery grant must name its session.' });
  }
  return ctx.userBearerSid.toLowerCase();
}

/**
 * Resolve one of the user's passkey credential ids from the opaque row id the
 * management UI holds.
 *
 * The client is never told the public key or the WebAuthn credential id: it
 * names a row by its database id and the server resolves the credential, always
 * scoped to the caller, before touching the credential.
 */
async function findOwnedPasskeyCredentialId(
  kiloUserId: string,
  passkeyRowId: string
): Promise<string | null> {
  const [row] = await db
    .select({ credential_id: passkey_credentials.credential_id })
    .from(passkey_credentials)
    .where(
      and(
        eq(passkey_credentials.id, passkeyRowId),
        eq(passkey_credentials.kilo_user_id, kiloUserId)
      )
    )
    .limit(1);

  return row?.credential_id ?? null;
}

async function assertSelfServiceAccountDeletionAllowed(userId: string): Promise<void> {
  const [user] = await db
    .select({ personal_account_disabled: kilocode_users.personal_account_disabled })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId))
    .limit(1);

  if (!user || user.personal_account_disabled) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Self-service account deletion is unavailable for organization-managed accounts.',
    });
  }
}

/**
 * Revoke a device session owned by `userId`.
 *
 * One conditional UPDATE does the whole job: the ownership filter means a
 * caller can never revoke another user's session, and the `revoked_at` filter
 * keeps the first revocation's timestamp and reason. A missing, foreign, or
 * already-revoked session is a silent no-op to the client, which stops a
 * caller probing for other users' session ids. Returns the revoked session's
 * recorded user agent when this call revoked a live session, else null.
 */
async function revokeOwnedDeviceSession(
  sessionId: string,
  userId: string,
  reason: 'user_revoked' | 'logout'
): Promise<{ userAgent: string | null } | null> {
  const result = await db.execute(sql`
    WITH
      revoked_sessions AS (
        UPDATE device_sessions
        SET revoked_at = now(), revoked_reason = ${reason}
        WHERE id = ${sessionId}
          AND kilo_user_id = ${userId}
          AND revoked_at IS NULL
        RETURNING id, kilo_user_id, user_agent
      ),
      ${legacyDeliveryTokenCleanupCtes(sql`SELECT kilo_user_id FROM revoked_sessions`)}
    SELECT user_agent FROM revoked_sessions
  `);
  const revoked = (result.rows as Array<{ user_agent: string | null }>)[0];
  invalidateDeviceSession(sessionId);
  if (revoked)
    await scheduleDeviceSessionRealtimeClose({ kiloUserId: userId, deviceSessionId: sessionId });
  return revoked ? { userAgent: revoked.user_agent } : null;
}

/**
 * Audit missing, foreign, and already revoked sessions as the same failure.
 */
async function auditedRevokeOwnedDeviceSession(
  ctx: TRPCContext & { user: { id: string } },
  sessionId: string,
  reason: 'user_revoked' | 'logout'
): Promise<{ userAgent: string | null } | null> {
  const attempt: AuthAuditAttempt = {
    action: 'auth.device_session.revoke',
    userId: ctx.user.id,
    method: reason,
    metadata: { deviceSessionId: sessionId },
  };
  return auditAuthProcedure(ctx, attempt, async () => {
    const revoked = await revokeOwnedDeviceSession(sessionId, ctx.user.id, reason);
    if (!revoked) attempt.failureReason = 'session_not_active';
    return revoked;
  });
}

const ExpectedDeviceSessionAccountSchema = z.string().min(1).max(255).optional();

function assertDeviceSessionAccount(ctx: TRPCContext, expectedUserId?: string) {
  if (expectedUserId !== undefined && expectedUserId !== ctx.user.id) {
    throw new TRPCError({ code: 'CONFLICT', message: 'The signed-in account changed' });
  }
}

export const PeriodSchema = TimePeriodSchema;
export type Period = z.infer<typeof PeriodSchema>;

function daysAgo(days: number): string {
  const now = new Date();
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

export function getDateThreshold(period: Period): string | null {
  switch (period) {
    case 'week':
      return daysAgo(7);
    case 'month':
      return daysAgo(30);
    case 'year':
      return daysAgo(365);
    case 'all':
      return null;
  }
}

/**
 * The emailed code that authorizes one link or unlink. Optional in the schema
 * only so that clients which can not send it get the refusal that says why.
 */
const SignInMethodChangeCodeInput = {
  code: z.string().trim().max(32).optional(),
  challengeId: z.uuid().optional(),
};

const LinkAuthProviderInputSchema = z.object({
  provider: AuthProviderIdSchema,
  organizationId: z.uuid().optional(),
  /** Set when the person connects the organization's shared-services account. */
  chatGptScope: z.literal('shared_services').optional(),
  openAiIntent: z.literal('connect').optional(),
  /** The app page the link returns to: a canonical relative path, never another origin. */
  callbackPath: z
    .string()
    .refine(value => utsAppReturnPath(value) === value, 'Invalid callback path')
    .optional(),
  ...SignInMethodChangeCodeInput,
});

/** A started link: `redirectUrl` is the issuer's provider start when UTS runs the link. */
type LinkAuthProviderResult = SuccessResult<{ redirectUrl?: string }>;

const UnlinkAuthProviderInputSchema = z.object({
  provider: AuthProviderIdSchema,
  ...SignInMethodChangeCodeInput,
});

const RequestSignInMethodChangeCodeInputSchema = z.object({
  change: z.enum(['link', 'unlink']),
  provider: AuthProviderIdSchema,
});

const CreditBlockSchema = z.object({
  id: z.string(),
  effective_date: z.string(),
  expiry_date: z.string().nullable(),
  balance_mUsd: z.number(),
  amount_mUsd: z.number(),
  is_free: z.boolean(),
});

const GetCreditBlocksInputSchema = z.object({});

const CreditDeductionKindSchema = z.enum(['deduction', 'adjustment', 'balance_neutral']);

const CreditDeductionSchema = z.object({
  id: z.string(),
  date: z.string(),
  description: z.string(),
  amount_mUsd: z.number(),
  kind: CreditDeductionKindSchema,
  /**
   * Why the row closed a grant, from its own category: an expiry or a
   * voidance, null for every other deduction. A client titles such a row from
   * it, so the title reads in the reader's language.
   */
  expiry: z.enum(['expired', 'voided']).nullable(),
  /** The grant this deduction closed, present for an expiry row. */
  purchase: z
    .object({
      id: z.string(),
      date: z.string(),
      description: z.string(),
      amount_mUsd: z.number(),
      /** True for promotional, referral, and Pass grants the user did not buy. */
      is_free: z.boolean(),
      /** The recorded purchase channel, null for legacy and internal grants. */
      credit_source: z.string().nullable(),
      /** How the grant was earned; the client's row title is built from it. */
      kind: CreditGrantReasonSchema,
    })
    .nullable(),
  /** Why the row drew credit, from its own category: a usage charge, a coding plan, a store refund, a dispute, an administrator action or a balance correction. Null when the row's category carries no reason the app can name, so a client keeps the stored description. */
  reason: CreditDeductionReasonSchema.nullable(),
  /** The coding plan this row charged, verbatim from the plan catalog, so the client can name it inside its own template. Null for every other reason. */
  planName: z.string().nullable(),
});

const CreditGrantSchema = z.object({
  id: z.string(),
  date: z.string(),
  amount_mUsd: z.number().positive(),
  kind: CreditGrantReasonSchema,
  /**
   * When the grant runs out, null for a category that never expires. A client
   * prints it as the caption the purchase list already uses, so a reader can
   * tell a grant that closes on a date from one that stays.
   */
  expiryDate: z.iso.datetime().nullable(),
});

const GetCreditBlocksOutputSchema = z.object({
  creditBlocks: z.array(CreditBlockSchema),
  deductions: z.array(CreditDeductionSchema),
  totalBalance_mUsd: z.number(),
  isFirstPurchase: z.boolean(),
  autoTopUpEnabled: z.boolean(),
});

/**
 * Normalize a cursor timestamp to ISO 8601 without losing precision.
 *
 * A cursor carries either an ISO timestamp a client echoed back or the raw
 * PostgreSQL `timestamptz` text (`2026-03-16 15:21:40.957123+00`) the last row
 * came from. PostgreSQL casts accept only a bounded timestamp grammar, so
 * validate after normalizing while preserving fractional seconds and offset.
 */
function normalizeCursorTimestamp(value: string): string {
  const postgres = value.match(
    /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)([+-])(\d{2})(?::?(\d{2}))?$/
  );
  if (!postgres) {
    return value;
  }
  const [, date, time, sign, hours, minutes = '00'] = postgres;
  return `${date}T${time}${sign}${hours}:${minutes}`;
}

function isPostgresSupportedOffset(value: string): boolean {
  const match = /([+-])(\d{2}):?(\d{2})?$/.exec(value);
  if (!match) return true;
  const hours = Number(match[2]);
  const minutes = Number(match[3] ?? '0');
  return hours < 15 || (hours === 15 && minutes <= 59);
}

const CreditDeductionHistoryCursorSchema = z.object({
  createdAt: z
    .string()
    .min(1)
    .max(64)
    .transform(normalizeCursorTimestamp)
    .pipe(z.iso.datetime({ offset: true }))
    .refine(isPostgresSupportedOffset, 'Cursor timestamp offset must be within ±15:59'),
  id: z.guid(),
});

const CreditDeductionHistoryInputSchema = z.object({
  cursor: CreditDeductionHistoryCursorSchema.optional(),
});

const CreditDeductionHistoryOutputSchema = z.object({
  deductions: z.array(CreditDeductionSchema),
  hasMore: z.boolean(),
  nextCursor: CreditDeductionHistoryCursorSchema.nullable(),
});

const ExpiringCreditGroupSchema = z.object({
  expiry_date: z.string(),
  balance_mUsd: z.number(),
});

const GetCreditSummaryInputSchema = z.object({});

const GetCreditSummaryOutputSchema = z.object({
  totalBalance_mUsd: z.number(),
  expiringCreditGroups: z.array(ExpiringCreditGroupSchema),
  isFirstPurchase: z.boolean(),
});

const CreditGrantHistoryOutputSchema = z.object({
  grants: z.array(CreditGrantSchema),
  hasMore: z.boolean(),
});

const CreditPurchaseHistoryInputSchema = z.object({
  cursor: z.number().int().min(0).default(0),
  organizationId: z.uuid().optional(),
});

/** How one purchase row earned its credits. */
const CreditPurchaseKindSchema = z.enum(['purchase', 'auto_top_up']);
type CreditPurchaseKind = z.infer<typeof CreditPurchaseKindSchema>;

const CreditPurchaseHistoryOutputSchema = z.object({
  entries: z.array(
    z.object({
      id: z.uuid(),
      date: z.iso.datetime(),
      /**
       * A one-off purchase, or the automatic top-up the account ran when its
       * balance fell below the threshold. The client localizes the row title
       * from it, so the row reads in the reader's language.
       */
      kind: CreditPurchaseKindSchema,
      amount_mUsd: z.number().positive(),
      expiryDate: z.iso.datetime().nullable(),
      /**
       * The recorded purchase channel (`stripe`, `apple`, `google_play`, …),
       * null for rows recorded before the column existed. A client shows a card
       * purchase's receipt and points a store purchase at the store instead.
       */
      creditSource: z.string().nullable(),
    })
  ),
  nextCursor: z.number().int().positive().nullable(),
  previousCursor: z.number().int().min(0).nullable(),
});

const CreditPurchaseTransactionInputSchema = z.object({
  transactionId: z.uuid(),
  organizationId: z.uuid().optional(),
});

const CreditPurchaseConfirmationOutputSchema = z.object({
  transactionId: z.uuid(),
  amount_mUsd: z.number().positive(),
  purchasedAt: z.iso.datetime(),
  expiryDate: z.iso.datetime().nullable(),
});

const CreditPurchaseReceiptOutputSchema = z.object({
  url: z.url().nullable(),
});

const PersonalInvoicesPageInputSchema = z.object({
  period: PeriodSchema.default('month'),
  cursor: z.string().optional(),
});

type RawDeduction = {
  id: string;
  date: string;
  description: string;
  credit_category: string | null;
  amount_mUsd: number;
  expiry: 'expired' | 'voided' | null;
  reason: z.infer<typeof CreditDeductionReasonSchema> | null;
  planName: string | null;
  purchase: {
    id: string;
    date: string;
    description: string;
    amount_mUsd: number;
    is_free: boolean;
    credit_source: string | null;
    kind: z.infer<typeof CreditGrantReasonSchema>;
  } | null;
};

/**
 * Parse a KiloClaw instance ID from a credit_category string.
 *
 * Pure-credit categories:  `kiloclaw-subscription:{instanceId}:YYYY-MM`
 *                          `kiloclaw-subscription-commit:{instanceId}:YYYY-MM`
 * Settlement categories:   `kiloclaw-settlement:{stripeSubId}:payment:{stripePaymentId}`
 *
 * Returns the instance UUID for pure-credit categories, or null for
 * settlement categories (which embed the Stripe subscription ID instead).
 */
function parseInstanceIdFromCategory(category: string): string | null {
  const match = category.match(/^kiloclaw-subscription(?:-commit)?:([^:]+):/);
  if (!match) return null;
  // Validate it looks like a UUID to avoid false matches
  const candidate = match[1];
  if (!/^[0-9a-f-]{36}$/i.test(candidate)) return null;
  return candidate;
}

/**
 * Reformat a stored KiloClaw deduction description into the display format:
 *   "KiloClaw Hosting - Standard: Enrollment (Instance Name)"
 *
 * Stored descriptions follow these patterns:
 *   "KiloClaw standard enrollment"
 *   "KiloClaw commit renewal"
 *   "KiloClaw standard period deduction"
 */
function formatKiloClawDeductionDescription(
  storedDescription: string,
  instanceName: string | null
): string {
  const match = storedDescription.match(/^KiloClaw\s+(standard|commit)\s+(.+)$/i);
  if (!match) {
    // Unrecognized format — append instance name if available
    return instanceName ? `${storedDescription} (${instanceName})` : storedDescription;
  }
  const plan = match[1].toLowerCase() === 'commit' ? 'Commit' : 'Standard';
  const action = capitalize(match[2]);
  const suffix = instanceName ? ` (${instanceName})` : '';
  return `KiloClaw Hosting - ${plan}: ${action}${suffix}`;
}

// Scope key for the per-(user, organization) activity-token registration lock.
// The empty organization stands for the personal scope, matching the `coalesce`
// in `UQ_user_activity_tokens_live_ios_activity`.
function activityTokenScopeLockKey(userId: string, organizationId: string | null): string {
  return `user-activity-token-scope:${userId}:${organizationId ?? ''}`;
}

/** The token kinds that follow one session and carry its `session_id`. */
function isSessionTokenKind(kind: string): boolean {
  return kind === 'ios_session_activity' || kind === 'android_session_ongoing';
}

/** The iOS activity token kinds whose tokens are APNs device tokens. */
function isIosActivityTokenKind(kind: string): boolean {
  return kind === 'ios_push_to_start' || kind === 'ios_activity' || kind === 'ios_session_activity';
}

function getDeductionKind(
  creditCategory: string | null
): z.infer<typeof CreditDeductionKindSchema> {
  if (creditCategory?.startsWith('kiloclaw-settlement:')) return 'balance_neutral';
  if (
    creditCategory === 'credits_expired' ||
    creditCategory === 'orb_credit_expired' ||
    creditCategory === 'orb_credit_voided'
  ) {
    return 'adjustment';
  }
  return 'deduction';
}

const STORE_CREDIT_PURCHASE_SOURCES = ['apple', 'google_play'];

function getPersonalTopUpConditions(userId: string) {
  return and(
    eq(credit_transactions.kilo_user_id, userId),
    isNull(credit_transactions.organization_id),
    eq(credit_transactions.is_free, false),
    gt(credit_transactions.amount_microdollars, 0),
    isNotNull(credit_transactions.stripe_payment_id),
    // A paid credit grant reaches this list through its purchase channel: a
    // card top-up through its Stripe description, an in-app pack through the
    // store that sold it. The store's record is the receipt, so the row is
    // listed here without a Stripe invoice behind it.
    or(
      inArray(credit_transactions.description, PERSONAL_TOP_UP_DESCRIPTIONS),
      inArray(credit_transactions.credit_source, STORE_CREDIT_PURCHASE_SOURCES)
    )
  );
}

function getTopUpConditions(userId: string, organizationId?: string) {
  return organizationId
    ? and(
        eq(credit_transactions.organization_id, organizationId),
        eq(credit_transactions.is_free, false),
        gt(credit_transactions.amount_microdollars, 0),
        isNotNull(credit_transactions.stripe_payment_id),
        eq(credit_transactions.description, 'Organization top-up via stripe')
      )
    : getPersonalTopUpConditions(userId);
}

/**
 * Map each coding-plan subscription a renewal charged to the plan it bought, as
 * "<Provider> <Plan>", so the deduction row can name the plan when its category
 * names only the subscription. Ids whose plan the catalog does not know are
 * left out, so their rows keep the stored description.
 */
async function getCodingPlanNamesBySubscription(
  userId: string,
  transactions: { credit_category: string | null }[]
): Promise<Map<string, string>> {
  const subscriptionIds = new Set<string>();
  for (const transaction of transactions) {
    const subscriptionId = transaction.credit_category?.match(/^coding-plan:renewal:([^:]+):/)?.[1];
    if (subscriptionId) subscriptionIds.add(subscriptionId);
  }

  const namesBySubscription = new Map<string, string>();
  if (subscriptionIds.size === 0) return namesBySubscription;

  const rows = await db
    .select({ id: coding_plan_subscriptions.id, plan_id: coding_plan_subscriptions.plan_id })
    .from(coding_plan_subscriptions)
    .where(
      and(
        eq(coding_plan_subscriptions.user_id, userId),
        inArray(coding_plan_subscriptions.id, [...subscriptionIds])
      )
    );
  for (const row of rows) {
    const plan = getCodingPlanPrice(row.plan_id);
    if (plan) namesBySubscription.set(row.id, `${plan.providerName} ${plan.name}`);
  }
  return namesBySubscription;
}

/**
 * Resolve KiloClaw instance names for the instance and Stripe subscription
 * identifiers referenced by the given deduction categories.
 */
async function getInstanceNamesByLookupKey(
  userId: string,
  deductions: { credit_category: string | null }[]
): Promise<Map<string, string | null>> {
  // Collect unique instance IDs from pure-credit deduction categories.
  const instanceIds = new Set<string>();
  // Collect Stripe subscription IDs from settlement categories for lookup.
  const stripeSubIds = new Set<string>();

  for (const d of deductions) {
    if (!d.credit_category?.startsWith('kiloclaw-')) continue;
    const instanceId = parseInstanceIdFromCategory(d.credit_category);
    if (instanceId) {
      instanceIds.add(instanceId);
    } else {
      // Settlement category: kiloclaw-settlement:{stripeSubId}:...
      const settlementMatch = d.credit_category.match(/^kiloclaw-settlement:([^:]+):/);
      if (settlementMatch) stripeSubIds.add(settlementMatch[1]);
    }
  }

  // Batch-fetch instance names in one read: direct instances by ID and
  // settlement instances through their subscription, both restricted to
  // personal instances the caller owns.
  const nameById = new Map<string, string | null>();

  if (instanceIds.size > 0 || stripeSubIds.size > 0) {
    const direct =
      instanceIds.size > 0
        ? db
            .select({
              lookupKey: sql<string>`${kiloclaw_instances.id}::text`,
              name: kiloclaw_instances.name,
            })
            .from(kiloclaw_instances)
            .where(
              and(
                eq(kiloclaw_instances.user_id, userId),
                isNull(kiloclaw_instances.organization_id),
                inArray(kiloclaw_instances.id, [...instanceIds])
              )
            )
        : null;
    const settlement =
      stripeSubIds.size > 0
        ? db
            .select({
              lookupKey: sql<string>`'stripe:' || ${kiloclaw_subscriptions.stripe_subscription_id}`,
              name: kiloclaw_instances.name,
            })
            .from(kiloclaw_subscriptions)
            .innerJoin(
              kiloclaw_instances,
              eq(kiloclaw_instances.id, kiloclaw_subscriptions.instance_id)
            )
            .where(
              and(
                eq(kiloclaw_subscriptions.user_id, userId),
                eq(kiloclaw_instances.user_id, userId),
                isNull(kiloclaw_instances.organization_id),
                inArray(kiloclaw_subscriptions.stripe_subscription_id, [...stripeSubIds])
              )
            )
        : null;
    const query = direct && settlement ? direct.unionAll(settlement) : (direct ?? settlement);
    if (query) {
      const rows = await query;
      for (const r of rows) nameById.set(r.lookupKey, r.name);
    }
  }

  return nameById;
}

/**
 * Enrich KiloClaw deduction descriptions with instance names so users
 * can distinguish charges across multiple instances.
 */
async function enrichDeductionsWithInstanceNames(
  userId: string,
  deductions: RawDeduction[]
): Promise<
  {
    id: string;
    date: string;
    description: string;
    amount_mUsd: number;
    kind: z.infer<typeof CreditDeductionKindSchema>;
    expiry: RawDeduction['expiry'];
    reason: RawDeduction['reason'];
    planName: RawDeduction['planName'];
    purchase: RawDeduction['purchase'];
  }[]
> {
  const nameById = await getInstanceNamesByLookupKey(userId, deductions);

  return deductions.map(d => {
    let description = d.description;
    if (d.credit_category?.startsWith('kiloclaw-')) {
      const instanceId = parseInstanceIdFromCategory(d.credit_category);
      let instanceName: string | null = null;
      if (instanceId) {
        instanceName = nameById.get(instanceId) ?? null;
      } else {
        const settlementMatch = d.credit_category.match(/^kiloclaw-settlement:([^:]+):/);
        if (settlementMatch) {
          instanceName = nameById.get(`stripe:${settlementMatch[1]}`) ?? null;
        }
      }
      description = formatKiloClawDeductionDescription(description, instanceName);
    }
    return {
      id: d.id,
      date: d.date,
      description,
      amount_mUsd: d.amount_mUsd,
      kind: getDeductionKind(d.credit_category),
      expiry: d.expiry,
      reason: d.reason,
      planName: d.planName,
      purchase: d.purchase,
    };
  });
}

/** Machine-readable reason a gated category is unavailable. The client owns the
 *  wording: it maps each code to a catalog key, so the row reads in the reader's
 *  language. A server sentence rendered in English on every locale. */
type NotificationCapabilityReason =
  | 'organizationRequired'
  | 'securityAgentRequired'
  | 'kiloclawInstanceRequired';

type NotificationCapability = {
  available: boolean;
  unavailableReasonCode: NotificationCapabilityReason | null;
};
type NotificationCapabilities = Record<NotificationCategoryKey, NotificationCapability>;

const ALWAYS_AVAILABLE_CAPABILITY: NotificationCapability = {
  available: true,
  unavailableReasonCode: null,
};

function unavailableCapability(reason: NotificationCapabilityReason): NotificationCapability {
  return { available: false, unavailableReasonCode: reason };
}

/**
 * Compute the per-category availability map for the signed-in user. The five
 * always-on categories need no data; the three gated categories each run one
 * read-only existence check.
 */
async function computeNotificationCapabilities(userId: string): Promise<NotificationCapabilities> {
  const organizations = await getUserOrganizationsWithSeats(userId);
  const organizationIds = organizations.map(organization => organization.organizationId);

  const [securityConfigs, kiloclawInstances] = await Promise.all([
    db
      .select({ id: agent_configs.id })
      .from(agent_configs)
      .where(
        and(
          eq(agent_configs.agent_type, 'security_scan'),
          eq(agent_configs.is_enabled, true),
          or(
            eq(agent_configs.owned_by_user_id, userId),
            inArray(agent_configs.owned_by_organization_id, organizationIds)
          )
        )
      )
      .limit(1),
    db
      .select({ id: kiloclaw_instances.id })
      .from(kiloclaw_instances)
      .where(and(eq(kiloclaw_instances.user_id, userId), isNull(kiloclaw_instances.destroyed_at)))
      .limit(1),
  ]);

  const hasOrganization = organizations.length > 0;
  const hasSecurityConfig = securityConfigs.length > 0;
  const hasKiloclawInstance = kiloclawInstances.length > 0;

  return {
    chatMessages: ALWAYS_AVAILABLE_CAPABILITY,
    agentAttention: ALWAYS_AVAILABLE_CAPABILITY,
    agentUpdates: ALWAYS_AVAILABLE_CAPABILITY,
    sessionStatus: ALWAYS_AVAILABLE_CAPABILITY,
    balanceAlerts: hasOrganization
      ? ALWAYS_AVAILABLE_CAPABILITY
      : unavailableCapability('organizationRequired'),
    // Every signed-in account has a personal scope, so spend alerts are always
    // available; the spend view offers the same switch for that scope.
    spendAlerts: ALWAYS_AVAILABLE_CAPABILITY,
    securityFindings: hasSecurityConfig
      ? ALWAYS_AVAILABLE_CAPABILITY
      : unavailableCapability('securityAgentRequired'),
    kiloclawActivity: hasKiloclawInstance
      ? ALWAYS_AVAILABLE_CAPABILITY
      : unavailableCapability('kiloclawInstanceRequired'),
  };
}

const SIGN_IN_METHOD_CHANGE_REFUSAL_STATUS: Record<SignInMethodChangeRefusal, TRPCError['code']> = {
  browserSessionRequired: 'FORBIDDEN',
  sessionReauthRequired: 'FORBIDDEN',
  ssoLinkNotAllowed: 'FORBIDDEN',
  codeInvalid: 'BAD_REQUEST',
  codeLocked: 'TOO_MANY_REQUESTS',
  codeCooldown: 'TOO_MANY_REQUESTS',
  codeSendFailed: 'INTERNAL_SERVER_ERROR',
  copyPending: 'SERVICE_UNAVAILABLE',
};

// A new provider row is an authority change Web must hold. Refuse it before a
// code email or a linking session exists, so a held account cannot spend either.
async function assertLinkNotBlockedByAuthorityHold(
  userId: string,
  provider: AuthProviderId
): Promise<void> {
  if (!(await requiresWebAuthorityHold(userId))) return;
  const providers = await getUserAuthProviders(userId);
  if (!providers.some(row => row.provider === provider)) {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: new WebAuthorityHoldUnavailable().message,
    });
  }
}

function signInMethodChangeRefused(refusal: SignInMethodChangeRefusal): TRPCError {
  return new TRPCError({
    code: SIGN_IN_METHOD_CHANGE_REFUSAL_STATUS[refusal],
    message: SIGN_IN_METHOD_CHANGE_REFUSAL_MESSAGES[refusal],
    cause: new UpstreamApiError(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES[refusal]),
  });
}

// A sign-in method is a way into the account, so adding or removing one needs
// the browser session of the account and a code sent to the account's primary
// email address. A bearer credential (API key, CLI or app session) or an
// app-shell session is refused. A copied session cookie alone can not change
// how the account signs in, because the code proves control of the mailbox.
async function signInMethodChangeBinding(
  ctx: TRPCContext,
  change: SignInMethodChange,
  provider: AuthProviderId
): Promise<{
  binding: SignInMethodChangeCodeBinding;
  ssoAuthority: SsoDomainAuthority | null;
}> {
  if (!isBrowserSessionCredential(ctx.credential)) {
    throw signInMethodChangeRefused('browserSessionRequired');
  }
  const session = await getUserFromSessionForCredentialIssuance();
  if (!session.user || session.user.id !== ctx.user.id) {
    throw signInMethodChangeRefused('browserSessionRequired');
  }
  // A session signed in before browser sessions had ids can not bind a code;
  // signing in again gives it one.
  if (!session.webSessionId) {
    throw signInMethodChangeRefused('sessionReauthRequired');
  }
  // A UTS session outlives a rollback that stops serving UTS. In that state the
  // NextAuth provider start refuses a live UTS authority, so refuse here before
  // a code is created and the proof is lost. OpenAI links bypass scopedReauth in
  // the rollback NextAuth handler and stay available.
  if (
    change === 'link' &&
    provider !== 'openai' &&
    session.browserSessionFamily === 'uts' &&
    !servesUtsBrowserSignIn()
  ) {
    throw signInMethodChangeRefused('sessionReauthRequired');
  }
  const { refusal, ssoAuthority } = await authorizeSignInMethodChange({
    user: session.user,
    change,
    provider,
  });
  if (refusal) {
    throw signInMethodChangeRefused(refusal);
  }
  return {
    binding: {
      userId: session.user.id,
      email: session.user.google_user_email,
      change,
      provider,
      webSessionId: session.webSessionId,
    },
    ssoAuthority,
  };
}

/**
 * Uses the emailed code for the change and returns the refusal to raise, or null. A transaction
 * spends the code inside the caller's work, so a refused operation rolls the consumption back.
 */
async function spendSignInMethodChangeCode(
  binding: SignInMethodChangeCodeBinding,
  code: string | undefined,
  challengeId: string | undefined,
  transaction?: DrizzleTransaction
): Promise<TRPCError | null> {
  if (!code || !challengeId) {
    return signInMethodChangeRefused('codeInvalid');
  }
  const result = await consumeSignInMethodChangeCode(binding, code, challengeId, transaction);
  if (result === 'invalid') return signInMethodChangeRefused('codeInvalid');
  if (result === 'locked_now') return markAuthAuditLockout(signInMethodChangeRefused('codeLocked'));
  if (result === 'locked') return signInMethodChangeRefused('codeLocked');
  return null;
}

// Passkey enrollment and management change which authenticators can sign in
// as this account, so they are never authorized by a bare bearer token. A
// browser session keeps its existing rules; a native app session must present
// the single-use grant minted from a fresh primary proof. The grant is
// redeemed in the same transaction as the change, so a change that touches no
// row leaves it unspent.
async function runWithPasskeyManagement(
  ctx: TRPCContext,
  params: { operation: 'rename' | 'remove'; authorization: string | undefined },
  mutate: (fromDb: DrizzleConnection) => Promise<void>
): Promise<void> {
  if (isBrowserSessionCredential(ctx.credential)) {
    return mutate(db);
  }
  // An ordinary API key, a CLI device-auth session, or any delegated
  // credential can never manage passkeys.
  const binding = passkeyManagementBindingOf(ctx);
  if (binding === null) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: PASSKEY_MANAGEMENT_ERROR_CODES.deviceUnsupported,
    });
  }
  if (!params.authorization) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: PASSKEY_MANAGEMENT_ERROR_CODES.required,
    });
  }
  const authorization = params.authorization;

  const granted = await withWebAuthorityWriter(async tx => {
    const spent = await consumePasskeyManagementAuthorization({
      token: authorization,
      userId: ctx.user.id,
      binding,
      operation: params.operation,
      fromDb: tx,
    });
    if (!spent) return false;
    await mutate(tx);
    return true;
  });

  if (!granted) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: PASSKEY_MANAGEMENT_ERROR_CODES.authorizationInvalid,
    });
  }
}

// The `uuid` column stores any 8-4-4-4-12 hex value, so the version-strict
// RFC validator `z.uuid()` refuses ids the database can hold. `z.guid()`
// matches the column, so the device-session list and revoke agree on the same
// ids.
const DeviceSessionIdSchema = z.guid();

/**
 * A delegated MCP caller must never read or replace the account's push
 * registrations: registering its own token would take over the account's
 * notifications (and overwrite the row's `uts_sid`), and reading them hands
 * out live device tokens. First-party delivery grants keep their path.
 */
function refuseDelegatedPushAccess(ctx: {
  utsVerifiedScope?: string;
  utsPersonalScopeOnly?: true;
}): void {
  if (ctx.utsVerifiedScope === KILO_API_MCP_CALL_SCOPE || ctx.utsPersonalScopeOnly === true) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Push registrations are not available to a delegated caller',
    });
  }
}

/** Personal account data and actions: a credential bound to an organization is refused. */
const personalProcedure = baseProcedure.use(({ ctx, next }) => {
  assertSignedOrganizationScope(ctx, undefined);
  return next();
});

const DELIVERY_TOKEN_MAX_LENGTH = 1024;
/** Newest registrations kept per account; the oldest rows past the cap are removed. */
const MAX_PUSH_TOKENS_PER_USER = 50;
const MAX_ACTIVITY_TOKENS_PER_USER = 200;

const deliveryTokenField = z.string().min(1).max(DELIVERY_TOKEN_MAX_LENGTH);

type PreferenceColumn = (typeof NOTIFICATION_PREFERENCE_COLUMNS)[NotificationCategoryKey];

const NOTIFICATION_PREFERENCE_SELECTION = {
  ...Object.fromEntries(
    NOTIFICATION_CATEGORY_KEYS.map(key => [
      NOTIFICATION_PREFERENCE_COLUMNS[key],
      user_notification_preferences[NOTIFICATION_PREFERENCE_COLUMNS[key]],
    ])
  ),
  notification_previews: user_notification_preferences.notification_previews,
} as Record<PreferenceColumn, (typeof user_notification_preferences)[PreferenceColumn]> & {
  notification_previews: (typeof user_notification_preferences)['notification_previews'];
};

type NotificationPreferenceRow = Pick<
  typeof user_notification_preferences.$inferSelect,
  PreferenceColumn | 'notification_previews'
>;

function mapNotificationPreferenceRow(row: NotificationPreferenceRow | undefined) {
  const defaults = NOTIFICATION_PREFERENCE_DEFAULTS;
  const agentPushEnabled = row?.agent_push_enabled ?? defaults.agentUpdates;
  return {
    ...(Object.fromEntries(
      NOTIFICATION_CATEGORY_KEYS.map(key => [
        key,
        row?.[NOTIFICATION_PREFERENCE_COLUMNS[key]] ?? defaults[key],
      ])
    ) as Record<NotificationCategoryKey, boolean>),
    notificationPreviews: row?.notification_previews ?? defaults.notificationPreviews,
    agentPushEnabled,
  };
}

export const userRouter = createTRPCRouter({
  getPaidCreditPolicy: baseProcedure.query(() =>
    getPaidCreditPolicyPresentation(PAID_CREDIT_EXPIRATION_EFFECTIVE_AT)
  ),
  // Account linking routes
  getMe: baseProcedure.meta({ uts: KILO_API_UTS_SCOPES.profileRead }).query(async ({ ctx }) => {
    return successResult({
      id: ctx.user.id,
      email: ctx.user.google_user_email,
      isAdmin: ctx.user.is_admin,
    });
  }),

  /**
   * The profile links the account form edits. Separate from `getMe`, which
   * every screen reads on boot and would otherwise carry fields only one form
   * needs.
   */
  getProfileLinks: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.profileRead })
    .output(z.object({ linkedinUrl: z.string().nullable(), githubUrl: z.string().nullable() }))
    .query(async ({ ctx }) => {
      const [row] = await db
        .select({
          linkedin_url: kilocode_users.linkedin_url,
          github_url: kilocode_users.github_url,
        })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, ctx.user.id))
        .limit(1);

      return { linkedinUrl: row?.linkedin_url ?? null, githubUrl: row?.github_url ?? null };
    }),

  // Whether the caller has any Kilo gateway usage. Any `microdollar_usage` row
  // for the user counts (org-scoped and zero-cost free-model rows included), so
  // this reads the primary DB rather than a replica that may lag the first
  // request. The lookup is an indexed `LIMIT 1` on
  // `idx_kilo_user_id_created_at2`, so a cold-boot call is cheap.
  hasGatewayUsage: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.profileRead })
    .output(z.object({ hasUsage: z.boolean() }))
    .query(async ({ ctx }) => {
      const row = await db.query.microdollar_usage.findFirst({
        where: eq(microdollar_usage.kilo_user_id, ctx.user.id),
        columns: { id: true },
      });
      return { hasUsage: row !== undefined };
    }),

  getAuthProviders: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.accountSecurityRead })
    .query(async ({ ctx }) => {
      const providers = await getUserAuthProviders(ctx.user.id);

      return successResult({
        providers: providers.map(provider => ({
          provider: provider.provider,
          email: provider.email,
          avatar_url: provider.avatar_url,
          hosted_domain: provider.hosted_domain,
          created_at: provider.created_at,
        })),
      });
    }),

  // ─── Passkeys ───────────────────────────────────────────────────────

  getPasskeys: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.accountSecurityRead })
    .query(async ({ ctx }) => {
      const passkeys = await listPasskeysForUser(ctx.user.id);

      return successResult({
        passkeys: passkeys.map(passkey => {
          const authenticator = describePasskeyAuthenticator({
            aaguid: passkey.aaguid,
            backupEligible:
              passkey.device_type === 'multiDevice'
                ? true
                : passkey.device_type === 'singleDevice'
                  ? false
                  : null,
            backedUp: passkey.backed_up,
          });
          return {
            id: passkey.id,
            name: passkey.name,
            created_at: passkey.created_at,
            last_used_at: passkey.last_used_at,
            device_type: passkey.device_type,
            backed_up: passkey.backed_up,
            // Read from the stored AAGUID and flags on every list, never written over `name`.
            authenticator_name: authenticator.providerName,
            storage_kind: authenticator.storageKind,
          };
        }),
      });
    }),

  renamePasskey: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.accountSecurityWrite })
    .input(
      z.object({
        id: z.uuid(),
        name: z.string().trim().min(1).max(64),
        managementAuthorization: z.string().trim().min(1).max(512).optional(),
      })
    )
    .mutation(async ({ ctx, input }) =>
      auditAuthProcedure(
        ctx,
        {
          action: 'auth.passkey.rename',
          userId: ctx.user.id,
          method: ctx.credential,
          metadata: { passkeyId: input.id },
        },
        async () => {
          const credentialId = await findOwnedPasskeyCredentialId(ctx.user.id, input.id);
          if (!credentialId) {
            throw new TRPCError({ code: 'NOT_FOUND', message: 'Passkey not found' });
          }

          await runWithPasskeyManagement(
            ctx,
            { operation: 'rename', authorization: input.managementAuthorization },
            async fromDb => {
              const renamed = await renameOwnedPasskey(
                ctx.user.id,
                credentialId,
                input.name,
                fromDb
              );
              if (!renamed) {
                throw new TRPCError({ code: 'NOT_FOUND', message: 'Passkey not found' });
              }
            }
          );
          return successResult();
        }
      )
    ),

  deletePasskey: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.accountSecurityWrite })
    .input(
      z.object({
        id: z.uuid(),
        managementAuthorization: z.string().trim().min(1).max(512).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      // Set inside the management transaction; read once it has committed.
      const removed: { passkey: { id: string; name: string | null } | null } = { passkey: null };
      await auditAuthProcedure(
        ctx,
        {
          action: 'auth.passkey.remove',
          userId: ctx.user.id,
          method: ctx.credential,
          metadata: { passkeyId: input.id },
        },
        async () => {
          const credentialId = await findOwnedPasskeyCredentialId(ctx.user.id, input.id);
          if (!credentialId) {
            throw new TRPCError({ code: 'NOT_FOUND', message: 'Passkey not found' });
          }

          try {
            if (await requiresWebAuthorityHold(ctx.user.id)) {
              if (isBrowserSessionCredential(ctx.credential)) {
                const session = await getUserFromSessionForCredentialIssuance();
                if (!session.user || session.user.id !== ctx.user.id || !session.webSessionId) {
                  throw signInMethodChangeRefused('browserSessionRequired');
                }
                removed.passkey = await removeHeldPasskey({
                  userId: ctx.user.id,
                  credentialId,
                  async authorize(tx) {
                    const [user] = await tx
                      .select()
                      .from(kilocode_users)
                      .where(eq(kilocode_users.id, ctx.user.id))
                      .for('update');
                    return (
                      !!user &&
                      !isBlockedAccount(user) &&
                      !hasPendingDeletionRequest(user) &&
                      user.web_session_pepper === (session.webSessionPepper ?? null)
                    );
                  },
                });
              } else {
                const binding = passkeyManagementBindingOf(ctx);
                if (binding === null || !input.managementAuthorization) {
                  throw new TRPCError({
                    code: 'FORBIDDEN',
                    message: PASSKEY_MANAGEMENT_ERROR_CODES.required,
                  });
                }
                const grant = {
                  token: input.managementAuthorization,
                  userId: ctx.user.id,
                  binding,
                  operation: 'remove',
                } as const;
                removed.passkey = await removeHeldPasskey({
                  userId: ctx.user.id,
                  credentialId,
                  async authorize(tx, consume) {
                    const [user] = await tx
                      .select()
                      .from(kilocode_users)
                      .where(eq(kilocode_users.id, ctx.user.id))
                      .for('update');
                    if (!user || isBlockedAccount(user) || hasPendingDeletionRequest(user))
                      return false;
                    return consume
                      ? consumePasskeyManagementAuthorization({ ...grant, fromDb: tx })
                      : validatePasskeyManagementAuthorization(grant, tx);
                  },
                });
              }
              if (!removed.passkey)
                throw new TRPCError({ code: 'NOT_FOUND', message: 'Passkey not found' });
            } else {
              await runWithPasskeyManagement(
                ctx,
                { operation: 'remove', authorization: input.managementAuthorization },
                async fromDb => {
                  removed.passkey = await deleteOwnedPasskey(ctx.user.id, credentialId, fromDb);
                  if (!removed.passkey)
                    throw new TRPCError({ code: 'NOT_FOUND', message: 'Passkey not found' });
                }
              );
            }
          } catch (error) {
            if (!(error instanceof WebAuthorityHoldUnavailable)) throw error;
            throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: error.message });
          }
        }
      );
      // Scheduled after the audited attempt, so the notice and the audit row
      // never decide each other.
      if (removed.passkey) {
        await scheduleSecurityNotice(
          ctx.user,
          {
            type: 'passkey_removed',
            passkeyId: removed.passkey.id,
            passkeyName: removed.passkey.name,
          },
          await currentSecurityNoticeRequest()
        );
      }
      return successResult();
    }),

  linkAuthProvider: baseProcedure
    .input(LinkAuthProviderInputSchema)
    .mutation(async ({ ctx, input }) =>
      // Only a refusal is recorded here: the link itself happens in the
      // provider callback, which records it through recordSignInMethodChange.
      auditAuthProcedure(
        ctx,
        {
          action: 'auth.sign_in_method.link',
          userId: ctx.user.id,
          method: input.provider,
          email: ctx.user.google_user_email,
          skipSuccessRow: true,
        },
        async (): Promise<LinkAuthProviderResult> => {
          // Account linking requires the web session that started it. A
          // provider whose callback cannot carry that session (Apple) completes
          // through the pending-link bounce instead. Refuse every provider the
          // metadata does not offer for linking here instead of letting the
          // round trip end in a failure on /connected-accounts.
          if (!isAccountLinkingProvider(input.provider)) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'This sign-in method cannot be added to an account.',
            });
          }
          // An organization-scoped link records the organization on the linking
          // session so the callback can store the BYOK connection for it. Only the
          // OpenAI (ChatGPT) provider has an organization-scoped connection, so any
          // other provider must not carry the organization into its callback. The
          // connection is the member's own credential, so only real (direct or
          // inherited) membership counts; a platform-admin or support grant never
          // stands in. The access denial must surface as-is, so it stays outside
          // the try.
          const scopedOpenAi = servesUtsBrowserSignIn();
          if (input.openAiIntent && input.provider !== 'openai') {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'This is not a ChatGPT connection.',
            });
          }
          if (input.organizationId) {
            if (input.provider !== 'openai') {
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message: 'Organization connections are only supported for OpenAI.',
              });
            }
            if (scopedOpenAi && input.openAiIntent !== 'connect') {
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message: 'Start from the ChatGPT BYOK settings.',
              });
            }
            assertSignedOrganizationTarget(ctx, input.organizationId);
            const role = await ensureMemberOrganizationAccess(ctx.user, input.organizationId);
            await assertOrganizationSso(ctx, input.organizationId);
            // The shared-services connection is an organization setting, so
            // membership alone is not enough to connect it.
            const requiredRoles = openAiChatGptConnectRequiredRoles(input.chatGptScope);
            if (requiredRoles && !requiredRoles.includes(role)) {
              throw new TRPCError({
                code: 'FORBIDDEN',
                message: 'Only an organization owner or admin can connect shared services.',
              });
            }
          } else {
            assertSignedOrganizationScope(ctx, undefined);
            if (input.chatGptScope === 'shared_services') {
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message: 'A shared-services connection needs an organization.',
              });
            }
          }

          const { binding } = await signInMethodChangeBinding(ctx, 'link', input.provider);
          await assertLinkNotBlockedByAuthorityHold(ctx.user.id, input.provider);

          // A UTS browser session links through UTS: the issuer opens the Tier A pass of this
          // very session and answers the provider start the browser follows. A BYOK connect
          // (an organization or the ChatGPT connect intent) keeps the linking session, as does
          // every NextAuth session and a deployment rolled back off UTS.
          const utsLink =
            scopedOpenAi &&
            ctx.browserSessionFamily === 'uts' &&
            !input.organizationId &&
            input.openAiIntent !== 'connect';
          const parsedUtsProvider = utsLink
            ? UtsOAuthProviderSchema.safeParse(utsProviderIdForWebProvider(input.provider))
            : null;
          if (utsLink && !parsedUtsProvider?.success) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Unsupported sign-in provider.',
            });
          }
          const utsProvider = parsedUtsProvider?.success ? parsedUtsProvider.data : null;
          // Reject an unscoped or in-flight UTS session before spending the one-time emailed code.
          if (
            utsProvider !== null &&
            (ctx.utsBrowserSession == null ||
              ctx.utsBrowserSession.generation === null ||
              ctx.utsBrowserSession.reservationLive)
          ) {
            throw signInMethodChangeRefused('sessionReauthRequired');
          }

          const refusal = await spendSignInMethodChangeCode(binding, input.code, input.challengeId);
          if (refusal) throw refusal;

          if (utsProvider !== null) {
            const started = await startUtsBrowserMethodAdd({
              session: ctx.utsBrowserSession,
              provider: utsProvider,
              returnPath: input.callbackPath ?? UTS_BROWSER_METHOD_ADD_DEFAULT_RETURN_PATH,
            });
            if (started.kind === 'invalid_session') {
              throw signInMethodChangeRefused('sessionReauthRequired');
            }
            if (started.kind !== 'started') {
              throw new TRPCError({
                code: 'SERVICE_UNAVAILABLE',
                message: 'Adding a sign-in method is unavailable. Try again in a moment.',
              });
            }
            return successResult({ redirectUrl: started.linkStartUrl });
          }

          let created: Awaited<ReturnType<typeof createAccountLinkingSession>>;
          try {
            // Create a secure linking session, bound to this browser session
            created = await createAccountLinkingSession({
              existingUserId: ctx.user.id,
              webSessionId: binding.webSessionId,
              targetProvider: input.provider,
              organizationId: input.organizationId,
              chatGptScope: input.chatGptScope,
              ...(input.provider === 'openai' && (scopedOpenAi || input.openAiIntent === 'connect')
                ? { openAiIntent: input.openAiIntent ?? 'link' }
                : {}),
            });
          } catch (error) {
            console.error('Error initiating account link:', error);
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to initiate account linking',
            });
          }

          if (input.provider !== 'openai' || input.openAiIntent !== 'connect') {
            return successResult();
          }
          const intentId = created.openAiIntentId;
          if (intentId === undefined) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to start ChatGPT connection',
            });
          }

          if (isBlockedAccount(ctx.user)) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'Failed to start ChatGPT connection',
            });
          }

          const authoritySecure = (browserSessionSetup()?.appOrigin ?? NEXTAUTH_URL).startsWith(
            'https://'
          );
          const secure = NEXTAUTH_URL.startsWith('https://');
          const requestCookieHeader = (await headers()).get('cookie');
          const bindingCookie = created.bindingCookie;
          const cookieHeader =
            bindingCookie === undefined
              ? requestCookieHeader
              : [requestCookieHeader, `${bindingCookie.name}=${bindingCookie.value}`]
                  .filter((part): part is string => Boolean(part))
                  .join('; ');
          const selected = await readBrowserAuthority(cookieHeader, authoritySecure);
          if (
            selected.kind !== 'initial' &&
            !(selected.kind === 'current' && selected.authority.user_id === ctx.user.id)
          ) {
            throw new TRPCError({
              code: 'SERVICE_UNAVAILABLE',
              message: 'Failed to start ChatGPT connection',
            });
          }
          const { authority } = selected;
          if (browserReservationIsLive(authority)) {
            throw new TRPCError({
              code: 'SERVICE_UNAVAILABLE',
              message: 'Failed to start ChatGPT connection',
            });
          }

          let authorization: OpenAiConnectAuthorization;
          try {
            authorization = await buildOpenAiConnectAuthorization();
          } catch (error) {
            captureException(error, { tags: { operation: 'openai_connect_start' } });
            throw new TRPCError({
              code: 'SERVICE_UNAVAILABLE',
              message: 'Failed to start ChatGPT connection',
            });
          }

          const facts: StandaloneOpenAiConnectFacts = {
            standaloneConnect: true,
            codeVerifier: authorization.codeVerifier,
            nonce: authorization.nonce,
            redirectUri: authorization.redirectUri,
            returnPath: openAiChatGptByokPath(input.organizationId),
            openAiLink: {
              kind: 'connect',
              fingerprint: created.fingerprint,
              intentId,
            },
          };
          let stored = false;
          try {
            stored = await storeBrowserContinuation(
              openAiConnectCorrelationKey(authorization.state),
              authority,
              { kind: 'oauth_start', user_id: ctx.user.id, facts },
              STANDALONE_OPENAI_CONNECT_LIFETIME_SECONDS
            );
          } catch (error) {
            captureException(error, { tags: { operation: 'openai_connect_start_store' } });
            stored = false;
          }
          if (!stored) {
            throw new TRPCError({
              code: 'SERVICE_UNAVAILABLE',
              message: 'Failed to start ChatGPT connection',
            });
          }

          const cookieStore = await cookies();
          cookieStore.set(
            openAiConnectCookieName(secure, authorization.state),
            authorization.state,
            {
              httpOnly: true,
              sameSite: 'lax',
              path: '/',
              secure,
              maxAge: STANDALONE_OPENAI_CONNECT_LIFETIME_SECONDS,
            }
          );
          return successResult({ redirectUrl: authorization.url });
        }
      )
    ),

  unlinkAuthProvider: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.accountSecurityWrite })
    .input(UnlinkAuthProviderInputSchema)
    .mutation(async ({ ctx, input }) => {
      // recordSignInMethodChange records the unlink; a refusal is recorded here.
      const { removedLinkCreatedAt } = await auditAuthProcedure(
        ctx,
        {
          action: 'auth.sign_in_method.unlink',
          userId: ctx.user.id,
          method: input.provider,
          email: ctx.user.google_user_email,
          skipSuccessRow: true,
        },
        async () => {
          const { binding, ssoAuthority } = await signInMethodChangeBinding(
            ctx,
            'unlink',
            input.provider
          );
          // A refused unlink must not spend the code.
          assertNoTrpcError(await checkAuthProviderUnlink(ctx.user.id, input.provider));
          const unlinked = assertNoTrpcError(
            await unlinkAuthProviderFromUser(ctx.user.id, input.provider, {
              // The removal uses the code in its own transaction, after the mirror fence, so a
              // refused copy never spends it and a removal never happens without it.
              consumeApproval: transaction =>
                spendSignInMethodChangeCode(binding, input.code, input.challengeId, transaction),
            })
          );
          await recordSignInMethodChange({
            user: ctx.user,
            change: 'unlink',
            provider: input.provider,
            request: { ip: ctx.ip, route: ctx.trpcPath },
            ssoAuthority,
          });
          return unlinked;
        }
      );
      // Only the call that removed the link rows reports them, after the
      // audited attempt so the notice and the audit row never decide each other.
      const [firstRemoved, ...otherRemoved] = removedLinkCreatedAt;
      if (firstRemoved !== undefined) {
        await scheduleSecurityNotice(
          ctx.user,
          {
            type: 'sign_in_method_unlinked',
            provider: input.provider,
            removedLinkCreatedAt: [firstRemoved, ...otherRemoved],
          },
          await currentSecurityNoticeRequest()
        );
      }
      return successResult();
    }),

  // Emails a one-time code that authorizes one link or unlink from this
  // browser session. The code goes to the account's primary email address.
  requestSignInMethodChangeCode: personalProcedure
    .input(RequestSignInMethodChangeCodeInputSchema)
    .mutation(async ({ ctx, input }) => {
      if (input.change === 'link' && !isAccountLinkingProvider(input.provider)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This sign-in method cannot be added to an account.',
        });
      }
      const { binding } = await signInMethodChangeBinding(ctx, input.change, input.provider);
      if (input.change === 'link') {
        await assertLinkNotBlockedByAuthorityHold(ctx.user.id, input.provider);
      }
      if (input.change === 'unlink') {
        // No code is sent for an unlink that would be refused.
        assertNoTrpcError(await checkAuthProviderUnlink(ctx.user.id, input.provider));
      }
      const created = await createSignInMethodChangeCode(binding);
      if (created.status === 'locked') throw signInMethodChangeRefused('codeLocked');
      if (created.status === 'cooldown') throw signInMethodChangeRefused('codeCooldown');

      let delivered = false;
      try {
        const sent = await sendSignInMethodChangeCodeEmail(binding.email, {
          code: created.code,
          change: input.change,
          providerName: AUTH_PROVIDER_DISPLAY_NAMES[input.provider],
          expiresInMinutes: SIGN_IN_METHOD_CHANGE_CODE_EXPIRY_MINUTES,
        });
        delivered = sent.sent;
      } catch (error) {
        captureException(error, { tags: { operation: 'sign_in_method_change_code' } });
      }
      if (!delivered) {
        // A code that never reached the mailbox would only block the next
        // request with the resend cooldown.
        try {
          await deleteSignInMethodChangeCode(created.challengeId);
        } catch (error) {
          captureException(error, { tags: { operation: 'sign_in_method_change_code' } });
        }
        throw signInMethodChangeRefused('codeSendFailed');
      }
      return {
        challengeId: created.challengeId,
        expiresInMinutes: SIGN_IN_METHOD_CHANGE_CODE_EXPIRY_MINUTES,
      };
    }),

  resetAPIKey: personalProcedure.mutation(async ({ ctx }) => {
    const attempt: AuthAuditAttempt = {
      action: 'auth.api_key.reset',
      userId: ctx.user.id,
      method: ctx.credential,
    };
    const apiTokenRotation = newPepperRotation();
    await auditAuthProcedure(ctx, attempt, async () => {
      // A reset has to evict whoever may already hold a credential for the
      // account, so it rotates both peppers and closes the device sessions in
      // one transaction: a stolen token or browser session cannot survive it,
      // and a failure part-way leaves the old credentials intact rather than
      // half-evicted.
      const revokedSessionIds = await withWebAuthorityWriter(async tx => {
        await tx
          .update(kilocode_users)
          .set({
            api_token_pepper: apiTokenRotation.pepper,
            web_session_pepper: crypto.randomUUID(),
          })
          .where(eq(kilocode_users.id, ctx.user.id));

        const revoked = await revokeUserSessions(tx, ctx.user.id, {
          stepUp: 'api_key_reset',
          deviceSession: 'api_key_reset',
        });
        if (webAuthorityEnabled()) {
          await enqueueUserAuthority(tx, ctx.user.id, {
            kind: 'revoke',
            body: { actor: `user:${ctx.user.id}`, reason: 'account_reset' },
          });
        } else {
          await revokeInternalReadProxyForSubjects(tx, [ctx.user.id], 'permission_revoked');
        }
        return revoked;
      });

      for (const sessionId of revokedSessionIds) {
        invalidateDeviceSession(sessionId);
      }
      await scheduleDeviceSessionRealtimeClose({ kiloUserId: ctx.user.id });
      attempt.metadata = { revokedDeviceSessionCount: revokedSessionIds.length };
    });

    // Scheduled after the audited attempt, so the notice and the audit row
    // never decide each other.
    await scheduleSecurityNotice(
      ctx.user,
      { type: 'api_key_reset', rotationId: apiTokenRotation.rotationId },
      await currentSecurityNoticeRequest()
    );

    return successResult();
  }),

  signOutBrowserSessions: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.accountSecurityWrite })
    .input(z.object({ attemptId: z.uuid().optional() }).optional())
    .mutation(async ({ ctx, input }) => {
      const revocation = await auditAuthProcedure(
        ctx,
        { action: 'auth.sessions.revoke_all', userId: ctx.user.id, method: ctx.credential },
        async () => {
          // UTS ends the account's sessions before the pepper rotates: an unconfirmed end leaves
          // the pepper untouched, so the app's retry repeats the same sign-out. The app sends
          // one `attemptId` per confirmation, so its retry names the exact batch the first
          // attempt committed while a second, independent confirmation names a new one and ends
          // the sessions that appeared in between. That key also makes the local rotation
          // idempotent: the retry must not rotate the pepper again and end a session created
          // after the first response was lost. Without it (an older app), the primary pepper keys
          // the operation, never the request's replica snapshot: after a rotation that replica may
          // lag, and a later sign-out must end its own batch instead of replaying one an earlier
          // sign-out already ended. The `mobile:` prefix keeps this batch distinct from a staff or
          // web sign-out that named the same pepper.
          const attemptKey =
            input?.attemptId === undefined ? undefined : `mobile:attempt:${input.attemptId}`;
          if (
            attemptKey !== undefined &&
            (await hasWebSessionSignOutAttempt(ctx.user.id, attemptKey))
          ) {
            return null;
          }
          if (requiresUtsSignOutConfirmation()) {
            const endedSession =
              attemptKey ?? `mobile:pepper:${(await readWebSessionPepper(ctx.user.id)) ?? 'none'}`;
            const environment = utsBrowserSessionServingEnvironment();
            if (
              environment === null ||
              !(await endUtsBrowserSessionsOf(environment, ctx.user.id, endedSession))
            ) {
              throw new TRPCError({
                code: 'SERVICE_UNAVAILABLE',
                message:
                  'Could not confirm browser sign-out with the token service. Please try again.',
              });
            }
          }
          return revokeWebSessions(
            ctx.user.id,
            undefined,
            attemptKey === undefined ? undefined : { attemptKey }
          );
        }
      );
      if (revocation) {
        await scheduleSecurityNotice(
          revocation.user,
          { type: 'browser_sessions_revoked', rotationId: revocation.rotationId },
          await currentSecurityNoticeRequest()
        );
      }
      return successResult();
    }),

  // ─── Device Sessions ────────────────────────────────────────────────

  listDeviceSessions: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.accountSecurityRead })
    .input(z.object({ expectedUserId: ExpectedDeviceSessionAccountSchema }).optional())
    .query(async ({ ctx, input }) => {
      assertDeviceSessionAccount(ctx, input?.expectedUserId);
      const rows = await db
        .select({
          id: device_sessions.id,
          user_agent: device_sessions.user_agent,
          created_at: device_sessions.created_at,
          last_seen_at: device_sessions.last_seen_at,
        })
        .from(device_sessions)
        .where(
          and(eq(device_sessions.kilo_user_id, ctx.user.id), isNull(device_sessions.revoked_at))
        )
        .orderBy(desc(device_sessions.last_seen_at));

      const sessions = rows.map(row => ({
        id: DeviceSessionIdSchema.parse(row.id),
        ...classifyDeviceSessionClient(row.user_agent),
        // Normalize PostgreSQL timestamp text (e.g. `2026-04-29 01:16:12.945+00`)
        // to UTC ISO before returning it over the tRPC JSON boundary.
        created_at: new Date(row.created_at).toISOString(),
        last_seen_at: new Date(row.last_seen_at).toISOString(),
        isCurrent: row.id === ctx.deviceSessionId,
      }));

      // A UTS bearer names its grant, not a legacy device session: without a
      // row for it the list would claim no current session (or none at all)
      // for every UTS sign-in. The current grant is the one UTS session this
      // request can prove; revoking it is the client's own sign-out, which
      // retires the grant at the issuer.
      if (
        ctx.userBearerFamily === 'uts' &&
        ctx.utsGrant !== undefined &&
        !sessions.some(session => session.id === ctx.utsGrant?.sid)
      ) {
        // `auth_time` is the grant's sign-in moment; the access token's `iat`
        // only dates this refresh, so it names last-seen, never sign-in.
        const signedInAt = new Date(
          (ctx.utsGrant.authenticatedAt ?? ctx.utsGrant.issuedAt) * 1000
        ).toISOString();
        const lastSeenAt = new Date(ctx.utsGrant.issuedAt * 1000).toISOString();
        sessions.unshift({
          id: DeviceSessionIdSchema.parse(ctx.utsGrant.sid),
          ...classifyDeviceSessionClient(ctx.headersList?.get('user-agent') ?? null),
          created_at: signedInAt,
          last_seen_at: lastSeenAt,
          isCurrent: true,
        });
      }
      return sessions;
    }),

  revokeDeviceSessionById: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.accountSecurityWrite })
    .input(
      z.object({
        sessionId: DeviceSessionIdSchema,
        expectedUserId: ExpectedDeviceSessionAccountSchema,
      })
    )
    .mutation(async ({ ctx, input }) => {
      assertDeviceSessionAccount(ctx, input.expectedUserId);
      const revoked = await auditedRevokeOwnedDeviceSession(ctx, input.sessionId, 'user_revoked');
      // Only the call that revoked a live session reports it.
      if (revoked) {
        await scheduleSecurityNotice(
          ctx.user,
          {
            type: 'device_session_revoked',
            deviceSessionId: input.sessionId,
            revokedDevice: recognisedClientLabel(revoked.userAgent),
          },
          await currentSecurityNoticeRequest()
        );
      }
      return successResult({ revoked: revoked !== null });
    }),

  // Ends only the caller's own session, so every credential may sign itself out.
  revokeCurrentDeviceSession: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.accountSecurityWrite })
    .mutation(async ({ ctx }) => {
      // A browser session has no device session, so its call changes nothing
      // and records nothing.
      if (ctx.deviceSessionId) {
        await auditedRevokeOwnedDeviceSession(ctx, ctx.deviceSessionId, 'logout');
      }
      return successResult();
    }),

  getCreditBlocks: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(GetCreditBlocksInputSchema)
    .output(GetCreditBlocksOutputSchema)
    .query(async ({ ctx }) => {
      const now = new Date();

      const transactions = await db.query.credit_transactions.findMany({
        columns: {
          id: true,
          amount_microdollars: true,
          expiration_baseline_microdollars_used: true,
          consumed_microdollars: true,
          retired_microdollars: true,
          paid_credit_policy: true,
          credit_source: true,
          source_transaction_id: true,
          expiry_date: true,
          description: true,
          is_free: true,
          credit_category: true,
          original_transaction_id: true,
          created_at: true,
        } satisfies Record<keyof CreditTransactionForBlocks, true>,
        where: and(
          eq(credit_transactions.kilo_user_id, ctx.user.id),
          isNull(credit_transactions.organization_id)
        ),
      });

      const codingPlanNamesBySubscription = await getCodingPlanNamesBySubscription(
        ctx.user.id,
        transactions
      );

      const result = await getCreditBlocks(
        transactions,
        now,
        ctx.user,
        ctx.user.id,
        codingPlanNamesBySubscription
      );

      // Enrich KiloClaw deduction descriptions with instance names.
      const enrichedDeductions = await enrichDeductionsWithInstanceNames(
        ctx.user.id,
        result.deductions
      );

      return {
        ...result,
        deductions: enrichedDeductions,
        autoTopUpEnabled: ctx.user.auto_top_up_enabled,
      };
    }),

  getCreditDeductionHistory: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(CreditDeductionHistoryInputSchema)
    .output(CreditDeductionHistoryOutputSchema)
    .query(async ({ ctx, input }) => {
      const sourceGrant = alias(credit_transactions, 'source_grant');
      // An expiry row renders its source grant's date as the group's main date,
      // so paginate by that rendered date instead of the deduction's own
      // created_at. Otherwise a newer short-lived grant that expires early can
      // land on a later page than an older long-lived grant that expires later.
      const renderedDate = sql`coalesce(${sourceGrant.created_at}, ${credit_transactions.created_at})`;
      const cursorCondition = input.cursor
        ? sql`(${renderedDate}, ${credit_transactions.id}) < (${input.cursor.createdAt}::timestamptz, ${input.cursor.id}::uuid)`
        : undefined;
      const rows = await db
        .select({
          id: credit_transactions.id,
          created_at: credit_transactions.created_at,
          description: credit_transactions.description,
          credit_category: credit_transactions.credit_category,
          amount_microdollars: credit_transactions.amount_microdollars,
          original_transaction_id: credit_transactions.original_transaction_id,
          // Timestamps are read through the text conversion so the keyset
          // cursor keeps PostgreSQL's microsecond precision; the mapped
          // column above stays the display value the credit blocks return.
          cursor_created_at: sql<string>`to_char(${renderedDate} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
        })
        .from(credit_transactions)
        .leftJoin(
          sourceGrant,
          and(
            eq(sourceGrant.id, credit_transactions.original_transaction_id),
            eq(sourceGrant.kilo_user_id, credit_transactions.kilo_user_id),
            isNull(sourceGrant.organization_id),
            gt(sourceGrant.amount_microdollars, 0)
          )
        )
        .where(
          and(
            eq(credit_transactions.kilo_user_id, ctx.user.id),
            isNull(credit_transactions.organization_id),
            sql`${credit_transactions.amount_microdollars} < 0`,
            ...(cursorCondition ? [cursorCondition] : [])
          )
        )
        .orderBy(sql`${renderedDate} desc`, desc(credit_transactions.id))
        .limit(CREDIT_DEDUCTION_HISTORY_PAGE_SIZE + 1);

      const hasMore = rows.length > CREDIT_DEDUCTION_HISTORY_PAGE_SIZE;
      const pageRows = rows.slice(0, CREDIT_DEDUCTION_HISTORY_PAGE_SIZE);

      // Source grants are enriched only for the current page's rows. The owner
      // predicates keep a stray link from ever reading another account's grant.
      const sourceIds = new Set<string>();
      for (const row of pageRows) {
        if (row.original_transaction_id) sourceIds.add(row.original_transaction_id);
      }
      const sourceById = new Map<
        string,
        {
          id: string;
          created_at: string;
          description: string | null;
          credit_category: string | null;
          amount_microdollars: number;
          is_free: boolean;
          credit_source: string | null;
        }
      >();
      const [sourceRows, codingPlanNamesBySubscription, instanceNamesByLookupKey] =
        await Promise.all([
          sourceIds.size > 0
            ? db
                .select({
                  id: credit_transactions.id,
                  created_at: credit_transactions.created_at,
                  description: credit_transactions.description,
                  credit_category: credit_transactions.credit_category,
                  amount_microdollars: credit_transactions.amount_microdollars,
                  is_free: credit_transactions.is_free,
                  credit_source: credit_transactions.credit_source,
                })
                .from(credit_transactions)
                .where(
                  and(
                    eq(credit_transactions.kilo_user_id, ctx.user.id),
                    isNull(credit_transactions.organization_id),
                    inArray(credit_transactions.id, [...sourceIds])
                  )
                )
            : Promise.resolve([]),
          getCodingPlanNamesBySubscription(ctx.user.id, pageRows),
          getInstanceNamesByLookupKey(ctx.user.id, pageRows),
        ]);
      for (const row of sourceRows) sourceById.set(row.id, row);
      const lookupPromoCategory =
        sourceById.size > 0 ? createPromoCreditCategoryDisplayLookup() : undefined;

      const rawDeductions: RawDeduction[] = await Promise.all(
        pageRows.map(async tx => {
          const source = tx.original_transaction_id
            ? sourceById.get(tx.original_transaction_id)
            : undefined;
          const expiry: RawDeduction['expiry'] =
            tx.credit_category === 'credits_expired' || tx.credit_category === 'orb_credit_expired'
              ? 'expired'
              : tx.credit_category === 'orb_credit_voided'
                ? 'voided'
                : null;
          const { reason, planName } = deductionOf(
            tx.credit_category,
            codingPlanNamesBySubscription
          );
          return {
            id: tx.id,
            date: tx.created_at,
            description: tx.description ?? tx.credit_category ?? 'Credit deduction',
            credit_category: tx.credit_category,
            amount_mUsd: tx.amount_microdollars,
            expiry,
            reason,
            planName,
            purchase:
              source && source.amount_microdollars > 0
                ? {
                    id: source.id,
                    date: source.created_at,
                    description: source.description ?? source.credit_category ?? 'Credit grant',
                    amount_mUsd: source.amount_microdollars,
                    is_free: source.is_free,
                    credit_source: source.credit_source ?? null,
                    kind: await creditGrantReasonOf(
                      source.credit_category ?? null,
                      lookupPromoCategory
                    ),
                  }
                : null,
          };
        })
      );

      const deductions = rawDeductions.map(d => {
        let description = d.description;
        if (d.credit_category?.startsWith('kiloclaw-')) {
          const instanceId = parseInstanceIdFromCategory(d.credit_category);
          let instanceName: string | null = null;
          if (instanceId) {
            instanceName = instanceNamesByLookupKey.get(instanceId) ?? null;
          } else {
            const settlementMatch = d.credit_category.match(/^kiloclaw-settlement:([^:]+):/);
            if (settlementMatch) {
              instanceName = instanceNamesByLookupKey.get(`stripe:${settlementMatch[1]}`) ?? null;
            }
          }
          description = formatKiloClawDeductionDescription(description, instanceName);
        }
        return {
          id: d.id,
          date: d.date,
          description,
          amount_mUsd: d.amount_mUsd,
          kind: getDeductionKind(d.credit_category),
          expiry: d.expiry,
          reason: d.reason,
          planName: d.planName,
          purchase: d.purchase,
        };
      });
      const lastRow = pageRows.at(-1);
      return {
        deductions,
        hasMore,
        nextCursor:
          hasMore && lastRow ? { createdAt: lastRow.cursor_created_at, id: lastRow.id } : null,
      };
    }),

  getCreditSummary: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(GetCreditSummaryInputSchema)
    .output(GetCreditSummaryOutputSchema)
    .query(async ({ ctx }) => {
      const now = new Date();
      // Reading the summary is a balance read, so it lazily expires due
      // personal credits just like getBalanceForUser; otherwise the balance
      // would include expired credits until the cron processes the user.
      const { microdollars_used, total_microdollars_acquired, next_credit_expiration_at } =
        await getBalanceForUser(ctx.user, { now });
      const user = {
        ...ctx.user,
        microdollars_used,
        total_microdollars_acquired,
        next_credit_expiration_at,
      };
      const [transactions, paidPurchases] = await Promise.all([
        loadOpenExpiringCreditTransactions({
          type: 'user',
          id: user.id,
        }),
        db
          .select({ id: credit_transactions.id })
          .from(credit_transactions)
          .where(
            and(
              eq(credit_transactions.kilo_user_id, ctx.user.id),
              isNull(credit_transactions.organization_id),
              gt(credit_transactions.amount_microdollars, 0),
              or(
                eq(credit_transactions.is_free, false),
                isNotNull(credit_transactions.paid_credit_policy)
              ),
              or(
                isNull(credit_transactions.paid_credit_policy),
                ne(credit_transactions.paid_credit_policy, 'settlement')
              ),
              isNull(credit_transactions.source_transaction_id)
            )
          )
          // Same first-purchase predicate as getCreditBlocks, answered by a
          // single existence row on the positive-expiry partial index.
          .limit(1),
      ]);
      return {
        totalBalance_mUsd: user.total_microdollars_acquired - user.microdollars_used,
        expiringCreditGroups: computeExpiringCreditGroups(transactions, user, now),
        isFirstPurchase: paidPurchases.length === 0,
      };
    }),

  // The positive free rows a purchase history cannot list: its predicate
  // requires `is_free = false`, so a balance funded by a welcome grant or a
  // referral bonus has a row here instead.
  getCreditGrantHistory: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(z.object({}))
    .output(CreditGrantHistoryOutputSchema)
    .query(async ({ ctx }) => {
      const rows = await db
        .select({
          id: credit_transactions.id,
          date: credit_transactions.created_at,
          amount_mUsd: credit_transactions.amount_microdollars,
          creditCategory: credit_transactions.credit_category,
          expiryDate: credit_transactions.expiry_date,
        })
        .from(credit_transactions)
        .where(
          and(
            eq(credit_transactions.kilo_user_id, ctx.user.id),
            isNull(credit_transactions.organization_id),
            gt(credit_transactions.amount_microdollars, 0),
            eq(credit_transactions.is_free, true),
            isNull(credit_transactions.source_transaction_id)
          )
        )
        .orderBy(desc(credit_transactions.created_at), desc(credit_transactions.id))
        // One newest page, so the payload does not grow with the account's age.
        .limit(CREDIT_GRANT_HISTORY_LIMIT + 1);

      const hasMore = rows.length > CREDIT_GRANT_HISTORY_LIMIT;
      const lookupPromoCategory = createPromoCreditCategoryDisplayLookup();
      const grants = await Promise.all(
        rows.slice(0, CREDIT_GRANT_HISTORY_LIMIT).map(async row => ({
          id: row.id,
          date: new Date(row.date).toISOString(),
          amount_mUsd: row.amount_mUsd,
          kind: await creditGrantReasonOf(row.creditCategory, lookupPromoCategory),
          expiryDate: row.expiryDate ? new Date(row.expiryDate).toISOString() : null,
        }))
      );
      return { grants, hasMore };
    }),

  getCreditPurchaseHistory: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(CreditPurchaseHistoryInputSchema)
    .output(CreditPurchaseHistoryOutputSchema)
    .query(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId, ORGANIZATION_BILLING_ROLES);
      }
      const transactions = await db
        .select({
          id: credit_transactions.id,
          date: credit_transactions.created_at,
          description: credit_transactions.description,
          amount_mUsd: credit_transactions.amount_microdollars,
          expiryDate: credit_transactions.expiry_date,
          creditSource: credit_transactions.credit_source,
        })
        .from(credit_transactions)
        .where(getTopUpConditions(ctx.user.id, input.organizationId))
        .orderBy(desc(credit_transactions.created_at), desc(credit_transactions.id))
        .limit(CREDIT_PURCHASE_HISTORY_PAGE_SIZE + 1)
        .offset(input.cursor);

      const hasMore = transactions.length > CREDIT_PURCHASE_HISTORY_PAGE_SIZE;
      const entries = transactions.slice(0, CREDIT_PURCHASE_HISTORY_PAGE_SIZE).map(transaction => {
        const kind: CreditPurchaseKind =
          transaction.description === AUTO_TOP_UP_DESCRIPTION ? 'auto_top_up' : 'purchase';
        return {
          id: transaction.id,
          date: new Date(transaction.date).toISOString(),
          kind,
          amount_mUsd: transaction.amount_mUsd,
          expiryDate: transaction.expiryDate
            ? new Date(transaction.expiryDate).toISOString()
            : null,
          creditSource: transaction.creditSource,
        };
      });

      return {
        entries,
        nextCursor: hasMore ? input.cursor + CREDIT_PURCHASE_HISTORY_PAGE_SIZE : null,
        previousCursor:
          input.cursor > 0 ? Math.max(0, input.cursor - CREDIT_PURCHASE_HISTORY_PAGE_SIZE) : null,
      };
    }),

  getCreditPurchaseConfirmation: baseProcedure
    .input(CreditPurchaseTransactionInputSchema)
    .output(CreditPurchaseConfirmationOutputSchema)
    .query(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId, ORGANIZATION_BILLING_ROLES);
      }
      const transaction = await db.query.credit_transactions.findFirst({
        where: and(
          getTopUpConditions(ctx.user.id, input.organizationId),
          eq(credit_transactions.id, input.transactionId)
        ),
        columns: {
          id: true,
          amount_microdollars: true,
          created_at: true,
          expiry_date: true,
        },
      });

      if (!transaction) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Credit purchase not found' });
      }

      return {
        transactionId: transaction.id,
        amount_mUsd: transaction.amount_microdollars,
        purchasedAt: new Date(transaction.created_at).toISOString(),
        expiryDate: transaction.expiry_date
          ? new Date(transaction.expiry_date).toISOString()
          : null,
      };
    }),

  getCreditPurchaseReceipt: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(CreditPurchaseTransactionInputSchema)
    .output(CreditPurchaseReceiptOutputSchema)
    .mutation(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId, ORGANIZATION_BILLING_ROLES);
      }
      const transaction = await db.query.credit_transactions.findFirst({
        where: and(
          getTopUpConditions(ctx.user.id, input.organizationId),
          eq(credit_transactions.id, input.transactionId)
        ),
        columns: { stripe_payment_id: true },
      });

      if (!transaction?.stripe_payment_id) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Credit purchase not found' });
      }

      const url = await resolveStripeReceiptUrl(transaction.stripe_payment_id, {
        skipInAutomatedTest: true,
      });
      return { url };
    }),

  /**
   * The personal counterpart of `organizations.invoicesPage`: the same
   * cursor-paginated Stripe invoice page the web `/invoices` page reads, scoped
   * to the caller's own customer instead of an organization's.
   */
  invoicesPage: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.billingRead })
    .input(PersonalInvoicesPageInputSchema)
    .query(async ({ ctx, input }) => {
      const stripeCustomerId = ctx.user.stripe_customer_id;
      if (!stripeCustomerId) {
        // A person with no Stripe customer has never been billed, so the page
        // is empty; a read never creates a customer.
        return { entries: [], hasMore: false, nextCursor: null };
      }
      const threshold = getDateThreshold(input.period);
      return await getStripeInvoicesPage(
        stripeCustomerId,
        threshold ? new Date(threshold) : null,
        input.cursor
      );
    }),

  getBalance: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.profileRead })
    .output(z.object({ balance: z.number(), isDepleted: z.boolean() }))
    .query(async ({ ctx }) => {
      const { balance } = await getBalanceForUser(ctx.user);
      return { balance, isDepleted: balance <= 0 };
    }),

  getContextBalance: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.profileRead })
    .input(z.object({ organizationId: z.string().uuid().optional() }))
    .output(z.object({ balance: z.number(), isDepleted: z.boolean() }))
    .query(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const { balance } = await getBalanceAndOrgSettings(input.organizationId, ctx.user);
      return { balance, isDepleted: balance <= 0 };
    }),

  toggleAutoTopUp: personalProcedure
    .input(
      z.object({
        currentEnabled: z.boolean(),
        amountCents: AutoTopUpAmountCentsSchema.optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (input.currentEnabled) {
        // Disabling auto-top-up
        await db
          .update(kilocode_users)
          .set({ auto_top_up_enabled: false })
          .where(eq(kilocode_users.id, ctx.user.id));
        return { enabled: false } as const;
      } else {
        // Enabling auto-top-up: lock the owner before the config row, then lock
        // the config row so re-enabling cannot clear an active in-flight attempt
        // lock and permit duplicate charges. Account deletion uses the same order.
        const hasPaymentMethod = await db.transaction(async tx => {
          await tx
            .select({ id: kilocode_users.id })
            .from(kilocode_users)
            .where(eq(kilocode_users.id, ctx.user.id))
            .for('no key update')
            .limit(1);

          const [config] = await tx
            .select()
            .from(auto_top_up_configs)
            .where(eq(auto_top_up_configs.owned_by_user_id, ctx.user.id))
            .for('update')
            .limit(1);

          if (!config?.stripe_payment_method_id) {
            return false;
          }

          await tx
            .update(kilocode_users)
            .set({ auto_top_up_enabled: true })
            .where(eq(kilocode_users.id, ctx.user.id));
          await tx
            .update(auto_top_up_configs)
            .set({
              disabled_reason: null,
              // Never clear an unexpired in-flight lock; only clear a stale lock
              // past AUTO_TOP_UP_ATTEMPT_LOCK_TIMEOUT_SECONDS.
              attempt_started_at: sql`CASE
                WHEN ${auto_top_up_configs.attempt_started_at} IS NOT NULL
                  AND ${auto_top_up_configs.attempt_started_at} < NOW() - INTERVAL '${sql.raw(String(AUTO_TOP_UP_ATTEMPT_LOCK_TIMEOUT_SECONDS))} second'
                THEN NULL
                ELSE ${auto_top_up_configs.attempt_started_at}
              END`,
              ...(input.amountCents != null ? { amount_cents: input.amountCents } : {}),
            })
            .where(eq(auto_top_up_configs.id, config.id));

          return true;
        });

        if (hasPaymentMethod) {
          return { enabled: true } as const;
        } else {
          const amountCents = input.amountCents ?? DEFAULT_AUTO_TOP_UP_AMOUNT_CENTS;
          await assertChargeAllowed({
            userId: ctx.user.id,
            flow: 'auto_topup',
            ip: ctx.ip,
            ja4: ja4FromHeaders(ctx.headersList),
          });
          await reportChargeAttempted({
            flow: 'auto_topup',
            userId: ctx.user.id,
            amountCents,
            accountCreatedAt: ctx.user.created_at,
            accountUsedMicrodollars: ctx.user.microdollars_used,
            ip: ctx.ip,
            ipCountry: ipCountryFromHeaders(ctx.headersList),
            ja4: ja4FromHeaders(ctx.headersList),
          });
          const redirectUrl = await createAutoTopUpSetupCheckoutSession(
            ctx.user.id,
            ctx.user.stripe_customer_id,
            amountCents
          );

          if (!redirectUrl) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to create checkout session',
            });
          }

          return { enabled: false, redirectUrl } as const;
        }
      }
    }),

  changeAutoTopUpPaymentMethod: personalProcedure
    .input(z.object({ amountCents: AutoTopUpAmountCentsSchema.optional() }).optional())
    .mutation(async ({ ctx, input }) => {
      const amountCents = input?.amountCents ?? DEFAULT_AUTO_TOP_UP_AMOUNT_CENTS;
      await assertChargeAllowed({
        userId: ctx.user.id,
        flow: 'auto_topup',
        ip: ctx.ip,
        ja4: ja4FromHeaders(ctx.headersList),
      });
      await reportChargeAttempted({
        flow: 'auto_topup',
        userId: ctx.user.id,
        amountCents,
        accountCreatedAt: ctx.user.created_at,
        accountUsedMicrodollars: ctx.user.microdollars_used,
        ip: ctx.ip,
        ipCountry: ipCountryFromHeaders(ctx.headersList),
        ja4: ja4FromHeaders(ctx.headersList),
      });
      const redirectUrl = await createAutoTopUpSetupCheckoutSession(
        ctx.user.id,
        ctx.user.stripe_customer_id,
        amountCents
      );

      if (!redirectUrl) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to create checkout session',
        });
      }

      return { redirectUrl };
    }),

  getAutoTopUpPaymentMethod: personalProcedure.query(async ({ ctx }) => {
    const config = await db.query.auto_top_up_configs.findFirst({
      columns: { stripe_payment_method_id: true, amount_cents: true },
      where: eq(auto_top_up_configs.owned_by_user_id, ctx.user.id),
    });
    const paymentMethod = await retrievePaymentMethodInfo(config?.stripe_payment_method_id);
    const amountCents =
      (config?.amount_cents as AutoTopUpAmountCents) ?? DEFAULT_AUTO_TOP_UP_AMOUNT_CENTS;
    return {
      enabled: ctx.user.auto_top_up_enabled,
      amountCents,
      paymentMethod,
    };
  }),

  updateAutoTopUpAmount: personalProcedure
    .input(z.object({ amountCents: AutoTopUpAmountCentsSchema }))
    .mutation(async ({ ctx, input }) => {
      await db
        .update(auto_top_up_configs)
        .set({ amount_cents: input.amountCents })
        .where(eq(auto_top_up_configs.owned_by_user_id, ctx.user.id));
      return successResult();
    }),

  removeAutoTopUpPaymentMethod: personalProcedure.mutation(async ({ ctx }) => {
    const config = await db.query.auto_top_up_configs.findFirst({
      columns: { stripe_payment_method_id: true },
      where: eq(auto_top_up_configs.owned_by_user_id, ctx.user.id),
    });
    await db
      .delete(auto_top_up_configs)
      .where(eq(auto_top_up_configs.owned_by_user_id, ctx.user.id));
    await db
      .update(kilocode_users)
      .set({ auto_top_up_enabled: false })
      .where(eq(kilocode_users.id, ctx.user.id));
    if (config?.stripe_payment_method_id) {
      invalidatePaymentMethodInfoCache(config.stripe_payment_method_id);
    }
    return successResult();
  }),

  markWelcomeFormCompleted: personalProcedure.mutation(async ({ ctx }) => {
    await db
      .update(kilocode_users)
      .set({ completed_welcome_form: true })
      .where(eq(kilocode_users.id, ctx.user.id));
    return successResult();
  }),

  submitCustomerSource: personalProcedure
    .input(z.object({ source: z.string().trim().min(1).max(1000) }))
    .mutation(async ({ ctx, input }) => {
      await db
        .update(kilocode_users)
        .set({ customer_source: input.source })
        .where(eq(kilocode_users.id, ctx.user.id));
      return successResult();
    }),

  skipCustomerSource: personalProcedure.mutation(async ({ ctx }) => {
    await db
      .update(kilocode_users)
      .set({ customer_source: '' })
      .where(and(eq(kilocode_users.id, ctx.user.id), isNull(kilocode_users.customer_source)));
    return successResult();
  }),

  updateProfile: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.profileWrite })
    .input(
      z.object({
        display_name: z
          .string()
          .trim()
          .min(1, 'Display name is required')
          .max(
            MAX_SELF_SERVE_DISPLAY_NAME_LENGTH,
            `Display name must be ${MAX_SELF_SERVE_DISPLAY_NAME_LENGTH} characters or fewer`
          )
          .superRefine((val, ctx) => {
            const result = validateEditableDisplayName(val);
            if (!result.ok) {
              ctx.addIssue({ code: z.ZodIssueCode.custom, message: result.error });
            }
          })
          .optional(),
        linkedin_url: z
          .string()
          .url()
          .refine(val => /^https?:\/\//i.test(val), {
            message: 'URL must use http or https',
          })
          .nullable()
          .optional(),
        github_url: z
          .string()
          .url()
          .refine(val => /^https?:\/\//i.test(val), {
            message: 'URL must use http or https',
          })
          .nullable()
          .optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const updates: Partial<typeof kilocode_users.$inferInsert> = {};
      if (input.display_name !== undefined) {
        updates.google_user_name = input.display_name;
        updates.display_name_edited_at = new Date().toISOString();
      }
      if (input.linkedin_url !== undefined) updates.linkedin_url = input.linkedin_url;
      if (input.github_url !== undefined) updates.github_url = input.github_url;

      if (Object.keys(updates).length === 0) {
        const [current] = await db
          .select({
            display_name: kilocode_users.google_user_name,
            linkedin_url: kilocode_users.linkedin_url,
            github_url: kilocode_users.github_url,
          })
          .from(kilocode_users)
          .where(eq(kilocode_users.id, ctx.user.id));

        return successResult({
          display_name: current?.display_name ?? '',
          linkedin_url: current?.linkedin_url ?? null,
          github_url: current?.github_url ?? null,
        });
      }

      const [updated] = await db
        .update(kilocode_users)
        .set(updates)
        .where(eq(kilocode_users.id, ctx.user.id))
        .returning({
          display_name: kilocode_users.google_user_name,
          linkedin_url: kilocode_users.linkedin_url,
          github_url: kilocode_users.github_url,
        });

      return successResult({
        display_name: updated?.display_name ?? '',
        linkedin_url: updated?.linkedin_url ?? null,
        github_url: updated?.github_url ?? null,
      });
    }),

  uploadAvatar: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.profileWrite })
    .input(
      z.object({
        data_base64: z.string().min(1).max(MAX_AVATAR_BASE64_LENGTH),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (await isAvatarUploadRateLimited(ctx.user.id)) {
        throw new TRPCError({
          code: 'TOO_MANY_REQUESTS',
          message: 'Too many avatar uploads. Please wait before trying again.',
        });
      }

      const validated = validateAvatarUpload(input.data_base64);
      if (!validated.ok) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: validated.error,
        });
      }

      const imageUrl = await db.transaction(async tx => {
        const [userRow] = await tx
          .select({
            id: kilocode_users.id,
            blocked_at: kilocode_users.blocked_at,
            blocked_reason: kilocode_users.blocked_reason,
          })
          .from(kilocode_users)
          .where(eq(kilocode_users.id, ctx.user.id))
          .for('update');

        if (!userRow || isBlockedAccount(userRow)) {
          throw new TRPCError({ code: 'FORBIDDEN' });
        }

        await tx.delete(user_avatars).where(eq(user_avatars.user_id, ctx.user.id));

        const [inserted] = await tx
          .insert(user_avatars)
          .values({
            user_id: ctx.user.id,
            content_type: validated.value.contentType,
            data_base64: validated.value.dataBase64,
            size_bytes: validated.value.sizeBytes,
          })
          .returning({ id: user_avatars.id });

        if (!inserted) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to store avatar image.',
          });
        }

        const publicUrl = buildManagedAvatarUrl(inserted.id);

        await tx
          .update(kilocode_users)
          .set({
            google_user_image_url: publicUrl,
            avatar_edited_at: new Date().toISOString(),
          })
          .where(eq(kilocode_users.id, ctx.user.id));

        return publicUrl;
      });

      return successResult({ image_url: imageUrl });
    }),

  removeAvatar: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.profileWrite })
    .mutation(async ({ ctx }) => {
      await db.transaction(async tx => {
        const [userRow] = await tx
          .select({
            id: kilocode_users.id,
            blocked_at: kilocode_users.blocked_at,
            blocked_reason: kilocode_users.blocked_reason,
          })
          .from(kilocode_users)
          .where(eq(kilocode_users.id, ctx.user.id))
          .for('update');

        if (!userRow || isBlockedAccount(userRow)) {
          throw new TRPCError({ code: 'FORBIDDEN' });
        }

        await tx.delete(user_avatars).where(eq(user_avatars.user_id, ctx.user.id));
        await tx
          .update(kilocode_users)
          .set({
            google_user_image_url: '',
            avatar_edited_at: new Date().toISOString(),
          })
          .where(eq(kilocode_users.id, ctx.user.id));
      });

      return successResult({ image_url: null });
    }),

  getDiscordGuildStatus: personalProcedure.query(async ({ ctx }) => {
    const discordProvider = await db.query.user_auth_provider.findFirst({
      where: and(
        eq(user_auth_provider.kilo_user_id, ctx.user.id),
        eq(user_auth_provider.provider, 'discord')
      ),
    });

    const user = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, ctx.user.id),
      columns: {
        discord_server_membership_verified_at: true,
      },
    });

    return successResult({
      linked: !!discordProvider,
      discord_avatar_url: discordProvider?.avatar_url ?? null,
      discord_display_name: discordProvider?.display_name ?? null,
      discord_server_membership_verified_at: user?.discord_server_membership_verified_at ?? null,
    });
  }),

  verifyDiscordGuildMembership: personalProcedure.mutation(async ({ ctx }) => {
    const discordProvider = await db.query.user_auth_provider.findFirst({
      where: and(
        eq(user_auth_provider.kilo_user_id, ctx.user.id),
        eq(user_auth_provider.provider, 'discord')
      ),
    });

    if (!discordProvider) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'No Discord account linked. Please connect your Discord account first.',
      });
    }

    let isMember: boolean;
    try {
      isMember = await checkDiscordGuildMembership(discordProvider.provider_account_id);
    } catch (error) {
      captureException(error);
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to verify Discord guild membership. Please try again later.',
      });
    }

    await db
      .update(kilocode_users)
      .set({
        discord_server_membership_verified_at: isMember ? new Date().toISOString() : null,
      })
      .where(eq(kilocode_users.id, ctx.user.id));

    return successResult({ is_member: isMember });
  }),

  requestAccountDeletionChallenge: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.accountSecurityWrite })
    .output(z.object({ challengeId: z.uuid(), devCode: z.string().optional() }))
    .mutation(async ({ ctx }) => {
      const userEmail = ctx.user.google_user_email;
      const userId = ctx.user.id;
      await assertSelfServiceAccountDeletionAllowed(userId);

      const lastRequested = ctx.user.account_deletion_requested_at;
      if (
        lastRequested &&
        Date.now() - new Date(lastRequested).getTime() < ACCOUNT_DELETION_COOLDOWN_MS
      ) {
        throw new TRPCError({
          code: 'TOO_MANY_REQUESTS',
          message: 'Account deletion already requested. Please wait before trying again.',
        });
      }

      const { code, challengeId } = await createSignInCode(userEmail, {
        purpose: MAGIC_LINK_TOKEN_PURPOSE.accountDeletion,
      });
      const sendResult = await sendSignInCodeEmail(userEmail, code);
      const includeDevCode = process.env.NODE_ENV !== 'production';

      if (sendResult.sent) {
        await db
          .update(kilocode_users)
          .set({ account_deletion_requested_at: new Date().toISOString() })
          .where(eq(kilocode_users.id, userId));
        return includeDevCode ? { challengeId, devCode: code } : { challengeId };
      }

      if (sendResult.reason === 'provider_not_configured') {
        // Local/dev has no mail provider. Keep the code row so the caller can
        // still complete the flow with the returned dev code. In production,
        // treat this like any other send failure: discard the code and fail so
        // the user is not left stuck with a cooldown and no code.
        if (!includeDevCode) {
          await deleteSignInCode(userEmail, code, MAGIC_LINK_TOKEN_PURPOSE.accountDeletion);
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to send confirmation code. Please try again.',
          });
        }
        await db
          .update(kilocode_users)
          .set({ account_deletion_requested_at: new Date().toISOString() })
          .where(eq(kilocode_users.id, userId));
        return { challengeId, devCode: code };
      }

      // Discard the code and leave the stamp untouched so a retry / resend
      // stays available.
      await deleteSignInCode(userEmail, code, MAGIC_LINK_TOKEN_PURPOSE.accountDeletion);
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to send confirmation code. Please try again.',
      });
    }),

  requestAccountDeletion: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.accountSecurityWrite })
    .input(z.object({ challengeId: z.uuid(), code: z.string().min(1) }).optional())
    .mutation(async ({ ctx, input }) => {
      const userEmail = ctx.user.google_user_email;
      const userId = ctx.user.id;
      await assertSelfServiceAccountDeletionAllowed(userId);

      // TODO: remove this branch, and make the input required again, once no
      // shipped client calls this without a challenge. Builds already in the
      // stores send no input and a required input answers them with a 400, so
      // they keep the old support-ticket flow: it emails the user and support
      // and deletes nothing, which is what those builds tell the user happened.
      // Drop it when the mobile release that sends { challengeId, code } has
      // rolled out and input-less traffic in Axiom reaches zero.
      if (!input) {
        const lastRequested = ctx.user.account_deletion_requested_at;
        if (
          lastRequested &&
          Date.now() - new Date(lastRequested).getTime() < ACCOUNT_DELETION_COOLDOWN_MS
        ) {
          throw new TRPCError({
            code: 'TOO_MANY_REQUESTS',
            message: 'Account deletion already requested. Please wait before trying again.',
          });
        }

        await Promise.all([
          sendAccountDeletionConfirmationEmail(userEmail),
          sendAccountDeletionSupportNotification(userEmail, userId),
        ]);

        await db
          .update(kilocode_users)
          .set({ account_deletion_requested_at: new Date().toISOString() })
          .where(eq(kilocode_users.id, userId));

        return successResult();
      }

      try {
        await assertUserCanBeSoftDeleted(userId);
      } catch (error) {
        if (error instanceof SoftDeletePreconditionError) {
          throw new TRPCError({ code: 'PRECONDITION_FAILED', message: error.message });
        }
        throw error;
      }

      // ponytail: remove legacy 'sign_in_code' fallback in the contract PR once
      // this expand deploy is at 100% and in-flight 10-minute codes have drained.
      const deletionCodePurpose =
        (await findEmailCodeChallengePurpose(userEmail, input.challengeId, [
          MAGIC_LINK_TOKEN_PURPOSE.accountDeletion,
          MAGIC_LINK_TOKEN_PURPOSE.signInCode,
        ])) ?? MAGIC_LINK_TOKEN_PURPOSE.accountDeletion;
      const reserveResult = await reserveSignInCode(
        userEmail,
        input.code,
        input.challengeId,
        deletionCodePurpose
      );
      if (reserveResult === 'invalid') {
        throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Invalid confirmation code' });
      }
      if (reserveResult === 'too_many_attempts') {
        throw new TRPCError({
          code: 'TOO_MANY_REQUESTS',
          message: 'Too many attempts. Please request a new confirmation code.',
        });
      }
      if (reserveResult === 'in_progress') {
        throw new TRPCError({
          code: 'TOO_MANY_REQUESTS',
          message: 'Confirmation code is already being verified. Please wait.',
        });
      }

      // The code is consumed only after removal succeeds. Burning it first
      // stranded the caller: a failed removal left no usable code and the
      // 1 h request cooldown blocked a new one.
      try {
        await performGdprRemoval(userId, {
          destroyReason: 'admin_request',
          actor: {
            id: userId,
            email: userEmail,
            name: ctx.user.google_user_name,
          },
        });
      } catch (error) {
        await releaseSignInCode(userEmail, input.code, input.challengeId, deletionCodePurpose);
        // A precondition race inside performGdprRemoval (re-asserted there) maps
        // to the same PRECONDITION_FAILED surface.
        if (error instanceof SoftDeletePreconditionError) {
          throw new TRPCError({ code: 'PRECONDITION_FAILED', message: error.message });
        }
        throw error;
      }

      await consumeSignInCode(userEmail, input.code, input.challengeId, deletionCodePurpose);

      return { status: 'deleted' as const };
    }),

  // ─── Push Notification Tokens ──────────────────────────────────────

  registerPushToken: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.deliveryManage })
    .input(
      z.object({
        token: deliveryTokenField,
        platform: z.enum(['ios', 'android']),
        appVersion: z.string().max(64).optional(),
        // Old clients omit `locale`; null means English. Remove the optional
        // field when every supported mobile version sends `locale`.
        locale: z.string().min(1).max(32).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      refuseDelegatedPushAccess(ctx);
      // A token belongs to the account that registered it. A device that
      // switches accounts releases the token with unregisterPushToken first. A
      // UTS delivery grant may also take over a token whose other row was
      // written by a grant UTS no longer answers live (that account signed out
      // of this device), decided inside the token lock below; a legacy bearer
      // never takes over another account's push token.
      const utsSid = deliveryGrantSid(ctx);
      const registered = await withVerifiedForeignTakeover(
        {
          utsSid,
          what: 'Push token',
          lock: tx => lockPushToken(tx, input.token),
          readForeign: tx =>
            tx
              .select({
                id: user_push_tokens.id,
                userId: user_push_tokens.user_id,
                utsSid: user_push_tokens.uts_sid,
                updatedAt: user_push_tokens.updated_at,
              })
              .from(user_push_tokens)
              .where(
                and(
                  eq(user_push_tokens.token, input.token),
                  ne(user_push_tokens.user_id, ctx.user.id)
                )
              ),
        },
        async (tx, ended) => {
          const written = await tx
            .insert(user_push_tokens)
            .values({
              user_id: ctx.user.id,
              token: input.token,
              platform: input.platform,
              app_version: input.appVersion ?? null,
              locale: input.locale ?? null,
              uts_sid: utsSid,
            })
            .onConflictDoUpdate({
              target: [user_push_tokens.token],
              set: {
                user_id: ctx.user.id,
                platform: input.platform,
                app_version: input.appVersion ?? null,
                locale: input.locale ?? null,
                uts_sid: utsSid,
                updated_at: sql`now()`,
              },
              setWhere: or(
                eq(user_push_tokens.user_id, ctx.user.id),
                ...ended.map(row =>
                  and(
                    eq(user_push_tokens.id, row.id),
                    eq(user_push_tokens.user_id, row.userId),
                    eq(user_push_tokens.updated_at, row.updatedAt),
                    row.utsSid === null
                      ? isNull(user_push_tokens.uts_sid)
                      : eq(user_push_tokens.uts_sid, row.utsSid)
                  )
                )
              ),
            })
            .returning({
              id: user_push_tokens.id,
              updatedAt: pushRegistrationVersionSql,
            });
          // A row another registration holds is skipped, so two registrations never wait on each
          // other here; the next registration removes it.
          await tx
            .delete(user_push_tokens)
            .where(
              inArray(
                user_push_tokens.id,
                tx
                  .select({ id: user_push_tokens.id })
                  .from(user_push_tokens)
                  .where(eq(user_push_tokens.user_id, ctx.user.id))
                  .orderBy(desc(user_push_tokens.updated_at), desc(user_push_tokens.id))
                  .offset(MAX_PUSH_TOKENS_PER_USER)
                  .for('update', { skipLocked: true })
              )
            );
          return written;
        }
      );

      const [registration] = registered;
      if (registration === undefined) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'Push token is registered to another account.',
        });
      }

      return { success: true, registration };
    }),

  unregisterPushToken: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.deliveryManage })
    .input(
      z.union([
        z.object({ token: deliveryTokenField }),
        z.object({ registration: registrationVersion }),
      ])
    )
    .mutation(async ({ ctx, input }) => {
      refuseDelegatedPushAccess(ctx);
      if (!('registration' in input) && ctx.userBearerFamily === 'uts') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'A UTS delivery grant retires the registration version it observed.',
        });
      }
      if ('registration' in input) {
        const removed = await db
          .delete(user_push_tokens)
          .where(
            and(
              eq(user_push_tokens.user_id, ctx.user.id),
              eq(user_push_tokens.id, input.registration.id),
              pushRegistrationVersionMatchesSql(input.registration.updatedAt)
            )
          )
          .returning({ id: user_push_tokens.id });
        const pending =
          removed.length === 0
            ? await db
                .select({ id: user_push_tokens.id })
                .from(user_push_tokens)
                .where(
                  and(
                    eq(user_push_tokens.user_id, ctx.user.id),
                    eq(user_push_tokens.id, input.registration.id)
                  )
                )
            : [];
        return {
          success: pending.length === 0,
          pendingRegistrationIds: pending.map(row => row.id),
        };
      }
      await db
        .delete(user_push_tokens)
        .where(
          and(eq(user_push_tokens.user_id, ctx.user.id), eq(user_push_tokens.token, input.token))
        );
      return { success: true };
    }),

  // Activity tokens for glanceable surfaces (Live Activity / push-to-start /
  // Android ongoing / followed session cards). Upsert on (token, session) so a
  // re-registration replaces the row instead of failing the unique key, and
  // retire the scope's previous live `ios_activity` row in the same
  // transaction so one scope never has two live cards. An Android device
  // registers its one Expo push token once per followed session.

  registerActivityToken: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.deliveryManage })
    .input(
      z
        .object({
          token: deliveryTokenField,
          kind: z.enum([
            'ios_push_to_start',
            'ios_activity',
            'ios_session_activity',
            'android_ongoing',
            'android_session_ongoing',
          ]),
          platform: z.enum(['ios', 'android']),
          organizationId: z.string().min(1).max(64).nullable(),
          /** The followed session; required for a session kind, rejected for every other kind. */
          sessionId: z.string().min(1).max(STORED_SESSION_ID_MAX_LENGTH).optional(),
        })
        .refine(input => isSessionTokenKind(input.kind) === (input.sessionId !== undefined), {
          message: 'sessionId is required for a session card and rejected for every other kind',
          path: ['sessionId'],
        })
    )
    .mutation(async ({ ctx, input }) => {
      refuseDelegatedPushAccess(ctx);
      assertSignedOrganizationScope(ctx, input.organizationId ?? undefined);
      const iosActivity = isIosActivityTokenKind(input.kind);
      if (iosActivity && !isApnsDeviceToken(input.token)) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid APNs device token' });
      }
      const token = canonicalizeApnsDeviceToken(input.token);
      const sessionId = isSessionTokenKind(input.kind) ? (input.sessionId ?? null) : null;
      if (sessionId !== null) {
        const platform = input.kind === 'ios_session_activity' ? 'ios' : 'android';
        if (input.platform !== platform) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `A ${input.kind} token is ${platform} only`,
          });
        }
        // A session card shows the session title on the Lock Screen, so the
        // caller must own the session in the scope the card counts against.
        if (input.organizationId !== null) {
          await ensureOrganizationAccess(ctx, input.organizationId);
        }
        const [session] = await db
          .select({ sessionId: cli_sessions_v2.session_id })
          .from(cli_sessions_v2)
          .where(
            and(
              eq(cli_sessions_v2.session_id, sessionId),
              eq(cli_sessions_v2.kilo_user_id, ctx.user.id),
              input.organizationId === null
                ? isNull(cli_sessions_v2.organization_id)
                : eq(cli_sessions_v2.organization_id, input.organizationId)
            )
          )
          .limit(1);
        if (!session) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
        }
      }

      const utsSid = deliveryGrantSid(ctx);
      const { retiredTokens, registration } = await withVerifiedForeignTakeover(
        {
          utsSid,
          what: 'Activity token',
          // Every registration of one token takes this lock before any row
          // changes, and before the scope lock below, so an owner check across
          // all of the token's sessions cannot race another first write.
          lock: tx => lockActivityToken(tx, token),
          // A legacy bearer keeps reassigning another account's row to the caller
          // until legacy retires. A UTS delivery grant crosses accounts only when
          // every other account's row of this token, in any session, as read
          // here inside the lock, was written by a grant UTS no longer answers
          // live. It takes over only the row of its own (token, session); the
          // old account's other rows stay its own, and are never sent to.
          readForeign: tx =>
            tx
              .select({
                id: user_activity_tokens.id,
                userId: user_activity_tokens.user_id,
                utsSid: user_activity_tokens.uts_sid,
                updatedAt: user_activity_tokens.updated_at,
              })
              .from(user_activity_tokens)
              .where(
                and(
                  storedActivityTokenMatches(token),
                  ne(user_activity_tokens.user_id, ctx.user.id)
                )
              ),
        },
        async (tx, ended) => {
          await canonicalizeStoredActivityTokens(tx, token);
          // Registration is a replace. An `ios_activity` token is the app adopting
          // its Lock Screen card, and only one card may be live per (user,
          // organization) scope. Retire the scope's previous live row in the same
          // transaction as the insert, so two live rows cannot exist and the
          // partial unique index cannot reject the replacement.
          let supersededTokens: string[] = [];
          if (input.kind === 'ios_activity') {
            // Registration is a replace, so two concurrent registrations for one
            // scope would both retire the same previous row and then both insert;
            // the second collides on the partial unique index
            // `UQ_user_activity_tokens_live_ios_activity` and its transaction
            // rolls back instead of converging. Serialize the replace per scope
            // with a transaction-scoped advisory lock, so the later registration
            // sees and supersedes the earlier one's just-inserted row.
            const scopeKey = activityTokenScopeLockKey(ctx.user.id, input.organizationId);
            await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${scopeKey}, 0))`);

            const orgPredicate =
              input.organizationId === null
                ? isNull(user_activity_tokens.organization_id)
                : eq(user_activity_tokens.organization_id, input.organizationId);
            const superseded = await tx
              .update(user_activity_tokens)
              .set({ superseded_at: sql`now()` })
              .where(
                and(
                  eq(user_activity_tokens.user_id, ctx.user.id),
                  orgPredicate,
                  eq(user_activity_tokens.kind, 'ios_activity'),
                  isNull(user_activity_tokens.superseded_at),
                  storedActivityTokenDiffers(token)
                )
              )
              // The retired tokens are what the notification below must end.
              .returning({ token: user_activity_tokens.token });
            supersededTokens = superseded.map(row => row.token);
          }

          const registered = await tx
            .insert(user_activity_tokens)
            .values({
              user_id: ctx.user.id,
              token,
              kind: input.kind,
              platform: input.platform,
              organization_id: input.organizationId,
              session_id: sessionId,
              uts_sid: utsSid,
            })
            .onConflictDoUpdate({
              target: [user_activity_tokens.token, user_activity_tokens.session_id],
              set: {
                user_id: ctx.user.id,
                uts_sid: utsSid,
                kind: input.kind,
                platform: input.platform,
                organization_id: input.organizationId,
                session_id: sessionId,
                // The app re-adopting its own card must not leave its row marked
                // dead: a re-registration of the same token un-supersedes it.
                superseded_at: null,
                updated_at: sql`now()`,
              },
              ...(utsSid !== null && {
                setWhere: or(
                  eq(user_activity_tokens.user_id, ctx.user.id),
                  ...ended.map(row =>
                    and(
                      eq(user_activity_tokens.id, row.id),
                      eq(user_activity_tokens.user_id, row.userId),
                      eq(user_activity_tokens.updated_at, row.updatedAt),
                      row.utsSid === null
                        ? isNull(user_activity_tokens.uts_sid)
                        : eq(user_activity_tokens.uts_sid, row.utsSid)
                    )
                  )
                ),
              }),
            })
            .returning({
              id: user_activity_tokens.id,
              updatedAt: registrationVersionSql(user_activity_tokens.updated_at),
            });
          const [written] = registered;
          if (written === undefined) {
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'Activity token is registered to another account.',
            });
          }
          // Widget rows are left out: their retired rows carry the ownership order.
          await tx.delete(user_activity_tokens).where(
            inArray(
              user_activity_tokens.id,
              tx
                .select({ id: user_activity_tokens.id })
                .from(user_activity_tokens)
                .where(
                  and(
                    eq(user_activity_tokens.user_id, ctx.user.id),
                    ne(user_activity_tokens.kind, 'ios_widget')
                  )
                )
                .orderBy(desc(user_activity_tokens.updated_at), desc(user_activity_tokens.id))
                .offset(MAX_ACTIVITY_TOKENS_PER_USER)
                .for('update', { skipLocked: true })
            )
          );

          return { retiredTokens: supersededTokens, registration: written };
        }
      );

      // Retiring the row is not enough on its own: the retired card stays
      // stacked on the Lock Screen until a delivery pass sends it an `end`, and
      // those are driven by agent-session transitions, which can be minutes
      // away during a long-running task. Ask the notifications worker for a
      // scope refresh now so the replaced card is ended at registration. The
      // row is already retired and the DB holds the one-live-card invariant, so
      // this is best-effort: a failure only leaves the end to the next
      // scheduled refresh and must never fail the registration.
      // A new session card leaves the aggregate count and needs its first
      // server content (the approval key the app cannot mint), so it asks for
      // the same scope refresh.
      if (retiredTokens.length > 0 || sessionId !== null) {
        await refreshGlanceableScope({
          userId: ctx.user.id,
          organizationId: input.organizationId,
        }).catch(error => {
          console.error('[registerActivityToken] Failed to request glanceable refresh:', error);
        });
      }

      return { success: true, registration };
    }),

  unregisterActivityToken: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.deliveryManage })
    .input(
      z.union([
        z.object({
          token: deliveryTokenField,
          /**
           * Delete only this session's row. An Android device shares one token
           * across its followed sessions, so an unfollow names the session.
           * Without it, every row of the token goes: the device left the scope.
           */
          sessionId: z.string().min(1).max(STORED_SESSION_ID_MAX_LENGTH).optional(),
        }),
        z.object({
          registrations: z.array(registrationVersion).min(1).max(MAX_ACTIVITY_TOKENS_PER_USER),
        }),
      ])
    )
    .mutation(async ({ ctx, input }) => {
      refuseDelegatedPushAccess(ctx);
      const guarded = 'registrations' in input;
      if (!guarded && ctx.userBearerFamily === 'uts') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'A UTS delivery grant retires the registration versions it observed.',
        });
      }
      const removed = await db
        .delete(user_activity_tokens)
        .where(
          and(
            eq(user_activity_tokens.user_id, ctx.user.id),
            guarded
              ? or(
                  ...input.registrations.map(version =>
                    and(
                      eq(user_activity_tokens.id, version.id),
                      registrationVersionMatchesSql(
                        user_activity_tokens.updated_at,
                        version.updatedAt
                      )
                    )
                  )
                )
              : storedActivityTokenMatches(input.token),
            !guarded && input.sessionId !== undefined
              ? eq(user_activity_tokens.session_id, input.sessionId)
              : undefined
          )
        )
        .returning({
          id: user_activity_tokens.id,
          kind: user_activity_tokens.kind,
          organizationId: user_activity_tokens.organization_id,
        });
      // An unfollowed session counts on the aggregate card again. Best-effort,
      // as for registration: the next session change carries it otherwise.
      const scopes = new Set(
        removed.filter(row => isSessionTokenKind(row.kind)).map(row => row.organizationId)
      );
      for (const organizationId of scopes) {
        await refreshGlanceableScope({ userId: ctx.user.id, organizationId }).catch(error => {
          console.error('[unregisterActivityToken] Failed to request glanceable refresh:', error);
        });
      }
      if (!guarded) {
        return { success: true };
      }
      const removedIds = new Set(removed.map(row => row.id));
      const unmatchedIds = input.registrations
        .filter(row => !removedIds.has(row.id))
        .map(row => row.id);
      const pending =
        unmatchedIds.length > 0
          ? await db
              .select({ id: user_activity_tokens.id })
              .from(user_activity_tokens)
              .where(
                and(
                  eq(user_activity_tokens.user_id, ctx.user.id),
                  inArray(user_activity_tokens.id, unmatchedIds)
                )
              )
          : [];
      return { success: pending.length === 0, pendingRegistrationIds: pending.map(row => row.id) };
    }),

  getMyPushTokens: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.deliveryManage })
    .query(async ({ ctx }) => {
      refuseDelegatedPushAccess(ctx);
      return db
        .select({
          token: user_push_tokens.token,
          platform: user_push_tokens.platform,
          // The client compares this against the app's active language: the
          // server row, not a client-side cache, decides whether a re-register
          // is needed. Null means English.
          locale: user_push_tokens.locale,
          // The client compares this against the running app version so an
          // upgrade re-registers the row. Without that the push route would keep
          // classifying an upgraded device by the version it first registered
          // under, and never address the named Android channel.
          appVersion: user_push_tokens.app_version,
        })
        .from(user_push_tokens)
        .where(eq(user_push_tokens.user_id, ctx.user.id));
    }),

  lookupDeliveryRegistrations: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.deliveryManage })
    .input(
      z.object({
        expoToken: deliveryTokenField.optional(),
        activityTokens: z.array(deliveryTokenField).max(100).optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const { expoToken, activityTokens } = input;
      const canonicalActivityTokens = activityTokens?.map(canonicalizeApnsDeviceToken);
      const [expo, activity] = await Promise.all([
        expoToken === undefined
          ? []
          : db
              .select({
                id: user_push_tokens.id,
                updatedAt: pushRegistrationVersionSql,
                locale: user_push_tokens.locale,
                appVersion: user_push_tokens.app_version,
              })
              .from(user_push_tokens)
              .where(
                and(
                  eq(user_push_tokens.user_id, ctx.user.id),
                  eq(user_push_tokens.token, expoToken)
                )
              ),
        canonicalActivityTokens?.length
          ? db
              .select({
                id: user_activity_tokens.id,
                updatedAt: registrationVersionSql(user_activity_tokens.updated_at),
                token: user_activity_tokens.token,
                sessionId: user_activity_tokens.session_id,
              })
              .from(user_activity_tokens)
              .where(
                and(
                  eq(user_activity_tokens.user_id, ctx.user.id),
                  storedActivityTokenIn(canonicalActivityTokens ?? [])
                )
              )
          : [],
      ]);
      return { expo: expo.at(0) ?? null, activity };
    }),

  // ─── Notification Preferences ──────────────────────────────────────

  getNotificationPreferences: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.profileRead })
    .query(async ({ ctx }) => {
      const [row] = await db
        .select(NOTIFICATION_PREFERENCE_SELECTION)
        .from(user_notification_preferences)
        .where(eq(user_notification_preferences.user_id, ctx.user.id))
        .limit(1);
      const capabilities = await computeNotificationCapabilities(ctx.user.id);
      return {
        ...mapNotificationPreferenceRow(row),
        capabilities,
      };
    }),

  // ─── Notification History ──────────────────────────────────────────

  getNotificationHistory: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.profileRead })
    .input(
      z.object({
        /**
         * Settings category to filter by, or omitted for every recorded kind.
         * Bounded rather than enumerated: the column only ever holds a category
         * the recorder mapped, and a chip for a category with no rows must
         * answer an empty page, not a validation error.
         */
        category: z.string().min(1).max(64).optional(),
        /** Push types the client cannot render and wants omitted before pagination. */
        excludePushTypes: z.array(z.string().min(1).max(64)).max(50).optional(),
        /** Opaque cursor from a previous page's `nextCursor`. */
        cursor: z.string().min(1).max(512).optional(),
        limit: z.number().int().min(1).max(NOTIFICATION_HISTORY_MAX_PAGE_SIZE).optional(),
      })
    )
    .query(({ ctx, input }) =>
      listNotificationHistory({
        userId: ctx.user.id,
        category: input.category,
        excludePushTypes: input.excludePushTypes,
        cursor: input.cursor,
        limit: input.limit,
      })
    ),

  setNotificationPreferences: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.profileWrite })
    .input(NotificationPreferenceUpdateSchema)
    .mutation(async ({ ctx, input }) => {
      // When both are provided, the explicit `agentUpdates` key wins over the legacy
      // `agentPushEnabled` key. Clients normally send only one.
      const agentPush = input.agentUpdates ?? input.agentPushEnabled;

      // Map the canonical camelCase keys to the underlying physical columns. Only
      // include a column in the upsert when the caller actually provided it, so
      // omitted columns keep their DB default on insert and are left untouched
      // on update.
      const set: Record<string, boolean | string> = {};
      const values: Record<string, boolean | string> = {};
      for (const key of NOTIFICATION_CATEGORY_KEYS) {
        const value = key === 'agentUpdates' ? agentPush : input[key];
        if (value !== undefined) {
          const column = NOTIFICATION_PREFERENCE_COLUMNS[key];
          set[column] = value;
          values[column] = value;
        }
      }
      if (input.notificationPreviews !== undefined) {
        set.notification_previews = input.notificationPreviews;
        values.notification_previews = input.notificationPreviews;
      }

      if (Object.keys(set).length > 0) {
        await db
          .insert(user_notification_preferences)
          .values({ user_id: ctx.user.id, ...values })
          .onConflictDoUpdate({
            target: user_notification_preferences.user_id,
            set: { ...set, updated_at: sql`now()` },
          });
      }

      // Re-select the row so the response always reflects the current effective
      // values, including the legacy `agentPushEnabled` key for shipped clients.
      const [row] = await db
        .select(NOTIFICATION_PREFERENCE_SELECTION)
        .from(user_notification_preferences)
        .where(eq(user_notification_preferences.user_id, ctx.user.id))
        .limit(1);
      return mapNotificationPreferenceRow(row);
    }),
});
