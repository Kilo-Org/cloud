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
  platform_bot_grants,
  uts_web_authority_outbox,
  uts_web_authority_versions,
  credit_transactions,
  kilo_pass_store_events,
  kilo_pass_store_purchases,
  kilo_pass_subscriptions,
  kilo_pass_issuances,
  kilo_pass_issuance_items,
  enrichment_data,
  referral_codes,
  referral_code_usages,
  organization_memberships,
  organization_sso_domains,
  organization_user_limits,
  organization_user_usage,
  organization_audit_logs,
  byoc_connections,
  organization_invitations,
  organization_recommendation_dismissals,
  security_audit_log,
  organizations,
  user_feedback,
  app_reported_messages,
  cliSessions,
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
  stytch_fingerprints,
  kiloclaw_instances,
  kiloclaw_google_oauth_connections,
  kiloclaw_inbound_email_aliases,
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
  blacklisted_domains_settings,
  kiloclaw_scheduled_actions,
  kiloclaw_scheduled_action_stages,
  kiloclaw_scheduled_action_targets,
  cli_sessions_v2,
  session_closed_turns,
  cli_session_retirements,
  enkrypt_usage_v2,
  credit_campaigns,
  agent_environment_profiles,
  agent_environment_profile_mcp_servers,
  agent_environment_profile_skills,
  cloud_agent_sandbox_allocation_settings,
  cloud_agent_environments,
  cloud_agent_environment_setup_runs,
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
  manual_request_labels,
  manual_request_label_attempts,
  code_review_feedback_events,
  code_review_memory_proposals,
  user_github_app_tokens,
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
  external_side_effect_outbox,
  user_data_exports,
  user_data_export_parts,
  user_data_export_outbox,
  user_deletion_requests,
  user_deletion_steps,
  cloud_agent_pending_uploads,
  cloud_agent_workspace_folders,
  cloud_agent_worktrees,
  cloud_agent_pr_watches,
  todo_lists,
  passkey_credentials,
  passkey_challenges,
  passkey_sign_in_tickets,
  session_step_up_challenges,
  session_step_up_proofs,
} from '@kilocode/db/schema';
import { hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { eq, inArray, and, isNull, sql } from 'drizzle-orm';
import { lockGitHubIdentity } from '@kilocode/db/github-identity';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import {
  anonymizeCloudUserData,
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
import { lockSsoDomainAuthorities } from '@kilocode/web-shared/lib/organizations/sso-domain-authority-lock';
import {
  clearProfileRedirectPathCache,
  readCachedProfileRedirectPath,
} from '@kilocode/web-shared/lib/organizations/profile-redirect-path-cache';
import { generateOpenRouterDownstreamSafetyIdentifier } from '@kilocode/web-shared/lib/ai-gateway/providerHash';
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
import { randomUUID } from 'crypto';
import { hmacDeletionEmail } from '@/lib/user/deletion-queue/deletion-hmac';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { recordAffiliateAttributionAndQueueParentEvent } from '@/lib/impact/affiliate-events';
import {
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

const mockIsCodeIndexingEnabled = jest.fn<boolean, []>(() => false);
jest.mock('@/lib/code-indexing/availability.server', () => ({
  isCodeIndexingEnabled: () => mockIsCodeIndexingEnabled(),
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
    mockIsCodeIndexingEnabled.mockReset().mockReturnValue(false);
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
    await db.delete(app_reported_messages);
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

    it('finds an account by a secondary linked-provider email and projects ordered providers', async () => {
      const user = await insertTestUser({
        google_user_email: 'secondary-primary@example.com',
        google_user_name: 'Secondary Provider Lookup User',
        normalized_email: 'secondary-primary@example.com',
      });
      await db.insert(user_auth_provider).values([
        {
          kilo_user_id: user.id,
          provider: 'workos',
          provider_account_id: `workos-${user.id}`,
          email: 'secondary-sso@example.com',
          avatar_url: '',
          hosted_domain: null,
          created_at: '2024-01-01T00:00:02.000Z',
        },
        {
          kilo_user_id: user.id,
          provider: 'github',
          provider_account_id: `github-${user.id}`,
          email: 'secondary-linked@example.com',
          avatar_url: '',
          hosted_domain: null,
          created_at: '2024-01-01T00:00:01.000Z',
        },
      ]);

      await expect(getAllUserProviders(' SECONDARY-LINKED@example.com ')).resolves.toEqual({
        kind: 'found',
        user: {
          kiloUserId: user.id,
          providers: ['github', 'workos'],
          primaryEmail: 'secondary-primary@example.com',
          workosHostedDomain: undefined,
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

    it('reports legacy alias conflicts for rows without a normalized email', async () => {
      const gmailDomain = ['gmail', 'com'].join('.');
      const googlemailDomain = ['googlemail', 'com'].join('.');
      const currentUser = await insertTestUser({
        google_user_email: 'current-legacy-alias@example.com',
        google_user_name: 'Current User',
      });
      await insertTestUser({
        google_user_email: `Legacy.Alias+promo@${googlemailDomain}`,
        google_user_name: 'Legacy Alias Owner',
        normalized_email: null,
      });

      const canonical = `legacyalias@${gmailDomain}`;
      const alias = `legacy.alias+other@${googlemailDomain}`;
      await expect(getCrossAccountEmailConflicts([canonical], currentUser.id)).resolves.toEqual(
        new Map([[canonical, true]])
      );
      await expect(getCrossAccountEmailConflicts([alias], currentUser.id)).resolves.toEqual(
        new Map([[alias, true]])
      );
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

    it('invalidates the cached landing path after an SSO signup creates the account', async () => {
      const domain = `${randomUUID()}.example.com`;
      const email = `sso-signup-cache@${domain}`;
      const owner = await insertTestUser({
        google_user_email: `owner-${randomUUID()}@example.com`,
      });
      const organization = await createTestOrganization(`SSO signup cache ${domain}`, owner.id, 0);
      await db
        .insert(organization_sso_domains)
        .values({ organization_id: organization.id, domain });
      const userId = randomUUID();
      let loads = 0;
      const load = async () => {
        loads += 1;
        return { path: `/profile?load=${loads}`, relatedOrganizationIds: [] };
      };

      try {
        await readCachedProfileRedirectPath(userId, false, load);
        await readCachedProfileRedirectPath(userId, false, load);
        expect(loads).toBe(1);

        const result = await createOrUpdateUser(
          {
            google_user_email: email,
            google_user_name: 'SSO Signup Cache',
            google_user_image_url: '',
            hosted_domain: domain,
            provider: 'workos',
            provider_account_id: `workos-cache-${randomUUID()}`,
          },
          userId,
          false,
          new Headers({ 'x-forwarded-for': '203.0.113.69' }),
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

        expect(result.success).toBe(true);
        if (!result.success) throw new Error(result.error);
        expect(result.user.id).toBe(userId);
        await readCachedProfileRedirectPath(userId, false, load);
        expect(loads).toBe(2);
      } finally {
        clearProfileRedirectPathCache();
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

        const settled = await withWebAuthorityWriter(tx =>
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
            { workosConnectionId: 'conn_1', hashOpenAiIdentity: id => id }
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

        const settled = await withWebAuthorityWriter(tx =>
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
            { workosConnectionId: 'conn_1', hashOpenAiIdentity: id => id }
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

        const settled = await withWebAuthorityWriter(tx =>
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
            { workosConnectionId: 'conn_1', hashOpenAiIdentity: id => id }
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

    it('projects identity for a legacy null-normalized-email alias', async () => {
      const gmailDomain = ['gmail', 'com'].join('.');
      const googlemailDomain = ['googlemail', 'com'].join('.');
      const email = `Legacy.Alias+promo@${googlemailDomain}`;
      const existing = await insertUserWithProviders(email, []);
      await db
        .update(kilocode_users)
        .set({ normalized_email: null })
        .where(eq(kilocode_users.id, existing.id));

      await expect(
        findUserIdentityByNormalizedEmail(`  legacyalias@${gmailDomain}  `)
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
      await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, user.id));
      expect(
        await db
          .select({ user: session_closed_turns.kilo_user_id })
          .from(session_closed_turns)
          .where(inArray(session_closed_turns.kilo_user_id, [user.id, other.id]))
      ).toEqual([{ user: other.id }]);
    });

    it('deletes app_reported_messages owned or linked through the deleted account’s CLI session', async () => {
      const user = await insertTestUser();
      const other = await insertTestUser();
      const [userSession] = await db
        .insert(cliSessions)
        .values({ kilo_user_id: user.id, title: 'Synthetic user session' })
        .returning({ id: cliSessions.session_id });
      const sessionIds = [userSession!.id];
      try {
        await db.insert(app_reported_messages).values([
          {
            kilo_user_id: user.id,
            report_type: 'unparsed',
            message: { text: 'Owned direct report canary do-not-leak' },
            signature: { detail: 'owned direct signature canary do-not-leak' },
          },
          {
            kilo_user_id: null,
            cli_session_id: userSession!.id,
            report_type: 'unparsed',
            message: { text: 'Legacy linked report canary do-not-leak' },
            signature: { detail: 'legacy linked signature canary do-not-leak' },
          },
          {
            kilo_user_id: other.id,
            report_type: 'unparsed',
            message: { text: 'Other synthetic report' },
            signature: { detail: 'other synthetic signature' },
          },
          {
            kilo_user_id: null,
            cli_session_id: null,
            report_type: 'unstyled',
            message: { text: 'Unlinked synthetic report' },
            signature: { detail: 'unlinked synthetic signature' },
          },
        ]);

        await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, user.id));

        const remaining = await db.select().from(app_reported_messages);
        expect(remaining).toHaveLength(2);
        expect(new Set(remaining.map(row => row.kilo_user_id))).toEqual(new Set([other.id, null]));
        expect(JSON.stringify(remaining)).not.toContain('canary');
      } finally {
        await db.delete(cliSessions).where(inArray(cliSessions.session_id, sessionIds));
      }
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

      await expect(
        withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, user.id))
      ).rejects.toThrow(SoftDeletePreconditionError);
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
      await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, user.id));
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
          withWebAuthorityWriter(async tx => {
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

      await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, user.id));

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

        await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, user.id));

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

      await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, user.id));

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
        mockIsCodeIndexingEnabled.mockReturnValue(true);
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

        await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, user.id));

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
      mockIsCodeIndexingEnabled.mockReturnValue(true);
      const user = await insertTestUser({
        google_user_email: `no-code-index-${randomUUID()}@example.com`,
      });

      await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, user.id));

      expect(mockDeleteOrganizationIndex).not.toHaveBeenCalled();
    });

    it('skips vector storage and still deletes historical personal code-index rows when managed code indexing is disabled', async () => {
      mockIsCodeIndexingEnabled.mockReturnValue(false);
      mockDeleteOrganizationIndex.mockRejectedValue(new Error('Milvus API request failed'));
      const user = await insertTestUser({
        google_user_email: `code-index-disabled-${randomUUID()}@example.com`,
      });
      const other = await insertTestUser({
        google_user_email: `code-index-disabled-other-${randomUUID()}@example.com`,
      });
      const organization = await createTestOrganization(
        `Code index disabled ${randomUUID()}`,
        user.id,
        0
      );
      const personalIndexId = getUserUUID(user);
      const otherPersonalIndexId = getUserUUID(other);
      await db.insert(code_indexing_manifest).values([
        {
          organization_id: personalIndexId,
          kilo_user_id: user.id,
          project_id: 'acme/historical',
          git_branch: 'main',
          file_hash: randomUUID(),
          file_path: 'src/historical.ts',
          chunk_count: 2,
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
        query: 'historical search query',
        project_id: 'acme/historical',
        metadata: { historical: true },
      });

      await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, user.id));

      expect(mockDeleteOrganizationIndex).not.toHaveBeenCalled();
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
    });

    it('rolls back and retries when personal vector purge fails', async () => {
      mockIsCodeIndexingEnabled.mockReturnValue(true);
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

      await expect(
        withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, user.id))
      ).rejects.toThrow('vector storage unavailable');

      expect(await findUserById(user.id)).toBeDefined();
      expect(
        await db
          .select()
          .from(code_indexing_manifest)
          .where(eq(code_indexing_manifest.organization_id, personalIndexId))
      ).toHaveLength(1);

      await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, user.id));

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

      await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, user.id));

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

      await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, user.id));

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

      await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, connector.id));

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

      await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, user.id));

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

      await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, user.id));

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

      await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, user.id));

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

      await withWebAuthorityWriter(async tx =>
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
          { workosConnectionId: 'conn_1', hashOpenAiIdentity: id => id }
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

      await withWebAuthorityWriter(async tx =>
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
          { workosConnectionId: 'conn_1', hashOpenAiIdentity: id => id }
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
