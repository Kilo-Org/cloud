/* eslint-disable drizzle/enforce-delete-with-where */
import { db } from '@kilocode/web-shared/lib/drizzle';
import { isDeviceSessionActive } from '@kilocode/web-shared/lib/auth/device-session-cache';
import { clearUtsCopyFixtures } from '@/tests/helpers/uts-copy-fixtures';
import { shareClaudeBillingConnection } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import { enqueueUtsAccountImport } from '@kilocode/web-shared/lib/uts-bff/account-import-outbox';
import {
  enqueueUserAuthority,
  advanceUserAuthorityVersion,
  primaryEmailAuthorityEvent,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  payment_methods,
  kilocode_users,
  uts_account_import_outbox,
  uts_mailbox_proof_corrections,
  uts_auth_import_handoffs,
  user_affiliate_attributions,
  user_affiliate_events,
  user_auth_provider,
  user_avatars,
  platform_bot_grants,
  uts_web_authority_outbox,
  uts_web_authority_versions,
  credit_transactions,
  kilo_pass_store_events,
  kilo_pass_store_purchases,
  kilo_pass_subscriptions,
  kilo_pass_issuances,
  kilo_pass_issuance_items,
  kilo_pass_welcome_promo_payment_fingerprint_claims,
  enrichment_data,
  referral_codes,
  referral_code_usages,
  organization_memberships,
  organization_sso_domains,
  organization_user_limits,
  organization_user_usage,
  organization_audit_logs,
  organization_groups,
  organization_group_memberships,
  organization_group_policy_settings,
  organization_guardrails,
  byoc_connections,
  organization_invitations,
  organization_recommendation_dismissals,
  security_audit_log,
  organizations,
  user_feedback,
  contributor_champion_contributors,
  contributor_champion_events,
  contributor_champion_memberships,
  cloud_agent_feedback,
  code_indexing_manifest,
  code_indexing_search,
  cloud_agent_webhook_triggers,
  user_admin_notes,
  magic_link_tokens,
  device_sessions,
  device_refresh_tokens,
  native_attested_keys,
  user_sign_in_contexts,
  native_admission_challenges,
  stytch_fingerprints,
  kiloclaw_instances,
  kiloclaw_google_oauth_connections,
  kiloclaw_inbound_email_aliases,
  kiloclaw_inbound_email_reserved_aliases,
  kiloclaw_version_pins,
  kiloclaw_image_catalog,
  security_findings,
  security_finding_notifications,
  maintenance_window_notifications,
  maintenance_windows,
  support_access_grants,
  support_access_grant_events,
  security_remediation_attempts,
  security_remediations,
  security_analysis_queue,
  security_analysis_owner_state,
  security_agent_commands,
  security_agent_repository_sync_state,
  kiloclaw_earlybird_purchases,
  kiloclaw_subscriptions,
  kiloclaw_email_log,
  transactional_email_log,
  kiloclaw_cli_runs,
  bot_requests,
  bot_request_cloud_agent_sessions,
  kiloclaw_admin_audit_logs,
  admin_action_audit_logs,
  auth_audit_logs,
  blacklisted_domains_settings,
  kiloclaw_scheduled_actions,
  kiloclaw_scheduled_action_stages,
  kiloclaw_scheduled_action_targets,
  user_push_tokens,
  user_activity_tokens,
  user_notification_preferences,
  user_notification_history,
  agent_briefing_snapshots,
  agent_briefing_context_preferences,
  agent_briefing_preferences,
  cli_sessions_v2,
  session_closed_turns,
  cli_session_retirements,
  spend_alert_settings,
  spend_alert_rules,
  spend_alert_rule_state,
  spend_alert_deliveries,
  user_data_export_object_deletions,
  security_advisor_scans,
  enkrypt_usage_v2,
  enkrypt_usage_decision,
  enkrypt_usage_guardrail,
  usage_session,
  credit_campaigns,
  agent_environment_profiles,
  agent_environment_profile_mcp_servers,
  agent_environment_profile_skills,
  cloud_agent_sandbox_allocation_settings,
  cloud_agent_environments,
  cloud_agent_environment_setup_runs,
  environmentSetupRunDataSchema,
  deleted_user_email_tombstones,
  blocked_openai_identities,
  impact_attribution_touches,
  impact_advocate_participants,
  impact_advocate_registration_attempts,
  impact_referrals,
  impact_referral_conversions,
  impact_referral_reward_decisions,
  impact_referral_rewards,
  impact_referral_reward_applications,
  impact_advocate_reward_redemptions,
  impact_conversion_reports,
  github_branch_pull_requests,
  auto_routing_custom_routers,
  user_model_preferences,
  manual_request_labels,
  manual_request_label_attempts,
  MANUAL_REQUEST_LABEL_STATUS_CODES,
  MANUAL_REQUEST_LABEL_STEP_KIND_CODES,
  github_install_states,
  code_review_feedback_events,
  code_review_memory_proposals,
  user_github_app_tokens,
  github_signing_key_cleanups,
  platform_oauth_credentials,
  platform_access_token_credentials,
  platform_integrations,
  github_app_installations,
  model_eval_ingestions,
  microdollar_usage,
  microdollar_usage_metadata,
  microdollar_usage_v2,
  stripe_dispute_actions,
  stripe_dispute_cases,
  stripe_early_fraud_warning_cases,
  stripe_early_fraud_warning_actions,
  coding_plan_availability_intents,
  coding_plan_key_inventory,
  coding_plan_subscriptions,
  byok_api_keys,
  openai_chatgpt_connections,
  claude_billing_connection_grants,
  claude_billing_connections,
  operation_ledgers,
  analytics_event_outbox,
  device_session_realtime_closes,
  bouncer_credit_event_outbox,
  webhook_events_v2,
  bouncer_usage_event_outbox,
  custom_llm_data_consents,
  external_side_effect_outbox,
  user_data_exports,
  user_data_export_parts,
  user_data_export_outbox,
  content_moderation_reports,
  user_moderation_blocks,
  user_moderation_mutes,
  user_terms_acceptances,
  user_deletion_requests,
  user_deletion_steps,
  cloud_agent_pending_uploads,
  cloud_agent_workspace_folders,
  cloud_agent_worktrees,
  cloud_agent_pr_watches,
  cloud_agent_pr_watch_activity,
  todo_items,
  todo_lists,
  passkey_credentials,
  passkey_challenges,
  passkey_sign_in_tickets,
  session_step_up_challenges,
  session_step_up_proofs,
  auto_routing_usage_hourly,
  web_session_signout_attempts,
} from '@kilocode/db/schema';
import { hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import {
  openAiChatGptConnectorCacheGeneration,
  readOpenAiChatGptConnectorCache,
  resetOpenAiChatGptConnectorCacheForTest,
  writeOpenAiChatGptConnectorCache,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector-cache';

import { eq, count, inArray, and, isNull, sql } from 'drizzle-orm';
import { lockGitHubIdentity } from '@kilocode/db/github-identity';
import { mirrorInsertedUsage } from '@kilocode/db/microdollar-usage-v2';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import {
  softDeleteUser,
  anonymizeCloudUserData,
  assertUserCanBeSoftDeleted,
  SoftDeletePreconditionError,
  findUsersByIds,
  findExistingUserByAuthProvider,
  findUserIdentityByNormalizedEmail,
  findAndSyncExistingUser,
  createOrUpdateUser,
  getAllUserProviders,
  getCrossAccountEmailConflicts,
  getUserAuthProviders,
  linkAccountToExistingUser,
  linkAuthProviderToUser,
  prepareUnlinkAccountCopy,
  settleWorkosMethod,
  unlinkAuthProviderFromUser,
  SsoRequiredDomainError,
  type CreateOrUpdateUserResult,
} from '@/lib/user';
import * as impactReferral from '@/lib/impact/referral';
import { hashNormalizedEmailForDeletionTombstone } from '@/lib/impact/referral';
import { lockSsoDomainAuthorities } from '@kilocode/web-shared/lib/organizations/sso-domain-authority-lock';
import { disableUserAccessForDeletion } from './deletion-queue/deletion-access';
import { enqueueUserDeletionTargets } from './deletion-queue/deletion-enqueue';
import { runDeletionPreflight } from './deletion-queue/deletion-preflight';
import { DeletionHmacError } from './deletion-queue/deletion-hmac';
import { authAuditEmailHash } from '@/lib/auth/auth-audit';
import { recordSignInContext } from '@/lib/auth/sign-in-context';
import { generateOpenRouterDownstreamSafetyIdentifier } from '@kilocode/web-shared/lib/ai-gateway/providerHash';
import { testByokEnvelope } from '@kilocode/web-shared/tests/helpers/byok-kms.helper';
import {
  deleteCustomLlmForTest,
  insertCustomLlmForTest,
  publicCustomLlmDefinition,
} from '@kilocode/web-shared/tests/helpers/custom-llm.helper';
import { sealedOpenAiChatGptConnectionColumns } from '@kilocode/web-shared/tests/helpers/openai-chatgpt-connection.helper';
import { createTestPaymentMethod } from '@kilocode/web-shared/tests/helpers/payment-method.helper';
import {
  insertTestUser,
  insertTestUserAndGoogleAuth,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { hosted_domain_specials } from '@kilocode/web-shared/lib/auth/constants';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { getUserUUID } from '@kilocode/web-shared/lib/user/server';
import { forceImmediateExpirationRecomputation } from '@kilocode/web-shared/lib/balanceCache';
import { randomBytes, randomUUID } from 'crypto';
import { v7 } from 'uuid';
import { ACCOUNT_ERASURE_LOCK_KEY } from '@kilocode/db/account-erasure-lock';
import { webhookTriggerErasureOutboxId } from '@kilocode/db/external-side-effect-outbox';
import {
  KiloPassCadence,
  KiloPassIssuanceItemKind,
  KiloPassIssuanceSource,
  KiloPassPaymentProvider,
  KiloPassTier,
  KiloPassWelcomePromoPaymentFingerprintType,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import { SecurityAuditLogAction } from '@/lib/security-agent/core/enums';
import { hmacDeletionEmail } from '@/lib/user/deletion-queue/deletion-hmac';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { recordAffiliateAttributionAndQueueParentEvent } from '@/lib/impact/affiliate-events';
import {
  SecurityAuditLogActorType,
  SecurityFindingNotificationKind,
  SecurityFindingNotificationStatus,
  UserDeletionCloudSubjectResolution,
  UserDeletionRequestStatus,
  type AuthProviderId,
  type ByocCredentialEnvelope,
} from '@kilocode/db/schema-types';

import type * as StripeClient from '@kilocode/web-shared/lib/stripe-client';
import type * as PostHogModule from '@kilocode/web-shared/lib/posthog';
import type * as BouncerClient from '@kilocode/web-shared/lib/bouncer/client';
import type * as EmailModule from '@kilocode/web-shared/lib/email';
import type * as AccountSnapshotModule from '@kilocode/web-shared/lib/uts-bff/account-snapshot';

const mockUtsEmailExists = jest.fn<Promise<boolean | null>, [string]>();
/** The mirror delivery the account operator would send; a test that steers the copy overrides it. */
const mockDeliverAccountImport = jest.fn<Promise<{ result: { outcome: string } }>, [unknown]>();
jest.mock('@kilocode/web-shared/lib/uts-bff/account-operator', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/account-operator'),
  webMirrorAccountOperator: () => ({
    emailExists: mockUtsEmailExists,
    deliverAccountImport: mockDeliverAccountImport,
  }),
}));

/** The mirror read the unlink copy performs; a test that needs a specific shape overrides it. */
const mockLoadWebAccountMirror = jest.fn();
jest.mock('@kilocode/web-shared/lib/uts-bff/account-snapshot', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/account-snapshot'),
  loadWebAccountMirror: (kiloUserId: string) => mockLoadWebAccountMirror(kiloUserId),
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/config.server'),
  BOUNCER_URL: 'https://bouncer.example.com',
}));

jest.mock('@kilocode/web-shared/lib/bouncer/client', () => ({
  ...jest.requireActual<typeof BouncerClient>('@kilocode/web-shared/lib/bouncer/client'),
  signupDecide: jest.fn(async () => null),
}));

const mockSignupDecide = jest.mocked(
  jest.requireMock<typeof BouncerClient>('@kilocode/web-shared/lib/bouncer/client').signupDecide
);
const actualSignupDecide = jest.requireActual<typeof BouncerClient>(
  '@kilocode/web-shared/lib/bouncer/client'
).signupDecide;
jest.mock('@kilocode/web-shared/lib/stripe-client', () => ({
  createStripeCustomer: jest.fn(async ({ metadata }: { metadata: { kiloUserId: string } }) => ({
    id: `cus_${metadata.kiloUserId}`,
  })),
  deleteStripeCustomer: jest.fn(async () => {}),
}));

const { createStripeCustomer, deleteStripeCustomer } = jest.requireMock<typeof StripeClient>(
  '@kilocode/web-shared/lib/stripe-client'
);

jest.mock<typeof PostHogModule>('@kilocode/web-shared/lib/posthog', () => {
  const mockCapture = jest.fn();
  return {
    __esModule: true,
    default: jest.fn(() => ({
      capture: mockCapture,
      alias: jest.fn(),
      debug: jest.fn(),
      isFeatureEnabled: jest.fn(),
      getFeatureFlag: jest.fn(),
      getFeatureFlagPayload: jest.fn(),
    })),
    capturePostHogBatch: jest.fn(async () => {}),
    flushPostHog: jest.fn(async () => {}),
    shutdownPosthog: jest.fn(async () => {}),
    mockCapture,
  };
});

const { mockCapture } = jest.requireMock('@kilocode/web-shared/lib/posthog') as {
  mockCapture: jest.Mock;
};

jest.mock('@/lib/impact/affiliate-events', () => ({
  recordAffiliateAttributionAndQueueParentEvent: jest.fn(async () => null),
}));

jest.mock('@/lib/impact/referral', () => {
  const actual = jest.requireActual<typeof impactReferral>('@/lib/impact/referral');
  return {
    ...actual,
    recordImpactAffiliateTouch: jest.fn(actual.recordImpactAffiliateTouch),
    recordImpactReferralTouch: jest.fn(actual.recordImpactReferralTouch),
    queueImpactAdvocateParticipantRegistration: jest.fn(
      actual.queueImpactAdvocateParticipantRegistration
    ),
  };
});

jest.mock('@kilocode/web-shared/lib/email', () => ({
  ...jest.requireActual<typeof EmailModule>('@kilocode/web-shared/lib/email'),
  sendNewSignInMethodEmail: jest.fn(async () => ({ sent: true })),
}));

const mockSendNewSignInMethodEmail = jest.mocked(
  jest.requireMock<typeof EmailModule>('@kilocode/web-shared/lib/email').sendNewSignInMethodEmail
);

const mockGetBotState = jest.fn(() => ({}));
const mockPurgeKiloUserLinks = jest.fn(async (..._args: unknown[]) => 0);
jest.mock('@/lib/bot/state', () => ({
  getBotState: () => mockGetBotState(),
}));
jest.mock('@/lib/bot-identity', () => ({
  purgeKiloUserLinks: (...args: unknown[]) => mockPurgeKiloUserLinks(...args),
}));

// Account deletion purges the deleted user's pending cloud-agent objects from
// R2 before it drops the ledger rows; keep that off the network in tests.
const mockR2Send = jest.fn(
  async (_command: { input: { Delete?: { Objects: { Key: string }[] } } }) => ({})
);
jest.mock('@kilocode/web-shared/lib/r2/client', () => ({
  // Read through a wrapper: the factory runs while the module graph loads,
  // before the const below is initialized.
  getR2Client: async () => ({
    send: (command: { input: { Delete?: { Objects: { Key: string }[] } } }) => mockR2Send(command),
  }),
  r2CliSessionsBucketName: 'cli-sessions-bucket',
  r2CloudAgentAttachmentsBucketName: 'attachment-bucket',
}));

const mockDeleteOrganizationIndex = jest.fn<Promise<void>, [string]>();
jest.mock('@/lib/code-indexing/storage', () => ({
  getIndexStorage: () => ({ deleteOrganizationIndex: mockDeleteOrganizationIndex }),
}));

const mockDeleteWorkerTrigger = jest.fn(
  async (..._args: unknown[]): Promise<{ success: boolean; error?: string }> => ({
    success: true,
  })
);
const mockUpdateWorkerTrigger = jest.fn(
  async (
    ..._args: unknown[]
  ): Promise<{ success: boolean; error?: string; isNotFound?: boolean }> => ({
    success: true,
  })
);
jest.mock('@/lib/webhook-agent/webhook-agent-client', () => ({
  deleteWorkerTrigger: (...args: unknown[]) => mockDeleteWorkerTrigger(...args),
  updateWorkerTrigger: (...args: unknown[]) => mockUpdateWorkerTrigger(...args),
}));

const mockRecordAffiliateAttributionAndQueueParentEvent = jest.mocked(
  recordAffiliateAttributionAndQueueParentEvent
);

/** The sign-in-method-linked notices claimed for a user, by their outbox keys. */
async function linkNoticeKeys(userId: string) {
  const rows = await db
    .select({ key: transactional_email_log.idempotency_key })
    .from(transactional_email_log)
    .where(
      and(
        eq(transactional_email_log.user_id, userId),
        eq(transactional_email_log.email_type, 'security_notice')
      )
    );
  return rows.map(row => row.key).filter(key => key?.startsWith('sign_in_method_linked:'));
}

/** The payload columns of a stored ChatGPT connection, sealed as the writers do. */
function chatGptConnectionColumns(accessToken: string) {
  return sealedOpenAiChatGptConnectionColumns({
    access_token: accessToken,
    refresh_token: `refresh-${accessToken}`,
    expires_at: 1_800_000_000,
    issuer: 'https://auth.openai.com',
    client_id: 'client-id',
    subject: 'subject-1',
    connected_at: '2026-09-16T00:00:00.000Z',
    status: 'connected',
  });
}

const originalInternalApiSecret = process.env.INTERNAL_API_SECRET;
const originalVercel = process.env.VERCEL;
const originalVercelEnv = process.env.VERCEL_ENV;

beforeEach(() => {
  process.env.INTERNAL_API_SECRET = 'test-internal-secret';
  // The test env file labels itself as a Vercel environment; clear the labels so
  // local signup tests exercise the forwarded-hop fallback unless they opt in.
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;
  mockDeliverAccountImport.mockReset().mockResolvedValue({ result: { outcome: 'imported' } });
  mockLoadWebAccountMirror
    .mockReset()
    .mockImplementation((kiloUserId: string) =>
      jest
        .requireActual<typeof AccountSnapshotModule>(
          '@kilocode/web-shared/lib/uts-bff/account-snapshot'
        )
        .loadWebAccountMirror(kiloUserId)
    );
  // Both apps install the Bouncer auth in `instrumentation.ts`; tests do the same, so a signup
  // call carries its route's token instead of failing locally with `sts_token_unavailable`.
  globalThis.__kilocodeBouncerAuth = {
    headers: async ({ scope }) => ({
      'x-kilo-caller': 'kilocode-app',
      authorization: `Bearer token-for-${scope}`,
    }),
    refused: () => undefined,
    prime: () => undefined,
  };
});

afterEach(() => {
  globalThis.__kilocodeBouncerAuth = undefined;
  if (originalInternalApiSecret === undefined) delete process.env.INTERNAL_API_SECRET;
  else process.env.INTERNAL_API_SECRET = originalInternalApiSecret;
  if (originalVercel === undefined) delete process.env.VERCEL;
  else process.env.VERCEL = originalVercel;
  if (originalVercelEnv === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = originalVercelEnv;
});

describe('User', () => {
  // Shared cleanup for all tests in this suite to prevent data pollution
  beforeEach(() => {
    mockCapture.mockReset();
    mockSendNewSignInMethodEmail.mockClear();
    mockDeleteOrganizationIndex.mockReset().mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await db.delete(blacklisted_domains_settings);
    await db.delete(cloud_agent_pr_watches);
    await db.delete(cloud_agent_worktrees);
    await db.delete(cloud_agent_workspace_folders);
    await db.delete(todo_lists);
    await db.delete(user_deletion_steps);
    await db.delete(user_deletion_requests);
    await db.delete(operation_ledgers);
    await db.delete(analytics_event_outbox);
    await db.delete(external_side_effect_outbox);
    await db.delete(device_session_realtime_closes);
    await db.delete(user_data_export_parts);
    await db.delete(user_data_export_outbox);
    await db.delete(user_data_exports);
    await db.delete(user_auth_provider);
    await db.delete(user_affiliate_attributions);
    await db.delete(user_affiliate_events);
    await db.delete(impact_attribution_touches);
    await db.delete(impact_advocate_registration_attempts);
    await db.delete(impact_advocate_participants);
    await db.delete(impact_conversion_reports);
    await db.delete(impact_advocate_reward_redemptions);
    await db.delete(impact_referral_reward_applications);
    await db.delete(impact_referral_rewards);
    await db.delete(impact_referral_reward_decisions);
    await db.delete(impact_referral_conversions);
    await db.delete(impact_referrals);
    await db.delete(deleted_user_email_tombstones);
    await db.delete(blocked_openai_identities);
    await db.delete(stripe_dispute_actions);
    await db.delete(stripe_dispute_cases);
    await db.delete(stripe_early_fraud_warning_actions);
    await db.delete(stripe_early_fraud_warning_cases);
    await db.delete(payment_methods);
    await db.delete(kilo_pass_store_events);
    await db.delete(kilo_pass_store_purchases);
    await db.delete(kilo_pass_issuance_items);
    await db.delete(kilo_pass_issuances);
    await db.delete(kilo_pass_subscriptions);
    await db.delete(credit_transactions);
    await db.delete(enrichment_data);
    await db.delete(referral_code_usages);
    await db.delete(referral_codes);
    await db.delete(organization_audit_logs);
    await db.delete(organization_recommendation_dismissals);
    await db.delete(security_audit_log);
    await db.delete(kiloclaw_admin_audit_logs);
    await db.delete(admin_action_audit_logs);
    await db.delete(model_eval_ingestions);
    await db.delete(kiloclaw_scheduled_action_targets);
    await db.delete(kiloclaw_scheduled_action_stages);
    await db.delete(kiloclaw_scheduled_actions);
    await db.delete(credit_campaigns);
    await db.delete(kiloclaw_google_oauth_connections);
    await db.delete(kiloclaw_inbound_email_aliases);
    await db.delete(security_analysis_queue);
    await db.delete(security_remediation_attempts);
    await db.delete(security_remediations);
    await db.delete(security_agent_commands);
    await db.delete(security_agent_repository_sync_state);
    await db.delete(security_finding_notifications);
    await db.delete(security_findings);
    await db.delete(maintenance_window_notifications);
    await db.delete(maintenance_windows);
    await db.delete(security_analysis_owner_state);
    await db.delete(organization_invitations);
    await db.delete(organization_user_usage);
    await db.delete(organization_user_limits);
    await db.delete(organization_memberships);
    await db.delete(microdollar_usage_metadata);
    await db.delete(microdollar_usage_v2);
    await db.delete(microdollar_usage);
    await db.delete(contributor_champion_events);
    await db.delete(contributor_champion_memberships);
    await db.delete(contributor_champion_contributors);
    await db.delete(user_feedback);
    await db.delete(cloud_agent_feedback);
    await db.delete(user_admin_notes);
    await db.delete(magic_link_tokens);
    await db.delete(bot_request_cloud_agent_sessions);
    await db.delete(bot_requests);
    await db.delete(cloud_agent_pending_uploads);
    await db.delete(coding_plan_availability_intents);
    await db.delete(coding_plan_subscriptions);
    await db.delete(byok_api_keys);
    await db.delete(coding_plan_key_inventory);
    await db.delete(stytch_fingerprints);
    await db.delete(kiloclaw_cli_runs);
    await db.delete(kiloclaw_email_log);
    await db.delete(transactional_email_log);
    await db.delete(kiloclaw_version_pins);
    await db.delete(kiloclaw_image_catalog);
    await db.delete(kiloclaw_subscriptions);
    await db.delete(kiloclaw_earlybird_purchases);
    await db.delete(kiloclaw_instances);
    await db.delete(agent_environment_profile_skills);
    await db.delete(agent_environment_profile_mcp_servers);
    await db.delete(code_indexing_manifest);
    await db.delete(code_indexing_search);
    await db.delete(cloud_agent_webhook_triggers);
    await db.delete(cloud_agent_environment_setup_runs);
    await db.delete(cloud_agent_environments);
    await db.delete(agent_environment_profiles);
    await db.delete(github_branch_pull_requests);
    await db.delete(code_review_memory_proposals);
    await db.delete(code_review_feedback_events);
    await db.delete(user_github_app_tokens);
    await db.delete(platform_oauth_credentials);
    await db.delete(platform_access_token_credentials);
    await db.delete(platform_integrations);
    await db.delete(github_app_installations);
    await db.delete(byoc_connections);
    await db.delete(enkrypt_usage_v2);
    await db.delete(manual_request_label_attempts);
    await db.delete(manual_request_labels);
    await db.delete(support_access_grant_events);
    await db.delete(support_access_grants);
    await db.delete(organizations);
    await db.delete(cli_sessions_v2);
    await db.delete(kilocode_users);
  });

  describe('getAllUserProviders', () => {
    it('finds a linked-provider email case-insensitively and returns every provider', async () => {
      const user = await insertTestUser({
        google_user_email: 'primary@example.com',
        google_user_name: 'Provider Lookup User',
      });
      await db.insert(user_auth_provider).values([
        {
          kilo_user_id: user.id,
          provider: 'google',
          provider_account_id: `google-${user.id}`,
          email: 'Primary@Example.com',
          avatar_url: 'https://example.com/google-avatar.png',
          hosted_domain: null,
        },
        {
          kilo_user_id: user.id,
          provider: 'github',
          provider_account_id: `github-${user.id}`,
          email: 'linked@example.com',
          avatar_url: 'https://example.com/github-avatar.png',
          hosted_domain: null,
        },
        {
          kilo_user_id: user.id,
          provider: 'workos',
          provider_account_id: `workos-${user.id}`,
          email: 'sso@example.com',
          avatar_url: 'https://example.com/workos-avatar.png',
          hosted_domain: 'example.com',
        },
      ]);

      await expect(getAllUserProviders('  PRIMARY@example.com ')).resolves.toEqual({
        kind: 'found',
        user: {
          kiloUserId: user.id,
          providers: ['google', 'github', 'workos'],
          primaryEmail: 'primary@example.com',
          workosHostedDomain: 'example.com',
        },
      });
    });

    it('treats multiple matching provider rows for one account as an exact match', async () => {
      const user = await insertTestUser({
        google_user_email: 'shared@example.com',
        google_user_name: 'Shared Provider Email User',
      });
      await db.insert(user_auth_provider).values([
        {
          kilo_user_id: user.id,
          provider: 'google',
          provider_account_id: `google-${user.id}`,
          email: 'shared@example.com',
          avatar_url: '',
          hosted_domain: null,
        },
        {
          kilo_user_id: user.id,
          provider: 'email',
          provider_account_id: `email-${user.id}`,
          email: 'shared@example.com',
          avatar_url: '',
          hosted_domain: null,
        },
      ]);

      await expect(getAllUserProviders('SHARED@example.com')).resolves.toEqual({
        kind: 'found',
        user: {
          kiloUserId: user.id,
          providers: ['google', 'email'],
          primaryEmail: 'shared@example.com',
          workosHostedDomain: undefined,
        },
      });
    });

    it('fails closed when an exact provider email maps to multiple accounts', async () => {
      const firstUser = await insertTestUser({
        google_user_email: 'first@example.com',
        google_user_name: 'First Ambiguous Provider User',
      });
      const secondUser = await insertTestUser({
        google_user_email: 'second@example.com',
        google_user_name: 'Second Ambiguous Provider User',
        normalized_email: 'shared@example.com',
      });
      await db.insert(user_auth_provider).values([
        {
          kilo_user_id: firstUser.id,
          provider: 'google',
          provider_account_id: `google-${firstUser.id}`,
          email: 'shared@example.com',
          avatar_url: '',
          hosted_domain: null,
        },
        {
          kilo_user_id: secondUser.id,
          provider: 'github',
          provider_account_id: `github-${secondUser.id}`,
          email: 'shared@example.com',
          avatar_url: '',
          hosted_domain: null,
        },
      ]);

      await expect(getAllUserProviders('shared@example.com')).resolves.toEqual({
        kind: 'ambiguous',
      });
      await expect(
        getCrossAccountEmailConflicts(['shared@example.com'], firstUser.id)
      ).resolves.toEqual(new Map([['shared@example.com', true]]));
      await expect(
        getCrossAccountEmailConflicts(['shared@example.com'], secondUser.id)
      ).resolves.toEqual(new Map([['shared@example.com', true]]));
    });

    it('does not report a conflict when provider emails resolve to one account', async () => {
      const user = await insertTestUser({
        google_user_email: 'primary-only@example.com',
        google_user_name: 'Single Account User',
        normalized_email: 'primary-only@example.com',
      });
      await db.insert(user_auth_provider).values({
        kilo_user_id: user.id,
        provider: 'github',
        provider_account_id: `github-${user.id}`,
        email: 'different-provider@example.com',
        avatar_url: '',
        hosted_domain: null,
      });

      await expect(
        getCrossAccountEmailConflicts(
          [' DIFFERENT-PROVIDER@example.com ', 'primary-only@example.com'],
          user.id
        )
      ).resolves.toEqual(
        new Map([
          [' DIFFERENT-PROVIDER@example.com ', false],
          ['primary-only@example.com', false],
        ])
      );
    });

    it('reports normalized-primary conflicts without a provider email match', async () => {
      const currentUser = await insertTestUser({
        google_user_email: 'current@example.com',
        google_user_name: 'Current User',
      });
      await insertTestUser({
        google_user_email: 'normalized-owner@example.com',
        google_user_name: 'Normalized Owner',
        normalized_email: 'normalized-conflict@example.com',
      });

      await expect(
        getCrossAccountEmailConflicts(['normalized-conflict@example.com'], currentUser.id)
      ).resolves.toEqual(new Map([['normalized-conflict@example.com', true]]));
    });

    it('returns null for an email that is not linked to an account', async () => {
      await expect(getAllUserProviders('no-match@example.com')).resolves.toEqual({
        kind: 'not_found',
      });
    });

    it('uses the explicit legacy provider sentinel when provider rows are missing', async () => {
      const user = await insertTestUser({
        google_user_email: 'legacy-provider@example.com',
        google_user_name: 'Legacy Provider User',
        normalized_email: 'legacy-provider@example.com',
        hosted_domain: hosted_domain_specials.github,
      });

      await expect(getAllUserProviders('legacy-provider@example.com')).resolves.toEqual({
        kind: 'found',
        user: {
          kiloUserId: user.id,
          providers: ['github'],
          primaryEmail: 'legacy-provider@example.com',
          workosHostedDomain: undefined,
        },
      });
    });

    it.each(['google', 'github', 'gitlab'] as const)(
      'uses legacy %s OAuth ID provenance when provider rows are missing',
      async provider => {
        const user = await insertTestUser({
          id: `oauth/${provider}:synthetic-account`,
          google_user_email: `legacy-${provider}@example.com`,
          google_user_name: 'Legacy Workspace User',
          normalized_email: `legacy-${provider}@example.com`,
          hosted_domain: 'example.com',
        });

        await expect(getAllUserProviders(`legacy-${provider}@example.com`)).resolves.toEqual({
          kind: 'found',
          user: {
            kiloUserId: user.id,
            providers: [provider],
            primaryEmail: `legacy-${provider}@example.com`,
            workosHostedDomain: undefined,
          },
        });
      }
    );

    it('keeps linked provider rows authoritative over legacy OAuth ID provenance', async () => {
      const user = await insertTestUser({
        id: 'oauth/google:synthetic-linked-account',
        google_user_email: 'linked-legacy@example.com',
        google_user_name: 'Linked Legacy User',
        normalized_email: 'linked-legacy@example.com',
        hosted_domain: 'example.com',
      });
      await db.insert(user_auth_provider).values({
        kilo_user_id: user.id,
        provider: 'email',
        provider_account_id: 'linked-legacy@example.com',
        email: 'linked-legacy@example.com',
        avatar_url: '',
        hosted_domain: 'example.com',
      });

      await expect(getAllUserProviders('linked-legacy@example.com')).resolves.toEqual({
        kind: 'found',
        user: {
          kiloUserId: user.id,
          providers: ['email'],
          primaryEmail: 'linked-legacy@example.com',
          workosHostedDomain: undefined,
        },
      });
    });

    it.each(['oauth/google:', 'oauth/googleish:account', 'oauth/workos:account'])(
      'does not infer a provider from malformed or unsupported legacy ID %s',
      async id => {
        const email = `invalid-legacy-${randomUUID()}@example.com`;
        const user = await insertTestUser({
          id,
          google_user_email: email,
          google_user_name: 'Invalid Legacy User',
          normalized_email: email,
          hosted_domain: 'unknown.example.com',
        });

        await expect(getAllUserProviders(email)).resolves.toEqual({
          kind: 'found',
          user: {
            kiloUserId: user.id,
            providers: [],
            primaryEmail: email,
            workosHostedDomain: undefined,
          },
        });
      }
    );

    it('recovers email discovery for a rowless UUID-era account', async () => {
      const user = await insertTestUser({
        id: randomUUID(),
        google_user_email: 'rowless-email@example.com',
        google_user_name: 'Rowless Email User',
        normalized_email: 'rowless-email@example.com',
        hosted_domain: 'example.com',
      });

      await expect(getAllUserProviders('rowless-email@example.com')).resolves.toEqual({
        kind: 'found',
        user: {
          kiloUserId: user.id,
          providers: ['email'],
          primaryEmail: 'rowless-email@example.com',
          workosHostedDomain: undefined,
        },
      });
    });

    it('treats a rowless UUID account as Email despite a stale provider sentinel', async () => {
      const user = await insertTestUser({
        id: randomUUID(),
        google_user_email: 'reset-email@example.com',
        google_user_name: 'Reset Email User',
        normalized_email: 'reset-email@example.com',
        hosted_domain: hosted_domain_specials.github,
      });

      await expect(getAllUserProviders('reset-email@example.com')).resolves.toEqual({
        kind: 'found',
        user: {
          kiloUserId: user.id,
          providers: ['email'],
          primaryEmail: 'reset-email@example.com',
          workosHostedDomain: undefined,
        },
      });
    });

    it('recovers a reset UUID account through mailbox-verified Email linking', async () => {
      const email = 'reset-recovery@example.com';
      const user = await insertTestUser({
        id: randomUUID(),
        google_user_email: email,
        google_user_name: 'Reset Recovery User',
        normalized_email: email,
        hosted_domain: hosted_domain_specials.github,
      });
      await db.insert(user_auth_provider).values({
        kilo_user_id: user.id,
        provider: 'github',
        provider_account_id: 'synthetic-reset-github',
        email,
        avatar_url: '',
        hosted_domain: hosted_domain_specials.github,
      });

      await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
      await expect(getAllUserProviders(email)).resolves.toEqual({
        kind: 'found',
        user: {
          kiloUserId: user.id,
          providers: ['email'],
          primaryEmail: email,
          workosHostedDomain: undefined,
        },
      });

      const result = await createOrUpdateUser(
        {
          google_user_email: email,
          google_user_name: 'Reset Recovery User',
          google_user_image_url: '',
          hosted_domain: 'example.com',
          provider: 'email',
          provider_account_id: email,
        },
        undefined,
        true
      );

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.user.id).toBe(user.id);
      expect(result.isNew).toBe(false);
      await expect(
        db
          .select({ provider: user_auth_provider.provider })
          .from(user_auth_provider)
          .where(eq(user_auth_provider.kilo_user_id, user.id))
      ).resolves.toEqual([{ provider: 'email' }]);
    });

    it('uses the canonical UUID validator for rowless Email recovery', async () => {
      const email = 'nil-uuid-email@example.com';
      const user = await insertTestUser({
        id: '00000000-0000-0000-0000-000000000000',
        google_user_email: email,
        google_user_name: 'Nil UUID Email User',
        normalized_email: email,
        hosted_domain: 'example.com',
      });

      await expect(getAllUserProviders(email)).resolves.toEqual({
        kind: 'found',
        user: {
          kiloUserId: user.id,
          providers: ['email'],
          primaryEmail: email,
          workosHostedDomain: undefined,
        },
      });
    });

    it('falls back to a normalized Gmail plus alias and returns all linked methods', async () => {
      const user = await insertTestUser({
        google_user_email: 'first.last@gmail.com',
        google_user_name: 'Normalized Gmail User',
        normalized_email: 'firstlast@gmail.com',
      });
      await db.insert(user_auth_provider).values([
        {
          kilo_user_id: user.id,
          provider: 'google',
          provider_account_id: `google-${user.id}`,
          email: 'first.last@gmail.com',
          avatar_url: 'https://example.com/google-avatar.png',
          hosted_domain: null,
        },
        {
          kilo_user_id: user.id,
          provider: 'email',
          provider_account_id: `email-${user.id}`,
          email: 'first.last@gmail.com',
          avatar_url: '',
          hosted_domain: null,
        },
      ]);

      await expect(getAllUserProviders('first.last+sign-in@gmail.com')).resolves.toEqual({
        kind: 'found',
        user: {
          kiloUserId: user.id,
          providers: ['google', 'email'],
          primaryEmail: 'first.last@gmail.com',
          workosHostedDomain: undefined,
        },
      });
    });

    it('falls back to Gmail dot and googlemail canonicalization', async () => {
      const user = await insertTestUser({
        google_user_email: 'firstlast@gmail.com',
        google_user_name: 'Canonical Gmail User',
        normalized_email: 'firstlast@gmail.com',
      });
      await db.insert(user_auth_provider).values({
        kilo_user_id: user.id,
        provider: 'email',
        provider_account_id: `email-${user.id}`,
        email: 'firstlast@gmail.com',
        avatar_url: '',
        hosted_domain: null,
      });

      await expect(getAllUserProviders('first.last@googlemail.com')).resolves.toEqual({
        kind: 'found',
        user: {
          kiloUserId: user.id,
          providers: ['email'],
          primaryEmail: 'firstlast@gmail.com',
          workosHostedDomain: undefined,
        },
      });
    });

    it('fails closed when normalized-email lookup finds multiple accounts', async () => {
      await insertTestUser({
        google_user_email: 'first@example.com',
        google_user_name: 'First Normalized Collision User',
        normalized_email: 'firstlast@gmail.com',
      });
      await insertTestUser({
        google_user_email: 'second@example.com',
        google_user_name: 'Second Normalized Collision User',
        normalized_email: 'firstlast@gmail.com',
      });

      await expect(getAllUserProviders('first.last+tag@googlemail.com')).resolves.toEqual({
        kind: 'ambiguous',
      });
    });

    it('fails closed when exact and normalized email sources resolve different accounts', async () => {
      const exactMatchUser = await insertTestUser({
        google_user_email: 'exact@example.com',
        google_user_name: 'Exact Source User',
      });
      await insertTestUser({
        google_user_email: 'first.last@gmail.com',
        google_user_name: 'Normalized Source User',
        normalized_email: 'firstlast@gmail.com',
      });
      await db.insert(user_auth_provider).values({
        kilo_user_id: exactMatchUser.id,
        provider: 'google',
        provider_account_id: `google-${exactMatchUser.id}`,
        email: 'first.last+sign-in@gmail.com',
        avatar_url: '',
        hosted_domain: null,
      });

      await expect(getAllUserProviders('first.last+sign-in@gmail.com')).resolves.toEqual({
        kind: 'ambiguous',
      });
    });

    it('finds an account when exact and normalized email sources resolve that same account', async () => {
      const user = await insertTestUser({
        google_user_email: 'first.last@gmail.com',
        google_user_name: 'Shared Source User',
        normalized_email: 'firstlast@gmail.com',
      });
      await db.insert(user_auth_provider).values({
        kilo_user_id: user.id,
        provider: 'google',
        provider_account_id: `google-${user.id}`,
        email: 'first.last+sign-in@gmail.com',
        avatar_url: '',
        hosted_domain: null,
      });

      await expect(getAllUserProviders('first.last+sign-in@gmail.com')).resolves.toEqual({
        kind: 'found',
        user: {
          kiloUserId: user.id,
          providers: ['google'],
          primaryEmail: 'first.last@gmail.com',
          workosHostedDomain: undefined,
        },
      });
    });
  });

  describe('findAndSyncExistingUser', () => {
    it('updates google_user_image_url and provider avatar_url when incoming image is non-empty', async () => {
      const existingUser = await insertTestUserAndGoogleAuth({
        google_user_email: 'sync-photo-update@example.com',
        google_user_image_url: 'https://lh3.googleusercontent.com/a/old-photo',
        hosted_domain: 'example.com',
      });

      const synced = await findAndSyncExistingUser({
        google_user_email: existingUser.google_user_email,
        google_user_name: existingUser.google_user_name,
        google_user_image_url: 'https://lh3.googleusercontent.com/a/fresh-photo',
        hosted_domain: 'example.com',
        provider: 'google',
        provider_account_id: `google-${existingUser.id}`,
        display_name: 'Ada Lovelace',
      });

      expect(synced?.google_user_image_url).toBe('https://lh3.googleusercontent.com/a/fresh-photo');
      const persistedUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, existingUser.id),
      });
      expect(persistedUser?.google_user_image_url).toBe(
        'https://lh3.googleusercontent.com/a/fresh-photo'
      );
      const providerRow = await db.query.user_auth_provider.findFirst({
        where: and(
          eq(user_auth_provider.kilo_user_id, existingUser.id),
          eq(user_auth_provider.provider, 'google')
        ),
      });
      expect(providerRow?.avatar_url).toBe('https://lh3.googleusercontent.com/a/fresh-photo');
      expect(providerRow?.display_name).toBe('Ada Lovelace');
    });

    it('writes no profile fields when the account is erased during the sign-in', async () => {
      const existingUser = await insertTestUserAndGoogleAuth({
        google_user_email: 'sync-erased@example.com',
        google_user_image_url: 'https://lh3.googleusercontent.com/a/before',
        hosted_domain: 'before.example.com',
      });
      const originalUpdate = (Reflect.get(db, 'update') as typeof db.update).bind(db);
      const updateSpy = jest.spyOn(db, 'update');
      updateSpy.mockImplementationOnce(table => {
        const update = originalUpdate(table);
        const originalSet = update.set.bind(update);
        jest.spyOn(update, 'set').mockImplementation(values => {
          const built = originalSet(values);
          const originalWhere = built.where.bind(built);
          jest.spyOn(built, 'where').mockImplementation(condition => {
            const query = originalWhere(condition);
            const originalReturning = query.returning.bind(query);
            // Erase the account after the sign-in read it and before its first write.
            Object.assign(query, {
              returning: async (fields: { id: typeof kilocode_users.id }) => {
                await originalUpdate(kilocode_users)
                  .set({
                    blocked_reason: 'soft-deleted at 2026-01-01T00:00:00.000Z',
                    google_user_name: 'erased',
                    google_user_image_url: '',
                    hosted_domain: null,
                  })
                  .where(eq(kilocode_users.id, existingUser.id));
                return originalReturning(fields);
              },
            });
            return query;
          });
          return built;
        });
        return update;
      });

      try {
        await findAndSyncExistingUser({
          google_user_email: existingUser.google_user_email,
          google_user_name: 'Ada Lovelace',
          google_user_image_url: 'https://lh3.googleusercontent.com/a/after',
          hosted_domain: 'after.example.com',
          provider: 'google',
          provider_account_id: `google-${existingUser.id}`,
        });
      } finally {
        updateSpy.mockRestore();
      }

      const persisted = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, existingUser.id),
      });
      expect(persisted).toMatchObject({
        google_user_name: 'erased',
        google_user_image_url: '',
        hosted_domain: null,
      });
    });

    it('preserves existing google_user_image_url and provider avatar_url when incoming image is empty', async () => {
      const existingUser = await insertTestUserAndGoogleAuth({
        google_user_email: 'sync-photo-preserve@example.com',
        google_user_image_url: 'https://lh3.googleusercontent.com/a/keep-me',
        hosted_domain: 'example.com',
      });

      const synced = await findAndSyncExistingUser({
        google_user_email: existingUser.google_user_email,
        google_user_name: existingUser.google_user_name,
        google_user_image_url: '',
        hosted_domain: 'example.com',
        provider: 'google',
        provider_account_id: `google-${existingUser.id}`,
        display_name: 'Updated Name',
      });

      expect(synced?.google_user_image_url).toBe('https://lh3.googleusercontent.com/a/keep-me');
      const persistedUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, existingUser.id),
      });
      expect(persistedUser?.google_user_image_url).toBe(
        'https://lh3.googleusercontent.com/a/keep-me'
      );
      const providerRow = await db.query.user_auth_provider.findFirst({
        where: and(
          eq(user_auth_provider.kilo_user_id, existingUser.id),
          eq(user_auth_provider.provider, 'google')
        ),
      });
      expect(providerRow?.avatar_url).toBe('https://lh3.googleusercontent.com/a/keep-me');
      expect(providerRow?.display_name).toBe('Updated Name');
    });

    it('updates avatar_url without overwriting display_name when display_name is omitted', async () => {
      const existingUser = await insertTestUserAndGoogleAuth({
        google_user_email: 'sync-avatar-only@example.com',
        google_user_image_url: 'https://lh3.googleusercontent.com/a/initial',
        hosted_domain: 'example.com',
      });
      await db
        .update(user_auth_provider)
        .set({ display_name: 'Existing Display' })
        .where(
          and(
            eq(user_auth_provider.kilo_user_id, existingUser.id),
            eq(user_auth_provider.provider, 'google')
          )
        );

      const synced = await findAndSyncExistingUser({
        google_user_email: existingUser.google_user_email,
        google_user_name: existingUser.google_user_name,
        google_user_image_url: 'https://lh3.googleusercontent.com/a/updated',
        hosted_domain: 'example.com',
        provider: 'google',
        provider_account_id: `google-${existingUser.id}`,
      });

      expect(synced?.google_user_image_url).toBe('https://lh3.googleusercontent.com/a/updated');
      const providerRow = await db.query.user_auth_provider.findFirst({
        where: and(
          eq(user_auth_provider.kilo_user_id, existingUser.id),
          eq(user_auth_provider.provider, 'google')
        ),
      });
      expect(providerRow?.avatar_url).toBe('https://lh3.googleusercontent.com/a/updated');
      expect(providerRow?.display_name).toBe('Existing Display');
    });

    it('rejects email local-part fallbacks and placeholder names when backfilling display name', async () => {
      const existingUser = await insertTestUserAndGoogleAuth({
        google_user_email: 'localpart.test@example.com',
        google_user_name: '',
        google_user_image_url: '',
      });

      const localPartSync = await findAndSyncExistingUser({
        google_user_email: existingUser.google_user_email,
        google_user_name: 'localpart.test',
        google_user_image_url: '',
        hosted_domain: existingUser.hosted_domain,
        provider: 'google',
        provider_account_id: `google-${existingUser.id}`,
      });
      expect(localPartSync?.google_user_name).toBe('');

      const placeholderSync = await findAndSyncExistingUser({
        google_user_email: existingUser.google_user_email,
        google_user_name: 'undefined undefined',
        google_user_image_url: '',
        hosted_domain: existingUser.hosted_domain,
        provider: 'google',
        provider_account_id: `google-${existingUser.id}`,
      });
      expect(placeholderSync?.google_user_name).toBe('');

      // Distinct linked-identity email whose local-part equals the incoming name
      // must also be rejected (exercises the second backfillSearchableDisplayName check).
      const linkedLocalPartSync = await findAndSyncExistingUser({
        google_user_email: 'linked.alias@other.example',
        google_user_name: 'linked.alias',
        google_user_image_url: '',
        hosted_domain: existingUser.hosted_domain,
        provider: 'google',
        provider_account_id: `google-${existingUser.id}`,
      });
      expect(linkedLocalPartSync?.google_user_name).toBe('');

      const persistedUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, existingUser.id),
      });
      expect(persistedUser?.google_user_name).toBe('');
    });

    it('findExistingUserByAuthProvider reads the user without mutating profile fields', async () => {
      const existingUser = await insertTestUserAndGoogleAuth({
        google_user_email: 'readonly-lookup@example.com',
        google_user_name: '',
        google_user_image_url: 'https://lh3.googleusercontent.com/a/original',
        hosted_domain: 'example.com',
      });

      const found = await findExistingUserByAuthProvider({
        provider: 'google',
        provider_account_id: `google-${existingUser.id}`,
      });

      expect(found?.id).toBe(existingUser.id);
      const persistedUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, existingUser.id),
      });
      expect(persistedUser?.google_user_name).toBe('');
      expect(persistedUser?.google_user_image_url).toBe(
        'https://lh3.googleusercontent.com/a/original'
      );
    });
  });

  describe('createOrUpdateUser', () => {
    beforeEach(() => {
      mockRecordAffiliateAttributionAndQueueParentEvent.mockResolvedValue(null);
      mockSignupDecide.mockReset().mockResolvedValue({ enforced: false, flags: [] });
      mockUtsEmailExists.mockReset().mockResolvedValue(false);
      jest.mocked(createStripeCustomer).mockClear();
      jest.mocked(deleteStripeCustomer).mockClear();
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('checks UTS and commits the first-link copy marker without synchronously importing', async () => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
      });
      const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
      const email = 'copy-new-account@example.test';
      const created = await createOrUpdateUser(
        {
          google_user_email: email,
          google_user_name: 'Copy Fixture',
          google_user_image_url: '',
          hosted_domain: null,
          provider: 'email',
          provider_account_id: email,
        },
        undefined,
        true,
        new Headers({ 'x-forwarded-for': '203.0.113.91' })
      );
      if (!created.success) throw new Error(created.error);
      try {
        expect(created.isNew).toBe(true);
        const link = await db.query.user_auth_provider.findFirst({
          where: eq(user_auth_provider.kilo_user_id, created.user.id),
        });
        const marker = await db.query.uts_account_import_outbox.findFirst({
          where: eq(uts_account_import_outbox.user_id, created.user.id),
        });
        expect(link?.provider_account_id).toBe(email);
        expect(marker).toMatchObject({ status: 'pending', source_version: expect.any(Number) });
        expect(fetch).not.toHaveBeenCalled();
        expect(mockUtsEmailExists).toHaveBeenCalledTimes(1);
        expect(mockUtsEmailExists).toHaveBeenCalledWith(email);
      } finally {
        await clearUtsCopyFixtures([created.user.id]);
      }
    });

    it.each([
      [true, 'EMAIL-ALREADY-USED'],
      [null, 'SIGNUP-UNAVAILABLE'],
    ] as const)(
      'does not create an account when the issuer email lookup returns %p (%s)',
      async (exists, error) => {
        jest.replaceProperty(process, 'env', {
          ...process.env,
          UTS_BROWSER_SESSIONS: 'on',
        });
        mockUtsEmailExists.mockResolvedValue(exists);
        const email = `copy-conflict-${exists}@example.test`;
        const result = await createOrUpdateUser(
          {
            google_user_email: email.toUpperCase(),
            google_user_name: 'Copy Fixture',
            google_user_image_url: '',
            hosted_domain: null,
            provider: 'email',
            provider_account_id: email,
          },
          undefined,
          true,
          new Headers({ 'x-forwarded-for': '203.0.113.91' })
        );
        expect(result).toEqual({ success: false, error });
        expect(mockUtsEmailExists).toHaveBeenCalledWith(email);
        expect(createStripeCustomer).not.toHaveBeenCalled();
        expect(
          await db.query.kilocode_users.findFirst({
            where: eq(kilocode_users.normalized_email, email),
          })
        ).toBeUndefined();
      }
    );

    it('does not ask UTS about signup on an unregistered deployment', async () => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        VERCEL: '1' as const,
        VERCEL_ENV: 'preview',
        VERCEL_TARGET_ENV: 'preview',
      });
      mockUtsEmailExists.mockResolvedValue(null);
      const email = 'copy-lookup-off@example.test';
      const result = await createOrUpdateUser(
        {
          google_user_email: email,
          google_user_name: 'Copy Fixture',
          google_user_image_url: '',
          hosted_domain: null,
          provider: 'email',
          provider_account_id: email,
        },
        undefined,
        true,
        new Headers({ 'x-forwarded-for': '203.0.113.91' })
      );
      expect(result).toMatchObject({ success: true, isNew: true });
      expect(mockUtsEmailExists).not.toHaveBeenCalled();
    });

    it('refuses a native signup without verified admission before creating a Stripe customer or user', async () => {
      const email = 'native-admission-refused@example.com';
      const verifyAdmission = jest.fn().mockResolvedValue(false);
      const result = await createOrUpdateUser(
        {
          google_user_email: email,
          google_user_name: 'Unverified',
          google_user_image_url: '',
          hosted_domain: null,
          provider: 'email',
          provider_account_id: email,
        },
        undefined,
        true,
        new Headers({ 'x-forwarded-for': '203.0.113.68' }),
        undefined,
        undefined,
        true,
        verifyAdmission
      );

      expect(result).toEqual({ success: false, error: 'ADMISSION_REQUIRED' });
      expect(verifyAdmission).toHaveBeenCalledTimes(1);
      expect(createStripeCustomer).not.toHaveBeenCalled();
      expect(
        await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.google_user_email, email),
        })
      ).toBeUndefined();
      expect(
        await db.query.user_auth_provider.findFirst({
          where: eq(user_auth_provider.provider_account_id, email),
        })
      ).toBeUndefined();
    });

    it('refuses missing native admission before calling the signup bouncer', async () => {
      const email = 'native-admission-before-bouncer@example.com';
      mockSignupDecide.mockResolvedValue(null);
      const result = await createOrUpdateUser(
        {
          google_user_email: email,
          google_user_name: 'Unverified',
          google_user_image_url: '',
          hosted_domain: null,
          provider: 'email',
          provider_account_id: email,
        },
        undefined,
        true,
        new Headers({ 'x-forwarded-for': '203.0.113.70' }),
        undefined,
        undefined,
        true,
        async () => false
      );

      expect(result).toEqual({ success: false, error: 'ADMISSION_REQUIRED' });
      expect(mockSignupDecide).not.toHaveBeenCalled();
      expect(createStripeCustomer).not.toHaveBeenCalled();
    });

    it('does not require native signup admission for an existing account', async () => {
      const email = 'native-admission-existing@example.com';
      const args = {
        google_user_email: email,
        google_user_name: 'Existing',
        google_user_image_url: '',
        hosted_domain: null,
        provider: 'email' as const,
        provider_account_id: email,
      };
      const headers = new Headers({ 'x-forwarded-for': '203.0.113.69' });
      const created = await createOrUpdateUser(args, undefined, true, headers);
      expect(created.success).toBe(true);
      const verifyAdmission = jest.fn().mockResolvedValue(false);

      const signedIn = await createOrUpdateUser(
        args,
        undefined,
        true,
        headers,
        undefined,
        undefined,
        true,
        verifyAdmission
      );

      expect(signedIn.success).toBe(true);
      if (!signedIn.success) return;
      expect(signedIn.isNew).toBe(false);
      expect(verifyAdmission).not.toHaveBeenCalled();
    });

    it('assigns distinct numeric ids to new users from the column default', async () => {
      const createUser = async (email: string) => {
        const result = await createOrUpdateUser(
          {
            google_user_email: email,
            google_user_name: 'Numeric Id User',
            google_user_image_url: '',
            hosted_domain: null,
            provider: 'email',
            provider_account_id: email,
          },
          undefined,
          true,
          new Headers({ 'x-forwarded-for': '203.0.113.71' })
        );
        expect(result.success).toBe(true);
        if (!result.success) throw new Error('Expected user creation to succeed');
        return result.user;
      };

      const first = await createUser('numeric-id-first@example.com');
      const second = await createUser('numeric-id-second@example.com');

      expect(first.user_numeric_id).toEqual(expect.any(Number));
      expect(second.user_numeric_id).toEqual(expect.any(Number));
      expect(first.user_numeric_id).not.toBe(second.user_numeric_id);
    });

    describe('while email signups are disabled', () => {
      const emailArgs = (email: string) => ({
        google_user_email: email,
        google_user_name: 'Email User',
        google_user_image_url: '',
        hosted_domain: null,
        provider: 'email' as const,
        provider_account_id: email,
      });
      const headers = () => new Headers({ 'x-forwarded-for': '203.0.113.90' });

      afterEach(() => {
        process.env.EMAIL_SIGNUPS_ENABLED = 'true';
      });

      it('refuses a new email account before Bouncer, Stripe, or user creation', async () => {
        const email = 'email-signup-disabled-new@example.com';
        process.env.EMAIL_SIGNUPS_ENABLED = 'false';

        const result = await createOrUpdateUser(emailArgs(email), undefined, true, headers());

        expect(result).toEqual({ success: false, error: 'EMAIL-SIGNUP-DISABLED' });
        expect(mockSignupDecide).not.toHaveBeenCalled();
        expect(createStripeCustomer).not.toHaveBeenCalled();
        expect(
          await db.query.kilocode_users.findFirst({
            where: eq(kilocode_users.google_user_email, email),
          })
        ).toBeUndefined();
      });

      it('signs in an existing email user', async () => {
        const email = 'email-signup-disabled-existing@example.com';
        const created = await createOrUpdateUser(emailArgs(email), undefined, true, headers());
        expect(created.success).toBe(true);
        process.env.EMAIL_SIGNUPS_ENABLED = 'false';

        const signedIn = await createOrUpdateUser(emailArgs(email), undefined, true, headers());

        expect(signedIn.success).toBe(true);
        if (!signedIn.success) return;
        expect(signedIn.isNew).toBe(false);
      });

      it('links email to an existing OAuth user on their first magic link', async () => {
        const email = 'email-signup-disabled-oauth@example.com';
        const created = await createOrUpdateUser(
          {
            ...emailArgs(email),
            provider: 'google',
            provider_account_id: 'google-email-signup-disabled',
            hosted_domain: 'example.com',
          },
          undefined,
          false,
          headers()
        );
        expect(created.success).toBe(true);
        if (!created.success) return;
        process.env.EMAIL_SIGNUPS_ENABLED = 'false';

        const signedIn = await createOrUpdateUser(emailArgs(email), undefined, true, headers());

        expect(signedIn.success).toBe(true);
        if (!signedIn.success) return;
        expect(signedIn.user.id).toBe(created.user.id);
        expect(signedIn.isNew).toBe(false);
      });

      it('keeps EMAIL-ALREADY-USED for a normalized match of an existing account', async () => {
        const created = await createOrUpdateUser(
          emailArgs('emailsignupdisabledalias@gmail.com'),
          undefined,
          true,
          headers()
        );
        expect(created.success).toBe(true);
        process.env.EMAIL_SIGNUPS_ENABLED = 'false';

        const result = await createOrUpdateUser(
          emailArgs('email.signup.disabled.alias@gmail.com'),
          undefined,
          true,
          headers()
        );

        expect(result).toEqual({ success: false, error: 'EMAIL-ALREADY-USED' });
      });

      it('refuses a case variant of a legacy account without a normalized email', async () => {
        await insertTestUser({
          id: 'email-signup-disabled-legacy',
          google_user_email: 'Legacy.Case@Example.com',
          normalized_email: null,
        });
        process.env.EMAIL_SIGNUPS_ENABLED = 'false';

        const result = await createOrUpdateUser(
          emailArgs('legacy.case@example.com'),
          undefined,
          true,
          headers()
        );

        expect(result).toEqual({ success: false, error: 'EMAIL-ALREADY-USED' });
        expect(createStripeCustomer).not.toHaveBeenCalled();
        expect(
          await db.query.kilocode_users.findFirst({
            where: eq(kilocode_users.google_user_email, 'legacy.case@example.com'),
          })
        ).toBeUndefined();
      });

      it('still creates a new OAuth account', async () => {
        process.env.EMAIL_SIGNUPS_ENABLED = 'false';

        const result = await createOrUpdateUser(
          {
            ...emailArgs('email-signup-disabled-google-new@example.com'),
            provider: 'google',
            provider_account_id: 'google-email-signup-disabled-new',
          },
          undefined,
          false,
          headers()
        );

        expect(result.success).toBe(true);
        if (!result.success) return;
        expect(result.isNew).toBe(true);
      });
    });

    it.each([
      { name: 'IP rejection', flags: [{ name: 'signup:burst', source: 'ip' }] },
      { name: 'JA4 rejection', flags: [{ name: 'signup:ja4', source: 'ja4' }] },
      {
        name: 'merged five-flag rejection',
        flags: [
          { name: 'signup:burst', source: 'ip' },
          { name: 'signup:sustained', source: 'ip' },
          { name: 'signup:saturated', source: 'ip' },
          { name: 'signup:ja4', source: 'ja4' },
          { name: 'signup:saturated', source: 'ja4' },
        ],
      },
    ])('prevents Stripe and user creation on validated $name', async ({ flags }) => {
      const email = 'bouncer-rejected@example.com';
      mockSignupDecide.mockImplementation(actualSignupDecide);
      jest.spyOn(global, 'fetch').mockResolvedValue(
        Response.json({
          enforced: true,
          code: 'signup_rate_limited',
          retryAfterMs: 1_000,
          flags: flags.map(flag => ({
            ...flag,
            decision: 'throttle',
            enforced: flag.source === flags.at(-1)?.source,
            until: Date.now() + 1_000,
          })),
        })
      );
      const result = await createOrUpdateUser(
        {
          google_user_email: email,
          google_user_name: 'Bouncer Rejected',
          google_user_image_url: '',
          hosted_domain: null,
          provider: 'google',
          provider_account_id: 'google-bouncer-rejected',
        },
        undefined,
        false,
        new Headers({
          'x-forwarded-for': '203.0.113.60, 10.0.0.1',
          'x-vercel-ja4-digest': '  T13D1516H2_8DAAF6  ',
        })
      );

      expect(result).toEqual({ success: false, error: 'SIGNUP-RATE-LIMITED' });
      expect(createStripeCustomer).not.toHaveBeenCalled();
      expect(deleteStripeCustomer).not.toHaveBeenCalled();
      expect(
        await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.google_user_email, email),
        })
      ).toBeUndefined();
      expect(
        await db.query.user_auth_provider.findFirst({
          where: eq(user_auth_provider.provider_account_id, 'google-bouncer-rejected'),
        })
      ).toBeUndefined();
    });

    it.each([
      { name: 'allow', verdict: { enforced: false, flags: [] } },
      {
        name: 'shadow review',
        verdict: {
          enforced: false,
          flags: [{ name: 'signup:burst', decision: 'review', enforced: false, until: null }],
        },
      },
      {
        name: 'JA4 shadow review',
        verdict: {
          enforced: false,
          flags: [
            { name: 'signup:ja4', source: 'ja4', decision: 'review', enforced: false, until: null },
          ],
        },
      },
    ])('creates the user after Bouncer $name', async ({ verdict }) => {
      mockSignupDecide.mockImplementation(actualSignupDecide);
      jest.spyOn(global, 'fetch').mockResolvedValue(Response.json(verdict));
      const email = 'bouncer-allowed@example.com';
      const result = await createOrUpdateUser(
        {
          google_user_email: email,
          google_user_name: 'Bouncer Allowed',
          google_user_image_url: '',
          hosted_domain: null,
          provider: 'google',
          provider_account_id: 'google-bouncer-allowed',
        },
        undefined,
        false,
        new Headers({ 'x-forwarded-for': '[2001:db8::1]:443' })
      );

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.isNew).toBe(true);
      expect(createStripeCustomer).toHaveBeenCalledTimes(1);
      expect(
        await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, result.user.id) })
      ).toBeDefined();
    });

    describe('outside Vercel production', () => {
      const runtimeNames = ['VERCEL_ENV', 'VERCEL_TARGET_ENV'] as const;
      const saved = Object.fromEntries(runtimeNames.map(name => [name, process.env[name]]));
      const bouncerCalls = (spy: jest.SpiedFunction<typeof fetch>) =>
        spy.mock.calls
          .map(([input]) => (input instanceof Request ? input.url : String(input)))
          .filter(url => url.startsWith('https://bouncer.example.com/'));

      afterEach(() => {
        for (const name of runtimeNames) {
          if (saved[name] === undefined) delete process.env[name];
          else process.env[name] = saved[name];
        }
      });

      it.each([
        { name: 'staging', env: 'preview', target: 'staging' },
        { name: 'preview', env: 'preview', target: 'preview' },
      ])(
        'creates the user on a $name deployment without calling Bouncer',
        async ({ name, env, target }) => {
          process.env.VERCEL_ENV = env;
          process.env.VERCEL_TARGET_ENV = target;
          mockSignupDecide.mockImplementation(actualSignupDecide);
          const fetchSpy = jest
            .spyOn(global, 'fetch')
            .mockResolvedValue(Response.json({ enforced: false, flags: [] }));
          const email = `bouncer-skipped-${name}@example.com`;
          const result = await createOrUpdateUser(
            {
              google_user_email: email,
              google_user_name: 'Bouncer Skipped',
              google_user_image_url: '',
              hosted_domain: null,
              provider: 'google',
              provider_account_id: `google-bouncer-skipped-${name}`,
            },
            undefined,
            false,
            new Headers({ 'x-vercel-forwarded-for': '203.0.113.61' })
          );

          expect(result.success).toBe(true);
          if (!result.success) return;
          expect(result.isNew).toBe(true);
          expect(mockSignupDecide).not.toHaveBeenCalled();
          expect(bouncerCalls(fetchSpy)).toEqual([]);
          expect(createStripeCustomer).toHaveBeenCalledTimes(1);
        }
      );

      it('still asks Bouncer on a Vercel production deployment', async () => {
        process.env.VERCEL_ENV = 'production';
        process.env.VERCEL_TARGET_ENV = 'production';
        mockSignupDecide.mockImplementation(actualSignupDecide);
        const fetchSpy = jest
          .spyOn(global, 'fetch')
          .mockResolvedValue(Response.json({ enforced: false, flags: [] }));
        const result = await createOrUpdateUser(
          {
            google_user_email: 'bouncer-production@example.com',
            google_user_name: 'Bouncer Production',
            google_user_image_url: '',
            hosted_domain: null,
            provider: 'google',
            provider_account_id: 'google-bouncer-production',
          },
          undefined,
          false,
          new Headers({ 'x-vercel-forwarded-for': '203.0.113.62' })
        );

        expect(result.success).toBe(true);
        expect(bouncerCalls(fetchSpy)).toEqual([
          'https://bouncer.example.com/api/v1/signup-decide',
        ]);
      });
    });
    it.each([
      'unknown response',
      'invalid nine-flag rejection',
      'transport failure',
      'HTTP failure',
      'invalid JSON',
      'timeout',
    ])('prevents Stripe and user creation after Bouncer %s', async mode => {
      mockSignupDecide.mockImplementation(request =>
        actualSignupDecide(request, { timeoutMs: 30 })
      );
      const fetchMock = jest.spyOn(global, 'fetch');
      switch (mode) {
        case 'unknown response':
          fetchMock.mockResolvedValue(Response.json(null));
          break;
        case 'invalid nine-flag rejection':
          fetchMock.mockResolvedValue(
            Response.json({
              enforced: true,
              code: 'signup_rate_limited',
              retryAfterMs: 1_000,
              flags: Array.from({ length: 9 }, () => ({
                name: 'signup:ja4',
                source: 'ja4',
                decision: 'throttle',
                enforced: true,
                until: null,
              })),
            })
          );
          break;
        case 'transport failure':
          fetchMock.mockRejectedValue(new TypeError('fetch failed'));
          break;
        case 'HTTP failure':
          fetchMock.mockResolvedValue(new Response(null, { status: 503 }));
          break;
        case 'invalid JSON':
          fetchMock.mockResolvedValue(new Response('not-json'));
          break;
        case 'timeout':
          fetchMock.mockImplementation(
            (_url, init) =>
              new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
              })
          );
          break;
      }
      const email = 'bouncer-unavailable@example.com';
      const args = {
        google_user_email: email,
        google_user_name: 'Bouncer Unavailable',
        google_user_image_url: '',
        hosted_domain: null,
        provider: 'google' as const,
        provider_account_id: 'google-bouncer-unavailable',
      };
      const headers = new Headers({ 'x-forwarded-for': '203.0.113.63' });
      const result = await createOrUpdateUser(args, undefined, false, headers);

      expect(result).toEqual({ success: false, error: 'SIGNUP-UNAVAILABLE' });
      expect(createStripeCustomer).not.toHaveBeenCalled();
      expect(deleteStripeCustomer).not.toHaveBeenCalled();
      expect(
        await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.google_user_email, email),
        })
      ).toBeUndefined();
      expect(
        await db.query.user_auth_provider.findFirst({
          where: eq(user_auth_provider.provider_account_id, args.provider_account_id),
        })
      ).toBeUndefined();

      // Retrying after admission recovers must create one account, not a partial duplicate.
      fetchMock.mockResolvedValue(Response.json({ enforced: false, flags: [] }));
      const retry = await createOrUpdateUser(args, undefined, false, headers);
      expect(retry.success).toBe(true);
      if (!retry.success) return;
      expect(retry.isNew).toBe(true);
      expect(createStripeCustomer).toHaveBeenCalledTimes(1);
      expect(
        await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, retry.user.id) })
      ).toBeDefined();
    });

    it('creates the account without an IP when a trusted path skips admission', async () => {
      // SCIM directory-sync provisioning has no end user and no forwarded IP.
      // Without the skip this fails closed with SIGNUP-UNAVAILABLE, which would
      // block every directory-provisioned account in production.
      const email = 'skip-admission@example.com';
      const args = {
        google_user_email: email,
        google_user_name: 'Skip Admission',
        google_user_image_url: '',
        hosted_domain: null,
        provider: 'workos' as const,
        provider_account_id: 'workos-skip-admission',
      };

      const result = await createOrUpdateUser(
        args,
        undefined,
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { skipSignupAdmission: true }
      );

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.isNew).toBe(true);
      // Admission is the only gate skipped: the account is still fully provisioned.
      expect(createStripeCustomer).toHaveBeenCalledTimes(1);
      expect(mockSignupDecide).not.toHaveBeenCalled();
      expect(
        await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, result.user.id) })
      ).toBeDefined();
    });

    it('still rejects a request with no IP when admission is not skipped', async () => {
      // The guard against the skip becoming the default.
      const result = await createOrUpdateUser(
        {
          google_user_email: 'no-ip-no-skip@example.com',
          google_user_name: 'No IP No Skip',
          google_user_image_url: '',
          hosted_domain: null,
          provider: 'google' as const,
          provider_account_id: 'google-no-ip-no-skip',
        },
        undefined,
        false
      );

      expect(result).toEqual({ success: false, error: 'SIGNUP-UNAVAILABLE' });
      expect(createStripeCustomer).not.toHaveBeenCalled();
    });

    it.each([undefined, '', 'not-a-digest', 'has space', 'a'.repeat(129)])(
      'still enforces IP admission with missing or invalid JA4: %s',
      async ja4 => {
        const email = 'bouncer-ip-only@example.com';
        mockSignupDecide.mockImplementation(actualSignupDecide);
        const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(
          Response.json({
            enforced: true,
            code: 'signup_rate_limited',
            retryAfterMs: 1_000,
            flags: [
              {
                name: 'signup:burst',
                source: 'ip',
                decision: 'throttle',
                enforced: true,
                until: null,
              },
            ],
          })
        );
        const headers = new Headers({ 'x-forwarded-for': '203.0.113.61' });
        if (ja4 !== undefined) headers.set('x-vercel-ja4-digest', ja4);
        const result = await createOrUpdateUser(
          {
            google_user_email: email,
            google_user_name: 'IP Only Rejected',
            google_user_image_url: '',
            hosted_domain: null,
            provider: 'google',
            provider_account_id: 'google-bouncer-ip-only',
          },
          undefined,
          false,
          headers
        );
        expect(result).toEqual({ success: false, error: 'SIGNUP-RATE-LIMITED' });
        expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).not.toHaveProperty('ja4');
        expect(createStripeCustomer).not.toHaveBeenCalled();
        expect(
          await db.query.kilocode_users.findFirst({
            where: eq(kilocode_users.google_user_email, email),
          })
        ).toBeUndefined();
      }
    );

    it.each(['email', 'github', 'google'] as const)(
      'returns SIGNUP-STEP-UP for a %s signup without Stripe or user rows',
      async provider => {
        const email = `bouncer-step-up-${provider}@example.test`;
        const providerAccountId = `${provider}-bouncer-step-up`;
        mockSignupDecide.mockImplementation(actualSignupDecide);
        const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(
          Response.json({
            enforced: true,
            code: 'signup_step_up',
            methods: ['apple', 'passkey', 'google'],
            flags: [
              {
                name: 'signup:domain',
                source: 'domain',
                decision: 'throttle',
                enforced: true,
                until: null,
              },
            ],
          })
        );
        const result = await createOrUpdateUser(
          {
            google_user_email: email,
            google_user_name: 'Step Up',
            google_user_image_url: '',
            hosted_domain: null,
            provider,
            provider_account_id: providerAccountId,
          },
          undefined,
          false,
          new Headers({ 'x-forwarded-for': '203.0.113.64' })
        );

        expect(result).toEqual({
          success: false,
          error: 'SIGNUP-STEP-UP',
          methods: ['google', 'apple'],
        });
        expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
          operationId: expect.stringMatching(/^signup:[a-f0-9]{64}$/),
          ip: '203.0.113.64',
          method: provider,
          emailDomain: 'example.test',
        });
        expect(createStripeCustomer).not.toHaveBeenCalled();
        expect(deleteStripeCustomer).not.toHaveBeenCalled();
        expect(
          await db.query.kilocode_users.findFirst({
            where: eq(kilocode_users.google_user_email, email),
          })
        ).toBeUndefined();
        expect(
          await db.query.user_auth_provider.findFirst({
            where: eq(user_auth_provider.provider_account_id, providerAccountId),
          })
        ).toBeUndefined();
      }
    );

    it.each([
      ['mail.team.example.test', 'example.test'],
      ['x.my.id', 'x.my.id'],
    ])('sends the registrable domain of %s as %s', async (host, emailDomain) => {
      const result = await createOrUpdateUser(
        {
          google_user_email: `bouncer-domain@${host}`,
          google_user_name: 'Bouncer Domain',
          google_user_image_url: '',
          hosted_domain: null,
          provider: 'email',
          provider_account_id: `bouncer-domain@${host}`,
        },
        undefined,
        false,
        new Headers({ 'x-forwarded-for': '203.0.113.65' })
      );

      expect(result.success).toBe(true);
      expect(mockSignupDecide).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'email', emailDomain })
      );
    });

    it('propagates a Stripe failure without creating a user', async () => {
      const email = 'bouncer-stripe-failure@example.com';
      const stripeError = new Error('Stripe unavailable');
      mockSignupDecide.mockResolvedValue({ enforced: false, flags: [] });
      jest.mocked(createStripeCustomer).mockRejectedValueOnce(stripeError);

      await expect(
        createOrUpdateUser(
          {
            google_user_email: email,
            google_user_name: 'Stripe Failure',
            google_user_image_url: '',
            hosted_domain: null,
            provider: 'google',
            provider_account_id: 'google-bouncer-stripe-failure',
          },
          undefined,
          false,
          new Headers({ 'x-forwarded-for': '203.0.113.62' })
        )
      ).rejects.toBe(stripeError);
      expect(
        await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.google_user_email, email),
        })
      ).toBeUndefined();
    });

    it.each([undefined, 'not-an-ip', 'fe80::1%eth0'])(
      'rejects signup without a usable signup IP: %s',
      async ip => {
        const result = await createOrUpdateUser(
          {
            google_user_email: 'bouncer-missing-ip@example.com',
            google_user_name: 'Missing IP',
            google_user_image_url: '',
            hosted_domain: null,
            provider: 'google',
            provider_account_id: 'google-bouncer-missing-ip',
          },
          undefined,
          false,
          ip ? new Headers({ 'x-forwarded-for': ip }) : undefined
        );
        expect(result).toEqual({ success: false, error: 'SIGNUP-UNAVAILABLE' });
        expect(createStripeCustomer).not.toHaveBeenCalled();
        expect(mockSignupDecide).not.toHaveBeenCalled();
      }
    );

    it.each(['sign-in', 'provider linking'])(
      'keeps existing %s outside signup quotas',
      async mode => {
        const existing = await insertTestUser({
          google_user_email: 'bouncer-link@example.com',
          google_user_name: 'Existing Link',
        });
        if (mode === 'sign-in') {
          await db.insert(user_auth_provider).values({
            kilo_user_id: existing.id,
            provider: 'google',
            provider_account_id: 'google-bouncer-link',
            email: existing.google_user_email,
            avatar_url: '',
            hosted_domain: null,
          });
        }
        mockSignupDecide.mockImplementation(actualSignupDecide);
        const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(
          Response.json({
            enforced: true,
            code: 'signup_rate_limited',
            retryAfterMs: 1_000,
            flags: [
              {
                name: 'signup:ja4',
                source: 'ja4',
                decision: 'throttle',
                enforced: true,
                until: null,
              },
            ],
          })
        );
        const result = await createOrUpdateUser(
          {
            google_user_email: existing.google_user_email,
            google_user_name: existing.google_user_name,
            google_user_image_url: '',
            hosted_domain: null,
            provider: 'google',
            provider_account_id: 'google-bouncer-link',
          },
          undefined,
          mode === 'provider linking',
          new Headers({
            'x-forwarded-for': '203.0.113.60',
            'x-vercel-ja4-digest': 't13d1516h2_8daaf6',
          })
        );
        expect(result.success).toBe(true);
        if (!result.success) return;
        expect(result.isNew).toBe(false);
        expect(result.user.id).toBe(existing.id);
        expect(mockSignupDecide).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(createStripeCustomer).not.toHaveBeenCalled();
      }
    );

    it('stores the signup IP for new users', async () => {
      const headers = new Headers({ 'x-forwarded-for': '203.0.113.25, 10.0.0.1' });

      const result = await createOrUpdateUser(
        {
          google_user_email: 'signup-ip@example.com',
          google_user_name: 'Signup IP',
          google_user_image_url: 'https://example.com/avatar.png',
          hosted_domain: null,
          provider: 'google',
          provider_account_id: 'google-signup-ip',
        },
        undefined,
        false,
        headers
      );

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.user.signup_ip).toBe('203.0.113.25');
      expect(result.user.openrouter_downstream_safety_identifier).toBe(
        generateOpenRouterDownstreamSafetyIdentifier(result.user.id)
      );
    });

    it('does not auto-provision admin access for a new production-shaped @kilocode.ai signup', async () => {
      const result = await createOrUpdateUser(
        {
          google_user_email: 'new-admin-candidate@kilocode.ai',
          google_user_name: 'New Admin Candidate',
          google_user_image_url: 'https://example.com/avatar.png',
          hosted_domain: 'kilocode.ai',
          provider: 'google',
          provider_account_id: 'google-new-admin-candidate',
        },
        undefined,
        false,
        new Headers({ 'x-forwarded-for': '203.0.113.64' })
      );

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.user.is_admin).toBe(false);
    });

    it('rejects new signups whose normalized_email is already in use', async () => {
      await insertTestUser({
        id: 'existing-normalized',
        google_user_email: 'dedup.user@gmail.com',
        normalized_email: 'dedupuser@gmail.com',
      });

      // New signup with a different raw email but same normalized form
      // (Gmail dots + plus-alias both collapse to dedupuser@gmail.com).
      const result = await createOrUpdateUser(
        {
          google_user_email: 'dedup.user+alias@gmail.com',
          google_user_name: 'Dedup User',
          google_user_image_url: 'https://example.com/avatar.png',
          hosted_domain: null,
          provider: 'github',
          provider_account_id: 'github-dedup',
        },
        undefined,
        false,
        new Headers({ 'x-forwarded-for': '203.0.113.65' })
      );

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error).toBe('EMAIL-ALREADY-USED');
    });

    it('keeps signup available when affiliate attribution persistence fails', async () => {
      const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
      mockRecordAffiliateAttributionAndQueueParentEvent.mockImplementationOnce(async args => {
        if (args.database) {
          await args.database.execute(sql`select * from missing_affiliate_attribution_test_table`);
        }
        throw new Error('affiliate attribution unavailable');
      });

      const result = await createOrUpdateUser(
        {
          google_user_email: 'affiliate-failure@example.com',
          google_user_name: 'Affiliate Failure',
          google_user_image_url: 'https://example.com/avatar.png',
          hosted_domain: null,
          provider: 'google',
          provider_account_id: 'google-affiliate-failure',
        },
        undefined,
        false,
        new Headers({ 'x-forwarded-for': '203.0.113.66' }),
        'impact-click-123'
      );

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.user.google_user_email).toBe('affiliate-failure@example.com');
      expect(mockRecordAffiliateAttributionAndQueueParentEvent).toHaveBeenCalledTimes(1);
      expect(
        mockRecordAffiliateAttributionAndQueueParentEvent.mock.calls[0]?.[0]
      ).not.toHaveProperty('database');
      expect(
        await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.id, result.user.id),
        })
      ).toBeDefined();
      expect(consoleError).toHaveBeenCalledWith(
        '[user] failed to persist affiliate attribution during signup',
        {
          userId: result.user.id,
          errorName: 'Error',
          code: null,
        }
      );
      consoleError.mockRestore();
    });

    it('logs only error name and SQLSTATE when signup impact persistence faults', async () => {
      const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
      const secretEmail = 'advocate-secret@example.com';
      const secretClick = 'impact-secret-click-999';
      const drizzleFailure = () =>
        Object.assign(
          new Error(`Failed query: insert into impact\nparams: ${secretEmail},${secretClick}`),
          {
            name: 'DrizzleQueryError',
            cause: Object.assign(new Error(`Key (email)=(${secretEmail}) fails`), {
              code: '23505',
            }),
          }
        );

      mockRecordAffiliateAttributionAndQueueParentEvent.mockRejectedValueOnce(drizzleFailure());
      jest
        .mocked(impactReferral.recordImpactAffiliateTouch)
        .mockRejectedValueOnce(drizzleFailure());
      jest.mocked(impactReferral.recordImpactReferralTouch).mockRejectedValueOnce(drizzleFailure());
      jest
        .mocked(impactReferral.queueImpactAdvocateParticipantRegistration)
        .mockRejectedValueOnce(drizzleFailure());

      const now = new Date();
      const expiresAt = new Date(now.getTime() + 60_000);
      const result = await createOrUpdateUser(
        {
          google_user_email: secretEmail,
          google_user_name: 'Impact Secret',
          google_user_image_url: 'https://example.com/avatar.png',
          hosted_domain: null,
          provider: 'google',
          provider_account_id: 'google-impact-secret',
        },
        undefined,
        false,
        new Headers({ 'x-forwarded-for': '203.0.113.67' }),
        secretClick,
        {
          anonymousId: 'anon-1',
          affiliateTouch: {
            trackingId: secretClick,
            trackingValueLength: secretClick.length,
            isTrackingValueAccepted: true,
            landingPath: '/signup?token=secret',
            utmSource: null,
            utmMedium: null,
            utmCampaign: null,
            utmTerm: null,
            utmContent: null,
            touchedAt: now,
            expiresAt,
          },
          referralTouch: {
            opaqueTrackingValue: secretClick,
            trackingValueLength: secretClick.length,
            isTrackingValueAccepted: true,
            rsCode: 'ref-code',
            rsShareMedium: null,
            rsEngagementMedium: null,
            landingPath: '/signup?token=secret',
            utmSource: null,
            utmMedium: null,
            utmCampaign: null,
            utmTerm: null,
            utmContent: null,
            touchedAt: now,
            expiresAt,
          },
        }
      );

      expect(result.success).toBe(true);
      if (!result.success) return;
      const impactCalls = consoleError.mock.calls.filter(
        ([msg]) => typeof msg === 'string' && !msg.includes('OPENROUTER_ORG_ID')
      );
      expect(impactCalls).toHaveLength(4);
      for (const [, meta] of impactCalls) {
        expect(meta).toEqual({
          userId: result.user.id,
          errorName: 'DrizzleQueryError',
          code: '23505',
        });
      }
      const serialized = JSON.stringify(impactCalls);
      expect(serialized).not.toContain(secretEmail);
      expect(serialized).not.toContain(secretClick);
      consoleError.mockRestore();
    });

    it('serializes ssoSignup behind the SSO domain authority lock so a concurrent release refuses signup', async () => {
      const domain = `${randomUUID()}.example.com`;
      const email = `sso-lock-race@${domain}`;
      const owner = await insertTestUser({
        google_user_email: `owner-${randomUUID()}@example.com`,
      });
      const organization = await createTestOrganization(`SSO lock race ${domain}`, owner.id, 0);
      await db
        .insert(organization_sso_domains)
        .values({ organization_id: organization.id, domain });

      const { promise: lockHeld, resolve: signalLockHeld } = Promise.withResolvers<number>();
      const { promise: releaseGate, resolve: allowRelease } = Promise.withResolvers<void>();
      let signupPromise: Promise<CreateOrUpdateUserResult> | undefined;

      try {
        const holder = db.transaction(async tx => {
          await lockSsoDomainAuthorities(tx, [domain]);
          const backend = await tx.execute<{ pid: number }>(
            sql`SELECT pg_backend_pid()::int AS pid`
          );
          const pid = backend.rows[0]?.pid;
          if (pid === undefined) throw new Error('PostgreSQL backend pid unavailable');
          signalLockHeld(pid);
          await tx
            .delete(organization_sso_domains)
            .where(eq(organization_sso_domains.organization_id, organization.id));
          await releaseGate;
        });

        const holderPid = await lockHeld;
        signupPromise = createOrUpdateUser(
          {
            google_user_email: email,
            google_user_name: 'SSO Lock Race',
            google_user_image_url: '',
            hosted_domain: domain,
            provider: 'workos',
            provider_account_id: `workos-lock-race-${randomUUID()}`,
          },
          undefined,
          false,
          new Headers({ 'x-forwarded-for': '203.0.113.68' }),
          undefined,
          undefined,
          undefined,
          undefined,
          {
            newAccountOnly: true,
            ssoSignup: {
              organizationId: organization.id,
              domain,
              proof: { observedAt: new Date().toISOString() },
            },
          }
        );

        let blocked = false;
        for (let attempt = 0; attempt < 2000 && !blocked; attempt += 1) {
          const waiting = await db.execute(sql`
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database()
              AND wait_event_type = 'Lock'
              AND ${holderPid} = ANY(pg_blocking_pids(pid))
          `);
          blocked = waiting.rows.length > 0;
        }
        expect(blocked).toBe(true);

        allowRelease();
        const [, signupResult] = await Promise.all([holder, signupPromise]);

        expect(signupResult).toEqual({ success: false, error: 'SYSTEM_ERROR' });
        const created = await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.google_user_email, email),
        });
        expect(created).toBeUndefined();
      } finally {
        allowRelease();
        await signupPromise?.catch(() => undefined);
        await db
          .delete(organization_sso_domains)
          .where(eq(organization_sso_domains.organization_id, organization.id));
      }
    });

    it('rotates web sessions and announces a WorkOS link onto an account with no sign-in method', async () => {
      const existingUser = await insertTestUser({
        google_user_email: 'workos-upgrade@example.com',
        web_session_pepper: 'web-pepper-before-workos',
      });

      const result = await createOrUpdateUser(
        {
          google_user_email: 'workos-upgrade@example.com',
          google_user_name: 'WorkOS Upgrade',
          google_user_image_url: 'https://example.com/avatar.png',
          hosted_domain: 'example.com',
          provider: 'workos',
          provider_account_id: 'workos-upgrade-provider-id',
        },
        undefined,
        true
      );

      expect(result.success).toBe(true);
      const updatedUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, existingUser.id),
      });
      expect(updatedUser?.web_session_pepper).toEqual(expect.any(String));
      expect(updatedUser?.web_session_pepper).not.toBe('web-pepper-before-workos');
      expect(await linkNoticeKeys(existingUser.id)).toHaveLength(1);
      // The account had no other sign-in method, so the notice names none,
      // and it still reports the browser sign-out and points to support.
      expect(mockSendNewSignInMethodEmail).toHaveBeenCalledTimes(1);
      expect(mockSendNewSignInMethodEmail.mock.calls[0]?.[3]).toEqual({
        kind: 'sso_settled',
        replacedMethodNames: [],
      });

      // Signing in again with the same WorkOS profile is not a new link.
      await createOrUpdateUser(
        {
          google_user_email: 'workos-upgrade@example.com',
          google_user_name: 'WorkOS Upgrade',
          google_user_image_url: 'https://example.com/avatar.png',
          hosted_domain: 'example.com',
          provider: 'workos',
          provider_account_id: 'workos-upgrade-provider-id',
        },
        undefined,
        true
      );
      expect(await linkNoticeKeys(existingUser.id)).toHaveLength(1);
    });

    it('retires API tokens and passkeys when WorkOS claims an account whose methods never proved its mailbox', async () => {
      const existingUser = await insertTestUser({
        google_user_email: 'workos-unproven@example.com',
        api_token_pepper: 'api-pepper-before-unproven-claim',
      });
      await db.insert(user_auth_provider).values({
        kilo_user_id: existingUser.id,
        provider: 'github',
        provider_account_id: 'github-unproven-claim',
        email: existingUser.google_user_email,
        avatar_url: '',
        hosted_domain: '@@github@@',
      });
      await db.insert(passkey_credentials).values({
        kilo_user_id: existingUser.id,
        credential_id: `credential-${randomUUID()}`,
        public_key: 'public-key',
      });

      const result = await createOrUpdateUser(
        {
          google_user_email: existingUser.google_user_email,
          google_user_name: 'WorkOS Claim',
          google_user_image_url: '',
          hosted_domain: 'example.com',
          provider: 'workos',
          provider_account_id: 'workos-unproven-claim',
        },
        undefined,
        true
      );

      expect(result.success).toBe(true);
      const updatedUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, existingUser.id),
      });
      expect(updatedUser?.api_token_pepper).not.toBe('api-pepper-before-unproven-claim');
      await expect(
        db.query.passkey_credentials.findMany({
          where: eq(passkey_credentials.kilo_user_id, existingUser.id),
        })
      ).resolves.toEqual([]);
    });

    const workosSignIn = (email: string, connectionId = 'conn_workos_claim') =>
      createOrUpdateUser(
        {
          google_user_email: email,
          google_user_name: 'WorkOS Claim',
          google_user_image_url: '',
          hosted_domain: 'example.com',
          provider: 'workos',
          provider_account_id: `workos-${email}`,
          connection_id: connectionId,
        },
        undefined,
        true
      );

    const liveDeviceSession = async (userId: string) => {
      const [session] = await db
        .insert(device_sessions)
        .values({ kilo_user_id: userId, user_agent: 'ClaimedAgent/1.0' })
        .returning({ id: device_sessions.id });
      // This instance cached the session as active before the WorkOS sign-in.
      expect(await isDeviceSessionActive(session.id, userId, async () => true)).toBe(true);
      return session.id;
    };

    const deviceSessionRevokedAt = async (sessionId: string) =>
      (
        await db
          .select({ revokedAt: device_sessions.revoked_at })
          .from(device_sessions)
          .where(eq(device_sessions.id, sessionId))
      )[0]?.revokedAt;

    it('fully revokes a WorkOS claim when any replaced method never proved the mailbox', async () => {
      const flags = jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
      });
      const user = await insertTestUser({
        google_user_email: `workos-mixed-${randomUUID()}@example.com`,
        api_token_pepper: 'api-pepper-before-mixed-claim',
      });
      try {
        await db.insert(user_auth_provider).values([
          {
            kilo_user_id: user.id,
            provider: 'email',
            provider_account_id: user.google_user_email,
            email: user.google_user_email,
            avatar_url: '',
            hosted_domain: null,
          },
          {
            kilo_user_id: user.id,
            provider: 'github',
            provider_account_id: `github-${randomUUID()}`,
            email: user.google_user_email,
            avatar_url: '',
            hosted_domain: '@@github@@',
          },
        ]);
        const sessionId = await liveDeviceSession(user.id);

        const result = await workosSignIn(user.google_user_email);

        expect(result.success).toBe(true);
        const updated = await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.id, user.id),
        });
        expect(updated?.api_token_pepper).not.toBe('api-pepper-before-mixed-claim');
        expect(await deviceSessionRevokedAt(sessionId)).not.toBeNull();
        // The cached answer was dropped after commit, so the next request reads the revocation.
        expect(await isDeviceSessionActive(sessionId, user.id, async () => false)).toBe(false);
        const events = await db
          .select({ kind: uts_web_authority_outbox.kind, body: uts_web_authority_outbox.body })
          .from(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, user.id))
          .orderBy(uts_web_authority_outbox.source_version);
        // UTS revokes everything it issued (refresh grants, device codes, OAuth grants, bot keys,
        // CI trust policies) before the browser-session end and the relink that replaces the
        // account's method set in one effect.
        expect(events).toEqual([
          {
            kind: 'revoke',
            body: expect.objectContaining({
              actor: 'system:workos-relink',
              reason: 'account_reset',
            }),
          },
          {
            kind: 'end-browser-sessions',
            body: {
              actor: 'system:workos-relink',
              reason: 'workos_relink',
            },
          },
          {
            kind: 'workos-relink',
            body: {
              actor: 'system:workos-relink',
              provider_subject: `workos-${user.google_user_email}`,
              verified_email: user.google_user_email,
              workos_connection_id: 'conn_workos_claim',
              delete_passkeys: true,
            },
          },
        ]);
        expect(events.map(event => event.kind)).not.toContain('credential-removal');
        expect(events.map(event => event.kind)).not.toContain('revoke-api-credentials');
      } finally {
        flags.restore();
        await db
          .delete(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, user.id));
        await db
          .delete(uts_web_authority_versions)
          .where(eq(uts_web_authority_versions.subject, user.id));
      }
    });

    it('retires the credentials of an account with no sign-in method that WorkOS claims', async () => {
      const user = await insertTestUser({
        google_user_email: `workos-zero-method-${randomUUID()}@example.com`,
        api_token_pepper: 'api-pepper-before-zero-method-claim',
      });
      const sessionId = await liveDeviceSession(user.id);

      const result = await workosSignIn(user.google_user_email);

      expect(result.success).toBe(true);
      const updated = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, user.id),
      });
      expect(updated?.api_token_pepper).not.toBe('api-pepper-before-zero-method-claim');
      expect(await deviceSessionRevokedAt(sessionId)).not.toBeNull();
      expect(await isDeviceSessionActive(sessionId, user.id, async () => false)).toBe(false);
    });

    it('keeps credentials when every replaced method proved the mailbox', async () => {
      const user = await insertTestUser({
        google_user_email: `workos-proven-${randomUUID()}@example.com`,
        api_token_pepper: 'api-pepper-before-proven-upgrade',
      });
      await db.insert(user_auth_provider).values({
        kilo_user_id: user.id,
        provider: 'email',
        provider_account_id: user.google_user_email,
        email: user.google_user_email,
        avatar_url: '',
        hosted_domain: null,
      });
      await db.insert(passkey_credentials).values({
        kilo_user_id: user.id,
        credential_id: `credential-${randomUUID()}`,
        public_key: 'public-key',
      });
      const sessionId = await liveDeviceSession(user.id);
      const flags = jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
      });
      try {
        const result = await workosSignIn(user.google_user_email, 'conn_proven');

        expect(result.success).toBe(true);
        const updated = await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.id, user.id),
        });
        expect(updated?.api_token_pepper).toBe('api-pepper-before-proven-upgrade');
        expect(await deviceSessionRevokedAt(sessionId)).toBeNull();
        await expect(
          db.query.passkey_credentials.findMany({
            where: eq(passkey_credentials.kilo_user_id, user.id),
          })
        ).resolves.toHaveLength(1);
        const events = await db
          .select({ kind: uts_web_authority_outbox.kind, body: uts_web_authority_outbox.body })
          .from(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, user.id))
          .orderBy(uts_web_authority_outbox.source_version);
        expect(events).toEqual([
          {
            kind: 'end-browser-sessions',
            body: { actor: 'system:workos-relink', reason: 'workos_relink' },
          },
          {
            kind: 'workos-relink',
            body: {
              actor: 'system:workos-relink',
              provider_subject: `workos-${user.google_user_email}`,
              verified_email: user.google_user_email,
              workos_connection_id: 'conn_proven',
              delete_passkeys: false,
            },
          },
        ]);
      } finally {
        flags.restore();
        await db
          .delete(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, user.id));
        await db
          .delete(uts_web_authority_versions)
          .where(eq(uts_web_authority_versions.subject, user.id));
      }
    });

    it('fully revokes a WorkOS claim when a replaced legacy method carries an untrusted proof observation', async () => {
      const flags = jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
      });
      const user = await insertTestUser({
        google_user_email: `workos-untrusted-proof-${randomUUID()}@example.com`,
        api_token_pepper: 'api-pepper-before-untrusted-proof',
      });
      try {
        await db.insert(user_auth_provider).values({
          kilo_user_id: user.id,
          provider: 'email',
          provider_account_id: user.google_user_email,
          email: user.google_user_email,
          avatar_url: '',
          hosted_domain: null,
          uts_import_proof: {
            observedAt: '2026-01-01T00:00:00.000Z',
            sourceEnvironment: 'production',
          },
        });
        const sessionId = await liveDeviceSession(user.id);

        const result = await workosSignIn(user.google_user_email);

        expect(result.success).toBe(true);
        const updated = await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.id, user.id),
        });
        expect(updated?.api_token_pepper).not.toBe('api-pepper-before-untrusted-proof');
        expect(await deviceSessionRevokedAt(sessionId)).not.toBeNull();
      } finally {
        flags.restore();
        await db
          .delete(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, user.id));
        await db
          .delete(uts_web_authority_versions)
          .where(eq(uts_web_authority_versions.subject, user.id));
      }
    });

    it('fully revokes a WorkOS claim when the account is under mailbox-proof quarantine', async () => {
      const flags = jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
      });
      const user = await insertTestUser({
        google_user_email: `workos-quarantined-${randomUUID()}@example.com`,
        api_token_pepper: 'api-pepper-before-quarantine',
      });
      try {
        await db.insert(user_auth_provider).values({
          kilo_user_id: user.id,
          provider: 'email',
          provider_account_id: user.google_user_email,
          email: user.google_user_email,
          avatar_url: '',
          hosted_domain: null,
        });
        await db
          .insert(uts_web_authority_versions)
          .values({
            stream: 'user',
            subject: user.id,
            source_version: 1,
            mailbox_unconfirmed: true,
          })
          .onConflictDoNothing();
        const sessionId = await liveDeviceSession(user.id);

        const settled = await db.transaction(tx =>
          settleWorkosMethod(
            tx,
            user,
            {
              google_user_email: user.google_user_email,
              google_user_name: 'SSO User',
              google_user_image_url: '',
              hosted_domain: 'example.com',
              provider: 'workos',
              provider_account_id: `workos-quarantine-${user.id}`,
              organization_id: 'org_1',
              connection_id: 'conn_1',
            },
            { workosConnectionId: 'conn_1' }
          )
        );

        expect(settled.user.api_token_pepper).not.toBe('api-pepper-before-quarantine');
        expect(settled.revokedDeviceSessionIds).toContain(sessionId);
        expect(await deviceSessionRevokedAt(sessionId)).not.toBeNull();
      } finally {
        flags.restore();
        await db
          .delete(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, user.id));
        await db
          .delete(uts_web_authority_versions)
          .where(eq(uts_web_authority_versions.subject, user.id));
      }
    });

    it('fully revokes a WorkOS claim when a pending mailbox proof correction targets a replaced method', async () => {
      const flags = jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
      });
      const user = await insertTestUser({
        google_user_email: `workos-correction-${randomUUID()}@example.com`,
        api_token_pepper: 'api-pepper-before-correction',
      });
      try {
        await db.insert(user_auth_provider).values({
          kilo_user_id: user.id,
          provider: 'email',
          provider_account_id: user.google_user_email,
          email: user.google_user_email,
          avatar_url: '',
          hosted_domain: null,
        });
        await db.insert(uts_mailbox_proof_corrections).values({
          id: randomUUID(),
          user_id: user.id,
          provider: 'email',
          provider_account_id: user.google_user_email,
          expected_verified_email: user.google_user_email,
          observed_at: new Date().toISOString(),
        });
        const sessionId = await liveDeviceSession(user.id);

        const settled = await db.transaction(tx =>
          settleWorkosMethod(
            tx,
            user,
            {
              google_user_email: user.google_user_email,
              google_user_name: 'SSO User',
              google_user_image_url: '',
              hosted_domain: 'example.com',
              provider: 'workos',
              provider_account_id: `workos-correction-${user.id}`,
              organization_id: 'org_1',
              connection_id: 'conn_1',
            },
            { workosConnectionId: 'conn_1' }
          )
        );

        expect(settled.user.api_token_pepper).not.toBe('api-pepper-before-correction');
        expect(settled.revokedDeviceSessionIds).toContain(sessionId);
        expect(await deviceSessionRevokedAt(sessionId)).not.toBeNull();
      } finally {
        flags.restore();
        await db
          .delete(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, user.id));
        await db
          .delete(uts_web_authority_versions)
          .where(eq(uts_web_authority_versions.subject, user.id));
      }
    });

    it('fully revokes a WorkOS claim when a handoff receipt withdraws a replaced method proof', async () => {
      const flags = jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
      });
      const user = await insertTestUser({
        google_user_email: `workos-handoff-${randomUUID()}@example.com`,
        api_token_pepper: 'api-pepper-before-handoff',
      });
      try {
        await db.insert(user_auth_provider).values({
          kilo_user_id: user.id,
          provider: 'email',
          provider_account_id: user.google_user_email,
          email: user.google_user_email,
          avatar_url: '',
          hosted_domain: null,
        });
        await db.insert(uts_auth_import_handoffs).values({
          id: randomUUID(),
          user_id: user.id,
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          cancelled: false,
          receipt_provider: 'email',
          receipt_method: user.google_user_email,
          receipt_at: new Date().toISOString(),
        });
        const sessionId = await liveDeviceSession(user.id);

        const settled = await db.transaction(tx =>
          settleWorkosMethod(
            tx,
            user,
            {
              google_user_email: user.google_user_email,
              google_user_name: 'SSO User',
              google_user_image_url: '',
              hosted_domain: 'example.com',
              provider: 'workos',
              provider_account_id: `workos-handoff-${user.id}`,
              organization_id: 'org_1',
              connection_id: 'conn_1',
            },
            { workosConnectionId: 'conn_1' }
          )
        );

        expect(settled.user.api_token_pepper).not.toBe('api-pepper-before-handoff');
        expect(settled.revokedDeviceSessionIds).toContain(sessionId);
        expect(await deviceSessionRevokedAt(sessionId)).not.toBeNull();
      } finally {
        flags.restore();
        await db
          .delete(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, user.id));
        await db
          .delete(uts_web_authority_versions)
          .where(eq(uts_web_authority_versions.subject, user.id));
      }
    });

    it('fully revokes a WorkOS claim when a replaced method proof is non-production while serving production', async () => {
      const flags = jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
        VERCEL: '1',
        VERCEL_ENV: 'production',
        VERCEL_TARGET_ENV: 'production',
      });
      const user = await insertTestUser({
        google_user_email: `workos-staging-proof-${randomUUID()}@example.com`,
        api_token_pepper: 'api-pepper-before-staging-proof',
      });
      try {
        await db.insert(user_auth_provider).values({
          kilo_user_id: user.id,
          provider: 'github',
          provider_account_id: `github-${user.id}`,
          email: user.google_user_email,
          avatar_url: '',
          hosted_domain: '@@github@@',
          uts_import_proof: {
            provider: 'github',
            providerAccountId: `github-${user.id}`,
            subject: `github-${user.id}`,
            issuer: 'https://github.com/login/oauth',
            clientId: 'client',
            verifiedEmail: user.google_user_email,
            observedAt: '2026-01-01T00:00:00.000Z',
            sourceEnvironment: 'staging',
          },
        });
        const sessionId = await liveDeviceSession(user.id);

        const result = await workosSignIn(user.google_user_email);

        expect(result.success).toBe(true);
        const updated = await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.id, user.id),
        });
        expect(updated?.api_token_pepper).not.toBe('api-pepper-before-staging-proof');
        expect(await deviceSessionRevokedAt(sessionId)).not.toBeNull();
      } finally {
        flags.restore();
        await db
          .delete(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, user.id));
        await db
          .delete(uts_web_authority_versions)
          .where(eq(uts_web_authority_versions.subject, user.id));
      }
    });

    it('relinks a SCIM directory takeover with no proven connection, so UTS quarantines it', async () => {
      const email = `workos-scim-${randomUUID()}@example.com`;
      const user = await insertTestUser({ google_user_email: email });
      await db.insert(user_auth_provider).values({
        kilo_user_id: user.id,
        provider: 'github',
        provider_account_id: `github-${user.id}`,
        email,
        avatar_url: '',
        hosted_domain: '@@github@@',
      });
      const externalId = `directory_user_${randomUUID()}`;
      const flags = jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
      });
      try {
        // The SCIM directory-sync call: no interactive SSO, so no connection, and no end user.
        const result = await createOrUpdateUser(
          {
            google_user_email: email,
            google_user_name: 'Directory Member',
            google_user_image_url: '',
            hosted_domain: null,
            provider: 'workos',
            provider_account_id: externalId,
          },
          undefined,
          true,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { skipSignupAdmission: true }
        );

        expect(result.success).toBe(true);
        const events = await db
          .select({ kind: uts_web_authority_outbox.kind, body: uts_web_authority_outbox.body })
          .from(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, user.id))
          .orderBy(uts_web_authority_outbox.source_version);
        expect(events).toContainEqual({
          kind: 'workos-relink',
          body: {
            actor: 'system:workos-relink',
            provider_subject: externalId,
            verified_email: email,
            workos_connection_id: null,
            delete_passkeys: true,
          },
        });
        expect(events.map(event => event.kind)).not.toContain('credential-removal');
      } finally {
        flags.restore();
        await db
          .delete(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, user.id));
        await db
          .delete(uts_web_authority_versions)
          .where(eq(uts_web_authority_versions.subject, user.id));
      }
    });

    it('replaces a stale WorkOS profile ID for an existing user', async () => {
      const existingUser = await insertTestUser({
        google_user_email: 'stale-workos@example.com',
        web_session_pepper: 'web-pepper-before-workos-relink',
      });
      await db.insert(user_auth_provider).values({
        kilo_user_id: existingUser.id,
        provider: 'workos',
        provider_account_id: 'old-workos-profile-id',
        email: existingUser.google_user_email,
        avatar_url: 'https://example.com/old-avatar.png',
        hosted_domain: 'example.com',
      });

      const result = await createOrUpdateUser(
        {
          google_user_email: existingUser.google_user_email,
          google_user_name: 'Stale WorkOS User',
          google_user_image_url: 'https://example.com/new-avatar.png',
          hosted_domain: 'example.com',
          provider: 'workos',
          provider_account_id: 'new-workos-profile-id',
        },
        undefined,
        true
      );

      expect(result.success).toBe(true);
      const providers = await db.query.user_auth_provider.findMany({
        where: eq(user_auth_provider.kilo_user_id, existingUser.id),
      });
      expect(providers).toEqual([
        expect.objectContaining({
          provider: 'workos',
          provider_account_id: 'new-workos-profile-id',
        }),
      ]);
      const updatedUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, existingUser.id),
      });
      expect(updatedUser?.web_session_pepper).not.toBe('web-pepper-before-workos-relink');
      // The replaced profile is a new link, so the owner hears of it.
      expect(await linkNoticeKeys(existingUser.id)).toHaveLength(1);
      // A stale WorkOS row (such as one directory sync provisioned) is the same
      // method, not one the link replaced; the browser sign-out and the
      // support step still apply.
      expect(mockSendNewSignInMethodEmail.mock.calls[0]?.[3]).toEqual({
        kind: 'sso_settled',
        replacedMethodNames: [],
      });
    });

    it('links an SSO sign-in whose email differs from the stored address only in case', async () => {
      const existingUser = await insertTestUser({ google_user_email: 'sso-case@example.com' });
      await db.insert(user_auth_provider).values({
        kilo_user_id: existingUser.id,
        provider: 'workos',
        provider_account_id: 'directory_user_sso_case',
        email: existingUser.google_user_email,
        avatar_url: '',
        hosted_domain: null,
      });

      const result = await createOrUpdateUser(
        {
          google_user_email: 'SSO-Case@Example.com',
          google_user_name: 'SSO Case',
          google_user_image_url: '',
          hosted_domain: 'example.com',
          provider: 'workos',
          provider_account_id: 'prof_sso_case',
        },
        undefined,
        true
      );

      expect(result).toMatchObject({ success: true, isNew: false, user: { id: existingUser.id } });
      const providers = await db.query.user_auth_provider.findMany({
        where: eq(user_auth_provider.kilo_user_id, existingUser.id),
      });
      expect(providers).toEqual([
        expect.objectContaining({ provider: 'workos', provider_account_id: 'prof_sso_case' }),
      ]);
    });

    it('names the sign-in methods an SSO link replaced', async () => {
      const existingUser = await insertTestUser({ google_user_email: 'sso-replace@example.com' });
      const providerRow = (provider: AuthProviderId, providerAccountId: string) => ({
        kilo_user_id: existingUser.id,
        provider,
        provider_account_id: providerAccountId,
        email: existingUser.google_user_email,
        avatar_url: 'https://example.com/avatar.png',
        hosted_domain: 'example.com',
      });
      await db
        .insert(user_auth_provider)
        .values([providerRow('google', 'google-sso-replace'), providerRow('github', 'gh-sso')]);

      const result = await createOrUpdateUser(
        {
          google_user_email: existingUser.google_user_email,
          google_user_name: 'SSO Replace',
          google_user_image_url: 'https://example.com/avatar.png',
          hosted_domain: 'example.com',
          provider: 'workos',
          provider_account_id: 'workos-sso-replace',
        },
        undefined,
        true
      );

      expect(result.success).toBe(true);
      expect(mockSendNewSignInMethodEmail).toHaveBeenCalledTimes(1);
      expect(mockSendNewSignInMethodEmail.mock.calls[0]?.[3]).toEqual({
        kind: 'sso_settled',
        replacedMethodNames: ['GitHub', 'Google'],
      });
      expect(await linkNoticeKeys(existingUser.id)).toHaveLength(1);
      const providers = await db.query.user_auth_provider.findMany({
        where: eq(user_auth_provider.kilo_user_id, existingUser.id),
      });
      expect(providers.map(row => row.provider)).toEqual(['workos']);
    });

    it('preserves existing google_user_image_url on WorkOS relink when incoming image is empty', async () => {
      const existingUser = await insertTestUserAndGoogleAuth({
        google_user_email: 'workos-keep-photo@example.com',
        google_user_image_url: 'https://lh3.googleusercontent.com/a/existing-photo',
      });

      const result = await createOrUpdateUser(
        {
          google_user_email: existingUser.google_user_email,
          google_user_name: 'WorkOS No Photo',
          google_user_image_url: '',
          hosted_domain: 'example.com',
          provider: 'workos',
          provider_account_id: 'workos-no-photo-id',
        },
        undefined,
        true
      );

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.user.google_user_image_url).toBe(
        'https://lh3.googleusercontent.com/a/existing-photo'
      );
      const updatedUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, existingUser.id),
      });
      expect(updatedUser?.google_user_image_url).toBe(
        'https://lh3.googleusercontent.com/a/existing-photo'
      );
    });

    it('updates google_user_image_url on WorkOS relink when incoming image is non-empty', async () => {
      const existingUser = await insertTestUserAndGoogleAuth({
        google_user_email: 'workos-update-photo@example.com',
        google_user_image_url: 'https://lh3.googleusercontent.com/a/old-photo',
      });

      const result = await createOrUpdateUser(
        {
          google_user_email: existingUser.google_user_email,
          google_user_name: 'WorkOS New Photo',
          google_user_image_url: 'https://idp.example.com/avatars/new-photo.png',
          hosted_domain: 'example.com',
          provider: 'workos',
          provider_account_id: 'workos-new-photo-id',
        },
        undefined,
        true
      );

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.user.google_user_image_url).toBe(
        'https://idp.example.com/avatars/new-photo.png'
      );
      const updatedUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, existingUser.id),
      });
      expect(updatedUser?.google_user_image_url).toBe(
        'https://idp.example.com/avatars/new-photo.png'
      );
      expect(updatedUser?.hosted_domain).toBe('example.com');
    });

    it('refuses a blocked user before WorkOS relink without mutating provider rows, pepper, or profile', async () => {
      const existingUser = await insertTestUserAndGoogleAuth({
        google_user_email: 'workos-blocked-relink@example.com',
        google_user_name: '',
        google_user_image_url: 'https://lh3.googleusercontent.com/a/original',
        hosted_domain: null,
        blocked_reason: 'abuse',
      });

      const result = await createOrUpdateUser(
        {
          google_user_email: existingUser.google_user_email,
          google_user_name: 'Blocked Person',
          google_user_image_url: 'https://idp.example.com/avatars/new.png',
          hosted_domain: 'example.com',
          provider: 'workos',
          provider_account_id: 'workos-blocked-stale-id',
        },
        undefined,
        true
      );

      expect(result).toEqual({ success: false, error: 'BLOCKED' });
      const persistedUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, existingUser.id),
      });
      expect(persistedUser?.google_user_name).toBe('');
      expect(persistedUser?.google_user_image_url).toBe(
        'https://lh3.googleusercontent.com/a/original'
      );
      expect(persistedUser?.hosted_domain).toBeNull();
      expect(persistedUser?.web_session_pepper).toBe(existingUser.web_session_pepper);
      const providers = await getUserAuthProviders(existingUser.id);
      expect(providers.map(row => row.provider)).toEqual(['google']);
    });

    it('syncs hosted_domain on first email-settled link through linkAccountToExistingUser', async () => {
      const existingUser = await insertTestUserAndGoogleAuth({
        google_user_email: 'legacy-hosted-domain@example.com',
        hosted_domain: null,
      });

      const result = await linkAccountToExistingUser(existingUser.id, {
        google_user_email: existingUser.google_user_email,
        google_user_name: existingUser.google_user_name,
        google_user_image_url: '',
        hosted_domain: 'example.com',
        provider: 'github',
        provider_account_id: `github-legacy-${existingUser.id}`,
      });

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.user.hosted_domain).toBe('example.com');
      const persistedUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, existingUser.id),
      });
      expect(persistedUser?.hosted_domain).toBe('example.com');
    });

    it('writes no profile fields when the account is erased before the link syncs them', async () => {
      const existingUser = await insertTestUserAndGoogleAuth({
        google_user_email: 'link-erased@example.com',
        google_user_name: '',
        google_user_image_url: 'https://lh3.googleusercontent.com/a/before',
        hosted_domain: null,
      });

      await linkAccountToExistingUser(
        existingUser.id,
        {
          google_user_email: existingUser.google_user_email,
          google_user_name: 'Ada Lovelace',
          google_user_image_url: 'https://avatars.githubusercontent.com/u/1',
          hosted_domain: 'after.example.com',
          provider: 'github',
          provider_account_id: `github-erased-${existingUser.id}`,
        },
        {
          // The profile sync runs after this transaction commits.
          afterLinkInTx: async tx => {
            await tx
              .update(kilocode_users)
              .set({
                blocked_reason: 'soft-deleted at 2026-01-01T00:00:00.000Z',
                google_user_image_url: '',
              })
              .where(eq(kilocode_users.id, existingUser.id));
          },
        }
      );

      const persistedUser = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, existingUser.id),
      });
      expect(persistedUser).toMatchObject({
        google_user_name: '',
        google_user_image_url: '',
        hosted_domain: null,
      });
    });

    it('returns verified SSO authority on existing-user, auto-link, and new-user settlements', async () => {
      const existingDomain = `${randomUUID()}.example.com`;
      const existingEmail = `sso-existing@${existingDomain}`;
      const existingUser = await insertTestUserAndGoogleAuth({
        google_user_email: existingEmail,
        google_user_name: 'SSO Existing',
        hosted_domain: existingDomain,
      });
      const existing = await createOrUpdateUser(
        {
          google_user_email: existingEmail,
          google_user_name: 'SSO Existing',
          google_user_image_url: '',
          hosted_domain: existingDomain,
          provider: 'google',
          provider_account_id: `google-${existingUser.id}`,
        },
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        true,
        undefined,
        { forbidSsoRequiredDomain: true }
      );
      expect(existing.success).toBe(true);
      if (!existing.success) return;
      expect(existing.verifiedSsoAuthority).toEqual({
        status: 'not_required',
        domain: existingDomain,
      });

      const linked = await createOrUpdateUser(
        {
          google_user_email: existingEmail,
          google_user_name: 'SSO Existing',
          google_user_image_url: '',
          hosted_domain: hosted_domain_specials.github,
          provider: 'github',
          provider_account_id: `github-sso-link-${existingUser.id}`,
        },
        undefined,
        true,
        undefined,
        undefined,
        undefined,
        true,
        undefined,
        { forbidSsoRequiredDomain: true }
      );
      expect(linked.success).toBe(true);
      if (!linked.success) return;
      expect(linked.verifiedSsoAuthority).toEqual({
        status: 'not_required',
        domain: existingDomain,
      });

      const withoutForbid = await createOrUpdateUser(
        {
          google_user_email: existingEmail,
          google_user_name: 'SSO Existing',
          google_user_image_url: '',
          hosted_domain: existingDomain,
          provider: 'google',
          provider_account_id: `google-${existingUser.id}`,
        },
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        true,
        undefined,
        {}
      );
      expect(withoutForbid.success).toBe(true);
      if (!withoutForbid.success) return;
      expect(withoutForbid).not.toHaveProperty('verifiedSsoAuthority');

      const newDomain = `${randomUUID()}.example.com`;
      const newEmail = `sso-new@${newDomain}`;
      const createdWithoutForbid = await createOrUpdateUser(
        {
          google_user_email: newEmail,
          google_user_name: 'SSO New',
          google_user_image_url: '',
          hosted_domain: newDomain,
          provider: 'email',
          provider_account_id: newEmail,
        },
        undefined,
        false,
        new Headers({ 'x-forwarded-for': '203.0.113.91' })
      );
      expect(createdWithoutForbid.success).toBe(true);
      if (!createdWithoutForbid.success) return;
      expect(createdWithoutForbid).not.toHaveProperty('verifiedSsoAuthority');

      const created = await createOrUpdateUser(
        {
          google_user_email: `sso-new-forbid@${newDomain}`,
          google_user_name: 'SSO New Forbid',
          google_user_image_url: '',
          hosted_domain: newDomain,
          provider: 'email',
          provider_account_id: `sso-new-forbid@${newDomain}`,
        },
        undefined,
        false,
        new Headers({ 'x-forwarded-for': '203.0.113.91' }),
        undefined,
        undefined,
        false,
        undefined,
        { forbidSsoRequiredDomain: true }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;
      expect(created.verifiedSsoAuthority).toEqual({
        status: 'not_required',
        domain: newDomain,
      });
    });

    it('refuses a non-WorkOS auto-link when the account domain flipped to SSO-required', async () => {
      const domain = `${randomUUID()}.example.com`;
      const email = `sso-autolink@${domain}`;
      const existingUser = await insertTestUserAndGoogleAuth({
        google_user_email: email,
        google_user_name: 'Auto Link',
        hosted_domain: domain,
      });
      const organization = await createTestOrganization(
        `SSO auto-link ${domain}`,
        existingUser.id,
        0
      );
      await db
        .insert(organization_sso_domains)
        .values({ organization_id: organization.id, domain });
      try {
        await expect(
          createOrUpdateUser(
            {
              google_user_email: email,
              google_user_name: 'octo',
              google_user_image_url: '',
              hosted_domain: hosted_domain_specials.github,
              provider: 'github',
              provider_account_id: `github-sso-autolink-${existingUser.id}`,
              display_name: 'octo',
            },
            undefined,
            true,
            undefined,
            undefined,
            undefined,
            false,
            undefined,
            { forbidSsoRequiredDomain: true }
          )
        ).rejects.toBeInstanceOf(SsoRequiredDomainError);

        const providers = await getUserAuthProviders(existingUser.id);
        expect(providers.map(row => row.provider)).toEqual(['google']);
      } finally {
        await db
          .delete(organization_sso_domains)
          .where(eq(organization_sso_domains.organization_id, organization.id));
      }
    });

    it('ignores non-HTTPS incoming image URLs and backfills blank or email-shaped names on WorkOS relink', async () => {
      const existingUser = await insertTestUserAndGoogleAuth({
        google_user_email: 'workos-backfill@example.com',
        google_user_name: 'workos-backfill@example.com',
        google_user_image_url: 'https://lh3.googleusercontent.com/a/good-photo',
      });

      const result = await createOrUpdateUser(
        {
          google_user_email: existingUser.google_user_email,
          google_user_name: '  Greg Jennings  ',
          google_user_image_url: 'http://insecure.example.com/pixel.png',
          hosted_domain: 'example.com',
          provider: 'workos',
          provider_account_id: 'workos-backfill-id',
        },
        undefined,
        true
      );

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.user.google_user_name).toBe('Greg Jennings');
      expect(result.user.google_user_image_url).toBe(
        'https://lh3.googleusercontent.com/a/good-photo'
      );

      // A subsequent interactive WorkOS SSO sign-in syncs an IdP rename when the user has not
      // customized their display name, while still ignoring invalid image URLs.
      const second = await findAndSyncExistingUser({
        google_user_email: existingUser.google_user_email,
        google_user_name: 'Different Name',
        google_user_image_url: 'javascript:alert(1)',
        hosted_domain: 'example.com',
        provider: 'workos',
        provider_account_id: 'workos-backfill-id',
      });
      expect(second?.google_user_name).toBe('Different Name');
      expect(second?.google_user_image_url).toBe('https://lh3.googleusercontent.com/a/good-photo');

      // Once the user edits their display name or uploads a custom avatar, subsequent WorkOS SSO
      // sign-ins preserve both.
      const customAvatarUrl = `https://app.kilo.ai/api/avatars/${randomUUID()}`;
      await db
        .update(kilocode_users)
        .set({
          google_user_name: 'Greg Custom',
          display_name_edited_at: new Date().toISOString(),
          google_user_image_url: customAvatarUrl,
          avatar_edited_at: new Date().toISOString(),
        })
        .where(eq(kilocode_users.id, existingUser.id));

      const third = await findAndSyncExistingUser({
        google_user_email: existingUser.google_user_email,
        google_user_name: 'Another IdP Name',
        google_user_image_url: 'https://lh3.googleusercontent.com/a/new-idp-photo',
        hosted_domain: 'example.com',
        provider: 'workos',
        provider_account_id: 'workos-backfill-id',
      });
      expect(third?.google_user_name).toBe('Greg Custom');
      expect(third?.google_user_image_url).toBe(customAvatarUrl);
    });

    it('backfills blank google_user_name on existing-user sign-in without clobbering real names', async () => {
      const existingUser = await insertTestUserAndGoogleAuth({
        google_user_email: 'blank-name-sync@example.com',
        google_user_name: '   ',
        google_user_image_url: '',
      });

      const synced = await findAndSyncExistingUser({
        google_user_email: existingUser.google_user_email,
        google_user_name: 'Martin Chilvers',
        google_user_image_url: 'https://lh3.googleusercontent.com/a/martin',
        hosted_domain: existingUser.hosted_domain,
        provider: 'google',
        provider_account_id: `google-${existingUser.id}`,
      });

      expect(synced?.google_user_name).toBe('Martin Chilvers');
      expect(synced?.google_user_image_url).toBe('https://lh3.googleusercontent.com/a/martin');
      const fromDb = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, existingUser.id),
      });
      expect(fromDb?.google_user_name).toBe('Martin Chilvers');
      expect(fromDb?.google_user_image_url).toBe('https://lh3.googleusercontent.com/a/martin');
    });

    it('sanitizes non-HTTPS and local image URLs on new-user insert and provider link', async () => {
      const email = `sanitize-new-user-${randomUUID()}@example.com`;
      const created = await createOrUpdateUser(
        {
          google_user_email: email,
          google_user_name: 'Sanitized User',
          google_user_image_url: 'http://insecure.example.com/avatar.png',
          hosted_domain: null,
          provider: 'google',
          provider_account_id: `google-sanitize-${randomUUID()}`,
        },
        undefined,
        false,
        new Headers({ 'x-forwarded-for': '203.0.113.99' })
      );
      expect(created.success).toBe(true);
      if (!created.success) return;
      expect(created.user.google_user_image_url).toBe('');

      const initialProvider = await db.query.user_auth_provider.findFirst({
        where: eq(user_auth_provider.kilo_user_id, created.user.id),
      });
      expect(initialProvider?.avatar_url).toBe('');

      const linkResult = await linkAuthProviderToUser({
        kilo_user_id: created.user.id,
        provider: 'github',
        provider_account_id: `github-sanitize-${randomUUID()}`,
        email,
        avatar_url: 'https://127.0.0.1/internal.png',
        display_name: 'Sanitized User',
        hosted_domain: null,
      });
      expect(linkResult.success).toBe(true);
      const githubProvider = await db.query.user_auth_provider.findFirst({
        where: and(
          eq(user_auth_provider.kilo_user_id, created.user.id),
          eq(user_auth_provider.provider, 'github')
        ),
      });
      expect(githubProvider?.avatar_url).toBe('');
    });

    it('returns deferredSignInEvent when deferSignInAnalytics is true and user is existing', async () => {
      const user = await insertTestUserAndGoogleAuth({
        google_user_email: 'existing-defer@example.com',
        google_user_name: 'Deferred Existing',
        hosted_domain: 'test.com',
      });

      const result = await createOrUpdateUser(
        {
          google_user_email: 'existing-defer@example.com',
          google_user_name: 'Deferred Existing',
          google_user_image_url: 'https://example.com/avatar.png',
          hosted_domain: null,
          provider: 'google',
          provider_account_id: `google-${user.id}`,
        },
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        true
      );

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.deferredSignInEvent).toEqual({
        distinctId: 'existing-defer@example.com',
        event: 'user_signed_in',
        properties: {
          name: 'Deferred Existing',
          hosted_domain: null, // synced from user row by findAndSyncExistingUser
          provider: 'google',
          id: user.id,
        },
      });
      expect(result.user.id).toBe(user.id);
      expect(result.isNew).toBe(false);
    });

    it('skips deferredSignInEvent when deferSignInAnalytics is not passed (backward compat)', async () => {
      const user = await insertTestUserAndGoogleAuth({
        google_user_email: 'no-defer@example.com',
        google_user_name: 'No Defer',
      });

      const result = await createOrUpdateUser(
        {
          google_user_email: 'no-defer@example.com',
          google_user_name: 'No Defer',
          google_user_image_url: 'https://example.com/avatar.png',
          hosted_domain: null,
          provider: 'google',
          provider_account_id: `google-${user.id}`,
        },
        undefined,
        false
      );

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.deferredSignInEvent).toBeUndefined();
    });

    it('returns deferredSignInEvent for auto-linked user when deferSignInAnalytics is true', async () => {
      const existing = await insertTestUser({
        google_user_email: 'autolink-defer@example.com',
        google_user_name: 'Original Name',
        hosted_domain: 'original.com',
      });

      const result = await createOrUpdateUser(
        {
          google_user_email: 'autolink-defer@example.com',
          google_user_name: 'New Name',
          google_user_image_url: 'https://example.com/new.png',
          hosted_domain: 'new.com',
          provider: 'google',
          provider_account_id: 'google-autolink-new',
        },
        undefined,
        true, // autoLinkToExistingUser
        undefined,
        undefined,
        undefined,
        true
      );

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.deferredSignInEvent).toEqual({
        distinctId: 'autolink-defer@example.com',
        event: 'user_signed_in_with_different_id_and_auto_linked',
        properties: {
          existing_name: 'Original Name',
          existing_hosted_domain: 'original.com',
          existing_id: existing.id,
          new_provider: 'google',
          new_provider_account_id: 'google-autolink-new',
          new_name: 'New Name',
          new_email: 'autolink-defer@example.com',
          new_image_url: 'https://example.com/new.png',
          new_hosted_domain: 'new.com',
        },
      });
      expect(result.user.id).toBe(existing.id);
      expect(result.isNew).toBe(false);
    });

    it('links through a lazy email proof only when the address collides', async () => {
      const existing = await insertTestUserAndGoogleAuth({
        google_user_email: 'lazy-proof@example.com',
        google_user_name: 'Lazy Proof',
        hosted_domain: 'example.com',
      });
      const args = {
        google_user_email: 'lazy-proof@example.com',
        google_user_name: 'octo',
        google_user_image_url: '',
        hosted_domain: hosted_domain_specials.github,
        provider: 'github' as const,
        provider_account_id: 'github-lazy-proof',
        display_name: 'octo',
      };

      const refused = await createOrUpdateUser(
        args,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        {
          resolveEmailProof: async () => false,
        }
      );
      expect(refused).toMatchObject({ success: false, error: 'DIFFERENT-OAUTH' });

      const linked = await createOrUpdateUser(
        args,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        {
          resolveEmailProof: async () => true,
        }
      );
      expect(linked.success).toBe(true);
      if (!linked.success) return;
      expect(linked.user.id).toBe(existing.id);
    });

    it('does not ask for an email proof when the account already has that provider type', async () => {
      const existing = await insertTestUserAndGoogleAuth({
        google_user_email: 'lazy-proof-same-provider@example.com',
        google_user_name: 'Same Provider',
        hosted_domain: 'example.com',
      });
      await db.insert(user_auth_provider).values({
        kilo_user_id: existing.id,
        provider: 'github',
        provider_account_id: 'github-same-provider-existing',
        email: 'lazy-proof-same-provider@example.com',
        avatar_url: '',
        hosted_domain: null,
      });
      const resolveEmailProof = jest.fn(async () => true);

      const result = await createOrUpdateUser(
        {
          google_user_email: 'lazy-proof-same-provider@example.com',
          google_user_name: 'octo',
          google_user_image_url: '',
          hosted_domain: hosted_domain_specials.github,
          provider: 'github',
          provider_account_id: 'github-same-provider-other',
          display_name: 'octo',
        },
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        { resolveEmailProof }
      );

      expect(result).toMatchObject({ success: false, error: 'DIFFERENT-OAUTH' });
      expect(resolveEmailProof).not.toHaveBeenCalled();
    });

    it('does not ask for an email proof when no account holds the address', async () => {
      const resolveEmailProof = jest.fn(async () => false);

      const result = await createOrUpdateUser(
        {
          google_user_email: 'lazy-proof-new@example.com',
          google_user_name: 'octo',
          google_user_image_url: '',
          hosted_domain: hosted_domain_specials.github,
          provider: 'github',
          provider_account_id: 'github-lazy-proof-new',
          display_name: 'octo',
        },
        undefined,
        false,
        new Headers({ 'x-forwarded-for': '203.0.113.91' }),
        undefined,
        undefined,
        false,
        undefined,
        { resolveEmailProof }
      );

      expect(result.success).toBe(true);
      expect(resolveEmailProof).not.toHaveBeenCalled();
    });

    it('links a magic-link sign-in to an existing user with a google provider', async () => {
      const existing = await insertTestUserAndGoogleAuth({
        google_user_email: 'link-email@example.com',
        google_user_name: 'Google First',
        hosted_domain: 'example.com',
      });

      const result = await createOrUpdateUser(
        {
          google_user_email: 'link-email@example.com',
          google_user_name: 'Google First',
          google_user_image_url: '',
          hosted_domain: 'example.com',
          provider: 'email',
          provider_account_id: 'link-email@example.com',
        },
        undefined,
        true
      );

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.user.id).toBe(existing.id);
      expect(result.isNew).toBe(false);

      const providerRows = await db
        .select()
        .from(user_auth_provider)
        .where(eq(user_auth_provider.kilo_user_id, existing.id));
      expect(providerRows).toHaveLength(2);
      expect(providerRows.some(row => row.provider === 'email')).toBe(true);
    });

    it('links a google sign-in to an existing magic-link user', async () => {
      const existing = await insertTestUser({
        google_user_email: 'link-google@example.com',
        google_user_name: 'Email First',
      });
      await db.insert(user_auth_provider).values({
        kilo_user_id: existing.id,
        provider: 'email',
        provider_account_id: 'link-google@example.com',
        email: 'link-google@example.com',
        avatar_url: '',
        display_name: null,
        hosted_domain: 'example.com',
      });

      const result = await createOrUpdateUser(
        {
          google_user_email: 'link-google@example.com',
          google_user_name: 'Email First',
          google_user_image_url: 'https://example.com/avatar.png',
          hosted_domain: 'example.com',
          provider: 'google',
          provider_account_id: 'google-link-new',
        },
        undefined,
        true
      );

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.user.id).toBe(existing.id);
      expect(result.isNew).toBe(false);

      const providerRows = await db
        .select()
        .from(user_auth_provider)
        .where(eq(user_auth_provider.kilo_user_id, existing.id));
      expect(providerRows).toHaveLength(2);
      expect(
        providerRows.some(
          row => row.provider === 'google' && row.provider_account_id === 'google-link-new'
        )
      ).toBe(true);
    });

    it('refuses to auto-link when the credential does not prove the email', async () => {
      const existing = await insertTestUserAndGoogleAuth({
        google_user_email: 'no-proof@example.com',
        google_user_name: 'No Proof',
        hosted_domain: 'example.com',
      });

      const result = await createOrUpdateUser(
        {
          google_user_email: 'no-proof@example.com',
          google_user_name: 'No Proof',
          google_user_image_url: 'https://example.com/avatar.png',
          hosted_domain: '@@github@@',
          provider: 'github',
          provider_account_id: 'github-no-proof',
        },
        undefined,
        false
      );

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error).toBe('DIFFERENT-OAUTH');
      expect(result).toMatchObject({
        targetUserId: existing.id,
        accountHasVerifiedPrimaryAddress: true,
        providerAlreadyPresent: false,
      });

      const providerRows = await db
        .select()
        .from(user_auth_provider)
        .where(eq(user_auth_provider.kilo_user_id, existing.id));
      expect(providerRows).toHaveLength(1);
    });

    it('refuses a same-provider different-account sign-in even with proof', async () => {
      await insertTestUserAndGoogleAuth({
        google_user_email: 'same-provider@example.com',
        google_user_name: 'Same Provider',
        hosted_domain: 'example.com',
      });

      const result = await createOrUpdateUser(
        {
          google_user_email: 'same-provider@example.com',
          google_user_name: 'Same Provider',
          google_user_image_url: 'https://example.com/avatar.png',
          hosted_domain: 'example.com',
          provider: 'google',
          provider_account_id: 'google-other-sub',
        },
        undefined,
        true
      );

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error).toBe('DIFFERENT-OAUTH');
      expect(result).toMatchObject({ providerAlreadyPresent: true });
    });

    it('keeps the dev-only upgrade path: any provider links to a user whose only provider is fake-login', async () => {
      const existing = await insertTestUser({
        google_user_email: 'fake-upgrade@example.com',
        google_user_name: 'Fake Upgrade',
      });
      await db.insert(user_auth_provider).values({
        kilo_user_id: existing.id,
        provider: 'fake-login',
        provider_account_id: 'fake-fake-upgrade@example.com',
        email: 'fake-upgrade@example.com',
        avatar_url: '',
        display_name: null,
        hosted_domain: '@@fake@@',
      });

      const result = await createOrUpdateUser(
        {
          google_user_email: 'fake-upgrade@example.com',
          google_user_name: 'Fake Upgrade',
          google_user_image_url: 'https://example.com/avatar.png',
          hosted_domain: '@@github@@',
          provider: 'github',
          provider_account_id: 'github-fake-upgrade',
        },
        undefined,
        false
      );

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.user.id).toBe(existing.id);

      const providerRows = await db
        .select()
        .from(user_auth_provider)
        .where(eq(user_auth_provider.kilo_user_id, existing.id));
      expect(providerRows).toHaveLength(2);
      expect(providerRows.some(row => row.provider === 'github')).toBe(true);
    });

    async function insertUserWithProviders(
      primaryEmail: string,
      providers: Array<{ provider: AuthProviderId; email: string; hosted_domain?: string | null }>
    ) {
      const user = await insertTestUser({
        google_user_email: primaryEmail,
        google_user_name: 'Existing Account',
      });
      if (providers.length > 0) {
        await db.insert(user_auth_provider).values(
          providers.map(({ provider, email, hosted_domain = 'example.com' }) => ({
            kilo_user_id: user.id,
            provider,
            provider_account_id: `${provider}-${email}`,
            email,
            avatar_url: '',
            display_name: null,
            hosted_domain,
          }))
        );
      }
      return user;
    }

    async function providerTypesFor(userId: string) {
      const rows = await db
        .select({ provider: user_auth_provider.provider })
        .from(user_auth_provider)
        .where(eq(user_auth_provider.kilo_user_id, userId));
      return rows.map(row => row.provider).sort();
    }

    function magicLinkSignIn(email: string, newAccountOnly = false) {
      return createOrUpdateUser(
        {
          google_user_email: email,
          google_user_name: 'Magic Link',
          google_user_image_url: '',
          hosted_domain: 'example.com',
          provider: 'email',
          provider_account_id: email,
        },
        undefined,
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        newAccountOnly ? { newAccountOnly: true } : undefined
      );
    }

    it('auto-links when a verified method holds the primary address', async () => {
      const existing = await insertUserWithProviders('primary-match@example.com', [
        { provider: 'google', email: 'primary-match@example.com' },
      ]);

      const result = await magicLinkSignIn('primary-match@example.com');

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.user.id).toBe(existing.id);
      await expect(providerTypesFor(existing.id)).resolves.toEqual(['email', 'google']);
    });

    it('projects only identity for a legacy mixed-case normalized-email match', async () => {
      const email = 'Legacy-Existence@example.com';
      const existing = await insertUserWithProviders(email, []);
      await db
        .update(kilocode_users)
        .set({ normalized_email: null })
        .where(eq(kilocode_users.id, existing.id));

      await expect(
        findUserIdentityByNormalizedEmail('legacy-existence@example.com')
      ).resolves.toEqual({ id: existing.id, google_user_email: email });
    });

    it('refuses a conflicting signup at the fresh pre-Bouncer fence without creating a Stripe customer', async () => {
      const email = 'signup-conflict-after-preflight@example.com';
      const existing = await insertUserWithProviders(email, [{ provider: 'google', email }]);
      const result = await createOrUpdateUser(
        {
          google_user_email: email,
          google_user_name: 'Magic Link',
          google_user_image_url: '',
          hosted_domain: 'example.com',
          provider: 'email',
          provider_account_id: email,
        },
        undefined,
        false,
        new Headers({ 'x-forwarded-for': '203.0.113.91' }),
        undefined,
        undefined,
        undefined,
        undefined,
        { newAccountOnly: true }
      );
      expect(result).toEqual({ success: false, error: 'EMAIL-ALREADY-USED' });
      expect(createStripeCustomer).not.toHaveBeenCalled();
      expect(deleteStripeCustomer).not.toHaveBeenCalled();
      await expect(providerTypesFor(existing.id)).resolves.toEqual(['google']);
    });

    it('never attaches a verified mailbox proof to an existing account during signup', async () => {
      const email = 'signup-existing-mailbox@example.com';
      const existing = await insertUserWithProviders(email, [{ provider: 'google', email }]);
      await expect(magicLinkSignIn(email, true)).resolves.toEqual({
        success: false,
        error: 'EMAIL-ALREADY-USED',
      });
      await expect(providerTypesFor(existing.id)).resolves.toEqual(['google']);
    });

    it('refuses auto-link when a consumer Google method holds a non-Gmail primary address', async () => {
      const email = 'consumer-google@example.com';
      const existing = await insertUserWithProviders(email, [
        { provider: 'google', email, hosted_domain: '@@personal@@' },
      ]);

      const result = await magicLinkSignIn(email);

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error).toBe('DIFFERENT-OAUTH');
      await expect(providerTypesFor(existing.id)).resolves.toEqual(['google']);
    });

    it('refuses auto-link when the verified method holds a different address', async () => {
      const existing = await insertUserWithProviders('primary-a@example.com', [
        { provider: 'github', email: 'primary-a@example.com' },
        { provider: 'google', email: 'linked-b@example.com' },
      ]);
      mockCapture.mockClear();

      const result = await magicLinkSignIn('primary-a@example.com');

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error).toBe('DIFFERENT-OAUTH');
      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          distinctId: 'primary-a@example.com',
          event: 'auto_link_skipped_unverified_primary_address',
          properties: {
            existing_provider_count: 2,
            existing_providers: expect.arrayContaining(['github', 'google']),
            new_provider: 'email',
          },
        })
      );
      await expect(providerTypesFor(existing.id)).resolves.toEqual(['github', 'google']);
    });

    it('refuses auto-link when the account holds no verified method', async () => {
      const existing = await insertUserWithProviders('github-only@example.com', [
        { provider: 'github', email: 'github-only@example.com' },
      ]);

      const result = await createOrUpdateUser(
        {
          google_user_email: 'github-only@example.com',
          google_user_name: 'Google Later',
          google_user_image_url: 'https://example.com/avatar.png',
          hosted_domain: 'example.com',
          provider: 'google',
          provider_account_id: 'google-new',
        },
        undefined,
        true
      );

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error).toBe('DIFFERENT-OAUTH');
      await expect(providerTypesFor(existing.id)).resolves.toEqual(['github']);
    });

    it('matches the primary address regardless of case', async () => {
      const existing = await insertUserWithProviders('case.match@example.com', [
        { provider: 'anaconda', email: 'Case.Match@Example.COM' },
      ]);

      const result = await magicLinkSignIn('case.match@example.com');

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.user.id).toBe(existing.id);
    });

    it.each([
      ['a plus alias of the primary address', 'alias+tag@example.com', 'alias@example.com'],
      [
        'a Gmail dot variant of the primary address',
        'dot.variant@gmail.com',
        'dotvariant@gmail.com',
      ],
    ])(
      'refuses auto-link when the verified method holds %s',
      async (_label, rowEmail, primaryEmail) => {
        const existing = await insertUserWithProviders(primaryEmail, [
          { provider: 'google', email: rowEmail },
        ]);

        const result = await magicLinkSignIn(primaryEmail);

        expect(result.success).toBe(false);
        if (result.success) return;
        expect(result.error).toBe('DIFFERENT-OAUTH');
        await expect(providerTypesFor(existing.id)).resolves.toEqual(['google']);
      }
    );

    it.each(['apple', 'workos'] as const)(
      'does not count a %s method at the primary address as verified',
      async provider => {
        const primaryEmail = `${provider}-primary@example.com`;
        const existing = await insertUserWithProviders(primaryEmail, [
          { provider, email: primaryEmail },
        ]);

        const result = await magicLinkSignIn(primaryEmail);

        expect(result.success).toBe(false);
        if (result.success) return;
        expect(result.error).toBe('DIFFERENT-OAUTH');
        await expect(providerTypesFor(existing.id)).resolves.toEqual([provider]);
      }
    );

    it('keeps auto-link for an account with no provider rows', async () => {
      const existing = await insertUserWithProviders('rowless-primary@example.com', []);

      const result = await magicLinkSignIn('rowless-primary@example.com');

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.user.id).toBe(existing.id);
      await expect(providerTypesFor(existing.id)).resolves.toEqual(['email']);
    });

    it('does not attribute a same-provider refusal to the primary-address requirement', async () => {
      await insertUserWithProviders('same-provider-event@example.com', [
        { provider: 'github', email: 'same-provider-event@example.com' },
      ]);
      mockCapture.mockClear();

      const result = await createOrUpdateUser(
        {
          google_user_email: 'same-provider-event@example.com',
          google_user_name: 'Same Provider Event',
          google_user_image_url: 'https://example.com/avatar.png',
          hosted_domain: hosted_domain_specials.github,
          provider: 'github',
          provider_account_id: 'github-same-provider-new',
        },
        undefined,
        true
      );

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error).toBe('DIFFERENT-OAUTH');
      expect(mockCapture).not.toHaveBeenCalledWith(
        expect.objectContaining({ event: 'auto_link_skipped_unverified_primary_address' })
      );
    });

    it('keeps WorkOS SSO settlement unchanged', async () => {
      const existing = await insertTestUser({
        google_user_email: 'workos-other-method@example.com',
        google_user_name: 'WorkOS Other Method',
      });
      await db.insert(user_auth_provider).values({
        kilo_user_id: existing.id,
        provider: 'github',
        provider_account_id: 'github-workos-other-method',
        email: 'workos-other-method@example.com',
        avatar_url: '',
        display_name: null,
        hosted_domain: hosted_domain_specials.github,
      });

      const result = await createOrUpdateUser(
        {
          google_user_email: 'workos-other-method@example.com',
          google_user_name: 'WorkOS Later',
          google_user_image_url: 'https://example.com/avatar.png',
          hosted_domain: 'example.com',
          provider: 'workos',
          provider_account_id: 'workos-other-method',
        },
        undefined,
        true
      );

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.user.id).toBe(existing.id);

      const providerRows = await db
        .select()
        .from(user_auth_provider)
        .where(eq(user_auth_provider.kilo_user_id, existing.id));
      expect(providerRows).toHaveLength(1);
      expect(providerRows[0]?.provider).toBe('workos');
      expect(providerRows[0]?.provider_account_id).toBe('workos-other-method');
    });
  });

  describe('anonymizeCloudUserData', () => {
    const userId = 'oauth/google/Legacy.User';
    const deletedEmail = `deleted+${userId}@deleted.invalid`;

    it('erases closed-turn attribution only for the deleted account', async () => {
      const user = await insertTestUser();
      const other = await insertTestUser();
      // The same session id under both accounts: only the deleted account's rows go.
      const sessionId = `ses_closed_turn_delete_${crypto.randomUUID()}`;
      for (const owner of [user, other]) {
        await db
          .insert(cli_sessions_v2)
          .values({ session_id: sessionId, kilo_user_id: owner.id, created_on_platform: 'cli' });
        await db.insert(session_closed_turns).values({
          session_id: sessionId,
          kilo_user_id: owner.id,
          turn_message_id: 'msg_start',
          closed_at: new Date().toISOString(),
          reason: 'completed',
          requested_model: { providerID: 'kilo', modelID: 'kilo-auto/free' },
          auto: true,
          continuation_message_ids: ['msg_compaction'],
        });
      }
      await db.transaction(tx => anonymizeCloudUserData(tx, user.id));
      expect(
        await db
          .select({ user: session_closed_turns.kilo_user_id })
          .from(session_closed_turns)
          .where(inArray(session_closed_turns.kilo_user_id, [user.id, other.id]))
      ).toEqual([{ user: other.id }]);
    });

    it('keeps pending session erases and purges only this account’s ledger after cleanup', async () => {
      const user = await insertTestUser();
      const other = await insertTestUser();
      const id = crypto.randomUUID();
      await db.insert(cli_session_retirements).values(
        [user, other].map(owner => ({
          kilo_user_id: owner.id,
          session_id: id,
          erase_root_session_id: id,
          erase_after: owner.id === user.id ? new Date().toISOString() : null,
        }))
      );

      await expect(db.transaction(tx => anonymizeCloudUserData(tx, user.id))).rejects.toThrow(
        SoftDeletePreconditionError
      );
      expect(
        await db
          .select()
          .from(cli_session_retirements)
          .where(eq(cli_session_retirements.session_id, id))
      ).toHaveLength(2);
      await db
        .update(cli_session_retirements)
        .set({ erase_after: null })
        .where(eq(cli_session_retirements.kilo_user_id, user.id));
      await db.transaction(tx => anonymizeCloudUserData(tx, user.id));
      expect(
        await db
          .select({ owner: cli_session_retirements.kilo_user_id })
          .from(cli_session_retirements)
          .where(eq(cli_session_retirements.session_id, id))
      ).toEqual([{ owner: other.id }]);
    });

    it('replaces queued authority PII with a terminal deletion event', async () => {
      const flags = jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
      });
      const user = await insertTestUser();
      try {
        await withWebAuthorityWriter(tx =>
          enqueueUserAuthority(
            tx,
            user.id,
            primaryEmailAuthorityEvent(user.google_user_email, `user:${user.id}`)
          )
        );
        await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, user.id));
        const events = await db
          .select()
          .from(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, user.id));
        expect(events).toEqual([
          expect.objectContaining({
            kind: 'revoke',
            body: { actor: 'system:account-deletion', reason: 'account_deleted' },
          }),
        ]);
      } finally {
        flags.restore();
        await db
          .delete(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, user.id));
        await db
          .delete(uts_web_authority_versions)
          .where(eq(uts_web_authority_versions.subject, user.id));
      }
    });

    it('waits for an in-flight GitHub identity writer before it locks the user', async () => {
      const user = await insertTestUser();
      let release: () => void = () => {};
      const held = new Promise<void>(resolve => {
        release = resolve;
      });
      let acquired: () => void = () => {};
      const locked = new Promise<void>(resolve => {
        acquired = resolve;
      });
      const writer = db.transaction(async tx => {
        await lockGitHubIdentity(tx, user.id, { authorizationId: null, credentialVersion: null });
        acquired();
        await held;
      });
      await locked;
      try {
        await expect(
          db.transaction(async tx => {
            await tx.execute(sql`SET LOCAL lock_timeout = '200ms'`);
            await anonymizeCloudUserData(tx, user.id);
          })
        ).rejects.toMatchObject({ cause: expect.objectContaining({ code: '55P03' }) });
      } finally {
        release();
        await writer;
      }
    });

    it('clears the Anthropic user profile id', async () => {
      const user = await insertTestUser({ anthropic_user_profile_id: 'uprof_test_soft_delete' });

      await db.transaction(tx => anonymizeCloudUserData(tx, user.id));

      expect(await findUserById(user.id)).toMatchObject({ anthropic_user_profile_id: null });
    });

    it.each([null, deletedEmail, 'deleted@deleted.invalid'])(
      'preserves deletion history and scrubs new PII on replay with normalized_email %p',
      async normalizedEmail => {
        const blockedReason = 'soft-deleted at 2026-08-11T01:16:12.945+02:00';
        const user = await insertTestUser({
          id: userId,
          google_user_email: deletedEmail,
          normalized_email: normalizedEmail,
          blocked_reason: blockedReason,
          google_user_name: 'Reintroduced Name',
          signup_ip: '203.0.113.10',
        });
        const [paymentMethod] = await db
          .insert(payment_methods)
          .values({
            ...createTestPaymentMethod(user.id),
            deleted_at: '2026-08-10 01:16:12.945+00',
            name: 'Reintroduced Name',
            address_city: 'NYC',
            http_x_forwarded_for: '203.0.113.10',
          })
          .returning();
        await db.insert(user_auth_provider).values({
          kilo_user_id: user.id,
          provider: 'google',
          provider_account_id: `google-${user.id}`,
          email: 'reintroduced@example.com',
          avatar_url: 'https://example.com/avatar.png',
        });
        await db.insert(enrichment_data).values({
          user_id: user.id,
          github_enrichment_data: { login: 'reintroduced-user', email: 'reintroduced@example.com' },
        });
        await db.insert(analytics_event_outbox).values({
          event_uuid: randomUUID(),
          event_name: 'session_create_settled',
          distinct_id: user.id,
          properties: { email: 'reintroduced@example.com' },
        });
        await db.insert(passkey_credentials).values({
          kilo_user_id: user.id,
          credential_id: `credential-${randomUUID()}`,
          public_key: 'public-key',
          name: 'Reintroduced Device',
        });
        await db.insert(passkey_challenges).values({
          id: randomUUID(),
          challenge: `challenge-${randomUUID()}`,
          kind: 'authentication',
          kilo_user_id: user.id,
          expires_at: new Date().toISOString(),
        });
        await db.insert(passkey_sign_in_tickets).values({
          ticket_hash: `ticket-${randomUUID()}`,
          kilo_user_id: user.id,
          expires_at: new Date().toISOString(),
        });
        const [stepUpCredential] = await db
          .insert(passkey_credentials)
          .values({
            kilo_user_id: user.id,
            credential_id: `step-up-credential-${randomUUID()}`,
            public_key: 'public-key',
          })
          .returning();
        await db.insert(session_step_up_challenges).values({
          id: randomUUID(),
          challenge: `challenge-${randomUUID()}`,
          kilo_user_id: user.id,
          session_id_hash: hashWebSessionId('deleted-session'),
          purpose: 'session',
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        });
        await db.insert(session_step_up_proofs).values({
          kilo_user_id: user.id,
          session_id_hash: hashWebSessionId('deleted-session'),
          method: 'webauthn_uv',
          passkey_credential_id: stepUpCredential!.id,
          purpose: 'session',
          verified_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        });

        await db.transaction(tx => anonymizeCloudUserData(tx, user.id));

        expect(await findUserById(user.id)).toMatchObject({
          google_user_email: deletedEmail,
          normalized_email: null,
          blocked_reason: blockedReason,
          google_user_name: 'Deleted User',
          google_user_image_url: '',
          signup_ip: null,
        });
        expect(
          await db.select().from(payment_methods).where(eq(payment_methods.user_id, user.id))
        ).toEqual([
          expect.objectContaining({
            id: paymentMethod.id,
            deleted_at: paymentMethod.deleted_at,
            name: null,
            address_city: null,
            http_x_forwarded_for: null,
            stripe_fingerprint: paymentMethod.stripe_fingerprint,
          }),
        ]);
        expect(
          await db
            .select()
            .from(user_auth_provider)
            .where(eq(user_auth_provider.kilo_user_id, user.id))
        ).toHaveLength(0);
        expect(
          await db.select().from(enrichment_data).where(eq(enrichment_data.user_id, user.id))
        ).toHaveLength(0);
        expect(
          await db
            .select()
            .from(analytics_event_outbox)
            .where(eq(analytics_event_outbox.distinct_id, user.id))
        ).toHaveLength(0);
        expect(
          await db
            .select()
            .from(passkey_credentials)
            .where(eq(passkey_credentials.kilo_user_id, user.id))
        ).toHaveLength(0);
        expect(
          await db
            .select()
            .from(session_step_up_challenges)
            .where(eq(session_step_up_challenges.kilo_user_id, user.id))
        ).toHaveLength(0);
        expect(
          await db
            .select()
            .from(session_step_up_proofs)
            .where(eq(session_step_up_proofs.kilo_user_id, user.id))
        ).toHaveLength(0);
        expect(
          await db
            .select()
            .from(passkey_challenges)
            .where(
              and(
                eq(passkey_challenges.kilo_user_id, user.id),
                isNull(passkey_challenges.consumed_at)
              )
            )
        ).toHaveLength(0);
        expect(
          await db
            .select()
            .from(passkey_sign_in_tickets)
            .where(eq(passkey_sign_in_tickets.kilo_user_id, user.id))
        ).toHaveLength(0);
        expect(await db.select().from(deleted_user_email_tombstones)).toEqual([]);
      }
    );

    it('removes the ChatGPT connection rows for the deleted user', async () => {
      const user = await insertTestUser({
        google_user_email: `chatgpt-cleanup-${randomUUID()}@example.com`,
      });
      const organization = await createTestOrganization(
        `ChatGPT cleanup ${randomUUID()}`,
        user.id,
        0
      );
      await db.insert(openai_chatgpt_connections).values([
        {
          kilo_user_id: user.id,
          organization_id: null,
          ...chatGptConnectionColumns('token'),
          created_by: user.id,
        },
        {
          kilo_user_id: user.id,
          organization_id: organization.id,
          ...chatGptConnectionColumns('token'),
          created_by: user.id,
        },
      ]);

      await db.transaction(tx => anonymizeCloudUserData(tx, user.id));

      expect(
        await db
          .select()
          .from(openai_chatgpt_connections)
          .where(eq(openai_chatgpt_connections.kilo_user_id, user.id))
      ).toHaveLength(0);
    });

    it.each([
      ['a UUID account id', randomUUID()],
      ['a legacy non-UUID account id', `oauth/google/Legacy.CodeIndex.${randomUUID()}`],
    ])(
      'purges the personal code-index vectors and manifest for %s without touching organizations',
      async (_label, accountId) => {
        const user = await insertTestUser({
          id: accountId,
          google_user_email: `code-index-delete-${randomUUID()}@example.com`,
        });
        const other = await insertTestUser({
          google_user_email: `code-index-other-${randomUUID()}@example.com`,
        });
        const organization = await createTestOrganization(
          `Code index delete ${randomUUID()}`,
          user.id,
          0
        );
        const personalIndexId = getUserUUID(user);
        const otherPersonalIndexId = getUserUUID(other);
        await db.insert(code_indexing_manifest).values([
          {
            organization_id: personalIndexId,
            kilo_user_id: user.id,
            project_id: 'acme/personal',
            git_branch: 'main',
            file_hash: randomUUID(),
            file_path: 'src/secret-personal.ts',
            chunk_count: 2,
          },
          {
            // Legacy personal rows keyed only by the derived index id.
            organization_id: personalIndexId,
            kilo_user_id: null,
            project_id: 'acme/personal',
            git_branch: 'main',
            file_hash: randomUUID(),
            file_path: 'src/secret-legacy.ts',
            chunk_count: 1,
          },
          {
            organization_id: organization.id,
            kilo_user_id: null,
            project_id: 'acme/org',
            git_branch: 'main',
            file_hash: randomUUID(),
            file_path: 'src/org-owned.ts',
            chunk_count: 4,
          },
          {
            organization_id: otherPersonalIndexId,
            kilo_user_id: other.id,
            project_id: 'acme/other',
            git_branch: 'main',
            file_hash: randomUUID(),
            file_path: 'src/other.ts',
            chunk_count: 1,
          },
        ]);
        await db.insert(code_indexing_search).values({
          organization_id: personalIndexId,
          kilo_user_id: user.id,
          query: 'canary search query',
          project_id: 'acme/personal',
          metadata: { canary: true },
        });

        await db.transaction(tx => anonymizeCloudUserData(tx, user.id));

        expect(mockDeleteOrganizationIndex.mock.calls).toEqual([[personalIndexId]]);
        expect(
          await db
            .select({ organizationId: code_indexing_manifest.organization_id })
            .from(code_indexing_manifest)
            .where(
              inArray(code_indexing_manifest.organization_id, [
                personalIndexId,
                otherPersonalIndexId,
                organization.id,
              ])
            )
        ).toEqual(
          expect.arrayContaining([
            { organizationId: organization.id },
            { organizationId: otherPersonalIndexId },
          ])
        );
        expect(
          await db
            .select()
            .from(code_indexing_manifest)
            .where(eq(code_indexing_manifest.organization_id, personalIndexId))
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(code_indexing_search)
            .where(eq(code_indexing_search.organization_id, personalIndexId))
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(code_indexing_manifest)
            .where(eq(code_indexing_manifest.organization_id, organization.id))
        ).toHaveLength(1);
        expect(
          await db
            .select()
            .from(code_indexing_manifest)
            .where(eq(code_indexing_manifest.organization_id, otherPersonalIndexId))
        ).toHaveLength(1);
      }
    );

    it('does not require vector storage when an account has no personal code-index metadata', async () => {
      const user = await insertTestUser({
        google_user_email: `no-code-index-${randomUUID()}@example.com`,
      });

      await db.transaction(tx => anonymizeCloudUserData(tx, user.id));

      expect(mockDeleteOrganizationIndex).not.toHaveBeenCalled();
    });

    it('rolls back and retries when personal vector purge fails', async () => {
      const user = await insertTestUser({
        google_user_email: `code-index-retry-${randomUUID()}@example.com`,
      });
      const personalIndexId = getUserUUID(user);
      await db.insert(code_indexing_manifest).values({
        organization_id: personalIndexId,
        kilo_user_id: user.id,
        project_id: 'acme/retry',
        git_branch: 'main',
        file_hash: randomUUID(),
        file_path: 'src/retry.ts',
        chunk_count: 1,
      });
      mockDeleteOrganizationIndex
        .mockRejectedValueOnce(new Error('vector storage unavailable'))
        .mockResolvedValueOnce(undefined);

      await expect(db.transaction(tx => anonymizeCloudUserData(tx, user.id))).rejects.toThrow(
        'vector storage unavailable'
      );

      expect(await findUserById(user.id)).toBeDefined();
      expect(
        await db
          .select()
          .from(code_indexing_manifest)
          .where(eq(code_indexing_manifest.organization_id, personalIndexId))
      ).toHaveLength(1);

      await db.transaction(tx => anonymizeCloudUserData(tx, user.id));

      expect(mockDeleteOrganizationIndex.mock.calls).toEqual([
        [personalIndexId],
        [personalIndexId],
      ]);
      expect(
        await db
          .select()
          .from(code_indexing_manifest)
          .where(eq(code_indexing_manifest.organization_id, personalIndexId))
      ).toEqual([]);
    });

    it("removes the deleted user's own Claude billing connections and keeps the organization's one", async () => {
      const user = await insertTestUser({
        google_user_email: `claude-billing-cleanup-${randomUUID()}@example.com`,
      });
      const organization = await createTestOrganization(
        `Claude billing cleanup ${randomUUID()}`,
        user.id,
        0
      );
      await db.insert(claude_billing_connections).values([
        { kilo_user_id: user.id, user_profile_id: `uprof_${randomUUID()}`, created_by: user.id },
        {
          kilo_user_id: user.id,
          organization_id: organization.id,
          user_profile_id: `uprof_${randomUUID()}`,
          created_by: user.id,
        },
        {
          kilo_user_id: null,
          organization_id: organization.id,
          user_profile_id: `uprof_${randomUUID()}`,
          created_by: user.id,
        },
      ]);

      await db.transaction(tx => anonymizeCloudUserData(tx, user.id));

      expect(
        await db
          .select()
          .from(claude_billing_connections)
          .where(eq(claude_billing_connections.kilo_user_id, user.id))
      ).toHaveLength(0);
      const organizationRows = await db
        .select()
        .from(claude_billing_connections)
        .where(eq(claude_billing_connections.organization_id, organization.id));
      expect(organizationRows).toHaveLength(1);
      expect(organizationRows[0]?.kilo_user_id).toBeNull();
    });

    it("promotes a deleted user's personal payer when the organization still uses it", async () => {
      const user = await insertTestUser({
        google_user_email: `claude-billing-shared-cleanup-${randomUUID()}@example.com`,
      });
      const organization = await createTestOrganization(
        `Claude billing shared cleanup ${randomUUID()}`,
        user.id,
        0
      );
      const [payer] = await db
        .insert(claude_billing_connections)
        .values({
          kilo_user_id: user.id,
          user_profile_id: `uprof_${randomUUID()}`,
          connection_id: 'ocon_shared_personal',
          status: 'connected',
          connected_at: new Date().toISOString(),
          created_by: user.id,
        })
        .returning();
      if (!payer) throw new Error('Missing payer fixture');
      await shareClaudeBillingConnection(
        { kind: 'personal', kiloUserId: user.id },
        { kind: 'organization', organizationId: organization.id },
        user.id
      );

      await db.transaction(tx => anonymizeCloudUserData(tx, user.id));

      expect(
        await db
          .select()
          .from(claude_billing_connection_grants)
          .where(eq(claude_billing_connection_grants.kilo_user_id, user.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(claude_billing_connections)
          .where(eq(claude_billing_connections.kilo_user_id, user.id))
      ).toHaveLength(0);
      const organizationRows = await db
        .select()
        .from(claude_billing_connections)
        .where(eq(claude_billing_connections.organization_id, organization.id));
      expect(organizationRows).toEqual([
        expect.objectContaining({
          id: payer.id,
          kilo_user_id: null,
          organization_id: organization.id,
          status: 'connected',
        }),
      ]);
    });

    it("keeps the organization's shared-services row when the connector is deleted", async () => {
      const connector = await insertTestUser({
        google_user_email: `chatgpt-shared-cleanup-${randomUUID()}@example.com`,
      });
      const organization = await createTestOrganization(
        `ChatGPT shared cleanup ${randomUUID()}`,
        connector.id,
        0
      );
      await db.insert(openai_chatgpt_connections).values({
        kilo_user_id: connector.id,
        organization_id: organization.id,
        is_shared_services: true,
        ...chatGptConnectionColumns('token'),
        created_by: connector.id,
      });

      await db.transaction(tx => anonymizeCloudUserData(tx, connector.id));

      // The organization's connection belongs to the organization, so the
      // deletion keeps it: only the reference to the deleted connector is
      // cleared, and `created_by` keeps the record of who connected it.
      const rows = await db
        .select()
        .from(openai_chatgpt_connections)
        .where(
          and(
            eq(openai_chatgpt_connections.organization_id, organization.id),
            eq(openai_chatgpt_connections.is_shared_services, true)
          )
        );
      expect(rows).toHaveLength(1);
      expect(rows[0].kilo_user_id).toBeNull();
      expect(rows[0].created_by).toBe(connector.id);
    });

    it('detaches deleted personal profiles while retaining organization webhooks and unrelated profile references', async () => {
      const user = await insertTestUser({
        google_user_email: `webhook-profile-delete-${randomUUID()}@example.com`,
      });
      const owner = await insertTestUser({
        google_user_email: `webhook-profile-owner-${randomUUID()}@example.com`,
      });
      const organization = await createTestOrganization(
        `Webhook profile cleanup ${randomUUID()}`,
        owner.id,
        0
      );
      await db
        .insert(organization_memberships)
        .values({ organization_id: organization.id, kilo_user_id: user.id, role: 'member' });
      const [deletedProfile, otherProfile, organizationProfile] = await db
        .insert(agent_environment_profiles)
        .values([
          { owned_by_user_id: user.id, name: 'Deleted personal profile' },
          { owned_by_user_id: owner.id, name: 'Other personal profile' },
          { owned_by_organization_id: organization.id, name: 'Organization profile' },
        ])
        .returning();
      const [creatorTrigger, otherCreatorTrigger, botTrigger, personalTrigger] = await db
        .insert(cloud_agent_webhook_triggers)
        .values([
          {
            trigger_id: 'deleted-creator-profile',
            organization_id: organization.id,
            github_repo: 'owner/repo',
            profile_id: deletedProfile.id,
          },
          {
            trigger_id: 'other-creator-profile',
            organization_id: organization.id,
            github_repo: 'owner/repo',
            profile_id: otherProfile.id,
          },
          {
            trigger_id: 'organization-profile',
            organization_id: organization.id,
            github_repo: 'owner/repo',
            profile_id: organizationProfile.id,
          },
          {
            trigger_id: 'deleted-personal-trigger',
            user_id: user.id,
            github_repo: 'owner/repo',
            profile_id: deletedProfile.id,
          },
        ])
        .returning();

      await db.transaction(tx => anonymizeCloudUserData(tx, user.id));

      expect(
        await db
          .select({
            id: cloud_agent_webhook_triggers.id,
            profileId: cloud_agent_webhook_triggers.profile_id,
          })
          .from(cloud_agent_webhook_triggers)
          .where(eq(cloud_agent_webhook_triggers.organization_id, organization.id))
      ).toEqual(
        expect.arrayContaining([
          { id: creatorTrigger.id, profileId: null },
          { id: otherCreatorTrigger.id, profileId: otherProfile.id },
          { id: botTrigger.id, profileId: organizationProfile.id },
        ])
      );
      expect(
        await db
          .select()
          .from(cloud_agent_webhook_triggers)
          .where(eq(cloud_agent_webhook_triggers.id, personalTrigger.id))
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(agent_environment_profiles)
          .where(eq(agent_environment_profiles.id, deletedProfile.id))
      ).toEqual([]);
      expect(
        await db
          .select({ id: agent_environment_profiles.id })
          .from(agent_environment_profiles)
          .where(inArray(agent_environment_profiles.id, [otherProfile.id, organizationProfile.id]))
      ).toEqual(expect.arrayContaining([{ id: otherProfile.id }, { id: organizationProfile.id }]));
    });

    it('removes personal sandbox allocation settings while keeping the organization rows', async () => {
      const user = await insertTestUser({
        google_user_email: `sandbox-settings-cleanup-${randomUUID()}@example.com`,
      });
      const organization = await createTestOrganization(
        `Sandbox settings cleanup ${randomUUID()}`,
        user.id,
        0
      );
      await db.insert(cloud_agent_sandbox_allocation_settings).values([
        { owned_by_user_id: user.id, allocation: 'cloudflare-single' },
        {
          owned_by_user_id: user.id,
          repository_full_name: 'acme/web',
          repository_platform: 'github',
          allocation: 'vercel-small',
        },
        {
          owned_by_organization_id: organization.id,
          repository_full_name: 'acme/web',
          repository_platform: 'github',
          allocation: 'vercel-small',
        },
      ]);

      await db.transaction(tx => anonymizeCloudUserData(tx, user.id));

      expect(
        await db
          .select()
          .from(cloud_agent_sandbox_allocation_settings)
          .where(eq(cloud_agent_sandbox_allocation_settings.owned_by_user_id, user.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(cloud_agent_sandbox_allocation_settings)
          .where(
            eq(cloud_agent_sandbox_allocation_settings.owned_by_organization_id, organization.id)
          )
      ).toHaveLength(1);
    });

    it('deletes all personal BYOC connections while preserving organization connections', async () => {
      const user = await insertTestUser({ id: 'oauth/google/vercel-credential-owner' });
      const organizationOwner = await insertTestUser();
      const organization = await createTestOrganization(
        'Vercel Credential Cleanup Org',
        organizationOwner.id,
        0
      );
      await db.insert(organization_memberships).values({
        organization_id: organization.id,
        kilo_user_id: user.id,
        role: 'member',
      });

      const tokenEncrypted = {
        scheme: 'byoc-vercel-credential-rsa-aes-256-gcm',
        version: 1,
        keyId: 'test-key',
        ciphertext: {
          encryptedData: 'encrypted-data',
          encryptedDEK: 'encrypted-dek',
          algorithm: 'rsa-aes-256-gcm',
          version: 1,
        },
      } satisfies ByocCredentialEnvelope;
      const personalCredentialId = randomUUID();
      const organizationCredentialId = randomUUID();
      const otherPersonalId = randomUUID();
      await db.insert(byoc_connections).values([
        {
          id: personalCredentialId,
          organization_id: null,
          user_id: user.id,
          provider: 'vercel',
          credentials_encrypted: tokenEncrypted,
          config: { token_scope: 'team', team_id: 'team_personal', project_id: 'prj_personal' },
        },
        {
          id: organizationCredentialId,
          organization_id: organization.id,
          user_id: null,
          provider: 'vercel',
          credentials_encrypted: tokenEncrypted,
          config: {
            token_scope: 'team',
            team_id: 'team_organization',
            project_id: 'prj_organization',
          },
        },
        {
          id: otherPersonalId,
          user_id: user.id,
          provider: 'another-provider',
          credentials_encrypted: tokenEncrypted,
          config: { region: 'test-region' },
        },
      ]);

      await db.transaction(tx => anonymizeCloudUserData(tx, user.id));

      expect(
        await db
          .select()
          .from(byoc_connections)
          .where(eq(byoc_connections.id, personalCredentialId))
      ).toHaveLength(0);
      expect(
        await db.query.byoc_connections.findFirst({
          where: eq(byoc_connections.id, otherPersonalId),
        })
      ).toBeUndefined();
      expect(
        await db
          .select()
          .from(byoc_connections)
          .where(eq(byoc_connections.id, organizationCredentialId))
      ).toEqual([
        expect.objectContaining({
          id: organizationCredentialId,
          organization_id: organization.id,
          user_id: null,
          provider: 'vercel',
          credentials_encrypted: tokenEncrypted,
        }),
      ]);
    });
  });

  describe('softDeleteUser', () => {
    it('purges the Trigger DO before deleting a personal trigger registry row', async () => {
      const user = await insertTestUser();
      await db.insert(cloud_agent_webhook_triggers).values({
        trigger_id: 'deleted-user-trigger',
        user_id: user.id,
        github_repo: 'owner/repo',
      });
      mockDeleteWorkerTrigger.mockClear().mockResolvedValueOnce({ success: true });

      await softDeleteUser(user.id);

      expect(mockDeleteWorkerTrigger).toHaveBeenCalledWith(
        user.id,
        undefined,
        'deleted-user-trigger',
        expect.objectContaining({ budgetMs: expect.any(Number) })
      );
      expect(
        await db
          .select()
          .from(cloud_agent_webhook_triggers)
          .where(eq(cloud_agent_webhook_triggers.user_id, user.id))
      ).toEqual([]);
    });

    it('keeps a durable cleanup marker when the worker purge fails after erasure commits', async () => {
      const user = await insertTestUser();
      await db.insert(cloud_agent_webhook_triggers).values({
        trigger_id: 'failed-purge-trigger',
        user_id: user.id,
        github_repo: 'owner/repo',
      });
      mockDeleteWorkerTrigger
        .mockClear()
        .mockResolvedValueOnce({ success: false, error: 'worker unavailable' });
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        await expect(softDeleteUser(user.id)).resolves.toBeUndefined();
      } finally {
        warn.mockRestore();
      }
      expect(
        await db
          .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
          .from(cloud_agent_webhook_triggers)
          .where(eq(cloud_agent_webhook_triggers.user_id, user.id))
      ).toEqual([]);
      const markers = await db
        .select()
        .from(external_side_effect_outbox)
        .where(
          and(
            eq(external_side_effect_outbox.operation, 'purge_webhook_triggers'),
            eq(external_side_effect_outbox.invitation_id, webhookTriggerErasureOutboxId(user.id))
          )
        );
      expect(markers).toHaveLength(1);
      expect(markers[0]?.payload).toEqual({
        userId: user.id,
        personalTriggerIds: ['failed-purge-trigger'],
        organizationTriggers: [],
      });
      await db
        .delete(external_side_effect_outbox)
        .where(eq(external_side_effect_outbox.id, markers[0]!.id));
    });

    it('does not touch worker trigger state when an erasure precondition rejects deletion', async () => {
      const user = await insertTestUser();
      await db.insert(kiloclaw_instances).values({
        user_id: user.id,
        sandbox_id: `active-instance-trigger-block-${randomUUID()}`,
      });
      await db.insert(cloud_agent_webhook_triggers).values({
        trigger_id: 'precondition-blocked-trigger',
        user_id: user.id,
        github_repo: 'owner/repo',
      });
      mockDeleteWorkerTrigger.mockClear();

      await expect(softDeleteUser(user.id)).rejects.toThrow(SoftDeletePreconditionError);

      expect(mockDeleteWorkerTrigger).not.toHaveBeenCalled();
      expect(
        await db
          .select({ triggerId: cloud_agent_webhook_triggers.trigger_id })
          .from(cloud_agent_webhook_triggers)
          .where(eq(cloud_agent_webhook_triggers.user_id, user.id))
      ).toEqual([{ triggerId: 'precondition-blocked-trigger' }]);
    });

    it('clears deleted creator profiles from organization trigger worker configs', async () => {
      const user = await insertTestUser();
      const owner = await insertTestUser();
      const organization = await createTestOrganization(
        `Trigger profile erasure ${randomUUID()}`,
        owner.id,
        0
      );
      const [deletedProfile, retainedProfile] = await db
        .insert(agent_environment_profiles)
        .values([
          { owned_by_user_id: user.id, name: 'Deleted profile' },
          { owned_by_user_id: owner.id, name: 'Retained profile' },
        ])
        .returning();
      await db.insert(cloud_agent_webhook_triggers).values([
        {
          trigger_id: 'deleted-profile-trigger',
          organization_id: organization.id,
          github_repo: 'owner/repo',
          profile_id: deletedProfile.id,
        },
        {
          trigger_id: 'retained-profile-trigger',
          organization_id: organization.id,
          github_repo: 'owner/repo',
          profile_id: retainedProfile.id,
        },
      ]);
      mockUpdateWorkerTrigger.mockClear();

      await softDeleteUser(user.id);

      expect(mockUpdateWorkerTrigger).toHaveBeenCalledTimes(1);
      expect(mockUpdateWorkerTrigger).toHaveBeenCalledWith(
        undefined,
        organization.id,
        'deleted-profile-trigger',
        { profileId: null },
        expect.objectContaining({ budgetMs: expect.any(Number) })
      );
      expect(
        await db
          .select({
            triggerId: cloud_agent_webhook_triggers.trigger_id,
            profileId: cloud_agent_webhook_triggers.profile_id,
          })
          .from(cloud_agent_webhook_triggers)
          .where(eq(cloud_agent_webhook_triggers.organization_id, organization.id))
      ).toEqual(
        expect.arrayContaining([
          { triggerId: 'deleted-profile-trigger', profileId: null },
          {
            triggerId: 'retained-profile-trigger',
            profileId: retainedProfile.id,
          },
        ])
      );
      expect(
        await db
          .select()
          .from(agent_environment_profiles)
          .where(eq(agent_environment_profiles.id, deletedProfile.id))
      ).toEqual([]);
    });

    it('queues worker profile clearing when the organization trigger detach fails after erasure', async () => {
      const user = await insertTestUser();
      const owner = await insertTestUser();
      const organization = await createTestOrganization(
        `Trigger profile failure ${randomUUID()}`,
        owner.id,
        0
      );
      const [deletedProfile] = await db
        .insert(agent_environment_profiles)
        .values({ owned_by_user_id: user.id, name: 'Deleted profile' })
        .returning();
      await db.insert(cloud_agent_webhook_triggers).values({
        trigger_id: 'profile-clear-failure-trigger',
        organization_id: organization.id,
        github_repo: 'owner/repo',
        profile_id: deletedProfile.id,
      });
      mockUpdateWorkerTrigger
        .mockClear()
        .mockResolvedValueOnce({ success: false, error: 'worker unavailable', isNotFound: false });
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        await expect(softDeleteUser(user.id)).resolves.toBeUndefined();
      } finally {
        warn.mockRestore();
      }
      expect(
        await db
          .select()
          .from(agent_environment_profiles)
          .where(eq(agent_environment_profiles.id, deletedProfile.id))
      ).toHaveLength(0);
      const [trigger] = await db
        .select({ profileId: cloud_agent_webhook_triggers.profile_id })
        .from(cloud_agent_webhook_triggers)
        .where(eq(cloud_agent_webhook_triggers.trigger_id, 'profile-clear-failure-trigger'));
      expect(trigger?.profileId).toBeNull();
      const markers = await db
        .select()
        .from(external_side_effect_outbox)
        .where(
          and(
            eq(external_side_effect_outbox.operation, 'purge_webhook_triggers'),
            eq(external_side_effect_outbox.invitation_id, webhookTriggerErasureOutboxId(user.id))
          )
        );
      expect(markers).toHaveLength(1);
      expect(markers[0]?.payload).toEqual({
        userId: user.id,
        personalTriggerIds: [],
        organizationTriggers: [
          { triggerId: 'profile-clear-failure-trigger', organizationId: organization.id },
        ],
      });
      await db
        .delete(external_side_effect_outbox)
        .where(eq(external_side_effect_outbox.id, markers[0]!.id));
    });

    it('purges bot-identity links during direct deletion', async () => {
      const user = await insertTestUser();
      mockGetBotState.mockClear();
      mockPurgeKiloUserLinks.mockClear().mockResolvedValueOnce(0);

      await softDeleteUser(user.id);

      expect(mockPurgeKiloUserLinks).toHaveBeenCalledWith(
        mockGetBotState(),
        user.id,
        expect.objectContaining({ deadlineMs: expect.any(Number) })
      );
    });

    it('keeps a durable bot-identity purge marker when cleanup fails after deletion', async () => {
      const user = await insertTestUser();
      mockPurgeKiloUserLinks
        .mockReset()
        .mockRejectedValueOnce(new Error('synthetic redis failure'))
        .mockResolvedValue(0);

      await expect(softDeleteUser(user.id)).resolves.toBeUndefined();

      const markers = await db
        .select()
        .from(external_side_effect_outbox)
        .where(
          and(
            eq(external_side_effect_outbox.operation, 'purge_bot_identity_links'),
            sql`${external_side_effect_outbox.payload}->>'userId' = ${user.id}`
          )
        );
      expect(markers).toEqual([
        expect.objectContaining({
          operation: 'purge_bot_identity_links',
          status: 'pending',
          payload: { userId: user.id },
        }),
      ]);
      await db
        .delete(external_side_effect_outbox)
        .where(eq(external_side_effect_outbox.id, markers[0]!.id));
    });

    it('invalidates the connector cache after a successful soft delete', async () => {
      const user = await insertTestUser();
      resetOpenAiChatGptConnectorCacheForTest();
      writeOpenAiChatGptConnectorCache(user.id, false, openAiChatGptConnectorCacheGeneration());

      await softDeleteUser(user.id);

      expect(readOpenAiChatGptConnectorCache(user.id)).toBeNull();
    });

    it.each([
      { path: 'queued', block: { blocked_reason: 'abuse' } },
      { path: 'direct', block: { blocked_at: new Date().toISOString() } },
    ])(
      'keeps a blocked ChatGPT identity unavailable after $path deletion',
      async ({ path, block }) => {
        const user = await insertTestUser(block);
        const providerAccountId = `https://auth.openai.com#${randomUUID()}`;
        await db.insert(user_auth_provider).values({
          kilo_user_id: user.id,
          provider: 'openai',
          provider_account_id: providerAccountId,
          email: user.google_user_email,
          avatar_url: '',
        });
        if (path === 'queued') {
          const admin = await insertTestUser({ is_admin: true });
          const [queued] = await enqueueUserDeletionTargets({
            actor: { kiloUserId: admin.id },
            targets: [{ email: user.google_user_email, trustedUserId: user.id }],
          });
          if (queued.status !== 'enqueued') throw new Error('expected enqueued');
          const env = jest.replaceProperty(process, 'env', {
            ...process.env,
            USER_DELETION_AUDIT_HMAC_KEY: 'malformed',
          });
          try {
            await expect(runDeletionPreflight(queued.requestId)).rejects.toThrow(DeletionHmacError);
            env.replaceValue({ ...process.env, USER_DELETION_AUDIT_HMAC_KEY: '' });
            await expect(runDeletionPreflight(queued.requestId)).resolves.toEqual({
              kind: 'skipped',
              reason: 'retryable',
            });
            expect((await findUserById(user.id))?.blocked_reason).toBe('abuse');
          } finally {
            env.restore();
          }
          await expect(runDeletionPreflight(queued.requestId)).resolves.toEqual({
            kind: 'promoted',
            userId: user.id,
          });
          await db.transaction(tx => anonymizeCloudUserData(tx, user.id));
        } else {
          await softDeleteUser(user.id);
        }

        expect(await getUserAuthProviders(user.id)).toEqual([]);
        const [reservation] = await db.select().from(blocked_openai_identities);
        expect(reservation.provider_account_hmac).toMatch(/^[0-9a-f]{64}$/);
        const identity = {
          provider: 'openai' as const,
          provider_account_id: providerAccountId,
          google_user_email: `changed-${randomUUID()}@example.com`,
          google_user_name: 'Test user',
          google_user_image_url: '',
          hosted_domain: null,
        };
        jest.mocked(createStripeCustomer).mockClear();
        const target = await insertTestUser();
        const info = jest.spyOn(console, 'info').mockImplementation(() => {});
        try {
          await expect(createOrUpdateUser(identity, undefined, true)).resolves.toMatchObject({
            success: false,
            error: 'BLOCKED',
          });
          expect(createStripeCustomer).not.toHaveBeenCalled();
          await expect(linkAccountToExistingUser(target.id, identity)).resolves.toMatchObject({
            success: false,
            error: 'ACCOUNT-ALREADY-LINKED',
          });
          const event = 'auth.chatgpt_reservation_enforced';
          expect(info.mock.calls.filter(([message]) => String(message).includes(event))).toEqual(
            ['signup', 'link'].map(operation => [
              JSON.stringify({ event, operation, reservationId: reservation.reservation_id }),
            ])
          );
        } finally {
          info.mockRestore();
        }
        expect(await findExistingUserByAuthProvider(identity)).toBeNull();
        await expect(
          linkAccountToExistingUser(target.id, {
            ...identity,
            provider_account_id: `https://auth.openai.com#${randomUUID()}`,
          })
        ).resolves.toMatchObject({ success: true });
      }
    );

    it.each(['', 'malformed'])(
      'refuses ChatGPT signup and linking cleanly when the reservation key is %p',
      async key => {
        const target = await insertTestUser();
        const identity = {
          provider: 'openai' as const,
          provider_account_id: `https://auth.openai.com#${randomUUID()}`,
          google_user_email: `unavailable-${randomUUID()}@example.com`,
          google_user_name: 'Test user',
          google_user_image_url: '',
          hosted_domain: null,
        };
        const env = jest.replaceProperty(process, 'env', {
          ...process.env,
          USER_DELETION_AUDIT_HMAC_KEY: key,
        });
        try {
          await expect(createOrUpdateUser(identity, undefined, true)).resolves.toEqual({
            success: false,
            error: 'SIGNUP-UNAVAILABLE',
          });
          await expect(
            linkAuthProviderToUser({
              kilo_user_id: target.id,
              provider: identity.provider,
              provider_account_id: identity.provider_account_id,
              email: identity.google_user_email,
              display_name: null,
              avatar_url: '',
              hosted_domain: null,
            })
          ).resolves.toEqual({ success: false, error: 'SIGNUP-UNAVAILABLE' });
          expect(await findExistingUserByAuthProvider(identity)).toBeNull();
        } finally {
          env.restore();
        }
      }
    );

    it('does not treat the deletion queue’s own block as a ChatGPT ban', async () => {
      const user = await insertTestUser();
      const provider = {
        provider: 'openai' as const,
        provider_account_id: `https://auth.openai.com#${randomUUID()}`,
        email: user.google_user_email,
        avatar_url: '',
        display_name: null,
        hosted_domain: null,
      };
      await db.insert(user_auth_provider).values({ ...provider, kilo_user_id: user.id });
      await db.transaction(tx =>
        disableUserAccessForDeletion(tx, {
          userId: user.id,
          requestedByKiloUserId: null,
          nowIso: new Date().toISOString(),
        })
      );
      await db.transaction(tx => anonymizeCloudUserData(tx, user.id));

      const target = await insertTestUser();
      await expect(
        linkAuthProviderToUser({ ...provider, kilo_user_id: target.id })
      ).resolves.toMatchObject({ success: true });
    });

    it('keeps the erased user on routing usage like general usage, with organization totals and labels', async () => {
      const erased = await insertTestUser();
      const control = await insertTestUser();
      const hour = '2001-02-03T04:00:00.000Z';
      const organizationNumericId = 900_000_000 + Math.floor(Math.random() * 1_000_000);
      const row = (userNumericId: number, taskType: number, subtaskType: number) => ({
        hour,
        user_numeric_id: userNumericId,
        organization_numeric_id: organizationNumericId,
        task_type: taskType,
        subtask_type: subtaskType,
        input_tokens: 10,
        output_tokens: 20,
        cache_write_tokens: 0,
        cache_hit_tokens: 0,
        cost_microdollars: 1_000,
        market_cost_microdollars: 1_200,
        latency_ms_sum: 0,
        generation_time_ms_sum: 0,
        request_count: 3,
        error_count: 0,
        cancelled_count: 0,
        latency_count: 0,
        generation_time_count: 0,
      });
      const scope = and(
        eq(auto_routing_usage_hourly.hour, hour),
        eq(auto_routing_usage_hourly.organization_numeric_id, organizationNumericId)
      );
      const organizationTotal = async () => {
        const [total] = await db
          .select({
            requests: sql<number>`sum(${auto_routing_usage_hourly.request_count})::int`,
            cost: sql<number>`sum(${auto_routing_usage_hourly.cost_microdollars})::bigint::int`,
          })
          .from(auto_routing_usage_hourly)
          .where(scope);
        return total;
      };
      await db
        .insert(auto_routing_usage_hourly)
        .values([row(erased.user_numeric_id, 1, 11), row(control.user_numeric_id, 2, 21)]);
      try {
        const before = await organizationTotal();

        await softDeleteUser(erased.id);

        const rows = await db
          .select({
            user_numeric_id: auto_routing_usage_hourly.user_numeric_id,
            task_type: auto_routing_usage_hourly.task_type,
            subtask_type: auto_routing_usage_hourly.subtask_type,
          })
          .from(auto_routing_usage_hourly)
          .where(scope);
        expect(rows).toHaveLength(2);
        expect(rows).toEqual(
          expect.arrayContaining([
            { user_numeric_id: erased.user_numeric_id, task_type: 1, subtask_type: 11 },
            { user_numeric_id: control.user_numeric_id, task_type: 2, subtask_type: 21 },
          ])
        );
        expect(await organizationTotal()).toEqual(before);
        expect(before).toEqual({ requests: 6, cost: 2_000 });
      } finally {
        await db.delete(auto_routing_usage_hourly).where(scope);
      }
    });

    it('anonymizes bot consent while retaining its revocation record', async () => {
      const user = await insertTestUser();
      const grantId = randomUUID();
      await db.insert(platform_bot_grants).values({
        grant_id: grantId,
        environment: 'development',
        platform: 'slack',
        platform_integration_id: randomUUID(),
        provider_installation_id: 'test-workspace',
        provider_account_id: 'test-actor',
        kilo_user_id: user.id,
      });
      try {
        await softDeleteUser(user.id);
        const [link] = await db
          .select()
          .from(platform_bot_grants)
          .where(eq(platform_bot_grants.grant_id, grantId));
        expect(link).toMatchObject({
          kilo_user_id: null,
          provider_account_id: null,
          revoked_at: expect.any(String),
        });
      } finally {
        await db.delete(platform_bot_grants).where(eq(platform_bot_grants.grant_id, grantId));
      }
    });

    it('deletes custom user_avatars rows and resets avatar_edited_at on account deletion', async () => {
      const user = await insertTestUser({
        google_user_image_url: `https://app.kilo.ai/api/avatars/${randomUUID()}`,
        avatar_edited_at: new Date().toISOString(),
      });
      await db.insert(user_avatars).values({
        user_id: user.id,
        content_type: 'image/png',
        data_base64: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
        size_bytes: 4,
      });

      await softDeleteUser(user.id);

      const remainingAvatars = await db
        .select({ id: user_avatars.id })
        .from(user_avatars)
        .where(eq(user_avatars.user_id, user.id));
      expect(remainingAvatars).toHaveLength(0);

      const [erasedUser] = await db
        .select({
          google_user_image_url: kilocode_users.google_user_image_url,
          avatar_edited_at: kilocode_users.avatar_edited_at,
        })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, user.id));
      expect(erasedUser).toEqual({
        google_user_image_url: '',
        avatar_edited_at: null,
      });
    });

    it('enqueues KMS signing key cleanup when deleting an account', async () => {
      const user = await insertTestUser();
      const kmsKeyArn =
        'arn:aws:kms:us-east-1:111122223333:key/11111111-2222-4333-8444-555555555555';
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      await db.insert(user_github_app_tokens).values({
        kilo_user_id: user.id,
        github_app_type: 'standard',
        credential_source: 'github_app',
        github_user_id: '42',
        github_login: 'octocat',
        access_token_encrypted: 'encrypted-access',
        access_token_expires_at: expiresAt,
        refresh_token_encrypted: 'encrypted-refresh',
        refresh_token_expires_at: expiresAt,
        connection_generation: randomUUID(),
        signing_key_kms_key_arn: kmsKeyArn,
        signing_public_key: 'ssh-ed25519 AAAA',
        signing_key_updated_at: new Date().toISOString(),
        signing_key_version: 1,
      });
      try {
        await softDeleteUser(user.id);
        await expect(
          db
            .select({
              kmsKeyArn: github_signing_key_cleanups.kms_key_arn,
              reason: github_signing_key_cleanups.reason,
            })
            .from(github_signing_key_cleanups)
            .where(eq(github_signing_key_cleanups.kms_key_arn, kmsKeyArn))
        ).resolves.toEqual([{ kmsKeyArn, reason: 'user_deleted' }]);
        await expect(
          db
            .select()
            .from(user_github_app_tokens)
            .where(eq(user_github_app_tokens.kilo_user_id, user.id))
        ).resolves.toEqual([]);
      } finally {
        await db
          .delete(github_signing_key_cleanups)
          .where(eq(github_signing_key_cleanups.kms_key_arn, kmsKeyArn));
      }
    });

    it('anonymizes the matching signup settings editor without changing the settings', async () => {
      const editor = await insertTestUser({ id: `oauth/github:signup-settings-${randomUUID()}` });
      const otherUser = await insertTestUser();
      const [settings] = await db
        .insert(blacklisted_domains_settings)
        .values({
          blocked_signup_tlds: ['example', 'test'],
          updated_at: '2026-01-01T12:00:00.000Z',
          updated_by: editor.id,
          updated_by_email: editor.google_user_email,
        })
        .returning();
      if (!settings) throw new Error('Missing signup settings fixture');

      await softDeleteUser(otherUser.id);
      expect(await db.select().from(blacklisted_domains_settings)).toEqual([settings]);

      await softDeleteUser(editor.id);
      expect(await db.select().from(blacklisted_domains_settings)).toEqual([
        { ...settings, updated_by: null, updated_by_email: null },
      ]);
    });

    it('revokes the actor open support access grants and records events', async () => {
      const admin = await insertTestUser({
        is_admin: true,
      });
      const owner = await insertTestUser({ is_admin: false });
      const organization = await createTestOrganization(
        `soft-delete-support-${crypto.randomUUID()}`,
        owner.id,
        0
      );
      const now = new Date();
      const [grant] = await db
        .insert(support_access_grants)
        .values({
          actor_kilo_user_id: admin.id,
          organization_id: organization.id,
          action_class: 'support_read',
          status: 'active',
          reason: 'investigating a customer report',
          requested_duration_seconds: 1800,
          issued_at: now.toISOString(),
          expires_at: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
        })
        .returning();

      await softDeleteUser(admin.id);

      const [revoked] = await db
        .select()
        .from(support_access_grants)
        .where(eq(support_access_grants.id, grant.id));
      expect(revoked).toMatchObject({
        status: 'revoked',
        revoke_reason: 'actor account soft-deleted',
      });
      const events = await db
        .select()
        .from(support_access_grant_events)
        .where(eq(support_access_grant_events.grant_id, grant.id));
      expect(events).toEqual([expect.objectContaining({ event_type: 'revoked' })]);
    });

    it('removes session step-up rows', async () => {
      const user = await insertTestUser();
      const [credential] = await db
        .insert(passkey_credentials)
        .values({
          kilo_user_id: user.id,
          credential_id: `soft-delete-step-up-${randomUUID()}`,
          public_key: 'public-key',
        })
        .returning();
      await db.insert(session_step_up_challenges).values({
        id: randomUUID(),
        challenge: `challenge-${randomUUID()}`,
        kilo_user_id: user.id,
        session_id_hash: hashWebSessionId('soft-delete-session'),
        purpose: 'session',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
      await db.insert(session_step_up_proofs).values({
        kilo_user_id: user.id,
        session_id_hash: hashWebSessionId('soft-delete-session'),
        method: 'webauthn_uv',
        passkey_credential_id: credential!.id,
        purpose: 'session',
        verified_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });

      await softDeleteUser(user.id);

      expect(
        await db
          .select()
          .from(session_step_up_challenges)
          .where(eq(session_step_up_challenges.kilo_user_id, user.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(session_step_up_proofs)
          .where(eq(session_step_up_proofs.kilo_user_id, user.id))
      ).toHaveLength(0);
    });

    it('deletes OAuth-owned PR watch policy and activity without touching another owner', async () => {
      const user = await insertTestUser({ id: `oauth/github|watch-privacy-${randomUUID()}` });
      const otherUser = await insertTestUser();
      const [integration] = await db
        .insert(platform_integrations)
        .values({
          owned_by_user_id: otherUser.id,
          platform: 'github',
          integration_type: 'app',
        })
        .returning();
      if (!integration) throw new Error('Missing integration fixture');
      const policy = {
        version: 1 as const,
        model: 'anthropic/claude-sonnet-4.6',
        profileId: null,
        categories: { reviews: true, failedChecks: true, baseUpdates: false },
        branchStrategy: 'merge' as const,
        historyRewriteConsent: false,
        maxAttemptsPerProblem: 2,
        maxTotalAttempts: 10,
        observationOnlyConsent: true as const,
        futureEventsOnlyConsent: true as const,
        noHardSpendCapConsent: true as const,
      };
      const watches = await db
        .insert(cloud_agent_pr_watches)
        .values(
          [user, otherUser].map((owner, index) => ({
            kilo_user_id: owner.id,
            integration_id: integration.id,
            installation_id: '123',
            github_app_type: 'standard' as const,
            repository_id: '123',
            repo_url: 'https://github.com/kilo/watch-privacy',
            pr_number: index + 1,
            source_session_id: `ses_${randomUUID()}`,
            source_cloud_agent_session_id: `workspace_${randomUUID()}`,
            worktree_id: `worktree_${randomUUID()}`,
            head_ref: 'fix',
            base_ref: 'main',
            head_sha: 'a'.repeat(40),
            base_sha: 'b'.repeat(40),
            policy,
            projection: { privateFeedback: 'Customer-sensitive feedback' },
            expires_at: new Date(Date.now() + 3600000).toISOString(),
          }))
        )
        .returning();
      const ownedWatch = watches.find(watch => watch.kilo_user_id === user.id);
      const otherWatch = watches.find(watch => watch.kilo_user_id === otherUser.id);
      if (!ownedWatch || !otherWatch) throw new Error('Missing watch fixtures');
      await db.insert(cloud_agent_pr_watch_activity).values([
        {
          watch_id: ownedWatch.id,
          generation: 1,
          kind: 'feedback',
          data: { body: 'Private feedback' },
        },
        {
          watch_id: otherWatch.id,
          generation: 1,
          kind: 'feedback',
          data: { body: 'Keep this feedback' },
        },
      ]);
      await softDeleteUser(user.id);
      expect(
        await db
          .select()
          .from(cloud_agent_pr_watches)
          .where(eq(cloud_agent_pr_watches.kilo_user_id, user.id))
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(cloud_agent_pr_watch_activity)
          .where(eq(cloud_agent_pr_watch_activity.watch_id, ownedWatch.id))
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(cloud_agent_pr_watches)
          .where(eq(cloud_agent_pr_watches.id, otherWatch.id))
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(cloud_agent_pr_watch_activity)
          .where(eq(cloud_agent_pr_watch_activity.watch_id, otherWatch.id))
      ).toHaveLength(1);
    });

    it('scrubs worktree names without removing deletion fences or another owner’s names', async () => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();
      const worktreeId = `worktree_${randomUUID()}`;
      const deletionStartedAt = '2026-08-27T08:00:00.000Z';
      await db.insert(cloud_agent_worktrees).values([
        {
          worktree_id: worktreeId,
          kilo_user_id: user.id,
          name: 'Private customer incident',
          deletion_started_at: deletionStartedAt,
        },
        {
          worktree_id: `worktree_${randomUUID()}`,
          kilo_user_id: otherUser.id,
          name: 'Keep this name',
        },
      ]);

      await softDeleteUser(user.id);

      const [deletedUserWorktree] = await db
        .select()
        .from(cloud_agent_worktrees)
        .where(eq(cloud_agent_worktrees.worktree_id, worktreeId));
      expect(deletedUserWorktree.name).toBeNull();
      expect(new Date(deletedUserWorktree.deletion_started_at ?? '').toISOString()).toBe(
        deletionStartedAt
      );
      const [otherWorktree] = await db
        .select()
        .from(cloud_agent_worktrees)
        .where(eq(cloud_agent_worktrees.kilo_user_id, otherUser.id));
      expect(otherWorktree.name).toBe('Keep this name');
    });

    it('deletes workspace folder names and assignments in every scope without touching another owner', async () => {
      const user = await insertTestUser({
        id: `oauth/github|workspace-folder-privacy-${randomUUID()}`,
      });
      const otherUser = await insertTestUser();
      const organization = await createTestOrganization(
        'Folder privacy organization',
        otherUser.id,
        0
      );
      const [personalFolder, organizationFolder, otherFolder] = await db
        .insert(cloud_agent_workspace_folders)
        .values([
          { kilo_user_id: user.id, name: 'Private customer name', color: 'red', position: 0 },
          {
            kilo_user_id: user.id,
            organization_id: organization.id,
            name: 'Private organization project',
            color: 'blue',
            position: 0,
          },
          {
            kilo_user_id: otherUser.id,
            organization_id: organization.id,
            name: 'Keep this folder',
            color: 'green',
            position: 0,
          },
        ])
        .returning();
      if (!personalFolder || !organizationFolder || !otherFolder) {
        throw new Error('Folder privacy fixtures were not inserted');
      }
      const personalWorktreeId = `worktree_${randomUUID()}`;
      const organizationWorktreeId = `worktree_${randomUUID()}`;
      const otherWorktreeId = `worktree_${randomUUID()}`;
      const deletionStartedAt = '2026-08-27T08:00:00.000Z';
      const lastActivityAt = '2026-08-26T12:00:00.000Z';
      await db.insert(cloud_agent_worktrees).values([
        {
          worktree_id: personalWorktreeId,
          kilo_user_id: user.id,
          name: 'Private workspace name',
          folder_id: personalFolder.id,
          closed_session_ids: ['ses_personal_closed'],
          tab_order: ['ses_personal_open'],
          last_activity_at: lastActivityAt,
          deletion_started_at: deletionStartedAt,
        },
        {
          worktree_id: organizationWorktreeId,
          kilo_user_id: user.id,
          organization_id: organization.id,
          name: 'Private organization workspace',
          folder_id: organizationFolder.id,
          closed_session_ids: ['ses_org_closed'],
          tab_order: ['ses_org_open'],
          last_activity_at: lastActivityAt,
        },
        {
          worktree_id: otherWorktreeId,
          kilo_user_id: otherUser.id,
          organization_id: organization.id,
          name: 'Keep this workspace',
          folder_id: otherFolder.id,
          closed_session_ids: ['ses_other_closed'],
          tab_order: ['ses_other_open'],
          last_activity_at: lastActivityAt,
        },
      ]);
      const [otherWorktreeBefore] = await db
        .select()
        .from(cloud_agent_worktrees)
        .where(eq(cloud_agent_worktrees.worktree_id, otherWorktreeId));

      await softDeleteUser(user.id);

      expect(await db.select().from(cloud_agent_workspace_folders)).toEqual([otherFolder]);
      const userWorktrees = await db
        .select()
        .from(cloud_agent_worktrees)
        .where(eq(cloud_agent_worktrees.kilo_user_id, user.id));
      expect(userWorktrees).toHaveLength(2);
      expect(
        userWorktrees.every(
          worktree =>
            worktree.name === null &&
            worktree.folder_id === null &&
            worktree.closed_session_ids.length === 0 &&
            worktree.tab_order.length === 0 &&
            worktree.last_activity_at === null
        )
      ).toBe(true);
      const fencedWorktree = userWorktrees.find(
        worktree => worktree.worktree_id === personalWorktreeId
      );
      expect(new Date(fencedWorktree?.deletion_started_at ?? '').toISOString()).toBe(
        deletionStartedAt
      );
      const [otherWorktreeAfter] = await db
        .select()
        .from(cloud_agent_worktrees)
        .where(eq(cloud_agent_worktrees.worktree_id, otherWorktreeId));
      expect(otherWorktreeAfter).toEqual(otherWorktreeBefore);
      expect(await findUserById(user.id)).toMatchObject({ google_user_name: 'Deleted User' });
    });

    it('deletes to-do lists and their to-dos in every scope without touching another owner', async () => {
      const user = await insertTestUser({ id: `oauth/github|todo-privacy-${randomUUID()}` });
      const otherUser = await insertTestUser();
      const organization = await createTestOrganization(
        'To-do privacy organization',
        otherUser.id,
        0
      );
      const [personalList, organizationList, otherList] = await db
        .insert(todo_lists)
        .values([
          { kilo_user_id: user.id, name: 'Private plans', position: 'i' },
          {
            kilo_user_id: user.id,
            organization_id: organization.id,
            name: 'Private organization plans',
            position: 'i',
          },
          {
            kilo_user_id: otherUser.id,
            organization_id: organization.id,
            name: 'Keep these plans',
            position: 'i',
          },
        ])
        .returning();
      if (!personalList || !organizationList || !otherList) {
        throw new Error('To-do list fixtures were not inserted');
      }
      const [, , otherItem] = await db
        .insert(todo_items)
        .values([
          {
            list_id: personalList.id,
            kilo_user_id: user.id,
            title: 'Private to-do',
            notes: 'Private notes',
            position: 'i',
          },
          {
            list_id: organizationList.id,
            kilo_user_id: user.id,
            title: 'Private organization to-do',
            position: 'i',
          },
          { list_id: otherList.id, kilo_user_id: otherUser.id, title: 'Keep me', position: 'i' },
        ])
        .returning();

      await softDeleteUser(user.id);

      expect(await db.select().from(todo_lists)).toEqual([otherList]);
      expect(await db.select().from(todo_items)).toEqual([otherItem]);
    });

    it('deletes operation ledger rows by user id and analytics outbox rows by either identity', async () => {
      const user = await insertTestUser({ google_user_email: 'ledger-user@example.com' });
      const otherUser = await insertTestUser();

      const now = new Date();
      const leaseExpiresAt = new Date(now.getTime() + 60_000).toISOString();
      const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
      const [userLedger, otherLedger] = await db
        .insert(operation_ledgers)
        .values([
          {
            operation_key: 'op-1',
            domain: 'session',
            intent: 'create',
            kilo_user_id: user.id,
            taxonomy: 'safe-retry',
            lease_expires_at: leaseExpiresAt,
            expires_at: expiresAt,
          },
          {
            operation_key: 'op-2',
            domain: 'session',
            intent: 'create',
            kilo_user_id: otherUser.id,
            taxonomy: 'safe-retry',
            lease_expires_at: leaseExpiresAt,
            expires_at: expiresAt,
          },
        ])
        .returning();

      // Outbox writers fall back to the user id as distinct_id when the email
      // lookup fails, so both identities must be deleted.
      const [userOutbox, fallbackOutbox, otherOutbox] = await db
        .insert(analytics_event_outbox)
        .values([
          {
            event_uuid: crypto.randomUUID(),
            event_name: 'session_create_settled',
            distinct_id: user.google_user_email,
            properties: { source: 'server' },
          },
          {
            event_uuid: crypto.randomUUID(),
            event_name: 'pr_operation_settled',
            distinct_id: user.id,
            properties: { source: 'web' },
          },
          {
            event_uuid: crypto.randomUUID(),
            event_name: 'session_create_settled',
            distinct_id: otherUser.google_user_email,
            properties: { source: 'server' },
          },
        ])
        .returning();
      if (!userLedger || !otherLedger || !userOutbox || !fallbackOutbox || !otherOutbox) {
        throw new Error('Failed to seed ledger or outbox rows');
      }

      const [userClose, otherClose] = await db
        .insert(device_session_realtime_closes)
        .values([
          {
            kilo_user_id: user.id,
            device_session_id: crypto.randomUUID(),
            receiver: 'session-ingest',
            status: 'delivered',
            delivered_at: new Date().toISOString(),
          },
          {
            kilo_user_id: otherUser.id,
            device_session_id: crypto.randomUUID(),
            receiver: 'session-ingest',
            status: 'pending',
          },
        ])
        .returning();
      if (!userClose || !otherClose) throw new Error('Failed to seed realtime close rows');

      await softDeleteUser(user.id);

      expect(
        await db.select().from(operation_ledgers).where(eq(operation_ledgers.id, userLedger.id))
      ).toHaveLength(0);
      expect(
        await db.select().from(operation_ledgers).where(eq(operation_ledgers.id, otherLedger.id))
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(analytics_event_outbox)
          .where(
            inArray(analytics_event_outbox.id, [userOutbox.id, fallbackOutbox.id, otherOutbox.id])
          )
      ).toEqual([expect.objectContaining({ id: otherOutbox.id })]);
      expect(
        await db
          .select()
          .from(device_session_realtime_closes)
          .where(inArray(device_session_realtime_closes.id, [userClose.id, otherClose.id]))
      ).toEqual([expect.objectContaining({ id: otherClose.id })]);
    });

    it("deletes the user's activity tokens and leaves other users' tokens", async () => {
      const user = await insertTestUser({ google_user_email: 'activity-token-user@example.com' });
      const otherUser = await insertTestUser();

      const [userToken, otherToken] = await db
        .insert(user_activity_tokens)
        .values([
          {
            user_id: user.id,
            token: `ios-activity-${crypto.randomUUID()}`,
            kind: 'ios_activity',
            platform: 'ios',
            organization_id: null,
          },
          {
            user_id: otherUser.id,
            token: `android-ongoing-${crypto.randomUUID()}`,
            kind: 'android_ongoing',
            platform: 'android',
            organization_id: null,
          },
        ])
        .returning();
      if (!userToken || !otherToken) {
        throw new Error('Failed to seed activity token rows');
      }

      await softDeleteUser(user.id);

      expect(
        await db
          .select()
          .from(user_activity_tokens)
          .where(eq(user_activity_tokens.id, userToken.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(user_activity_tokens)
          .where(eq(user_activity_tokens.id, otherToken.id))
      ).toHaveLength(1);
    });

    it("deletes the user's cloud agent pending-upload rows and leaves other users' rows", async () => {
      const user = await insertTestUser({ google_user_email: 'pending-upload-user@example.com' });
      const otherUser = await insertTestUser();

      const [userPending] = await db
        .insert(cloud_agent_pending_uploads)
        .values({
          id: crypto.randomUUID(),
          kilo_user_id: user.id,
          object_key: `${user.id}/cloud-agent/msg-1/att-1.bin`,
          message_uuid: '11111111-1111-4111-8111-111111111111',
          attachment_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          byte_size: 42,
          status: 'pending',
          expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        })
        .returning();
      const [otherPending] = await db
        .insert(cloud_agent_pending_uploads)
        .values({
          id: crypto.randomUUID(),
          kilo_user_id: otherUser.id,
          object_key: `${otherUser.id}/cloud-agent/msg-1/att-1.bin`,
          message_uuid: '22222222-2222-4222-8222-222222222222',
          attachment_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          byte_size: 42,
          status: 'pending',
          expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        })
        .returning();
      if (!userPending || !otherPending) {
        throw new Error('Failed to seed pending upload rows');
      }

      await softDeleteUser(user.id);

      // The rows are the only handle the reaper has on these objects, so the
      // private objects must be deleted before the rows go.
      const deletedKeys = mockR2Send.mock.calls.flatMap(call =>
        (call[0].input.Delete?.Objects ?? []).map(object => object.Key)
      );
      expect(deletedKeys).toContain(userPending.object_key);
      expect(deletedKeys).not.toContain(otherPending.object_key);

      expect(
        await db
          .select()
          .from(cloud_agent_pending_uploads)
          .where(eq(cloud_agent_pending_uploads.id, userPending.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(cloud_agent_pending_uploads)
          .where(eq(cloud_agent_pending_uploads.id, otherPending.id))
      ).toHaveLength(1);
    });

    it('preserves attachment cleanup work until completion', async () => {
      const user = await insertTestUser();
      const id = crypto.randomUUID();
      await db.insert(cloud_agent_pending_uploads).values({
        id,
        kilo_user_id: user.id,
        object_key: `${user.id}/cloud-agent/${crypto.randomUUID()}.bin`,
        message_uuid: crypto.randomUUID(),
        attachment_id: crypto.randomUUID(),
        byte_size: 42,
        status: 'linked',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
      mockR2Send.mockRejectedValue(new Error('R2 unavailable'));
      try {
        await expect(softDeleteUser(user.id)).rejects.toThrow(
          'Cloud Agent attachment cleanup incomplete'
        );
        expect(
          await db
            .select({
              id: cloud_agent_pending_uploads.id,
              status: cloud_agent_pending_uploads.status,
            })
            .from(cloud_agent_pending_uploads)
            .where(eq(cloud_agent_pending_uploads.id, id))
        ).toEqual([{ id, status: 'pending' }]);
      } finally {
        mockR2Send.mockResolvedValue({});
      }

      await softDeleteUser(user.id);
      expect(
        await db
          .select({ id: cloud_agent_pending_uploads.id })
          .from(cloud_agent_pending_uploads)
          .where(eq(cloud_agent_pending_uploads.id, id))
      ).toEqual([]);
    });

    it('deletes user data export state and dependent multipart and outbox rows', async () => {
      const user = await insertTestUser();
      const [exportJob] = await db
        .insert(user_data_exports)
        .values({
          kilo_user_id: user.id,
          snapshot_at: new Date().toISOString(),
          r2_object_key: `exports/${crypto.randomUUID()}/kilo-data-export.jsonl.gz`,
        })
        .returning();
      if (!exportJob) throw new Error('Failed to create user data export');

      await db.insert(user_data_export_parts).values({
        export_id: exportJob.id,
        part_number: 1,
        etag: 'part-etag',
        size_bytes: 1,
      });
      await db.insert(user_data_export_outbox).values({
        export_id: exportJob.id,
        generation: 0,
        operation: 'generate',
      });

      await softDeleteUser(user.id);
      if (!exportJob.r2_object_key) throw new Error('Export object key was not created');

      expect(
        await db.select().from(user_data_exports).where(eq(user_data_exports.id, exportJob.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(user_data_export_parts)
          .where(eq(user_data_export_parts.export_id, exportJob.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(user_data_export_object_deletions)
          .where(eq(user_data_export_object_deletions.object_key, exportJob.r2_object_key))
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(user_data_export_outbox)
          .where(eq(user_data_export_outbox.export_id, exportJob.id))
      ).toHaveLength(0);
    });

    it('preserves in-flight multipart details for Worker cleanup', async () => {
      const user = await insertTestUser();
      const [exportJob] = await db
        .insert(user_data_exports)
        .values({
          kilo_user_id: user.id,
          snapshot_at: new Date().toISOString(),
          multipart_upload_id: 'multipart-upload-id',
          next_part_number: 2,
        })
        .returning();

      await softDeleteUser(user.id);

      const [tombstone] = await db
        .select()
        .from(user_data_export_object_deletions)
        .where(
          eq(
            user_data_export_object_deletions.object_key,
            `exports/${exportJob.id}/kilo-data-export.jsonl.gz`
          )
        );
      expect(tombstone?.multipart_upload_id).toBe('multipart-upload-id');
    });

    it('creates a deterministic cleanup tombstone before an export starts uploading', async () => {
      const user = await insertTestUser();
      const [exportJob] = await db
        .insert(user_data_exports)
        .values({ kilo_user_id: user.id, snapshot_at: new Date().toISOString() })
        .returning();

      await softDeleteUser(user.id);

      const [tombstone] = await db
        .select()
        .from(user_data_export_object_deletions)
        .where(
          eq(
            user_data_export_object_deletions.object_key,
            `exports/${exportJob.id}/kilo-data-export.jsonl.gz`
          )
        );
      expect(tombstone).toMatchObject({ multipart_upload_id: null });
    });

    it('delays deterministic object cleanup until an active export lease expires', async () => {
      const user = await insertTestUser();
      const leaseExpiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      const [exportJob] = await db
        .insert(user_data_exports)
        .values({
          kilo_user_id: user.id,
          snapshot_at: new Date().toISOString(),
          status: 'processing',
          lease_token: crypto.randomUUID(),
          lease_expires_at: leaseExpiresAt,
        })
        .returning();

      await softDeleteUser(user.id);

      const [tombstone] = await db
        .select()
        .from(user_data_export_object_deletions)
        .where(
          eq(
            user_data_export_object_deletions.object_key,
            `exports/${exportJob.id}/kilo-data-export.jsonl.gz`
          )
        );
      expect(new Date(tombstone?.available_at ?? '').toISOString()).toBe(
        new Date(leaseExpiresAt).toISOString()
      );
    });

    it('anonymizes recommendation dismissal actor references', async () => {
      const organizationOwner = await insertTestUser();
      const dismissingUser = await insertTestUser();
      const organization = await createTestOrganization(
        'Recommendation Dismissal Cleanup Org',
        organizationOwner.id,
        0
      );
      const [dismissal] = await db
        .insert(organization_recommendation_dismissals)
        .values({
          owned_by_organization_id: organization.id,
          recommendation_key: 'org-sso-not-configured',
          dismissed_by_user_id: dismissingUser.id,
        })
        .returning();

      await softDeleteUser(dismissingUser.id);

      const [retainedDismissal] = await db
        .select()
        .from(organization_recommendation_dismissals)
        .where(eq(organization_recommendation_dismissals.id, dismissal.id));
      expect(retainedDismissal?.dismissed_by_user_id).toBeNull();
    });

    it('deletes personal integrations and every OAuth credential authorized by the user', async () => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();
      const organization = await createTestOrganization(
        'OAuth Credential Cleanup Org',
        otherUser.id,
        0
      );
      const [integration, otherIntegration, organizationIntegration] = await db
        .insert(platform_integrations)
        .values([
          {
            owned_by_user_id: user.id,
            created_by_user_id: user.id,
            platform: 'bitbucket',
            integration_type: 'oauth',
            platform_installation_id: '{workspace-user}',
            platform_account_id: '{workspace-user}',
            platform_account_login: 'user-workspace',
            integration_status: 'active',
          },
          {
            owned_by_user_id: otherUser.id,
            created_by_user_id: otherUser.id,
            platform: 'bitbucket',
            integration_type: 'oauth',
            platform_installation_id: '{workspace-other}',
            platform_account_id: '{workspace-other}',
            platform_account_login: 'other-workspace',
            integration_status: 'active',
          },
          {
            owned_by_organization_id: organization.id,
            created_by_user_id: user.id,
            platform: 'bitbucket',
            integration_type: 'oauth',
            platform_installation_id: '{workspace-organization}',
            platform_account_id: '{workspace-organization}',
            platform_account_login: 'organization-workspace',
            integration_status: 'active',
          },
        ])
        .returning();
      if (!integration || !otherIntegration || !organizationIntegration) {
        throw new Error('Failed to create Bitbucket integrations');
      }

      const [credential, otherCredential, organizationCredential] = await db
        .insert(platform_oauth_credentials)
        .values([
          {
            platform_integration_id: integration.id,
            authorized_by_user_id: user.id,
            provider_subject_id: '{bitbucket-user}',
            provider_subject_login: 'bitbucket-user',
            access_token_encrypted: 'encrypted-access-token',
            access_token_expires_at: '2026-06-22T14:00:00.000Z',
            refresh_token_encrypted: 'encrypted-refresh-token',
          },
          {
            platform_integration_id: otherIntegration.id,
            authorized_by_user_id: otherUser.id,
            provider_subject_id: '{bitbucket-other-user}',
            provider_subject_login: 'bitbucket-other-user',
            access_token_encrypted: 'other-encrypted-access-token',
            access_token_expires_at: '2026-06-22T14:00:00.000Z',
            refresh_token_encrypted: 'other-encrypted-refresh-token',
          },
          {
            platform_integration_id: organizationIntegration.id,
            authorized_by_user_id: user.id,
            provider_subject_id: '{bitbucket-organization-authorizer}',
            provider_subject_login: 'bitbucket-organization-authorizer',
            access_token_encrypted: 'organization-encrypted-access-token',
            access_token_expires_at: '2026-06-22T14:00:00.000Z',
            refresh_token_encrypted: 'organization-encrypted-refresh-token',
          },
        ])
        .returning();
      if (!credential || !otherCredential || !organizationCredential) {
        throw new Error('Failed to create Bitbucket OAuth credentials');
      }

      await softDeleteUser(user.id);

      expect(
        await db
          .select()
          .from(platform_oauth_credentials)
          .where(eq(platform_oauth_credentials.id, credential.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(platform_integrations)
          .where(eq(platform_integrations.id, integration.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(platform_oauth_credentials)
          .where(eq(platform_oauth_credentials.id, organizationCredential.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(platform_integrations)
          .where(eq(platform_integrations.id, organizationIntegration.id))
      ).toEqual([
        expect.objectContaining({
          integration_status: 'suspended',
          auth_invalid_reason: 'authorizing_user_deleted',
        }),
      ]);
      expect(
        await db
          .select()
          .from(platform_oauth_credentials)
          .where(eq(platform_oauth_credentials.id, otherCredential.id))
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(platform_integrations)
          .where(eq(platform_integrations.id, otherIntegration.id))
      ).toHaveLength(1);
    });

    it('removes an organization GitLab PAT authorized by the deleted user without removing project tokens', async () => {
      const authorizer = await insertTestUser();
      const organizationOwner = await insertTestUser();
      const organization = await createTestOrganization(
        'GitLab PAT Authorizer Cleanup Org',
        organizationOwner.id,
        0
      );
      const [organizationIntegration, personalIntegration] = await db
        .insert(platform_integrations)
        .values([
          {
            owned_by_organization_id: organization.id,
            created_by_user_id: authorizer.id,
            platform: 'gitlab',
            integration_type: 'pat',
            platform_installation_id: 'gitlab-org-pat-authorizer-cleanup',
            platform_account_id: '1001',
            platform_account_login: 'organization-authorizer',
            integration_status: 'active',
          },
          {
            owned_by_user_id: authorizer.id,
            created_by_user_id: authorizer.id,
            platform: 'gitlab',
            integration_type: 'pat',
            platform_installation_id: 'gitlab-personal-pat-authorizer-cleanup',
            platform_account_id: '1002',
            platform_account_login: 'personal-authorizer',
            integration_status: 'active',
          },
        ])
        .returning();
      if (!organizationIntegration || !personalIntegration) {
        throw new Error('Failed to create GitLab PAT integrations');
      }

      const [organizationPat, organizationProjectToken, personalPat, personalProjectToken] =
        await db
          .insert(platform_access_token_credentials)
          .values([
            {
              platform_integration_id: organizationIntegration.id,
              token_encrypted: 'encrypted-organization-pat',
              provider_credential_type: 'personal_access_token',
              provider_base_url: 'https://gitlab.com',
              authorized_by_user_id: authorizer.id,
              provider_metadata: {},
            },
            {
              platform_integration_id: organizationIntegration.id,
              token_encrypted: 'encrypted-organization-project-token',
              provider_credential_type: 'project_access_token',
              provider_resource_id: '2001',
              provider_base_url: 'https://gitlab.com',
              provider_metadata: {
                providerCredentialId: '3001',
                expiresOn: '2027-07-13',
              },
            },
            {
              platform_integration_id: personalIntegration.id,
              token_encrypted: 'encrypted-personal-pat',
              provider_credential_type: 'personal_access_token',
              provider_base_url: 'https://gitlab.com',
              authorized_by_user_id: authorizer.id,
              provider_metadata: {},
            },
            {
              platform_integration_id: personalIntegration.id,
              token_encrypted: 'encrypted-personal-project-token',
              provider_credential_type: 'project_access_token',
              provider_resource_id: '2002',
              provider_base_url: 'https://gitlab.com',
              provider_metadata: {
                providerCredentialId: '3002',
                expiresOn: '2027-07-13',
              },
            },
          ])
          .returning();
      if (!organizationPat || !organizationProjectToken || !personalPat || !personalProjectToken) {
        throw new Error('Failed to create GitLab PAT credentials');
      }

      await softDeleteUser(authorizer.id);

      expect(
        await db
          .select()
          .from(platform_integrations)
          .where(eq(platform_integrations.id, organizationIntegration.id))
      ).toEqual([
        expect.objectContaining({
          integration_status: 'suspended',
          auth_invalid_reason: 'authorizing_user_deleted',
        }),
      ]);
      expect(
        await db
          .select()
          .from(platform_access_token_credentials)
          .where(eq(platform_access_token_credentials.id, organizationPat.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(platform_access_token_credentials)
          .where(eq(platform_access_token_credentials.id, organizationProjectToken.id))
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(platform_integrations)
          .where(eq(platform_integrations.id, personalIntegration.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(platform_access_token_credentials)
          .where(eq(platform_access_token_credentials.id, personalPat.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(platform_access_token_credentials)
          .where(eq(platform_access_token_credentials.id, personalProjectToken.id))
      ).toHaveLength(0);
    });

    it('preserves an organization Workspace Access Token when its setup actor is deleted', async () => {
      const setupActor = await insertTestUser();
      const organization = await createTestOrganization(
        'Workspace Access Token Setup Actor Org',
        setupActor.id,
        0
      );
      const [integration] = await db
        .insert(platform_integrations)
        .values({
          owned_by_organization_id: organization.id,
          created_by_user_id: setupActor.id,
          platform: 'bitbucket',
          integration_type: 'workspace_access_token',
          platform_account_id: '{workspace-organization}',
          platform_account_login: 'organization-workspace',
          repository_access: 'all',
          integration_status: 'active',
        })
        .returning();
      if (!integration) {
        throw new Error('Failed to create Bitbucket Workspace Access Token integration');
      }
      const [credential] = await db
        .insert(platform_access_token_credentials)
        .values({
          platform_integration_id: integration.id,
          token_encrypted: 'encrypted-workspace-access-token',
          provider_credential_type: 'workspace_access_token',
          provider_scopes: ['account', 'repository', 'repository:write'],
          provider_verified_at: '2026-06-24T10:00:00.000Z',
          last_validated_at: '2026-06-24T10:00:00.000Z',
        })
        .returning();
      if (!credential) {
        throw new Error('Failed to create Bitbucket Workspace Access Token credential');
      }

      await softDeleteUser(setupActor.id);

      expect(
        await db
          .select()
          .from(platform_integrations)
          .where(eq(platform_integrations.id, integration.id))
      ).toEqual([
        expect.objectContaining({
          integration_status: 'active',
          auth_invalid_at: null,
          auth_invalid_reason: null,
        }),
      ]);
      expect(
        await db
          .select()
          .from(platform_access_token_credentials)
          .where(eq(platform_access_token_credentials.id, credential.id))
      ).toHaveLength(1);
    });

    it('deletes personal Security Agent notifications through finding cleanup', async () => {
      const user = await insertTestUser();
      const [finding] = await db
        .insert(security_findings)
        .values({
          owned_by_user_id: user.id,
          repo_full_name: 'test-org/security-notification-personal',
          source: 'dependabot',
          source_id: '1',
          severity: 'high',
          package_name: 'lodash',
          package_ecosystem: 'npm',
          title: 'Prototype Pollution in lodash',
        })
        .returning();
      const [notification] = await db
        .insert(security_finding_notifications)
        .values({
          finding_id: finding.id,
          recipient_user_id: user.id,
          kind: SecurityFindingNotificationKind.NewFinding,
          status: SecurityFindingNotificationStatus.Pending,
        })
        .returning();

      await softDeleteUser(user.id);

      const notificationRows = await db
        .select()
        .from(security_finding_notifications)
        .where(eq(security_finding_notifications.id, notification.id));
      const findingRows = await db
        .select()
        .from(security_findings)
        .where(eq(security_findings.id, finding.id));
      expect(notificationRows).toHaveLength(0);
      expect(findingRows).toHaveLength(0);
    });

    it('deletes org-owned Security Agent notifications addressed to the user', async () => {
      const orgOwner = await insertTestUser({ id: 'org-notification-owner' });
      const recipient = await insertTestUser({ id: 'org-notification-recipient' });
      const organization = await createTestOrganization('Notification Cleanup Org', orgOwner.id, 0);
      await db.insert(organization_memberships).values({
        organization_id: organization.id,
        kilo_user_id: recipient.id,
        role: 'owner',
      });
      const [finding] = await db
        .insert(security_findings)
        .values({
          owned_by_organization_id: organization.id,
          repo_full_name: 'test-org/security-notification-org',
          source: 'dependabot',
          source_id: '2',
          severity: 'critical',
          package_name: 'express',
          package_ecosystem: 'npm',
          title: 'Unauthenticated admin token exchange',
        })
        .returning();
      const [notification] = await db
        .insert(security_finding_notifications)
        .values({
          finding_id: finding.id,
          recipient_user_id: recipient.id,
          kind: SecurityFindingNotificationKind.SlaBreach,
          status: SecurityFindingNotificationStatus.Pending,
        })
        .returning();

      await softDeleteUser(recipient.id);

      const notificationRows = await db
        .select()
        .from(security_finding_notifications)
        .where(eq(security_finding_notifications.id, notification.id));
      const findingRows = await db
        .select()
        .from(security_findings)
        .where(eq(security_findings.id, finding.id));
      expect(notificationRows).toHaveLength(0);
      expect(findingRows).toHaveLength(1);
      expect(findingRows[0]?.owned_by_organization_id).toBe(organization.id);
    });

    it('deletes maintenance notice log rows addressed to the user', async () => {
      const author = await insertTestUser();
      const recipient = await insertTestUser({
        google_user_email: 'maintenance-recipient@example.com',
      });
      const organization = await createTestOrganization('Maintenance Cleanup Org', author.id, 0);
      const [window] = await db
        .insert(maintenance_windows)
        .values({
          title: 'Database upgrade',
          body: '',
          affected_services: ['Web app'],
          starts_at: '2026-12-03T12:00:00.000Z',
          ends_at: '2026-12-03T14:00:00.000Z',
          created_by: author.id,
        })
        .returning();
      const [notification] = await db
        .insert(maintenance_window_notifications)
        .values({
          window_id: window.id,
          organization_id: organization.id,
          kind: 'notice',
          recipient: recipient.google_user_email!,
          sent_at: '2026-12-02T12:00:00.000Z',
        })
        .returning();

      await softDeleteUser(recipient.id);

      const notificationRows = await db
        .select()
        .from(maintenance_window_notifications)
        .where(eq(maintenance_window_notifications.id, notification.id));
      expect(notificationRows).toHaveLength(0);
    });

    it('should anonymize the user row and preserve it', async () => {
      const user = await insertTestUser({
        google_user_email: 'real-email@example.com',
        normalized_email: 'real-email@example.com',
        email_domain: 'example.com',
        google_user_name: 'Real Name',
        google_user_image_url: 'https://example.com/avatar.png',
        linkedin_url: 'https://linkedin.com/in/testuser',
        github_url: 'https://github.com/testuser',
        openrouter_upstream_safety_identifier: 'openrouter_upstream_safety_identifier',
        openrouter_downstream_safety_identifier: 'openrouter_downstream_safety_identifier',
        vercel_downstream_safety_identifier: 'vercel_downstream_safety_identifier',
        customer_source: 'A YouTube video',
        signup_ip: '203.0.113.10',
        external_id: 'ext-abc-123',
        api_token_pepper: 'api-token-pepper',
        web_session_pepper: 'web-session-pepper',
        blocked_reason: 'manual block',
        blocked_at: '2026-01-15T12:00:00.000Z',
        blocked_by_kilo_user_id: 'admin-user-id',
        is_admin: true,
        is_super_admin: true,
        can_view_sessions: true,
        can_manage_credits: true,
        can_export_api_request_logs: true,
        can_use_internal_read_proxy: true,
        can_access_factory: true,
      });
      await db.insert(web_session_signout_attempts).values({
        kilo_user_id: user.id,
        attempt_key: 'mobile:attempt:web-sign-out',
      });

      await softDeleteUser(user.id);

      const softDeleted = await findUserById(user.id);
      expect(softDeleted).toBeDefined();
      expect(softDeleted!.google_user_email).toBe(`deleted+${user.id}@deleted.invalid`);
      expect(softDeleted!.normalized_email).toBeNull();
      expect(softDeleted!.email_domain).toBeNull();
      expect(softDeleted!.google_user_name).toBe('Deleted User');
      expect(softDeleted!.google_user_image_url).toBe('');
      expect(softDeleted!.hosted_domain).toBeNull();
      expect(softDeleted!.linkedin_url).toBeNull();
      expect(softDeleted!.github_url).toBeNull();
      expect(softDeleted!.discord_server_membership_verified_at).toBeNull();
      expect(softDeleted!.openrouter_upstream_safety_identifier).toBe(
        'openrouter_upstream_safety_identifier'
      );
      expect(softDeleted!.openrouter_downstream_safety_identifier).toBe(
        'openrouter_downstream_safety_identifier'
      );
      expect(softDeleted!.vercel_downstream_safety_identifier).toBe(
        'vercel_downstream_safety_identifier'
      );
      expect(softDeleted!.customer_source).toBeNull();
      expect(softDeleted!.signup_ip).toBeNull();
      expect(softDeleted!.external_id).toBeNull();
      expect(softDeleted!.api_token_pepper).toEqual(expect.any(String));
      expect(softDeleted!.api_token_pepper).not.toBe('api-token-pepper');
      expect(softDeleted!.web_session_pepper).toEqual(expect.any(String));
      expect(softDeleted!.web_session_pepper).not.toBe('web-session-pepper');
      expect(
        await db
          .select({ attemptKey: web_session_signout_attempts.attempt_key })
          .from(web_session_signout_attempts)
          .where(eq(web_session_signout_attempts.kilo_user_id, user.id))
      ).toEqual([]);
      expect(softDeleted!.default_model).toBeNull();
      expect(softDeleted!.blocked_reason).toMatch(/^soft-deleted at \d{4}-\d{2}-\d{2}T/);
      expect(softDeleted!.blocked_at).toBeNull();
      expect(softDeleted!.blocked_by_kilo_user_id).toBeNull();
      expect(softDeleted!.auto_top_up_enabled).toBe(false);
      expect(softDeleted!.completed_welcome_form).toBe(false);
      expect(softDeleted!.is_admin).toBe(false);
      expect(softDeleted!.is_super_admin).toBe(false);
      expect(softDeleted!.can_view_sessions).toBe(false);
      expect(softDeleted!.can_manage_credits).toBe(false);
      expect(softDeleted!.can_export_api_request_logs).toBe(false);
      expect(softDeleted!.can_use_internal_read_proxy).toBe(false);
      expect(softDeleted?.can_access_factory).toBe(false);
      // Stripe customer ID should be preserved
      expect(softDeleted!.stripe_customer_id).toBe(user.stripe_customer_id);
    });

    it('deletes user-owned review memory and retains org-owned proposals', async () => {
      const user = await insertTestUser({ google_user_email: 'review-memory-delete@example.com' });
      const [organization] = await db
        .insert(organizations)
        .values({ name: 'Review memory org' })
        .returning({ id: organizations.id });
      if (!organization) throw new Error('Failed to create review memory test organization');

      await db.insert(code_review_feedback_events).values({
        owned_by_user_id: user.id,
        platform: 'github',
        repo_full_name: 'acme/widgets',
        pr_number: 12,
        kilo_comment_id: '1001',
        reply_excerpt: 'This comment is a false positive for our generated fixtures.',
        kilo_comment_excerpt: 'Generated fixtures should be simplified.',
        dedupe_hash: `review-memory-delete-${user.id}`,
      });
      await db.insert(code_review_memory_proposals).values({
        owned_by_user_id: user.id,
        platform: 'github',
        repo_full_name: 'acme/widgets',
        title: 'Generated fixtures',
        rationale: 'Maintainers corrected repeated generated fixture comments.',
        proposed_markdown:
          '## Generated fixtures\n\nDo not flag generated fixtures unless behavior changes.',
        evidence: [{ excerpt: 'False positive for generated fixtures.', prNumber: 12 }],
      });
      const [orgProposal] = await db
        .insert(code_review_memory_proposals)
        .values({
          owned_by_organization_id: organization.id,
          platform: 'github',
          repo_full_name: 'acme/widgets',
          title: 'Org-owned guidance',
          rationale: 'Org-owned proposals are not owned by the deleted user.',
          proposed_markdown: '## Org guidance\n\nKeep this org-owned guidance.',
          evidence: [{ excerpt: 'Org evidence excerpt.', prNumber: 14 }],
        })
        .returning({ id: code_review_memory_proposals.id });
      if (!orgProposal) throw new Error('Failed to create org-owned review memory proposal');

      await softDeleteUser(user.id);

      const [userFeedbackCount] = await db
        .select({ value: count() })
        .from(code_review_feedback_events)
        .where(eq(code_review_feedback_events.owned_by_user_id, user.id));
      const [userProposalCount] = await db
        .select({ value: count() })
        .from(code_review_memory_proposals)
        .where(eq(code_review_memory_proposals.owned_by_user_id, user.id));
      const [orgProposalCount] = await db
        .select({ value: count() })
        .from(code_review_memory_proposals)
        .where(eq(code_review_memory_proposals.id, orgProposal.id));

      expect(userFeedbackCount?.value).toBe(0);
      expect(userProposalCount?.value).toBe(0);
      expect(orgProposalCount?.value).toBe(1);
    });

    it('should rotate and scrub App Store account-linked Kilo Pass data', async () => {
      const user = await insertTestUser({
        google_user_email: 'app-store-delete@example.com',
      });
      const otherUser = await insertTestUser({
        google_user_email: 'app-store-delete-other@example.com',
      });
      const originalAppStoreAccountToken = user.app_store_account_token;
      const providerSubscriptionId = 'orig-soft-delete';
      const providerTransactionId = 'tx-soft-delete';
      const [subscription] = await db
        .insert(kilo_pass_subscriptions)
        .values({
          kilo_user_id: user.id,
          payment_provider: KiloPassPaymentProvider.AppStore,
          provider_subscription_id: providerSubscriptionId,
          stripe_subscription_id: null,
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
          status: 'canceled',
          cancel_at_period_end: false,
          started_at: '2026-01-01T00:00:00.000Z',
          ended_at: '2026-02-01T00:00:00.000Z',
        })
        .returning({ id: kilo_pass_subscriptions.id });

      if (!subscription) {
        throw new Error('Failed to insert App Store subscription for soft delete test');
      }

      await db.insert(kilo_pass_store_purchases).values({
        kilo_pass_subscription_id: subscription.id,
        kilo_user_id: user.id,
        payment_provider: KiloPassPaymentProvider.AppStore,
        product_id: 'kilopass.tier19.monthly.v1',
        provider_subscription_id: providerSubscriptionId,
        provider_transaction_id: providerTransactionId,
        provider_original_transaction_id: providerSubscriptionId,
        app_account_token: originalAppStoreAccountToken,
        purchase_token: 'signed-transaction-jws',
        environment: 'Sandbox',
        purchased_at: '2026-01-01T00:00:00.000Z',
        expires_at: '2026-02-01T00:00:00.000Z',
        raw_payload_json: {
          appAccountToken: originalAppStoreAccountToken,
          purchaseToken: 'signed-transaction-jws',
          signedTransactionInfo: 'signed-transaction-info',
          transactionId: providerTransactionId,
          originalTransactionId: providerSubscriptionId,
          nested: {
            appAccountToken: originalAppStoreAccountToken,
            providerTransactionId,
          },
        },
      });

      await db.insert(kilo_pass_store_events).values([
        {
          payment_provider: KiloPassPaymentProvider.AppStore,
          event_id: 'event-soft-delete',
          provider_subscription_id: providerSubscriptionId,
          provider_transaction_id: providerTransactionId,
          app_account_token: originalAppStoreAccountToken,
          product_id: 'kilopass.tier19.monthly.v1',
          environment: 'Sandbox',
          payload_json: {
            notificationType: 'DID_RENEW',
            signedTransactionInfo: 'signed-transaction-info',
            transaction: {
              appAccountToken: originalAppStoreAccountToken,
              providerSubscriptionId,
              providerTransactionId,
            },
            rawTransaction: {
              appAccountToken: originalAppStoreAccountToken,
              transactionId: providerTransactionId,
            },
          },
        },
        {
          payment_provider: KiloPassPaymentProvider.AppStore,
          event_id: 'event-other-user',
          provider_subscription_id: 'orig-other-user',
          provider_transaction_id: 'tx-other-user',
          app_account_token: otherUser.app_store_account_token,
          product_id: 'kilopass.tier19.monthly.v1',
          environment: 'Sandbox',
          payload_json: {
            transaction: {
              appAccountToken: otherUser.app_store_account_token,
              providerTransactionId: 'tx-other-user',
            },
          },
        },
      ]);

      await softDeleteUser(user.id);

      const softDeleted = await findUserById(user.id);
      expect(softDeleted?.app_store_account_token).toEqual(expect.any(String));
      expect(softDeleted?.app_store_account_token).not.toBe(originalAppStoreAccountToken);

      const [purchase] = await db
        .select()
        .from(kilo_pass_store_purchases)
        .where(eq(kilo_pass_store_purchases.kilo_user_id, user.id));
      expect(purchase?.app_account_token).toBeNull();
      expect(purchase?.purchase_token).toBeNull();
      expect(purchase?.provider_subscription_id).toBe(providerSubscriptionId);
      expect(purchase?.provider_transaction_id).toBe(providerTransactionId);

      const rawPurchasePayload = purchase?.raw_payload_json as Record<string, unknown>;
      expect(rawPurchasePayload.appAccountToken).toBeNull();
      expect(rawPurchasePayload.purchaseToken).toBeNull();
      expect(rawPurchasePayload.signedTransactionInfo).toBeNull();
      expect(rawPurchasePayload.transactionId).toBe(providerTransactionId);
      expect((rawPurchasePayload.nested as Record<string, unknown>).appAccountToken).toBeNull();

      const [event] = await db
        .select()
        .from(kilo_pass_store_events)
        .where(eq(kilo_pass_store_events.event_id, 'event-soft-delete'));
      expect(event?.app_account_token).toBeNull();
      expect(event?.provider_subscription_id).toBe(providerSubscriptionId);
      expect(event?.provider_transaction_id).toBe(providerTransactionId);

      const eventPayload = event?.payload_json as Record<string, unknown>;
      expect(eventPayload.signedTransactionInfo).toBeNull();
      expect((eventPayload.transaction as Record<string, unknown>).appAccountToken).toBeNull();
      expect((eventPayload.rawTransaction as Record<string, unknown>).appAccountToken).toBeNull();
      expect((eventPayload.transaction as Record<string, unknown>).providerTransactionId).toBe(
        providerTransactionId
      );

      const [otherEvent] = await db
        .select()
        .from(kilo_pass_store_events)
        .where(eq(kilo_pass_store_events.event_id, 'event-other-user'));
      if (!otherEvent) {
        throw new Error('Expected other user store event');
      }
      expect(otherEvent?.app_account_token).toBe(otherUser.app_store_account_token);
      expect(
        (
          (otherEvent.payload_json as Record<string, unknown>).transaction as Record<
            string,
            unknown
          >
        ).appAccountToken
      ).toBe(otherUser.app_store_account_token);
    });

    it('should clear block attribution on other users', async () => {
      const admin = await insertTestUser({ is_admin: true });
      const blockedUser = await insertTestUser();

      await db
        .update(kilocode_users)
        .set({
          blocked_reason: 'manual block',
          blocked_at: '2026-01-15T12:00:00.000Z',
          blocked_by_kilo_user_id: admin.id,
        })
        .where(eq(kilocode_users.id, blockedUser.id));

      await softDeleteUser(admin.id);

      const blockedUserAfter = await findUserById(blockedUser.id);
      expect(blockedUserAfter!.blocked_reason).toBe('manual block');
      expect(new Date(blockedUserAfter!.blocked_at ?? '').toISOString()).toBe(
        '2026-01-15T12:00:00.000Z'
      );
      expect(blockedUserAfter!.blocked_by_kilo_user_id).toBeNull();
    });

    it('should tombstone normalized email hashes and delete referral program records', async () => {
      const referrer = await insertTestUser({
        id: 'referrer-user',
        google_user_email: 'referrer@example.com',
        normalized_email: 'referrer@example.com',
      });
      const user = await insertTestUser({
        id: 'referee-user',
        google_user_email: 'referee@example.com',
        normalized_email: 'referee@example.com',
      });
      const touchId = randomUUID();
      const participantId = randomUUID();
      const kiloPassParticipantId = randomUUID();
      const conversionId = randomUUID();
      const decisionId = randomUUID();
      const rewardId = randomUUID();

      await db.insert(impact_attribution_touches).values({
        id: touchId,
        dedupe_key: 'touch-dedupe',
        user_id: user.id,
        touch_type: 'referral',
        provider: 'impact_advocate',
        opaque_tracking_value: 'sq-cookie',
        tracking_value_length: 9,
        is_tracking_value_accepted: true,
        touched_at: '2026-04-23T00:00:00.000Z',
        expires_at: '2026-05-23T00:00:00.000Z',
      });
      await db.insert(impact_advocate_participants).values([
        {
          id: participantId,
          program_key: 'kiloclaw',
          user_id: user.id,
          advocate_id: user.google_user_email,
          advocate_account_id: user.google_user_email,
          contact_email: user.google_user_email,
          registration_state: 'pending',
        },
        {
          id: kiloPassParticipantId,
          program_key: 'kilo_pass',
          user_id: user.id,
          advocate_id: user.google_user_email,
          advocate_account_id: user.google_user_email,
          contact_email: user.google_user_email,
          registration_state: 'pending',
        },
      ]);
      await db.insert(impact_advocate_registration_attempts).values([
        {
          program_key: 'kiloclaw',
          participant_id: participantId,
          dedupe_key: 'registration-dedupe-kiloclaw',
          opaque_cookie_value: 'sq-cookie',
          cookie_value_length: 9,
          delivery_state: 'queued',
          request_payload: { id: user.google_user_email, email: user.google_user_email },
        },
        {
          program_key: 'kilo_pass',
          participant_id: kiloPassParticipantId,
          dedupe_key: 'registration-dedupe-kilo-pass',
          opaque_cookie_value: 'sq-cookie-kilo-pass',
          cookie_value_length: 19,
          delivery_state: 'queued',
          request_payload: { id: user.google_user_email, email: user.google_user_email },
        },
      ]);
      await db.insert(impact_referrals).values({
        referee_user_id: user.id,
        referrer_user_id: referrer.id,
        source_touch_id: touchId,
      });
      await db.insert(impact_referral_conversions).values({
        id: conversionId,
        referee_user_id: user.id,
        referrer_user_id: referrer.id,
        source_touch_id: touchId,
        winning_touch_type: 'referral',
        source_payment_id: 'payment-123',
        qualified: true,
        converted_at: '2026-04-23T00:00:00.000Z',
      });
      await db.insert(impact_referral_reward_decisions).values({
        id: decisionId,
        conversion_id: conversionId,
        beneficiary_user_id: user.id,
        beneficiary_role: 'referee',
        outcome: 'granted',
        months_granted: 1,
      });
      await db.insert(impact_referral_rewards).values({
        id: rewardId,
        conversion_id: conversionId,
        decision_id: decisionId,
        beneficiary_user_id: user.id,
        beneficiary_role: 'referee',
        months_granted: 1,
        status: 'pending',
        earned_at: '2026-04-23T00:00:00.000Z',
      });
      await db.insert(impact_referral_reward_applications).values({
        reward_id: rewardId,
        beneficiary_user_id: user.id,
        previous_renewal_boundary: '2026-05-01T00:00:00.000Z',
        new_renewal_boundary: '2026-06-01T00:00:00.000Z',
        applied_at: '2026-04-23T00:00:00.000Z',
      });
      await db.insert(impact_advocate_reward_redemptions).values({
        reward_id: rewardId,
        dedupe_key: 'reward-redemption-dedupe',
        beneficiary_user_id: user.id,
        state: 'queued',
        request_payload: {
          lookup: {
            accountId: user.google_user_email,
            userId: user.google_user_email,
            rewardTypeFilter: 'CREDIT',
          },
          redemption: { amount: 1, unit: 'MONTH' },
        },
      });
      await db.insert(impact_conversion_reports).values({
        conversion_id: conversionId,
        dedupe_key: 'impact-report-dedupe',
        action_tracker_id: 71659,
        order_id: 'payment-123',
        state: 'queued',
      });

      await softDeleteUser(user.id);

      const [tombstone] = await db
        .select()
        .from(deleted_user_email_tombstones)
        .where(
          eq(
            deleted_user_email_tombstones.normalized_email_hash,
            hashNormalizedEmailForDeletionTombstone('referee@example.com')
          )
        );
      expect(tombstone).toBeDefined();

      const [touchCount] = await db
        .select({ count: count() })
        .from(impact_attribution_touches)
        .where(eq(impact_attribution_touches.user_id, user.id));
      expect(touchCount.count).toBe(0);

      const [participantCount] = await db
        .select({ count: count() })
        .from(impact_advocate_participants)
        .where(eq(impact_advocate_participants.user_id, user.id));
      expect(participantCount.count).toBe(0);

      const [registrationAttemptCount] = await db
        .select({ count: count() })
        .from(impact_advocate_registration_attempts);
      expect(registrationAttemptCount.count).toBe(0);

      const [redemptionCount] = await db
        .select({ count: count() })
        .from(impact_advocate_reward_redemptions)
        .where(eq(impact_advocate_reward_redemptions.beneficiary_user_id, user.id));
      expect(redemptionCount.count).toBe(0);

      const [conversionCount] = await db
        .select({ count: count() })
        .from(impact_referral_conversions)
        .where(eq(impact_referral_conversions.referee_user_id, user.id));
      expect(conversionCount.count).toBe(0);

      expect((await db.select({ count: count() }).from(impact_referrals))[0].count).toBe(0);
      expect((await db.select({ count: count() }).from(impact_referral_rewards))[0].count).toBe(0);
      expect(
        (await db.select({ count: count() }).from(impact_referral_reward_applications))[0].count
      ).toBe(0);
      expect((await db.select({ count: count() }).from(impact_conversion_reports))[0].count).toBe(
        0
      );
    });

    it('tombstones a legacy real email once when normalized_email is null', async () => {
      // Pre-0090 users can have NULL normalized_email but a real google_user_email.
      // Soft-delete must still record a tombstone so a re-registration of the
      // same email cannot bypass the previously-deleted-referee guard.
      const legacyUser = await insertTestUser({
        google_user_email: 'legacy-no-normalized@example.com',
        normalized_email: null,
        blocked_reason: 'deletion-in-progress at 2026-08-26T12:00:00.000Z',
      });

      await softDeleteUser(legacyUser.id);

      const deletedUser = await findUserById(legacyUser.id);
      expect(deletedUser).toMatchObject({
        google_user_email: `deleted+${legacyUser.id}@deleted.invalid`,
        normalized_email: null,
        blocked_reason: expect.stringMatching(/^soft-deleted at \d{4}-\d{2}-\d{2}T/),
      });
      const [tombstone] = await db
        .select()
        .from(deleted_user_email_tombstones)
        .where(
          eq(
            deleted_user_email_tombstones.normalized_email_hash,
            hashNormalizedEmailForDeletionTombstone('legacy-no-normalized@example.com')
          )
        );
      expect(tombstone).toBeDefined();

      await db.transaction(tx => anonymizeCloudUserData(tx, legacyUser.id));

      expect((await findUserById(legacyUser.id))?.blocked_reason).toBe(deletedUser?.blocked_reason);
      expect(await db.select().from(deleted_user_email_tombstones)).toEqual([tombstone]);
    });

    it('deletes auth providers and their stored and staged import proof', async () => {
      const user = await insertTestUser();
      const proof = {
        provider: 'google',
        providerAccountId: `google-${user.id}`,
        subject: `google-${user.id}`,
        issuer: 'https://accounts.google.com',
        clientId: 'local-google-registration',
        verifiedEmail: user.google_user_email,
        googleHostedDomain: null,
        observedAt: new Date().toISOString(),
      };
      await db.insert(user_auth_provider).values({
        kilo_user_id: user.id,
        provider: 'google',
        provider_account_id: `google-${user.id}`,
        email: user.google_user_email,
        avatar_url: user.google_user_image_url,
        uts_import_proof: proof,
      });
      await db.insert(uts_auth_import_handoffs).values({
        id: randomUUID(),
        user_id: user.id,
        observation: proof,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });

      await softDeleteUser(user.id);

      const providers = await db
        .select()
        .from(user_auth_provider)
        .where(eq(user_auth_provider.kilo_user_id, user.id));
      expect(providers).toHaveLength(0);
      expect(
        await db.query.uts_auth_import_handoffs.findFirst({
          where: eq(uts_auth_import_handoffs.user_id, user.id),
        })
      ).toBeUndefined();
    });

    it('should delete passkey credentials, passkey challenges and sign-in tickets for the user', async () => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();
      const now = new Date().toISOString();

      await db.insert(passkey_credentials).values([
        {
          kilo_user_id: user.id,
          credential_id: `credential-${user.id}`,
          public_key: 'public-key',
          name: 'Test Laptop',
        },
        {
          kilo_user_id: otherUser.id,
          credential_id: `credential-${otherUser.id}`,
          public_key: 'public-key',
        },
      ]);
      await db.insert(passkey_challenges).values([
        {
          id: randomUUID(),
          challenge: 'open-challenge',
          kind: 'registration',
          kilo_user_id: user.id,
          expires_at: now,
        },
        {
          id: randomUUID(),
          challenge: 'consumed-challenge',
          kind: 'registration',
          kilo_user_id: user.id,
          expires_at: now,
          consumed_at: now,
        },
        {
          id: randomUUID(),
          challenge: 'other-open-challenge',
          kind: 'authentication',
          kilo_user_id: otherUser.id,
          expires_at: now,
        },
      ]);
      await db.insert(passkey_sign_in_tickets).values([
        {
          ticket_hash: `open-ticket-${user.id}`,
          kilo_user_id: user.id,
          expires_at: now,
        },
        {
          ticket_hash: `consumed-ticket-${user.id}`,
          kilo_user_id: user.id,
          expires_at: now,
          consumed_at: now,
        },
        {
          ticket_hash: `other-ticket-${otherUser.id}`,
          kilo_user_id: otherUser.id,
          expires_at: now,
        },
      ]);

      await softDeleteUser(user.id);

      expect(
        await db
          .select()
          .from(passkey_credentials)
          .where(eq(passkey_credentials.kilo_user_id, user.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(passkey_credentials)
          .where(eq(passkey_credentials.kilo_user_id, otherUser.id))
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(passkey_challenges)
          .where(
            and(
              eq(passkey_challenges.kilo_user_id, user.id),
              isNull(passkey_challenges.consumed_at)
            )
          )
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(passkey_challenges)
          .where(
            and(
              eq(passkey_challenges.kilo_user_id, otherUser.id),
              isNull(passkey_challenges.consumed_at)
            )
          )
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(passkey_sign_in_tickets)
          .where(eq(passkey_sign_in_tickets.kilo_user_id, user.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(passkey_sign_in_tickets)
          .where(eq(passkey_sign_in_tickets.kilo_user_id, otherUser.id))
      ).toHaveLength(1);
    });

    it('should delete affiliate attributions for the user', async () => {
      const user1 = await insertTestUser();
      const user2 = await insertTestUser();

      await db.insert(user_affiliate_attributions).values([
        { user_id: user1.id, provider: 'impact', tracking_id: 'im_ref_user_1' },
        { user_id: user2.id, provider: 'impact', tracking_id: 'im_ref_user_2' },
      ]);

      await softDeleteUser(user1.id);

      expect(
        await db
          .select({ count: count() })
          .from(user_affiliate_attributions)
          .where(eq(user_affiliate_attributions.user_id, user1.id))
          .then(r => r[0].count)
      ).toBe(0);
      expect(
        await db
          .select({ count: count() })
          .from(user_affiliate_attributions)
          .where(eq(user_affiliate_attributions.user_id, user2.id))
          .then(r => r[0].count)
      ).toBe(1);
    });

    it('should delete affiliate events for the user', async () => {
      const user1 = await insertTestUser();
      const user2 = await insertTestUser();

      await db.insert(user_affiliate_events).values([
        {
          user_id: user1.id,
          provider: 'impact',
          event_type: 'signup',
          dedupe_key: `affiliate:impact:signup:${user1.id}`,
          delivery_state: 'queued',
          payload_json: {
            trackingId: 'impact-user-1',
            customerId: user1.id,
            customerEmailHash: 'hash-1',
            orderId: 'IR_AN_64_TS',
            eventDate: new Date().toISOString(),
          },
        },
        {
          user_id: user2.id,
          provider: 'impact',
          event_type: 'signup',
          dedupe_key: `affiliate:impact:signup:${user2.id}`,
          delivery_state: 'queued',
          payload_json: {
            trackingId: 'impact-user-2',
            customerId: user2.id,
            customerEmailHash: 'hash-2',
            orderId: 'IR_AN_64_TS',
            eventDate: new Date().toISOString(),
          },
        },
      ]);

      await softDeleteUser(user1.id);

      expect(
        await db
          .select({ count: count() })
          .from(user_affiliate_events)
          .where(eq(user_affiliate_events.user_id, user1.id))
          .then(r => r[0].count)
      ).toBe(0);
      expect(
        await db
          .select({ count: count() })
          .from(user_affiliate_events)
          .where(eq(user_affiliate_events.user_id, user2.id))
          .then(r => r[0].count)
      ).toBe(1);
    });

    it('should delete enrichment_data for the user', async () => {
      const user1 = await insertTestUser();
      const user2 = await insertTestUser();

      await db.insert(enrichment_data).values([
        { user_id: user1.id, github_enrichment_data: { login: 'testuser1' } },
        { user_id: user2.id, github_enrichment_data: { login: 'testuser2' } },
      ]);

      await softDeleteUser(user1.id);

      expect(
        await db
          .select({ count: count() })
          .from(enrichment_data)
          .where(eq(enrichment_data.user_id, user1.id))
          .then(r => r[0].count)
      ).toBe(0);
      expect(
        await db
          .select({ count: count() })
          .from(enrichment_data)
          .where(eq(enrichment_data.user_id, user2.id))
          .then(r => r[0].count)
      ).toBe(1);
    });

    it('should delete admin notes about the user', async () => {
      const user = await insertTestUser();
      await db.insert(user_admin_notes).values({
        kilo_user_id: user.id,
        note_content: 'Some admin note',
      });

      await softDeleteUser(user.id);

      expect(
        await db
          .select({ count: count() })
          .from(user_admin_notes)
          .where(eq(user_admin_notes.kilo_user_id, user.id))
          .then(r => r[0].count)
      ).toBe(0);
    });

    it('should delete referral codes but keep referral_code_usages', async () => {
      const user1 = await insertTestUser();
      const user2 = await insertTestUser();

      await db.insert(referral_codes).values([
        { kilo_user_id: user1.id, code: 'USER1CODE' },
        { kilo_user_id: user2.id, code: 'USER2CODE' },
      ]);

      await db.insert(referral_code_usages).values({
        referring_kilo_user_id: user1.id,
        redeeming_kilo_user_id: user2.id,
        code: 'USER1CODE',
      });

      await softDeleteUser(user1.id);

      // User1's referral code should be deleted
      expect(
        await db
          .select({ count: count() })
          .from(referral_codes)
          .where(eq(referral_codes.kilo_user_id, user1.id))
          .then(r => r[0].count)
      ).toBe(0);

      // Referral usage should be preserved (references the now-anonymized user)
      expect((await db.select({ count: count() }).from(referral_code_usages))[0].count).toBe(1);

      // User2's referral code should remain
      expect(
        await db
          .select({ count: count() })
          .from(referral_codes)
          .where(eq(referral_codes.kilo_user_id, user2.id))
          .then(r => r[0].count)
      ).toBe(1);
    });

    it('should delete github_install_states for the soft-deleted user', async () => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();

      // Insert install states for both users
      await db.insert(github_install_states).values([
        {
          token: 'soft-delete-test-token-' + Date.now(),
          kilo_user_id: user.id,
          owner_type: 'user',
          owner_id: user.id,
          github_app_type: 'standard',
          return_to: '/github-app',
          expires_at: new Date(Date.now() + 600_000).toISOString(),
        },
        {
          token: 'soft-delete-test-token-other-' + Date.now(),
          kilo_user_id: otherUser.id,
          owner_type: 'org',
          owner_id: 'org-999',
          github_app_type: 'lite',
          return_to: null,
          expires_at: new Date(Date.now() + 600_000).toISOString(),
        },
      ]);

      await softDeleteUser(user.id);

      // The deleted user's install states must be gone
      expect(
        await db
          .select({ count: count() })
          .from(github_install_states)
          .where(eq(github_install_states.kilo_user_id, user.id))
          .then(r => r[0].count)
      ).toBe(0);

      // The other user's install states must remain
      expect(
        await db
          .select({ count: count() })
          .from(github_install_states)
          .where(eq(github_install_states.kilo_user_id, otherUser.id))
          .then(r => r[0].count)
      ).toBe(1);
    });

    it('should delete organization memberships and usage data', async () => {
      const user1 = await insertTestUser();
      const user2 = await insertTestUser();

      const orgId = randomUUID();
      await db.insert(organizations).values({
        id: orgId,
        name: 'Test Org',
        stripe_customer_id: `stripe-org-${orgId}`,
        created_by_kilo_user_id: user1.id,
        plan: 'enterprise',
      });

      await db.insert(organization_memberships).values([
        {
          organization_id: orgId,
          kilo_user_id: user1.id,
          role: 'owner',
          joined_at: new Date().toISOString(),
        },
        {
          organization_id: orgId,
          kilo_user_id: user2.id,
          role: 'member',
          joined_at: new Date().toISOString(),
        },
      ]);

      await db.insert(organization_user_limits).values({
        organization_id: orgId,
        kilo_user_id: user1.id,
        limit_type: 'daily',
        microdollar_limit: 10_000_000,
      });

      await db.insert(organization_user_usage).values({
        organization_id: orgId,
        kilo_user_id: user1.id,
        usage_date: '2025-01-15',
        limit_type: 'daily',
        microdollar_usage: 5_000_000,
      });

      await softDeleteUser(user1.id);

      // User1's membership and usage data should be gone
      expect(
        await db
          .select({ count: count() })
          .from(organization_memberships)
          .where(eq(organization_memberships.kilo_user_id, user1.id))
          .then(r => r[0].count)
      ).toBe(0);
      expect((await db.select({ count: count() }).from(organization_user_limits))[0].count).toBe(0);
      expect((await db.select({ count: count() }).from(organization_user_usage))[0].count).toBe(0);

      // User2's membership should remain
      expect(
        await db
          .select({ count: count() })
          .from(organization_memberships)
          .where(eq(organization_memberships.kilo_user_id, user2.id))
          .then(r => r[0].count)
      ).toBe(1);

      // User1 row should still exist (soft-deleted)
      expect(await findUserById(user1.id)).toBeDefined();
    });

    it('should delete organization invitations sent by and addressed to the user', async () => {
      const user1 = await insertTestUser({ google_user_email: 'invitee@example.com' });
      const user2 = await insertTestUser();

      const orgId = randomUUID();
      await db.insert(organizations).values({
        id: orgId,
        name: 'Test Org',
        stripe_customer_id: `stripe-org-${orgId}`,
        plan: 'teams',
      });

      const futureDate = new Date(Date.now() + 1000 * 60 * 60 * 24).toISOString();

      // Invitation sent BY user1
      await db.insert(organization_invitations).values({
        organization_id: orgId,
        email: 'someone@example.com',
        role: 'member',
        invited_by: user1.id,
        token: 'token-from-user1',
        expires_at: futureDate,
      });

      // Invitation sent TO user1's email (user1 is the invitee)
      await db.insert(organization_invitations).values({
        organization_id: orgId,
        email: 'invitee@example.com',
        role: 'member',
        invited_by: user2.id,
        token: 'token-to-user1',
        expires_at: futureDate,
      });

      // Invitation for user2 (should not be affected)
      await db.insert(organization_invitations).values({
        organization_id: orgId,
        email: user2.google_user_email,
        role: 'member',
        invited_by: user2.id,
        token: 'token-for-user2',
        expires_at: futureDate,
      });

      expect((await db.select({ count: count() }).from(organization_invitations))[0].count).toBe(3);

      await softDeleteUser(user1.id);

      // Both invitations involving user1 should be deleted
      const remaining = await db.select().from(organization_invitations);
      expect(remaining).toHaveLength(1);
      expect(remaining[0].email).toBe(user2.google_user_email);
    });

    it('deletes pending and sending invite-email outbox rows for the user', async () => {
      const user1 = await insertTestUser({ google_user_email: 'outbox-invitee@example.com' });
      const user2 = await insertTestUser();

      const orgId = randomUUID();
      await db.insert(organizations).values({
        id: orgId,
        name: 'Test Org',
        stripe_customer_id: `stripe-org-${orgId}`,
        plan: 'teams',
      });

      const futureDate = new Date(Date.now() + 1000 * 60 * 60 * 24).toISOString();

      // Invitation sent BY user1
      const [byUser1] = await db
        .insert(organization_invitations)
        .values({
          organization_id: orgId,
          email: 'someone@example.com',
          role: 'member',
          invited_by: user1.id,
          token: 'outbox-token-from-user1',
          expires_at: futureDate,
        })
        .returning();

      // Invitation sent TO user1's email
      const [toUser1] = await db
        .insert(organization_invitations)
        .values({
          organization_id: orgId,
          email: 'outbox-invitee@example.com',
          role: 'member',
          invited_by: user2.id,
          token: 'outbox-token-to-user1',
          expires_at: futureDate,
        })
        .returning();

      // Invitation for user2 (unaffected)
      const [forUser2] = await db
        .insert(organization_invitations)
        .values({
          organization_id: orgId,
          email: user2.google_user_email,
          role: 'member',
          invited_by: user2.id,
          token: 'outbox-token-for-user2',
          expires_at: futureDate,
        })
        .returning();

      const payload = (invitationId: string, to: string) => ({
        invitationId,
        to,
        organizationName: 'Test Org',
        inviterName: 'Inviter',
        acceptInviteUrl: 'https://example.com/accept',
      });

      // pending outbox row for the invitation sent BY user1
      await db.insert(external_side_effect_outbox).values({
        invitation_id: byUser1.id,
        payload: payload(byUser1.id, 'someone@example.com'),
        status: 'pending',
      });

      // sending outbox row for the invitation sent TO user1's email
      await db.insert(external_side_effect_outbox).values({
        invitation_id: toUser1.id,
        payload: payload(toUser1.id, 'outbox-invitee@example.com'),
        status: 'sending',
      });

      // pending outbox row for user2's invitation (unaffected)
      await db.insert(external_side_effect_outbox).values({
        invitation_id: forUser2.id,
        payload: payload(forUser2.id, user2.google_user_email),
        status: 'pending',
      });

      await softDeleteUser(user1.id);

      const remainingOutbox = await db.select().from(external_side_effect_outbox);
      expect(remainingOutbox).toHaveLength(1);
      expect(remainingOutbox[0].invitation_id).toBe(forUser2.id);
    });

    it("deletes the user's partitioned webhook events, which no foreign key cascades into", async () => {
      const user1 = await insertTestUser();
      const user2 = await insertTestUser();
      await db.insert(webhook_events_v2).values(
        [user1.id, user2.id].map(userId => ({
          owned_by_user_id: userId,
          platform: 'github',
          event_type: 'pull_request',
          payload: { sender: { login: `login-${userId}` } },
          headers: {},
          event_signature: `delivery-${crypto.randomUUID()}`,
        }))
      );

      await softDeleteUser(user1.id);

      const remainingForDeletedUser = await db
        .select({ id: webhook_events_v2.id })
        .from(webhook_events_v2)
        .where(eq(webhook_events_v2.owned_by_user_id, user1.id));
      expect(remainingForDeletedUser).toHaveLength(0);
      const remainingForOtherUser = await db
        .select({ id: webhook_events_v2.id })
        .from(webhook_events_v2)
        .where(eq(webhook_events_v2.owned_by_user_id, user2.id));
      expect(remainingForOtherUser).toHaveLength(1);
    });

    it('deletes the bouncer credit-event outbox rows for the deleted user', async () => {
      const user1 = await insertTestUser();
      const user2 = await insertTestUser();

      await db.insert(bouncer_credit_event_outbox).values([
        {
          event_id: 'evt-deleted-user-pii',
          event_type: 'charge.attempted',
          user_id: user1.id,
          payload: {
            type: 'charge.attempted',
            eventId: 'evt-deleted-user-pii',
            userId: user1.id,
            ip: '203.0.113.9',
            cardFingerprint: 'fp-deleted-user',
          },
        },
        {
          event_id: 'evt-retained-user',
          event_type: 'charge.attempted',
          user_id: user2.id,
          payload: { type: 'charge.attempted', eventId: 'evt-retained-user', userId: user2.id },
        },
      ]);

      await softDeleteUser(user1.id);

      const remainingForDeletedUser = await db
        .select()
        .from(bouncer_credit_event_outbox)
        .where(eq(bouncer_credit_event_outbox.user_id, user1.id));
      expect(remainingForDeletedUser).toHaveLength(0);

      const remainingForOtherUser = await db
        .select()
        .from(bouncer_credit_event_outbox)
        .where(eq(bouncer_credit_event_outbox.user_id, user2.id));
      expect(remainingForOtherUser).toHaveLength(1);
    });

    it('deletes the bouncer usage-event outbox rows for the deleted user', async () => {
      const user1 = await insertTestUser();
      const user2 = await insertTestUser();

      await db.insert(bouncer_usage_event_outbox).values([
        {
          request_id: randomUUID(),
          user_id: user1.id,
          payload: { requestId: 'r1', accountId: `user:${user1.id}`, ip: '203.0.113.9' },
        },
        {
          request_id: randomUUID(),
          user_id: user2.id,
          payload: { requestId: 'r2', accountId: `user:${user2.id}` },
        },
      ]);

      await softDeleteUser(user1.id);

      const remainingForDeletedUser = await db
        .select()
        .from(bouncer_usage_event_outbox)
        .where(eq(bouncer_usage_event_outbox.user_id, user1.id));
      expect(remainingForDeletedUser).toHaveLength(0);

      const remainingForOtherUser = await db
        .select()
        .from(bouncer_usage_event_outbox)
        .where(eq(bouncer_usage_event_outbox.user_id, user2.id));
      expect(remainingForOtherUser).toHaveLength(1);
    });

    it('deletes the custom LLM data consents for the deleted user', async () => {
      const user1 = await insertTestUser();
      const user2 = await insertTestUser();
      const modelId = `acme/consent-${randomUUID()}`;

      await insertCustomLlmForTest(
        modelId,
        publicCustomLlmDefinition(['acme'], {
          public: {
            inference_providers: ['acme'],
            description: 'A public custom LLM',
            require_data_consent: true,
          },
        })
      );
      try {
        await db.insert(custom_llm_data_consents).values([
          { user_numeric_id: user1.user_numeric_id, model_id: modelId },
          { user_numeric_id: user2.user_numeric_id, model_id: modelId },
        ]);

        await softDeleteUser(user1.id);

        const remainingForDeletedUser = await db
          .select()
          .from(custom_llm_data_consents)
          .where(eq(custom_llm_data_consents.user_numeric_id, user1.user_numeric_id));
        expect(remainingForDeletedUser).toHaveLength(0);

        const remainingForOtherUser = await db
          .select()
          .from(custom_llm_data_consents)
          .where(eq(custom_llm_data_consents.user_numeric_id, user2.user_numeric_id));
        expect(remainingForOtherUser).toHaveLength(1);
      } finally {
        await deleteCustomLlmForTest(modelId);
      }
    });

    describe('UTS import erasure', () => {
      const originalDeployment = {
        VERCEL: process.env.VERCEL,
        VERCEL_ENV: process.env.VERCEL_ENV,
        VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
      };

      beforeEach(() => {
        delete process.env.VERCEL;
        delete process.env.VERCEL_ENV;
        delete process.env.VERCEL_TARGET_ENV;
      });
      afterEach(() => {
        if (originalDeployment.VERCEL === undefined) delete process.env.VERCEL;
        else process.env.VERCEL = originalDeployment.VERCEL;
        if (originalDeployment.VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
        else process.env.VERCEL_ENV = originalDeployment.VERCEL_ENV;
        if (originalDeployment.VERCEL_TARGET_ENV === undefined) {
          delete process.env.VERCEL_TARGET_ENV;
        } else {
          process.env.VERCEL_TARGET_ENV = originalDeployment.VERCEL_TARGET_ENV;
        }
      });

      it('scrubs the import relation and fails closed on lookup errors', async () => {
        const user = await insertTestUser();
        await db.execute(
          sql`ALTER TABLE ${uts_account_import_outbox} RENAME COLUMN user_id TO disabled_lookup_fixture`
        );
        try {
          await expect(softDeleteUser(user.id)).rejects.toThrow(
            'UTS account import cleanup failed'
          );
        } finally {
          await db.execute(
            sql`ALTER TABLE ${uts_account_import_outbox} RENAME COLUMN disabled_lookup_fixture TO user_id`
          );
        }
      });

      it('scrubs the raw UTS import ID without reopening the deletion fence', async () => {
        const user = await insertTestUser({ id: `oauth/deletion-fixture-${randomUUID()}` });
        await enqueueUtsAccountImport(user.id);
        const [queued] = await db
          .select()
          .from(uts_account_import_outbox)
          .where(eq(uts_account_import_outbox.user_id, user.id));
        if (!queued) throw new Error('Missing import fixture');
        const sameFence = eq(uts_account_import_outbox.subject_key, queued.subject_key);
        try {
          await softDeleteUser(user.id);
          await enqueueUtsAccountImport(user.id);
          const [deleted] = await db.select().from(uts_account_import_outbox).where(sameFence);
          expect(deleted).toMatchObject({
            subject_key: queued.subject_key,
            user_id: null,
            status: 'deleted',
            claim_id: null,
          });
          expect(
            await db
              .select()
              .from(uts_account_import_outbox)
              .where(eq(uts_account_import_outbox.user_id, user.id))
          ).toHaveLength(0);
        } finally {
          await db.delete(uts_account_import_outbox).where(sameFence);
        }
      });

      it('completes deletion when the optional UTS import relation does not exist', async () => {
        // Disable copy mode so the deletion path does not write authority markers while the
        // import relation is absent; scrub cleanup itself still runs.
        Object.assign(process.env, {
          VERCEL: '1' as const,
          VERCEL_ENV: 'preview',
          VERCEL_TARGET_ENV: 'preview',
        });
        const user = await insertTestUser();
        await db.execute(
          sql`ALTER TABLE ${uts_account_import_outbox} RENAME TO uts_import_outbox_fixture`
        );
        const report = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
          await softDeleteUser(user.id);
          const [deleted] = await db
            .select()
            .from(kilocode_users)
            .where(eq(kilocode_users.id, user.id));
          expect(deleted.google_user_name).toBe('Deleted User');
          expect(report).not.toHaveBeenCalled();
        } finally {
          report.mockRestore();
          await db.execute(
            sql`ALTER TABLE web_uts_import.uts_import_outbox_fixture RENAME TO uts_account_import_outbox`
          );
        }
      });

      it('skips absent rows and rolls back deletion when an existing row cannot be erased', async () => {
        const unqueued = await insertTestUser();
        const queued = await insertTestUser();
        await enqueueUtsAccountImport(queued.id);
        // Disable copy mode before deletion so authority markers do not touch the outbox rows
        // this fixture's trigger rejects.
        Object.assign(process.env, {
          VERCEL: '1' as const,
          VERCEL_ENV: 'preview',
          VERCEL_TARGET_ENV: 'preview',
        });
        await db.execute(sql`
        CREATE FUNCTION web_uts_import.reject_scrub_fixture() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'fixture dependency is missing' USING ERRCODE = '42P01'; END $$;
        CREATE TRIGGER reject_scrub_fixture BEFORE UPDATE ON ${uts_account_import_outbox}
        FOR EACH STATEMENT EXECUTE FUNCTION web_uts_import.reject_scrub_fixture();
      `);
        try {
          await softDeleteUser(unqueued.id);
          await expect(softDeleteUser(queued.id)).rejects.toThrow(
            'UTS account import cleanup failed'
          );
          const [unchanged] = await db
            .select()
            .from(kilocode_users)
            .where(eq(kilocode_users.id, queued.id));
          expect(unchanged).toMatchObject({
            google_user_email: queued.google_user_email,
            blocked_reason: queued.blocked_reason,
          });
          expect(
            await db
              .select({ status: uts_account_import_outbox.status })
              .from(uts_account_import_outbox)
              .where(eq(uts_account_import_outbox.user_id, queued.id))
          ).toEqual([{ status: 'pending' }]);
        } finally {
          await db.execute(
            sql`DROP TRIGGER reject_scrub_fixture ON ${uts_account_import_outbox}; DROP FUNCTION web_uts_import.reject_scrub_fixture()`
          );
        }
        const [pending] = await db
          .select({ key: uts_account_import_outbox.subject_key })
          .from(uts_account_import_outbox)
          .where(eq(uts_account_import_outbox.user_id, queued.id));
        if (!pending) throw new Error('Missing rollback fixture');
        await softDeleteUser(queued.id);
        const fence = eq(uts_account_import_outbox.subject_key, pending.key);
        expect(
          await db
            .select({
              status: uts_account_import_outbox.status,
              userId: uts_account_import_outbox.user_id,
            })
            .from(uts_account_import_outbox)
            .where(fence)
        ).toEqual([{ status: 'deleted', userId: null }]);
        await db.delete(uts_account_import_outbox).where(fence);
      });
    });

    it('should anonymize organization audit logs', async () => {
      const user = await insertTestUser();
      // A second member, so the suite can prove a row about someone else keeps
      // that person's address when the author's account is deleted.
      const otherUser = await insertTestUser();
      const orgId = randomUUID();
      await db.insert(organizations).values({
        id: orgId,
        name: 'Test Org',
        stripe_customer_id: `stripe-org-${orgId}`,
        plan: 'teams',
      });

      await db.insert(organization_audit_logs).values({
        organization_id: orgId,
        action: 'organization.user.accept_invite',
        actor_id: user.id,
        actor_email: user.google_user_email,
        actor_name: user.google_user_name,
        message: 'User joined org',
        // A row whose structured detail names a member's address. The address
        // must not survive the deletion, and the row's English message does.
        details: { id: 'invite.accepted', email: user.google_user_email },
      });

      await db.insert(organization_audit_logs).values({
        organization_id: orgId,
        action: 'organization.user.send_invite',
        actor_id: user.id,
        actor_email: user.google_user_email,
        actor_name: user.google_user_name,
        message: `Invited ${otherUser.google_user_email} as member`,
        details: { id: 'invite.sent', email: otherUser.google_user_email, role: 'member' },
      });

      // A detail whose address sits in an array rather than a scalar field: the
      // minimum-balance alert stores its recipients as `emails`. The deleted
      // member's entry goes; the other member's stays.
      await db.insert(organization_audit_logs).values({
        organization_id: orgId,
        action: 'organization.settings.change',
        actor_id: otherUser.id,
        actor_email: otherUser.google_user_email,
        actor_name: otherUser.google_user_name,
        message: 'Minimum balance alert enabled',
        details: {
          id: 'setting.minimumBalanceAlert',
          enabled: true,
          threshold: 10,
          emails: [user.google_user_email, otherUser.google_user_email],
        },
      });

      // A second alert row names the deleted address alone, so scrubbing it
      // empties the list. The key is dropped there rather than written as `[]`,
      // because the row's sentence names the recipients and an empty list would
      // leave it dangling.
      await db.insert(organization_audit_logs).values({
        organization_id: orgId,
        action: 'organization.settings.change',
        actor_id: otherUser.id,
        actor_email: otherUser.google_user_email,
        actor_name: otherUser.google_user_name,
        message: 'Minimum balance alert enabled for one recipient',
        details: {
          id: 'setting.minimumBalanceAlert',
          enabled: true,
          threshold: 25,
          emails: [user.google_user_email],
        },
      });

      await softDeleteUser(user.id);

      const logs = await db
        .select()
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, orgId));
      expect(logs).toHaveLength(4);
      for (const log of logs.filter(entry => entry.actor_id === user.id)) {
        expect(log.actor_email).toBeNull();
        expect(log.actor_name).toBeNull();
        expect(log.actor_id).toBe(user.id); // actor_id preserved for reference
      }
      const own = logs.find(log => log.action === 'organization.user.accept_invite');
      expect(own?.message).toBe('User joined org'); // message preserved
      // The structured detail keeps its event, and no longer carries the address.
      expect(own?.details).toEqual({ id: 'invite.accepted' });
      // A row about another member keeps that member's address: redaction is by
      // the address a detail names, not by who authored the row.
      const [otherSubject] = logs.filter(log => log.action === 'organization.user.send_invite');
      expect(otherSubject.details).toEqual({
        id: 'invite.sent',
        email: otherUser.google_user_email,
        role: 'member',
      });
      // The array field is scrubbed too, and every other detail key survives.
      // `toEqual` is exact, so the second row's missing `emails` key is what
      // proves the emptied list was dropped rather than written as `[]`.
      const alerts = logs.filter(log => log.action === 'organization.settings.change');
      expect(alerts).toHaveLength(2);
      expect(alerts.map(entry => entry.details)).toEqual(
        expect.arrayContaining([
          {
            id: 'setting.minimumBalanceAlert',
            enabled: true,
            threshold: 10,
            emails: [otherUser.google_user_email],
          },
          {
            id: 'setting.minimumBalanceAlert',
            enabled: true,
            threshold: 25,
          },
        ])
      );
    });

    it('should clear organization group attribution fields', async () => {
      const actor = await insertTestUser();
      const member = await insertTestUser();
      const [organization] = await db
        .insert(organizations)
        .values({ name: 'Group attribution org', plan: 'enterprise' })
        .returning();
      await db.insert(organization_memberships).values([
        { organization_id: organization.id, kilo_user_id: actor.id, role: 'member' },
        { organization_id: organization.id, kilo_user_id: member.id, role: 'member' },
      ]);
      const [group] = await db
        .insert(organization_groups)
        .values({
          organization_id: organization.id,
          name: 'Engineering',
          created_by_kilo_user_id: actor.id,
        })
        .returning();
      await db.insert(organization_group_memberships).values({
        organization_id: organization.id,
        group_id: group.id,
        kilo_user_id: member.id,
        assigned_by_kilo_user_id: actor.id,
      });
      await db.insert(organization_group_policy_settings).values({
        organization_id: organization.id,
        updated_by_kilo_user_id: actor.id,
      });

      await softDeleteUser(actor.id);

      const [storedGroup] = await db
        .select()
        .from(organization_groups)
        .where(eq(organization_groups.id, group.id));
      const [storedAssignment] = await db
        .select()
        .from(organization_group_memberships)
        .where(eq(organization_group_memberships.group_id, group.id));
      const [storedSettings] = await db
        .select()
        .from(organization_group_policy_settings)
        .where(eq(organization_group_policy_settings.organization_id, organization.id));
      expect(storedGroup.created_by_kilo_user_id).toBeNull();
      expect(storedAssignment.assigned_by_kilo_user_id).toBeNull();
      expect(storedSettings.updated_by_kilo_user_id).toBeNull();
    });

    it('should clear the creator of organization guardrails but keep the policy', async () => {
      const actor = await insertTestUser();
      const [organization] = await db
        .insert(organizations)
        .values({ name: 'Guardrail attribution org', plan: 'enterprise' })
        .returning();
      const [guardrail] = await db
        .insert(organization_guardrails)
        .values({
          organization_id: organization.id,
          type: 'mcp',
          identity_key: 'npm:example-server',
          name: 'Example server',
          config: {
            kind: 'package',
            ecosystem: 'npm',
            identifier: 'example-server',
            version_spec: null,
          },
          source: { registry: 'custom', id: null },
          created_by_kilo_user_id: actor.id,
        })
        .returning();

      await softDeleteUser(actor.id);

      const [stored] = await db
        .select()
        .from(organization_guardrails)
        .where(eq(organization_guardrails.id, guardrail.id));
      expect(stored.created_by_kilo_user_id).toBeNull();
      expect(stored.identity_key).toBe('npm:example-server');
      expect(stored.name).toBe('Example server');
    });

    it('should anonymize security audit logs where user is actor', async () => {
      const user = await insertTestUser();
      const orgId = randomUUID();
      await db.insert(organizations).values({
        id: orgId,
        name: 'Test Org',
        stripe_customer_id: `stripe-org-${orgId}`,
        plan: 'teams',
      });

      await db.insert(security_audit_log).values({
        owned_by_organization_id: orgId,
        actor_id: user.id,
        actor_email: user.google_user_email,
        actor_name: user.google_user_name,
        actor_type: SecurityAuditLogActorType.CustomerUser,
        action: SecurityAuditLogAction.FindingDismissed,
        resource_type: 'security_finding',
        resource_id: randomUUID(),
      });

      await softDeleteUser(user.id);

      const logs = await db
        .select()
        .from(security_audit_log)
        .where(eq(security_audit_log.actor_id, user.id));
      expect(logs).toHaveLength(1);
      expect(logs[0].actor_email).toBeNull();
      expect(logs[0].actor_name).toBeNull();
      expect(logs[0].actor_id).toBe(user.id); // actor_id preserved
      expect(logs[0].actor_type).toBe(SecurityAuditLogActorType.CustomerUser);
      expect(logs[0].action).toBe(SecurityAuditLogAction.FindingDismissed); // action preserved
    });

    it('should anonymize kiloclaw admin audit logs where user is actor', async () => {
      const user = await insertTestUser();

      await db.insert(kiloclaw_admin_audit_logs).values({
        action: 'kiloclaw.volume.reassociate',
        actor_id: user.id,
        actor_email: user.google_user_email,
        actor_name: user.google_user_name,
        target_user_id: 'some-other-user',
        message: 'Volume reassociated',
      });

      await softDeleteUser(user.id);

      const logs = await db
        .select()
        .from(kiloclaw_admin_audit_logs)
        .where(eq(kiloclaw_admin_audit_logs.actor_id, user.id));
      expect(logs).toHaveLength(1);
      expect(logs[0].actor_email).toBeNull();
      expect(logs[0].actor_name).toBeNull();
      expect(logs[0].actor_id).toBe(user.id);
      expect(logs[0].target_user_id).toBe('some-other-user'); // not anonymized (different user)
    });

    it('should anonymize model eval ingest promoter email', async () => {
      const promoter = await insertTestUser();
      const otherPromoter = await insertTestUser();

      await db.insert(model_eval_ingestions).values([
        {
          bench_eval_name: 'soft-delete-promoter-eval',
          bench_eval_url: 'https://bench.example.com/jobs/soft-delete-promoter-eval',
          provider: 'kilo',
          model: 'kilo/openai/gpt-5.5',
          variant: null,
          task_source: 'terminal-bench',
          n_total_trials: 4,
          total_score: 1.5,
          overall_score: 0.375,
          n_errored: 0,
          promoted_at: new Date('2026-05-14T10:00:00.000Z').toISOString(),
          promoted_by_email: promoter.google_user_email,
          promotion_note: null,
        },
        {
          bench_eval_name: 'retained-promoter-eval',
          bench_eval_url: 'https://bench.example.com/jobs/retained-promoter-eval',
          provider: 'kilo',
          model: 'kilo/openai/gpt-5.5',
          variant: null,
          task_source: 'swebench-verified',
          n_total_trials: 4,
          total_score: 2,
          overall_score: 0.5,
          n_errored: 0,
          promoted_at: new Date('2026-05-14T11:00:00.000Z').toISOString(),
          promoted_by_email: otherPromoter.google_user_email,
          promotion_note: null,
        },
      ]);

      await softDeleteUser(promoter.id);

      const rows = await db
        .select({
          benchEvalName: model_eval_ingestions.bench_eval_name,
          promoterEmail: model_eval_ingestions.promoted_by_email,
        })
        .from(model_eval_ingestions);
      const anonymized = rows.find(row => row.benchEvalName === 'soft-delete-promoter-eval');
      const retained = rows.find(row => row.benchEvalName === 'retained-promoter-eval');

      expect(anonymized?.promoterEmail).toBe(`deleted+${promoter.id}@deleted.invalid`);
      expect(retained?.promoterEmail).toBe(otherPromoter.google_user_email);
    });

    it('should anonymize kiloclaw admin audit logs where user is target', async () => {
      const targetUser = await insertTestUser();
      const adminUser = await insertTestUser();

      await db.insert(kiloclaw_admin_audit_logs).values({
        action: 'kiloclaw.volume.reassociate',
        actor_id: adminUser.id,
        actor_email: adminUser.google_user_email,
        actor_name: adminUser.google_user_name,
        target_user_id: targetUser.id,
        message: 'Volume reassociated',
      });

      await softDeleteUser(targetUser.id);

      const logs = await db
        .select()
        .from(kiloclaw_admin_audit_logs)
        .where(eq(kiloclaw_admin_audit_logs.actor_id, adminUser.id));
      expect(logs).toHaveLength(1);
      expect(logs[0].target_user_id).toBe('deleted-user');
      expect(logs[0].actor_email).toBe(adminUser.google_user_email); // admin not anonymized
    });

    it('should anonymize admin action audit logs where user is actor', async () => {
      const adminUser = await insertTestUser();

      await db.insert(admin_action_audit_logs).values({
        action: 'user.api_key.reset',
        actor_id: adminUser.id,
        actor_email: adminUser.google_user_email,
        actor_name: adminUser.google_user_name,
        target_type: 'user',
        target_id: 'some-other-user',
        message: 'API key reset',
      });

      await softDeleteUser(adminUser.id);

      const logs = await db
        .select()
        .from(admin_action_audit_logs)
        .where(eq(admin_action_audit_logs.actor_id, adminUser.id));
      expect(logs).toHaveLength(1);
      expect(logs[0].actor_email).toBeNull();
      expect(logs[0].actor_name).toBeNull();
      expect(logs[0].target_id).toBe('some-other-user');
    });

    it('should anonymize admin action audit logs where user is the target', async () => {
      const targetUser = await insertTestUser();
      const adminUser = await insertTestUser();

      await db.insert(admin_action_audit_logs).values([
        {
          action: 'user.api_key.reset',
          actor_id: adminUser.id,
          actor_email: adminUser.google_user_email,
          actor_name: adminUser.google_user_name,
          target_type: 'user',
          target_id: targetUser.id,
          message: 'API key reset',
        },
        {
          action: 'organization.create',
          actor_id: adminUser.id,
          actor_email: adminUser.google_user_email,
          actor_name: adminUser.google_user_name,
          target_type: 'organization',
          target_id: targetUser.id,
          message: 'Organization created',
        },
      ]);

      await softDeleteUser(targetUser.id);

      const logs = await db
        .select()
        .from(admin_action_audit_logs)
        .where(eq(admin_action_audit_logs.actor_id, adminUser.id));
      expect(logs).toHaveLength(2);
      const userTargeted = logs.find(log => log.target_type === 'user');
      const orgTargeted = logs.find(log => log.target_type === 'organization');
      expect(userTargeted?.target_id).toBe('deleted-user');
      expect(userTargeted?.actor_email).toBe(adminUser.google_user_email);
      expect(orgTargeted?.target_id).toBe(targetUser.id);
    });

    it('should anonymize auth audit logs naming the user or the hash of their email', async () => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();
      const userEmailHash = await authAuditEmailHash(user.google_user_email);
      const otherEmailHash = await authAuditEmailHash(otherUser.google_user_email);

      await db.insert(auth_audit_logs).values([
        {
          action: 'auth.sign_in',
          outcome: 'success',
          user_id: user.id,
          method: 'google',
          subject_email_hash: userEmailHash,
          metadata: { marker: 'own-sign-in' },
        },
        {
          action: 'auth.sign_in',
          outcome: 'failure',
          method: 'magic_link',
          failure_reason: 'invalid_code',
          subject_email_hash: userEmailHash,
          metadata: { marker: 'unresolved-attempt' },
        },
        {
          action: 'auth.sign_in',
          outcome: 'success',
          user_id: otherUser.id,
          subject_email_hash: otherEmailHash,
          metadata: { marker: 'other-user' },
        },
      ]);

      await softDeleteUser(user.id);

      // Other tests in this file write auth rows of their own (a sign-in that
      // links a method); only the rows inserted above are under test.
      const rows = (await db.select().from(auth_audit_logs)).filter(
        row => row.metadata?.marker !== undefined
      );
      const byMarker = new Map(rows.map(row => [row.metadata?.marker, row]));
      expect(rows).toHaveLength(3);
      expect(byMarker.get('own-sign-in')).toMatchObject({
        user_id: 'deleted-user',
        subject_email_hash: null,
      });
      expect(byMarker.get('unresolved-attempt')).toMatchObject({
        user_id: null,
        subject_email_hash: null,
      });
      expect(byMarker.get('other-user')).toMatchObject({
        user_id: otherUser.id,
        subject_email_hash: otherEmailHash,
      });
    });

    it('should clear auth audit hashes of a linked provider email that differs from the primary', async () => {
      const user = await insertTestUser({
        google_user_email: `primary-${crypto.randomUUID()}@example.com`,
      });
      const providerEmail = `provider-${crypto.randomUUID()}@example.org`;
      await db.insert(user_auth_provider).values({
        kilo_user_id: user.id,
        provider: 'github',
        provider_account_id: `github-${user.id}`,
        email: providerEmail,
        avatar_url: '',
        hosted_domain: null,
      });
      const [inserted] = await db
        .insert(auth_audit_logs)
        .values({
          action: 'auth.sign_in',
          outcome: 'failure',
          method: 'github',
          failure_reason: 'account_blocked',
          subject_email_hash: await authAuditEmailHash(providerEmail),
          metadata: { marker: 'provider-attempt' },
        })
        .returning({ id: auth_audit_logs.id });

      await softDeleteUser(user.id);

      const [row] = await db
        .select()
        .from(auth_audit_logs)
        .where(eq(auth_audit_logs.id, inserted.id));
      expect(row).toMatchObject({
        user_id: null,
        subject_email_hash: null,
        metadata: { marker: 'provider-attempt' },
      });
    });

    it('should keep the auth audit hash on a row another live account owns', async () => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();
      // The other account signed in with an address the deleted user also holds,
      // e.g. after it changed hands.
      const sharedHash = await authAuditEmailHash(user.google_user_email);
      const [inserted] = await db
        .insert(auth_audit_logs)
        .values({
          action: 'auth.sign_in',
          outcome: 'success',
          user_id: otherUser.id,
          subject_email_hash: sharedHash,
          metadata: { marker: 'other-account' },
        })
        .returning({ id: auth_audit_logs.id });

      await softDeleteUser(user.id);

      const [row] = await db
        .select()
        .from(auth_audit_logs)
        .where(eq(auth_audit_logs.id, inserted.id));
      expect(row).toMatchObject({ user_id: otherUser.id, subject_email_hash: sharedHash });
    });

    it('should retain kiloclaw_scheduled_action_targets after soft-delete (anonymized FK)', async () => {
      // Per the GDPR policy in softDeleteUser's doc-comment, scheduled
      // action targets are retained operational records. The user_id FK
      // continues to reference the (now anonymized) kilocode_users row.
      // No PII is stored directly on the target row.
      const user = await insertTestUser();
      const adminUser = await insertTestUser();

      const [instance] = await db
        .insert(kiloclaw_instances)
        .values({
          user_id: user.id,
          sandbox_id: `test-sdu-scheduled-${Date.now()}`,
        })
        .returning({ id: kiloclaw_instances.id });

      // Mark destroyed so softDeleteUser preconditions pass.
      await db
        .update(kiloclaw_instances)
        .set({ destroyed_at: new Date().toISOString() })
        .where(eq(kiloclaw_instances.id, instance.id));

      const [action] = await db
        .insert(kiloclaw_scheduled_actions)
        .values({
          action_type: 'scheduled_restart',
          status: 'completed',
          created_by: adminUser.id,
          total_count: 1,
          applied_count: 1,
          completed_at: new Date().toISOString(),
        })
        .returning({ id: kiloclaw_scheduled_actions.id });

      const [stage] = await db
        .insert(kiloclaw_scheduled_action_stages)
        .values({
          scheduled_action_id: action.id,
          stage_index: 0,
          scheduled_at: new Date().toISOString(),
          status: 'completed',
          applied_count: 1,
        })
        .returning({ id: kiloclaw_scheduled_action_stages.id });

      await db.insert(kiloclaw_scheduled_action_targets).values({
        scheduled_action_id: action.id,
        stage_id: stage.id,
        instance_id: instance.id,
        user_id: user.id,
        status: 'applied',
      });

      await expect(softDeleteUser(user.id)).resolves.toBeUndefined();

      // Target row still references the (now anonymized) user. The FK is
      // intentionally retained — no scrub on this table.
      const targets = await db
        .select()
        .from(kiloclaw_scheduled_action_targets)
        .where(eq(kiloclaw_scheduled_action_targets.user_id, user.id));
      expect(targets).toHaveLength(1);
      expect(targets[0].status).toBe('applied');
    });

    it('should clear admin_size_override on the deleted user\u2019s destroyed instances and on instances where the deleted user was the admin actor', async () => {
      // The kiloclaw_instances.admin_size_override JSONB carries the admin's
      // email and free-form reason text — both PII. Clear it on:
      //   (a) the deleted user's own destroyed instances (retained for audit)
      //   (b) ANY instance where the deleted user was the admin actor —
      //       their email/reason is their PII regardless of which user's
      //       instance it targeted.
      const targetUser = await insertTestUser();
      const adminUser = await insertTestUser();
      const otherCustomer = await insertTestUser();

      // (a) target user's own destroyed instance with an override set
      const [targetInstance] = await db
        .insert(kiloclaw_instances)
        .values({
          user_id: targetUser.id,
          sandbox_id: `test-sdu-override-target-${Date.now()}`,
          destroyed_at: new Date().toISOString(),
          admin_size_override: {
            size: { cpus: 4, memory_mb: 8192, cpu_kind: 'performance' },
            reason: 'OOM ticket #1234 mentioning sensitive context',
            actorId: adminUser.id,
            actorEmail: adminUser.google_user_email,
            setAt: 1700000000000,
          },
        })
        .returning({ id: kiloclaw_instances.id });

      // (b) someone else's active instance where adminUser was the actor
      const [otherInstance] = await db
        .insert(kiloclaw_instances)
        .values({
          user_id: otherCustomer.id,
          sandbox_id: `test-sdu-override-other-${Date.now()}`,
          admin_size_override: {
            size: { cpus: 4, memory_mb: 16384, cpu_kind: 'performance' },
            reason: 'support upgrade by adminUser',
            actorId: adminUser.id,
            actorEmail: adminUser.google_user_email,
            setAt: 1700000000000,
          },
        })
        .returning({ id: kiloclaw_instances.id });

      // Control: an unrelated instance with a different admin actor.
      const unrelatedAdmin = await insertTestUser();
      const [unrelatedInstance] = await db
        .insert(kiloclaw_instances)
        .values({
          user_id: otherCustomer.id,
          sandbox_id: `test-sdu-override-unrelated-${Date.now()}`,
          admin_size_override: {
            size: { cpus: 4, memory_mb: 8192, cpu_kind: 'performance' },
            reason: 'unrelated override',
            actorId: unrelatedAdmin.id,
            actorEmail: unrelatedAdmin.google_user_email,
            setAt: 1700000000001,
          },
        })
        .returning({ id: kiloclaw_instances.id });

      // Soft-delete the target user (case a) AND the admin user (case b).
      await softDeleteUser(targetUser.id);
      await softDeleteUser(adminUser.id);

      const [targetRow] = await db
        .select({ override: kiloclaw_instances.admin_size_override })
        .from(kiloclaw_instances)
        .where(eq(kiloclaw_instances.id, targetInstance.id));
      expect(targetRow?.override).toBeNull();

      const [otherRow] = await db
        .select({ override: kiloclaw_instances.admin_size_override })
        .from(kiloclaw_instances)
        .where(eq(kiloclaw_instances.id, otherInstance.id));
      expect(otherRow?.override).toBeNull();

      // Control row's override is untouched — different admin actor.
      const [unrelatedRow] = await db
        .select({ override: kiloclaw_instances.admin_size_override })
        .from(kiloclaw_instances)
        .where(eq(kiloclaw_instances.id, unrelatedInstance.id));
      expect(unrelatedRow).toBeDefined();
      expect(unrelatedRow.override).not.toBeNull();
      const unrelatedOverride = unrelatedRow.override as { actorId: string };
      expect(unrelatedOverride.actorId).toBe(unrelatedAdmin.id);
    });

    it('should anonymize credit_campaigns created_by_kilo_user_id', async () => {
      const creator = await insertTestUser();
      const otherAdmin = await insertTestUser();

      await db.insert(credit_campaigns).values([
        {
          slug: 'sdu-mine',
          credit_category: 'c-sdu-mine',
          amount_microdollars: 1_000_000,
          total_redemptions_allowed: 10,
          description: 'campaign created by soft-deleted user',
          created_by_kilo_user_id: creator.id,
        },
        {
          slug: 'sdu-other',
          credit_category: 'c-sdu-other',
          amount_microdollars: 1_000_000,
          total_redemptions_allowed: 10,
          description: 'campaign created by another admin',
          created_by_kilo_user_id: otherAdmin.id,
        },
      ]);

      await softDeleteUser(creator.id);

      const mine = await db
        .select()
        .from(credit_campaigns)
        .where(eq(credit_campaigns.slug, 'sdu-mine'));
      expect(mine[0].created_by_kilo_user_id).toBe('deleted-user');

      const other = await db
        .select()
        .from(credit_campaigns)
        .where(eq(credit_campaigns.slug, 'sdu-other'));
      expect(other[0].created_by_kilo_user_id).toBe(otherAdmin.id);
    });

    it('should delete security_analysis_owner_state rows for the user', async () => {
      const user1 = await insertTestUser();
      const user2 = await insertTestUser();

      await db.insert(security_analysis_owner_state).values([
        {
          owned_by_user_id: user1.id,
          auto_analysis_enabled_at: new Date().toISOString(),
        },
        {
          owned_by_user_id: user2.id,
          auto_analysis_enabled_at: new Date().toISOString(),
        },
      ]);

      await softDeleteUser(user1.id);

      expect(
        await db
          .select({ count: count() })
          .from(security_analysis_owner_state)
          .where(eq(security_analysis_owner_state.owned_by_user_id, user1.id))
          .then(r => r[0].count)
      ).toBe(0);
      expect(
        await db
          .select({ count: count() })
          .from(security_analysis_owner_state)
          .where(eq(security_analysis_owner_state.owned_by_user_id, user2.id))
          .then(r => r[0].count)
      ).toBe(1);
    });

    it('should delete personal Security Agent command and repository sync rows', async () => {
      const user1 = await insertTestUser();
      const user2 = await insertTestUser();

      await db.insert(security_agent_commands).values([
        { command_type: 'sync', origin: 'manual', owned_by_user_id: user1.id },
        { command_type: 'sync', origin: 'manual', owned_by_user_id: user2.id },
      ]);
      await db.insert(security_agent_repository_sync_state).values([
        {
          owned_by_user_id: user1.id,
          repo_full_name: 'kilo-org/cloud-user-1',
          last_attempted_at: new Date().toISOString(),
        },
        {
          owned_by_user_id: user2.id,
          repo_full_name: 'kilo-org/cloud-user-2',
          last_attempted_at: new Date().toISOString(),
        },
      ]);

      await softDeleteUser(user1.id);

      expect(
        await db
          .select({ count: count() })
          .from(security_agent_commands)
          .where(eq(security_agent_commands.owned_by_user_id, user1.id))
          .then(r => r[0].count)
      ).toBe(0);
      expect(
        await db
          .select({ count: count() })
          .from(security_agent_repository_sync_state)
          .where(eq(security_agent_repository_sync_state.owned_by_user_id, user1.id))
          .then(r => r[0].count)
      ).toBe(0);
      expect(
        await db
          .select({ count: count() })
          .from(security_agent_commands)
          .where(eq(security_agent_commands.owned_by_user_id, user2.id))
          .then(r => r[0].count)
      ).toBe(1);
      expect(
        await db
          .select({ count: count() })
          .from(security_agent_repository_sync_state)
          .where(eq(security_agent_repository_sync_state.owned_by_user_id, user2.id))
          .then(r => r[0].count)
      ).toBe(1);
    });

    it('should remove security_analysis_queue rows via security_findings cascade', async () => {
      const user1 = await insertTestUser();
      const user2 = await insertTestUser();

      const [finding1] = await db
        .insert(security_findings)
        .values({
          owned_by_user_id: user1.id,
          repo_full_name: 'kilo-org/cloud-user-1',
          source: 'dependabot',
          source_id: `source-${randomUUID()}`,
          severity: 'high',
          package_name: 'zod',
          package_ecosystem: 'npm',
          title: 'User1 finding',
        })
        .returning();

      const [finding2] = await db
        .insert(security_findings)
        .values({
          owned_by_user_id: user2.id,
          repo_full_name: 'kilo-org/cloud-user-2',
          source: 'dependabot',
          source_id: `source-${randomUUID()}`,
          severity: 'medium',
          package_name: 'drizzle-orm',
          package_ecosystem: 'npm',
          title: 'User2 finding',
        })
        .returning();

      await db.insert(security_analysis_queue).values([
        {
          finding_id: finding1.id,
          owned_by_user_id: user1.id,
          queue_status: 'queued',
          severity_rank: 1,
          queued_at: new Date().toISOString(),
        },
        {
          finding_id: finding2.id,
          owned_by_user_id: user2.id,
          queue_status: 'queued',
          severity_rank: 2,
          queued_at: new Date().toISOString(),
        },
      ]);

      await softDeleteUser(user1.id);

      expect(
        await db
          .select({ count: count() })
          .from(security_findings)
          .where(eq(security_findings.owned_by_user_id, user1.id))
          .then(r => r[0].count)
      ).toBe(0);
      expect(
        await db
          .select({ count: count() })
          .from(security_analysis_queue)
          .where(eq(security_analysis_queue.finding_id, finding1.id))
          .then(r => r[0].count)
      ).toBe(0);

      expect(
        await db
          .select({ count: count() })
          .from(security_findings)
          .where(eq(security_findings.owned_by_user_id, user2.id))
          .then(r => r[0].count)
      ).toBe(1);
      expect(
        await db
          .select({ count: count() })
          .from(security_analysis_queue)
          .where(eq(security_analysis_queue.finding_id, finding2.id))
          .then(r => r[0].count)
      ).toBe(1);
    });

    it('should delete user-owned remediations and scrub retained remediation actor references', async () => {
      const user1 = await insertTestUser();
      const [organization] = await db
        .insert(organizations)
        .values({ name: 'Security remediation GDPR org' })
        .returning({ id: organizations.id });
      if (!organization) throw new Error('Failed to create security remediation GDPR org');

      const [userFinding] = await db
        .insert(security_findings)
        .values({
          owned_by_user_id: user1.id,
          repo_full_name: 'kilo-org/remediation-user',
          source: 'dependabot',
          source_id: `user-source-${randomUUID()}`,
          severity: 'high',
          package_name: 'zod',
          package_ecosystem: 'npm',
          title: 'User remediation finding',
          analysis_status: 'completed',
          analysis_completed_at: new Date().toISOString(),
        })
        .returning();
      const [orgFinding] = await db
        .insert(security_findings)
        .values({
          owned_by_organization_id: organization.id,
          repo_full_name: 'kilo-org/remediation-org',
          source: 'dependabot',
          source_id: `org-source-${randomUUID()}`,
          severity: 'critical',
          package_name: 'drizzle-orm',
          package_ecosystem: 'npm',
          title: 'Org remediation finding',
          analysis_status: 'completed',
          analysis_completed_at: new Date().toISOString(),
        })
        .returning();
      if (!userFinding || !orgFinding) throw new Error('Failed to create remediation findings');

      const [userRemediation] = await db
        .insert(security_remediations)
        .values({
          owned_by_user_id: user1.id,
          finding_id: userFinding.id,
          repo_full_name: userFinding.repo_full_name,
          status: 'queued',
        })
        .returning({ id: security_remediations.id });
      const [orgRemediation] = await db
        .insert(security_remediations)
        .values({
          owned_by_organization_id: organization.id,
          finding_id: orgFinding.id,
          repo_full_name: orgFinding.repo_full_name,
          status: 'running',
        })
        .returning({ id: security_remediations.id });
      if (!userRemediation || !orgRemediation) {
        throw new Error('Failed to create security remediations');
      }

      await db.insert(security_remediation_attempts).values([
        {
          remediation_id: userRemediation.id,
          finding_id: userFinding.id,
          owned_by_user_id: user1.id,
          repo_full_name: userFinding.repo_full_name,
          origin: 'manual',
          status: 'queued',
          attempt_number: 1,
          requested_by_user_id: user1.id,
          analysis_fingerprint: 'user-fingerprint',
          analysis_completed_at: new Date().toISOString(),
          remediation_model_slug: 'claude-sonnet-4-20250514',
          branch_name: 'security/remediation-user',
        },
        {
          remediation_id: orgRemediation.id,
          finding_id: orgFinding.id,
          owned_by_organization_id: organization.id,
          repo_full_name: orgFinding.repo_full_name,
          origin: 'manual',
          status: 'running',
          attempt_number: 1,
          requested_by_user_id: user1.id,
          cancellation_requested_by_user_id: user1.id,
          analysis_fingerprint: 'org-fingerprint',
          analysis_completed_at: new Date().toISOString(),
          remediation_model_slug: 'claude-sonnet-4-20250514',
          branch_name: 'security/remediation-org',
        },
      ]);

      await softDeleteUser(user1.id);

      expect(
        await db
          .select({ count: count() })
          .from(security_remediations)
          .where(eq(security_remediations.owned_by_user_id, user1.id))
          .then(r => r[0].count)
      ).toBe(0);
      expect(
        await db
          .select({ count: count() })
          .from(security_remediation_attempts)
          .where(eq(security_remediation_attempts.owned_by_user_id, user1.id))
          .then(r => r[0].count)
      ).toBe(0);

      const retainedAttempts = await db
        .select()
        .from(security_remediation_attempts)
        .where(eq(security_remediation_attempts.remediation_id, orgRemediation.id));
      expect(retainedAttempts).toHaveLength(1);
      expect(retainedAttempts[0].requested_by_user_id).toBeNull();
      expect(retainedAttempts[0].cancellation_requested_by_user_id).toBeNull();

      expect(
        await db
          .select({ count: count() })
          .from(security_remediations)
          .where(eq(security_remediations.id, orgRemediation.id))
          .then(r => r[0].count)
      ).toBe(1);
      expect(
        await db
          .select({ count: count() })
          .from(security_findings)
          .where(eq(security_findings.id, orgFinding.id))
          .then(r => r[0].count)
      ).toBe(1);
    });

    it('should delete bot_requests and cascade child sessions for the user', async () => {
      const user1 = await insertTestUser();
      const user2 = await insertTestUser();

      const [br1] = await db
        .insert(bot_requests)
        .values({
          created_by: user1.id,
          platform: 'slack',
          platform_thread_id: 'slack:T123:C456:thread1',
          platform_message_id: 'slack:T123:C456:msg1',
          user_message: 'Hello from user1',
          status: 'completed',
        })
        .returning({ id: bot_requests.id });

      await db.insert(bot_requests).values({
        created_by: user2.id,
        platform: 'slack',
        platform_thread_id: 'slack:T123:C456:thread2',
        platform_message_id: 'slack:T123:C456:msg2',
        user_message: 'Hello from user2',
        status: 'completed',
      });

      await db.insert(bot_request_cloud_agent_sessions).values({
        bot_request_id: br1.id,
        cloud_agent_session_id: 'cas-gdpr-test-session',
        status: 'completed',
        final_message: 'PII-like final result should cascade with the bot request',
        final_message_fetched_at: new Date('2026-01-05T06:07:08.000Z').toISOString(),
        final_message_error: 'PII-like result fetch error should cascade with the bot request',
      });

      await softDeleteUser(user1.id);

      expect(
        await db
          .select({ count: count() })
          .from(bot_requests)
          .where(eq(bot_requests.created_by, user1.id))
          .then(r => r[0].count)
      ).toBe(0);
      expect(
        await db
          .select({ count: count() })
          .from(bot_request_cloud_agent_sessions)
          .where(eq(bot_request_cloud_agent_sessions.bot_request_id, br1.id))
          .then(r => r[0].count)
      ).toBe(0);
      expect(
        await db
          .select({ count: count() })
          .from(bot_requests)
          .where(eq(bot_requests.created_by, user2.id))
          .then(r => r[0].count)
      ).toBe(1);
    });

    it('should allow multiple child sessions per bot request', async () => {
      const user = await insertTestUser();

      const [br] = await db
        .insert(bot_requests)
        .values({
          created_by: user.id,
          platform: 'slack',
          platform_thread_id: 'slack:T123:C456:multi-child',
          platform_message_id: 'slack:T123:C456:multi-child:msg',
          user_message: 'multi-session test',
          status: 'pending',
        })
        .returning({ id: bot_requests.id });

      await db.insert(bot_request_cloud_agent_sessions).values([
        {
          bot_request_id: br.id,
          cloud_agent_session_id: 'cas-multi-1',
          status: 'running',
        },
        {
          bot_request_id: br.id,
          cloud_agent_session_id: 'cas-multi-2',
          status: 'completed',
        },
      ]);

      const rows = await db
        .select()
        .from(bot_request_cloud_agent_sessions)
        .where(eq(bot_request_cloud_agent_sessions.bot_request_id, br.id));

      expect(rows).toHaveLength(2);
      expect(rows.map(r => r.cloud_agent_session_id).sort()).toEqual([
        'cas-multi-1',
        'cas-multi-2',
      ]);
    });

    it('should soft-delete and anonymize payment methods', async () => {
      const user = await insertTestUser();
      const pm = createTestPaymentMethod(user.id);
      await db.insert(payment_methods).values({ ...pm, name: 'John Doe', address_city: 'NYC' });

      await softDeleteUser(user.id);

      const pms = await db
        .select()
        .from(payment_methods)
        .where(eq(payment_methods.user_id, user.id));
      expect(pms).toHaveLength(1);
      expect(pms[0].deleted_at).not.toBeNull();
      expect(pms[0].name).toBeNull();
      expect(pms[0].address_city).toBeNull();
      // stripe_fingerprint preserved for fraud detection
      expect(pms[0].stripe_fingerprint).toBe(pm.stripe_fingerprint);
    });

    it('should retain minimal Kilo Pass payment-fingerprint evidence for repeat-offer enforcement', async () => {
      const user = await insertTestUser();
      const stripeFingerprint = `fp_deleted_user_${randomUUID()}`;
      const sourceStripeInvoiceId = `in_deleted_user_${randomUUID()}`;
      await db.insert(kilo_pass_welcome_promo_payment_fingerprint_claims).values({
        stripe_payment_method_type: KiloPassWelcomePromoPaymentFingerprintType.Card,
        stripe_fingerprint: stripeFingerprint,
        source_stripe_invoice_id: sourceStripeInvoiceId,
      });

      await softDeleteUser(user.id);

      const claim = await db.query.kilo_pass_welcome_promo_payment_fingerprint_claims.findFirst({
        where: eq(
          kilo_pass_welcome_promo_payment_fingerprint_claims.stripe_fingerprint,
          stripeFingerprint
        ),
      });
      expect(claim?.stripe_fingerprint).toBe(stripeFingerprint);
      expect(claim?.source_stripe_invoice_id).toBe(sourceStripeInvoiceId);
    });

    it('should cascade-delete agent environment profile MCPs and skills', async () => {
      const user = await insertTestUser();

      const [profile] = await db
        .insert(agent_environment_profiles)
        .values({
          owned_by_user_id: user.id,
          name: 'test-profile',
        })
        .returning();

      const [mcpServer] = await db
        .insert(agent_environment_profile_mcp_servers)
        .values({
          profile_id: profile.id,
          name: 'demo',
          type: 'local',
          enabled: true,
          config: {
            command: ['node', 'server.js'],
            environment: {
              API_KEY: {
                encryptedData: 'ciphertext',
                encryptedDEK: 'key',
                algorithm: 'rsa-aes-256-gcm',
                version: 1,
              },
            },
          },
        })
        .returning();

      await db.insert(agent_environment_profile_skills).values({
        profile_id: profile.id,
        name: 'test-skill',
        source_type: 'custom',
        raw_markdown: '---\nname: test-skill\n---\nBody',
      });

      await softDeleteUser(user.id);

      const profiles = await db
        .select()
        .from(agent_environment_profiles)
        .where(eq(agent_environment_profiles.owned_by_user_id, user.id));
      expect(profiles).toHaveLength(0);

      const mcpServers = await db
        .select()
        .from(agent_environment_profile_mcp_servers)
        .where(eq(agent_environment_profile_mcp_servers.id, mcpServer.id));
      expect(mcpServers).toHaveLength(0);

      const skills = await db
        .select()
        .from(agent_environment_profile_skills)
        .where(eq(agent_environment_profile_skills.profile_id, profile.id));
      expect(skills).toHaveLength(0);
    });

    it('deletes user-owned repository environments without touching another owner', async () => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();

      await db.insert(cloud_agent_environments).values([
        {
          owned_by_user_id: user.id,
          name: 'mine',
          platform: 'github',
          repo_full_name: 'acme/widgets',
        },
        {
          owned_by_user_id: otherUser.id,
          name: 'theirs',
          platform: 'github',
          repo_full_name: 'acme/widgets',
        },
      ]);

      await softDeleteUser(user.id);

      const environments = await db
        .select()
        .from(cloud_agent_environments)
        .where(eq(cloud_agent_environments.owned_by_user_id, otherUser.id));
      expect(environments.map(environment => environment.name)).toEqual(['theirs']);

      const deletedUserEnvironments = await db
        .select()
        .from(cloud_agent_environments)
        .where(eq(cloud_agent_environments.owned_by_user_id, user.id));
      expect(deletedUserEnvironments).toHaveLength(0);
    });

    it('deletes user-owned setup runs and clears requirements on organization runs the user created', async () => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();
      const [organization] = await db
        .insert(organizations)
        .values({ name: `Setup runs org ${randomUUID()}` })
        .returning({ id: organizations.id });

      const runValues = {
        data: environmentSetupRunDataSchema.parse({
          requirements: 'Set up the local dev stack.',
          model: 'anthropic/claude-sonnet-4',
          launch_repo_full_name: 'acme/widgets',
        }),
      };
      await db.insert(cloud_agent_environment_setup_runs).values([
        {
          ...runValues,
          owned_by_user_id: user.id,
          created_by_user_id: user.id,
        },
        {
          ...runValues,
          owned_by_organization_id: organization.id,
          created_by_user_id: user.id,
          data: environmentSetupRunDataSchema.parse({
            ...runValues.data,
            requirements: 'Organization setup requirements.',
          }),
        },
        {
          ...runValues,
          owned_by_user_id: otherUser.id,
          created_by_user_id: otherUser.id,
          data: environmentSetupRunDataSchema.parse({
            ...runValues.data,
            requirements: 'Other user requirements.',
          }),
        },
      ]);

      await softDeleteUser(user.id);

      const deletedUserRuns = await db
        .select()
        .from(cloud_agent_environment_setup_runs)
        .where(eq(cloud_agent_environment_setup_runs.owned_by_user_id, user.id));
      expect(deletedUserRuns).toHaveLength(0);

      const [organizationRun] = await db
        .select()
        .from(cloud_agent_environment_setup_runs)
        .where(eq(cloud_agent_environment_setup_runs.owned_by_organization_id, organization.id));
      expect(organizationRun.data.requirements).toBe('');
      expect(organizationRun.created_by_user_id).toBe(user.id);

      const [otherUserRun] = await db
        .select()
        .from(cloud_agent_environment_setup_runs)
        .where(eq(cloud_agent_environment_setup_runs.owned_by_user_id, otherUser.id));
      expect(otherUserRun.data.requirements).toBe('Other user requirements.');
    });

    it('anonymizes contributor emails and links on deletion', async () => {
      const user = await insertTestUser({
        google_user_email: 'canary-contributor-owner@example.test',
      });
      const otherUser = await insertTestUser({
        google_user_email: 'other-contributor@example.test',
      });
      const linkedContributorId = randomUUID();
      const emailContributorId = randomUUID();
      const otherContributorId = randomUUID();

      await db.insert(contributor_champion_contributors).values([
        {
          id: linkedContributorId,
          github_login: 'canary-linked-contributor',
          github_profile_url: 'https://example.test/canary-linked',
          // Deliberately not the deleted user's address: this contributor must be
          // anonymized through its membership link alone.
          manual_email: 'linked-manual@example.test',
        },
        {
          id: emailContributorId,
          github_login: 'canary-email-contributor',
          github_profile_url: 'https://example.test/canary-email',
          manual_email: 'Canary-Contributor-Owner@Example.Test',
        },
        {
          id: otherContributorId,
          github_login: 'other-contributor',
          github_profile_url: 'https://example.test/other',
          manual_email: 'other-contributor@example.test',
        },
      ]);
      await db.insert(contributor_champion_memberships).values([
        {
          contributor_id: linkedContributorId,
          selected_tier: 'champion',
          enrolled_tier: 'champion',
          linked_kilo_user_id: user.id,
        },
        {
          contributor_id: otherContributorId,
          selected_tier: 'contributor',
          enrolled_tier: 'contributor',
          linked_kilo_user_id: otherUser.id,
        },
      ]);
      await db.insert(contributor_champion_events).values([
        {
          contributor_id: linkedContributorId,
          repo_full_name: 'example/linked-repo',
          github_pr_number: 1,
          github_pr_url: 'https://example.test/pr/1',
          github_pr_title: 'Synthetic linked contributor PR',
          github_author_login: 'canary-linked-contributor',
          github_author_email: 'linked-author@example.test',
          merged_at: '2026-02-01T00:00:00.000Z',
        },
        {
          contributor_id: emailContributorId,
          repo_full_name: 'example/email-repo',
          github_pr_number: 2,
          github_pr_url: 'https://example.test/pr/2',
          github_pr_title: 'Synthetic email contributor PR',
          github_author_login: 'canary-email-contributor',
          github_author_email: 'CANARY-CONTRIBUTOR-OWNER@EXAMPLE.TEST',
          merged_at: '2026-02-02T00:00:00.000Z',
        },
        {
          contributor_id: otherContributorId,
          repo_full_name: 'example/other-repo',
          github_pr_number: 3,
          github_pr_url: 'https://example.test/pr/3',
          github_pr_title: 'Synthetic other contributor PR',
          github_author_login: 'other-contributor',
          github_author_email: 'other-author@example.test',
          merged_at: '2026-02-03T00:00:00.000Z',
        },
      ]);

      await softDeleteUser(user.id);

      const contributors = await db.select().from(contributor_champion_contributors);
      const byId = new Map(contributors.map(row => [row.id, row]));
      expect(byId.get(linkedContributorId)?.manual_email).toBeNull();
      expect(byId.get(emailContributorId)?.manual_email).toBeNull();
      expect(byId.get(otherContributorId)?.manual_email).toBe('other-contributor@example.test');

      const memberships = await db.select().from(contributor_champion_memberships);
      const membershipByContributor = new Map(memberships.map(row => [row.contributor_id, row]));
      expect(membershipByContributor.get(linkedContributorId)?.linked_kilo_user_id).toBeNull();
      expect(membershipByContributor.get(otherContributorId)?.linked_kilo_user_id).toBe(
        otherUser.id
      );

      const events = await db.select().from(contributor_champion_events);
      const eventByContributor = new Map(events.map(row => [row.contributor_id, row]));
      expect(eventByContributor.get(linkedContributorId)?.github_author_email).toBeNull();
      expect(eventByContributor.get(emailContributorId)?.github_author_email).toBeNull();
      expect(eventByContributor.get(otherContributorId)?.github_author_email).toBe(
        'other-author@example.test'
      );
    });

    it('should delete user_feedback content for the deleted user and preserve other users', async () => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();
      await db.insert(user_feedback).values([
        {
          kilo_user_id: user.id,
          feedback_text: 'Synthetic feedback canary do-not-leak',
          context_json: { detail: 'synthetic context canary do-not-leak' },
        },
        {
          kilo_user_id: otherUser.id,
          feedback_text: 'Other user synthetic feedback',
          context_json: { detail: 'other user synthetic context' },
        },
      ]);

      await softDeleteUser(user.id);

      const feedback = await db.select().from(user_feedback);
      expect(feedback).toHaveLength(1);
      expect(feedback[0].kilo_user_id).toBe(otherUser.id);
      expect(feedback[0].feedback_text).toBe('Other user synthetic feedback');
      expect(feedback[0].context_json).toEqual({ detail: 'other user synthetic context' });
    });

    it('should delete cloud_agent_feedback rows and conversation content for the deleted user', async () => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();
      await db.insert(cloud_agent_feedback).values([
        {
          kilo_user_id: user.id,
          cloud_agent_session_id: 'synthetic-session-1',
          feedback_text: 'Synthetic feedback canary do-not-leak',
          recent_messages: [
            { role: 'user', text: 'synthetic conversation canary do-not-leak', ts: 1 },
          ],
        },
        {
          kilo_user_id: otherUser.id,
          cloud_agent_session_id: 'synthetic-session-2',
          feedback_text: 'Other user synthetic feedback',
          recent_messages: [{ role: 'assistant', text: 'other user synthetic message', ts: 2 }],
        },
      ]);

      await softDeleteUser(user.id);

      const feedback = await db.select().from(cloud_agent_feedback);
      expect(feedback).toHaveLength(1);
      expect(feedback[0].kilo_user_id).toBe(otherUser.id);
      expect(feedback[0].feedback_text).toBe('Other user synthetic feedback');
      expect(feedback[0].recent_messages).toEqual([
        { role: 'assistant', text: 'other user synthetic message', ts: 2 },
      ]);
    });

    it('should nullify Stripe EFW case owner links while retaining enforcement audit history', async () => {
      const user = await insertTestUser();
      const unaffectedUser = await insertTestUser();
      const [fraudCase] = await db
        .insert(stripe_early_fraud_warning_cases)
        .values({
          stripe_early_fraud_warning_id: 'issfr_deleted_user',
          stripe_event_id: 'evt_deleted_user',
          stripe_charge_id: 'ch_deleted_user',
          stripe_payment_intent_id: 'pi_deleted_user',
          stripe_customer_id: user.stripe_customer_id,
          amount_minor_units: 1900,
          currency: 'usd',
          owner_classification: 'personal',
          kilo_user_id: user.id,
          status: 'completed',
          reason: 'automatic_personal_enforcement',
        })
        .returning({ id: stripe_early_fraud_warning_cases.id });
      const [unaffectedCase] = await db
        .insert(stripe_early_fraud_warning_cases)
        .values({
          stripe_early_fraud_warning_id: 'issfr_unaffected_user',
          stripe_event_id: 'evt_unaffected_user',
          stripe_charge_id: 'ch_unaffected_user',
          stripe_customer_id: unaffectedUser.stripe_customer_id,
          amount_minor_units: 4900,
          currency: 'usd',
          owner_classification: 'personal',
          kilo_user_id: unaffectedUser.id,
          status: 'completed',
        })
        .returning({ id: stripe_early_fraud_warning_cases.id });

      await db.insert(stripe_early_fraud_warning_actions).values({
        case_id: fraudCase.id,
        action_type: 'refund',
        target_key: 'charge:ch_deleted_user',
        status: 'completed',
        result_code: 'refunded',
        result_reference_id: 're_deleted_user',
      });

      await softDeleteUser(user.id);

      const retainedCase = await db
        .select()
        .from(stripe_early_fraud_warning_cases)
        .where(eq(stripe_early_fraud_warning_cases.id, fraudCase.id));
      expect(retainedCase).toHaveLength(1);
      expect(retainedCase[0].kilo_user_id).toBeNull();
      expect(retainedCase[0].stripe_early_fraud_warning_id).toBe('issfr_deleted_user');
      expect(retainedCase[0].stripe_charge_id).toBe('ch_deleted_user');

      const retainedActions = await db
        .select()
        .from(stripe_early_fraud_warning_actions)
        .where(eq(stripe_early_fraud_warning_actions.case_id, fraudCase.id));
      expect(retainedActions).toHaveLength(1);
      expect(retainedActions[0].result_reference_id).toBe('re_deleted_user');

      const unaffectedCaseRows = await db
        .select()
        .from(stripe_early_fraud_warning_cases)
        .where(eq(stripe_early_fraud_warning_cases.id, unaffectedCase.id));
      expect(unaffectedCaseRows[0].kilo_user_id).toBe(unaffectedUser.id);
    });

    it('should nullify Stripe dispute case user links while retaining action history', async () => {
      const user = await insertTestUser();
      const unaffectedUser = await insertTestUser();
      const [disputeCase] = await db
        .insert(stripe_dispute_cases)
        .values({
          stripe_dispute_id: 'dp_deleted_user',
          stripe_event_id: 'evt_deleted_user',
          stripe_charge_id: 'ch_deleted_user',
          stripe_customer_id: user.stripe_customer_id,
          amount_minor_units: 1900,
          currency: 'usd',
          dispute_reason: 'fraudulent',
          stripe_status: 'lost',
          owner_classification: 'personal',
          kilo_user_id: user.id,
          status: 'accepted',
          status_reason: 'accepted by admin',
          accepted_by_kilo_user_id: user.id,
        })
        .returning({ id: stripe_dispute_cases.id });
      const [unaffectedCase] = await db
        .insert(stripe_dispute_cases)
        .values({
          stripe_dispute_id: 'dp_unaffected_user',
          stripe_event_id: 'evt_unaffected_user',
          stripe_charge_id: 'ch_unaffected_user',
          stripe_customer_id: unaffectedUser.stripe_customer_id,
          amount_minor_units: 4900,
          currency: 'usd',
          dispute_reason: 'general',
          stripe_status: 'needs_response',
          owner_classification: 'personal',
          kilo_user_id: unaffectedUser.id,
          status: 'needs_action',
          accepted_by_kilo_user_id: unaffectedUser.id,
        })
        .returning({ id: stripe_dispute_cases.id });

      await db.insert(stripe_dispute_actions).values({
        case_id: disputeCase.id,
        action_type: 'stripe_acceptance',
        target_key: 'stripe_dispute:dp_deleted_user',
        status: 'completed',
        result_code: 'lost',
        result_reference_id: 'dp_deleted_user',
      });
      await db.insert(stripe_dispute_actions).values({
        case_id: disputeCase.id,
        action_type: 'user_block',
        target_key: `user:${user.id}`,
        status: 'completed',
        result_code: 'blocked',
        result_reference_id: user.id,
      });

      await softDeleteUser(user.id);

      const retainedCase = await db
        .select()
        .from(stripe_dispute_cases)
        .where(eq(stripe_dispute_cases.id, disputeCase.id));
      expect(retainedCase).toHaveLength(1);
      expect(retainedCase[0].kilo_user_id).toBeNull();
      expect(retainedCase[0].accepted_by_kilo_user_id).toBeNull();
      expect(retainedCase[0].stripe_dispute_id).toBe('dp_deleted_user');

      const retainedActions = await db
        .select()
        .from(stripe_dispute_actions)
        .where(eq(stripe_dispute_actions.case_id, disputeCase.id));
      expect(retainedActions).toHaveLength(2);
      expect(retainedActions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action_type: 'stripe_acceptance',
            target_key: 'stripe_dispute:dp_deleted_user',
            result_reference_id: 'dp_deleted_user',
          }),
          expect.objectContaining({
            action_type: 'user_block',
            target_key: 'user:deleted_user',
            result_reference_id: null,
          }),
        ])
      );

      const unaffectedCaseRows = await db
        .select()
        .from(stripe_dispute_cases)
        .where(eq(stripe_dispute_cases.id, unaffectedCase.id));
      expect(unaffectedCaseRows[0].kilo_user_id).toBe(unaffectedUser.id);
      expect(unaffectedCaseRows[0].accepted_by_kilo_user_id).toBe(unaffectedUser.id);
    });

    it('should delete user_push_tokens', async () => {
      const user = await insertTestUser();
      await db.insert(user_push_tokens).values({
        user_id: user.id,
        token: 'ExponentPushToken[test-token-123]',
        platform: 'ios',
      });

      await softDeleteUser(user.id);

      const tokens = await db
        .select()
        .from(user_push_tokens)
        .where(eq(user_push_tokens.user_id, user.id));
      expect(tokens).toHaveLength(0);
    });

    it('should delete user_notification_history rows', async () => {
      const user = await insertTestUser();
      const other = await insertTestUser();
      const historyRow = {
        category: 'chatMessages',
        push_type: 'chat.message',
        payload: { type: 'chat.message' },
        i18n_key: 'chat.message',
        i18n_params: { conversationTitle: 'Hello' },
        fallback_title: 'Kilo',
        fallback_body: 'New message',
        dedupe_bucket: Math.floor(Date.now() / 3_600_000),
      };
      await db.insert(user_notification_history).values([
        { ...historyRow, user_id: user.id, idempotency_key: 'history-user' },
        { ...historyRow, user_id: other.id, idempotency_key: 'history-other' },
      ]);

      await softDeleteUser(user.id);

      const remaining = await db.select().from(user_notification_history);
      expect(remaining.map(row => row.idempotency_key)).toEqual(['history-other']);
    });

    it('should delete user_notification_preferences', async () => {
      const user = await insertTestUser();
      await db.insert(user_notification_preferences).values({
        user_id: user.id,
        agent_push_enabled: false,
      });

      await softDeleteUser(user.id);

      const rows = await db
        .select()
        .from(user_notification_preferences)
        .where(eq(user_notification_preferences.user_id, user.id));
      expect(rows).toHaveLength(0);
    });

    it('removes owned briefing reports, excerpts, consent and schedule without touching another user', async () => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();
      const now = new Date().toISOString();
      for (const account of [user, otherUser]) {
        const sessionId = `ses_briefing_delete_${crypto.randomUUID()}`;
        await db.insert(cli_sessions_v2).values({
          session_id: sessionId,
          kilo_user_id: account.id,
          created_on_platform: 'cli',
          briefing_excerpt: {
            messageId: 'final',
            completedAt: now,
            text: 'Private selected outcome',
          },
        });
        await db
          .insert(agent_briefing_preferences)
          .values({ kilo_user_id: account.id, timezone: 'UTC', next_run_at: now });
        await db.insert(agent_briefing_context_preferences).values({
          kilo_user_id: account.id,
          context_key: 'personal',
          model: 'test/model',
          enabled: true,
        });
        await db.insert(agent_briefing_snapshots).values({
          kilo_user_id: account.id,
          context_key: 'personal',
          local_date: now.slice(0, 10),
          timezone: 'UTC',
          language: 'en',
          captured_at: now,
          expires_at: new Date(Date.now() + 86_400_000).toISOString(),
          night_start_at: now,
          cutoff_at: now,
          morning_end_at: now,
          facts: { sessionTitle: 'Private work' },
          summary: { text: 'Private briefing' },
        });
      }
      await softDeleteUser(user.id);
      const excerpts = await db
        .select({ userId: cli_sessions_v2.kilo_user_id, excerpt: cli_sessions_v2.briefing_excerpt })
        .from(cli_sessions_v2)
        .where(inArray(cli_sessions_v2.kilo_user_id, [user.id, otherUser.id]));
      expect(excerpts.find(row => row.userId === user.id)?.excerpt).toBeNull();
      expect(excerpts.find(row => row.userId === otherUser.id)?.excerpt?.text).toBe(
        'Private selected outcome'
      );
      for (const table of [
        agent_briefing_snapshots,
        agent_briefing_context_preferences,
        agent_briefing_preferences,
      ]) {
        expect(
          await db
            .select({ userId: table.kilo_user_id })
            .from(table)
            .where(eq(table.kilo_user_id, user.id))
        ).toHaveLength(0);
        expect(
          await db
            .select({ userId: table.kilo_user_id })
            .from(table)
            .where(eq(table.kilo_user_id, otherUser.id))
        ).toHaveLength(1);
      }
    });

    it('should delete personal spend alert settings, rules, state, and deliveries', async () => {
      const user = await insertTestUser();
      const scopeKey = `user:${user.id}`;
      const [settings] = await db
        .insert(spend_alert_settings)
        .values({ scope_key: scopeKey, kilo_user_id: user.id, enabled: true })
        .returning();
      const [rule] = await db
        .insert(spend_alert_rules)
        .values({
          settings_id: settings.id,
          kind: 'threshold',
          threshold_microdollars: 5_000_000,
        })
        .returning();
      await db.insert(spend_alert_rule_state).values({ rule_id: rule.id, firing: true });
      await db.insert(spend_alert_deliveries).values({
        dedupe_key: `spend-alert-test-${crypto.randomUUID()}`,
        scope_key: scopeKey,
        channel: 'email',
        recipients: [{ email: 'billing-contact@example.com' }],
      });

      await softDeleteUser(user.id);

      const settingsRows = await db
        .select()
        .from(spend_alert_settings)
        .where(eq(spend_alert_settings.kilo_user_id, user.id));
      expect(settingsRows).toHaveLength(0);
      // Deleting the settings row cascades to its rules and per-rule state.
      const ruleRows = await db
        .select()
        .from(spend_alert_rules)
        .where(eq(spend_alert_rules.settings_id, settings.id));
      expect(ruleRows).toHaveLength(0);
      const ruleStateRows = await db
        .select()
        .from(spend_alert_rule_state)
        .where(eq(spend_alert_rule_state.rule_id, rule.id));
      expect(ruleStateRows).toHaveLength(0);
      const deliveryRows = await db
        .select()
        .from(spend_alert_deliveries)
        .where(eq(spend_alert_deliveries.scope_key, scopeKey));
      expect(deliveryRows).toHaveLength(0);
    });

    it('should strip a deleted billing contact from organization scope delivery recipients', async () => {
      const user = await insertTestUser();
      const otherUserId = `test-other-${crypto.randomUUID()}`;
      const otherEmail = 'other-billing@example.com';
      const dedupeKey = `spend-alert-org-test-${crypto.randomUUID()}`;
      await db.insert(spend_alert_deliveries).values({
        dedupe_key: dedupeKey,
        scope_key: `org:${crypto.randomUUID()}`,
        channel: 'email',
        recipients: {
          userIds: [user.id, otherUserId],
          emails: [user.google_user_email, otherEmail],
        },
      });

      await softDeleteUser(user.id);

      // Organization-scoped rows belong to the organization and stay, but the
      // deleted member's id and address are their PII and must be removed.
      const [row] = await db
        .select()
        .from(spend_alert_deliveries)
        .where(eq(spend_alert_deliveries.dedupe_key, dedupeKey));
      expect(row?.recipients).toEqual({ userIds: [otherUserId], emails: [otherEmail] });
    });

    it('should delete Coding Plan availability notification intents', async () => {
      const user = await insertTestUser();
      await db.insert(coding_plan_availability_intents).values({
        user_id: user.id,
        plan_id: 'minimax-token-plan-plus',
      });

      await softDeleteUser(user.id);

      const intents = await db
        .select()
        .from(coding_plan_availability_intents)
        .where(eq(coding_plan_availability_intents.user_id, user.id));
      expect(intents).toHaveLength(0);
    });

    it('should delete user-owned custom auto routers and keep another owner’s', async () => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();
      const router = (ownerId: string, slug: string) => ({
        owned_by_user_id: ownerId,
        slug,
        name: slug,
        base_router: 'efficient' as const,
        mode: 'cost_per_accuracy' as const,
        entries: [{ kind: 'gateway' as const, model: 'anthropic/claude-sonnet-4' }],
        default_entry_key: 'gateway:anthropic/claude-sonnet-4',
      });
      await db
        .insert(auto_routing_custom_routers)
        .values([router(user.id, 'mine'), router(otherUser.id, 'theirs')]);

      await softDeleteUser(user.id);

      expect(
        await db
          .select()
          .from(auto_routing_custom_routers)
          .where(eq(auto_routing_custom_routers.owned_by_user_id, user.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(auto_routing_custom_routers)
          .where(eq(auto_routing_custom_routers.owned_by_user_id, otherUser.id))
      ).toHaveLength(1);
    });

    it('deletes the model preferences of the user only', async () => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();
      await db.insert(user_model_preferences).values([
        { user_id: user.id, auto_small_model: 'vendor/mine' },
        { user_id: otherUser.id, auto_small_model: 'vendor/theirs' },
      ]);

      await softDeleteUser(user.id);

      const rows = await db
        .select({ userId: user_model_preferences.user_id })
        .from(user_model_preferences)
        .where(inArray(user_model_preferences.user_id, [user.id, otherUser.id]));
      expect(rows).toEqual([{ userId: otherUser.id }]);
    });

    it('erases manual labels across partitions', async () => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();
      // Both users use the same external session name, so their labels share one session id.
      const [session] = await db
        .insert(usage_session)
        .values({ session_id: `shared-session-${randomUUID()}` })
        .returning();
      const now = new Date();
      const months = [0, 1].map(
        offset => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1))
      );
      const expectedPartitions = ['manual_request_labels', 'manual_request_label_attempts'].map(
        table =>
          months.map(month => table + '_' + month.toISOString().slice(0, 7).replace('-', '_'))
      );
      const seed = async (userNumericId: number) => {
        const labels = months.map(month => ({
          user_numeric_id: userNumericId,
          session_numeric_id: session.session_numeric_id,
          request_claim: randomBytes(32),
          step_kind: MANUAL_REQUEST_LABEL_STEP_KIND_CODES.first_step,
          first_usage_id: v7({ msecs: month.getTime() }),
          created_at: month.toISOString(),
          requested_model_id: 1,
          status: MANUAL_REQUEST_LABEL_STATUS_CODES.claimed,
        }));
        await db.insert(manual_request_labels).values(labels);
        const attempts = labels.map(label => ({
          user_numeric_id: userNumericId,
          usage_id: label.first_usage_id,
          created_at: label.created_at,
          label_created_at: label.created_at,
          request_claim: label.request_claim,
        }));
        await db.insert(manual_request_label_attempts).values(attempts);
        return { labels, attempts };
      };
      const partitionsOf = (userNumericId: number) =>
        Promise.all(
          [manual_request_labels, manual_request_label_attempts].map(async table =>
            (
              await db
                .select({ partition: sql<string>`${table}.tableoid::regclass::text` })
                .from(table)
                .where(eq(table.user_numeric_id, userNumericId))
            )
              .map(row => row.partition)
              .sort()
          )
        );

      const { rows } = await db.execute(sql`
        SELECT table_name, column_name, data_type
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name IN ('manual_request_labels', 'manual_request_label_attempts')
          AND column_name IN ('user_numeric_id', 'session_numeric_id', 'created_at')
        ORDER BY table_name, column_name
      `);
      expect(rows.map(row => Object.values(row))).toEqual([
        ['manual_request_label_attempts', 'created_at', 'timestamp with time zone'],
        ['manual_request_label_attempts', 'user_numeric_id', 'integer'],
        ['manual_request_labels', 'created_at', 'timestamp with time zone'],
        ['manual_request_labels', 'session_numeric_id', 'bigint'],
        ['manual_request_labels', 'user_numeric_id', 'integer'],
      ]);
      const delayed = await seed(user.user_numeric_id);
      await seed(otherUser.user_numeric_id);

      // Session sync adds a CLI row, but lookup identity and the original claim stay put.
      const lookup = async () =>
        db
          .select({
            claim: manual_request_labels.request_claim,
            session: usage_session.session_numeric_id,
          })
          .from(manual_request_labels)
          .innerJoin(
            usage_session,
            eq(usage_session.session_numeric_id, manual_request_labels.session_numeric_id)
          )
          .where(
            and(
              eq(usage_session.session_id, session.session_id),
              eq(manual_request_labels.user_numeric_id, user.user_numeric_id),
              eq(manual_request_labels.first_usage_id, delayed.labels[0].first_usage_id)
            )
          );
      const identity = [
        { claim: delayed.labels[0].request_claim, session: session.session_numeric_id },
      ];
      expect(await lookup()).toEqual(identity);
      await db
        .insert(cli_sessions_v2)
        .values({ session_id: session.session_id, kilo_user_id: user.id });
      expect(await lookup()).toEqual(identity);
      expect(await partitionsOf(user.user_numeric_id)).toEqual(expectedPartitions);
      expect(await partitionsOf(otherUser.user_numeric_id)).toEqual(expectedPartitions);

      // With only two rows per leaf a sequential scan is cheaper. Check that every
      // populated month has an index path available for the actual erasure predicate.
      await db.transaction(async tx => {
        await tx.execute(sql`SET LOCAL enable_seqscan = off`);
        await tx.execute(sql`SET LOCAL enable_bitmapscan = off`);
        for (const [index, table] of [
          manual_request_labels,
          manual_request_label_attempts,
        ].entries()) {
          await tx.execute(sql`ANALYZE ${table}`);
          const plan = await tx.execute<{ 'QUERY PLAN': string }>(sql`
            EXPLAIN (COSTS OFF) DELETE FROM ${table} WHERE user_numeric_id = ${user.user_numeric_id}
          `);
          const lines = plan.rows.map(row => row['QUERY PLAN']);
          for (const leaf of expectedPartitions[index]) {
            expect(
              lines.some(
                line =>
                  line.includes(leaf) &&
                  line.includes('Index Scan') &&
                  line.includes('user_numeric_id')
              )
            ).toBe(true);
            expect(lines.some(line => line.includes(leaf) && line.includes('Seq Scan'))).toBe(
              false
            );
          }
        }
      });

      await softDeleteUser(user.id);
      expect(await partitionsOf(user.user_numeric_id)).toEqual([[], []]);

      // A delayed writer takes the shared erasure lock before checking the account.
      await db.transaction(async tx => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock_shared(hashtext(${ACCOUNT_ERASURE_LOCK_KEY}))`
        );
        const writable = await tx.execute(sql`
          SELECT 1 FROM ${kilocode_users}
          WHERE id = ${user.id} AND blocked_at IS NULL AND blocked_reason IS NULL FOR SHARE
        `);
        if (writable.rows.length) {
          await tx.insert(manual_request_labels).values(delayed.labels);
          await tx.insert(manual_request_label_attempts).values(delayed.attempts);
        }
      });
      expect(await partitionsOf(user.user_numeric_id)).toEqual([[], []]);
      expect(await partitionsOf(otherUser.user_numeric_id)).toEqual(expectedPartitions);
    });

    it('should delete github_branch_pull_requests owned by user', async () => {
      const user = await insertTestUser();
      await db.insert(github_branch_pull_requests).values({
        git_url: 'https://github.com/acme/repo',
        git_branch: 'main',
        owned_by_user_id: user.id,
        owned_by_organization_id: null,
      });

      await softDeleteUser(user.id);

      const rows = await db
        .select()
        .from(github_branch_pull_requests)
        .where(eq(github_branch_pull_requests.owned_by_user_id, user.id));
      expect(rows).toHaveLength(0);
    });

    it.each(['github_app', 'provided_token'] as const)(
      'deletes %s identity credentials and advances the retained revision',
      async credentialSource => {
        const user = await insertTestUser();
        const otherUser = await insertTestUser();

        await db.insert(user_github_app_tokens).values([
          {
            kilo_user_id: user.id,
            credential_source: credentialSource,
            github_app_type: 'standard',
            github_user_id: '101',
            github_login: 'deleted-user',
            access_token_encrypted: 'encrypted-access-deleted',
            access_token_expires_at: '2026-06-01T00:00:00.000Z',
            refresh_token_encrypted:
              credentialSource === 'github_app' ? 'encrypted-refresh-deleted' : null,
            refresh_token_expires_at:
              credentialSource === 'github_app' ? '2026-11-01T00:00:00.000Z' : null,
          },
          {
            kilo_user_id: otherUser.id,
            github_app_type: 'standard',
            github_user_id: '102',
            github_login: 'retained-user',
            access_token_encrypted: 'encrypted-access-retained',
            access_token_expires_at: '2026-06-01T00:00:00.000Z',
            refresh_token_encrypted: 'encrypted-refresh-retained',
            refresh_token_expires_at: '2026-11-01T00:00:00.000Z',
          },
        ]);

        await softDeleteUser(user.id);

        const deletedCredentials = await db
          .select()
          .from(user_github_app_tokens)
          .where(eq(user_github_app_tokens.kilo_user_id, user.id));
        const retainedCredentials = await db
          .select()
          .from(user_github_app_tokens)
          .where(eq(user_github_app_tokens.kilo_user_id, otherUser.id));

        expect(deletedCredentials).toHaveLength(0);
        expect(retainedCredentials).toHaveLength(1);
      }
    );

    it('deletes an unshared personal canonical GitHub installation', async () => {
      const user = await insertTestUser();
      const [canonical] = await db
        .insert(github_app_installations)
        .values({
          github_app_type: 'standard',
          installation_id: '9876501',
          account_id: '101',
          account_login: 'personal-login',
          account_type: 'User',
          lifecycle_state: 'active',
          observed_at: new Date().toISOString(),
        })
        .returning();
      await db.insert(platform_integrations).values({
        owned_by_user_id: user.id,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: '9876501',
        github_app_type: 'standard',
        github_installation_id: canonical.id,
        integration_status: 'active',
      });
      await softDeleteUser(user.id);
      await expect(
        db
          .select()
          .from(github_app_installations)
          .where(eq(github_app_installations.id, canonical.id))
      ).resolves.toHaveLength(0);
    });

    it('deletes a personal association but preserves a canonical shared with an organization', async () => {
      const user = await insertTestUser();
      const organizationOwner = await insertTestUser();
      const organization = await createTestOrganization(
        'Shared personal deletion organization',
        organizationOwner.id,
        0
      );
      const [canonical] = await db
        .insert(github_app_installations)
        .values({
          github_app_type: 'standard',
          installation_id: '9876510',
          account_id: '110',
          lifecycle_state: 'active',
          sharing_mode: 'web_cloud_agent',
        })
        .returning();
      await db.insert(platform_integrations).values([
        {
          owned_by_user_id: user.id,
          platform: 'github',
          integration_type: 'app',
          platform_installation_id: '9876510',
          github_app_type: 'standard',
          github_installation_id: canonical.id,
          integration_status: 'active',
        },
        {
          owned_by_organization_id: organization.id,
          platform: 'github',
          integration_type: 'app',
          platform_installation_id: '9876510',
          github_app_type: 'standard',
          github_installation_id: canonical.id,
          integration_status: 'active',
        },
      ]);

      await softDeleteUser(user.id);

      await expect(
        db
          .select()
          .from(github_app_installations)
          .where(eq(github_app_installations.id, canonical.id))
      ).resolves.toHaveLength(1);
      const retainedAssociations = await db
        .select()
        .from(platform_integrations)
        .where(eq(platform_integrations.github_installation_id, canonical.id));
      expect(retainedAssociations).toHaveLength(1);
      expect(retainedAssociations[0]?.owned_by_organization_id).toBe(organization.id);
    });

    it('deletes migration-created personal canonical PII but preserves organizations', async () => {
      const user = await insertTestUser();
      await db.insert(user_github_app_tokens).values({
        kilo_user_id: user.id,
        github_app_type: 'standard',
        github_user_id: '99101',
        github_login: 'personal-login',
        access_token_encrypted: 'encrypted-access',
        access_token_expires_at: '2026-10-01T00:00:00.000Z',
        refresh_token_encrypted: 'encrypted-refresh',
        refresh_token_expires_at: '2027-01-01T00:00:00.000Z',
      });
      const canonicals = await db
        .insert(github_app_installations)
        .values([
          {
            github_app_type: 'standard',
            installation_id: '9876502',
            account_id: '99101',
            account_login: 'personal-login',
            account_type: null,
            lifecycle_state: 'active',
          },
          {
            github_app_type: 'standard',
            installation_id: '9876503',
            account_id: '99101',
            account_login: 'organization-login',
            account_type: 'Organization',
            lifecycle_state: 'active',
          },
        ])
        .returning();
      await softDeleteUser(user.id);
      const retained = await db.select().from(github_app_installations);
      expect(retained.map(row => row.id)).toEqual([canonicals[1]?.id]);
    });

    it('should anonymize security_advisor_scans and null public_ip', async () => {
      const user = await insertTestUser();

      await db.insert(security_advisor_scans).values({
        kilo_user_id: user.id,
        source_platform: 'openclaw',
        source_method: 'plugin',
        public_ip: '203.0.113.42',
        findings_critical: 1,
        findings_warn: 0,
        findings_info: 0,
      });

      await softDeleteUser(user.id);

      const scans = await db.select().from(security_advisor_scans);
      expect(scans).toHaveLength(1);
      expect(scans[0].kilo_user_id).toBe('deleted');
      expect(scans[0].public_ip).toBeNull();
      // Analytics fields preserved
      expect(scans[0].source_platform).toBe('openclaw');
      expect(scans[0].findings_critical).toBe(1);
    });

    it('retains existing microdollar billing attribution but mirrors late writes anonymously', async () => {
      const user = await insertTestUser({ id: `oauth/${randomUUID()}` });
      const write = () =>
        db.transaction(async tx => {
          const [row] = await tx
            .insert(microdollar_usage)
            .values({
              kilo_user_id: user.id,
              cost: 100,
              input_tokens: 10,
              output_tokens: 2,
              cache_write_tokens: 0,
              cache_hit_tokens: 0,
            })
            .returning({ id: microdollar_usage.id });
          await mirrorInsertedUsage(tx, [row.id]);
          return row.id;
        });
      const before = await write();
      await softDeleteUser(user.id);
      const late = await write();
      const rows = await db
        .select({
          id: microdollar_usage_v2.id,
          user: microdollar_usage_v2.user_numeric_id,
          cost: microdollar_usage_v2.cost,
        })
        .from(microdollar_usage_v2)
        .where(inArray(microdollar_usage_v2.id, [before, late]));
      expect(rows).toEqual(
        expect.arrayContaining([
          { id: before, user: user.user_numeric_id, cost: 100 },
          { id: late, user: null, cost: 100 },
        ])
      );
    });

    it('should retain enkrypt_usage_v2 billing rows and attribution when the user is soft-deleted', async () => {
      const user = await insertTestUser({ id: `oauth/${randomUUID()}` });
      const otherUser = await insertTestUser();
      const organization = await createTestOrganization('Enkrypt usage retention', otherUser.id, 0);
      const [decision] = await db
        .insert(enkrypt_usage_decision)
        .values({ decision: 'allowed' })
        .onConflictDoUpdate({
          target: enkrypt_usage_decision.decision,
          set: { decision: 'allowed' },
        })
        .returning();
      const [guardrail] = await db
        .insert(enkrypt_usage_guardrail)
        .values({ guardrail: 'input' })
        .onConflictDoUpdate({
          target: enkrypt_usage_guardrail.guardrail,
          set: { guardrail: 'input' },
        })
        .returning();
      const sessions = await db
        .insert(usage_session)
        .values([
          { session_id: `deleted-user-session-${randomUUID()}` },
          { session_id: `retained-user-session-${randomUUID()}` },
        ])
        .returning();
      if (!decision || !guardrail || sessions.length !== 2) {
        throw new Error('Failed to create Enkrypt usage dimensions');
      }

      const usageFields = {
        organization_numeric_id: organization.organization_numeric_id,
        requested_model_id: null,
        project_id: null,
        decision_id: decision.decision_id,
        guardrail_id: guardrail.guardrail_id,
        fired_detector_ids: null,
        enkrypt_credits_cost: 1.5,
        charged_microdollars: 15_000,
        latency_ms: 42,
        scanned_characters: 1_000,
      };
      const originalRows = await db
        .insert(enkrypt_usage_v2)
        .values([
          {
            ...usageFields,
            id: randomUUID(),
            microdollar_usage_id: randomUUID(),
            user_numeric_id: user.user_numeric_id,
            session_numeric_id: sessions[0].session_numeric_id,
          },
          {
            ...usageFields,
            id: randomUUID(),
            user_numeric_id: user.user_numeric_id,
            microdollar_usage_id: null,
            session_numeric_id: null,
            enkrypt_credits_cost: null,
            charged_microdollars: 0,
            latency_ms: null,
            scanned_characters: null,
          },
          {
            ...usageFields,
            id: randomUUID(),
            microdollar_usage_id: randomUUID(),
            user_numeric_id: otherUser.user_numeric_id,
            session_numeric_id: sessions[1].session_numeric_id,
          },
        ])
        .returning();

      await softDeleteUser(user.id);

      const retainedRows = await db
        .select()
        .from(enkrypt_usage_v2)
        .where(
          inArray(
            enkrypt_usage_v2.id,
            originalRows.map(row => row.id)
          )
        );
      expect(retainedRows).toHaveLength(originalRows.length);
      for (const originalRow of originalRows) {
        expect(retainedRows.find(row => row.id === originalRow.id)).toEqual(originalRow);
      }
      const softDeletedUser = await findUserById(user.id);
      expect(softDeletedUser?.user_numeric_id).toBe(user.user_numeric_id);
    });

    it('should preserve credit transactions and creator attribution', async () => {
      const creator = await insertTestUser({ is_admin: true, can_manage_credits: true });
      const recipient = await insertTestUser();
      const [transaction] = await db
        .insert(credit_transactions)
        .values({
          kilo_user_id: recipient.id,
          created_by_kilo_user_id: creator.id,
          amount_microdollars: 5_000_000,
          is_free: false,
          description: 'Test credits',
        })
        .returning({ id: credit_transactions.id });
      if (!transaction) throw new Error('Failed to create credit transaction');

      await softDeleteUser(creator.id);

      const [preservedTransaction] = await db
        .select({
          kilo_user_id: credit_transactions.kilo_user_id,
          created_by_kilo_user_id: credit_transactions.created_by_kilo_user_id,
        })
        .from(credit_transactions)
        .where(eq(credit_transactions.id, transaction.id));
      const softDeletedCreator = await findUserById(creator.id);

      expect(preservedTransaction).toEqual({
        kilo_user_id: recipient.id,
        created_by_kilo_user_id: creator.id,
      });
      expect(softDeletedCreator?.id).toBe(creator.id);
      expect(softDeletedCreator?.google_user_name).toBe('Deleted User');
      expect(softDeletedCreator?.is_admin).toBe(false);
      expect(softDeletedCreator?.can_manage_credits).toBe(false);
    });

    it('should preserve Kilo Pass subscriptions and issuance chain', async () => {
      const user = await insertTestUser();

      const creditTxId = randomUUID();
      await db.insert(credit_transactions).values({
        id: creditTxId,
        kilo_user_id: user.id,
        amount_microdollars: 19_000_000,
        is_free: false,
        description: 'Kilo Pass base credits',
        credit_category: 'kilo_pass_base',
      });

      const subId = randomUUID();
      const stripeSubscriptionId = `sub_test_${randomUUID()}`;
      await db.insert(kilo_pass_subscriptions).values({
        id: subId,
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubscriptionId,
        stripe_subscription_id: stripeSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'canceled',
      });

      const issuanceId = randomUUID();
      await db.insert(kilo_pass_issuances).values({
        id: issuanceId,
        kilo_pass_subscription_id: subId,
        issue_month: '2025-01-01',
        source: KiloPassIssuanceSource.StripeInvoice,
        stripe_invoice_id: `inv_test_${randomUUID()}`,
      });

      await db.insert(kilo_pass_issuance_items).values({
        kilo_pass_issuance_id: issuanceId,
        kind: KiloPassIssuanceItemKind.Base,
        credit_transaction_id: creditTxId,
        amount_usd: 19,
      });

      await softDeleteUser(user.id);

      // All Kilo Pass records should be preserved
      expect((await db.select({ count: count() }).from(kilo_pass_subscriptions))[0].count).toBe(1);
      expect((await db.select({ count: count() }).from(kilo_pass_issuances))[0].count).toBe(1);
      expect((await db.select({ count: count() }).from(kilo_pass_issuance_items))[0].count).toBe(1);
      expect((await db.select({ count: count() }).from(credit_transactions))[0].count).toBe(1);
    });

    it('should preserve stytch_fingerprints for abuse detection', async () => {
      const user = await insertTestUser();
      await db.insert(stytch_fingerprints).values({
        kilo_user_id: user.id,
        visitor_fingerprint: 'vf_test',
        browser_fingerprint: 'bf_test',
        hardware_fingerprint: 'hf_test',
        network_fingerprint: 'nf_test',
        verdict_action: 'ALLOW',
        detected_device_type: 'DESKTOP',
        is_authentic_device: true,
        status_code: 200,
        fingerprint_data: {},
      });

      await softDeleteUser(user.id);

      expect(
        await db
          .select({ count: count() })
          .from(stytch_fingerprints)
          .where(eq(stytch_fingerprints.kilo_user_id, user.id))
          .then(r => r[0].count)
      ).toBe(1);
    });

    it('should throw SoftDeletePreconditionError for active subscription', async () => {
      const user = await insertTestUser();
      resetOpenAiChatGptConnectorCacheForTest();
      writeOpenAiChatGptConnectorCache(user.id, false, openAiChatGptConnectorCacheGeneration());
      const stripeSubscriptionId = `sub_test_${randomUUID()}`;
      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubscriptionId,
        stripe_subscription_id: stripeSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: false,
      });

      await expect(assertUserCanBeSoftDeleted(user.id)).rejects.toThrow(
        SoftDeletePreconditionError
      );
      await expect(softDeleteUser(user.id)).rejects.toThrow(SoftDeletePreconditionError);
      expect(readOpenAiChatGptConnectorCache(user.id)).toBe(false);
      // User should not be modified
      const userAfter = await findUserById(user.id);
      expect(userAfter!.google_user_email).toBe(user.google_user_email);
    });

    it('should allow soft-delete when subscription is pending cancellation', async () => {
      const user = await insertTestUser();
      const stripeSubscriptionId = `sub_test_${randomUUID()}`;
      await db.insert(kilo_pass_subscriptions).values({
        kilo_user_id: user.id,
        provider_subscription_id: stripeSubscriptionId,
        stripe_subscription_id: stripeSubscriptionId,
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        cancel_at_period_end: true, // Pending cancellation
      });

      await expect(softDeleteUser(user.id)).resolves.not.toThrow();

      const softDeleted = await findUserById(user.id);
      expect(softDeleted!.blocked_reason).toMatch(/^soft-deleted at \d{4}-\d{2}-\d{2}T/);
    });

    it('should handle soft-delete of non-existent user gracefully', async () => {
      const user = await insertTestUser();

      await expect(softDeleteUser('non-existent-user')).resolves.not.toThrow();

      // Existing user should be unchanged
      expect(await findUserById(user.id)).toBeDefined();
    });

    it('should not affect other users', async () => {
      const user1 = await insertTestUser();
      const user2 = await insertTestUser();

      const pm2 = createTestPaymentMethod(user2.id);
      await db.insert(payment_methods).values(pm2);

      await softDeleteUser(user1.id);

      // User2 should be completely untouched
      const user2After = await findUserById(user2.id);
      expect(user2After).toBeDefined();
      expect(user2After!.google_user_email).toBe(user2.google_user_email);

      const user2Pms = await db
        .select()
        .from(payment_methods)
        .where(eq(payment_methods.user_id, user2.id));
      expect(user2Pms).toHaveLength(1);
      expect(user2Pms[0].deleted_at).toBeNull();
    });

    it('should delete magic_link_tokens by original email', async () => {
      const user = await insertTestUser({ google_user_email: 'magic@example.com' });

      const futureDate = new Date(Date.now() + 1000 * 60 * 60).toISOString();
      await db.insert(magic_link_tokens).values([
        {
          token_hash: 'test-token-hash',
          email: 'magic@example.com',
          expires_at: futureDate,
        },
        {
          token_hash: 'passkey-enrollment-token-hash',
          email: 'magic@example.com',
          expires_at: futureDate,
          purpose: 'passkey_enrollment',
          challenge_id: crypto.randomUUID(),
        },
      ]);

      await softDeleteUser(user.id);

      expect((await db.select({ count: count() }).from(magic_link_tokens))[0].count).toBe(0);
    });

    it('should delete magic_link_tokens stored under the normalized email', async () => {
      const user = await insertTestUser({ google_user_email: 'Jane.Doe+work@gmail.com' });

      const futureDate = new Date(Date.now() + 1000 * 60 * 60).toISOString();
      await db.insert(magic_link_tokens).values([
        {
          token_hash: 'raw-email-token-hash',
          email: 'Jane.Doe+work@gmail.com',
          expires_at: futureDate,
        },
        {
          token_hash: 'normalized-email-token-hash',
          email: 'janedoe@gmail.com',
          expires_at: futureDate,
          purpose: 'sign_in_method_change',
          challenge_id: crypto.randomUUID(),
        },
      ]);

      await softDeleteUser(user.id);

      expect((await db.select({ count: count() }).from(magic_link_tokens))[0].count).toBe(0);
    });

    it('should keep sign-in links of another address with the same normalized email', async () => {
      const user = await insertTestUser({ google_user_email: 'Jane.Doe+work@gmail.com' });

      const futureDate = new Date(Date.now() + 1000 * 60 * 60).toISOString();
      await db.insert(magic_link_tokens).values({
        token_hash: 'other-account-token-hash',
        email: 'janedoe@gmail.com',
        expires_at: futureDate,
        purpose: 'magic_link',
      });

      await softDeleteUser(user.id);

      const remaining = await db
        .select({ token_hash: magic_link_tokens.token_hash })
        .from(magic_link_tokens);
      expect(remaining).toEqual([{ token_hash: 'other-account-token-hash' }]);
    });

    it('should retain kiloclaw_version_pins for the user', async () => {
      const user = await insertTestUser();
      const adminUser = await insertTestUser({ is_admin: true });

      // Create a catalog entry for the FK
      const testTag = `test-gdpr-${Date.now()}`;
      await db.insert(kiloclaw_image_catalog).values({
        openclaw_version: '2026.1.1',
        variant: 'default',
        image_tag: testTag,
        status: 'available',
        published_at: new Date().toISOString(),
      });

      const [instance] = await db
        .insert(kiloclaw_instances)
        .values({
          user_id: user.id,
          sandbox_id: `test-gdpr-pin-${Date.now()}`,
        })
        .returning({ id: kiloclaw_instances.id });

      await db.insert(kiloclaw_version_pins).values({
        instance_id: instance.id,
        image_tag: testTag,
        pinned_by: adminUser.id,
        reason: 'test pin',
      });

      await db
        .update(kiloclaw_instances)
        .set({ destroyed_at: new Date().toISOString() })
        .where(eq(kiloclaw_instances.id, instance.id));

      await softDeleteUser(user.id);

      expect(
        await db
          .select({ count: count() })
          .from(kiloclaw_version_pins)
          .where(eq(kiloclaw_version_pins.instance_id, instance.id))
          .then(r => r[0].count)
      ).toBe(1);
    });

    it('should retain kiloclaw_earlybird_purchases for the user', async () => {
      const user = await insertTestUser();

      await db.insert(kiloclaw_earlybird_purchases).values({
        user_id: user.id,
        stripe_charge_id: `ch_test_gdpr_${Date.now()}`,
        amount_cents: 2500,
      });

      await softDeleteUser(user.id);

      expect(
        await db
          .select({ count: count() })
          .from(kiloclaw_earlybird_purchases)
          .where(eq(kiloclaw_earlybird_purchases.user_id, user.id))
          .then(r => r[0].count)
      ).toBe(1);
    });

    it('should delete kiloclaw_cli_runs for the user', async () => {
      const user = await insertTestUser();

      await db.insert(kiloclaw_cli_runs).values({
        user_id: user.id,
        prompt: 'fix the gateway',
        status: 'completed',
      });

      await softDeleteUser(user.id);

      expect(
        await db
          .select({ count: count() })
          .from(kiloclaw_cli_runs)
          .where(eq(kiloclaw_cli_runs.user_id, user.id))
          .then(r => r[0].count)
      ).toBe(0);
    });

    it('should clear kiloclaw_cli_runs initiated by the deleted admin', async () => {
      const admin = await insertTestUser({ is_admin: true });
      const user = await insertTestUser();

      const [run] = await db
        .insert(kiloclaw_cli_runs)
        .values({
          user_id: user.id,
          initiated_by_admin_id: admin.id,
          prompt: 'admin run',
          status: 'completed',
        })
        .returning({ id: kiloclaw_cli_runs.id });

      await softDeleteUser(admin.id);

      expect(
        await db
          .select({ initiated_by_admin_id: kiloclaw_cli_runs.initiated_by_admin_id })
          .from(kiloclaw_cli_runs)
          .where(eq(kiloclaw_cli_runs.id, run.id))
          .then(r => r[0].initiated_by_admin_id)
      ).toBeNull();
    });

    it('should retain kiloclaw_subscriptions for the user', async () => {
      const user = await insertTestUser();

      await db.insert(kiloclaw_subscriptions).values({
        user_id: user.id,
        plan: 'standard',
        status: 'canceled',
      });

      await softDeleteUser(user.id);

      expect(
        await db
          .select({ count: count() })
          .from(kiloclaw_subscriptions)
          .where(eq(kiloclaw_subscriptions.user_id, user.id))
          .then(r => r[0].count)
      ).toBe(1);
    });

    it('should retain instance-linked subscriptions and delete kiloclaw_cli_runs for the user', async () => {
      const user = await insertTestUser();

      const [instance] = await db
        .insert(kiloclaw_instances)
        .values({
          user_id: user.id,
          sandbox_id: `test-gdpr-fk-${Date.now()}`,
        })
        .returning({ id: kiloclaw_instances.id });

      await db.insert(kiloclaw_subscriptions).values({
        user_id: user.id,
        plan: 'standard',
        status: 'canceled',
        instance_id: instance.id,
      });

      await db.insert(kiloclaw_cli_runs).values({
        user_id: user.id,
        prompt: 'test fk ordering',
        status: 'completed',
        instance_id: instance.id,
      });

      await db
        .update(kiloclaw_instances)
        .set({ destroyed_at: new Date().toISOString() })
        .where(eq(kiloclaw_instances.id, instance.id));

      await softDeleteUser(user.id);

      expect(
        await db
          .select({ count: count() })
          .from(kiloclaw_instances)
          .where(eq(kiloclaw_instances.user_id, user.id))
          .then(r => r[0].count)
      ).toBe(1);
      expect(
        await db
          .select({ count: count() })
          .from(kiloclaw_subscriptions)
          .where(eq(kiloclaw_subscriptions.user_id, user.id))
          .then(r => r[0].count)
      ).toBe(1);
      expect(
        await db
          .select({ count: count() })
          .from(kiloclaw_cli_runs)
          .where(eq(kiloclaw_cli_runs.user_id, user.id))
          .then(r => r[0].count)
      ).toBe(0);
    });

    it('should delete kiloclaw_inbound_email_aliases for the user instances', async () => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();

      const [instance] = await db
        .insert(kiloclaw_instances)
        .values({
          user_id: user.id,
          sandbox_id: `test-gdpr-alias-${Date.now()}`,
        })
        .returning({ id: kiloclaw_instances.id });
      const [otherInstance] = await db
        .insert(kiloclaw_instances)
        .values({
          user_id: otherUser.id,
          sandbox_id: `test-gdpr-alias-other-${Date.now()}`,
        })
        .returning({ id: kiloclaw_instances.id });

      const alias = `soft-delete-${Date.now()}`;
      const otherAlias = `soft-delete-other-${Date.now()}`;
      await db
        .insert(kiloclaw_inbound_email_reserved_aliases)
        .values([{ alias }, { alias: otherAlias }]);
      await db.insert(kiloclaw_inbound_email_aliases).values([
        { alias, instance_id: instance.id },
        { alias: otherAlias, instance_id: otherInstance.id },
      ]);

      await db
        .update(kiloclaw_instances)
        .set({ destroyed_at: new Date().toISOString() })
        .where(eq(kiloclaw_instances.id, instance.id));

      await softDeleteUser(user.id);

      expect(
        await db
          .select({ count: count() })
          .from(kiloclaw_inbound_email_aliases)
          .where(eq(kiloclaw_inbound_email_aliases.instance_id, instance.id))
          .then(r => r[0].count)
      ).toBe(0);
      expect(
        await db
          .select({ count: count() })
          .from(kiloclaw_inbound_email_aliases)
          .where(eq(kiloclaw_inbound_email_aliases.instance_id, otherInstance.id))
          .then(r => r[0].count)
      ).toBe(1);
      expect(
        await db
          .select({ count: count() })
          .from(kiloclaw_inbound_email_reserved_aliases)
          .where(eq(kiloclaw_inbound_email_reserved_aliases.alias, alias))
          .then(r => r[0].count)
      ).toBe(1);
    });

    it('should delete kiloclaw_google_oauth_connections for the user instances', async () => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();

      const [instance] = await db
        .insert(kiloclaw_instances)
        .values({
          user_id: user.id,
          sandbox_id: `test-gdpr-oauth-${Date.now()}`,
        })
        .returning({ id: kiloclaw_instances.id });
      const [otherInstance] = await db
        .insert(kiloclaw_instances)
        .values({
          user_id: otherUser.id,
          sandbox_id: `test-gdpr-oauth-other-${Date.now()}`,
        })
        .returning({ id: kiloclaw_instances.id });

      await db.insert(kiloclaw_google_oauth_connections).values([
        {
          instance_id: instance.id,
          account_email: 'owner@example.com',
          account_subject: 'owner-subject',
          oauth_client_id: 'client-owner',
          refresh_token_encrypted: 'enc-owner',
          scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
          capabilities: ['calendar_read'],
          grants_by_source: { oauth: ['calendar_read'] },
        },
        {
          instance_id: otherInstance.id,
          account_email: 'other@example.com',
          account_subject: 'other-subject',
          oauth_client_id: 'client-other',
          refresh_token_encrypted: 'enc-other',
          scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
          capabilities: ['calendar_read'],
          grants_by_source: { oauth: ['calendar_read'] },
        },
      ]);

      await db
        .update(kiloclaw_instances)
        .set({ destroyed_at: new Date().toISOString() })
        .where(eq(kiloclaw_instances.id, instance.id));

      await softDeleteUser(user.id);

      expect(
        await db
          .select({ count: count() })
          .from(kiloclaw_google_oauth_connections)
          .where(eq(kiloclaw_google_oauth_connections.instance_id, instance.id))
          .then(r => r[0].count)
      ).toBe(0);
      expect(
        await db
          .select({ count: count() })
          .from(kiloclaw_google_oauth_connections)
          .where(eq(kiloclaw_google_oauth_connections.instance_id, otherInstance.id))
          .then(r => r[0].count)
      ).toBe(1);
    });

    it('should retain kiloclaw_email_log rows for the user', async () => {
      const user = await insertTestUser();

      await db.insert(kiloclaw_email_log).values({
        user_id: user.id,
        email_type: 'claw_trial_1d',
      });

      await softDeleteUser(user.id);

      expect(
        await db
          .select({ count: count() })
          .from(kiloclaw_email_log)
          .where(eq(kiloclaw_email_log.user_id, user.id))
          .then(r => r[0].count)
      ).toBe(1);
    });

    it('should retain transactional_email_log rows for the user', async () => {
      const user = await insertTestUser();
      const orgId = randomUUID();

      await db.insert(organizations).values({
        id: orgId,
        name: 'Transactional Email Retention Org',
        stripe_customer_id: `stripe-org-${orgId}`,
        plan: 'teams',
      });

      await db.insert(transactional_email_log).values({
        user_id: user.id,
        organization_id: orgId,
        email_type: 'organization_credits_top_up_confirmation',
        idempotency_key: `ch_retain_${randomUUID()}`,
      });

      await softDeleteUser(user.id);

      const retainedLogs = await db
        .select()
        .from(transactional_email_log)
        .where(eq(transactional_email_log.user_id, user.id));
      expect(retainedLogs).toHaveLength(1);
      expect(retainedLogs[0].organization_id).toBe(orgId);
    });

    it('should allow soft-delete when a transferred past-due KiloClaw predecessor has a canceled current successor', async () => {
      const user = await insertTestUser();
      const successorId = randomUUID();
      await db.insert(kiloclaw_subscriptions).values({
        id: successorId,
        user_id: user.id,
        plan: 'standard',
        status: 'canceled',
      });
      await db.insert(kiloclaw_subscriptions).values({
        user_id: user.id,
        plan: 'standard',
        status: 'past_due',
        transferred_to_subscription_id: successorId,
      });

      await expect(assertUserCanBeSoftDeleted(user.id)).resolves.toBeUndefined();
      await expect(softDeleteUser(user.id)).resolves.toBeUndefined();

      const softDeleted = await findUserById(user.id);
      expect(softDeleted!.blocked_reason).toMatch(/^soft-deleted at \d{4}-\d{2}-\d{2}T/);
    });

    it('should throw SoftDeletePreconditionError for a current past-due KiloClaw subscription', async () => {
      const user = await insertTestUser();
      await db.insert(kiloclaw_subscriptions).values({
        user_id: user.id,
        plan: 'standard',
        status: 'past_due',
        transferred_to_subscription_id: null,
      });

      await expect(assertUserCanBeSoftDeleted(user.id)).rejects.toThrow(
        SoftDeletePreconditionError
      );
      await expect(softDeleteUser(user.id)).rejects.toThrow(SoftDeletePreconditionError);
      const userAfter = await findUserById(user.id);
      expect(userAfter!.google_user_email).toBe(user.google_user_email);
    });

    it('should throw SoftDeletePreconditionError for active KiloClaw subscription', async () => {
      const user = await insertTestUser();
      await db.insert(kiloclaw_subscriptions).values({
        user_id: user.id,
        plan: 'standard',
        status: 'active',
        cancel_at_period_end: false,
      });

      await expect(assertUserCanBeSoftDeleted(user.id)).rejects.toThrow(
        SoftDeletePreconditionError
      );
      await expect(softDeleteUser(user.id)).rejects.toThrow(SoftDeletePreconditionError);
      // User should not be modified
      const userAfter = await findUserById(user.id);
      expect(userAfter!.google_user_email).toBe(user.google_user_email);
    });

    it('should throw SoftDeletePreconditionError for KiloClaw subscription pending cancellation', async () => {
      const user = await insertTestUser();
      await db.insert(kiloclaw_subscriptions).values({
        user_id: user.id,
        plan: 'standard',
        status: 'active',
        cancel_at_period_end: true,
      });

      // Active subscriptions with cancel_at_period_end are still live in Stripe
      // until period end and can emit lifecycle webhooks, so deletion is blocked.
      await expect(softDeleteUser(user.id)).rejects.toThrow(SoftDeletePreconditionError);
      const userAfter = await findUserById(user.id);
      expect(userAfter!.google_user_email).toBe(user.google_user_email);
    });

    it('should throw SoftDeletePreconditionError for trialing KiloClaw subscription', async () => {
      const user = await insertTestUser();
      await db.insert(kiloclaw_subscriptions).values({
        user_id: user.id,
        plan: 'trial',
        status: 'trialing',
        trial_ends_at: new Date(Date.now() + 86_400_000).toISOString(),
      });

      await expect(softDeleteUser(user.id)).rejects.toThrow(SoftDeletePreconditionError);
      const userAfter = await findUserById(user.id);
      expect(userAfter!.google_user_email).toBe(user.google_user_email);
    });

    it('should terminate managed Coding Plan access and anonymize inventory on soft delete', async () => {
      const { sealedInventoryColumns } =
        await import('@/tests/helpers/coding-plan-inventory.helper');
      const user = await insertTestUser();
      const [inventoryKey] = await db
        .insert(coding_plan_key_inventory)
        .values({
          plan_id: 'minimax-token-plan-plus',
          provider_id: 'minimax',
          upstream_plan_id: 'minimax-gdpr-plan',
          ...sealedInventoryColumns('test-key-for-gdpr'),
          credential_fingerprint: `gdpr-${randomUUID()}`,
          status: 'assigned',
          assigned_to_user_id: user.id,
          assigned_at: new Date().toISOString(),
        })
        .returning();
      const [canceledRevokedInventory] = await db
        .insert(coding_plan_key_inventory)
        .values({
          plan_id: 'minimax-token-plan-plus',
          provider_id: 'minimax',
          upstream_plan_id: 'minimax-gdpr-canceled-revoked',
          ...sealedInventoryColumns('test-key-for-gdpr-revoked'),
          credential_fingerprint: `gdpr-revoked-${randomUUID()}`,
          status: 'revoked',
          assigned_to_user_id: user.id,
          assigned_at: new Date().toISOString(),
        })
        .returning();
      const [canceledAssignedInventory] = await db
        .insert(coding_plan_key_inventory)
        .values({
          plan_id: 'minimax-token-plan-plus',
          provider_id: 'minimax',
          upstream_plan_id: 'minimax-gdpr-canceled-assigned',
          ...sealedInventoryColumns('test-key-for-gdpr-assigned'),
          credential_fingerprint: `gdpr-assigned-${randomUUID()}`,
          status: 'assigned',
          assigned_to_user_id: user.id,
          assigned_at: new Date().toISOString(),
        })
        .returning();
      const [byokKey] = await db
        .insert(byok_api_keys)
        .values({
          kilo_user_id: user.id,
          provider_id: 'minimax',
          encrypted_api_key_envelope: testByokEnvelope('test-key-for-gdpr'),
          management_source: 'coding_plan',
          created_by: user.id,
        })
        .returning();

      const subscriptionValues = {
        user_id: user.id,
        plan_id: 'minimax-token-plan-plus',
        provider_id: 'minimax',
        cost_microdollars: 20_000_000,
        billing_period_days: 30,
        current_period_start: new Date().toISOString(),
        current_period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        credit_renewal_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      };
      await db.insert(coding_plan_subscriptions).values([
        {
          ...subscriptionValues,
          key_inventory_id: inventoryKey.id,
          installed_byok_key_id: byokKey.id,
          status: 'active',
        },
        {
          ...subscriptionValues,
          key_inventory_id: canceledRevokedInventory.id,
          status: 'canceled',
          cancellation_reason: 'user_canceled',
          canceled_at: new Date().toISOString(),
        },
        {
          ...subscriptionValues,
          key_inventory_id: canceledAssignedInventory.id,
          status: 'canceled',
          cancellation_reason: 'user_canceled',
          canceled_at: new Date().toISOString(),
        },
      ]);

      await softDeleteUser(user.id);

      const [subscription] = await db
        .select()
        .from(coding_plan_subscriptions)
        .where(eq(coding_plan_subscriptions.key_inventory_id, inventoryKey.id));
      expect(subscription.status).toBe('canceled');
      expect(subscription.cancellation_reason).toBe('account_deleted');
      expect(subscription.canceled_at).not.toBeNull();
      expect(subscription.installed_byok_key_id).toBeNull();

      const [retainedInventory] = await db
        .select()
        .from(coding_plan_key_inventory)
        .where(eq(coding_plan_key_inventory.id, inventoryKey.id));
      expect(retainedInventory.status).toBe('revocation_pending');
      expect(retainedInventory.upstream_plan_id).toBe('minimax-gdpr-plan');
      expect(retainedInventory.encrypted_api_key_envelope).toBeNull();
      expect(retainedInventory.assigned_to_user_id).toBeNull();
      expect(retainedInventory.assigned_at).toBeNull();
      expect(retainedInventory.revocation_requested_at).not.toBeNull();

      const [revokedInventoryAfterDelete] = await db
        .select()
        .from(coding_plan_key_inventory)
        .where(eq(coding_plan_key_inventory.id, canceledRevokedInventory.id));
      expect(revokedInventoryAfterDelete.status).toBe('revoked');
      expect(revokedInventoryAfterDelete.assigned_to_user_id).toBeNull();
      expect(revokedInventoryAfterDelete.assigned_at).toBeNull();

      const [assignedInventoryAfterDelete] = await db
        .select()
        .from(coding_plan_key_inventory)
        .where(eq(coding_plan_key_inventory.id, canceledAssignedInventory.id));
      expect(assignedInventoryAfterDelete.status).toBe('revocation_pending');
      expect(assignedInventoryAfterDelete.encrypted_api_key_envelope).toBeNull();
      expect(assignedInventoryAfterDelete.assigned_to_user_id).toBeNull();
      expect(assignedInventoryAfterDelete.assigned_at).toBeNull();
      expect(assignedInventoryAfterDelete.revocation_requested_at).not.toBeNull();

      const byokKeys = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.kilo_user_id, user.id));
      expect(byokKeys).toHaveLength(0);
    });

    it('should not revoke a recycled inventory row reassigned to another user on soft delete', async () => {
      const { sealedInventoryColumns } =
        await import('@/tests/helpers/coding-plan-inventory.helper');
      const erasedUser = await insertTestUser();
      const otherUser = await insertTestUser();
      const [recycledInventory] = await db
        .insert(coding_plan_key_inventory)
        .values({
          plan_id: 'minimax-token-plan-plus',
          provider_id: 'minimax',
          upstream_plan_id: 'minimax-gdpr-recycled',
          ...sealedInventoryColumns('test-key-for-recycled'),
          credential_fingerprint: `gdpr-recycled-${randomUUID()}`,
          status: 'assigned',
          assigned_to_user_id: otherUser.id,
          assigned_at: new Date().toISOString(),
        })
        .returning();
      await db.insert(coding_plan_subscriptions).values({
        user_id: erasedUser.id,
        plan_id: 'minimax-token-plan-plus',
        provider_id: 'minimax',
        key_inventory_id: recycledInventory.id,
        cost_microdollars: 20_000_000,
        billing_period_days: 30,
        current_period_start: new Date().toISOString(),
        current_period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        credit_renewal_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        status: 'canceled',
        cancellation_reason: 'user_canceled',
        canceled_at: new Date().toISOString(),
      });

      await softDeleteUser(erasedUser.id);

      const [inventoryAfterDelete] = await db
        .select()
        .from(coding_plan_key_inventory)
        .where(eq(coding_plan_key_inventory.id, recycledInventory.id));
      expect(inventoryAfterDelete.status).toBe('assigned');
      expect(inventoryAfterDelete.assigned_to_user_id).toBe(otherUser.id);
      expect(inventoryAfterDelete.assigned_at).toEqual(recycledInventory.assigned_at);
      expect(inventoryAfterDelete.encrypted_api_key_envelope).toEqual(
        recycledInventory.encrypted_api_key_envelope
      );
      expect(inventoryAfterDelete.revocation_requested_at).toBeNull();
    });

    it('should lock coding-plan subscriptions before deriving the credential cleanup queue', async () => {
      const { sealedInventoryColumns } =
        await import('@/tests/helpers/coding-plan-inventory.helper');
      const user = await insertTestUser();
      const [inventoryKey] = await db
        .insert(coding_plan_key_inventory)
        .values({
          plan_id: 'minimax-token-plan-plus',
          provider_id: 'minimax',
          upstream_plan_id: 'minimax-lock-test',
          ...sealedInventoryColumns('test-key-for-lock'),
          credential_fingerprint: `lock-${randomUUID()}`,
          status: 'assigned',
          assigned_to_user_id: user.id,
          assigned_at: new Date().toISOString(),
        })
        .returning();
      const [reassignmentTarget] = await db
        .insert(coding_plan_key_inventory)
        .values({
          plan_id: 'minimax-token-plan-plus',
          provider_id: 'minimax',
          upstream_plan_id: `minimax-reassigned-${randomUUID()}`,
          ...sealedInventoryColumns('test-key-for-reassignment'),
          credential_fingerprint: `reassigned-${randomUUID()}`,
          status: 'available',
        })
        .returning();
      const [subscription] = await db
        .insert(coding_plan_subscriptions)
        .values({
          user_id: user.id,
          plan_id: 'minimax-token-plan-plus',
          provider_id: 'minimax',
          key_inventory_id: inventoryKey.id,
          cost_microdollars: 20_000_000,
          billing_period_days: 30,
          current_period_start: new Date().toISOString(),
          current_period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
          credit_renewal_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
          status: 'active',
        })
        .returning();

      const { promise: lockHeld, resolve: signalLockHeld } = Promise.withResolvers<number>();
      const { promise: releaseGate, resolve: allowRelease } = Promise.withResolvers<void>();
      let holder: Promise<void> | undefined;
      let deletePromise: Promise<unknown> | undefined;
      let probePromise: Promise<unknown> | undefined;

      try {
        // Hold the inventory row lock so the deletion pauses after it has read the
        // user's coding-plan subscriptions but before it queues credential cleanup.
        holder = db.transaction(async tx => {
          await tx
            .select({ id: coding_plan_key_inventory.id })
            .from(coding_plan_key_inventory)
            .where(eq(coding_plan_key_inventory.id, inventoryKey.id))
            .for('update');
          const backend = await tx.execute<{ pid: number }>(
            sql`SELECT pg_backend_pid()::int AS pid`
          );
          const pid = backend.rows[0]?.pid;
          if (pid === undefined) throw new Error('PostgreSQL backend pid unavailable');
          signalLockHeld(pid);
          await releaseGate;
        });
        const holderPid = await lockHeld;
        deletePromise = softDeleteUser(user.id);

        let blocked = false;
        for (let attempt = 0; attempt < 2000 && !blocked; attempt += 1) {
          const waiting = await db.execute(sql`
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database()
              AND wait_event_type = 'Lock'
              AND ${holderPid} = ANY(pg_blocking_pids(pid))
          `);
          blocked = waiting.rows.length > 0;
        }
        expect(blocked).toBe(true);

        // A concurrent reassignment tries to move the live subscription to another
        // credential while the deletion waits. The deletion must already hold the
        // subscription row lock, so the reassignment waits and then finds no live
        // subscription once the deletion cancels it.
        let probeSettled = false;
        probePromise = db
          .execute<{ id: string }>(sql`
            /* credential-reassignment-probe */
            UPDATE coding_plan_subscriptions
            SET key_inventory_id = ${reassignmentTarget.id}
            WHERE id = ${subscription.id}
              AND status IN ('active', 'past_due')
            RETURNING id
          `)
          .then(result => {
            probeSettled = true;
            return result;
          });

        let probeBlocked = false;
        for (let attempt = 0; attempt < 2000 && !probeSettled && !probeBlocked; attempt += 1) {
          const waiting = await db.execute(sql`
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database()
              AND wait_event_type = 'Lock'
              AND query LIKE '%credential-reassignment-probe%'
          `);
          probeBlocked = waiting.rows.length > 0;
        }
        expect(probeBlocked).toBe(true);

        allowRelease();
        await holder;
        await deletePromise;
        const probeResult = (await probePromise) as { rows: { id: string }[] };
        expect(probeResult.rows).toHaveLength(0);

        const [inventoryAfterDelete] = await db
          .select()
          .from(coding_plan_key_inventory)
          .where(eq(coding_plan_key_inventory.id, inventoryKey.id));
        expect(inventoryAfterDelete.status).toBe('revocation_pending');
        expect(inventoryAfterDelete.assigned_to_user_id).toBeNull();
        expect(inventoryAfterDelete.encrypted_api_key_envelope).toBeNull();

        const [targetAfterDelete] = await db
          .select()
          .from(coding_plan_key_inventory)
          .where(eq(coding_plan_key_inventory.id, reassignmentTarget.id));
        expect(targetAfterDelete.status).toBe('available');
        expect(targetAfterDelete.assigned_to_user_id).toBeNull();
        expect(targetAfterDelete.encrypted_api_key_envelope).toEqual(
          reassignmentTarget.encrypted_api_key_envelope
        );
      } finally {
        allowRelease();
        await probePromise?.catch(() => undefined);
        await deletePromise?.catch(() => undefined);
        await holder?.catch(() => undefined);
      }
    });

    it('should delete device sessions and refresh tokens', async () => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();

      // Create a device session for the user
      const [session] = await db
        .insert(device_sessions)
        .values({
          kilo_user_id: user.id,
          user_agent: 'TestAgent/1.0',
        })
        .returning({ id: device_sessions.id });

      // Create a refresh token for the session
      await db.insert(device_refresh_tokens).values({
        token_hash: 'test-hash-1',
        device_session_id: session.id,
        expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      });

      // Create a session for the other user
      const [otherSession] = await db
        .insert(device_sessions)
        .values({
          kilo_user_id: otherUser.id,
          user_agent: 'OtherAgent/1.0',
        })
        .returning({ id: device_sessions.id });

      await db.insert(device_refresh_tokens).values({
        token_hash: 'test-hash-2',
        device_session_id: otherSession.id,
        expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      });

      await softDeleteUser(user.id);

      // User's sessions and tokens must be gone
      expect(
        await db
          .select({ count: count() })
          .from(device_sessions)
          .where(eq(device_sessions.kilo_user_id, user.id))
          .then(r => r[0].count)
      ).toBe(0);

      // Other user's sessions and tokens must remain
      expect(
        await db
          .select({ count: count() })
          .from(device_sessions)
          .where(eq(device_sessions.kilo_user_id, otherUser.id))
          .then(r => r[0].count)
      ).toBe(1);
      expect(
        await db
          .select({ count: count() })
          .from(device_refresh_tokens)
          .where(eq(device_refresh_tokens.device_session_id, otherSession.id))
          .then(r => r[0].count)
      ).toBe(1);
    });

    it('should delete sign-in contexts', async () => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();
      for (const userId of [user.id, otherUser.id]) {
        await recordSignInContext({
          userId,
          device: { kind: 'browser_cookie', secret: 'laptop' },
          network: 'DE 203.0.0.0/16',
        });
      }

      await softDeleteUser(user.id);

      const remaining = await db
        .selectDistinct({ userId: user_sign_in_contexts.user_id })
        .from(user_sign_in_contexts)
        .where(inArray(user_sign_in_contexts.user_id, [user.id, otherUser.id]));
      expect(remaining).toEqual([{ userId: otherUser.id }]);
    });

    it('a sign-in check after soft deletion writes no sign-in contexts', async () => {
      const user = await insertTestUser();

      await softDeleteUser(user.id);

      await expect(
        recordSignInContext({
          userId: user.id,
          device: { kind: 'browser_cookie', secret: 'laptop' },
          network: 'DE 203.0.0.0/16',
        })
      ).resolves.toEqual({ kind: 'account_inactive' });
      expect(
        await db
          .select({ kind: user_sign_in_contexts.kind })
          .from(user_sign_in_contexts)
          .where(eq(user_sign_in_contexts.user_id, user.id))
      ).toEqual([]);
    });

    it('should delete native attested keys and admission challenges', async () => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();

      // Insert a native attested key for the user
      await db.insert(native_attested_keys).values({
        key_id: 'test-key-1',
        kilo_user_id: user.id,
        platform: 'ios',
        public_key: 'base64pubkey1',
        sign_count: 5,
        attested_at: new Date().toISOString(),
      });

      // Insert a native attested key for the other user
      await db.insert(native_attested_keys).values({
        key_id: 'test-key-2',
        kilo_user_id: otherUser.id,
        platform: 'android',
        public_key: 'base64pubkey2',
        sign_count: 3,
        attested_at: new Date().toISOString(),
      });

      // Insert an admission challenge (ephemeral, no user FK)
      await db.insert(native_admission_challenges).values({
        challenge: 'test-challenge-1',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });

      await softDeleteUser(user.id);

      // User's key must be gone
      const userKey = await db.query.native_attested_keys.findFirst({
        where: eq(native_attested_keys.key_id, 'test-key-1'),
      });
      expect(userKey).toBeUndefined();

      // Other user's key must remain
      const otherKey = await db.query.native_attested_keys.findFirst({
        where: eq(native_attested_keys.key_id, 'test-key-2'),
      });
      expect(otherKey).toBeDefined();

      // Challenge persists (cleaned by cron, not by soft-delete)
      const challenge = await db.query.native_admission_challenges.findFirst({
        where: eq(native_admission_challenges.challenge, 'test-challenge-1'),
      });
      expect(challenge).toBeDefined();
    });

    it('should throw SoftDeletePreconditionError for active KiloClaw instance even without live subscription', async () => {
      const user = await insertTestUser();

      await db.insert(kiloclaw_instances).values({
        user_id: user.id,
        sandbox_id: `test-active-instance-${Date.now()}`,
      });

      await expect(softDeleteUser(user.id)).rejects.toThrow(SoftDeletePreconditionError);
      const userAfter = await findUserById(user.id);
      expect(userAfter!.google_user_email).toBe(user.google_user_email);
    });

    it('deletes moderation reports, blocks, mutes, and terms acceptances for the user only', async () => {
      const user = await insertTestUser();
      const otherUser = await insertTestUser();

      const [report] = await db
        .insert(content_moderation_reports)
        .values({
          kilo_user_id: user.id,
          surface: 'ai_output',
          target_kind: 'message',
          target_id: 'msg-1',
          reason: 'other',
          context_json: { platform: 'mobile' },
        })
        .returning();
      const [otherReport] = await db
        .insert(content_moderation_reports)
        .values({
          kilo_user_id: otherUser.id,
          surface: 'ai_output',
          target_kind: 'message',
          target_id: 'msg-2',
          reason: 'other',
          context_json: { platform: 'mobile' },
        })
        .returning();

      const [block] = await db
        .insert(user_moderation_blocks)
        .values({ blocker_user_id: user.id, blocked_github_login: 'alice' })
        .returning();
      const [otherBlock] = await db
        .insert(user_moderation_blocks)
        .values({ blocker_user_id: otherUser.id, blocked_github_login: 'bob' })
        .returning();

      const [mute] = await db
        .insert(user_moderation_mutes)
        .values({ blocker_user_id: user.id, muted_github_login: 'carol' })
        .returning();
      const [otherMute] = await db
        .insert(user_moderation_mutes)
        .values({ blocker_user_id: otherUser.id, muted_github_login: 'dave' })
        .returning();

      const [terms] = await db
        .insert(user_terms_acceptances)
        .values({ kilo_user_id: user.id, terms_version: 'ugc-2026-08-17', age_posture: '13_plus' })
        .returning();
      const [otherTerms] = await db
        .insert(user_terms_acceptances)
        .values({
          kilo_user_id: otherUser.id,
          terms_version: 'ugc-2026-08-17',
          age_posture: '13_plus',
        })
        .returning();

      if (
        !report ||
        !otherReport ||
        !block ||
        !otherBlock ||
        !mute ||
        !otherMute ||
        !terms ||
        !otherTerms
      ) {
        throw new Error('Failed to seed moderation rows');
      }

      await softDeleteUser(user.id);

      expect(
        await db
          .select()
          .from(content_moderation_reports)
          .where(eq(content_moderation_reports.id, report.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(content_moderation_reports)
          .where(eq(content_moderation_reports.id, otherReport.id))
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(user_moderation_blocks)
          .where(eq(user_moderation_blocks.id, block.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(user_moderation_blocks)
          .where(eq(user_moderation_blocks.id, otherBlock.id))
      ).toHaveLength(1);
      expect(
        await db.select().from(user_moderation_mutes).where(eq(user_moderation_mutes.id, mute.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(user_moderation_mutes)
          .where(eq(user_moderation_mutes.id, otherMute.id))
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(user_terms_acceptances)
          .where(eq(user_terms_acceptances.id, terms.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(user_terms_acceptances)
          .where(eq(user_terms_acceptances.id, otherTerms.id))
      ).toHaveLength(1);
    });

    it('does not mutate user deletion queue rows', async () => {
      const user = await insertTestUser({
        google_user_email: 'pii-to-scrub@example.com',
      });
      const [request] = await db
        .insert(user_deletion_requests)
        .values({
          user_id: user.id,
          status: UserDeletionRequestStatus.InProgress,
          target_email: user.google_user_email,
          target_email_hmac: 'a'.repeat(64),
          cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
        })
        .returning();
      if (!request) throw new Error('expected request');

      await softDeleteUser(user.id);

      const [after] = await db
        .select()
        .from(user_deletion_requests)
        .where(eq(user_deletion_requests.id, request.id));
      expect(after?.target_email).toBe('pii-to-scrub@example.com');
      expect(after?.status).toBe(UserDeletionRequestStatus.InProgress);
      expect(after?.anonymized_at).toBeNull();
    });
  });

  describe('forceImmediateExpirationRecomputation', () => {
    afterEach(async () => {
      await db.delete(kilocode_users);
    });

    it('should set next_credit_expiration_at to now for existing user', async () => {
      const futureDate = new Date(Date.now() + 1000 * 60 * 60 * 24).toISOString();
      const user = await insertTestUser({
        next_credit_expiration_at: futureDate,
      });

      const userBefore = await findUserById(user.id);
      expect(userBefore).toBeDefined();
      expect(new Date(userBefore!.next_credit_expiration_at!).toISOString()).toBe(futureDate);

      await forceImmediateExpirationRecomputation(user.id);

      const userAfter = await findUserById(user.id);
      expect(userAfter).toBeDefined();
      expect(new Date(userAfter!.next_credit_expiration_at!).toISOString()).not.toBe(futureDate);
      expect(userAfter!.next_credit_expiration_at).not.toBeNull();
      // Should be roughly now
      const diff = Math.abs(new Date(userAfter!.next_credit_expiration_at!).getTime() - Date.now());
      expect(diff).toBeLessThan(5000); // within 5 seconds
      expect(userAfter!.updated_at).not.toBe(userBefore!.updated_at);
    });

    it('should handle non-existent user gracefully', async () => {
      await expect(
        forceImmediateExpirationRecomputation('non-existent-user')
      ).resolves.not.toThrow();
    });

    it('should work when next_credit_expiration_at is already null', async () => {
      const user = await insertTestUser({
        next_credit_expiration_at: null,
      });

      const userBefore = await findUserById(user.id);
      expect(userBefore).toBeDefined();
      expect(userBefore!.next_credit_expiration_at).toBeNull();

      await forceImmediateExpirationRecomputation(user.id);

      const userAfter = await findUserById(user.id);
      expect(userAfter).toBeDefined();
      expect(userAfter!.next_credit_expiration_at).not.toBeNull();
      expect(userAfter!.updated_at).not.toBe(userBefore!.updated_at);
    });

    it('should only affect the specified user', async () => {
      const futureDate = new Date(Date.now() + 1000 * 60 * 60 * 24).toISOString();
      const user1 = await insertTestUser({
        next_credit_expiration_at: futureDate,
      });
      const user2 = await insertTestUser({
        next_credit_expiration_at: futureDate,
      });

      const user1Before = await findUserById(user1.id);
      const user2Before = await findUserById(user2.id);
      expect(new Date(user1Before!.next_credit_expiration_at!).toISOString()).toBe(futureDate);
      expect(new Date(user2Before!.next_credit_expiration_at!).toISOString()).toBe(futureDate);

      await forceImmediateExpirationRecomputation(user1.id);

      const user1After = await findUserById(user1.id);
      const user2After = await findUserById(user2.id);

      expect(new Date(user1After!.next_credit_expiration_at!).toISOString()).not.toBe(futureDate);
      expect(new Date(user2After!.next_credit_expiration_at!).toISOString()).toBe(futureDate);
    });
  });

  describe('findUsersByIds', () => {
    test('should return empty Map for empty input', async () => {
      const result = await findUsersByIds([]);
      expect(result.size).toBe(0);
      expect(result).toEqual(new Map());
    });

    test('should return single user for single ID', async () => {
      const testUser = await insertTestUser({
        google_user_name: 'Single User',
        google_user_email: 'single@example.com',
      });

      const result = await findUsersByIds([testUser.id]);

      expect(result.size).toBe(1);
      const user = result.get(testUser.id);
      expect(user?.id).toBe(testUser.id);
      expect(user?.google_user_name).toBe('Single User');
      expect(user?.google_user_email).toBe('single@example.com');
    });

    test('should return multiple users for multiple IDs', async () => {
      const user1 = await insertTestUser({
        google_user_name: 'User One',
        google_user_email: 'user1@example.com',
      });

      const user2 = await insertTestUser({
        google_user_name: 'User Two',
        google_user_email: 'user2@example.com',
      });

      const user3 = await insertTestUser({
        google_user_name: 'User Three',
        google_user_email: 'user3@example.com',
      });

      const result = await findUsersByIds([user1.id, user2.id, user3.id]);

      expect(result.size).toBe(3);

      const resultIds = Array.from(result.keys()).sort();
      const expectedIds = [user1.id, user2.id, user3.id].sort();
      expect(resultIds).toEqual(expectedIds);

      // Verify each user is returned correctly
      expect(result.get(user1.id)?.google_user_name).toBe('User One');
      expect(result.get(user2.id)?.google_user_name).toBe('User Two');
      expect(result.get(user3.id)?.google_user_name).toBe('User Three');
    });

    test('should handle mix of existing and non-existent IDs', async () => {
      const existingUser = await insertTestUser({
        google_user_name: 'Existing User',
        google_user_email: 'existing@example.com',
      });

      const result = await findUsersByIds([
        existingUser.id,
        'non-existent-id-1',
        'non-existent-id-2',
      ]);

      expect(result.size).toBe(1);
      const user = result.get(existingUser.id);
      expect(user?.id).toBe(existingUser.id);
      expect(user?.google_user_name).toBe('Existing User');
    });

    test('should handle duplicate IDs', async () => {
      const testUser = await insertTestUser({
        google_user_name: 'Duplicate Test User',
        google_user_email: 'duplicate@example.com',
      });

      const result = await findUsersByIds([testUser.id, testUser.id, testUser.id]);

      expect(result.size).toBe(1);
      const user = result.get(testUser.id);
      expect(user?.id).toBe(testUser.id);
      expect(user?.google_user_name).toBe('Duplicate Test User');
    });

    test('should return empty Map for all non-existent IDs', async () => {
      const result = await findUsersByIds(['non-existent-1', 'non-existent-2', 'non-existent-3']);

      expect(result.size).toBe(0);
      expect(result).toEqual(new Map());
    });
  });

  describe('unlinkAuthProviderFromUser ChatGPT connection', () => {
    async function seedUserWithOpenAiProvider() {
      const user = await insertTestUser();
      await db.insert(user_auth_provider).values([
        {
          kilo_user_id: user.id,
          provider: 'google',
          provider_account_id: `google-${user.id}`,
          email: user.google_user_email,
          avatar_url: '',
          hosted_domain: null,
        },
        {
          kilo_user_id: user.id,
          provider: 'openai',
          provider_account_id: `openai-${user.id}`,
          email: user.google_user_email,
          avatar_url: '',
          hosted_domain: null,
        },
      ]);
      return user;
    }

    async function seedOpenAiConnection(userId: string) {
      await db.insert(openai_chatgpt_connections).values({
        kilo_user_id: userId,
        organization_id: null,
        ...chatGptConnectionColumns('token'),
        created_by: userId,
      });
    }

    async function seedOpenAiOrganizationConnection(organizationId: string, createdBy: string) {
      await db.insert(openai_chatgpt_connections).values({
        kilo_user_id: createdBy,
        organization_id: organizationId,
        ...chatGptConnectionColumns('org-token'),
        created_by: createdBy,
      });
    }

    test('deletes the personal ChatGPT connection when unlinking openai', async () => {
      const user = await seedUserWithOpenAiProvider();
      await seedOpenAiConnection(user.id);

      const result = await unlinkAuthProviderFromUser(user.id, 'openai');

      expect(result.success).toBe(true);
      const rows = await db
        .select()
        .from(openai_chatgpt_connections)
        .where(
          and(
            eq(openai_chatgpt_connections.kilo_user_id, user.id),
            isNull(openai_chatgpt_connections.organization_id)
          )
        );
      expect(rows).toHaveLength(0);
    });

    test('keeps an organization ChatGPT connection created by the same person when unlinking openai', async () => {
      const user = await seedUserWithOpenAiProvider();
      await seedOpenAiConnection(user.id);
      const organization = await createTestOrganization(`Keep ${randomUUID()}`, user.id, 0);
      await seedOpenAiOrganizationConnection(organization.id, user.id);

      const result = await unlinkAuthProviderFromUser(user.id, 'openai');

      expect(result.success).toBe(true);
      const rows = await db
        .select()
        .from(openai_chatgpt_connections)
        .where(eq(openai_chatgpt_connections.organization_id, organization.id));
      expect(rows).toHaveLength(1);
    });

    test('keeps the ChatGPT connection when unlinking another provider', async () => {
      const user = await seedUserWithOpenAiProvider();
      await seedOpenAiConnection(user.id);

      const result = await unlinkAuthProviderFromUser(user.id, 'google');

      expect(result.success).toBe(true);
      const rows = await db
        .select()
        .from(openai_chatgpt_connections)
        .where(
          and(
            eq(openai_chatgpt_connections.kilo_user_id, user.id),
            isNull(openai_chatgpt_connections.organization_id)
          )
        );
      expect(rows).toHaveLength(1);
    });
  });

  describe('unlinkAuthProviderFromUser pending account copy', () => {
    // A Gmail primary is authoritative for Google, so the account builds a mirror snapshot
    // instead of refusing it as `unverified_primary_email`.
    async function seedCopyUser(second: AuthProviderId = 'github') {
      const user = await insertTestUserAndGoogleAuth({
        google_user_email: `copy-unlink-${randomUUID()}@gmail.com`,
      });
      await expect(
        linkAuthProviderToUser({
          kilo_user_id: user.id,
          provider: second,
          provider_account_id: `${second}-${user.id}`,
          email: user.google_user_email,
          avatar_url: '',
          display_name: null,
          hosted_domain: null,
        })
      ).resolves.toMatchObject({ success: true });
      return user;
    }

    async function providersOf(userId: string) {
      return (await getUserAuthProviders(userId)).map(row => row.provider).sort();
    }

    test('delivers the pending mirror before removing the provider row', async () => {
      const env = jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
      });
      const user = await seedCopyUser();
      try {
        let providersAtDelivery: string[] = [];
        mockDeliverAccountImport.mockImplementation(async () => {
          providersAtDelivery = await providersOf(user.id);
          return { result: { outcome: 'imported' } };
        });

        await expect(unlinkAuthProviderFromUser(user.id, 'github')).resolves.toMatchObject({
          success: true,
        });

        // The replacement method reached UTS before the removal was enqueued.
        expect(providersAtDelivery).toEqual(['github', 'google']);
        expect(mockDeliverAccountImport).toHaveBeenCalledWith(
          expect.objectContaining({
            app_user_id: user.id,
            verified_identities: expect.arrayContaining([
              expect.objectContaining({ provider: 'github' }),
              expect.objectContaining({ provider: 'google' }),
            ]),
          })
        );
        expect(await providersOf(user.id)).toEqual(['google']);
        expect(
          await db.query.uts_web_authority_outbox.findFirst({
            where: and(
              eq(uts_web_authority_outbox.subject, user.id),
              eq(uts_web_authority_outbox.kind, 'credential-removal')
            ),
          })
        ).toMatchObject({
          body: {
            credential: {
              kind: 'identity',
              provider: 'github',
              provider_subject: `github-${user.id}`,
            },
          },
        });
      } finally {
        env.restore();
        await clearUtsCopyFixtures([user.id]);
      }
    });

    test('keeps the provider row and enqueues no removal when the mirror delivery retries', async () => {
      const env = jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
      });
      const user = await seedCopyUser();
      try {
        mockDeliverAccountImport.mockResolvedValue({ result: { outcome: 'unavailable' } });

        const result = await unlinkAuthProviderFromUser(user.id, 'github');

        expect(result).toMatchObject({
          success: false,
          error: {
            code: 'SERVICE_UNAVAILABLE',
            cause: { upstreamCode: 'sign_in_method_copy_pending' },
          },
        });
        expect(await providersOf(user.id)).toEqual(['github', 'google']);
        expect(
          await db.query.uts_web_authority_outbox.findFirst({
            where: and(
              eq(uts_web_authority_outbox.subject, user.id),
              eq(uts_web_authority_outbox.kind, 'credential-removal')
            ),
          })
        ).toBeUndefined();
      } finally {
        env.restore();
        await clearUtsCopyFixtures([user.id]);
      }
    });

    test('unlinks without a delivery once the pending import completed', async () => {
      const env = jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
      });
      const user = await seedCopyUser();
      try {
        await db
          .update(uts_account_import_outbox)
          .set({ status: 'completed' })
          .where(eq(uts_account_import_outbox.user_id, user.id));

        await expect(unlinkAuthProviderFromUser(user.id, 'github')).resolves.toMatchObject({
          success: true,
        });

        expect(mockDeliverAccountImport).not.toHaveBeenCalled();
        expect(await providersOf(user.id)).toEqual(['google']);
      } finally {
        env.restore();
        await clearUtsCopyFixtures([user.id]);
      }
    });

    test('skips the delivery when the snapshot keeps no method besides the removed one', async () => {
      const env = jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
      });
      // The mirror leaves an unapproved LinkedIn method out, so the snapshot holds only Google.
      const user = await seedCopyUser('linkedin');
      try {
        await expect(unlinkAuthProviderFromUser(user.id, 'google')).resolves.toMatchObject({
          success: true,
        });

        expect(mockDeliverAccountImport).not.toHaveBeenCalled();
        expect(await providersOf(user.id)).toEqual(['linkedin']);
      } finally {
        env.restore();
        await clearUtsCopyFixtures([user.id]);
      }
    });

    test('skips the delivery when an SSO-required snapshot keeps no WorkOS method', async () => {
      const env = jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
      });
      const user = await insertTestUserAndGoogleAuth({
        google_user_email: `copy-sso-${randomUUID()}@gmail.com`,
      });
      try {
        await db.insert(user_auth_provider).values([
          {
            kilo_user_id: user.id,
            provider: 'github',
            provider_account_id: `github-${user.id}`,
            email: user.google_user_email,
            avatar_url: '',
            hosted_domain: null,
          },
          {
            kilo_user_id: user.id,
            provider: 'workos',
            provider_account_id: `workos-${user.id}`,
            email: user.google_user_email,
            avatar_url: '',
            hosted_domain: null,
          },
        ]);
        await enqueueUtsAccountImport(user.id);
        const linkedAt = new Date().toISOString();
        mockLoadWebAccountMirror.mockResolvedValue({
          outcome: 'snapshot',
          snapshot: {
            mode: 'web_mirror',
            app_user_id: user.id,
            status: 'active',
            primary_email: user.google_user_email,
            verified_identities: [
              {
                provider: 'workos',
                provider_subject: `workos-${user.id}`,
                verified_email: null,
                workos_connection_id: 'connection',
                linked_at: linkedAt,
              },
              {
                provider: 'github',
                provider_subject: `github-${user.id}`,
                verified_email: null,
                workos_connection_id: null,
                linked_at: linkedAt,
              },
            ],
            sso_authority: {
              app_organization_id: randomUUID(),
              workos_organization_id: 'organization',
              workos_connection_id: 'connection',
              role: 'owner',
            },
            passkeys: [],
            rp_id: 'localhost',
            source_version: Date.parse(user.updated_at),
          },
        });

        await expect(unlinkAuthProviderFromUser(user.id, 'workos')).resolves.toMatchObject({
          success: true,
        });

        // The only survivor is a non-WorkOS method, which an SSO-required domain cannot use.
        expect(mockDeliverAccountImport).not.toHaveBeenCalled();
        expect(await providersOf(user.id)).toEqual(['github', 'google']);
      } finally {
        env.restore();
        await clearUtsCopyFixtures([user.id]);
      }
    });

    test('keeps the provider row while a mailbox proof correction is pending', async () => {
      const env = jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
      });
      const user = await seedCopyUser();
      try {
        await db.insert(uts_mailbox_proof_corrections).values({
          user_id: user.id,
          provider: 'google',
          provider_account_id: `google-${user.id}`,
          expected_verified_email: user.google_user_email,
          observed_at: new Date().toISOString(),
        });

        const result = await unlinkAuthProviderFromUser(user.id, 'github');

        expect(result).toMatchObject({
          success: false,
          error: {
            code: 'SERVICE_UNAVAILABLE',
            cause: { upstreamCode: 'sign_in_method_copy_pending' },
          },
        });
        expect(await providersOf(user.id)).toEqual(['github', 'google']);
        expect(mockDeliverAccountImport).not.toHaveBeenCalled();
      } finally {
        env.restore();
        await clearUtsCopyFixtures([user.id]);
      }
    });

    test('refuses the removal when the mirror changed after the delivery', async () => {
      const env = jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
      });
      const user = await seedCopyUser();
      try {
        const prepared = await prepareUnlinkAccountCopy(user.id, 'github');
        expect(prepared).toMatchObject({ success: true, mirroredVersion: expect.any(Number) });
        if (!prepared.success) throw new Error('the pending copy must be delivered');

        // A concurrent authority write moves the mirror the delivery settled.
        await withWebAuthorityWriter(async tx => {
          await advanceUserAuthorityVersion(tx, user.id);
        });
        const consumeApproval = jest.fn(async () => null);

        const result = await unlinkAuthProviderFromUser(user.id, 'github', {
          prepared,
          consumeApproval,
        });

        expect(result).toMatchObject({
          success: false,
          error: {
            code: 'SERVICE_UNAVAILABLE',
            cause: { upstreamCode: 'sign_in_method_copy_pending' },
          },
        });
        // The refused mirror never spent the caller's approval.
        expect(consumeApproval).not.toHaveBeenCalled();
        expect(await providersOf(user.id)).toEqual(['github', 'google']);
      } finally {
        env.restore();
        await clearUtsCopyFixtures([user.id]);
      }
    });
  });

  describe('deletion fence verdict on settlement and linking', () => {
    const FENCE_KEY = 'USER_DELETION_AUDIT_HMAC_KEY';

    afterEach(async () => {
      globalThis.__kilocodeServerSecretRead = undefined;
      await db.delete(user_deletion_requests);
    });

    // A selected fence credential that delivers nothing leaves the fence unevaluated.
    function fenceUnavailable() {
      installServerSecretRead(
        Object.assign(
          async (name: string, envValue: string) => (name === FENCE_KEY ? '' : envValue),
          { fromSts: (name: string) => name === FENCE_KEY }
        )
      );
    }

    async function deletionInProgress(user: { id: string; google_user_email: string }) {
      await db.insert(user_deletion_requests).values({
        user_id: user.id,
        status: UserDeletionRequestStatus.InProgress,
        target_email: user.google_user_email,
        target_email_hmac: await hmacDeletionEmail(user.google_user_email.toLowerCase()),
        cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
      });
    }

    const workosSettle = (email: string) =>
      createOrUpdateUser(
        {
          google_user_email: email,
          google_user_name: 'Fenced SSO',
          google_user_image_url: '',
          hosted_domain: 'example.com',
          provider: 'workos',
          provider_account_id: 'workos-fence-profile',
        },
        undefined,
        true
      );

    const githubIdentity = (email: string) => ({
      google_user_email: email,
      google_user_name: 'Fenced Link',
      google_user_image_url: '',
      hosted_domain: null,
      provider: 'github' as const,
      provider_account_id: `github-fence-${email}`,
    });

    const githubLink = (user: { id: string; google_user_email: string }) =>
      linkAuthProviderToUser({
        kilo_user_id: user.id,
        provider: 'github',
        provider_account_id: `github-fence-${user.id}`,
        email: user.google_user_email,
        avatar_url: '',
        display_name: null,
        hosted_domain: null,
      });

    it('answers a retryable refusal when WorkOS settlement cannot evaluate the fence', async () => {
      const user = await insertTestUserAndGoogleAuth({
        google_user_email: 'fence-sso@example.com',
      });
      fenceUnavailable();

      await expect(workosSettle(user.google_user_email)).resolves.toEqual({
        success: false,
        error: 'SIGNUP-UNAVAILABLE',
      });
      expect((await getUserAuthProviders(user.id)).map(row => row.provider)).toEqual(['google']);
    });

    it('refuses WorkOS settlement as blocked while a deletion is active', async () => {
      const user = await insertTestUserAndGoogleAuth({
        google_user_email: 'fence-sso2@example.com',
      });
      await deletionInProgress(user);

      await expect(workosSettle(user.google_user_email)).resolves.toEqual({
        success: false,
        error: 'BLOCKED',
      });
      expect((await getUserAuthProviders(user.id)).map(row => row.provider)).toEqual(['google']);
    });

    it('answers a retryable refusal when an account link cannot evaluate the fence', async () => {
      const user = await insertTestUserAndGoogleAuth({
        google_user_email: 'fence-link@example.com',
      });
      fenceUnavailable();

      await expect(
        linkAccountToExistingUser(user.id, githubIdentity(user.google_user_email))
      ).resolves.toEqual({ success: false, error: 'SIGNUP-UNAVAILABLE' });
      expect((await getUserAuthProviders(user.id)).map(row => row.provider)).toEqual(['google']);
    });

    it('refuses an account link while a deletion is active', async () => {
      const user = await insertTestUserAndGoogleAuth({
        google_user_email: 'fence-link2@example.com',
      });
      await deletionInProgress(user);

      await expect(
        linkAccountToExistingUser(user.id, githubIdentity(user.google_user_email))
      ).resolves.toEqual({ success: false, error: 'SYSTEM_ERROR' });
      expect((await getUserAuthProviders(user.id)).map(row => row.provider)).toEqual(['google']);
    });

    it('answers a retryable refusal when the locked link cannot evaluate the fence', async () => {
      const user = await insertTestUserAndGoogleAuth({
        google_user_email: 'fence-row@example.com',
      });
      fenceUnavailable();

      await expect(githubLink(user)).resolves.toEqual({
        success: false,
        error: 'SIGNUP-UNAVAILABLE',
      });
      expect((await getUserAuthProviders(user.id)).map(row => row.provider)).toEqual(['google']);
    });

    it('refuses the locked link while a deletion is active', async () => {
      const user = await insertTestUserAndGoogleAuth({
        google_user_email: 'fence-row2@example.com',
      });
      await deletionInProgress(user);

      await expect(githubLink(user)).resolves.toEqual({
        success: false,
        error: 'LINKING-FAILED',
      });
      expect((await getUserAuthProviders(user.id)).map(row => row.provider)).toEqual(['google']);
    });
  });

  describe('linkAuthProviderToUser identical re-link', () => {
    // The issuer-qualified subject the OpenAI flow stores (`<issuer>#<sub>`).
    const OPENAI_ACCOUNT_ID = 'https://auth.openai.com#cb-openai-sub';

    async function seedUserWithOpenAiProvider() {
      const user = await insertTestUser();
      await db.insert(user_auth_provider).values([
        {
          kilo_user_id: user.id,
          provider: 'google',
          provider_account_id: `google-${user.id}`,
          email: user.google_user_email,
          avatar_url: '',
          hosted_domain: null,
        },
        {
          kilo_user_id: user.id,
          provider: 'openai',
          provider_account_id: OPENAI_ACCOUNT_ID,
          email: user.google_user_email,
          avatar_url: '',
          hosted_domain: null,
        },
      ]);
      return user;
    }

    test('captures linking and unlinking by the exact persisted provider subject', async () => {
      const env = jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_BROWSER_SESSIONS: 'on',
      });
      const user = await seedUserWithOpenAiProvider();
      try {
        const subject = `github-${user.id}`;
        await expect(
          linkAuthProviderToUser({
            kilo_user_id: user.id,
            provider: 'github',
            provider_account_id: subject,
            email: user.google_user_email,
            avatar_url: '',
            display_name: null,
            hosted_domain: null,
          })
        ).resolves.toMatchObject({ success: true });
        const marker = () =>
          db.query.uts_account_import_outbox.findFirst({
            where: eq(uts_account_import_outbox.user_id, user.id),
          });
        const linked = await marker();
        expect(linked?.source_version).toBeGreaterThan(0);
        await expect(unlinkAuthProviderFromUser(user.id, 'github')).resolves.toMatchObject({
          success: true,
        });
        expect((await marker())?.source_version).toBeGreaterThan(linked?.source_version ?? 0);
        const queued = await db.query.uts_web_authority_outbox.findFirst({
          where: eq(uts_web_authority_outbox.subject, user.id),
        });
        expect(queued).toMatchObject({
          kind: 'credential-removal',
          body: { credential: { kind: 'identity', provider: 'github', provider_subject: subject } },
        });
      } finally {
        env.restore();
        await clearUtsCopyFixtures([user.id]);
      }
    });

    test('re-linking the identical account id succeeds and keeps one row', async () => {
      const user = await seedUserWithOpenAiProvider();

      const result = await linkAuthProviderToUser({
        kilo_user_id: user.id,
        provider: 'openai',
        provider_account_id: OPENAI_ACCOUNT_ID,
        email: user.google_user_email,
        avatar_url: '',
        display_name: null,
        hosted_domain: null,
      });

      expect(result.success).toBe(true);
      const providers = await getUserAuthProviders(user.id);
      expect(providers.filter(p => p.provider === 'openai')).toHaveLength(1);
    });

    test('re-linking a different account id for the same provider still fails', async () => {
      const user = await seedUserWithOpenAiProvider();

      const result = await linkAuthProviderToUser({
        kilo_user_id: user.id,
        provider: 'openai',
        provider_account_id: 'https://auth.openai.com#other-sub',
        email: user.google_user_email,
        avatar_url: '',
        display_name: null,
        hosted_domain: null,
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toBe('PROVIDER-ALREADY-LINKED');
      }
    });
  });

  describe('verified mailbox control at settlement', () => {
    test('refuses a new account whose provider did not verify the mailbox', async () => {
      const email = `unverified-new-${randomUUID()}@example.com`;
      const result = await createOrUpdateUser(
        {
          google_user_email: email,
          google_user_name: 'Unverified',
          google_user_image_url: '',
          hosted_domain: hosted_domain_specials.github,
          provider: 'github',
          provider_account_id: `github-unverified-${randomUUID()}`,
          email_verified: false,
        },
        undefined,
        false,
        new Headers({ 'x-forwarded-for': '203.0.113.71' })
      );

      expect(result).toMatchObject({ success: false, error: 'EMAIL-REQUIRED' });
      const rows = await db
        .select({ id: kilocode_users.id })
        .from(kilocode_users)
        .where(eq(kilocode_users.google_user_email, email));
      expect(rows).toHaveLength(0);
    });

    test('keeps stable-subject sign-in for an existing link without mailbox proof', async () => {
      const existing = await insertTestUser();
      const subject = `github-stable-${existing.id}`;
      await db.insert(user_auth_provider).values({
        kilo_user_id: existing.id,
        provider: 'github',
        provider_account_id: subject,
        email: existing.google_user_email,
        avatar_url: '',
        hosted_domain: null,
      });

      const result = await createOrUpdateUser(
        {
          google_user_email: existing.google_user_email,
          google_user_name: 'Stable Subject',
          google_user_image_url: '',
          hosted_domain: hosted_domain_specials.github,
          provider: 'github',
          provider_account_id: subject,
          email_verified: false,
        },
        undefined,
        false,
        new Headers({ 'x-forwarded-for': '203.0.113.72' })
      );

      expect(result.success).toBe(true);
      if (result.success) expect(result.user.id).toBe(existing.id);
    });

    test('refuses to link a provider onto a blocked account inside the linking transaction', async () => {
      const blocked = await insertTestUser({ blocked_reason: 'abuse' });

      const result = await linkAuthProviderToUser({
        kilo_user_id: blocked.id,
        provider: 'github',
        provider_account_id: `github-blocked-${blocked.id}`,
        email: blocked.google_user_email,
        avatar_url: '',
        display_name: null,
        hosted_domain: null,
      });

      expect(result).toMatchObject({ success: false, error: 'LINKING-FAILED' });
      const rows = await db
        .select({ provider: user_auth_provider.provider })
        .from(user_auth_provider)
        .where(eq(user_auth_provider.kilo_user_id, blocked.id));
      expect(rows).toHaveLength(0);
    });

    test('a WorkOS settlement revokes the delegated grants of the methods it replaces', async () => {
      const user = await insertTestUser();
      await db.insert(user_auth_provider).values({
        kilo_user_id: user.id,
        provider: 'openai',
        provider_account_id: `openai-settle-${user.id}`,
        email: user.google_user_email,
        avatar_url: '',
        hosted_domain: null,
      });
      await db.insert(openai_chatgpt_connections).values({
        kilo_user_id: user.id,
        organization_id: null,
        ...chatGptConnectionColumns('settle-token'),
        created_by: user.id,
      });
      const grantId = randomUUID();
      await db.insert(platform_bot_grants).values({
        grant_id: grantId,
        environment: 'development',
        platform: 'discord',
        platform_integration_id: randomUUID(),
        provider_installation_id: 'test-guild',
        provider_account_id: 'test-discord-user',
        kilo_user_id: user.id,
      });

      await db.transaction(async tx =>
        settleWorkosMethod(
          tx,
          user,
          {
            google_user_email: user.google_user_email,
            google_user_name: 'SSO User',
            google_user_image_url: '',
            hosted_domain: 'example.com',
            provider: 'workos',
            provider_account_id: `workos-settle-${user.id}`,
            organization_id: 'org_1',
            connection_id: 'conn_1',
          },
          { workosConnectionId: 'conn_1' }
        )
      );

      const connections = await db
        .select()
        .from(openai_chatgpt_connections)
        .where(
          and(
            eq(openai_chatgpt_connections.kilo_user_id, user.id),
            isNull(openai_chatgpt_connections.organization_id)
          )
        );
      expect(connections).toEqual([]);
      const [grant] = await db
        .select()
        .from(platform_bot_grants)
        .where(eq(platform_bot_grants.grant_id, grantId));
      expect(grant).toMatchObject({ provider_account_id: null, revoked_at: expect.any(String) });
    });

    test('a WorkOS settlement replacing only a Discord method with a proven claim revokes bot grants and clears membership', async () => {
      const user = await insertTestUser({
        discord_server_membership_verified_at: '2026-01-01T00:00:00.000Z',
      });
      await db.insert(user_auth_provider).values([
        {
          kilo_user_id: user.id,
          provider: 'discord',
          provider_account_id: `discord-settle-${user.id}`,
          email: user.google_user_email,
          avatar_url: '',
          hosted_domain: null,
        },
        {
          kilo_user_id: user.id,
          provider: 'workos',
          provider_account_id: `workos-settle-discord-${user.id}`,
          email: user.google_user_email,
          avatar_url: '',
          hosted_domain: 'example.com',
        },
      ]);
      const grantId = randomUUID();
      await db.insert(platform_bot_grants).values({
        grant_id: grantId,
        environment: 'development',
        platform: 'discord',
        platform_integration_id: randomUUID(),
        provider_installation_id: 'test-guild',
        provider_account_id: 'test-discord-user',
        kilo_user_id: user.id,
      });

      await db.transaction(async tx =>
        settleWorkosMethod(
          tx,
          user,
          {
            google_user_email: user.google_user_email,
            google_user_name: 'SSO User',
            google_user_image_url: '',
            hosted_domain: 'example.com',
            provider: 'workos',
            provider_account_id: `workos-settle-discord-${user.id}`,
            organization_id: 'org_1',
            connection_id: 'conn_1',
          },
          { workosConnectionId: 'conn_1' }
        )
      );

      const [grant] = await db
        .select()
        .from(platform_bot_grants)
        .where(eq(platform_bot_grants.grant_id, grantId));
      expect(grant).toMatchObject({ provider_account_id: null, revoked_at: expect.any(String) });
      const [persistedUser] = await db
        .select({
          discord_server_membership_verified_at:
            kilocode_users.discord_server_membership_verified_at,
        })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, user.id));
      expect(persistedUser?.discord_server_membership_verified_at).toBeNull();
    });

    test('signup_ip trusts the platform header, not a spoofed forwarded hop', async () => {
      mockRecordAffiliateAttributionAndQueueParentEvent.mockResolvedValue(null);
      mockSignupDecide.mockResolvedValue({ enforced: false, flags: [] });
      mockUtsEmailExists.mockReset().mockResolvedValue(false);
      const email = `signup-ip-${randomUUID()}@example.test`;
      const result = await createOrUpdateUser(
        {
          google_user_email: email,
          google_user_name: 'Platform Ip',
          google_user_image_url: '',
          hosted_domain: null,
          provider: 'email',
          provider_account_id: email,
        },
        undefined,
        false,
        new Headers({
          'x-forwarded-for': '198.51.100.9, 203.0.113.44',
          'x-vercel-forwarded-for': '203.0.113.44',
        })
      );

      expect(result.success).toBe(true);
      if (result.success) expect(result.user.signup_ip).toBe('203.0.113.44');
    });
  });
});
