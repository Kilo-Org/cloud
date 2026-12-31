import { getTrustedSignupClientIp } from '@/lib/auth/trusted-signup-ip';
import {
  USER_DATA_EXPORT_ARCHIVE_FILENAME,
  USER_DATA_EXPORT_OBJECT_KEY_PREFIX,
} from '@kilocode/uts-contracts';
import { safeDbErrorLog } from '@/lib/auth/safe-db-error-log';
import { deleteStepUpRowsForUser } from '@kilocode/web-shared/lib/admin/step-up-store';
import {
  ADMISSION_REQUIRED,
  PENDING_LINK_FAILURES,
  SIGN_IN_METHOD_REFUSAL_CODES,
} from '@kilocode/app-shared/auth';
import { UpstreamApiError } from '@kilocode/web-shared/lib/trpc/transport';
import { createStripeCustomer, deleteStripeCustomer } from '@kilocode/web-shared/lib/stripe-client';
import { randomUUID } from 'crypto';
import { createTimer } from '@kilocode/web-shared/lib/timer';
import PostHogClient from '@kilocode/web-shared/lib/posthog';
import { captureException, captureMessage } from '@sentry/nextjs';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  codingPlanTerminationValues,
  revokeCodingPlanCredentials,
} from '@/lib/coding-plans/subscription-lifecycle';
import { CLEARED_CODING_PLAN_INVENTORY_ASSIGNMENT } from '@/lib/coding-plans/inventory-credential-encryption';
import {
  advanceUserAuthorityVersion,
  captureDeletedUserAuthority,
  enqueueUserAuthority,
  providerRemovalEvent,
  revokeInternalReadProxyForSubjects,
  webAuthorityEnabled,
  withWebAuthorityWriter,
  workosRelinkAuthorityEvent,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  requiresWebAuthorityHold,
  runHeldWebAuthorityMutation,
  WebAuthorityHoldUnavailable,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { getUserUUID } from '@kilocode/web-shared/lib/user/server';
import { isCodeIndexingEnabled } from '@/lib/code-indexing/availability.server';
import { getIndexStorage } from '@/lib/code-indexing/storage';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import {
  backfillSearchableDisplayName,
  isSearchableDisplayName,
  syncSsoDisplayName,
  validHttpsImageUrl,
} from './profile-image-url';
import { webAccountCopyEnabled } from '@kilocode/web-shared/lib/uts-bff/account-import-config';
import {
  isBrowserSessionBindingCurrent,
  utsBrowserSessionServingEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { webMirrorAccountOperator } from '@kilocode/web-shared/lib/uts-bff/account-operator';
import { runAfterResponse } from '@/lib/after-response';
import {
  addSsoUserToOrganization,
  lockOrganizationMembershipMutation,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { lockOrganizationGroupPolicy } from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies.server';
import {
  resolveSsoAuthorityForDomain,
  type SsoDomainAuthority,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { invalidateProfileRedirectPathCache } from '@kilocode/web-shared/lib/organizations/profile-redirect-path-cache';
import { lockSsoDomainAuthorities } from '@kilocode/web-shared/lib/organizations/sso-domain-authority-lock';
import type {
  UtsAuthMethodObservation,
  UtsAuthMethodProof,
} from '@kilocode/web-shared/lib/uts-bff/auth-method-proof';
import { scrubUtsAccountImport } from '@kilocode/web-shared/lib/uts-bff/account-import-outbox';
import { keyUtsImportSubjects } from '@kilocode/web-shared/lib/uts-bff/account-import-key';
import { loadWebAccountMirror } from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import { deliverSnapshot } from '@/lib/auth/uts-signin-settle';
import {
  SIGN_IN_METHOD_CHANGE_REFUSAL_CODES,
  SIGN_IN_METHOD_CHANGE_REFUSAL_MESSAGES,
} from '@/lib/auth/sign-in-method-change-codes';
import { removeUserClaudeBillingGrants } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import {
  clearOpenAiChatGptConnection,
  openAiChatGptOwnerKey,
  openAiChatGptPersonalOwner,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import { invalidateOpenAiChatGptConnectorCache } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector-cache';
import { invalidateOpenAiChatGptLiveConnectionCache } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/live-connection-cache';
import { evictBotInferenceTokens } from '@/lib/bot/inference-token-cache';
import { deleteUserClaudeProfiles } from '@/lib/claude-billing/delete';
import {
  lockAndFindConflictingPrimaryMailbox,
  primaryMailboxMatch,
  primaryMailboxesMatch,
} from '@kilocode/web-shared/lib/mailbox-claim';
import { getWorkOsClient } from '@/lib/workos';
import type { User } from '@kilocode/db/schema';
import { lockGitHubIdentityWrites } from '@kilocode/db/github-identity';
import {
  deleteBotIdentityLinkPurge,
  enqueueBotIdentityLinkPurge,
  enqueueWebhookTriggerErasure,
} from '@kilocode/db/external-side-effect-outbox';
import {
  insertWorkGrantRetirements,
  retireWorkGrant,
  workGrantRuntimeKeys,
  workGrantRuntimeSchema,
  type WorkGrantRetirement,
} from '@kilocode/db/unattended-work-grants';
import {
  ANONYMIZED_DELETED_USER_ID,
  createSoftDeletedBlockedReason,
  createSoftDeletedEmail,
  isSoftDeletedBlockedReason,
} from '@kilocode/db/user-soft-delete';
import {
  payment_methods,
  kilocode_users,
  user_affiliate_attributions,
  user_affiliate_events,
  user_admin_notes,
  user_auth_provider,
  user_avatars,
  platform_bot_grants,
  kilo_pass_store_events,
  kilo_pass_store_purchases,
  kilo_pass_subscriptions,
  cloud_agent_webhook_triggers,
  cloud_agent_workspace_folders,
  cloud_agent_worktrees,
  cloud_agent_pr_watches,
  todo_lists,
  enrichment_data,
  source_embeddings,
  code_indexing_search,
  code_indexing_manifest,
  referral_codes,
  organizations,
  organization_memberships,
  organization_groups,
  organization_group_memberships,
  organization_group_policy_settings,
  organization_guardrails,
  byoc_connections,
  organization_service_accounts,
  organization_user_limits,
  organization_user_usage,
  organization_invitations,
  organization_membership_removals,
  organization_audit_logs,
  organization_recommendation_dismissals,
  magic_link_tokens,
  device_auth_requests,
  device_sessions,
  native_attested_keys,
  user_sign_in_contexts,
  auto_top_up_configs,
  auto_routing_custom_routers,
  manual_request_labels,
  manual_request_label_attempts,
  manual_request_label_usage_hourly,
  platform_integrations,
  platform_oauth_credentials,
  platform_access_token_credentials,
  byok_api_keys,
  openai_chatgpt_connections,
  agent_configs,
  agent_environment_profiles,
  cloud_agent_sandbox_allocation_settings,
  cloud_agent_environments,
  cloud_agent_environment_setup_runs,
  security_findings,
  security_finding_notifications,
  maintenance_window_notifications,
  security_remediation_attempts,
  security_remediations,
  security_audit_log,
  slack_bot_requests,
  bot_requests,
  cloud_agent_pending_uploads,
  code_review_feedback_events,
  code_review_memory_proposals,
  kiloclaw_instances,
  kiloclaw_google_oauth_connections,
  kiloclaw_inbound_email_aliases,
  kiloclaw_access_codes,
  user_feedback,
  cloud_agent_feedback,
  app_reported_messages,
  cliSessions,
  security_advisor_scans,
  kilo_pass_scheduled_changes,
  security_analysis_owner_state,
  security_agent_commands,
  security_agent_repository_sync_state,
  kiloclaw_subscriptions,
  kiloclaw_admin_audit_logs,
  admin_action_audit_logs,
  auth_audit_logs,
  blacklisted_domains_settings,
  kiloclaw_cli_runs,
  user_push_tokens,
  user_activity_tokens,
  user_notification_preferences,
  user_notification_history,
  spend_alert_settings,
  spend_alert_deliveries,
  contributor_champion_events,
  contributor_champion_memberships,
  contributor_champion_contributors,
  credit_campaigns,
  impact_attribution_touch_markers,
  impact_attribution_touches,
  impact_advocate_participants,
  impact_referrals,
  impact_referral_conversions,
  impact_referral_reward_decisions,
  impact_referral_rewards,
  impact_referral_reward_applications,
  impact_advocate_reward_redemptions,
  impact_conversion_reports,
  github_branch_pull_requests,
  github_signing_key_cleanups,
  user_github_app_tokens,
  user_github_forge_grants,
  github_install_states,
  github_connection_attempts,
  github_app_installations,
  provider_oauth_attempts,
  pending_auth_links,
  uts_auth_import_handoffs,
  uts_account_import_outbox,
  uts_web_authority_versions,
  model_eval_ingestions,
  stripe_dispute_actions,
  stripe_dispute_cases,
  stripe_early_fraud_warning_cases,
  coding_plan_availability_intents,
  coding_plan_key_inventory,
  coding_plan_subscriptions,
  operation_ledgers,
  analytics_event_outbox,
  device_session_realtime_closes,
  bouncer_credit_event_outbox,
  bouncer_usage_event_outbox,
  custom_llm_data_consents,
  external_side_effect_outbox,
  user_data_exports,
  content_moderation_reports,
  user_moderation_blocks,
  user_moderation_mutes,
  user_terms_acceptances,
  agent_briefing_snapshots,
  agent_briefing_context_preferences,
  agent_briefing_preferences,
  cli_sessions_v2,
  session_closed_turns,
  cli_session_retirements,
  web_session_revoked_sessions,
  web_session_signout_attempts,
} from '@kilocode/db/schema';
import { lockAccountErasure } from '@/lib/user/account-erasure-lock';
import {
  flushWebhookTriggerErasureForUser,
  WEBHOOK_TRIGGER_ERASURE_CLEANUP_BUDGET_MS,
} from '@/lib/user/webhook-trigger-erasure';
import {
  eq,
  and,
  inArray,
  isNotNull,
  isNull,
  sql,
  or,
  ne,
  notExists,
  type SQL,
  type SQLWrapper,
} from 'drizzle-orm';
import { allow_fake_login, IS_DEVELOPMENT } from '@kilocode/web-shared/lib/constants';
import {
  hosted_domain_specials,
  knownSignupStepUpMethods,
  type AuthErrorType,
  type SignupStepUpMethod,
} from '@kilocode/web-shared/lib/auth/constants';
import { invalidateAccountDeduplicationCache } from '@/lib/admin/account-deduplication';
import { shouldAutoProvisionPlatformAdmin } from '@/lib/admin/platform-admin';
import { revokeOpenSupportGrants } from '@/lib/admin/support-access-revocation';
import { isEmailSignupDisabled } from '@/lib/auth/email-signup-switch';
import { recordSignInMethodChange } from '@/lib/auth/sign-in-method-change';
import {
  authAuditEmailHash,
  authAuditRequestFromCurrentRequest,
  recordAuthEvent,
} from '@/lib/auth/auth-audit';
import { currentSignInMethodChangeAuditRequest } from '@/lib/auth/sign-in-method-change-request';
import { currentSecurityNoticeRequest, scheduleSecurityNotice } from '@/lib/security-notices';
import { strict as assert } from 'node:assert';
import type { FailureResult, OptionalError, Result } from '@kilocode/web-shared/lib/maybe-result';
import { failureResult, successResult, trpcFailure } from '@kilocode/web-shared/lib/maybe-result';
import { TRPCError } from '@trpc/server';
import type { UUID } from 'node:crypto';
import { checkDiscordGuildMembership } from '@/lib/integrations/discord-guild-membership';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import * as z from 'zod';
import {
  generateOpenRouterDownstreamSafetyIdentifier,
  generateOpenRouterUpstreamSafetyIdentifier,
  generateVercelDownstreamSafetyIdentifier,
} from '@kilocode/web-shared/lib/ai-gateway/providerHash';
import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
  normalizeEmail,
} from '@kilocode/web-shared/lib/email-address';
import { NORMALIZED_EMAIL_CODE_PURPOSES } from '@kilocode/web-shared/lib/auth/email-code-policy';
import {
  bouncerEnabledForDeployment,
  normalizeJa4,
  signupDecide,
} from '@kilocode/web-shared/lib/bouncer/client';
import { signupOperationId } from '@kilocode/web-shared/lib/bouncer/signup';
import { getDomain } from 'tldts';
import {
  deletionFenceVerdict,
  precomputeDeletionEmailHmac,
} from '@/lib/user/deletion-queue/deletion-identity-fence';
import {
  assertOpenAiIdentitiesReservable,
  isBlockedOpenAiIdentity,
  prepareOpenAiIdentityHasher,
  type PreparedOpenAiIdentityHasher,
  reserveDeletedOpenAiIdentities,
  reserveOpenAiIdentities,
} from './blocked-openai-identities';
import { deleteUserPasskeys, revokeUserSessions } from '@/lib/user/session-revocation';
import { invalidateDeviceSession } from '@kilocode/web-shared/lib/auth/device-session-cache';
import { scheduleDeviceSessionRealtimeClose } from '@/lib/auth/device-session-realtime';
import { hasPagesVerifiedPrimaryAddress } from '@/lib/pages-auth/pages-verified-email';
import { deleteUserBrowserAuthorities } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  hasProvenPrimaryAddress,
  type MailboxHandoffReceipt,
  type MailboxMethod,
} from '@/lib/user/verified-address';
import { readMailboxProofQuarantineState } from '@/lib/user/mailbox-proof-quarantine';
import {
  deleteAllOwnedByUserIdPages,
  OWNED_BY_USER_DELETE_PAGE_SIZE,
} from '@/lib/user/owned-by-user-batch-delete';
import { extractEmailDomain } from '@/lib/email-domain';
import { purgeUserPendingUploads } from '@/lib/r2/cloud-agent-pending-uploads';
import { recordAffiliateAttributionAndQueueParentEvent } from '@/lib/impact/affiliate-events';
import { logImpactReferralDebug } from '@/lib/impact/debug';
import {
  createDeletedUserEmailTombstone,
  queueImpactAdvocateParticipantRegistration,
  recordImpactAffiliateTouch,
  recordImpactReferralTouch,
} from '@/lib/impact/referral';
import {
  redactLandingPathForLogs,
  type ParsedImpactAffiliateTouch,
  type ParsedImpactReferralTouch,
} from '@/lib/impact/referral-utils';
import { redactStoreAccountLinkedJson } from '@/lib/kilo-pass/store-payload-redaction';

const personalOpenAiChatGptOwnerKey = (userId: string): string =>
  openAiChatGptOwnerKey(openAiChatGptPersonalOwner(userId));

export async function findUsersByIds(userIds: string[]): Promise<Map<string, User>> {
  if (userIds.length === 0) return new Map();
  const uniqueUserIds = [...new Set(userIds)];
  const users = await db.query.kilocode_users.findMany({
    where: inArray(kilocode_users.id, uniqueUserIds),
  });

  return new Map(users.map(u => [u.id, u]));
}

export async function findUserByStripeCustomerId(
  stripeCustomerId: string
): Promise<User | undefined> {
  return await db.query.kilocode_users.findFirst({
    where: eq(kilocode_users.stripe_customer_id, stripeCustomerId),
  });
}

const posthogClient = PostHogClient();
if (process.env.NEXT_PUBLIC_POSTHOG_DEBUG) {
  posthogClient.debug();
}

async function checkNormalizedEmailUnique(
  email: string,
  normalizedEmail: string,
  tx: DrizzleTransaction
): Promise<OptionalError<'EMAIL-ALREADY-USED'>> {
  const existing = await lockAndFindConflictingPrimaryMailbox(tx, email, normalizedEmail);

  if (!existing) return successResult();

  console.warn('[auth] Signup rejected: normalized_email already in use');

  return failureResult('EMAIL-ALREADY-USED');
}

export type CreateOrUpdateUserArgs = {
  google_user_email: string;
  google_user_name: string;
  google_user_image_url: string;
  hosted_domain: string | null;
  provider: AuthProviderId;
  provider_account_id: string;
  display_name?: string | null;
  /** WorkOS organization the sign-in authenticated through (SSO only). */
  organization_id?: string | null;
  /** WorkOS connection the sign-in authenticated through (SSO only). */
  connection_id?: string | null;
  /**
   * Whether this credential proved current control of `google_user_email`.
   * The OAuth callback attests it (verified claim, consumed mailbox code, or
   * the GitHub emails API); `false` refuses a brand-new account, which must
   * not reserve a primary email on an unverified assertion. `undefined` is a
   * caller that never attests (legacy and machine paths) and keeps the prior
   * behavior. Existing stable-subject links never consult it.
   */
  email_verified?: boolean;
};

/** Optional controls at the account settlement boundary. */
export type CreateOrUpdateUserOptions = {
  /**
   * Skips Bouncer signup admission. Only for machine-initiated provisioning
   * that has no end user behind it, where admission cannot work and does not
   * apply: it needs a forwarded client IP (`getTrustedSignupClientIp` reads
   * the platform forwarding header) and `signupRequestSchema` requires one, so a request
   * without an end user always fails closed with `SIGNUP-UNAVAILABLE`. Even
   * given an IP, Bouncer counts admissions per canonical IP, so one server
   * source would exhaust the quota for every tenant after a few accounts.
   *
   * Admission exists to rate-limit self-service signup abuse. A caller setting
   * this must already be authorized and non-public, and must be acting on an
   * identity an administrator deliberately connected. Every other protection —
   * email dedup, the deletion fence, Stripe provisioning and its compensating
   * delete, and the email-signup-disabled check — still runs.
   *
   * The only caller is SCIM directory-sync provisioning
   * (`apps/web/src/lib/scim/directory-sync.ts`). Production admits only an STS
   * `web:scim.sync` token; outside production the receiver also admits the shared secret. Do not
   * set it on any path a user can reach.
   */
  skipSignupAdmission?: boolean;
  /**
   * Resolves whether the sign-in credential proved ownership of its email.
   * Called only when the sign-in email already belongs to an account, so a
   * proof that costs a provider request is not spent on ordinary sign-ins.
   */
  resolveEmailProof?: () => Promise<boolean>;
  newAccountOnly?: true;
  /**
   * The provider callback observation to store on the new method row, so the UTS mirror can
   * carry the mailbox the credential proved. The SSO signup proof takes precedence.
   */
  utsImportProof?: UtsAuthMethodProof;
  /**
   * Rechecks the primary address's domain SSO policy inside the signup transaction, so a policy
   * that becomes required between the caller's pre-check and the insert cannot create an account
   * SSO forbids. Throws {@link SsoRequiredDomainError}; a misconfigured policy still creates
   * nothing and answers `SIGNUP-UNAVAILABLE`.
   */
  forbidSsoRequiredDomain?: true;
  ssoSignup?: { organizationId: string; domain: string; proof: UtsAuthMethodObservation };
  /**
   * Rechecks the target account's browser-session pepper binding inside the
   * `FOR UPDATE` linking transaction, before inserting `user_auth_provider` or
   * advancing user authority version. Throws {@link RecoveryBindingMismatchError}
   * when account recovery or sign-out-everywhere rotated the pepper — or when
   * `null` is passed to signal an unbound proof that must never auto-link onto
   * an existing account — so no provider row is durably committed.
   */
  expectedRecoveryBinding?: string | null;
};

/** A signup was refused because its primary domain became SSO-required inside the write. */
export class SsoRequiredDomainError extends Error {
  constructor() {
    super('Signup domain requires SSO');
    this.name = 'SsoRequiredDomainError';
  }
}

/** An auto-link was refused because the account's session pepper rotated before the link lock. */
export class RecoveryBindingMismatchError extends Error {
  constructor() {
    super('Account recovery rotated the session pepper before provider linking');
    this.name = 'RecoveryBindingMismatchError';
  }
}

/**
 * A user settlement error other than a signup step-up or a DIFFERENT-OAUTH
 * refusal; those two carry extra fields in their own result types.
 */
type UserSettlementError = Exclude<AuthErrorType, 'SIGNUP-STEP-UP' | 'DIFFERENT-OAUTH'>;

/** Bouncer admits this signup only with a stronger sign-in method; nothing was created. */
export type SignupStepUpFailure = {
  success: false;
  error: 'SIGNUP-STEP-UP';
  /** The known methods Bouncer admits now, in display order. Empty when it named none we know. */
  methods: SignupStepUpMethod[];
};

/** The sign-in email belongs to an existing account the credential did not settle. */
export type DifferentOAuthFailure = {
  success: false;
  error: 'DIFFERENT-OAUTH';
  targetUserId: string;
  accountHasVerifiedPrimaryAddress: boolean;
  providerAlreadyPresent: boolean;
};

export type CreateOrUpdateUserResult =
  | Result<
      {
        user: User;
        isNew: boolean;
        deferredSignInEvent?: DeferredSignInEvent;
        verifiedSsoAuthority?: SsoDomainAuthority;
      },
      UserSettlementError
    >
  | SignupStepUpFailure
  | DifferentOAuthFailure;

export type CreateOrUpdateUserTrackingContext = {
  affiliateTouch?: ParsedImpactAffiliateTouch | null;
  referralTouch?: ParsedImpactReferralTouch | null;
  anonymousId?: string | null;
  locale?: string | null;
  countryCode?: string | null;
};

export type DeferredSignInEvent = {
  distinctId: string;
  event: string;
  properties: Record<string, unknown>;
};

/**
 * The provider row and the user it names, read in one primary LEFT JOIN statement. A dangling
 * provider row (a method whose user was deleted) joins to a null user; the caller asserts, so
 * the refusal is the exact error the serial provider-then-user reads raised.
 */
async function findProviderUserJoin(provider: AuthProviderId, providerAccountId: string) {
  const [row] = await db
    .select({
      kiloUserId: user_auth_provider.kilo_user_id,
      displayName: user_auth_provider.display_name,
      avatarUrl: user_auth_provider.avatar_url,
      user: kilocode_users,
    })
    .from(user_auth_provider)
    .leftJoin(kilocode_users, eq(kilocode_users.id, user_auth_provider.kilo_user_id))
    .where(
      and(
        eq(user_auth_provider.provider, provider),
        eq(user_auth_provider.provider_account_id, providerAccountId)
      )
    )
    .limit(1);
  return row ?? null;
}

export async function findExistingUserByAuthProvider(
  args: Pick<CreateOrUpdateUserArgs, 'provider' | 'provider_account_id'>
): Promise<User | null> {
  // A passkey never owns a `user_auth_provider` row: the credential is bound to
  // the Kilo user id in `passkey_credentials`, and the redeemed sign-in ticket
  // already proved that id, so the provider account id *is* the user id.
  if (args.provider === 'passkey') {
    return (await findUserById(args.provider_account_id)) ?? null;
  }

  const joined = await findProviderUserJoin(args.provider, args.provider_account_id);
  if (!joined) {
    return null;
  }

  const existingUser = joined.user;
  assert(existingUser, `User not found for kiloUserId: ${joined.kiloUserId}`);
  return existingUser;
}

/**
 * Profile writes follow an unlocked read of the row. An account erased or blocked
 * since that read must not get the identity's profile fields back.
 */
function stillAdmittedUser(userId: string) {
  return and(
    eq(kilocode_users.id, userId),
    isNull(kilocode_users.blocked_at),
    isNull(kilocode_users.blocked_reason)
  );
}

export async function findAndSyncExistingUser(args: CreateOrUpdateUserArgs) {
  const timer = createTimer();

  if (args.provider === 'passkey') {
    return (await findUserById(args.provider_account_id)) ?? null;
  }

  const joined = await findProviderUserJoin(args.provider, args.provider_account_id);
  if (!joined) {
    return null;
  }
  const providerRow = {
    kilo_user_id: joined.kiloUserId,
    display_name: joined.displayName,
    avatar_url: joined.avatarUrl,
  };

  const existingUser = joined.user;
  assert(existingUser, `User not found for kiloUserId: ${providerRow.kilo_user_id}`);

  // A refused account must not take the incoming identity's profile fields.
  // The caller refuses the sign-in from the returned row.
  if (refusesAccountSignIn(existingUser)) {
    return existingUser;
  }

  const hostedDomainChanged = existingUser.hosted_domain !== args.hosted_domain;
  const validatedImageUrl = validHttpsImageUrl(args.google_user_image_url);
  const userEditedAvatar = existingUser.avatar_edited_at !== null;
  const imageUrlChanged =
    !userEditedAvatar &&
    validatedImageUrl !== null &&
    existingUser.google_user_image_url !== validatedImageUrl;
  const userEditedName = existingUser.display_name_edited_at !== null;
  const backfilledName =
    args.provider === 'workos' && args.hosted_domain !== null
      ? syncSsoDisplayName(
          existingUser.google_user_name,
          args.google_user_name,
          [existingUser.google_user_email, args.google_user_email],
          {
            userEdited: userEditedName,
            incomingHandle: args.display_name,
          }
        )
      : userEditedName && isSearchableDisplayName(existingUser.google_user_name)
        ? null
        : backfillSearchableDisplayName(
            existingUser.google_user_name,
            args.google_user_name,
            [existingUser.google_user_email, args.google_user_email],
            args.display_name
          );
  const stillAdmitted = stillAdmittedUser(existingUser.id);
  if (hostedDomainChanged) {
    const [updatedDomain] = await db
      .update(kilocode_users)
      .set({ hosted_domain: args.hosted_domain })
      .where(stillAdmitted)
      .returning({ id: kilocode_users.id });
    if (updatedDomain) {
      //This really should only affect legacy users.
      console.log(
        `Updated hosted_domain for user ${existingUser.id}: ${existingUser.hosted_domain} -> ${args.hosted_domain}`
      );
      existingUser.hosted_domain = args.hosted_domain;
    }
  }
  if (imageUrlChanged) {
    // Guard unlocked writes against racing with a concurrent user.uploadAvatar edit.
    const [updatedImage] = await db
      .update(kilocode_users)
      .set({ google_user_image_url: validatedImageUrl })
      .where(and(stillAdmitted, isNull(kilocode_users.avatar_edited_at)))
      .returning({ id: kilocode_users.id });
    if (updatedImage) {
      existingUser.google_user_image_url = validatedImageUrl;
    }
  }
  if (backfilledName !== null) {
    // Guard unlocked writes against racing with a concurrent user.updateProfile edit.
    const nameWhere = userEditedName
      ? stillAdmitted
      : and(stillAdmitted, isNull(kilocode_users.display_name_edited_at));
    const [updatedName] = await db
      .update(kilocode_users)
      .set({ google_user_name: backfilledName })
      .where(nameWhere)
      .returning({ id: kilocode_users.id });
    if (updatedName) {
      existingUser.google_user_name = backfilledName;
    }
  }

  // Sync display_name and avatar_url against the provider row itself so empty/divergent
  // provider rows self-heal while repeat sign-ins with unchanged metadata skip the write.
  const providerDisplayNameChanged =
    Boolean(args.display_name) && providerRow.display_name !== args.display_name;
  const providerAvatarChanged =
    validatedImageUrl !== null && providerRow.avatar_url !== validatedImageUrl;
  if (providerDisplayNameChanged || providerAvatarChanged) {
    await db
      .update(user_auth_provider)
      .set({
        ...(providerDisplayNameChanged ? { display_name: args.display_name } : {}),
        ...(providerAvatarChanged ? { avatar_url: validatedImageUrl } : {}),
      })
      .where(
        and(
          eq(user_auth_provider.kilo_user_id, existingUser.id),
          eq(user_auth_provider.provider, args.provider),
          eq(user_auth_provider.provider_account_id, args.provider_account_id)
        )
      );
  }

  timer.log(`findFirst user with id ${existingUser.id}`);
  return existingUser;
}

export async function findUserByEmail(email: string): Promise<User | undefined> {
  return await db.query.kilocode_users.findFirst({
    where: eq(kilocode_users.google_user_email, email),
  });
}

export async function findUserByEmailCaseInsensitive(email: string): Promise<User[]> {
  return db.query.kilocode_users.findMany({
    where: eq(sql`lower(${kilocode_users.google_user_email})`, email.trim().toLowerCase()),
  });
}

export async function findUserByNormalizedEmail(email: string): Promise<User | undefined> {
  return await db.query.kilocode_users.findFirst({ where: primaryMailboxMatch(email) });
}

export async function findUserIdentityByNormalizedEmail(email: string) {
  return await db.query.kilocode_users.findFirst({
    where: primaryMailboxMatch(email),
    columns: { id: true, google_user_email: true },
  });
}

/**
 * Resolves the account a delivered sign-in code belongs to.
 *
 * The code is delivered to one mailbox, so this match keeps a `+` suffix and
 * Gmail dots and only ignores case. An alias of another account's address is a
 * different address here and resolves to no account, unlike
 * `findUserByNormalizedEmail`, which is for duplicate detection.
 *
 * The exact spelling is served by the unique index on `google_user_email`.
 * A case-insensitive match runs only when no exact row exists, for legacy rows
 * stored with other casing; those resolve to the oldest account so the answer is
 * stable.
 */
export async function findUserBySignInCodeEmail(email: string): Promise<User | undefined> {
  const deliveredEmail = getDeliveredEmailAddress(email);

  const exact = await db.query.kilocode_users.findFirst({
    where: eq(kilocode_users.google_user_email, deliveredEmail),
  });
  if (exact) return exact;

  const [caseVariant] = await db
    .select()
    .from(kilocode_users)
    .where(eq(sql`lower(${kilocode_users.google_user_email})`, deliveredEmail))
    .orderBy(kilocode_users.created_at, kilocode_users.id)
    .limit(1);
  return caseVariant;
}

async function recordSignupImpactTracking(args: {
  user: User;
  affiliateTrackingId?: string | null;
  trackingContext?: CreateOrUpdateUserTrackingContext;
}) {
  const { user, affiliateTrackingId, trackingContext } = args;

  if (affiliateTrackingId?.trim()) {
    try {
      logImpactReferralDebug('Signup recording Impact affiliate attribution and parent event', {
        userId: user.id,
        trackingIdLength: affiliateTrackingId.trim().length,
      });
      await recordAffiliateAttributionAndQueueParentEvent({
        userId: user.id,
        provider: 'impact',
        trackingId: affiliateTrackingId,
        customerEmail: user.google_user_email,
        eventDate: new Date(user.created_at),
      });
    } catch (error) {
      console.error('[user] failed to persist affiliate attribution during signup', {
        userId: user.id,
        ...safeDbErrorLog(error),
      });
    }
  }

  if (trackingContext?.affiliateTouch) {
    try {
      logImpactReferralDebug('Signup recording Impact affiliate touch', {
        userId: user.id,
        anonymousIdPresent: Boolean(trackingContext.anonymousId?.trim()),
        landingPath: redactLandingPathForLogs(trackingContext.affiliateTouch.landingPath),
        trackingValueLength: trackingContext.affiliateTouch.trackingValueLength,
        isTrackingValueAccepted: trackingContext.affiliateTouch.isTrackingValueAccepted,
      });
      await recordImpactAffiliateTouch({
        userId: user.id,
        anonymousId: trackingContext.anonymousId ?? null,
        touch: trackingContext.affiliateTouch,
      });
    } catch (error) {
      console.error('[user] failed to record affiliate touch during signup', {
        userId: user.id,
        ...safeDbErrorLog(error),
      });
    }
  }

  if (trackingContext?.referralTouch) {
    try {
      logImpactReferralDebug('Signup recording Impact Advocate referral touch', {
        userId: user.id,
        anonymousIdPresent: Boolean(trackingContext.anonymousId?.trim()),
        landingPath: redactLandingPathForLogs(trackingContext.referralTouch.landingPath),
        rsCodePresent: Boolean(trackingContext.referralTouch.rsCode?.trim()),
        trackingValueLength: trackingContext.referralTouch.trackingValueLength,
        isTrackingValueAccepted: trackingContext.referralTouch.isTrackingValueAccepted,
      });
      await recordImpactReferralTouch({
        userId: user.id,
        anonymousId: trackingContext.anonymousId ?? null,
        touch: trackingContext.referralTouch,
      });
    } catch (error) {
      console.error('[user] failed to record referral touch during signup', {
        userId: user.id,
        ...safeDbErrorLog(error),
      });
    }

    try {
      logImpactReferralDebug('Signup queueing Impact Advocate participant registration', {
        userId: user.id,
        landingPath: redactLandingPathForLogs(trackingContext.referralTouch.landingPath),
        localePresent: Boolean(trackingContext.locale?.trim()),
        countryCode: trackingContext.countryCode ?? null,
      });
      await queueImpactAdvocateParticipantRegistration({
        user,
        referralTouch: trackingContext.referralTouch,
        locale: trackingContext.locale,
        countryCode: trackingContext.countryCode,
      });
    } catch (error) {
      console.error('[user] failed to enqueue Impact Advocate registration during signup', {
        userId: user.id,
        ...safeDbErrorLog(error),
      });
    }
  }
}

export type MailboxProofQuarantine = {
  quarantined: boolean;
  handoffReceipts: MailboxHandoffReceipt[];
};

/** Reads the UTS mailbox-proof quarantine state the settlement paths enforce. */
export async function readMailboxProofQuarantine(
  executor: typeof db | DrizzleTransaction,
  userId: string
): Promise<MailboxProofQuarantine> {
  const state = await readMailboxProofQuarantineState(executor, userId);
  return {
    quarantined:
      state.authDeleted ||
      state.authMailboxUnconfirmed ||
      state.authHoldRequired ||
      state.correctionPending ||
      state.handoffHold,
    handoffReceipts: state.handoffReceipts,
  };
}

export type MailboxStanding = { quarantined: boolean; verified: boolean };

async function mailboxProofStanding(
  executor: typeof db | DrizzleTransaction,
  user: Pick<User, 'id' | 'google_user_email'>,
  providers: readonly Pick<
    typeof user_auth_provider.$inferSelect,
    'provider' | 'email' | 'hosted_domain' | 'provider_account_id' | 'uts_import_proof'
  >[]
): Promise<MailboxStanding> {
  const quarantine = await readMailboxProofQuarantine(executor, user.id);
  if (quarantine.quarantined) return { quarantined: true, verified: false };
  const verified =
    providers.length === 0 ||
    hasProvenPrimaryAddress(user.google_user_email, providers, {
      servingProduction: utsBrowserSessionServingEnvironment() === 'production',
      handoffReceipts: quarantine.handoffReceipts,
    });
  return { quarantined: false, verified };
}

/**
 * Reads the account's mailbox-proof standing through `executor`. A linking transaction passes its
 * executor to evaluate the standing under the account-row lock.
 */
export async function accountMailboxProofStanding(
  executor: typeof db | DrizzleTransaction,
  user: Pick<User, 'id' | 'google_user_email'>
): Promise<MailboxStanding> {
  const providers = await executor
    .select({
      provider: user_auth_provider.provider,
      email: user_auth_provider.email,
      hosted_domain: user_auth_provider.hosted_domain,
      provider_account_id: user_auth_provider.provider_account_id,
      uts_import_proof: user_auth_provider.uts_import_proof,
    })
    .from(user_auth_provider)
    .where(eq(user_auth_provider.kilo_user_id, user.id));
  return mailboxProofStanding(executor, user, providers);
}

/** The D3 rule: an account with no provider rows also counts as verified when not quarantined. */
export async function accountHasVerifiedPrimaryAddress(userId: string): Promise<boolean> {
  const user = await findUserById(userId);
  if (!user) return false;
  return (await accountMailboxProofStanding(db, user)).verified;
}

/** Reads the account's mailbox-proof quarantine state from the primary database. */
export async function readAccountMailboxProofQuarantine(
  userId: string
): Promise<MailboxProofQuarantine> {
  return readMailboxProofQuarantine(db, userId);
}

/**
 * Reads the mailbox-proof standing of a user with an already-loaded provider list. Passes the
 * primary database and enforces quarantine, handoff receipts, and production proof observations.
 */
export async function userMailboxProofStanding(
  user: Pick<User, 'id' | 'google_user_email'>,
  providers?: readonly MailboxMethod[]
): Promise<MailboxStanding> {
  if (providers !== undefined) return mailboxProofStanding(db, user, providers);
  return accountMailboxProofStanding(db, user);
}

/** The settled state of a verified WorkOS identity on an existing account. */
export type WorkosSettlement = {
  outcome: 'settled';
  user: User;
  linkedAt: string;
  replacedProviders: AuthProviderId[];
  /** The device sessions the settlement revoked; each caller drops them from its cache after commit. */
  revokedDeviceSessionIds: string[];
};

/** How a settlement treats the methods it replaces. */
export type WorkosSettlementOptions = {
  /** Stored on the method row this settlement writes. */
  proof?: UtsAuthMethodProof;
  /**
   * The WorkOS connection the sign-in authenticated through: the UTS resolve route takes it from
   * the provider proof, an interactive SSO callback from the connection it verified. Null when no
   * connection was proven (a SCIM directory takeover); UTS then cannot keep the WorkOS method and
   * quarantines the account.
   */
  workosConnectionId: string | null;
  /** Prepared before the transaction, so reading the key never holds its locks. */
  hashOpenAiIdentity: PreparedOpenAiIdentityHasher;
};

/**
 * Settles a verified WorkOS identity onto an existing account inside the caller's transaction.
 * The link replaces the account's sign-in methods with the verified one, rotates its browser
 * sessions, retires the methods it removed, and stores the import proof when one is supplied.
 *
 * Unless every replaced method proved the account's primary mailbox, whoever held the account may
 * not be the mailbox owner the SSO claim just proved, so every credential they could have minted
 * is retired too: API tokens, device sessions, passkeys, and everything UTS issued (a full
 * `revoke`). An account with no method proved nothing either; its API tokens cannot be told apart
 * from a hijacker's, so they go as well.
 */
export async function settleWorkosMethod(
  tx: DrizzleTransaction,
  user: User,
  args: CreateOrUpdateUserArgs,
  { proof, workosConnectionId, hashOpenAiIdentity }: WorkosSettlementOptions
): Promise<WorkosSettlement> {
  // Read the quarantine state before removing provider rows: handoff receipts and
  // correction rows cascade with the methods they reference.
  const quarantine = await readMailboxProofQuarantine(tx, user.id);
  await reserveOpenAiIdentities(tx, user.id, hashOpenAiIdentity);
  // oxlint-disable-next-line drizzle/credential-delete-owner -- workos-relink
  const removed = await tx
    .delete(user_auth_provider)
    .where(eq(user_auth_provider.kilo_user_id, user.id))
    .returning({
      provider: user_auth_provider.provider,
      provider_account_id: user_auth_provider.provider_account_id,
      email: user_auth_provider.email,
      hosted_domain: user_auth_provider.hosted_domain,
      uts_import_proof: user_auth_provider.uts_import_proof,
    });
  const alreadyLinked = removed.some(
    row => row.provider === args.provider && row.provider_account_id === args.provider_account_id
  );
  const servingProduction = utsBrowserSessionServingEnvironment() === 'production';
  const claimsUnprovenAccount =
    !alreadyLinked &&
    (removed.length === 0 ||
      quarantine?.quarantined === true ||
      removed.some(
        row =>
          !hasPagesVerifiedPrimaryAddress(user.google_user_email, [row], {
            servingProduction,
            handoffReceipts: quarantine?.handoffReceipts ?? [],
          })
      ));
  const validatedImageUrl = validHttpsImageUrl(args.google_user_image_url);
  const backfilledName =
    args.hosted_domain !== null
      ? syncSsoDisplayName(
          user.google_user_name,
          args.google_user_name,
          [user.google_user_email, args.google_user_email],
          {
            userEdited: user.display_name_edited_at !== null,
            incomingHandle: args.display_name,
          }
        )
      : user.display_name_edited_at !== null && isSearchableDisplayName(user.google_user_name)
        ? null
        : backfillSearchableDisplayName(user.google_user_name, args.google_user_name, [
            user.google_user_email,
            args.google_user_email,
          ]);
  const [linked] = await tx
    .insert(user_auth_provider)
    .values({
      kilo_user_id: user.id,
      provider: args.provider,
      provider_account_id: args.provider_account_id,
      email: args.google_user_email,
      avatar_url: validatedImageUrl ?? '',
      display_name: args.display_name ?? null,
      hosted_domain: args.hosted_domain,
      ...(proof ? { uts_import_proof: proof } : {}),
    })
    .returning({ created_at: user_auth_provider.created_at });
  const hostedDomainChanged = user.hosted_domain !== args.hosted_domain;
  const imageUrlChanged =
    user.avatar_edited_at === null &&
    validatedImageUrl !== null &&
    user.google_user_image_url !== validatedImageUrl;
  const [updatedUser] = await tx
    .update(kilocode_users)
    .set({
      web_session_pepper: randomUUID(),
      ...(claimsUnprovenAccount ? { api_token_pepper: randomUUID() } : {}),
      ...(hostedDomainChanged ? { hosted_domain: args.hosted_domain } : {}),
      ...(backfilledName !== null ? { google_user_name: backfilledName } : {}),
    })
    .where(eq(kilocode_users.id, user.id))
    .returning();
  if (!updatedUser || !linked) {
    throw new Error('Failed to rotate web sessions for WorkOS user');
  }
  let syncedUser = updatedUser;
  if (imageUrlChanged) {
    const [avatarUpdated] = await tx
      .update(kilocode_users)
      .set({ google_user_image_url: validatedImageUrl })
      .where(and(eq(kilocode_users.id, user.id), isNull(kilocode_users.avatar_edited_at)))
      .returning();
    if (avatarUpdated) {
      syncedUser = avatarUpdated;
    }
  }
  const actor = 'system:workos-relink';
  let revokedDeviceSessionIds: string[] = [];
  if (claimsUnprovenAccount) {
    revokedDeviceSessionIds = await revokeUserSessions(tx, user.id, {
      stepUp: 'workos_claim',
      deviceSession: 'workos_claim',
    });
    // The relink carries the passkey removal as `delete_passkeys`, so no standalone removal is
    // queued ahead of the method the relink keeps.
    // oxlint-disable-next-line drizzle/credential-delete-owner -- workos-relink
    await deleteUserPasskeys(tx, user.id, { kind: 'covered', by: 'workos-relink' });
  }
  // Delegated credentials prove the removed methods, not the WorkOS claim:
  // a personal ChatGPT connection (the removed OpenAI method's grant) and
  // live platform bot grants must not outlive the settlement that replaced
  // their methods. Clear them when the claim is unproven or an OpenAI or
  // Discord method was among those replaced.
  if (
    claimsUnprovenAccount ||
    removed.some(row => row.provider === 'openai' || row.provider === 'discord')
  ) {
    await clearOpenAiChatGptConnection(openAiChatGptPersonalOwner(user.id), tx);
    await tx
      .update(platform_bot_grants)
      .set({
        provider_account_id: null,
        revoked_at: sql`coalesce(${platform_bot_grants.revoked_at}, now())`,
      })
      .where(eq(platform_bot_grants.kilo_user_id, user.id));
    if (removed.some(row => row.provider === 'discord')) {
      await tx
        .update(kilocode_users)
        .set({ discord_server_membership_verified_at: null })
        .where(eq(kilocode_users.id, user.id));
    }
  }
  // The claim's full UTS revocation and session end are queued ahead of the relink: effects drain
  // in source-version order, and the pending effects keep the next mirror snapshot back until
  // both settled, so a delayed revocation never ends the sessions the replacement method issues.
  // The relink carries the account's whole method set, so no standalone removal is queued.
  // Without the authority switch, the events still retire the account's read-proxy tokens.
  await enqueueUserAuthority(
    tx,
    updatedUser.id,
    ...(claimsUnprovenAccount
      ? [{ kind: 'revoke', body: { actor, reason: 'account_reset' } } as const]
      : []),
    { kind: 'end-browser-sessions', body: { actor, reason: 'workos_relink' } },
    workosRelinkAuthorityEvent(
      {
        providerSubject: args.provider_account_id,
        verifiedEmail: user.google_user_email,
        workosConnectionId,
        deletePasskeys: claimsUnprovenAccount,
      },
      actor
    )
  );
  return {
    outcome: 'settled',
    user: syncedUser,
    linkedAt: linked.created_at,
    // The other sign-in methods the link removed, each named once in a stable order. A stale
    // WorkOS row it replaces is the same method.
    replacedProviders: [
      ...new Set(removed.map(row => row.provider).filter(provider => provider !== 'workos')),
    ].sort(),
    revokedDeviceSessionIds,
  };
}

/** Drops the device sessions a committed settlement revoked and closes their realtime channels. */
export async function releaseWorkosSettlement(settled: WorkosSettlement): Promise<void> {
  if (settled.revokedDeviceSessionIds.length === 0) return;
  for (const sessionId of settled.revokedDeviceSessionIds) invalidateDeviceSession(sessionId);
  await scheduleDeviceSessionRealtimeClose({ kiloUserId: settled.user.id });
}

/** Tells the account owner that an SSO sign-in replaced their previous sign-in methods. */
export async function announceWorkosSettlement(
  args: Pick<CreateOrUpdateUserArgs, 'google_user_email' | 'display_name'>,
  settled: WorkosSettlement
): Promise<void> {
  await scheduleSecurityNotice(
    settled.user,
    {
      type: 'sign_in_method_linked',
      provider: 'workos',
      linkedIdentity: {
        email: args.google_user_email,
        displayName: args.display_name ?? null,
      },
      linkedAt: new Date(settled.linkedAt),
      change: { kind: 'sso_settled', replacedProviders: settled.replacedProviders },
    },
    await currentSecurityNoticeRequest()
  );
}

const SALES_DEMO_MEMBER_ID_PREFIX = 'sales-demo-member-';

/**
 * Whether an existing account must not complete sign-in or receive a provider
 * row through matching. Synthetic sales-demo members are shared rows with
 * external display emails and no auth providers, so they stay non-authenticating
 * even when a legacy row has not been stamped blocked yet.
 */
function refusesAccountSignIn(user: Pick<User, 'id' | 'blocked_at' | 'blocked_reason'>): boolean {
  return isBlockedAccount(user) || user.id.startsWith(SALES_DEMO_MEMBER_ID_PREFIX);
}

export async function createOrUpdateUser(
  args: CreateOrUpdateUserArgs,
  turnstile_guid: UUID | undefined,
  autoLinkToExistingUser: boolean = false,
  requestHeaders?: Headers,
  affiliateTrackingId?: string | null,
  trackingContext?: CreateOrUpdateUserTrackingContext,
  deferSignInAnalytics?: boolean,
  verifyNewAccountAdmission?: () => Promise<boolean>,
  options: CreateOrUpdateUserOptions = {}
): Promise<CreateOrUpdateUserResult> {
  let newAccountTurnstileExists = false;
  if (options.newAccountOnly) {
    // Coalesce the three pre-Bouncer existence checks (provider, email, turnstile_guid) into
    // one fresh primary SQL query so races across caller planning cannot spend Bouncer/Stripe
    // quota while removing 2-3 serial DB round-trips.
    const deliveredEmail =
      args.provider === 'workos' ? getDeliveredEmailAddress(args.google_user_email) : null;
    const { rows } = await db.execute<{
      provider_exists: boolean;
      email_exists: boolean;
      turnstile_exists: boolean;
    }>(sql`
      SELECT
        EXISTS (
          SELECT 1 FROM ${user_auth_provider}
          WHERE ${user_auth_provider.provider} = ${args.provider}
            AND ${user_auth_provider.provider_account_id} = ${args.provider_account_id}
        ) AS provider_exists,
        EXISTS (
          SELECT 1 FROM ${kilocode_users}
          WHERE ${kilocode_users.google_user_email} = ${args.google_user_email}
            ${
              deliveredEmail !== null
                ? sql`OR ${kilocode_users.google_user_email} = ${deliveredEmail}
                      OR lower(${kilocode_users.google_user_email}) = ${deliveredEmail}`
                : sql``
            }
        ) AS email_exists,
        ${
          turnstile_guid !== undefined
            ? sql`EXISTS (SELECT 1 FROM ${kilocode_users} WHERE ${kilocode_users.id} = ${turnstile_guid})`
            : sql`false`
        } AS turnstile_exists
    `);
    const precheck = rows[0];
    if (precheck?.provider_exists || precheck?.email_exists) {
      return failureResult('EMAIL-ALREADY-USED');
    }
    newAccountTurnstileExists = Boolean(precheck?.turnstile_exists);
  }
  const existingUser = options.newAccountOnly ? null : await findAndSyncExistingUser(args);
  if (existingUser) {
    if (refusesAccountSignIn(existingUser)) return failureResult('BLOCKED');
    let verifiedSsoAuthority: SsoDomainAuthority | undefined;
    if (options.forbidSsoRequiredDomain) {
      const domain = getLowerDomainFromEmail(existingUser.google_user_email);
      if (!domain) return failureResult('SYSTEM_ERROR');
      const domainCheck = await db.transaction(async tx => {
        await lockSsoDomainAuthorities(tx, [domain]);
        try {
          return await resolveSsoAuthorityForDomain(domain, tx);
        } catch {
          return null;
        }
      });
      if (domainCheck === null) return failureResult('SIGNUP-UNAVAILABLE');
      if (domainCheck.status === 'required') throw new SsoRequiredDomainError();
      if (domainCheck.status !== 'not_required') return failureResult('SIGNUP-UNAVAILABLE');
      verifiedSsoAuthority = domainCheck;
    }
    if (deferSignInAnalytics) {
      return successResult({
        user: existingUser,
        isNew: false,
        ...(verifiedSsoAuthority ? { verifiedSsoAuthority } : {}),
        deferredSignInEvent: {
          distinctId: existingUser.google_user_email,
          event: 'user_signed_in',
          properties: {
            name: existingUser.google_user_name,
            hosted_domain: existingUser.hosted_domain,
            provider: args.provider,
            id: existingUser.id,
          },
        },
      });
    }

    // User signed in or is being updated
    posthogClient.capture({
      distinctId: existingUser.google_user_email,
      event: 'user_signed_in',
      properties: {
        name: existingUser.google_user_name,
        hosted_domain: existingUser.hosted_domain,
        provider: args.provider,
        id: existingUser.id,
      },
    });
    return successResult({
      user: existingUser,
      isNew: false,
      ...(verifiedSsoAuthority ? { verifiedSsoAuthority } : {}),
    });
  }

  // check to see if we have a user with the same email. An identity provider may
  // send a different casing than the stored address; missing the account here
  // would fall through to signup and be refused as EMAIL-ALREADY-USED.
  const userByEmail = options.newAccountOnly
    ? undefined
    : ((await findUserByEmail(args.google_user_email)) ??
      (args.provider === 'workos'
        ? await findUserBySignInCodeEmail(args.google_user_email)
        : undefined));
  if (userByEmail) {
    if (options.newAccountOnly) return failureResult('EMAIL-ALREADY-USED');
    if (refusesAccountSignIn(userByEmail)) return failureResult('BLOCKED');
    const existingProviders = await getUserAuthProviders(userByEmail.id);
    const hasThisProvider = existingProviders.some(p => p.provider === args.provider);
    const onlyHasFakeLogin =
      existingProviders.length === 1 && existingProviders[0].provider === 'fake-login';

    // Link this new provider to the existing user if they don't already have it.
    // WorkOS profile IDs can change when an organization's SSO connection is
    // recreated, so a verified SSO callback may also replace a stale WorkOS ID.
    // fake-login is placeholder auth (dev-only) - always allow upgrading from it.
    // Callers pass autoLinkToExistingUser=true only when the credential proves
    // ownership of the email (consumed magic-link/code, or a provider-asserted
    // email_verified claim). Proof authorizes the link; without proof the
    // sign-in keeps the DIFFERENT-OAUTH refusal below.
    //
    // Linking into an existing account also requires that the account holds a
    // method that proved its primary address under the mailbox-proof rules.
    // An account with no provider row predates provider rows or follows an
    // admin reset, and the email auto-link is its only way in, so it counts.
    // Sign-in through the account's own provider resolves by provider identity
    // above and never reaches this requirement.
    //
    // WorkOS SSO settlement keeps its existing behavior: an SSO-required hosted
    // domain is the only path into the account, and its authority-gated callback
    // proves the organization controls it, so it always resolves (relaying a
    // stale profile ID when one is stored).
    const mailboxStanding = await mailboxProofStanding(db, userByEmail, existingProviders);
    const accountHasVerifiedPrimaryAddress = mailboxStanding.verified;
    const accountQuarantined = mailboxStanding.quarantined;
    // A lazy proof is resolved only when it can change the outcome: a different
    // provider type on an account that verified its address. Otherwise the
    // sign-in is refused or resolved for reasons the proof cannot affect, and
    // asking a provider for it would only cost a request.
    const proofDecides = !hasThisProvider && accountHasVerifiedPrimaryAddress && !onlyHasFakeLogin;
    const provesEmailOwnership =
      autoLinkToExistingUser ||
      (proofDecides && options.resolveEmailProof ? await options.resolveEmailProof() : false);
    const workosSettles = args.provider === 'workos' && provesEmailOwnership;
    const shouldLink =
      !accountQuarantined &&
      (workosSettles ||
        (!hasThisProvider &&
          (onlyHasFakeLogin || (provesEmailOwnership && accountHasVerifiedPrimaryAddress))));

    if (shouldLink) {
      let linkedUser = userByEmail;
      let verifiedSsoAuthority: SsoDomainAuthority | undefined;
      if (args.provider === 'workos') {
        if (refusesAccountSignIn(userByEmail)) {
          return failureResult('BLOCKED');
        }
        if (await requiresWebAuthorityHold(userByEmail.id)) throw new WebAuthorityHoldUnavailable();
        // A sign-in that settles onto the WorkOS row it already has is a
        // no-op re-link, which stays silent (.specs/account-linking.md).
        const isNewWorkosLink = !existingProviders.some(
          p => p.provider === 'workos' && p.provider_account_id === args.provider_account_id
        );
        // Precompute the deletion HMAC outside the locked writer so STS secret revalidation
        // cannot stall the row lock.
        const precomputedWorkosHmac = await precomputeDeletionEmailHmac(
          userByEmail.google_user_email
        );
        const hashOpenAiIdentity = await prepareOpenAiIdentityHasher();
        // The settlement locks the account row before it replaces its methods, matching the UTS
        // resolve path, and re-checks the status and deletion fence on the locked row.
        const settled = await withWebAuthorityWriter(async tx => {
          const [locked] = await tx
            .select()
            .from(kilocode_users)
            .where(eq(kilocode_users.id, userByEmail.id))
            .for('update');
          if (!locked || refusesAccountSignIn(locked)) return { outcome: 'refused' } as const;
          const fence = await deletionFenceVerdict({
            email: locked.google_user_email,
            userId: locked.id,
            executor: tx,
            precomputed: precomputedWorkosHmac,
          });
          // A fence that could not be evaluated is retryable; only an active deletion refuses.
          if (fence === 'unavailable') return { outcome: 'unavailable' } as const;
          if (fence === 'active') return { outcome: 'refused' } as const;
          // Recheck domain SSO authority under its lock in the settlement
          // transaction: the pre-write resolution can lose the domain to a
          // concurrent claim/release, and a later refusal cannot undo a link.
          if (args.organization_id) {
            const domain = getLowerDomainFromEmail(locked.google_user_email);
            if (!domain) return { outcome: 'refused' } as const;
            await lockSsoDomainAuthorities(tx, [domain]);
            const authority = await resolveSsoAuthorityForDomain(domain, tx);
            if (
              authority.status !== 'required' ||
              authority.workosOrganizationId !== args.organization_id
            )
              return { outcome: 'refused' } as const;
          }
          return settleWorkosMethod(tx, locked, args, {
            workosConnectionId: args.connection_id ?? null,
            hashOpenAiIdentity,
          });
        });
        if (settled.outcome === 'unavailable') return failureResult('SIGNUP-UNAVAILABLE');
        if (settled.outcome === 'refused') return failureResult('BLOCKED');
        linkedUser = settled.user;
        evictBotInferenceTokens({ subject: settled.user.id });
        await releaseWorkosSettlement(settled);
        if (isNewWorkosLink) await announceWorkosSettlement(args, settled);
      } else {
        // `forbidSsoRequiredDomain` recheck under the account-row lock in the
        // linking transaction, mirroring the existing-account branch above:
        // a domain that flipped to SSO-required after the caller's pre-check
        // must refuse the auto-link before any provider row is written.
        let ssoDomainUnavailable = false;
        const linkResult = await linkAccountToExistingUser(userByEmail.id, args, {
          assertAuthorized: async tx => {
            const [locked] = await tx
              .select({
                id: kilocode_users.id,
                google_user_email: kilocode_users.google_user_email,
                blocked_at: kilocode_users.blocked_at,
                blocked_reason: kilocode_users.blocked_reason,
                web_session_pepper: kilocode_users.web_session_pepper,
              })
              .from(kilocode_users)
              .where(eq(kilocode_users.id, userByEmail.id))
              .limit(1);
            if (!locked || refusesAccountSignIn(locked)) return false;
            if (
              options.expectedRecoveryBinding === null ||
              (options.expectedRecoveryBinding !== undefined &&
                !isBrowserSessionBindingCurrent(
                  options.expectedRecoveryBinding,
                  locked.web_session_pepper ?? null
                ))
            ) {
              throw new RecoveryBindingMismatchError();
            }
            if (options.forbidSsoRequiredDomain) {
              const domain = getLowerDomainFromEmail(userByEmail.google_user_email);
              if (!domain) {
                ssoDomainUnavailable = true;
                return false;
              }
              await lockSsoDomainAuthorities(tx, [domain]);
              let authority;
              try {
                authority = await resolveSsoAuthorityForDomain(domain, tx);
              } catch {
                ssoDomainUnavailable = true;
                return false;
              }
              if (authority.status === 'required') throw new SsoRequiredDomainError();
              if (authority.status !== 'not_required') {
                ssoDomainUnavailable = true;
                return false;
              }
              verifiedSsoAuthority = authority;
            }
            const currentProviders = await tx
              .select({
                provider: user_auth_provider.provider,
                email: user_auth_provider.email,
                hosted_domain: user_auth_provider.hosted_domain,
                provider_account_id: user_auth_provider.provider_account_id,
                uts_import_proof: user_auth_provider.uts_import_proof,
              })
              .from(user_auth_provider)
              .where(eq(user_auth_provider.kilo_user_id, userByEmail.id));
            const currentOnlyHasFakeLogin =
              currentProviders.length === 1 && currentProviders[0].provider === 'fake-login';
            const standing = await mailboxProofStanding(tx, locked, currentProviders);
            return (
              !standing.quarantined &&
              (workosSettles || currentOnlyHasFakeLogin || standing.verified)
            );
          },
        });
        if (!linkResult.success) {
          if (ssoDomainUnavailable) return failureResult('SIGNUP-UNAVAILABLE');
          return { success: false, error: linkResult.error };
        }
      }
      // Successfully linked account, return the existing user
      if (deferSignInAnalytics) {
        return successResult({
          user: linkedUser,
          isNew: false,
          ...(verifiedSsoAuthority ? { verifiedSsoAuthority } : {}),
          deferredSignInEvent: {
            distinctId: userByEmail.google_user_email,
            event: 'user_signed_in_with_different_id_and_auto_linked',
            properties: {
              existing_name: userByEmail.google_user_name,
              existing_hosted_domain: userByEmail.hosted_domain,
              existing_id: userByEmail.id,
              new_provider: args.provider,
              new_provider_account_id: args.provider_account_id,
              new_name: args.google_user_name,
              new_email: args.google_user_email,
              new_image_url: args.google_user_image_url,
              new_hosted_domain: args.hosted_domain,
            },
          },
        });
      }

      posthogClient.capture({
        distinctId: userByEmail.google_user_email,
        event: 'user_signed_in_with_different_id_and_auto_linked',
        properties: {
          existing_name: userByEmail.google_user_name,
          existing_hosted_domain: userByEmail.hosted_domain,
          existing_id: userByEmail.id,
          new_provider: args.provider,
          new_provider_account_id: args.provider_account_id,
          new_name: args.google_user_name,
          new_email: args.google_user_email,
          new_image_url: args.google_user_image_url,
          new_hosted_domain: args.hosted_domain,
        },
      });
      return successResult({
        user: linkedUser,
        isNew: false,
        ...(verifiedSsoAuthority ? { verifiedSsoAuthority } : {}),
      });
    } else {
      // User signed in with a different ID, but same email
      posthogClient.capture({
        distinctId: userByEmail.google_user_email,
        event: 'user_signed_in_with_different_id',
        properties: {
          existing_name: userByEmail.google_user_name,
          existing_hosted_domain: userByEmail.hosted_domain,
          existing_id: userByEmail.id,
          new_provider: args.provider,
          new_provider_account_id: args.provider_account_id,
          new_name: args.google_user_name,
          new_email: args.google_user_email,
          new_image_url: args.google_user_image_url,
          new_hosted_domain: args.hosted_domain,
        },
      });
      // Record the sign-ins the primary-address requirement held back, so they
      // are distinguishable from every other different-account refusal. A
      // refusal from the provider already on the account is not this
      // requirement's outcome, so it stays out.
      const skippedByPrimaryAddress =
        !hasThisProvider &&
        !workosSettles &&
        autoLinkToExistingUser &&
        !onlyHasFakeLogin &&
        !accountHasVerifiedPrimaryAddress;
      if (skippedByPrimaryAddress) {
        posthogClient.capture({
          distinctId: userByEmail.google_user_email,
          event: 'auto_link_skipped_unverified_primary_address',
          properties: {
            existing_provider_count: existingProviders.length,
            existing_providers: existingProviders.map(p => p.provider),
            new_provider: args.provider,
          },
        });
      }
      return {
        success: false,
        error: 'DIFFERENT-OAUTH',
        targetUserId: userByEmail.id,
        accountHasVerifiedPrimaryAddress,
        providerAlreadyPresent: hasThisProvider,
      } satisfies DifferentOAuthFailure;
    }
  }

  // A new account reserves its primary email here, so verified mailbox control
  // is required first. Providers whose identity is a pinned-issuer verified ID
  // token carrying the account email (OpenAI, Claude), provider-authenticated
  // SSO (WorkOS, authority-gated in `sso.ts`), the dev-only fake login, and
  // consumed-mailbox email sign-in are exempt; every other provider reaches
  // this point only with an attested `email_verified`. An existing account or
  // stable provider link returned above and never consults this gate.
  const emailReservationExempt =
    options.skipSignupAdmission === true ||
    args.provider === 'workos' ||
    args.provider === 'fake-login' ||
    args.provider === 'email' ||
    args.provider === 'openai' ||
    args.provider === 'claude';
  if (!emailReservationExempt && args.email_verified === false) {
    return failureResult('EMAIL-REQUIRED');
  }

  // Refuse before signup admission and Stripe; recheck under the write lock below.
  let openAiHmac: string | undefined;
  if (args.provider === 'openai') {
    const hashIdentity = await prepareOpenAiIdentityHasher();
    if (hashIdentity instanceof Error) return failureResult('SIGNUP-UNAVAILABLE');
    openAiHmac = hashIdentity(args.provider_account_id);
    if (await isBlockedOpenAiIdentity(openAiHmac, null))
      return failureResult(PENDING_LINK_FAILURES.accountAlreadyLinked);
  }

  const normalizedEmail = normalizeEmail(args.google_user_email);
  const operationId = signupOperationId(normalizedEmail);

  // Never fall through to the insert: its dedup misses legacy rows with a NULL
  // normalized_email that findUserByNormalizedEmail matches case-insensitively.
  if (args.provider === 'email' && isEmailSignupDisabled()) {
    const matchingUser = await findUserByNormalizedEmail(args.google_user_email);
    console.info('[auth] Signup creation outcome', {
      operationId,
      outcome: 'rejected',
      reason: matchingUser ? 'email_already_used' : 'email_signup_disabled',
    });
    return failureResult(matchingUser ? 'EMAIL-ALREADY-USED' : 'EMAIL-SIGNUP-DISABLED');
  }

  if (
    turnstile_guid &&
    (options.newAccountOnly
      ? newAccountTurnstileExists
      : Boolean(await findUserById(turnstile_guid)))
  )
    throw new Error('Abuser warning: turnstile guid reuse detected ' + turnstile_guid);

  const signupIp = requestHeaders ? (getTrustedSignupClientIp(requestHeaders) ?? null) : null;
  if (verifyNewAccountAdmission && !(await verifyNewAccountAdmission())) {
    console.info('[auth] Signup creation outcome', {
      operationId,
      outcome: 'rejected',
      reason: 'native_admission',
    });
    return failureResult(ADMISSION_REQUIRED);
  }
  const bouncerIp = signupIp ?? undefined;

  // Start the UTS email-exists check beside Bouncer's verdict; it is awaited only at its
  // existing check point below, so Bouncer's refusal keeps its exact precedence and Stripe
  // still starts only after both admissions pass. The catch keeps the null (unavailable)
  // shape, so an early Bouncer return can never leave an unhandled rejection.
  const pendingEmailExists = webAccountCopyEnabled()
    ? Promise.resolve(
        webMirrorAccountOperator()?.emailExists(getDeliveredEmailAddress(args.google_user_email))
      ).catch(() => null)
    : undefined;

  // A preview or staging deployment calls no Bouncer, so it admits signups as development does.
  if (!IS_DEVELOPMENT && bouncerEnabledForDeployment() && !options.skipSignupAdmission) {
    // Subdomains of one registrable domain share Bouncer's domain counter.
    const emailHost = normalizedEmail.slice(normalizedEmail.lastIndexOf('@') + 1);
    const verdict = bouncerIp
      ? await signupDecide({
          operationId,
          ip: bouncerIp,
          ja4: normalizeJa4(requestHeaders?.get('x-vercel-ja4-digest')),
          method: args.provider,
          emailDomain: getDomain(emailHost, { allowPrivateDomains: true }) ?? emailHost,
        })
      : null;
    console.info('[auth] Bouncer signup admission', {
      operationId,
      enforced: verdict?.enforced ?? false,
      available: verdict !== null,
      flags: verdict?.flags ?? [],
    });
    if (verdict === null) {
      console.info('[auth] Signup creation outcome', {
        operationId,
        outcome: 'rejected',
        reason: bouncerIp ? 'bouncer_unavailable' : 'signup_ip_unavailable',
      });
      return failureResult('SIGNUP-UNAVAILABLE');
    }
    if (verdict.enforced) {
      console.info('[auth] Signup creation outcome', {
        operationId,
        outcome: 'rejected',
        reason: 'bouncer',
        code: verdict.code,
      });
      if (verdict.code === 'signup_rate_limited') return failureResult('SIGNUP-RATE-LIMITED');
      return {
        success: false,
        error: 'SIGNUP-STEP-UP',
        methods: knownSignupStepUpMethods(verdict.methods),
      } satisfies SignupStepUpFailure;
    }
  }
  if (options.skipSignupAdmission) {
    // A skipped security gate must be auditable, not silent.
    console.info('[auth] Signup admission skipped for a trusted machine path', {
      operationId,
      method: args.provider,
    });
  }
  if (webAccountCopyEnabled()) {
    const exists = await pendingEmailExists;
    if (exists === true) return failureResult('EMAIL-ALREADY-USED');
    if (exists !== false) return failureResult('SIGNUP-UNAVAILABLE');
  }
  const newUserId = turnstile_guid ?? randomUUID();

  // New user creation path — Stripe customer is created before the DB
  // transaction because stripe_customer_id is NOT NULL. Overlap deletion HMAC
  // precomputation with Stripe so STS secret revalidation never stalls inside
  // the SSO-domain / account-insert transaction.
  const [stripeCustomer, precomputedSignupHmac, precomputedSubjectKey] = await Promise.all([
    createStripeCustomer({
      email: args.google_user_email,
      name: args.google_user_name,
      metadata: { kiloUserId: newUserId },
    }).catch(error => {
      console.info('[auth] Signup creation outcome', {
        operationId,
        outcome: 'failed',
        reason: 'stripe',
      });
      throw error;
    }),
    precomputeDeletionEmailHmac(args.google_user_email),
    // Key the import subject beside Stripe and the deletion HMAC, outside the signup
    // transaction, so the marker write under its locks never reads the STS secret. A
    // keying failure stays unkeyed here and retries inside the transaction, where the
    // failure keeps its exact place (and its Stripe cleanup) instead of leaking a customer.
    webAccountCopyEnabled() && args.provider !== 'fake-login'
      ? keyUtsImportSubjects([newUserId])
          .then(keys => keys[0])
          .catch(() => undefined)
      : Promise.resolve(undefined),
  ]);

  const validatedImageUrl = validHttpsImageUrl(args.google_user_image_url) ?? '';
  const newUser = {
    id: newUserId,
    google_user_email: args.google_user_email,
    google_user_name: args.google_user_name,
    google_user_image_url: validatedImageUrl,
    hosted_domain: args.hosted_domain,
    is_admin: shouldAutoProvisionPlatformAdmin(
      args.google_user_email,
      args.hosted_domain,
      allow_fake_login
    ),
    stripe_customer_id: stripeCustomer.id,
    signup_ip: signupIp,
    openrouter_upstream_safety_identifier: generateOpenRouterUpstreamSafetyIdentifier(newUserId),
    openrouter_downstream_safety_identifier:
      generateOpenRouterDownstreamSafetyIdentifier(newUserId),
    vercel_downstream_safety_identifier: generateVercelDownstreamSafetyIdentifier(newUserId),
    normalized_email: normalizedEmail,
    email_domain: extractEmailDomain(args.google_user_email),
  } satisfies typeof kilocode_users.$inferInsert;

  type TxResult = Result<{ user: User }, UserSettlementError>;
  let txResult: TxResult;
  let caughtError: unknown;
  let verifiedSignupSsoAuthority: SsoDomainAuthority | undefined;
  try {
    const writeSignup = async (tx: DrizzleTransaction): Promise<TxResult> => {
      const sso = options.ssoSignup;
      const workosDomain =
        args.provider === 'workos' && args.organization_id
          ? getLowerDomainFromEmail(args.google_user_email)
          : undefined;
      if (workosDomain === null) return failureResult('SYSTEM_ERROR');
      if (sso) {
        // Match the existing WorkOS settlement's order before the membership insert takes locks.
        await lockOrganizationMembershipMutation(tx, sso.organizationId, newUserId);
        await lockOrganizationGroupPolicy(tx, sso.organizationId);
        await tx
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.id, sso.organizationId))
          .for('key share');
      }
      if (sso || workosDomain !== undefined) {
        await lockSsoDomainAuthorities(tx, [sso?.domain, workosDomain]);
      }
      if (workosDomain !== undefined) {
        const authority = await resolveSsoAuthorityForDomain(workosDomain, tx);
        if (
          authority.status !== 'required' ||
          authority.workosOrganizationId !== args.organization_id
        )
          return failureResult('SYSTEM_ERROR');
      }
      if (sso) {
        const authority = await resolveSsoAuthorityForDomain(sso.domain, tx);
        if (
          authority.status !== 'required' ||
          authority.sourceOrganizationId !== sso.organizationId
        )
          return failureResult('SYSTEM_ERROR');
      }
      if (options.forbidSsoRequiredDomain) {
        const domain = getLowerDomainFromEmail(args.google_user_email);
        if (!domain) return failureResult('SYSTEM_ERROR');
        await lockSsoDomainAuthorities(tx, [domain]);
        let authority;
        try {
          authority = await resolveSsoAuthorityForDomain(domain, tx);
        } catch {
          return failureResult('SIGNUP-UNAVAILABLE');
        }
        if (authority.status === 'required') throw new SsoRequiredDomainError();
        if (authority.status !== 'not_required') return failureResult('SIGNUP-UNAVAILABLE');
        verifiedSignupSsoAuthority = authority;
      }
      const dedupResult = await checkNormalizedEmailUnique(
        args.google_user_email,
        newUser.normalized_email,
        tx
      );
      if (!dedupResult.success) return dedupResult;

      const fence = await deletionFenceVerdict({
        email: args.google_user_email,
        executor: tx,
        precomputed: precomputedSignupHmac,
      });
      // A fence that could not be evaluated is retryable; only an active deletion refuses.
      if (fence === 'unavailable') return failureResult('SIGNUP-UNAVAILABLE');
      if (fence === 'active') return failureResult('SYSTEM_ERROR');

      if (openAiHmac && (await isBlockedOpenAiIdentity(openAiHmac, null, tx)))
        return failureResult(PENDING_LINK_FAILURES.accountAlreadyLinked);

      const [inserted] = await tx
        .insert(kilocode_users)
        .values({ ...newUser, created_at: sql`now()` })
        .returning();
      assert(inserted, 'Failed to save new user');

      const importProof = sso ? sso.proof : options.utsImportProof;
      await tx.insert(user_auth_provider).values({
        kilo_user_id: inserted.id,
        provider: args.provider,
        provider_account_id: args.provider_account_id,
        avatar_url: validatedImageUrl,
        email: args.google_user_email,
        display_name: args.display_name ?? null,
        hosted_domain: args.hosted_domain,
        created_at: sql`now()`,
        ...(importProof ? { uts_import_proof: importProof } : {}),
      });
      if (
        sso &&
        !(await addSsoUserToOrganization(sso.organizationId, inserted.id, { isNewUser: true, tx }))
      )
        tx.rollback();

      if (webAccountCopyEnabled() && args.provider !== 'fake-login') {
        await advanceUserAuthorityVersion(tx, inserted.id, { precomputedSubjectKey });
      }
      return successResult({ user: inserted });
    };
    txResult = webAccountCopyEnabled()
      ? await withWebAuthorityWriter(writeSignup)
      : await db.transaction(writeSignup);
  } catch (error) {
    caughtError = error;
    txResult = failureResult('SYSTEM_ERROR');
  }

  // Clean up the Stripe customer when signup didn't succeed (thrown error
  // or returned failure like a normalized-email uniqueness rejection).
  if (!txResult.success) {
    console.info('[auth] Signup creation outcome', {
      operationId,
      outcome: caughtError ? 'failed' : 'rejected',
      reason: txResult.error,
    });
    await deleteStripeCustomer(stripeCustomer.id).catch(cleanupErr =>
      captureException(cleanupErr, {
        tags: { source: 'signup-stripe-cleanup' },
        extra: { stripeCustomerId: stripeCustomer.id },
      })
    );
    if (caughtError) throw caughtError;
    return txResult;
  }
  const savedUser = txResult.user;
  if (options.ssoSignup) {
    invalidateProfileRedirectPathCache(savedUser.id);
  }
  console.info('[auth] Signup creation outcome', {
    operationId,
    outcome: 'created',
  });

  // User created event in PostHog
  posthogClient.capture({
    event: 'user_created',
    distinctId: savedUser.google_user_email,
    properties: {
      id: savedUser.id,
      google_user_email: savedUser.google_user_email,
      google_user_name: savedUser.google_user_name,
      created_at: savedUser.created_at,
      hosted_domain: savedUser.hosted_domain,
      stripe_customer_id: savedUser.stripe_customer_id,
      provider: args.provider,
      $set_once: {
        user_id: savedUser.id,
        email: savedUser.google_user_email,
        name: savedUser.google_user_name,
        user_created_at: savedUser.created_at,
        hosted_domain: savedUser.hosted_domain,
        stripe_id: savedUser.stripe_customer_id,
      },
    },
  });

  // Set up user identification via user ID
  posthogClient.alias({
    distinctId: savedUser.google_user_email,
    alias: savedUser.id,
  });

  // Discord guild verification is best-effort (it swallows its own failures) and nothing reads
  // its result here, so it runs after the response instead of holding the signup on it.
  await runAfterResponse(() =>
    tryVerifyDiscordGuildMembership(args.provider, args.provider_account_id, savedUser.id)
  );
  await recordSignupImpactTracking({
    user: savedUser,
    affiliateTrackingId,
    trackingContext,
  });

  return successResult({
    user: savedUser,
    isNew: true,
    ...(verifiedSignupSsoAuthority ? { verifiedSsoAuthority: verifiedSignupSsoAuthority } : {}),
  });
}

export type LinkAccountTransactionHooks = {
  /**
   * Optional pre-transaction preparation (such as KMS sealing key creation)
   * executed after pre-lock ownership checks and before any database row lock
   * is acquired. Throwing aborts linking before any row is written.
   */
  beforeTx?: () => Promise<void>;
  /**
   * Optional authorization predicate evaluated inside the linking transaction
   * after `kilocode_users` is locked `FOR UPDATE` and before `user_auth_provider`
   * is inserted. Returning `false` aborts the transaction with `LINKING-FAILED`.
   */
  assertAuthorized?: (tx: DrizzleTransaction) => Promise<boolean>;
  /**
   * Optional follow-up write executed on the same transaction right after
   * `user_auth_provider` is inserted so both rows commit or roll back atomically.
   */
  afterLinkInTx?: (tx: DrizzleTransaction) => Promise<void>;
};

export type LinkAccountOptions = {
  utsImportProof?: UserAuthProvider['uts_import_proof'];
  auditRequest?: { route: string; ip: string | null };
  noticeRequest?: Awaited<ReturnType<typeof currentSecurityNoticeRequest>>;
  /** The SSO authority resolved while authorizing this link, reused for the audit row. */
  ssoAuthority?: SsoDomainAuthority | null;
  /** A user record already fetched by the caller, reused when its id matches. */
  existingUser?: User;
};

export async function linkAccountToExistingUser(
  existingKiloUserId: string,
  authProviderData: CreateOrUpdateUserArgs,
  txHooks?: LinkAccountTransactionHooks,
  options?: LinkAccountOptions
): Promise<Result<{ user: User }, UserSettlementError>> {
  // Verify the existing user exists
  const prefetchedUser = options?.existingUser;
  const existingUser =
    prefetchedUser?.id === existingKiloUserId
      ? { ...prefetchedUser }
      : await findUserById(existingKiloUserId);
  if (!existingUser) return failureResult('USER-NOT-FOUND');

  const fence = await deletionFenceVerdict({
    email: authProviderData.google_user_email,
    userId: existingKiloUserId,
  });
  // A fence that could not be evaluated is retryable; only an active deletion refuses.
  if (fence === 'unavailable') return failureResult('SIGNUP-UNAVAILABLE');
  if (fence === 'active') return failureResult('SYSTEM_ERROR');

  const providersBeforeLink = await getUserAuthProviders(existingKiloUserId);
  const isNoOpRelink = providersBeforeLink.some(
    p =>
      p.provider === authProviderData.provider &&
      p.provider_account_id === authProviderData.provider_account_id
  );

  // Link the new auth provider to the existing user
  const linkResult = await linkAuthProviderToUser(
    {
      kilo_user_id: existingKiloUserId,
      provider: authProviderData.provider,
      provider_account_id: authProviderData.provider_account_id,
      email: authProviderData.google_user_email,
      avatar_url: validHttpsImageUrl(authProviderData.google_user_image_url) ?? '',
      display_name: authProviderData.display_name ?? null,
      hosted_domain: authProviderData.hosted_domain,
      ...(options?.utsImportProof !== undefined
        ? { uts_import_proof: options.utsImportProof }
        : {}),
    },
    txHooks
  );

  if (!linkResult.success) {
    // ACCOUNT-ALREADY-LINKED and PROVIDER-ALREADY-LINKED are expected user
    // errors; only LINKING-FAILED indicates a system failure worth Sentry.
    if (linkResult.error === PENDING_LINK_FAILURES.linkingFailed) {
      captureException(new Error(`Account linking failed: ${linkResult.error}`), {
        tags: {
          operation: 'account_linking',
          provider: authProviderData.provider,
        },
        extra: {
          error_code: linkResult.error,
        },
      });
    }

    return linkResult;
  }

  const hostedDomainChanged =
    authProviderData.hosted_domain !== null &&
    existingUser.hosted_domain !== authProviderData.hosted_domain;
  const validatedImageUrl = validHttpsImageUrl(authProviderData.google_user_image_url);
  const imageUrlChanged =
    existingUser.avatar_edited_at === null &&
    validatedImageUrl !== null &&
    existingUser.google_user_image_url !== validatedImageUrl;
  const userEditedName = existingUser.display_name_edited_at !== null;
  const backfilledName =
    userEditedName && isSearchableDisplayName(existingUser.google_user_name)
      ? null
      : backfillSearchableDisplayName(
          existingUser.google_user_name,
          authProviderData.google_user_name,
          [existingUser.google_user_email, authProviderData.google_user_email],
          authProviderData.display_name
        );
  const stillAdmitted = stillAdmittedUser(existingUser.id);
  if (hostedDomainChanged) {
    const [updatedDomain] = await db
      .update(kilocode_users)
      .set({ hosted_domain: authProviderData.hosted_domain })
      .where(stillAdmitted)
      .returning({ id: kilocode_users.id });
    if (updatedDomain) {
      existingUser.hosted_domain = authProviderData.hosted_domain;
    }
  }
  if (backfilledName !== null) {
    // Guard unlocked writes against racing with a concurrent user.updateProfile edit.
    const nameWhere =
      existingUser.display_name_edited_at !== null
        ? and(
            stillAdmitted,
            eq(kilocode_users.display_name_edited_at, existingUser.display_name_edited_at),
            eq(kilocode_users.google_user_name, existingUser.google_user_name)
          )
        : and(stillAdmitted, isNull(kilocode_users.display_name_edited_at));
    const [updatedName] = await db
      .update(kilocode_users)
      .set({ google_user_name: backfilledName })
      .where(nameWhere)
      .returning({ google_user_name: kilocode_users.google_user_name });
    if (updatedName) {
      existingUser.google_user_name = updatedName.google_user_name;
    }
  }
  if (imageUrlChanged) {
    const [updatedImage] = await db
      .update(kilocode_users)
      .set({ google_user_image_url: validatedImageUrl })
      .where(and(stillAdmitted, isNull(kilocode_users.avatar_edited_at)))
      .returning({ id: kilocode_users.id });
    if (updatedImage) {
      existingUser.google_user_image_url = validatedImageUrl;
    }
  }

  // Discord guild verification is best-effort (it swallows its own failures) and nothing reads
  // its result here, so it runs after the response instead of holding the link on it.
  await runAfterResponse(() =>
    tryVerifyDiscordGuildMembership(
      authProviderData.provider,
      authProviderData.provider_account_id,
      existingKiloUserId
    )
  );

  if (!isNoOpRelink) {
    // Read while the request is still in scope; the notice goes after the response.
    const noticeRequest = options?.noticeRequest ?? (await currentSecurityNoticeRequest());
    await recordSignInMethodChange({
      user: existingUser,
      change: 'link',
      provider: authProviderData.provider,
      request: options?.auditRequest ?? (await currentSignInMethodChangeAuditRequest()),
      ...(options?.ssoAuthority !== undefined ? { ssoAuthority: options.ssoAuthority } : {}),
    });

    // Only the call that wrote the link row reports it, and never the test login.
    if (authProviderData.provider !== 'fake-login' && linkResult.linkedAt !== null) {
      await scheduleSecurityNotice(
        existingUser,
        {
          type: 'sign_in_method_linked',
          provider: authProviderData.provider,
          linkedIdentity: {
            email: authProviderData.google_user_email,
            displayName: authProviderData.display_name ?? null,
          },
          linkedAt: new Date(linkResult.linkedAt),
          change: { kind: 'added' },
        },
        noticeRequest
      );
    }
  } else {
    // A relink of the identity already attached changes nothing, so it sends
    // no notice and writes no admin or organization record; the attempt still
    // gets its one auth row.
    await recordAuthEvent(options?.auditRequest ?? (await authAuditRequestFromCurrentRequest()), {
      action: 'auth.sign_in_method.link',
      outcome: 'success',
      userId: existingKiloUserId,
      method: authProviderData.provider,
      email: existingUser.google_user_email,
      metadata: { noop: true },
    });
  }

  // Log the account linking event
  posthogClient.capture({
    distinctId: existingUser.google_user_email,
    event: 'account_linked',
    properties: {
      existing_user_id: existingKiloUserId,
      linked_provider: authProviderData.provider,
      linked_email: authProviderData.google_user_email,
      linked_hosted_domain: authProviderData.hosted_domain,
    },
  });

  return successResult({ user: existingUser });
}

/**
 * Error thrown when soft-delete preconditions are not met.
 */
export class SoftDeletePreconditionError extends Error {
  readonly subscriptionKind?: LiveSoftDeleteSubscription['kind'];

  constructor(message: string, subscriptionKind?: LiveSoftDeleteSubscription['kind']) {
    super(message);
    this.name = 'SoftDeletePreconditionError';
    this.subscriptionKind = subscriptionKind;
  }
}

type SoftDeleteExecutor = typeof db | DrizzleTransaction;

export type LiveSoftDeleteSubscription =
  | { kind: 'kilo_pass'; subscriptionId: string }
  | { kind: 'kiloclaw'; subscriptionId: string; status: string };

/**
 * Batched live-subscription lookup for soft-delete preconditions. Kilo Pass
 * takes precedence over KiloClaw when a user holds both.
 */
export async function findLiveSoftDeleteSubscriptions(
  userIds: readonly string[],
  executor: SoftDeleteExecutor
): Promise<Map<string, LiveSoftDeleteSubscription>> {
  const blockers = new Map<string, LiveSoftDeleteSubscription>();
  if (userIds.length === 0) return blockers;

  const activeKiloPass = await executor
    .select({
      id: kilo_pass_subscriptions.id,
      kilo_user_id: kilo_pass_subscriptions.kilo_user_id,
    })
    .from(kilo_pass_subscriptions)
    .where(
      and(
        inArray(kilo_pass_subscriptions.kilo_user_id, [...userIds]),
        eq(kilo_pass_subscriptions.status, 'active'),
        eq(kilo_pass_subscriptions.cancel_at_period_end, false)
      )
    );

  for (const subscription of activeKiloPass) {
    if (!blockers.has(subscription.kilo_user_id)) {
      blockers.set(subscription.kilo_user_id, {
        kind: 'kilo_pass',
        subscriptionId: subscription.id,
      });
    }
  }

  const remainingUserIds = userIds.filter(userId => !blockers.has(userId));
  if (remainingUserIds.length === 0) return blockers;

  // Block soft-delete for any current live KiloClaw subscription. This includes
  // trialing — the user may have a running Fly instance, and deleting the
  // row without destroying the instance would orphan it.
  const liveClawSubscriptions = await executor
    .select({
      id: kiloclaw_subscriptions.id,
      user_id: kiloclaw_subscriptions.user_id,
      status: kiloclaw_subscriptions.status,
    })
    .from(kiloclaw_subscriptions)
    .where(
      and(
        inArray(kiloclaw_subscriptions.user_id, remainingUserIds),
        isNull(kiloclaw_subscriptions.transferred_to_subscription_id),
        inArray(kiloclaw_subscriptions.status, ['active', 'past_due', 'unpaid', 'trialing'])
      )
    );

  for (const subscription of liveClawSubscriptions) {
    if (!blockers.has(subscription.user_id)) {
      blockers.set(subscription.user_id, {
        kind: 'kiloclaw',
        subscriptionId: subscription.id,
        status: subscription.status,
      });
    }
  }

  return blockers;
}

export async function assertNoLiveSubscriptionsForSoftDelete(
  userId: string,
  executor: SoftDeleteExecutor
): Promise<void> {
  const blocker = (await findLiveSoftDeleteSubscriptions([userId], executor)).get(userId);
  if (!blocker) return;

  if (blocker.kind === 'kilo_pass') {
    throw new SoftDeletePreconditionError(
      `User ${userId} has an active Kilo Pass subscription. Cancel the subscription before deleting the account.`,
      'kilo_pass'
    );
  }

  throw new SoftDeletePreconditionError(
    `User ${userId} has a live KiloClaw subscription (${blocker.status}). Cancel the subscription before deleting the account.`,
    'kiloclaw'
  );
}

/**
 * Reject account deletion before external cleanup when the user has a
 * subscription that must be cancelled first. softDeleteUser repeats this
 * assertion in its transaction as the authoritative race-safe check.
 */
export async function assertUserCanBeSoftDeleted(userId: string): Promise<void> {
  await assertNoLiveSubscriptionsForSoftDelete(userId, db);
}

/**
 * The exact whitespace set stripped by JavaScript `String.prototype.trim`, so
 * the SQL address normalization trims the same characters as `normalizeEmail`.
 */
const normalizeEmailTrimChars =
  '\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

/**
 * The account's canonical address spellings. `user.normalized_email` can name
 * an address different from the current `google_user_email`, and both are
 * identity spellings for invitations.
 */
function buildNormalizedEmailTargets(emails: readonly (string | null | undefined)[]) {
  const addresses = new Set<string>();
  for (const email of emails) {
    if (typeof email === 'string') addresses.add(normalizeEmail(email));
  }
  return [...addresses];
}

/**
 * The SQL equivalent of `normalizeEmail`. Account erasure compares against it
 * in the DELETE predicates themselves, so rows committed before the delete
 * statement are matched at delete-statement time instead of against an earlier
 * snapshot of candidate ids.
 */
function normalizedEmailSql(address: SQLWrapper): SQL {
  const trimmed = sql`lower(btrim(${address}, ${normalizeEmailTrimChars}))`;
  const rawLocal = sql`regexp_replace(${trimmed}, '@[^@]*$', '')`;
  const plusPosition = sql`strpos(${rawLocal}, '+')`;
  const local = sql`case
    when ${plusPosition} > 1 then left(${rawLocal}, ${plusPosition} - 1)
    else ${rawLocal}
  end`;
  const domain = sql`regexp_replace(${trimmed}, '^.*@', '')`;
  const gmailLocal = sql`replace(${local}, '.', '')`;
  return sql`case
    when strpos(${trimmed}, '@') = 0 then ${trimmed}
    when ${domain} in ('gmail.com', 'googlemail.com') then
      (case when ${gmailLocal} = '' then ${local} else ${gmailLocal} end) || '@gmail.com'
    else ${local} || '@' || ${domain}
  end`;
}

function normalizedEmailCondition(address: SQLWrapper, targets: readonly string[]): SQL {
  if (targets.length === 0) return sql`false`;
  return inArray(normalizedEmailSql(address), [...targets]);
}

/**
 * Soft-delete a user: anonymize PII, scrub related data, but keep the
 * user row and financial/billing records intact.
 *
 * Preconditions (will throw SoftDeletePreconditionError if violated):
 * - User must not have an active, non-cancelling Kilo Pass subscription
 * - User must not have a current live KiloClaw subscription (active, past_due, unpaid, or trialing)
 *
 * What is kept:
 * - The kilocode_users row (anonymized)
 * - Stripe link (stripe_customer_id unchanged)
 * - credit_transactions, microdollar_usage, microdollar_usage_v2, enkrypt_usage_v2 (billing records)
 * - kilo_pass_subscriptions/issuances/issuance_items (financial)
 * - kilo_pass_welcome_promo_payment_fingerprint_claims (minimal retained payment anti-abuse evidence)
 * - stytch_fingerprints and provider safety identifiers (abuse detection)
 * - referral_code_usages (financial, references anonymized user)
 * - kiloclaw_subscriptions, kiloclaw_earlybird_purchases, kiloclaw_email_log (retained records)
 * - kiloclaw_scheduled_action_targets (retained operational records;
 * - transactional_email_log (retained outbox marker, financial record;
 *   user_id FK references the anonymized kilocode_users row and optional
 *   organization_id references the organization -- no direct PII)
 * - stripe_early_fraud_warning_cases/actions (retained enforcement and
 *   financial audit history; case user ownership link is nulled)
 *
 * What is scrubbed/deleted:
 * - PII on the user row (email, name, avatar, urls)
 * - user_auth_provider (auth links with email/avatar)
 * - enrichment_data (GitHub/LinkedIn/Clay PII)
 * - user_admin_notes
 * - referral_codes (user's own code)
 * - magic_link_tokens (email-based)
 * - CLI sessions (cli_sessions, shared_cli_sessions database rows and R2 blobs purged; v2 sessions deleted via session ingest)
 * - organization_memberships (removed from all orgs)
 * - organization_membership_removals (tombstones deleted; removed_by anonymized)
 * - organization_invitations (sent by user + addressed to user's email)
 * - external_side_effect_outbox invite-email rows (all statuses, including orphans)
 * - organization_user_limits/usage
 * - personal byoc_connections rows (organization-owned
 *   credentials are retained)
 * - organization_audit_logs (actor PII nulled)
 * - organization_guardrails (org-owned policy retained; created_by_kilo_user_id nulled)
 * - organization_mcp_connect_events (retained; user ID reference only, no PII, deleted after 90 days)
 * - kiloclaw_admin_audit_logs (actor PII nulled, target_user_id anonymized)
 * - admin_action_audit_logs (actor PII nulled, user target_id anonymized)
 * - GitHub and GitLab webhook payloads and headers in the R2 webhook events
 *   bucket (retained until the bucket's 30-day lifecycle rule deletes them;
 *   their webhook_events_v2 rows are deleted below)
 * - auth_audit_logs (retained until pruned; user_id anonymized and the
 *   subject email hash nulled on the user's rows, and on rows owned by no
 *   account that hash the user's email or a linked provider's email)
 * - blacklisted_domains_settings (editor PII nulled; settings retained)
 * - model_eval_ingestions (promoter email anonymized)
 * - credit_campaigns (created_by_kilo_user_id anonymized)
 * - payment_methods (soft-deleted, address/name/IP fields nulled)
 * - App Store account token and retained Kilo Pass store purchase/event token fields
 * - user_feedback (deleted, including feedback text and context JSON)
 * - cloud_agent_feedback (deleted, including feedback text and recent messages)
 * - app_reported_messages (deleted, including message and signature JSON)
 * - user_data_exports and their multipart/outbox state (external object keys
 *   are copied to durable deletion tombstones for Worker cleanup)
 * - Stripe early-fraud-warning/dispute retained user links (FK nulled)
 * - Recommendation dismissal actor references (nulled)
 * - platform_oauth_credentials (encrypted OAuth tokens and provider identity;
 *   authorizations created by the user are removed, including organization grants)
 * - Organization GitLab PAT credentials authorized by the user (parent integration suspended;
 *   project access-token credentials preserved)
 * - slack_oauth_credentials (encrypted Slack bot tokens; removed via the
 *   platform_integrations cascade below. Organization-owned Slack credentials are
 *   intentionally retained, since they belong to the organization, not the user)
 * - Various user-owned resources (platform_integrations, byok_api_keys,
 *   the person's own openai_chatgpt_connections rows, their Claude billing
 *   grants, agent_configs, webhook_events_v2,
 *   code_indexing_*, source_embeddings,
 *   cloud_agent_webhook_triggers, agent_environment_profiles, cloud_agent_environments,
 *   cloud_agent_environment_setup_runs (user-owned runs are deleted; runs the
 *   deleted user created for an organization are retained with `requirements`
 *   cleared and `created_by_user_id` kept),
 *   security_findings, security_analysis_owner_state, security_agent_commands,
 *   security_agent_repository_sync_state, security_remediations,
 *   security_remediation_attempts actor references,
 *   security_finding_notifications addressed to the user,
 *   security_analysis_queue (via cascade when security_findings are deleted),
 *   slack_bot_requests, bot_requests,
 *   cloud_agent_code_reviews, review memory feedback/proposals,
 *   device_auth_requests, auto_top_up_configs, auto_routing_custom_routers,
 *   manual_request_labels, manual_request_label_attempts,
 *   manual_request_label_usage_hourly,
 *   user_github_app_tokens, kiloclaw_instances/inbound_email_aliases/access_codes,
 *   kilo_pass_scheduled_changes, coding_plan_availability_intents,
 *   user_notification_preferences)
 * - the organization's shared-services openai_chatgpt_connections row is kept
 *   (it belongs to the organization): the deleted connector's reference is
 *   cleared, and `created_by` keeps the record of who connected it, so the
 *   organization's shared connection reports that it needs a reconnect until an
 *   owner reconnects it
 * - personal spend alert settings, rules, state, and deliveries. Organization
 *   alerts are retained, with the deleted member's id and address removed
 *   from their delivery recipients
 * - operation_ledgers (keyed by kilo_user_id)
 * - analytics_event_outbox (keyed by distinct_id: the user's email or, when the
 *   writer's email lookup failed, the user id)
 * - bouncer_credit_event_outbox (every row for the user; its payload carries the
 *   user id, client ip, and card fingerprint)
 * - bouncer_usage_event_outbox (every row for the user; its payload carries the
 *   account id, client ip, and client-fingerprint digest)
 * - device_session_realtime_closes (every row for the user, keyed by
 *   kilo_user_id; terminal rows are otherwise retained only for the outbox
 *   purge windows)
 * - custom_llm_data_consents (the user's model data consents)
 * - kiloclaw_instances.admin_size_override JSONB (contains admin actorEmail
 *   + free-form reason; cleared on the deleted user's retained destroyed
 *   instances, AND on any other instances where this user was the admin
 *   actor — since their email and any reason text they wrote is their PII
 *   regardless of which instance the override targeted)
 */
export type AnonymizeCloudUserDataResult = { deletedDeviceSessionIds: string[] };

export async function anonymizeCloudUserData(
  tx: DrizzleTransaction,
  userId: string,
  captureAuthority = true,
  hashOpenAiIdentity: PreparedOpenAiIdentityHasher | null = null
): Promise<AnonymizeCloudUserDataResult> {
  const deletedDeviceSessionIds: string[] = [];
  await lockAccountErasure(tx);
  // GitHub identity writers take this lock before the user row. Keep the same order.
  await lockGitHubIdentityWrites(tx, userId);
  const [user] = await tx
    .select()
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId))
    .for('update')
    .limit(1);
  if (!user) return { deletedDeviceSessionIds };
  const [pendingSessionErase] = await tx
    .select({ sessionId: cli_session_retirements.session_id })
    .from(cli_session_retirements)
    .where(
      and(
        eq(cli_session_retirements.kilo_user_id, userId),
        isNotNull(cli_session_retirements.erase_after)
      )
    )
    .limit(1);
  if (pendingSessionErase) {
    throw new SoftDeletePreconditionError(
      'Session storage cleanup must finish before account anonymization.'
    );
  }

  await tx
    .delete(provider_oauth_attempts)
    .where(
      or(
        eq(provider_oauth_attempts.initiated_by_user_id, userId),
        eq(provider_oauth_attempts.owned_by_user_id, userId)
      )
    );

  const originalEmail = user.google_user_email;
  const deletedEmail = createSoftDeletedEmail(userId);
  const originalAppStoreAccountToken = user.app_store_account_token;

  // ── Precondition checks (inside tx to avoid TOCTOU races) ──────────
  await assertNoLiveSubscriptionsForSoftDelete(userId, tx);

  const activeClawInstances = await tx
    .select({ id: kiloclaw_instances.id })
    .from(kiloclaw_instances)
    .where(and(eq(kiloclaw_instances.user_id, userId), isNull(kiloclaw_instances.destroyed_at)))
    .limit(1);

  if (activeClawInstances.length > 0) {
    throw new SoftDeletePreconditionError(
      `User ${userId} still has an active KiloClaw instance. Destroy the instance before deleting the account.`
    );
  }

  // Direct soft deletion skips the queue's access-disable step, and requests that an older worker
  // disabled have no reservation yet.
  await reserveDeletedOpenAiIdentities(tx, user.id, hashOpenAiIdentity);

  // Pre-0090 users can have NULL normalized_email but a real google_user_email.
  // Fall back to google_user_email so the tombstone hash still gets recorded
  // before the row below anonymizes both columns; otherwise a previously
  // deleted user could re-register and qualify as a referee.
  if (originalEmail !== deletedEmail) {
    await createDeletedUserEmailTombstone({
      database: tx,
      normalizedEmail: user.normalized_email ?? user.google_user_email ?? null,
    });
  }

  // Remove recipient-addressed Security Agent notifications before user
  // anonymization and org membership removal. Org-owned findings can remain.
  await tx
    .delete(security_finding_notifications)
    .where(eq(security_finding_notifications.recipient_user_id, userId));

  // Maintenance notice log rows are addressed by email; drop them before the
  // address is anonymized below.
  await tx
    .delete(maintenance_window_notifications)
    .where(eq(maintenance_window_notifications.recipient, originalEmail));

  // ── 0b. Operation ledger and analytics outbox ────────────────────────
  // Outbox rows are keyed by distinct_id: the user's email, or the user id
  // when the writer's email lookup failed. Delete both identities.
  await tx.delete(operation_ledgers).where(eq(operation_ledgers.kilo_user_id, userId));
  await tx
    .delete(analytics_event_outbox)
    .where(inArray(analytics_event_outbox.distinct_id, [originalEmail, userId]));
  // Bouncer credit-event payloads carry the user id, client ip, and card
  // fingerprint, so every row for the user is deleted rather than retained.
  // `enqueueCreditEvent` also refuses to store new rows for a soft-deleted
  // account, so a late webhook cannot reintroduce the PII.
  await tx
    .delete(bouncer_credit_event_outbox)
    .where(eq(bouncer_credit_event_outbox.user_id, userId));
  // Bouncer usage-event payloads carry the account id, client ip, and JA4
  // digest. The usage-event drainer also rechecks the owner before sending.
  await tx.delete(bouncer_usage_event_outbox).where(eq(bouncer_usage_event_outbox.user_id, userId));
  await tx
    .delete(device_session_realtime_closes)
    .where(eq(device_session_realtime_closes.kilo_user_id, userId));
  await tx
    .delete(custom_llm_data_consents)
    .where(eq(custom_llm_data_consents.user_numeric_id, user.user_numeric_id));
  await scrubUtsAccountImport(tx, userId);

  // Revoke any active internal-read-proxy tokens BEFORE clearing `can_use_internal_read_proxy`
  // so first-time privileged users (generation === 1) are always caught in every mode;
  // `revokeInternalReadProxyForSubjects` deduplicates within `tx` so central hooks never double-bump.
  await revokeInternalReadProxyForSubjects(tx, [userId], 'account_deleted');

  // ── 1. Anonymize the user row ────────────────────────────────────────
  await tx
    .update(kilocode_users)
    .set({
      google_user_email: deletedEmail,
      normalized_email: null,
      email_domain: null,
      google_user_name: 'Deleted User',
      display_name_edited_at: null,
      avatar_edited_at: null,
      google_user_image_url: '',
      hosted_domain: null,
      linkedin_url: null,
      github_url: null,
      discord_server_membership_verified_at: null,
      api_token_pepper: randomUUID(),
      web_session_pepper: randomUUID(),
      app_store_account_token: randomUUID(),
      default_model: null,
      blocked_reason: isSoftDeletedBlockedReason(user.blocked_reason)
        ? user.blocked_reason
        : createSoftDeletedBlockedReason(),
      blocked_at: null,
      blocked_by_kilo_user_id: null,
      auto_top_up_enabled: false,
      completed_welcome_form: false,
      cohorts: {},
      is_admin: false,
      is_super_admin: false,
      can_view_sessions: false,
      can_manage_credits: false,
      can_export_api_request_logs: false,
      can_use_internal_read_proxy: false,
      can_access_factory: false,
      customer_source: null,
      signup_ip: null,
      external_id: null,
      anthropic_user_profile_id: null,
    })
    .where(eq(kilocode_users.id, userId));

  // user-linked identifiers they carry.
  await tx
    .delete(web_session_signout_attempts)
    .where(eq(web_session_signout_attempts.kilo_user_id, userId));

  await tx
    .delete(web_session_revoked_sessions)
    .where(eq(web_session_revoked_sessions.kilo_user_id, userId));

  await tx
    .delete(cli_session_retirements)
    .where(
      and(
        eq(cli_session_retirements.kilo_user_id, userId),
        isNull(cli_session_retirements.erase_after)
      )
    );

  await revokeOpenSupportGrants(tx, {
    actorKiloUserId: userId,
    reason: 'actor account soft-deleted',
  });

  await tx
    .update(blacklisted_domains_settings)
    .set({ updated_by: null, updated_by_email: null })
    .where(eq(blacklisted_domains_settings.updated_by, userId));

  // ── 2. Hard-delete PII tables ────────────────────────────────────────
  await tx.delete(user_avatars).where(eq(user_avatars.user_id, userId));
  // Auth audit rows hash whichever address a sign-in named, including a linked
  // provider's, so keep those addresses for the audit scrub below.
  // oxlint-disable-next-line drizzle/credential-delete-owner -- revoke account_deleted
  const providerEmails = await tx
    .delete(user_auth_provider)
    .where(eq(user_auth_provider.kilo_user_id, userId))
    .returning({ email: user_auth_provider.email });
  await tx
    .update(platform_bot_grants)
    .set({
      kilo_user_id: null,
      provider_account_id: null,
      revoked_at: sql`coalesce(${platform_bot_grants.revoked_at}, now())`,
    })
    .where(eq(platform_bot_grants.kilo_user_id, userId));
  await tx.delete(pending_auth_links).where(eq(pending_auth_links.kilo_user_id, userId));
  await tx.delete(uts_auth_import_handoffs).where(eq(uts_auth_import_handoffs.user_id, userId));
  await tx.execute(sql`
    INSERT INTO user_data_export_object_deletions (object_key, multipart_upload_id, available_at)
    SELECT COALESCE(r2_object_key, ${USER_DATA_EXPORT_OBJECT_KEY_PREFIX}::text || id::text || '/'::text || ${USER_DATA_EXPORT_ARCHIVE_FILENAME}::text),
      multipart_upload_id,
      CASE
        WHEN lease_expires_at > now() THEN lease_expires_at
        ELSE now()
      END
    FROM user_data_exports
    WHERE kilo_user_id = ${userId}
    ON CONFLICT (object_key) DO UPDATE
    SET multipart_upload_id = COALESCE(
      EXCLUDED.multipart_upload_id,
      user_data_export_object_deletions.multipart_upload_id
    ), available_at = GREATEST(
      user_data_export_object_deletions.available_at,
      EXCLUDED.available_at
    ), updated_at = now()
  `);
  await tx.delete(user_data_exports).where(eq(user_data_exports.kilo_user_id, userId));
  await tx
    .delete(cloud_agent_workspace_folders)
    .where(eq(cloud_agent_workspace_folders.kilo_user_id, userId));
  await tx.delete(todo_lists).where(eq(todo_lists.kilo_user_id, userId));
  await tx.delete(cloud_agent_pr_watches).where(eq(cloud_agent_pr_watches.kilo_user_id, userId));
  await tx
    .update(cloud_agent_worktrees)
    .set({
      name: null,
      folder_id: null,
      closed_session_ids: [],
      tab_order: [],
      last_activity_at: null,
    })
    .where(eq(cloud_agent_worktrees.kilo_user_id, userId));
  await tx.delete(enrichment_data).where(eq(enrichment_data.user_id, userId));
  await tx.delete(user_admin_notes).where(eq(user_admin_notes.kilo_user_id, userId));
  await tx
    .delete(user_affiliate_attributions)
    .where(eq(user_affiliate_attributions.user_id, userId));
  await tx.delete(user_affiliate_events).where(eq(user_affiliate_events.user_id, userId));
  // Delete touches before markers so concurrent cleanup that locks touch rows
  // either commits its marker first (removed here) or sees no rows to delete.
  await tx.delete(impact_attribution_touches).where(eq(impact_attribution_touches.user_id, userId));
  await tx
    .delete(impact_attribution_touch_markers)
    .where(eq(impact_attribution_touch_markers.user_id, userId));
  await tx
    .delete(impact_advocate_participants)
    .where(eq(impact_advocate_participants.user_id, userId));
  await tx
    .delete(impact_referral_reward_applications)
    .where(eq(impact_referral_reward_applications.beneficiary_user_id, userId));
  await tx
    .delete(impact_advocate_reward_redemptions)
    .where(eq(impact_advocate_reward_redemptions.beneficiary_user_id, userId));
  await tx
    .delete(impact_referral_rewards)
    .where(eq(impact_referral_rewards.beneficiary_user_id, userId));
  await tx
    .delete(impact_referral_reward_decisions)
    .where(eq(impact_referral_reward_decisions.beneficiary_user_id, userId));
  await tx.delete(impact_conversion_reports).where(
    sql`${impact_conversion_reports.conversion_id} IN (
        SELECT c.id FROM ${impact_referral_conversions} c
        WHERE c.referee_user_id = ${userId} OR c.referrer_user_id = ${userId}
      )`
  );
  await tx
    .delete(impact_referral_conversions)
    .where(
      or(
        eq(impact_referral_conversions.referee_user_id, userId),
        eq(impact_referral_conversions.referrer_user_id, userId)
      )
    );
  await tx
    .delete(impact_referrals)
    .where(
      or(
        eq(impact_referrals.referee_user_id, userId),
        eq(impact_referrals.referrer_user_id, userId)
      )
    );
  await tx.delete(referral_codes).where(eq(referral_codes.kilo_user_id, userId));
  await tx.delete(magic_link_tokens).where(eq(magic_link_tokens.email, originalEmail));
  // Sign-in method change and data export download codes are stored under the
  // normalized address. Only those purposes go: another account can own a
  // different address with the same normalized form.
  await tx
    .delete(magic_link_tokens)
    .where(
      and(
        eq(magic_link_tokens.email, normalizeEmail(originalEmail)),
        inArray(magic_link_tokens.purpose, [...NORMALIZED_EMAIL_CODE_PURPOSES])
      )
    );
  // Passkey credentials are PII: the credential id, public key and user-facing
  // label identify the user's device. Consumed sign-in tickets are removed too:
  // their `kilo_user_id` still names the deleted account.
  // oxlint-disable-next-line drizzle/credential-delete-owner -- revoke account_deleted
  await deleteUserPasskeys(tx, userId, { kind: 'covered', by: 'account-deleted' });
  await deleteUserBrowserAuthorities(tx, userId);
  // Step-up challenges and proofs are PII and session-bound; a deleted account
  // must not leave either behind.
  await deleteStepUpRowsForUser(tx, userId);

  // Remove from organizations
  await tx
    .delete(organization_memberships)
    .where(eq(organization_memberships.kilo_user_id, userId));
  // Remove membership removal tombstones for this user
  await tx
    .delete(organization_membership_removals)
    .where(eq(organization_membership_removals.kilo_user_id, userId));
  await tx
    .update(kilocode_users)
    .set({ blocked_by_kilo_user_id: null })
    .where(eq(kilocode_users.blocked_by_kilo_user_id, userId));
  // Anonymize removed_by references where this user removed others
  await tx
    .update(organization_membership_removals)
    .set({ removed_by: null })
    .where(eq(organization_membership_removals.removed_by, userId));
  await tx
    .update(organization_recommendation_dismissals)
    .set({ dismissed_by_user_id: null })
    .where(eq(organization_recommendation_dismissals.dismissed_by_user_id, userId));
  // Invitations and their outbox rows are matched through the same
  // normalized-email equivalence the platform uses for identity: casing, `+`
  // tags, Gmail dots, googlemail.com and the account's stored
  // `normalized_email` are all spellings of one address. Both DELETEs evaluate
  // the predicate at delete-statement time, so a row committed after an
  // earlier read cannot survive erasure.
  const accountEmailTargets = buildNormalizedEmailTargets([originalEmail, user.normalized_email]);
  const matchesAccountEmail = (address: SQLWrapper): SQL =>
    normalizedEmailCondition(address, accountEmailTargets);
  const accountInvitationCondition = or(
    eq(organization_invitations.invited_by, userId),
    matchesAccountEmail(organization_invitations.email)
  );

  // Delete invite-email outbox rows for invitations sent BY this user or
  // addressed TO this user's email across every delivery status, plus
  // orphaned rows whose stored details still name the recipient. Runs before
  // the invitation rows are deleted below so their ids still resolve.
  await tx
    .delete(external_side_effect_outbox)
    .where(
      and(
        eq(external_side_effect_outbox.operation, 'send_org_invite_email'),
        or(
          matchesAccountEmail(sql<string | null>`${external_side_effect_outbox.payload}->>'to'`),
          inArray(
            external_side_effect_outbox.invitation_id,
            tx
              .select({ id: organization_invitations.id })
              .from(organization_invitations)
              .where(accountInvitationCondition)
          )
        )
      )
    );
  // Delete invitations sent BY this user and invitations sent TO this user's
  // normalized address spellings.
  await tx.delete(organization_invitations).where(accountInvitationCondition);
  await tx
    .delete(organization_user_limits)
    .where(eq(organization_user_limits.kilo_user_id, userId));
  await tx.delete(organization_user_usage).where(eq(organization_user_usage.kilo_user_id, userId));
  await tx
    .update(organization_service_accounts)
    .set({ created_by_user_id: null })
    .where(eq(organization_service_accounts.created_by_user_id, userId));

  // User-owned resources (these would have been CASCADE-deleted if we
  // deleted the user row, but since we keep it, we delete them explicitly)

  await tx.delete(byoc_connections).where(eq(byoc_connections.user_id, userId));

  // cloud_agent_webhook_triggers has RESTRICT FK on agent_environment_profiles,
  // so delete triggers before profiles. Capture the worker cleanup durably in
  // this transaction: a rejected or rolled-back erasure leaves worker storage
  // untouched, and a post-commit purge failure is retried from the outbox.
  const personalWebhookTriggers = await tx
    .select({
      id: cloud_agent_webhook_triggers.id,
      triggerId: cloud_agent_webhook_triggers.trigger_id,
    })
    .from(cloud_agent_webhook_triggers)
    .where(eq(cloud_agent_webhook_triggers.user_id, userId));
  const ownedProfileIds = (
    await tx
      .select({ id: agent_environment_profiles.id })
      .from(agent_environment_profiles)
      .where(eq(agent_environment_profiles.owned_by_user_id, userId))
  ).map(row => row.id);
  const organizationWebhookTriggers =
    ownedProfileIds.length === 0
      ? []
      : await tx
          .select({
            id: cloud_agent_webhook_triggers.id,
            triggerId: cloud_agent_webhook_triggers.trigger_id,
            organizationId: cloud_agent_webhook_triggers.organization_id,
            profileId: cloud_agent_webhook_triggers.profile_id,
          })
          .from(cloud_agent_webhook_triggers)
          .where(
            and(
              isNotNull(cloud_agent_webhook_triggers.organization_id),
              inArray(cloud_agent_webhook_triggers.profile_id, ownedProfileIds)
            )
          )
          .for('no key update');
  const clearedOrganizationProfileTriggerIds =
    organizationWebhookTriggers.length === 0
      ? new Set<string>()
      : new Set(
          (
            await tx
              .update(cloud_agent_webhook_triggers)
              .set({ profile_id: null })
              .where(
                and(
                  inArray(
                    cloud_agent_webhook_triggers.id,
                    organizationWebhookTriggers.map(trigger => trigger.id)
                  ),
                  inArray(cloud_agent_webhook_triggers.profile_id, ownedProfileIds)
                )
              )
              .returning({ id: cloud_agent_webhook_triggers.id })
          ).map(row => row.id)
        );
  const organizationTriggerErasures = organizationWebhookTriggers.flatMap(trigger =>
    trigger.organizationId === null || !clearedOrganizationProfileTriggerIds.has(trigger.id)
      ? []
      : [
          {
            triggerId: trigger.triggerId,
            organizationId: trigger.organizationId,
            rowId: trigger.id,
            ...(trigger.profileId ? { clearedProfileId: trigger.profileId } : {}),
          },
        ]
  );
  const personalTriggerRowIds =
    personalWebhookTriggers.length > 0
      ? Object.fromEntries(personalWebhookTriggers.map(trigger => [trigger.triggerId, trigger.id]))
      : undefined;
  if (personalWebhookTriggers.length > 0 || organizationTriggerErasures.length > 0) {
    await enqueueWebhookTriggerErasure(tx, {
      userId,
      personalTriggerIds: personalWebhookTriggers.map(trigger => trigger.triggerId),
      ...(personalTriggerRowIds ? { personalTriggerRowIds } : {}),
      organizationTriggers: organizationTriggerErasures,
    });
  }
  await tx
    .delete(cloud_agent_webhook_triggers)
    .where(eq(cloud_agent_webhook_triggers.user_id, userId));
  await tx
    .delete(agent_environment_profiles)
    .where(eq(agent_environment_profiles.owned_by_user_id, userId));
  await tx
    .delete(cloud_agent_sandbox_allocation_settings)
    .where(eq(cloud_agent_sandbox_allocation_settings.owned_by_user_id, userId));
  await tx
    .delete(cloud_agent_environment_setup_runs)
    .where(eq(cloud_agent_environment_setup_runs.owned_by_user_id, userId));
  await tx
    .update(cloud_agent_environment_setup_runs)
    .set({
      data: sql`jsonb_set(${cloud_agent_environment_setup_runs.data}, '{requirements}', '""'::jsonb)`,
    })
    .where(eq(cloud_agent_environment_setup_runs.created_by_user_id, userId));
  await tx
    .delete(cloud_agent_environments)
    .where(eq(cloud_agent_environments.owned_by_user_id, userId));

  const authorizedOAuthIntegrationIds = tx
    .select({ id: platform_oauth_credentials.platform_integration_id })
    .from(platform_oauth_credentials)
    .where(eq(platform_oauth_credentials.authorized_by_user_id, userId));
  await tx
    .update(platform_integrations)
    .set({
      integration_status: 'suspended',
      auth_invalid_at: new Date().toISOString(),
      auth_invalid_reason: 'authorizing_user_deleted',
    })
    .where(inArray(platform_integrations.id, authorizedOAuthIntegrationIds));
  await tx
    .delete(platform_oauth_credentials)
    .where(eq(platform_oauth_credentials.authorized_by_user_id, userId));

  const authorizedGitLabPatIntegrationIds = tx
    .select({ id: platform_access_token_credentials.platform_integration_id })
    .from(platform_access_token_credentials)
    .innerJoin(
      platform_integrations,
      eq(platform_integrations.id, platform_access_token_credentials.platform_integration_id)
    )
    .where(
      and(
        eq(platform_integrations.platform, 'gitlab'),
        eq(platform_access_token_credentials.provider_credential_type, 'personal_access_token'),
        eq(platform_access_token_credentials.authorized_by_user_id, userId),
        isNull(platform_access_token_credentials.provider_resource_id)
      )
    );
  await tx
    .update(platform_integrations)
    .set({
      integration_status: 'suspended',
      auth_invalid_at: new Date().toISOString(),
      auth_invalid_reason: 'authorizing_user_deleted',
    })
    .where(inArray(platform_integrations.id, authorizedGitLabPatIntegrationIds));
  await tx
    .delete(platform_access_token_credentials)
    .where(
      and(
        inArray(
          platform_access_token_credentials.platform_integration_id,
          tx
            .select({ id: platform_integrations.id })
            .from(platform_integrations)
            .where(eq(platform_integrations.platform, 'gitlab'))
        ),
        eq(platform_access_token_credentials.provider_credential_type, 'personal_access_token'),
        eq(platform_access_token_credentials.authorized_by_user_id, userId),
        isNull(platform_access_token_credentials.provider_resource_id)
      )
    );

  await tx
    .update(platform_integrations)
    .set({
      github_authorized_by_user_id: null,
      github_authorized_user_id: null,
      github_authorized_at: null,
    })
    .where(eq(platform_integrations.github_authorized_by_user_id, userId));
  await tx
    .delete(github_connection_attempts)
    .where(eq(github_connection_attempts.kilo_user_id, userId));

  const githubUserIds = await tx
    .select({ id: user_github_app_tokens.github_user_id })
    .from(user_github_app_tokens)
    .where(eq(user_github_app_tokens.kilo_user_id, userId));

  const personalCanonicalIds = await tx
    .select({ id: platform_integrations.github_installation_id })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.owned_by_user_id, userId),
        isNotNull(platform_integrations.github_installation_id)
      )
    );
  if (githubUserIds.length > 0) {
    await tx.execute(sql`
      DELETE FROM ${github_app_installations} canonical
      WHERE (canonical.account_type = 'User' OR canonical.account_type IS NULL)
        AND canonical.account_id IN (${sql.join(
          githubUserIds.map(user => sql`${user.id}`),
          sql`, `
        )})
        AND NOT EXISTS (
          SELECT 1 FROM ${platform_integrations} retained
          WHERE retained.github_installation_id = canonical.id
        )
    `);
  }

  await tx.delete(platform_integrations).where(eq(platform_integrations.owned_by_user_id, userId));
  const removableCanonicalIds = personalCanonicalIds.flatMap(row => (row.id ? [row.id] : []));
  if (removableCanonicalIds.length > 0) {
    await tx
      .delete(github_app_installations)
      .where(
        and(
          inArray(github_app_installations.id, removableCanonicalIds),
          notExists(
            tx
              .select({ id: platform_integrations.id })
              .from(platform_integrations)
              .where(eq(platform_integrations.github_installation_id, github_app_installations.id))
          )
        )
      );
  }
  const userCodingPlanSubscriptions = await tx
    .select({
      status: coding_plan_subscriptions.status,
      key_inventory_id: coding_plan_subscriptions.key_inventory_id,
      installed_byok_key_id: coding_plan_subscriptions.installed_byok_key_id,
    })
    .from(coding_plan_subscriptions)
    .where(eq(coding_plan_subscriptions.user_id, userId))
    // Serialize with credential reassignment and termination, which lock the
    // subscription row before changing its inventory reference.
    .for('update');
  const liveCodingPlanSubscriptions = userCodingPlanSubscriptions.filter(
    row => row.status === 'active' || row.status === 'past_due'
  );
  const liveInventoryIds = [
    ...new Set(
      liveCodingPlanSubscriptions.flatMap(row =>
        row.key_inventory_id ? [row.key_inventory_id] : []
      )
    ),
  ];
  // Canceled subscriptions retain key_inventory_id as provenance, but the row may have been
  // recycled and reassigned to another user. Only rows still owned by the erased user, plus
  // live subscription rows the user never lost ownership of, belong to this erasure.
  const inventoryReferenceConditions = [eq(coding_plan_key_inventory.assigned_to_user_id, userId)];
  if (liveInventoryIds.length > 0) {
    const liveUnassignedCondition = and(
      inArray(coding_plan_key_inventory.id, liveInventoryIds),
      isNull(coding_plan_key_inventory.assigned_to_user_id)
    );
    if (liveUnassignedCondition) inventoryReferenceConditions.push(liveUnassignedCondition);
  }
  const referencedInventoryRows = await tx
    .select({
      id: coding_plan_key_inventory.id,
      status: coding_plan_key_inventory.status,
    })
    .from(coding_plan_key_inventory)
    .where(or(...inventoryReferenceConditions));
  const eligibleLiveInventoryIds = liveInventoryIds.filter(id =>
    referencedInventoryRows.some(row => row.id === id && row.status !== 'revoked')
  );
  const inventoryIdsToQueue = [
    ...new Set([
      ...eligibleLiveInventoryIds,
      ...referencedInventoryRows.filter(row => row.status === 'assigned').map(row => row.id),
    ]),
  ];
  await revokeCodingPlanCredentials(tx, {
    installedByokKeyIds: liveCodingPlanSubscriptions.flatMap(row =>
      row.installed_byok_key_id ? [row.installed_byok_key_id] : []
    ),
    inventoryIds: inventoryIdsToQueue,
  });
  const referencedInventoryIds = referencedInventoryRows.map(row => row.id);
  if (referencedInventoryIds.length > 0) {
    await tx
      .update(coding_plan_key_inventory)
      .set(CLEARED_CODING_PLAN_INVENTORY_ASSIGNMENT)
      .where(inArray(coding_plan_key_inventory.id, referencedInventoryIds));
  }
  await tx
    .update(coding_plan_subscriptions)
    .set(codingPlanTerminationValues('account_deleted'))
    .where(
      and(
        eq(coding_plan_subscriptions.user_id, userId),
        inArray(coding_plan_subscriptions.status, ['active', 'past_due'])
      )
    );
  const githubSigningKeys = await tx
    .select({ kmsKeyArn: user_github_app_tokens.signing_key_kms_key_arn })
    .from(user_github_app_tokens)
    .where(eq(user_github_app_tokens.kilo_user_id, userId));
  for (const key of githubSigningKeys) {
    if (key.kmsKeyArn) {
      await tx
        .insert(github_signing_key_cleanups)
        .values({ kms_key_arn: key.kmsKeyArn, reason: 'user_deleted' })
        .onConflictDoNothing();
    }
  }
  await tx
    .update(user_github_forge_grants)
    .set({ next_retire_attempt_at: sql`now()` })
    .where(
      and(
        inArray(
          user_github_forge_grants.authorization_id,
          tx
            .select({ id: user_github_app_tokens.id })
            .from(user_github_app_tokens)
            .where(eq(user_github_app_tokens.kilo_user_id, userId))
        ),
        eq(user_github_forge_grants.next_retire_attempt_at, sql`'infinity'::timestamptz`)
      )
    );
  await tx.delete(user_github_app_tokens).where(eq(user_github_app_tokens.kilo_user_id, userId));
  await tx.delete(byok_api_keys).where(eq(byok_api_keys.kilo_user_id, userId));
  // Only the connections this person owns: the organization's shared-services
  // row is the organization's connection, so it stays behind and only loses the
  // reference to the connector who is being deleted. `created_by` keeps the
  // record of who connected it, and the next reconnect names the new connector.
  // Until an owner reconnects it, the organization's shared connection reports
  // that it needs a reconnect.
  await tx
    .delete(openai_chatgpt_connections)
    .where(
      and(
        eq(openai_chatgpt_connections.kilo_user_id, userId),
        eq(openai_chatgpt_connections.is_shared_services, false)
      )
    );
  await tx
    .update(openai_chatgpt_connections)
    .set({ kilo_user_id: null })
    .where(
      and(
        eq(openai_chatgpt_connections.kilo_user_id, userId),
        eq(openai_chatgpt_connections.is_shared_services, true)
      )
    );
  await removeUserClaudeBillingGrants(userId, tx);
  await tx
    .delete(coding_plan_availability_intents)
    .where(eq(coding_plan_availability_intents.user_id, userId));
  const ownedAgentConfigs = eq(agent_configs.owned_by_user_id, userId);
  const { active, authorizers } = workGrantRuntimeKeys;
  const affected = await tx
    .select({
      id: agent_configs.id,
      owner: agent_configs.owned_by_user_id,
      state: agent_configs.runtime_state,
    })
    .from(agent_configs)
    .where(
      or(
        ownedAgentConfigs,
        sql`EXISTS (
      SELECT FROM jsonb_each_text(${agent_configs.runtime_state} -> ${authorizers}) AS grant_owner(target, id)
      WHERE grant_owner.id = ${userId}
    )`
      )
    )
    .orderBy(agent_configs.id)
    .for('update');
  const retirements: WorkGrantRetirement[] = [];
  for (const row of affected) {
    const state = workGrantRuntimeSchema.parse(row.state ?? {});
    const owned = row.owner === userId;
    const before = retirements.length;
    for (const [target, grantId] of Object.entries(state[active])) {
      if (owned || state[authorizers][target] === userId) {
        const retirement = retireWorkGrant(state, target, grantId);
        retirements.push({ ...retirement, authorizer_id: retirement.authorizer_id ?? userId });
      }
    }
    if (!owned && before !== retirements.length) {
      await tx
        .update(agent_configs)
        .set({
          runtime_state: sql`${agent_configs.runtime_state} || ${JSON.stringify(state)}::jsonb`,
        })
        .where(eq(agent_configs.id, row.id));
    }
  }
  await insertWorkGrantRetirements(tx, retirements);
  await tx.delete(agent_configs).where(ownedAgentConfigs);
  // No foreign key cascades into the partitioned table, so its rows are deleted here.
  await deleteAllOwnedByUserIdPages(
    tx,
    'webhook_events_v2',
    userId,
    OWNED_BY_USER_DELETE_PAGE_SIZE
  );
  await tx
    .delete(security_analysis_owner_state)
    .where(eq(security_analysis_owner_state.owned_by_user_id, userId));
  await tx
    .delete(security_agent_commands)
    .where(eq(security_agent_commands.owned_by_user_id, userId));
  await tx
    .delete(security_agent_repository_sync_state)
    .where(eq(security_agent_repository_sync_state.owned_by_user_id, userId));
  await tx
    .update(security_remediation_attempts)
    .set({
      requested_by_user_id: null,
      cancellation_requested_by_user_id: null,
    })
    .where(
      or(
        eq(security_remediation_attempts.requested_by_user_id, userId),
        eq(security_remediation_attempts.cancellation_requested_by_user_id, userId)
      )
    );
  await tx.delete(security_remediations).where(eq(security_remediations.owned_by_user_id, userId));
  await tx.delete(security_findings).where(eq(security_findings.owned_by_user_id, userId));
  await tx.delete(slack_bot_requests).where(eq(slack_bot_requests.owned_by_user_id, userId));
  await tx.delete(bot_requests).where(eq(bot_requests.created_by, userId));
  // Delete the private objects first: the ledger rows are the only handle the
  // reaper has on them, so dropping the rows alone strands the objects in the
  // bucket after the account is gone.
  await purgeUserPendingUploads(userId);
  await tx
    .delete(cloud_agent_pending_uploads)
    .where(eq(cloud_agent_pending_uploads.kilo_user_id, userId));
  await deleteAllOwnedByUserIdPages(
    tx,
    'cloud_agent_code_reviews',
    userId,
    OWNED_BY_USER_DELETE_PAGE_SIZE
  );
  await tx
    .delete(code_review_memory_proposals)
    .where(eq(code_review_memory_proposals.owned_by_user_id, userId));
  await tx
    .delete(code_review_feedback_events)
    .where(eq(code_review_feedback_events.owned_by_user_id, userId));
  await tx.delete(device_auth_requests).where(eq(device_auth_requests.kilo_user_id, userId));
  // device_sessions cascade deletes device_refresh_tokens via FK. The deleted
  // ids ride out of the transaction so the caller can invalidate the local
  // device cache and close realtime sockets after commit.
  deletedDeviceSessionIds.push(
    ...(
      await tx
        .delete(device_sessions)
        .where(eq(device_sessions.kilo_user_id, userId))
        .returning({ id: device_sessions.id })
    ).map(row => row.id)
  );
  await tx.delete(native_attested_keys).where(eq(native_attested_keys.kilo_user_id, userId));
  await tx.delete(user_sign_in_contexts).where(eq(user_sign_in_contexts.user_id, userId));
  // native_admission_challenges are ephemeral (cleaned by cron) and have no user FK
  await tx.delete(github_install_states).where(eq(github_install_states.kilo_user_id, userId));
  await tx.delete(auto_top_up_configs).where(eq(auto_top_up_configs.owned_by_user_id, userId));
  await tx
    .delete(auto_routing_custom_routers)
    .where(eq(auto_routing_custom_routers.owned_by_user_id, userId));
  await tx
    .delete(manual_request_label_attempts)
    .where(eq(manual_request_label_attempts.user_numeric_id, user.user_numeric_id));
  await tx
    .delete(manual_request_labels)
    .where(eq(manual_request_labels.user_numeric_id, user.user_numeric_id));
  await tx
    .delete(manual_request_label_usage_hourly)
    .where(eq(manual_request_label_usage_hourly.user_numeric_id, user.user_numeric_id));
  await tx.delete(kiloclaw_access_codes).where(eq(kiloclaw_access_codes.kilo_user_id, userId));
  await tx
    .update(kiloclaw_cli_runs)
    .set({ initiated_by_admin_id: null })
    .where(eq(kiloclaw_cli_runs.initiated_by_admin_id, userId));
  await tx.delete(kiloclaw_cli_runs).where(eq(kiloclaw_cli_runs.user_id, userId));
  // Remove stored Google OAuth credentials for all instances owned by this user.
  await tx
    .delete(kiloclaw_google_oauth_connections)
    .where(
      inArray(
        kiloclaw_google_oauth_connections.instance_id,
        tx
          .select({ id: kiloclaw_instances.id })
          .from(kiloclaw_instances)
          .where(eq(kiloclaw_instances.user_id, userId))
      )
    );
  await tx
    .delete(kiloclaw_inbound_email_aliases)
    .where(
      inArray(
        kiloclaw_inbound_email_aliases.instance_id,
        tx
          .select({ id: kiloclaw_instances.id })
          .from(kiloclaw_instances)
          .where(eq(kiloclaw_instances.user_id, userId))
      )
    );
  // Locale is account-adjacent and is removed with the token row.
  await tx.delete(user_push_tokens).where(eq(user_push_tokens.user_id, userId));
  // Activity tokens (Live Activity / push-to-start / Android ongoing) are
  // account-owned device identifiers; a signed-out or deleted user must stop
  // receiving glanceable deliveries.
  await tx.delete(user_activity_tokens).where(eq(user_activity_tokens.user_id, userId));
  await tx
    .delete(user_notification_preferences)
    .where(eq(user_notification_preferences.user_id, userId));
  // Recorded pushes hold the content that was sent to this account's devices
  // (titles, bodies, i18n params, payloads), so they go with the account.
  await tx.delete(user_notification_history).where(eq(user_notification_history.user_id, userId));
  await tx
    .update(cli_sessions_v2)
    .set({ briefing_excerpt: null, briefing_excerpt_scope_changed_at: sql`now()` })
    .where(eq(cli_sessions_v2.kilo_user_id, userId));
  // After the session rows, matching session deletion's parent-then-cascade lock order.
  await tx.delete(session_closed_turns).where(eq(session_closed_turns.kilo_user_id, userId));
  await tx
    .delete(agent_briefing_snapshots)
    .where(eq(agent_briefing_snapshots.kilo_user_id, userId));
  await tx
    .delete(agent_briefing_context_preferences)
    .where(eq(agent_briefing_context_preferences.kilo_user_id, userId));
  await tx
    .delete(agent_briefing_preferences)
    .where(eq(agent_briefing_preferences.kilo_user_id, userId));
  // Deleting personal settings cascades to rules and state. Deliveries store
  // their own recipients, so also remove the user from organization deliveries.
  const personalSpendAlertScopeKey = `user:${userId}`;
  await tx.delete(spend_alert_settings).where(eq(spend_alert_settings.kilo_user_id, userId));
  await tx
    .delete(spend_alert_deliveries)
    .where(eq(spend_alert_deliveries.scope_key, personalSpendAlertScopeKey));
  await tx.execute(sql`
    UPDATE spend_alert_deliveries
    SET
      recipients = jsonb_build_object(
        'userIds',
        COALESCE(
          (
            SELECT jsonb_agg(entry.recipient)
            FROM jsonb_array_elements_text(COALESCE(recipients->'userIds', '[]'::jsonb)) AS entry(recipient)
            WHERE entry.recipient <> ${userId}::text
          ),
          '[]'::jsonb
        ),
        'emails',
        COALESCE(
          (
            SELECT jsonb_agg(entry.recipient)
            FROM jsonb_array_elements_text(COALESCE(recipients->'emails', '[]'::jsonb)) AS entry(recipient)
            WHERE entry.recipient <> ${originalEmail}::text
          ),
          '[]'::jsonb
        )
      ),
      updated_at = CURRENT_TIMESTAMP
    WHERE scope_key LIKE 'org:%'
      AND (
        recipients->'userIds' ? ${userId}::text
        OR recipients->'emails' ? ${originalEmail}::text
      )
  `);
  await tx
    .delete(kilo_pass_scheduled_changes)
    .where(eq(kilo_pass_scheduled_changes.kilo_user_id, userId));
  await tx
    .delete(github_branch_pull_requests)
    .where(eq(github_branch_pull_requests.owned_by_user_id, userId));

  // Moderation data. Blocks/mutes key on the blocker's Kilo user id; the
  // other column is a GitHub login, so only the blocker side is deleted.
  await tx
    .delete(content_moderation_reports)
    .where(eq(content_moderation_reports.kilo_user_id, userId));
  await tx.delete(user_moderation_blocks).where(eq(user_moderation_blocks.blocker_user_id, userId));
  await tx.delete(user_moderation_mutes).where(eq(user_moderation_mutes.blocker_user_id, userId));
  await tx.delete(user_terms_acceptances).where(eq(user_terms_acceptances.kilo_user_id, userId));

  // Code indexing data. Personal index vectors live in the vector store under
  // the derived personal index id; purge them when managed indexing is enabled
  // before dropping the manifest rows so a storage failure rolls back the
  // deletion and can be retried. Accounts without personal-index metadata skip
  // storage entirely, and historical PostgreSQL rows are always deleted.
  const personalIndexId = getUserUUID(user);
  if (isCodeIndexingEnabled()) {
    const [personalIndexManifest] = await tx
      .select({ id: code_indexing_manifest.id })
      .from(code_indexing_manifest)
      .where(eq(code_indexing_manifest.organization_id, personalIndexId))
      .limit(1);
    const [personalIndexSearch] = await tx
      .select({ id: code_indexing_search.id })
      .from(code_indexing_search)
      .where(eq(code_indexing_search.organization_id, personalIndexId))
      .limit(1);
    if (personalIndexManifest || personalIndexSearch) {
      await getIndexStorage().deleteOrganizationIndex(personalIndexId);
    }
  }
  await tx.delete(source_embeddings).where(eq(source_embeddings.kilo_user_id, userId));
  await tx
    .delete(code_indexing_search)
    .where(
      or(
        eq(code_indexing_search.kilo_user_id, userId),
        eq(code_indexing_search.organization_id, personalIndexId)
      )
    );
  await tx
    .delete(code_indexing_manifest)
    .where(
      or(
        eq(code_indexing_manifest.kilo_user_id, userId),
        eq(code_indexing_manifest.organization_id, personalIndexId)
      )
    );

  // ── 3. Anonymize PII in retained tables ──────────────────────────────

  const storePurchases = await tx
    .select({
      id: kilo_pass_store_purchases.id,
      rawPayloadJson: kilo_pass_store_purchases.raw_payload_json,
    })
    .from(kilo_pass_store_purchases)
    .where(eq(kilo_pass_store_purchases.kilo_user_id, userId));

  for (const purchase of storePurchases) {
    await tx
      .update(kilo_pass_store_purchases)
      .set({
        app_account_token: null,
        purchase_token: null,
        raw_payload_json: redactStoreAccountLinkedJson(purchase.rawPayloadJson),
      })
      .where(eq(kilo_pass_store_purchases.id, purchase.id));
  }

  const storeEvents = await tx
    .select({
      id: kilo_pass_store_events.id,
      payloadJson: kilo_pass_store_events.payload_json,
    })
    .from(kilo_pass_store_events)
    .where(eq(kilo_pass_store_events.app_account_token, originalAppStoreAccountToken));

  for (const event of storeEvents) {
    await tx
      .update(kilo_pass_store_events)
      .set({
        app_account_token: null,
        payload_json: redactStoreAccountLinkedJson(event.payloadJson),
      })
      .where(eq(kilo_pass_store_events.id, event.id));
  }

  // kiloclaw_instances.admin_size_override JSONB carries actorEmail (an
  // admin's address) and a free-form reason (often referencing a ticket
  // or the customer scenario). Clear it on:
  //   (a) this user's retained destroyed instances — keeping the user's
  //       deletion clean of any reason text written about their incident;
  //   (b) ANY instance where this user was the admin actor — their email
  //       and reason text are their PII regardless of whose instance it
  //       targeted, so they need to be scrubbed when the actor is deleted.
  // The denormalized read-cache loses the audit trail, but the canonical
  // record lives in `kiloclaw_admin_audit_logs` (whose actor PII is
  // anonymized below by the same flow).
  await tx
    .update(kiloclaw_instances)
    .set({ admin_size_override: null })
    .where(
      or(
        eq(kiloclaw_instances.user_id, userId),
        sql`${kiloclaw_instances.admin_size_override}->>'actorId' = ${userId}`
      )
    );

  // Organization audit logs: keep the log entries, strip the deleted user's PII.
  //
  // The actor columns belong to the person who acted, so they are cleared on
  // the rows that person authored.
  await tx
    .update(organization_audit_logs)
    .set({ actor_email: null, actor_name: null })
    .where(eq(organization_audit_logs.actor_id, userId));

  // A structured detail names its *subject*, which is usually someone else, so
  // it is redacted by the address it holds rather than by the row's author.
  // Clearing it where the author matched instead would have erased another
  // member's address while leaving this one's in the rows about them. The
  // detail schema requires `email`, so a redacted row's detail no longer parses
  // and falls back to its event name — as a row written before the column did.
  if (user.google_user_email) {
    const address = user.google_user_email;
    await tx
      .update(organization_audit_logs)
      .set({
        details: sql`case when ${organization_audit_logs.details} is null then null else ${organization_audit_logs.details} - 'email' end`,
      })
      .where(eq(sql`${organization_audit_logs.details}->>'email'`, address));

    // The same address can sit in a detail's `emails` list rather than in its
    // `email` field: `setting.minimumBalanceAlert` stores the alert's recipients
    // as an array. Those rows are selected by containment — the list holds the
    // address — and the list is rebuilt without it. Every other detail key
    // survives. A list the scrub empties is dropped rather than written as
    // `[]`: the row's sentence names the recipients, so an empty list would
    // leave it dangling, while the absent key states the threshold alone. A
    // null detail is left null, and so is one that did not hold the address.
    await tx.execute(sql`
      UPDATE organization_audit_logs
      SET details = (${organization_audit_logs.details} - 'emails') || jsonb_strip_nulls(
        jsonb_build_object(
          'emails',
          NULLIF(
            COALESCE(
              (
                SELECT jsonb_agg(entry.recipient)
                FROM jsonb_array_elements_text(${organization_audit_logs.details}->'emails') AS entry(recipient)
                WHERE entry.recipient <> ${address}::text
              ),
              '[]'::jsonb
            ),
            '[]'::jsonb
          )
        )
      )
      WHERE jsonb_typeof(${organization_audit_logs.details}->'emails') = 'array'
        AND ${organization_audit_logs.details}->'emails' ? ${address}::text
    `);
  }

  await tx
    .update(organization_groups)
    .set({ created_by_kilo_user_id: null })
    .where(eq(organization_groups.created_by_kilo_user_id, userId));
  await tx
    .update(organization_group_memberships)
    .set({ assigned_by_kilo_user_id: null })
    .where(eq(organization_group_memberships.assigned_by_kilo_user_id, userId));
  await tx
    .update(organization_group_policy_settings)
    .set({ updated_by_kilo_user_id: null })
    .where(eq(organization_group_policy_settings.updated_by_kilo_user_id, userId));
  // Guardrails are org-owned policy, so they stay; only the creator reference is cleared.
  await tx
    .update(organization_guardrails)
    .set({ created_by_kilo_user_id: null })
    .where(eq(organization_guardrails.created_by_kilo_user_id, userId));

  // Security audit logs: keep org-owned entries, strip actor PII
  // (user-owned entries are cascade-deleted via owned_by_user_id FK)
  await tx
    .update(security_audit_log)
    .set({ actor_email: null, actor_name: null })
    .where(eq(security_audit_log.actor_id, userId));

  // KiloClaw admin audit logs: strip PII where user is the actor
  await tx
    .update(kiloclaw_admin_audit_logs)
    .set({ actor_email: null, actor_name: null })
    .where(eq(kiloclaw_admin_audit_logs.actor_id, userId));

  // KiloClaw admin audit logs: strip PII where user is the target
  await tx
    .update(kiloclaw_admin_audit_logs)
    .set({ target_user_id: ANONYMIZED_DELETED_USER_ID })
    .where(eq(kiloclaw_admin_audit_logs.target_user_id, userId));

  await tx
    .update(admin_action_audit_logs)
    .set({ actor_email: null, actor_name: null })
    .where(eq(admin_action_audit_logs.actor_id, userId));

  await tx
    .update(admin_action_audit_logs)
    .set({ target_id: ANONYMIZED_DELETED_USER_ID })
    .where(
      and(
        eq(admin_action_audit_logs.target_type, 'user'),
        eq(admin_action_audit_logs.target_id, userId)
      )
    );

  await tx
    .update(auth_audit_logs)
    .set({ user_id: ANONYMIZED_DELETED_USER_ID, subject_email_hash: null })
    .where(eq(auth_audit_logs.user_id, userId));

  // Attempts on the user's addresses that never resolved to an account, such as
  // a failed sign-in, carry only the hash. A row another account owns keeps its
  // hash: that account may hold the same address today. With an empty hash key
  // there is no hash to match.
  const emailHashes = [
    ...new Set(
      (
        await Promise.all(
          [originalEmail, ...providerEmails.map(row => row.email)].map(email =>
            authAuditEmailHash(email)
          )
        )
      ).flatMap(hash => hash ?? [])
    ),
  ];
  if (emailHashes.length > 0) {
    await tx
      .update(auth_audit_logs)
      .set({ subject_email_hash: null })
      .where(
        and(
          isNull(auth_audit_logs.user_id),
          inArray(auth_audit_logs.subject_email_hash, emailHashes)
        )
      );
  }

  await tx
    .update(model_eval_ingestions)
    .set({ promoted_by_email: deletedEmail })
    .where(sql`lower(${model_eval_ingestions.promoted_by_email}) = lower(${originalEmail})`);

  // Credit campaigns: strip the creator-admin reference. The campaigns
  // themselves are retained (they represent ongoing marketing relationships
  // and audit of granted credits), but the link back to the deleted user
  // is anonymized to match the other actor-column patterns above.
  await tx
    .update(credit_campaigns)
    .set({ created_by_kilo_user_id: ANONYMIZED_DELETED_USER_ID })
    .where(eq(credit_campaigns.created_by_kilo_user_id, userId));

  // Payment methods: soft-delete and strip address/name/IP fields
  await tx
    .update(payment_methods)
    .set({
      deleted_at: sql`coalesce(${payment_methods.deleted_at}, now())`,
      name: null,
      address_line1: null,
      address_line2: null,
      address_city: null,
      address_state: null,
      address_zip: null,
      address_country: null,
      http_x_forwarded_for: null,
      http_x_vercel_ip_city: null,
      http_x_vercel_ip_country: null,
      http_x_vercel_ip_latitude: null,
      http_x_vercel_ip_longitude: null,
      http_x_vercel_ja4_digest: null,
    })
    .where(eq(payment_methods.user_id, userId));

  // Contributor champions: anonymize email PII and nullify user link
  // Clear events linked through membership
  await tx
    .update(contributor_champion_events)
    .set({ github_author_email: null })
    .where(
      sql`${contributor_champion_events.contributor_id} IN (
        SELECT m.contributor_id FROM contributor_champion_memberships m
        WHERE m.linked_kilo_user_id = ${userId}
      )`
    );
  // Also clear events matched by email directly (covers un-enrolled contributors).
  // Use originalEmail captured before the user row was anonymized — the subquery
  // would resolve to the already-overwritten deleted+<id>@deleted.invalid address.
  await tx
    .update(contributor_champion_events)
    .set({ github_author_email: null })
    .where(
      sql`lower(${contributor_champion_events.github_author_email}) = lower(${originalEmail})`
    );
  // Clear manual_email for manually-enrolled contributors linked to this user
  // (either by exact email match OR via membership link). This must run before the
  // memberships update below nulls `linked_kilo_user_id`, or the membership-link arm
  // matches no rows and a linked contributor whose manual email differs is left behind.
  await tx
    .update(contributor_champion_contributors)
    .set({ manual_email: null })
    .where(
      or(
        sql`lower(${contributor_champion_contributors.manual_email}) = lower(${originalEmail})`,
        sql`${contributor_champion_contributors.id} IN (
          SELECT m.contributor_id FROM contributor_champion_memberships m
          WHERE m.linked_kilo_user_id = ${userId}
        )`
      )
    );
  await tx
    .update(contributor_champion_memberships)
    .set({ linked_kilo_user_id: null })
    .where(eq(contributor_champion_memberships.linked_kilo_user_id, userId));

  // ── 4. Delete owned content and nullify FK references ───────────────
  await tx.delete(user_feedback).where(eq(user_feedback.kilo_user_id, userId));
  await tx.delete(cloud_agent_feedback).where(eq(cloud_agent_feedback.kilo_user_id, userId));
  await tx
    .delete(app_reported_messages)
    .where(
      or(
        eq(app_reported_messages.kilo_user_id, userId),
        inArray(
          app_reported_messages.cli_session_id,
          tx
            .select({ session_id: cliSessions.session_id })
            .from(cliSessions)
            .where(eq(cliSessions.kilo_user_id, userId))
        )
      )
    );
  await tx
    .update(stripe_early_fraud_warning_cases)
    .set({ kilo_user_id: null })
    .where(eq(stripe_early_fraud_warning_cases.kilo_user_id, userId));
  await tx.execute(sql`
    UPDATE ${stripe_dispute_actions}
    SET target_key = replace(${stripe_dispute_actions.target_key}, ${userId}, 'deleted_user'),
        result_reference_id = CASE
          WHEN ${stripe_dispute_actions.result_reference_id} = ${userId} THEN NULL
          ELSE ${stripe_dispute_actions.result_reference_id}
        END,
        updated_at = now()
    WHERE case_id IN (
      SELECT id FROM ${stripe_dispute_cases}
      WHERE kilo_user_id = ${userId}
        OR accepted_by_kilo_user_id = ${userId}
    )
    AND (
      position(${userId} in ${stripe_dispute_actions.target_key}) > 0
      OR ${stripe_dispute_actions.result_reference_id} = ${userId}
    )
  `);
  await tx
    .update(stripe_dispute_cases)
    .set({ kilo_user_id: null })
    .where(eq(stripe_dispute_cases.kilo_user_id, userId));
  await tx
    .update(stripe_dispute_cases)
    .set({ accepted_by_kilo_user_id: null })
    .where(eq(stripe_dispute_cases.accepted_by_kilo_user_id, userId));
  await tx
    .update(security_advisor_scans)
    .set({ kilo_user_id: 'deleted', public_ip: null })
    .where(eq(security_advisor_scans.kilo_user_id, userId));
  if (captureAuthority) await captureDeletedUserAuthority(tx, userId, 'system:account-deletion');
  return { deletedDeviceSessionIds };
}

/** Drops the device sessions an erasure deleted and closes their realtime channels without re-inserting outbox rows for the erased user. */
async function releaseErasedDeviceSessions(userId: string, sessionIds: string[]): Promise<void> {
  if (sessionIds.length === 0) return;
  for (const sessionId of sessionIds) invalidateDeviceSession(sessionId);
  await scheduleDeviceSessionRealtimeClose({ kiloUserId: userId }, { persist: false });
}

async function purgeDeletedUserBotLinks(userId: string): Promise<void> {
  // Loaded lazily so the broad user module graph does not eagerly require the
  // ESM-only chat state adapters outside deletion paths.
  try {
    const [{ purgeKiloUserLinks }, { getBotState }] = await Promise.all([
      import('@/lib/bot-identity'),
      import('@/lib/bot/state'),
    ]);
    await purgeKiloUserLinks(getBotState(), userId, {
      deadlineMs: Date.now() + 30_000,
    });
    await deleteBotIdentityLinkPurge(db, userId);
  } catch {
    // Record a durable retry even when the deletion path did not commit a
    // marker (for example a held mutation whose plan returned null).
    await enqueueBotIdentityLinkPurge(db, userId);
  }
}

async function flushWebhookTriggersAfterErasure(userId: string): Promise<void> {
  try {
    await flushWebhookTriggerErasureForUser(userId, {
      deadlineMs: Date.now() + WEBHOOK_TRIGGER_ERASURE_CLEANUP_BUDGET_MS,
    });
  } catch (error) {
    console.warn('Webhook trigger erasure deferred', {
      errorName: error instanceof Error ? error.name : 'Unknown',
    });
  }
}

export async function softDeleteUser(userId: string) {
  const user = await findUserById(userId);
  if (!user) return;

  await assertUserCanBeSoftDeleted(userId);
  const holdRequired = await requiresWebAuthorityHold(userId);
  if (!webAuthorityEnabled() && holdRequired) {
    throw new WebAuthorityHoldUnavailable(
      'Hold-enrolled authority deletion requires active copy transport'
    );
  }
  const hashOpenAiIdentity = await prepareOpenAiIdentityHasher();
  await assertOpenAiIdentitiesReservable(userId, hashOpenAiIdentity);
  let erasedDeviceSessionIds: string[] = [];
  if (holdRequired) {
    const effects = [
      { kind: 'revoke', body: { actor: 'system:account-deletion', reason: 'account_deleted' } },
    ] as const;
    await runHeldWebAuthorityMutation({
      subject: userId,
      beforeApply: () => deleteUserClaudeProfiles(userId),
      async plan(tx) {
        await lockAccountErasure(tx);
        await lockGitHubIdentityWrites(tx, userId);
        const [current] = await tx
          .select({
            id: kilocode_users.id,
            email: kilocode_users.google_user_email,
            blockedReason: kilocode_users.blocked_reason,
          })
          .from(kilocode_users)
          .where(eq(kilocode_users.id, userId))
          .for('update');
        if (!current || isSoftDeletedBlockedReason(current.blockedReason)) return null;
        return { mutation: ['direct-account-deletion', current.id, current.email], effects };
      },
      async apply(tx) {
        // oxlint-disable-next-line drizzle/credential-delete-owner -- revoke account_deleted, the held effect
        const erased = await anonymizeCloudUserData(tx, userId, false, hashOpenAiIdentity);
        await enqueueBotIdentityLinkPurge(tx, userId);
        erasedDeviceSessionIds = erased.deletedDeviceSessionIds;
        return { value: undefined, effects };
      },
    });
    invalidateAccountDeduplicationCache();
    invalidateOpenAiChatGptConnectorCache(userId);
    invalidateOpenAiChatGptLiveConnectionCache(personalOpenAiChatGptOwnerKey(userId));
    evictBotInferenceTokens({ subject: userId });
    await releaseErasedDeviceSessions(userId, erasedDeviceSessionIds);
    await purgeDeletedUserBotLinks(userId);
    await flushWebhookTriggersAfterErasure(userId);
    return;
  }

  await deleteUserClaudeProfiles(userId);
  erasedDeviceSessionIds =
    (await withWebAuthorityWriter(async tx => {
      const erased = await anonymizeCloudUserData(tx, userId, true, hashOpenAiIdentity);
      await enqueueBotIdentityLinkPurge(tx, userId);
      return erased.deletedDeviceSessionIds;
    })) ?? erasedDeviceSessionIds;
  invalidateAccountDeduplicationCache();
  invalidateOpenAiChatGptConnectorCache(userId);
  invalidateOpenAiChatGptLiveConnectionCache(personalOpenAiChatGptOwnerKey(userId));
  evictBotInferenceTokens({ subject: userId });
  await releaseErasedDeviceSessions(userId, erasedDeviceSessionIds);
  await purgeDeletedUserBotLinks(userId);
  await flushWebhookTriggersAfterErasure(userId);
}

// We always stytch approve users who accept organization invites
// so they don't get dumped onto the stych flow after accepting and get
// free credits
export async function ensureHasValidStytch(id: User['id']) {
  await db
    .update(kilocode_users)
    .set({ has_validation_stytch: true })
    .where(eq(kilocode_users.id, id));
}

// Auth Provider Management Functions

export type UserAuthProvider = typeof user_auth_provider.$inferSelect;

export async function getUserAuthProviders(kiloUserId: string): Promise<UserAuthProvider[]> {
  return await db
    .select()
    .from(user_auth_provider)
    .where(eq(user_auth_provider.kilo_user_id, kiloUserId))
    .orderBy(user_auth_provider.created_at);
}

export async function getOAuthDisplayNames(userId: string): Promise<Map<AuthProviderId, string>> {
  const rows = await db
    .select({
      provider: user_auth_provider.provider,
      display_name: user_auth_provider.display_name,
    })
    .from(user_auth_provider)
    .where(
      and(eq(user_auth_provider.kilo_user_id, userId), isNotNull(user_auth_provider.display_name))
    );
  return new Map(rows.map(r => [r.provider, r.display_name ?? '']));
}

export async function findUserIdByAuthProvider(
  provider: AuthProviderId,
  providerAccountId: string
) {
  const result = await db.query.user_auth_provider.findFirst({
    where: and(
      eq(user_auth_provider.provider, provider),
      eq(user_auth_provider.provider_account_id, providerAccountId)
    ),
    columns: { kilo_user_id: true },
  });
  return result?.kilo_user_id ?? null;
}

export type AuthProviderUserLookup = { userId: string; user: User | null };

/**
 * Resolves a provider identity to its user in one primary LEFT JOIN. A dangling provider row (a
 * method whose user was deleted) still resolves its user id beside a null user, matching the
 * serial provider-then-user reads without treating the provider as unlinked.
 */
export async function findUserByAuthProvider(
  provider: AuthProviderId,
  providerAccountId: string
): Promise<AuthProviderUserLookup | null> {
  const joined = await findProviderUserJoin(provider, providerAccountId);
  if (!joined) return null;
  return { userId: joined.kiloUserId, user: (joined.user as User | null) ?? null };
}

/**
 * Get all auth providers for a user by email.
 * Returns all providers the user has linked, categorized by type.
 * Used for provider selection UI when user has multiple sign-in options.
 *
 * Resolves both exact linked-provider email and normalized primary-email
 * candidates. This keeps discovery aligned with magic-link sign-in without
 * letting either lookup source silently take precedence over the other.
 *
 * @param email - Any email linked to the user's account or normalized primary email.
 *
 * Discovery must distinguish an unknown email from conflicting identities so
 * callers can fail closed rather than treating an ambiguous account as new.
 */
type UserProviderInfo = {
  kiloUserId: string;
  providers: AuthProviderId[];
  primaryEmail: string;
  workosHostedDomain?: string;
};

export type UserProviderLookupResult =
  | { kind: 'found'; user: UserProviderInfo }
  | { kind: 'not_found' }
  | { kind: 'ambiguous' };

type EmailAccountCandidate = {
  id: string;
  google_user_email: string;
  hosted_domain: string | null;
  providers: { provider: AuthProviderId; hosted_domain: string | null }[];
};

const emailAccountCandidateColumns = {
  id: kilocode_users.id,
  google_user_email: kilocode_users.google_user_email,
  hosted_domain: kilocode_users.hosted_domain,
  providers: sql<EmailAccountCandidate['providers']>`COALESCE((
    SELECT jsonb_agg(
      jsonb_build_object('provider', p.provider, 'hosted_domain', p.hosted_domain)
      ORDER BY p.created_at
    )
    FROM user_auth_provider p
    WHERE p.kilo_user_id = ${kilocode_users.id}
  ), '[]'::jsonb)`,
};

async function getEmailAccountCandidates(email: string) {
  const lowerEmail = email.toLowerCase().trim();
  // Keep the legacy null-column fallback used by findUserByNormalizedEmail,
  // but always resolve it alongside the exact linked-provider source. Looking
  // at two candidates from each source is enough to identify ambiguity.
  const [linkedProviders, normalizedUsers] = await Promise.all([
    db
      .selectDistinct({ kilo_user_id: user_auth_provider.kilo_user_id })
      .from(user_auth_provider)
      .where(eq(sql`lower(${user_auth_provider.email})`, lowerEmail))
      .limit(2),
    db
      .select(emailAccountCandidateColumns)
      .from(kilocode_users)
      .where(primaryMailboxMatch(email))
      .limit(2),
  ]);
  const candidateUserIds = new Set([
    ...linkedProviders.map(provider => provider.kilo_user_id),
    ...normalizedUsers.map(user => user.id),
  ]);

  return { candidateUserIds, normalizedUsers };
}

export async function getCrossAccountEmailConflicts(
  emails: string[],
  currentUserId: string,
  database: typeof db | DrizzleTransaction = db
): Promise<Map<string, boolean>> {
  const uniqueEmails = [...new Set(emails)];
  if (uniqueEmails.length === 0) return new Map();

  const lowerEmails = [...new Set(uniqueEmails.map(email => email.toLowerCase().trim()))];
  const [linkedProviderMatches, primaryEmailMatches] = await Promise.all([
    database
      .select({ email: user_auth_provider.email })
      .from(user_auth_provider)
      .where(
        and(
          inArray(sql`lower(${user_auth_provider.email})`, lowerEmails),
          ne(user_auth_provider.kilo_user_id, currentUserId)
        )
      ),
    database
      .select({
        normalizedEmail: kilocode_users.normalized_email,
        primaryEmail: kilocode_users.google_user_email,
      })
      .from(kilocode_users)
      .where(and(ne(kilocode_users.id, currentUserId), primaryMailboxesMatch(uniqueEmails))),
  ]);

  return new Map(
    uniqueEmails.map(email => {
      const lowerEmail = email.toLowerCase().trim();
      const normalizedEmail = normalizeEmail(email);
      const hasConflict =
        linkedProviderMatches.some(match => match.email.toLowerCase() === lowerEmail) ||
        primaryEmailMatches.some(match =>
          match.normalizedEmail
            ? match.normalizedEmail === normalizedEmail
            : match.primaryEmail.toLowerCase() === lowerEmail
        );
      return [email, hasConflict];
    })
  );
}

export async function getAllUserProviders(email: string): Promise<UserProviderLookupResult> {
  // A submitted email only determines discovery options; provider callbacks
  // and magic-link verification remain the authentication authority.
  const { candidateUserIds, normalizedUsers } = await getEmailAccountCandidates(email);
  if (candidateUserIds.size > 1) {
    return { kind: 'ambiguous' };
  }
  const candidateUserId = candidateUserIds.values().next().value;
  if (!candidateUserId) {
    return { kind: 'not_found' };
  }

  const user = normalizedUsers.find(normalizedUser => normalizedUser.id === candidateUserId);
  if (user) {
    return getUserProviderInfo(user);
  }

  const [linkedUser] = await db
    .select(emailAccountCandidateColumns)
    .from(kilocode_users)
    .where(eq(kilocode_users.id, candidateUserId))
    .limit(1);
  if (!linkedUser) return { kind: 'not_found' };

  return getUserProviderInfo(linkedUser);
}

function getUserProviderInfo(user: EmailAccountCandidate): UserProviderLookupResult {
  // The matched account, rather than the submitted address, is authoritative
  // for its supported methods and primary-domain SSO enforcement.
  const { providers } = user;
  const workosProvider = providers.find(p => p.provider === 'workos');
  const discoveredProviders =
    providers.length > 0 ? providers.map(p => p.provider) : inferRowlessAuthProviders(user);

  return {
    kind: 'found',
    user: {
      kiloUserId: user.id,
      providers: discoveredProviders,
      primaryEmail: user.google_user_email,
      workosHostedDomain: workosProvider?.hosted_domain ?? undefined,
    },
  };
}

export function inferRowlessAuthProviders(
  user: Pick<User, 'id' | 'hosted_domain'>
): AuthProviderId[] {
  const legacyOAuthProvider = parseLegacyOAuthProvider(user.id);
  if (legacyOAuthProvider) return [legacyOAuthProvider];
  if (isUuidUserId(user.id)) return ['email'];

  switch (user.hosted_domain) {
    case hosted_domain_specials.non_workspace_google_account:
      return ['google'];
    case hosted_domain_specials.anaconda:
      return ['anaconda'];
    case hosted_domain_specials.apple:
      return ['apple'];
    case hosted_domain_specials.github:
      return ['github'];
    case hosted_domain_specials.gitlab:
      return ['gitlab'];
    case hosted_domain_specials.linkedin:
      return ['linkedin'];
    case hosted_domain_specials.discord:
      return ['discord'];
    case hosted_domain_specials.openai:
      return ['openai'];
    case hosted_domain_specials.claude:
      return ['claude'];
    case hosted_domain_specials.email:
      return ['email'];
    default:
      return [];
  }
}

function parseLegacyOAuthProvider(userId: string): AuthProviderId | null {
  const match = /^oauth\/(google|github|gitlab):(.+)$/.exec(userId);
  switch (match?.[1]) {
    case 'google':
    case 'github':
    case 'gitlab':
      return match[1];
    default:
      return null;
  }
}

function isUuidUserId(userId: string): boolean {
  return z.uuid().safeParse(userId).success;
}

/**
 * Look up WorkOS organization by domain.
 * Returns the organization only when exactly one is found.
 * Multiple organizations are an ambiguous security configuration and fail closed.
 *
 * @param domain - The domain to look up
 * @returns The WorkOS organization, or null if not found
 */
export async function getWorkOSOrganization(domain: string) {
  const orgResult = await (
    await getWorkOsClient()
  ).organizations.listOrganizations({
    domains: [domain],
  });

  if (orgResult.data.length === 1) {
    return orgResult.data[0];
  }

  if (orgResult.data.length > 1) {
    captureMessage(
      `Multiple WorkOS organizations found for domain: ${domain} (count: ${orgResult.data.length})`,
      'warning'
    );
    return null;
  }

  return null;
}

type LinkAuthErrors =
  | typeof PENDING_LINK_FAILURES.accountAlreadyLinked
  | typeof PENDING_LINK_FAILURES.providerAlreadyLinked
  | typeof PENDING_LINK_FAILURES.linkingFailed
  | 'SIGNUP-UNAVAILABLE';
/** `linkedAt` is when the link row was written, or null when the identical account was already linked. */
export type LinkAuthProviderResult = Result<{ linkedAt: string | null }, LinkAuthErrors>;

export type AuthProviderLinking = Pick<
  UserAuthProvider,
  | 'kilo_user_id'
  | 'provider'
  | 'provider_account_id'
  | 'email'
  | 'avatar_url'
  | 'display_name'
  | 'hosted_domain'
> & { uts_import_proof?: UserAuthProvider['uts_import_proof'] };

export async function linkAuthProviderToUser(
  authProviderData: AuthProviderLinking,
  txHooks?: LinkAccountTransactionHooks
): Promise<LinkAuthProviderResult> {
  const kiloUserId = authProviderData.kilo_user_id;
  // Check if this provider account is already linked to another user
  const existing_kilo_user_id = await findUserIdByAuthProvider(
    authProviderData.provider,
    authProviderData.provider_account_id
  );

  if (existing_kilo_user_id && existing_kilo_user_id !== kiloUserId) {
    return failureResult(PENDING_LINK_FAILURES.accountAlreadyLinked);
  }

  // Check if user already has this provider linked
  const userProviders = await getUserAuthProviders(kiloUserId);
  const existingProvider = userProviders.find(p => p.provider === authProviderData.provider);

  if (existingProvider) {
    // An identical account id is the same verified external person, so linking
    // again is a no-op success instead of an error. The ChatGPT issuer scopes
    // its subject as `<issuer>#<sub>`, which is the stable external identity:
    // reconnecting after an expiry - or after linking for sign-in only - must
    // not fail on an already-present row. A different account id for the same
    // provider stays PROVIDER-ALREADY-LINKED.
    if (existingProvider.provider_account_id === authProviderData.provider_account_id) {
      return successResult({ linkedAt: null });
    }
    return failureResult(PENDING_LINK_FAILURES.providerAlreadyLinked);
  }
  if (await requiresWebAuthorityHold(kiloUserId)) throw new WebAuthorityHoldUnavailable();

  const sanitizedAuthProviderData = {
    ...authProviderData,
    avatar_url: validHttpsImageUrl(authProviderData.avatar_url) ?? '',
  };
  // Precompute the deletion HMAC and any caller preparation (e.g., KMS sealing
  // key) outside the locked writer so network calls never hold DB row locks.
  const precomputedHmac = await precomputeDeletionEmailHmac(authProviderData.email);
  let openAiHmac: string | undefined;
  if (authProviderData.provider === 'openai') {
    const hashIdentity = await prepareOpenAiIdentityHasher();
    if (hashIdentity instanceof Error) return failureResult('SIGNUP-UNAVAILABLE');
    openAiHmac = hashIdentity(authProviderData.provider_account_id);
  }
  if (txHooks?.beforeTx) await txHooks.beforeTx();
  const insert = (executor: typeof db | DrizzleTransaction) =>
    executor.insert(user_auth_provider).values(sanitizedAuthProviderData).returning();
  // Lock the account row and recheck blocked/deleting state plus the deletion
  // fence inside the linking transaction: an early check cannot stop a block
  // or erasure committed after it, and the write must not land first.
  const linkLocked = async (tx: DrizzleTransaction) => {
    const [locked] = await tx
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, kiloUserId))
      .for('update');
    if (!locked || refusesAccountSignIn(locked)) return null;
    const fence = await deletionFenceVerdict({
      email: authProviderData.email,
      userId: kiloUserId,
      executor: tx,
      precomputed: precomputedHmac,
    });
    // A fence that could not be evaluated is retryable; only an active deletion refuses.
    if (fence === 'unavailable') return 'unavailable' as const;
    if (fence === 'active') return null;
    if (txHooks?.assertAuthorized && !(await txHooks.assertAuthorized(tx))) return null;
    // Auto-link authorization can lock the SSO domain. Take the identity lock second, as signup does.
    if (openAiHmac && (await isBlockedOpenAiIdentity(openAiHmac, kiloUserId, tx)))
      return PENDING_LINK_FAILURES.accountAlreadyLinked;
    const rows = await insert(tx);
    if (rows.length > 0 && webAuthorityEnabled()) await advanceUserAuthorityVersion(tx, kiloUserId);
    if (rows.length > 0 && txHooks?.afterLinkInTx) await txHooks.afterLinkInTx(tx);
    return rows;
  };
  const linkedRows = webAuthorityEnabled()
    ? await withWebAuthorityWriter(linkLocked)
    : await db.transaction(linkLocked);
  if (linkedRows === 'unavailable') return failureResult('SIGNUP-UNAVAILABLE');
  if (linkedRows === null) return failureResult(PENDING_LINK_FAILURES.linkingFailed);
  if (linkedRows === PENDING_LINK_FAILURES.accountAlreadyLinked) return failureResult(linkedRows);
  const [newAuthProvider] = linkedRows;

  if (!newAuthProvider) {
    return failureResult(PENDING_LINK_FAILURES.linkingFailed);
  }

  return successResult({ linkedAt: newAuthProvider.created_at });
}

async function tryVerifyDiscordGuildMembership(
  provider: AuthProviderId,
  providerAccountId: string,
  kiloUserId: string
) {
  if (provider !== 'discord') return;
  try {
    const isMember = await checkDiscordGuildMembership(providerAccountId);
    if (isMember) {
      await db
        .update(kilocode_users)
        .set({
          discord_server_membership_verified_at: new Date().toISOString(),
        })
        .where(eq(kilocode_users.id, kiloUserId));
    }
  } catch (error) {
    captureException(error, {
      tags: { operation: 'discord_server_membership_verification' },
      extra: { kiloUserId },
    });
  }
}

/**
 * The copy work an unlink performed before it may delete: the mirror version it delivered, when a
 * pending import was settled. A caller that settles the copy before spending another approval
 * passes it to `unlinkAuthProviderFromUser`, which reuses that delivery.
 */
export type UnlinkCopyPreparation = { mirroredVersion?: number };

/** A change that must wait for the account's copy to UTS. Nothing was changed. */
function accountCopyPendingFailure(): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: SIGN_IN_METHOD_CHANGE_REFUSAL_MESSAGES.copyPending,
    cause: new UpstreamApiError(SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.copyPending),
  });
}

/**
 * Copy mode: UTS must hold Web's pending mirror changes before a `credential-removal` reaches it.
 * A method added only in Web, followed by the removal of the old method, leaves UTS with no
 * sign-in method and quarantines the account. A snapshot UTS cannot import is not a reason to hold
 * the unlink back: the drain refuses that snapshot for the same reason, so waiting would never let
 * the unlink succeed. Those accounts keep the pre-copy behaviour.
 *
 * A transient refusal, and a pending mailbox proof, return a retryable failure before anything is
 * deleted, matching the drain's own settlements.
 */
export async function prepareUnlinkAccountCopy(
  kiloUserId: string,
  provider: AuthProviderId
): Promise<Result<UnlinkCopyPreparation, TRPCError>> {
  // A held account settles its removal through the authority hold, which validates the mutation
  // against UTS. Every other removal waits for the pending mirror first.
  if (!webAccountCopyEnabled() || (await requiresWebAuthorityHold(kiloUserId)))
    return successResult();
  const pending = await db.query.uts_account_import_outbox.findFirst({
    where: and(
      eq(uts_account_import_outbox.user_id, kiloUserId),
      eq(uts_account_import_outbox.status, 'pending')
    ),
    columns: { subject_key: true },
  });
  if (!pending) return successResult();
  const source = await loadWebAccountMirror(kiloUserId);
  if (source.outcome === 'temporarily_unavailable' || source.outcome === 'budget_exhausted')
    return failureResult(accountCopyPendingFailure());
  if (
    source.outcome === 'unsupported_snapshot' &&
    (source.reason === 'authority_effect_pending' ||
      source.reason === 'mailbox_proof_pending' ||
      source.reason === 'mailbox_proof_correction_pending')
  )
    return failureResult(accountCopyPendingFailure());
  if (source.outcome !== 'snapshot' || source.snapshot.status === 'deleted') return successResult();
  // Importing a snapshot whose only methods are the one being removed would create or refresh a
  // UTS account with no surviving sign-in method. An SSO-required domain is only satisfied by a
  // WorkOS method, as UTS's own usable-method rule decides.
  const removedIdentity = provider === 'claude' ? 'anthropic' : provider;
  const surviving = source.snapshot.verified_identities.filter(
    row => row.provider !== removedIdentity
  );
  const keepsMethod =
    source.snapshot.sso_authority === null
      ? source.snapshot.passkeys.length > 0 || surviving.length > 0
      : surviving.some(row => row.provider === 'workos');
  if (!keepsMethod) return successResult();
  const delivered = await deliverSnapshot(kiloUserId, source.snapshot);
  if (delivered.outcome === 'retry') return failureResult(accountCopyPendingFailure());
  return delivered.outcome === 'ready'
    ? successResult({ mirroredVersion: source.snapshot.source_version })
    : successResult();
}

/**
 * Whether the account still holds the mirror version the delivery settled. The caller locked the
 * user row before this check, so the version row's lock completes the serialization: a concurrent
 * authority writer cannot move the version between the check and the removal.
 */
async function mirrorIsCurrent(
  tx: DrizzleTransaction,
  kiloUserId: string,
  mirroredVersion: number
): Promise<boolean> {
  const [user] = await tx
    .select({ updatedAt: kilocode_users.updated_at })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, kiloUserId));
  const [version] = await tx
    .select({ version: uts_web_authority_versions.source_version })
    .from(uts_web_authority_versions)
    .where(
      and(
        eq(uts_web_authority_versions.stream, 'user'),
        eq(uts_web_authority_versions.subject, kiloUserId)
      )
    )
    .for('update');
  // The same fallback the delivery compares against, so both judge the snapshot's own version.
  return (version?.version ?? Date.parse(user?.updatedAt ?? '')) === mirroredVersion;
}

/** Whether the provider can be unlinked: it is linked and is not the last method. */
export async function checkAuthProviderUnlink(
  kiloUserId: string,
  provider: AuthProviderId
): Promise<OptionalError<TRPCError>> {
  const userProviders = await getUserAuthProviders(kiloUserId);

  if (userProviders.length <= 1)
    return trpcFailure({
      code: 'BAD_REQUEST',
      message: 'Cannot unlink the last authentication method',
      cause: new UpstreamApiError(SIGN_IN_METHOD_REFUSAL_CODES.lastMethod),
    });

  if (!userProviders.some(p => p.provider === provider)) {
    return trpcFailure({
      code: 'BAD_REQUEST',
      message: `User does not have a linked ${provider} account`,
      cause: new UpstreamApiError(SIGN_IN_METHOD_REFUSAL_CODES.notLinked),
    });
  }

  return successResult();
}

/** The caller's one-time approval: uses the code in `tx` and returns the refusal to raise. */
export type UnlinkApproval = (tx?: DrizzleTransaction) => Promise<TRPCError | null>;

export type UnlinkOptions = {
  /** A caller that settled the copy before spending an approval passes it, so it is reused. */
  prepared?: UnlinkCopyPreparation;
  /**
   * The approval for this removal. The change transaction runs it after the mirror fence, so a
   * refused mirror never spends it, and the removal never runs without it.
   */
  consumeApproval?: UnlinkApproval;
};

/**
 * Removes the provider's link rows. `removedLinkCreatedAt` holds when each
 * removed row was written, empty when a concurrent unlink removed them first.
 */
export async function unlinkAuthProviderFromUser(
  kiloUserId: string,
  provider: AuthProviderId,
  { prepared, consumeApproval }: UnlinkOptions = {}
): Promise<Result<{ removedLinkCreatedAt: string[] }, TRPCError>> {
  const unlinkable = await checkAuthProviderUnlink(kiloUserId, provider);
  if (!unlinkable.success) return unlinkable;

  // Checked before the approval is spent, so a missing key costs the person no code.
  const hashOpenAiIdentity = provider === 'openai' ? await prepareOpenAiIdentityHasher() : null;
  if (hashOpenAiIdentity instanceof Error) {
    return trpcFailure({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Your ChatGPT account could not be unlinked right now. Try again in a few minutes.',
    });
  }

  const held = await requiresWebAuthorityHold(kiloUserId);
  let mirroredVersion: number | undefined;
  if (!held) {
    // A caller may settle the copy before it spends an approval, so the removal reuses that work.
    if (prepared !== undefined) {
      mirroredVersion = prepared.mirroredVersion;
    } else {
      const copy = await prepareUnlinkAccountCopy(kiloUserId, provider);
      if (!copy.success) return copy;
      mirroredVersion = copy.mirroredVersion;
    }
  }

  const removalEffects = (rows: { provider_account_id: string }[]) =>
    rows
      .sort((left, right) => left.provider_account_id.localeCompare(right.provider_account_id))
      .map(row => providerRemovalEvent({ ...row, provider }, `user:${kiloUserId}`))
      .filter(event => event !== undefined);

  // The survivor rule rechecked under the owner lock: the target must still be
  // linked and at least one other provider row must survive it. Without the
  // lock two concurrent approved unlinks can each pass the pre-check and
  // together remove the last method.
  async function survivorRefusal(tx: DrizzleTransaction): Promise<FailureResult<TRPCError> | null> {
    const rows = await tx
      .select({ provider: user_auth_provider.provider })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, kiloUserId))
      .for('update');
    if (!rows.some(row => row.provider === provider)) {
      return trpcFailure({
        code: 'BAD_REQUEST',
        message: `User does not have a linked ${provider} account`,
        cause: new UpstreamApiError(SIGN_IN_METHOD_REFUSAL_CODES.notLinked),
      });
    }
    if (!rows.some(row => row.provider !== provider)) {
      return trpcFailure({
        code: 'BAD_REQUEST',
        message: 'Cannot unlink the last authentication method',
        cause: new UpstreamApiError(SIGN_IN_METHOD_REFUSAL_CODES.lastMethod),
      });
    }
    return null;
  }

  async function remove(executor: DrizzleTransaction, capture = true) {
    if (provider === 'openai') {
      await reserveOpenAiIdentities(executor, kiloUserId, hashOpenAiIdentity);
      // The personal delegated ChatGPT credential proves the same external
      // identity, so it dies in this transaction with the provider link.
      // Organization rows (per-member and shared-services) never match the
      // personal owner predicate and survive.
      await clearOpenAiChatGptConnection(openAiChatGptPersonalOwner(kiloUserId), executor);
    }
    if (provider === 'discord') {
      await executor
        .update(kilocode_users)
        .set({ discord_server_membership_verified_at: null })
        .where(eq(kilocode_users.id, kiloUserId));
    }
    // oxlint-disable-next-line drizzle/credential-delete-owner -- credential-removal identity
    const removed = await executor
      .delete(user_auth_provider)
      .where(
        and(
          eq(user_auth_provider.kilo_user_id, kiloUserId),
          eq(user_auth_provider.provider, provider)
        )
      )
      .returning({
        created_at: user_auth_provider.created_at,
        provider_account_id: user_auth_provider.provider_account_id,
      });

    if (provider === 'discord') {
      await executor
        .update(platform_bot_grants)
        .set({
          provider_account_id: null,
          revoked_at: sql`coalesce(${platform_bot_grants.revoked_at}, now())`,
        })
        .where(
          and(
            eq(platform_bot_grants.kilo_user_id, kiloUserId),
            eq(platform_bot_grants.platform, 'discord')
          )
        );
    }
    if (capture) {
      await enqueueUserAuthority(executor, kiloUserId, ...removalEffects(removed));
    }
    return removed;
  }
  let removed: { created_at: string; provider_account_id: string }[];
  if (held) {
    // The hold validates the mutation against UTS itself, so the approval is used before it runs.
    const refusal = consumeApproval === undefined ? null : await consumeApproval();
    if (refusal !== null) return failureResult(refusal);
    removed =
      (await runHeldWebAuthorityMutation({
        subject: kiloUserId,
        async plan(tx) {
          await lockGitHubIdentityWrites(tx, kiloUserId);
          await tx
            .select({ id: kilocode_users.id })
            .from(kilocode_users)
            .where(eq(kilocode_users.id, kiloUserId))
            .for('update');
          const rows = await tx
            .select({
              provider: user_auth_provider.provider,
              provider_account_id: user_auth_provider.provider_account_id,
              created_at: user_auth_provider.created_at,
            })
            .from(user_auth_provider)
            .where(eq(user_auth_provider.kilo_user_id, kiloUserId))
            .orderBy(user_auth_provider.provider_account_id)
            .for('update');
          const selected = rows.filter(row => row.provider === provider);
          if (selected.length === 0 || rows.length <= selected.length) return null;
          return {
            mutation: [
              'credential-unlink',
              provider,
              ...selected.flatMap(row => [row.provider_account_id, row.created_at]),
            ],
            effects: removalEffects(selected),
          };
        },
        async apply(tx) {
          const rows = await remove(tx, false);
          return { value: rows, effects: removalEffects(rows) };
        },
      })) ?? [];
  } else if (webAuthorityEnabled() || provider === 'discord') {
    const outcome = await withWebAuthorityWriter(async tx => {
      // Every unlink of one account takes this row first, fenced or not, so the mirror fence and
      // the account-code lock can never be acquired in opposite orders by two concurrent unlinks.
      await tx
        .select({ id: kilocode_users.id })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, kiloUserId))
        .for('update');
      // The removal applies to the mirror the delivery settled. A concurrent authority write
      // leaves that snapshot stale, so refuse instead of deleting against it.
      if (
        mirroredVersion !== undefined &&
        !(await mirrorIsCurrent(tx, kiloUserId, mirroredVersion))
      )
        return { kind: 'copy-pending' as const };
      // Recheck the surviving method set under the owner lock before the
      // approval is consumed, so neither spends on a last-method removal.
      const survivor = await survivorRefusal(tx);
      if (survivor !== null) return { kind: 'refused' as const, refusal: survivor.error };
      // The approval commits with the removal, so a refused mirror never spends it.
      const refusal = consumeApproval === undefined ? null : await consumeApproval(tx);
      if (refusal !== null) return { kind: 'refused' as const, refusal };
      return { kind: 'removed' as const, rows: await remove(tx) };
    });
    if (outcome.kind === 'copy-pending') return failureResult(accountCopyPendingFailure());
    if (outcome.kind === 'refused') return failureResult(outcome.refusal);
    removed = outcome.rows;
  } else {
    // The fallback branch is transactional too: owner lock, survivor recheck,
    // approval consumption, and deletion (including the personal OpenAI
    // credential in `remove`) commit or roll back together.
    const outcome = await db.transaction(async tx => {
      await tx
        .select({ id: kilocode_users.id })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, kiloUserId))
        .for('update');
      const survivor = await survivorRefusal(tx);
      if (survivor !== null) return { kind: 'refused' as const, refusal: survivor.error };
      const refusal = consumeApproval === undefined ? null : await consumeApproval(tx);
      if (refusal !== null) return { kind: 'refused' as const, refusal };
      return { kind: 'removed' as const, rows: await remove(tx) };
    });
    if (outcome.kind === 'refused') return failureResult(outcome.refusal);
    removed = outcome.rows;
  }

  return successResult({ removedLinkCreatedAt: removed.map(row => row.created_at) });
}
