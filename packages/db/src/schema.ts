import { UGC_AGE_POSTURE } from '@kilocode/app-shared/moderation';
import {
  DEFAULT_ORGANIZATION_LOCAL_SESSION_SYNC_POLICY,
  ORGANIZATION_LOCAL_SESSION_SYNC_POLICIES,
  ORGANIZATION_LOCAL_SESSION_SYNC_SETTING_KEY,
} from '@kilocode/app-shared/organizations';
import {
  PASSKEY_MANAGEMENT_OPERATION_SQL,
  type PasskeyManagementOperation,
} from '@kilocode/app-shared/auth';
import {
  DEFAULT_NOTIFICATION_PREVIEW_MODE,
  USER_DATA_EXPORT_ACTIVE_STATUS_SQL,
  USER_DATA_EXPORT_LEASED_STATUS_SQL,
  USER_DATA_EXPORT_STATUS_SQL,
  type NotificationPreviews,
  type UserDataExportStatus,
} from '@kilocode/app-shared/control-plane';
import {
  ENVIRONMENT_SETUP_RUN_STATUSES,
  OPEN_SETUP_RUN_STATUSES,
  TERMINAL_SETUP_RUN_STATUSES,
  ABANDONABLE_SETUP_RUN_STATUSES,
  STALE_DRAFT_SETUP_RUN_STATUSES,
  type EnvironmentSetupRunData,
  type EnvironmentSetupRunStatus,
} from './environment-setup-run-data';
export {
  environmentSetupRunDataSchema,
  ENVIRONMENT_SETUP_RUN_STATUSES,
  ENVIRONMENT_SETUP_RUN_STATUS_METADATA,
  OPEN_SETUP_RUN_STATUSES,
  TERMINAL_SETUP_RUN_STATUSES,
  ABANDONABLE_SETUP_RUN_STATUSES,
  AGENT_WRITABLE_SETUP_RUN_STATUSES,
  AGENT_ACTIVE_SETUP_RUN_STATUSES,
  RESUMABLE_SETUP_RUN_STATUSES,
  STALE_DRAFT_SETUP_RUN_STATUSES,
  isOpenSetupRunStatus,
  isTerminalSetupRunStatus,
  isAgentWritableSetupRunStatus,
  isAgentActiveSetupRunStatus,
  isResumableSetupRunStatus,
  isStaleDraftSetupRunStatus,
  type EnvironmentSetupRunData,
  type EnvironmentSetupRunStatus,
  type EnvironmentSetupRunStatusMetadata,
  type EnvironmentSetupTargetSettings,
  type EnvironmentSetupSecretRequest,
  type EnvironmentSetupNetworkRequest,
  type EnvironmentSetupCheck,
  type EnvironmentSetupPendingVerification,
  type EnvironmentSetupVerification,
  type EnvironmentSetupPreviousConfiguration,
} from './environment-setup-run-data';
import {
  customType,
  pgTable,
  pgSchema,
  pgView,
  pgSequence,
  bigint,
  index,
  uuid,
  date,
  boolean,
  text,
  timestamp,
  jsonb,
  unique,
  real,
  integer,
  uniqueIndex,
  foreignKey,
  smallint,
  check,
  primaryKey,
  decimal,
  serial,
  bigserial,
  vector,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { matchesUsageIdTimeSql } from './manual-request-label-time';
import * as z from 'zod';
import { EGRESS_MODES } from '@kilocode/session-ingest-contracts';
import type {
  EgressMode,
  RuntimeHarness,
  SessionLiveSummary,
  WorktreeSessionManifestEntry,
} from '@kilocode/session-ingest-contracts';
import type { CloudAgentFailureResponsibility } from '@kilocode/app-shared/cloud-agent';

export type { CloudAgentFailureResponsibility };
import {
  KiloPassTier,
  KiloPassCadence,
  KiloPassPaymentProvider,
  KiloPassIssuanceSource,
  KiloPassIssuanceItemKind,
  KiloPassWelcomePromoPaymentFingerprintType,
  KiloPassWelcomePromoEligibilityReason,
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
  KiloPassScheduledChangeStatus,
  KiloPassOrgAgreementState,
  KiloPassOrgProcessingCondition,
  KiloPassOrgPurchaseChannel,
  KiloPassOrgProcessingRunState,
  KiloPassOrgBonusMode,
  KiloPassOrgIssuanceKind,
  FeedbackFor,
  FeedbackSource,
  CliSessionSharedState,
  WorkspaceFolderColor,
  WorkspaceFolderKind,
  SmartFolderPreset,
  WorkspaceSortMode,
  TodoItemSessionOrigin,
  SecurityAuditLogAction,
  SecurityAuditLogActorType,
  SecurityFindingAuditSourceContext,
  SecurityFindingNotificationKind,
  SecurityFindingNotificationStatus,
  KiloClawPlan,
  KiloClawScheduledPlan,
  KiloClawScheduledBy,
  KiloClawProvider,
  KiloClawSubscriptionStatus,
  KiloClawPaymentSource,
  KiloClawSubscriptionAccessOrigin,
  KiloClawSubscriptionChangeActorType,
  KiloClawSubscriptionChangeAction,
  KiloClawTerminalRenewalFailureStatus,
  KiloClawTerminalRenewalFailureCode,
  KiloClawTerminalRenewalFailureResolutionActorType,
  StripeEarlyFraudWarningOwnerClassification,
  StripeEarlyFraudWarningCaseStatus,
  StripeEarlyFraudWarningActionType,
  StripeEarlyFraudWarningActionStatus,
  StripeDisputeOwnerClassification,
  StripeDisputeCaseStatus,
  StripeDisputeActionType,
  StripeDisputeActionStatus,
  AffiliateProvider,
  AffiliateEventType,
  AffiliateEventDeliveryState,
  UserDeletionRequestStatus,
  UserDeletionStepStatus,
  UserDeletionStepKey,
  UserDeletionCloudSubjectResolution,
  UserDeletionAuditEventType,
  UserDeletionProviderScope,
  ImpactReferralProduct,
  ImpactAdvocateProgramKey,
  ImpactAttributionTouchType,
  ImpactAttributionTouchProvider,
  ImpactAdvocateRegistrationState,
  ImpactAdvocateAttemptDeliveryState,
  ImpactReferralBeneficiaryRole,
  ImpactReferralWinningTouchType,
  ImpactReferralDecisionOutcome,
  ImpactReferralRewardStatus,
  ImpactReferralRewardKind,
  ImpactReferralPaymentProvider,
  ImpactConversionReportState,
  ImpactAdvocateRewardRedemptionState,
  BYOKManagementSource,
  ClaudeBillingConnectionStatus,
  CodingPlanCredentialStatus,
  CodingPlanSubscriptionStatus,
  CodingPlanTermKind,
  AUTO_ANALYSIS_FAILURE_CODES,
  SECURITY_ANALYSIS_QUEUE_STATUSES,
  CLOUD_AGENT_ACTIVE_RUN_STATUSES,
  CLOUD_AGENT_SESSION_RUN_STATUSES,
  CODE_REVIEW_ANALYTICS_SCHEMA_VERSION,
  CODE_REVIEW_ANALYTICS_TAXONOMY_VERSION,
  CodeReviewAnalyticsCaptureStatus,
  CodeReviewPublicationStatus,
  CodeReviewAnalyticsChangeType,
  CodeReviewAnalyticsImpactLevel,
  CodeReviewAnalyticsComplexityLevel,
  CodeReviewAnalyticsClassificationConfidence,
  CodeReviewFindingSeverity,
  CodeReviewFindingCategory,
  CodeReviewFindingSecurityClass,
  EnkryptBenchmarkSchema,
  BYOC_SETUP_STATUSES,
  SKILL_SOURCE_TYPES,
} from './schema-types';
import type {
  AnthropicUserProfileDeletionReason,
  EnkryptDetectorId,
  EnkryptGuardrailDecision,
  EnkryptGuardrailDirection,
  WatchPrPolicy,
  WatchPrStatus,
  EnkryptFailureCategory,
  EnkryptSyncCounts,
  EnkryptSyncOutcome,
  EnkryptVerifications,
  UserDeletionTaskProgress,
  UserDeletionManualEvidence,
  UserDeletionAuditDetails,
  UserDeletionActivityDetails,
  CustomLlmDefinition,
  AutoFreeConfig,
  GatewayModelListConfig,
  VercelModelIdOverridesConfig,
  LatestAliasTargetsConfig,
  PreferredProviderOrderConfig,
  ByokOnlyProvidersConfig,
  CustomPricingConfig,
  KiloClawAdminAuditAction,
  AdminActionAuditAction,
  AdminActionAuditOutcome,
  AdminActionAuditTargetType,
  AuthAuditAction,
  AuthAuditOutcome,
  KiloClawScheduledActionStatus,
  KiloClawScheduledActionStageStatus,
  KiloClawScheduledActionTargetStatus,
  KiloClawScheduledActionNotificationStatus,
  KiloClawScheduledActionNotificationChannel,
  KiloClawScheduledActionNotificationKind,
  MaintenanceWindowAudience,
  MaintenanceWindowNotificationKind,
  MaintenanceWindowStatus,
  DirectByokModel,
  ByokApiKeySettings,
  ContainerUsageCloseReason,
  ContainerUsageSubjectType,
  ContainerUsageIntervalStatus,
  CloudAgentSessionRunStatus,
} from './schema-types';
export {
  CLOUD_AGENT_ACTIVE_RUN_STATUSES,
  CLOUD_AGENT_TERMINAL_RUN_STATUSES,
  CLOUD_AGENT_SESSION_RUN_STATUSES,
  isCloudAgentTerminalRunStatus,
  type CloudAgentSessionRunStatus,
  type CloudAgentTerminalRunStatus,
} from './schema-types';
export type {
  ContainerUsageCloseReason,
  ContainerUsageSubjectType,
  ContainerUsageIntervalStatus,
} from './schema-types';
import { KILOCLAW_PRICE_VERSIONS, type KiloClawPriceVersion } from './kiloclaw-pricing-catalog';
import type {
  OrganizationModeConfig,
  OrganizationGroupPolicies,
  NamedOrganizationPolicyKind,
  OrganizationGuardrailConfig,
  OrganizationGuardrailSource,
  OrganizationMcpConnectDecision,
  OrganizationMcpConnectTarget,
  OrganizationGuardrailStatus,
  OrganizationGuardrailType,
  OrganizationPlan,
  OrganizationRole,
  OrganizationSettings,
  AuditLogAction,
  BYOKApiKeyEnvelope,
  CustomLlmCredentialsEnvelope,
  CodingPlanInventoryCredentialEnvelope,
  OpenAiChatGptConnectionEnvelope,
  ByocCredentialEnvelope,
  ByocSetupStatus,
  ByocUpgradeStatus,
  AuthProviderId,
  PlatformRepository,
  IntegrationPermissions,
  CodeReviewAgentConfig,
  ManualCodeReviewConfig,
  CodeReviewType,
  CodeReviewTriggerSource,
  CodeReviewCouncilResult,
  ReviewGuidelineImport,
  CodeReviewPlatform,
  ReviewMemoryEvidenceItem,
  ReviewMemoryPlatform,
  ReviewMemoryProposalStatus,
  DependabotAlertRaw,
  SecurityFindingAnalysis,
  SecurityFindingNotificationKind as SecurityFindingNotificationKindType,
  SecurityFindingNotificationStatus as SecurityFindingNotificationStatusType,
  OpenRouterModel,
  StoredModelsByProvider,
  StripeSubscriptionStatus,
  ContributorChampionTier,
} from './schema-types';
import type { GatewayApiKind, RoutingCandidate } from '@kilocode/usage-contracts';
import type { CodeReviewThreadResolutionBinding } from './schema-types';
import type { AuditDetail, SpendAlertRuleKind } from '@kilocode/app-shared/organizations';
import type { AnyPgColumn as DrizzleAnyPgColumn } from 'drizzle-orm/pg-core';
import { INSTANCE_TYPE_VALUES } from '@kilocode/kiloclaw-instance-tiers';
import { EXPORT_MESSAGE_OPERATION, type ExportMessageOperation } from './user-data-export-contract';
import { GONE_OR_DELETING_BLOCK_REASON_PREFIXES } from './user-soft-delete-reasons';

/**
 * Generates a complete check constraint for an enum column.
 * This ensures the column value is one of the enum values.
 *
 * IMPORTANT: If you add/remove values from any enum used here, you MUST generate a migration.
 * See src/db/schema.test.ts for the test that enforces this.
 *
 * @param name - The name of the check constraint
 * @param column - The column to check
 * @param enumObj - The enum object containing the allowed values
 * @returns Complete check constraint ready to use in table definition
 */
function enumValueSql(value: string) {
  return sql.raw(`'${value}'`);
}

function enumValuesSql(enumObj: Record<string, string>) {
  return sql.join(Object.values(enumObj).map(enumValueSql), sql.raw(', '));
}

function goneOrDeletingBlockedReasonIndexSql(column: DrizzleAnyPgColumn) {
  return sql`(${sql.join(
    GONE_OR_DELETING_BLOCK_REASON_PREFIXES.map(
      prefix => sql`${column} LIKE ${sql.raw(`'${prefix}%'`)}`
    ),
    sql` OR `
  )})`;
}

// Earlier releases stored the domain as lower-case Unicode instead of its ASCII A-label.
// Only domains whose labels can be canonicalized to a valid A-label are selected; malformed
// domains would stay unchanged and keep matching forever if selected. Lookup variants cover
// stored rows excluded here.
//
// The guard bounds every label to 8 characters and the whole domain to 35 characters, applies
// the same bounds and shape checks to the NFKC form, requires a 2+ character non-numeric final
// label in both forms (matching A-label validation and URL IPv4 handling), and leaves Punycode
// labels to lookup variants because SQL cannot validate their body.
// Pattern literals use PostgreSQL Unicode escapes so generated SQL and snapshots stay ASCII.
const LEGACY_DOMAIN_ALNUM = '[[:alnum:]]';
const LEGACY_DOMAIN_INNER = '[[:alnum:]!0300-!036f-]';
const LEGACY_DOMAIN_FINAL_LABEL = `${LEGACY_DOMAIN_ALNUM}${LEGACY_DOMAIN_INNER}*${LEGACY_DOMAIN_ALNUM}`;
const CANONICALIZABLE_LEGACY_DOMAIN_PATTERN = `^(${LEGACY_DOMAIN_ALNUM}((${LEGACY_DOMAIN_INNER}*${LEGACY_DOMAIN_ALNUM})?)\\.)+${LEGACY_DOMAIN_FINAL_LABEL}$`;
const LEGACY_RTL_OR_FILLER_PATTERN =
  '[!0590-!08FF!FB1D-!FDFF!FE70-!FEFF!+010800-!+010FFF!+01E800-!+01EFFF!115F!1160]';
const CANONICALIZABLE_LEGACY_DOMAIN_PATTERN_SQL = sql.raw(
  `U&'${CANONICALIZABLE_LEGACY_DOMAIN_PATTERN}' UESCAPE '!'`
);
const LEGACY_RTL_OR_FILLER_PATTERN_SQL = sql.raw(`U&'${LEGACY_RTL_OR_FILLER_PATTERN}' UESCAPE '!'`);

/**
 * Matches stored normalized emails whose domain is lower-case Unicode written
 * before domains were canonicalized to ASCII A-labels, excluding rows that
 * `normalizeEmail` would leave unchanged. Uses only immutable built-ins so it
 * can back a partial index.
 */
export function legacyUnicodeNormalizedEmailSql(column: AnyPgColumn): SQL {
  const domain = sql`split_part(${column}, '@', -1)`;
  const domainNfkc = sql`normalize(${domain}, NFKC)`;
  return sql`${column} IS NOT NULL AND strpos(${column}, '@') > 0 AND strpos(${domain}, '.') > 0 AND octet_length(${domain}) > char_length(${domain}) AND char_length(${domain}) <= 35 AND char_length(${domainNfkc}) <= 35 AND ${domain} !~ '[^.]{9,}' AND ${domainNfkc} !~ '[^.]{9,}' AND ${domain} ~ ${CANONICALIZABLE_LEGACY_DOMAIN_PATTERN_SQL} AND ${domainNfkc} ~ ${CANONICALIZABLE_LEGACY_DOMAIN_PATTERN_SQL} AND ${domain} !~ '(^|\\.)xn--' AND ${domainNfkc} !~ '(^|\\.)xn--' AND ${domainNfkc} ~ '[[:alpha:]]' AND char_length(${domainNfkc}) - char_length(replace(${domainNfkc}, '.', '')) = char_length(${domain}) - char_length(replace(${domain}, '.', '')) AND ${domainNfkc} !~ ${LEGACY_RTL_OR_FILLER_PATTERN_SQL} AND ${domain} !~* '(^|\\.)(0x[0-9a-f]+|[0-9]+)$' AND ${domainNfkc} !~* '(^|\\.)(0x[0-9a-f]+|[0-9]+)$'`;
}

export function enumCheck<T extends Record<string, string>>(
  name: string,
  column: DrizzleAnyPgColumn,
  enumObj: T
) {
  return check(name, sql`${column} IN (${enumValuesSql(enumObj)})`);
}

export const StripeServiceFeeFlow = {
  PersonalTopUp: 'personal_top_up',
  OrganizationTopUp: 'organization_top_up',
  PersonalAutoTopUpSetup: 'personal_auto_top_up_setup',
  OrganizationAutoTopUpSetup: 'organization_auto_top_up_setup',
  PersonalAutoTopUp: 'personal_auto_top_up',
  OrganizationAutoTopUp: 'organization_auto_top_up',
  PersonalKiloPass: 'personal_kilo_pass',
  OrganizationKiloPass: 'organization_kilo_pass',
} as const;

export type StripeServiceFeeFlow = (typeof StripeServiceFeeFlow)[keyof typeof StripeServiceFeeFlow];

export const StripeServiceFeeOutcome = {
  Pending: 'pending',
  Charged: 'charged',
  Exempt: 'exempt',
  PreActivation: 'pre_activation',
  ZeroRounded: 'zero_rounded',
  UnsupportedCurrency: 'unsupported_currency',
  Missed: 'missed',
} as const;

export type StripeServiceFeeOutcome =
  (typeof StripeServiceFeeOutcome)[keyof typeof StripeServiceFeeOutcome];

export const ServiceFeeRollbackRefundStatus = {
  Pending: 'pending',
  Succeeded: 'succeeded',
  Skipped: 'skipped',
  Failed: 'failed',
} as const;

export type ServiceFeeRollbackRefundStatus =
  (typeof ServiceFeeRollbackRefundStatus)[keyof typeof ServiceFeeRollbackRefundStatus];

// ADR 0005 custom router values. Declared here rather than imported from
// @kilocode/auto-routing-contracts: consumers that typecheck this package's
// source would otherwise pull in the contracts source, which needs a newer
// TypeScript lib than several of them set. Values mirror the ADR table.
export const CustomRouterBaseRouter = {
  Efficient: 'efficient',
  Frontier: 'frontier',
} as const;

export const CustomRouterMode = {
  CostPerAccuracy: 'cost_per_accuracy',
  BestAccuracy: 'best_accuracy',
  Cheapest: 'cheapest',
} as const;

const BitbucketGrantRetirementPlatform = {
  workspace: 'bitbucketWorkspace',
  codeReview: 'bitbucketCodeReview',
} as const;

export const SCHEMA_CHECK_ENUMS = {
  BitbucketGrantRetirementPlatform,
  StripeServiceFeeFlow,
  StripeServiceFeeOutcome,
  KiloPassTier,
  KiloPassCadence,
  KiloPassPaymentProvider,
  KiloPassIssuanceSource,
  KiloPassIssuanceItemKind,
  KiloPassWelcomePromoPaymentFingerprintType,
  KiloPassWelcomePromoEligibilityReason,
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
  KiloPassScheduledChangeStatus,
  KiloPassOrgAgreementState,
  KiloPassOrgProcessingCondition,
  KiloPassOrgPurchaseChannel,
  KiloPassOrgProcessingRunState,
  KiloPassOrgBonusMode,
  KiloPassOrgIssuanceKind,
  CliSessionSharedState,
  WorkspaceFolderColor,
  WorkspaceFolderKind,
  SmartFolderPreset,
  WorkspaceSortMode,
  TodoItemSessionOrigin,
  SecurityAuditLogAction,
  SecurityAuditLogActorType,
  SecurityFindingAuditSourceContext,
  SecurityFindingNotificationKind,
  SecurityFindingNotificationStatus,
  KiloClawPlan,
  KiloClawScheduledPlan,
  KiloClawScheduledBy,
  KiloClawSubscriptionStatus,
  KiloClawSubscriptionAccessOrigin,
  KiloClawSubscriptionChangeActorType,
  KiloClawSubscriptionChangeAction,
  KiloClawTerminalRenewalFailureStatus,
  KiloClawTerminalRenewalFailureCode,
  KiloClawTerminalRenewalFailureResolutionActorType,
  StripeEarlyFraudWarningOwnerClassification,
  StripeEarlyFraudWarningCaseStatus,
  StripeEarlyFraudWarningActionType,
  StripeEarlyFraudWarningActionStatus,
  StripeDisputeOwnerClassification,
  StripeDisputeCaseStatus,
  StripeDisputeActionType,
  StripeDisputeActionStatus,
  AffiliateProvider,
  AffiliateEventType,
  AffiliateEventDeliveryState,
  UserDeletionRequestStatus,
  UserDeletionStepStatus,
  UserDeletionStepKey,
  UserDeletionCloudSubjectResolution,
  UserDeletionAuditEventType,
  UserDeletionProviderScope,
  ImpactReferralProduct,
  ImpactAdvocateProgramKey,
  ImpactAttributionTouchType,
  ImpactAttributionTouchProvider,
  ImpactAdvocateRegistrationState,
  ImpactAdvocateAttemptDeliveryState,
  ImpactReferralBeneficiaryRole,
  ImpactReferralWinningTouchType,
  ImpactReferralDecisionOutcome,
  ImpactReferralRewardStatus,
  ImpactReferralRewardKind,
  ImpactReferralPaymentProvider,
  ImpactConversionReportState,
  ImpactAdvocateRewardRedemptionState,
  BYOKManagementSource,
  ClaudeBillingConnectionStatus,
  CodingPlanCredentialStatus,
  CodingPlanSubscriptionStatus,
  CodingPlanTermKind,
  CodeReviewAnalyticsCaptureStatus,
  CodeReviewPublicationStatus,
  CodeReviewAnalyticsChangeType,
  CodeReviewAnalyticsImpactLevel,
  CodeReviewAnalyticsComplexityLevel,
  CodeReviewAnalyticsClassificationConfidence,
  CodeReviewFindingSeverity,
  CodeReviewFindingCategory,
  CodeReviewFindingSecurityClass,
  CustomRouterBaseRouter,
  CustomRouterMode,
} as const;

export type AffiliateEventPayloadJson = {
  trackingId: string | null;
  customerId: string | null;
  customerEmailHash: string | null;
  orderId: string;
  eventDate: string;
  amount?: number | null;
  currencyCode?: string | null;
  itemCategory?: string | null;
  itemName?: string | null;
  itemSku?: string | null;
  promoCode?: string | null;
  stripeChargeId?: string | null;
  impactActionId?: string | null;
  impactSubmissionUri?: string | null;
  disputeId?: string | null;
};

export const credit_transactions = pgTable(
  'credit_transactions',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    kilo_user_id: text().notNull(),
    amount_microdollars: bigint({ mode: 'number' }).notNull(),
    expiration_baseline_microdollars_used: bigint({ mode: 'number' }),
    original_baseline_microdollars_used: bigint({ mode: 'number' }),
    consumed_microdollars: bigint({ mode: 'number' }).notNull().default(0),
    retired_microdollars: bigint({ mode: 'number' }).notNull().default(0),
    paid_credit_policy: text(),
    credit_source: text(),
    source_transaction_id: uuid(),
    refund_principal_microdollars: bigint({ mode: 'number' }),
    is_free: boolean().notNull(),
    description: text(),
    original_transaction_id: uuid(), // Links expiration records to their original credit transaction
    stripe_payment_id: text(),
    coinbase_credit_block_id: text(),
    credit_category: text(),
    expiry_date: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    organization_id: uuid(),
    created_by_kilo_user_id: text().references((): AnyPgColumn => kilocode_users.id),
    check_category_uniqueness: boolean().notNull().default(false),
  },
  table => [
    index('IDX_credit_transactions_created_at').on(table.created_at),
    index('IDX_credit_transactions_is_free').on(table.is_free),
    index('IDX_credit_transactions_kilo_user_id').on(table.kilo_user_id),
    index('IDX_credit_transactions_credit_category').on(table.credit_category),
    uniqueIndex('IDX_credit_transactions_stripe_payment_id').on(table.stripe_payment_id),
    uniqueIndex('IDX_credit_transactions_original_transaction_id').on(
      table.original_transaction_id
    ),
    uniqueIndex('IDX_credit_transactions_coinbase_credit_block_id').on(
      table.coinbase_credit_block_id
    ),
    index('IDX_credit_transactions_organization_id').on(table.organization_id),
    index('IDX_credit_transactions_org_visible_created_id')
      .on(table.organization_id, table.created_at, table.id)
      .where(
        sql`${table.organization_id} IS NOT NULL AND (${table.credit_category} IS NULL OR ${table.credit_category} NOT LIKE 'kpo:consumption:%')`
      )
      .concurrently(),
    index('IDX_credit_transactions_source_transaction_id')
      .on(table.source_transaction_id)
      .concurrently(),
    uniqueIndex('IDX_credit_transactions_unique_category')
      .on(table.kilo_user_id, table.credit_category)
      .where(sql`${table.check_category_uniqueness} = TRUE`),
    index('IDX_credit_transactions_user_refund_principal')
      .on(table.kilo_user_id, table.created_at, table.id)
      .where(
        sql`${table.organization_id} IS NULL AND ${table.refund_principal_microdollars} IS NOT NULL`
      )
      .concurrently(),
    index('IDX_credit_transactions_org_refund_principal')
      .on(table.organization_id, table.created_at, table.id)
      .where(
        sql`${table.organization_id} IS NOT NULL AND ${table.refund_principal_microdollars} IS NOT NULL`
      )
      .concurrently(),
    index('IDX_credit_transactions_user_kiloclaw_hosting_created')
      .on(table.kilo_user_id, table.created_at, table.amount_microdollars)
      .where(
        sql`${table.organization_id} IS NULL AND ${table.amount_microdollars} < 0 AND ${table.credit_category} LIKE 'kiloclaw-subscription%'`
      )
      .concurrently(),
    index('IDX_credit_transactions_org_paid_positive')
      .on(table.organization_id)
      .where(
        sql`${table.organization_id} IS NOT NULL AND ${table.is_free} = false AND ${table.amount_microdollars} > 0`
      )
      .concurrently(),
    index('IDX_credit_transactions_user_positive_expiry')
      .on(table.kilo_user_id, table.expiry_date)
      .where(sql`${table.organization_id} IS NULL AND ${table.amount_microdollars} > 0`)
      .concurrently(),
    index('IDX_credit_transactions_org_positive_expiry')
      .on(table.organization_id, table.expiry_date)
      .where(sql`${table.organization_id} IS NOT NULL AND ${table.amount_microdollars} > 0`)
      .concurrently(),
    index('IDX_credit_transactions_user_negative_created')
      .on(table.kilo_user_id, table.created_at)
      .where(sql`${table.amount_microdollars} < 0`),
    index('IDX_credit_transactions_org_negative_created')
      .on(table.organization_id, table.created_at)
      .where(sql`${table.amount_microdollars} < 0 AND ${table.organization_id} IS NOT NULL`),
    index('IDX_credit_transactions_category_free_created')
      .on(table.credit_category, table.created_at.desc().nullsFirst())
      .where(sql`${table.is_free} = true`)
      .concurrently(),
    index('IDX_credit_transactions_org_created_id_desc')
      .on(table.organization_id, table.created_at.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(sql`${table.organization_id} IS NOT NULL`)
      .concurrently(),
    index('IDX_credit_transactions_user_paid_positive_summary')
      .on(table.kilo_user_id, table.id, table.amount_microdollars, table.stripe_payment_id)
      .where(
        sql`${table.organization_id} IS NULL AND ${table.is_free} = false AND ${table.amount_microdollars} > 0`
      )
      .concurrently(),
    index('IDX_credit_transactions_user_personal_created_id')
      .on(table.kilo_user_id, table.created_at, table.id)
      .where(sql`${table.organization_id} IS NULL`)
      .concurrently(),
    index('IDX_credit_transactions_user_category')
      .on(table.kilo_user_id, table.credit_category)
      .where(sql`${table.credit_category} IS NOT NULL`)
      .concurrently(),
    index('IDX_credit_transactions_user_paid_positive_created_id')
      .on(table.kilo_user_id, table.created_at.desc(), table.id.desc())
      .where(
        sql`${table.organization_id} IS NULL AND ${table.is_free} = false AND ${table.amount_microdollars} > 0`
      )
      .concurrently(),
    index('IDX_credit_transactions_category_stats_cover')
      .on(table.credit_category, table.kilo_user_id, table.created_at, table.amount_microdollars)
      .concurrently(),
    index('IDX_credit_transactions_user_free_created_category')
      .on(table.kilo_user_id, table.created_at, table.credit_category)
      .where(sql`${table.is_free} = true`)
      .concurrently(),
  ]
);

export type CreditTransaction = typeof credit_transactions.$inferSelect;

export const credit_campaigns = pgTable(
  'credit_campaigns',
  {
    id: serial().primaryKey().notNull(),
    slug: text().notNull(),
    credit_category: text().notNull(),
    // Using integer (4-byte, max ~2.1B) rather than bigint because the
    // amount_usd is Zod-capped at $1000 = 1e9 microdollars, well under
    // int32. Keeps drizzle out of its bigint read path, which returns
    // native JS BigInt and chokes Next.js's RSC IO-tracing serializer.
    amount_microdollars: integer().notNull(),
    credit_expiry_hours: integer(),
    campaign_ends_at: timestamp({ withTimezone: true, mode: 'string' }),
    total_redemptions_allowed: integer().notNull(),
    active: boolean().notNull().default(true),
    description: text().notNull(),
    created_by_kilo_user_id: text().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_credit_campaigns_slug').on(table.slug),
    uniqueIndex('UQ_credit_campaigns_credit_category').on(table.credit_category),
    check('credit_campaigns_slug_format_check', sql`${table.slug} ~ '^[a-z0-9-]{5,40}$'`),
    check('credit_campaigns_amount_positive_check', sql`${table.amount_microdollars} > 0`),
    check(
      'credit_campaigns_credit_expiry_hours_positive_check',
      sql`${table.credit_expiry_hours} IS NULL OR ${table.credit_expiry_hours} > 0`
    ),
    check(
      'credit_campaigns_total_redemptions_allowed_positive_check',
      sql`${table.total_redemptions_allowed} > 0`
    ),
  ]
);

export type CreditCampaign = typeof credit_campaigns.$inferSelect;
export type NewCreditCampaign = typeof credit_campaigns.$inferInsert;

/**
 * When adding or removing PII/account-linked columns, update
 * softDeleteUser() in apps/web/src/lib/user/index.ts (and its index.test.ts) to
 * delete, anonymize, or reset the field.
 *
 * When adding a secret column (a pepper, token, or key), add it to the omit
 * list of `toClientUser()` in apps/web/src/lib/user/client-user.ts so it never
 * reaches a browser.
 */
export const kilocode_users_user_numeric_id_seq = pgSequence('kilocode_users_user_numeric_id_seq', {
  maxValue: 2147483647,
});

export const kilocode_users = pgTable(
  'kilocode_users',
  {
    id: text().primaryKey().notNull(),
    google_user_email: text().notNull(),
    google_user_name: text().notNull(),
    google_user_image_url: text().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
    hosted_domain: text(),
    microdollars_used: bigint({ mode: 'number' })
      .default(sql`'0'`)
      .notNull(),
    /**
     * If set, bonus credits are issued on usage once `microdollars_used` crosses this threshold.
     * For Kilo Pass we currently treat it as "earned" slightly early (threshold - $1) when checking.
     */
    kilo_pass_threshold: bigint({ mode: 'number' }),
    stripe_customer_id: text().notNull(),
    app_store_account_token: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .notNull()
      .unique(),
    is_admin: boolean().default(false).notNull(),
    is_super_admin: boolean().default(false).notNull(),
    can_view_sessions: boolean().default(false).notNull(),
    can_manage_credits: boolean().default(false).notNull(),
    can_export_api_request_logs: boolean().default(false).notNull(),
    can_access_factory: boolean().default(false).notNull(),
    can_export_org_usage: boolean().default(false).notNull(),
    can_use_internal_read_proxy: boolean().default(false).notNull(),
    internal_read_proxy_generation: integer().default(1).notNull(),
    total_microdollars_acquired: bigint({ mode: 'number' })
      .default(sql`'0'`)
      .notNull(),
    next_credit_expiration_at: timestamp({
      withTimezone: true,
      mode: 'string',
    }),
    has_validation_stytch: boolean(),
    has_validation_novel_card_with_hold: boolean().default(false).notNull(),
    blocked_reason: text(),
    blocked_at: timestamp({ withTimezone: true, mode: 'string' }),
    blocked_by_kilo_user_id: text(),
    // New accounts get a pepper, so a rotation revokes every token they can mint.
    // Existing nulls are rotated separately.
    api_token_pepper: text().default(sql`gen_random_uuid()::text`),
    web_session_pepper: text(),
    auto_top_up_enabled: boolean().default(false).notNull(),
    is_bot: boolean().default(false).notNull(),
    /**
     * When true, this user opts in to KiloClaw early access — their instances
     * will be offered the newest available image (including in-flight rollout
     * candidates) at provision and upgrade time, regardless of bucket. Used for
     * staff dogfooding and designated beta testers. Applies across all of the
     * user's instances (personal + every org instance they own). Pins still win.
     */
    kiloclaw_early_access: boolean().default(false).notNull(),

    /** @deprecated */
    default_model: text(),

    cohorts: jsonb().$type<Record<string, number>>().default({}).notNull(),
    completed_welcome_form: boolean().default(false).notNull(),
    linkedin_url: text(),
    github_url: text(),
    discord_server_membership_verified_at: timestamp({
      withTimezone: true,
      mode: 'string',
    }),
    openrouter_upstream_safety_identifier: text(),
    openrouter_downstream_safety_identifier: text(),
    vercel_downstream_safety_identifier: text(),
    customer_source: text(),
    signup_ip: text(),
    account_deletion_requested_at: timestamp({ withTimezone: true, mode: 'string' }),

    normalized_email: text(),
    email_domain: text(),

    /**
     * The user's id in an external identity provider. Prep for SCIM over
     * WorkOS event sync: directory events arrive for users who have never
     * signed in, so no `user_auth_provider` row exists to resolve them
     * against. Null for everyone except directory-provisioned users.
     */
    external_id: text().default(sql`null`),

    personal_account_disabled: boolean().default(false).notNull(),

    /**
     * Whether a personal request the user's BYOK cannot serve (a missing, disabled, unreadable, or
     * failing key or connection) may continue on Kilo credits. Organization requests follow the
     * organization's `byok_kilo_credits_fallback` setting instead.
     */
    byok_kilo_credits_fallback: boolean().default(false).notNull(),

    /** Anthropic `uprof_…` user profile that attributes this user's personal Claude traffic. */
    anthropic_user_profile_id: text(),

    /**
     * Compact integer surrogate for `id`, intended to eventually replace the text
     * `kilo_user_id` column in `microdollar_usage`. Assigned by the column default.
     */
    user_numeric_id: integer()
      .notNull()
      .default(sql`nextval('kilocode_users_user_numeric_id_seq')`),

    /**
     * True once the usage writer has checked this user for prior personal usage, so it no longer
     * probes `microdollar_usage` on every free request. False means not checked yet, not "no
     * usage": accounts that predate the column start false even when they have usage.
     */
    has_usage: boolean().default(false).notNull(),

    /**
     * Set when the user explicitly edits their display name via profile settings. Null means
     * interactive WorkOS SSO sign-ins may keep `google_user_name` synced with IdP renames.
     */
    display_name_edited_at: timestamp({ withTimezone: true, mode: 'string' }),

    /**
     * Set when the user uploads a custom avatar via profile settings. Null means
     * OAuth/SSO sign-ins may sync `google_user_image_url` from the identity provider.
     */
    avatar_edited_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [
    unique('UQ_b1afacbcf43f2c7c4cb9f7e7faa').on(table.google_user_email),
    uniqueIndex('UQ_kilocode_users_user_numeric_id').on(table.user_numeric_id).concurrently(),
    index('IDX_kilocode_users_user_numeric_id_id')
      .on(table.user_numeric_id, table.id)
      .concurrently(),
    index('IDX_kilocode_users_anthropic_user_profile_id')
      .on(table.anthropic_user_profile_id)
      .where(sql`${table.anthropic_user_profile_id} IS NOT NULL`)
      .concurrently(),
    index('IDX_kilocode_users_signup_ip_created_at').on(table.signup_ip, table.created_at),
    index('IDX_kilocode_users_created_at').on(table.created_at).concurrently(),
    index('IDX_kilocode_users_next_credit_expiration_at')
      .on(table.next_credit_expiration_at)
      .where(sql`${table.next_credit_expiration_at} IS NOT NULL`)
      .concurrently(),
    index('IDX_kilocode_users_next_credit_expiration_at_id')
      .on(table.next_credit_expiration_at, table.id)
      .where(sql`${table.next_credit_expiration_at} IS NOT NULL`)
      .concurrently(),
    index('IDX_kilocode_users_blocked_at').on(table.blocked_at),
    index('IDX_kilocode_users_blocked_by_kilo_user_id').on(table.blocked_by_kilo_user_id),
    index('IDX_kilocode_users_blocked_reason')
      .on(table.blocked_reason)
      .where(sql`${table.blocked_reason} IS NOT NULL`)
      .concurrently(),
    index('IDX_kilocode_users_blocked_reason_covering')
      .on(table.blocked_reason, table.blocked_by_kilo_user_id, table.blocked_at, table.updated_at)
      .where(sql`${table.blocked_reason} IS NOT NULL`)
      .concurrently(),
    index('IDX_kilocode_users_hosted_domain')
      .on(table.hosted_domain)
      .where(sql`${table.hosted_domain} IS NOT NULL`)
      .concurrently(),
    index('IDX_kilocode_users_external_id')
      .on(table.external_id)
      .where(sql`${table.external_id} IS NOT NULL`)
      .concurrently(),
    // Prevent empty strings
    check('blocked_reason_not_empty', sql`length(blocked_reason) > 0`),
    check(
      'kilocode_users_is_super_admin_requires_admin_check',
      sql`NOT ${table.is_super_admin} OR ${table.is_admin}`
    ),
    check(
      'kilocode_users_can_view_sessions_requires_admin_check',
      sql`NOT ${table.can_view_sessions} OR ${table.is_admin}`
    ),
    check(
      'kilocode_users_can_manage_credits_requires_admin_check',
      sql`NOT ${table.can_manage_credits} OR ${table.is_admin}`
    ),
    check(
      'kilocode_users_can_export_api_request_logs_requires_admin_check',
      sql`NOT ${table.can_export_api_request_logs} OR ${table.is_admin}`
    ),
    uniqueIndex('UQ_kilocode_users_openrouter_upstream_safety_identifier')
      .on(table.openrouter_upstream_safety_identifier)
      .where(sql`${table.openrouter_upstream_safety_identifier} IS NOT NULL`),
    uniqueIndex('UQ_kilocode_users_openrouter_downstream_safety_identifier')
      .on(table.openrouter_downstream_safety_identifier)
      .concurrently()
      .where(sql`${table.openrouter_downstream_safety_identifier} IS NOT NULL`),
    uniqueIndex('UQ_kilocode_users_vercel_downstream_safety_identifier')
      .on(table.vercel_downstream_safety_identifier)
      .where(sql`${table.vercel_downstream_safety_identifier} IS NOT NULL`),
    index('IDX_kilocode_users_missing_safety_identifiers')
      .on(table.id)
      .concurrently()
      .where(
        sql`${table.openrouter_upstream_safety_identifier} IS NULL OR ${table.openrouter_downstream_safety_identifier} IS NULL OR ${table.vercel_downstream_safety_identifier} IS NULL`
      ),
    index('IDX_kilocode_users_normalized_email').on(table.normalized_email),
    index('IDX_kilocode_users_lower_google_user_email')
      .on(sql`lower(${table.google_user_email})`)
      .concurrently(),
    index('IDX_kilocode_users_lower_google_user_email_c')
      .on(sql`lower(${table.google_user_email}) COLLATE "C"`)
      .concurrently(),
    index('IDX_kilocode_users_legacy_normalized_email')
      .on(normalizedEmailSql(table.google_user_email))
      .where(sql`${table.normalized_email} IS NULL`)
      .concurrently(),
    index('IDX_kilocode_users_email_domain').on(table.email_domain),
    index('IDX_kilocode_users_active_non_admin_email_domain_email')
      .on(table.email_domain, table.google_user_email)
      .concurrently()
      .where(
        sql`${table.blocked_at} IS NULL AND (${table.blocked_reason} IS NULL OR ${table.blocked_reason} = '') AND ${table.is_admin} = false`
      ),
    index('IDX_kilocode_users_stripe_customer_id').on(table.stripe_customer_id).concurrently(),
    index('IDX_kilocode_users_missing_normalized_email')
      .on(table.id)
      .concurrently()
      .where(
        sql`${table.normalized_email} IS NULL AND (${table.blocked_reason} IS NULL OR NOT ${goneOrDeletingBlockedReasonIndexSql(table.blocked_reason)})`
      ),
    index('IDX_kilocode_users_legacy_unicode_normalized_email')
      .on(table.id)
      .concurrently()
      .where(
        sql`${legacyUnicodeNormalizedEmailSql(table.normalized_email)} AND (${table.blocked_reason} IS NULL OR NOT ${goneOrDeletingBlockedReasonIndexSql(table.blocked_reason)})`
      ),
    index('IDX_kilocode_users_missing_email_domain')
      .on(table.id)
      .concurrently()
      .where(
        sql`${table.email_domain} IS NULL AND (${table.blocked_reason} IS NULL OR NOT ${goneOrDeletingBlockedReasonIndexSql(table.blocked_reason)})`
      ),
    index('IDX_kilocode_users_missing_blocked_at')
      .on(table.id)
      .concurrently()
      .where(
        sql`${table.blocked_reason} IS NOT NULL AND ${table.blocked_at} IS NULL AND NOT ${goneOrDeletingBlockedReasonIndexSql(table.blocked_reason)}`
      ),
    index('IDX_kilocode_users_missing_blocked_user_pepper')
      .on(table.id)
      .concurrently()
      .where(sql`${table.blocked_reason} IS NOT NULL AND ${table.api_token_pepper} IS NULL`),
    index('IDX_kilocode_users_internal_bots')
      .on(table.id)
      .concurrently()
      .where(sql`${table.id} LIKE 'bot-internal-%'`),
  ]
);

export type User = typeof kilocode_users.$inferSelect;

/**
 * Self-serve custom profile avatars uploaded on `/profile`, served publicly at
 * `/api/avatars/[id]`. Each user keeps at most one active row; uploading replaces
 * prior rows and account erasure removes them.
 */
export const user_avatars = pgTable(
  'user_avatars',
  {
    id: uuid().defaultRandom().primaryKey(),
    user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    content_type: text().notNull(),
    data_base64: text().notNull(),
    size_bytes: integer().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [uniqueIndex('UQ_user_avatars_user_id').on(table.user_id)]
);

export type UserAvatar = typeof user_avatars.$inferSelect;

/**
 * One row per web sign-out confirmation that rotated `web_session_pepper`. The receipt makes a
 * retried confirmation idempotent: a retry of the same key finds its row and must not rotate
 * again, or it would end the session created after the first call's response was lost, while a
 * new confirmation carries a new key and rotates.
 *
 * No foreign key to `kilocode_users`: claiming a receipt must not lock the user row, and a
 * deleted account never has to cascade through this table. Soft-deleting an account deletes its
 * rows in `anonymizeCloudUserData`.
 */
export const web_session_signout_attempts = pgTable(
  'web_session_signout_attempts',
  {
    kilo_user_id: text('kilo_user_id').notNull(),
    attempt_key: text('attempt_key').notNull(),
    created_at: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  table => [
    primaryKey({ columns: [table.kilo_user_id, table.attempt_key] }),
    index('IDX_web_session_signout_attempts_created_at').on(table.created_at).concurrently(),
  ]
);

/**
 * One row per legacy web session a local sign-out revoked. The row names the
 * session by its SHA-256 hash (never the raw session id), so a copied legacy
 * JWT replayed after local sign-out is refused at legacy session resolution
 * while the account's other sessions stay live. `expires_at` bounds the row:
 * a legacy JWT cannot outlive it, and the cleanup cron deletes expired rows.
 *
 * No foreign key to `kilocode_users`, matching `web_session_signout_attempts`:
 * anonymization deletes the account's rows in `anonymizeCloudUserData`.
 */
export const web_session_revoked_sessions = pgTable(
  'web_session_revoked_sessions',
  {
    session_id_hash: text('session_id_hash').primaryKey().notNull(),
    kilo_user_id: text('kilo_user_id').notNull(),
    expires_at: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    created_at: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  table => [
    index('IDX_web_session_revoked_sessions_expires_at').on(table.expires_at),
    index('IDX_web_session_revoked_sessions_kilo_user_id').on(table.kilo_user_id).concurrently(),
  ]
);

export type WebSessionRevokedSession = typeof web_session_revoked_sessions.$inferSelect;
export type NewWebSessionRevokedSession = typeof web_session_revoked_sessions.$inferInsert;

/**
 * Outbox of internal read proxy revocations. Revoking platform admin access or the read proxy
 * permission bumps `kilocode_users.internal_read_proxy_generation` and inserts a row here in the
 * same transaction; a worker delivers `target_generation` to the proxy and sets `delivered_at`.
 *
 * No foreign key to `kilocode_users`: a pending revocation must outlive a deleted user row.
 */
export const internal_read_proxy_revocations = pgTable(
  'internal_read_proxy_revocations',
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    user_id: text().notNull(),
    target_generation: integer().notNull(),
    reason: text().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    delivered_at: timestamp({ withTimezone: true, mode: 'string' }),
    attempt_count: integer().default(0).notNull(),
    last_error: text(),
  },
  table => [
    index('IDX_internal_read_proxy_revocations_delivered_at_created_at').on(
      table.delivered_at,
      table.created_at
    ),
    index('IDX_internal_read_proxy_revocations_user_id').on(table.user_id),
    index('IDX_internal_read_proxy_revocations_pending_attempt_created')
      .on(table.attempt_count, table.created_at)
      .where(isNull(table.delivered_at))
      .concurrently(),
  ]
);

export const web_uts_authority_schema = pgSchema('web_uts_authority');

export const uts_web_authority_versions = web_uts_authority_schema.table(
  'uts_web_authority_versions',
  {
    stream: text().notNull(),
    subject: text().notNull(),
    source_version: bigint({ mode: 'number' }).notNull(),
    last_invalidating_version: bigint({ mode: 'number' }),
    mailbox_unconfirmed: boolean().notNull().default(false),
    workos_organization_id: text(),
    deleted: boolean().notNull().default(false),
    hold_required: boolean().notNull().default(false),
  },
  table => [primaryKey({ columns: [table.stream, table.subject] })]
);

export const uts_web_authority_outbox = web_uts_authority_schema.table(
  'uts_web_authority_outbox',
  {
    operation_id: uuid().primaryKey(),
    stream: text().notNull(),
    subject: text().notNull(),
    source_version: bigint({ mode: 'number' }).notNull(),
    kind: text().notNull(),
    body: jsonb().$type<Record<string, unknown>>().notNull(),
    attempts: integer().notNull().default(0),
    due_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    lease_id: uuid(),
    dead_reason: text(),
  },
  table => [
    unique('uts_web_authority_outbox_stream_version').on(
      table.stream,
      table.subject,
      table.source_version
    ),
    index('uts_web_authority_outbox_due_idx')
      .on(table.due_at, table.operation_id)
      .where(sql`${table.dead_reason} IS NULL`),
    index('uts_web_authority_outbox_urgent_due_idx')
      .on(table.due_at, table.operation_id)
      .where(
        sql`${table.dead_reason} IS NULL AND ${table.kind} = 'revoke' AND coalesce(${table.body}->>'reason' IN ('account_deleted', 'access_block'), false)`
      )
      .concurrently(),
    index('uts_web_authority_outbox_retired_idx')
      .on(table.operation_id)
      .where(
        sql`${table.stream} = 'organization' OR ${table.kind} IN ('membership', 'sso-organization')`
      )
      .concurrently(),
    index('uts_web_authority_outbox_readiness_blocking_idx')
      .on(table.operation_id)
      .where(
        sql`NOT (${table.stream} = 'organization' OR ${table.kind} IN ('membership', 'sso-organization')) AND ${table.dead_reason} IS DISTINCT FROM 'credential_recovery_required'`
      )
      .concurrently(),
  ]
);

export const uts_web_authority_intents = web_uts_authority_schema.table(
  'uts_web_authority_intents',
  {
    subject: text().primaryKey(),
    intent_id: uuid().notNull().unique(),
    phase: text({ enum: ['reserved', 'prepared', 'committed', 'aborted'] }).notNull(),
    request: jsonb().$type<Record<string, unknown>>().notNull(),
    batch_digest: text(),
    lease_id: uuid().notNull(),
    due_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    recovery_required: boolean().notNull().default(false),
  },
  table => [
    index('uts_web_authority_intents_due_idx').on(table.due_at, table.subject),
    check(
      'uts_web_authority_intents_phase_check',
      sql`${table.phase} IN ('reserved', 'prepared', 'committed', 'aborted')`
    ),
    check(
      'uts_web_authority_intents_digest_check',
      sql`${table.phase} NOT IN ('prepared', 'committed') OR ${table.batch_digest} IS NOT NULL`
    ),
  ]
);

/**
 * Durable control-plane state for an asynchronous user data export. Export
 * content is stored externally; this table intentionally stores only its
 * object metadata and redacted operational errors.
 */
export const user_data_exports = pgTable(
  'user_data_exports',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    // Always the requester, for both subject types. An organization export is still
    // asked for by a person, and this is the column the download path authorises on,
    // so it stays NOT NULL rather than becoming user-or-org.
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'restrict' }),
    // Whose data the export contains, as distinct from who asked for it. A 'user'
    // export carries the requester's own rows; an 'organization' export carries the
    // rows owned by organization_id, and never a member's personal rows.
    subject_type: text().$type<'user' | 'organization'>().notNull().default('user'),
    organization_id: uuid().references(() => organizations.id, { onDelete: 'restrict' }),
    status: text().$type<UserDataExportStatus>().notNull().default('queued'),
    schema_version: integer().notNull().default(1),
    snapshot_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    current_source: text(),
    source_cursor: jsonb().$type<Record<string, unknown> | null>(),
    multipart_upload_id: text(),
    next_part_number: integer().notNull().default(1),
    dispatch_generation: integer().notNull().default(0),
    lease_token: uuid(),
    lease_expires_at: timestamp({ withTimezone: true, mode: 'string' }),
    attempt_count: integer().notNull().default(0),
    row_count: bigint({ mode: 'number' }).notNull().default(0),
    size_bytes: bigint({ mode: 'number' }),
    r2_object_key: text(),
    r2_etag: text(),
    failure_code: text(),
    last_error_redacted: text(),
    requested_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    started_at: timestamp({ withTimezone: true, mode: 'string' }),
    completed_at: timestamp({ withTimezone: true, mode: 'string' }),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }),
    email_status: text()
      .$type<'pending' | 'sending' | 'sent' | 'failed'>()
      .notNull()
      .default('pending'),
    email_attempt_count: integer().notNull().default(0),
    email_lease_token: uuid(),
    email_lease_expires_at: timestamp({ withTimezone: true, mode: 'string' }),
    email_sent_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    // One active personal export per user. Scoped to subject_type so requesting an
    // organization export does not collide with the requester's own in-flight export.
    uniqueIndex('UQ_user_data_exports_single_active')
      .on(table.kilo_user_id)
      .where(
        sql`${table.status} IN (${sql.raw(USER_DATA_EXPORT_ACTIVE_STATUS_SQL)}) AND ${table.subject_type} = 'user'`
      ),
    // One active export per organization, keyed on the org rather than the requester:
    // two admins of the same org must not each generate a copy of the same data.
    uniqueIndex('UQ_user_data_exports_single_active_org')
      .on(table.organization_id)
      .where(
        sql`${table.status} IN (${sql.raw(USER_DATA_EXPORT_ACTIVE_STATUS_SQL)}) AND ${table.subject_type} = 'organization'`
      ),
    index('IDX_user_data_exports_user_created').on(table.kilo_user_id, table.created_at, table.id),
    // The organization branch of the history list, mirroring the personal index above.
    // The single-active index covers only in-flight statuses, so without this an
    // organization's completed exports accumulate with nothing to page them by.
    index('IDX_user_data_exports_org_created')
      .on(table.organization_id, table.created_at, table.id)
      .where(sql`${table.organization_id} IS NOT NULL`),
    index('IDX_user_data_exports_lease_expiry')
      .on(table.lease_expires_at, table.id)
      .where(sql`${table.status} IN (${sql.raw(USER_DATA_EXPORT_LEASED_STATUS_SQL)})`),
    index('IDX_user_data_exports_ready_expiry')
      .on(table.expires_at, table.id)
      .where(sql`${table.status} = 'ready'`),
    index('IDX_user_data_exports_failed_multipart')
      .on(table.updated_at, table.id)
      .where(sql`${table.status} = 'failed' AND ${table.multipart_upload_id} IS NOT NULL`),
    index('IDX_user_data_exports_email_lease_expiry')
      .on(table.email_lease_expires_at, table.id)
      .where(sql`${table.email_status} = 'sending'`),
    index('IDX_user_data_exports_created_desc_id_desc')
      .on(table.created_at.desc().nullsFirst(), table.id.desc().nullsFirst())
      .concurrently(),
    // Match pendingNotifications()'s literal single-status branches, ordered by
    // (completed_at, id). One partial index per branch lets PostgreSQL prove each
    // branch predicate without relying on OR-clause implication.
    index('IDX_user_data_exports_ready_pending_email')
      .on(table.completed_at, table.id)
      .concurrently()
      .where(sql`${table.status} = 'ready' AND ${table.email_status} = 'pending'`),
    index('IDX_user_data_exports_ready_sending_email')
      .on(table.completed_at, table.id)
      .concurrently()
      .where(sql`${table.status} = 'ready' AND ${table.email_status} = 'sending'`),
    check(
      'user_data_exports_status_check',
      sql`${table.status} IN (${sql.raw(USER_DATA_EXPORT_STATUS_SQL)})`
    ),
    check(
      'user_data_exports_subject_type_check',
      sql`${table.subject_type} IN ('user', 'organization')`
    ),
    // organization_id is present exactly when the subject is an organization, so a job
    // can never reach the generator with a subject it has no id to scope on, and a
    // personal export can never carry a stray org id that a query might pick up.
    check(
      'user_data_exports_subject_shape',
      sql`(${table.subject_type} = 'user' AND ${table.organization_id} IS NULL)
        OR (${table.subject_type} = 'organization' AND ${table.organization_id} IS NOT NULL)`
    ),
    check('user_data_exports_schema_version_positive', sql`${table.schema_version} > 0`),
    check('user_data_exports_next_part_number_positive', sql`${table.next_part_number} > 0`),
    check(
      'user_data_exports_dispatch_generation_nonnegative',
      sql`${table.dispatch_generation} >= 0`
    ),
    check('user_data_exports_attempt_count_nonnegative', sql`${table.attempt_count} >= 0`),
    check('user_data_exports_row_count_nonnegative', sql`${table.row_count} >= 0`),
    check(
      'user_data_exports_size_bytes_nonnegative',
      sql`${table.size_bytes} IS NULL OR ${table.size_bytes} >= 0`
    ),
    check(
      'user_data_exports_lease_shape',
      sql`(${table.lease_token} IS NULL) = (${table.lease_expires_at} IS NULL)`
    ),
    check(
      'user_data_exports_ready_shape',
      sql`${table.status} <> 'ready' OR (${table.r2_object_key} IS NOT NULL AND ${table.size_bytes} IS NOT NULL AND ${table.completed_at} IS NOT NULL AND ${table.expires_at} IS NOT NULL)`
    ),
    check(
      'user_data_exports_last_error_redacted_length',
      sql`${table.last_error_redacted} IS NULL OR length(${table.last_error_redacted}) <= 500`
    ),
    check(
      'user_data_exports_email_attempt_count_nonnegative',
      sql`${table.email_attempt_count} >= 0`
    ),
    check(
      'user_data_exports_email_status_check',
      sql`${table.email_status} IN ('pending', 'sending', 'sent', 'failed')`
    ),
    check(
      'user_data_exports_email_lease_shape',
      sql`(${table.email_status} = 'sending') = (${table.email_lease_token} IS NOT NULL AND ${table.email_lease_expires_at} IS NOT NULL)`
    ),
    check(
      'user_data_exports_email_sent_shape',
      sql`(${table.email_status} = 'sent') = (${table.email_sent_at} IS NOT NULL)`
    ),
  ]
);

export type UserDataExport = typeof user_data_exports.$inferSelect;
export type NewUserDataExport = typeof user_data_exports.$inferInsert;

/**
 * R2 deletion work that must survive deletion of the owning user/export rows.
 * Object keys contain random export IDs, not user identifiers.
 */
export const user_data_export_object_deletions = pgTable(
  'user_data_export_object_deletions',
  {
    object_key: text().primaryKey().notNull(),
    multipart_upload_id: text(),
    reason: text()
      .$type<'account_deletion' | 'admin_cancel' | 'admin_replace'>()
      .notNull()
      .default('account_deletion'),
    attempt_count: integer().notNull().default(0),
    available_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    index('IDX_user_data_export_object_deletions_ready').on(
      table.available_at,
      table.created_at,
      table.object_key
    ),
    check(
      'user_data_export_object_deletions_reason_check',
      sql`${table.reason} IN ('account_deletion', 'admin_cancel', 'admin_replace')`
    ),
    check(
      'user_data_export_object_deletions_attempt_count_nonnegative',
      sql`${table.attempt_count} >= 0`
    ),
  ]
);

export const user_data_export_parts = pgTable(
  'user_data_export_parts',
  {
    export_id: uuid()
      .notNull()
      .references(() => user_data_exports.id, { onDelete: 'cascade' }),
    part_number: integer().notNull(),
    etag: text().notNull(),
    size_bytes: bigint({ mode: 'number' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    primaryKey({ columns: [table.export_id, table.part_number] }),
    check('user_data_export_parts_part_number_positive', sql`${table.part_number} > 0`),
    check('user_data_export_parts_size_bytes_nonnegative', sql`${table.size_bytes} >= 0`),
  ]
);

export type UserDataExportPart = typeof user_data_export_parts.$inferSelect;

export const user_data_export_outbox = pgTable(
  'user_data_export_outbox',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    export_id: uuid()
      .notNull()
      .references(() => user_data_exports.id, { onDelete: 'cascade' }),
    generation: integer().notNull(),
    operation: text().$type<ExportMessageOperation>().notNull().default(EXPORT_MESSAGE_OPERATION),
    available_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    attempt_count: integer().notNull().default(0),
    sent_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_user_data_export_outbox_generation_operation').on(
      table.export_id,
      table.generation,
      table.operation
    ),
    index('IDX_user_data_export_outbox_pending')
      .on(table.available_at, table.created_at, table.id)
      .where(sql`${table.sent_at} IS NULL`),
    check(
      'user_data_export_outbox_operation_check',
      sql`${table.operation} = ${sql.raw(`'${EXPORT_MESSAGE_OPERATION}'`)}`
    ),
    check('user_data_export_outbox_generation_nonnegative', sql`${table.generation} >= 0`),
    check('user_data_export_outbox_attempt_count_nonnegative', sql`${table.attempt_count} >= 0`),
  ]
);

export type UserDataExportOutbox = typeof user_data_export_outbox.$inferSelect;

export const user_deletion_requests = pgTable(
  'user_deletion_requests',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    user_id: text().references(() => kilocode_users.id, { onDelete: 'set null' }),
    status: text()
      .$type<UserDeletionRequestStatus>()
      .notNull()
      .default(UserDeletionRequestStatus.Pending),
    catalog_version: integer().notNull().default(1),
    requested_by_kilo_user_id: text().references(() => kilocode_users.id, { onDelete: 'set null' }),
    requested_by_email: text(),
    target_email: text(),
    target_email_hmac: text(),
    pylon_ticket_ref: text(),
    cloud_subject_resolution: text().$type<UserDeletionCloudSubjectResolution>().notNull(),
    cloud_subject_proof_ref: text(),
    preflight_attention_code: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    last_progress_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    anonymized_at: timestamp({ withTimezone: true, mode: 'string' }),
    completed_at: timestamp({ withTimezone: true, mode: 'string' }),
    cancelled_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [
    uniqueIndex('UQ_user_deletion_requests_active_email_hmac')
      .on(table.target_email_hmac)
      .where(
        sql`${table.target_email_hmac} IS NOT NULL AND ${table.status} IN ('pending', 'in_progress', 'finalizing')`
      ),
    uniqueIndex('UQ_user_deletion_requests_active_user_id')
      .on(table.user_id)
      .where(
        sql`${table.user_id} IS NOT NULL AND ${table.status} IN ('pending', 'in_progress', 'finalizing')`
      ),
    uniqueIndex('UQ_user_deletion_requests_active_pylon_ticket')
      .on(sql`regexp_replace(${table.pylon_ticket_ref}, '^#', '')`)
      .where(
        sql`${table.pylon_ticket_ref} IS NOT NULL AND ${table.status} IN ('pending', 'in_progress', 'finalizing')`
      ),
    index('IDX_user_deletion_requests_fairness')
      .on(table.last_progress_at, table.created_at, table.id)
      .where(sql`${table.status} IN ('pending', 'in_progress', 'finalizing')`),
    index('IDX_user_deletion_requests_active_created_id')
      .on(table.created_at, table.id)
      .where(sql`${table.status} IN ('pending', 'in_progress', 'finalizing')`)
      .concurrently(),
    index('IDX_user_deletion_requests_status_created_id')
      .on(table.status, table.created_at, table.id)
      .concurrently(),
    index('IDX_user_deletion_requests_completed_at')
      .on(table.completed_at)
      .where(sql`${table.status} = 'completed'`)
      .concurrently(),
    index('IDX_user_deletion_requests_email_hmac').on(table.target_email_hmac),
    index('IDX_user_deletion_requests_user_id').on(table.user_id),
    enumCheck('user_deletion_requests_status_check', table.status, UserDeletionRequestStatus),
    enumCheck(
      'user_deletion_requests_cloud_subject_resolution_check',
      table.cloud_subject_resolution,
      UserDeletionCloudSubjectResolution
    ),
    check('user_deletion_requests_catalog_version_positive', sql`${table.catalog_version} >= 1`),
    check(
      'user_deletion_requests_completed_at_check',
      sql`(${table.status} = 'completed') = (${table.completed_at} IS NOT NULL)`
    ),
    check(
      'user_deletion_requests_cancelled_at_check',
      sql`(${table.status} = 'cancelled') = (${table.cancelled_at} IS NOT NULL)`
    ),
    check(
      'user_deletion_requests_active_email_check',
      sql`(${table.status} NOT IN ('in_progress', 'finalizing') OR ${table.target_email} IS NOT NULL) AND (${table.status} NOT IN ('completed', 'cancelled') OR ${table.target_email} IS NULL)`
    ),
  ]
);

export type UserDeletionRequest = typeof user_deletion_requests.$inferSelect;
export type NewUserDeletionRequest = typeof user_deletion_requests.$inferInsert;

export const user_deletion_steps = pgTable(
  'user_deletion_steps',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    request_id: uuid()
      .notNull()
      .references(() => user_deletion_requests.id, { onDelete: 'cascade' }),
    step_key: text().$type<UserDeletionStepKey>().notNull(),
    status: text()
      .$type<UserDeletionStepStatus>()
      .notNull()
      .default(UserDeletionStepStatus.Pending),
    available_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    claim_token: uuid(),
    claimed_until: timestamp({ withTimezone: true, mode: 'string' }),
    window_attempt_count: integer().notNull().default(0),
    lifetime_attempt_count: integer().notNull().default(0),
    progress_json: jsonb().$type<UserDeletionTaskProgress>().notNull().default({}),
    last_error_code: text(),
    rate_limited_since: timestamp({ withTimezone: true, mode: 'string' }),
    manual_evidence_json: jsonb().$type<UserDeletionManualEvidence>(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_user_deletion_steps_request_step').on(table.request_id, table.step_key),
    index('IDX_user_deletion_steps_due')
      .on(table.status, table.available_at, table.id)
      .where(sql`${table.status} IN ('pending', 'retry_wait', 'running')`),
    index('IDX_user_deletion_steps_request_id').on(table.request_id),
    index('IDX_user_deletion_steps_attention_request_id')
      .on(table.request_id, table.step_key)
      .where(
        sql`${table.status} IN ('needs_attention', 'manual_action_required') AND ${table.step_key} <> 'csa_support_db'`
      )
      .concurrently(),
    index('IDX_user_deletion_steps_rate_limited_request_id')
      .on(table.request_id)
      .where(
        sql`${table.step_key} <> 'csa_support_db' AND (${table.rate_limited_since} IS NOT NULL OR (${table.status} = 'retry_wait' AND ${table.last_error_code} = 'rate_limited'))`
      )
      .concurrently(),
    enumCheck('user_deletion_steps_step_key_check', table.step_key, UserDeletionStepKey),
    enumCheck('user_deletion_steps_status_check', table.status, UserDeletionStepStatus),
    check(
      'user_deletion_steps_window_attempt_count_nonnegative',
      sql`${table.window_attempt_count} >= 0`
    ),
    check(
      'user_deletion_steps_lifetime_attempt_count_nonnegative',
      sql`${table.lifetime_attempt_count} >= 0`
    ),
    check(
      'user_deletion_steps_claim_fields_check',
      sql`(${table.claim_token} IS NULL) = (${table.claimed_until} IS NULL)`
    ),
    check(
      'user_deletion_steps_manual_evidence_check',
      sql`(${table.status} = 'manually_verified') = (${table.manual_evidence_json} IS NOT NULL)`
    ),
  ]
);

export type UserDeletionStep = typeof user_deletion_steps.$inferSelect;
export type NewUserDeletionStep = typeof user_deletion_steps.$inferInsert;

export const user_deletion_audit_events = pgTable(
  'user_deletion_audit_events',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    request_id: uuid().references(() => user_deletion_requests.id, { onDelete: 'cascade' }),
    event_type: text().$type<UserDeletionAuditEventType>().notNull(),
    actor_kilo_user_id: text(),
    target_email_hmac: text().notNull(),
    subject_key: text().notNull(),
    details_json: jsonb().$type<UserDeletionAuditDetails>().notNull().default({}),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_user_deletion_audit_events_idempotent')
      .on(table.request_id, table.event_type, table.subject_key)
      .where(sql`${table.request_id} IS NOT NULL`),
    index('IDX_user_deletion_audit_events_request_id').on(table.request_id),
    index('IDX_user_deletion_audit_events_hmac').on(table.target_email_hmac),
    enumCheck(
      'user_deletion_audit_events_event_type_check',
      table.event_type,
      UserDeletionAuditEventType
    ),
  ]
);

export type UserDeletionAuditEvent = typeof user_deletion_audit_events.$inferSelect;
export type NewUserDeletionAuditEvent = typeof user_deletion_audit_events.$inferInsert;

export const user_deletion_activity = pgTable(
  'user_deletion_activity',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    request_id: uuid()
      .notNull()
      .references(() => user_deletion_requests.id, { onDelete: 'cascade' }),
    step_key: text().$type<UserDeletionStepKey>(),
    event_type: text().notNull(),
    details_json: jsonb().$type<UserDeletionActivityDetails>().notNull().default({}),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('IDX_user_deletion_activity_request_created').on(table.request_id, table.created_at),
  ]
);

export type UserDeletionActivity = typeof user_deletion_activity.$inferSelect;
export type NewUserDeletionActivity = typeof user_deletion_activity.$inferInsert;

export const user_deletion_provider_credentials = pgTable(
  'user_deletion_provider_credentials',
  {
    provider_scope: text().$type<UserDeletionProviderScope>().primaryKey().notNull(),
    encrypted_material: text().notNull(),
    /** Bumped by any write, including an automatic session-cookie refresh. */
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
    /** Set only when a user replaces the credential; automatic refreshes leave it unchanged. */
    saved_at: timestamp({ withTimezone: true, mode: 'string' }),
    updated_by_kilo_user_id: text().references(() => kilocode_users.id, { onDelete: 'set null' }),
  },
  table => [
    enumCheck(
      'user_deletion_provider_credentials_scope_check',
      table.provider_scope,
      UserDeletionProviderScope
    ),
  ]
);

export type UserDeletionProviderCredential = typeof user_deletion_provider_credentials.$inferSelect;
export type NewUserDeletionProviderCredential =
  typeof user_deletion_provider_credentials.$inferInsert;

export const user_affiliate_attributions = pgTable(
  'user_affiliate_attributions',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    provider: text().notNull().$type<AffiliateProvider>(),
    tracking_id: text().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    unique('UQ_user_affiliate_attributions_user_provider').on(table.user_id, table.provider),
    index('IDX_user_affiliate_attributions_user_id').on(table.user_id),
    enumCheck('user_affiliate_attributions_provider_check', table.provider, AffiliateProvider),
  ]
);

export type UserAffiliateAttribution = typeof user_affiliate_attributions.$inferSelect;

export const user_affiliate_events = pgTable(
  'user_affiliate_events',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    provider: text().notNull().$type<AffiliateProvider>(),
    event_type: text().notNull().$type<AffiliateEventType>(),
    dedupe_key: text().notNull(),
    parent_event_id: uuid(),
    delivery_state: text()
      .notNull()
      .$type<AffiliateEventDeliveryState>()
      .default(AffiliateEventDeliveryState.Queued),
    payload_json: jsonb().$type<AffiliateEventPayloadJson>().notNull(),
    stripe_charge_id: text(),
    impact_action_id: text(),
    impact_submission_uri: text(),
    attempt_count: integer().notNull().default(0),
    next_retry_at: timestamp({ withTimezone: true, mode: 'string' }),
    claimed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    foreignKey({
      columns: [table.parent_event_id],
      foreignColumns: [table.id],
      name: 'user_affiliate_events_parent_event_id_fk',
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    unique('UQ_user_affiliate_events_dedupe_key').on(table.dedupe_key),
    index('IDX_user_affiliate_events_claim_path').on(
      table.delivery_state,
      sql`coalesce(${table.next_retry_at}, '-infinity'::timestamptz)`,
      table.created_at,
      table.id
    ),
    index('IDX_user_affiliate_events_parent_event_id').on(table.parent_event_id),
    index('IDX_user_affiliate_events_provider_event_type_charge').on(
      table.provider,
      table.event_type,
      table.stripe_charge_id
    ),
    enumCheck('user_affiliate_events_provider_check', table.provider, AffiliateProvider),
    enumCheck('user_affiliate_events_event_type_check', table.event_type, AffiliateEventType),
    enumCheck(
      'user_affiliate_events_delivery_state_check',
      table.delivery_state,
      AffiliateEventDeliveryState
    ),
    check(
      'user_affiliate_events_attempt_count_non_negative_check',
      sql`${table.attempt_count} >= 0`
    ),
  ]
);

export type UserAffiliateEvent = typeof user_affiliate_events.$inferSelect;

export const pending_impact_sale_reversals = pgTable(
  'pending_impact_sale_reversals',
  {
    stripe_charge_id: text().primaryKey().notNull(),
    dispute_id: text().notNull(),
    amount: real().notNull(),
    currency: text().notNull(),
    event_date: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    attempt_count: integer().notNull().default(0),
    last_attempt_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    check(
      'pending_impact_sale_reversals_attempt_count_non_negative_check',
      sql`${table.attempt_count} >= 0`
    ),
  ]
);

export type PendingImpactSaleReversal = typeof pending_impact_sale_reversals.$inferSelect;

export const stripe_early_fraud_warning_cases = pgTable(
  'stripe_early_fraud_warning_cases',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    stripe_early_fraud_warning_id: text().notNull(),
    stripe_event_id: text().notNull(),
    stripe_charge_id: text(),
    stripe_payment_intent_id: text(),
    stripe_customer_id: text(),
    amount_minor_units: integer(),
    currency: text(),
    owner_classification: text().notNull().$type<StripeEarlyFraudWarningOwnerClassification>(),
    kilo_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    organization_id: uuid().references(() => organizations.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    status: text()
      .notNull()
      .$type<StripeEarlyFraudWarningCaseStatus>()
      .default(StripeEarlyFraudWarningCaseStatus.Queued),
    reason: text(),
    failure_context: text(),
    warning_created_at: timestamp({ withTimezone: true, mode: 'string' }),
    contained_at: timestamp({ withTimezone: true, mode: 'string' }),
    processing_started_at: timestamp({ withTimezone: true, mode: 'string' }),
    completed_at: timestamp({ withTimezone: true, mode: 'string' }),
    review_required_at: timestamp({ withTimezone: true, mode: 'string' }),
    remediated_at: timestamp({ withTimezone: true, mode: 'string' }),
    dismissed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_stripe_early_fraud_warning_cases_warning_id').on(
      table.stripe_early_fraud_warning_id
    ),
    index('IDX_stripe_early_fraud_warning_cases_event_id').on(table.stripe_event_id),
    index('IDX_stripe_early_fraud_warning_cases_charge_id').on(table.stripe_charge_id),
    index('IDX_stripe_early_fraud_warning_cases_payment_intent_id').on(
      table.stripe_payment_intent_id
    ),
    index('IDX_stripe_early_fraud_warning_cases_customer_id').on(table.stripe_customer_id),
    index('IDX_stripe_early_fraud_warning_cases_kilo_user_id').on(table.kilo_user_id),
    index('IDX_stripe_early_fraud_warning_cases_organization_id').on(table.organization_id),
    index('IDX_stripe_early_fraud_warning_cases_status_created_at').on(
      table.status,
      table.created_at
    ),
    index('IDX_stripe_early_fraud_warning_cases_warning_created_order')
      .on(
        table.warning_created_at.desc().nullsLast(),
        table.created_at.desc().nullsFirst(),
        table.id.desc().nullsFirst()
      )
      .concurrently(),
    enumCheck(
      'stripe_early_fraud_warning_cases_owner_classification_check',
      table.owner_classification,
      StripeEarlyFraudWarningOwnerClassification
    ),
    enumCheck(
      'stripe_early_fraud_warning_cases_status_check',
      table.status,
      StripeEarlyFraudWarningCaseStatus
    ),
    check(
      'stripe_early_fraud_warning_cases_amount_minor_units_non_negative_check',
      sql`${table.amount_minor_units} IS NULL OR ${table.amount_minor_units} >= 0`
    ),
  ]
);

export type StripeEarlyFraudWarningCase = typeof stripe_early_fraud_warning_cases.$inferSelect;
export type NewStripeEarlyFraudWarningCase = typeof stripe_early_fraud_warning_cases.$inferInsert;

export const stripe_early_fraud_warning_actions = pgTable(
  'stripe_early_fraud_warning_actions',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    case_id: uuid()
      .notNull()
      .references(() => stripe_early_fraud_warning_cases.id, {
        onDelete: 'restrict',
        onUpdate: 'cascade',
      }),
    action_type: text().notNull().$type<StripeEarlyFraudWarningActionType>(),
    target_key: text().notNull(),
    status: text()
      .notNull()
      .$type<StripeEarlyFraudWarningActionStatus>()
      .default(StripeEarlyFraudWarningActionStatus.Queued),
    attempt_count: integer().notNull().default(0),
    next_retry_at: timestamp({ withTimezone: true, mode: 'string' }),
    claimed_at: timestamp({ withTimezone: true, mode: 'string' }),
    last_attempt_at: timestamp({ withTimezone: true, mode: 'string' }),
    completed_at: timestamp({ withTimezone: true, mode: 'string' }),
    terminal_at: timestamp({ withTimezone: true, mode: 'string' }),
    result_code: text(),
    result_reference_id: text(),
    failure_context: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_stripe_early_fraud_warning_actions_case_type_target').on(
      table.case_id,
      table.action_type,
      table.target_key
    ),
    index('IDX_stripe_early_fraud_warning_actions_case_id').on(table.case_id),
    index('IDX_stripe_early_fraud_warning_actions_claim_path').on(
      table.status,
      sql`coalesce(${table.next_retry_at}, '-infinity'::timestamptz)`,
      table.created_at,
      table.id
    ),
    enumCheck(
      'stripe_early_fraud_warning_actions_action_type_check',
      table.action_type,
      StripeEarlyFraudWarningActionType
    ),
    enumCheck(
      'stripe_early_fraud_warning_actions_status_check',
      table.status,
      StripeEarlyFraudWarningActionStatus
    ),
    check(
      'stripe_early_fraud_warning_actions_attempt_count_non_negative_check',
      sql`${table.attempt_count} >= 0`
    ),
    check(
      'stripe_early_fraud_warning_actions_target_key_not_empty_check',
      sql`length(${table.target_key}) > 0`
    ),
  ]
);

export type StripeEarlyFraudWarningAction = typeof stripe_early_fraud_warning_actions.$inferSelect;
export type NewStripeEarlyFraudWarningAction =
  typeof stripe_early_fraud_warning_actions.$inferInsert;

export const stripe_dispute_cases = pgTable(
  'stripe_dispute_cases',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    stripe_dispute_id: text().notNull(),
    stripe_event_id: text(),
    stripe_event_created_at: timestamp({ withTimezone: true, mode: 'string' }),
    stripe_charge_id: text(),
    stripe_payment_intent_id: text(),
    stripe_customer_id: text(),
    amount_minor_units: integer(),
    currency: text(),
    dispute_reason: text(),
    stripe_status: text(),
    owner_classification: text().notNull().$type<StripeDisputeOwnerClassification>(),
    kilo_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    organization_id: uuid().references(() => organizations.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    status: text()
      .notNull()
      .$type<StripeDisputeCaseStatus>()
      .default(StripeDisputeCaseStatus.NeedsAction),
    status_reason: text(),
    failure_context: text(),
    stripe_created_at: timestamp({ withTimezone: true, mode: 'string' }),
    evidence_due_by: timestamp({ withTimezone: true, mode: 'string' }),
    synced_at: timestamp({ withTimezone: true, mode: 'string' }),
    accepted_by_kilo_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    acceptance_started_at: timestamp({ withTimezone: true, mode: 'string' }),
    next_retry_at: timestamp({ withTimezone: true, mode: 'string' }),
    accepted_at: timestamp({ withTimezone: true, mode: 'string' }),
    enforcement_completed_at: timestamp({ withTimezone: true, mode: 'string' }),
    review_required_at: timestamp({ withTimezone: true, mode: 'string' }),
    closed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_stripe_dispute_cases_dispute_id').on(table.stripe_dispute_id),
    index('IDX_stripe_dispute_cases_event_id').on(table.stripe_event_id),
    index('IDX_stripe_dispute_cases_charge_id').on(table.stripe_charge_id),
    index('IDX_stripe_dispute_cases_payment_intent_id').on(table.stripe_payment_intent_id),
    index('IDX_stripe_dispute_cases_customer_id').on(table.stripe_customer_id),
    index('IDX_stripe_dispute_cases_kilo_user_id').on(table.kilo_user_id),
    index('IDX_stripe_dispute_cases_organization_id').on(table.organization_id),
    index('IDX_stripe_dispute_cases_status_due_by').on(
      table.status,
      table.evidence_due_by,
      table.stripe_created_at
    ),
    index('IDX_stripe_dispute_cases_status_due_order')
      .on(
        table.status,
        table.evidence_due_by,
        table.stripe_created_at.desc().nullsFirst(),
        table.created_at.desc().nullsFirst(),
        table.id.desc().nullsFirst()
      )
      .concurrently(),
    enumCheck(
      'stripe_dispute_cases_owner_classification_check',
      table.owner_classification,
      StripeDisputeOwnerClassification
    ),
    enumCheck('stripe_dispute_cases_status_check', table.status, StripeDisputeCaseStatus),
    check(
      'stripe_dispute_cases_amount_minor_units_non_negative_check',
      sql`${table.amount_minor_units} IS NULL OR ${table.amount_minor_units} >= 0`
    ),
  ]
);

export type StripeDisputeCase = typeof stripe_dispute_cases.$inferSelect;
export type NewStripeDisputeCase = typeof stripe_dispute_cases.$inferInsert;

export const stripe_dispute_actions = pgTable(
  'stripe_dispute_actions',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    case_id: uuid()
      .notNull()
      .references(() => stripe_dispute_cases.id, {
        onDelete: 'restrict',
        onUpdate: 'cascade',
      }),
    action_type: text().notNull().$type<StripeDisputeActionType>(),
    target_key: text().notNull(),
    status: text()
      .notNull()
      .$type<StripeDisputeActionStatus>()
      .default(StripeDisputeActionStatus.Queued),
    attempt_count: integer().notNull().default(0),
    next_retry_at: timestamp({ withTimezone: true, mode: 'string' }),
    claimed_at: timestamp({ withTimezone: true, mode: 'string' }),
    last_attempt_at: timestamp({ withTimezone: true, mode: 'string' }),
    completed_at: timestamp({ withTimezone: true, mode: 'string' }),
    terminal_at: timestamp({ withTimezone: true, mode: 'string' }),
    result_code: text(),
    result_reference_id: text(),
    failure_context: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_stripe_dispute_actions_case_type_target').on(
      table.case_id,
      table.action_type,
      table.target_key
    ),
    index('IDX_stripe_dispute_actions_case_id').on(table.case_id),
    index('IDX_stripe_dispute_actions_claim_path').on(
      table.status,
      sql`coalesce(${table.next_retry_at}, '-infinity'::timestamptz)`,
      table.created_at,
      table.id
    ),
    enumCheck(
      'stripe_dispute_actions_action_type_check',
      table.action_type,
      StripeDisputeActionType
    ),
    enumCheck('stripe_dispute_actions_status_check', table.status, StripeDisputeActionStatus),
    check(
      'stripe_dispute_actions_attempt_count_non_negative_check',
      sql`${table.attempt_count} >= 0`
    ),
    check(
      'stripe_dispute_actions_target_key_not_empty_check',
      sql`length(${table.target_key}) > 0`
    ),
  ]
);

export type StripeDisputeAction = typeof stripe_dispute_actions.$inferSelect;
export type NewStripeDisputeAction = typeof stripe_dispute_actions.$inferInsert;

export const deleted_user_email_tombstones = pgTable('deleted_user_email_tombstones', {
  normalized_email_hash: text().primaryKey().notNull(),
  created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
});

export type DeletedUserEmailTombstone = typeof deleted_user_email_tombstones.$inferSelect;

// ChatGPT identities that left an account by unlinking or deletion. No email or raw subject.
export const blocked_openai_identities = pgTable(
  'blocked_openai_identities',
  {
    provider_account_hmac: text().primaryKey(),
    // The only account that may link the identity again. Null refuses every account; deletion clears it.
    kilo_user_id: text(),
    // A fresh reference on each reservation keeps old log entries from releasing a later block.
    reservation_id: uuid().defaultRandom().notNull().unique(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('IDX_blocked_openai_identities_kilo_user_id')
      .on(table.kilo_user_id)
      .where(isNotNull(table.kilo_user_id)),
  ]
);

export const impact_attribution_touches = pgTable(
  'impact_attribution_touches',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    product: text()
      .notNull()
      .$type<ImpactReferralProduct>()
      .default(ImpactReferralProduct.KiloClaw),
    program_key: text()
      .$type<ImpactAdvocateProgramKey>()
      .default(ImpactAdvocateProgramKey.KiloClaw),
    dedupe_key: text().notNull(),
    anonymous_id: text(),
    user_id: text().references(() => kilocode_users.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    touch_type: text().notNull().$type<ImpactAttributionTouchType>(),
    provider: text().notNull().$type<ImpactAttributionTouchProvider>(),
    opaque_tracking_value: text(),
    tracking_value_length: integer().notNull(),
    is_tracking_value_accepted: boolean().notNull().default(true),
    rs_code: text(),
    rs_share_medium: text(),
    rs_engagement_medium: text(),
    im_ref: text(),
    landing_path: text(),
    utm_source: text(),
    utm_medium: text(),
    utm_campaign: text(),
    utm_term: text(),
    utm_content: text(),
    touched_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    sale_attributed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    unique('UQ_impact_attribution_touches_dedupe_key').on(table.dedupe_key),
    index('IDX_impact_attribution_touches_product_user_id').on(table.product, table.user_id),
    index('IDX_impact_attribution_touches_user_id').on(table.user_id),
    index('IDX_impact_attribution_touches_anonymous_id').on(table.anonymous_id),
    index('IDX_impact_attribution_touches_expires_at').on(table.expires_at),
    index('IDX_impact_attribution_touches_sale_attributed_at').on(table.sale_attributed_at),
    enumCheck('impact_attribution_touches_product_check', table.product, ImpactReferralProduct),
    enumCheck(
      'impact_attribution_touches_program_key_check',
      table.program_key,
      ImpactAdvocateProgramKey
    ),
    enumCheck(
      'impact_attribution_touches_touch_type_check',
      table.touch_type,
      ImpactAttributionTouchType
    ),
    enumCheck(
      'impact_attribution_touches_provider_check',
      table.provider,
      ImpactAttributionTouchProvider
    ),
    check(
      'impact_attribution_touches_tracking_value_length_non_negative_check',
      sql`${table.tracking_value_length} >= 0`
    ),
  ]
);

export type ImpactAttributionTouch = typeof impact_attribution_touches.$inferSelect;

export const impact_attribution_touch_markers = pgTable(
  'impact_attribution_touch_markers',
  {
    user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    product: text()
      .notNull()
      .$type<ImpactReferralProduct>()
      .default(ImpactReferralProduct.KiloClaw),
    first_touched_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    primaryKey({ columns: [table.user_id, table.product] }),
    index('IDX_impact_attribution_touch_markers_product_user_id').on(table.product, table.user_id),
    enumCheck(
      'impact_attribution_touch_markers_product_check',
      table.product,
      ImpactReferralProduct
    ),
  ]
);

export type ImpactAttributionTouchMarker = typeof impact_attribution_touch_markers.$inferSelect;

export const impact_advocate_participants = pgTable(
  'impact_advocate_participants',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    program_key: text()
      .notNull()
      .$type<ImpactAdvocateProgramKey>()
      .default(ImpactAdvocateProgramKey.KiloClaw),
    user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    advocate_id: text().notNull(),
    advocate_account_id: text().notNull(),
    opaque_referral_identifier: text(),
    contact_email: text(),
    locale: text(),
    country_code: text(),
    registration_state: text()
      .notNull()
      .$type<ImpactAdvocateRegistrationState>()
      .default(ImpactAdvocateRegistrationState.Pending),
    registered_at: timestamp({ withTimezone: true, mode: 'string' }),
    last_registration_attempt_at: timestamp({ withTimezone: true, mode: 'string' }),
    last_error_code: text(),
    last_error_message: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_impact_advocate_participants_program_user').on(table.program_key, table.user_id),
    uniqueIndex('UQ_impact_advocate_participants_program_referral_identifier')
      .on(table.program_key, table.opaque_referral_identifier)
      .where(sql`${table.opaque_referral_identifier} IS NOT NULL`),
    index('IDX_impact_advocate_participants_registration_state').on(table.registration_state),
    enumCheck(
      'impact_advocate_participants_program_key_check',
      table.program_key,
      ImpactAdvocateProgramKey
    ),
    enumCheck(
      'impact_advocate_participants_registration_state_check',
      table.registration_state,
      ImpactAdvocateRegistrationState
    ),
  ]
);

export type ImpactAdvocateParticipant = typeof impact_advocate_participants.$inferSelect;

export const impact_advocate_registration_attempts = pgTable(
  'impact_advocate_registration_attempts',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    program_key: text()
      .notNull()
      .$type<ImpactAdvocateProgramKey>()
      .default(ImpactAdvocateProgramKey.KiloClaw),
    participant_id: uuid()
      .notNull()
      .references(() => impact_advocate_participants.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    dedupe_key: text().notNull(),
    opaque_cookie_value: text(),
    cookie_value_length: integer().notNull(),
    delivery_state: text()
      .notNull()
      .$type<ImpactAdvocateAttemptDeliveryState>()
      .default(ImpactAdvocateAttemptDeliveryState.Queued),
    request_payload: jsonb().$type<Record<string, unknown> | null>(),
    response_payload: jsonb().$type<Record<string, unknown> | null>(),
    response_status_code: integer(),
    attempt_count: integer().notNull().default(0),
    next_retry_at: timestamp({ withTimezone: true, mode: 'string' }),
    claimed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_impact_advocate_registration_attempts_dedupe_key').on(table.dedupe_key),
    index('IDX_impact_advocate_registration_attempts_participant_id').on(table.participant_id),
    index('IDX_impact_advocate_registration_attempts_delivery_state').on(table.delivery_state),
    index('IDX_impact_advocate_registration_attempts_claim_created_id')
      .on(table.created_at, table.id)
      .where(sql`${table.delivery_state} IN ('queued', 'sending', 'failed')`)
      .concurrently(),
    index('IDX_impact_advocate_registration_attempts_retention_updated_id')
      .on(table.updated_at, table.id)
      .where(sql`${table.delivery_state} IN ('succeeded', 'failed')`)
      .concurrently(),
    enumCheck(
      'impact_advocate_registration_attempts_program_key_check',
      table.program_key,
      ImpactAdvocateProgramKey
    ),
    enumCheck(
      'impact_advocate_registration_attempts_delivery_state_check',
      table.delivery_state,
      ImpactAdvocateAttemptDeliveryState
    ),
    check(
      'impact_advocate_registration_attempts_cookie_value_length_non_negative_check',
      sql`${table.cookie_value_length} >= 0`
    ),
    check(
      'impact_advocate_registration_attempts_attempt_count_non_negative_check',
      sql`${table.attempt_count} >= 0`
    ),
  ]
);

export type ImpactAdvocateRegistrationAttempt =
  typeof impact_advocate_registration_attempts.$inferSelect;

export const impact_referrals = pgTable(
  'impact_referrals',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    product: text()
      .notNull()
      .$type<ImpactReferralProduct>()
      .default(ImpactReferralProduct.KiloClaw),
    referee_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    referrer_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    source_touch_id: uuid().references(() => impact_attribution_touches.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    impact_referral_id: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    unique('UQ_impact_referrals_product_referee_user_id').on(table.product, table.referee_user_id),
    index('IDX_impact_referrals_referrer_user_id').on(table.referrer_user_id),
    index('IDX_impact_referrals_source_touch_id').on(table.source_touch_id),
    index('IDX_impact_referrals_referrer_product_created_id')
      .on(table.referrer_user_id, table.product, table.created_at, table.id)
      .concurrently(),
    enumCheck('impact_referrals_product_check', table.product, ImpactReferralProduct),
  ]
);

export type ImpactReferral = typeof impact_referrals.$inferSelect;
export type KiloClawReferral = ImpactReferral;

export const impact_referral_conversions = pgTable(
  'impact_referral_conversions',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    product: text()
      .notNull()
      .$type<ImpactReferralProduct>()
      .default(ImpactReferralProduct.KiloClaw),
    referee_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    referrer_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    source_touch_id: uuid().references(() => impact_attribution_touches.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    winning_touch_type: text().notNull().$type<ImpactReferralWinningTouchType>(),
    payment_provider: text()
      .notNull()
      .$type<ImpactReferralPaymentProvider>()
      .default(ImpactReferralPaymentProvider.Credits),
    source_payment_id: text().notNull(),
    qualified: boolean().notNull().default(false),
    disqualification_reason: text(),
    converted_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    unique('UQ_impact_referral_conversions_product_payment_source').on(
      table.product,
      table.payment_provider,
      table.source_payment_id
    ),
    index('IDX_impact_referral_conversions_referee_user_id').on(table.referee_user_id),
    index('IDX_impact_referral_conversions_referrer_user_id').on(table.referrer_user_id),
    enumCheck('impact_referral_conversions_product_check', table.product, ImpactReferralProduct),
    enumCheck(
      'impact_referral_conversions_winning_touch_type_check',
      table.winning_touch_type,
      ImpactReferralWinningTouchType
    ),
    enumCheck(
      'impact_referral_conversions_payment_provider_check',
      table.payment_provider,
      ImpactReferralPaymentProvider
    ),
  ]
);

export type ImpactReferralConversion = typeof impact_referral_conversions.$inferSelect;
export type KiloClawReferralConversion = ImpactReferralConversion;

export const impact_referral_reward_decisions = pgTable(
  'impact_referral_reward_decisions',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    product: text()
      .notNull()
      .$type<ImpactReferralProduct>()
      .default(ImpactReferralProduct.KiloClaw),
    conversion_id: uuid()
      .notNull()
      .references(() => impact_referral_conversions.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    beneficiary_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    beneficiary_role: text().notNull().$type<ImpactReferralBeneficiaryRole>(),
    outcome: text().notNull().$type<ImpactReferralDecisionOutcome>(),
    reason: text(),
    reward_kind: text()
      .notNull()
      .$type<ImpactReferralRewardKind>()
      .default(ImpactReferralRewardKind.KiloClawFreeMonth),
    months_granted: integer().notNull().default(0),
    reward_percent: decimal({ precision: 6, scale: 4, mode: 'number' }),
    source_tier: text(),
    reward_amount_usd: decimal({ precision: 12, scale: 2, mode: 'number' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    unique('UQ_impact_referral_reward_decisions_conversion_role').on(
      table.conversion_id,
      table.beneficiary_role
    ),
    index('IDX_impact_referral_reward_decisions_beneficiary_user_id').on(table.beneficiary_user_id),
    enumCheck(
      'impact_referral_reward_decisions_product_check',
      table.product,
      ImpactReferralProduct
    ),
    enumCheck(
      'impact_referral_reward_decisions_beneficiary_role_check',
      table.beneficiary_role,
      ImpactReferralBeneficiaryRole
    ),
    enumCheck(
      'impact_referral_reward_decisions_outcome_check',
      table.outcome,
      ImpactReferralDecisionOutcome
    ),
    enumCheck(
      'impact_referral_reward_decisions_reward_kind_check',
      table.reward_kind,
      ImpactReferralRewardKind
    ),
    check(
      'impact_referral_reward_decisions_months_granted_non_negative_check',
      sql`${table.months_granted} >= 0`
    ),
  ]
);

export type ImpactReferralRewardDecision = typeof impact_referral_reward_decisions.$inferSelect;
export type KiloClawReferralRewardDecision = ImpactReferralRewardDecision;

export const impact_referral_rewards = pgTable(
  'impact_referral_rewards',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    product: text()
      .notNull()
      .$type<ImpactReferralProduct>()
      .default(ImpactReferralProduct.KiloClaw),
    conversion_id: uuid()
      .notNull()
      .references(() => impact_referral_conversions.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    decision_id: uuid()
      .notNull()
      .references(() => impact_referral_reward_decisions.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    beneficiary_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    beneficiary_role: text().notNull().$type<ImpactReferralBeneficiaryRole>(),
    reward_kind: text()
      .notNull()
      .$type<ImpactReferralRewardKind>()
      .default(ImpactReferralRewardKind.KiloClawFreeMonth),
    months_granted: integer().notNull().default(1),
    reward_percent: decimal({ precision: 6, scale: 4, mode: 'number' }),
    source_tier: text(),
    reward_amount_usd: decimal({ precision: 12, scale: 2, mode: 'number' }),
    status: text()
      .notNull()
      .$type<ImpactReferralRewardStatus>()
      .default(ImpactReferralRewardStatus.Pending),
    applies_to_subscription_id: uuid(),
    applies_to_kilo_pass_subscription_id: uuid(),
    consumed_kilo_pass_issuance_id: uuid(),
    consumed_kilo_pass_issuance_item_id: uuid(),
    earned_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    applied_at: timestamp({ withTimezone: true, mode: 'string' }),
    reversed_at: timestamp({ withTimezone: true, mode: 'string' }),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }),
    review_reason: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    unique('UQ_impact_referral_rewards_conversion_role').on(
      table.conversion_id,
      table.beneficiary_role
    ),
    unique('UQ_impact_referral_rewards_decision_id').on(table.decision_id),
    index('IDX_impact_referral_rewards_beneficiary_user_id').on(table.beneficiary_user_id),
    index('IDX_impact_referral_rewards_status').on(table.status),
    index('IDX_impact_referral_rewards_kilo_pass_expirable')
      .on(table.product, table.reward_kind, table.status, table.expires_at)
      .where(
        sql`${table.status} IN ('pending', 'earned') AND ${table.applied_at} IS NULL AND ${table.consumed_kilo_pass_issuance_id} IS NULL AND ${table.expires_at} IS NOT NULL`
      )
      .concurrently(),
    index('IDX_impact_referral_rewards_kilo_pass_redeemable_order')
      .on(table.earned_at, table.created_at)
      .where(
        sql`${table.product} = 'kilo_pass' AND ${table.reward_kind} = 'kilo_pass_bonus' AND ${table.status} IN ('pending', 'earned', 'applied') AND ${table.reward_amount_usd} > 0`
      )
      .concurrently(),
    enumCheck('impact_referral_rewards_product_check', table.product, ImpactReferralProduct),
    enumCheck(
      'impact_referral_rewards_beneficiary_role_check',
      table.beneficiary_role,
      ImpactReferralBeneficiaryRole
    ),
    enumCheck(
      'impact_referral_rewards_reward_kind_check',
      table.reward_kind,
      ImpactReferralRewardKind
    ),
    enumCheck('impact_referral_rewards_status_check', table.status, ImpactReferralRewardStatus),
    foreignKey({
      columns: [table.applies_to_kilo_pass_subscription_id],
      foreignColumns: [kilo_pass_subscriptions.id],
      name: 'FK_impact_referral_rewards_kilo_pass_subscription',
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    foreignKey({
      columns: [table.consumed_kilo_pass_issuance_id],
      foreignColumns: [kilo_pass_issuances.id],
      name: 'FK_impact_referral_rewards_kilo_pass_issuance',
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    foreignKey({
      columns: [table.consumed_kilo_pass_issuance_item_id],
      foreignColumns: [kilo_pass_issuance_items.id],
      name: 'FK_impact_referral_rewards_kilo_pass_issuance_item',
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    check(
      'impact_referral_rewards_months_granted_non_negative_check',
      sql`${table.months_granted} >= 0`
    ),
  ]
);

export type ImpactReferralReward = typeof impact_referral_rewards.$inferSelect;
export type KiloClawReferralReward = ImpactReferralReward;

export const impact_referral_reward_applications = pgTable(
  'impact_referral_reward_applications',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    product: text()
      .notNull()
      .$type<ImpactReferralProduct>()
      .default(ImpactReferralProduct.KiloClaw),
    reward_id: uuid()
      .notNull()
      .references(() => impact_referral_rewards.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    beneficiary_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    subscription_id: uuid(),
    previous_renewal_boundary: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    new_renewal_boundary: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    local_operation_id: text(),
    stripe_operation_id: text(),
    stripe_idempotency_key: text(),
    applied_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('IDX_impact_referral_reward_applications_reward_id').on(table.reward_id),
    index('IDX_impact_referral_reward_applications_beneficiary_user_id').on(
      table.beneficiary_user_id
    ),
    enumCheck(
      'impact_referral_reward_applications_product_check',
      table.product,
      ImpactReferralProduct
    ),
  ]
);

export type ImpactReferralRewardApplication =
  typeof impact_referral_reward_applications.$inferSelect;
export type KiloClawReferralRewardApplication = ImpactReferralRewardApplication;

export const impact_advocate_reward_redemptions = pgTable(
  'impact_advocate_reward_redemptions',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    reward_id: uuid()
      .notNull()
      .references(() => impact_referral_rewards.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    dedupe_key: text().notNull(),
    beneficiary_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    state: text()
      .notNull()
      .$type<ImpactAdvocateRewardRedemptionState>()
      .default(ImpactAdvocateRewardRedemptionState.Queued),
    impact_reward_id: text(),
    request_payload: jsonb().$type<Record<string, unknown> | null>(),
    lookup_response_payload: jsonb().$type<Record<string, unknown> | null>(),
    redeem_response_payload: jsonb().$type<Record<string, unknown> | null>(),
    response_status_code: integer(),
    attempt_count: integer().notNull().default(0),
    next_retry_at: timestamp({ withTimezone: true, mode: 'string' }),
    redeemed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_impact_advocate_reward_redemptions_reward_id').on(table.reward_id),
    unique('UQ_impact_advocate_reward_redemptions_dedupe_key').on(table.dedupe_key),
    index('IDX_impact_advocate_reward_redemptions_beneficiary_user_id').on(
      table.beneficiary_user_id
    ),
    index('IDX_impact_advocate_reward_redemptions_state').on(table.state),
    index('IDX_impact_advocate_reward_redemptions_active_created_at_id')
      .on(table.created_at, table.id)
      .where(sql`${table.state} IN ('queued', 'retrying')`)
      .concurrently(),
    enumCheck(
      'impact_advocate_reward_redemptions_state_check',
      table.state,
      ImpactAdvocateRewardRedemptionState
    ),
    check(
      'impact_advocate_reward_redemptions_attempt_count_non_negative_check',
      sql`${table.attempt_count} >= 0`
    ),
  ]
);

export type ImpactAdvocateRewardRedemption = typeof impact_advocate_reward_redemptions.$inferSelect;

export const impact_conversion_reports = pgTable(
  'impact_conversion_reports',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    conversion_id: uuid().references(() => impact_referral_conversions.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    dedupe_key: text().notNull(),
    action_tracker_id: integer().notNull(),
    order_id: text().notNull(),
    state: text()
      .notNull()
      .$type<ImpactConversionReportState>()
      .default(ImpactConversionReportState.Queued),
    request_payload: jsonb().$type<Record<string, unknown> | null>(),
    response_payload: jsonb().$type<Record<string, unknown> | null>(),
    response_status_code: integer(),
    attempt_count: integer().notNull().default(0),
    next_retry_at: timestamp({ withTimezone: true, mode: 'string' }),
    delivered_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_impact_conversion_reports_dedupe_key').on(table.dedupe_key),
    index('IDX_impact_conversion_reports_conversion_id').on(table.conversion_id),
    index('IDX_impact_conversion_reports_state').on(table.state),
    index('IDX_impact_conversion_reports_active_created_at_id')
      .on(table.created_at, table.id)
      .where(sql`${table.state} IN ('queued', 'retrying')`)
      .concurrently(),
    enumCheck('impact_conversion_reports_state_check', table.state, ImpactConversionReportState),
    check(
      'impact_conversion_reports_attempt_count_non_negative_check',
      sql`${table.attempt_count} >= 0`
    ),
  ]
);

export type ImpactConversionReport = typeof impact_conversion_reports.$inferSelect;

export const kilo_pass_subscriptions = pgTable(
  'kilo_pass_subscriptions',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey(),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    payment_provider: text()
      .notNull()
      .$type<KiloPassPaymentProvider>()
      .default(KiloPassPaymentProvider.Stripe),
    provider_subscription_id: text(),
    stripe_subscription_id: text().unique(),
    tier: text().notNull().$type<KiloPassTier>(),
    cadence: text().notNull().$type<KiloPassCadence>(),
    status: text().notNull().$type<StripeSubscriptionStatus>(),
    /**
     * Tracks whether the subscription is set to cancel at the end of the current billing period.
     * When true with status='active', the subscription is effectively "pending cancellation".
     */
    cancel_at_period_end: boolean().notNull().default(false),
    started_at: timestamp({ withTimezone: true, mode: 'string' }),
    ended_at: timestamp({ withTimezone: true, mode: 'string' }),
    current_streak_months: integer().notNull().default(0),
    /**
     * Used to track the next eligible monthly bonus period for yearly Kilo Pass subscriptions.
     *
     * Bonus credits are now issued on usage (when a user crosses `kilocode_users.kilo_pass_threshold`),
     * but we still need a per-subscription month boundary for yearly cadence.
     */
    next_yearly_issue_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    index('IDX_kilo_pass_subscriptions_kilo_user_id').on(table.kilo_user_id),
    index('IDX_kilo_pass_subscriptions_payment_provider').on(table.payment_provider),
    index('IDX_kilo_pass_subscriptions_status').on(table.status),
    index('IDX_kilo_pass_subscriptions_cadence').on(table.cadence),
    uniqueIndex('UQ_kilo_pass_subscriptions_provider_subscription')
      .on(table.payment_provider, table.provider_subscription_id)
      .where(sql`${table.provider_subscription_id} IS NOT NULL`),
    uniqueIndex('UQ_kilo_pass_subscriptions_store_purchase_reference').on(
      table.id,
      table.kilo_user_id,
      table.payment_provider,
      table.provider_subscription_id
    ),
    index('IDX_kilo_pass_subscriptions_stripe_yearly_due')
      .on(table.next_yearly_issue_at)
      .where(
        sql`${table.cadence} = 'yearly' AND ${table.status} IN ('active', 'paused') AND ${table.payment_provider} = 'stripe' AND ${table.stripe_subscription_id} IS NOT NULL AND ${table.next_yearly_issue_at} IS NOT NULL`
      )
      .concurrently(),
    check(
      'kilo_pass_subscriptions_current_streak_months_non_negative_check',
      sql`${table.current_streak_months} >= 0`
    ),
    check(
      'kilo_pass_subscriptions_provider_ids_check',
      sql`(
        ${table.payment_provider} = 'stripe'
        AND ${table.provider_subscription_id} IS NOT NULL
        AND ${table.stripe_subscription_id} IS NOT NULL
        AND ${table.provider_subscription_id} = ${table.stripe_subscription_id}
      ) OR (
        ${table.payment_provider} IN ('app_store', 'google_play')
        AND ${table.provider_subscription_id} IS NOT NULL
        AND ${table.stripe_subscription_id} IS NULL
      )`
    ),
    enumCheck(
      'kilo_pass_subscriptions_payment_provider_check',
      table.payment_provider,
      KiloPassPaymentProvider
    ),
    enumCheck('kilo_pass_subscriptions_tier_check', table.tier, KiloPassTier),
    enumCheck('kilo_pass_subscriptions_cadence_check', table.cadence, KiloPassCadence),
  ]
);

export type KiloPassSubscription = typeof kilo_pass_subscriptions.$inferSelect;
export type NewKiloPassSubscription = typeof kilo_pass_subscriptions.$inferInsert;

export const kilo_pass_store_events = pgTable(
  'kilo_pass_store_events',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    payment_provider: text().notNull().$type<KiloPassPaymentProvider>(),
    event_id: text().notNull(),
    provider_subscription_id: text(),
    provider_transaction_id: text(),
    app_account_token: uuid(),
    product_id: text().notNull(),
    environment: text().notNull(),
    payload_json: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    processing_started_at: timestamp({ withTimezone: true, mode: 'string' }),
    processed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_kilo_pass_store_events_provider_event').on(
      table.payment_provider,
      table.event_id
    ),
    index('IDX_kilo_pass_store_events_provider_subscription').on(
      table.payment_provider,
      table.provider_subscription_id
    ),
    index('IDX_kilo_pass_store_events_app_account_token').on(table.app_account_token),
    index('IDX_kilo_pass_store_events_provider_transaction')
      .on(table.payment_provider, table.provider_transaction_id)
      .concurrently()
      .where(
        sql`${table.provider_transaction_id} IS NOT NULL AND ${table.processed_at} IS NOT NULL`
      ),
    enumCheck(
      'kilo_pass_store_events_payment_provider_check',
      table.payment_provider,
      KiloPassPaymentProvider
    ),
  ]
);

export type KiloPassStoreEvent = typeof kilo_pass_store_events.$inferSelect;
export type NewKiloPassStoreEvent = typeof kilo_pass_store_events.$inferInsert;

export const kilo_pass_store_purchases = pgTable(
  'kilo_pass_store_purchases',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    kilo_pass_subscription_id: uuid()
      .notNull()
      .references(() => kilo_pass_subscriptions.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    payment_provider: text().notNull().$type<KiloPassPaymentProvider>(),
    product_id: text().notNull(),
    provider_subscription_id: text().notNull(),
    provider_transaction_id: text().notNull(),
    provider_original_transaction_id: text(),
    app_account_token: uuid(),
    purchase_token: text(),
    environment: text().notNull(),
    purchased_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }),
    amount_charged_minor_units: integer(),
    currency: text(),
    tax_minor_units: integer(),
    /**
     * When the money backfill finished with this row: it either wrote the money
     * columns or found that Play has no money for the order. NULL means the
     * backfill has not settled the row yet, including rows whose order lookup
     * failed, which stay eligible so a later run retries them. Without this
     * marker the rows Play has no money for would be selected by every bounded
     * run and the backfill would never converge.
     */
    money_backfill_attempted_at: timestamp({ withTimezone: true, mode: 'string' }),
    raw_payload_json: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_kilo_pass_store_purchases_provider_transaction').on(
      table.payment_provider,
      table.provider_transaction_id
    ),
    index('IDX_kilo_pass_store_purchases_subscription_id').on(table.kilo_pass_subscription_id),
    index('IDX_kilo_pass_store_purchases_user_id').on(table.kilo_user_id),
    index('IDX_kilo_pass_store_purchases_app_account_token').on(table.app_account_token),
    index('IDX_kilo_pass_store_purchases_latest_subscription_purchase').on(
      table.payment_provider,
      table.provider_subscription_id,
      table.purchased_at.desc()
    ),
    foreignKey({
      columns: [
        table.kilo_pass_subscription_id,
        table.kilo_user_id,
        table.payment_provider,
        table.provider_subscription_id,
      ],
      foreignColumns: [
        kilo_pass_subscriptions.id,
        kilo_pass_subscriptions.kilo_user_id,
        kilo_pass_subscriptions.payment_provider,
        kilo_pass_subscriptions.provider_subscription_id,
      ],
      name: 'FK_kilo_pass_store_purchases_subscription_owner_provider',
    })
      .onDelete('cascade')
      .onUpdate('cascade'),
    check(
      'kilo_pass_store_purchases_store_provider_check',
      sql`${table.payment_provider} IN ('app_store', 'google_play')`
    ),
    check(
      'kilo_pass_store_purchases_amount_charged_non_negative_check',
      sql`${table.amount_charged_minor_units} IS NULL OR ${table.amount_charged_minor_units} >= 0`
    ),
    check(
      'kilo_pass_store_purchases_tax_non_negative_check',
      sql`${table.tax_minor_units} IS NULL OR ${table.tax_minor_units} >= 0`
    ),
    check(
      'kilo_pass_store_purchases_currency_check',
      sql`${table.currency} IS NULL OR ${table.currency} ~ '^[A-Z]{3}$'`
    ),
    check(
      'kilo_pass_store_purchases_currency_required_check',
      sql`${table.currency} IS NOT NULL OR (${table.amount_charged_minor_units} IS NULL AND ${table.tax_minor_units} IS NULL)`
    ),
    enumCheck(
      'kilo_pass_store_purchases_payment_provider_check',
      table.payment_provider,
      KiloPassPaymentProvider
    ),
  ]
);

export type KiloPassStorePurchase = typeof kilo_pass_store_purchases.$inferSelect;
export type NewKiloPassStorePurchase = typeof kilo_pass_store_purchases.$inferInsert;

export const kilo_pass_issuances = pgTable(
  'kilo_pass_issuances',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    kilo_pass_subscription_id: uuid()
      .notNull()
      .references(() => kilo_pass_subscriptions.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    issue_month: date().notNull(),
    source: text().notNull().$type<KiloPassIssuanceSource>(),
    stripe_invoice_id: text(),
    initial_welcome_promo_eligibility_reason: text().$type<KiloPassWelcomePromoEligibilityReason>(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_kilo_pass_issuances_subscription_issue_month').on(
      table.kilo_pass_subscription_id,
      table.issue_month
    ),
    uniqueIndex('UQ_kilo_pass_issuances_stripe_invoice_id')
      .on(table.stripe_invoice_id)
      .where(sql`${table.stripe_invoice_id} IS NOT NULL`),
    index('IDX_kilo_pass_issuances_subscription_id').on(table.kilo_pass_subscription_id),
    index('IDX_kilo_pass_issuances_issue_month').on(table.issue_month),
    check(
      'kilo_pass_issuances_issue_month_day_one_check',
      sql`EXTRACT(DAY FROM ${table.issue_month}) = 1`
    ),
    enumCheck('kilo_pass_issuances_source_check', table.source, KiloPassIssuanceSource),
    enumCheck(
      'kilo_pass_issuances_initial_welcome_promo_reason_check',
      table.initial_welcome_promo_eligibility_reason,
      KiloPassWelcomePromoEligibilityReason
    ),
  ]
);

export type KiloPassIssuance = typeof kilo_pass_issuances.$inferSelect;
export type NewKiloPassIssuance = typeof kilo_pass_issuances.$inferInsert;

export const kilo_pass_welcome_promo_payment_fingerprint_claims = pgTable(
  'kilo_pass_welcome_promo_payment_fingerprint_claims',
  {
    stripe_payment_method_type: text()
      .notNull()
      .$type<KiloPassWelcomePromoPaymentFingerprintType>(),
    stripe_fingerprint: text().notNull(),
    source_stripe_invoice_id: text().notNull(),
    claimed_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    primaryKey({ columns: [table.stripe_payment_method_type, table.stripe_fingerprint] }),
    enumCheck(
      'kilo_pass_welcome_promo_payment_fingerprint_claims_type_check',
      table.stripe_payment_method_type,
      KiloPassWelcomePromoPaymentFingerprintType
    ),
    unique('UQ_kilo_pass_welcome_promo_payment_fingerprint_claims_source_invoice_id').on(
      table.source_stripe_invoice_id
    ),
  ]
);

export type KiloPassWelcomePromoPaymentFingerprintClaim =
  typeof kilo_pass_welcome_promo_payment_fingerprint_claims.$inferSelect;
export type NewKiloPassWelcomePromoPaymentFingerprintClaim =
  typeof kilo_pass_welcome_promo_payment_fingerprint_claims.$inferInsert;

export const kilo_pass_pause_events = pgTable(
  'kilo_pass_pause_events',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    kilo_pass_subscription_id: uuid()
      .notNull()
      .references(() => kilo_pass_subscriptions.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    paused_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    resumes_at: timestamp({ withTimezone: true, mode: 'string' }),
    resumed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    index('IDX_kilo_pass_pause_events_subscription_id').on(table.kilo_pass_subscription_id),
    uniqueIndex('UQ_kilo_pass_pause_events_one_open_per_sub')
      .on(table.kilo_pass_subscription_id)
      .where(sql`${table.resumed_at} IS NULL`),
    check(
      'kilo_pass_pause_events_resumed_at_after_paused_at_check',
      sql`${table.resumed_at} IS NULL OR ${table.resumed_at} >= ${table.paused_at}`
    ),
  ]
);

export type KiloPassPauseEvent = typeof kilo_pass_pause_events.$inferSelect;
export type NewKiloPassPauseEvent = typeof kilo_pass_pause_events.$inferInsert;

export const kilo_pass_issuance_items = pgTable(
  'kilo_pass_issuance_items',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    kilo_pass_issuance_id: uuid()
      .notNull()
      .references(() => kilo_pass_issuances.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    kind: text().notNull().$type<KiloPassIssuanceItemKind>(),
    credit_transaction_id: uuid()
      .notNull()
      .unique()
      .references(() => credit_transactions.id, {
        onDelete: 'restrict',
        onUpdate: 'cascade',
      }),
    amount_usd: decimal({ precision: 12, scale: 2, mode: 'number' }).notNull(),
    bonus_percent_applied: decimal({ precision: 6, scale: 4, mode: 'number' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_kilo_pass_issuance_items_issuance_kind').on(table.kilo_pass_issuance_id, table.kind),
    index('IDX_kilo_pass_issuance_items_issuance_id').on(table.kilo_pass_issuance_id),
    index('IDX_kilo_pass_issuance_items_credit_transaction_id').on(table.credit_transaction_id),
    check(
      'kilo_pass_issuance_items_bonus_percent_applied_range_check',
      sql`${table.bonus_percent_applied} IS NULL OR (${table.bonus_percent_applied} >= 0 AND ${table.bonus_percent_applied} <= 1)`
    ),
    check('kilo_pass_issuance_items_amount_usd_non_negative_check', sql`${table.amount_usd} >= 0`),
    enumCheck('kilo_pass_issuance_items_kind_check', table.kind, KiloPassIssuanceItemKind),
  ]
);

export type KiloPassIssuanceItem = typeof kilo_pass_issuance_items.$inferSelect;
export type NewKiloPassIssuanceItem = typeof kilo_pass_issuance_items.$inferInsert;

export const kilo_pass_audit_log = pgTable(
  'kilo_pass_audit_log',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    kilo_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    kilo_pass_subscription_id: uuid().references(() => kilo_pass_subscriptions.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    action: text().notNull().$type<KiloPassAuditLogAction>(),
    result: text().notNull().$type<KiloPassAuditLogResult>(),
    idempotency_key: text(),
    stripe_event_id: text(),
    stripe_invoice_id: text(),
    stripe_subscription_id: text(),
    related_credit_transaction_id: uuid().references(() => credit_transactions.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    related_monthly_issuance_id: uuid().references(() => kilo_pass_issuances.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    payload_json: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  },
  table => [
    index('IDX_kilo_pass_audit_log_created_at').on(table.created_at),
    index('IDX_kilo_pass_audit_log_kilo_user_id').on(table.kilo_user_id),
    index('IDX_kilo_pass_audit_log_kilo_pass_subscription_id').on(table.kilo_pass_subscription_id),
    index('IDX_kilo_pass_audit_log_action').on(table.action),
    index('IDX_kilo_pass_audit_log_result').on(table.result),
    index('IDX_kilo_pass_audit_log_idempotency_key').on(table.idempotency_key),
    index('IDX_kilo_pass_audit_log_stripe_event_id').on(table.stripe_event_id),
    index('IDX_kilo_pass_audit_log_stripe_invoice_id').on(table.stripe_invoice_id),
    index('IDX_kilo_pass_audit_log_stripe_subscription_id').on(table.stripe_subscription_id),
    index('IDX_kilo_pass_audit_log_related_credit_transaction_id').on(
      table.related_credit_transaction_id
    ),
    index('IDX_kilo_pass_audit_log_related_monthly_issuance_id').on(
      table.related_monthly_issuance_id
    ),
    enumCheck('kilo_pass_audit_log_action_check', table.action, KiloPassAuditLogAction),
    enumCheck('kilo_pass_audit_log_result_check', table.result, KiloPassAuditLogResult),
  ]
);

export type KiloPassAuditLogEntry = typeof kilo_pass_audit_log.$inferSelect;
export type NewKiloPassAuditLogEntry = typeof kilo_pass_audit_log.$inferInsert;

export const kilo_pass_scheduled_changes = pgTable(
  'kilo_pass_scheduled_changes',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey(),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    stripe_subscription_id: text()
      .notNull()
      .references(() => kilo_pass_subscriptions.stripe_subscription_id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    from_tier: text().notNull().$type<KiloPassTier>(),
    from_cadence: text().notNull().$type<KiloPassCadence>(),
    to_tier: text().notNull().$type<KiloPassTier>(),
    to_cadence: text().notNull().$type<KiloPassCadence>(),
    stripe_schedule_id: text().notNull(),
    effective_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    status: text().notNull().$type<KiloPassScheduledChangeStatus>(),
    deleted_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    index('IDX_kilo_pass_scheduled_changes_kilo_user_id').on(table.kilo_user_id),
    index('IDX_kilo_pass_scheduled_changes_status').on(table.status),
    index('IDX_kilo_pass_scheduled_changes_stripe_subscription_id').on(
      table.stripe_subscription_id
    ),
    // Only one active (non-deleted) scheduled change is allowed per subscription.
    // NOTE: This is a partial unique index; we keep historical rows after soft deletion.
    uniqueIndex('UQ_kilo_pass_scheduled_changes_active_stripe_subscription_id')
      .on(table.stripe_subscription_id)
      .where(isNull(table.deleted_at)),
    index('IDX_kilo_pass_scheduled_changes_effective_at').on(table.effective_at),
    index('IDX_kilo_pass_scheduled_changes_deleted_at').on(table.deleted_at),
    enumCheck('kilo_pass_scheduled_changes_from_tier_check', table.from_tier, KiloPassTier),
    enumCheck(
      'kilo_pass_scheduled_changes_from_cadence_check',
      table.from_cadence,
      KiloPassCadence
    ),
    enumCheck('kilo_pass_scheduled_changes_to_tier_check', table.to_tier, KiloPassTier),
    enumCheck('kilo_pass_scheduled_changes_to_cadence_check', table.to_cadence, KiloPassCadence),
    enumCheck(
      'kilo_pass_scheduled_changes_status_check',
      table.status,
      KiloPassScheduledChangeStatus
    ),
  ]
);

export type KiloPassScheduledChange = typeof kilo_pass_scheduled_changes.$inferSelect;
export type NewKiloPassScheduledChange = typeof kilo_pass_scheduled_changes.$inferInsert;

export const auto_top_up_configs = pgTable(
  'auto_top_up_configs',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    owned_by_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'cascade',
      onUpdate: 'cascade',
    }),
    owned_by_organization_id: uuid().references(() => organizations.id, {
      onDelete: 'cascade',
      onUpdate: 'cascade',
    }),
    created_by_user_id: text(), // Audit trail: null for user-owned, set for org-owned
    stripe_payment_method_id: text().notNull(),
    amount_cents: integer().notNull().default(5000), // Default $50, options: 2000, 5000, 10000
    threshold_cents: integer(), // Org-only; null means the default org threshold
    last_auto_top_up_at: timestamp({ withTimezone: true, mode: 'string' }),
    attempt_started_at: timestamp({ withTimezone: true, mode: 'string' }),
    disabled_reason: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_auto_top_up_configs_owned_by_user_id')
      .on(table.owned_by_user_id)
      .where(sql`${table.owned_by_user_id} IS NOT NULL`),
    uniqueIndex('UQ_auto_top_up_configs_owned_by_organization_id')
      .on(table.owned_by_organization_id)
      .where(sql`${table.owned_by_organization_id} IS NOT NULL`),
    check(
      'auto_top_up_configs_exactly_one_owner',
      sql`(${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL)`
    ),
  ]
);

export type AutoTopUpConfig = typeof auto_top_up_configs.$inferSelect;

/**
 * Canonicalizes an email address inside PostgreSQL using only immutable built-in
 * expressions, mirroring `normalizeEmail` for ASCII addresses: trims ASCII
 * whitespace, lowercases, splits at the last `@`, strips a `+tag` only after a
 * non-empty local prefix, removes dots from Gmail local parts without collapsing
 * a dot-only local part, and maps `googlemail.com` to `gmail.com`.
 *
 * Each intermediate is referenced through a shallow expression tree: a deeply
 * nested `sql` fragment set expands into a parse tree that exceeds PostgreSQL's
 * 8 KiB catalog tuple limit for `pg_index.indexprs` on PostgreSQL 16.
 */
export function normalizedEmailSql(emailColumn: AnyPgColumn): SQL<string> {
  const trimmed = sql`lower(btrim(${emailColumn}, chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(32)))`;
  const domain = sql`split_part(${trimmed}, '@', -1)`;
  const local = sql`left(${trimmed}, length(${trimmed}) - length(${domain}) - 1)`;
  const withoutTag = sql`(case when left(${local}, 1) = '+' then ${local} else split_part(${local}, '+', 1) end)`;
  const gmailMailbox = sql`regexp_replace(${withoutTag}, '^(\\.+)$|\\.', '\\1', 'g')`;
  return sql`(case when strpos(${trimmed}, '@') = 0 then ${trimmed} when ${domain} in ('gmail.com', 'googlemail.com') then ${gmailMailbox} || '@gmail.com' else ${withoutTag} || '@' || ${domain} end)`;
}

export const user_auth_provider = pgTable(
  'user_auth_provider',
  {
    kilo_user_id: text().notNull(),
    provider: text().notNull().$type<AuthProviderId>(),
    provider_account_id: text().notNull(),
    email: text().notNull(),
    avatar_url: text().notNull(),

    display_name: text(),
    hosted_domain: text(),
    uts_import_proof: jsonb(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    primaryKey({ columns: [table.provider, table.provider_account_id] }),
    index('IDX_user_auth_provider_kilo_user_id').on(table.kilo_user_id),
    index('IDX_user_auth_provider_hosted_domain').on(table.hosted_domain),
    index('IDX_user_auth_provider_lower_email')
      .on(sql`lower(${table.email})`)
      .concurrently(),
    index('IDX_user_auth_provider_email_lower_btrim_account')
      .on(sql`lower(btrim(${table.provider_account_id}))`)
      .where(sql`${table.provider} = 'email'`)
      .concurrently(),
  ]
);

export const pending_auth_links = pgTable(
  'pending_auth_links',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    secret_hash: text().notNull(),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    kind: text().notNull().$type<'existing_account' | 'explicit_link'>(),
    provider: text().notNull().$type<AuthProviderId>(),
    provider_account_id: text().notNull(),
    email: text().notNull(),
    avatar_url: text().notNull(),
    display_name: text(),
    hosted_domain: text(),
    uts_import_handoff_id: uuid(),
    email_code_allowed: boolean().notNull(),
    email_code_send_count: integer().default(0).notNull(),
    email_code_challenge_id: uuid(),
    callback_path: text(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    consumed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_pending_auth_links_secret_hash').on(table.secret_hash),
    index('IDX_pending_auth_links_kilo_user_id').on(table.kilo_user_id),
    index('IDX_pending_auth_links_expires_at').on(table.expires_at),
    check(
      'check_pending_auth_links_kind',
      sql`${table.kind} IN ('existing_account', 'explicit_link')`
    ),
  ]
);

export type PendingAuthLink = typeof pending_auth_links.$inferSelect;
export type NewPendingAuthLink = typeof pending_auth_links.$inferInsert;

export type PaymentMethod = typeof payment_methods.$inferSelect;

export const payment_methods = pgTable(
  'payment_methods',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    stripe_fingerprint: text(),
    user_id: text().notNull(),
    stripe_id: text().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
    last4: text(),
    brand: text(),
    address_line1: text(),
    address_line2: text(),
    address_city: text(),
    address_state: text(),
    address_zip: text(),
    address_country: text(),
    name: text(),
    three_d_secure_supported: boolean(),
    funding: text(),
    regulated_status: text(),
    address_line1_check_status: text(),
    postal_code_check_status: text(),
    http_x_forwarded_for: text(),
    http_x_vercel_ip_city: text(),
    http_x_vercel_ip_country: text(),
    http_x_vercel_ip_latitude: real(),
    http_x_vercel_ip_longitude: real(),
    http_x_vercel_ja4_digest: text(),
    eligible_for_free_credits: boolean().default(false).notNull(),
    deleted_at: timestamp({ withTimezone: true, mode: 'string' }),
    stripe_data: jsonb(),
    type: text(),
    organization_id: uuid(),
  },
  table => [
    index('IDX_d7d7fb15569674aaadcfbc0428').on(table.user_id),
    index('IDX_e1feb919d0ab8a36381d5d5138').on(table.stripe_fingerprint),
    unique('UQ_29df1b0403df5792c96bbbfdbe6').on(table.user_id, table.stripe_id),
    index('IDX_payment_methods_organization_id').on(table.organization_id),
    index('IDX_payment_methods_stripe_id').on(table.stripe_id).concurrently(),
  ]
);
export type MicrodollarUsage = typeof microdollar_usage.$inferSelect;
// Storage parameters that Drizzle cannot declare: migration 0384 sets
// `autovacuum_vacuum_insert_scale_factor = 0` and
// `autovacuum_vacuum_insert_threshold = 500000`, so insert-triggered vacuum
// keeps the newest pages all-visible for index-only scans.
// Migration 0436 adds `autovacuum_freeze_min_age = 0`
// and `autovacuum_vacuum_cost_delay = 20` so those vacuums also freeze, in
// throttled steps. `schema.test.ts` asserts them.
export const microdollar_usage = pgTable(
  'microdollar_usage',
  {
    id: uuid()
      .notNull()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey(),
    kilo_user_id: text().notNull(),
    cost: bigint({ mode: 'number' }).notNull(),
    input_tokens: bigint({ mode: 'number' }).notNull(),
    output_tokens: bigint({ mode: 'number' }).notNull(),
    cache_write_tokens: bigint({ mode: 'number' }).notNull(),
    cache_hit_tokens: bigint({ mode: 'number' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    provider: text(),
    model: text(),
    requested_model: text(),
    /**
     * OBSOLETE: OpenRouter's cache discount, only ever known from its generation lookup. Nothing
     * writes it anymore, so it stays null on new rows. It is kept rather than dropped because
     * the externally owned microdollar_usage_with_metadata view depends on it.
     */
    cache_discount: bigint({ mode: 'number' }),
    has_error: boolean().default(false).notNull(),
    organization_id: uuid(),
    inference_provider: text(),
    project_id: text(),
  },
  table => [
    index('idx_created_at').on(table.created_at),
    // Also serves the usage writer's first-usage probe index-only (`created_at` is in the key).
    index('idx_kilo_user_id_created_at2').on(table.kilo_user_id, table.created_at),
    index('idx_microdollar_usage_organization_id')
      .on(table.organization_id)
      .where(isNotNull(table.organization_id)),
    index('idx_microdollar_usage_org_created_at')
      .on(table.organization_id, table.created_at)
      .where(isNotNull(table.organization_id))
      .concurrently(),
  ]
);

// Shadow ledger. See packages/db/AGENTS.md before changing either usage schema. Logical
// references only; group fixed-width columns by alignment on this high-volume append path.
// UTC months and per-leaf vacuum settings live in the migration and usage-partitions.ts.
export const microdollar_usage_v2 = pgTable(
  'microdollar_usage_v2',
  {
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    cost: bigint({ mode: 'number' }).notNull(),
    input_tokens: bigint({ mode: 'number' }).notNull(),
    output_tokens: bigint({ mode: 'number' }).notNull(),
    cache_write_tokens: bigint({ mode: 'number' }).notNull(),
    cache_hit_tokens: bigint({ mode: 'number' }).notNull(),
    market_cost: bigint({ mode: 'number' }),
    non_inference_cost: bigint({ mode: 'number' }),
    session_numeric_id: bigint({ mode: 'number' }),
    parent_session_numeric_id: bigint({ mode: 'number' }),
    machine_numeric_id: bigint({ mode: 'number' }),
    id: uuid().notNull(),
    // Both numeric ids are null for anonymous usage. Organization bots have only an org.
    organization_numeric_id: integer(),
    user_numeric_id: integer(),
    provider_id: integer(),
    model_id: integer(),
    requested_model_id: integer(),
    inference_provider_id: integer(),
    project_id: integer(),
    http_user_agent_id: integer(),
    http_ip_id: integer(),
    vercel_ip_city_id: integer(),
    vercel_ip_country_id: integer(),
    ja4_digest_id: integer(),
    finish_reason_id: integer(),
    latency: real(),
    generation_time: real(),
    editor_name_id: integer(),
    api_kind_id: integer(),
    feature_id: integer(),
    mode_id: integer(),
    auto_model_id: integer(),
    reasoning_setting_id: integer(),
    inference_region_id: integer(),
    system_prompt_kind_id: integer(),
    fresh_pick_model_id: integer(),
    fresh_pick_variant_id: integer(),
    picked_model_id: integer(),
    picked_variant_id: integer(),
    routing_table_version_id: integer(),
    status_code: smallint(),
    fresh_pick_mode: smallint(),
    routing_mode_setting: smallint(),
    routing_mode_source: smallint(),
    routing_mode_override: smallint(),
    task_type: smallint(),
    subtask_type: smallint(),
    context_complexity: smallint(),
    reasoning_complexity: smallint(),
    risk_level: smallint(),
    execution_mode: smallint(),
    routing_outcome: smallint(),
    classification_source: smallint(),
    switch_reason: smallint(),
    has_error: boolean().default(false).notNull(),
    is_byok: boolean(),
    is_user_byok: boolean(),
    streamed: boolean(),
    cancelled: boolean(),
    has_tools: boolean(),
    is_free: boolean(),
    model_switched: boolean(),
    requires_tools: boolean(),
    client_request_id: text(),
  },
  table => [
    primaryKey({ columns: [table.id, table.created_at] }),
    index('IDX_microdollar_usage_v2_created_at').using('brin', table.created_at),
    index('IDX_microdollar_usage_v2_user_created_at')
      .on(table.user_numeric_id, table.created_at)
      .where(isNotNull(table.user_numeric_id)),
    index('IDX_microdollar_usage_v2_org_numeric_created_at')
      .on(table.organization_numeric_id, table.created_at)
      .where(isNotNull(table.organization_numeric_id)),
    index('IDX_microdollar_usage_v2_session')
      .on(table.session_numeric_id)
      .where(isNotNull(table.session_numeric_id)),
  ]
);

// Empty until an operator inserts the checkpoint. The exclusive upper bound covers the
// reset day in full, including demo rows seeded ahead of the wall clock. The cursor is
// inclusive at the start of an interval, exclusive of the last copied tuple thereafter.
export const microdollar_usage_v2_backfill = pgTable(
  'microdollar_usage_v2_backfill',
  {
    singleton: boolean().primaryKey().default(true),
    cursor_at: timestamp({ withTimezone: true, mode: 'string' })
      .notNull()
      .default(sql`'2025-03-01 00:00:00+00'::timestamptz`),
    cursor_id: uuid(),
    end_at: timestamp({ withTimezone: true, mode: 'string' })
      .notNull()
      .default(sql`'2026-12-23 00:00:00+00'::timestamptz`),
    paused: boolean().notNull().default(false),
    scanned: bigint({ mode: 'number' }).notNull().default(0),
    inserted: bigint({ mode: 'number' }).notNull().default(0),
    last_started_at: timestamp({ withTimezone: true, mode: 'string' }),
    batch_rows: integer().notNull().default(500),
    interval_ms: integer().notNull().default(5_000),
  },
  table => [
    check('usage_backfill_singleton', sql`${table.singleton}`),
    check(
      'usage_backfill_range',
      sql`${table.cursor_at} >= '2025-03-01 00:00:00+00' AND ${table.cursor_at} <= ${table.end_at}`
    ),
  ]
);

const sharedUsageRollupColumns = () => ({
  input_tokens: bigint({ mode: 'number' }).notNull(),
  output_tokens: bigint({ mode: 'number' }).notNull(),
  cache_write_tokens: bigint({ mode: 'number' }).notNull(),
  cache_hit_tokens: bigint({ mode: 'number' }).notNull(),
  cost_microdollars: bigint({ mode: 'number' }).notNull(),
  market_cost_microdollars: bigint({ mode: 'number' }).notNull(),
  latency_ms_sum: bigint({ mode: 'number' }).notNull(),
  generation_time_ms_sum: bigint({ mode: 'number' }).notNull(),
  // NULL is usage without an account: anonymous `anon:` usage, or a user missing from
  // `kilocode_users`. User- and organization-scoped reads never match it; global reads count it.
  user_numeric_id: integer(),
  // NULL is personal usage.
  organization_numeric_id: integer(),
  model_id: integer(),
  requested_model_id: integer(),
  auto_model_id: integer(),
  provider_id: integer(),
  inference_provider_id: integer(),
  feature_id: integer(),
  mode_id: integer(),
  project_id: integer(),
  request_count: integer().notNull(),
  error_count: integer().notNull(),
  cancelled_count: integer().notNull(),
  latency_count: integer().notNull(),
  generation_time_count: integer().notNull(),
});

const generalUsageRollupFlagColumns = () => ({
  is_user_byok: boolean().notNull(),
  is_free: boolean().notNull(),
});

const hourlyUsageColumns = () => ({
  hour: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
  ...sharedUsageRollupColumns(),
});

// One row per UTC hour of `microdollar_usage` joined with its metadata, grouped by user,
// organization and the dimensions below. Replaces Snowflake MICRODOLLAR_USAGE_HOURLY. A busy
// hour holds roughly 80k rows, about 40-45M rows a month.
//
// Monthly range partitions on `hour`, named `usage_hourly_YYYY_MM`, are created by the migration
// and kept ahead by the `usage-partition-maintenance` cron; Drizzle cannot express partitioning.
//
// Dimension ids are logical references to `usage_model`, `usage_provider`, `usage_project`,
// `auto_model`, `feature` and `mode`. There are no foreign keys: they would add a lookup to every
// inserted row of a table that is rebuilt hourly, and the lookup rows are never deleted.
//
// No primary key or unique index over the dimensions. The rollup replaces each hour (delete, then
// insert) under an advisory lock instead.
//
// Read "Usage rollups" in `packages/db/AGENTS.md` before changing this table.
export const usage_hourly = pgTable(
  'usage_hourly',
  {
    ...hourlyUsageColumns(),
    ...generalUsageRollupFlagColumns(),
  },
  table => [
    // Each hour's rows are inserted together, so a BRIN index on `hour` stays tight and tiny.
    // It serves rebuild deletes and global reads by time range.
    index('IDX_usage_hourly_hour').using('brin', table.hour),
    index('IDX_usage_hourly_user_numeric_id_hour').on(table.user_numeric_id, table.hour),
    index('IDX_usage_hourly_organization_numeric_id_hour')
      .on(table.organization_numeric_id, table.hour)
      .where(sql`${table.organization_numeric_id} IS NOT NULL`),
  ]
);

export type UsageHourly = typeof usage_hourly.$inferSelect;

// One row per UTC hour built into `usage_hourly`, including hours with no usage, so readers can
// tell a complete hour from one that was never built.
export const usage_hourly_hours = pgTable('usage_hourly_hours', {
  hour: timestamp({ withTimezone: true, mode: 'string' }).primaryKey(),
  rows: integer().notNull(),
  built_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
});

// Independent inserts keep billing transactions from contending on a shared hour.
// A successful build deletes only the signals it claimed before scanning.
export const usage_hourly_late_arrivals = pgTable(
  'usage_hourly_late_arrivals',
  {
    hour: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    claim_id: uuid(),
  },
  table => [index('IDX_usage_hourly_late_arrivals_hour').on(table.hour)]
);

// Auto-routing usage with task labels, which have their own grain and rebuild lifecycle.
export const auto_routing_usage_hourly = pgTable(
  'auto_routing_usage_hourly',
  {
    ...hourlyUsageColumns(),
    task_type: smallint(),
    subtask_type: smallint(),
    // Confirmed built-in or routed Org Auto answers billed to the caller at a positive cost (no
    // custom pool, fallback, BYOK, free or classifier usage and no zero-output error), and their
    // billed cost. Hours built before build version 2 hold 0.
    auto_answer_count: integer().notNull().default(0),
    auto_answer_cost_microdollars: bigint({ mode: 'number' }).notNull().default(0),
  },
  table => [
    index('IDX_auto_routing_usage_hourly_hour').using('brin', table.hour),
    index('IDX_auto_routing_usage_hourly_hour_btree').using('btree', table.hour).concurrently(),
    index('IDX_auto_routing_usage_hourly_user_hour').on(table.user_numeric_id, table.hour),
    index('IDX_auto_routing_usage_hourly_org_hour')
      .on(table.organization_numeric_id, table.hour)
      .where(sql`${table.organization_numeric_id} IS NOT NULL`),
  ]
);

export const auto_routing_usage_hourly_hours = pgTable('auto_routing_usage_hourly_hours', {
  hour: timestamp({ withTimezone: true, mode: 'string' }).primaryKey(),
  rows: integer().notNull(),
  built_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  // The general generation compared with this routing build, if one existed.
  general_usage_built_at: timestamp({ withTimezone: true, mode: 'string' }),
  general_usage_matches: boolean().notNull().default(false),
  // The writer's build version. Hours built before versioning carry 1. Each report reads only
  // hours at or above the minimum version it needs.
  build_version: integer().notNull().default(1),
});

// Persisted codes: append values; never renumber or reuse a retired code.
export const MANUAL_REQUEST_LABEL_STEP_KIND_CODES = { first_step: 1, tool_follow_up: 2 } as const;
export const MANUAL_REQUEST_LABEL_STATUS_CODES = { claimed: 1, labelled: 2, failed: 3 } as const;

const requestClaim = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

const LABELLED_STATUS = sql.raw(String(MANUAL_REQUEST_LABEL_STATUS_CODES.labelled));

function codeList(codes: Record<string, number>) {
  return sql.raw(Object.values(codes).join(', '));
}

// Monthly UTC ranges bootstrapped by the migration and extended by usage-partition-maintenance.
// The key only prevents duplicate claims at the same instant. Across timestamps the writer must
// serialize on the claim and look up an existing label before inserting, including failed claims.
// User, session and model ids are logical references as in enkrypt_usage_v2.
export const manual_request_labels = pgTable(
  'manual_request_labels',
  {
    // An HMAC over the user, session and request anchor, so it is unique across users.
    request_claim: requestClaim().notNull(),
    user_numeric_id: integer().notNull(),
    // Null when the request's session id is empty after the `usage_session` length cap.
    session_numeric_id: bigint({ mode: 'number' }),
    step_kind: smallint().notNull(),
    first_usage_id: uuid().notNull(),
    // UUIDv7 mint time of first_usage_id, independent of insertion or classification time.
    created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    task_type: smallint(),
    subtask_type: smallint(),
    context_complexity: smallint(),
    reasoning_complexity: smallint(),
    risk_level: smallint(),
    execution_mode: smallint(),
    requires_tools: boolean(),
    confidence: real(),
    requested_model_id: integer().notNull(),
    classifier_model_id: integer(),
    status: smallint().notNull(),
    labelled_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [
    primaryKey({ columns: [table.request_claim, table.created_at] }),
    index('IDX_manual_request_labels_user_numeric_id').on(table.user_numeric_id),
    check(
      'manual_request_labels_time_check',
      matchesUsageIdTimeSql(table.first_usage_id, table.created_at)
    ),
    check('manual_request_labels_claim_check', sql`octet_length(${table.request_claim}) = 32`),
    check(
      'manual_request_labels_step_kind_check',
      sql`${table.step_kind} IN (${codeList(MANUAL_REQUEST_LABEL_STEP_KIND_CODES)})`
    ),
    // Labelled exactly when the label is set: any other status has no task type or label time.
    check(
      'manual_request_labels_status_check',
      sql`${table.status} IN (${codeList(MANUAL_REQUEST_LABEL_STATUS_CODES)})
        AND ((${table.status} = ${LABELLED_STATUS} AND ${table.labelled_at} IS NOT NULL AND ${table.task_type} IS NOT NULL)
          OR (${table.status} <> ${LABELLED_STATUS} AND ${table.labelled_at} IS NULL AND ${table.task_type} IS NULL))`
    ),
  ]
);

// One row per gateway attempt. The time check makes usage_id unique even across partitions.
export const manual_request_label_attempts = pgTable(
  'manual_request_label_attempts',
  {
    usage_id: uuid().notNull(),
    // UUIDv7 mint time of usage_id, which can be in a different month from the label.
    created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    // The writer copies the winning label's key. No FK: a missing label month means unknown,
    // never a new match to a later label with the same claim.
    label_created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    user_numeric_id: integer().notNull(),
    request_claim: requestClaim().notNull(),
  },
  table => [
    primaryKey({ columns: [table.usage_id, table.created_at] }),
    index('IDX_manual_request_label_attempts_user_numeric_id').on(table.user_numeric_id),
    check(
      'manual_request_label_attempts_time_check',
      matchesUsageIdTimeSql(table.usage_id, table.created_at)
    ),
    check(
      'manual_request_label_attempts_claim_check',
      sql`octet_length(${table.request_claim}) = 32`
    ),
  ]
);

// `usage_hourly` summed per UTC day, with the same dimensions and measures. Built from
// `usage_hourly` once all 24 hours of a day are recorded in `usage_hourly_hours`, and rebuilt
// when one of those hours is rebuilt later. A busy day holds roughly 120k rows, about a third of
// its hourly rows, since most users use a model and feature in more than one hour of a day.
// Weekly and monthly reads that start on a UTC day boundary can sum this instead of `usage_hourly`.
//
// Monthly range partitions on `day`, named `usage_daily_YYYY_MM`, are created by the migration
// and kept ahead by the `usage-partition-maintenance` cron; Drizzle cannot express partitioning.
//
// Dimension ids are the same logical references as in `usage_hourly`, without foreign keys. No
// primary key or unique index over the dimensions: the rollup replaces each day (delete, then
// insert) under an advisory lock instead.
export const usage_daily = pgTable(
  'usage_daily',
  {
    day: date({ mode: 'string' }).notNull(),
    ...sharedUsageRollupColumns(),
    ...generalUsageRollupFlagColumns(),
  },
  table => [
    // Each day's rows are inserted together, so a BRIN index on `day` stays tight and tiny.
    index('IDX_usage_daily_day').using('brin', table.day),
    index('IDX_usage_daily_user_numeric_id_day').on(table.user_numeric_id, table.day),
    index('IDX_usage_daily_organization_numeric_id_day')
      .on(table.organization_numeric_id, table.day)
      .where(sql`${table.organization_numeric_id} IS NOT NULL`),
  ]
);

export type UsageDaily = typeof usage_daily.$inferSelect;

// One row per UTC day built into `usage_daily`, including days with no usage, so readers can
// tell a complete day from one that was never built.
export const usage_daily_days = pgTable('usage_daily_days', {
  day: date({ mode: 'string' }).primaryKey(),
  rows: integer().notNull(),
  // The latest `usage_hourly_hours.built_at` of the day's hours the build read. A day is rebuilt
  // once one of its hours has a later `built_at`, that is, once the hour was rebuilt.
  hours_built_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
  built_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
});

// `usage_daily` without its user, organization and other dimensions the public leaderboards do not
// read, which leaves about 3,500 rows a day instead of 80,000. The daily rollup replaces a day here
// in the transaction that builds the day in `usage_daily`, so there is one row per dimension
// combination. Dimension ids are logical references, as in `usage_hourly`.
export const leaderboard_usage_daily = pgTable(
  'leaderboard_usage_daily',
  {
    day: date({ mode: 'string' }).notNull(),
    input_tokens: bigint({ mode: 'number' }).notNull(),
    output_tokens: bigint({ mode: 'number' }).notNull(),
    cache_hit_tokens: bigint({ mode: 'number' }).notNull(),
    cost_microdollars: bigint({ mode: 'number' }).notNull(),
    request_count: integer().notNull(),
    error_count: integer().notNull(),
    model_id: integer(),
    requested_model_id: integer(),
    provider_id: integer(),
    inference_provider_id: integer(),
    mode_id: integer(),
    is_user_byok: boolean().notNull(),
  },
  table => [index('IDX_leaderboard_usage_daily_day').on(table.day)]
);

// One row per UTC day built into `leaderboard_usage_daily`, including days with no usage.
export const leaderboard_usage_daily_days = pgTable('leaderboard_usage_daily_days', {
  day: date({ mode: 'string' }).primaryKey(),
  // The `usage_daily_days.built_at` of the build the day was summed from. The daily rollup builds
  // the day again when they differ.
  daily_built_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
});

// Storage parameters that Drizzle cannot declare: migration 0436 sets an
// insert-triggered vacuum every 500000 rows, `autovacuum_freeze_min_age = 0`,
// and `autovacuum_vacuum_cost_delay = 20`, so rows are frozen in small,
// throttled steps instead of one aggressive vacuum that outruns the read
// replicas. `schema.test.ts` asserts them.
export const microdollar_usage_metadata = pgTable(
  'microdollar_usage_metadata',
  {
    fresh_pick_mode: smallint(),
    routing_mode_setting: smallint(),
    routing_mode_source: smallint(),
    routing_mode_override: smallint(),
    fresh_pick_model_id: integer(),
    fresh_pick_variant_id: integer(),
    routing_candidates: jsonb().$type<RoutingCandidate[]>(),
    routing_candidate_count: integer(),
    task_type: smallint(),
    subtask_type: smallint(),
    context_complexity: smallint(),
    reasoning_complexity: smallint(),
    risk_level: smallint(),
    execution_mode: smallint(),
    routing_outcome: smallint(),
    classification_source: smallint(),
    switch_reason: smallint(),
    model_switched: boolean(),
    requires_tools: boolean(),
    picked_model_id: integer(),
    picked_variant_id: integer(),
    routing_table_version_id: integer(),
    parent_session_id: text(),

    id: uuid().notNull().primaryKey(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }),
    http_user_agent_id: integer(),
    http_ip_id: integer(),
    vercel_ip_city_id: integer(),
    vercel_ip_country_id: integer(),
    ja4_digest_id: integer(),
    status_code: smallint(),
    finish_reason_id: integer(),
    latency: real(),
    generation_time: real(),
    is_byok: boolean(),
    is_user_byok: boolean(),
    streamed: boolean(),
    cancelled: boolean(),
    editor_name_id: integer(),
    api_kind_id: integer(),
    has_tools: boolean(),
    machine_id: text(),
    feature_id: integer(),
    session_id: text(),
    client_request_id: text(),
    mode_id: integer(),
    auto_model_id: integer(),
    reasoning_setting_id: integer(),
    inference_region_id: integer(),
    market_cost: bigint({ mode: 'number' }),
    // Microdollars charged on top of BYOK inference, such as server tools, plugins
    // and PDF parsing, excluding OpenRouter's BYOK fee. Null when not reported separately.
    non_inference_cost: bigint({ mode: 'number' }),
    is_free: boolean(),
    system_prompt_kind_id: integer(),
  },
  table => [
    index('idx_microdollar_usage_metadata_created_at').on(table.created_at),
    index('idx_microdollar_usage_metadata_session_id')
      .using('btree', table.session_id)
      .where(isNotNull(table.session_id)),
  ]
);

/**
 * The request and response bodies are stored in R2 under a key derived from `created_at` and `id`;
 * see `apiRequestLogBlobKey`.
 */
export const api_request_log_2 = pgTable(
  'api_request_log_2',
  {
    /** The `microdollar_usage` id of the request. */
    id: uuid().notNull().primaryKey(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    generation_id: text(),
    kilo_user_id: text().notNull(),
    organization_id: text(),
    session_id: text(),
    requested_model: text().notNull(),
  },
  table => [
    index('idx_api_request_log_2_created_at').on(table.created_at),
    index('idx_api_request_log_2_created_at_id').on(table.created_at, table.id).concurrently(),
    index('idx_api_request_log_2_generation_id')
      .on(table.generation_id)
      .where(isNotNull(table.generation_id)),
    index('idx_api_request_log_2_session_id')
      .on(table.session_id)
      .where(isNotNull(table.session_id)),
    index('idx_api_request_log_2_kilo_user_id_created_at').on(table.kilo_user_id, table.created_at),
    index('idx_api_request_log_2_organization_id_created_at')
      .on(table.organization_id, table.created_at)
      .where(isNotNull(table.organization_id)),
  ]
);

export type ApiRequestLog2 = typeof api_request_log_2.$inferSelect;

export const http_user_agent = pgTable(
  'http_user_agent',
  {
    http_user_agent_id: serial().notNull().primaryKey(),
    http_user_agent: text().notNull(),
  },
  table => [
    uniqueIndex('UQ_http_user_agent').on(table.http_user_agent), // TODO include columns in migration!
  ]
);

export const http_ip = pgTable(
  'http_ip',
  {
    http_ip_id: serial().notNull().primaryKey(),
    http_ip: text().notNull(),
  },
  table => [
    uniqueIndex('UQ_http_ip').on(table.http_ip), // TODO include columns in migration!
  ]
);

export const anonymous_safety_identifiers = pgTable(
  'anonymous_safety_identifiers',
  {
    http_ip_id: integer()
      .primaryKey()
      .references(() => http_ip.http_ip_id, { onDelete: 'cascade' }),
    openrouter_upstream_safety_identifier: text().notNull(),
    openrouter_downstream_safety_identifier: text().notNull(),
    vercel_downstream_safety_identifier: text().notNull(),
  },
  table => [
    uniqueIndex('UQ_anon_openrouter_upstream').on(table.openrouter_upstream_safety_identifier),
    uniqueIndex('UQ_anon_openrouter_downstream').on(table.openrouter_downstream_safety_identifier),
    uniqueIndex('UQ_anon_vercel_downstream').on(table.vercel_downstream_safety_identifier),
  ]
);

export const vercel_ip_country = pgTable(
  'vercel_ip_country',
  {
    vercel_ip_country_id: serial().notNull().primaryKey(),
    vercel_ip_country: text().notNull(),
  },
  table => [
    uniqueIndex('UQ_vercel_ip_country').on(table.vercel_ip_country), // TODO include columns in migration!
  ]
);
export const vercel_ip_city = pgTable(
  'vercel_ip_city',
  {
    vercel_ip_city_id: serial().notNull().primaryKey(),
    vercel_ip_city: text().notNull(),
  },
  table => [
    uniqueIndex('UQ_vercel_ip_city').on(table.vercel_ip_city), // TODO include columns in migration!
  ]
);
export const ja4_digest = pgTable(
  'ja4_digest',
  {
    ja4_digest_id: serial().notNull().primaryKey(),
    ja4_digest: text().notNull(),
  },
  table => [
    uniqueIndex('UQ_ja4_digest').on(table.ja4_digest), // TODO include columns in migration!
  ]
);

export const finish_reason = pgTable(
  'finish_reason',
  {
    finish_reason_id: serial().notNull().primaryKey(),
    finish_reason: text().notNull(),
  },
  table => [uniqueIndex('UQ_finish_reason').on(table.finish_reason)]
);

/** The client guessed from the system prompt, such as `kilo` or `codex`; see `classifySystemPrompt`. */
export const system_prompt_kind = pgTable(
  'system_prompt_kind',
  {
    system_prompt_kind_id: serial().notNull().primaryKey(),
    system_prompt_kind: text().notNull(),
  },
  table => [uniqueIndex('UQ_system_prompt_kind').on(table.system_prompt_kind)]
);

export const editor_name = pgTable(
  'editor_name',
  {
    editor_name_id: serial().notNull().primaryKey(),
    editor_name: text().notNull(),
  },
  table => [uniqueIndex('UQ_editor_name').on(table.editor_name)]
);

export const api_kind = pgTable(
  'api_kind',
  {
    api_kind_id: serial().notNull().primaryKey(),
    api_kind: text().notNull().$type<GatewayApiKind>(),
  },
  table => [uniqueIndex('UQ_api_kind').on(table.api_kind)]
);

export const feature = pgTable(
  'feature',
  {
    feature_id: serial().notNull().primaryKey(),
    feature: text().notNull(),
  },
  table => [uniqueIndex('UQ_feature').on(table.feature)]
);

export const mode = pgTable(
  'mode',
  {
    mode_id: serial().notNull().primaryKey(),
    mode: text().notNull(),
  },
  table => [uniqueIndex('UQ_mode').on(table.mode)]
);

export const auto_model = pgTable(
  'auto_model',
  {
    auto_model_id: serial().notNull().primaryKey(),
    auto_model: text().notNull(),
  },
  table => [uniqueIndex('UQ_auto_model').on(table.auto_model)]
);

// Dictionaries for `usage_hourly`. The rollup truncates values to 256 characters before inserting
// them, so the unique index entry cannot outgrow a B-tree page.
export const usage_model = pgTable(
  'usage_model',
  {
    usage_model_id: serial().notNull().primaryKey(),
    usage_model: text().notNull(),
  },
  table => [uniqueIndex('UQ_usage_model').on(table.usage_model)]
);

export const usage_provider = pgTable(
  'usage_provider',
  {
    usage_provider_id: serial().notNull().primaryKey(),
    usage_provider: text().notNull(),
  },
  table => [uniqueIndex('UQ_usage_provider').on(table.usage_provider)]
);

export const usage_project = pgTable(
  'usage_project',
  {
    usage_project_id: serial().notNull().primaryKey(),
    usage_project: text().notNull(),
  },
  table => [uniqueIndex('UQ_usage_project').on(table.usage_project)]
);

// Session ids, such as `x-kilocode-taskid`, as compact numbers. Unlike the dictionaries above it
// grows with every session, so its id is a bigint.
export const usage_session = pgTable(
  'usage_session',
  {
    session_numeric_id: bigserial({ mode: 'number' }).notNull().primaryKey(),
    session_id: text().notNull(),
  },
  table => [uniqueIndex('UQ_usage_session').on(table.session_id)]
);

// Machine ids are client-supplied and can rotate independently of account growth. Keep the
// same headroom as sessions so a wider key never requires rewriting the usage partitions.
export const usage_machine = pgTable(
  'usage_machine',
  {
    machine_numeric_id: bigserial({ mode: 'number' }).notNull().primaryKey(),
    machine_id: text().notNull(),
  },
  table => [uniqueIndex('UQ_usage_machine').on(table.machine_id)]
);

// Routing identities stay distinct from request tiers and rollup dictionaries.
export const routing_model = pgTable(
  'routing_model',
  {
    routing_model_id: serial().notNull().primaryKey(),
    routing_model: text().notNull(),
  },
  table => [uniqueIndex('UQ_routing_model').on(table.routing_model)]
);

export const routing_variant = pgTable(
  'routing_variant',
  {
    routing_variant_id: serial().notNull().primaryKey(),
    routing_variant: text().notNull(),
  },
  table => [uniqueIndex('UQ_routing_variant').on(table.routing_variant)]
);

export const routing_table_version = pgTable(
  'routing_table_version',
  {
    routing_table_version_id: serial().notNull().primaryKey(),
    routing_table_version: text().notNull(),
  },
  table => [uniqueIndex('UQ_routing_table_version').on(table.routing_table_version)]
);

export const reasoning_setting = pgTable(
  'reasoning_setting',
  {
    reasoning_setting_id: serial().notNull().primaryKey(),
    reasoning_setting: text().notNull(),
  },
  table => [uniqueIndex('UQ_reasoning_setting').on(table.reasoning_setting)]
);

export const inference_region = pgTable(
  'inference_region',
  {
    inference_region_id: serial().notNull().primaryKey(),
    inference_region: text().notNull(),
  },
  table => [uniqueIndex('UQ_inference_region').on(table.inference_region)]
);

// The externally owned reporting view has a fixed lower bound. Preserve its projection and
// time window in fresh databases without replacing the existing view or changing its grants.
export const microdollar_usage_with_metadata = pgView('microdollar_usage_with_metadata', {
  id: uuid().notNull(),
  kilo_user_id: text().notNull(),
  cost: bigint({ mode: 'number' }).notNull(),
  input_tokens: bigint({ mode: 'number' }).notNull(),
  output_tokens: bigint({ mode: 'number' }).notNull(),
  cache_write_tokens: bigint({ mode: 'number' }).notNull(),
  cache_hit_tokens: bigint({ mode: 'number' }).notNull(),
  created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
  provider: text(),
  model: text(),
  cache_discount: bigint({ mode: 'number' }),
  has_error: boolean().notNull(),
  organization_id: uuid(),
  inference_provider: text(),
  project_id: text(),
  requested_model: text(),
  vercel_ip_country_id: integer(),
  latency: real(),
  generation_time: real(),
  is_byok: boolean(),
  is_user_byok: boolean(),
  is_free: boolean(),
  cancelled: boolean(),
  feature_id: integer(),
  session_id: text(),
  mode_id: integer(),
  auto_model_id: integer(),
  machine_id: text(),
  market_cost: bigint({ mode: 'number' }),
  http_ip_id: integer(),
  finish_reason_id: integer(),
}).as(sql`
  SELECT
    u.id, u.kilo_user_id, u.cost, u.input_tokens, u.output_tokens,
    u.cache_write_tokens, u.cache_hit_tokens, u.created_at, u.provider, u.model,
    u.cache_discount, u.has_error, u.organization_id, u.inference_provider,
    u.project_id, u.requested_model,
    m.vercel_ip_country_id, m.latency, m.generation_time, m.is_byok, m.is_user_byok,
    m.is_free, m.cancelled, m.feature_id, m.session_id, m.mode_id, m.auto_model_id,
    m.machine_id, m.market_cost, m.http_ip_id, m.finish_reason_id
  FROM public.microdollar_usage u
  LEFT JOIN public.microdollar_usage_metadata m ON u.id = m.id
  WHERE u.created_at >= TIMESTAMPTZ '2026-09-03 16:00:00+00'
    AND u.created_at < CURRENT_TIMESTAMP
`);

export const microdollar_usage_view = pgView('microdollar_usage_view', {
  id: uuid().notNull(),
  kilo_user_id: text().notNull(),
  cost: bigint({ mode: 'number' }).notNull(),
  input_tokens: bigint({ mode: 'number' }).notNull(),
  output_tokens: bigint({ mode: 'number' }).notNull(),
  cache_write_tokens: bigint({ mode: 'number' }).notNull(),
  cache_hit_tokens: bigint({ mode: 'number' }).notNull(),
  created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
  http_x_forwarded_for: text(),
  http_x_vercel_ip_city: text(),
  http_x_vercel_ip_country: text(),
  http_x_vercel_ja4_digest: text(),
  provider: text(),
  model: text(),
  requested_model: text(),
  http_user_agent: text(),
  /** OBSOLETE: null on new rows; see `microdollar_usage.cache_discount`. */
  cache_discount: bigint({ mode: 'number' }),
  has_error: boolean().notNull(),
  organization_id: uuid(),
  inference_provider: text(),
  project_id: text(),
  status_code: smallint(),
  finish_reason: text(),
  latency: real(),
  generation_time: real(),
  is_byok: boolean(),
  is_user_byok: boolean(),
  streamed: boolean(),
  cancelled: boolean(),
  editor_name: text(),
  api_kind: text().$type<GatewayApiKind>(),
  has_tools: boolean(),
  machine_id: text(),
  feature: text(),
  session_id: text(),
  mode: text(),
  auto_model: text(),
  reasoning_setting: text(),
  market_cost: bigint({ mode: 'number' }),
  non_inference_cost: bigint({ mode: 'number' }),
  is_free: boolean(),
  system_prompt_kind: text(),
}).as(sql`
  SELECT
    mu.id,
    mu.kilo_user_id,
    mu.cost,
    mu.input_tokens,
    mu.output_tokens,
    mu.cache_write_tokens,
    mu.cache_hit_tokens,
    mu.created_at,
    ip.http_ip AS http_x_forwarded_for,
    city.vercel_ip_city AS http_x_vercel_ip_city,
    country.vercel_ip_country AS http_x_vercel_ip_country,
    ja4.ja4_digest AS http_x_vercel_ja4_digest,
    mu.provider,
    mu.model,
    mu.requested_model,
    ua.http_user_agent,
    mu.cache_discount,
    mu.has_error,
    mu.organization_id,
    mu.inference_provider,
    mu.project_id,
    meta.status_code,
    frfr.finish_reason,
    meta.latency,
    meta.generation_time,
    meta.is_byok,
    meta.is_user_byok,
    meta.streamed,
    meta.cancelled,
    edit.editor_name,
    ak.api_kind,
    meta.has_tools,
    meta.machine_id,
    feat.feature,
    meta.session_id,
    md.mode,
    am.auto_model,
    rs.reasoning_setting,
    meta.market_cost,
    meta.non_inference_cost,
    meta.is_free,
    spk.system_prompt_kind
  FROM ${microdollar_usage} mu
  LEFT JOIN ${microdollar_usage_metadata} meta ON mu.id = meta.id
  LEFT JOIN ${http_ip} ip ON meta.http_ip_id = ip.http_ip_id
  LEFT JOIN ${vercel_ip_city} city ON meta.vercel_ip_city_id = city.vercel_ip_city_id
  LEFT JOIN ${vercel_ip_country} country ON meta.vercel_ip_country_id = country.vercel_ip_country_id
  LEFT JOIN ${ja4_digest} ja4 ON meta.ja4_digest_id = ja4.ja4_digest_id
  LEFT JOIN ${http_user_agent} ua ON meta.http_user_agent_id = ua.http_user_agent_id
  LEFT JOIN ${finish_reason} frfr ON meta.finish_reason_id = frfr.finish_reason_id
  LEFT JOIN ${editor_name} edit ON meta.editor_name_id = edit.editor_name_id
  LEFT JOIN ${api_kind} ak ON meta.api_kind_id = ak.api_kind_id
  LEFT JOIN ${feature} feat ON meta.feature_id = feat.feature_id
  LEFT JOIN ${mode} md ON meta.mode_id = md.mode_id
  LEFT JOIN ${auto_model} am ON meta.auto_model_id = am.auto_model_id
  LEFT JOIN ${reasoning_setting} rs ON meta.reasoning_setting_id = rs.reasoning_setting_id
  LEFT JOIN ${system_prompt_kind} spk ON meta.system_prompt_kind_id = spk.system_prompt_kind_id
`);

export type MicrodollarUsageView = typeof microdollar_usage_view.$inferSelect;

export const custom_llm2 = pgTable('custom_llm2', {
  public_id: text().notNull().primaryKey(),
  definition: jsonb().notNull().$type<CustomLlmDefinition>(),
  encrypted_api_key: jsonb().$type<CustomLlmCredentialsEnvelope>(),
});

export type CustomLlm2 = typeof custom_llm2.$inferSelect;
export type NewCustomLlm2 = typeof custom_llm2.$inferInsert;

/**
 * A user's opt-in to the data terms of a public custom LLM that sets `public.require_data_consent`.
 * Prompts reach the upstream without identifying the user, so a consent cannot be withdrawn.
 */
export const custom_llm_data_consents = pgTable(
  'custom_llm_data_consents',
  {
    user_numeric_id: integer()
      .notNull()
      .references(() => kilocode_users.user_numeric_id, { onDelete: 'cascade' }),
    model_id: text()
      .notNull()
      .references(() => custom_llm2.public_id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    primaryKey({ columns: [table.user_numeric_id, table.model_id] }),
    index('IDX_custom_llm_data_consents_model_id').on(table.model_id),
  ]
);

export type CustomLlmDataConsent = typeof custom_llm_data_consents.$inferSelect;

export const user_admin_notes = pgTable(
  'user_admin_notes',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    kilo_user_id: text().notNull(),
    note_content: text().notNull(),
    admin_kilo_user_id: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('IDX_34517df0b385234babc38fe81b').on(table.admin_kilo_user_id),
    index('IDX_ccbde98c4c14046daa5682ec4f').on(table.kilo_user_id),
    index('IDX_d0270eb24ef6442d65a0b7853c').on(table.created_at),
  ]
);
export type UserAdminNote = typeof user_admin_notes.$inferSelect;

export const user_feedback = pgTable(
  'user_feedback',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    kilo_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    feedback_text: text().notNull(),
    feedback_for: text().notNull().default(FeedbackFor.Unknown),
    feedback_batch: text(),
    source: text().notNull().default(FeedbackSource.Unknown),
    context_json: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('IDX_user_feedback_created_at').on(table.created_at),
    index('IDX_user_feedback_kilo_user_id').on(table.kilo_user_id),
    index('IDX_user_feedback_feedback_for').on(table.feedback_for),
    index('IDX_user_feedback_feedback_batch').on(table.feedback_batch),
    index('IDX_user_feedback_source').on(table.source),
  ]
);

export type UserFeedback = typeof user_feedback.$inferSelect;
export type NewUserFeedback = typeof user_feedback.$inferInsert;

export const stytch_fingerprints = pgTable(
  'stytch_fingerprints',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    kilo_user_id: text().notNull(),
    visitor_fingerprint: text().notNull(),
    browser_fingerprint: text().notNull(),
    browser_id: text(),
    hardware_fingerprint: text().notNull(),
    network_fingerprint: text().notNull(),
    visitor_id: text(),
    verdict_action: text().notNull(),
    detected_device_type: text().notNull(),
    is_authentic_device: boolean().notNull(),
    reasons: text().array().default(['']).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    status_code: integer().notNull(),
    fingerprint_data: jsonb().notNull(),
    kilo_free_tier_allowed: boolean().default(false).notNull(),
    http_x_forwarded_for: text(),
    http_x_vercel_ip_city: text(),
    http_x_vercel_ip_country: text(),
    http_x_vercel_ip_latitude: real(),
    http_x_vercel_ip_longitude: real(),
    http_x_vercel_ja4_digest: text(),
    http_user_agent: text(),
  },
  table => [
    index('idx_hardware_fingerprint').on(table.hardware_fingerprint),
    index('idx_kilo_user_id').on(table.kilo_user_id),
    index('idx_stytch_fingerprints_reasons_gin').using('gin', table.reasons),
    index('idx_verdict_action').on(table.verdict_action),
    index('idx_visitor_fingerprint').on(table.visitor_fingerprint),
    index('idx_browser_fingerprint').on(table.browser_fingerprint).concurrently(),
    index('idx_network_fingerprint').on(table.network_fingerprint).concurrently(),
    index('idx_stytch_fingerprints_visitor_fingerprint_kilo_user_id')
      .on(table.visitor_fingerprint, table.kilo_user_id)
      .concurrently(),
  ]
);

export type StytchFingerprint = typeof stytch_fingerprints.$inferSelect;

export const referral_codes = pgTable(
  'referral_codes',
  {
    id: uuid()
      .primaryKey()
      .default(sql`gen_random_uuid()`)
      .notNull(),
    kilo_user_id: text().notNull(),
    code: text().notNull(),
    max_redemptions: integer().default(10).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_referral_codes_kilo_user_id').on(table.kilo_user_id),
    index('IDX_referral_codes_code').on(table.code),
  ]
);

export const referral_code_usages = pgTable(
  'referral_code_usages',
  {
    id: uuid()
      .primaryKey()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .notNull(),
    referring_kilo_user_id: text().notNull(),
    redeeming_kilo_user_id: text().notNull(),
    code: text().notNull(),
    amount_usd: bigint({ mode: 'number' }),
    paid_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    index('IDX_referral_code_usages_redeeming_kilo_user_id').on(table.redeeming_kilo_user_id),
    index('IDX_referral_code_usages_referring_created_id')
      .on(table.referring_kilo_user_id, table.created_at, table.id)
      .concurrently(),
    unique('UQ_referral_code_usages_redeeming_user_id_code').on(
      table.redeeming_kilo_user_id,
      table.referring_kilo_user_id
    ),
  ]
);

// any table with a primary key will not support incremental syncing to posthog so just add it even
// if a natural key makes more sense
const idPrimaryKeyColumn = uuid()
  .default(sql`pg_catalog.gen_random_uuid()`)
  .primaryKey()
  .notNull();

export const organizations_organization_numeric_id_seq = pgSequence(
  'organizations_organization_numeric_id_seq',
  { maxValue: 2147483647 }
);

export const organizations = pgTable(
  'organizations',
  {
    id: idPrimaryKeyColumn,
    name: text().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
    microdollars_used: bigint({ mode: 'number' })
      .default(sql`'0'`)
      .notNull(),
    // Deprecated: balance is now computed as total_microdollars_acquired - microdollars_used.
    // Kept in sync for rollback safety; will be removed in a future migration.
    microdollars_balance: bigint({ mode: 'number' })
      .default(sql`'0'`)
      .notNull(),
    total_microdollars_acquired: bigint({ mode: 'number' })
      .default(sql`'0'`)
      .notNull(),
    next_credit_expiration_at: timestamp({
      withTimezone: true,
      mode: 'string',
    }),
    stripe_customer_id: text(),
    auto_top_up_enabled: boolean().default(false).notNull(),
    settings: jsonb().default({}).$type<OrganizationSettings>().notNull(),
    seat_count: integer().default(0).notNull(),
    require_seats: boolean().default(true).notNull(),
    created_by_kilo_user_id: text(),
    deleted_at: timestamp({ withTimezone: true, mode: 'string' }),
    sso_domain: text(),
    parent_organization_id: uuid().references((): AnyPgColumn => organizations.id, {
      onDelete: 'restrict',
    }),
    plan: text().$type<OrganizationPlan>().notNull().default('teams'),
    free_trial_end_at: timestamp({ withTimezone: true, mode: 'string' }),
    company_domain: text(),
    // WorkOS Directory Sync bindings. `directory_group_id` is the primary binding;
    // `directory_idp_id` is the identity-provider group ID, which survives a directory
    // disconnect/reconnect that mints a new `directory_group_id`.
    directory_id: text(),
    directory_group_id: text(),
    directory_idp_id: text(),
    /**
     * When directory sync adopted this pre-existing organization, or an
     * administrator bound it, rather than directory sync creating it. A
     * disconnect or group deletion releases the bindings of a marked
     * organization instead of soft-deleting it, because the organization and
     * its records predate the directory.
     */
    directory_adopted_at: timestamp({ withTimezone: true, mode: 'string' }),
    // Identifier for this organization in the customer's own system.
    external_org_id: text(),
    /**
     * Anthropic `uprof_…` user profile that attributes this organization's Claude
     * traffic. A sub-organization shares its parent's profile.
     */
    anthropic_user_profile_id: text(),
    /**
     * Compact integer surrogate for `id`, intended to eventually replace the uuid
     * `organization_id` column in `microdollar_usage`. Assigned by the column default.
     */
    organization_numeric_id: integer()
      .notNull()
      .default(sql`nextval('organizations_organization_numeric_id_seq')`),
  },
  table => [
    uniqueIndex('UQ_organizations_organization_numeric_id')
      .on(table.organization_numeric_id)
      .concurrently(),
    index('IDX_organizations_anthropic_user_profile_id')
      .on(table.anthropic_user_profile_id)
      .where(sql`${table.anthropic_user_profile_id} IS NOT NULL`)
      .concurrently(),
    check('organizations_name_not_empty_check', sql`length(trim(${table.name})) > 0`),
    check(
      'organizations_not_parented_by_self_check',
      sql`${table.parent_organization_id} IS NULL OR ${table.parent_organization_id} <> ${table.id}`
    ),
    index('IDX_organizations_sso_domain').on(table.sso_domain),
    index('IDX_organizations_live_normalized_sso_domain')
      .on(sql`lower(${table.sso_domain})`)
      .where(sql`${table.deleted_at} IS NULL AND ${table.sso_domain} IS NOT NULL`)
      .concurrently(),
    index('IDX_organizations_parent_organization_id').on(table.parent_organization_id),
    index('IDX_organizations_next_credit_expiration_at')
      .on(table.next_credit_expiration_at)
      .where(sql`${table.next_credit_expiration_at} IS NOT NULL`)
      .concurrently(),
    index('IDX_organizations_next_credit_expiration_at_id')
      .on(table.next_credit_expiration_at, table.id)
      .where(sql`${table.next_credit_expiration_at} IS NOT NULL`)
      .concurrently(),
    uniqueIndex('UQ_organizations_live_sales_demo_per_owner')
      .on(table.created_by_kilo_user_id)
      .where(
        sql`(${table.settings}->>'is_sales_demo')::boolean = true AND ${table.deleted_at} IS NULL`
      ),
    uniqueIndex('UQ_organizations_live_sales_demo_per_owner_v2')
      .on(table.created_by_kilo_user_id)
      .where(
        sql`COALESCE(${table.settings}->'is_sales_demo' = 'true'::jsonb, false) AND ${table.deleted_at} IS NULL`
      )
      .concurrently(),
    // Directory Sync lookups resolve an organization from a webhook payload, so each
    // binding column is probed by value. The predicates keep these indexes to the few
    // directory-synced rows; `deleted_at IS NULL` lets a soft-deleted organization
    // release its binding for reuse.
    uniqueIndex('UQ_organizations_directory_group_id')
      .on(table.directory_group_id)
      .where(sql`${table.directory_group_id} IS NOT NULL AND ${table.deleted_at} IS NULL`)
      .concurrently(),
    uniqueIndex('UQ_organizations_external_org_id')
      .on(table.external_org_id)
      .where(sql`${table.external_org_id} IS NOT NULL AND ${table.deleted_at} IS NULL`)
      .concurrently(),
    // Not unique: a disconnect/reconnect can leave two rows briefly sharing an IdP
    // group while the new `directory_group_id` is adopted.
    index('IDX_organizations_directory_idp_id')
      .on(table.directory_idp_id)
      .where(sql`${table.directory_idp_id} IS NOT NULL`)
      .concurrently(),
    index('IDX_organizations_directory_id')
      .on(table.directory_id)
      .where(sql`${table.directory_id} IS NOT NULL`)
      .concurrently(),
    index('IDX_organizations_stripe_customer_id')
      .on(table.stripe_customer_id)
      .where(sql`${table.stripe_customer_id} IS NOT NULL`)
      .concurrently(),
    index('IDX_organizations_active_oss_sponsorship_name')
      .on(table.name)
      .where(
        sql`${table.settings}->>'oss_sponsorship_tier' IS NOT NULL AND ${table.deleted_at} IS NULL`
      )
      .concurrently(),
    index('IDX_organizations_active_oss_sponsorship_created_at_id')
      .on(table.created_at.desc().nullsFirst(), table.id.desc().nullsFirst())
      .where(
        sql`${table.settings}->>'oss_sponsorship_tier' IS NOT NULL AND ${table.deleted_at} IS NULL`
      )
      .concurrently(),
    index('IDX_organizations_live_enterprise_id')
      .on(table.id)
      .where(sql`${table.plan} = 'enterprise' AND ${table.deleted_at} IS NULL`)
      .concurrently(),
    index('IDX_organizations_live_created_by_kilo_user_id')
      .on(table.created_by_kilo_user_id)
      .where(sql`${table.deleted_at} IS NULL`)
      .concurrently(),
  ]
);

export type Organization = typeof organizations.$inferSelect;

/**
 * The session-sync reader must never have access to the full organization settings document.
 * Migration 0474 grants `session_sync_reader` SELECT on this view and migration 0523 revokes
 * privileges from PUBLIC and Supabase API roles. A migration that drops and recreates the view
 * must revoke PUBLIC / Supabase API roles and grant `session_sync_reader` again in the same
 * migration.
 */
export const organization_local_session_sync_policy = pgView(
  'organization_local_session_sync_policy',
  {
    organization_id: uuid().notNull(),
    policy: text(),
  }
).as(
  sql.raw(`
  SELECT id AS organization_id,
         CASE
           WHEN jsonb_typeof(settings) <> 'object' THEN NULL
           WHEN NOT (settings ? '${ORGANIZATION_LOCAL_SESSION_SYNC_SETTING_KEY}') THEN '${DEFAULT_ORGANIZATION_LOCAL_SESSION_SYNC_POLICY}'
           WHEN settings->>'${ORGANIZATION_LOCAL_SESSION_SYNC_SETTING_KEY}' IN (${ORGANIZATION_LOCAL_SESSION_SYNC_POLICIES.map(policy => `'${policy}'`).join(', ')}) THEN settings->>'${ORGANIZATION_LOCAL_SESSION_SYNC_SETTING_KEY}'
         END AS policy
  FROM public.organizations
  WHERE deleted_at IS NULL
`)
);

/**
 * The mail domains whose users must authenticate through the owning
 * organization's SSO. `organizations.sso_domain` is deprecated: it holds the
 * single pre-migration value and is no longer read or written.
 */
export const organization_sso_domains = pgTable(
  'organization_sso_domains',
  {
    id: idPrimaryKeyColumn,
    organization_id: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    domain: text().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    created_by_kilo_user_id: text(),
  },
  table => [
    unique('UQ_organization_sso_domains_domain').on(table.domain),
    index('IDX_organization_sso_domains_organization_id').on(table.organization_id),
    check(
      'organization_sso_domains_normalized_check',
      sql`${table.domain} = lower(btrim(${table.domain})) AND length(${table.domain}) > 0`
    ),
  ]
);

export type OrganizationSsoDomain = typeof organization_sso_domains.$inferSelect;

export const kilo_pass_org_term_versions = pgTable(
  'kilo_pass_org_term_versions',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    version_key: text().notNull(),
    tier: text().notNull().$type<KiloPassTier>(),
    cadence: text().notNull().$type<KiloPassCadence>(),
    billing_price_microdollars_per_pass: bigint({ mode: 'number' }).notNull(),
    base_credit_microdollars_per_pass: bigint({ mode: 'number' }).notNull(),
    bonus_credit_microdollars_per_pass: bigint({ mode: 'number' }).notNull(),
    unlock_spend_microdollars_per_pass: bigint({ mode: 'number' }).notNull(),
    bonus_mode: text().notNull().$type<KiloPassOrgBonusMode>(),
    created_by_kilo_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    unique('UQ_kilo_pass_org_term_versions_version_key').on(table.version_key),
    check(
      'kilo_pass_org_term_versions_amounts_non_negative_check',
      sql`${table.billing_price_microdollars_per_pass} >= 0 AND ${table.base_credit_microdollars_per_pass} >= 0 AND ${table.bonus_credit_microdollars_per_pass} >= 0 AND ${table.unlock_spend_microdollars_per_pass} >= 0`
    ),
    enumCheck('kilo_pass_org_term_versions_tier_check', table.tier, KiloPassTier),
    enumCheck('kilo_pass_org_term_versions_cadence_check', table.cadence, KiloPassCadence),
    enumCheck(
      'kilo_pass_org_term_versions_bonus_mode_check',
      table.bonus_mode,
      KiloPassOrgBonusMode
    ),
  ]
);

export const kilo_pass_org_agreements = pgTable(
  'kilo_pass_org_agreements',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    parent_organization_id: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: 'restrict', onUpdate: 'cascade' }),
    term_version_id: uuid()
      .notNull()
      .references(() => kilo_pass_org_term_versions.id, {
        onDelete: 'restrict',
        onUpdate: 'cascade',
      }),
    state: text().notNull().$type<KiloPassOrgAgreementState>(),
    processing_condition: text()
      .notNull()
      .$type<KiloPassOrgProcessingCondition>()
      .default(KiloPassOrgProcessingCondition.Ready),
    purchase_channel: text().notNull().$type<KiloPassOrgPurchaseChannel>(),
    cadence: text().notNull().$type<KiloPassCadence>(),
    purchased_pass_capacity: integer().notNull(),
    next_purchased_pass_capacity: integer(),
    next_capacity_effective_at: timestamp({ withTimezone: true, mode: 'string' }),
    paid_from: timestamp({ withTimezone: true, mode: 'string' }),
    paid_until: timestamp({ withTimezone: true, mode: 'string' }),
    issuance_anchor_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    provider_subscription_id: text(),
    provider_seat_add_on_item_id: text(),
    activation_provider_event_id: text(),
    external_contract_id: text(),
    payment_review_required_at: timestamp({ withTimezone: true, mode: 'string' }),
    cancellation_effective_at: timestamp({ withTimezone: true, mode: 'string' }),
    manually_issued_through: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_kilo_pass_org_agreements_one_non_ended_parent')
      .on(table.parent_organization_id)
      .where(sql`${table.state} <> 'ended'`),
    uniqueIndex('UQ_kilo_pass_org_agreements_provider_subscription')
      .on(table.provider_subscription_id)
      .where(sql`${table.provider_subscription_id} IS NOT NULL AND ${table.state} <> 'ended'`),
    uniqueIndex('UQ_kilo_pass_org_agreements_provider_seat_add_on_item')
      .on(table.provider_seat_add_on_item_id)
      .where(sql`${table.provider_seat_add_on_item_id} IS NOT NULL AND ${table.state} <> 'ended'`),
    uniqueIndex('UQ_kilo_pass_org_agreements_external_contract')
      .on(table.external_contract_id)
      .where(sql`${table.external_contract_id} IS NOT NULL`),
    uniqueIndex('UQ_kilo_pass_org_agreements_activation_provider_event')
      .on(table.activation_provider_event_id)
      .where(sql`${table.activation_provider_event_id} IS NOT NULL`),
    index('IDX_kilo_pass_org_agreements_processing').on(table.processing_condition),
    index('IDX_kilo_pass_org_agreements_parent_created')
      .on(table.parent_organization_id, table.created_at.desc().nullsFirst())
      .concurrently(),
    check(
      'kilo_pass_org_agreements_purchased_capacity_non_negative_check',
      sql`${table.purchased_pass_capacity} >= 0`
    ),
    check(
      'kilo_pass_org_agreements_next_capacity_check',
      sql`(${table.next_purchased_pass_capacity} IS NULL AND ${table.next_capacity_effective_at} IS NULL) OR (${table.next_purchased_pass_capacity} >= 0 AND ${table.next_capacity_effective_at} IS NOT NULL)`
    ),
    check(
      'kilo_pass_org_agreements_paid_interval_check',
      sql`(${table.paid_from} IS NULL AND ${table.paid_until} IS NULL) OR (${table.paid_from} IS NOT NULL AND ${table.paid_until} IS NOT NULL AND ${table.paid_from} < ${table.paid_until})`
    ),
    enumCheck('kilo_pass_org_agreements_state_check', table.state, KiloPassOrgAgreementState),
    enumCheck(
      'kilo_pass_org_agreements_processing_condition_check',
      table.processing_condition,
      KiloPassOrgProcessingCondition
    ),
    enumCheck(
      'kilo_pass_org_agreements_purchase_channel_check',
      table.purchase_channel,
      KiloPassOrgPurchaseChannel
    ),
    enumCheck('kilo_pass_org_agreements_cadence_check', table.cadence, KiloPassCadence),
  ]
);

export const kilo_pass_org_allocation_plans = pgTable(
  'kilo_pass_org_allocation_plans',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    agreement_id: uuid()
      .notNull()
      .references(() => kilo_pass_org_agreements.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    effective_window_start: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    version: integer().notNull(),
    created_by_kilo_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    unique('UQ_kilo_pass_org_allocation_plans_agreement_window').on(
      table.agreement_id,
      table.effective_window_start
    ),
    unique('UQ_kilo_pass_org_allocation_plans_agreement_version').on(
      table.agreement_id,
      table.version
    ),
    check('kilo_pass_org_allocation_plans_version_positive_check', sql`${table.version} > 0`),
  ]
);

export const kilo_pass_org_allocation_plan_rows = pgTable(
  'kilo_pass_org_allocation_plan_rows',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    allocation_plan_id: uuid()
      .notNull()
      .references(() => kilo_pass_org_allocation_plans.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    allocation_container_organization_id: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: 'restrict', onUpdate: 'cascade' }),
    pass_capacity: integer().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    unique('UQ_kilo_pass_org_allocation_plan_rows_plan_container').on(
      table.allocation_plan_id,
      table.allocation_container_organization_id
    ),
    index('IDX_kilo_pass_org_allocation_plan_rows_positive_container')
      .on(table.allocation_container_organization_id)
      .where(sql`${table.pass_capacity} > 0`),
    check(
      'kilo_pass_org_allocation_plan_rows_capacity_non_negative_check',
      sql`${table.pass_capacity} >= 0`
    ),
  ]
);

export const kilo_pass_org_processing_runs = pgTable(
  'kilo_pass_org_processing_runs',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    agreement_id: uuid()
      .notNull()
      .references(() => kilo_pass_org_agreements.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    window_start: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    window_end: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    state: text().notNull().$type<KiloPassOrgProcessingRunState>(),
    idempotency_key: text().notNull(),
    lease_expires_at: timestamp({ withTimezone: true, mode: 'string' }),
    attempt_count: integer().notNull().default(0),
    failure_code: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_kilo_pass_org_processing_runs_agreement_window').on(
      table.agreement_id,
      table.window_start
    ),
    unique('UQ_kilo_pass_org_processing_runs_idempotency').on(table.idempotency_key),
    index('IDX_kilo_pass_org_processing_runs_state_lease').on(table.state, table.lease_expires_at),
    check(
      'kilo_pass_org_processing_runs_window_check',
      sql`${table.window_start} < ${table.window_end}`
    ),
    check(
      'kilo_pass_org_processing_runs_attempt_count_non_negative_check',
      sql`${table.attempt_count} >= 0`
    ),
    enumCheck(
      'kilo_pass_org_processing_runs_state_check',
      table.state,
      KiloPassOrgProcessingRunState
    ),
  ]
);

export const kilo_pass_org_notification_deliveries = pgTable(
  'kilo_pass_org_notification_deliveries',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    processing_run_id: uuid()
      .notNull()
      .references(() => kilo_pass_org_processing_runs.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    recipient_kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    status: text().notNull().default('pending').$type<'pending' | 'sending' | 'sent' | 'failed'>(),
    attempt_count: integer().notNull().default(0),
    lease_expires_at: timestamp({ withTimezone: true, mode: 'string' }),
    sent_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_kilo_pass_org_notification_deliveries_run_recipient').on(
      table.processing_run_id,
      table.recipient_kilo_user_id
    ),
    index('IDX_kilo_pass_org_notification_deliveries_status').on(table.status, table.created_at),
    check(
      'kilo_pass_org_notification_deliveries_status_check',
      sql`${table.status} IN ('pending', 'sending', 'sent', 'failed')`
    ),
    check(
      'kilo_pass_org_notification_deliveries_attempt_count_check',
      sql`${table.attempt_count} >= 0`
    ),
    check(
      'kilo_pass_org_notification_deliveries_sent_check',
      sql`(${table.status} = 'sent' AND ${table.sent_at} IS NOT NULL AND ${table.lease_expires_at} IS NULL) OR (${table.status} = 'sending' AND ${table.sent_at} IS NULL AND ${table.lease_expires_at} IS NOT NULL) OR (${table.status} IN ('pending', 'failed') AND ${table.sent_at} IS NULL AND ${table.lease_expires_at} IS NULL)`
    ),
  ]
);

export const kilo_pass_org_issuance_snapshots = pgTable(
  'kilo_pass_org_issuance_snapshots',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    agreement_id: uuid()
      .notNull()
      .references(() => kilo_pass_org_agreements.id, { onDelete: 'restrict', onUpdate: 'cascade' }),
    processing_run_id: uuid().references(() => kilo_pass_org_processing_runs.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    allocation_plan_id: uuid().references(() => kilo_pass_org_allocation_plans.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    term_version_id: uuid()
      .notNull()
      .references(() => kilo_pass_org_term_versions.id, {
        onDelete: 'restrict',
        onUpdate: 'cascade',
      }),
    allocation_container_organization_id: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: 'restrict', onUpdate: 'cascade' }),
    window_start: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    window_end: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    qualifying_spend_starts_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    kind: text().notNull().$type<KiloPassOrgIssuanceKind>(),
    tranche_key: text().notNull(),
    allocated_pass_capacity: integer().notNull(),
    base_credit_microdollars: bigint({ mode: 'number' }).notNull(),
    bonus_credit_microdollars: bigint({ mode: 'number' }).notNull(),
    unlock_spend_microdollars: bigint({ mode: 'number' }).notNull(),
    qualifying_spend_microdollars: bigint({ mode: 'number' }).notNull().default(0),
    bonus_mode: text().notNull().$type<KiloPassOrgBonusMode>(),
    bonus_unlocked_at: timestamp({ withTimezone: true, mode: 'string' }),
    repair_completed_at: timestamp({ withTimezone: true, mode: 'string' }),
    bonus_credit_transaction_id: uuid().references(() => credit_transactions.id, {
      onDelete: 'restrict',
      onUpdate: 'cascade',
    }),
    base_credit_transaction_id: uuid().references(() => credit_transactions.id, {
      onDelete: 'restrict',
      onUpdate: 'cascade',
    }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    unique('UQ_kilo_pass_org_issuance_snapshots_container_window_tranche').on(
      table.agreement_id,
      table.allocation_container_organization_id,
      table.window_start,
      table.tranche_key
    ),
    uniqueIndex('UQ_kilo_pass_org_issuance_snapshots_base_credit_transaction')
      .on(table.base_credit_transaction_id)
      .where(sql`${table.base_credit_transaction_id} IS NOT NULL`),
    uniqueIndex('UQ_kilo_pass_org_issuance_snapshots_bonus_credit_transaction')
      .on(table.bonus_credit_transaction_id)
      .where(sql`${table.bonus_credit_transaction_id} IS NOT NULL`),
    index('IDX_kilo_pass_org_issuance_snapshots_window').on(table.agreement_id, table.window_start),
    index('IDX_kilo_pass_org_issuance_snapshots_container_window')
      .on(
        table.allocation_container_organization_id,
        table.window_end,
        table.qualifying_spend_starts_at
      )
      .concurrently(),
    index('IDX_kilo_pass_org_issuance_snapshots_pending_repair')
      .on(table.window_end)
      .concurrently()
      .where(
        sql`${table.bonus_mode} = 'after_base' AND ${table.bonus_unlocked_at} IS NULL AND ${table.repair_completed_at} IS NULL`
      ),
    check(
      'kilo_pass_org_issuance_snapshots_window_check',
      sql`${table.window_start} < ${table.window_end}`
    ),
    check(
      'kilo_pass_org_issuance_snapshots_qualifying_spend_window_check',
      sql`${table.window_start} <= ${table.qualifying_spend_starts_at} AND ${table.qualifying_spend_starts_at} < ${table.window_end}`
    ),
    check(
      'kilo_pass_org_issuance_snapshots_values_non_negative_check',
      sql`${table.allocated_pass_capacity} >= 0 AND ${table.base_credit_microdollars} >= 0 AND ${table.bonus_credit_microdollars} >= 0 AND ${table.unlock_spend_microdollars} >= 0 AND ${table.qualifying_spend_microdollars} >= 0`
    ),
    enumCheck('kilo_pass_org_issuance_snapshots_kind_check', table.kind, KiloPassOrgIssuanceKind),
    enumCheck(
      'kilo_pass_org_issuance_snapshots_bonus_mode_check',
      table.bonus_mode,
      KiloPassOrgBonusMode
    ),
  ]
);

export const kilo_pass_org_supplements = pgTable(
  'kilo_pass_org_supplements',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    issuance_snapshot_id: uuid()
      .notNull()
      .references(() => kilo_pass_org_issuance_snapshots.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    provider_invoice_line_id: text().notNull(),
    remaining_service_numerator: bigint({ mode: 'number' }).notNull(),
    remaining_service_denominator: bigint({ mode: 'number' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    unique('UQ_kilo_pass_org_supplements_provider_invoice_line').on(table.provider_invoice_line_id),
    check(
      'kilo_pass_org_supplements_ratio_check',
      sql`${table.remaining_service_numerator} > 0 AND ${table.remaining_service_denominator} > 0 AND ${table.remaining_service_numerator} <= ${table.remaining_service_denominator}`
    ),
  ]
);

export const kilo_pass_org_qualifying_spend_events = pgTable(
  'kilo_pass_org_qualifying_spend_events',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    issuance_snapshot_id: uuid()
      .notNull()
      .references(() => kilo_pass_org_issuance_snapshots.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    allocation_container_organization_id: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: 'restrict', onUpdate: 'cascade' }),
    credit_transaction_id: uuid()
      .notNull()
      .references(() => credit_transactions.id, { onDelete: 'restrict', onUpdate: 'cascade' }),
    spent_microdollars: bigint({ mode: 'number' }).notNull(),
    occurred_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    unique('UQ_kilo_pass_org_qualifying_spend_events_snapshot_credit_transaction').on(
      table.issuance_snapshot_id,
      table.credit_transaction_id
    ),
    index('IDX_kilo_pass_org_qualifying_spend_events_snapshot_occurred').on(
      table.issuance_snapshot_id,
      table.occurred_at
    ),
    check(
      'kilo_pass_org_qualifying_spend_events_amount_positive_check',
      sql`${table.spent_microdollars} > 0`
    ),
  ]
);

export const kilo_pass_org_audit_records = pgTable(
  'kilo_pass_org_audit_records',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    agreement_id: uuid().references(() => kilo_pass_org_agreements.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    actor_kilo_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    action: text().notNull(),
    reason: text(),
    before_json: jsonb().$type<Record<string, unknown> | null>(),
    after_json: jsonb().$type<Record<string, unknown> | null>(),
    idempotency_key: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_kilo_pass_org_audit_records_idempotency')
      .on(table.idempotency_key)
      .where(sql`${table.idempotency_key} IS NOT NULL`),
    index('IDX_kilo_pass_org_audit_records_agreement_created').on(
      table.agreement_id,
      table.created_at
    ),
  ]
);

export const organization_memberships = pgTable(
  'organization_memberships',
  {
    id: idPrimaryKeyColumn,
    organization_id: uuid().notNull(),
    kilo_user_id: text().notNull(),
    role: text().$type<OrganizationRole>().notNull(),
    joined_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    invited_by: text(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    unique('UQ_organization_memberships_org_user').on(table.organization_id, table.kilo_user_id),
    index('IDX_organization_memberships_org_id').on(table.organization_id),
    index('IDX_organization_memberships_user_id').on(table.kilo_user_id),
    index('IDX_organization_memberships_org_role_user')
      .on(table.organization_id, table.role, table.kilo_user_id)
      .concurrently(),
  ]
);

export type OrganizationMembership = typeof organization_memberships.$inferSelect;

export const byoc_connections = pgTable(
  'byoc_connections',
  {
    id: idPrimaryKeyColumn,
    provider: text().notNull(),
    organization_id: uuid().references(() => organizations.id, {
      onDelete: 'cascade',
      onUpdate: 'cascade',
    }),
    user_id: text(),
    credentials_encrypted: jsonb().$type<ByocCredentialEnvelope>().notNull(),
    config: jsonb().$type<Record<string, unknown>>().notNull(),
    runtime: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    setup_status: text().$type<ByocSetupStatus>().notNull().default('pending'),
    setup_step: text(),
    setup_error: text(),
    build_generation: uuid()
      .notNull()
      .default(sql`pg_catalog.gen_random_uuid()`),
    upgrade_status: text().$type<ByocUpgradeStatus>(),
    upgrade_step: text(),
    upgrade_error: text(),
    setup_started_at: timestamp({ withTimezone: true, mode: 'string' }),
    setup_completed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_byoc_connections_organization_provider')
      .on(table.organization_id, table.provider)
      .where(sql`${table.organization_id} IS NOT NULL`),
    uniqueIndex('UQ_byoc_connections_user_provider')
      .on(table.user_id, table.provider)
      .where(sql`${table.user_id} IS NOT NULL`),
    check(
      'byoc_connections_owner_check',
      sql`(${table.organization_id} IS NOT NULL AND ${table.user_id} IS NULL) OR (${table.organization_id} IS NULL AND ${table.user_id} IS NOT NULL)`
    ),
    check('byoc_connections_provider_check', sql`length(trim(${table.provider})) > 0`),
    check('byoc_connections_config_check', sql`jsonb_typeof(${table.config}) = 'object'`),
    check('byoc_connections_runtime_check', sql`jsonb_typeof(${table.runtime}) = 'object'`),
    check(
      'byoc_connections_status_check',
      sql`${table.setup_status} IN (${sql.join(
        BYOC_SETUP_STATUSES.map(value => sql.raw(`'${value}'`)),
        sql.raw(', ')
      )})`
    ),
    check(
      'byoc_connections_ready_fields_check',
      sql`${table.setup_status} <> 'ready' OR ${table.setup_completed_at} IS NOT NULL`
    ),
    check(
      'byoc_connections_upgrade_status_check',
      sql`${table.upgrade_status} IS NULL OR ${table.upgrade_status} IN ('pending', 'building', 'failed')`
    ),
  ]
);

export type ByocConnection = typeof byoc_connections.$inferSelect;
export type NewByocConnection = typeof byoc_connections.$inferInsert;

export const organization_groups = pgTable(
  'organization_groups',
  {
    id: idPrimaryKeyColumn,
    organization_id: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    description: text(),
    policies: jsonb().$type<OrganizationGroupPolicies>().default([]).notNull(),
    created_by_kilo_user_id: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_organization_groups_organization_id_id').on(table.organization_id, table.id),
    uniqueIndex('UQ_organization_groups_organization_id_canonical_name').on(
      table.organization_id,
      sql`lower(btrim(${table.name}))`
    ),
    index('IDX_organization_groups_organization_id').on(table.organization_id),
    check(
      'organization_groups_name_check',
      sql`char_length(btrim(${table.name})) BETWEEN 1 AND 80`
    ),
    check(
      'organization_groups_description_check',
      sql`${table.description} IS NULL OR char_length(${table.description}) <= 500`
    ),
  ]
);

export const organization_guardrails = pgTable(
  'organization_guardrails',
  {
    id: idPrimaryKeyColumn,
    organization_id: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    type: text().$type<OrganizationGuardrailType>().notNull(),
    identity_key: text().notNull(),
    name: text().notNull(),
    description: text(),
    status: text().$type<OrganizationGuardrailStatus>().default('enabled').notNull(),
    config: jsonb().$type<OrganizationGuardrailConfig>().notNull(),
    source: jsonb().$type<OrganizationGuardrailSource>().notNull(),
    created_by_kilo_user_id: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_organization_guardrails_organization_id_type_identity_key').on(
      table.organization_id,
      table.type,
      table.identity_key
    ),
    check('organization_guardrails_type_check', sql`${table.type} IN ('mcp')`),
    check('organization_guardrails_status_check', sql`${table.status} IN ('enabled', 'disabled')`),
    check(
      'organization_guardrails_name_check',
      sql`char_length(btrim(${table.name})) BETWEEN 1 AND 500`
    ),
    check(
      'organization_guardrails_description_check',
      sql`${table.description} IS NULL OR char_length(${table.description}) <= 500`
    ),
  ]
);

export type OrganizationGuardrail = typeof organization_guardrails.$inferSelect;
export type NewOrganizationGuardrail = typeof organization_guardrails.$inferInsert;

/**
 * One MCP connect attempt by a member's client. Only connects are recorded, not tool calls. The
 * user is referenced by ID only; names are joined at read time. Rows are deleted after 90 days.
 */
export const organization_mcp_connect_events = pgTable(
  'organization_mcp_connect_events',
  {
    id: idPrimaryKeyColumn,
    organization_id: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    kilo_user_id: text().notNull(),
    client: text().notNull(),
    decision: text().$type<OrganizationMcpConnectDecision>().notNull(),
    identity_key: text().notNull(),
    target: jsonb().$type<OrganizationMcpConnectTarget>().notNull(),
    server_name: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('IDX_org_mcp_connect_events_org_identity').on(
      table.organization_id,
      table.identity_key,
      table.created_at
    ),
    index('IDX_org_mcp_connect_events_org_created').on(table.organization_id, table.created_at),
    index('IDX_org_mcp_connect_events_created_at').on(table.created_at),
    index('IDX_org_mcp_connect_events_org_identity_decision_client_user')
      .on(
        table.organization_id,
        table.identity_key,
        table.decision,
        table.client,
        table.kilo_user_id
      )
      .concurrently(),
    index('IDX_org_mcp_connect_events_org_identity_decision_client_created')
      .on(table.organization_id, table.identity_key, table.decision, table.client, table.created_at)
      .concurrently(),
    index('IDX_org_mcp_connect_events_org_identity_dec_client_user_created')
      .on(
        table.organization_id,
        table.identity_key,
        table.decision,
        table.client,
        table.kilo_user_id,
        table.created_at
      )
      .concurrently(),
    check(
      'organization_mcp_connect_events_decision_check',
      sql`${table.decision} IN ('allowed', 'denied')`
    ),
  ]
);

export type OrganizationMcpConnectEvent = typeof organization_mcp_connect_events.$inferSelect;
export type NewOrganizationMcpConnectEvent = typeof organization_mcp_connect_events.$inferInsert;

export type OrganizationGroup = typeof organization_groups.$inferSelect;
export type NewOrganizationGroup = typeof organization_groups.$inferInsert;

export const organization_group_memberships = pgTable(
  'organization_group_memberships',
  {
    organization_id: uuid().notNull(),
    group_id: uuid().notNull(),
    kilo_user_id: text().notNull(),
    assigned_by_kilo_user_id: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    primaryKey({
      columns: [table.organization_id, table.group_id, table.kilo_user_id],
      name: 'PK_organization_group_memberships',
    }),
    foreignKey({
      columns: [table.organization_id, table.group_id],
      foreignColumns: [organization_groups.organization_id, organization_groups.id],
      name: 'FK_organization_group_memberships_group',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.organization_id, table.kilo_user_id],
      foreignColumns: [
        organization_memberships.organization_id,
        organization_memberships.kilo_user_id,
      ],
      name: 'FK_organization_group_memberships_member',
    }).onDelete('cascade'),
    index('IDX_organization_group_memberships_organization_user').on(
      table.organization_id,
      table.kilo_user_id
    ),
  ]
);

export type OrganizationGroupMembership = typeof organization_group_memberships.$inferSelect;

export const organization_group_policy_settings = pgTable(
  'organization_group_policy_settings',
  {
    organization_id: uuid()
      .primaryKey()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    default_policies: jsonb()
      .$type<OrganizationGroupPolicies>()
      .default([{ type: 'model_access', data: { mode: 'all' } }])
      .notNull(),
    policy_revision: integer().default(1).notNull(),
    updated_by_kilo_user_id: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    check('organization_group_policy_settings_revision_check', sql`${table.policy_revision} >= 1`),
  ]
);

export type OrganizationGroupPolicySettings =
  typeof organization_group_policy_settings.$inferSelect;

export const organization_named_policies = pgTable(
  'organization_named_policies',
  {
    id: idPrimaryKeyColumn,
    organization_id: uuid().notNull(),
    kind: text().$type<NamedOrganizationPolicyKind>().notNull(),
    name: text().notNull(),
    schema_version: integer().notNull(),
    document: jsonb().notNull(),
    restrict_to_organization: boolean().default(false).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    foreignKey({
      columns: [table.organization_id],
      foreignColumns: [organizations.id],
      name: 'FK_organization_named_policies_organization',
    }).onDelete('cascade'),
    unique('UQ_organization_named_policies_organization_kind_id').on(
      table.organization_id,
      table.kind,
      table.id
    ),
    uniqueIndex('UQ_organization_named_policies_organization_id_canonical_name').on(
      table.organization_id,
      sql`lower(btrim(${table.name}))`
    ),
    check(
      'organization_named_policies_kind_check',
      sql`${table.kind} IN ('agent_permissions', 'client_configuration')`
    ),
    check(
      'organization_named_policies_name_check',
      sql`char_length(btrim(${table.name})) BETWEEN 1 AND 80`
    ),
    check('organization_named_policies_schema_version_check', sql`${table.schema_version} >= 1`),
    check(
      'organization_named_policies_document_check',
      sql`jsonb_typeof(${table.document}) = 'object'`
    ),
  ]
);

export const organization_default_policy_links = pgTable(
  'organization_default_policy_links',
  {
    organization_id: uuid().notNull(),
    kind: text().$type<NamedOrganizationPolicyKind>().notNull(),
    policy_id: uuid().notNull(),
  },
  table => [
    primaryKey({
      columns: [table.organization_id, table.kind],
      name: 'PK_organization_default_policy_links',
    }),
    foreignKey({
      columns: [table.organization_id],
      foreignColumns: [organizations.id],
      name: 'FK_organization_default_policy_links_organization',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.organization_id, table.kind, table.policy_id],
      foreignColumns: [
        organization_named_policies.organization_id,
        organization_named_policies.kind,
        organization_named_policies.id,
      ],
      name: 'FK_organization_default_policy_links_policy',
    }).onDelete('no action'),
    index('IDX_organization_default_policy_links_policy').on(
      table.organization_id,
      table.policy_id,
      table.kind
    ),
  ]
);

export const organization_group_policy_links = pgTable(
  'organization_group_policy_links',
  {
    organization_id: uuid().notNull(),
    group_id: uuid().notNull(),
    kind: text().$type<NamedOrganizationPolicyKind>().notNull(),
    policy_id: uuid().notNull(),
  },
  table => [
    primaryKey({
      columns: [table.organization_id, table.group_id, table.kind],
      name: 'PK_organization_group_policy_links',
    }),
    foreignKey({
      columns: [table.organization_id, table.group_id],
      foreignColumns: [organization_groups.organization_id, organization_groups.id],
      name: 'FK_organization_group_policy_links_group',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.organization_id, table.kind, table.policy_id],
      foreignColumns: [
        organization_named_policies.organization_id,
        organization_named_policies.kind,
        organization_named_policies.id,
      ],
      name: 'FK_organization_group_policy_links_policy',
    }).onDelete('no action'),
    index('IDX_organization_group_policy_links_policy').on(
      table.organization_id,
      table.policy_id,
      table.kind
    ),
  ]
);

export const organization_membership_removals = pgTable(
  'organization_membership_removals',
  {
    id: idPrimaryKeyColumn,
    organization_id: uuid().notNull(),
    kilo_user_id: text().notNull(),
    removed_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    removed_by: text(),
    previous_role: text().$type<OrganizationRole>().notNull(),
  },
  table => [
    unique('UQ_org_membership_removals_org_user').on(table.organization_id, table.kilo_user_id),
    index('IDX_org_membership_removals_org_id').on(table.organization_id),
    index('IDX_org_membership_removals_user_id').on(table.kilo_user_id),
  ]
);

export type OrganizationMembershipRemoval = typeof organization_membership_removals.$inferSelect;

export const organization_invitations = pgTable(
  'organization_invitations',
  {
    id: idPrimaryKeyColumn,
    organization_id: uuid().notNull(),
    email: text().notNull(),
    role: text().$type<OrganizationRole>().notNull(),
    invited_by: text().notNull(),
    /** Legacy plaintext accept-invite token, still written in Phase 1 for the rolling release. */
    token: text(),
    /** SHA-256 hex digest of the accept-invite token. */
    token_hash: text(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    accepted_at: timestamp({ withTimezone: true, mode: 'string' }),
    authentication_requirement: text().$type<'default' | 'workos'>().default('default').notNull(),
    sso_source_organization_id: uuid().references(() => organizations.id, {
      onDelete: 'restrict',
    }),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_organization_invitations_token').on(table.token),
    uniqueIndex('UQ_organization_invitations_token_hash')
      .on(table.token_hash)
      .concurrently()
      .where(sql`${table.token_hash} IS NOT NULL`),
    index('IDX_organization_invitations_org_id').on(table.organization_id),
    index('IDX_organization_invitations_email').on(table.email),
    index('IDX_organization_invitations_expires_at').on(table.expires_at),
    index('IDX_organization_invitations_pending_org_expires_role')
      .on(table.organization_id, table.expires_at, table.role)
      .concurrently()
      .where(sql`${table.accepted_at} IS NULL`),
  ]
);

export type OrganizationInvitation = typeof organization_invitations.$inferSelect;

export type OrganizationUserLimitType = 'daily' | 'monthly';

export type OrganizationServiceAccountStatus = 'active' | 'suspended';

export const organization_service_accounts = pgTable(
  'organization_service_accounts',
  {
    id: uuid().primaryKey().defaultRandom(),
    organization_id: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'restrict' }),
    name: text().notNull(),
    description: text(),
    status: text().$type<OrganizationServiceAccountStatus>().notNull().default('active'),
    created_by_user_id: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
    deleted_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [
    unique('UQ_organization_service_accounts_kilo_user_id').on(table.kilo_user_id),
    index('IDX_organization_service_accounts_org_id').on(table.organization_id),
    index('IDX_organization_service_accounts_org_active')
      .on(table.organization_id)
      .where(sql`${table.deleted_at} IS NULL`),
    index('IDX_organization_service_accounts_org_active_name_user')
      .on(table.organization_id, table.name, table.kilo_user_id)
      .concurrently()
      .where(sql`${table.status} = 'active' AND ${table.deleted_at} IS NULL`),
    check(
      'CHK_organization_service_accounts_status',
      sql`${table.status} IN ('active', 'suspended')`
    ),
    check(
      'CHK_organization_service_accounts_name_len',
      sql`char_length(${table.name}) BETWEEN 1 AND 100`
    ),
  ]
);

export type OrganizationServiceAccount = typeof organization_service_accounts.$inferSelect;
export type NewOrganizationServiceAccount = typeof organization_service_accounts.$inferInsert;

export const organization_user_limits = pgTable(
  'organization_user_limits',
  {
    id: idPrimaryKeyColumn,
    organization_id: uuid().notNull(),
    kilo_user_id: text().notNull(),
    limit_type: text().$type<OrganizationUserLimitType>().notNull(),
    microdollar_limit: bigint({ mode: 'number' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_organization_user_limits_org_user').on(
      table.organization_id,
      table.kilo_user_id,
      table.limit_type
    ),
    index('IDX_organization_user_limits_org_id').on(table.organization_id),
    index('IDX_organization_user_limits_user_id').on(table.kilo_user_id),
  ]
);

export type OrganizationUserLimit = typeof organization_user_limits.$inferSelect;

export const organization_user_usage = pgTable(
  'organization_user_usage',
  {
    id: idPrimaryKeyColumn,
    organization_id: uuid().notNull(),
    kilo_user_id: text().notNull(),
    usage_date: date().notNull(),
    limit_type: text().$type<OrganizationUserLimitType>().notNull(),
    microdollar_usage: bigint({ mode: 'number' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_organization_user_daily_usage_org_user_date').on(
      table.organization_id,
      table.kilo_user_id,
      table.limit_type,
      table.usage_date
    ),
    index('IDX_organization_user_daily_usage_org_id').on(table.organization_id),
    index('IDX_organization_user_daily_usage_user_id').on(table.kilo_user_id),
  ]
);

export type OrganizationUserDailyUsage = typeof organization_user_usage.$inferSelect;

// The provider's subscription statuses plus the additive `'ended'` sentinel the
// seat-purchase writer stores.
type SubscriptionStatus = StripeSubscriptionStatus | 'ended';
export type BillingCycle = 'monthly' | 'yearly';

export const organization_seats_purchases = pgTable(
  'organization_seats_purchases',
  {
    id: idPrimaryKeyColumn,
    organization_id: uuid().notNull(),
    subscription_stripe_id: text().notNull(),
    seat_count: integer().notNull(),
    amount_usd: decimal({ mode: 'number' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
    subscription_status: text().$type<SubscriptionStatus>().notNull().default('active'),
    idempotency_key: text()
      .notNull()
      .default(sql`pg_catalog.gen_random_uuid()`),
    starts_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    billing_cycle: text().$type<BillingCycle>().notNull().default('monthly'),
  },
  table => [
    index('IDX_organization_seats_org_id').on(table.organization_id),
    index('IDX_organization_seats_expires_at').on(table.expires_at),
    index('IDX_organization_seats_created_at').on(table.created_at),
    index('IDX_organization_seats_updated_at').on(table.updated_at),
    unique('UQ_organization_seats_idempotency_key').on(table.idempotency_key),
    index('IDX_organization_seats_starts_at').on(table.starts_at),
    index('IDX_organization_seats_org_created_status')
      .on(table.organization_id, table.created_at.desc().nullsFirst(), table.subscription_status)
      .concurrently(),
    index('IDX_organization_seats_org_ended_expires_at')
      .on(table.organization_id, table.expires_at.desc().nullsFirst())
      .concurrently()
      .where(sql`${table.subscription_status} = 'ended'`),
    index('IDX_organization_seats_org_sub_active_created_at')
      .on(table.organization_id, table.subscription_stripe_id, table.created_at.desc().nullsFirst())
      .concurrently()
      .where(sql`${table.subscription_status} <> 'ended'`),
  ]
);

export type OrganizationSeatsPurchase = typeof organization_seats_purchases.$inferSelect;

export type PaidSeatCoverageStatus = 'active' | 'revoked';

export const organization_paid_seat_coverage = pgTable(
  'organization_paid_seat_coverage',
  {
    id: idPrimaryKeyColumn,
    organization_id: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    subscription_stripe_id: text().notNull(),
    invoice_stripe_id: text().notNull(),
    period_start: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    period_end: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    paid_seat_quantity: integer().notNull(),
    net_paid_amount_cents: integer().notNull(),
    subscription_status: text().notNull(),
    status: text().$type<PaidSeatCoverageStatus>().notNull(),
    stripe_event_version: bigint({ mode: 'number' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_organization_paid_seat_coverage_invoice').on(table.invoice_stripe_id),
    index('IDX_organization_paid_seat_coverage_org_subscription').on(
      table.organization_id,
      table.subscription_stripe_id
    ),
    index('IDX_organization_paid_seat_coverage_subscription_version').on(
      table.subscription_stripe_id,
      table.stripe_event_version
    ),
    index('IDX_organization_paid_seat_coverage_lookup').on(
      table.organization_id,
      table.status,
      table.period_start,
      table.period_end
    ),
    check(
      'CHK_organization_paid_seat_coverage_status',
      sql`${table.status} IN ('active', 'revoked')`
    ),
  ]
);

export type OrganizationPaidSeatCoverage = typeof organization_paid_seat_coverage.$inferSelect;
export type NewOrganizationPaidSeatCoverage = typeof organization_paid_seat_coverage.$inferInsert;

export const organization_audit_logs = pgTable(
  'organization_audit_logs',
  {
    id: idPrimaryKeyColumn,
    action: text().$type<AuditLogAction>().notNull(),
    actor_id: text(),
    actor_email: text(),
    actor_name: text(),
    organization_id: uuid().notNull(),
    message: text().notNull(),
    /**
     * The structured shape of the event, for readers that render it in their
     * own language. `message` stays the English sentence the web client shows;
     * this nullable column carries the same event as values, validated by
     * `AuditDetailSchema` in `@kilocode/app-shared/organizations`. A row
     * written before this column existed has none.
     */
    details: jsonb().$type<AuditDetail>(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('IDX_organization_audit_logs_organization_id').on(table.organization_id),
    index('IDX_organization_audit_logs_action').on(table.action),
    index('IDX_organization_audit_logs_actor_id').on(table.actor_id),
    index('IDX_organization_audit_logs_created_at').on(table.created_at),
    index('IDX_organization_audit_logs_details_email')
      .on(sql`("details"->>'email')`)
      .where(sql`${table.details}->>'email' IS NOT NULL`)
      .concurrently(),
    index('IDX_organization_audit_logs_details_emails')
      .using('gin', sql`("details"->'emails')`)
      .where(sql`jsonb_typeof(${table.details}->'emails') = 'array'`)
      .concurrently(),
    index('IDX_organization_audit_logs_organization_id_created_at')
      .on(table.organization_id, table.created_at)
      .concurrently(),
  ]
);

export type AuditLog = typeof organization_audit_logs.$inferSelect;

export const ORGANIZATION_MODES_ORG_SLUG_CONSTRAINT = 'UQ_organization_modes_org_id_slug';

export const orgnaization_modes = pgTable(
  'organization_modes',
  {
    id: idPrimaryKeyColumn,
    organization_id: uuid().notNull(),
    name: text().notNull(),
    slug: text().notNull(),
    created_by: text().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
    config: jsonb().$type<Partial<OrganizationModeConfig>>().notNull().default({}),
  },
  table => [
    index('IDX_organization_modes_organization_id').on(table.organization_id),
    unique(ORGANIZATION_MODES_ORG_SLUG_CONSTRAINT).on(table.organization_id, table.slug),
  ]
);

export type OrganizationMode = typeof orgnaization_modes.$inferSelect;

export const enrichment_data = pgTable(
  'enrichment_data',
  {
    id: idPrimaryKeyColumn,
    user_id: text()
      .notNull()
      .references(() => kilocode_users.id),
    github_enrichment_data: jsonb(),
    linkedin_enrichment_data: jsonb(),
    clay_enrichment_data: jsonb(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    index('IDX_enrichment_data_user_id').on(table.user_id),
    unique('UQ_enrichment_data_user_id').on(table.user_id),
  ]
);

export type EnrichmentData = typeof enrichment_data.$inferSelect;

// vector size 1536
export const source_embeddings = pgTable(
  'source_embeddings',
  {
    id: idPrimaryKeyColumn,
    organization_id: uuid()
      .notNull()
      .references(() => organizations.id),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id),
    project_id: text().notNull(),
    embedding: vector({ dimensions: 1536 }).notNull(),
    file_path: text().notNull(),
    file_hash: text(),
    start_line: integer().notNull(),
    end_line: integer().notNull(),
    // Git branch support fields
    git_branch: text().notNull().default('main'),
    is_base_branch: boolean().notNull().default(true),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    // TODO: (bmc) add indexes to the embedding column based on what pgvector supports and what
    // works well for our use cases
    // https://github.com/pgvector/pgvector?tab=readme-ov-file#indexing
    index('IDX_source_embeddings_organization_id').on(table.organization_id),
    index('IDX_source_embeddings_kilo_user_id').on(table.kilo_user_id),
    index('IDX_source_embeddings_project_id').on(table.project_id),
    index('IDX_source_embeddings_created_at').on(table.created_at),
    index('IDX_source_embeddings_updated_at').on(table.updated_at),
    // Case-insensitive index on filePath using lowercase
    index('IDX_source_embeddings_file_path_lower').on(sql`LOWER(${table.file_path})`),
    // Git branch indexes for efficient branch-based queries
    index('IDX_source_embeddings_git_branch').on(table.git_branch),
    index('IDX_source_embeddings_org_project_branch').on(
      table.organization_id,
      table.project_id,
      table.git_branch
    ),
    // Composite unique constraint for upsert operations
    unique('UQ_source_embeddings_org_project_branch_file_lines').on(
      table.organization_id,
      table.project_id,
      table.git_branch,
      table.file_path,
      table.start_line,
      table.end_line
    ),
  ]
);

export type SourceEmbedding = typeof source_embeddings.$inferSelect;

export const platform_bot_grants = pgTable(
  'platform_bot_grants',
  {
    grant_id: uuid().primaryKey(),
    environment: text().notNull(),
    platform_integration_id: uuid().notNull(),
    platform: text().notNull(),
    provider_installation_id: text().notNull(),
    provider_account_id: text(),
    kilo_user_id: text().references(() => kilocode_users.id, { onDelete: 'set null' }),
    organization_id: uuid(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    revoked_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  t => [
    uniqueIndex('platform_bot_grants_active_actor_idx')
      .on(t.environment, t.platform_integration_id, t.provider_account_id)
      .where(sql`${t.revoked_at} IS NULL`),
    index('platform_bot_grants_integration_idx').on(t.platform_integration_id),
    index('platform_bot_grants_user_idx').on(t.kilo_user_id),
  ]
);

export const platform_integrations = pgTable(
  'platform_integrations',
  {
    id: idPrimaryKeyColumn,
    owned_by_organization_id: uuid().references(() => organizations.id, {
      onDelete: 'cascade',
    }),
    owned_by_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'cascade',
    }),
    created_by_user_id: text(),

    // Platform (examples: 'github', 'gitlab', 'bitbucket', 'azure_devops')
    platform: text().notNull(),

    // Integration type (examples: 'app', 'oauth', 'pat', 'service_account')
    integration_type: text().notNull(),

    // Platform-specific identifiers
    platform_installation_id: text(),
    platform_account_id: text(),
    platform_account_login: text(),

    // Permissions and scope
    permissions: jsonb().$type<IntegrationPermissions>(),
    scopes: text().array(),

    // Repository access (GitHub's value: 'all' or 'selected')
    repository_access: text(), // nullable for pending installations
    repositories: jsonb().$type<PlatformRepository<number | string>[]>(),
    repositories_synced_at: timestamp({ withTimezone: true, mode: 'string' }),
    auth_invalid_at: timestamp({ withTimezone: true, mode: 'string' }),
    auth_invalid_reason: text(),

    // Metadata for storing additional platform-specific data (e.g., pending approval info)
    metadata: jsonb(),

    // Requester columns for faster queries (denormalized from metadata)
    kilo_requester_user_id: text(), // Kilo user ID who requested the installation
    platform_requester_account_id: text(), // Platform account ID (e.g., GitHub user ID) who requested

    // Integration Status (Kilo's status tracking)
    integration_status: text(), // 'pending' | 'active' | 'suspended'

    suspended_at: timestamp({ withTimezone: true, mode: 'string' }),
    suspended_by: text(),

    // GitHub App type (for GitHub platform only)
    // 'standard' = full KiloConnect app, 'lite' = read-only KiloConnect-Lite app
    github_app_type: text().$type<'standard' | 'lite'>().default('standard'),
    // Canonical installations are soft-deleted (lifecycle_state/deleted_at), never hard-deleted,
    // except by the account-anonymization path in `anonymizeCloudUserData`, which already guards
    // with a `NOT EXISTS` check against remaining associations before deleting. `restrict` makes
    // that invariant explicit at the database level instead of relying on the implicit default.
    github_installation_id: uuid().references(() => github_app_installations.id, {
      onDelete: 'restrict',
    }),
    github_disconnected_at: timestamp({ withTimezone: true, mode: 'string' }),
    github_connection_role: text().$type<'workflow' | 'agent_only'>(),
    github_authorized_by_user_id: text(),
    github_authorized_user_id: text(),
    github_authorized_at: timestamp({ withTimezone: true, mode: 'string' }),

    // Timestamps
    installed_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    // Allow multiple GitHub installations per org - removed old unique constraint on (org, platform)
    uniqueIndex('UQ_platform_integrations_owned_by_org_platform_inst')
      .on(table.owned_by_organization_id, table.platform, table.platform_installation_id)
      .where(isNotNull(table.owned_by_organization_id)),
    uniqueIndex('UQ_platform_integrations_owned_by_user_platform_inst')
      .on(table.owned_by_user_id, table.platform, table.platform_installation_id)
      .where(isNotNull(table.owned_by_user_id)),
    uniqueIndex('UQ_platform_integrations_slack_platform_inst')
      .on(table.platform, table.platform_installation_id)
      .where(sql`${table.platform} = 'slack' AND ${table.platform_installation_id} IS NOT NULL`),
    uniqueIndex('UQ_platform_integrations_linear_platform_inst')
      .on(table.platform, table.platform_installation_id)
      .where(sql`${table.platform} = 'linear' AND ${table.platform_installation_id} IS NOT NULL`),
    uniqueIndex('UQ_platform_integrations_github_org_canonical')
      .on(table.owned_by_organization_id, table.github_installation_id)
      .concurrently()
      .where(
        sql`${table.platform} = 'github' AND ${table.owned_by_organization_id} IS NOT NULL AND ${table.github_installation_id} IS NOT NULL`
      ),
    check(
      'platform_integrations_github_connection_role_check',
      sql`${table.github_connection_role} IS NULL OR (
        ${table.platform} = 'github' AND ${table.integration_type} = 'app'
        AND ${table.platform_installation_id} IS NOT NULL
        AND ${table.github_connection_role} IN ('workflow', 'agent_only')
        AND (${table.github_connection_role} <> 'agent_only' OR ${table.github_installation_id} IS NOT NULL)
      )`
    ),
    uniqueIndex('UQ_platform_integrations_github_workflow_canonical')
      .on(table.github_installation_id)
      .where(sql`${table.github_connection_role} = 'workflow'`)
      .concurrently(),
    uniqueIndex('UQ_platform_integrations_github_workflow_identity')
      .on(sql`COALESCE(${table.github_app_type}, 'standard')`, table.platform_installation_id)
      .where(sql`${table.github_connection_role} = 'workflow'`)
      .concurrently(),
    uniqueIndex('UQ_platform_integrations_github_user_canonical')
      .on(table.owned_by_user_id, table.github_installation_id)
      .concurrently()
      .where(
        sql`${table.platform} = 'github' AND ${table.owned_by_user_id} IS NOT NULL AND ${table.github_installation_id} IS NOT NULL`
      ),
    uniqueIndex('UQ_platform_integrations_github_org_pending_target')
      .on(
        table.owned_by_organization_id,
        table.platform,
        table.github_app_type,
        table.platform_account_id
      )
      .concurrently()
      .where(
        sql`${table.platform} = 'github' AND ${table.owned_by_organization_id} IS NOT NULL AND ${table.integration_status} = 'pending' AND ${table.platform_installation_id} IS NULL AND ${table.platform_account_id} IS NOT NULL`
      ),
    uniqueIndex('UQ_platform_integrations_github_user_pending_target')
      .on(table.owned_by_user_id, table.platform, table.github_app_type, table.platform_account_id)
      .concurrently()
      .where(
        sql`${table.platform} = 'github' AND ${table.owned_by_user_id} IS NOT NULL AND ${table.integration_status} = 'pending' AND ${table.platform_installation_id} IS NULL AND ${table.platform_account_id} IS NOT NULL`
      ),
    uniqueIndex('UQ_platform_integrations_user_bitbucket')
      .on(table.owned_by_user_id)
      .where(sql`${table.platform} = 'bitbucket' AND ${table.owned_by_user_id} IS NOT NULL`),
    uniqueIndex('UQ_platform_integrations_org_bitbucket')
      .on(table.owned_by_organization_id)
      .where(
        sql`${table.platform} = 'bitbucket' AND ${table.owned_by_organization_id} IS NOT NULL`
      ),
    index('IDX_platform_integrations_owned_by_org_id').on(table.owned_by_organization_id),
    index('IDX_platform_integrations_owned_by_user_id').on(table.owned_by_user_id),
    index('IDX_platform_integrations_platform_inst_id').on(table.platform_installation_id),
    index('IDX_platform_integrations_discord_legacy_account_id')
      .on(table.platform_account_id, table.id)
      .concurrently()
      .where(
        sql`${table.platform} = 'discord' AND ${table.platform_installation_id} IS NULL AND ${table.platform_account_id} IS NOT NULL`
      ),
    index('IDX_platform_integrations_platform').on(table.platform),
    index('IDX_platform_integrations_github_installation_id')
      .on(table.github_installation_id)
      .concurrently()
      .where(isNotNull(table.github_installation_id)),
    index('IDX_platform_integrations_github_lower_account_login')
      .on(sql`lower(${table.platform_account_login})`, table.id)
      .concurrently()
      .where(sql`${table.platform} = 'github' AND ${table.platform_account_login} IS NOT NULL`),
    index('IDX_platform_integrations_github_platform_inst_id')
      .on(table.platform_installation_id, table.id)
      .concurrently()
      .where(sql`${table.platform} = 'github' AND ${table.platform_installation_id} IS NOT NULL`),
    index('IDX_platform_integrations_github_account_id')
      .on(table.platform_account_id, table.id)
      .concurrently()
      .where(sql`${table.platform} = 'github' AND ${table.platform_account_id} IS NOT NULL`),
    index('IDX_platform_integrations_gitlab_webhook_secret')
      .on(sql`("metadata"->>'webhook_secret')`, table.id)
      .concurrently()
      .where(
        sql`${table.platform} = 'gitlab' AND ${table.metadata}->>'webhook_secret' IS NOT NULL`
      ),
    index('IDX_platform_integrations_owned_by_org_platform').on(
      table.owned_by_organization_id,
      table.platform
    ),
    index('IDX_platform_integrations_owned_by_user_platform').on(
      table.owned_by_user_id,
      table.platform
    ),
    index('IDX_platform_integrations_integration_status').on(table.integration_status),
    // Indexes for requester-based queries (pending installation lookups)
    index('IDX_platform_integrations_kilo_requester').on(
      table.platform,
      table.kilo_requester_user_id,
      table.integration_status
    ),
    index('IDX_platform_integrations_platform_requester').on(
      table.platform,
      table.platform_requester_account_id,
      table.integration_status
    ),
    check(
      'platform_integrations_owner_check',
      sql`(
        (${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL)
      )`
    ),
  ]
);

export type PlatformIntegration = typeof platform_integrations.$inferSelect;

export const github_app_installations = pgTable(
  'github_app_installations',
  {
    id: idPrimaryKeyColumn,
    github_app_type: text().$type<'standard' | 'lite'>().notNull(),
    installation_id: text().notNull(),
    account_id: text(),
    account_login: text(),
    account_type: text().$type<'Organization' | 'User'>(),
    permissions: jsonb().$type<IntegrationPermissions>(),
    scopes: text().array(),
    repository_access: text(),
    repositories: jsonb().$type<PlatformRepository<number | string>[]>(),
    repositories_synced_at: timestamp({ withTimezone: true, mode: 'string' }),
    lifecycle_state: text()
      .$type<'unknown' | 'active' | 'suspended' | 'deleted'>()
      .notNull()
      .default('unknown'),
    suspended_at: timestamp({ withTimezone: true, mode: 'string' }),
    deleted_at: timestamp({ withTimezone: true, mode: 'string' }),
    auth_invalid_at: timestamp({ withTimezone: true, mode: 'string' }),
    auth_invalid_reason: text(),
    sharing_mode: text().$type<'exclusive' | 'web_cloud_agent'>().notNull().default('exclusive'),
    sharing_admission_checked_at: timestamp({ withTimezone: true, mode: 'string' }),
    revision: integer().notNull().default(0),
    observed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_github_app_installations_app_installation').on(
      table.github_app_type,
      table.installation_id
    ),
    index('IDX_github_app_installations_lower_account_login')
      .on(sql`lower(${table.account_login})`)
      .concurrently()
      .where(sql`${table.account_login} IS NOT NULL`),
    index('IDX_github_app_installations_account_id')
      .on(table.account_id)
      .concurrently()
      .where(sql`${table.account_id} IS NOT NULL`),
    check(
      'github_app_installations_app_type_check',
      sql`${table.github_app_type} IN ('standard', 'lite')`
    ),
    check(
      'github_app_installations_installation_id_check',
      sql`${table.installation_id} ~ '^[1-9][0-9]*$'`
    ),
    check(
      'github_app_installations_lifecycle_state_check',
      sql`${table.lifecycle_state} IN ('unknown', 'active', 'suspended', 'deleted')`
    ),
    check(
      'github_app_installations_sharing_mode_check',
      sql`${table.sharing_mode} IN ('exclusive', 'web_cloud_agent')`
    ),
  ]
);

export const github_installation_webhook_receipts = pgTable(
  'github_installation_webhook_receipts',
  {
    id: idPrimaryKeyColumn,
    github_installation_id: uuid()
      .notNull()
      .references(() => github_app_installations.id, { onDelete: 'cascade' }),
    delivery_id: text().notNull(),
    event_type: text().notNull(),
    status: text().$type<'processing' | 'completed'>().notNull().default('completed'),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_github_installation_webhook_receipts_delivery').on(
      table.github_installation_id,
      table.delivery_id
    ),
    check(
      'github_installation_webhook_receipts_status_check',
      sql`${table.status} IN ('processing', 'completed')`
    ),
  ]
);

/**
 * Which organization in the GitHub installation's family reviews a repository.
 *
 * A GitHub App installation has one workflow holder. A repository may instead
 * be reviewed on behalf of a sibling or child organization that shares the
 * installation, so the assignment names the organization the review belongs
 * to. One row per repository keeps a pull request from fanning out to several
 * tenants; unassigned repositories keep the workflow holder's behavior.
 */
export const github_review_repository_assignments = pgTable(
  'github_review_repository_assignments',
  {
    id: idPrimaryKeyColumn,
    github_installation_id: uuid()
      .notNull()
      .references(() => github_app_installations.id, { onDelete: 'cascade' }),
    repository_id: bigint({ mode: 'number' }).notNull(),
    organization_id: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    created_by: text().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_github_review_repository_assignments_installation_repository').on(
      table.github_installation_id,
      table.repository_id
    ),
    index('IDX_github_review_repository_assignments_organization_id').on(table.organization_id),
  ]
);

export type GitHubReviewRepositoryAssignment =
  typeof github_review_repository_assignments.$inferSelect;

export const provider_oauth_attempts = pgTable(
  'provider_oauth_attempts',
  {
    id: idPrimaryKeyColumn,
    provider: text().$type<'slack' | 'linear' | 'discord'>().notNull(),
    purpose: text().$type<'provider_install'>().notNull().default('provider_install'),
    state_hash: text().notNull().unique(),
    initiated_by_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    owned_by_user_id: text().references(() => kilocode_users.id, { onDelete: 'cascade' }),
    owned_by_organization_id: uuid().references(() => organizations.id, { onDelete: 'cascade' }),
    status: text().$type<'pending' | 'consumed' | 'expired'>().notNull().default('pending'),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    consumed_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [
    check(
      'provider_oauth_attempts_provider_check',
      sql`${table.provider} IN ('slack', 'linear', 'discord')`
    ),
    check(
      'provider_oauth_attempts_status_check',
      sql`${table.status} IN ('pending', 'consumed', 'expired')`
    ),
    check('provider_oauth_attempts_purpose_check', sql`${table.purpose} = 'provider_install'`),
    check(
      'provider_oauth_attempts_owner_check',
      sql`num_nonnulls(${table.owned_by_user_id}, ${table.owned_by_organization_id}) = 1`
    ),
    uniqueIndex('UQ_provider_oauth_attempts_user_pending')
      .on(table.owned_by_user_id, table.provider)
      .where(sql`${table.status} = 'pending' AND ${table.owned_by_user_id} IS NOT NULL`),
    uniqueIndex('UQ_provider_oauth_attempts_org_pending')
      .on(table.owned_by_organization_id, table.provider)
      .where(sql`${table.status} = 'pending' AND ${table.owned_by_organization_id} IS NOT NULL`),
    index('IDX_provider_oauth_attempts_expires_at').on(table.expires_at),
  ]
);

export const github_connection_attempts = pgTable(
  'github_connection_attempts',
  {
    id: idPrimaryKeyColumn,
    kilo_user_id: text().notNull(),
    owner_type: text().$type<'user' | 'org'>().notNull(),
    owner_id: text().notNull(),
    github_app_type: text().$type<'standard' | 'lite'>().notNull(),
    return_to: text(),
    selected_installation_id: text(),
    github_user_id: text(),
    eligible_installations: jsonb(),
    completed_integration_id: uuid().references(() => platform_integrations.id, {
      onDelete: 'set null',
    }),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    consumed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('IDX_github_connection_attempts_expires_at').on(table.expires_at),
    index('IDX_github_connection_attempts_completed_integration_id').on(
      table.completed_integration_id
    ),
    check(
      'github_connection_attempts_owner_type_check',
      sql`${table.owner_type} IN ('user', 'org')`
    ),
    check(
      'github_connection_attempts_app_type_check',
      sql`${table.github_app_type} IN ('standard', 'lite')`
    ),
  ]
);

export const user_github_app_tokens = pgTable(
  'user_github_app_tokens',
  {
    id: idPrimaryKeyColumn,
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    github_app_type: text().$type<'standard' | 'lite'>().notNull().default('standard'),
    // The standard slot owns the personal identity for either credential source.
    credential_source: text()
      .$type<'github_app' | 'provided_token'>()
      .notNull()
      .default('github_app'),
    github_user_id: text().notNull(),
    github_login: text().notNull(),
    access_token_encrypted: text().notNull(),
    access_token_expires_at: timestamp({ withTimezone: true, mode: 'string' }),
    refresh_token_encrypted: text(),
    refresh_token_expires_at: timestamp({ withTimezone: true, mode: 'string' }),
    credential_version: integer().notNull().default(1),
    connection_generation: uuid(),
    revoked_at: timestamp({ withTimezone: true, mode: 'string' }),
    revocation_reason: text(),
    last_used_at: timestamp({ withTimezone: true, mode: 'string' }),
    // Legacy personal SSH commit signing key uploaded by a user, encrypted only for
    // git-token-service. New and replacement keys use signing_key_kms_key_arn instead.
    signing_key_encrypted: text(),
    // Exact Kilo-managed AWS KMS key ARN. The private key never leaves KMS; this reference is
    // resolved only from trusted authorization rows by git-token-service.
    signing_key_kms_key_arn: text(),
    signing_public_key: text(),
    signing_key_updated_at: timestamp({ withTimezone: true, mode: 'string' }),
    // Optimistic-lock and grant-binding revision for signing-key writes. It is deliberately
    // separate from credential_version: OAuth refresh discards its rotated token unless
    // credential_version is still the one it read.
    signing_key_version: integer().notNull().default(0),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_user_github_app_tokens_user_app').on(table.kilo_user_id, table.github_app_type),
    uniqueIndex('UQ_user_github_app_tokens_github_user_app').on(
      table.github_user_id,
      table.github_app_type
    ),
    index('IDX_user_github_app_tokens_signing_key_kms_key_arn')
      .on(table.signing_key_kms_key_arn)
      .where(sql`${table.signing_key_kms_key_arn} IS NOT NULL`)
      .concurrently(),
    check(
      'user_github_app_tokens_app_type_check',
      sql`${table.github_app_type} IN ('standard', 'lite')`
    ),
    check(
      'user_github_app_tokens_source_check',
      sql`(${table.credential_source} = 'github_app'
        AND ${table.access_token_expires_at} IS NOT NULL
        AND ${table.refresh_token_encrypted} IS NOT NULL
        AND ${table.refresh_token_expires_at} IS NOT NULL)
        OR (${table.credential_source} = 'provided_token'
        AND ${table.github_app_type} = 'standard'
        AND ${table.refresh_token_encrypted} IS NULL
        AND ${table.refresh_token_expires_at} IS NULL)`
    ),
    check(
      'user_github_app_tokens_signing_key_check',
      sql`(${table.signing_key_encrypted} IS NULL
        AND ${table.signing_key_kms_key_arn} IS NULL
        AND ${table.signing_public_key} IS NULL
        AND ${table.signing_key_updated_at} IS NULL)
        OR (${table.github_app_type} = 'standard'
        AND ${table.signing_public_key} IS NOT NULL
        AND ${table.signing_key_updated_at} IS NOT NULL
        AND ${table.signing_key_version} > 0
        AND ((${table.signing_key_encrypted} IS NOT NULL
          AND ${table.signing_key_kms_key_arn} IS NULL)
          OR (${table.signing_key_encrypted} IS NULL
          AND ${table.signing_key_kms_key_arn} IS NOT NULL)))`
    ),
  ]
);

export type UserGitHubAppToken = typeof user_github_app_tokens.$inferSelect;
export type NewUserGitHubAppToken = typeof user_github_app_tokens.$inferInsert;

// Retired Kilo-managed signing keys awaiting AWS KMS deletion. Deliberately holds no user
// identity: deletion needs only the exact key ARN, and rows must outlive account deletion.
export const github_signing_key_cleanups = pgTable(
  'github_signing_key_cleanups',
  {
    kms_key_arn: text().primaryKey(),
    reason: text()
      .$type<'replaced' | 'removed' | 'revoked' | 'disconnected' | 'user_deleted' | 'abandoned'>()
      .notNull(),
    attempts: integer().notNull().default(0),
    next_attempt_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [index('IDX_github_signing_key_cleanups_next_attempt_at').on(table.next_attempt_at)]
);

// Keep retired bindings until UTS acknowledges revocation. A reconnect always advances the
// connection generation; an OAuth refresh changes only credential_version.
export const user_github_forge_grants = pgTable(
  'user_github_forge_grants',
  {
    grant_id: uuid().primaryKey(),
    authorization_id: uuid().notNull(),
    connection_generation: uuid().notNull().unique('UQ_user_github_forge_grants_generation'),
    environment: text().notNull(),
    next_retire_attempt_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  table => [
    index('idx_user_github_forge_grants_retirement').on(
      table.environment,
      table.next_retire_attempt_at,
      table.grant_id
    ),
    index('idx_user_github_forge_grants_retirement_queued')
      .on(table.environment, table.next_retire_attempt_at, table.grant_id)
      .where(sql`${table.next_retire_attempt_at} < 'infinity'::timestamptz`)
      .concurrently(),
    index('idx_user_github_forge_grants_authorization').on(table.authorization_id),
  ]
);

export const platform_oauth_credentials = pgTable(
  'platform_oauth_credentials',
  {
    id: idPrimaryKeyColumn,
    platform_integration_id: uuid()
      .notNull()
      .references(() => platform_integrations.id, { onDelete: 'cascade' }),
    platform: text(),
    authorized_by_user_id: text().references(() => kilocode_users.id, { onDelete: 'cascade' }),
    provider_subject_id: text().notNull(),
    provider_subject_login: text().notNull(),
    provider_base_url: text(),
    access_token_encrypted: text().notNull(),
    access_token_expires_at: timestamp({ withTimezone: true, mode: 'string' }),
    refresh_token_encrypted: text(),
    refresh_token_expires_at: timestamp({ withTimezone: true, mode: 'string' }),
    oauth_client_secret_encrypted: text(),
    credential_version: integer().notNull().default(1),
    revoked_at: timestamp({ withTimezone: true, mode: 'string' }),
    revocation_reason: text(),
    last_used_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_platform_oauth_credentials_platform_integration_id').on(
      table.platform_integration_id
    ),
    index('IDX_platform_oauth_credentials_authorized_by_user_id').on(table.authorized_by_user_id),
    check(
      'platform_oauth_credentials_credential_version_check',
      sql`${table.credential_version} > 0`
    ),
  ]
);

export type PlatformOAuthCredential = typeof platform_oauth_credentials.$inferSelect;
export type NewPlatformOAuthCredential = typeof platform_oauth_credentials.$inferInsert;

/**
 * The lease a request holds while it exchanges a rotating OAuth refresh token
 * with a provider. One row per credential: either a `platform_oauth_credentials`
 * row (GitLab, Bitbucket) or a `user_github_app_tokens` row (GitHub user
 * authorization), never both.
 *
 * Provider refresh tokens rotate: when two requests exchange the same token,
 * one succeeds and the other is told `invalid_grant`, which looks exactly like a
 * credential the user has to reconnect. A refresh attempt that receives that
 * answer may only revoke the credential when no other exchange can be in
 * flight, and that question cannot be answered from the credential row alone.
 * Holding this lease is that answer: only the attempt that inserted or took over
 * an expired lease talks to the provider, and every other attempt reports
 * temporary unavailability without exchanging anything.
 *
 * `expires_at` and the takeover predicate use the database clock (`now()`), so
 * clock skew between worker isolates cannot let a stale attempt act. The lease
 * is released in the transaction that persists the outcome; `expires_at` only
 * covers an attempt that dies mid-exchange.
 *
 * Deliberately a separate table rather than extra columns on
 * `platform_oauth_credentials`: `GitLabOAuthCredentialRowSchema` in
 * `packages/worker-utils/src/gitlab-credential.ts` is `.strict()` and
 * `git-token-service` selects that whole row, so any column added to
 * `platform_oauth_credentials` fails GitLab/GitHub/Bitbucket credential
 * resolution closed.
 *
 * PII: there is no direct user FK, and both credential columns cascade, so
 * `softDeleteUser` and integration deletion still remove the rows.
 */
export const oauth_refresh_exchange_leases = pgTable(
  'oauth_refresh_exchange_leases',
  {
    id: idPrimaryKeyColumn,
    platform_oauth_credential_id: uuid().references(() => platform_oauth_credentials.id, {
      onDelete: 'cascade',
    }),
    user_github_app_token_id: uuid().references(() => user_github_app_tokens.id, {
      onDelete: 'cascade',
    }),
    attempt_id: text().notNull(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_oauth_refresh_exchange_leases_platform_oauth_credential_id')
      .on(table.platform_oauth_credential_id)
      .where(isNotNull(table.platform_oauth_credential_id)),
    uniqueIndex('UQ_oauth_refresh_exchange_leases_user_github_app_token_id')
      .on(table.user_github_app_token_id)
      .where(isNotNull(table.user_github_app_token_id)),
    check(
      'oauth_refresh_exchange_leases_owner_check',
      sql`num_nonnulls(${table.platform_oauth_credential_id}, ${table.user_github_app_token_id}) = 1`
    ),
    check('oauth_refresh_exchange_leases_attempt_id_check', sql`${table.attempt_id} <> ''`),
  ]
);

export type OAuthRefreshExchangeLease = typeof oauth_refresh_exchange_leases.$inferSelect;
export type NewOAuthRefreshExchangeLease = typeof oauth_refresh_exchange_leases.$inferInsert;

export const platform_access_token_credentials = pgTable(
  'platform_access_token_credentials',
  {
    id: idPrimaryKeyColumn,
    platform_integration_id: uuid().notNull(),
    owned_by_organization_id: uuid(),
    platform: text().$type<'bitbucket'>(),
    integration_type: text().$type<'workspace_access_token'>(),
    token_encrypted: text().notNull(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }),
    provider_credential_type: text()
      .notNull()
      .$type<'workspace_access_token' | 'personal_access_token' | 'project_access_token'>(),
    provider_resource_id: text(),
    provider_base_url: text(),
    authorized_by_user_id: text().references(() => kilocode_users.id, { onDelete: 'cascade' }),
    provider_metadata: jsonb(),
    provider_scopes: text().array(),
    provider_verified_at: timestamp({ withTimezone: true, mode: 'string' }),
    credential_version: integer().notNull().default(1),
    last_validated_at: timestamp({ withTimezone: true, mode: 'string' }),
    last_used_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_platform_access_token_credentials_integration_level')
      .on(table.platform_integration_id)
      .where(isNull(table.provider_resource_id)),
    uniqueIndex('UQ_platform_access_token_credentials_resource')
      .on(table.platform_integration_id, table.provider_credential_type, table.provider_resource_id)
      .where(isNotNull(table.provider_resource_id)),
    foreignKey({
      columns: [table.platform_integration_id],
      foreignColumns: [platform_integrations.id],
      name: 'FK_platform_access_token_credentials_parent',
    }).onDelete('cascade'),
    index('IDX_platform_access_token_credentials_platform_integration_id')
      .on(table.platform_integration_id)
      .concurrently(),
    index('IDX_platform_access_token_credentials_authorized_by_user_id').on(
      table.authorized_by_user_id
    ),
    check(
      'platform_access_token_credentials_credential_version_check',
      sql`${table.credential_version} > 0`
    ),
    check(
      'platform_access_token_credentials_resource_id_check',
      sql`${table.provider_resource_id} IS NULL OR ${table.provider_resource_id} <> ''`
    ),
  ]
);

export type PlatformAccessTokenCredential = typeof platform_access_token_credentials.$inferSelect;
export type NewPlatformAccessTokenCredential =
  typeof platform_access_token_credentials.$inferInsert;

/**
 * The Bitbucket Code Reviewer's UTS workflow grant, bound to the integration and workspace it was
 * given for. An owner, admin or billing manager gives it when enabling Code Reviewer;
 * `kilo_user_id` records the person who consented. The organization's Code Reviewer bot acts on
 * the grant. git-token-service accepts its token only for the live binding to the integration and
 * workspace. Disabling or disconnecting ends the grant; deleting the integration deletes the row.
 */
export const bitbucket_code_review_grants = pgTable(
  'bitbucket_code_review_grants',
  {
    id: idPrimaryKeyColumn,
    grant_id: uuid().notNull(),
    organization_id: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    platform_integration_id: uuid()
      .notNull()
      .references(() => platform_integrations.id, { onDelete: 'cascade' }),
    workspace_uuid: uuid().notNull(),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    revoked_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [
    uniqueIndex('UQ_bitbucket_code_review_grants_grant').on(table.grant_id),
    uniqueIndex('UQ_bitbucket_code_review_grants_live_integration')
      .on(table.platform_integration_id)
      .where(isNull(table.revoked_at)),
    index('IDX_bitbucket_code_review_grants_platform_integration')
      .on(table.platform_integration_id)
      .concurrently(),
    index('IDX_bitbucket_code_review_grants_organization').on(table.organization_id),
    index('IDX_bitbucket_code_review_grants_user').on(table.kilo_user_id),
  ]
);

/** Retirement outlives the binding and its organization; do not cascade these intents. */
export const bitbucket_grant_retirement_intents = pgTable(
  'bitbucket_grant_retirement_intents',
  {
    grant_id: uuid().primaryKey(),
    platform: text({
      enum: [
        BitbucketGrantRetirementPlatform.workspace,
        BitbucketGrantRetirementPlatform.codeReview,
      ],
    }).notNull(),
    organization_id: uuid().notNull(),
    platform_integration_id: uuid().notNull(),
    attempt: integer().notNull().default(0),
    next_attempt_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  table => [
    enumCheck(
      'CHK_bitbucket_grant_retirement_intents_platform',
      table.platform,
      BitbucketGrantRetirementPlatform
    ),
    index('IDX_bitbucket_grant_retirement_intents_due').on(table.next_attempt_at, table.grant_id),
    index('IDX_bitbucket_grant_retirement_intents_integration').on(
      table.platform,
      table.platform_integration_id
    ),
  ]
);

/**
 * Encrypted Slack bot credentials, one row per Slack `platform_integrations` row.
 *
 * Deliberately a separate table rather than extra columns on `platform_oauth_credentials`:
 * `GitLabOAuthCredentialRowSchema` in `packages/worker-utils/src/gitlab-credential.ts` is
 * `.strict()` and `git-token-service` selects that whole row, so any column added to
 * `platform_oauth_credentials` fails GitLab refresh closed to `reconnect_required`.
 *
 * Also deliberately not more `platform_integrations.metadata` jsonb: that column is
 * spread-merged in several places, is read wholesale for unrelated queries, and cannot
 * carry typed expiry or refresh bookkeeping.
 *
 * The refresh-bookkeeping columns (`refresh_token_encrypted`, `access_token_expires_at`,
 * `refresh_claimed_at`, `refresh_attempt_count`, `next_refresh_attempt_at`,
 * `last_refreshed_at`) are inert until Slack token rotation is enabled on the app.
 * They exist now so enabling rotation needs no further migration.
 *
 * PII: there is no direct user FK. User-owned rows are removed by the
 * `platform_integrations` cascade, which `softDeleteUser` already triggers by deleting
 * that user's `platform_integrations`. Org-owned rows correctly survive user deletion.
 */
export const slack_oauth_credentials = pgTable(
  'slack_oauth_credentials',
  {
    id: idPrimaryKeyColumn,
    platform_integration_id: uuid()
      .notNull()
      .references(() => platform_integrations.id, { onDelete: 'cascade' }),
    // Slack workspace ID (`T...`). Mirrors platform_integrations.platform_installation_id
    // and is part of the encryption AAD, so it must not be updated in place.
    slack_team_id: text().notNull(),
    slack_enterprise_id: text(),
    is_enterprise_install: boolean().notNull().default(false),
    bot_user_id: text(),
    access_token_encrypted: text().notNull(),
    // Null while tokens are long-lived; populated from `expires_in` once rotation is on.
    access_token_expires_at: timestamp({ withTimezone: true, mode: 'string' }),
    // Null until rotation is enabled on the Slack app.
    refresh_token_encrypted: text(),
    // Scopes Slack actually granted, as opposed to the scopes we asked for. Null until
    // the install path can observe the real OAuth response; see getMissingSlackScopes.
    granted_scopes: text().array(),
    credential_version: integer().notNull().default(1),
    // Refresh lease/backoff bookkeeping for the Step 4 cron sweep.
    refresh_claimed_at: timestamp({ withTimezone: true, mode: 'string' }),
    refresh_attempt_count: integer().notNull().default(0),
    next_refresh_attempt_at: timestamp({ withTimezone: true, mode: 'string' }),
    last_refreshed_at: timestamp({ withTimezone: true, mode: 'string' }),
    revoked_at: timestamp({ withTimezone: true, mode: 'string' }),
    revocation_reason: text(),
    last_used_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_slack_oauth_credentials_platform_integration_id').on(
      table.platform_integration_id
    ),
    index('IDX_slack_oauth_credentials_slack_team_id').on(table.slack_team_id),
    // Supports the Step 4 cron sweep: claim live rows nearing expiry.
    index('IDX_slack_oauth_credentials_refresh_due')
      .on(table.access_token_expires_at)
      .where(isNull(table.revoked_at)),
    check('slack_oauth_credentials_credential_version_check', sql`${table.credential_version} > 0`),
    check(
      'slack_oauth_credentials_refresh_attempt_count_check',
      sql`${table.refresh_attempt_count} >= 0`
    ),
    check('slack_oauth_credentials_slack_team_id_check', sql`${table.slack_team_id} <> ''`),
  ]
);

export type SlackOAuthCredential = typeof slack_oauth_credentials.$inferSelect;
export type NewSlackOAuthCredential = typeof slack_oauth_credentials.$inferInsert;

export const code_indexing_search = pgTable(
  'code_indexing_search',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    organization_id: uuid().notNull(),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id),
    query: text().notNull(),
    project_id: text().notNull(),
    metadata: jsonb().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('IDX_code_indexing_search_organization_id').on(table.organization_id),
    index('IDX_code_indexing_search_kilo_user_id').on(table.kilo_user_id),
    index('IDX_code_indexing_search_project_id').on(table.organization_id, table.project_id),
    index('IDX_code_indexing_search_created_at').on(table.created_at),
  ]
);

export type CodeIndexingSearch = typeof code_indexing_search.$inferSelect;

export const code_indexing_manifest = pgTable(
  'code_indexing_manifest',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    organization_id: uuid().notNull(),
    kilo_user_id: text().references(() => kilocode_users.id),
    project_id: text().notNull(),
    git_branch: text().notNull(),
    file_hash: text().notNull(),
    file_path: text().notNull(),
    chunk_count: integer().notNull(),
    total_lines: integer(),
    total_ai_lines: integer(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('IDX_code_indexing_manifest_organization_id').on(table.organization_id),
    index('IDX_code_indexing_manifest_kilo_user_id').on(table.kilo_user_id),
    index('IDX_code_indexing_manifest_project_id').on(table.project_id),
    index('IDX_code_indexing_manifest_git_branch').on(table.git_branch),
    index('IDX_code_indexing_manifest_created_at').on(table.created_at),
    // Covering composite index for manifest aggregation queries that filter by
    // (organization_id, project_id, git_branch) and order by file_path, file_hash
    index('IDX_code_indexing_manifest_org_project_branch_path_hash')
      .on(
        table.organization_id,
        table.project_id,
        table.git_branch,
        table.file_path,
        table.file_hash,
        table.total_lines,
        table.total_ai_lines
      )
      .concurrently(),
    index('IDX_code_indexing_manifest_org_project_path_created')
      .on(table.organization_id, table.project_id, table.file_path, table.created_at)
      .concurrently(),
    index('IDX_code_indexing_manifest_org_project_branch_created')
      .on(table.organization_id, table.project_id, table.git_branch, table.created_at)
      .concurrently(),
    // Unique index to prevent race conditions during concurrent indexing
    // Using unique constraint with nullsNotDistinct to treat NULL values as equal
    unique('UQ_code_indexing_manifest_org_user_project_hash_branch')
      .on(
        table.organization_id,
        table.kilo_user_id,
        table.project_id,
        table.file_path,
        table.git_branch
      )
      .nullsNotDistinct(),
  ]
);

export type CodeIndexingManifest = typeof code_indexing_manifest.$inferSelect;

export const agent_configs = pgTable(
  'agent_configs',
  {
    id: idPrimaryKeyColumn,
    // Ownership: exactly one must be set (org OR user)
    owned_by_organization_id: uuid().references(() => organizations.id, {
      onDelete: 'cascade',
    }),
    owned_by_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'cascade',
    }),

    // Agent type (examples: 'code_review', 'security_scan')
    agent_type: text().notNull(),

    // Platform (examples: 'github', 'gitlab', 'bitbucket', 'all')
    platform: text().notNull(),

    // Agent configuration (JSONB for flexibility)
    // Example for code_review:
    // {
    //   "review_style": "balanced",
    //   "focus_areas": ["security", "performance"],
    //   "model_slug": "anthropic/claude-4.5-sonnet",
    //   "custom_instructions": "..."
    // }
    config: jsonb().$type<CodeReviewAgentConfig | Record<string, unknown>>().notNull().default({}),

    // Status
    is_enabled: boolean().notNull().default(true),

    // Generic runtime state (e.g. security_scan agents store { last_synced_at: string })
    runtime_state: jsonb().$type<Record<string, unknown>>().default({}),

    // Metadata
    created_by: text().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),

    // Optimistic concurrency revision for compare-and-set config saves.
    config_revision: integer().notNull().default(1),
  },
  table => [
    // Unique constraints for org and user ownership
    unique('UQ_agent_configs_org_agent_platform').on(
      table.owned_by_organization_id,
      table.agent_type,
      table.platform
    ),
    unique('UQ_agent_configs_user_agent_platform').on(
      table.owned_by_user_id,
      table.agent_type,
      table.platform
    ),
    // Indexes
    index('IDX_agent_configs_org_id').on(table.owned_by_organization_id),
    index('IDX_agent_configs_owned_by_user_id').on(table.owned_by_user_id),
    index('IDX_agent_configs_agent_type').on(table.agent_type),
    index('IDX_agent_configs_platform').on(table.platform),
    // Owner check constraint (exactly one must be set)
    check(
      'agent_configs_owner_check',
      sql`(
        (${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL)
      )`
    ),
    check(
      'agent_configs_agent_type_check',
      sql`${table.agent_type} IN ('code_review', 'auto_triage', 'auto_fix', 'security_scan')`
    ),
    check('agent_configs_config_revision_check', sql`${table.config_revision} >= 1`),
  ]
);

export const work_grant_root_retirements = pgTable(
  'work_grant_root_retirements',
  {
    grant_id: uuid().primaryKey(),
    target: text().notNull(),
    authorizer_id: text(),
    due_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [index('idx_work_grant_root_retirements_due').on(table.due_at, table.grant_id)]
);

// Per-organization dismissals of adoption recommendations. The recommendation
// rules themselves live in code; this table only records which suggestions an
// organization has explicitly dismissed so we stop showing them.
export const organization_recommendation_dismissals = pgTable(
  'organization_recommendation_dismissals',
  {
    id: idPrimaryKeyColumn,
    owned_by_organization_id: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    // Stable recommendation rule key (defined in code), e.g. 'org-sso-not-configured'.
    recommendation_key: text().notNull(),
    // Who dismissed it. Nullable + set null on user delete so the dismissal persists.
    dismissed_by_user_id: text().references(() => kilocode_users.id, { onDelete: 'set null' }),
    dismissed_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    unique('UQ_org_recommendation_dismissals_org_key').on(
      table.owned_by_organization_id,
      table.recommendation_key
    ),
  ]
);

export type OrganizationRecommendationDismissal =
  typeof organization_recommendation_dismissals.$inferSelect;

// Partitioned daily on created_at in the migration; Drizzle cannot express it.
// `apps/web/src/lib/integrations/db/webhook-event-partitions.ts` creates future
// partitions and drops ones past retention.
//
// No foreign keys to kilocode_users or organizations: creating, detaching or
// dropping a partition of a table with those keys locks both referenced tables,
// and the drop takes ACCESS EXCLUSIVE on them. User deletion removes these rows
// explicitly, and retention bounds anything else.
//
// Deduplication lives in `webhook_event_signatures`: a unique key on a
// partitioned table must include created_at, which a redelivery does not share.
export const webhook_events_v2 = pgTable(
  'webhook_events_v2',
  {
    id: uuid()
      .notNull()
      .default(sql`pg_catalog.gen_random_uuid()`),
    owned_by_organization_id: uuid(),
    owned_by_user_id: text(),
    platform: text().notNull(),
    event_type: text().notNull(),
    event_action: text(),
    // NULL for GitHub and GitLab, whose payload and headers are stored in R2
    // (apps/web/src/lib/r2/webhook-events.ts), unless that bucket or its key is
    // not configured yet. Bitbucket stores its identity and observation here,
    // and readers filter on it.
    payload: jsonb(),
    headers: jsonb(),
    processed: boolean().notNull().default(false),
    processed_at: timestamp({ withTimezone: true, mode: 'string' }),
    handlers_triggered: text().array().default([]).notNull(),
    errors: jsonb(),
    event_signature: text().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    primaryKey({ columns: [table.id, table.created_at] }),
    index('IDX_webhook_events_v2_owned_by_org_id_created_at').on(
      table.owned_by_organization_id,
      table.created_at
    ),
    index('IDX_webhook_events_v2_owned_by_user_id_created_at').on(
      table.owned_by_user_id,
      table.created_at
    ),
    check(
      'webhook_events_v2_owner_check',
      sql`(
        (${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL)
      )`
    ),
  ]
);

// One row per accepted webhook delivery. Claiming the signature in the same
// transaction as the event insert is how redeliveries are rejected. No foreign
// key to webhook_events_v2, so its partitions can be dropped freely.
export const webhook_event_signatures = pgTable(
  'webhook_event_signatures',
  {
    event_signature: text().notNull().primaryKey(),
    webhook_event_id: uuid().notNull(),
    webhook_event_created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [index('IDX_webhook_event_signatures_created_at').on(table.created_at)]
);

// ============ WEBHOOK TRIGGERS ============
// Registry for webhook triggers - PostgreSQL is listing/ownership index only
// Authoritative config data lives in the worker's TriggerDO

export const cloud_agent_webhook_triggers = pgTable(
  'cloud_agent_webhook_triggers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    trigger_id: text('trigger_id').notNull(),
    user_id: text('user_id').references(() => kilocode_users.id, {
      onDelete: 'cascade',
    }),
    organization_id: uuid('organization_id').references(() => organizations.id, {
      onDelete: 'cascade',
    }),
    target_type: text('target_type').notNull().default('cloud_agent'),
    cloud_agent_session_id: text('cloud_agent_session_id'),
    // KiloClaw Chat target: which instance to send messages to
    kiloclaw_instance_id: uuid('kiloclaw_instance_id').references(() => kiloclaw_instances.id),
    // Activation mode: 'webhook' (default) or 'scheduled' (cron-based)
    activation_mode: text('activation_mode').notNull().default('webhook'),
    // Scheduled trigger fields (only applicable when activation_mode = 'scheduled')
    cron_expression: text('cron_expression'),
    cron_timezone: text('cron_timezone').default('UTC'),
    // Cloud Agent target fields (nullable — only required when target_type = 'cloud_agent')
    github_repo: text('github_repo'),
    is_active: boolean('is_active').notNull().default(true),
    // Profile reference - resolved at runtime in the worker via Hyperdrive
    // ON DELETE RESTRICT prevents deletion of profiles referenced by triggers
    // Optional. Runtime resolves repository and default profiles when omitted.
    profile_id: uuid('profile_id').references(() => agent_environment_profiles.id, {
      onDelete: 'restrict',
    }),
    created_at: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    // Unique indexes (partial) - trigger_id must be unique per user or per org
    uniqueIndex('UQ_cloud_agent_webhook_triggers_user_trigger')
      .on(table.user_id, table.trigger_id)
      .where(isNotNull(table.user_id)),
    uniqueIndex('UQ_cloud_agent_webhook_triggers_org_trigger')
      .on(table.organization_id, table.trigger_id)
      .where(isNotNull(table.organization_id)),
    // Indexes
    index('IDX_cloud_agent_webhook_triggers_user').on(table.user_id),
    index('IDX_cloud_agent_webhook_triggers_org').on(table.organization_id),
    index('IDX_cloud_agent_webhook_triggers_active').on(table.is_active),
    index('IDX_cloud_agent_webhook_triggers_profile').on(table.profile_id),
    // Owner check constraint - exactly one must be set
    check(
      'CHK_cloud_agent_webhook_triggers_owner',
      sql`(
        (${table.user_id} IS NOT NULL AND ${table.organization_id} IS NULL) OR
        (${table.user_id} IS NULL AND ${table.organization_id} IS NOT NULL)
      )`
    ),
    // Cloud Agent triggers require github_repo
    check(
      'CHK_cloud_agent_webhook_triggers_cloud_agent_fields',
      sql`(
        ${table.target_type} != 'cloud_agent' OR
        ${table.github_repo} IS NOT NULL
      )`
    ),
    // KiloClaw Chat triggers require kiloclaw_instance_id
    check(
      'CHK_cloud_agent_webhook_triggers_kiloclaw_fields',
      sql`(
        ${table.target_type} != 'kiloclaw_chat' OR
        ${table.kiloclaw_instance_id} IS NOT NULL
      )`
    ),
    check(
      'CHK_cloud_agent_webhook_triggers_existing_chat_fields',
      sql`(
        (${table.target_type} = 'cloud_agent_chat' AND ${table.cloud_agent_session_id} IS NOT NULL
          AND ${table.github_repo} IS NULL AND ${table.profile_id} IS NULL
          AND ${table.kiloclaw_instance_id} IS NULL) OR
        (${table.target_type} != 'cloud_agent_chat' AND ${table.cloud_agent_session_id} IS NULL)
      )`
    ),
    // Scheduled triggers require cron_expression
    check(
      'CHK_cloud_agent_webhook_triggers_scheduled_fields',
      sql`(
        ${table.activation_mode} != 'scheduled' OR
        ${table.cron_expression} IS NOT NULL
      )`
    ),
  ]
);

export type WebhookTrigger = typeof cloud_agent_webhook_triggers.$inferSelect;
export type NewWebhookTrigger = typeof cloud_agent_webhook_triggers.$inferInsert;

export const magic_link_tokens = pgTable(
  'magic_link_tokens',
  {
    token_hash: text().primaryKey().notNull(),
    email: text().notNull(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    consumed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    attempts: integer().default(0).notNull(),
    legacy_attempts: integer().default(0).notNull(),
    reserved_until: timestamp({ withTimezone: true, mode: 'string' }),
    purpose: text()
      .default('magic_link')
      .notNull()
      .$type<
        | 'magic_link'
        | 'sign_in_code'
        | 'data_export_download'
        | 'sign_in_method_change'
        | 'passkey_enrollment'
        | 'account_deletion'
        | 'account_link'
        | 'passkey_management'
      >(),
    challenge_id: uuid(),
  },
  table => [
    index('idx_magic_link_tokens_email').on(table.email),
    index('idx_magic_link_tokens_expires_at').on(table.expires_at),
    index('idx_magic_link_tokens_email_purpose_expires_at')
      .on(table.email, table.purpose, table.expires_at)
      .concurrently(),
    uniqueIndex('UQ_magic_link_tokens_challenge_id')
      .on(table.challenge_id)
      .concurrently()
      .where(sql`${table.challenge_id} IS NOT NULL`),
    index('IDX_magic_link_tokens_unconsumed_normalized_email')
      .on(normalizedEmailSql(table.email))
      .where(sql`${table.consumed_at} IS NULL`)
      .concurrently(),
    check('check_expires_at_future', sql`${table.expires_at} > ${table.created_at}`),
    // `purpose` decides what a token may authorize, so an unknown value must never
    // reach a consumer that matches on the known set. The column is plain text, so
    // without this constraint the union above is a compile-time fiction.
    check(
      'check_magic_link_tokens_purpose',
      sql`${table.purpose} IN ('magic_link', 'sign_in_code', 'data_export_download', 'sign_in_method_change', 'passkey_enrollment', 'account_deletion', 'account_link', 'passkey_management')`
    ),
  ]
);

export type MagicLinkToken = typeof magic_link_tokens.$inferSelect;

export const passkey_credentials = pgTable(
  'passkey_credentials',
  {
    id: uuid().primaryKey().defaultRandom(),
    // A user id is an arbitrary string, not necessarily a UUID (OAuth ids are
    // `oauth/...`), so this is text like every other user-id reference.
    kilo_user_id: text().notNull(),
    // base64url of the raw WebAuthn credential id.
    credential_id: text().notNull(),
    // base64url COSE key the assertion signature is checked against.
    public_key: text().notNull(),
    sign_count: integer().default(0).notNull(),
    transports: text().array(),
    device_type: text(),
    backed_up: boolean().default(false).notNull(),
    aaguid: text(),
    name: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    last_used_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [
    // A credential id belongs to exactly one user.
    uniqueIndex('UQ_passkey_credentials_credential_id').on(table.credential_id),
    index('idx_passkey_credentials_kilo_user_id').on(table.kilo_user_id),
  ]
);

export type PasskeyCredential = typeof passkey_credentials.$inferSelect;
export type NewPasskeyCredential = typeof passkey_credentials.$inferInsert;

export const passkey_challenges = pgTable(
  'passkey_challenges',
  {
    // The opaque `challengeId` the client echoes back; the server looks the
    // challenge up by it, so the client never supplies the challenge itself.
    id: uuid().primaryKey(),
    challenge: text().notNull(),
    kind: text().notNull().$type<'registration' | 'authentication'>(),
    // Null for usernameless authentication.
    kilo_user_id: text(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    consumed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('idx_passkey_challenges_expires_at').on(table.expires_at),
    // Account deletion removes this user's open challenges; without the index
    // that delete is a sequential scan of every ceremony ever minted.
    index('idx_passkey_challenges_kilo_user_id').on(table.kilo_user_id),
    // `kind` decides which ceremony a challenge may authorize, so an unknown
    // value must never reach a consumer that matches on the known set. The
    // column is plain text, so without this constraint the union is a fiction.
    check(
      'check_passkey_challenges_kind',
      sql`${table.kind} IN ('registration', 'authentication')`
    ),
  ]
);

export type PasskeyChallenge = typeof passkey_challenges.$inferSelect;
export type NewPasskeyChallenge = typeof passkey_challenges.$inferInsert;

/**
 * One-time sign-in tickets minted by a verified passkey assertion and redeemed
 * by the sign-in provider to establish a session. Only the SHA-256 hash of the
 * ticket is stored, and a redemption consumes the row atomically, so a stolen
 * `ticket_hash` alone cannot be replayed.
 */
export const passkey_sign_in_tickets = pgTable(
  'passkey_sign_in_tickets',
  {
    id: uuid().primaryKey().defaultRandom(),
    ticket_hash: text().notNull(),
    kilo_user_id: text().notNull(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    consumed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_passkey_sign_in_tickets_ticket_hash').on(table.ticket_hash),
    // The device-auth cleanup cron deletes tickets past `expires_at` once a day,
    // so a full day of tickets is present when it runs; without the index that
    // delete is a sequential scan of every ticket minted since the last run.
    index('idx_passkey_sign_in_tickets_expires_at').on(table.expires_at),
    // Account deletion removes this user's tickets; without the index that
    // delete is a sequential scan of every ticket ever minted.
    index('idx_passkey_sign_in_tickets_kilo_user_id').on(table.kilo_user_id),
  ]
);

export type PasskeySignInTicket = typeof passkey_sign_in_tickets.$inferSelect;
export type NewPasskeySignInTicket = typeof passkey_sign_in_tickets.$inferInsert;

export const web_browser_authorities = pgTable(
  'web_browser_authorities',
  {
    binding_hash: text().primaryKey(),
    generation: uuid().notNull(),
    state: text({ enum: ['initial', 'live', 'ended'] }).notNull(),
    family: text({ enum: ['uts', 'nextauth'] }),
    credential_hash: text(),
    user_id: text(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    binding_expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    reservation_hash: text(),
    reservation_action: text({ enum: ['issue', 'end', 'end_all'] }),
    reservation_rotated: boolean().default(false).notNull(),
    reservation_expires_at: timestamp({ withTimezone: true, mode: 'string' }),
    last_end_hash: text(),
  },
  table => [
    index('idx_web_browser_authorities_binding_expiry').on(table.binding_expires_at),
    index('idx_web_browser_authorities_user_id').on(table.user_id),
  ]
);

export const web_browser_continuations = pgTable(
  'web_browser_continuations',
  {
    proof_hash: text().primaryKey(),
    binding_hash: text()
      .notNull()
      .references(() => web_browser_authorities.binding_hash, { onDelete: 'cascade' }),
    generation: uuid().notNull(),
    kind: text({
      enum: [
        'oauth_start',
        'uts_start',
        'legacy_sign_in',
        'passkey_start',
        'passkey_current',
        'sign_out',
      ],
    }).notNull(),
    user_id: text(),
    captcha_guid: uuid(),
    facts: jsonb(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
  },
  table => [
    index('idx_web_browser_continuations_binding').on(table.binding_hash),
    index('idx_web_browser_continuations_expires_at').on(table.expires_at),
    index('idx_web_browser_continuations_user_id').on(table.user_id),
    index('idx_web_browser_continuations_captcha_guid').on(table.captcha_guid),
    index('idx_web_browser_continuations_retirement_due')
      .on(sql`("facts"->>'environment')`, sql`("facts"->>'retryAt')`, table.expires_at)
      .where(sql`starts_with(${table.proof_hash}, 'uts-session-retirement:')`)
      .concurrently(),
  ]
);

/**
 * A one-time WebAuthn challenge for session-bound MFA step-up.
 *
 * `session_id_hash` is the SHA-256 of the server-only `webSessionId` claim, so
 * a challenge minted for one browser session cannot be completed by another.
 * `purpose:'operation'` additionally binds the challenge to one sensitive
 * action through `action_binding_hash`; a plain session challenge leaves that
 * column null.
 */
export const session_step_up_challenges = pgTable(
  'session_step_up_challenges',
  {
    id: uuid().primaryKey(),
    challenge: text().notNull(),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    session_id_hash: text().notNull(),
    purpose: text().notNull().$type<'session' | 'operation'>(),
    action_binding_hash: text(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    consumed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('idx_session_step_up_challenges_expires_at').on(table.expires_at),
    index('idx_session_step_up_challenges_kilo_user_id').on(table.kilo_user_id),
    check(
      'check_session_step_up_challenges_purpose',
      sql`${table.purpose} IN ('session', 'operation')`
    ),
    check(
      'check_session_step_up_challenges_action_binding',
      sql`(${table.purpose} = 'operation') = (${table.action_binding_hash} IS NOT NULL)`
    ),
  ]
);

export type SessionStepUpChallenge = typeof session_step_up_challenges.$inferSelect;
export type NewSessionStepUpChallenge = typeof session_step_up_challenges.$inferInsert;

/**
 * A verified, session-bound MFA proof. The row is opaque to clients: only its
 * state (fresh, expired, revoked, consumed) is ever evaluated. A session proof
 * authorizes ordinary privileged actions for `STEP_UP_ORDINARY_TTL`; an
 * operation proof is single-use and bound to one action through
 * `action_binding_hash`.
 */
export const session_step_up_proofs = pgTable(
  'session_step_up_proofs',
  {
    id: uuid().primaryKey().defaultRandom(),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    session_id_hash: text().notNull(),
    method: text().notNull().$type<'webauthn_uv'>(),
    passkey_credential_id: uuid()
      .notNull()
      .references(() => passkey_credentials.id, { onDelete: 'cascade' }),
    purpose: text().notNull().$type<'session' | 'operation'>(),
    action_binding_hash: text(),
    verified_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    consumed_at: timestamp({ withTimezone: true, mode: 'string' }),
    revoked_at: timestamp({ withTimezone: true, mode: 'string' }),
    revoked_reason: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('idx_session_step_up_proofs_user_session_expires').on(
      table.kilo_user_id,
      table.session_id_hash,
      table.expires_at
    ),
    // The operation lookup matches user + session + binding hash; without this
    // index the claim scans every proof of the session.
    index('idx_session_step_up_proofs_user_session_binding')
      .on(table.kilo_user_id, table.session_id_hash, table.action_binding_hash)
      .concurrently(),
    index('idx_session_step_up_proofs_expires_at').on(table.expires_at),
    index('idx_session_step_up_proofs_passkey_credential_id').on(table.passkey_credential_id),
    check('check_session_step_up_proofs_method', sql`${table.method} IN ('webauthn_uv')`),
    check(
      'check_session_step_up_proofs_purpose',
      sql`${table.purpose} IN ('session', 'operation')`
    ),
    check(
      'check_session_step_up_proofs_action_binding',
      sql`(${table.purpose} = 'operation') = (${table.action_binding_hash} IS NOT NULL)`
    ),
  ]
);

export type SessionStepUpProof = typeof session_step_up_proofs.$inferSelect;
export type NewSessionStepUpProof = typeof session_step_up_proofs.$inferInsert;

export type WebhookEventV2 = typeof webhook_events_v2.$inferSelect;

// ============ MODEL STATS ============
// Cached model data from OpenRouter and external benchmarks

// Zod schemas for runtime validation of JSONB data
export const ModelStatsBenchmarksSchema = z
  .object({
    enkrypt: EnkryptBenchmarkSchema.optional(),
    artificialAnalysis: z
      .object({
        codingIndex: z.number().optional(),
        liveCodeBench: z.number().optional(),
        sciCode: z.number().optional(),
        terminalBenchHard: z.number().optional(),
        lcr: z.number().optional(),
        ifBench: z.number().optional(),
        timeToFirstTokenSeconds: z.number().optional(),
        lastUpdated: z.string().optional(),
      })
      .optional(),
    kiloBench: z
      .object({
        overallScore: z.number(),
        evals: z.record(
          z.string(),
          z.object({
            taskSource: z.string(),
            displayName: z.string().optional(),
            overallScore: z.number(),
            totalScore: z.number(),
            avgCostUsd: z.number().nullable(),
            avgInputTokens: z.number().nullable(),
            avgOutputTokens: z.number().nullable(),
            avgCacheReadTokens: z.number().nullable(),
            avgExecutionMs: z.number().nullable(),
            nTotalTrials: z.number(),
            nAttempts: z.number().nullable().optional(),
            avgAttemptCostUsd: z.number().nullable().optional(),
            avgAttemptInputTokens: z.number().nullable().optional(),
            avgAttemptOutputTokens: z.number().nullable().optional(),
            avgAttemptCacheReadTokens: z.number().nullable().optional(),
            nErrored: z.number(),
            lastPromotedAt: z.string(),
          })
        ),
      })
      .optional(),
  })
  .optional();

export const ModelStatsChartDataSchema = z
  .object({
    weeklyTokenUsage: z
      .object({
        dataPoints: z.array(
          z.object({
            date: z.string(),
            tokens: z.number(),
          })
        ),
        lastUpdated: z.string(),
      })
      .optional(),
    modeRankings: z
      .object({
        architect: z.number().optional(),
        code: z.number().optional(),
        ask: z.number().optional(),
        debug: z.number().optional(),
        orchestrator: z.number().optional(),
        lastUpdated: z.string(),
      })
      .optional(),
  })
  .optional();

// TypeScript types inferred from Zod schemas
export type ModelStatsBenchmarks = z.infer<typeof ModelStatsBenchmarksSchema>;
export type ModelStatsChartData = z.infer<typeof ModelStatsChartDataSchema>;

export const modelStats = pgTable(
  'model_stats',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    isActive: boolean('is_active').default(true),
    isFeatured: boolean('is_featured').default(false).notNull(),
    isStealth: boolean('is_stealth').default(false).notNull(),
    isRecommended: boolean('is_recommended').default(false).notNull(),

    // ============ IDENTIFIERS ============
    openrouterId: text('openrouter_id').notNull().unique(),
    slug: text('slug').unique(),
    aaSlug: text('aa_slug'),

    // ============ CORE DISPLAY DATA ============
    name: text('name').notNull(),
    description: text('description'),
    modelCreator: text('model_creator'),
    creatorSlug: text('creator_slug'),
    releaseDate: date('release_date'),

    // ============ DENORMALIZED FIELDS (for fast queries/sorts) ============
    // Pricing (from OpenRouter)
    priceInput: decimal('price_input', { precision: 10, scale: 6 }),
    priceOutput: decimal('price_output', { precision: 10, scale: 6 }),

    // Performance (from Artificial Analysis)
    codingIndex: decimal('coding_index', { precision: 5, scale: 2 }),
    speedTokensPerSec: decimal('speed_tokens_per_sec', {
      precision: 8,
      scale: 2,
    }),

    // Technical specs (from OpenRouter)
    contextLength: integer('context_length'),
    maxOutputTokens: integer('max_output_tokens'),
    inputModalities: text('input_modalities').array(),

    // ============ COMPLETE DATA BLOBS ============
    openrouterData: jsonb('openrouter_data').$type<OpenRouterModel>().notNull(),
    benchmarks: jsonb('benchmarks').$type<ModelStatsBenchmarks>(),

    // ============ CHART DATA ============
    chartData: jsonb('chart_data').$type<ModelStatsChartData>(),

    // ============ METADATA ============
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    // Indexes for common queries
    index('IDX_model_stats_openrouter_id').on(table.openrouterId),
    index('IDX_model_stats_slug').on(table.slug),
    index('IDX_model_stats_is_active').on(table.isActive),
    index('IDX_model_stats_creator_slug').on(table.creatorSlug),

    // Indexes for sorting/filtering
    index('IDX_model_stats_price_input').on(table.priceInput),
    index('IDX_model_stats_coding_index').on(table.codingIndex),
    index('IDX_model_stats_context_length').on(table.contextLength),
  ]
);

export type ModelStats = typeof modelStats.$inferSelect;
export type NewModelStats = typeof modelStats.$inferInsert;

export type { EnkryptSyncOutcome };

export const enkrypt_sync_state = pgTable(
  'enkrypt_sync_state',
  {
    job_name: text('job_name').$type<'enkrypt'>().primaryKey(),
    attempt_id: uuid('attempt_id'),
    last_attempt_at: timestamp('last_attempt_at', { withTimezone: true, mode: 'string' }),
    last_completed_at: timestamp('last_completed_at', { withTimezone: true, mode: 'string' }),
    last_success_at: timestamp('last_success_at', { withTimezone: true, mode: 'string' }),
    last_outcome: text('last_outcome').$type<EnkryptSyncOutcome>(),
    last_failure_category: text('last_failure_category').$type<EnkryptFailureCategory>(),
    last_counts: jsonb('last_counts').$type<EnkryptSyncCounts>(),
    last_success_counts: jsonb('last_success_counts').$type<EnkryptSyncCounts>(),
    verified_models: jsonb('verified_models').$type<EnkryptVerifications>().notNull().default({}),
    baseline_matched_count: integer('baseline_matched_count'),
  },
  table => [
    check('enkrypt_sync_state_singleton', sql`${table.job_name} = 'enkrypt'`),
    check(
      'enkrypt_sync_state_outcome',
      sql`${table.last_outcome} IN ('running', 'succeeded', 'failed')`
    ),
    check('enkrypt_sync_state_baseline', sql`${table.baseline_matched_count} >= 0`),
  ]
);

export type EnkryptSyncState = typeof enkrypt_sync_state.$inferSelect;
export type NewEnkryptSyncState = typeof enkrypt_sync_state.$inferInsert;

export const model_eval_ingestions = pgTable(
  'model_eval_ingestions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    bench_eval_name: text('bench_eval_name').notNull().unique(),
    bench_eval_url: text('bench_eval_url').notNull(),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    model_stats_id: uuid('model_stats_id').references(() => modelStats.id),
    variant: text('variant'),
    task_source: text('task_source').notNull(),
    n_total_trials: integer('n_total_trials').notNull(),
    n_attempts: integer('n_attempts'),
    total_score: decimal('total_score', { precision: 14, scale: 6, mode: 'number' }).notNull(),
    overall_score: decimal('overall_score', { precision: 12, scale: 8, mode: 'number' }).notNull(),
    n_errored: integer('n_errored').notNull(),
    avg_cost_microdollars: bigint('avg_cost_microdollars', { mode: 'number' }),
    total_cost_microdollars: bigint('total_cost_microdollars', { mode: 'number' }),
    avg_input_tokens: integer('avg_input_tokens'),
    total_input_tokens: bigint('total_input_tokens', { mode: 'number' }),
    avg_output_tokens: integer('avg_output_tokens'),
    total_output_tokens: bigint('total_output_tokens', { mode: 'number' }),
    avg_cache_read_tokens: integer('avg_cache_read_tokens'),
    total_cache_read_tokens: bigint('total_cache_read_tokens', { mode: 'number' }),
    avg_execution_ms: integer('avg_execution_ms'),
    promoted_at: timestamp('promoted_at', { withTimezone: true, mode: 'string' }).notNull(),
    promoted_by_email: text('promoted_by_email').notNull(),
    promotion_note: text('promotion_note'),
    created_at: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  table => [
    index('IDX_model_eval_ingestions_lookup').on(
      table.provider,
      table.model,
      table.variant,
      table.task_source,
      table.promoted_at
    ),
    index('IDX_model_eval_ingestions_model_stats').on(table.model_stats_id),
    index('IDX_model_eval_ingestions_promoted_by_email_lower').on(
      sql`LOWER(${table.promoted_by_email})`
    ),
  ]
);

export type ModelEvalIngestion = typeof model_eval_ingestions.$inferSelect;
export type NewModelEvalIngestion = typeof model_eval_ingestions.$inferInsert;

export const MODELS_BY_PROVIDER_ADMIN_URL = '/admin/sync-providers';

export const contributor_champion_contributors = pgTable(
  'contributor_champion_contributors',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    github_login: text().notNull(),
    github_profile_url: text().notNull(),
    github_user_id: bigint({ mode: 'number' }),
    first_contribution_at: timestamp({ withTimezone: true, mode: 'string' }),
    last_contribution_at: timestamp({ withTimezone: true, mode: 'string' }),
    all_time_contributions: integer().notNull().default(0),
    manual_email: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_contributor_champion_contributors_github_login').on(table.github_login),
    index('IDX_contributor_champion_contributors_last_contribution_at').on(
      table.last_contribution_at
    ),
    index('IDX_contributor_champion_contributors_manual_email').on(table.manual_email),
  ]
);

export type ContributorChampionContributor = typeof contributor_champion_contributors.$inferSelect;

export const contributor_champion_events = pgTable(
  'contributor_champion_events',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    contributor_id: uuid()
      .notNull()
      .references(() => contributor_champion_contributors.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    repo_full_name: text().notNull(),
    github_pr_number: integer().notNull(),
    github_pr_url: text().notNull(),
    github_pr_title: text().notNull(),
    github_author_login: text().notNull(),
    github_author_email: text(),
    merged_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    unique('UQ_contributor_champion_events_repo_pr').on(
      table.repo_full_name,
      table.github_pr_number
    ),
    index('IDX_contributor_champion_events_contributor_id').on(table.contributor_id),
    index('IDX_contributor_champion_events_merged_at').on(table.merged_at),
    index('IDX_contributor_champion_events_author_email').on(table.github_author_email),
  ]
);

export type ContributorChampionEvent = typeof contributor_champion_events.$inferSelect;

export const contributor_champion_memberships = pgTable(
  'contributor_champion_memberships',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    contributor_id: uuid()
      .notNull()
      .references(() => contributor_champion_contributors.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    selected_tier: text().$type<ContributorChampionTier>(),
    enrolled_tier: text().$type<ContributorChampionTier>(),
    enrolled_at: timestamp({ withTimezone: true, mode: 'string' }),
    credit_amount_microdollars: bigint({ mode: 'number' }).default(0).notNull(),
    credits_last_granted_at: timestamp({ withTimezone: true, mode: 'string' }),
    credits_window_granted_microdollars: bigint({ mode: 'number' }).default(0).notNull(),
    linked_kilo_user_id: text().references(() => kilocode_users.id, { onDelete: 'set null' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_contributor_champion_memberships_contributor_id').on(table.contributor_id),
    check(
      'contributor_champion_memberships_selected_tier_check',
      sql`${table.selected_tier} IS NULL OR ${table.selected_tier} IN ('contributor', 'ambassador', 'champion')`
    ),
    check(
      'contributor_champion_memberships_enrolled_tier_check',
      sql`${table.enrolled_tier} IS NULL OR ${table.enrolled_tier} IN ('contributor', 'ambassador', 'champion')`
    ),
    index('IDX_contributor_champion_memberships_credits_due')
      .on(table.credits_last_granted_at)
      .where(sql`${table.enrolled_tier} IS NOT NULL AND ${table.credit_amount_microdollars} > 0`),
    index('IDX_contributor_champion_memberships_linked_kilo_user_id').on(table.linked_kilo_user_id),
  ]
);

export type ContributorChampionMembership = typeof contributor_champion_memberships.$inferSelect;

export const contributor_champion_sync_state = pgTable('contributor_champion_sync_state', {
  repo_full_name: text().primaryKey().notNull(),
  last_merged_at: timestamp({ withTimezone: true, mode: 'string' }),
  last_synced_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp({ withTimezone: true, mode: 'string' })
    .defaultNow()
    .notNull()
    .$onUpdateFn(() => sql`now()`),
});

export type ContributorChampionSyncState = typeof contributor_champion_sync_state.$inferSelect;

export const modelsByProvider = pgTable('models_by_provider', {
  id: serial().notNull().primaryKey(),
  data: jsonb('data').$type<StoredModelsByProvider>().notNull(),
});

export const ai_gateway_config = pgTable(
  'ai_gateway_config',
  {
    id: integer().primaryKey().default(1),
    config: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    auto_free: jsonb().$type<AutoFreeConfig>(),
    preferred_models: jsonb().$type<GatewayModelListConfig>(),
    unavailable_models: jsonb().$type<GatewayModelListConfig>(),
    vercel_model_id_overrides: jsonb().$type<VercelModelIdOverridesConfig>(),
    latest_alias_targets: jsonb().$type<LatestAliasTargetsConfig>(),
    preferred_provider_order: jsonb().$type<PreferredProviderOrderConfig>(),
    /** Null means no rules. */
    byok_only_providers: jsonb().$type<ByokOnlyProvidersConfig>(),
    /** Per-model custom pricing configured in the admin UI was removed in
     * https://github.com/Kilo-Org/cloud/pull/13568; revert that PR to restore it. */
    custom_pricing: jsonb().$type<CustomPricingConfig>(),
  },
  table => [check('ai_gateway_config_singleton', sql`${table.id} = 1`)]
);

/**
 * Anthropic user profiles the daily cleanup deletes. A row is queued when the
 * profile is detached, before the remote delete, and `deleted_at` is set once
 * Anthropic confirms it, so a failed delete is retried without relisting the
 * profile. Deleted rows older than 30 days are pruned.
 */
export const anthropic_user_profile_deletions = pgTable(
  'anthropic_user_profile_deletions',
  {
    id: idPrimaryKeyColumn,
    user_profile_id: text().notNull(),
    reason: text().$type<AnthropicUserProfileDeletionReason>().notNull(),
    /** The blocked user the profile was linked to, for `user_blocked` deletions. */
    kilo_user_id: text(),
    profile_created_at: timestamp({ withTimezone: true, mode: 'string' }),
    profile_updated_at: timestamp({ withTimezone: true, mode: 'string' }),
    queued_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    attempt_count: integer().default(0).notNull(),
    last_attempt_at: timestamp({ withTimezone: true, mode: 'string' }),
    /** When Anthropic confirmed the delete; null while it is still pending. */
    deleted_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [
    unique('UQ_anthropic_user_profile_deletions_user_profile_id').on(table.user_profile_id),
    index('IDX_anthropic_user_profile_deletions_deleted_at').on(table.deleted_at),
  ]
);

export type AnthropicUserProfileDeletion = typeof anthropic_user_profile_deletions.$inferSelect;

/** Where the daily Anthropic user profile cleanup continues its scan of the profile list. */
export const anthropic_user_profile_cleanup_state = pgTable(
  'anthropic_user_profile_cleanup_state',
  {
    id: integer().primaryKey().default(1),
    /** The `next_page` token of the oldest-first profile list; null starts from the beginning. */
    next_page: text(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [check('anthropic_user_profile_cleanup_state_singleton', sql`${table.id} = 1`)]
);

export const blacklisted_domains = pgTable('blacklisted_domains', {
  domain: text().primaryKey(),
});

export const blacklisted_domains_settings = pgTable(
  'blacklisted_domains_settings',
  {
    id: integer().primaryKey().default(1),
    blocked_signup_tlds: text().array().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    updated_by: text(),
    updated_by_email: text(),
  },
  table => [check('blacklisted_domains_settings_singleton', sql`${table.id} = 1`)]
);

export const ai_gateway_sync_providers_state = pgTable(
  'ai_gateway_sync_providers_state',
  {
    id: integer().primaryKey().default(1),
    last_completed_at: timestamp({ withTimezone: true, mode: 'string' }),
    stale_alert_last_posted_at: timestamp({ withTimezone: true, mode: 'string' }),
    direct_byok_last_completed_at: timestamp({ withTimezone: true, mode: 'string' }),
    direct_byok_stale_alert_last_posted_at: timestamp({ withTimezone: true, mode: 'string' }),
    metadata_cache_stale_alert_last_posted_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [check('ai_gateway_sync_providers_state_singleton', sql`${table.id} = 1`)]
);

export const ai_gateway_metadata_cache = pgTable('ai_gateway_metadata_cache', {
  url: text().primaryKey(),
  updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  data: jsonb().$type<unknown>().notNull(),
});

export const ai_gateway_request_logging_opt_ins = pgTable(
  'ai_gateway_request_logging_opt_ins',
  {
    id: integer().primaryKey().default(1),
    opt_ins: jsonb().$type<unknown[]>().notNull().default([]),
  },
  table => [check('ai_gateway_request_logging_opt_ins_singleton', sql`${table.id} = 1`)]
);

export const direct_byok_model_lists = pgTable('direct_byok_model_lists', {
  provider_id: text().primaryKey(),
  models: jsonb().$type<DirectByokModel[]>().notNull(),
  synced_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
});

export const cloud_agent_code_reviews = pgTable(
  'cloud_agent_code_reviews',
  {
    id: idPrimaryKeyColumn,
    // Ownership: exactly one must be set (org OR user)
    owned_by_organization_id: uuid().references(() => organizations.id, {
      onDelete: 'cascade',
    }),
    owned_by_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'cascade',
    }),

    // Platform integration (optional - for linking to integration)
    platform_integration_id: uuid().references(() => platform_integrations.id, {
      onDelete: 'set null',
    }),

    // Immutable per-job manual review snapshot. Null means webhook-created review.
    manual_config: jsonb('manual_config').$type<ManualCodeReviewConfig>(),
    /**
     * Stable per-intent key from the client for a manual start. A same-key
     * create resolves to this review instead of creating a second one, so a
     * retry whose first attempt the server already accepted (its response lost
     * to the client deadline) lands on the review it started. Null for
     * webhook-created and keyless manual reviews.
     */
    manual_operation_key: text(),

    // Review type for this run: 'standard' (single reviewer) or 'council' (multi-specialist).
    review_type: text().$type<CodeReviewType>().notNull().default('standard'),
    // How this run was requested (its origin): 'manual' | 'webhook'. Null for legacy rows.
    trigger_source: text().$type<CodeReviewTriggerSource>(),
    // Persisted council outcome (decision + per-specialist votes/findings) for the cloud
    // UI job-runs screen. Null for standard runs or before a council run completes.
    council_result: jsonb('council_result').$type<CodeReviewCouncilResult>(),

    // PR information
    repo_full_name: text().notNull(), // e.g., "owner/repo"
    pr_number: integer().notNull(),
    pr_url: text().notNull(),
    pr_title: text().notNull(),
    pr_author: text().notNull(),
    pr_author_github_id: text(),
    base_ref: text().notNull(), // Base branch (e.g., "main")
    head_ref: text().notNull(), // PR branch (e.g., "feature/xyz")
    head_sha: text().notNull(), // Latest commit SHA

    // Platform (github, gitlab, etc.)
    platform: text().$type<CodeReviewPlatform>().notNull().default('github'),

    // Platform-specific project ID (e.g., GitLab numeric project ID)
    platform_project_id: integer(),
    gitlab_instance_url: text(),

    // Immutable provider repository identity: GitHub numeric repository ID,
    // instance-qualified GitLab project ID, or Bitbucket repository UUID.
    // Null on legacy rows and on rows whose ingress could not
    // establish it; such rows are ineligible for name-independent grants.
    provider_repository_id: text(),

    // Cloud agent session
    session_id: text(), // Cloud agent session ID (agent_xxx)
    cli_session_id: text(), // Kilo CLI session ID (ses_xxx from cli_sessions_v2, or legacy UUID from cli_sessions v1)

    // Review status
    status: text().notNull().default('pending'), // 'pending' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
    dispatch_reservation_id: text(),
    error_message: text(),
    terminal_reason: text(),

    // Which cloud agent backend executed this review: 'v1' (cloud-agent SSE) or 'v2' (cloud-agent-next)
    agent_version: text().default('v1'),

    // PR gate check tracking
    // GitHub Check Run ID; null for GitLab or pre-feature reviews
    check_run_id: bigint({ mode: 'number' }),
    /**
     * GitLab commit whose `kilo/code-review` status was last confirmed
     * `running`. A repeated running callback skips its post only while this
     * matches the review's current head_sha; a failed or timed-out post leaves
     * it null so the later callback retries.
     */
    gitlab_running_status_sha: text(),
    /**
     * The attempt whose post wrote the confirmation above. The skip also
     * requires this to match the attempt handling the callback, so a delayed
     * write from an attempt that a retry replaced cannot make the retry skip
     * its own first post. Not a foreign key: the attempt belongs to this
     * review and is deleted with it.
     */
    gitlab_running_status_attempt_id: uuid(),

    // REVIEW.md usage metadata
    repository_review_instructions_used: boolean().notNull().default(false),
    repository_review_instructions_ref: text(),
    repository_review_instructions_truncated: boolean().notNull().default(false),
    repository_review_instructions_imports: jsonb().$type<ReviewGuidelineImport[]>(),

    // Previous summary captured before the agent updates the platform comment
    previous_summary_body: text(),
    previous_summary_head_sha: text(),
    previous_summary_observed: boolean(),

    // Usage tracking (populated on completion by orchestrator)
    model: text(), // LLM model slug used (e.g., 'anthropic/claude-sonnet-4.6')
    total_tokens_in: integer(), // Total input tokens across all LLM calls
    total_tokens_out: integer(), // Total output tokens across all LLM calls
    total_cost_musd: integer(), // Total cost in microdollars (for consistency with microdollar_usage)

    // Timestamps
    started_at: timestamp({ withTimezone: true, mode: 'string' }),
    completed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_code_reviews_webhook_integration_repo_pr_sha_identity')
      .on(
        table.platform_integration_id,
        table.repo_full_name,
        table.pr_number,
        table.head_sha,
        sql`(CASE WHEN ${table.platform} = 'gitlab' THEN COALESCE(${table.provider_repository_id}, '') ELSE '' END)`
      )
      .concurrently()
      .where(sql`${table.manual_config} IS NULL`),
    uniqueIndex('UQ_code_reviews_active_publisher_instance')
      .on(
        table.platform_integration_id,
        table.repo_full_name,
        table.pr_number,
        sql`COALESCE(${table.gitlab_instance_url}, '')`
      )
      .concurrently().where(sql`${table.platform_integration_id} IS NOT NULL
        AND ${table.status} IN ('pending', 'queued', 'running')
        AND (${table.manual_config} IS NULL OR ${table.manual_config}->>'outputMode' = 'provider')`),
    // Manual-start retry identity, one index per owner branch for the same
    // reason as `security_agent_commands`: an operation key is unique per
    // owner only, and the other branch's owner column is NULL, which a single
    // composite unique index would treat as distinct. Both are partial so
    // webhook-created and keyless manual reviews stay unconstrained.
    uniqueIndex('UQ_cloud_agent_code_reviews_user_manual_operation_key')
      .on(table.owned_by_user_id, table.manual_operation_key)
      .concurrently()
      .where(
        sql`${table.owned_by_user_id} IS NOT NULL AND ${table.manual_operation_key} IS NOT NULL`
      ),
    uniqueIndex('UQ_cloud_agent_code_reviews_org_manual_operation_key')
      .on(table.owned_by_organization_id, table.manual_operation_key)
      .concurrently()
      .where(
        sql`${table.owned_by_organization_id} IS NOT NULL AND ${table.manual_operation_key} IS NOT NULL`
      ),
    // Indexes for ownership lookups
    index('idx_cloud_agent_code_reviews_owned_by_org_id').on(table.owned_by_organization_id),
    index('idx_cloud_agent_code_reviews_owned_by_user_id').on(table.owned_by_user_id),
    // Partial in-flight owner indexes: review dispatch counts active work and
    // selects reconsiderable candidates per owner while holding an advisory
    // lock, so scan only the owner's pending/queued/running rows instead of
    // its full review history.
    index('idx_cloud_agent_code_reviews_org_in_flight')
      .on(table.owned_by_organization_id, table.status, table.created_at)
      .concurrently()
      .where(
        sql`${table.owned_by_organization_id} IS NOT NULL AND ${table.status} IN ('pending', 'queued', 'running')`
      ),
    index('idx_cloud_agent_code_reviews_user_in_flight')
      .on(table.owned_by_user_id, table.status, table.created_at)
      .concurrently()
      .where(
        sql`${table.owned_by_user_id} IS NOT NULL AND ${table.status} IN ('pending', 'queued', 'running')`
      ),
    // Partial owner-scoped ordered indexes: review analytics and listings
    // filter one owner branch and a created_at window or descending order, so
    // the composite index serves the predicate and ordering (with early LIMIT
    // stop) without scanning rows for the other owner branch.
    index('idx_cloud_agent_code_reviews_org_created_at')
      .on(table.owned_by_organization_id, table.created_at.desc().nullsFirst())
      .concurrently()
      .where(sql`${table.owned_by_organization_id} IS NOT NULL`),
    index('idx_cloud_agent_code_reviews_org_created_at_id')
      .on(table.owned_by_organization_id, table.created_at.desc().nullsFirst(), table.id)
      .concurrently()
      .where(sql`${table.owned_by_organization_id} IS NOT NULL`),
    index('idx_cloud_agent_code_reviews_user_created_at')
      .on(table.owned_by_user_id, table.created_at.desc().nullsFirst())
      .concurrently()
      .where(sql`${table.owned_by_user_id} IS NOT NULL`),
    index('idx_cloud_agent_code_reviews_user_created_at_id')
      .on(table.owned_by_user_id, table.created_at.desc().nullsFirst(), table.id)
      .concurrently()
      .where(sql`${table.owned_by_user_id} IS NOT NULL`),
    // Partial owner/platform/status index: code review analytics scans one
    // organization's completed reviews on a platform before joining attempts,
    // so serve those equality predicates without indexing personal reviews.
    index('idx_cloud_agent_code_reviews_org_platform_status')
      .on(table.owned_by_organization_id, table.platform, table.status)
      .concurrently()
      .where(sql`${table.owned_by_organization_id} IS NOT NULL`),
    // Indexes for session and status lookups
    index('idx_cloud_agent_code_reviews_session_id').on(table.session_id),
    index('idx_cloud_agent_code_reviews_cli_session_id').on(table.cli_session_id),
    index('idx_cloud_agent_code_reviews_status').on(table.status),
    // Indexes for repo and PR lookups
    index('idx_cloud_agent_code_reviews_repo').on(table.repo_full_name),
    index('idx_cloud_agent_code_reviews_pr_number').on(table.repo_full_name, table.pr_number),
    // Index for sorting by creation date
    index('idx_cloud_agent_code_reviews_created_at').on(table.created_at),
    // Index for GitHub ID lookups
    index('idx_cloud_agent_code_reviews_pr_author_github_id').on(table.pr_author_github_id),
    // Outcome-time windows and the start-latency sample each range-scan their own
    // timestamp; the missing-outcome-time aggregate matches only null completed_at
    // on terminal rows, which neither idx_cloud_agent_code_reviews_status nor the
    // non-null completed_at index can serve.
    index('idx_cloud_agent_code_reviews_completed_at')
      .on(table.completed_at)
      .concurrently()
      .where(isNotNull(table.completed_at)),
    index('idx_cloud_agent_code_reviews_started_at')
      .on(table.started_at)
      .concurrently()
      .where(isNotNull(table.started_at)),
    index('idx_cloud_agent_code_reviews_started_at_effective')
      .on(sql`COALESCE(${table.started_at}, ${table.updated_at}, ${table.created_at})`)
      .concurrently()
      .where(
        sql`${table.status} NOT IN ('pending', 'queued') AND COALESCE(${table.terminal_reason}, '') <> 'abandoned'`
      ),
    // The stale-review reaper filters non-terminal rows by the shared activity
    // timestamp and orders by created_at, which the in-flight and effective
    // indexes above cannot serve without scanning terminal or unrelated rows.
    index('idx_cloud_agent_code_reviews_non_terminal_activity_at')
      .on(sql`COALESCE(${table.started_at}, ${table.updated_at}, ${table.created_at})`)
      .concurrently()
      .where(sql`${table.status} IN ('pending', 'queued', 'running')`),
    index('idx_cloud_agent_code_reviews_terminal_missing_completed_at')
      .on(table.status)
      .concurrently()
      .where(
        sql`${table.status} IN ('completed', 'failed', 'cancelled', 'interrupted') AND ${table.completed_at} IS NULL`
      ),
    // Owner check constraint (exactly one must be set)
    check(
      'cloud_agent_code_reviews_owner_check',
      sql`(
        (${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL)
      )`
    ),
  ]
);

export type CloudAgentCodeReview = typeof cloud_agent_code_reviews.$inferSelect;

export const code_review_feedback_events = pgTable(
  'code_review_feedback_events',
  {
    id: idPrimaryKeyColumn,
    owned_by_organization_id: uuid().references(() => organizations.id, {
      onDelete: 'cascade',
    }),
    owned_by_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'cascade',
    }),
    platform: text().$type<ReviewMemoryPlatform>().notNull(),
    repo_full_name: text().notNull(),
    pr_number: integer(),
    kilo_comment_id: text().notNull(),
    reply_excerpt: text().notNull(),
    kilo_comment_excerpt: text(),
    dedupe_hash: text().notNull(),
    occurred_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    unique('UQ_code_review_feedback_events_dedupe_hash').on(table.dedupe_hash),
    index('idx_code_review_feedback_events_owned_by_org_id').on(table.owned_by_organization_id),
    index('idx_code_review_feedback_events_owned_by_user_id').on(table.owned_by_user_id),
    index('idx_code_review_feedback_events_platform_repo').on(table.platform, table.repo_full_name),
    index('idx_code_review_feedback_events_created_at').on(table.created_at),
    check(
      'code_review_feedback_events_owner_check',
      sql`(
        (${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL)
      )`
    ),
  ]
);

export type CodeReviewFeedbackEvent = typeof code_review_feedback_events.$inferSelect;

export const code_review_memory_proposals = pgTable(
  'code_review_memory_proposals',
  {
    id: idPrimaryKeyColumn,
    owned_by_organization_id: uuid().references(() => organizations.id, {
      onDelete: 'cascade',
    }),
    owned_by_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'cascade',
    }),
    platform: text().$type<ReviewMemoryPlatform>().notNull(),
    repo_full_name: text().notNull(),
    status: text().$type<ReviewMemoryProposalStatus>().notNull().default('open'),
    title: text().notNull(),
    rationale: text().notNull(),
    proposed_markdown: text().notNull(),
    evidence: jsonb().$type<ReviewMemoryEvidenceItem[]>().default([]).notNull(),
    positive_count: integer().notNull().default(0),
    negative_count: integer().notNull().default(0),
    neutral_count: integer().notNull().default(0),
    change_request_url: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    index('idx_code_review_memory_proposals_owned_by_org_id').on(table.owned_by_organization_id),
    index('idx_code_review_memory_proposals_owned_by_user_id').on(table.owned_by_user_id),
    index('idx_code_review_memory_proposals_platform_repo_status').on(
      table.platform,
      table.repo_full_name,
      table.status
    ),
    index('idx_code_review_memory_proposals_updated_at').on(table.updated_at),
    uniqueIndex('UQ_code_review_memory_proposals_org_active_scope')
      .on(table.owned_by_organization_id, table.platform, table.repo_full_name)
      .where(
        sql`${table.owned_by_organization_id} IS NOT NULL AND ${table.status} IN ('open', 'edited', 'opening_change_request', 'change_request_failed')`
      ),
    uniqueIndex('UQ_code_review_memory_proposals_user_active_scope')
      .on(table.owned_by_user_id, table.platform, table.repo_full_name)
      .where(
        sql`${table.owned_by_user_id} IS NOT NULL AND ${table.status} IN ('open', 'edited', 'opening_change_request', 'change_request_failed')`
      ),
    check(
      'code_review_memory_proposals_owner_check',
      sql`(
        (${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL)
      )`
    ),
  ]
);

export type CodeReviewMemoryProposal = typeof code_review_memory_proposals.$inferSelect;

export const cloud_agent_code_review_attempts = pgTable(
  'cloud_agent_code_review_attempts',
  {
    id: idPrimaryKeyColumn,
    code_review_id: uuid()
      .notNull()
      .references(() => cloud_agent_code_reviews.id, { onDelete: 'cascade' }),
    attempt_number: integer().notNull(),
    retry_of_attempt_id: uuid().references((): AnyPgColumn => cloud_agent_code_review_attempts.id, {
      onDelete: 'set null',
    }),
    retry_reason: text(),
    session_id: text(),
    cli_session_id: text(),
    execution_id: text(),
    analytics_enabled_at_dispatch: boolean(),
    status: text().notNull().default('pending'),
    error_message: text(),
    terminal_reason: text(),
    started_at: timestamp({ withTimezone: true, mode: 'string' }),
    completed_at: timestamp({ withTimezone: true, mode: 'string' }),
    publication_status: text(),
    /**
     * Dispatch-time binding for the default-off "resolve fixed review threads"
     * feature. It pins the review's integration, immutable repository identity,
     * pull/merge request, prior reviewed head and this attempt's head, plus the
     * bounded shortlist of prior Kilo thread roots. The completion callback may
     * resolve only a thread named in this list, and only after live rechecks.
     * Null when the owner has the setting off, the review is manual, or the
     * platform does not support resolution.
     */
    thread_resolution: jsonb('thread_resolution').$type<CodeReviewThreadResolutionBinding>(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_cloud_agent_code_review_attempts_review_attempt_number').on(
      table.code_review_id,
      table.attempt_number
    ),
    index('idx_cloud_agent_code_review_attempts_code_review_id').on(table.code_review_id),
    index('idx_cloud_agent_code_review_attempts_retry_of_attempt_id')
      .on(table.retry_of_attempt_id)
      .concurrently(),
    index('idx_cloud_agent_code_review_attempts_session_id').on(table.session_id),
    index('idx_cloud_agent_code_review_attempts_cli_session_id').on(table.cli_session_id),
    index('idx_cloud_agent_code_review_attempts_status').on(table.status),
    index('idx_cloud_agent_code_review_attempts_retry_reason').on(table.retry_reason),
    index('idx_cloud_agent_code_review_attempts_created_at').on(table.created_at).concurrently(),
    index('idx_cloud_agent_code_review_attempts_analytics_completed')
      .on(table.completed_at, table.code_review_id, table.attempt_number, table.id)
      .where(
        sql`${table.status} = 'completed' AND ${table.analytics_enabled_at_dispatch} IS TRUE AND ${table.completed_at} IS NOT NULL`
      )
      .concurrently(),
    check(
      'cloud_agent_code_review_attempts_attempt_number_check',
      sql`${table.attempt_number} >= 1`
    ),
    enumCheck(
      'cloud_agent_code_review_attempts_publication_status_check',
      table.publication_status,
      CodeReviewPublicationStatus
    ),
  ]
);

export type CloudAgentCodeReviewAttempt = typeof cloud_agent_code_review_attempts.$inferSelect;

export const code_review_analytics_results = pgTable(
  'code_review_analytics_results',
  {
    id: idPrimaryKeyColumn,
    code_review_id: uuid()
      .notNull()
      .references(() => cloud_agent_code_reviews.id, { onDelete: 'cascade' }),
    source_attempt_id: uuid()
      .notNull()
      .references(() => cloud_agent_code_review_attempts.id, { onDelete: 'cascade' }),
    capture_status: text().notNull().$type<CodeReviewAnalyticsCaptureStatus>(),
    schema_version: integer().notNull().default(CODE_REVIEW_ANALYTICS_SCHEMA_VERSION),
    taxonomy_version: integer().notNull().default(CODE_REVIEW_ANALYTICS_TAXONOMY_VERSION),
    change_type: text().$type<CodeReviewAnalyticsChangeType>(),
    impact_level: text().$type<CodeReviewAnalyticsImpactLevel>(),
    complexity_level: text().$type<CodeReviewAnalyticsComplexityLevel>(),
    classification_confidence: text().$type<CodeReviewAnalyticsClassificationConfidence>(),
    finalized_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_code_review_analytics_results_code_review_id').on(table.code_review_id),
    index('idx_code_review_analytics_results_source_attempt_id').on(table.source_attempt_id),
    index('idx_code_review_analytics_results_finalized_at').on(table.finalized_at),
    enumCheck(
      'code_review_analytics_results_capture_status_check',
      table.capture_status,
      CodeReviewAnalyticsCaptureStatus
    ),
    enumCheck(
      'code_review_analytics_results_change_type_check',
      table.change_type,
      CodeReviewAnalyticsChangeType
    ),
    enumCheck(
      'code_review_analytics_results_impact_level_check',
      table.impact_level,
      CodeReviewAnalyticsImpactLevel
    ),
    enumCheck(
      'code_review_analytics_results_complexity_level_check',
      table.complexity_level,
      CodeReviewAnalyticsComplexityLevel
    ),
    enumCheck(
      'code_review_analytics_results_classification_confidence_check',
      table.classification_confidence,
      CodeReviewAnalyticsClassificationConfidence
    ),
    check(
      'code_review_analytics_results_classification_presence_check',
      sql`(
        (
          ${table.capture_status} = 'captured'
          AND ${table.change_type} IS NOT NULL
          AND ${table.impact_level} IS NOT NULL
          AND ${table.complexity_level} IS NOT NULL
          AND ${table.classification_confidence} IS NOT NULL
        ) OR (
          ${table.capture_status} <> 'captured'
          AND ${table.change_type} IS NULL
          AND ${table.impact_level} IS NULL
          AND ${table.complexity_level} IS NULL
          AND ${table.classification_confidence} IS NULL
        )
      )`
    ),
  ]
);

export type CodeReviewAnalyticsResult = typeof code_review_analytics_results.$inferSelect;
export type NewCodeReviewAnalyticsResult = typeof code_review_analytics_results.$inferInsert;

export const code_review_analytics_findings = pgTable(
  'code_review_analytics_findings',
  {
    id: idPrimaryKeyColumn,
    analytics_result_id: uuid()
      .notNull()
      .references(() => code_review_analytics_results.id, { onDelete: 'cascade' }),
    ordinal: integer().notNull(),
    severity: text().notNull().$type<CodeReviewFindingSeverity>(),
    category: text().notNull().$type<CodeReviewFindingCategory>(),
    security_class: text().$type<CodeReviewFindingSecurityClass>(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    unique('UQ_code_review_analytics_findings_result_ordinal').on(
      table.analytics_result_id,
      table.ordinal
    ),
    enumCheck(
      'code_review_analytics_findings_severity_check',
      table.severity,
      CodeReviewFindingSeverity
    ),
    enumCheck(
      'code_review_analytics_findings_category_check',
      table.category,
      CodeReviewFindingCategory
    ),
    enumCheck(
      'code_review_analytics_findings_security_class_check',
      table.security_class,
      CodeReviewFindingSecurityClass
    ),
    check('code_review_analytics_findings_ordinal_check', sql`${table.ordinal} >= 0`),
    check(
      'code_review_analytics_findings_security_class_presence_check',
      sql`(
        (${table.category} = 'security' AND ${table.security_class} IS NOT NULL) OR
        (${table.category} <> 'security' AND ${table.security_class} IS NULL)
      )`
    ),
  ]
);

export type CodeReviewAnalyticsFinding = typeof code_review_analytics_findings.$inferSelect;
export type NewCodeReviewAnalyticsFinding = typeof code_review_analytics_findings.$inferInsert;

export const cliSessions = pgTable(
  'cli_sessions',
  {
    session_id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'restrict' }),
    title: text().notNull(),
    created_on_platform: text().notNull().default('unknown'),
    api_conversation_history_blob_url: text(),
    task_metadata_blob_url: text(),
    ui_messages_blob_url: text(),
    git_state_blob_url: text(),
    git_url: text(),
    forked_from: uuid().references((): AnyPgColumn => cliSessions.session_id, {
      onDelete: 'set null',
    }),
    // Durable fork marker: `forked_from` is cleared when the source session is
    // deleted, so per-account fork accounting reads this column instead.
    is_fork: boolean().notNull().default(false),
    parent_session_id: uuid().references((): AnyPgColumn => cliSessions.session_id, {
      onDelete: 'set null',
    }),
    cloud_agent_session_id: text().unique(),
    organization_id: uuid().references(() => organizations.id, {
      onDelete: 'set null',
    }),
    last_mode: text(),
    last_model: text(),
    version: integer().notNull().default(0),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    index('IDX_cli_sessions_kilo_user_id').on(table.kilo_user_id),
    // Supports per-owner fork accounting (`reserveForkedSession`) while holding
    // the owner copy lock, keeping non-fork sessions out of the probe scan.
    index('IDX_cli_sessions_kilo_user_forks')
      .on(table.kilo_user_id)
      .where(sql`${table.is_fork} = true`)
      .concurrently(),
    index('IDX_cli_sessions_created_at').on(table.created_at),
    index('IDX_cli_sessions_updated_at').on(table.updated_at),
    index('IDX_cli_sessions_organization_id').on(table.organization_id),
    // Supports organization adoption probes that test for any Cloud Agent
    // session in the organization without scanning CLI-only session history.
    index('IDX_cli_sessions_org_cloud_agent')
      .on(table.organization_id)
      .where(sql`${table.cloud_agent_session_id} IS NOT NULL`)
      .concurrently(),
    index('IDX_cli_sessions_user_updated').on(table.kilo_user_id, table.updated_at),
    // Mirror of `IDX_cli_sessions_v2_user_created` for bounded list/top-N
    // lookups ordered by `created_at`. Built concurrently — `cli_sessions` is large.
    index('IDX_cli_sessions_user_created').on(table.kilo_user_id, table.created_at).concurrently(),
    // Keyset pagination tiebreakers for list queries ordered by updated_at/created_at
    // descending and session_id descending. Built concurrently — `cli_sessions` is large.
    index('IDX_cli_sessions_user_updated_session')
      .on(table.kilo_user_id, table.updated_at, table.session_id)
      .concurrently(),
    index('IDX_cli_sessions_user_created_session')
      .on(table.kilo_user_id, table.created_at, table.session_id)
      .concurrently(),
    // Supports unified session list and recent-repository queries ordered by
    // `updated_at DESC` across personal (organization_id IS NULL) and
    // organization scopes, including sub-session queries. Built concurrently —
    // `cli_sessions` is large.
    index('IDX_cli_sessions_user_org_updated')
      .on(table.kilo_user_id, table.organization_id, table.updated_at.desc().nullsFirst())
      .concurrently(),
    // Mirror of the index above for `orderBy: 'created_at'` unified session
    // lists across personal and organization scopes. Built concurrently —
    // `cli_sessions` is large.
    index('IDX_cli_sessions_user_org_created')
      .on(table.kilo_user_id, table.organization_id, table.created_at.desc().nullsFirst())
      .concurrently(),
    index('idx_cli_sessions_forked_from').on(table.forked_from),
    index('idx_cli_sessions_parent_session_id').on(table.parent_session_id),
  ]
);

export type CliSession = typeof cliSessions.$inferSelect;

export const sharedCliSessions = pgTable(
  'shared_cli_sessions',
  {
    share_id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    session_id: uuid().references(() => cliSessions.session_id, {
      onDelete: 'set null',
    }),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'restrict' }),
    shared_state: text().default(CliSessionSharedState.Public).notNull(),
    api_conversation_history_blob_url: text(),
    task_metadata_blob_url: text(),
    ui_messages_blob_url: text(),
    git_state_blob_url: text(),
    pending_copy_ids: jsonb().$type<string[]>().notNull().default([]),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    index('IDX_shared_cli_sessions_session_id').on(table.session_id),
    index('IDX_shared_cli_sessions_kilo_user_id').on(table.kilo_user_id).concurrently(),
    index('IDX_shared_cli_sessions_created_at').on(table.created_at),
    // Supports organization adoption queries that aggregate a member's shared
    // sessions over a `created_at` window. Built concurrently — the table is large.
    index('IDX_shared_cli_sessions_user_created')
      .on(table.kilo_user_id, table.created_at)
      .concurrently(),
    enumCheck('shared_cli_sessions_shared_state_check', table.shared_state, CliSessionSharedState),
  ]
);

export type SharedCliSession = typeof sharedCliSessions.$inferSelect;

export const cloud_agent_workspace_folders = pgTable(
  'cloud_agent_workspace_folders',
  {
    id: idPrimaryKeyColumn,
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    organization_id: uuid().references(() => organizations.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    color: text().$type<WorkspaceFolderColor>().notNull().default(WorkspaceFolderColor.Default),
    position: integer().notNull(),
    kind: text().$type<WorkspaceFolderKind>().notNull().default(WorkspaceFolderKind.Manual),
    smart_preset: text().$type<SmartFolderPreset>(),
    sort_mode: text().$type<WorkspaceSortMode>().notNull().default(WorkspaceSortMode.Manual),
    manual_worktree_order: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    index('IDX_cloud_agent_workspace_folders_owner_scope_order').on(
      table.kilo_user_id,
      table.organization_id,
      table.position,
      table.id
    ),
    enumCheck('cloud_agent_workspace_folders_color_check', table.color, WorkspaceFolderColor),
    check(
      'cloud_agent_workspace_folders_name_check',
      sql`char_length(btrim(${table.name})) BETWEEN 1 AND 200 AND ${table.name} = btrim(${table.name})`
    ),
    check('cloud_agent_workspace_folders_position_check', sql`${table.position} >= 0`),
    enumCheck('cloud_agent_workspace_folders_kind_check', table.kind, WorkspaceFolderKind),
    check(
      'cloud_agent_workspace_folders_smart_preset_check',
      sql`(${table.kind} = ${enumValueSql(WorkspaceFolderKind.Manual)} AND ${table.smart_preset} IS NULL) OR (${table.kind} = ${enumValueSql(WorkspaceFolderKind.Smart)} AND ${table.smart_preset} IS NOT NULL AND ${table.smart_preset} IN (${enumValuesSql(SmartFolderPreset)}))`
    ),
    enumCheck('cloud_agent_workspace_folders_sort_mode_check', table.sort_mode, WorkspaceSortMode),
    uniqueIndex('UQ_cloud_agent_workspace_folders_smart_preset')
      .on(table.kilo_user_id, sql`coalesce(${table.organization_id}::text, '')`, table.smart_preset)
      .where(sql`${table.kind} = 'smart'`)
      .concurrently(),
  ]
);

export const cloud_agent_worktrees = pgTable(
  'cloud_agent_worktrees',
  {
    worktree_id: text().primaryKey().notNull(),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'restrict' }),
    organization_id: uuid().references(() => organizations.id, { onDelete: 'restrict' }),
    // 1 = legacy chat-owned workspace (requires >=1 chat, placement in SessionDO).
    // 2 = workspace-first sandbox (0-chat capable, survives last-chat delete,
    //     spec owned by SandboxControl DO).
    version: integer().notNull().default(1),
    folder_id: uuid().references(() => cloud_agent_workspace_folders.id, { onDelete: 'set null' }),
    parent_worktree_id: text().references((): AnyPgColumn => cloud_agent_worktrees.worktree_id, {
      onDelete: 'set null',
    }),
    base_branch: text(),
    base_sha: text(),
    // The repository and the branch checked out in the workspace, as last
    // reported by its chats. A pull request on this repository and branch in
    // the workspace's tenant is the workspace's pull request.
    git_url: text(),
    git_branch: text(),
    sidebar_position: text(),
    name: text(),
    closed_session_ids: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    tab_order: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    last_activity_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
    deletion_started_at: timestamp({ withTimezone: true, mode: 'string' }),
    deletion_completed_at: timestamp({ withTimezone: true, mode: 'string' }),
    runtime_locations: jsonb()
      .$type<unknown>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    deletion_manifest: jsonb().$type<unknown>(),
    // The begin-only sole root that authorized this deletion, kept through the
    // tombstone so a scoped replay can prove the same sole session.
    deletion_sole_root_session_id: text(),
    deleted_session_ids: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    // The complete ordered membership of the workspace: one immutable entry per chat, appended
    // when the chat is created and removed only when that chat or the whole workspace is deleted.
    // Status, title and activity never touch it. A completed tombstone must leave it empty.
    session_manifest: jsonb()
      .$type<WorktreeSessionManifestEntry[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
  },
  table => [
    index('IDX_cloud_agent_worktrees_owner_scope').on(table.kilo_user_id, table.organization_id),
    // Supports live-workspace lookups for environment secret pin collection, which filters by
    // owner and tenant while excluding started/completed deletions. Partial indexes keep
    // tombstoned workspaces out of the scan. Built concurrently because the table is large.
    index('IDX_cloud_agent_worktrees_live_organization')
      .on(table.organization_id)
      .where(sql`${table.deletion_started_at} IS NULL AND ${table.deletion_completed_at} IS NULL`)
      .concurrently(),
    index('IDX_cloud_agent_worktrees_live_user')
      .on(table.kilo_user_id, table.organization_id)
      .where(sql`${table.deletion_started_at} IS NULL AND ${table.deletion_completed_at} IS NULL`)
      .concurrently(),
    // Supports the recurring in-flight deletion sweep and hot active owner reads.
    index('IDX_cloud_agent_worktrees_deletion_in_flight')
      .on(table.deletion_started_at)
      .where(
        sql`${table.deletion_started_at} IS NOT NULL AND ${table.deletion_completed_at} IS NULL`
      )
      .concurrently(),
    index('IDX_cloud_agent_worktrees_active_owner_created')
      .on(
        table.kilo_user_id,
        table.organization_id,
        table.created_at.desc().nullsFirst(),
        table.worktree_id.desc().nullsFirst()
      )
      .where(sql`${table.deletion_completed_at} IS NULL`)
      .concurrently(),
    // Supports share and hosted-session lookups that probe session_manifest with JSONB
    // containment. The partial predicate keeps deleting and tombstoned workspaces out of the
    // index; jsonb_path_ops serves the `@>` operator.
    index('IDX_cloud_agent_worktrees_session_manifest_gin')
      .using('gin', table.session_manifest.op('jsonb_path_ops'))
      .where(sql`${table.deletion_started_at} IS NULL`)
      .concurrently(),
    index('IDX_cloud_agent_worktrees_folder_id')
      .on(table.folder_id)
      .where(isNotNull(table.folder_id)),
    index('IDX_cloud_agent_worktrees_parent_worktree_id')
      .on(table.parent_worktree_id)
      .where(isNotNull(table.parent_worktree_id))
      .concurrently(),
    // Supports the pull_request webhook, which finds workspaces by repository and branch.
    index('IDX_cloud_agent_worktrees_git_url_branch')
      .on(table.git_url, table.git_branch)
      .where(isNotNull(table.git_branch))
      .concurrently(),
    // Tenant-scoped live branch lookups for the pull_request webhook. The strict equality
    // predicates on git_url, git_branch, and the tenant column imply the IS NOT NULL clauses,
    // while deletion_started_at IS NULL excludes both in-flight deletions and tombstones.
    index('IDX_cloud_agent_worktrees_org_git_url_branch_live')
      .on(table.organization_id, table.git_url, table.git_branch)
      .where(
        sql`${table.organization_id} IS NOT NULL AND ${table.git_url} IS NOT NULL AND ${table.git_branch} IS NOT NULL AND ${table.deletion_started_at} IS NULL`
      )
      .concurrently(),
    index('IDX_cloud_agent_worktrees_user_git_url_branch_live')
      .on(table.kilo_user_id, table.git_url, table.git_branch)
      .where(
        sql`${table.organization_id} IS NULL AND ${table.git_url} IS NOT NULL AND ${table.git_branch} IS NOT NULL AND ${table.deletion_started_at} IS NULL`
      )
      .concurrently(),
    check(
      'cloud_agent_worktrees_deletion_check',
      sql`${table.deletion_completed_at} IS NULL OR (${table.deletion_started_at} IS NOT NULL AND ${table.name} IS NULL AND ${table.deletion_manifest} IS NULL AND ${table.runtime_locations} = '[]'::jsonb AND ${table.session_manifest} = '[]'::jsonb)`
    ),
  ]
);

export type CloudAgentWorktree = typeof cloud_agent_worktrees.$inferSelect;

/**
 * The anonymous share link of a hosted Cloud Agent session (`/s/<token>`). Anonymous viewers have
 * no user to address a per-user Durable Object with, so the public token resolves through this
 * narrow table to the owner, tenant and session. It holds no transcript: the reader loads the
 * session from Session Sync after this lookup.
 */
export const shared_cloud_agent_sessions = pgTable(
  'shared_cloud_agent_sessions',
  {
    public_id: uuid().primaryKey().notNull(),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    organization_id: uuid().references(() => organizations.id, { onDelete: 'set null' }),
    session_id: text().notNull(),
    cloud_agent_session_id: text().notNull(),
    // The instant the snapshot share was taken; null for a live share.
    snapshot_at: timestamp({ withTimezone: true, mode: 'string' }),
    include_new_messages: boolean().notNull().default(false),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    revoked_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [
    index('IDX_shared_cloud_agent_sessions_user_session')
      .on(table.kilo_user_id, table.session_id)
      .concurrently(),
    index('IDX_shared_cloud_agent_sessions_cloud_agent_session_id')
      .on(table.cloud_agent_session_id)
      .concurrently(),
  ]
);

export type SharedCloudAgentSession = typeof shared_cloud_agent_sessions.$inferSelect;

/**
 * Live-recency timestamp for a cloud-agent session: recorded activity, or the
 * idle-status transition when the session is warm `idle`. The partial index
 * `IDX_cli_sessions_v2_user_cloud_agent_live_recency` indexes this expression
 * so the active-sessions candidate query can bound recency without scanning
 * stale cloud-session history.
 */
export function cloudAgentLiveRecencyAt(t: {
  last_activity_at: AnyPgColumn;
  status: AnyPgColumn;
  status_updated_at: AnyPgColumn;
}) {
  return sql`greatest(${t.last_activity_at}, CASE WHEN ${t.status} = 'idle' THEN ${t.status_updated_at} END)`;
}

/**
 * Millisecond-precision UTC update timestamp (`timestamp without time zone`),
 * expressed via `AT TIME ZONE 'UTC'` + 2-arg `date_trunc` so the expression is
 * `IMMUTABLE` on PostgreSQL 15 as well as 16+ (3-arg `date_trunc(unit,
 * timestamptz, zone)` is only `STABLE` on PG 15). Cloud Agent root-session
 * cursors carry milliseconds while `updated_at` stores microseconds, so the
 * query compares and orders on this expression.
 */
export function cliSessionUpdatedAtMillisecond(t: { updated_at: AnyPgColumn }) {
  return sql`date_trunc('milliseconds', ${t.updated_at} AT TIME ZONE 'UTC')`;
}

export const cli_sessions_v2 = pgTable(
  'cli_sessions_v2',
  {
    session_id: text().notNull(),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'restrict' }),
    // See CLI_SESSION_VERSION_BY_RUNTIME_HARNESS: Cloud Agent sets 1 (Kilo v1) or
    // 2 (Kilo v2) after it delivers a message to a ready sandbox; 0 means unknown.
    version: integer().notNull().default(0),
    title: text(),
    public_id: uuid(),
    parent_session_id: text(),
    organization_id: uuid().references(() => organizations.id, {
      onDelete: 'set null',
    }),
    // The profile the session was prepared with, resolved server-side (an
    // explicit pick, the effective default, or a repository binding). Null on
    // rows created before this column existed and on sessions whose create
    // origin resolved no profile. `set null` so deleting a profile keeps the
    // session history readable.
    profile_id: uuid().references(() => agent_environment_profiles.id, {
      onDelete: 'set null',
    }),
    cloud_agent_session_id: text(),
    cloud_agent_session_scope_id: text(),
    cloud_agent_worktree_id: text(),
    ingest_scope_revision: uuid(),
    created_on_platform: text().notNull().default('unknown'),
    git_url: text(),
    git_branch: text(),
    platform: text(), // PR host (e.g. github), NOT the OS.
    pr_url: text(),
    pr_number: integer(),
    // The head ref and head commit the session reported for its own PR. Used to
    // verify the link against GitHub before it is stored or shown. Nullable so
    // rows written by older CLIs and pre-existing (unverified) links stay
    // unshown until the session reports verifiable evidence.
    pr_head_ref: text(),
    pr_head_sha: text(),
    // Set only after the link has been verified against GitHub. Null means the
    // link is not trustworthy yet and must not be shown.
    pr_link_verified_at: timestamp({ withTimezone: true, mode: 'string' }),
    status: text(),
    status_updated_at: timestamp({ withTimezone: true, mode: 'string' }),
    status_transition_id: text(),
    last_activity_at: timestamp({ withTimezone: true, mode: 'string' }),
    total_cost_microdollars: bigint({ mode: 'number' }),
    // The small derived summary the session card shows. Derived by
    // session-ingest from tool, todo, diff and error items; only this summary
    // is stored, never the raw text. Null means "no summary".
    live_summary: jsonb().$type<SessionLiveSummary>(),
    briefing_excerpt: jsonb().$type<{ messageId: string; completedAt: string; text: string }>(),
    // Set whenever the session's organization scope changes (claim, clear, or organization
    // teardown) and never cleared. A non-null value on a personal row also records that the
    // session previously belonged to an organization, so ingest must not assign it to another.
    briefing_excerpt_scope_changed_at: timestamp({ withTimezone: true, mode: 'string' }),
    // Writer-owned live-roster fence. The row's authoritative writer re-mints it
    // (trigger `cli_sessions_v2_live_roster_fence`) whenever the owner, tenant or
    // lineage changes, so a claim recorded against an older fence is never live
    // ownership evidence: A -> B -> A re-mints twice and cannot revive the first
    // claim. A recreated row gets a fresh default. Never derived from a timestamp,
    // `xmin` or whole-row equality.
    //
    // Nullable: a volatile default cannot be added to a large table without a
    // rewrite, so the migration adds the column with no default and then sets
    // it (metadata-only). A legacy row keeps NULL until its first verified claim
    // initializes it under that claim's own row lock. NULL is never a live
    // credential: the reader requires both the fence and the claim fence.
    live_roster_fence: uuid().default(sql`pg_catalog.gen_random_uuid()`),
    // Server-issued incarnation of the socket that most recently claimed the
    // session. A client-supplied connection id is never used for fencing.
    live_roster_claim_incarnation: text(),
    // The fence observed when the claim was written. The row is live ownership
    // evidence only while this still equals `live_roster_fence`.
    live_roster_claim_fence: uuid(),
    live_roster_lease_expires_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    primaryKey({ columns: [table.session_id, table.kilo_user_id] }),
    foreignKey({
      columns: [table.parent_session_id, table.kilo_user_id],
      foreignColumns: [table.session_id, table.kilo_user_id],
      name: 'cli_sessions_v2_parent_session_id_kilo_user_id_fk',
    }).onDelete('restrict'),
    index('IDX_cli_sessions_v2_parent_session_id_kilo_user_id').on(
      table.parent_session_id,
      table.kilo_user_id
    ),
    // Supports the ON DELETE SET NULL scan when a profile is deleted. Built
    // concurrently — `cli_sessions_v2` is large, so a plain build blocks writes
    // for the whole scan, the same reason the `user_*` indexes below do.
    index('IDX_cli_sessions_v2_profile_id').on(table.profile_id).concurrently(),
    // Supports `getProfile`'s last-activity aggregation by profile. Leading
    // with `profile_id` and the coalesced activity expression lets the max
    // resolve with one index seek instead of scanning and heap-fetching every
    // historical session for the profile. Built concurrently —
    // `cli_sessions_v2` is large.
    index('IDX_cli_sessions_v2_profile_activity')
      .on(table.profile_id, sql`coalesce(${table.last_activity_at}, ${table.created_at}) DESC`)
      .where(sql`${table.profile_id} IS NOT NULL`)
      .concurrently(),
    uniqueIndex('UQ_cli_sessions_v2_public_id')
      .on(table.public_id)
      .where(isNotNull(table.public_id)),
    uniqueIndex('UQ_cli_sessions_v2_cloud_agent_session_id')
      .on(table.cloud_agent_session_id)
      .where(isNotNull(table.cloud_agent_session_id)),
    index('IDX_cli_sessions_v2_organization_id').on(table.organization_id),
    // Supports organization adoption probes that test for any Cloud Agent
    // session in the organization without scanning organization session
    // history, including rows the standalone index excludes. Built
    // concurrently — `cli_sessions_v2` is large.
    index('IDX_cli_sessions_v2_org_cloud_agent')
      .on(table.organization_id)
      .where(sql`${table.cloud_agent_session_id} IS NOT NULL`)
      .concurrently(),
    index('IDX_cli_sessions_v2_user_updated').on(table.kilo_user_id, table.updated_at),
    // Supports organization session lists ordered by `updated_at DESC`
    // (`cliSessionsV2.list` with `organizationId` and `includeChildren: false`),
    // which filter by owner and tenant over top-level sessions. The partial
    // predicate keeps cross-tenant and child-session rows out of the B-tree.
    // Built concurrently — `cli_sessions_v2` is large.
    index('IDX_cli_sessions_v2_user_org_top_level_updated')
      .on(table.kilo_user_id, table.organization_id, table.updated_at.desc().nullsFirst())
      .where(sql`${table.organization_id} IS NOT NULL AND ${table.parent_session_id} IS NULL`)
      .concurrently(),
    // Supports unified session list and recent-repository queries ordered by
    // `updated_at DESC` across personal (organization_id IS NULL) and
    // organization scopes, including sub-session queries that the partial
    // top-level index above cannot serve. Built concurrently —
    // `cli_sessions_v2` is large.
    index('IDX_cli_sessions_v2_user_org_updated')
      .on(table.kilo_user_id, table.organization_id, table.updated_at.desc().nullsFirst())
      .concurrently(),
    // Mirror of the index above for `orderBy: 'created_at'` unified session
    // lists across personal and organization scopes. Built concurrently —
    // `cli_sessions_v2` is large.
    index('IDX_cli_sessions_v2_user_org_created')
      .on(table.kilo_user_id, table.organization_id, table.created_at.desc().nullsFirst())
      .concurrently(),
    // Supports the user deletion leaf-session batch query
    // (`loadLeafSessions`), which filters by `kilo_user_id`, excludes child
    // sessions, and orders by `session_id` with `LIMIT`. The primary key leads
    // with `session_id`, so without this index PostgreSQL scans, heap-fetches,
    // and sorts all of a user's remaining sessions on every batch. Built
    // concurrently — `cli_sessions_v2` is large.
    index('IDX_cli_sessions_v2_user_session')
      .on(table.kilo_user_id, table.session_id)
      .concurrently(),
    index('IDX_cli_sessions_v2_user_activity')
      .on(table.kilo_user_id, sql`coalesce(${table.last_activity_at}, ${table.created_at})`)
      .concurrently(),
    index('IDX_cli_sessions_v2_briefing_activity')
      .on(
        table.kilo_user_id,
        table.organization_id,
        table.last_activity_at.desc(),
        table.session_id
      )
      .concurrently(),
    // Supports clearing stored briefing excerpts for a user's personal
    // (`organization_id IS NULL`) and organization scopes without scanning
    // every session and heap-filtering on `briefing_excerpt`. Built
    // concurrently — `cli_sessions_v2` is large.
    index('IDX_cli_sessions_v2_user_org_briefing_excerpt')
      .on(table.kilo_user_id, table.organization_id)
      .where(sql`${table.briefing_excerpt} IS NOT NULL`)
      .concurrently(),
    // Mirror of the index above for `orderBy: 'created_at'`. Every list and
    // search query filters on kilo_user_id first, so a bare created_at index
    // makes the planner walk the global created_at order and discard other
    // users' rows: 138 ms for a user with 152k sessions against 3.5 ms here.
    // The dropped bare kilo_user_id index was a prefix of the pair above.
    index('IDX_cli_sessions_v2_user_created')
      .on(table.kilo_user_id, table.created_at)
      .concurrently(),
    index('IDX_cli_sessions_v2_user_worktree_updated')
      .on(table.kilo_user_id, table.cloud_agent_worktree_id, table.updated_at)
      .concurrently()
      .where(isNotNull(table.cloud_agent_worktree_id)),
    index('IDX_cli_sessions_v2_org_worktree_updated')
      .on(table.organization_id, table.cloud_agent_worktree_id, table.updated_at)
      .concurrently()
      .where(
        sql`${table.organization_id} IS NOT NULL AND ${table.cloud_agent_worktree_id} IS NOT NULL`
      ),
    index('IDX_cli_sessions_v2_workspace_activity')
      .on(
        table.kilo_user_id,
        table.cloud_agent_worktree_id,
        sql`coalesce(${table.last_activity_at}, ${table.created_at}) DESC`,
        table.session_id.desc()
      )
      .where(
        sql`${table.parent_session_id} IS NULL AND ${table.cloud_agent_worktree_id} IS NOT NULL`
      )
      .concurrently(),
    index('IDX_cli_sessions_v2_workspace_active')
      .on(table.kilo_user_id, table.cloud_agent_worktree_id)
      .where(
        sql`${table.parent_session_id} IS NULL AND ${table.status} IN ('question', 'permission', 'busy', 'retry')`
      )
      .concurrently(),
    // Supports session lookups by repository and branch.
    index('cli_sessions_v2_git_url_branch_idx').on(table.git_url, table.git_branch),
    // Supports the webhook verified-link gate, which updates sessions by
    // `(git_url, pr_number)`. Without this index that UPDATE can only use the
    // `git_url` prefix of the branch index above and then heap-fetches every
    // session in the repository to test `pr_number` and the head evidence, so
    // webhook latency and DB load grow with sessions-per-repository. Built
    // concurrently — `cli_sessions_v2` is large.
    index('IDX_cli_sessions_v2_git_url_pr_number')
      .on(table.git_url, table.pr_number)
      .concurrently(),
    // Supports the live-roster reads (`readLiveRoster`) and organization claim
    // invalidation (`clearLiveRosterOrganizationClaims`). Both filter claimed
    // rows (`live_roster_claim_incarnation IS NOT NULL`) by owner and tenant,
    // and the roster read also requires an unexpired lease, so the partial
    // index keeps unclaimed session history out and skips expired claims in
    // the B-tree. Built concurrently — `cli_sessions_v2` is large.
    index('IDX_cli_sessions_v2_live_roster_active')
      .on(table.kilo_user_id, table.organization_id, table.live_roster_lease_expires_at)
      .where(sql`${table.live_roster_claim_incarnation} is not null`)
      .concurrently(),
    // Supports standalone-session existence checks during environment secret pin collection,
    // which filter by owner and tenant over rows without a worktree or parent but with a Cloud
    // Agent session. Partial indexes keep the rest of the session history out. Built
    // concurrently because `cli_sessions_v2` is large.
    index('IDX_cli_sessions_v2_standalone_organization')
      .on(table.organization_id)
      .where(
        sql`${table.cloud_agent_worktree_id} IS NULL AND ${table.parent_session_id} IS NULL AND ${table.cloud_agent_session_id} IS NOT NULL`
      )
      .concurrently(),
    index('IDX_cli_sessions_v2_standalone_user')
      .on(table.kilo_user_id, table.organization_id)
      .where(
        sql`${table.cloud_agent_worktree_id} IS NULL AND ${table.parent_session_id} IS NULL AND ${table.cloud_agent_session_id} IS NOT NULL`
      )
      .concurrently(),
    // Supports the active-sessions cloud-agent candidate query
    // (`listActiveSessions`), which filters top-level cloud-agent rows for one
    // user and orders by `created_at DESC` with a limit of 500. The existing
    // `IDX_cli_sessions_v2_user_created` index also includes CLI and subagent
    // rows, so when live candidates are well below the limit PostgreSQL walks
    // and heap-fetches the user's whole session history. Built concurrently —
    // `cli_sessions_v2` is large.
    index('IDX_cli_sessions_v2_user_cloud_agent_created')
      .on(table.kilo_user_id, table.created_at.desc().nullsFirst())
      .where(
        sql`${table.parent_session_id} IS NULL AND ${table.cloud_agent_session_id} IS NOT NULL`
      )
      .concurrently(),
    // Supports the bounded liveness prefilter of the active-sessions
    // cloud-agent candidate query (`cloudCandidateQuery`), whose recency
    // branch tests `cloudAgentLiveRecencyAt(...) > now() - interval '15
    // minutes'` for one user. The open-run branch is bounded through the open
    // runs' `cloud_agent_session_id`, so the candidate scan no longer walks the
    // user's stale cloud history. Built concurrently — `cli_sessions_v2` is
    // large.
    index('IDX_cli_sessions_v2_user_cloud_agent_live_recency')
      .on(table.kilo_user_id, cloudAgentLiveRecencyAt(table))
      .where(
        sql`${table.parent_session_id} IS NULL AND ${table.cloud_agent_session_id} IS NOT NULL`
      )
      .concurrently(),
    // Supports workspaceFolders.moveSession, which updates unlinked child
    // sessions by owner, organization, and scope while holding the worktree
    // row lock. Built concurrently — `cli_sessions_v2` is large.
    index('IDX_cli_sessions_v2_user_cloud_agent_scope_unlinked')
      .on(table.kilo_user_id, table.cloud_agent_session_scope_id)
      .where(
        sql`${table.cloud_agent_worktree_id} IS NULL AND ${table.cloud_agent_session_scope_id} IS NOT NULL`
      )
      .concurrently(),
    // Supports `loadRepositoryUsageByKey`, which aggregates top-level Cloud Agent
    // sessions per user and organization by `git_url`. Covers the filtered
    // columns so the ranking read can use an index-only scan for both personal
    // and organization scopes. Built concurrently — `cli_sessions_v2` is large.
    index('IDX_cli_sessions_v2_user_org_cloud_agent_repo_usage')
      .on(table.kilo_user_id, table.organization_id, table.git_url, table.created_at)
      .where(
        sql`${table.parent_session_id} IS NULL AND ${table.cloud_agent_session_id} IS NOT NULL AND ${table.git_url} IS NOT NULL`
      )
      .concurrently(),
    // Supports verified PR stack-linking lookups by worktree
    // (`readVerifiedSessionsByWorktrees`), which filter by worktree and tenant
    // and order by `updated_at DESC`. Leading with `cloud_agent_worktree_id`
    // serves organization and personal tenants, while the partial predicate
    // keeps PR-less and unverified sessions out of the B-tree. Built
    // concurrently — `cli_sessions_v2` is large.
    index('IDX_cli_sessions_v2_worktree_org_verified_pr_updated')
      .on(
        table.cloud_agent_worktree_id,
        table.organization_id,
        table.updated_at.desc().nullsFirst()
      )
      .where(
        sql`${table.cloud_agent_worktree_id} IS NOT NULL AND ${table.pr_url} IS NOT NULL AND ${table.pr_number} IS NOT NULL AND ${table.pr_link_verified_at} IS NOT NULL`
      )
      .concurrently(),
    // Supports the hosted workspace PR refresh candidate lookup, which filters
    // by worktree, owner, and organization (personal or organization scope),
    // orders by verified PR first then most recently updated, and reads
    // `session_id`. Covers the ordered read for an index-only scan. Built
    // concurrently — `cli_sessions_v2` is large.
    index('IDX_cli_sessions_v2_worktree_owner_org_pr_refresh')
      .on(
        table.cloud_agent_worktree_id,
        table.kilo_user_id,
        table.organization_id,
        sql`(${table.pr_link_verified_at} IS NOT NULL) DESC`,
        table.updated_at.desc().nullsFirst(),
        table.session_id
      )
      .where(
        sql`${table.parent_session_id} IS NULL AND ${table.cloud_agent_worktree_id} IS NOT NULL`
      )
      .concurrently(),
    // Supports the Cloud Agent root-session list, which filters top-level
    // Cloud Agent rows for one user and orders by the cursor's millisecond
    // update time and then session id descending. The expression matches
    // `cliSessionUpdatedAtMillisecond`, so both the cursor predicate and order
    // seek the index instead of sorting the user's history. Built concurrently
    // — `cli_sessions_v2` is large.
    index('IDX_cli_sessions_v2_user_root_updated_ms_session')
      .on(
        table.kilo_user_id,
        sql`${cliSessionUpdatedAtMillisecond(table)} DESC`,
        table.session_id.desc().nullsFirst()
      )
      .where(
        sql`${table.parent_session_id} IS NULL AND ${table.cloud_agent_session_id} IS NOT NULL`
      )
      .concurrently(),
  ]
);

export type CliSessionV2 = typeof cli_sessions_v2.$inferSelect;
export type NewCliSessionV2 = typeof cli_sessions_v2.$inferInsert;

export const SESSION_CLOSED_TURN_REASONS = [
  'completed',
  'error',
  'interrupted',
  'superseded',
] as const;
export type SessionClosedTurnReason = (typeof SESSION_CLOSED_TURN_REASONS)[number];

export type SessionClosedTurnRequestedModel = {
  providerID: string;
  modelID: string;
  variant?: string;
};

// One row per turn a client closed, keyed by the user message that started the
// turn. Session ingest writes it from `session_close` items that name the turn;
// a replayed close keeps the first row. `organization_id` is the session's
// organization when the close was recorded, not the producer's claim.
export const session_closed_turns = pgTable(
  'session_closed_turns',
  {
    session_id: text().notNull(),
    kilo_user_id: text().notNull(),
    turn_message_id: text().notNull(),
    organization_id: uuid().references(() => organizations.id, { onDelete: 'set null' }),
    closed_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    reason: text().$type<SessionClosedTurnReason>().notNull(),
    // Null when the producer did not report it.
    requested_model: jsonb().$type<SessionClosedTurnRequestedModel>(),
    auto: boolean(),
    // Later user message IDs the turn continued under (compaction, subtask
    // continuations), so their usage can be matched to this turn.
    continuation_message_ids: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
  },
  table => [
    // Leads with the user, so account erasure deletes by key.
    primaryKey({ columns: [table.kilo_user_id, table.session_id, table.turn_message_id] }),
    foreignKey({
      columns: [table.session_id, table.kilo_user_id],
      foreignColumns: [cli_sessions_v2.session_id, cli_sessions_v2.kilo_user_id],
      name: 'session_closed_turns_session_fk',
    }).onDelete('cascade'),
    index('IDX_session_closed_turns_org_closed_at').on(table.organization_id, table.closed_at),
    check(
      'session_closed_turns_reason_check',
      sql`${table.reason} IN (${sql.join(
        SESSION_CLOSED_TURN_REASONS.map(reason => sql.raw(`'${reason}'`)),
        sql.raw(', ')
      )})`
    ),
  ]
);

export type SessionClosedTurn = typeof session_closed_turns.$inferSelect;
export type NewSessionClosedTurn = typeof session_closed_turns.$inferInsert;

export const cli_session_retirements = pgTable(
  'cli_session_retirements',
  {
    kilo_user_id: text().notNull(),
    session_id: text().notNull(),
    retired_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    erase_root_session_id: text().notNull(),
    erase_after: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [
    primaryKey({ columns: [table.kilo_user_id, table.session_id] }),
    index('cli_session_retirements_pending_tree')
      .on(table.kilo_user_id, table.erase_root_session_id, table.session_id)
      .where(sql`${table.erase_after} IS NOT NULL`),
    index('cli_session_retirements_pending_due')
      .on(table.erase_after, table.kilo_user_id, table.session_id)
      .where(sql`${table.erase_after} IS NOT NULL`),
    index('cli_session_retirements_erase_null_tree')
      .on(table.kilo_user_id, table.erase_root_session_id)
      .where(sql`${table.erase_after} IS NULL`)
      .concurrently(),
  ]
);

export const cli_session_ingest_publications = pgTable(
  'cli_session_ingest_publications',
  {
    session_id: text().notNull(),
    kilo_user_id: text().notNull(),
    publication_id: uuid().notNull(),
    organization_id: uuid(),
    manifest_sha256: text().notNull(),
  },
  table => [
    primaryKey({ columns: [table.session_id, table.kilo_user_id] }),
    foreignKey({
      columns: [table.session_id, table.kilo_user_id],
      foreignColumns: [cli_sessions_v2.session_id, cli_sessions_v2.kilo_user_id],
      name: 'cli_session_ingest_publications_session_fk',
    }).onDelete('cascade'),
  ]
);

export const cloud_agent_pr_watches = pgTable(
  'cloud_agent_pr_watches',
  {
    id: idPrimaryKeyColumn,
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    organization_id: uuid().references(() => organizations.id, { onDelete: 'cascade' }),
    integration_id: uuid()
      .notNull()
      .references(() => platform_integrations.id, { onDelete: 'cascade' }),
    installation_id: text().notNull(),
    github_app_type: text().$type<'standard' | 'lite'>().notNull(),
    repository_id: text().notNull(),
    repo_url: text().notNull(),
    pr_number: integer().notNull(),
    source_session_id: text().notNull(),
    source_cloud_agent_session_id: text().notNull(),
    worktree_id: text().notNull(),
    head_ref: text().notNull(),
    base_ref: text().notNull(),
    head_sha: text().notNull(),
    base_sha: text().notNull(),
    status: text().$type<WatchPrStatus>().notNull().default('watching'),
    generation: integer().notNull().default(1),
    pending_revision: integer().notNull().default(0),
    policy: jsonb().$type<WatchPrPolicy>().notNull(),
    projection: jsonb().$type<unknown>().notNull(),
    lifecycle_reason: text(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    last_event_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_cloud_agent_pr_watches_live_pr')
      .on(table.repository_id, table.pr_number)
      .where(sql`${table.status} != 'finished'`),
    index('IDX_cloud_agent_pr_watches_owner').on(table.kilo_user_id, table.worktree_id),
    index('IDX_cloud_agent_pr_watches_updated').on(table.updated_at),
    index('IDX_cloud_agent_pr_watches_event_identity').on(
      table.installation_id,
      table.github_app_type,
      table.repository_id,
      table.pr_number
    ),
    index('IDX_cloud_agent_pr_watches_head').on(table.repository_id, table.head_sha),
    check(
      'cloud_agent_pr_watches_status_check',
      sql`${table.status} IN ('watching', 'paused', 'finished')`
    ),
    check(
      'cloud_agent_pr_watches_app_type_check',
      sql`${table.github_app_type} IN ('standard', 'lite')`
    ),
    check(
      'cloud_agent_pr_watches_version_check',
      sql`${table.generation} > 0 AND ${table.pending_revision} >= 0 AND ${table.pr_number} > 0`
    ),
    check(
      'cloud_agent_pr_watches_repo_url_check',
      sql`${table.repo_url} = lower(${table.repo_url}) AND ${table.repo_url} ~ '^https://github[.]com/[^/]+/[^/]+$'`
    ),
  ]
);

export type CloudAgentPrWatch = typeof cloud_agent_pr_watches.$inferSelect;

export const cloud_agent_pr_watch_activity = pgTable(
  'cloud_agent_pr_watch_activity',
  {
    id: idPrimaryKeyColumn,
    watch_id: uuid()
      .notNull()
      .references(() => cloud_agent_pr_watches.id, { onDelete: 'cascade' }),
    generation: integer().notNull(),
    delivery_id: text(),
    kind: text().notNull(),
    reason: text(),
    data: jsonb().$type<unknown>(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_cloud_agent_pr_watch_activity_delivery').on(
      table.watch_id,
      table.generation,
      table.delivery_id
    ),
    index('IDX_cloud_agent_pr_watch_activity_watch').on(table.watch_id, table.created_at),
    index('IDX_cloud_agent_pr_watch_activity_created').on(table.created_at),
    // Webhook deduplication looks up a watch's deliveries across generations
    // under a FOR UPDATE lock on the watch row.
    index('IDX_cloud_agent_pr_watch_activity_watch_delivery')
      .on(table.watch_id, table.delivery_id)
      .where(sql`${table.delivery_id} IS NOT NULL`)
      .concurrently(),
  ]
);

export const todo_lists = pgTable(
  'todo_lists',
  {
    id: idPrimaryKeyColumn,
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    organization_id: uuid().references(() => organizations.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    emoji: text(),
    git_url: text(),
    mode: text(),
    model: text(),
    variant: text(),
    position: text().notNull(),
    archived_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    // Target of the composite owner foreign key on `todo_items`.
    unique('UQ_todo_lists_id_kilo_user_id').on(table.id, table.kilo_user_id),
    index('IDX_todo_lists_owner_scope_position').on(
      table.kilo_user_id,
      table.organization_id,
      table.position
    ),
    check(
      'todo_lists_name_check',
      sql`char_length(btrim(${table.name})) BETWEEN 1 AND 100 AND ${table.name} = btrim(${table.name})`
    ),
    check('todo_lists_emoji_check', sql`char_length(${table.emoji}) <= 16`),
  ]
);

export type TodoListRow = typeof todo_lists.$inferSelect;

export const todo_items = pgTable(
  'todo_items',
  {
    id: idPrimaryKeyColumn,
    list_id: uuid().notNull(),
    kilo_user_id: text().notNull(),
    title: text().notNull(),
    notes: text(),
    done_at: timestamp({ withTimezone: true, mode: 'string' }),
    position: text().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    foreignKey({
      columns: [table.list_id, table.kilo_user_id],
      foreignColumns: [todo_lists.id, todo_lists.kilo_user_id],
      name: 'todo_items_list_id_kilo_user_id_fk',
    }).onDelete('cascade'),
    // Target of the composite owner foreign key on `todo_item_sessions`.
    unique('UQ_todo_items_id_kilo_user_id').on(table.id, table.kilo_user_id),
    index('IDX_todo_items_list_position').on(table.list_id, table.position),
    check(
      'todo_items_title_check',
      sql`char_length(btrim(${table.title})) BETWEEN 1 AND 500 AND ${table.title} = btrim(${table.title})`
    ),
    check('todo_items_notes_check', sql`char_length(${table.notes}) <= 10000`),
  ]
);

export type TodoItemRow = typeof todo_items.$inferSelect;

export const todo_item_sessions = pgTable(
  'todo_item_sessions',
  {
    todo_item_id: uuid().notNull(),
    session_id: text().notNull(),
    kilo_user_id: text().notNull(),
    origin: text().$type<TodoItemSessionOrigin>().notNull(),
    linked_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    // One session links to at most one to-do.
    primaryKey({ columns: [table.session_id, table.kilo_user_id] }),
    foreignKey({
      columns: [table.todo_item_id, table.kilo_user_id],
      foreignColumns: [todo_items.id, todo_items.kilo_user_id],
      name: 'todo_item_sessions_todo_item_id_kilo_user_id_fk',
    }).onDelete('cascade'),
    // No foreign key to `cli_sessions_v2`: a Cloud Agent chat's session row lives in Session Sync
    // and may have no `cli_sessions_v2` row at all. The link keeps only the identity it names.
    index('IDX_todo_item_sessions_todo_item_id').on(table.todo_item_id, table.kilo_user_id),
    enumCheck('todo_item_sessions_origin_check', table.origin, TodoItemSessionOrigin),
  ]
);

export type CloudAgentSessionFailureStage =
  | 'sandbox_identity'
  | 'registration'
  | 'initial_admission'
  | 'transport';
export type CloudAgentSessionFailureCode =
  | 'sandbox_id_derivation_failed'
  | 'do_registration_rejected'
  | 'initial_admission_rejected'
  | 'initial_queue_full'
  | 'invalid_initial_intent'
  | 'do_rpc_outcome_unknown';
export type CloudAgentFailureReason =
  | 'insufficient_credits'
  | 'rate_limited'
  | 'model_unavailable'
  | 'provider_authentication'
  | 'setup_command'
  | 'source_control_authentication'
  | 'source_control_configuration'
  | 'source_control_clone_timeout'
  | 'source_control_checkout_timeout'
  | 'source_control_repository_corrupt'
  | 'sandbox_capacity'
  | 'sandbox_connectivity'
  | 'runtime_startup'
  | 'wrapper_liveness'
  | 'delivery'
  | 'managed_provider_unavailable'
  | 'managed_provider_authentication'
  | 'managed_model_configuration'
  | 'model_catalog_unavailable'
  | 'chatgpt_usage_limit'
  | 'organization_unavailable'
  | 'variant_unsupported'
  | 'provider_unavailable'
  | 'provider_disconnect'
  | 'gateway_unavailable'
  | 'request_timeout'
  | 'assistant_invalid_request'
  | 'assistant_context_limit'
  | 'assistant_output_limit'
  | 'assistant_content_filter'
  | 'assistant_structured_output'
  | 'provider_ownership_unknown'
  | 'source_control_network'
  | 'source_control_server_error'
  | 'assistant_unknown'
  | 'wrapper_disconnected'
  | 'wrapper_startup'
  | 'wrapper_crash'
  | 'assistant_no_reply'
  | 'user_interrupt'
  | 'container_shutdown'
  | 'system_interrupt'
  | 'workspace_unknown'
  | 'session_import_timeout'
  | 'session_import_failed'
  | 'setup_command_timeout'
  | 'container_limit_reached'
  | 'compute_account_limit_reached'
  | 'account_blocked'
  | 'admission_capacity'
  | 'admission_not_found'
  | 'admission_internal'
  | 'admission_compute_stopping'
  | 'admission_billing_unavailable'
  | 'admission_forbidden'
  | 'session_coordination'
  | 'initial_request_invalid'
  | 'initial_admission_unknown'
  // Deprecated producer values retained so historical text rows still resolve to
  // a label. Keep in sync with @kilocode/worker-utils/cloud-agent-failure.
  | 'invalid_request'
  | 'context_limit'
  | 'output_limit'
  | 'content_filter'
  | 'structured_output'
  | 'unclassified';

export const cloud_agent_sessions = pgTable(
  'cloud_agent_sessions',
  {
    cloud_agent_session_id: text().primaryKey().notNull(),
    kilo_session_id: text().notNull(),
    initial_message_id: text().notNull(),
    sandbox_id: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    failure_at: timestamp({ withTimezone: true, mode: 'string' }),
    failure_stage: text().$type<CloudAgentSessionFailureStage>(),
    failure_code: text().$type<CloudAgentSessionFailureCode>(),
    failure_responsibility: text().$type<CloudAgentFailureResponsibility>(),
    failure_reason: text().$type<CloudAgentFailureReason>(),
    error_message_redacted: text(),
    error_expires_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [
    uniqueIndex('UQ_cloud_agent_sessions_kilo_session_id').on(table.kilo_session_id),
    uniqueIndex('UQ_cloud_agent_sessions_initial_message_id').on(table.initial_message_id),
    index('IDX_cloud_agent_sessions_sandbox_id')
      .on(table.sandbox_id)
      .where(isNotNull(table.sandbox_id)),
    index('IDX_cloud_agent_sessions_created_at').on(table.created_at),
    index('IDX_cloud_agent_sessions_failure_created').on(
      table.failure_stage,
      table.failure_code,
      table.created_at
    ),
    index('IDX_cloud_agent_sessions_failure_at')
      .on(table.failure_at)
      .where(isNotNull(table.failure_at)),
    index('IDX_cloud_agent_sessions_failure_classification_at')
      .on(table.failure_stage, table.failure_code, table.failure_at)
      .where(isNotNull(table.failure_at)),
    index('IDX_cloud_agent_sessions_error_expires_at')
      .on(table.error_expires_at)
      .where(isNotNull(table.error_expires_at)),
    check(
      'cloud_agent_sessions_failure_classification_check',
      sql`(${table.failure_at} IS NULL AND ${table.failure_stage} IS NULL AND ${table.failure_code} IS NULL) OR
        (${table.failure_at} IS NOT NULL AND ${table.failure_stage} = 'sandbox_identity' AND ${table.failure_code} = 'sandbox_id_derivation_failed') OR
        (${table.failure_at} IS NOT NULL AND ${table.failure_stage} = 'registration' AND ${table.failure_code} = 'do_registration_rejected') OR
        (${table.failure_at} IS NOT NULL AND ${table.failure_stage} = 'initial_admission' AND ${table.failure_code} IN ('initial_admission_rejected', 'initial_queue_full', 'invalid_initial_intent')) OR
        (${table.failure_at} IS NOT NULL AND ${table.failure_stage} = 'transport' AND ${table.failure_code} = 'do_rpc_outcome_unknown')`
    ),
    check(
      'cloud_agent_sessions_error_message_bounded_check',
      sql`${table.error_message_redacted} IS NULL OR char_length(${table.error_message_redacted}) <= 4096`
    ),
    check(
      'cloud_agent_sessions_error_expiry_check',
      sql`(${table.error_message_redacted} IS NULL AND ${table.error_expires_at} IS NULL) OR
        (${table.error_message_redacted} IS NOT NULL AND ${table.error_expires_at} IS NOT NULL)`
    ),
  ]
);

export type CloudAgentSession = typeof cloud_agent_sessions.$inferSelect;
export type NewCloudAgentSession = typeof cloud_agent_sessions.$inferInsert;

/**
 * Pending-upload ledger for cloud agent attachments. An uploader admits a row
 * in status 'pending' before its R2 write (the presigned composer path and the
 * Kilo Bot upload path); send-time finalization flips the matching rows to
 * 'linked' in one transaction. A client release claims its own 'pending' rows
 * as 'released', which keeps the object key until the presigned-URL TTL passes
 * so a late PUT is still attributable; a released row counts against neither
 * the per-message nor the per-account ceiling. A cron reaper deletes the R2
 * objects behind every non-linked state, 'pending' and 'released', whose lease
 * has expired, recording each claimed row as 'reaped'. kilo_user_id is text()
 * because user IDs are not always UUIDs (OAuth users).
 */
export const cloud_agent_pending_uploads = pgTable(
  'cloud_agent_pending_uploads',
  {
    id: text().primaryKey().notNull(),
    kilo_user_id: text().notNull(),
    object_key: text().notNull().unique(),
    message_uuid: text().notNull(),
    attachment_id: text().notNull(),
    byte_size: integer().notNull(),
    status: text().notNull().default('pending'),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
  },
  table => [
    index('IDX_cloud_agent_pending_uploads_user_message_status').on(
      table.kilo_user_id,
      table.message_uuid,
      table.status
    ),
    // The hourly reaper scans
    // `status IN ('pending', 'released') AND expires_at < now()`, which the
    // composite index above cannot serve.
    index('IDX_cloud_agent_pending_uploads_expired')
      .on(table.expires_at)
      .concurrently()
      .where(sql`${table.status} IN ('pending', 'released')`),
    // Account-wide pending counts under the per-user advisory lock filter on
    // `kilo_user_id` and `status = 'pending'`. The composite user index above
    // orders `message_uuid` ahead of `status`, and historical non-pending rows
    // are retained indefinitely, so index only active pending rows per user.
    index('IDX_cloud_agent_pending_uploads_user_pending')
      .on(table.kilo_user_id)
      .concurrently()
      .where(sql`${table.status} = 'pending'`),
    check(
      'cloud_agent_pending_uploads_status_check',
      sql`${table.status} IN ('pending', 'linked', 'released', 'reaped')`
    ),
  ]
);

export type CloudAgentPendingUpload = typeof cloud_agent_pending_uploads.$inferSelect;
export type NewCloudAgentPendingUpload = typeof cloud_agent_pending_uploads.$inferInsert;

export type CloudAgentSessionRunFailureStage =
  | 'pre_dispatch'
  | 'post_dispatch_no_activity'
  | 'agent_activity'
  | 'interruption'
  | 'unknown';
export type CloudAgentSessionRunFailureCode =
  | 'sandbox_connect_failed'
  | 'container_limit_reached'
  | 'compute_account_limit_reached'
  | 'account_blocked'
  | 'admission_billing_unavailable'
  | 'workspace_setup_failed'
  | 'kilo_server_failed'
  | 'wrapper_start_failed'
  | 'invalid_delivery_request'
  | 'session_metadata_missing'
  | 'model_missing'
  | 'delivery_failure_unknown'
  | 'wrapper_disconnected'
  | 'wrapper_no_output'
  | 'wrapper_ping_timeout'
  | 'wrapper_error_before_activity'
  | 'assistant_error'
  | 'wrapper_error_after_activity'
  | 'missing_assistant_reply'
  | 'payment_required'
  | 'user_interrupt'
  | 'container_shutdown'
  | 'system_interrupt'
  | 'unclassified';

// Runtime container identity for a run. Keep in sync with
// CloudAgentRunContainerSchema in @kilocode/worker-utils/cloud-agent-queue-report.
export type CloudAgentRunContainer = {
  provider: 'cloudflare' | 'vercel' | 'cloudflare-containers' | 'aws';
  sandboxId: string;
  allocationId?: string;
  instanceId?: string;
  instanceType?: string;
  vcpus?: number;
  memoryGib?: number;
  region?: string;
  imageRef?: string;
  snapshotId?: string;
  runtimeBuildId?: string;
  startSource?: 'image' | 'snapshot';
  runtimeHarness?: RuntimeHarness;
};

export const cloud_agent_session_runs = pgTable(
  'cloud_agent_session_runs',
  {
    cloud_agent_session_id: text()
      .notNull()
      .references(() => cloud_agent_sessions.cloud_agent_session_id, { onDelete: 'cascade' }),
    message_id: text().notNull(),
    wrapper_run_id: text(),
    container: jsonb().$type<CloudAgentRunContainer>(),
    status: text().notNull().$type<CloudAgentSessionRunStatus>(),
    queued_at: timestamp({ withTimezone: true, mode: 'string' }),
    dispatch_accepted_at: timestamp({ withTimezone: true, mode: 'string' }),
    agent_activity_observed_at: timestamp({ withTimezone: true, mode: 'string' }),
    terminal_at: timestamp({ withTimezone: true, mode: 'string' }),
    failure_stage: text().$type<CloudAgentSessionRunFailureStage>(),
    failure_code: text().$type<CloudAgentSessionRunFailureCode>(),
    failure_responsibility: text().$type<CloudAgentFailureResponsibility>(),
    failure_reason: text().$type<CloudAgentFailureReason>(),
    error_message_redacted: text(),
    error_expires_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [
    primaryKey({ columns: [table.cloud_agent_session_id, table.message_id] }),
    index('IDX_cloud_agent_session_runs_wrapper_run_id')
      .on(table.wrapper_run_id)
      .where(isNotNull(table.wrapper_run_id)),
    index('IDX_cloud_agent_session_runs_session_queued').on(
      table.cloud_agent_session_id,
      table.queued_at
    ),
    index('IDX_cloud_agent_session_runs_session_retention_at')
      .on(
        table.cloud_agent_session_id,
        sql`coalesce(${table.queued_at}, ${table.terminal_at}) DESC`
      )
      .concurrently(),
    index('IDX_cloud_agent_session_runs_latest')
      .on(
        table.cloud_agent_session_id,
        sql`${table.queued_at} DESC NULLS LAST`,
        table.message_id.desc()
      )
      .concurrently(),
    index('IDX_cloud_agent_session_runs_open')
      .on(
        table.cloud_agent_session_id,
        sql`${table.queued_at} DESC NULLS LAST`,
        table.message_id.desc()
      )
      .where(
        sql`${table.status} IN (${sql.join(
          CLOUD_AGENT_ACTIVE_RUN_STATUSES.map(status => sql.raw(`'${status}'`)),
          sql.raw(', ')
        )})`
      )
      .concurrently(),
    index('IDX_cloud_agent_session_runs_session_active')
      .on(table.cloud_agent_session_id)
      .where(sql`${table.terminal_at} IS NULL`)
      .concurrently(),
    index('IDX_cloud_agent_session_runs_queued_at').on(table.queued_at),
    index('IDX_cloud_agent_session_runs_terminal_at').on(table.terminal_at),
    index('IDX_cloud_agent_session_runs_status_terminal').on(table.status, table.terminal_at),
    index('IDX_cloud_agent_session_runs_failure_terminal').on(
      table.failure_stage,
      table.failure_code,
      table.terminal_at
    ),
    index('IDX_cloud_agent_session_runs_responsibility_reason_terminal')
      .on(table.failure_responsibility, table.failure_reason, table.terminal_at)
      .concurrently()
      .where(sql`${table.status} = 'failed'`),
    index('IDX_cloud_agent_session_runs_error_expires_at')
      .on(table.error_expires_at)
      .where(isNotNull(table.error_expires_at)),
    check(
      'cloud_agent_session_runs_status_check',
      sql`${table.status} IN (${sql.join(
        CLOUD_AGENT_SESSION_RUN_STATUSES.map(status => sql.raw(`'${status}'`)),
        sql.raw(', ')
      )})`
    ),
    check(
      'cloud_agent_session_runs_error_message_bounded_check',
      sql`${table.error_message_redacted} IS NULL OR char_length(${table.error_message_redacted}) <= 4096`
    ),
    check(
      'cloud_agent_session_runs_error_expiry_check',
      sql`(${table.error_message_redacted} IS NULL AND ${table.error_expires_at} IS NULL) OR
        (${table.error_message_redacted} IS NOT NULL AND ${table.error_expires_at} IS NOT NULL)`
    ),
  ]
);

export type CloudAgentSessionRun = typeof cloud_agent_session_runs.$inferSelect;
export type NewCloudAgentSessionRun = typeof cloud_agent_session_runs.$inferInsert;

/**
 * Per-tenant cache of the latest GitHub state observed for a `(repo, PR number)`
 * identity. Written by the `pull_request` webhook handler
 * and the manual `refreshAssociatedPullRequest` mutation; read by the
 * cli-sessions-v2 router to attach `associatedPr` to a session.
 *
 * Tenancy: XOR ownership columns mirror `platform_integrations`. A webhook
 * delivery from an org installation writes a row under that org; a user
 * installation writes under the user. Different tenants caching the same
 * `(git_url, pr_number)` produce separate rows and never contaminate
 * each other's reads.
 *
 * `git_url` is always stored in normalized form (see `normalizeGitUrl` in
 * `@kilocode/worker-utils`). Session rows must store `git_url` in the same
 * normalized shape for the join to match — the session-ingest queue consumer
 * enforces this on write for new sessions.
 */
export const github_branch_pull_requests = pgTable(
  'github_branch_pull_requests',
  {
    git_url: text().notNull(),
    git_branch: text().notNull(),
    owned_by_organization_id: uuid().references(() => organizations.id, { onDelete: 'cascade' }),
    owned_by_user_id: text().references(() => kilocode_users.id, { onDelete: 'cascade' }),
    // pr_url/pr_number/pr_state are nullable so we can persist a "no PR exists
    // for this branch" sentinel row: pr_last_synced_at then throttles repeated
    // refresh attempts even when GitHub has no matching PR.
    pr_url: text(),
    pr_number: integer(),
    pr_state: text(),
    pr_title: text(),
    pr_head_sha: text(),
    pr_observations: jsonb().$type<unknown>(),
    pr_review_decision: text(),
    pr_base_ref: text(),
    stack_number: integer(),
    stack_position: integer(),
    stack_size: integer(),
    review_decision_pending: boolean().notNull().default(false),
    review_decision_fetching_at: timestamp({ withTimezone: true, mode: 'string' }),
    pr_last_synced_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    // Identity is the PR, not the branch: the cache holds state/review for a
    // PR a session verifiably links, or a PR on the branch a Cloud Agent
    // workspace has checked out. Outside workspaces branch names are reused
    // and shared across sessions, so (git_url, git_branch) never identifies a
    // session's PR. These partial unique indexes serve as ON CONFLICT targets
    // for the webhook upsert, keyed by PR number.
    uniqueIndex('UQ_github_branch_prs_repo_pr_org')
      .on(table.git_url, table.pr_number, table.owned_by_organization_id)
      .where(isNotNull(table.pr_number))
      .concurrently(),
    uniqueIndex('UQ_github_branch_prs_repo_pr_user')
      .on(table.git_url, table.pr_number, table.owned_by_user_id)
      .where(isNotNull(table.pr_number))
      .concurrently(),
    // Session reads resolve a PR by identity (git_url, pr_number).
    index('IDX_github_branch_prs_url_pr_number').on(table.git_url, table.pr_number).concurrently(),
    // Cloud Agent workspace reads resolve their PR by the workspace's repository and branch.
    index('IDX_github_branch_prs_url_branch')
      .on(table.git_url, table.git_branch)
      .where(isNotNull(table.pr_number))
      .concurrently(),
    // Tenant-scoped workspace branch lookups avoid scanning shared (git_url, git_branch) entries.
    index('IDX_github_branch_prs_org_url_branch')
      .on(table.owned_by_organization_id, table.git_url, table.git_branch)
      .where(sql`${table.pr_number} IS NOT NULL AND ${table.owned_by_organization_id} IS NOT NULL`)
      .concurrently(),
    index('IDX_github_branch_prs_user_url_branch')
      .on(table.owned_by_user_id, table.git_url, table.git_branch)
      .where(sql`${table.pr_number} IS NOT NULL AND ${table.owned_by_user_id} IS NOT NULL`)
      .concurrently(),
    // GitHub check_run/status webhooks match a cached PR by repository head SHA
    // under FOR UPDATE without scanning every PR cached for the repository.
    index('IDX_github_branch_prs_url_head_sha')
      .on(table.git_url, table.pr_head_sha)
      .where(sql`${table.pr_number} IS NOT NULL AND ${table.pr_head_sha} IS NOT NULL`)
      .concurrently(),
    // Claiming pending review-decision rows is scoped to one tenant and reads
    // only rows with review_decision_pending = true, avoiding a cross-tenant scan.
    index('IDX_github_branch_prs_pending_review_org')
      .on(table.owned_by_organization_id, table.review_decision_fetching_at)
      .where(
        sql`${table.review_decision_pending} = true AND ${table.owned_by_organization_id} IS NOT NULL`
      )
      .concurrently(),
    index('IDX_github_branch_prs_pending_review_user')
      .on(table.owned_by_user_id, table.review_decision_fetching_at)
      .where(sql`${table.review_decision_pending} = true AND ${table.owned_by_user_id} IS NOT NULL`)
      .concurrently(),
    check(
      'github_branch_pull_requests_owner_check',
      sql`(
        (${table.owned_by_organization_id} IS NOT NULL AND ${table.owned_by_user_id} IS NULL) OR
        (${table.owned_by_organization_id} IS NULL AND ${table.owned_by_user_id} IS NOT NULL)
      )`
    ),
    check(
      'github_branch_pull_requests_review_decision_check',
      sql`${table.pr_review_decision} IS NULL OR ${table.pr_review_decision} IN ('approved', 'changes_requested', 'review_required')`
    ),
  ]
);

export type GithubBranchPullRequest = typeof github_branch_pull_requests.$inferSelect;
export type NewGithubBranchPullRequest = typeof github_branch_pull_requests.$inferInsert;

export const legacy_device_auth_issuance = pgTable(
  'legacy_device_auth_issuance',
  {
    id: integer().primaryKey(),
    retired: boolean().notNull(),
  },
  table => [check('legacy_device_auth_issuance_singleton', sql`${table.id} = 1`)]
);

export const device_auth_requests = pgTable(
  'device_auth_requests',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    /** Legacy plaintext poll secret, still written in Phase 1 for the rolling release. */
    code: text(),
    kilo_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'cascade',
    }),
    status: text()
      .$type<'pending' | 'approved' | 'denied' | 'expired' | 'consumed'>()
      .notNull()
      .default('pending'),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    approved_at: timestamp({ withTimezone: true, mode: 'string' }),
    consumed_at: timestamp({ withTimezone: true, mode: 'string' }),
    user_code: text(),
    device_code_hash: text(),
    user_agent: text(),
    ip_address: text(),
    /** The OAuth client the request asks to connect, when the requester names one. */
    requesting_client_id: text(),
    /** Display name of that client, as it is shown on the approval page. */
    requesting_client_name: text(),
    /** Origin (or app scheme) the approved code is delivered to, as shown to the approver. */
    requesting_redirect_origin: text(),
    /** When the approver confirmed that exact client; null until then. */
    client_confirmed_at: timestamp({ withTimezone: true, mode: 'string' }),
    /** SHA-256 hash of the pending account link secret to complete on approval. */
    pending_link_secret_hash: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_device_auth_requests_code').on(table.code),
    index('IDX_device_auth_requests_status').on(table.status),
    index('IDX_device_auth_requests_expires_at').on(table.expires_at),
    index('IDX_device_auth_requests_kilo_user_id').on(table.kilo_user_id),
    uniqueIndex('UQ_device_auth_requests_device_code_hash')
      .on(table.device_code_hash)
      .concurrently()
      .where(sql`${table.device_code_hash} IS NOT NULL`),
    uniqueIndex('UQ_device_auth_requests_user_code')
      .on(table.user_code)
      .concurrently()
      .where(sql`${table.user_code} IS NOT NULL`),
    index('IDX_device_auth_requests_pending_ip_expires_at')
      .on(table.ip_address, table.expires_at)
      .concurrently()
      .where(sql`${table.status} = 'pending' AND ${table.ip_address} IS NOT NULL`),
  ]
);

export type DeviceAuthRequest = typeof device_auth_requests.$inferSelect;

export const web_desktop_auth_schema = pgSchema('web_desktop_auth');

export const desktop_poll_token_provenance = web_desktop_auth_schema.table(
  'desktop_poll_token_provenance',
  {
    credential_hash: text().primaryKey(),
    expires_at: timestamp({ withTimezone: true, mode: 'date' }).notNull(),
  },
  table => [index('IDX_desktop_poll_token_provenance_expires_at').on(table.expires_at)]
);

export const device_sessions = pgTable(
  'device_sessions',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    device_auth_request_id: uuid(),
    user_agent: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    last_seen_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    revoked_at: timestamp({ withTimezone: true, mode: 'string' }),
    revoked_reason: text(),
  },
  table => [
    index('IDX_device_sessions_kilo_user_id').on(table.kilo_user_id),
    index('IDX_device_sessions_revoked_at').on(table.revoked_at),
  ]
);

export type DeviceSession = typeof device_sessions.$inferSelect;

export const device_refresh_tokens = pgTable(
  'device_refresh_tokens',
  {
    token_hash: text().primaryKey().notNull(),
    device_session_id: uuid()
      .notNull()
      .references(() => device_sessions.id, { onDelete: 'cascade' }),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    consumed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('IDX_device_refresh_tokens_device_session_id').on(table.device_session_id),
    index('IDX_device_refresh_tokens_expires_at').on(table.expires_at),
  ]
);

export type DeviceRefreshToken = typeof device_refresh_tokens.$inferSelect;

/**
 * A one-time, short-lived grant that opens one app-shell page for one user.
 *
 * The native app mints it through an authenticated mutation immediately before
 * it opens the in-app browser, and the web consumes it once at
 * `/app-shell/handoff`. The row carries the target the token opens, so the
 * consuming request cannot redirect anywhere else, and only the SHA-256 digest
 * of the issued token is stored: a leaked row authorizes nothing.
 */
export const app_shell_handoff_tokens = pgTable(
  'app_shell_handoff_tokens',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    token_hash: text().notNull(),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    /** The allow-listed shell path this token opens, including its query. */
    target_path: text().notNull(),
    /**
     * The UTS browser session the hand-off was minted from. Null for a hand-off
     * minted before the shell required one, or by a legacy web session. The
     * consume refuses unless the request still carries this live session for
     * the same account.
     */
    uts_session_id: text(),
    // The account's web-session pepper when the token was minted. Any rotation
    // (sign-out of browser sessions, an admin sign-out, account recovery)
    // leaves an unconsumed token unusable. See `revokeWebSessions`.
    web_session_pepper: text(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    consumed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_app_shell_handoff_tokens_token_hash').on(table.token_hash),
    index('IDX_app_shell_handoff_tokens_expires_at').on(table.expires_at),
    index('IDX_app_shell_handoff_tokens_kilo_user_id').on(table.kilo_user_id),
  ]
);

export type AppShellHandoffToken = typeof app_shell_handoff_tokens.$inferSelect;
export type NewAppShellHandoffToken = typeof app_shell_handoff_tokens.$inferInsert;

/**
 * A one-time, short-lived grant that lets a native app session add, rename, or
 * remove a passkey.
 *
 * A native session bearer never authorizes these changes by itself: a grant is
 * minted only after a fresh primary sign-in proof that resolved to the same
 * account, and it is bound to that account, the device session it was minted
 * for, and one operation. Only the SHA-256 digest of an issued grant is stored,
 * and the consuming write is one atomic `UPDATE`, so a leaked row or a replayed
 * grant authorizes nothing.
 *
 * Phases are explicit because the SSO proof completes in a browser after the
 * app asked for it: `pending` (the app has a requestId, no authority yet),
 * `approved` (the browser proved a fresh primary sign-in for the account), and
 * `issued` (the app collected the token). Only `issued` authorizes anything,
 * and `token_hash` exists only in that phase, so neither the requestId nor an
 * approved row can be presented to any endpoint as a grant.
 */
export const passkey_management_authorizations = pgTable(
  'passkey_management_authorizations',
  {
    id: uuid().primaryKey().defaultRandom(),
    // Null until an SSO request is collected, so a pending id or an approved
    // row cannot be replayed as a bearer grant.
    token_hash: text(),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    // Exactly one session binding names the grant: the legacy device session,
    // or the UTS grant (`sid`) behind a verified UTS bearer.
    device_session_id: uuid().references(() => device_sessions.id, { onDelete: 'cascade' }),
    uts_sid: text(),
    operation: text().notNull().$type<PasskeyManagementOperation>(),
    state: text().notNull().default('issued').$type<'pending' | 'approved' | 'issued'>(),
    // The WorkOS organization the approving browser session must be signed in
    // to, captured when an SSO request starts. Null for email and passkey
    // grants, which never leave the app.
    sso_organization_id: text(),
    // The account's web-session pepper when the grant was created. Account
    // recovery rotates it, so a grant minted before recovery authorizes
    // nothing afterwards. See `revokeWebSessions`.
    web_session_pepper: text(),
    // The registration challenge this grant minted options for, so an
    // attestation cannot be verified against a different grant. Null until the
    // enrollment options step runs; always null for rename and remove.
    passkey_challenge_id: uuid(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    approved_at: timestamp({ withTimezone: true, mode: 'string' }),
    consumed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_passkey_management_authorizations_token_hash').on(table.token_hash),
    index('IDX_passkey_management_authorizations_kilo_user_id').on(table.kilo_user_id),
    index('IDX_passkey_management_authorizations_expires_at').on(table.expires_at),
    check(
      'check_passkey_management_authorizations_operation',
      sql`${table.operation} IN (${sql.raw(PASSKEY_MANAGEMENT_OPERATION_SQL)})`
    ),
    check(
      'check_passkey_management_authorizations_state',
      sql`${table.state} IN ('pending', 'approved', 'issued')`
    ),
    // The phase and the stored digest cannot disagree: a row with no digest
    // authorizes nothing, and an empty digest would authorize nothing either.
    check(
      'check_passkey_management_authorizations_issued_digest',
      sql`(${table.state} = 'issued') = (${table.token_hash} IS NOT NULL)`
    ),
    // Only the pending phase exists without an approval, and only an approval
    // can create one. A grant minted directly in the app is never approved.
    check(
      'check_passkey_management_authorizations_pending_approved_at',
      sql`${table.state} <> 'pending' OR ${table.approved_at} IS NULL`
    ),
    check(
      'check_passkey_management_authorizations_approved_approved_at',
      sql`${table.state} <> 'approved' OR ${table.approved_at} IS NOT NULL`
    ),
    // Only an issued grant can be spent.
    check(
      'check_passkey_management_authorizations_consumed_at',
      sql`${table.state} = 'issued' OR ${table.consumed_at} IS NULL`
    ),
    // Exactly one session binding per grant.
    check(
      'check_passkey_management_authorizations_binding',
      sql`num_nonnulls(${table.device_session_id}, ${table.uts_sid}) = 1`
    ),
  ]
);

export type PasskeyManagementAuthorization = typeof passkey_management_authorizations.$inferSelect;
export type NewPasskeyManagementAuthorization =
  typeof passkey_management_authorizations.$inferInsert;

export const app_reported_messages = pgTable(
  'app_reported_messages',
  {
    report_id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    kilo_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    report_type: text().notNull(),
    signature: jsonb().$type<Record<string, unknown>>().notNull(),
    message: jsonb().$type<Record<string, unknown>>().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    cli_session_id: uuid().references(() => cliSessions.session_id, {
      onDelete: 'set null',
    }),
    mode: text(),
    model: text(),
  },
  table => [
    index('idx_app_reported_messages_cli_session_id').on(table.cli_session_id),
    index('idx_app_reported_messages_kilo_user_id').on(table.kilo_user_id).concurrently(),
    index('idx_app_reported_messages_created_at').on(table.created_at).concurrently(),
  ]
);

export type AppReportedMessage = typeof app_reported_messages.$inferSelect;

export const byok_api_keys = pgTable(
  'byok_api_keys',
  {
    id: idPrimaryKeyColumn,
    organization_id: uuid().references(() => organizations.id, {
      onDelete: 'cascade',
    }),
    kilo_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'cascade',
    }),
    provider_id: text().notNull(),
    encrypted_api_key_envelope: jsonb().$type<BYOKApiKeyEnvelope>(),
    management_source: text().$type<BYOKManagementSource>().notNull().default('user'),
    is_enabled: boolean().default(true).notNull(),
    settings: jsonb().$type<ByokApiKeySettings>().default({}).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
    created_by: text().notNull(),
  },
  table => [
    // Unique constraints for org and user ownership
    unique('UQ_byok_api_keys_org_provider').on(table.organization_id, table.provider_id),
    unique('UQ_byok_api_keys_user_provider').on(table.kilo_user_id, table.provider_id),
    // Indexes
    index('IDX_byok_api_keys_organization_id').on(table.organization_id),
    index('IDX_byok_api_keys_kilo_user_id').on(table.kilo_user_id),
    index('IDX_byok_api_keys_provider_id').on(table.provider_id),
    index('IDX_byok_api_keys_user_provider_created_at')
      .on(table.provider_id, table.created_at)
      .concurrently()
      .where(sql`${table.management_source} = 'user'`),
    enumCheck(
      'byok_api_keys_management_source_check',
      table.management_source,
      BYOKManagementSource
    ),
    // Owner check constraint (exactly one must be set)
    check(
      'byok_api_keys_owner_check',
      sql`(
        (${table.kilo_user_id} IS NOT NULL AND ${table.organization_id} IS NULL) OR
        (${table.kilo_user_id} IS NULL AND ${table.organization_id} IS NOT NULL)
      )`
    ),
  ]
);

export type BYOKApiKey = typeof byok_api_keys.$inferSelect;

/**
 * A "Sign in with ChatGPT" delegated connection. The integration is inherently
 * personal: a connection belongs to one person and is scoped to one account,
 * either that person's personal account (`organization_id` null) or one
 * organization they belong to. The same person can connect the same ChatGPT
 * subscription to several accounts by connecting each one separately, so the
 * owner is the `(kilo_user_id, organization_id)` pair. The one exception is the
 * organization's shared-services row, which belongs to the organization rather
 * than to the person who connected it.
 */
export const openai_chatgpt_connections = pgTable(
  'openai_chatgpt_connections',
  {
    id: idPrimaryKeyColumn,
    /**
     * The person who connected this row. Only the organization's shared-services
     * row is nullable here: that row belongs to the organization, so deleting the
     * connector's account clears the reference instead of taking the connection
     * with it — the foreign key clears it when the account row is deleted and
     * `softDeleteUser` clears it on the anonymization path. `created_by` keeps
     * the record, and every other row names its owner.
     */
    kilo_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'set null',
    }),
    organization_id: uuid().references(() => organizations.id, {
      onDelete: 'cascade',
    }),
    /** The connection payload, encrypted through the BYOK KMS service. */
    encrypted_connection_envelope: jsonb().$type<OpenAiChatGptConnectionEnvelope>(),
    is_enabled: boolean().default(true).notNull(),
    /**
     * True for the organization's shared-services connection: one row per
     * organization, used by the platform's own callers (code reviewer, Slack
     * bot) instead of any member's personal connection. The connecting person
     * is recorded in `created_by`, and the organization's shared connection is
     * revalidated against that person before it serves a request.
     */
    is_shared_services: boolean().default(false).notNull(),
    /**
     * The last time OpenAI answered a delegated request with a plan usage
     * limit. The gateway writes it, a request through the same connection that
     * succeeds clears it, and a reconnect clears it. It is request state, not
     * credential state, so it stays out of the encrypted payload. It gates
     * nothing: `readOpenAiChatGptUsageLimit` hides a record once the reset time
     * OpenAI reported has passed, and routing never reads it.
     */
    usage_limit_reached_at: timestamp({ withTimezone: true, mode: 'string' }),
    /** The reset time OpenAI reported with the limit, when it reported one. */
    usage_limit_resets_at: timestamp({ withTimezone: true, mode: 'string' }),
    usage_limit_error_code: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
    created_by: text().notNull(),
  },
  table => [
    uniqueIndex('UQ_openai_chatgpt_connections_personal')
      .on(table.kilo_user_id)
      .where(sql`${table.organization_id} IS NULL`),
    uniqueIndex('UQ_openai_chatgpt_connections_org_member')
      .on(table.kilo_user_id, table.organization_id)
      .where(sql`${table.organization_id} IS NOT NULL AND ${table.is_shared_services} = false`),
    uniqueIndex('UQ_openai_chatgpt_connections_org_shared_services')
      .on(table.organization_id)
      .where(sql`${table.is_shared_services} = true`),
    index('IDX_openai_chatgpt_connections_organization_id').on(table.organization_id),
  ]
);

export type OpenAiChatGptConnectionRow = typeof openai_chatgpt_connections.$inferSelect;

/**
 * A Claude payer connection linked through its Anthropic user profile to a
 * customer's Claude organization. No credential is stored: Kilo's operator
 * service account sends the requests, and the user profile ID names who pays.
 *
 * The owner columns record the scope that created the payer, reassigned to a
 * remaining active scope only if that creator's account is erased while another
 * scope still uses the payer. Active billing scopes are resolved through
 * `claude_billing_connection_grants`.
 *
 * Anthropic allows one user profile per customer organization for each OAuth
 * app, so `user_profile_id` is unique and kept after a removal: a reconnect
 * reuses it and gets the same connection back.
 */
export const claude_billing_connections = pgTable(
  'claude_billing_connections',
  {
    id: idPrimaryKeyColumn,
    kilo_user_id: text().references(() => kilocode_users.id, { onDelete: 'cascade' }),
    organization_id: uuid().references(() => organizations.id, { onDelete: 'cascade' }),
    user_profile_id: text().notNull(),
    /** Anthropic's `ocon_…` connection ID; null until an approval completes. */
    connection_id: text(),
    status: text()
      .$type<ClaudeBillingConnectionStatus>()
      .notNull()
      .default(ClaudeBillingConnectionStatus.Pending),
    /**
     * The last refusal code Anthropic answered a customer-billed request with,
     * such as `linked_organization_spend_limit_reached`. It explains the state
     * to the owner and gates nothing; a reconnect clears it.
     */
    last_refusal_code: text(),
    last_refusal_at: timestamp({ withTimezone: true, mode: 'string' }),
    connected_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
    created_by: text().notNull(),
  },
  table => [
    unique('UQ_claude_billing_connections_user_profile_id').on(table.user_profile_id),
    uniqueIndex('UQ_claude_billing_connections_personal')
      .on(table.kilo_user_id)
      .where(sql`${table.organization_id} IS NULL AND ${table.status} <> 'removed'`)
      .concurrently(),
    uniqueIndex('UQ_claude_billing_connections_org_member')
      .on(table.kilo_user_id, table.organization_id)
      .where(sql`${table.organization_id} IS NOT NULL AND ${table.status} <> 'removed'`)
      .concurrently(),
    uniqueIndex('UQ_claude_billing_connections_shared_services')
      .on(table.organization_id)
      .where(
        sql`${table.organization_id} IS NOT NULL AND ${table.kilo_user_id} IS NULL AND ${table.status} <> 'removed'`
      )
      .concurrently(),
    index('IDX_claude_billing_connections_kilo_user_org')
      .on(table.kilo_user_id, table.organization_id)
      .concurrently(),
    index('IDX_claude_billing_connections_org_kilo_user')
      .on(table.organization_id, table.kilo_user_id)
      .concurrently(),
    index('IDX_claude_billing_connections_connection_id')
      .on(table.connection_id)
      .where(sql`${table.connection_id} IS NOT NULL`)
      .concurrently(),
    index('IDX_claude_billing_connections_created_by_removed')
      .on(table.created_by)
      .where(sql`${table.status} = 'removed'`)
      .concurrently(),
    enumCheck(
      'claude_billing_connections_status_check',
      table.status,
      ClaudeBillingConnectionStatus
    ),
    check(
      'claude_billing_connections_owner_check',
      sql`${table.kilo_user_id} IS NOT NULL OR ${table.organization_id} IS NOT NULL`
    ),
  ]
);

export type ClaudeBillingConnectionRow = typeof claude_billing_connections.$inferSelect;

/**
 * Authorizes one Kilo billing scope to use a Claude payer connection. Multiple
 * scopes can share a payer only through these explicit grants.
 */
export const claude_billing_connection_grants = pgTable(
  'claude_billing_connection_grants',
  {
    id: idPrimaryKeyColumn,
    payer_connection_id: uuid()
      .notNull()
      .references(() => claude_billing_connections.id, { onDelete: 'cascade' }),
    kilo_user_id: text().references(() => kilocode_users.id, { onDelete: 'cascade' }),
    organization_id: uuid().references(() => organizations.id, { onDelete: 'cascade' }),
    created_by: text().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    /** Kept after removal so a reconnect reuses this payer's Anthropic profile. */
    removed_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [
    index('IDX_claude_billing_grants_payer_connection_id').on(table.payer_connection_id),
    uniqueIndex('UQ_claude_billing_grants_personal')
      .on(table.kilo_user_id)
      .where(sql`${table.organization_id} IS NULL`),
    uniqueIndex('UQ_claude_billing_grants_org_member')
      .on(table.kilo_user_id, table.organization_id)
      .where(sql`${table.organization_id} IS NOT NULL`),
    uniqueIndex('UQ_claude_billing_grants_shared_services')
      .on(table.organization_id)
      .where(sql`${table.organization_id} IS NOT NULL AND ${table.kilo_user_id} IS NULL`),
    check(
      'claude_billing_grants_owner_check',
      sql`${table.kilo_user_id} IS NOT NULL OR ${table.organization_id} IS NOT NULL`
    ),
  ]
);

export type ClaudeBillingConnectionGrantRow = typeof claude_billing_connection_grants.$inferSelect;

// Security Reviews - Phase 1
export const security_findings = pgTable(
  'security_findings',
  {
    id: idPrimaryKeyColumn,

    // Ownership (same pattern as cloud_agent_code_reviews)
    owned_by_organization_id: uuid().references(() => organizations.id, {
      onDelete: 'cascade',
    }),
    owned_by_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'cascade',
    }),

    // Platform integration reference
    platform_integration_id: uuid().references(() => platform_integrations.id, {
      onDelete: 'set null',
    }),

    // Repository
    repo_full_name: text().notNull(),
    // Immutable GitHub repository ID the finding was fetched through; null for older rows.
    provider_repository_id: text(),

    // Source identification
    source: text().notNull(), // 'dependabot' | 'pnpm_audit' | 'github_issue'
    source_id: text().notNull(), // Dependabot alert number as string

    // Severity (normalized)
    severity: text().notNull(), // 'critical' | 'high' | 'medium' | 'low'

    // Advisory info
    ghsa_id: text(),
    cve_id: text(),

    // Package info
    package_name: text().notNull(),
    package_ecosystem: text().notNull(), // 'npm' | 'pip' | 'gem' | etc.
    vulnerable_version_range: text(),
    patched_version: text(),
    manifest_path: text(),

    // Finding details
    title: text().notNull(),
    description: text(),

    // Status
    status: text().notNull().default('open'), // 'open' | 'fixed' | 'ignored'
    ignored_reason: text(),
    ignored_by: text(),
    fixed_at: timestamp({ withTimezone: true, mode: 'string' }),

    // SLA tracking
    sla_due_at: timestamp({ withTimezone: true, mode: 'string' }),

    // Dependabot-specific
    dependabot_html_url: text(),

    // Additional metadata from source (denormalized for queries)
    cwe_ids: text().array(), // CWE classification (e.g., ['CWE-79', 'CWE-89'])
    cvss_score: decimal({ precision: 3, scale: 1 }), // CVSS score (e.g., 9.8)
    dependency_scope: text(), // 'development' | 'runtime'

    // Agent session tracking (for analysis workflow)
    session_id: text(), // Cloud agent session ID (agent_xxx)
    cli_session_id: text(), // Kilo CLI session ID (ses_xxx from cli_sessions_v2)
    analysis_status: text(), // 'pending' | 'running' | 'completed' | 'failed'
    analysis_started_at: timestamp({ withTimezone: true, mode: 'string' }),
    analysis_completed_at: timestamp({ withTimezone: true, mode: 'string' }),
    analysis_error: text(), // Error message if analysis failed

    // LLM Analysis result - populated when analysis completes
    analysis: jsonb().$type<SecurityFindingAnalysis>(),

    // Raw data for debugging/future use
    raw_data: jsonb().$type<DependabotAlertRaw>(),

    // Timestamps
    first_detected_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    last_synced_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    // Owner-scoped source identity. The same external source alert can exist
    // independently for multiple Security Agent owners.
    uniqueIndex('uq_security_findings_user_source')
      .on(table.owned_by_user_id, table.repo_full_name, table.source, table.source_id)
      .where(sql`${table.owned_by_user_id} IS NOT NULL`),
    uniqueIndex('uq_security_findings_org_source')
      .on(table.owned_by_organization_id, table.repo_full_name, table.source, table.source_id)
      .where(sql`${table.owned_by_organization_id} IS NOT NULL`),
    // Immutable repository identity: one row per owner, repository ID and alert, whatever the name.
    uniqueIndex('uq_security_findings_user_repository_source')
      .on(table.owned_by_user_id, table.provider_repository_id, table.source, table.source_id)
      .where(
        sql`${table.owned_by_user_id} IS NOT NULL AND ${table.provider_repository_id} IS NOT NULL`
      )
      .concurrently(),
    uniqueIndex('uq_security_findings_org_repository_source')
      .on(
        table.owned_by_organization_id,
        table.provider_repository_id,
        table.source,
        table.source_id
      )
      .where(
        sql`${table.owned_by_organization_id} IS NOT NULL AND ${table.provider_repository_id} IS NOT NULL`
      )
      .concurrently(),
    // Indexes
    index('idx_security_findings_org_id').on(table.owned_by_organization_id),
    index('idx_security_findings_user_id').on(table.owned_by_user_id),
    index('idx_security_findings_repo').on(table.repo_full_name),
    index('idx_security_findings_severity').on(table.severity),
    index('idx_security_findings_status').on(table.status),
    index('idx_security_findings_package').on(table.package_name),
    index('idx_security_findings_sla_due_at').on(table.sla_due_at),
    index('idx_security_findings_org_fixed_at')
      .on(table.owned_by_organization_id, table.fixed_at.desc())
      .concurrently()
      .where(
        sql`${table.status} = 'fixed' AND ${table.fixed_at} IS NOT NULL AND ${table.owned_by_organization_id} IS NOT NULL`
      ),
    index('idx_security_findings_user_fixed_at')
      .on(table.owned_by_user_id, table.fixed_at.desc())
      .concurrently()
      .where(
        sql`${table.status} = 'fixed' AND ${table.fixed_at} IS NOT NULL AND ${table.owned_by_user_id} IS NOT NULL`
      ),
    index('idx_security_findings_org_status_repo')
      .on(table.owned_by_organization_id, table.status, table.repo_full_name)
      .concurrently()
      .where(sql`${table.status} = 'open' AND ${table.owned_by_organization_id} IS NOT NULL`),
    index('idx_security_findings_user_status_repo')
      .on(table.owned_by_user_id, table.status, table.repo_full_name)
      .concurrently()
      .where(sql`${table.status} = 'open' AND ${table.owned_by_user_id} IS NOT NULL`),
    index('idx_security_findings_org_status')
      .on(table.owned_by_organization_id, table.status)
      .concurrently()
      .where(sql`${table.owned_by_organization_id} IS NOT NULL`),
    index('idx_security_findings_user_status')
      .on(table.owned_by_user_id, table.status)
      .concurrently()
      .where(sql`${table.owned_by_user_id} IS NOT NULL`),
    index('idx_security_findings_org_open_sla_due_at')
      .on(table.owned_by_organization_id, table.sla_due_at, table.id)
      .concurrently()
      .where(
        sql`${table.status} = 'open' AND ${table.sla_due_at} IS NOT NULL AND ${table.owned_by_organization_id} IS NOT NULL`
      ),
    index('idx_security_findings_user_open_sla_due_at')
      .on(table.owned_by_user_id, table.sla_due_at, table.id)
      .concurrently()
      .where(
        sql`${table.status} = 'open' AND ${table.sla_due_at} IS NOT NULL AND ${table.owned_by_user_id} IS NOT NULL`
      ),
    index('idx_security_findings_org_auto_dismiss_candidates')
      .on(table.owned_by_organization_id, table.id)
      .concurrently()
      .where(
        sql`${table.status} = 'open' AND ${table.analysis_status} = 'completed' AND (${table.analysis}->'triage'->>'suggestedAction') = 'dismiss' AND ${table.owned_by_organization_id} IS NOT NULL`
      ),
    index('idx_security_findings_user_auto_dismiss_candidates')
      .on(table.owned_by_user_id, table.id)
      .concurrently()
      .where(
        sql`${table.status} = 'open' AND ${table.analysis_status} = 'completed' AND (${table.analysis}->'triage'->>'suggestedAction') = 'dismiss' AND ${table.owned_by_user_id} IS NOT NULL`
      ),
    // Agent session indexes
    index('idx_security_findings_session_id').on(table.session_id),
    index('idx_security_findings_cli_session_id').on(table.cli_session_id),
    index('idx_security_findings_analysis_status').on(table.analysis_status),
    index('idx_security_findings_org_analysis_in_flight')
      .on(table.owned_by_organization_id, table.analysis_status)
      .where(sql`${table.analysis_status} IN ('pending', 'running')`),
    index('idx_security_findings_user_analysis_in_flight')
      .on(table.owned_by_user_id, table.analysis_status)
      .where(sql`${table.analysis_status} IN ('pending', 'running')`),
    // Owner check constraint
    check(
      'security_findings_owner_check',
      sql`(
        (${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL)
      )`
    ),
  ]
);

export type SecurityFinding = typeof security_findings.$inferSelect;
export type NewSecurityFinding = typeof security_findings.$inferInsert;

export const security_finding_notifications = pgTable(
  'security_finding_notifications',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    finding_id: uuid().notNull(),
    recipient_user_id: text().notNull(),
    kind: text().$type<SecurityFindingNotificationKindType>().notNull(),
    status: text().$type<SecurityFindingNotificationStatusType>().notNull().default('staged'),
    attempt_count: integer().notNull().default(0),
    next_attempt_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    claimed_at: timestamp({ withTimezone: true, mode: 'string' }),
    sent_at: timestamp({ withTimezone: true, mode: 'string' }),
    error_message: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('uq_security_finding_notifications_finding_recipient_kind').on(
      table.finding_id,
      table.recipient_user_id,
      table.kind
    ),
    foreignKey({
      name: 'security_finding_notifications_finding_fk',
      columns: [table.finding_id],
      foreignColumns: [security_findings.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'security_finding_notifications_recipient_fk',
      columns: [table.recipient_user_id],
      foreignColumns: [kilocode_users.id],
    }).onDelete('cascade'),
    index('idx_security_finding_notifications_pending')
      .on(table.next_attempt_at, table.created_at, table.id)
      .where(sql`${table.status} = 'pending'`),
    index('idx_security_finding_notifications_pending_created_at')
      .on(table.created_at, table.id)
      .where(sql`${table.status} = 'pending'`)
      .concurrently(),
    index('idx_security_finding_notifications_staged')
      .on(table.created_at, table.id)
      .where(sql`${table.status} = 'staged'`),
    index('idx_security_finding_notifications_finding_id').on(table.finding_id),
    index('idx_security_finding_notifications_recipient_user_id').on(table.recipient_user_id),
    index('idx_security_finding_notifications_sending_claimed_at')
      .on(table.claimed_at)
      .where(sql`${table.status} = 'sending'`)
      .concurrently(),
    enumCheck(
      'security_finding_notifications_kind_check',
      table.kind,
      SecurityFindingNotificationKind
    ),
    enumCheck(
      'security_finding_notifications_status_check',
      table.status,
      SecurityFindingNotificationStatus
    ),
    check('security_finding_notifications_attempt_count_check', sql`${table.attempt_count} >= 0`),
    check(
      'security_finding_notifications_claimed_at_check',
      sql`(
        (${table.status} = 'sending' AND ${table.claimed_at} IS NOT NULL) OR
        (${table.status} <> 'sending' AND ${table.claimed_at} IS NULL)
      )`
    ),
    check(
      'security_finding_notifications_sent_at_check',
      sql`(
        (${table.status} = 'sent' AND ${table.sent_at} IS NOT NULL) OR
        (${table.status} <> 'sent' AND ${table.sent_at} IS NULL)
      )`
    ),
    check(
      'security_finding_notifications_error_message_length_check',
      sql`${table.error_message} IS NULL OR length(${table.error_message}) <= 500`
    ),
  ]
);

export type SecurityFindingNotification = typeof security_finding_notifications.$inferSelect;
export type NewSecurityFindingNotification = typeof security_finding_notifications.$inferInsert;

export const security_analysis_queue = pgTable(
  'security_analysis_queue',
  {
    id: idPrimaryKeyColumn,
    finding_id: uuid()
      .notNull()
      .references(() => security_findings.id, { onDelete: 'cascade' }),
    owned_by_organization_id: uuid().references(() => organizations.id, {
      onDelete: 'cascade',
    }),
    owned_by_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'cascade',
    }),
    queue_status: text().notNull(),
    severity_rank: smallint().notNull(),
    admitted_config_revision: integer(),
    queued_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    claimed_at: timestamp({ withTimezone: true, mode: 'string' }),
    claimed_by_job_id: text(),
    claim_token: text(),
    attempt_count: integer().notNull().default(0),
    reopen_requeue_count: integer().notNull().default(0),
    next_retry_at: timestamp({ withTimezone: true, mode: 'string' }),
    failure_code: text(),
    last_error_redacted: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_security_analysis_queue_finding_id').on(table.finding_id),
    check(
      'security_analysis_queue_owner_check',
      sql`(
        (${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL)
      )`
    ),
    check(
      'security_analysis_queue_status_check',
      sql`${table.queue_status} IN (${sql.join(
        SECURITY_ANALYSIS_QUEUE_STATUSES.map(status => sql.raw(`'${status}'`)),
        sql.raw(', ')
      )})`
    ),
    check(
      'security_analysis_queue_claim_token_required_check',
      sql`${table.queue_status} NOT IN ('pending', 'running') OR ${table.claim_token} IS NOT NULL`
    ),
    check(
      'security_analysis_queue_attempt_count_non_negative_check',
      sql`${table.attempt_count} >= 0`
    ),
    check(
      'security_analysis_queue_reopen_requeue_count_non_negative_check',
      sql`${table.reopen_requeue_count} >= 0`
    ),
    check(
      'security_analysis_queue_severity_rank_check',
      sql`${table.severity_rank} IN (0, 1, 2, 3)`
    ),
    check(
      'security_analysis_queue_failure_code_check',
      sql`${table.failure_code} IS NULL OR ${table.failure_code} IN (
        ${sql.join(
          AUTO_ANALYSIS_FAILURE_CODES.map(code => sql.raw(`'${code}'`)),
          sql.raw(',\n        ')
        )}
      )`
    ),
    index('idx_security_analysis_queue_claim_path_org')
      .on(
        table.owned_by_organization_id,
        sql`coalesce(${table.next_retry_at}, '-infinity'::timestamptz)`,
        table.severity_rank,
        table.queued_at,
        table.id
      )
      .where(sql`${table.queue_status} = 'queued'`),
    index('idx_security_analysis_queue_claim_path_user')
      .on(
        table.owned_by_user_id,
        sql`coalesce(${table.next_retry_at}, '-infinity'::timestamptz)`,
        table.severity_rank,
        table.queued_at,
        table.id
      )
      .where(sql`${table.queue_status} = 'queued'`),
    index('idx_security_analysis_queue_due_owners_org')
      .on(
        table.owned_by_organization_id,
        sql`coalesce(${table.next_retry_at}, '-infinity'::timestamptz)`
      )
      .where(
        sql`${table.queue_status} = 'queued' AND ${table.owned_by_organization_id} IS NOT NULL`
      )
      .concurrently(),
    index('idx_security_analysis_queue_due_owners_user')
      .on(table.owned_by_user_id, sql`coalesce(${table.next_retry_at}, '-infinity'::timestamptz)`)
      .where(sql`${table.queue_status} = 'queued' AND ${table.owned_by_user_id} IS NOT NULL`)
      .concurrently(),
    index('idx_security_analysis_queue_in_flight_org')
      .on(table.owned_by_organization_id, table.queue_status, table.claimed_at, table.id)
      .where(sql`${table.queue_status} IN ('pending', 'running')`),
    index('idx_security_analysis_queue_in_flight_user')
      .on(table.owned_by_user_id, table.queue_status, table.claimed_at, table.id)
      .where(sql`${table.queue_status} IN ('pending', 'running')`),
    index('idx_security_analysis_queue_lag_dashboards')
      .on(table.queued_at)
      .where(sql`${table.queue_status} = 'queued'`),
    index('idx_security_analysis_queue_pending_reconciliation')
      .on(table.claimed_at, table.id)
      .where(sql`${table.queue_status} = 'pending'`),
    index('idx_security_analysis_queue_running_reconciliation')
      .on(table.updated_at, table.id)
      .where(sql`${table.queue_status} = 'running'`),
    index('idx_security_analysis_queue_failure_trend')
      .on(table.failure_code, table.updated_at)
      .where(sql`${table.failure_code} IS NOT NULL`),
  ]
);

export type SecurityAnalysisQueue = typeof security_analysis_queue.$inferSelect;
export type NewSecurityAnalysisQueue = typeof security_analysis_queue.$inferInsert;

export const security_analysis_owner_state = pgTable(
  'security_analysis_owner_state',
  {
    id: idPrimaryKeyColumn,
    owned_by_organization_id: uuid().references(() => organizations.id, {
      onDelete: 'cascade',
    }),
    owned_by_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'cascade',
    }),
    auto_analysis_enabled_at: timestamp({ withTimezone: true, mode: 'string' }),
    blocked_until: timestamp({ withTimezone: true, mode: 'string' }),
    block_reason: text(),
    consecutive_actor_resolution_failures: integer().notNull().default(0),
    last_actor_resolution_failure_at: timestamp({
      withTimezone: true,
      mode: 'string',
    }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    check(
      'security_analysis_owner_state_owner_check',
      sql`(
        (${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL)
      )`
    ),
    check(
      'security_analysis_owner_state_block_reason_check',
      sql`${table.block_reason} IS NULL OR ${table.block_reason} IN ('INSUFFICIENT_CREDITS', 'ACTOR_RESOLUTION_FAILED', 'OPERATOR_PAUSE', 'GITHUB_TOKEN_UNAVAILABLE')`
    ),
    uniqueIndex('UQ_security_analysis_owner_state_org_owner')
      .on(table.owned_by_organization_id)
      .where(isNotNull(table.owned_by_organization_id)),
    uniqueIndex('UQ_security_analysis_owner_state_user_owner')
      .on(table.owned_by_user_id)
      .where(isNotNull(table.owned_by_user_id)),
  ]
);

export type SecurityAnalysisOwnerState = typeof security_analysis_owner_state.$inferSelect;

export type SecurityRemediationStatus =
  | 'queued'
  | 'running'
  | 'pr_opened'
  | 'failed'
  | 'blocked'
  | 'no_changes_needed'
  | 'cancelled';
export type SecurityRemediationAttemptStatus =
  | 'queued'
  | 'launching'
  | 'running'
  | 'pr_opened'
  | 'failed'
  | 'blocked'
  | 'no_changes_needed'
  | 'cancelled';
export type SecurityRemediationOrigin = 'auto_policy' | 'bulk_existing' | 'manual';

export const security_remediations = pgTable(
  'security_remediations',
  {
    id: idPrimaryKeyColumn,
    owned_by_organization_id: uuid().references(() => organizations.id, {
      onDelete: 'cascade',
    }),
    owned_by_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'cascade',
    }),
    finding_id: uuid()
      .notNull()
      .references(() => security_findings.id, { onDelete: 'cascade' }),
    repo_full_name: text().notNull(),
    status: text().$type<SecurityRemediationStatus>().notNull().default('queued'),
    latest_attempt_id: uuid(),
    latest_analysis_fingerprint: text(),
    latest_analysis_completed_at: timestamp({ withTimezone: true, mode: 'string' }),
    pr_url: text(),
    pr_number: integer(),
    pr_draft: boolean(),
    pr_head_branch: text(),
    pr_base_branch: text(),
    failure_code: text(),
    blocked_reason: text(),
    outcome_summary: text(),
    completed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_security_remediations_finding_id').on(table.finding_id),
    check(
      'security_remediations_owner_check',
      sql`(
        (${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL)
      )`
    ),
    check(
      'security_remediations_status_check',
      sql`${table.status} IN ('queued', 'running', 'pr_opened', 'failed', 'blocked', 'no_changes_needed', 'cancelled')`
    ),
    index('idx_security_remediations_org_status').on(table.owned_by_organization_id, table.status),
    index('idx_security_remediations_user_status').on(table.owned_by_user_id, table.status),
    index('idx_security_remediations_repo_status').on(table.repo_full_name, table.status),
    index('idx_security_remediations_latest_attempt').on(table.latest_attempt_id),
  ]
);

export type SecurityRemediation = typeof security_remediations.$inferSelect;
export type NewSecurityRemediation = typeof security_remediations.$inferInsert;

export const security_remediation_attempts = pgTable(
  'security_remediation_attempts',
  {
    id: idPrimaryKeyColumn,
    remediation_id: uuid()
      .notNull()
      .references(() => security_remediations.id, { onDelete: 'cascade' }),
    finding_id: uuid()
      .notNull()
      .references(() => security_findings.id, { onDelete: 'cascade' }),
    owned_by_organization_id: uuid().references(() => organizations.id, {
      onDelete: 'cascade',
    }),
    owned_by_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'cascade',
    }),
    repo_full_name: text().notNull(),
    origin: text().$type<SecurityRemediationOrigin>().notNull(),
    status: text().$type<SecurityRemediationAttemptStatus>().notNull().default('queued'),
    attempt_number: integer().notNull(),
    retry_of_attempt_id: uuid(),
    requested_by_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'set null',
    }),
    analysis_fingerprint: text().notNull(),
    analysis_completed_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    remediation_model_slug: text().notNull(),
    branch_name: text().notNull(),
    cloud_agent_session_id: text(),
    kilo_session_id: text(),
    execution_id: text(),
    priority: smallint().notNull().default(50),
    claim_token: text(),
    claimed_at: timestamp({ withTimezone: true, mode: 'string' }),
    claimed_by_job_id: text(),
    launch_attempt_count: integer().notNull().default(0),
    next_retry_at: timestamp({ withTimezone: true, mode: 'string' }),
    callback_attempt_token_hash: text(),
    failure_code: text(),
    blocked_reason: text(),
    last_error_redacted: text(),
    structured_result: jsonb().$type<Record<string, unknown>>(),
    final_assistant_message: text(),
    validation_evidence: jsonb().$type<Record<string, unknown>[]>(),
    risk_notes: text(),
    draft_reason: text(),
    pr_url: text(),
    pr_number: integer(),
    pr_draft: boolean(),
    pr_head_branch: text(),
    pr_base_branch: text(),
    cancellation_requested_at: timestamp({ withTimezone: true, mode: 'string' }),
    cancellation_requested_by_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'set null',
    }),
    queued_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    launched_at: timestamp({ withTimezone: true, mode: 'string' }),
    completed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    check(
      'security_remediation_attempts_owner_check',
      sql`(
        (${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL)
      )`
    ),
    check(
      'security_remediation_attempts_status_check',
      sql`${table.status} IN ('queued', 'launching', 'running', 'pr_opened', 'failed', 'blocked', 'no_changes_needed', 'cancelled')`
    ),
    check(
      'security_remediation_attempts_origin_check',
      sql`${table.origin} IN ('auto_policy', 'bulk_existing', 'manual')`
    ),
    check('security_remediation_attempts_attempt_number_check', sql`${table.attempt_number} >= 1`),
    check(
      'security_remediation_attempts_launch_attempt_count_check',
      sql`${table.launch_attempt_count} >= 0`
    ),
    uniqueIndex('UQ_security_remediation_attempts_number').on(
      table.remediation_id,
      table.attempt_number
    ),
    uniqueIndex('UQ_security_remediation_attempts_active_finding')
      .on(table.finding_id)
      .where(sql`${table.status} IN ('queued', 'launching', 'running')`),
    uniqueIndex('UQ_security_remediation_attempts_active_remediation')
      .on(table.remediation_id)
      .where(sql`${table.status} IN ('queued', 'launching', 'running')`),
    uniqueIndex('UQ_security_remediation_attempts_finding_fingerprint_terminal')
      .on(table.finding_id, table.analysis_fingerprint)
      .where(sql`${table.status} IN ('queued', 'launching', 'running', 'pr_opened')`),
    index('idx_security_remediation_attempts_org_claim')
      .on(
        table.owned_by_organization_id,
        sql`coalesce(${table.next_retry_at}, '-infinity'::timestamptz)`,
        table.priority,
        table.queued_at,
        table.id
      )
      .where(sql`${table.status} = 'queued'`),
    index('idx_security_remediation_attempts_user_claim')
      .on(
        table.owned_by_user_id,
        sql`coalesce(${table.next_retry_at}, '-infinity'::timestamptz)`,
        table.priority,
        table.queued_at,
        table.id
      )
      .where(sql`${table.status} = 'queued'`),
    index('idx_security_remediation_attempts_repo_claim')
      .on(
        table.repo_full_name,
        sql`coalesce(${table.next_retry_at}, '-infinity'::timestamptz)`,
        table.priority,
        table.queued_at,
        table.id
      )
      .where(sql`${table.status} = 'queued'`),
    index('idx_security_remediation_attempts_org_inflight')
      .on(table.owned_by_organization_id, table.status, table.claimed_at, table.id)
      .where(sql`${table.status} IN ('launching', 'running')`),
    index('idx_security_remediation_attempts_user_inflight')
      .on(table.owned_by_user_id, table.status, table.claimed_at, table.id)
      .where(sql`${table.status} IN ('launching', 'running')`),
    index('idx_security_remediation_attempts_repo_inflight')
      .on(table.repo_full_name, table.status, table.claimed_at, table.id)
      .where(sql`${table.status} IN ('launching', 'running')`),
    index('idx_security_remediation_attempts_cloud_agent_session').on(table.cloud_agent_session_id),
    index('idx_security_remediation_attempts_finding_fingerprint').on(
      table.finding_id,
      table.analysis_fingerprint
    ),
  ]
);

export type SecurityRemediationAttempt = typeof security_remediation_attempts.$inferSelect;
export type NewSecurityRemediationAttempt = typeof security_remediation_attempts.$inferInsert;

export type SecurityAgentCommandType =
  | 'sync'
  | 'dismiss_finding'
  | 'start_analysis'
  | 'apply_auto_remediation';
export type SecurityAgentCommandOrigin =
  | 'manual'
  | 'dashboard_refresh'
  | 'enable_initial_sync'
  | 'settings_include_existing';
export type SecurityAgentCommandStatus = 'accepted' | 'running' | 'succeeded' | 'failed' | 'no_op';

export const security_agent_commands = pgTable(
  'security_agent_commands',
  {
    id: idPrimaryKeyColumn,
    command_type: text().$type<SecurityAgentCommandType>().notNull(),
    origin: text().$type<SecurityAgentCommandOrigin>().notNull(),
    owned_by_organization_id: uuid().references(() => organizations.id, {
      onDelete: 'cascade',
    }),
    owned_by_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'cascade',
    }),
    finding_id: uuid().references(() => security_findings.id, { onDelete: 'set null' }),
    repo_full_name: text(),
    /**
     * Stable per-intent key from the client. A same-key request resolves to
     * this command instead of running the effect twice. Null for scheduled and
     * keyless commands.
     */
    operation_key: text(),
    status: text().$type<SecurityAgentCommandStatus>().notNull().default('accepted'),
    result_code: text(),
    result_metadata: jsonb().$type<Record<string, unknown>>(),
    last_error_redacted: text(),
    accepted_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    started_at: timestamp({ withTimezone: true, mode: 'string' }),
    completed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    check(
      'security_agent_commands_owner_check',
      sql`(
        (${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL)
      )`
    ),
    check(
      'security_agent_commands_type_check',
      sql`${table.command_type} IN ('sync', 'dismiss_finding', 'start_analysis', 'apply_auto_remediation')`
    ),
    check(
      'security_agent_commands_origin_check',
      sql`${table.origin} IN ('manual', 'dashboard_refresh', 'enable_initial_sync', 'settings_include_existing')`
    ),
    check(
      'security_agent_commands_status_check',
      sql`${table.status} IN ('accepted', 'running', 'succeeded', 'failed', 'no_op')`
    ),
    index('idx_security_agent_commands_org_created').on(
      table.owned_by_organization_id,
      table.created_at.desc()
    ),
    index('idx_security_agent_commands_user_created').on(
      table.owned_by_user_id,
      table.created_at.desc()
    ),
    index('idx_security_agent_commands_status_updated').on(table.status, table.updated_at),
    index('idx_security_agent_commands_finding_created').on(
      table.finding_id,
      table.created_at.desc()
    ),
    index('idx_security_agent_commands_org_active_created')
      .on(table.owned_by_organization_id, table.created_at.desc().nullsFirst())
      .concurrently()
      .where(
        sql`${table.owned_by_organization_id} IS NOT NULL AND ${table.status} IN ('accepted', 'running')`
      ),
    index('idx_security_agent_commands_user_active_created')
      .on(table.owned_by_user_id, table.created_at.desc().nullsFirst())
      .concurrently()
      .where(
        sql`${table.owned_by_user_id} IS NOT NULL AND ${table.status} IN ('accepted', 'running')`
      ),
    // Retry identity, one index per owner branch: an operation key is unique
    // per owner only, and the owner column of the other branch is NULL, which
    // a single composite unique index would treat as distinct and never
    // enforce. Both are partial so keyless commands stay unconstrained.
    uniqueIndex('UQ_security_agent_commands_org_operation_key')
      .on(table.owned_by_organization_id, table.operation_key)
      .concurrently()
      .where(
        sql`${table.owned_by_organization_id} IS NOT NULL AND ${table.operation_key} IS NOT NULL`
      ),
    uniqueIndex('UQ_security_agent_commands_user_operation_key')
      .on(table.owned_by_user_id, table.operation_key)
      .concurrently()
      .where(sql`${table.owned_by_user_id} IS NOT NULL AND ${table.operation_key} IS NOT NULL`),
  ]
);

export type SecurityAgentCommand = typeof security_agent_commands.$inferSelect;
export type NewSecurityAgentCommand = typeof security_agent_commands.$inferInsert;

export const security_agent_repository_sync_state = pgTable(
  'security_agent_repository_sync_state',
  {
    id: idPrimaryKeyColumn,
    owned_by_organization_id: uuid().references(() => organizations.id, {
      onDelete: 'cascade',
    }),
    owned_by_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'cascade',
    }),
    repo_full_name: text().notNull(),
    last_attempted_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    last_succeeded_at: timestamp({ withTimezone: true, mode: 'string' }),
    last_failure_code: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    check(
      'security_agent_repository_sync_state_owner_check',
      sql`(
        (${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL)
      )`
    ),
    uniqueIndex('UQ_security_agent_repository_sync_state_org_repo')
      .on(table.owned_by_organization_id, table.repo_full_name)
      .where(isNotNull(table.owned_by_organization_id)),
    uniqueIndex('UQ_security_agent_repository_sync_state_user_repo')
      .on(table.owned_by_user_id, table.repo_full_name)
      .where(isNotNull(table.owned_by_user_id)),
  ]
);

export type SecurityAgentRepositorySyncState =
  typeof security_agent_repository_sync_state.$inferSelect;
export type NewSecurityAgentRepositorySyncState =
  typeof security_agent_repository_sync_state.$inferInsert;

// Security Audit Log — SOC2-compliant audit trail for security agent actions
export const security_audit_log = pgTable(
  'security_audit_log',
  {
    id: idPrimaryKeyColumn,
    // XOR ownership: exactly one of owned_by_organization_id or owned_by_user_id must be set.
    owned_by_organization_id: uuid().references(() => organizations.id, {
      onDelete: 'cascade',
    }),
    owned_by_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'cascade',
    }),
    // actor_id is text to match kilocode_users.id; nullable for system-initiated actions
    actor_id: text(),
    actor_email: text(),
    actor_name: text(),
    actor_type: text().$type<SecurityAuditLogActorType>(),
    action: text().$type<SecurityAuditLogAction>().notNull(),
    resource_type: text().notNull(),
    resource_id: text().notNull(),
    before_state: jsonb().$type<Record<string, unknown>>(),
    after_state: jsonb().$type<Record<string, unknown>>(),
    metadata: jsonb().$type<Record<string, unknown>>(),
    finding_id: uuid(),
    occurred_at: timestamp({ withTimezone: true, mode: 'string' }),
    source_occurred_at: timestamp({ withTimezone: true, mode: 'string' }),
    event_key: text(),
    schema_version: smallint(),
    finding_snapshot: jsonb().$type<Record<string, unknown>>(),
    source_context: text().$type<SecurityFindingAuditSourceContext>(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    check(
      'security_audit_log_owner_check',
      sql`(${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL)`
    ),
    enumCheck('security_audit_log_action_check', table.action, SecurityAuditLogAction),
    enumCheck('security_audit_log_actor_type_check', table.actor_type, SecurityAuditLogActorType),
    enumCheck(
      'security_audit_log_source_context_check',
      table.source_context,
      SecurityFindingAuditSourceContext
    ),
    index('IDX_security_audit_log_org_created').on(
      table.owned_by_organization_id,
      table.created_at
    ),
    index('IDX_security_audit_log_user_created').on(table.owned_by_user_id, table.created_at),
    index('IDX_security_audit_log_resource').on(table.resource_type, table.resource_id),
    index('IDX_security_audit_log_actor').on(table.actor_id, table.created_at),
    index('IDX_security_audit_log_action').on(table.action, table.created_at),
    uniqueIndex('UQ_security_audit_log_org_event_key')
      .on(table.owned_by_organization_id, table.event_key)
      .where(sql`${table.owned_by_organization_id} IS NOT NULL AND ${table.event_key} IS NOT NULL`),
    uniqueIndex('UQ_security_audit_log_user_event_key')
      .on(table.owned_by_user_id, table.event_key)
      .where(sql`${table.owned_by_user_id} IS NOT NULL AND ${table.event_key} IS NOT NULL`),
    index('IDX_security_audit_log_org_occurred')
      .on(table.owned_by_organization_id, table.occurred_at, table.id)
      .where(
        sql`${table.owned_by_organization_id} IS NOT NULL AND ${table.occurred_at} IS NOT NULL`
      ),
    index('IDX_security_audit_log_user_occurred')
      .on(table.owned_by_user_id, table.occurred_at, table.id)
      .where(sql`${table.owned_by_user_id} IS NOT NULL AND ${table.occurred_at} IS NOT NULL`),
    index('IDX_security_audit_log_finding_occurred')
      .on(table.finding_id, sql`COALESCE(${table.occurred_at}, ${table.created_at})`)
      .where(sql`${table.finding_id} IS NOT NULL`)
      .concurrently(),
    index('IDX_security_audit_log_org_effective_at')
      .on(
        table.owned_by_organization_id,
        sql`COALESCE(${table.occurred_at}, ${table.created_at})`,
        table.id
      )
      .where(sql`${table.owned_by_organization_id} IS NOT NULL`)
      .concurrently(),
    index('IDX_security_audit_log_user_effective_at')
      .on(
        table.owned_by_user_id,
        sql`COALESCE(${table.occurred_at}, ${table.created_at})`,
        table.id
      )
      .where(sql`${table.owned_by_user_id} IS NOT NULL`)
      .concurrently(),
    index('IDX_security_audit_log_org_created_id')
      .on(table.owned_by_organization_id, table.created_at, table.id)
      .where(sql`${table.owned_by_organization_id} IS NOT NULL`)
      .concurrently(),
    index('IDX_security_audit_log_user_created_id')
      .on(table.owned_by_user_id, table.created_at, table.id)
      .where(sql`${table.owned_by_user_id} IS NOT NULL`)
      .concurrently(),
  ]
);

export type SecurityAuditLogEntry = typeof security_audit_log.$inferSelect;

// Slack Bot Request Logs - for admin debugging and statistics
export type SlackBotEventType = 'app_mention' | 'message';
export type SlackBotRequestStatus = 'success' | 'error';

export const slack_bot_requests = pgTable(
  'slack_bot_requests',
  {
    id: idPrimaryKeyColumn,

    // Ownership (from the platform_integration)
    owned_by_organization_id: uuid().references(() => organizations.id, {
      onDelete: 'cascade',
    }),
    owned_by_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'cascade',
    }),

    // Platform integration reference
    platform_integration_id: uuid().references(() => platform_integrations.id, {
      onDelete: 'set null',
    }),

    // Slack identifiers
    slack_team_id: text().notNull(),
    slack_team_name: text(),
    slack_channel_id: text().notNull(),
    slack_user_id: text().notNull(),
    slack_thread_ts: text(),

    // Event info
    event_type: text().notNull().$type<SlackBotEventType>(),

    // Request details
    user_message: text().notNull(),
    user_message_truncated: text(), // First 200 chars for display

    // Response details
    status: text().notNull().$type<SlackBotRequestStatus>(),
    error_message: text(),
    response_time_ms: integer(),

    // Model and tool usage
    model_used: text(),
    tool_calls_made: text().array(), // e.g., ['spawn_cloud_agent']

    // Cloud Agent session (if spawned)
    cloud_agent_session_id: text(),

    // Timestamps
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    // Indexes for admin queries
    index('idx_slack_bot_requests_created_at').on(table.created_at),
    index('idx_slack_bot_requests_slack_team_id').on(table.slack_team_id),
    index('idx_slack_bot_requests_owned_by_org_id').on(table.owned_by_organization_id),
    index('idx_slack_bot_requests_owned_by_user_id').on(table.owned_by_user_id),
    index('idx_slack_bot_requests_status').on(table.status),
    index('idx_slack_bot_requests_event_type').on(table.event_type),
    // Composite index for daily stats queries
    index('idx_slack_bot_requests_team_created').on(table.slack_team_id, table.created_at),
    // Owner check constraint (exactly one must be set, or both null for orphaned records)
    check(
      'slack_bot_requests_owner_check',
      sql`(
        (${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NULL)
      )`
    ),
  ]
);

export type SlackBotRequest = typeof slack_bot_requests.$inferSelect;
export type NewSlackBotRequest = typeof slack_bot_requests.$inferInsert;

// ============ AGENT ENVIRONMENT PROFILES ============
// Profiles for storing reusable environment configurations for cloud-agent sessions

export const agent_environment_profiles = pgTable(
  'agent_environment_profiles',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    // Ownership: exactly one must be set (org OR user) - matches platform_integrations pattern
    owned_by_organization_id: uuid().references(() => organizations.id, { onDelete: 'cascade' }),
    owned_by_user_id: text().references(() => kilocode_users.id, { onDelete: 'cascade' }),
    created_by_user_id: text(), // Audit trail: the user who created this profile (useful for org-owned profiles)

    name: text().notNull(),
    description: text(),
    is_default: boolean().notNull().default(false), // Only one per owner via partial unique index

    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    // Unique name per owner
    uniqueIndex('UQ_agent_env_profiles_org_name')
      .on(table.owned_by_organization_id, table.name)
      .where(isNotNull(table.owned_by_organization_id)),
    uniqueIndex('UQ_agent_env_profiles_user_name')
      .on(table.owned_by_user_id, table.name)
      .where(isNotNull(table.owned_by_user_id)),
    // Only one default per owner (partial unique indexes)
    uniqueIndex('UQ_agent_env_profiles_org_default')
      .on(table.owned_by_organization_id)
      .where(sql`${table.is_default} = true AND ${table.owned_by_organization_id} IS NOT NULL`),
    uniqueIndex('UQ_agent_env_profiles_user_default')
      .on(table.owned_by_user_id)
      .where(sql`${table.is_default} = true AND ${table.owned_by_user_id} IS NOT NULL`),
    // Indexes
    index('IDX_agent_env_profiles_org_id').on(table.owned_by_organization_id),
    index('IDX_agent_env_profiles_user_id').on(table.owned_by_user_id),
    index('IDX_agent_env_profiles_created_by_user_id').on(table.created_by_user_id),
    // Owner check constraint (exactly one must be set)
    check(
      'agent_env_profiles_owner_check',
      sql`(
        (${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL)
      )`
    ),
  ]
);

export type AgentEnvironmentProfile = typeof agent_environment_profiles.$inferSelect;

// Single table for both env vars and secrets
export const agent_environment_profile_vars = pgTable(
  'agent_environment_profile_vars',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    profile_id: uuid()
      .notNull()
      .references(() => agent_environment_profiles.id, { onDelete: 'cascade' }),
    key: text().notNull(),
    value: text().notNull(), // Plaintext if is_secret=false, encrypted if is_secret=true
    is_secret: boolean().notNull().default(false),
    delivery: text({ enum: ['env', 'network'] })
      .notNull()
      .default('env'),
    allowed_hosts: text().array(),
    injection_locations: text().array(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    index('IDX_agent_env_profile_vars_profile_id').on(table.profile_id),
    unique('UQ_agent_env_profile_vars_profile_key').on(table.profile_id, table.key),
  ]
);

export type AgentEnvironmentProfileVar = typeof agent_environment_profile_vars.$inferSelect;

export const agent_environment_profile_commands = pgTable(
  'agent_environment_profile_commands',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    profile_id: uuid()
      .notNull()
      .references(() => agent_environment_profiles.id, { onDelete: 'cascade' }),
    sequence: integer().notNull(),
    command: text().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('IDX_agent_env_profile_commands_profile_id').on(table.profile_id),
    unique('UQ_agent_env_profile_commands_profile_sequence').on(table.profile_id, table.sequence),
  ]
);

export type AgentEnvironmentProfileCommand = typeof agent_environment_profile_commands.$inferSelect;

// ============ CLOUD AGENT REPOSITORY ENVIRONMENTS ============
// A repository environment is a saved, owner-scoped setup for one repository.
// It is distinct from an agent environment profile: a profile holds personal
// preferences, an environment holds how one repository is set up and shared.
// Identity columns are never compared across platforms: GitHub uses the
// lowercased repo path, GitLab the canonical credential-free clone URL, and
// Bitbucket the workspace/repository UUID pair.

const EGRESS_MODE_SQL = sql.raw(EGRESS_MODES.map(mode => `'${mode}'`).join(', '));

export const cloud_agent_environments = pgTable(
  'cloud_agent_environments',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    // Ownership: exactly one must be set (org XOR user) - matches the profile pattern.
    owned_by_organization_id: uuid().references(() => organizations.id, { onDelete: 'cascade' }),
    owned_by_user_id: text().references(() => kilocode_users.id, { onDelete: 'cascade' }),
    created_by_user_id: text(), // Audit trail: the user who created this environment.

    name: text().notNull(),
    // Nullable since multi-repository environments: a V2 row stores its members in
    // `repositories` and no identity here. See the identity check.
    platform: text({ enum: ['github', 'gitlab', 'bitbucket'] }),
    repo_full_name: text(),
    gitlab_clone_url: text(),
    bitbucket_workspace_uuid: uuid(),
    bitbucket_repository_uuid: uuid(),
    // V2 environments: the ordered members, each validated by the repository entry
    // schema in `@kilocode/cloud-agent-profile` on every write and every read.
    // Null for V1 environments, which keep their one repository in the identity
    // columns above.
    repositories: jsonb(),

    // Ordered setup commands run after clone. Array order is the run order.
    commands: text().array().default([]).notNull(),
    // Ordered start commands run in every session after setup, including a
    // session whose snapshot already ran setup. Not a build input, so it never
    // advances the revision.
    start_commands: text().array().default([]).notNull(),
    // Monotonic build-input revision. Advances when commands, plaintext
    // variables or secrets change; a rename or an identical write keeps it.
    configuration_revision: integer().default(1).notNull(),
    // Saved sandbox allocation key for this repository's sessions; null uses the
    // owner's default. Not a build input, so it never advances the revision.
    sandbox_allocation: text(),
    // Saved network egress policy. Both null keeps the legacy unrestricted
    // behavior. `unrestricted` also has no list. `allowlist` always has a list,
    // where an empty list permits only the server-owned Kilo/Git baseline.
    egress_mode: text().$type<EgressMode>(),
    egress_allowlist: text().array(),
    // Draft rows are written by an environment setup run and are invisible to
    // session matching, lists and builds until they are published.
    is_draft: boolean().default(false).notNull(),
    // The existing environment a draft will replace on publish; null for a new
    // environment. Only a draft may name one.
    draft_for_environment_id: uuid().references((): AnyPgColumn => cloud_agent_environments.id, {
      onDelete: 'cascade',
    }),
    // Hosts the setup agent found that sessions need. Always included in the
    // effective allowlist of restricted policies.
    egress_required_hosts: text().array(),

    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    // One environment per repository identity and owner.
    uniqueIndex('UQ_cloud_agent_environments_github_user')
      .on(table.owned_by_user_id, table.repo_full_name)
      .where(sql`${table.platform} = 'github' AND ${table.owned_by_user_id} IS NOT NULL`),
    uniqueIndex('UQ_cloud_agent_environments_github_org')
      .on(table.owned_by_organization_id, table.repo_full_name)
      .where(sql`${table.platform} = 'github' AND ${table.owned_by_organization_id} IS NOT NULL`),
    uniqueIndex('UQ_cloud_agent_environments_gitlab_user')
      .on(table.owned_by_user_id, table.gitlab_clone_url)
      .where(sql`${table.platform} = 'gitlab' AND ${table.owned_by_user_id} IS NOT NULL`),
    uniqueIndex('UQ_cloud_agent_environments_gitlab_org')
      .on(table.owned_by_organization_id, table.gitlab_clone_url)
      .where(sql`${table.platform} = 'gitlab' AND ${table.owned_by_organization_id} IS NOT NULL`),
    uniqueIndex('UQ_cloud_agent_environments_bitbucket_user')
      .on(table.owned_by_user_id, table.bitbucket_workspace_uuid, table.bitbucket_repository_uuid)
      .where(sql`${table.platform} = 'bitbucket' AND ${table.owned_by_user_id} IS NOT NULL`),
    uniqueIndex('UQ_cloud_agent_environments_bitbucket_org')
      .on(
        table.owned_by_organization_id,
        table.bitbucket_workspace_uuid,
        table.bitbucket_repository_uuid
      )
      .where(
        sql`${table.platform} = 'bitbucket' AND ${table.owned_by_organization_id} IS NOT NULL`
      ),
    index('IDX_cloud_agent_environments_user_id').on(table.owned_by_user_id),
    index('IDX_cloud_agent_environments_org_id').on(table.owned_by_organization_id),
    index('IDX_cloud_agent_environments_draft_for')
      .on(table.draft_for_environment_id)
      .concurrently(),
    check(
      'cloud_agent_environments_owner_check',
      sql`(
        (${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL)
      )`
    ),
    // `jsonb_path_ops` serves the `@>` containment lookup, which is the only use.
    index('IDX_cloud_agent_environments_repositories')
      .using('gin', table.repositories.op('jsonb_path_ops'))
      .concurrently(),
    // Exactly one alternative. V1: no `repositories` and the whole identity of
    // one platform. V2: a non-empty `repositories` and no identity column. `platform
    // IS NOT NULL` is explicit: `platform = 'github'` is UNKNOWN for a null
    // platform, and a check constraint accepts UNKNOWN.
    check(
      'cloud_agent_environments_identity_check',
      sql`(
        (
          ${table.repositories} IS NULL AND
          ${table.platform} IS NOT NULL AND
          ${table.repo_full_name} IS NOT NULL AND (
            (
              ${table.platform} = 'github' AND
              ${table.gitlab_clone_url} IS NULL AND
              ${table.bitbucket_workspace_uuid} IS NULL AND
              ${table.bitbucket_repository_uuid} IS NULL
            ) OR (
              ${table.platform} = 'gitlab' AND
              ${table.gitlab_clone_url} IS NOT NULL AND
              ${table.bitbucket_workspace_uuid} IS NULL AND
              ${table.bitbucket_repository_uuid} IS NULL
            ) OR (
              ${table.platform} = 'bitbucket' AND
              ${table.bitbucket_workspace_uuid} IS NOT NULL AND
              ${table.bitbucket_repository_uuid} IS NOT NULL AND
              ${table.gitlab_clone_url} IS NULL
            )
          )
        ) OR (
          ${table.repositories} IS NOT NULL AND
          jsonb_typeof(${table.repositories}) = 'array' AND
          ${table.repositories} <> '[]'::jsonb AND
          ${table.platform} IS NULL AND
          ${table.repo_full_name} IS NULL AND
          ${table.gitlab_clone_url} IS NULL AND
          ${table.bitbucket_workspace_uuid} IS NULL AND
          ${table.bitbucket_repository_uuid} IS NULL
        )
      )`
    ),
    check(
      'cloud_agent_environments_egress_policy_check',
      sql`(
        (
          (${table.egress_mode} IS NULL AND ${table.egress_allowlist} IS NULL) OR
          (${table.egress_mode} IS NOT NULL AND ${table.egress_mode} IN (${EGRESS_MODE_SQL}))
        ) AND
        (${table.egress_mode} IS DISTINCT FROM 'unrestricted' OR ${table.egress_allowlist} IS NULL) AND
        (${table.egress_mode} IS DISTINCT FROM 'allowlist' OR ${table.egress_allowlist} IS NOT NULL)
      )`
    ),
    check(
      'cloud_agent_environments_draft_target_check',
      sql`${table.draft_for_environment_id} IS NULL OR ${table.is_draft}`
    ),
  ]
);

export type CloudAgentEnvironment = typeof cloud_agent_environments.$inferSelect;

// Single table for both env vars and secrets - matches the profile var table.
/**
 * Extracts the SSM parameter path from an EC2 network-secret row's JSON value.
 * Non-AWS envelopes and malformed JSON yield NULL without raising cast errors.
 */
export function awsNetworkSecretVarParameterSql(valueColumn: AnyPgColumn): SQL<string> {
  return sql`substring(${valueColumn} FROM '"parameter"[[:space:]]*:[[:space:]]*"(/kilo/[0-9a-f-]{36}/secrets/[0-9a-f-]{36})"')`;
}

/**
 * Extracts the normalized SSM parameter paths from a setup run snapshot's
 * `previous_configuration.vars`. Legacy entries that omit `delivery` still match
 * because only `isSecret` is checked on each entry's string value.
 */
export function awsNetworkSecretRunParametersSql(dataColumn: AnyPgColumn): SQL<string[]> {
  // `chr(1)` cannot appear literally in jsonb text (jsonb escapes control characters),
  // so it safely isolates each exact SSM parameter path from surrounding JSON or
  // envelope content without parsing escaped quotes.
  return sql`array_remove(string_to_array(regexp_replace(regexp_replace(regexp_replace(jsonb_path_query_array(${dataColumn}->'previous_configuration'->'vars', '$[*] ? (@.isSecret == true).value'::jsonpath)::text, '(/kilo/[0-9a-f-]{36}/secrets/[0-9a-f-]{36})', chr(1) || '\\1' || chr(1), 'g'), '(' || chr(1) || '[^' || chr(1) || ']*' || chr(1) || ')[^' || chr(1) || ']*', '\\1', 'g'), '^[^' || chr(1) || ']*', ''), chr(1)), '')`;
}

export const cloud_agent_environment_vars = pgTable(
  'cloud_agent_environment_vars',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    environment_id: uuid()
      .notNull()
      .references(() => cloud_agent_environments.id, { onDelete: 'cascade' }),
    key: text().notNull(),
    value: text().notNull(), // Plaintext if is_secret=false, RSA+AES envelope JSON if is_secret=true
    is_secret: boolean().notNull().default(false),
    delivery: text({ enum: ['env', 'network'] })
      .notNull()
      .default('env'),
    allowed_hosts: text().array(),
    injection_locations: text().array(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    index('IDX_cloud_agent_environment_vars_environment_id').on(table.environment_id),
    unique('UQ_cloud_agent_environment_vars_environment_key').on(table.environment_id, table.key),
    index('IDX_cloud_agent_environment_vars_aws_parameter')
      .using('btree', awsNetworkSecretVarParameterSql(table.value))
      .where(
        sql`${table.is_secret} = true AND ${table.delivery} = 'network' AND ${awsNetworkSecretVarParameterSql(table.value)} IS NOT NULL`
      )
      .concurrently(),
  ]
);

export type CloudAgentEnvironmentVar = typeof cloud_agent_environment_vars.$inferSelect;

// ============ CLOUD AGENT ENVIRONMENT SETUP RUNS ============
// One row per attempt to work out and publish a repository environment. The
// row owns the draft environment, the requests the agent made to the user, the
// verification evidence, and the publish/revert state in a validated JSON payload.

const SETUP_RUN_STATUS_SET: ReadonlySet<EnvironmentSetupRunStatus> = new Set(
  ENVIRONMENT_SETUP_RUN_STATUSES
);

function setupRunStatusLiterals(statuses: readonly EnvironmentSetupRunStatus[]): string {
  if (statuses.length === 0) {
    throw new Error('Environment setup run status list must not be empty');
  }
  return statuses
    .map(status => {
      if (!SETUP_RUN_STATUS_SET.has(status)) {
        throw new Error(`Unknown environment setup run status: ${String(status)}`);
      }
      return `'${status.replaceAll("'", "''")}'`;
    })
    .join(', ');
}

/** Emits a validated literal IN predicate so PostgreSQL can match partial indexes. */
export function setupRunStatusInSql(
  column: AnyPgColumn,
  statuses: readonly EnvironmentSetupRunStatus[]
): SQL {
  return sql`${column} IN (${sql.raw(setupRunStatusLiterals(statuses))})`;
}

/** Emits a validated literal NOT IN predicate so PostgreSQL can match partial indexes. */
export function setupRunStatusNotInSql(
  column: AnyPgColumn,
  statuses: readonly EnvironmentSetupRunStatus[]
): SQL {
  return sql`${column} NOT IN (${sql.raw(setupRunStatusLiterals(statuses))})`;
}

export const cloud_agent_environment_setup_runs = pgTable(
  'cloud_agent_environment_setup_runs',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    owned_by_organization_id: uuid().references(() => organizations.id, { onDelete: 'cascade' }),
    owned_by_user_id: text().references(() => kilocode_users.id, { onDelete: 'cascade' }),
    created_by_user_id: text().notNull(),
    draft_environment_id: uuid().references(() => cloud_agent_environments.id, {
      onDelete: 'set null',
    }),
    target_environment_id: uuid().references(() => cloud_agent_environments.id, {
      onDelete: 'set null',
    }),
    cloud_agent_session_id: text(),
    status: text().$type<EnvironmentSetupRunStatus>().notNull().default('starting'),
    data: jsonb().$type<EnvironmentSetupRunData>().notNull(),
    verification_count: integer().notNull().default(0),
    verification_limit: integer().notNull().default(6),
    published_environment_id: uuid().references(() => cloud_agent_environments.id, {
      onDelete: 'set null',
    }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
    completed_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [
    index('IDX_env_setup_runs_user_id').on(table.owned_by_user_id),
    index('IDX_env_setup_runs_org_id').on(table.owned_by_organization_id),
    index('IDX_env_setup_runs_target').on(table.target_environment_id),
    index('IDX_env_setup_runs_published').on(table.published_environment_id),
    uniqueIndex('UQ_env_setup_runs_session')
      .on(table.cloud_agent_session_id)
      .where(sql`${table.cloud_agent_session_id} IS NOT NULL`),
    uniqueIndex('UQ_env_setup_runs_draft')
      .on(table.draft_environment_id)
      .where(sql`${table.draft_environment_id} IS NOT NULL`),
    // At most one run per target may still change. Published, reverted and
    // cancelled runs are historical.
    uniqueIndex('UQ_env_setup_runs_open_target')
      .on(table.target_environment_id)
      .where(
        sql`${table.target_environment_id} IS NOT NULL AND ${setupRunStatusNotInSql(table.status, TERMINAL_SETUP_RUN_STATUSES)}`
      ),
    // Partial indexes backing the daily cleanupSetupRuns retention sweeps.
    index('IDX_env_setup_runs_abandon_due')
      .on(table.updated_at)
      .where(setupRunStatusInSql(table.status, ABANDONABLE_SETUP_RUN_STATUSES))
      .concurrently(),
    index('IDX_env_setup_runs_open_without_draft')
      .on(table.id)
      .where(
        sql`${setupRunStatusInSql(table.status, OPEN_SETUP_RUN_STATUSES)} AND ${table.draft_environment_id} IS NULL`
      )
      .concurrently(),
    index('IDX_env_setup_runs_stale_draft_due')
      .on(table.updated_at)
      .where(
        sql`${setupRunStatusInSql(table.status, STALE_DRAFT_SETUP_RUN_STATUSES)} AND ${table.draft_environment_id} IS NOT NULL`
      )
      .concurrently(),
    index('IDX_env_setup_runs_previous_config_due')
      .on(table.completed_at)
      .where(
        sql`${table.status} = 'published' AND ${table.data}->>'previous_configuration' IS NOT NULL`
      )
      .concurrently(),
    index('IDX_env_setup_runs_previous_config_aws_parameters')
      .using('gin', awsNetworkSecretRunParametersSql(table.data))
      .where(
        sql`${table.data}->>'previous_configuration' IS NOT NULL AND jsonb_typeof(${table.data}->'previous_configuration'->'vars') = 'array'`
      )
      .concurrently(),
    check(
      'env_setup_runs_owner_check',
      sql`(
        (${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL))`
    ),
    check(
      'env_setup_runs_status_check',
      setupRunStatusInSql(table.status, ENVIRONMENT_SETUP_RUN_STATUSES)
    ),
    check(
      'env_setup_runs_verification_check',
      sql`${table.verification_count} >= 0 AND ${table.verification_limit} >= 0`
    ),
  ]
);

export type CloudAgentEnvironmentSetupRun = typeof cloud_agent_environment_setup_runs.$inferSelect;

// ============ AGENT ENVIRONMENT PROFILE REPO BINDINGS ============
// Bind a single environment profile to a repository so sessions auto-inherit it

export const agent_environment_profile_repo_bindings = pgTable(
  'agent_environment_profile_repo_bindings',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    repo_full_name: text().notNull(),
    platform: text({ enum: ['github', 'gitlab'] })
      .notNull()
      .default('github'),
    profile_id: uuid()
      .notNull()
      .references(() => agent_environment_profiles.id, { onDelete: 'cascade' }),
    // Ownership: exactly one must be set (mirrors agent_environment_profiles pattern)
    owned_by_organization_id: uuid().references(() => organizations.id, { onDelete: 'cascade' }),
    owned_by_user_id: text().references(() => kilocode_users.id, { onDelete: 'cascade' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    // One binding per repo+platform per user
    uniqueIndex('UQ_agent_env_profile_repo_bindings_user')
      .on(table.repo_full_name, table.platform, table.owned_by_user_id)
      .where(isNotNull(table.owned_by_user_id)),
    // One binding per repo+platform per org
    uniqueIndex('UQ_agent_env_profile_repo_bindings_org')
      .on(table.repo_full_name, table.platform, table.owned_by_organization_id)
      .where(isNotNull(table.owned_by_organization_id)),
    // Supports owner-scoped binding listings (`selectBindingsWithProfiles`)
    // and owner+repo deletes. Existing unique indexes lead with repo, so these
    // owner-leading indexes avoid cross-tenant scans. Built concurrently.
    index('IDX_agent_env_profile_repo_bindings_user_repo')
      .on(table.owned_by_user_id, table.repo_full_name)
      .where(sql`${table.owned_by_user_id} IS NOT NULL`)
      .concurrently(),
    index('IDX_agent_env_profile_repo_bindings_org_repo')
      .on(table.owned_by_organization_id, table.repo_full_name)
      .where(sql`${table.owned_by_organization_id} IS NOT NULL`)
      .concurrently(),
    // Supports the profile -> binding ON DELETE CASCADE scan.
    index('IDX_agent_env_profile_repo_bindings_profile_id').on(table.profile_id).concurrently(),
    // Owner check constraint (exactly one must be set)
    check(
      'agent_env_profile_repo_bindings_owner_check',
      sql`(
        (${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL)
      )`
    ),
  ]
);

export type AgentEnvironmentProfileRepoBinding =
  typeof agent_environment_profile_repo_bindings.$inferSelect;
export type NewAgentEnvironmentProfileRepoBinding =
  typeof agent_environment_profile_repo_bindings.$inferInsert;

// ============ CLOUD AGENT SANDBOX ALLOCATION SETTINGS ============
// A context default (repository pair null) or a per-repository override that
// selects the sandbox allocation for new Cloud Agent session allocations.

export const cloud_agent_sandbox_allocation_settings = pgTable(
  'cloud_agent_sandbox_allocation_settings',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    owned_by_organization_id: uuid().references(() => organizations.id, { onDelete: 'cascade' }),
    owned_by_user_id: text().references(() => kilocode_users.id, { onDelete: 'cascade' }),
    repository_full_name: text(),
    repository_platform: text({ enum: ['github', 'gitlab'] }),
    allocation: text().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_cloud_agent_sandbox_alloc_org_context')
      .on(table.owned_by_organization_id)
      .where(
        sql`${table.owned_by_organization_id} IS NOT NULL AND ${table.repository_full_name} IS NULL`
      ),
    uniqueIndex('UQ_cloud_agent_sandbox_alloc_user_context')
      .on(table.owned_by_user_id)
      .where(sql`${table.owned_by_user_id} IS NOT NULL AND ${table.repository_full_name} IS NULL`),
    uniqueIndex('UQ_cloud_agent_sandbox_alloc_org_repo')
      .on(table.owned_by_organization_id, table.repository_full_name, table.repository_platform)
      .where(
        sql`${table.owned_by_organization_id} IS NOT NULL AND ${table.repository_full_name} IS NOT NULL`
      ),
    uniqueIndex('UQ_cloud_agent_sandbox_alloc_user_repo')
      .on(table.owned_by_user_id, table.repository_full_name, table.repository_platform)
      .where(
        sql`${table.owned_by_user_id} IS NOT NULL AND ${table.repository_full_name} IS NOT NULL`
      ),
    index('IDX_cloud_agent_sandbox_alloc_org').on(table.owned_by_organization_id),
    index('IDX_cloud_agent_sandbox_alloc_user').on(table.owned_by_user_id),
    check(
      'cloud_agent_sandbox_allocation_settings_owner_check',
      sql`(
        (${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL)
      )`
    ),
    check(
      'cloud_agent_sandbox_allocation_settings_repo_pair_check',
      sql`(
        (${table.repository_full_name} IS NULL AND ${table.repository_platform} IS NULL) OR
        (${table.repository_full_name} IS NOT NULL AND ${table.repository_platform} IS NOT NULL)
      )`
    ),
  ]
);

export type CloudAgentSandboxAllocationSetting =
  typeof cloud_agent_sandbox_allocation_settings.$inferSelect;
export type NewCloudAgentSandboxAllocationSetting =
  typeof cloud_agent_sandbox_allocation_settings.$inferInsert;

// ============ CLOUD AGENT USER SETTINGS ============
// One row per user. These personal settings apply to every Cloud Agent session
// and sidebar of the user, in the personal account and in every organization.

// Map of built-in agent slug (for example `explore`, `compaction`, `plan`) to an
// override. See BuiltinAgentSettingsSchema in `@kilocode/cloud-agent-profile`.
export type CloudAgentBuiltinAgentOverrides = Record<
  string,
  { model?: string | null; variant?: string; disable?: boolean }
>;

// Map of gateway model id (for example `openai/gpt-6.1-sol`) to a context-window
// token cap. See ModelContextLimitsSchema in `@kilocode/cloud-agent-profile`.
export type CloudAgentModelContextLimits = Record<string, number>;

export const cloud_agent_user_settings = pgTable(
  'cloud_agent_user_settings',
  {
    kilo_user_id: text()
      .primaryKey()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    workspace_order: text().$type<WorkspaceSortMode>().notNull().default(WorkspaceSortMode.Manual),
    builtin_agents: jsonb().$type<CloudAgentBuiltinAgentOverrides>().notNull().default({}),
    model_context_limits: jsonb().$type<CloudAgentModelContextLimits>().notNull().default({}),
    web_search_enabled: boolean().notNull().default(true),
    web_search_provider: text(),
    auto_commit: boolean().notNull().default(true),
    auto_branch: boolean().notNull().default(true),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    enumCheck(
      'cloud_agent_user_settings_workspace_order_check',
      table.workspace_order,
      WorkspaceSortMode
    ),
  ]
);

// Replaced by cloud_agent_user_settings.builtin_agents, which migration 0345
// copied from this table. Code in this repository no longer reads it. Drop it
// after the deployed web app and cloud-agent-next Worker stop reading it.
export const cloud_agent_builtin_agent_settings = pgTable(
  'cloud_agent_builtin_agent_settings',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    agents: jsonb().$type<CloudAgentBuiltinAgentOverrides>().notNull().default({}),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [uniqueIndex('UQ_cloud_agent_builtin_agent_settings_user').on(table.user_id)]
);

// ============ AGENT ENVIRONMENT PROFILE MCP SERVERS ============
// MCP servers configured on an environment profile. Materialized into the
// CLI-native KILO_CONFIG_CONTENT.mcp block at session preparation time.

export const agent_environment_profile_mcp_servers = pgTable(
  'agent_environment_profile_mcp_servers',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    profile_id: uuid()
      .notNull()
      .references(() => agent_environment_profiles.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    type: text({ enum: ['local', 'remote'] }).notNull(),
    enabled: boolean().notNull().default(true),
    timeout: integer(),
    // CLI-native MCP config as jsonb. Non-secret fields (command, args, url, env/header keys)
    // are stored as plain values. Each env/header *value* is stored as an RSA+AES envelope
    // object ({ encryptedData, encryptedDEK, algorithm, version }) using the same format as
    // agent_environment_profile_vars. Decryption happens only on the cloud-agent-next worker
    // at session preparation time.
    config: jsonb().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    index('IDX_agent_env_profile_mcp_servers_profile_id').on(table.profile_id),
    unique('UQ_agent_env_profile_mcp_servers_profile_name').on(table.profile_id, table.name),
  ]
);

export type AgentEnvironmentProfileMcpServer =
  typeof agent_environment_profile_mcp_servers.$inferSelect;

// ============ AGENT ENVIRONMENT PROFILE SKILLS ============
// Kilo Code skills attached to an environment profile. Materialized into
// ${SESSION_HOME}/.kilocode/skills/<name>/SKILL.md at session preparation time.

export const agent_environment_profile_skills = pgTable(
  'agent_environment_profile_skills',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    profile_id: uuid()
      .notNull()
      .references(() => agent_environment_profiles.id, { onDelete: 'cascade' }),
    // Skill slug — must match the frontmatter `name` and is used as the directory name
    name: text().notNull(),
    description: text(),
    source_type: text({ enum: SKILL_SOURCE_TYPES }).notNull(),
    // URL the skill was imported from (marketplace entry or skills.sh reference URL, or null for 'custom')
    source_url: text(),
    raw_markdown: text().notNull(),
    // Companion files for a multi-file skill. Map of relative path → file
    // contents (text). Excludes SKILL.md itself (lives in raw_markdown).
    // Materialized under ${sessionHome}/.kilocode/skills/<name>/<relativePath>.
    files: jsonb().$type<Record<string, string>>().notNull().default({}),
    enabled: boolean().notNull().default(true),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    index('IDX_agent_env_profile_skills_profile_id').on(table.profile_id),
    unique('UQ_agent_env_profile_skills_profile_name').on(table.profile_id, table.name),
  ]
);

export type AgentEnvironmentProfileSkill = typeof agent_environment_profile_skills.$inferSelect;

// ============ AGENT ENVIRONMENT PROFILE AGENTS ============
// Kilo "agents" (the modern successor to legacy custom modes) attached to an
// environment profile. Materialized into KILO_CONFIG_CONTENT.agent.<slug> at
// session preparation time; the stored `config` jsonb already matches the
// CLI's AgentConfig shape so we pass through untransformed.

export const agent_environment_profile_agents = pgTable(
  'agent_environment_profile_agents',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    profile_id: uuid()
      .notNull()
      .references(() => agent_environment_profiles.id, { onDelete: 'cascade' }),
    // Agent slug — used as KILO_CONFIG_CONTENT.agent.<slug>.
    slug: text().notNull(),
    // Display name shown in the picker.
    name: text().notNull(),
    // AgentConfig shape: prompt, description, mode, model, temperature, top_p,
    // steps, hidden, disable, color, variant, permission, options. See
    // AgentConfigSchema in schema-types.ts for the authoritative validator.
    config: jsonb().notNull().default({}),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    index('IDX_agent_env_profile_agents_profile_id').on(table.profile_id),
    unique('UQ_agent_env_profile_agents_profile_slug').on(table.profile_id, table.slug),
  ]
);

export type AgentEnvironmentProfileAgent = typeof agent_environment_profile_agents.$inferSelect;

// ============ AGENT ENVIRONMENT PROFILE KILO COMMANDS ============
// Custom slash commands attached to an environment profile. Materialized into
// KILO_CONFIG_CONTENT.command.<name> at session preparation time.

export const agent_environment_profile_kilo_commands = pgTable(
  'agent_environment_profile_kilo_commands',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    profile_id: uuid()
      .notNull()
      .references(() => agent_environment_profiles.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    description: text(),
    template: text().notNull(),
    agent: text(),
    model: text(),
    subtask: boolean().notNull().default(false),
    enabled: boolean().notNull().default(true),
    sort_order: integer().notNull().default(0),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    index('IDX_agent_env_profile_kilo_cmds_profile_id').on(table.profile_id),
    unique('UQ_agent_env_profile_kilo_cmds_profile_name').on(table.profile_id, table.name),
  ]
);

export type AgentEnvironmentProfileKiloCommand =
  typeof agent_environment_profile_kilo_commands.$inferSelect;

// ============ AGENT ENVIRONMENT PROFILE INSTRUCTIONS ============
// Instruction files attached to an environment profile. Materialized into
// ${SESSION_HOME}/.kilocode/rules/<name>.md at session preparation time as
// additional rule files alongside the Cloud-Agent-owned cloud-agent.md.

export const agent_environment_profile_instructions = pgTable(
  'agent_environment_profile_instructions',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    profile_id: uuid()
      .notNull()
      .references(() => agent_environment_profiles.id, { onDelete: 'cascade' }),
    // Rules filename slug — materialized as `<name>.md` under .kilocode/rules.
    name: text().notNull(),
    content: text().notNull(),
    enabled: boolean().notNull().default(true),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    index('IDX_agent_env_profile_instructions_profile_id').on(table.profile_id),
    unique('UQ_agent_env_profile_instructions_profile_name').on(table.profile_id, table.name),
  ]
);

export type AgentEnvironmentProfileInstruction =
  typeof agent_environment_profile_instructions.$inferSelect;

// ============ CLOUD AGENT FEEDBACK ============

export const cloud_agent_feedback = pgTable(
  'cloud_agent_feedback',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    kilo_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    cloud_agent_session_id: text(),
    session_type: text(),
    organization_id: uuid().references(() => organizations.id, {
      onDelete: 'set null',
    }),
    model: text(),
    repository: text(),
    is_streaming: boolean(),
    message_count: integer(),
    feedback_text: text().notNull(),
    recent_messages: jsonb().$type<{ role: string; text: string; ts: number }[]>(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('IDX_cloud_agent_feedback_created_at').on(table.created_at),
    index('IDX_cloud_agent_feedback_kilo_user_id').on(table.kilo_user_id),
    index('IDX_cloud_agent_feedback_cloud_agent_session_id').on(table.cloud_agent_session_id),
  ]
);

export type CloudAgentFeedback = typeof cloud_agent_feedback.$inferSelect;
export type NewCloudAgentFeedback = typeof cloud_agent_feedback.$inferInsert;

// ─── KiloClaw (multi-tenant sandbox instances) ──────────────────────

export const kiloclaw_instances = pgTable(
  'kiloclaw_instances',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    user_id: text()
      .notNull()
      .references(() => kilocode_users.id),
    sandbox_id: text().notNull(),
    provider: text().$type<KiloClawProvider>().notNull().default(KiloClawProvider.Fly),
    // Null = personal instance. Non-null = org-owned instance.
    organization_id: uuid().references(() => organizations.id),
    name: text(),
    inbound_email_enabled: boolean().default(true).notNull(),
    inactive_trial_stopped_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    destroyed_at: timestamp({ withTimezone: true, mode: 'string' }),
    // Denormalized copy of the DO's trackedImageTag, populated by the per-instance alarm
    // reconciler. Source of truth remains the DO; this column exists so admin tooling
    // can filter populations by current running version via SQL. Up to ~30min stale on
    // idle instances (matches the longest alarm interval).
    tracked_image_tag: text(),
    // Denormalized copy of the DO's instanceType. Source of truth remains the DO;
    // this column exists so admin tooling and future billing work can filter by tier.
    instance_type: text(),
    // Denormalized copy of the DO's `adminMachineSizeOverride` + metadata. Non-null
    // means the instance is currently running with admin-supplied CPU/RAM that
    // diverge from its billable tier hardware (`machineSize` / `instance_type`).
    // Source of truth is the DO; written by the worker on explicit admin
    // set/clear, plus auto-cleared as part of a tier resize.
    // Shape: { size: { cpus, memory_mb, cpu_kind? }, reason, actorId, actorEmail, setAt }.
    admin_size_override: jsonb(),
  },
  table => [
    // One active instance per user+sandbox combination.
    uniqueIndex('UQ_kiloclaw_instances_active')
      .on(table.user_id, table.sandbox_id)
      .where(isNull(table.destroyed_at)),
    index('IDX_kiloclaw_instances_active_personal_by_user')
      .on(table.user_id)
      .where(sql`${table.organization_id} IS NULL AND ${table.destroyed_at} IS NULL`),
    index('IDX_kiloclaw_instances_active_org_by_user_org')
      .on(table.user_id, table.organization_id)
      .where(sql`${table.organization_id} IS NOT NULL AND ${table.destroyed_at} IS NULL`),
    index('IDX_kiloclaw_instances_active_org_by_org_created')
      .on(table.organization_id, table.created_at)
      .where(sql`${table.organization_id} IS NOT NULL AND ${table.destroyed_at} IS NULL`),
    // Non-partial index over all rows (including destroyed) so we can answer
    // "what is this user's earliest instance" and user-instance listings that
    // include destroyed rows without a sequential scan. The existing
    // partial-by-user indexes can't serve these because they exclude destroyed
    // rows.
    index('IDX_kiloclaw_instances_user_id_created_at').on(table.user_id, table.created_at),
    // Powers admin "instances on version X" filter; partial since destroyed rows are excluded.
    index('IDX_kiloclaw_instances_tracked_image_tag')
      .on(table.tracked_image_tag)
      .where(isNull(table.destroyed_at)),
    index('IDX_kiloclaw_instances_instance_type')
      .on(table.instance_type)
      .where(isNull(table.destroyed_at)),
    check(
      'CHK_kiloclaw_instances_instance_type',
      sql`${table.instance_type} IS NULL OR ${table.instance_type} IN (${sql.join(
        INSTANCE_TYPE_VALUES.map(value => sql.raw(`'${value}'`)),
        sql.raw(', ')
      )})`
    ),
    // Powers the admin "outstanding overrides" filter. Partial (active rows
    // only) so the index stays small.
    index('IDX_kiloclaw_instances_admin_size_override')
      .on(table.id)
      .where(sql`${table.admin_size_override} IS NOT NULL AND ${table.destroyed_at} IS NULL`),
  ]
);

export type KiloClawInstance = typeof kiloclaw_instances.$inferSelect;

export type KiloClawGoogleOAuthStatus = 'active' | 'action_required' | 'disconnected';
export type KiloClawGoogleOAuthCredentialProfile = 'legacy' | 'kilo_owned';
export type KiloClawGoogleOAuthGrantsBySource = {
  legacy?: string[];
  oauth?: string[];
};

export const kiloclaw_google_oauth_connections = pgTable(
  'kiloclaw_google_oauth_connections',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    instance_id: uuid()
      .notNull()
      .references(() => kiloclaw_instances.id),
    provider: text().notNull().default('google'),
    account_email: text().notNull(),
    account_subject: text().notNull(),
    oauth_client_id: text().notNull(),
    /** Unused: no reader or writer. Dropped once this schema change is deployed everywhere. */
    oauth_client_secret_encrypted: text(),
    credential_profile: text()
      .$type<KiloClawGoogleOAuthCredentialProfile>()
      .notNull()
      .default('kilo_owned'),
    refresh_token_encrypted: text().notNull(),
    scopes: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    grants_by_source: jsonb()
      .$type<KiloClawGoogleOAuthGrantsBySource>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    capabilities: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    status: text().$type<KiloClawGoogleOAuthStatus>().notNull().default('active'),
    last_error: text(),
    last_error_at: timestamp({ withTimezone: true, mode: 'string' }),
    connected_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_kiloclaw_google_oauth_connections_instance').on(table.instance_id),
    index('IDX_kiloclaw_google_oauth_connections_status').on(table.status),
    index('IDX_kiloclaw_google_oauth_connections_provider').on(table.provider),
    check(
      'kiloclaw_google_oauth_connections_status_check',
      sql`${table.status} IN ('active', 'action_required', 'disconnected')`
    ),
    check(
      'kiloclaw_google_oauth_connections_credential_profile_check',
      sql`${table.credential_profile} IN ('legacy', 'kilo_owned')`
    ),
  ]
);

export type KiloClawGoogleOAuthConnection = typeof kiloclaw_google_oauth_connections.$inferSelect;
export type NewKiloClawGoogleOAuthConnection =
  typeof kiloclaw_google_oauth_connections.$inferInsert;

export const kiloclaw_inbound_email_reserved_aliases = pgTable(
  'kiloclaw_inbound_email_reserved_aliases',
  {
    alias: text().primaryKey().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  }
);

export type KiloClawInboundEmailReservedAlias =
  typeof kiloclaw_inbound_email_reserved_aliases.$inferSelect;
export type NewKiloClawInboundEmailReservedAlias =
  typeof kiloclaw_inbound_email_reserved_aliases.$inferInsert;

export const kiloclaw_inbound_email_aliases = pgTable(
  'kiloclaw_inbound_email_aliases',
  {
    alias: text().primaryKey().notNull(),
    instance_id: uuid()
      .notNull()
      .references(() => kiloclaw_instances.id, { onDelete: 'cascade' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    retired_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [
    index('IDX_kiloclaw_inbound_email_aliases_instance_id').on(table.instance_id),
    uniqueIndex('UQ_kiloclaw_inbound_email_aliases_active_instance')
      .on(table.instance_id)
      .where(isNull(table.retired_at)),
  ]
);

export type KiloClawInboundEmailAlias = typeof kiloclaw_inbound_email_aliases.$inferSelect;
export type NewKiloClawInboundEmailAlias = typeof kiloclaw_inbound_email_aliases.$inferInsert;

// KiloClaw Morning Briefing Configuration
//
// Denormalized read cache of which instances have the morning briefing
// enabled and how it's configured (cron, timezone, interest topics). The
// briefing plugin's local `config.json` on the instance remains the source
// of truth for actual runtime behavior; this table mirrors the same
// values so external readers (admin tooling, analytics, dashboard reads)
// can answer "who has briefing enabled?" / "who picked topic X?" without
// scanning every instance gateway.
//
// Write ownership: the KiloClaw worker is the sole writer (matches
// `kiloclaw_instances` ownership). The worker pushes the same config to
// the plugin in the same request; if the Postgres write fails the
// briefing still works — the plugin has the config — the mirror is just
// stale for that instance. Plugin runtime state (cronJobId, last-generated
// timestamps, reconcile state) is NOT mirrored here.
//
// Backfill: pre-existing instances have no row here until the first
// post-deploy `getMorningBriefingStatus` call lazily writes one from the
// plugin response. Same pattern as `kiloclaw_instances.tracked_image_tag`.
// Admin queries that scan this table are "current-best-known view," not
// authoritative — per-instance gateway queries remain the ground truth.
//
// 1:1 with `kiloclaw_instances`. No surrogate id; `instance_id` is the
// natural key (compare `kiloclaw_inbound_email_aliases`, which uses `alias`
// as PK). Skips the join indirection from any future FK to this table.
// Owner / org are NOT denormalized — join through `kiloclaw_instances` if
// you need them (no precedent for denorm on the other kiloclaw_* tables).
export const kiloclaw_morning_briefing_configs = pgTable(
  'kiloclaw_morning_briefing_configs',
  {
    instance_id: uuid()
      .primaryKey()
      .notNull()
      .references(() => kiloclaw_instances.id, { onDelete: 'cascade' }),
    // Desired state. `false` means the user has not enabled briefing (or
    // has disabled it). The plugin's `observedEnabled` (in gateway status)
    // may lag during reconcile.
    enabled: boolean().default(false).notNull(),
    // Defaults match the plugin's hard-coded defaults
    // (`services/kiloclaw/plugins/kiloclaw-morning-briefing/src/index.ts`).
    // Keep these in sync if the plugin defaults ever change.
    cron: text().notNull().default('0 7 * * *'),
    timezone: text().notNull().default('UTC'),
    // Selected by the user during onboarding (PR-4b) or from settings.
    // Empty array means "no topics selected" — the plugin (PR-4c) falls
    // back to its default web-search query in that case. Column is
    // defined in PR-4a and unused until PR-4b lands. `text[]` (not jsonb)
    // matches the existing pattern in `kiloclaw_google_oauth_connections`
    // (`scopes`, `capabilities`); native array operators and GIN-indexable.
    interest_topics: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    // NOTE: `$onUpdateFn` only fires on Drizzle ORM writes. Any raw
    // `db.execute(sql\`UPDATE ...\`)` writer must set `updated_at = now()`
    // explicitly; otherwise the column will silently miss bumps.
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    // Powers the bulk admin scan "list instance_ids where briefing is
    // enabled" — partial so it stays small (only enabled rows occupy
    // it). `instance_id` is the PK so this index gives no lookup
    // benefit beyond the predicate-narrowed scan; the value is purely
    // in skipping disabled rows.
    //
    // If/when an admin query also needs `interest_topics` per row,
    // consider an INCLUDE clause (e.g.
    // `INCLUDE (interest_topics)`) so Postgres can satisfy the scan
    // index-only without heap fetches. Drizzle 0.45's PgIndexBuilder
    // doesn't expose `.include()` declaratively; it would need raw
    // SQL in the migration. Skipping for now — the table is small
    // enough that the heap fetch is cheap, and we don't have a
    // concrete admin query that reads topics in bulk yet.
    index('IDX_kiloclaw_morning_briefing_configs_enabled')
      .on(table.instance_id)
      .where(sql`${table.enabled} = true`),
  ]
);

export type KiloClawMorningBriefingConfig = typeof kiloclaw_morning_briefing_configs.$inferSelect;
export type NewKiloClawMorningBriefingConfig =
  typeof kiloclaw_morning_briefing_configs.$inferInsert;

// KiloClaw Admin Audit Log — tracks admin actions on KiloClaw instances
export const kiloclaw_admin_audit_logs = pgTable(
  'kiloclaw_admin_audit_logs',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    action: text().$type<KiloClawAdminAuditAction>().notNull(),
    actor_id: text(),
    actor_email: text(),
    actor_name: text(),
    target_user_id: text().notNull(),
    message: text().notNull(),
    metadata: jsonb().$type<Record<string, unknown>>(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('IDX_kiloclaw_admin_audit_logs_target_user_id').on(table.target_user_id),
    index('IDX_kiloclaw_admin_audit_logs_action').on(table.action),
    index('IDX_kiloclaw_admin_audit_logs_created_at').on(table.created_at),
  ]
);

export type KiloClawAdminAuditLog = typeof kiloclaw_admin_audit_logs.$inferSelect;

// Platform admin action audit log. Rows older than the retention window are
// pruned by a cron, so the created_at index also serves deletion.
export const admin_action_audit_logs = pgTable(
  'admin_action_audit_logs',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    action: text().$type<AdminActionAuditAction>().notNull(),
    actor_id: text().notNull(),
    actor_email: text(),
    actor_name: text(),
    target_type: text().$type<AdminActionAuditTargetType>(),
    target_id: text(),
    message: text().notNull(),
    metadata: jsonb().$type<Record<string, unknown>>(),
    outcome: text().$type<AdminActionAuditOutcome>().default('success').notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('IDX_admin_action_audit_logs_created_at').on(table.created_at),
    index('IDX_admin_action_audit_logs_action_created_at').on(table.action, table.created_at),
    index('IDX_admin_action_audit_logs_actor_id_created_at').on(table.actor_id, table.created_at),
    index('IDX_admin_action_audit_logs_target_created_at').on(
      table.target_type,
      table.target_id,
      table.created_at
    ),
    index('IDX_admin_action_audit_logs_lower_actor_email_created_id')
      .on(
        sql`lower(${table.actor_email})`,
        table.created_at.desc().nullsFirst(),
        table.id.desc().nullsFirst()
      )
      .concurrently(),
    index('IDX_admin_action_audit_logs_target_id_created_id')
      .on(table.target_id, table.created_at.desc().nullsFirst(), table.id.desc().nullsFirst())
      .concurrently(),
  ]
);

export type AdminActionAuditLog = typeof admin_action_audit_logs.$inferSelect;
export type NewAdminActionAuditLog = typeof admin_action_audit_logs.$inferInsert;

// Self-service authentication audit log: one row per auth action attempt,
// success or failure. Rows never hold an email address in clear: the subject
// is the account id when known, and `subject_email_hash` is a keyed hash that
// correlates attempts on one address. Rows older than the retention window are
// pruned by a cron, so the created_at index also serves deletion.
export const auth_audit_logs = pgTable(
  'auth_audit_logs',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    action: text().$type<AuthAuditAction>().notNull(),
    outcome: text().$type<AuthAuditOutcome>().notNull(),
    user_id: text(),
    method: text(),
    failure_reason: text(),
    subject_email_hash: text(),
    metadata: jsonb().$type<Record<string, unknown>>(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('IDX_auth_audit_logs_created_at').on(table.created_at),
    index('IDX_auth_audit_logs_user_id_created_at').on(table.user_id, table.created_at),
    index('IDX_auth_audit_logs_subject_email_hash_created_at')
      .on(table.subject_email_hash, table.created_at)
      .where(sql`${table.subject_email_hash} IS NOT NULL`),
  ]
);

export type AuthAuditLog = typeof auth_audit_logs.$inferSelect;

// KiloClaw Access Codes — one-time codes for authenticating browser sessions to the worker
export const kiloclaw_access_codes = pgTable(
  'kiloclaw_access_codes',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    code: text().notNull(),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    status: text().$type<'active' | 'redeemed' | 'expired'>().notNull().default('active'),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    redeemed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_kiloclaw_access_codes_code').on(table.code),
    index('IDX_kiloclaw_access_codes_user_status').on(table.kilo_user_id, table.status),
    uniqueIndex('UQ_kiloclaw_access_codes_one_active_per_user')
      .on(table.kilo_user_id)
      .where(sql`status = 'active'`),
  ]
);

export type KiloClawAccessCode = typeof kiloclaw_access_codes.$inferSelect;

// KiloClaw Image Catalog — version registry populated by the worker via Hyperdrive on deploy.
// A version in the catalog is not necessarily available to users; status controls availability.
export const kiloclaw_image_catalog = pgTable(
  'kiloclaw_image_catalog',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    openclaw_version: text().notNull(),
    variant: text().notNull().default('default'),
    image_tag: text().notNull().unique(),
    image_digest: text(),
    status: text().$type<'available' | 'disabled'>().notNull().default('available'),
    description: text(),
    updated_by: text(),
    published_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    synced_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    // Per-image staggered rollout slider. 0 = not exposed.
    // 0 < x < 100 = staged candidate (offered to instances whose bucket falls
    // below x). Independent of `is_latest` — promoting an image to ":latest" is
    // an explicit, separate action.
    rollout_percent: integer().notNull().default(0),
    // Marks this row as the production ":latest" for its variant. New instances
    // and unpinned upgrades fall back to whichever row has this set. At most
    // one row per variant should have this true at a time (enforced in the
    // mutation layer, not by a DB constraint, so an in-flight migration can't
    // wedge the system).
    is_latest: boolean().notNull().default(false),
  },
  table => [
    index('IDX_kiloclaw_image_catalog_status').on(table.status),
    index('IDX_kiloclaw_image_catalog_variant').on(table.variant),
    // Enforce "at most one :latest per variant" at the DB layer. Without this
    // partial UNIQUE, two concurrent markImageAsLatest transactions could each
    // clear the old :latest and then set different rows to true. Matches the
    // codebase pattern for single-row-per-key invariants (see UQ_kilo_pass_*,
    // UQ_kilocode_users_* in this file).
    uniqueIndex('UQ_kiloclaw_image_catalog_one_latest_per_variant')
      .on(table.variant)
      .where(sql`${table.is_latest} = true`),
    // Enforce "at most one in-flight candidate per variant" at the DB layer.
    // The candidate is any available, non-:latest row with a non-zero rollout
    // percent. Prevents two concurrent setRolloutPercent calls from each
    // creating a candidate, which refreshPointersForVariant would otherwise
    // resolve by published_at and silently hide one from instances.
    uniqueIndex('UQ_kiloclaw_image_catalog_one_candidate_per_variant')
      .on(table.variant)
      .where(
        sql`${table.is_latest} = false AND ${table.rollout_percent} > 0 AND ${table.status} = 'available'`
      ),
  ]
);

export type KiloClawImageCatalogEntry = typeof kiloclaw_image_catalog.$inferSelect;

// Discord Gateway Listener coordination
// Single-row table that tracks the currently active Gateway listener.
// Used to ensure only one Gateway WebSocket connection is active at a time
// across multiple serverless instances. New listeners atomically claim the
// active slot, and existing listeners poll to detect they've been superseded.
export const discord_gateway_listener = pgTable('discord_gateway_listener', {
  // Singleton: always id = 1
  id: integer().primaryKey().default(1),
  // Unique identifier for the currently active listener instance
  listener_id: text().notNull(),
  // When this listener started
  started_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  // When this listener is expected to stop (started_at + duration)
  expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
});

export type DiscordGatewayListener = typeof discord_gateway_listener.$inferSelect;

// KiloClaw Version Pins — one row per instance, tracks who pinned them and why.
// Both admins and end users can pin (distinguished by pinned_by).
export const kiloclaw_version_pins = pgTable('kiloclaw_version_pins', {
  id: uuid()
    .default(sql`gen_random_uuid()`)
    .primaryKey()
    .notNull(),
  instance_id: uuid()
    .notNull()
    .references(() => kiloclaw_instances.id)
    .unique(),
  image_tag: text()
    .notNull()
    .references(() => kiloclaw_image_catalog.image_tag, {
      onDelete: 'restrict',
    }),
  pinned_by: text()
    .notNull()
    .references(() => kilocode_users.id),
  reason: text(),
  created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
});

export type KiloClawVersionPin = typeof kiloclaw_version_pins.$inferSelect;

// ─── Maintenance Windows ───────────────────────────────────────────────
//
// Platform-wide planned maintenance. Admins create a window; a cron sends one
// transactional notice per active owner/admin of each organization in the
// audience when the lead time opens, and one cancellation per recipient that
// already received a notice. `maintenance_window_notifications` is both the
// send log and the dedupe key, so a retried or overlapping cron tick cannot
// email the same recipient twice for the same window and kind.

export const maintenance_windows = pgTable(
  'maintenance_windows',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),

    starts_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    ends_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),

    affected_services: text().array().notNull(),
    title: text().notNull(),
    body: text().notNull(),

    notice_lead_hours: integer().notNull().default(72),
    audience: text().$type<MaintenanceWindowAudience>().notNull().default('all'),

    status: text().$type<MaintenanceWindowStatus>().notNull().default('scheduled'),

    created_by: text()
      .notNull()
      .references(() => kilocode_users.id),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
    cancelled_at: timestamp({ withTimezone: true, mode: 'string' }),
    // Set once a notice pass had no failures and no eligible recipient was
    // left, so later ticks stop rescanning the window.
    notices_completed_at: timestamp({ withTimezone: true, mode: 'string' }),
    // Same, for the cancellation pass of a cancelled window.
    cancellations_completed_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [
    check('maintenance_windows_window_order_check', sql`${table.ends_at} > ${table.starts_at}`),
    check('maintenance_windows_notice_lead_hours_check', sql`${table.notice_lead_hours} >= 0`),
    check('maintenance_windows_audience_check', sql`${table.audience} IN ('all', 'enterprise')`),
    check(
      'maintenance_windows_status_check',
      sql`${table.status} IN ('scheduled', 'cancelled', 'completed')`
    ),
    index('IDX_maintenance_windows_status_starts_at').on(table.status, table.starts_at),
  ]
);

export type MaintenanceWindow = typeof maintenance_windows.$inferSelect;
export type NewMaintenanceWindow = typeof maintenance_windows.$inferInsert;

export const maintenance_window_notifications = pgTable(
  'maintenance_window_notifications',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    window_id: uuid()
      .notNull()
      .references(() => maintenance_windows.id, { onDelete: 'cascade' }),
    organization_id: uuid().references(() => organizations.id, { onDelete: 'cascade' }),
    kind: text().$type<MaintenanceWindowNotificationKind>().notNull(),
    recipient: text().notNull(),
    // Claim time. A row whose send never finished is re-taken once stale.
    claimed_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    // Null while the send is in flight; the row stays as the claim. A failed
    // send deletes it so the next tick can retry.
    sent_at: timestamp({ withTimezone: true, mode: 'string' }),
    // Terminal delivery refusal (rejected address or unconfigured provider).
    // Such rows are never retried and do not block window completion.
    failed_reason: text(),
  },
  table => [
    // One email per person per window and kind, even when the person is an
    // owner/admin of several organizations in the audience.
    uniqueIndex('UQ_maintenance_window_notifications_window_kind_recipient').on(
      table.window_id,
      table.kind,
      table.recipient
    ),
  ]
);

export type MaintenanceWindowNotification = typeof maintenance_window_notifications.$inferSelect;
export type NewMaintenanceWindowNotification = typeof maintenance_window_notifications.$inferInsert;

// ─── Scheduled Admin Actions ───────────────────────────────────────────
//
// Generic scheduled-action framework with `action_type` discriminator.
// First action type is `scheduled_restart` (no-op redeploy at a chosen
// time). `version_change` lands in a follow-on PR. The discriminator lets
// future action types drop in without a schema rebuild.
//
// Boundary: this scheduler is kiloclaw-scoped. Other domains build their
// own. Don't extract into shared infrastructure until at least three
// domains have shipped their own implementations.

export const kiloclaw_scheduled_actions = pgTable(
  'kiloclaw_scheduled_actions',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),

    // Discriminator. PR 1 emits 'scheduled_restart'. PR 3 adds
    // 'version_change'. Future types add new values; type-specific
    // columns below stay nullable so unrelated types ignore them.
    action_type: text().$type<'scheduled_restart' | 'version_change'>().notNull(),

    // version_change-specific fields. Nullable; ignored by other action
    // types. Live on the parent for v1 (one populated type at a time);
    // migrate to a JSON payload column or sibling table if a future
    // action type has very different fields.
    target_image_tag: text().references(() => kiloclaw_image_catalog.image_tag, {
      onDelete: 'restrict',
    }),
    override_pins: boolean().notNull().default(false),

    // Notice config. Populated for any action type that triggers user
    // notification in PR 2+; PR 1 leaves these as empty strings since
    // scheduled_restart in PR 1 doesn't notify.
    notice_lead_hours: integer().notNull().default(24), // 0..168
    notice_subject: text().notNull().default(''),
    notice_body: text().notNull().default(''),

    reason: text(), // optional admin-facing label

    status: text().$type<KiloClawScheduledActionStatus>().notNull().default('scheduled'),

    created_by: text()
      .notNull()
      .references(() => kilocode_users.id),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    started_at: timestamp({ withTimezone: true, mode: 'string' }),
    completed_at: timestamp({ withTimezone: true, mode: 'string' }),
    cancelled_at: timestamp({ withTimezone: true, mode: 'string' }),

    total_count: integer().notNull().default(0),
    applied_count: integer().notNull().default(0),
    skipped_count: integer().notNull().default(0),
    failed_count: integer().notNull().default(0),
  },
  table => [
    index('IDX_kiloclaw_scheduled_actions_status').on(table.status),
    index('IDX_kiloclaw_scheduled_actions_action_type').on(table.action_type),
    index('IDX_kiloclaw_scheduled_actions_created_by').on(table.created_by),
  ]
);

export type KiloClawScheduledAction = typeof kiloclaw_scheduled_actions.$inferSelect;
export type NewKiloClawScheduledAction = typeof kiloclaw_scheduled_actions.$inferInsert;

export const kiloclaw_scheduled_action_stages = pgTable(
  'kiloclaw_scheduled_action_stages',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    scheduled_action_id: uuid()
      .notNull()
      .references(() => kiloclaw_scheduled_actions.id, { onDelete: 'cascade' }),

    stage_index: integer().notNull(), // 0-based per parent
    scheduled_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),

    status: text().$type<KiloClawScheduledActionStageStatus>().notNull().default('pending'),

    notice_sent_at: timestamp({ withTimezone: true, mode: 'string' }),
    started_at: timestamp({ withTimezone: true, mode: 'string' }),
    completed_at: timestamp({ withTimezone: true, mode: 'string' }),

    applied_count: integer().notNull().default(0),
    skipped_count: integer().notNull().default(0),
    failed_count: integer().notNull().default(0),
  },
  table => [
    uniqueIndex('UQ_kiloclaw_scheduled_action_stages_parent_index').on(
      table.scheduled_action_id,
      table.stage_index
    ),
    // Notice-tick lookup (used in PR 2): stages whose notice window has
    // opened. Partial index for cheap sweep.
    index('IDX_kiloclaw_scheduled_action_stages_notice_due')
      .on(table.scheduled_at)
      .where(sql`${table.notice_sent_at} IS NULL AND ${table.status} = 'pending'`),
  ]
);

export type KiloClawScheduledActionStage = typeof kiloclaw_scheduled_action_stages.$inferSelect;
export type NewKiloClawScheduledActionStage = typeof kiloclaw_scheduled_action_stages.$inferInsert;

export const kiloclaw_scheduled_action_targets = pgTable(
  'kiloclaw_scheduled_action_targets',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    scheduled_action_id: uuid()
      .notNull()
      .references(() => kiloclaw_scheduled_actions.id, { onDelete: 'cascade' }),
    stage_id: uuid().references(() => kiloclaw_scheduled_action_stages.id, {
      onDelete: 'set null',
    }),
    instance_id: uuid()
      .notNull()
      .references(() => kiloclaw_instances.id, { onDelete: 'cascade' }),

    // Captured at schedule time so a deleted catalog row can't lose
    // history. Informational only in v1 (no rollback).
    source_image_tag: text(),
    target_image_tag: text(), // null for non-version-change action types

    user_id: text()
      .notNull()
      .references(() => kilocode_users.id),

    applied_at: timestamp({ withTimezone: true, mode: 'string' }),

    // 'running' is a transient claim state set by the DO apply path
    // immediately before it dispatches the side effect (restartMachine).
    // Without it, two concurrent waitUntil passes can both find the
    // same pending row and both fire the side effect — only one wins
    // the final CAS but both restarts have already been kicked off.
    // The claim CAS (pending → running) makes the dispatch
    // single-writer without needing a row lock.
    status: text().$type<KiloClawScheduledActionTargetStatus>().notNull().default('pending'),
    skip_reason: text(),
    error_message: text(),
  },
  table => [
    uniqueIndex('UQ_kiloclaw_scheduled_action_targets_parent_instance').on(
      table.scheduled_action_id,
      table.instance_id
    ),
    index('IDX_kiloclaw_scheduled_action_targets_stage').on(table.stage_id),
    // DO apply path lookup: pending targets for an instance whose stage
    // has fired. Partial index keeps the lookup cheap on large fleets.
    index('IDX_kiloclaw_scheduled_action_targets_pending_by_instance')
      .on(table.instance_id)
      .where(sql`${table.status} = 'pending'`),
  ]
);

export type KiloClawScheduledActionTarget = typeof kiloclaw_scheduled_action_targets.$inferSelect;
export type NewKiloClawScheduledActionTarget =
  typeof kiloclaw_scheduled_action_targets.$inferInsert;

// Per-target, per-channel notification rows. Channels dispatch and
// persist independently — knowing email succeeded but mobile push
// failed matters for retry and debug. Adding a new channel later is a
// new value in the enum, not a schema change.
//
// kind='notice' is the heads-up dispatched ahead of the scheduled time;
// kind='cancelled' is the follow-up emitted when an admin cancels the
// action AFTER a notice was already sent for that (target, channel).
// We never insert a 'cancelled' row for a (target, channel) that has
// no prior sent 'notice' — surfacing a cancellation to a user who
// never got the original heads-up would be confusing.
export const kiloclaw_scheduled_action_notifications = pgTable(
  'kiloclaw_scheduled_action_notifications',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    target_id: uuid()
      .notNull()
      .references(() => kiloclaw_scheduled_action_targets.id, { onDelete: 'cascade' }),

    channel: text().$type<KiloClawScheduledActionNotificationChannel>().notNull(),

    kind: text().$type<KiloClawScheduledActionNotificationKind>().notNull().default('notice'),

    status: text().$type<KiloClawScheduledActionNotificationStatus>().notNull().default('pending'),

    // Set when the sweep CAS-claims the row (pending → sending). Used
    // by the next tick to detect and recover stuck claims left behind
    // by a sweep that crashed mid-dispatch.
    claimed_at: timestamp({ withTimezone: true, mode: 'string' }),
    sent_at: timestamp({ withTimezone: true, mode: 'string' }),
    error_message: text(),
  },
  table => [
    // One notification per (target, kind, channel). A target may have
    // both kinds (notice sent, then cancellation queued).
    uniqueIndex('UQ_kiloclaw_scheduled_action_notifications_target_kind_channel').on(
      table.target_id,
      table.kind,
      table.channel
    ),
    // Sweep lookup: notifications still pending dispatch. The partial
    // predicate keeps the index small (only pending rows). Keyed on
    // target_id so the sweep's join into kiloclaw_scheduled_action_targets
    // can use it for the inner-join lookup. Point lookups by id (markSent,
    // markFailed) hit the primary key index directly.
    index('IDX_kiloclaw_scheduled_action_notifications_pending')
      .on(table.target_id)
      .where(sql`${table.status} = 'pending'`),
  ]
);

export type KiloClawScheduledActionNotification =
  typeof kiloclaw_scheduled_action_notifications.$inferSelect;
export type NewKiloClawScheduledActionNotification =
  typeof kiloclaw_scheduled_action_notifications.$inferInsert;

// KiloClaw Early Bird Purchases — records one-time earlybird payments.
// Unique on user_id enforces at most one purchase per user.
// Unique on stripe_charge_id provides webhook idempotency.
export const kiloclaw_earlybird_purchases = pgTable('kiloclaw_earlybird_purchases', {
  id: uuid()
    .default(sql`gen_random_uuid()`)
    .primaryKey()
    .notNull(),
  user_id: text()
    .notNull()
    .references(() => kilocode_users.id)
    .unique(),
  stripe_charge_id: text().unique(),
  manual_payment_id: text().unique(),
  amount_cents: integer().notNull(),
  created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
});

export type KiloClawEarlybirdPurchase = typeof kiloclaw_earlybird_purchases.$inferSelect;

export const kiloclaw_subscriptions = pgTable(
  'kiloclaw_subscriptions',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    user_id: text()
      .notNull()
      .references(() => kilocode_users.id),
    stripe_subscription_id: text().unique(),
    stripe_schedule_id: text(),
    transferred_to_subscription_id: uuid().references((): AnyPgColumn => kiloclaw_subscriptions.id),
    instance_id: uuid().references(() => kiloclaw_instances.id),
    access_origin: text().$type<KiloClawSubscriptionAccessOrigin>(),
    payment_source: text().$type<KiloClawPaymentSource>(),
    kiloclaw_price_version: text()
      .notNull()
      .$type<KiloClawPriceVersion>()
      .$defaultFn((): KiloClawPriceVersion => {
        throw new Error('kiloclaw_price_version must be set explicitly by subscription writers');
      }),
    plan: text().notNull().$type<KiloClawPlan>(),
    scheduled_plan: text().$type<KiloClawScheduledPlan>(),
    scheduled_by: text().$type<KiloClawScheduledBy>(),
    status: text().notNull().$type<KiloClawSubscriptionStatus>(),
    cancel_at_period_end: boolean().notNull().default(false),
    pending_conversion: boolean().notNull().default(false),
    trial_started_at: timestamp({ withTimezone: true, mode: 'string' }),
    trial_ends_at: timestamp({ withTimezone: true, mode: 'string' }),
    current_period_start: timestamp({ withTimezone: true, mode: 'string' }),
    current_period_end: timestamp({ withTimezone: true, mode: 'string' }),
    credit_renewal_at: timestamp({ withTimezone: true, mode: 'string' }),
    commit_ends_at: timestamp({ withTimezone: true, mode: 'string' }),
    past_due_since: timestamp({ withTimezone: true, mode: 'string' }),
    suspended_at: timestamp({ withTimezone: true, mode: 'string' }),
    destruction_deadline: timestamp({ withTimezone: true, mode: 'string' }),
    auto_resume_requested_at: timestamp({ withTimezone: true, mode: 'string' }),
    auto_resume_retry_after: timestamp({ withTimezone: true, mode: 'string' }),
    auto_resume_attempt_count: integer().notNull().default(0),
    auto_top_up_triggered_for_period: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    index('IDX_kiloclaw_subscriptions_status').on(table.status),
    index('IDX_kiloclaw_subscriptions_user_id').on(table.user_id),
    index('IDX_kiloclaw_subscriptions_user_status').on(table.user_id, table.status),
    index('IDX_kiloclaw_subscriptions_price_version').on(table.kiloclaw_price_version),
    index('IDX_kiloclaw_subscriptions_transferred_to').on(table.transferred_to_subscription_id),
    index('IDX_kiloclaw_subscriptions_stripe_schedule_id').on(table.stripe_schedule_id),
    index('IDX_kiloclaw_subscriptions_auto_resume_retry_after').on(table.auto_resume_retry_after),
    check(
      'kiloclaw_subscriptions_price_version_check',
      sql`${table.kiloclaw_price_version} IN (${sql.join(
        KILOCLAW_PRICE_VERSIONS.map(version => sql.raw(`'${version}'`)),
        sql.raw(', ')
      )})`
    ),
    enumCheck('kiloclaw_subscriptions_plan_check', table.plan, KiloClawPlan),
    enumCheck(
      'kiloclaw_subscriptions_scheduled_plan_check',
      table.scheduled_plan,
      KiloClawScheduledPlan
    ),
    enumCheck('kiloclaw_subscriptions_scheduled_by_check', table.scheduled_by, KiloClawScheduledBy),
    enumCheck('kiloclaw_subscriptions_status_check', table.status, KiloClawSubscriptionStatus),
    enumCheck(
      'kiloclaw_subscriptions_access_origin_check',
      table.access_origin,
      KiloClawSubscriptionAccessOrigin
    ),
    uniqueIndex('UQ_kiloclaw_subscriptions_instance')
      .on(table.instance_id)
      .where(isNotNull(table.instance_id)),
    uniqueIndex('UQ_kiloclaw_subscriptions_transferred_to')
      .on(table.transferred_to_subscription_id)
      .where(isNotNull(table.transferred_to_subscription_id)),
    index('IDX_kiloclaw_subscriptions_earlybird_origin')
      .on(table.user_id, table.access_origin)
      .where(sql`${table.access_origin} = 'earlybird'`),
    index('IDX_kiloclaw_subscriptions_credit_renewal_due')
      .on(table.credit_renewal_at, table.id)
      .where(
        sql`${table.payment_source} = 'credits' AND ${table.stripe_subscription_id} IS NULL AND ${table.transferred_to_subscription_id} IS NULL AND ${table.status} IN ('active', 'past_due') AND ${table.credit_renewal_at} IS NOT NULL`
      )
      .concurrently(),
    enumCheck(
      'kiloclaw_subscriptions_payment_source_check',
      table.payment_source,
      KiloClawPaymentSource
    ),
  ]
);

export type KiloClawSubscription = typeof kiloclaw_subscriptions.$inferSelect;
export type NewKiloClawSubscription = typeof kiloclaw_subscriptions.$inferInsert;

export const kiloclaw_subscription_change_log = pgTable(
  'kiloclaw_subscription_change_log',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    subscription_id: uuid()
      .notNull()
      .references(() => kiloclaw_subscriptions.id),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    actor_type: text().notNull().$type<KiloClawSubscriptionChangeActorType>(),
    actor_id: text().notNull(),
    action: text().notNull().$type<KiloClawSubscriptionChangeAction>(),
    reason: text(),
    before_state: jsonb().$type<Record<string, unknown> | null>(),
    after_state: jsonb().$type<Record<string, unknown> | null>(),
  },
  table => [
    index('IDX_kiloclaw_subscription_change_log_subscription_created_at').on(
      table.subscription_id,
      table.created_at
    ),
    index('IDX_kiloclaw_subscription_change_log_created_at').on(table.created_at),
    enumCheck(
      'kiloclaw_subscription_change_log_actor_type_check',
      table.actor_type,
      KiloClawSubscriptionChangeActorType
    ),
    enumCheck(
      'kiloclaw_subscription_change_log_action_check',
      table.action,
      KiloClawSubscriptionChangeAction
    ),
  ]
);

export type KiloClawSubscriptionChangeLog = typeof kiloclaw_subscription_change_log.$inferSelect;
export type NewKiloClawSubscriptionChangeLog = typeof kiloclaw_subscription_change_log.$inferInsert;

// KiloClaw credit-renewal terminal failures — durable record of
// (subscription_id, renewal_boundary) pairs whose automatic retry has been
// exhausted and that require operator resolution, waiver, retry, or
// supersession before downstream enforcement may proceed.
//
// Only unresolved rows protect a subscription-renewal boundary from
// downstream enforcement. Resolved, waived, and superseded rows are kept for
// operator history but do not block enforcement.
//
// Uniqueness on (subscription_id, renewal_boundary) makes duplicate
// terminal-failure recording for the same boundary idempotent: ON CONFLICT
// updates the existing row's attempt history and last-error fields rather
// than inserting a duplicate.
export const kiloclaw_terminal_renewal_failures = pgTable(
  'kiloclaw_terminal_renewal_failures',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    subscription_id: uuid()
      .notNull()
      .references(() => kiloclaw_subscriptions.id),
    renewal_boundary: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    status: text()
      .notNull()
      .$type<KiloClawTerminalRenewalFailureStatus>()
      .default(KiloClawTerminalRenewalFailureStatus.Unresolved),
    attempt_count: integer().notNull().default(0),
    first_failure_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    last_failure_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    last_failure_code: text().notNull().$type<KiloClawTerminalRenewalFailureCode>(),
    last_failure_message: text(),
    resolution_actor_type: text().$type<KiloClawTerminalRenewalFailureResolutionActorType>(),
    resolution_actor_id: text(),
    resolution_at: timestamp({ withTimezone: true, mode: 'string' }),
    resolution_reason: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_kiloclaw_terminal_renewal_failures_subscription_boundary').on(
      table.subscription_id,
      table.renewal_boundary
    ),
    // Partial index optimizing the hot enforcement-protection lookup and
    // operator diagnostics for unresolved failures only. Resolved, waived,
    // and superseded rows are kept for history but are not in the index.
    index('IDX_kiloclaw_terminal_renewal_failures_unresolved')
      .on(table.subscription_id, table.renewal_boundary)
      .where(sql`${table.status} = 'unresolved'`),
    index('IDX_kiloclaw_terminal_renewal_failures_status_last_failure_at').on(
      table.status,
      table.last_failure_at
    ),
    enumCheck(
      'kiloclaw_terminal_renewal_failures_status_check',
      table.status,
      KiloClawTerminalRenewalFailureStatus
    ),
    enumCheck(
      'kiloclaw_terminal_renewal_failures_last_failure_code_check',
      table.last_failure_code,
      KiloClawTerminalRenewalFailureCode
    ),
    enumCheck(
      'kiloclaw_terminal_renewal_failures_resolution_actor_type_check',
      table.resolution_actor_type,
      KiloClawTerminalRenewalFailureResolutionActorType
    ),
  ]
);

export type KiloClawTerminalRenewalFailure = typeof kiloclaw_terminal_renewal_failures.$inferSelect;
export type NewKiloClawTerminalRenewalFailure =
  typeof kiloclaw_terminal_renewal_failures.$inferInsert;

// KiloClaw subscription-started emails are per paid activation, not per
// instance lifetime. Cancel+resubscribe reuses the same subscription row (we
// UPDATE the existing row in place), so only `period_start` — which advances
// on every fresh activation — distinguishes activation events. `period_start`
// defaults to the Unix epoch so the unique-index math works for any future
// per-instance email type that has no natural per-activation boundary: those
// callers pass no value and collapse to one row per (user, instance, type).
export const kiloclaw_email_log = pgTable(
  'kiloclaw_email_log',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    user_id: text()
      .notNull()
      .references(() => kilocode_users.id),
    instance_id: uuid().references(() => kiloclaw_instances.id),
    email_type: text().notNull(),
    period_start: timestamp({ withTimezone: true, mode: 'string' })
      .notNull()
      .default(sql`'epoch'`),
    sent_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_kiloclaw_email_log_user_type_global')
      .on(table.user_id, table.email_type)
      .where(isNull(table.instance_id)),
    uniqueIndex('UQ_kiloclaw_email_log_user_instance_type_period')
      .on(table.user_id, table.instance_id, table.email_type, table.period_start)
      .where(isNotNull(table.instance_id)),
    index('IDX_kiloclaw_email_log_type_sent_instance')
      .on(table.email_type, table.sent_at, table.instance_id, table.user_id)
      .where(isNotNull(table.instance_id)),
  ]
);

export type KiloClawEmailLog = typeof kiloclaw_email_log.$inferSelect;

// Outbox marker for transactional emails that need durable idempotency beyond
// their triggering side effect. For top-up confirmations, `processTopUp`
// commits the credit_transactions row before firing the email via `after()`;
// if the process exits between those steps, a webhook retry can observe that
// the transactional email marker is missing and recover the email exactly once.
export const transactional_email_log = pgTable(
  'transactional_email_log',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    user_id: text().references(() => kilocode_users.id),
    organization_id: uuid().references(() => organizations.id, { onDelete: 'cascade' }),
    email_type: text().notNull(),
    idempotency_key: text().notNull(),
    sent_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_transactional_email_log_type_idempotency_key').on(
      table.email_type,
      table.idempotency_key
    ),
    index('IDX_transactional_email_log_user_id').on(table.user_id),
    index('IDX_transactional_email_log_organization_id').on(table.organization_id),
    check(
      'CHK_transactional_email_log_owner',
      sql`${table.user_id} IS NOT NULL OR ${table.organization_id} IS NOT NULL`
    ),
  ]
);

export type TransactionalEmailLog = typeof transactional_email_log.$inferSelect;

// Bot Request Logs — tracks each message handled by the new bot (src/lib/bot.ts).
// Rows are created as 'pending' on receipt and updated as processing progresses.
export type BotRequestStatus = 'pending' | 'completed' | 'error';

export type BotRequestStep = {
  stepNumber: number;
  finishReason: string;
  toolCalls?: Array<{ name: string; args: Record<string, unknown> }>;
  toolResults?: Array<{ name: string; result: unknown }>;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
};

export const bot_requests = pgTable(
  'bot_requests',
  {
    id: idPrimaryKeyColumn,

    created_by: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    organization_id: uuid().references(() => organizations.id, {
      onDelete: 'cascade',
    }),

    platform_integration_id: uuid().references(() => platform_integrations.id, {
      onDelete: 'set null',
    }),

    platform: text().notNull(),
    platform_thread_id: text().notNull(),
    platform_message_id: text().notNull(),

    user_message: text().notNull(),

    status: text().notNull().$type<BotRequestStatus>().default('pending'),
    error_message: text(),
    model_used: text(),

    steps: jsonb().$type<BotRequestStep[]>(),

    cloud_agent_session_id: text(),
    response_time_ms: integer(),

    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    index('IDX_bot_requests_created_at').on(table.created_at),
    index('IDX_bot_requests_created_by').on(table.created_by),
    index('IDX_bot_requests_organization_id').on(table.organization_id),
    index('IDX_bot_requests_platform_integration_id').on(table.platform_integration_id),
    index('IDX_bot_requests_status').on(table.status),
    index('IDX_bot_requests_created_by_created_at')
      .on(table.created_by, table.created_at)
      .concurrently(),
  ]
);

export type BotRequest = typeof bot_requests.$inferSelect;

export const app_min_versions = pgTable('app_min_versions', {
  id: uuid()
    .default(sql`pg_catalog.gen_random_uuid()`)
    .primaryKey()
    .notNull(),
  ios_min_version: text().notNull().default('1.0.0'),
  android_min_version: text().notNull().default('1.0.0'),
  updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
});

export type AppMinVersions = typeof app_min_versions.$inferSelect;
export type NewBotRequest = typeof bot_requests.$inferInsert;

// ─── Bot Request Cloud Agent Sessions ───────────────────────────────

export type BotRequestCloudAgentSessionStatus =
  | 'prepared'
  | 'running'
  | 'completed'
  | 'failed'
  | 'interrupted';

export const bot_request_cloud_agent_sessions = pgTable(
  'bot_request_cloud_agent_sessions',
  {
    id: idPrimaryKeyColumn,

    bot_request_id: uuid()
      .notNull()
      .references(() => bot_requests.id, { onDelete: 'cascade' }),

    spawn_group_id: uuid(),

    cloud_agent_session_id: text().notNull(),
    kilo_session_id: text(),
    execution_id: text(),

    status: text().notNull().$type<BotRequestCloudAgentSessionStatus>().default('running'),

    mode: text().$type<'code' | 'ask'>(),

    github_repo: text(),
    gitlab_project: text(),

    callback_step: integer().notNull().default(0),
    error_message: text(),
    final_message: text(),
    final_message_fetched_at: timestamp({ withTimezone: true, mode: 'string' }),
    final_message_error: text(),

    terminal_at: timestamp({ withTimezone: true, mode: 'string' }),
    continuation_started_at: timestamp({ withTimezone: true, mode: 'string' }),

    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_bot_request_cas_cloud_agent_session_id').on(table.cloud_agent_session_id),
    index('IDX_bot_request_cas_bot_request_id').on(table.bot_request_id),
    index('IDX_bot_request_cas_bot_request_id_spawn_group_id').on(
      table.bot_request_id,
      table.spawn_group_id
    ),
    index('IDX_bot_request_cas_bot_request_id_spawn_group_id_status').on(
      table.bot_request_id,
      table.spawn_group_id,
      table.status
    ),
  ]
);

export type BotRequestCloudAgentSession = typeof bot_request_cloud_agent_sessions.$inferSelect;
export type NewBotRequestCloudAgentSession = typeof bot_request_cloud_agent_sessions.$inferInsert;

// ─── KiloClaw CLI Runs ──────────────────────────────────────────────

export type KiloClawCliRunStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export const kiloclaw_cli_runs = pgTable(
  'kiloclaw_cli_runs',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    instance_id: uuid().references(() => kiloclaw_instances.id),
    initiated_by_admin_id: text().references(() => kilocode_users.id, { onDelete: 'set null' }),
    prompt: text().notNull(),
    status: text().$type<KiloClawCliRunStatus>().notNull().default('running'),
    exit_code: integer(),
    output: text(),
    started_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    completed_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [
    index('IDX_kiloclaw_cli_runs_user_id').on(table.user_id),
    index('IDX_kiloclaw_cli_runs_started_at').on(table.started_at),
    index('IDX_kiloclaw_cli_runs_instance_id').on(table.instance_id),
  ]
);

export type KiloClawCliRun = typeof kiloclaw_cli_runs.$inferSelect;
export type NewKiloClawCliRun = typeof kiloclaw_cli_runs.$inferInsert;

// =============================================================================
// Coding Plans
// =============================================================================

export const coding_plan_key_inventory = pgTable(
  'coding_plan_key_inventory',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    plan_id: text().notNull(),
    provider_id: text().notNull(),
    upstream_plan_id: text().notNull(),
    upstream_usage_id: text(),
    /** The credential, encrypted through the BYOK KMS service. Null once it is removed. */
    encrypted_api_key_envelope: jsonb().$type<CodingPlanInventoryCredentialEnvelope>(),
    credential_fingerprint: text().notNull(),
    status: text().$type<CodingPlanCredentialStatus>().notNull().default('available'),
    assigned_to_user_id: text().references(() => kilocode_users.id, {
      onDelete: 'set null',
    }),
    assigned_at: timestamp({ withTimezone: true, mode: 'string' }),
    revocation_requested_at: timestamp({ withTimezone: true, mode: 'string' }),
    revoked_at: timestamp({ withTimezone: true, mode: 'string' }),
    revocation_attempt_count: integer().notNull().default(0),
    last_revocation_error: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_coding_plan_key_inv_fingerprint').on(table.credential_fingerprint),
    uniqueIndex('UQ_coding_plan_key_inv_provider_usage_id')
      .on(table.provider_id, table.upstream_usage_id)
      .where(sql`${table.upstream_usage_id} IS NOT NULL`),
    index('IDX_coding_plan_key_inv_plan_status').on(table.plan_id, table.status),
    index('IDX_coding_plan_key_inv_available')
      .on(table.plan_id)
      .where(sql`${table.status} = 'available'`),
    enumCheck('coding_plan_key_inventory_status_check', table.status, CodingPlanCredentialStatus),
  ]
);

export type CodingPlanKeyInventory = typeof coding_plan_key_inventory.$inferSelect;

export const coding_plan_subscriptions = pgTable(
  'coding_plan_subscriptions',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    plan_id: text().notNull(),
    provider_id: text().notNull(),
    key_inventory_id: uuid().references(() => coding_plan_key_inventory.id, {
      onDelete: 'set null',
    }),
    installed_byok_key_id: uuid().references(() => byok_api_keys.id, {
      onDelete: 'set null',
    }),
    status: text().notNull().$type<CodingPlanSubscriptionStatus>(),
    cost_microdollars: bigint({ mode: 'number' }).notNull(),
    billing_period_days: integer().notNull(),
    current_period_start: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    current_period_end: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    credit_renewal_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    cancel_at_period_end: boolean().notNull().default(false),
    past_due_started_at: timestamp({ withTimezone: true, mode: 'string' }),
    payment_grace_expires_at: timestamp({ withTimezone: true, mode: 'string' }),
    auto_top_up_attempted_for_due: timestamp({ withTimezone: true, mode: 'string' }),
    canceled_at: timestamp({ withTimezone: true, mode: 'string' }),
    cancellation_reason: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_coding_plan_sub_live_user_plan')
      .on(table.user_id, table.plan_id)
      .where(sql`${table.status} IN ('active', 'past_due')`),
    uniqueIndex('UQ_coding_plan_sub_live_user_provider')
      .on(table.user_id, table.provider_id)
      .where(sql`${table.status} IN ('active', 'past_due')`),
    index('IDX_coding_plan_sub_status').on(table.status),
    index('IDX_coding_plan_sub_renewal').on(table.credit_renewal_at),
    index('IDX_coding_plan_sub_inventory').on(table.key_inventory_id),
    index('IDX_coding_plan_sub_user_id').on(table.user_id).concurrently(),
    index('IDX_coding_plan_sub_installed_byok_key_id')
      .on(table.installed_byok_key_id)
      .where(sql`${table.installed_byok_key_id} IS NOT NULL`)
      .concurrently(),
    index('IDX_coding_plan_sub_renewal_due')
      .on(table.credit_renewal_at, table.id)
      .where(
        sql`${table.status} IN ('active', 'past_due') AND ${table.cancel_at_period_end} = false`
      )
      .concurrently(),
    index('IDX_coding_plan_sub_cancel_due')
      .on(table.current_period_end, table.id)
      .where(sql`${table.status} = 'active' AND ${table.cancel_at_period_end} = true`)
      .concurrently(),
    enumCheck('coding_plan_subscriptions_status_check', table.status, CodingPlanSubscriptionStatus),
    check(
      'coding_plan_subscriptions_live_access_check',
      sql`${table.status} = 'canceled' OR ${table.key_inventory_id} IS NOT NULL`
    ),
  ]
);

export type CodingPlanSubscription = typeof coding_plan_subscriptions.$inferSelect;
export type NewCodingPlanSubscription = typeof coding_plan_subscriptions.$inferInsert;

export const coding_plan_terms = pgTable(
  'coding_plan_terms',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    subscription_id: uuid()
      .notNull()
      .references(() => coding_plan_subscriptions.id, { onDelete: 'cascade' }),
    user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    plan_id: text().notNull(),
    kind: text().$type<CodingPlanTermKind>().notNull(),
    idempotency_key: text().notNull(),
    period_start: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    period_end: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    cost_microdollars: bigint({ mode: 'number' }).notNull(),
    credit_transaction_id: uuid()
      .notNull()
      .references(() => credit_transactions.id),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_coding_plan_terms_request').on(
      table.user_id,
      table.plan_id,
      table.idempotency_key
    ),
    index('IDX_coding_plan_terms_subscription').on(table.subscription_id),
    index('IDX_coding_plan_terms_credit_transaction').on(table.credit_transaction_id),
    enumCheck('coding_plan_terms_kind_check', table.kind, CodingPlanTermKind),
  ]
);

export type CodingPlanTerm = typeof coding_plan_terms.$inferSelect;
export type NewCodingPlanTerm = typeof coding_plan_terms.$inferInsert;

export const coding_plan_availability_intents = pgTable(
  'coding_plan_availability_intents',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    plan_id: text().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_coding_plan_availability_intents_user_plan').on(table.user_id, table.plan_id),
    index('IDX_coding_plan_availability_intents_plan').on(table.plan_id),
  ]
);

export type CodingPlanAvailabilityIntent = typeof coding_plan_availability_intents.$inferSelect;
export type NewCodingPlanAvailabilityIntent = typeof coding_plan_availability_intents.$inferInsert;

// ─── Push Notification Tokens ────────────────────────────────────────

export const user_push_tokens = pgTable(
  'user_push_tokens',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    token: text().notNull(),
    platform: text().$type<'ios' | 'android'>().notNull(),
    // App version at token registration. Null for tokens registered by clients
    // that predate channel creation; the push DO gates Android channelId on it.
    app_version: text(),
    // Locale tag (e.g. "es") captured at token registration. Null means English.
    locale: text('locale'),
    // The `sid` (UTS refresh grant id) of the verified `kilo-mobile` delivery grant that wrote
    // this row. Null for a legacy-bearer row, which delivers as before. A stamped row is sent to
    // only while UTS answers its (user_id, uts_sid) pair live.
    uts_sid: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_user_push_tokens_token').on(table.token),
    index('IDX_user_push_tokens_user_id').on(table.user_id),
    index('IDX_user_push_tokens_uts_sid')
      .on(table.uts_sid)
      .concurrently()
      .where(sql`${table.uts_sid} IS NOT NULL`),
  ]
);

export type UserPushToken = typeof user_push_tokens.$inferSelect;
export type NewUserPushToken = typeof user_push_tokens.$inferInsert;

// ─── Activity Tokens (Live Activity / push-to-start / Android ongoing) ──
//
// Tokens for glanceable surfaces (iOS Live Activity, push-to-start and WidgetKit,
// Android ongoing notification). These are NOT Expo push tokens and never
// share a table with `user_push_tokens`. `organization_id` is null for the
// personal surface and is a server-only lookup key — it never enters a
// glanceable payload. Old clients never insert rows; drop this table when
// every client is past this release and no tokens remain.

export const user_activity_tokens = pgTable(
  'user_activity_tokens',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    token: text().notNull(),
    kind: text()
      .$type<
        | 'ios_push_to_start'
        | 'ios_activity'
        | 'ios_session_activity'
        | 'ios_widget'
        | 'android_ongoing'
        | 'android_session_ongoing'
      >()
      .notNull(),
    platform: text().$type<'ios' | 'android'>().notNull(),
    // Null means the personal surface. Server-only lookup key; never sent in a
    // glanceable payload.
    organization_id: text(),
    // The followed session of an `ios_session_activity` card or an
    // `android_session_ongoing` notification; null for every other kind.
    // Server-only lookup key; never sent in an aggregate payload.
    session_id: text(),
    // The UTS grant (session id) that registered this row, for widget rows that
    // hold a scoped grant. Null on rows registered through the legacy widget
    // credential. A registration by a newer grant replaces the installation's
    // rows bound to any other grant.
    grant_id: text(),
    // The verified grant's `grant_exp` and `grant_rev` claims. `grant_revision` is the
    // installation's ownership order (the grant's immutable creation time);
    // `grant_expires_at` bounds delivery. Both are null for legacy rows.
    grant_revision: bigint({ mode: 'number' }),
    grant_expires_at: timestamp({ withTimezone: true, mode: 'string' }),
    // Set when a registration was removed. The row is a tombstone that keeps the ownership order
    // and the sequence of the operation that retired it, so a delayed older operation cannot
    // re-enable the binding.
    retired_at: timestamp({ withTimezone: true, mode: 'string' }),
    // The client's per-installation operation counter: it orders a re-add after a retirement and
    // keeps a delayed enable from undoing one.
    operation_sequence: bigint({ mode: 'number' }).notNull().default(0),
    // The `sid` (UTS refresh grant id) of the verified `kilo-mobile` delivery grant that wrote
    // this row; not the followed session above. Null for legacy-bearer and WidgetKit rows, which
    // deliver as before. A stamped row is sent to only while UTS answers its (user_id, uts_sid)
    // pair live.
    uts_sid: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
    // Set when this row's card was retired. A live card has `superseded_at` null;
    // the partial unique index below allows at most one such row per scope.
    superseded_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [
    // One row per (token, session). An Android device follows each session
    // with its one Expo push token, so that token appears once per followed
    // session and once for its `android_ongoing` row (session null). Nulls do
    // not differ here, so every other kind keeps one row per token.
    unique('UQ_user_activity_tokens_token_session')
      .on(table.token, table.session_id)
      .nullsNotDistinct(),
    // One live ios_activity card per (user_id, organization_id) scope. `coalesce`
    // folds the personal scope (null organization) into a single key, because
    // Postgres treats NULLs as distinct in a unique index.
    uniqueIndex('UQ_user_activity_tokens_live_ios_activity')
      .on(table.user_id, sql`coalesce(${table.organization_id}, '')`)
      .concurrently()
      .where(sql`${table.kind} = 'ios_activity' AND ${table.superseded_at} IS NULL`),
    index('IDX_user_activity_tokens_user_org').on(table.user_id, table.organization_id),
    // Live followed sessions of one user, read by the aggregate exclusion and
    // the session card delivery.
    index('IDX_user_activity_tokens_live_session')
      .on(table.user_id, table.session_id)
      .concurrently()
      .where(
        sql`${table.kind} IN ('ios_session_activity', 'android_session_ongoing') AND ${table.superseded_at} IS NULL`
      ),
    index('IDX_user_activity_tokens_uts_sid')
      .on(table.uts_sid)
      .concurrently()
      .where(sql`${table.uts_sid} IS NOT NULL`),
    // Case-insensitive token lookups used by activity-token registration and
    // widget push-token updates. Non-partial so `lower(token) = $1` and
    // `lower(token) IN (...)` predicates can use it directly.
    index('IDX_user_activity_tokens_lower_token')
      .on(sql`lower("token")`)
      .concurrently(),
  ]
);

export type UserActivityToken = typeof user_activity_tokens.$inferSelect;
export type NewUserActivityToken = typeof user_activity_tokens.$inferInsert;

// ─── Notification Preferences ─────────────────────────────────────────

export const user_notification_preferences = pgTable('user_notification_preferences', {
  user_id: text()
    .primaryKey()
    .notNull()
    .references(() => kilocode_users.id, { onDelete: 'cascade' }),
  // Category 3 "Agent updates" — retained in place; new per-category columns below.
  agent_push_enabled: boolean().default(true).notNull(),
  // Per-category opt-in flags; defaults preserve current behaviour for existing rows.
  chat_messages_enabled: boolean().default(true).notNull(),
  agent_attention_enabled: boolean().default(true).notNull(),
  session_status_enabled: boolean().default(true).notNull(),
  kiloclaw_activity_enabled: boolean().default(true).notNull(),
  balance_alerts_enabled: boolean().default(true).notNull(),
  // Category "Spend alerts" — also the push channel of the spend view, so the
  // mobile notification settings and the spend view cannot disagree.
  spend_alerts_enabled: boolean().default(true).notNull(),
  security_findings_enabled: boolean().default(true).notNull(),
  // 'generic' hides lock-screen content; 'full' shows the message text.
  notification_previews: text()
    .$type<NotificationPreviews>()
    .default(DEFAULT_NOTIFICATION_PREVIEW_MODE)
    .notNull(),
  created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp({ withTimezone: true, mode: 'string' })
    .defaultNow()
    .notNull()
    .$onUpdateFn(() => sql`now()`),
});

export type UserNotificationPreference = typeof user_notification_preferences.$inferSelect;
export type NewUserNotificationPreference = typeof user_notification_preferences.$inferInsert;

// ─── Notification History ─────────────────────────────────────────────
//
// One row per accepted push, written by the notifications worker after the
// provider (or the local push sink) accepts it. Rows are account-wide rather
// than per device, so history survives a reinstall, and they hold the content
// the push carried — the rendered copy lives on the client, which re-renders
// from `i18n_key`/`i18n_params` in the reader's language and falls back to
// `fallback_title`/`fallback_body`. Rows never enter a log line.
//
// `idempotency_key` is the dispatch key. The worker dedupes on it only for a
// limited window (an hour, or two days for briefings) and several producers
// reuse one key for distinct events — `low-balance:<organizationId>` for every
// later crossing of the same threshold, for instance. The row identity is
// therefore the dispatch instance: the key plus `dedupe_bucket`, the acceptance
// hour. A retry of one dispatch lands in the same bucket and adds nothing, while
// a genuine later dispatch of the same key records its own row. A scheduled
// prune drops rows older than the 90-day retention window; the query applies the
// same window.

export const user_notification_history = pgTable(
  'user_notification_history',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    // Notification-settings key the push belongs to; null for kinds that have
    // no category (agent briefings).
    category: text(),
    // The `data.type` discriminator of the push.
    push_type: text().notNull(),
    // The push `data` object, kept whole so a row can reopen the same
    // destination a push tap opens.
    payload: jsonb().$type<Record<string, unknown>>().notNull(),
    i18n_key: text(),
    i18n_params: jsonb().$type<Record<string, string>>(),
    fallback_title: text().notNull(),
    fallback_body: text().notNull(),
    idempotency_key: text().notNull(),
    // Acceptance hour of the dispatch (`floor(epochMs / 3600000)`). Part of the
    // row identity so a retry is absorbed while a later dispatch of the same
    // configurable key still records its own row; see the comment above.
    dedupe_bucket: integer().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    // One row per accepted dispatch: a retry of the same dispatch in the same
    // hour adds nothing, while a later dispatch of the same key does.
    uniqueIndex('UQ_user_notification_history_user_idempotency').on(
      table.user_id,
      table.idempotency_key,
      table.dedupe_bucket
    ),
    // Newest-first page of one user's history.
    index('IDX_user_notification_history_user_created').on(table.user_id, table.created_at),
    // Same page with a category chip selected.
    index('IDX_user_notification_history_user_category_created').on(
      table.user_id,
      table.category,
      table.created_at
    ),
    // The retention prune reads the expired prefix across every account, so it
    // needs a `created_at`-first index; the user-prefixed ones cannot serve it.
    index('IDX_user_notification_history_created_at').on(table.created_at),
    // Tie-breaker indexes added concurrently; the prefix-only indexes above
    // stay in place during the expand rollout so no query loses its index while
    // these build.
    index('IDX_user_notification_history_user_created_id')
      .on(table.user_id, table.created_at, table.id)
      .concurrently(),
    index('IDX_user_notification_history_user_category_created_id')
      .on(table.user_id, table.category, table.created_at, table.id)
      .concurrently(),
    index('IDX_user_notification_history_created_at_id')
      .on(table.created_at, table.id)
      .concurrently(),
  ]
);

export type UserNotificationHistory = typeof user_notification_history.$inferSelect;
export type NewUserNotificationHistory = typeof user_notification_history.$inferInsert;

// ─── Spend Alerts ─────────────────────────────────────────────────────
// Owner-scoped spend alert configuration, rule state, and the durable delivery
// outbox. `scope_key` is `user:<kilocode_users.id>`
// or `org:<organizations.id>`; a settings row sets exactly one of the two
// scope foreign keys. Push delivery reuses the existing mobile push
// infrastructure, and `user_notification_preferences.spend_alerts_enabled` is
// the notification category behind the spend view's push channel choice.

export const spend_alert_settings = pgTable(
  'spend_alert_settings',
  {
    id: uuid()
      .notNull()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey(),
    // Server-only lookup key derived from the owner scope; never sent to clients.
    scope_key: text().notNull(),
    kilo_user_id: text().references(() => kilocode_users.id, { onDelete: 'cascade' }),
    organization_id: uuid().references(() => organizations.id, { onDelete: 'cascade' }),
    enabled: boolean().default(false).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('uq_spend_alert_settings_scope').on(table.scope_key),
    check(
      'spend_alert_settings_scope_check',
      sql`(${table.kilo_user_id} IS NOT NULL) <> (${table.organization_id} IS NOT NULL)`
    ),
  ]
);

export type SpendAlertSetting = typeof spend_alert_settings.$inferSelect;
export type NewSpendAlertSetting = typeof spend_alert_settings.$inferInsert;

export const spend_alert_rules = pgTable(
  'spend_alert_rules',
  {
    id: uuid()
      .notNull()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey(),
    settings_id: uuid()
      .notNull()
      .references(() => spend_alert_settings.id, { onDelete: 'cascade' }),
    kind: text().$type<SpendAlertRuleKind>().notNull(),
    enabled: boolean().default(true).notNull(),
    threshold_microdollars: bigint({ mode: 'number' }),
    window_hours: integer(),
    multiplier_basis_points: integer(),
    email_enabled: boolean().default(true).notNull(),
    push_enabled: boolean().default(false).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [uniqueIndex('uq_spend_alert_rules_kind').on(table.settings_id, table.kind)]
);

export type SpendAlertRule = typeof spend_alert_rules.$inferSelect;
export type NewSpendAlertRule = typeof spend_alert_rules.$inferInsert;

// One row per rule. `firing` is the whole one-alert guarantee: a crossing sets
// it, and no further alert fires until the condition clears and crosses again.
export const spend_alert_rule_state = pgTable('spend_alert_rule_state', {
  rule_id: uuid()
    .notNull()
    .primaryKey()
    .references(() => spend_alert_rules.id, { onDelete: 'cascade' }),
  firing: boolean().default(false).notNull(),
  condition_started_at: timestamp({ withTimezone: true, mode: 'string' }),
  last_value_microdollars: bigint({ mode: 'number' }),
  updated_at: timestamp({ withTimezone: true, mode: 'string' })
    .defaultNow()
    .notNull()
    .$onUpdateFn(() => sql`now()`),
});

export type SpendAlertRuleState = typeof spend_alert_rule_state.$inferSelect;
export type NewSpendAlertRuleState = typeof spend_alert_rule_state.$inferInsert;

// Durable outbox for alerts handed to the existing email and push senders.
// `dedupe_key` makes a replayed sweep a no-op, and the pending index is the
// claim order for the delivery worker.
export const spend_alert_deliveries = pgTable(
  'spend_alert_deliveries',
  {
    id: uuid()
      .notNull()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey(),
    dedupe_key: text().notNull(),
    scope_key: text().notNull(),
    rule_id: uuid().references(() => spend_alert_rules.id, { onDelete: 'set null' }),
    kind: text().$type<SpendAlertRuleKind>(),
    channel: text().$type<'email' | 'push'>(),
    fired_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    recipients: jsonb(),
    payload: jsonb(),
    status: text().default('pending').notNull(),
    attempt_count: integer().default(0).notNull(),
    next_attempt_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    last_error_redacted: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    unique('UQ_spend_alert_deliveries_dedupe_key').on(table.dedupe_key),
    index('IDX_spend_alert_deliveries_pending').on(
      table.status,
      table.next_attempt_at,
      table.attempt_count,
      table.id
    ),
  ]
);

export type SpendAlertDelivery = typeof spend_alert_deliveries.$inferSelect;
export type NewSpendAlertDelivery = typeof spend_alert_deliveries.$inferInsert;

// ============ EXA USAGE TRACKING ============
// Pre-aggregated monthly counter (hot path) + per-request audit log (partitioned)

export const exa_monthly_usage = pgTable(
  'exa_monthly_usage',
  {
    id: uuid()
      .notNull()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey(),
    kilo_user_id: text().notNull(),
    organization_id: uuid(),
    month: date({ mode: 'string' }).notNull(),
    total_cost_microdollars: bigint({ mode: 'number' }).notNull().default(0),
    total_charged_microdollars: bigint({ mode: 'number' }).notNull().default(0),
    request_count: integer().notNull().default(0),
    free_allowance_microdollars: bigint({ mode: 'number' }).notNull().default(10_000_000),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    // Personal usage: one row per user per month (no org)
    uniqueIndex('idx_exa_monthly_usage_personal')
      .on(table.kilo_user_id, table.month)
      .where(isNull(table.organization_id)),
    // Org usage: one row per user per org per month
    uniqueIndex('idx_exa_monthly_usage_org')
      .on(table.kilo_user_id, table.organization_id, table.month)
      .where(isNotNull(table.organization_id)),
    // Monthly allowance lookups aggregate across personal and org rows, so the
    // query does not constrain organization_id and cannot use the partial indexes.
    index('idx_exa_monthly_usage_user_month').on(table.kilo_user_id, table.month).concurrently(),
  ]
);

export type ExaMonthlyUsage = typeof exa_monthly_usage.$inferSelect;

// Per-request audit log — partitioned by month on created_at.
// The Drizzle definition is for type inference; the actual table is created
// as a partitioned table in the migration with hand-written SQL.
export const exa_usage_log = pgTable(
  'exa_usage_log',
  {
    id: uuid()
      .notNull()
      .default(sql`pg_catalog.gen_random_uuid()`),
    kilo_user_id: text().notNull(),
    organization_id: uuid(),
    path: text().notNull(),
    cost_microdollars: bigint({ mode: 'number' }).notNull(),
    charged_to_balance: boolean().notNull().default(false),
    feature_id: text(),
    type: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    primaryKey({ columns: [table.id, table.created_at] }),
    index('idx_exa_usage_log_user_created').on(table.kilo_user_id, table.created_at),
  ]
);

export type ExaUsageLog = typeof exa_usage_log.$inferSelect;

export const enkrypt_usage_decision = pgTable(
  'enkrypt_usage_decision',
  {
    decision_id: serial().notNull().primaryKey(),
    decision: text().notNull().$type<EnkryptGuardrailDecision>(),
  },
  table => [uniqueIndex('UQ_enkrypt_usage_decision').on(table.decision)]
);

export const enkrypt_usage_guardrail = pgTable(
  'enkrypt_usage_guardrail',
  {
    guardrail_id: serial().notNull().primaryKey(),
    guardrail: text().notNull().$type<EnkryptGuardrailDirection>(),
  },
  table => [uniqueIndex('UQ_enkrypt_usage_guardrail').on(table.guardrail)]
);

export const enkrypt_usage_detector = pgTable(
  'enkrypt_usage_detector',
  {
    detector_id: serial().notNull().primaryKey(),
    detector: text().notNull().$type<EnkryptDetectorId>(),
  },
  table => [uniqueIndex('UQ_enkrypt_usage_detector').on(table.detector)]
);

// One row per Enkrypt guardrail call. Monthly range partitions on `created_at`, named
// `enkrypt_usage_v2_YYYY_MM`, are created by the migration and kept ahead by the
// `usage-partition-maintenance` cron; Drizzle cannot express partitioning.
//
// Columns are ordered widest alignment first so rows carry no padding. Null means unknown or
// absent; a null costs no column space once a row has any. Ids are logical references without
// foreign keys, like `usage_hourly`'s: `organization_numeric_id` to `organizations`,
// `user_numeric_id` to `kilocode_users`, `requested_model_id` to `usage_model`, `project_id` to
// `usage_project`, `session_numeric_id` to `usage_session`, `decision_id` to
// `enkrypt_usage_decision` and `guardrail_id` to `enkrypt_usage_guardrail`.
//
// Read "Enkrypt usage ledger" in `packages/db/AGENTS.md` before adding a column.
export const enkrypt_usage_v2 = pgTable(
  'enkrypt_usage_v2',
  {
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    charged_microdollars: bigint({ mode: 'number' }).notNull(),
    // Null when the request had no session id.
    session_numeric_id: bigint({ mode: 'number' }),
    id: uuid().notNull(),
    // The request's `microdollar_usage` id, which a request the guardrail blocked has no row for.
    // Null only on migrated rows recorded without one.
    microdollar_usage_id: uuid(),
    organization_numeric_id: integer().notNull(),
    user_numeric_id: integer().notNull(),
    // Null when unknown: writes from a gateway that predates it, and migrated rows whose request
    // has no `microdollar_usage` row.
    requested_model_id: integer(),
    // Null when the request had no project id.
    project_id: integer(),
    // Enkrypt's `X-Enkrypt-Credits-Cost` header; null when the call returned none.
    enkrypt_credits_cost: real(),
    // How long this Enkrypt call took, from sending the request until the response was read or the
    // call failed. Null when not measured.
    latency_ms: integer(),
    // UTF-16 length of this call's text, including headers and any slice overlap.
    // Cache hits have no row. Null on rows that predate this measurement.
    scanned_characters: integer(),
    decision_id: smallint().notNull(),
    guardrail_id: smallint().notNull(),
    // `enkrypt_usage_detector` ids of the detectors that fired on this call, blocking or log-only;
    // null when none fired or the call failed, which is nearly every row. A log-only detection is
    // an `allowed` row with detectors here.
    fired_detector_ids: smallint().array(),
  },
  table => [
    primaryKey({ columns: [table.id, table.created_at] }),
    index('IDX_enkrypt_usage_v2_organization_created_at').on(
      table.organization_numeric_id,
      table.created_at
    ),
    index('IDX_enkrypt_usage_v2_user_created_at').on(table.user_numeric_id, table.created_at),
    index('IDX_enkrypt_usage_v2_microdollar_usage_id').on(table.microdollar_usage_id),
  ]
);

export type EnkryptUsageV2 = typeof enkrypt_usage_v2.$inferSelect;

// ============ SECURITY ADVISOR SCANS ============
// Per-scan usage tracking for the security advisor feature.
// Serves as both a rate-limiting table (COUNT in 24h window) and a usage/analytics ledger.

export const security_advisor_scans = pgTable(
  'security_advisor_scans',
  {
    id: uuid()
      .notNull()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey(),
    kilo_user_id: text().notNull(),
    organization_id: text(),
    source_platform: text().notNull(), // 'openclaw' | 'kiloclaw'
    source_method: text().notNull(), // 'plugin' | 'api' | 'webhook' | 'cloud-agent'
    plugin_version: text(),
    openclaw_version: text(),
    public_ip: text(), // Client-reported public IP (validated as IP format). Metadata only, not used for rate limiting.
    // Audit result counts for analytics
    findings_critical: integer().notNull().default(0),
    findings_warn: integer().notNull().default(0),
    findings_info: integer().notNull().default(0),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    // Primary index for rate-limiting queries (user + time window)
    index('idx_security_advisor_scans_user_created_at').on(table.kilo_user_id, table.created_at),
    // Analytics: scans over time
    index('idx_security_advisor_scans_created_at').on(table.created_at),
    // Analytics: scans by source platform
    index('idx_security_advisor_scans_platform').on(table.source_platform),
  ]
);

export type SecurityAdvisorScan = typeof security_advisor_scans.$inferSelect;

// ============ SECURITY ADVISOR CONTENT ============
// Customer-visible report content for the security advisor feature.
// Three tables are read together by a TTL-cached content loader and injected
// into the report generator so copy changes (check descriptions, KiloClaw
// coverage blurbs, CTA copy) do not require a code deploy. Edited via the
// admin UI under /admin/kiloclaw?tab=shell-security-content. Rows can be
// soft-disabled via is_active.
//
// Note on `updated_at`: `.$onUpdateFn(() => sql\`now()\`)` only fires on
// `db.update()` calls — NOT on the SET clause of `INSERT ... ON CONFLICT
// DO UPDATE`. All writes in the admin router go through `onConflictDoUpdate`
// and explicitly set `updated_at: nowIso()`. The $onUpdateFn here is a
// safety net for any future direct `.update()` call we might add.

export const security_advisor_check_catalog = pgTable(
  'security_advisor_check_catalog',
  {
    id: uuid()
      .notNull()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey(),
    check_id: text().notNull().unique(),
    severity: text().notNull(), // 'critical' | 'warn' | 'info' — server-authoritative override
    explanation: text().notNull(),
    risk: text().notNull(),
    is_active: boolean().notNull().default(true),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    check(
      'security_advisor_check_catalog_severity_check',
      sql`${table.severity} in ('critical', 'warn', 'info')`
    ),
  ]
);

export type SecurityAdvisorCheck = typeof security_advisor_check_catalog.$inferSelect;
export type NewSecurityAdvisorCheck = typeof security_advisor_check_catalog.$inferInsert;

export const security_advisor_kiloclaw_coverage = pgTable('security_advisor_kiloclaw_coverage', {
  id: uuid()
    .notNull()
    .default(sql`pg_catalog.gen_random_uuid()`)
    .primaryKey(),
  area: text().notNull().unique(),
  summary: text().notNull(),
  detail: text().notNull(),
  match_check_ids: text()
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  is_active: boolean().notNull().default(true),
  created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp({ withTimezone: true, mode: 'string' })
    .defaultNow()
    .notNull()
    .$onUpdateFn(() => sql`now()`),
});

export type SecurityAdvisorKiloClawCoverage =
  typeof security_advisor_kiloclaw_coverage.$inferSelect;
export type NewSecurityAdvisorKiloClawCoverage =
  typeof security_advisor_kiloclaw_coverage.$inferInsert;

export const security_advisor_content = pgTable('security_advisor_content', {
  id: uuid()
    .notNull()
    .default(sql`pg_catalog.gen_random_uuid()`)
    .primaryKey(),
  key: text().notNull().unique(),
  value: text().notNull(),
  description: text().notNull().default(''),
  is_active: boolean().notNull().default(true),
  created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  updated_at: timestamp({ withTimezone: true, mode: 'string' })
    .defaultNow()
    .notNull()
    .$onUpdateFn(() => sql`now()`),
});

export type SecurityAdvisorContent = typeof security_advisor_content.$inferSelect;
export type NewSecurityAdvisorContent = typeof security_advisor_content.$inferInsert;

export type NewSecurityAdvisorScan = typeof security_advisor_scans.$inferInsert;

// ---------------------------------------------------------------------------
export type UserModelPreferenceLastSelected = {
  model: string;
  variant?: string;
};

export const user_model_preferences = pgTable(
  'user_model_preferences',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    favorites: jsonb().$type<string[]>().notNull().default([]),
    last_selected: jsonb().$type<UserModelPreferenceLastSelected | null>(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [uniqueIndex('UQ_user_model_preferences_user_id').on(table.user_id)]
);

export type UserModelPreference = typeof user_model_preferences.$inferSelect;
export type NewUserModelPreference = typeof user_model_preferences.$inferInsert;

export type CloudBillingSkuUnit = 'second';

// Named commercial usage products. Identity, unit, and rate are immutable;
// price changes create a new SKU while this flag controls new admission only.
export const cloud_billing_sku = pgTable(
  'cloud_billing_sku',
  {
    id: text().primaryKey().notNull(),
    name: text().notNull(),
    description: text(),
    unit: text().$type<CloudBillingSkuUnit>().notNull(),
    rate_cents_per_unit: decimal({ precision: 24, scale: 12 }).notNull(),
    accepts_new_usage: boolean().notNull().default(true),
    created_by_user_id: text().references(() => kilocode_users.id, { onDelete: 'set null' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    check('cloud_billing_sku_id_format', sql`${table.id} ~ '^[a-z0-9][a-z0-9-]{2,79}$'`),
    check('cloud_billing_sku_name_nonempty', sql`length(btrim(${table.name})) > 0`),
    check('cloud_billing_sku_rate_positive', sql`${table.rate_cents_per_unit} > 0`),
  ]
);

export type CloudBillingSku = typeof cloud_billing_sku.$inferSelect;
export type NewCloudBillingSku = typeof cloud_billing_sku.$inferInsert;

export type ContainerUsageActorType = 'user' | 'bot';
export type ContainerUsageBillingMode = 'shadow' | 'paid';

// One authoritative row per continuous awake period. All boundary timestamps
// are stamped by the meter; observed client clocks never drive billing.
export const container_usage_interval = pgTable(
  'container_usage_interval',
  {
    id: text().primaryKey().notNull(),
    service: text().notNull(),
    instance_id: text().notNull(),
    start_epoch_ms: bigint({ mode: 'number' }).notNull(),
    cloud_billing_sku_id: text()
      .notNull()
      .references(() => cloud_billing_sku.id),
    context_fingerprint: text().notNull(),
    subject_type: text().$type<ContainerUsageSubjectType>().notNull(),
    subject_id: text().notNull(),
    actor_type: text().$type<ContainerUsageActorType>().notNull(),
    actor_id: text().notNull(),
    session_id: text(),
    started_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    last_seen_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    last_heartbeat_seq: integer().notNull().default(0),
    confirmed_seconds: integer().notNull().default(0),
    billing_mode: text().$type<ContainerUsageBillingMode>().notNull().default('shadow'),
    // Paid intervals retain the accepted SKU price even after the SKU is superseded.
    rate_cents_per_unit: decimal({ precision: 24, scale: 12 }),
    settled_billable_seconds: integer().notNull().default(0),
    stopped_at: timestamp({ withTimezone: true, mode: 'string' }),
    close_reason: text().$type<ContainerUsageCloseReason>(),
    exit_code: integer(),
    final_stop_seq: integer(),
    status: text().$type<ContainerUsageIntervalStatus>().notNull().default('open'),
    metadata: jsonb().$type<Record<string, string>>(),
  },
  table => [
    index('IDX_container_usage_interval_sweep').on(table.status, table.last_seen_at),
    index('IDX_container_usage_interval_instance_started')
      .on(table.instance_id, table.started_at.desc().nullsFirst())
      .concurrently(),
    index('IDX_container_usage_interval_session')
      .on(table.session_id)
      .concurrently()
      .where(sql`${table.session_id} IS NOT NULL`),
    index('IDX_container_usage_interval_subject_started').on(
      table.subject_type,
      table.subject_id,
      table.started_at
    ),
    index('IDX_container_usage_interval_open_subject')
      .on(table.subject_type, table.subject_id)
      .concurrently()
      .where(sql`${table.status} = 'open'`),
    index('IDX_container_usage_interval_open_actor_last_seen')
      .on(table.actor_type, table.actor_id, table.last_seen_at)
      .where(sql`${table.status} = 'open'`)
      .concurrently(),
    uniqueIndex('UQ_container_usage_interval_single_open')
      .on(table.service, table.instance_id)
      .where(sql`${table.status} = 'open'`),
    check('container_usage_interval_subject_type', sql`${table.subject_type} IN ('user', 'org')`),
    check('container_usage_interval_actor_type', sql`${table.actor_type} IN ('user', 'bot')`),
    check(
      'container_usage_interval_context_fingerprint',
      sql`${table.context_fingerprint} ~ '^[a-f0-9]{64}$'`
    ),
    check(
      'container_usage_interval_attribution',
      sql`${table.actor_type} = 'bot' OR (${table.actor_type} = 'user' AND (${table.subject_type} <> 'user' OR ${table.actor_id} = ${table.subject_id}))`
    ),
    check('container_usage_interval_status', sql`${table.status} IN ('open', 'closed')`),
    check(
      'container_usage_interval_billing_mode',
      sql`${table.billing_mode} IN ('shadow', 'paid')`
    ),
    check(
      'container_usage_interval_paid_rate',
      sql`(${table.billing_mode} = 'shadow' AND ${table.rate_cents_per_unit} IS NULL) OR (${table.billing_mode} = 'paid' AND ${table.rate_cents_per_unit} > 0)`
    ),
    check(
      'container_usage_interval_open_closed_shape',
      sql`(${table.status} = 'open' AND ${table.stopped_at} IS NULL AND ${table.close_reason} IS NULL) OR (${table.status} = 'closed' AND ${table.stopped_at} IS NOT NULL AND ${table.close_reason} IS NOT NULL)`
    ),
    check(
      'container_usage_interval_time_order',
      sql`${table.last_seen_at} >= ${table.started_at} AND (${table.stopped_at} IS NULL OR (${table.stopped_at} >= ${table.started_at} AND ${table.stopped_at} <= ${table.last_seen_at}))`
    ),
    check(
      'container_usage_interval_last_heartbeat_seq_nonnegative',
      sql`${table.last_heartbeat_seq} >= 0`
    ),
    check(
      'container_usage_interval_confirmed_seconds_nonnegative',
      sql`${table.confirmed_seconds} >= 0`
    ),
    check(
      'container_usage_interval_settled_billable_seconds_nonnegative',
      sql`${table.settled_billable_seconds} >= 0 AND ${table.settled_billable_seconds} <= ${table.confirmed_seconds}`
    ),
    check(
      'container_usage_interval_final_stop_seq_positive',
      sql`${table.final_stop_seq} IS NULL OR ${table.final_stop_seq} > 0`
    ),
  ]
);

export type ContainerUsageInterval = typeof container_usage_interval.$inferSelect;
export type NewContainerUsageInterval = typeof container_usage_interval.$inferInsert;

export const container_usage_segment = pgTable(
  'container_usage_segment',
  {
    interval_id: text()
      .notNull()
      .references(() => container_usage_interval.id, { onDelete: 'cascade' }),
    seq: integer().notNull(),
    idempotency_key: text().notNull().unique(),
    reported_seconds: integer().notNull(),
    usage_seconds: integer().notNull(),
    received_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
  },
  table => [
    primaryKey({ columns: [table.interval_id, table.seq] }),
    index('IDX_container_usage_segment_received').on(table.received_at),
    index('IDX_container_usage_segment_interval_received')
      .on(table.interval_id, table.received_at)
      .concurrently(),
    check('container_usage_segment_seq_positive', sql`${table.seq} > 0`),
    check(
      'container_usage_segment_reported_seconds_nonnegative',
      sql`${table.reported_seconds} >= 0`
    ),
    check('container_usage_segment_usage_seconds_nonnegative', sql`${table.usage_seconds} >= 0`),
    check(
      'container_usage_segment_usage_within_reported',
      sql`${table.usage_seconds} <= ${table.reported_seconds}`
    ),
  ]
);

export type ContainerUsageSegment = typeof container_usage_segment.$inferSelect;

export const github_install_states = pgTable(
  'github_install_states',
  {
    /**
     * The install state token. Phase 1 writes it raw for rolling-release
     * compatibility; the contract phase stores its SHA-256 hex digest here.
     */
    token: text().primaryKey().notNull(),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    owner_type: text().notNull(),
    owner_id: text().notNull(),
    github_app_type: text().notNull(),
    return_to: text(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    consumed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('IDX_github_install_states_expires_at').on(table.expires_at),
    check('github_install_states_owner_type_check', sql`${table.owner_type} IN ('org', 'user')`),
  ]
);

export type GitHubInstallState = typeof github_install_states.$inferSelect;

// C14: native admission attestation
export const native_admission_challenges = pgTable(
  'native_admission_challenges',
  {
    challenge: text().primaryKey().notNull(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    consumed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [index('IDX_native_admission_challenges_expires_at').on(table.expires_at)]
);

export type NativeAdmissionChallenge = typeof native_admission_challenges.$inferSelect;

export const native_attested_keys = pgTable(
  'native_attested_keys',
  {
    key_id: text().primaryKey().notNull(),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    platform: text().notNull().$type<'ios' | 'android'>(),
    public_key: text().notNull(),
    sign_count: integer().notNull().default(0),
    last_used_at: timestamp({ withTimezone: true, mode: 'string' }),
    attested_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    index('IDX_native_attested_keys_kilo_user_id').on(table.kilo_user_id),
    check('native_attested_keys_platform_check', sql`${table.platform} IN ('ios', 'android')`),
  ]
);

export type NativeAttestedKey = typeof native_attested_keys.$inferSelect;

/**
 * Durable per-Pacific-day budget for web Play Integrity decodes. One row per
 * budget day (`America/Los_Angeles`), incremented atomically before Google
 * decodes a token and never refunded, so every isolate shares one count
 * against Google's daily decode quota.
 */
export const play_integrity_decode_budget = pgTable(
  'play_integrity_decode_budget',
  {
    budget_day: date('budget_day', { mode: 'string' }).primaryKey().notNull(),
    decodes: integer('decodes').notNull(),
  },
  table => [check('play_integrity_decode_budget_decodes_positive', sql`${table.decodes} >= 1`)]
);

export type PlayIntegrityDecodeBudget = typeof play_integrity_decode_budget.$inferSelect;
export type NewPlayIntegrityDecodeBudget = typeof play_integrity_decode_budget.$inferInsert;

/**
 * The devices and networks a user has signed in from, so a sign-in from an
 * unseen device on an unseen network can be noticed. Holds only HMAC-SHA-256
 * hex digests of the keys, under a key the database does not hold, never a
 * raw address or cookie value. `key_id` is a fingerprint of that key: only
 * rows under the current key are read, and the scheduled prune deletes the
 * others.
 *
 * `device` and `network` rows are the sign-in contexts. The single `notice`
 * row per user records when the last new-sign-in notice was sent
 * (`last_seen_at`), so the notice is capped per user. The single `history`
 * row per user and key (`key_hash` = `key_id`) marks that the user has
 * signed in before; it holds no device or network data. The scheduled prune
 * deletes device, network, and notice rows not seen for 90 days, and keeps
 * the history row.
 */
export const user_sign_in_contexts = pgTable(
  'user_sign_in_contexts',
  {
    user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    kind: text().notNull().$type<'device' | 'network' | 'notice' | 'history'>(),
    key_hash: text().notNull(),
    key_id: text().notNull(),
    first_seen_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    last_seen_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
  },
  table => [
    primaryKey({ columns: [table.user_id, table.kind, table.key_hash] }),
    index('IDX_user_sign_in_contexts_key_kind_last_seen').on(
      table.key_id,
      table.kind,
      table.last_seen_at
    ),
    check(
      'user_sign_in_contexts_kind_check',
      sql`${table.kind} IN ('device', 'network', 'notice', 'history')`
    ),
  ]
);

// ── W3-B operation ledger and analytics outbox (P1-A-08a / P2-A-04) ──────

/**
 * Durable per-intent operation ledger (DEC-01).
 *
 * One row per (kilo_user_id, domain, operation_key) identity. Rows move from
 * `admitted` to exactly one terminal state (`completed | failed | no_op |
 * interrupted | superseded`) or to the intermediate `reconcile_pending`.
 * `canonical_result` carries replay-safe outcome data bounded at 4096
 * serialized bytes by the settle helper. Rows expire 30 days after
 * `admitted_at`; an expired row is deleted and re-admitted by the next admit.
 */
export const operation_ledgers = pgTable(
  'operation_ledgers',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    operation_key: text().notNull(),
    domain: text().notNull(),
    intent: text().notNull(),
    kilo_user_id: text().notNull(),
    organization_id: text(),
    resource_key: text(),
    provider_ref: text(),
    taxonomy: text().notNull(),
    status: text().notNull().default('admitted'),
    outcome_code: text(),
    canonical_result: jsonb().$type<Record<string, unknown> | null>(),
    admitted_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    settled_at: timestamp({ withTimezone: true, mode: 'string' }),
    lease_expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
  },
  table => [
    uniqueIndex('UQ_operation_ledgers_kilo_user_id_domain_operation_key').on(
      table.kilo_user_id,
      table.domain,
      table.operation_key
    ),
    index('IDX_operation_ledgers_status_expires_at').on(table.status, table.expires_at),
    index('IDX_operation_ledgers_sandbox_v1_expires_at')
      .on(table.expires_at)
      .concurrently()
      .where(sql`${table.domain} = 'sandbox_v1'`),
    index('IDX_operation_ledgers_admin_renewal_batch')
      .on(table.intent, table.resource_key, table.status)
      .concurrently()
      .where(sql`${table.domain} = 'admin_kiloclaw_stripe_renewals'`),
    // Partial: provider_ref is NULL for every non-security domain, so the
    // index only carries the rows the provider-ref join actually reads.
    index('IDX_operation_ledgers_provider_ref')
      .on(table.provider_ref)
      .where(sql`${table.provider_ref} IS NOT NULL`),
    // Partial: code-review settlement and the stale-review reaper look up
    // rows by operation key without a kilo_user_id predicate; this index keeps
    // those lookups scoped to the code_review domain.
    index('IDX_operation_ledgers_code_review_operation_key')
      .on(table.operation_key)
      .concurrently()
      .where(sql`${table.domain} = 'code_review'`),
    // Partial covering: hosted-delete replay scans due session deletes in
    // lease_expires_at order, projecting only kilo_user_id and operation_key.
    index('IDX_operation_ledgers_hosted_delete_due')
      .on(table.lease_expires_at, table.kilo_user_id, table.operation_key)
      .concurrently()
      .where(
        sql`${table.domain} = 'session' AND ${table.intent} = 'delete_hosted_session' AND ${table.status} IN ('admitted', 'reconcile_pending')`
      ),
    // Partial expression index: workspace folder materialization seeds runtime
    // locations from create_cloud session ledger results by owner and session.
    index('IDX_operation_ledgers_create_cloud_session_id')
      .on(table.kilo_user_id, sql`("canonical_result"->>'cloudAgentSessionId')`)
      .concurrently()
      .where(
        sql`${table.domain} = 'session' AND ${table.intent} = 'create_cloud' AND ${table.resource_key} IS NULL`
      ),
  ]
);

export type OperationLedgerRow = typeof operation_ledgers.$inferSelect;
export type NewOperationLedgerRow = typeof operation_ledgers.$inferInsert;

/**
 * Durable analytics outbox (P2-A-04), modeled on `user_affiliate_events`.
 *
 * Rows are inserted only by the operation-ledger settle helpers in
 * `packages/db/src/operation-ledger.ts` (grep-enforced invariant). Delivery
 * is at-least-once with a deterministic UUIDv5 `event_uuid`; the drainer
 * claims due `pending` rows, sends to PostHog, and marks `delivered`; on
 * error it backs off and retries, and fails a row after 8 attempts. `sending`
 * claims older than 5 minutes are reclaimed by the cron. Delivered rows purge
 * after 7 days, failed rows after 30 days.
 */
export const analytics_event_outbox = pgTable(
  'analytics_event_outbox',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    event_uuid: uuid().notNull(),
    event_name: text().notNull(),
    distinct_id: text().notNull(),
    properties: jsonb().$type<Record<string, unknown>>().notNull(),
    status: text().notNull().default('pending'),
    attempts: integer().notNull().default(0),
    next_attempt_at: timestamp({ withTimezone: true, mode: 'string' }),
    claimed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    delivered_at: timestamp({ withTimezone: true, mode: 'string' }),
    last_error: text(),
  },
  table => [
    uniqueIndex('UQ_analytics_event_outbox_event_uuid').on(table.event_uuid),
    index('IDX_analytics_event_outbox_status_next_attempt_at').on(
      table.status,
      table.next_attempt_at
    ),
    // Terminal purge reads delivered and failed rows past retention in
    // timestamp order without touching active rows.
    index('IDX_analytics_event_outbox_delivered_purge')
      .on(table.delivered_at)
      .where(sql`${table.status} = 'delivered'`)
      .concurrently(),
    index('IDX_analytics_event_outbox_failed_purge')
      .on(table.created_at)
      .where(sql`${table.status} = 'failed'`)
      .concurrently(),
    // Due claims order oldest-first without reading terminal or in-flight
    // rows, and user soft deletion looks up rows by distinct_id.
    index('IDX_analytics_event_outbox_pending_claim')
      .on(table.created_at, table.id)
      .where(sql`${table.status} = 'pending'`)
      .concurrently(),
    index('IDX_analytics_event_outbox_distinct_id').on(table.distinct_id).concurrently(),
  ]
);

export type AnalyticsEventOutboxRow = typeof analytics_event_outbox.$inferSelect;
export type NewAnalyticsEventOutboxRow = typeof analytics_event_outbox.$inferInsert;

/** Receivers a realtime close is delivered to. Mirrors the CHECK constraint. */
export const DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS = ['session-ingest', 'event-service'] as const;
export type DeviceSessionRealtimeCloseReceiver =
  (typeof DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS)[number];

/**
 * Durable outbox for device-session realtime socket closes (T4-4). A row is
 * enqueued whenever a device session is revoked (single-session, user-wide
 * block, or recovery revoke) before or alongside the best-effort immediate
 * close; the cron drainer then retries unconfirmed closes until `delivered`
 * or `failed` after the attempt cap. `device_session_id` is null for
 * user-wide closes. The partial unique index dedupes pending rows per
 * `(receiver, kilo_user_id, coalesce(device_session_id, zero uuid))`, so a
 * repeated revocation never stacks duplicate pending rows, while a fresh
 * close can be queued behind an in-flight `sending` row. `last_error` stores only a fixed
 * reason enum from `device-session-realtime-outbox.ts`, never an upstream
 * response body.
 */
export const device_session_realtime_closes = pgTable(
  'device_session_realtime_closes',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    kilo_user_id: text().notNull(),
    device_session_id: uuid(),
    receiver: text().notNull(),
    status: text().notNull().default('pending'),
    attempts: integer().notNull().default(0),
    next_attempt_at: timestamp({ withTimezone: true, mode: 'string' }),
    claimed_at: timestamp({ withTimezone: true, mode: 'string' }),
    last_error: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    delivered_at: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [
    uniqueIndex('UQ_device_session_realtime_closes_pending_close')
      .on(
        table.receiver,
        table.kilo_user_id,
        sql`coalesce(${table.device_session_id}, '00000000-0000-0000-0000-000000000000'::uuid)`
      )
      .where(sql`${table.status} = 'pending'`)
      .concurrently(),
    index('IDX_device_session_realtime_closes_status_next_attempt_at').on(
      table.status,
      table.next_attempt_at
    ),
    // Claiming due pending rows orders by the coalesced due time before
    // creation order, without reading terminal or in-flight rows.
    index('IDX_device_session_realtime_closes_pending_due')
      .on(
        sql`coalesce(${table.next_attempt_at}, '-infinity'::timestamptz)`,
        table.created_at,
        table.id
      )
      .where(sql`${table.status} = 'pending'`)
      .concurrently(),
    // Stale-claim reclaim scans active sending rows by claim time.
    index('IDX_device_session_realtime_closes_sending_claimed_at')
      .on(table.claimed_at)
      .where(sql`${table.status} = 'sending'`)
      .concurrently(),
    // Terminal purge reads delivered and failed rows past retention in
    // timestamp order without touching active rows.
    index('IDX_device_session_realtime_closes_delivered_purge')
      .on(table.delivered_at)
      .where(sql`${table.status} = 'delivered'`)
      .concurrently(),
    index('IDX_device_session_realtime_closes_failed_purge')
      .on(table.created_at)
      .where(sql`${table.status} = 'failed'`)
      .concurrently(),
    // Account erasure deletes rows by user while holding the global erasure
    // advisory lock, so it must not scan the table.
    index('IDX_device_session_realtime_closes_kilo_user_id').on(table.kilo_user_id).concurrently(),
    // Latest-status lookup filters by session and takes the newest row per
    // (device_session_id, receiver); user-wide rows have no session and are
    // excluded from this index.
    index('IDX_device_session_realtime_closes_device_session_latest')
      .on(
        table.device_session_id,
        table.receiver,
        table.created_at.desc().nullsFirst(),
        table.id.desc().nullsFirst()
      )
      .where(sql`${table.device_session_id} IS NOT NULL`)
      .concurrently(),
    check(
      'device_session_realtime_closes_receiver_check',
      sql`${table.receiver} IN (${sql.raw(
        DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS.map(
          receiver => `'${receiver.replaceAll("'", "''")}'`
        ).join(', ')
      )})`
    ),
    check(
      'device_session_realtime_closes_status_check',
      sql`${table.status} IN ('pending', 'sending', 'delivered', 'failed')`
    ),
  ]
);

export type DeviceSessionRealtimeCloseRow = typeof device_session_realtime_closes.$inferSelect;
export type NewDeviceSessionRealtimeCloseRow = typeof device_session_realtime_closes.$inferInsert;

/**
 * Durable outbox for live side effects that must be written atomically with
 * the primary write (P2-B-11). The invite-email operation enqueues mail
 * instead of sending inline; the cron drainer claims due `pending` rows, sends
 * the mail, and marks `delivered`; on error it backs off and retries, failing
 * a row after 8 attempts. `sending` claims older than 5 minutes are reclaimed.
 * A unique `invitation_id` prevents a retry from enqueueing the same invite
 * twice.
 *
 * `purge_bot_identity_links` durably records a deleted account whose Redis
 * chat-identity cleanup still needs to run. Its deterministic `invitation_id`
 * is derived from `userId` so a retry of the same deletion cannot enqueue a
 * duplicate row.
 *
 * `purge_webhook_triggers` durably records the worker Trigger DO storage that
 * an account erasure deleted from the registry, so a failed worker purge is
 * retried instead of being lost. Its deterministic `invitation_id` is derived
 * from `userId`, and the payload carries the trigger IDs captured before the
 * registry rows were removed.
 *
 * `purge_kfactory_organization` durably records a deleted organization's
 * KFactory workspace cleanup. Its deterministic `invitation_id` is derived
 * from `organizationId`, so repeated deletion attempts enqueue one row.
 */
export type InviteEmailOutboxPayload = {
  invitationId: string;
  to: string;
  organizationName: string;
  inviterName: string;
  /** The accept URL carrying the invite bearer; present only while the email is still owed. */
  acceptInviteUrl: string;
};

/**
 * The fields retained after an invite email reaches a terminal state. The
 * recipient address, inviter name, organization name and invite bearer URL are
 * removed as soon as the email is delivered, fails terminally, or is revoked.
 */
export type RedactedInviteEmailOutboxPayload = {
  invitationId: string;
  redacted?: true;
};

export type BotIdentityLinkPurgeOutboxPayload = {
  userId: string;
};

export type WebhookTriggerErasureOrganizationTrigger = {
  triggerId: string;
  organizationId: string;
  /** Registry row this cleanup belongs to; absent on markers enqueued before row tracking. */
  rowId?: string;
  /**
   * Profile detached from the registry row when this cleanup was enqueued.
   * Worker cleanup only clears this profile while the live row still has no profile.
   */
  clearedProfileId?: string;
  /** Remove the worker trigger instead of retaining it with its creator profile detached. */
  deleteTrigger?: boolean;
};

export type WebhookTriggerErasureCreatorDetach = {
  organizationIds: string[];
  createdBefore: string;
};

export type WebhookTriggerErasureOutboxPayload = {
  userId: string;
  personalTriggerIds: string[];
  /**
   * Registry row id captured with a personal trigger cleanup. Worker deletion is
   * fenced on it so a recreated trigger with the same id keeps its own storage.
   */
  personalTriggerRowIds?: Record<string, string>;
  organizationTriggers: WebhookTriggerErasureOrganizationTrigger[];
  /** Organization triggers created before the cutoff that still execute as `userId`. */
  organizationCreatorDetach?: WebhookTriggerErasureCreatorDetach;
};

export type KFactoryOrganizationErasureOutboxPayload = {
  organizationId: string;
  cursor?: string;
};

export type ExternalSideEffectOutboxPayload =
  | InviteEmailOutboxPayload
  | RedactedInviteEmailOutboxPayload
  | BotIdentityLinkPurgeOutboxPayload
  | WebhookTriggerErasureOutboxPayload
  | KFactoryOrganizationErasureOutboxPayload;
export type ExternalSideEffectOutboxOperation =
  | 'send_org_invite_email'
  | 'purge_bot_identity_links'
  | 'purge_webhook_triggers'
  | 'purge_kfactory_organization';

export const external_side_effect_outbox = pgTable(
  'external_side_effect_outbox',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    operation: text()
      .$type<ExternalSideEffectOutboxOperation>()
      .notNull()
      .default('send_org_invite_email'),
    invitation_id: uuid().notNull(),
    payload: jsonb().$type<ExternalSideEffectOutboxPayload>().notNull(),
    status: text()
      .$type<'pending' | 'sending' | 'delivered' | 'failed'>()
      .notNull()
      .default('pending'),
    attempts: integer().notNull().default(0),
    next_attempt_at: timestamp({ withTimezone: true, mode: 'string' }),
    claimed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    delivered_at: timestamp({ withTimezone: true, mode: 'string' }),
    last_error: text(),
  },
  table => [
    uniqueIndex('UQ_external_side_effect_outbox_invitation_id').on(table.invitation_id),
    index('IDX_external_side_effect_outbox_status_next_attempt_at').on(
      table.status,
      table.next_attempt_at
    ),
    // Due claims drain pending rows oldest-first without scanning terminal or
    // in-flight rows or sorting the pending backlog.
    index('IDX_external_side_effect_outbox_pending_claim')
      .on(table.operation, table.created_at, table.id)
      .where(sql`${table.status} = 'pending'`)
      .concurrently(),
    // Claiming due pending rows orders by the coalesced due time before
    // creation order, without reading terminal, in-flight, or future-backoff
    // rows.
    index('IDX_external_side_effect_outbox_pending_due')
      .on(
        table.operation,
        sql`coalesce(${table.next_attempt_at}, '-infinity'::timestamptz)`,
        table.created_at,
        table.id
      )
      .where(sql`${table.status} = 'pending'`)
      .concurrently(),
    index('IDX_external_side_effect_outbox_delivered_purge')
      .on(table.delivered_at)
      .where(sql`${table.status} = 'delivered'`)
      .concurrently(),
    index('IDX_external_side_effect_outbox_failed_purge')
      .on(table.created_at)
      .where(sql`${table.status} = 'failed'`)
      .concurrently(),
    // Per-minute erasure re-arm updates target one operation's failed rows;
    // this partial index avoids scanning failed rows from every operation.
    index('IDX_external_side_effect_outbox_failed_operation')
      .on(table.operation)
      .where(sql`${table.status} = 'failed'`)
      .concurrently(),
    // Terminal invite-email cleanup and redaction sweeps scan oldest rows
    // first; these partial indexes match their filters and sort order.
    index('IDX_external_side_effect_outbox_invite_terminal_cleanup')
      .on(table.created_at, table.id)
      .where(
        sql`${table.operation} = 'send_org_invite_email' AND ${table.status} IN ('delivered', 'failed')`
      )
      .concurrently(),
    index('IDX_external_side_effect_outbox_invite_terminal_redact')
      .on(table.created_at, table.id)
      .where(
        sql`${table.operation} = 'send_org_invite_email' AND ${table.status} IN ('delivered', 'failed') AND (coalesce(${table.payload}->>'redacted', 'false') <> 'true' OR ${table.last_error} IS NOT NULL)`
      )
      .concurrently(),
  ]
);

export type ExternalSideEffectOutboxRow = typeof external_side_effect_outbox.$inferSelect;
export type NewExternalSideEffectOutboxRow = typeof external_side_effect_outbox.$inferInsert;

/**
 * Durable outbox for Bouncer financial credit events (charge steps and store
 * money events). Financial callers enqueue a row atomically with the primary
 * write and before they acknowledge a payment or webhook; the cron drainer
 * claims due `pending` rows, delivers them over HTTP, and marks `delivered`.
 * On a transport failure it backs off and retries, failing a row after 8
 * attempts; `sending` claims older than 5 minutes are reclaimed. A unique
 * `(event_id, event_type)` — the same identity bouncer's credit ledger dedupes
 * on, where `event_id` is the source event id (a Stripe event id or an Apple
 * `notificationUUID`) — makes an enqueue idempotent within the retention
 * window: a webhook replay in that window reports nothing new. Retention is
 * bounded, so it is not a permanent dedupe; an event replayed after the window
 * is recreated, but it keeps its original `occurredAt`, so bouncer's standing
 * (current) computation still does not double-count it. `payload` holds the
 * shaped wire body for the event and carries account PII (user id, client ip,
 * card fingerprint, JA4 client-fingerprint digest); `user_id` is denormalized
 * onto the row so user soft deletion can delete it.
 */
export type BouncerCreditEventOutboxPayload = Record<string, unknown>;

export const bouncer_credit_event_outbox = pgTable(
  'bouncer_credit_event_outbox',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    /** The source event id; with `event_type`, the dedupe key that makes enqueue idempotent. */
    event_id: text().notNull(),
    /** The `CreditEvent` discriminant, for observability and metrics. */
    event_type: text().notNull(),
    /** The Kilo account the event is about; not a UUID for OAuth users. */
    user_id: text().notNull(),
    payload: jsonb().$type<BouncerCreditEventOutboxPayload>().notNull(),
    status: text()
      .$type<'pending' | 'sending' | 'delivered' | 'failed'>()
      .notNull()
      .default('pending'),
    attempts: integer().notNull().default(0),
    next_attempt_at: timestamp({ withTimezone: true, mode: 'string' }),
    claimed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    delivered_at: timestamp({ withTimezone: true, mode: 'string' }),
    last_error: text(),
  },
  table => [
    uniqueIndex('UQ_bouncer_credit_event_outbox_event_id_type').on(
      table.event_id,
      table.event_type
    ),
    index('IDX_bouncer_credit_event_outbox_status_next_attempt_at').on(
      table.status,
      table.next_attempt_at
    ),
    index('IDX_bouncer_credit_event_outbox_user_id').on(table.user_id),
    // Terminal purge reads delivered and failed rows past retention in
    // timestamp order without touching active rows.
    index('IDX_bouncer_credit_event_outbox_delivered_purge')
      .on(table.delivered_at)
      .where(sql`${table.status} = 'delivered'`)
      .concurrently(),
    index('IDX_bouncer_credit_event_outbox_failed_purge')
      .on(table.created_at)
      .where(sql`${table.status} = 'failed'`)
      .concurrently(),
    // Due claims order oldest-first, and stale in-flight claims are reclaimed
    // oldest-first, without reading terminal or other-state rows.
    index('IDX_bouncer_credit_event_outbox_pending_claim')
      .on(table.created_at, table.id)
      .where(sql`${table.status} = 'pending'`)
      .concurrently(),
    // Claiming due pending rows orders by the coalesced due time before
    // creation order, without reading terminal or in-flight rows.
    index('IDX_bouncer_credit_event_outbox_pending_due')
      .on(
        sql`coalesce(${table.next_attempt_at}, '-infinity'::timestamptz)`,
        table.created_at,
        table.id
      )
      .where(sql`${table.status} = 'pending'`)
      .concurrently(),
    index('IDX_bouncer_credit_event_outbox_sending_reclaim')
      .on(table.claimed_at, table.id)
      .where(sql`${table.status} = 'sending'`)
      .concurrently(),
  ]
);

export type BouncerCreditEventOutboxRow = typeof bouncer_credit_event_outbox.$inferSelect;
export type NewBouncerCreditEventOutboxRow = typeof bouncer_credit_event_outbox.$inferInsert;

/**
 * Durable outbox for Bouncer usage events of requests whose decide verdict said `spendWatch`.
 * Bouncer debits a watched account's spend bucket from these events, so they must not be lost to a
 * Bouncer or network outage. The usage write enqueues the row in the same transaction as the
 * `microdollar_usage` insert, the gateway then tries one immediate delivery, and the cron drainer
 * retries failures with the same state machine as `bouncer_credit_event_outbox`. `request_id` is
 * the bouncer request id shared by decide and the usage event; Bouncer dedupes on it, so a
 * redelivery counts once. `payload` is the shaped usage-event wire body and carries account PII
 * (account id, client ip, JA4 client-fingerprint digest); `user_id` is denormalized onto the row
 * so user soft deletion can delete it.
 */
export type BouncerUsageEventOutboxPayload = Record<string, unknown>;

export const bouncer_usage_event_outbox = pgTable(
  'bouncer_usage_event_outbox',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    /** The bouncer request id; the dedupe key that makes enqueue idempotent. */
    request_id: text().notNull(),
    /** The Kilo user who made the request; not a UUID for OAuth users. */
    user_id: text().notNull(),
    payload: jsonb().$type<BouncerUsageEventOutboxPayload>().notNull(),
    status: text()
      .$type<'pending' | 'sending' | 'delivered' | 'failed'>()
      .notNull()
      .default('pending'),
    attempts: integer().notNull().default(0),
    next_attempt_at: timestamp({ withTimezone: true, mode: 'string' }),
    claimed_at: timestamp({ withTimezone: true, mode: 'string' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    delivered_at: timestamp({ withTimezone: true, mode: 'string' }),
    last_error: text(),
  },
  table => [
    uniqueIndex('UQ_bouncer_usage_event_outbox_request_id').on(table.request_id),
    index('IDX_bouncer_usage_event_outbox_status_next_attempt_at').on(
      table.status,
      table.next_attempt_at
    ),
    index('IDX_bouncer_usage_event_outbox_user_id').on(table.user_id),
    index('IDX_bouncer_usage_event_outbox_delivered_purge')
      .on(table.delivered_at)
      .where(sql`${table.status} = 'delivered'`)
      .concurrently(),
    index('IDX_bouncer_usage_event_outbox_failed_purge')
      .on(table.created_at)
      .where(sql`${table.status} = 'failed'`)
      .concurrently(),
    // Claiming due pending rows orders by the coalesced due time before
    // creation order, without reading terminal or in-flight rows.
    index('IDX_bouncer_usage_event_outbox_pending_due')
      .on(
        sql`coalesce(${table.next_attempt_at}, '-infinity'::timestamptz)`,
        table.created_at,
        table.id
      )
      .where(sql`${table.status} = 'pending'`)
      .concurrently(),
    // Stale in-flight claims are reclaimed oldest-first without reading
    // terminal or other-state rows.
    index('IDX_bouncer_usage_event_outbox_sending_reclaim')
      .on(table.claimed_at, table.id)
      .where(sql`${table.status} = 'sending'`)
      .concurrently(),
  ]
);

export type BouncerUsageEventOutboxRow = typeof bouncer_usage_event_outbox.$inferSelect;

export type NewContainerUsageSegment = typeof container_usage_segment.$inferInsert;

// Immutable metered-infrastructure debit ledger, partitioned monthly on the
// source's immutable effective timestamp. Source domains own their own
// idempotency and cumulative-settlement state.
export const compute_usage_charge = pgTable(
  'compute_usage_charge',
  {
    usage_source: text().notNull(),
    usage_source_id: text().notNull(),
    user_id: text().references(() => kilocode_users.id, { onDelete: 'restrict' }),
    organization_id: uuid().references(() => organizations.id, { onDelete: 'restrict' }),
    cloud_billing_sku_id: text()
      .notNull()
      .references(() => cloud_billing_sku.id, { onDelete: 'restrict' }),
    quantity: decimal({ precision: 24, scale: 12 }).notNull(),
    settled_quantity_after: decimal({ precision: 24, scale: 12 }),
    rate_cents_per_unit: decimal({ precision: 24, scale: 12 }).notNull(),
    amount_microdollars: bigint({ mode: 'number' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
  },
  table => [
    primaryKey({ columns: [table.usage_source, table.usage_source_id, table.created_at] }),
    index('IDX_compute_usage_charge_created').on(table.created_at),
    index('IDX_compute_usage_charge_user_created').on(table.user_id, table.created_at),
    index('IDX_compute_usage_charge_organization_created').on(
      table.organization_id,
      table.created_at
    ),
    check(
      'compute_usage_charge_exactly_one_payer',
      sql`(${table.user_id} IS NULL) <> (${table.organization_id} IS NULL)`
    ),
    check('compute_usage_charge_quantity_positive', sql`${table.quantity} > 0`),
    check(
      'compute_usage_charge_settled_quantity_positive',
      sql`${table.settled_quantity_after} IS NULL OR ${table.settled_quantity_after} > 0`
    ),
    check('compute_usage_charge_rate_positive', sql`${table.rate_cents_per_unit} > 0`),
    check('compute_usage_charge_amount_positive', sql`${table.amount_microdollars} > 0`),
  ]
);

export type ComputeUsageCharge = typeof compute_usage_charge.$inferSelect;
export type NewComputeUsageCharge = typeof compute_usage_charge.$inferInsert;

// Surviving record of the real spend a sales-demo reset discards. The reset
// deletes the org's usage and credit rows, so a row here is the only remaining
// proof that a demo cost money. `microdollars_used` records real spend, computed
// as the org counter minus `coalesce(settings.sales_demo_seeded_microdollars, 0)`
// at reset time, and it writes a row only when that difference is above zero.
// It covers LLM, Exa, and compute spend. A reset with no spend writes nothing.
export const sales_demo_spend_ledger = pgTable(
  'sales_demo_spend_ledger',
  {
    id: uuid()
      .notNull()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey(),
    organization_id: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: 'restrict' }),
    // Null when the demo org has no creator, which `restoreSalesDemoOrganization` allows.
    owner_kilo_user_id: text(),
    period_start: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    period_end: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    microdollars_used: bigint({ mode: 'number' }).notNull(),
  },
  table => [check('sales_demo_spend_ledger_spend_positive', sql`${table.microdollars_used} > 0`)]
);

export type SalesDemoSpendLedgerEntry = typeof sales_demo_spend_ledger.$inferSelect;

// Content moderation reports. `context_json` holds only minimized metadata
// (surface, ids, model id, platform) — never a message or comment body.
export const content_moderation_reports = pgTable(
  'content_moderation_reports',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    kilo_user_id: text().notNull(),
    surface: text().notNull(),
    target_kind: text().notNull(),
    target_id: text().notNull(),
    model_id: text(),
    session_id: text(),
    reason: text().notNull(),
    context_json: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    receipt_id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .notNull()
      .unique(),
    triage_status: text().notNull().default('received'),
    appeal_status: text().notNull().default('none'),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    index('IDX_content_moderation_reports_user_created').on(table.kilo_user_id, table.created_at),
    index('IDX_content_moderation_reports_target').on(table.target_kind, table.target_id),
  ]
);

export type ContentModerationReport = typeof content_moderation_reports.$inferSelect;
export type NewContentModerationReport = typeof content_moderation_reports.$inferInsert;

export const user_moderation_blocks = pgTable(
  'user_moderation_blocks',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    blocker_user_id: text().notNull(),
    blocked_github_login: text().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_user_moderation_blocks_blocker_login').on(
      table.blocker_user_id,
      table.blocked_github_login
    ),
  ]
);

export type UserModerationBlock = typeof user_moderation_blocks.$inferSelect;
export type NewUserModerationBlock = typeof user_moderation_blocks.$inferInsert;

export const user_moderation_mutes = pgTable(
  'user_moderation_mutes',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    blocker_user_id: text().notNull(),
    muted_github_login: text().notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_user_moderation_mutes_blocker_login').on(
      table.blocker_user_id,
      table.muted_github_login
    ),
  ]
);

export type UserModerationMute = typeof user_moderation_mutes.$inferSelect;
export type NewUserModerationMute = typeof user_moderation_mutes.$inferInsert;

export const user_terms_acceptances = pgTable(
  'user_terms_acceptances',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    kilo_user_id: text().notNull(),
    terms_version: text().notNull(),
    age_posture: text().notNull().default(UGC_AGE_POSTURE),
    accepted_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    uniqueIndex('UQ_user_terms_acceptances_user_version').on(
      table.kilo_user_id,
      table.terms_version
    ),
  ]
);

export type UserTermsAcceptance = typeof user_terms_acceptances.$inferSelect;
export type NewUserTermsAcceptance = typeof user_terms_acceptances.$inferInsert;

export const organization_service_fee_exemptions = pgTable(
  'organization_service_fee_exemptions',
  {
    id: idPrimaryKeyColumn,
    organization_id: uuid().notNull(),
    is_exempt: boolean().notNull(),
    reason: text().notNull(),
    changed_by_kilo_user_id: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    foreignKey({
      columns: [table.organization_id],
      foreignColumns: [organizations.id],
      name: 'FK_org_svc_fee_exemptions_organization',
    })
      .onDelete('restrict')
      .onUpdate('cascade'),
    foreignKey({
      columns: [table.changed_by_kilo_user_id],
      foreignColumns: [kilocode_users.id],
      name: 'FK_org_svc_fee_exemptions_changed_by',
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    index('IDX_org_service_fee_exemptions_org_created_at').on(
      table.organization_id,
      table.created_at.desc()
    ),
    check(
      'organization_service_fee_exemptions_reason_check',
      sql`length(trim(${table.reason})) > 0`
    ),
  ]
);

export type OrganizationServiceFeeExemption =
  typeof organization_service_fee_exemptions.$inferSelect;
export type NewOrganizationServiceFeeExemption =
  typeof organization_service_fee_exemptions.$inferInsert;

export const stripe_service_fee_assessments = pgTable(
  'stripe_service_fee_assessments',
  {
    assessment_key: text().primaryKey().notNull(),
    version: text().notNull(),
    flow: text().notNull().$type<StripeServiceFeeFlow>(),
    outcome: text().notNull().$type<StripeServiceFeeOutcome>(),
    currency: text().notNull(),
    kilo_user_id: text(),
    organization_id: uuid(),
    stripe_customer_id: text(),
    stripe_checkout_session_id: text(),
    stripe_invoice_id: text(),
    stripe_payment_intent_id: text(),
    stripe_charge_id: text(),
    stripe_fee_price_id: text(),
    stripe_checkout_fee_line_item_id: text(),
    stripe_invoice_fee_item_id: text(),
    stripe_invoice_fee_line_item_id: text(),
    eligibility_created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    eligible_subtotal_minor: integer().notNull(),
    expected_fee_minor: integer().notNull(),
    charged_fee_minor: integer().default(0).notNull(),
    gross_paid_minor: integer().default(0).notNull(),
    settled_product_minor: integer().default(0).notNull(),
    refunded_product_minor: integer().default(0).notNull(),
    refunded_fee_minor: integer().default(0).notNull(),
    refunded_gross_minor: integer().default(0).notNull(),
    disputed_fee_minor: integer().default(0).notNull(),
    settled_at: timestamp({ withTimezone: true, mode: 'string' }),
    exemption_id: uuid(),
    failure_code: text(),
    metadata: jsonb().$type<Record<string, unknown>>().default({}).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    foreignKey({
      columns: [table.kilo_user_id],
      foreignColumns: [kilocode_users.id],
      name: 'FK_stripe_svc_fee_assessments_kilo_user',
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    foreignKey({
      columns: [table.organization_id],
      foreignColumns: [organizations.id],
      name: 'FK_stripe_svc_fee_assessments_organization',
    })
      .onDelete('restrict')
      .onUpdate('cascade'),
    foreignKey({
      columns: [table.exemption_id],
      foreignColumns: [organization_service_fee_exemptions.id],
      name: 'FK_stripe_svc_fee_assessments_exemption',
    })
      .onDelete('restrict')
      .onUpdate('cascade'),
    index('IDX_stripe_service_fee_assessments_stripe_customer_id').on(table.stripe_customer_id),
    uniqueIndex('UQ_stripe_service_fee_assessments_checkout_session_id')
      .on(table.stripe_checkout_session_id)
      .where(isNotNull(table.stripe_checkout_session_id)),
    uniqueIndex('UQ_stripe_service_fee_assessments_stripe_invoice_id')
      .on(table.stripe_invoice_id)
      .where(isNotNull(table.stripe_invoice_id)),
    uniqueIndex('UQ_stripe_service_fee_assessments_stripe_payment_intent_id')
      .on(table.stripe_payment_intent_id)
      .where(isNotNull(table.stripe_payment_intent_id)),
    uniqueIndex('UQ_stripe_service_fee_assessments_stripe_charge_id')
      .on(table.stripe_charge_id)
      .where(isNotNull(table.stripe_charge_id)),
    uniqueIndex('UQ_stripe_service_fee_assessments_checkout_fee_line_item_id')
      .on(table.stripe_checkout_fee_line_item_id)
      .where(isNotNull(table.stripe_checkout_fee_line_item_id)),
    uniqueIndex('UQ_stripe_service_fee_assessments_invoice_fee_item_id')
      .on(table.stripe_invoice_fee_item_id)
      .where(isNotNull(table.stripe_invoice_fee_item_id)),
    uniqueIndex('UQ_stripe_service_fee_assessments_invoice_fee_line_item_id')
      .on(table.stripe_invoice_fee_line_item_id)
      .where(isNotNull(table.stripe_invoice_fee_line_item_id)),
    index('IDX_stripe_service_fee_assessments_rollback_candidates')
      .on(table.created_at, table.assessment_key)
      .where(
        sql`${table.outcome} = 'charged' AND ${table.settled_at} IS NOT NULL AND ${table.charged_fee_minor} > 0 AND (${table.charged_fee_minor} - ${table.refunded_fee_minor} - ${table.disputed_fee_minor}) > 0`
      )
      .concurrently(),
    index('IDX_stripe_service_fee_assessments_unsettled_charged')
      .on(table.created_at)
      .where(
        sql`${table.outcome} = 'charged' AND ${table.settled_at} IS NULL AND ${table.charged_fee_minor} > 0`
      )
      .concurrently(),
    index('IDX_stripe_service_fee_assessments_settled_at')
      .on(table.settled_at)
      .where(sql`${table.settled_at} IS NOT NULL`)
      .concurrently(),
    enumCheck('stripe_service_fee_assessments_flow_check', table.flow, StripeServiceFeeFlow),
    enumCheck(
      'stripe_service_fee_assessments_outcome_check',
      table.outcome,
      StripeServiceFeeOutcome
    ),
    check('stripe_service_fee_assessments_currency_check', sql`${table.currency} ~ '^[a-z]{3}$'`),
    check(
      'stripe_service_fee_assessments_owner_check',
      sql`(
        ${table.flow} LIKE 'personal_%'
        AND ${table.kilo_user_id} IS NOT NULL
        AND ${table.organization_id} IS NULL
      ) OR (
        ${table.flow} LIKE 'organization_%'
        AND ${table.organization_id} IS NOT NULL
      )`
    ),
    check(
      'stripe_service_fee_assessments_amounts_nonnegative_check',
      sql`${table.eligible_subtotal_minor} >= 0
        AND ${table.expected_fee_minor} >= 0
        AND ${table.charged_fee_minor} >= 0
        AND ${table.gross_paid_minor} >= 0
        AND ${table.settled_product_minor} >= 0
        AND ${table.refunded_product_minor} >= 0
        AND ${table.refunded_fee_minor} >= 0
        AND ${table.refunded_gross_minor} >= 0
        AND ${table.disputed_fee_minor} >= 0`
    ),
    check(
      'stripe_service_fee_assessments_refund_fee_check',
      sql`${table.refunded_fee_minor} <= ${table.charged_fee_minor}`
    ),
    check(
      'stripe_service_fee_assessments_refund_product_check',
      sql`${table.refunded_product_minor} <= ${table.settled_product_minor}`
    ),
    check(
      'stripe_service_fee_assessments_disputed_fee_check',
      sql`${table.disputed_fee_minor} <= ${table.charged_fee_minor}`
    ),
    check(
      'stripe_service_fee_assessments_pending_check',
      sql`${table.outcome} <> 'pending'
        OR (${table.charged_fee_minor} = 0 AND ${table.settled_at} IS NULL)`
    ),
    check(
      'stripe_service_fee_assessments_charged_check',
      sql`${table.outcome} <> 'charged' OR (
        (
          ${table.stripe_invoice_fee_item_id} IS NOT NULL
          OR ${table.stripe_invoice_fee_line_item_id} IS NOT NULL
          OR ${table.stripe_checkout_fee_line_item_id} IS NOT NULL
          OR ${table.settled_at} IS NOT NULL
        )
        AND (${table.charged_fee_minor} <> 0 OR ${table.settled_product_minor} = 0)
      )`
    ),
    check(
      'stripe_service_fee_assessments_missed_check',
      sql`${table.outcome} <> 'missed' OR (
        ${table.expected_fee_minor} > 0
        AND ${table.charged_fee_minor} = 0
        AND ${table.failure_code} IS NOT NULL
        AND length(trim(${table.failure_code})) > 0
      )`
    ),
    check(
      'stripe_service_fee_assessments_zero_rounded_check',
      sql`${table.outcome} <> 'zero_rounded' OR ${table.expected_fee_minor} = 0`
    ),
    check(
      'stripe_service_fee_assessments_uncharged_outcome_check',
      sql`${table.outcome} NOT IN ('exempt', 'pre_activation', 'zero_rounded', 'unsupported_currency')
        OR ${table.charged_fee_minor} = 0`
    ),
    check(
      'stripe_service_fee_assessments_exemption_check',
      sql`(${table.outcome} = 'exempt') = (${table.exemption_id} IS NOT NULL)`
    ),
  ]
);

export type StripeServiceFeeAssessment = typeof stripe_service_fee_assessments.$inferSelect;
export type NewStripeServiceFeeAssessment = typeof stripe_service_fee_assessments.$inferInsert;

// One claim per assessment for the admin-initiated refund of service fees
// charged before collection was disabled. The row is claimed before Stripe is
// called so that concurrent or repeated runs cannot refund the same fee twice.
export const service_fee_rollback_refunds = pgTable(
  'service_fee_rollback_refunds',
  {
    assessment_key: text().primaryKey().notNull(),
    status: text().notNull().$type<ServiceFeeRollbackRefundStatus>(),
    attempt: integer().default(1).notNull(),
    // Definite Stripe refund rejections only; failures before Stripe is asked
    // to refund do not count toward the retry cap.
    rejected_attempts: integer().default(0).notNull(),
    amount_minor: integer().default(0).notNull(),
    currency: text().notNull(),
    stripe_charge_id: text(),
    stripe_refund_id: text(),
    reason: text(),
    requested_by_kilo_user_id: text(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    foreignKey({
      columns: [table.assessment_key],
      foreignColumns: [stripe_service_fee_assessments.assessment_key],
      name: 'FK_svc_fee_rollback_refunds_assessment',
    })
      .onDelete('restrict')
      .onUpdate('cascade'),
    foreignKey({
      columns: [table.requested_by_kilo_user_id],
      foreignColumns: [kilocode_users.id],
      name: 'FK_svc_fee_rollback_refunds_requested_by',
    })
      .onDelete('set null')
      .onUpdate('cascade'),
    uniqueIndex('UQ_service_fee_rollback_refunds_stripe_refund_id')
      .on(table.stripe_refund_id)
      .where(isNotNull(table.stripe_refund_id)),
    index('IDX_service_fee_rollback_refunds_status').on(table.status),
    index('IDX_service_fee_rollback_refunds_pending_updated_at')
      .on(table.updated_at)
      .where(sql`${table.status} = 'pending'`)
      .concurrently(),
    enumCheck(
      'service_fee_rollback_refunds_status_check',
      table.status,
      ServiceFeeRollbackRefundStatus
    ),
    check(
      'service_fee_rollback_refunds_amounts_check',
      sql`${table.amount_minor} >= 0 AND ${table.attempt} >= 1 AND ${table.rejected_attempts} >= 0`
    ),
    check(
      'service_fee_rollback_refunds_succeeded_check',
      sql`${table.status} <> 'succeeded' OR ${table.stripe_refund_id} IS NOT NULL`
    ),
  ]
);

export type ServiceFeeRollbackRefund = typeof service_fee_rollback_refunds.$inferSelect;

export const agent_briefing_preferences = pgTable(
  'agent_briefing_preferences',
  {
    kilo_user_id: text()
      .primaryKey()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    timezone: text().notNull(),
    night_start: text().notNull().default('22:00'),
    morning_start: text().notNull().default('08:00'),
    morning_end: text().notNull().default('12:00'),
    language: text().notNull().default('en'),
    notifications_enabled: boolean().notNull().default(false),
    next_run_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  table => [index('agent_briefing_preferences_due').on(table.next_run_at)]
);

export const agent_briefing_context_preferences = pgTable(
  'agent_briefing_context_preferences',
  {
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    context_key: text().notNull(),
    organization_id: uuid().references(() => organizations.id, { onDelete: 'cascade' }),
    enabled: boolean().notNull().default(false),
    model: text().notNull(),
    max_duration_seconds: integer().notNull().default(600),
    max_spend_microdollars: bigint({ mode: 'number' }).notNull().default(2_000_000),
  },
  table => [
    primaryKey({ columns: [table.kilo_user_id, table.context_key] }),
    check(
      'agent_briefing_context_limits',
      sql`${table.max_duration_seconds} BETWEEN 1 AND 600 AND ${table.max_spend_microdollars} > 0`
    ),
  ]
);

export const agent_briefing_snapshots = pgTable(
  'agent_briefing_snapshots',
  {
    id: uuid().primaryKey().defaultRandom(),
    kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id, { onDelete: 'cascade' }),
    context_key: text().notNull(),
    organization_id: uuid().references(() => organizations.id, { onDelete: 'cascade' }),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    timezone: text().notNull(),
    language: text().notNull(),
    local_date: text().notNull(),
    captured_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    night_start_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    cutoff_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    morning_end_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    published_at: timestamp({ withTimezone: true, mode: 'string' }),
    updated_at: timestamp({ withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    next_charge_check_at: timestamp({ withTimezone: true, mode: 'string' }),
    read_at: timestamp({ withTimezone: true, mode: 'string' }),
    dismissed_at: timestamp({ withTimezone: true, mode: 'string' }),
    facts: jsonb().notNull().$type<Record<string, unknown>>(),
    summary: jsonb().notNull().$type<Record<string, unknown>>(),
    generation_id: text(),
    generation_started_at: timestamp({ withTimezone: true, mode: 'string' }),
    generation_finished_at: timestamp({ withTimezone: true, mode: 'string' }),
    generation_deadline_at: timestamp({ withTimezone: true, mode: 'string' }),
    generation_max_cost: bigint({ mode: 'number' }),
    notification_sent_at: timestamp({ withTimezone: true, mode: 'string' }),
    job_due_at: timestamp({ withTimezone: true, mode: 'string' }),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
  },
  table => [
    uniqueIndex('agent_briefing_snapshots_window').on(
      table.kilo_user_id,
      table.context_key,
      table.local_date
    ),
    index('agent_briefing_snapshots_user_history').on(
      table.kilo_user_id,
      table.cutoff_at,
      table.id
    ),
    index('agent_briefing_snapshots_job_due').on(table.job_due_at),
    index('agent_briefing_snapshots_expiry').on(table.expires_at),
    index('agent_briefing_snapshots_charge_due').on(table.next_charge_check_at),
    index('agent_briefing_snapshots_notification_due')
      .on(table.morning_end_at, table.cutoff_at)
      .where(isNull(table.notification_sent_at)),
    index('agent_briefing_snapshots_running_deadline')
      .on(table.generation_deadline_at)
      .where(sql`${table.summary}->>'status' = 'running'`),
    index('agent_briefing_snapshots_generation_id')
      .on(table.generation_id)
      .where(isNotNull(table.generation_id))
      .concurrently(),
  ]
);

// Mirrors the contracts pool entry union (ADR 0005). Consumers pass values
// typed by @kilocode/auto-routing-contracts, so a shape change here fails to
// compile at those call sites.
export type AutoRoutingCustomRouterEntry =
  | { kind: 'gateway'; model: string; measuredAs?: string }
  | {
      kind: 'client';
      provider: string;
      model: string;
      measuredAs?: string;
      variants: string[];
      capabilities: {
        contextLength: number | null;
        inputModalities: string[];
        toolCall: boolean;
        reasoning: boolean;
      };
      pricing: {
        inputPerMTokUsd: number;
        outputPerMTokUsd: number;
        cacheReadPerMTokUsd?: number;
      } | null;
    };

// ADR 0005: custom auto routers owned by a user or an organization.
export const auto_routing_custom_routers = pgTable(
  'auto_routing_custom_routers',
  {
    id: uuid()
      .default(sql`pg_catalog.gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    owned_by_organization_id: uuid().references(() => organizations.id, { onDelete: 'cascade' }),
    owned_by_user_id: text().references(() => kilocode_users.id, { onDelete: 'cascade' }),
    // Audit trail; nulled by nothing, so a deleted creator stays unattributed.
    created_by_user_id: text(),
    slug: text().notNull(),
    name: text().notNull(),
    base_router: text()
      .$type<(typeof CustomRouterBaseRouter)[keyof typeof CustomRouterBaseRouter]>()
      .notNull(),
    mode: text().$type<(typeof CustomRouterMode)[keyof typeof CustomRouterMode]>().notNull(),
    entries: jsonb().$type<AutoRoutingCustomRouterEntry[]>().notNull(),
    default_entry_key: text().notNull(),
    legacy_pool: boolean().default(false).notNull(),
    legacy_mode_inherited: boolean().default(false).notNull(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    uniqueIndex('UQ_auto_routing_custom_routers_org_slug')
      .on(table.owned_by_organization_id, table.slug)
      .where(isNotNull(table.owned_by_organization_id)),
    uniqueIndex('UQ_auto_routing_custom_routers_user_slug')
      .on(table.owned_by_user_id, table.slug)
      .where(isNotNull(table.owned_by_user_id)),
    index('IDX_auto_routing_custom_routers_org_id').on(table.owned_by_organization_id),
    index('IDX_auto_routing_custom_routers_user_id').on(table.owned_by_user_id),
    // `jsonb_path_ops` serves the `@>` lookup an alias promotion uses to find every pool that
    // holds a moved alias, which is the only use.
    index('IDX_auto_routing_custom_routers_entries')
      .using('gin', table.entries.op('jsonb_path_ops'))
      .concurrently(),
    check(
      'auto_routing_custom_routers_owner_check',
      sql`(
        (${table.owned_by_user_id} IS NOT NULL AND ${table.owned_by_organization_id} IS NULL) OR
        (${table.owned_by_user_id} IS NULL AND ${table.owned_by_organization_id} IS NOT NULL)
      )`
    ),
    enumCheck(
      'auto_routing_custom_routers_base_router_check',
      table.base_router,
      CustomRouterBaseRouter
    ),
    enumCheck('auto_routing_custom_routers_mode_check', table.mode, CustomRouterMode),
  ]
);

export type AutoRoutingCustomRouter = typeof auto_routing_custom_routers.$inferSelect;
export type NewAutoRoutingCustomRouter = typeof auto_routing_custom_routers.$inferInsert;

/**
 * Explicit support-organization access. A platform admin requests a
 * time-bounded grant for one organization; reads activate immediately, writes
 * require a second approver. `support_access_grant_events` is the append-only
 * evidence trail and is never pruned, unlike `admin_action_audit_logs`.
 */
export type SupportAccessActionClass = 'support_read' | 'support_write';
export type SupportAccessGrantKind = 'standard' | 'emergency';
export const SUPPORT_ACCESS_GRANT_STATUSES = [
  'pending',
  'active',
  'expired',
  'denied',
  'revoked',
  'cancelled',
] as const;
export type SupportAccessGrantStatus = (typeof SUPPORT_ACCESS_GRANT_STATUSES)[number];
export const OPEN_SUPPORT_ACCESS_GRANT_STATUSES = [
  'pending',
  'active',
] as const satisfies readonly SupportAccessGrantStatus[];

const SUPPORT_ACCESS_GRANT_STATUS_SET: ReadonlySet<SupportAccessGrantStatus> = new Set(
  SUPPORT_ACCESS_GRANT_STATUSES
);

function supportAccessGrantStatusLiterals(statuses: readonly SupportAccessGrantStatus[]): string {
  if (statuses.length === 0) {
    throw new Error('Support access grant status list must not be empty');
  }
  return statuses
    .map(status => {
      if (!SUPPORT_ACCESS_GRANT_STATUS_SET.has(status)) {
        throw new Error(`Unknown support access grant status: ${String(status)}`);
      }
      return `'${status.replaceAll("'", "''")}'`;
    })
    .join(', ');
}

/** Emits a validated literal IN predicate so PostgreSQL can match partial indexes. */
export function supportAccessGrantStatusInSql(
  column: AnyPgColumn,
  statuses: readonly SupportAccessGrantStatus[]
): SQL {
  return sql`${column} IN (${sql.raw(supportAccessGrantStatusLiterals(statuses))})`;
}

export const support_access_grants = pgTable(
  'support_access_grants',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    actor_kilo_user_id: text()
      .notNull()
      .references(() => kilocode_users.id),
    organization_id: uuid()
      .notNull()
      .references(() => organizations.id),
    action_class: text().$type<SupportAccessActionClass>().notNull(),
    grant_kind: text().$type<SupportAccessGrantKind>().default('standard').notNull(),
    status: text().$type<SupportAccessGrantStatus>().default('pending').notNull(),
    reason: text().notNull(),
    ticket_reference: text(),
    requested_duration_seconds: integer().notNull(),
    requested_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    request_expires_at: timestamp({ withTimezone: true, mode: 'string' }),
    approved_by_kilo_user_id: text().references(() => kilocode_users.id),
    decided_at: timestamp({ withTimezone: true, mode: 'string' }),
    issued_at: timestamp({ withTimezone: true, mode: 'string' }),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }),
    revoked_at: timestamp({ withTimezone: true, mode: 'string' }),
    revoked_by_kilo_user_id: text().references(() => kilocode_users.id),
    revoke_reason: text(),
    review_required: boolean().default(false).notNull(),
    reviewed_at: timestamp({ withTimezone: true, mode: 'string' }),
    reviewed_by_kilo_user_id: text().references(() => kilocode_users.id),
    updated_at: timestamp({ withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull()
      .$onUpdateFn(() => sql`now()`),
  },
  table => [
    check(
      'support_access_grants_action_class_check',
      sql`${table.action_class} IN ('support_read', 'support_write')`
    ),
    check(
      'support_access_grants_grant_kind_check',
      sql`${table.grant_kind} IN ('standard', 'emergency')`
    ),
    check(
      'support_access_grants_status_check',
      supportAccessGrantStatusInSql(table.status, SUPPORT_ACCESS_GRANT_STATUSES)
    ),
    check(
      'support_access_grants_reason_length_check',
      sql`length(${table.reason}) BETWEEN 10 AND 2000`
    ),
    check(
      'support_access_grants_ticket_length_check',
      sql`${table.ticket_reference} IS NULL OR length(${table.ticket_reference}) <= 200`
    ),
    check(
      'support_access_grants_requested_duration_positive_check',
      sql`${table.requested_duration_seconds} > 0`
    ),
    check(
      'support_access_grants_approver_not_actor_check',
      sql`${table.approved_by_kilo_user_id} IS NULL OR ${table.approved_by_kilo_user_id} <> ${table.actor_kilo_user_id}`
    ),
    check(
      'support_access_grants_reviewer_not_actor_check',
      sql`${table.reviewed_by_kilo_user_id} IS NULL OR ${table.reviewed_by_kilo_user_id} <> ${table.actor_kilo_user_id}`
    ),
    check(
      'support_access_grants_write_requires_approver_check',
      sql`NOT (
        ${table.action_class} = 'support_write'
        AND ${table.grant_kind} = 'standard'
        AND ${table.issued_at} IS NOT NULL
        AND ${table.approved_by_kilo_user_id} IS NULL
      )`
    ),
    check(
      'support_access_grants_emergency_review_required_check',
      sql`NOT (${table.grant_kind} = 'emergency' AND NOT ${table.review_required})`
    ),
    check(
      'support_access_grants_issued_expires_pair_check',
      sql`(${table.issued_at} IS NULL) = (${table.expires_at} IS NULL)`
    ),
    check(
      'support_access_grants_expires_after_issued_check',
      sql`${table.issued_at} IS NULL OR ${table.expires_at} > ${table.issued_at}`
    ),
    check(
      'support_access_grants_duration_cap_check',
      sql`${table.issued_at} IS NULL OR ${table.expires_at} - ${table.issued_at} <= CASE
        WHEN ${table.action_class} = 'support_read' AND ${table.grant_kind} = 'standard'
        THEN interval '60 minutes'
        ELSE interval '15 minutes'
      END`
    ),
    check(
      'support_access_grants_active_requires_issue_check',
      sql`NOT (${table.status} = 'active' AND ${table.issued_at} IS NULL)`
    ),
    uniqueIndex('UQ_support_access_grants_open')
      .on(table.actor_kilo_user_id, table.organization_id, table.action_class)
      .where(supportAccessGrantStatusInSql(table.status, OPEN_SUPPORT_ACCESS_GRANT_STATUSES)),
    index('IDX_support_access_grants_actor_org_expires')
      .on(table.actor_kilo_user_id, table.organization_id, table.expires_at)
      .where(sql`${table.status} = 'active'`),
    index('IDX_support_access_grants_organization_requested').on(
      table.organization_id,
      table.requested_at
    ),
    index('IDX_support_access_grants_pending_requested')
      .on(table.requested_at)
      .where(sql`${table.status} = 'pending'`),
    index('IDX_support_access_grants_unreviewed_emergency')
      .on(table.issued_at)
      .where(sql`${table.review_required} AND ${table.reviewed_at} IS NULL`),
  ]
);

export type SupportAccessGrant = typeof support_access_grants.$inferSelect;
export type NewSupportAccessGrant = typeof support_access_grants.$inferInsert;

export type SupportAccessGrantEventType =
  | 'requested'
  | 'approved'
  | 'denied'
  | 'issued'
  | 'emergency_issued'
  | 'cancelled'
  | 'revoked'
  | 'expired'
  | 'reviewed'
  | 'used_write';

export const support_access_grant_events = pgTable(
  'support_access_grant_events',
  {
    id: uuid()
      .default(sql`gen_random_uuid()`)
      .primaryKey()
      .notNull(),
    grant_id: uuid()
      .notNull()
      .references(() => support_access_grants.id, { onDelete: 'restrict' }),
    event_type: text().$type<SupportAccessGrantEventType>().notNull(),
    performed_by_kilo_user_id: text().references(() => kilocode_users.id),
    organization_id: uuid().notNull(),
    action_class: text().$type<SupportAccessActionClass>().notNull(),
    metadata: jsonb().$type<Record<string, unknown>>(),
    created_at: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  table => [
    check(
      'support_access_grant_events_event_type_check',
      sql`${table.event_type} IN (
        'requested', 'approved', 'denied', 'issued', 'emergency_issued',
        'cancelled', 'revoked', 'expired', 'reviewed', 'used_write'
      )`
    ),
    check(
      'support_access_grant_events_action_class_check',
      sql`${table.action_class} IN ('support_read', 'support_write')`
    ),
    index('IDX_support_access_grant_events_grant_created').on(table.grant_id, table.created_at),
    index('IDX_support_access_grant_events_organization_created').on(
      table.organization_id,
      table.created_at
    ),
    index('IDX_support_access_grant_events_actor_created').on(
      table.performed_by_kilo_user_id,
      table.created_at
    ),
  ]
);

export type SupportAccessGrantEvent = typeof support_access_grant_events.$inferSelect;
export type NewSupportAccessGrantEvent = typeof support_access_grant_events.$inferInsert;

// Replica lease setup grants access only to public relations; import work is primary-only.
export const web_uts_import_schema = pgSchema('web_uts_import');

export const uts_account_import_outbox = web_uts_import_schema.table(
  'uts_account_import_outbox',
  {
    subject_key: text().primaryKey(),
    user_id: text().unique(),
    source_version: bigint({ mode: 'number' }),
    status: text({ enum: ['pending', 'completed', 'deleted', 'refused', 'conflict'] })
      .notNull()
      .default('pending'),
    enqueued_at: timestamp({ withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    available_at: timestamp({ withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    claim_id: uuid(),
    signaled_during_claim: boolean().notNull().default(false),
    attempts: integer().notNull().default(0),
    last_outcome: text(),
  },
  table => [
    check(
      'uts_import_outbox_status_check',
      sql`${table.status} IN ('pending', 'completed', 'deleted', 'refused', 'conflict')`
    ),
    check(
      'uts_import_outbox_deleted_id_check',
      sql`(${table.status} = 'deleted') = (${table.user_id} IS NULL)`
    ),
    check(
      'uts_import_outbox_claim_check',
      sql`(${table.status} = 'pending' OR ${table.claim_id} IS NULL)
          AND (NOT ${table.signaled_during_claim} OR ${table.claim_id} IS NOT NULL)`
    ),
    index('uts_import_outbox_due_idx')
      .on(table.available_at, table.subject_key)
      .where(sql`${table.status} = 'pending'`),
    index('uts_import_outbox_oldest_idx')
      .on(table.enqueued_at)
      .where(sql`${table.status} = 'pending'`),
  ]
);

export const uts_account_import_drain_state = web_uts_import_schema.table(
  'uts_account_import_drain_state',
  {
    singleton: boolean().primaryKey().default(true),
    lease_id: uuid(),
    lease_expires_at: timestamp({ withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    next_dispatch_at: timestamp({ withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  table => [check('uts_import_drain_state_singleton_check', sql`${table.singleton}`)]
);

export const uts_auth_import_receipt_seq = web_uts_import_schema.sequence(
  'uts_auth_import_receipt_seq'
);

export const uts_auth_import_handoffs = web_uts_import_schema.table(
  'uts_auth_import_handoffs',
  {
    id: uuid().primaryKey(),
    user_id: text(),
    observation: jsonb(),
    settlement: jsonb(),
    settlement_attempted_at: timestamp({ withTimezone: true, mode: 'string' }),
    expires_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    cancelled: boolean().notNull().default(false),
    receipt_provider: text().$type<AuthProviderId>(),
    receipt_method: text(),
    receipt_at: timestamp({ withTimezone: true, mode: 'string' }),
    receipt_order: text(),
    hold_until: timestamp({ withTimezone: true, mode: 'string' }),
  },
  table => [
    index('IDX_uts_auth_import_handoffs_expiry').on(table.expires_at),
    index('IDX_uts_auth_import_handoffs_settlement_sweep')
      .on(sql`coalesce(${table.settlement_attempted_at}, ${table.expires_at})`, table.id)
      .where(sql`${table.settlement} IS NOT NULL`),
    index('IDX_uts_auth_import_handoffs_user').on(table.user_id),
    index('IDX_uts_auth_import_handoffs_method').on(
      table.receipt_provider,
      table.receipt_method,
      table.receipt_at
    ),
    index('IDX_uts_auth_import_handoffs_observation_cleanup')
      .on(table.expires_at)
      .where(
        sql`${table.receipt_at} IS NOT NULL AND ${table.observation} IS NOT NULL AND ${table.settlement} IS NULL`
      )
      .concurrently(),
    index('IDX_uts_auth_import_handoffs_unreceipted_expiry')
      .on(table.expires_at)
      .where(sql`${table.settlement} IS NULL AND ${table.receipt_at} IS NULL`)
      .concurrently(),
    index('IDX_uts_auth_import_handoffs_receipt_fence_lookup')
      .on(
        table.receipt_provider,
        table.receipt_method,
        table.receipt_at.desc().nullsFirst(),
        table.id.desc().nullsFirst(),
        table.expires_at
      )
      .where(
        sql`${table.receipt_at} IS NOT NULL AND ${table.receipt_provider} IS NOT NULL AND ${table.receipt_method} IS NOT NULL`
      )
      .concurrently(),
    foreignKey({
      name: 'FK_uts_auth_import_handoffs_method',
      columns: [table.receipt_provider, table.receipt_method],
      foreignColumns: [user_auth_provider.provider, user_auth_provider.provider_account_id],
    }).onDelete('cascade'),
  ]
);

export const uts_mailbox_proof_corrections = web_uts_import_schema.table(
  'uts_mailbox_proof_corrections',
  {
    id: uuid().defaultRandom().primaryKey(),
    user_id: text().notNull(),
    provider: text().notNull().$type<AuthProviderId>(),
    provider_account_id: text().notNull(),
    expected_verified_email: text().notNull(),
    observed_at: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
  },
  table => [
    index('IDX_uts_mailbox_proof_corrections_user').on(table.user_id),
    index('IDX_uts_mailbox_proof_corrections_method').on(table.provider, table.provider_account_id),
    foreignKey({
      name: 'FK_uts_mailbox_proof_corrections_method',
      columns: [table.provider, table.provider_account_id],
      foreignColumns: [user_auth_provider.provider, user_auth_provider.provider_account_id],
    }).onDelete('cascade'),
  ]
);
