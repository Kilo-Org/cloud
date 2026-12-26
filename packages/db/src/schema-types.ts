import { SecureProxyUpstreamUrlSchema } from '@kilocode/ai-gateway-secure-proxy-contracts';
import {
  CODE_REVIEW_ACTION_REQUIRED_REASONS,
  COUNCIL_AGGREGATION_STRATEGIES,
  COUNCIL_MAX_REQUIRED_LABELS,
  COUNCIL_MAX_SPECIALISTS,
  COUNCIL_REQUIRED_LABEL_MAX_LENGTH,
  COUNCIL_SPECIALIST_ROLES,
  DEFAULT_COUNCIL_AGGREGATION_STRATEGY,
  GATE_THRESHOLDS,
  REVIEW_STYLES,
} from '@kilocode/app-shared/code-review';
import {
  MAX_AGENT_DESCRIPTION_LENGTH,
  RESERVED_AGENT_SLUGS,
} from '@kilocode/app-shared/agent-profile';
import { DependabotAlertState, SecuritySeverity } from '@kilocode/app-shared/security-agent';
import {
  AUDIT_REGION_TAGS,
  ENKRYPT_PII_GROUPS,
  ENKRYPT_REVISE_DETECTOR_ACTIONS,
  EnkryptPiiGroupSchema,
  MODE_SLUG_MAX_LENGTH,
  MODE_SLUG_PATTERN,
  MODE_TOOL_GROUPS,
  ORGANIZATION_BROWSER_CONTROL_MODES,
  ORGANIZATION_LOCAL_SESSION_SYNC_POLICIES,
  ORGANIZATION_LOCAL_SESSION_SYNC_SETTING_KEY,
  DEFAULT_ORGANIZATION_LOCAL_SESSION_SYNC_POLICY,
  isOrganizationLocalSessionSyncPolicy,
  resolveOrganizationLocalSessionSyncPolicy,
  type OrganizationLocalSessionSyncPolicy,
} from '@kilocode/app-shared/organizations';
import {
  CUSTOM_ROUTER_MODEL_PREFIX,
  KILO_AUTO_MODEL_TIERS,
  ORG_CUSTOM_ROUTER_MODEL_PREFIX,
  RESERVED_CUSTOM_LLM_PUBLIC_ID_PREFIXES,
} from '@kilocode/app-shared/organizations/model-access';
import { REASONING_EFFORTS } from '@kilocode/app-shared/model-variants';
import {
  KiloPassOrgAgreementState,
  KiloPassOrgProcessingCondition,
  type STRIPE_SUBSCRIPTION_STATUSES,
} from '@kilocode/app-shared/commerce';
import type { EnkryptDetectorId } from '@kilocode/usage-contracts';
import * as z from 'zod';

export { KiloPassOrgAgreementState, KiloPassOrgProcessingCondition };

export {
  ENVIRONMENT_SETUP_RUN_STATUSES,
  ENVIRONMENT_SETUP_RUN_STATUS_METADATA,
  OPEN_SETUP_RUN_STATUSES,
  TERMINAL_SETUP_RUN_STATUSES,
  ABANDONABLE_SETUP_RUN_STATUSES,
  AGENT_WRITABLE_SETUP_RUN_STATUSES,
  RESUMABLE_SETUP_RUN_STATUSES,
  STALE_DRAFT_SETUP_RUN_STATUSES,
  isOpenSetupRunStatus,
  isTerminalSetupRunStatus,
  isAgentWritableSetupRunStatus,
  isResumableSetupRunStatus,
  isStaleDraftSetupRunStatus,
  type EnvironmentSetupCheck,
  type EnvironmentSetupNetworkRequest,
  type EnvironmentSetupPendingVerification,
  type EnvironmentSetupPreviousConfiguration,
  type EnvironmentSetupRunData,
  type EnvironmentSetupRunStatus,
  type EnvironmentSetupRunStatusMetadata,
  type EnvironmentSetupSecretRequest,
  type EnvironmentSetupTargetSettings,
  type EnvironmentSetupVerification,
} from './environment-setup-run-data';

export { ENKRYPT_DETECTOR_IDS } from '@kilocode/usage-contracts';
export {
  ENKRYPT_GUARDRAIL_DECISIONS,
  ENKRYPT_GUARDRAIL_DIRECTIONS,
} from '@kilocode/usage-contracts';
export type {
  EnkryptDetectorId,
  EnkryptGuardrailDecision,
  EnkryptGuardrailDirection,
} from '@kilocode/usage-contracts';

export const watchPrPolicySchema = z
  .object({
    version: z.literal(1),
    model: z.string().trim().min(1).max(200),
    profileId: z.string().uuid().nullable(),
    categories: z.object({
      reviews: z.boolean(),
      failedChecks: z.boolean(),
      baseUpdates: z.boolean(),
    }),
    branchStrategy: z.enum(['merge', 'rebase']),
    historyRewriteConsent: z.boolean(),
    maxAttemptsPerProblem: z.number().int().min(1).max(2),
    maxTotalAttempts: z.number().int().min(1).max(10),
    observationOnlyConsent: z.literal(true),
    futureEventsOnlyConsent: z.literal(true),
    noHardSpendCapConsent: z.literal(true),
  })
  .strict()
  .refine(value => value.branchStrategy !== 'rebase' || value.historyRewriteConsent, {
    message: 'Rebase requires explicit history-rewrite consent',
    path: ['historyRewriteConsent'],
  })
  .refine(value => value.maxAttemptsPerProblem <= value.maxTotalAttempts, {
    message: 'Per-problem attempts cannot exceed total attempts',
    path: ['maxAttemptsPerProblem'],
  });

export type WatchPrPolicy = z.infer<typeof watchPrPolicySchema>;
export type WatchPrStatus = 'watching' | 'paused' | 'finished';

// =============================================================================
// A. Runtime Values (used in enumCheck() or .default())
// =============================================================================

// --- KiloPass enums ---

export { KiloPassCadence, KiloPassTier } from '@kilocode/app-shared/commerce';

export enum KiloPassPaymentProvider {
  Stripe = 'stripe',
  AppStore = 'app_store',
  GooglePlay = 'google_play',
}

export enum KiloPassIssuanceSource {
  StripeInvoice = 'stripe_invoice',
  AppStoreTransaction = 'app_store_transaction',
  GooglePlayTransaction = 'google_play_transaction',
  Cron = 'cron',
}

export enum KiloPassIssuanceItemKind {
  Base = 'base',
  Bonus = 'bonus',
  PromoFirstMonth50Pct = 'promo_first_month_50pct',
  ReferralBonus = 'referral_bonus',
}

export enum KiloPassWelcomePromoPaymentFingerprintType {
  Card = 'card',
  SepaDebit = 'sepa_debit',
  UsBankAccount = 'us_bank_account',
  BacsDebit = 'bacs_debit',
  AuBecsDebit = 'au_becs_debit',
}

export enum KiloPassWelcomePromoEligibilityReason {
  FirstPaymentFingerprintClaim = 'first_payment_fingerprint_claim',
  FingerprintPreviouslyClaimed = 'fingerprint_previously_claimed',
  MissingFingerprint = 'missing_fingerprint',
  NoSupportedFingerprint = 'no_supported_fingerprint',
  NoPositiveSettlement = 'no_positive_settlement',
  SettlementUnresolved = 'settlement_unresolved',
}

export enum KiloPassAuditLogAction {
  StripeWebhookReceived = 'stripe_webhook_received',
  KiloPassInvoicePaidHandled = 'kilo_pass_invoice_paid_handled',
  StorePurchaseCompleted = 'store_purchase_completed',
  StoreNotificationReceived = 'store_notification_received',
  StoreSubscriptionRenewed = 'store_subscription_renewed',
  StoreSubscriptionCanceled = 'store_subscription_canceled',
  StoreSubscriptionExpired = 'store_subscription_expired',
  StoreSubscriptionRefunded = 'store_subscription_refunded',
  BaseCreditsIssued = 'base_credits_issued',
  BonusCreditsIssued = 'bonus_credits_issued',
  BonusCreditsSkippedIdempotent = 'bonus_credits_skipped_idempotent',
  FirstMonth50PctPromoIssued = 'first_month_50pct_promo_issued',
  YearlyMonthlyBaseCronStarted = 'yearly_monthly_base_cron_started',
  YearlyMonthlyBaseCronCompleted = 'yearly_monthly_base_cron_completed',
  IssueYearlyRemainingCredits = 'issue_yearly_remaining_credits',
  DuplicateCardSubscriptionCanceled = 'duplicate_card_subscription_canceled',

  /* Not removed because I didn't want to deal with the migration. */
  /**
   * @deprecated
   */
  YearlyMonthlyBonusCronStarted = 'yearly_monthly_bonus_cron_started',
  /**
   * @deprecated
   */
  YearlyMonthlyBonusCronCompleted = 'yearly_monthly_bonus_cron_completed',
}

export enum KiloPassAuditLogResult {
  Success = 'success',
  SkippedIdempotent = 'skipped_idempotent',
  Failed = 'failed',
}

/** Matches Stripe.SubscriptionSchedule.Status */
export enum KiloPassScheduledChangeStatus {
  NotStarted = 'not_started',
  Active = 'active',
  Completed = 'completed',
  Released = 'released',
  Canceled = 'canceled',
}

// --- Kilo Pass for Organizations enums ---

export const KiloPassOrgPurchaseChannel = {
  SelfServe: 'self_serve',
  Manual: 'manual',
} as const;

export type KiloPassOrgPurchaseChannel =
  (typeof KiloPassOrgPurchaseChannel)[keyof typeof KiloPassOrgPurchaseChannel];

export const KiloPassOrgProcessingRunState = {
  Pending: 'pending',
  Running: 'running',
  Succeeded: 'succeeded',
  Blocked: 'blocked',
  Failed: 'failed',
} as const;

export type KiloPassOrgProcessingRunState =
  (typeof KiloPassOrgProcessingRunState)[keyof typeof KiloPassOrgProcessingRunState];

export const KiloPassOrgBonusMode = {
  AfterBase: 'after_base',
  Upfront: 'upfront',
} as const;

export type KiloPassOrgBonusMode = (typeof KiloPassOrgBonusMode)[keyof typeof KiloPassOrgBonusMode];

export const KiloPassOrgIssuanceKind = {
  Regular: 'regular',
  Bridge: 'bridge',
  Supplement: 'supplement',
} as const;

export type KiloPassOrgIssuanceKind =
  (typeof KiloPassOrgIssuanceKind)[keyof typeof KiloPassOrgIssuanceKind];

// --- Feedback consts ---

export const FeedbackFor = {
  Unknown: 'unknown',
  KiloPass: 'kilopass',
  Mcp: 'mcp',
} as const;

export type FeedbackFor = (typeof FeedbackFor)[keyof typeof FeedbackFor];

export const FeedbackSource = {
  Web: 'web',
  Email: 'email',
  Mcp: 'mcp',
  Unknown: 'unknown',
} as const;

export type FeedbackSource = (typeof FeedbackSource)[keyof typeof FeedbackSource];

// --- CliSessionSharedState ---

export enum CliSessionSharedState {
  Public = 'public',
  Organization = 'organization',
}

export const WorkspaceFolderColor = {
  Default: 'default',
  Red: 'red',
  Orange: 'orange',
  Yellow: 'yellow',
  Green: 'green',
  Teal: 'teal',
  Blue: 'blue',
  Purple: 'purple',
} as const;

export type WorkspaceFolderColor = (typeof WorkspaceFolderColor)[keyof typeof WorkspaceFolderColor];

export const WorkspaceFolderKind = {
  Manual: 'manual',
  Smart: 'smart',
} as const;

export type WorkspaceFolderKind = (typeof WorkspaceFolderKind)[keyof typeof WorkspaceFolderKind];

export const SmartFolderPreset = {
  NeedsYou: 'needs_you',
  InReview: 'in_review',
  Done: 'done',
} as const;

export type SmartFolderPreset = (typeof SmartFolderPreset)[keyof typeof SmartFolderPreset];

export const WorkspaceSortMode = {
  Manual: 'manual',
  Created: 'created',
  Activity: 'activity',
} as const;

export type WorkspaceSortMode = (typeof WorkspaceSortMode)[keyof typeof WorkspaceSortMode];

export const TodoItemSessionOrigin = {
  Started: 'started',
  Linked: 'linked',
} as const;

export type TodoItemSessionOrigin =
  (typeof TodoItemSessionOrigin)[keyof typeof TodoItemSessionOrigin];

// --- SecurityAuditLogAction ---

/**
 * Actions logged in the security_audit_log table.
 *
 * Follows a consistent 3-segment `security.entity.verb` pattern.
 */
export enum SecurityAuditLogAction {
  FindingCreated = 'security.finding.created',
  FindingSeverityChanged = 'security.finding.severity_changed',
  FindingStatusChange = 'security.finding.status_change',
  FindingDismissed = 'security.finding.dismissed',
  FindingAutoDismissed = 'security.finding.auto_dismissed',
  FindingSuperseded = 'security.finding.superseded',
  FindingAnalysisStarted = 'security.finding.analysis_started',
  FindingAnalysisCompleted = 'security.finding.analysis_completed',
  FindingAnalysisFailed = 'security.finding.analysis_failed',
  RemediationQueued = 'security.remediation.queued',
  RemediationStarted = 'security.remediation.started',
  RemediationPrOpened = 'security.remediation.pr_opened',
  RemediationFailed = 'security.remediation.failed',
  RemediationBlocked = 'security.remediation.blocked',
  RemediationNoChangesNeeded = 'security.remediation.no_changes_needed',
  RemediationCancelled = 'security.remediation.cancelled',
  RemediationRetried = 'security.remediation.retried',
  FindingDeleted = 'security.finding.deleted',
  ConfigEnabled = 'security.config.enabled',
  ConfigDisabled = 'security.config.disabled',
  ConfigUpdated = 'security.config.updated',
  SyncTriggered = 'security.sync.triggered',
  SyncCompleted = 'security.sync.completed',
  AuditLogExported = 'security.audit_log.exported',
  AuditReportGenerated = 'security.audit_report.generated',
}

export enum SecurityFindingAuditSourceContext {
  SecuritySync = 'security_sync',
  Web = 'web',
  AnalysisWorker = 'analysis_worker',
  RemediationCallback = 'remediation_callback',
  RolloutBaseline = 'rollout_baseline',
}

export enum SecurityAuditLogActorType {
  CustomerUser = 'customer_user',
  KiloAdmin = 'kilo_admin',
  System = 'system',
}

// --- KiloClaw enums ---

export const KiloClawPlan = {
  Trial: 'trial',
  Commit: 'commit',
  Standard: 'standard',
} as const;

export type KiloClawPlan = (typeof KiloClawPlan)[keyof typeof KiloClawPlan];

export const KiloClawScheduledPlan = {
  Commit: 'commit',
  Standard: 'standard',
} as const;

export type KiloClawScheduledPlan =
  (typeof KiloClawScheduledPlan)[keyof typeof KiloClawScheduledPlan];

export const KiloClawScheduledBy = {
  Auto: 'auto',
  User: 'user',
} as const;

export type KiloClawScheduledBy = (typeof KiloClawScheduledBy)[keyof typeof KiloClawScheduledBy];

export const KiloClawProvider = {
  Fly: 'fly',
  DockerLocal: 'docker-local',
  Northflank: 'northflank',
} as const;

export type KiloClawProvider = (typeof KiloClawProvider)[keyof typeof KiloClawProvider];

export const KiloClawSubscriptionStatus = {
  Trialing: 'trialing',
  Active: 'active',
  PastDue: 'past_due',
  Canceled: 'canceled',
  Unpaid: 'unpaid',
} as const;

export type KiloClawSubscriptionStatus =
  (typeof KiloClawSubscriptionStatus)[keyof typeof KiloClawSubscriptionStatus];

export const KiloClawPaymentSource = {
  Stripe: 'stripe',
  Credits: 'credits',
} as const;

export type KiloClawPaymentSource =
  (typeof KiloClawPaymentSource)[keyof typeof KiloClawPaymentSource];

export const KiloClawSubscriptionAccessOrigin = {
  Earlybird: 'earlybird',
} as const;

export type KiloClawSubscriptionAccessOrigin =
  (typeof KiloClawSubscriptionAccessOrigin)[keyof typeof KiloClawSubscriptionAccessOrigin];

export const KiloClawSubscriptionChangeActorType = {
  User: 'user',
  System: 'system',
} as const;

export type KiloClawSubscriptionChangeActorType =
  (typeof KiloClawSubscriptionChangeActorType)[keyof typeof KiloClawSubscriptionChangeActorType];

export const KiloClawTerminalRenewalFailureStatus = {
  Unresolved: 'unresolved',
  Resolved: 'resolved',
  Waived: 'waived',
  Superseded: 'superseded',
} as const;

export type KiloClawTerminalRenewalFailureStatus =
  (typeof KiloClawTerminalRenewalFailureStatus)[keyof typeof KiloClawTerminalRenewalFailureStatus];

// System failure codes for credit-renewal terminal failures. These are
// recorded only after automatic retry is exhausted for a particular
// (subscription, renewal_boundary). Expected business outcomes
// (e.g. insufficient credits past-due, cancel-at-period-end, stale skip)
// MUST NOT be recorded as terminal failures and so are not part of this set.
export const KiloClawTerminalRenewalFailureCode = {
  CreditBalanceReadFailed: 'credit_balance_read_failed',
  RenewalTransactionFailed: 'renewal_transaction_failed',
  AutoTopUpMarkerWriteFailed: 'auto_top_up_marker_write_failed',
  WorkerTimeout: 'worker_timeout',
  PoisonPayload: 'poison_payload',
  QueueDeliveryExhausted: 'queue_delivery_exhausted',
} as const;

export type KiloClawTerminalRenewalFailureCode =
  (typeof KiloClawTerminalRenewalFailureCode)[keyof typeof KiloClawTerminalRenewalFailureCode];

export const KiloClawTerminalRenewalFailureResolutionActorType = {
  Operator: 'operator',
  System: 'system',
} as const;

export type KiloClawTerminalRenewalFailureResolutionActorType =
  (typeof KiloClawTerminalRenewalFailureResolutionActorType)[keyof typeof KiloClawTerminalRenewalFailureResolutionActorType];

export const KiloClawSubscriptionChangeAction = {
  Created: 'created',
  StatusChanged: 'status_changed',
  PlanSwitched: 'plan_switched',
  PeriodAdvanced: 'period_advanced',
  Canceled: 'canceled',
  Reactivated: 'reactivated',
  Suspended: 'suspended',
  DestructionScheduled: 'destruction_scheduled',
  Reassigned: 'reassigned',
  Backfilled: 'backfilled',
  PaymentSourceChanged: 'payment_source_changed',
  ScheduleChanged: 'schedule_changed',
  AdminOverride: 'admin_override',
} as const;

export type KiloClawSubscriptionChangeAction =
  (typeof KiloClawSubscriptionChangeAction)[keyof typeof KiloClawSubscriptionChangeAction];

export const StripeEarlyFraudWarningOwnerClassification = {
  Personal: 'personal',
  Organization: 'organization',
  Ambiguous: 'ambiguous',
  Unmatched: 'unmatched',
} as const;

export type StripeEarlyFraudWarningOwnerClassification =
  (typeof StripeEarlyFraudWarningOwnerClassification)[keyof typeof StripeEarlyFraudWarningOwnerClassification];

export const StripeEarlyFraudWarningCaseStatus = {
  Queued: 'queued',
  Contained: 'contained',
  Processing: 'processing',
  Completed: 'completed',
  ReviewRequired: 'review_required',
  Failed: 'failed',
  Remediated: 'remediated',
  Dismissed: 'dismissed',
} as const;

export type StripeEarlyFraudWarningCaseStatus =
  (typeof StripeEarlyFraudWarningCaseStatus)[keyof typeof StripeEarlyFraudWarningCaseStatus];

export const StripeEarlyFraudWarningActionType = {
  Containment: 'containment',
  Refund: 'refund',
  PaymentValueClawback: 'payment_value_clawback',
  SubscriptionTermination: 'subscription_termination',
  AccessTermination: 'access_termination',
  KiloClawSuspension: 'kiloclaw_suspension',
  AffiliatePayoutReversal: 'affiliate_payout_reversal',
  ReferralRewardReversal: 'referral_reward_reversal',
  UserNotice: 'user_notice',
} as const;

export type StripeEarlyFraudWarningActionType =
  (typeof StripeEarlyFraudWarningActionType)[keyof typeof StripeEarlyFraudWarningActionType];

export const StripeEarlyFraudWarningActionStatus = {
  Queued: 'queued',
  Processing: 'processing',
  Completed: 'completed',
  Failed: 'failed',
  ReviewRequired: 'review_required',
  Dismissed: 'dismissed',
} as const;

export type StripeEarlyFraudWarningActionStatus =
  (typeof StripeEarlyFraudWarningActionStatus)[keyof typeof StripeEarlyFraudWarningActionStatus];

export const StripeDisputeOwnerClassification = {
  Personal: 'personal',
  Organization: 'organization',
  Ambiguous: 'ambiguous',
  Unmatched: 'unmatched',
} as const;

export type StripeDisputeOwnerClassification =
  (typeof StripeDisputeOwnerClassification)[keyof typeof StripeDisputeOwnerClassification];

export const StripeDisputeCaseStatus = {
  NeedsAction: 'needs_action',
  Processing: 'processing',
  Accepted: 'accepted',
  AcceptanceFailed: 'acceptance_failed',
  EnforcementFailed: 'enforcement_failed',
  ReviewRequired: 'review_required',
  Closed: 'closed',
} as const;

export type StripeDisputeCaseStatus =
  (typeof StripeDisputeCaseStatus)[keyof typeof StripeDisputeCaseStatus];

export const StripeDisputeActionType = {
  StripeAcceptance: 'stripe_acceptance',
  UserBlock: 'user_block',
  AutoTopUpDisable: 'auto_top_up_disable',
  CreditBalanceReset: 'credit_balance_reset',
  SubscriptionCancellation: 'subscription_cancellation',
  AccessTermination: 'access_termination',
  KiloClawSuspension: 'kiloclaw_suspension',
} as const;

export type StripeDisputeActionType =
  (typeof StripeDisputeActionType)[keyof typeof StripeDisputeActionType];

export const StripeDisputeActionStatus = {
  Queued: 'queued',
  Processing: 'processing',
  Completed: 'completed',
  Failed: 'failed',
  Skipped: 'skipped',
} as const;

export type StripeDisputeActionStatus =
  (typeof StripeDisputeActionStatus)[keyof typeof StripeDisputeActionStatus];

export const AffiliateProvider = {
  Impact: 'impact',
} as const;

export type AffiliateProvider = (typeof AffiliateProvider)[keyof typeof AffiliateProvider];

export const AffiliateEventType = {
  Signup: 'signup',
  TrialStart: 'trial_start',
  TrialEnd: 'trial_end',
  Sale: 'sale',
  SaleReversal: 'sale_reversal',
} as const;

export type AffiliateEventType = (typeof AffiliateEventType)[keyof typeof AffiliateEventType];

export const AffiliateEventDeliveryState = {
  Queued: 'queued',
  Blocked: 'blocked',
  Sending: 'sending',
  Delivered: 'delivered',
  Failed: 'failed',
} as const;

export type AffiliateEventDeliveryState =
  (typeof AffiliateEventDeliveryState)[keyof typeof AffiliateEventDeliveryState];

export const UserDeletionRequestStatus = {
  Pending: 'pending',
  InProgress: 'in_progress',
  Finalizing: 'finalizing',
  Completed: 'completed',
  Cancelled: 'cancelled',
} as const;

export type UserDeletionRequestStatus =
  (typeof UserDeletionRequestStatus)[keyof typeof UserDeletionRequestStatus];

export const UserDeletionStepStatus = {
  Pending: 'pending',
  Running: 'running',
  RetryWait: 'retry_wait',
  NeedsAttention: 'needs_attention',
  ManualActionRequired: 'manual_action_required',
  Succeeded: 'succeeded',
  NotApplicable: 'not_applicable',
  ManuallyVerified: 'manually_verified',
} as const;

export type UserDeletionStepStatus =
  (typeof UserDeletionStepStatus)[keyof typeof UserDeletionStepStatus];

export const UserDeletionStepKey = {
  KiloclawDestroy: 'kiloclaw_destroy',
  Customerio: 'customerio',
  CliV1Blobs: 'cli_v1_blobs',
  CliV2Sessions: 'cli_v2_sessions',
  UsagePromptPrefixes: 'usage_prompt_prefixes',
  Posthog: 'posthog',
  Substack: 'substack',
  Iterable: 'iterable',
  Anonymize: 'anonymize',
  PylonReply: 'pylon_reply',
  PylonFinalize: 'pylon_finalize',
  CompletionEmail: 'completion_email',
  PylonContact: 'pylon_contact',
  CsaSupportDb: 'csa_support_db',
} as const;

export type UserDeletionStepKey = (typeof UserDeletionStepKey)[keyof typeof UserDeletionStepKey];

export const UserDeletionCloudSubjectResolution = {
  CurrentUser: 'current_user',
  AuthoritativeAbsence: 'authoritative_absence',
  PriorQueueCleanup: 'prior_queue_cleanup',
  LegacyIdentityUnresolved: 'legacy_identity_unresolved',
  Unresolved: 'unresolved',
} as const;

export type UserDeletionCloudSubjectResolution =
  (typeof UserDeletionCloudSubjectResolution)[keyof typeof UserDeletionCloudSubjectResolution];

export const UserDeletionAuditEventType = {
  RequestCreated: 'request_created',
  IntakeRefused: 'intake_refused',
  AccessDisabled: 'access_disabled',
  AccessAbsent: 'access_absent',
  PreflightDisposition: 'preflight_disposition',
  TaskDisposition: 'task_disposition',
  ManualRetry: 'manual_retry',
  ManualAction: 'manual_action',
  Anonymized: 'anonymized',
  ReadyForCustomerReply: 'deletion_ready_for_customer_reply',
  Cancelled: 'cancelled',
  Completed: 'completed',
} as const;

export type UserDeletionAuditEventType =
  (typeof UserDeletionAuditEventType)[keyof typeof UserDeletionAuditEventType];

export const UserDeletionProviderScope = {
  Kiloclaw: 'kiloclaw',
  Customerio: 'customerio',
  CloudStorage: 'cloud_storage',
  SessionIngest: 'session_ingest',
  Posthog: 'posthog',
  Substack: 'substack',
  Pylon: 'pylon',
  Csa: 'csa',
} as const;

export type UserDeletionProviderScope =
  (typeof UserDeletionProviderScope)[keyof typeof UserDeletionProviderScope];

export const UserDeletionPylonReplyState = {
  Posting: 'posting',
  Ambiguous: 'ambiguous',
  Posted: 'posted',
} as const;

export type UserDeletionPylonReplyState =
  (typeof UserDeletionPylonReplyState)[keyof typeof UserDeletionPylonReplyState];

export const UserDeletionCompletionEmailState = {
  NotSent: 'not_sent',
  Sending: 'sending',
  Sent: 'sent',
  Ambiguous: 'ambiguous',
} as const;

export type UserDeletionCompletionEmailState =
  (typeof UserDeletionCompletionEmailState)[keyof typeof UserDeletionCompletionEmailState];

export type UserDeletionTaskProgress = {
  processed_count?: number;
  scanned_count?: number;
  page_offset?: number;
  cursor?: string;
  clean_pass?: boolean;
  encrypted_resource_ids?: string;
  provider_ref?: string;
  checkpoint_at?: string;
  reply_state?: UserDeletionPylonReplyState;
  reply_message_id?: string;
  completion_email_state?: UserDeletionCompletionEmailState;
  close_confirmed?: boolean;
  verify_attempt_count?: number;
};

export type UserDeletionManualEvidence = {
  reason: string;
  evidence: string;
  actor_kilo_user_id: string;
  recorded_at: string;
};

export type UserDeletionAuditDetails = {
  code?: string;
  catalog_version?: number;
  step_key?: string;
  disposition?: string;
};

export type UserDeletionActivityDetails = {
  duration_ms?: number;
  processed_count?: number;
  scanned_count?: number;
  http_status_class?: string;
  retry_at?: string;
  error_code?: string;
  resource_hmac?: string;
};

export const ImpactReferralProduct = {
  KiloClaw: 'kiloclaw',
  KiloPass: 'kilo_pass',
} as const;

export type ImpactReferralProduct =
  (typeof ImpactReferralProduct)[keyof typeof ImpactReferralProduct];

export const ImpactAdvocateProgramKey = {
  KiloClaw: 'kiloclaw',
  KiloPass: 'kilo_pass',
} as const;

export type ImpactAdvocateProgramKey =
  (typeof ImpactAdvocateProgramKey)[keyof typeof ImpactAdvocateProgramKey];

export type ImpactAdvocateScope = {
  product?: ImpactReferralProduct | null;
  programKey?: ImpactAdvocateProgramKey | null;
};

/**
 * Exhaustive product-to-program translation. The Record annotation makes adding
 * a new product without its program key a compile-time error.
 */
export const IMPACT_ADVOCATE_PROGRAM_KEY_BY_PRODUCT: Record<
  ImpactReferralProduct,
  ImpactAdvocateProgramKey
> = {
  [ImpactReferralProduct.KiloClaw]: ImpactAdvocateProgramKey.KiloClaw,
  [ImpactReferralProduct.KiloPass]: ImpactAdvocateProgramKey.KiloPass,
};

/** Exhaustive program-key-to-product translation, the inverse of the map above. */
export const IMPACT_REFERRAL_PRODUCT_BY_PROGRAM_KEY: Record<
  ImpactAdvocateProgramKey,
  ImpactReferralProduct
> = {
  [ImpactAdvocateProgramKey.KiloClaw]: ImpactReferralProduct.KiloClaw,
  [ImpactAdvocateProgramKey.KiloPass]: ImpactReferralProduct.KiloPass,
};

export function getImpactAdvocateProgramKeyForProduct(
  product: ImpactReferralProduct
): ImpactAdvocateProgramKey {
  return IMPACT_ADVOCATE_PROGRAM_KEY_BY_PRODUCT[product];
}

export function getImpactReferralProductForProgramKey(
  programKey: ImpactAdvocateProgramKey
): ImpactReferralProduct {
  return IMPACT_REFERRAL_PRODUCT_BY_PROGRAM_KEY[programKey];
}

/**
 * Resolves the advocate program for a scope: an explicit program key wins,
 * then an explicit product's mapping, and Kilo Pass is the default because it
 * is the only live Advocate program.
 */
export function resolveImpactAdvocateProgramKey(
  scope?: ImpactAdvocateScope | null
): ImpactAdvocateProgramKey {
  if (scope?.programKey) return scope.programKey;
  if (scope?.product) return getImpactAdvocateProgramKeyForProduct(scope.product);
  return ImpactAdvocateProgramKey.KiloPass;
}

/**
 * Resolves the referral product for a scope: an explicit product wins, then
 * the product mapped from the resolved program key (defaulting to Kilo Pass).
 */
export function resolveImpactReferralProduct(
  scope?: ImpactAdvocateScope | null
): ImpactReferralProduct {
  if (scope?.product) return scope.product;
  return getImpactReferralProductForProgramKey(resolveImpactAdvocateProgramKey(scope));
}

export const ImpactAttributionTouchType = {
  Affiliate: 'affiliate',
  Referral: 'referral',
} as const;

export type ImpactAttributionTouchType =
  (typeof ImpactAttributionTouchType)[keyof typeof ImpactAttributionTouchType];

export const ImpactAttributionTouchProvider = {
  ImpactPerformance: 'impact_performance',
  ImpactAdvocate: 'impact_advocate',
} as const;

export type ImpactAttributionTouchProvider =
  (typeof ImpactAttributionTouchProvider)[keyof typeof ImpactAttributionTouchProvider];

export const ImpactAdvocateRegistrationState = {
  Pending: 'pending',
  Retrying: 'retrying',
  Registered: 'registered',
  Failed: 'failed',
} as const;

export type ImpactAdvocateRegistrationState =
  (typeof ImpactAdvocateRegistrationState)[keyof typeof ImpactAdvocateRegistrationState];

export const ImpactAdvocateAttemptDeliveryState = {
  Queued: 'queued',
  Sending: 'sending',
  Succeeded: 'succeeded',
  Failed: 'failed',
} as const;

export type ImpactAdvocateAttemptDeliveryState =
  (typeof ImpactAdvocateAttemptDeliveryState)[keyof typeof ImpactAdvocateAttemptDeliveryState];

export const ImpactReferralBeneficiaryRole = {
  Referrer: 'referrer',
  Referee: 'referee',
} as const;

export type ImpactReferralBeneficiaryRole =
  (typeof ImpactReferralBeneficiaryRole)[keyof typeof ImpactReferralBeneficiaryRole];

export const ImpactReferralWinningTouchType = {
  Referral: 'referral',
  Affiliate: 'affiliate',
  None: 'none',
} as const;

export type ImpactReferralWinningTouchType =
  (typeof ImpactReferralWinningTouchType)[keyof typeof ImpactReferralWinningTouchType];

export const ImpactReferralDecisionOutcome = {
  Granted: 'granted',
  CapLimited: 'cap_limited',
  Disqualified: 'disqualified',
} as const;

export type ImpactReferralDecisionOutcome =
  (typeof ImpactReferralDecisionOutcome)[keyof typeof ImpactReferralDecisionOutcome];

export const ImpactReferralRewardStatus = {
  Pending: 'pending',
  Earned: 'earned',
  Applied: 'applied',
  Reversed: 'reversed',
  Expired: 'expired',
  Canceled: 'canceled',
  ReviewRequired: 'review_required',
} as const;

export type ImpactReferralRewardStatus =
  (typeof ImpactReferralRewardStatus)[keyof typeof ImpactReferralRewardStatus];

export const ImpactReferralRewardKind = {
  KiloClawFreeMonth: 'kiloclaw_free_month',
  KiloPassBonus: 'kilo_pass_bonus',
} as const;

export type ImpactReferralRewardKind =
  (typeof ImpactReferralRewardKind)[keyof typeof ImpactReferralRewardKind];

export const ImpactReferralPaymentProvider = {
  Stripe: 'stripe',
  Credits: 'credits',
  AppStore: 'app_store',
  GooglePlay: 'google_play',
} as const;

export type ImpactReferralPaymentProvider =
  (typeof ImpactReferralPaymentProvider)[keyof typeof ImpactReferralPaymentProvider];

export const KiloClawReferralBeneficiaryRole = ImpactReferralBeneficiaryRole;
export type KiloClawReferralBeneficiaryRole = ImpactReferralBeneficiaryRole;

export const KiloClawReferralWinningTouchType = ImpactReferralWinningTouchType;
export type KiloClawReferralWinningTouchType = ImpactReferralWinningTouchType;

export const KiloClawReferralDecisionOutcome = ImpactReferralDecisionOutcome;
export type KiloClawReferralDecisionOutcome = ImpactReferralDecisionOutcome;

export const KiloClawReferralRewardStatus = ImpactReferralRewardStatus;
export type KiloClawReferralRewardStatus = ImpactReferralRewardStatus;

export const ImpactConversionReportState = {
  Queued: 'queued',
  Retrying: 'retrying',
  Delivered: 'delivered',
  Failed: 'failed',
} as const;

export type ImpactConversionReportState =
  (typeof ImpactConversionReportState)[keyof typeof ImpactConversionReportState];

export const ImpactAdvocateRewardRedemptionState = {
  Queued: 'queued',
  Retrying: 'retrying',
  Redeemed: 'redeemed',
  Failed: 'failed',
} as const;

export type ImpactAdvocateRewardRedemptionState =
  (typeof ImpactAdvocateRewardRedemptionState)[keyof typeof ImpactAdvocateRewardRedemptionState];

// --- Claude billing connections ---

/**
 * - `pending`: the owner's Anthropic user profile exists; no approval completed yet.
 * - `connected`: Anthropic issued a connection; Claude requests bill the customer.
 * - `billing_unavailable`: Anthropic answered `user_profile_not_billable` or
 *   `user_profile_billing_not_authorized`; requests fail without an upstream
 *   call until an admin reconnects or removes it.
 * - `removed`: removed in Kilo; the profile is kept so a reconnect reuses it.
 */
export const ClaudeBillingConnectionStatus = {
  Pending: 'pending',
  Connected: 'connected',
  BillingUnavailable: 'billing_unavailable',
  Removed: 'removed',
} as const;

export type ClaudeBillingConnectionStatus =
  (typeof ClaudeBillingConnectionStatus)[keyof typeof ClaudeBillingConnectionStatus];

/**
 * Why the daily cleanup deleted an Anthropic user profile:
 * - `unlinked`: no user or live organization references the profile.
 * - `user_blocked`: only users blocked for at least 30 days reference it.
 */
export const AnthropicUserProfileDeletionReason = {
  Unlinked: 'unlinked',
  UserBlocked: 'user_blocked',
} as const;

export type AnthropicUserProfileDeletionReason =
  (typeof AnthropicUserProfileDeletionReason)[keyof typeof AnthropicUserProfileDeletionReason];

// --- Coding Plan enums ---

export const BYOKManagementSource = {
  User: 'user',
  CodingPlan: 'coding_plan',
} as const;

export type BYOKManagementSource = (typeof BYOKManagementSource)[keyof typeof BYOKManagementSource];

export const CodingPlanCredentialStatus = {
  Available: 'available',
  Assigned: 'assigned',
  RevocationPending: 'revocation_pending',
  Revoked: 'revoked',
  RevocationFailed: 'revocation_failed',
} as const;

export type CodingPlanCredentialStatus =
  (typeof CodingPlanCredentialStatus)[keyof typeof CodingPlanCredentialStatus];

export const CodingPlanSubscriptionStatus = {
  Active: 'active',
  PastDue: 'past_due',
  Canceled: 'canceled',
} as const;

export type CodingPlanSubscriptionStatus =
  (typeof CodingPlanSubscriptionStatus)[keyof typeof CodingPlanSubscriptionStatus];

export const CodingPlanTermKind = {
  Activation: 'activation',
  Extension: 'extension',
  Renewal: 'renewal',
} as const;

export type CodingPlanTermKind = (typeof CodingPlanTermKind)[keyof typeof CodingPlanTermKind];

// NOTE: Do not change these action names. Use present tense for consistency.
export const KiloClawAdminAuditAction = z.enum([
  'kiloclaw.volume.extend',
  'kiloclaw.volume.reassociate',
  'kiloclaw.snapshot.restore',
  'kiloclaw.recovery.cleanup_retained_volume',
  'kiloclaw.subscription.update_trial_end',
  'kiloclaw.subscription.reset_trial',
  'kiloclaw.machine.start',
  'kiloclaw.machine.stop',
  'kiloclaw.instance.destroy',
  'kiloclaw.gateway.start',
  'kiloclaw.gateway.stop',
  'kiloclaw.gateway.restart',
  'kiloclaw.config.restore',
  'kiloclaw.doctor.run',
  'kiloclaw.inbound_email.cycle',
  'kiloclaw.inbound_email.update_enabled',
  'kiloclaw.machine.destroy_fly',
  'kiloclaw.machine.resize',
  'kiloclaw.admin_size_override.set',
  'kiloclaw.admin_size_override.clear',
  'kiloclaw.subscription.bulk_trial_grant',
  'kiloclaw.subscription.admin_cancel',
  'kiloclaw.cli_run.start',
  'kiloclaw.cli_run.cancel',
  'kiloclaw.orphan.destroy',
  'kiloclaw.orphan_volume.destroy',
  'kiloclaw.instances.bulk_change_version',
  'kiloclaw.scheduled_action.created',
  'kiloclaw.fleet_upgrade.created',
  'kiloclaw.scheduled_action.cancelled',
  'kiloclaw.provision_reservation.release',
]);

export type KiloClawAdminAuditAction = z.infer<typeof KiloClawAdminAuditAction>;

// Platform admin actions recorded in admin_action_audit_logs. Stored as plain
// text without a DB check constraint, so adding a value needs no migration.
// Do not rename existing values; rows keep the name they were written with.
export const AdminActionAuditAction = z.enum([
  'user.api_key.reset',
  'user.browser_sessions.revoke',
  'user.login.reset_to_magic_link',
  'user.email.release',
  'user.personal_account.set_disabled',
  'user.unblock',
  'organization.create',
  'organization.delete',
  'organization.parent.set',
  'organization.created_by.set',
  'organization.free_trial_end.set',
  'organization.trial_messaging.set',
  'organization.kilo_encrypt.set',
  'organization.github_egress.set',
  'organization.sso.config.create',
  'organization.sso.config.delete',
  'organization.sso.admin_portal_link.generate',
  'organization.sso.sign_in_methods_policy.set',
  'organization.directory.bind',
  'organization.directory.unbind',
  'internal_bot_user.create',
  'service_account.create',
  'service_account.update',
  'service_account.set_status',
  'service_account.delete',
  'internal_bot_user.ensure_ci_bot',
  'internal_bot_user.provision_ci_bots',
  'internal_bot_user.ensure_internal_bot',
  'internal_bot_user.remove',
  'sales_demo.create',
  'sales_demo.reset',
  'oss_sponsorship.enroll',
  'email_test.send',
  'user.credit.grant',
  'user.credit.debit',
  'user.gdpr_removal.enqueue',
  'user.balance_cache.refresh',
  'user.dev_usage_record.insert',
  'user.bulk_block',
  'user.domain_block',
  'user.blocked_at.backfill',
  'user.uts_account.import',
  'user.uts_account.retire',
  'user.uts_account.recovery_clear',
  'uts.signing_key.revoke',
  'user.api_token_pepper.backfill',
  'organization.credit_expiration.force_check',
  'organization.dev_credits.consume',
  'backfill.block_blacklisted_domains.run',
  'backfill.blocked_at.run',
  'backfill.blocked_user_pepper.run',
  'backfill.email_domain.run',
  'backfill.normalized_email.run',
  'backfill.safety_identifiers.run',
  'auto_routing.benchmark_config.update',
  'auto_routing.benchmark_scheduler_config.update',
  'auto_routing.classifier_model.set',
  'auto_routing.benchmark_run.start',
  'auto_routing.benchmark_run.cancel',
  'auto_routing.paid_benchmark_request.pause',
  'auto_routing.benchmark_registry.requeue',
  'auto_routing.benchmark_registry.readmit',
  'organization.mcp_connections.report',
  'organization.auto_routing_mode.set',
  'organization.custom_router.create',
  'organization.custom_router.update',
  'organization.custom_router.delete',
  'organization.custom_router.client_entry.register',
  'organization.custom_router.client_entry.remove',
  'organization.github.connect',
  'organization.google.connect',
  'organization.google.disconnect',
  'organization.discord.connect',
  'organization.dolthub.connect',
  'organization.gitlab.connect',
  'organization.linear.connect',
  'organization.slack.connect',
  'organization.topup_checkout.create',
  'organization.kiloclaw_workspace.export',
  'organization.cloud_agent_session.stream_ticket',
  'admin.platform_access.set',
  'admin.permissions.set',
  'admin.step_up.verified',
  'admin.passkey.enrolled',
  'admin.sign_in_method.link',
  'admin.sign_in_method.unlink',
  'cloud_agent_session.messages.view',
  'cloud_agent_session.api_history.view',
  'webhook_trigger.request_logs.view',
  'request_logging_opt_in.create',
  'request_logging_opt_in.delete',
  'api_request_log.download',
  'provider_metadata.download',
  'org_usage.export',
  'organization.member.invite',
  'organization.member.role.update',
  'organization.member.remove',
  'organization.child_memberships.set',
  'organization.token.mint',
  'organization.gitlab_webhook_secret.rotate',
  'organization.bitbucket.update',
  'organization.webhook_session.share',
  'credit_campaign.create',
  'credit_campaign.update',
  'credit_campaign.set_active',
  'support_access.request',
  'support_access.approve',
  'support_access.deny',
  'support_access.cancel',
  'support_access.revoke',
  'support_access.emergency_issue',
  'support_access.review',
  'service_fee.rollback_refund',
  'service_fee.rollback_reconcile',
  'kilo_pass.cancel_refund',
  'kilo_pass.bonus.check',
  'user.block',
  'user.note.add',
  'user.note.delete',
  'user.balance.recompute',
  'user.enrichment_data.upsert',
  'github.installation.uninstall',
  'model_stats.create',
  'model_stats.update',
  'model_stats.sync.trigger',
  'model_stats.cache.bust',
  'providers.sync.trigger',
  'providers.direct_byok_sync.trigger',
  'providers.metadata_cache.refresh',
  'providers.stale_alert.test_post',
  'credits.bulk_grant',
  'stripe_dispute.accept',
  'user_deletion.request.create',
  'user_deletion.request.cancel',
  'user_deletion.task.retry',
  'user_deletion.task.bulk_retry',
  'user_deletion.task.verify',
  'user_deletion.preflight.retry',
  'user_deletion.substack_credential.test',
  'user_deletion.substack_credential.replace',
  'user_deletion.substack_credential.delete',
  'user_data_export.redispatch',
  'user_data_export.cancel_and_purge',
  'user_data_export.cancel_and_retry',
  'kiloclaw.inbound_email.cycle',
  'kiloclaw.inbound_email.update_enabled',
  'kiloclaw.provision_reservation.release',
  'kiloclaw.gateway.start',
  'kiloclaw.gateway.stop',
  'kiloclaw.gateway.restart',
  'kiloclaw.doctor.run',
  'kiloclaw.doctor.start',
  'kiloclaw.doctor.cancel',
  'kiloclaw.cli_run.start',
  'kiloclaw.cli_run.cancel',
  'kiloclaw.config.restore',
  'kiloclaw.file.write',
  'kiloclaw.machine.start',
  'kiloclaw.machine.stop',
  'kiloclaw.machine.restart',
  'kiloclaw.machine.resize',
  'kiloclaw.machine.destroy_fly',
  'kiloclaw.recovery.retry',
  'kiloclaw.recovery.cleanup_retained_volume',
  'kiloclaw.instances.bulk_change_version',
  'kiloclaw.scheduled_action.create',
  'kiloclaw.scheduled_action.cancel',
  'kiloclaw.scheduled_action.cancel_target',
  'kiloclaw.scheduled_action.run_notice_sweep',
  'kiloclaw.fleet_upgrade.create',
  'kiloclaw.volume.extend',
  'kiloclaw.volume.reassociate',
  'kiloclaw.instance.destroy',
  'kiloclaw.admin_size_override.set',
  'kiloclaw.admin_size_override.clear',
  'kiloclaw.snapshot.restore',
  'kiloclaw.orphan.destroy',
  'kiloclaw.orphan_volume.destroy',
  'kiloclaw.early_access.set',
  'kiloclaw.version.status.set',
  'kiloclaw.version.bulk_disable',
  'kiloclaw.version.rollout.set',
  'kiloclaw.version.mark_latest',
  'kiloclaw.version.pin',
  'kiloclaw.version.unpin',
  'kiloclaw.version.catalog_sync',
  'kiloclaw.region.set',
  'kiloclaw.provider.set',
  'kiloclaw.subscription.update_trial_end',
  'kiloclaw.subscription.admin_cancel',
  'kiloclaw.subscription.credit_renewal.stop',
  'kiloclaw.subscription.stripe_renewal.preview',
  'kiloclaw.subscription.stripe_renewal.stop',
  'kiloclaw.subscription.stripe_renewal.retry',
  'kiloclaw.subscription.bulk_trial_grant',
  'organization.plan.set',
  'organization.seats_required.set',
  'organization.credit.grant',
  'organization.credit.nullify',
  'organization.service_fee_exemption.set',
  'organization.kilo_pass.payment_review_clear',
  'organization.member.admin_add',
  'organization.sso.domain.set',
  'organization.sso.domain.clear',
  'organization.sso.domain.add',
  'organization.sso.domain.remove',
  'maintenance.create',
  'maintenance.cancel',
  'coding_plan.inventory.upload_keys',
  'coding_plan.inventory.reduce',
  'coding_plan.inventory.replace_credential',
  'coding_plan.subscription.terminate',
  'coding_plan.subscription.cancel',
  'coding_plan.subscription.extend',
  'coding_plan.subscription.reassign_credential',
  'coding_plan.revocation.complete',
  'coding_plan.revocation.replace_credential',
  'coding_plan.revocation.fail',
  'coding_plan.revocation.requeue',
  'ai_attribution.attribution.delete',
  'alerting.config.update',
  'alerting.config.delete',
  'alerting.ttfb_config.update',
  'alerting.ttfb_config.delete',
  'auto_free_config.set',
  'blacklist_domains.set',
  'chatgpt.reservation.release',
  'claude_billing.connection.unlink',
  'cloud_billing_sku.create',
  'cloud_billing_sku.disable',
  'contributor_champion.sync',
  'contributor_champion.tier.select',
  'contributor_champion.enroll',
  'contributor_champion.tier.upgrade',
  'contributor_champion.manual_enroll',
  'custom_llm.model.upsert',
  'custom_llm.model.copy',
  'custom_llm.model.set_enabled',
  'custom_llm.model.delete',
  'custom_pricing.set',
  'gateway_config.set',
  'gateway_config.organization_features.set',
  'gateway_config.anthropic_user_profiles.set',
  'gateway_config.enkrypt_limits.set',
  'usage_backfill.set_enabled',
  'usage_backfill.set_pacing',
  'gateway_model_lists.set',
  'preferred_provider_order.set',
  'byok_only_providers.set',
  'model_eval.promotions.sync',
  'model_eval.promotion.repull',
  'security_advisor.check.upsert',
  'security_advisor.check.delete',
  'security_advisor.kiloclaw_coverage.upsert',
  'security_advisor.kiloclaw_coverage.delete',
  'security_advisor.content.upsert',
  'security_advisor.content.delete',
  'organization.bitbucket.code_review.trigger',
  'code_index.delete',
  'code_index.delete_before_date',
  'organization.elevated_write',
  'organization.owner_authority.elevate',
  'github_app.pending_installation.cancel',
  'kiloclaw.cli_run.output.view',
  'kiloclaw.file_tree.view',
  'kiloclaw.file.view',
  'user.stytch_fingerprints.view',
  'user.invoices.view',
  'code_review.export_data.view',
  'user_deletion.substack_credential.view',
  'secret_change.requested',
  'secret_change.approved',
  'secret_change.rejected',
  'secret_change.executed',
  'secret_crud.dev_write',
  'secret_crud.dev_delete',
  'secret_crud.dev_reveal',
  'internal_read_proxy.token.minted',
  'internal_read_proxy.token.revoked',
  'internal_read_proxy.subject.revoked',
  'bot_requests.list.view',
  'bot_requests.detail.view',
  'slack_bot.stats.view',
]);

export type AdminActionAuditAction = z.infer<typeof AdminActionAuditAction>;

export const AdminActionAuditTargetType = z.enum([
  'user',
  'organization',
  'kiloclaw_instance',
  'stripe_dispute',
  'credit_campaign',
  'coding_plan',
  'model',
  'other',
]);

export type AdminActionAuditTargetType = z.infer<typeof AdminActionAuditTargetType>;

// Outcome of an audited admin action. Stored as plain text without a DB check,
// like the action.
export const AdminActionAuditOutcome = z.enum(['success', 'failure']);

export type AdminActionAuditOutcome = z.infer<typeof AdminActionAuditOutcome>;

// Self-service authentication actions recorded in auth_audit_logs. Stored as
// plain text without a DB check constraint, so adding a value needs no
// migration. Do not rename existing values; rows keep the name they were
// written with.
export const AuthAuditAction = z.enum([
  'auth.sign_in',
  'auth.sign_out',
  'auth.sessions.revoke_all',
  'auth.device_session.revoke',
  'auth.sign_in_method.link',
  'auth.sign_in_method.unlink',
  'auth.passkey.add',
  'auth.passkey.rename',
  'auth.passkey.remove',
  'auth.passkey.enrollment_code.send',
  'auth.passkey.enrollment_code.verify',
  'auth.device_auth.create',
  'auth.device_auth.approve',
  'auth.device_auth.deny',
  'auth.device_auth.cancel',
  'auth.device_auth.redeem',
  'auth.api_key.reset',
]);

export type AuthAuditAction = z.infer<typeof AuthAuditAction>;

// Outcome of an audited auth action. Stored as plain text without a DB check.
export const AuthAuditOutcome = z.enum(['success', 'failure']);

export type AuthAuditOutcome = z.infer<typeof AuthAuditOutcome>;

// --- KiloClaw scheduled action status enums ---

// Parent action status. Lifecycle:
//   scheduled → running → completed (or failed if every target failed)
//   scheduled or running → cancelled (by admin)
export const KiloClawScheduledActionStatus = z.enum([
  'scheduled',
  'running',
  'completed',
  'cancelled',
  'failed',
]);
export type KiloClawScheduledActionStatus = z.infer<typeof KiloClawScheduledActionStatus>;

// Stage status. Same lifecycle as the parent action.
export const KiloClawScheduledActionStageStatus = z.enum([
  'pending',
  'running',
  'completed',
  'cancelled',
  'failed',
]);
export type KiloClawScheduledActionStageStatus = z.infer<typeof KiloClawScheduledActionStageStatus>;

// Target status. 'running' is a transient claim state set by the DO
// apply path immediately before it dispatches the side effect; final
// states are 'applied', 'skipped', or 'failed'.
export const KiloClawScheduledActionTargetStatus = z.enum([
  'pending',
  'running',
  'applied',
  'skipped',
  'failed',
]);
export type KiloClawScheduledActionTargetStatus = z.infer<
  typeof KiloClawScheduledActionTargetStatus
>;

// Notification dispatch lifecycle. 'pending' until the sweep claims
// it via the CAS pending → sending; 'sending' is a transient state
// while the sweep is mid-dispatch (set when claimed, cleared by markSent
// or markFailed); 'sent' on successful dispatch; 'failed' if the channel
// returned an error. Recovery: stuck 'sending' rows whose claimed_at is
// older than the recovery threshold get reset to 'pending' at the top
// of each tick.
export const KiloClawScheduledActionNotificationStatus = z.enum([
  'pending',
  'sending',
  'sent',
  'failed',
]);
export type KiloClawScheduledActionNotificationStatus = z.infer<
  typeof KiloClawScheduledActionNotificationStatus
>;

// Notification dispatch channel. 'agent' is reserved for a future PR
// that adds a kilo-chat sendSystemNotice RPC; the v1 dispatcher returns
// 501 for that channel so the schema enum can stabilize without the
// dispatcher implementation.
export const KiloClawScheduledActionNotificationChannel = z.enum([
  'email',
  'webapp',
  'mobile_push',
  'agent',
]);
export type KiloClawScheduledActionNotificationChannel = z.infer<
  typeof KiloClawScheduledActionNotificationChannel
>;

// Why this notification exists. 'notice' is the upcoming-action heads-up
// dispatched ahead of the scheduled time. 'cancelled' is the follow-up
// when an admin cancels an action whose notice has already been sent
// for the same (target, channel) pair.
export const KiloClawScheduledActionNotificationKind = z.enum(['notice', 'cancelled']);
export type KiloClawScheduledActionNotificationKind = z.infer<
  typeof KiloClawScheduledActionNotificationKind
>;

// --- Maintenance window enums ---

// 'scheduled' is live; the cron marks a window 'completed' once it has ended.
export const MaintenanceWindowStatus = z.enum(['scheduled', 'cancelled', 'completed']);
export type MaintenanceWindowStatus = z.infer<typeof MaintenanceWindowStatus>;

// 'enterprise' limits notice emails to organizations on the enterprise plan.
export const MaintenanceWindowAudience = z.enum(['all', 'enterprise']);
export type MaintenanceWindowAudience = z.infer<typeof MaintenanceWindowAudience>;

// 'notice' is the heads-up sent when the lead-time window opens; 'cancellation'
// follows a notice when an admin cancels the window.
export const MaintenanceWindowNotificationKind = z.enum(['notice', 'cancellation']);
export type MaintenanceWindowNotificationKind = z.infer<typeof MaintenanceWindowNotificationKind>;

// --- ContributorChampion enums ---

export const ContributorChampionTier = {
  Contributor: 'contributor',
  Ambassador: 'ambassador',
  Champion: 'champion',
} as const;

export type ContributorChampionTier =
  (typeof ContributorChampionTier)[keyof typeof ContributorChampionTier];

// =============================================================================
// B. Type-Only Definitions (used in $type<T>())
// =============================================================================

// --- Organization types ---

export { ORGANIZATION_ROLES, type OrganizationRole } from '@kilocode/app-shared/organizations';

export const OrganizationPlanSchema = z.enum(['teams', 'enterprise']);

export type OrganizationPlan = z.infer<typeof OrganizationPlanSchema>;

export const ORGANIZATION_AUTO_MODEL_ID = KILO_AUTO_MODEL_TIERS.organization.id;
export const MAX_ORGANIZATION_AUTO_ROUTES = 100;

const OrganizationAutoModelRouteSlugSchema = z
  .string()
  .min(1, 'Organization Auto route slug is required')
  .max(MODE_SLUG_MAX_LENGTH, 'Organization Auto route slug must be less than 50 characters')
  .regex(
    MODE_SLUG_PATTERN,
    'Organization Auto route slug must contain only lowercase letters, numbers, and hyphens'
  );

const OrganizationAutoModelTargetSchema = z
  .string()
  .min(1, 'Organization Auto route target is required')
  .max(200, 'Organization Auto route target must be less than 200 characters')
  .refine(value => !value.endsWith('/*'), {
    message: 'Organization Auto route target must be a concrete model identifier',
  })
  .refine(value => value !== ORGANIZATION_AUTO_MODEL_ID, {
    message: 'Organization Auto cannot target itself',
  })
  .refine(
    value =>
      !value.startsWith(CUSTOM_ROUTER_MODEL_PREFIX) ||
      value.startsWith(ORG_CUSTOM_ROUTER_MODEL_PREFIX),
    { message: 'Organization Auto can only target organization custom routers' }
  );

export const OrganizationAutoModelSettingsSchema = z.object({
  routes: z
    .record(OrganizationAutoModelRouteSlugSchema, OrganizationAutoModelTargetSchema)
    .refine(routes => Object.keys(routes).length <= MAX_ORGANIZATION_AUTO_ROUTES, {
      message: `Organization Auto supports at most ${MAX_ORGANIZATION_AUTO_ROUTES} routes`,
    }),
  fallback_model: OrganizationAutoModelTargetSchema,
});

export type OrganizationAutoModelSettings = z.infer<typeof OrganizationAutoModelSettingsSchema>;

export { ENKRYPT_PII_GROUPS, ENKRYPT_REVISE_DETECTOR_ACTIONS, EnkryptPiiGroupSchema };
export type EnkryptPiiGroup = z.infer<typeof EnkryptPiiGroupSchema>;

/*
 * Policy violation detection is no longer supported: the gateway never sends it to Enkrypt and
 * admins cannot configure it. The policy constants and schemas below stay because saved detectors
 * and guardrail reports may hold policies, and support may be re-added in the future.
 */
export const ENKRYPT_RULE_RISK_CATEGORIES = [
  'security_fraud',
  'safety_harm',
  'privacy_data_protection',
  'brand_reputation_trust',
  'bias_fairness_ethical',
  'legal_ip_liability',
  'product_misuse_abuse',
  'performance_reliability_quality',
] as const;

/** Only rules that apply to user input matter while the guardrail scans inputs alone. */
export const ENKRYPT_RULE_APPLICABILITIES = ['user', 'user_assistant'] as const;

export const ENKRYPT_RULE_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;

export const ENKRYPT_RULE_FRAMEWORKS = [
  'hipaa',
  'finra',
  'gdpr',
  'ccpa',
  'owasp_llm_2025',
  'nist_ai_rmf',
  'eu_ai_act',
  'iso_42001',
] as const;

export const ENKRYPT_POLICY_FORMATS = ['policy_text', 'rules'] as const;

export const ENKRYPT_DETECTOR_LIMITS = {
  topics: 50,
  topicLength: 100,
  keywords: 200,
  keywordLength: 100,
  policyTextLength: 10_000,
  rules: 5,
  ruleIdLength: 64,
  ruleDisplayTextLength: 120,
  ruleTextLength: 1_000,
  serializedLength: 64_000,
} as const;

const enkryptLimits = ENKRYPT_DETECTOR_LIMITS;

/**
 * Policies saved before rules were capped at `ENKRYPT_DETECTOR_LIMITS.rules` can hold up to this
 * many. Saved detectors accept them so the gateway keeps enforcing those policies instead of
 * rejecting every request; only a save applies the lower cap.
 */
const ENKRYPT_SAVED_RULES_LIMIT = 50;

const EnkryptToggleDetectorSchema = z.strictObject({ enabled: z.boolean() });

const EnkryptReviseDetectorActionSchema = z.enum(ENKRYPT_REVISE_DETECTOR_ACTIONS);

/**
 * Prompt injection and policy violation detections always blocked before admins could choose Log
 * only, so detectors saved without an action keep blocking.
 */
const EnkryptConfigurableInputDetectorActionSchema =
  EnkryptReviseDetectorActionSchema.default('block');

function enkryptListItemSchema(noun: string, maxLength: number) {
  return z
    .string()
    .trim()
    .min(1, `Remove empty ${noun}s.`)
    .max(maxLength, `Each ${noun} can be up to ${maxLength} characters.`);
}

export const EnkryptPolicyRuleSchema = z.strictObject({
  id: z
    .string()
    .trim()
    .min(1, 'Enter a rule ID.')
    .max(
      enkryptLimits.ruleIdLength,
      `Rule IDs can be up to ${enkryptLimits.ruleIdLength} characters.`
    )
    .regex(
      /^[A-Za-z0-9._-]+$/,
      'Rule IDs can only contain letters, numbers, dots, dashes, and underscores.'
    ),
  display_text: z
    .string()
    .trim()
    .max(
      enkryptLimits.ruleDisplayTextLength,
      `Rule names can be up to ${enkryptLimits.ruleDisplayTextLength} characters.`
    ),
  text: z
    .string()
    .trim()
    .min(1, 'Describe what the rule forbids or requires.')
    .max(
      enkryptLimits.ruleTextLength,
      `Rules can be up to ${enkryptLimits.ruleTextLength} characters.`
    ),
  risk_category: z.enum(ENKRYPT_RULE_RISK_CATEGORIES),
  applicability: z.enum(ENKRYPT_RULE_APPLICABILITIES),
  severity: z.enum(ENKRYPT_RULE_SEVERITIES),
  frameworks: z.array(z.enum(ENKRYPT_RULE_FRAMEWORKS)).max(ENKRYPT_RULE_FRAMEWORKS.length),
});

export type EnkryptPolicyRule = z.infer<typeof EnkryptPolicyRuleSchema>;

const enkryptBannedKeywordsSchema = z
  .array(enkryptListItemSchema('keyword', enkryptLimits.keywordLength))
  .max(enkryptLimits.keywords, `Add up to ${enkryptLimits.keywords} keywords.`);

const enkryptTopicsSchema = z
  .array(enkryptListItemSchema('topic', enkryptLimits.topicLength))
  .max(enkryptLimits.topics, `Add up to ${enkryptLimits.topics} topics.`);

const enkryptPolicyFields = {
  format: z.enum(ENKRYPT_POLICY_FORMATS),
  policy_text: z
    .string()
    .trim()
    .max(
      enkryptLimits.policyTextLength,
      `Policy text can be up to ${enkryptLimits.policyTextLength.toLocaleString('en-US')} characters.`
    ),
  rules: z
    .array(EnkryptPolicyRuleSchema)
    .max(ENKRYPT_SAVED_RULES_LIMIT, `Add up to ${enkryptLimits.rules} rules.`),
};

const EnkryptPiiDetectorSchema = z.strictObject({
  enabled: z.boolean(),
  action: EnkryptReviseDetectorActionSchema,
  groups: z.array(EnkryptPiiGroupSchema).max(ENKRYPT_PII_GROUPS.length),
});

const EnkryptKeywordDetectorSchema = z.strictObject({
  enabled: z.boolean(),
  action: EnkryptReviseDetectorActionSchema,
  banned_keywords: enkryptBannedKeywordsSchema,
});

const EnkryptActionDetectorSchema = z.strictObject({
  enabled: z.boolean(),
  action: EnkryptReviseDetectorActionSchema,
});

type EnkryptConfigurableDetectors = {
  pii: { enabled: boolean; groups: EnkryptPiiGroup[] };
  keyword_detector: { enabled: boolean; banned_keywords: string[] };
  topic_detector: { enabled: boolean; topic: string[] };
  policy_violation: {
    enabled: boolean;
    format: (typeof ENKRYPT_POLICY_FORMATS)[number];
    policy_text: string;
    rules: EnkryptPolicyRule[];
  };
};

function refineEnkryptDetectors(
  detectors: EnkryptConfigurableDetectors,
  ctx: z.core.$RefinementCtx
) {
  const { pii, keyword_detector, topic_detector, policy_violation } = detectors;
  if (pii.enabled && pii.groups.length === 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['pii', 'groups'],
      message: 'Select at least one type of data to detect.',
    });
  }
  if (new Set(pii.groups).size !== pii.groups.length) {
    ctx.addIssue({
      code: 'custom',
      path: ['pii', 'groups'],
      message: 'Select each type of data once.',
    });
  }
  if (keyword_detector.enabled && keyword_detector.banned_keywords.length === 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['keyword_detector', 'banned_keywords'],
      message: 'Add at least one keyword.',
    });
  }
  if (topic_detector.enabled && topic_detector.topic.length === 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['topic_detector', 'topic'],
      message: 'Add at least one topic.',
    });
  }
  if (policy_violation.enabled) {
    if (policy_violation.format === 'policy_text' && !policy_violation.policy_text) {
      ctx.addIssue({
        code: 'custom',
        path: ['policy_violation', 'policy_text'],
        message: 'Enter the policy text.',
      });
    }
    if (policy_violation.format === 'rules' && policy_violation.rules.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['policy_violation', 'rules'],
        message: 'Add at least one rule.',
      });
    }
  }
  const seenRuleIds = new Set<string>();
  policy_violation.rules.forEach((rule, index) => {
    if (seenRuleIds.has(rule.id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['policy_violation', 'rules', index, 'id'],
        message: 'Rule IDs must be unique.',
      });
    }
    seenRuleIds.add(rule.id);
  });
  if (JSON.stringify(detectors).length > enkryptLimits.serializedLength) {
    ctx.addIssue({
      code: 'custom',
      path: [],
      message: 'This detector configuration is too large. Remove some keywords, topics, or rules.',
    });
  }
}

/**
 * An organization's Enkrypt input detectors, stored in `settings.enkrypt.input_guardrail.detectors`
 * and turned into the `detectors` object of `POST /guardrails/detect` by the gateway. Disabled detectors keep
 * their settings so admins can toggle them without losing work. Block messages, explanations, and
 * saved Code of Conduct policy names are deliberately absent: Kilo owns the user-facing message.
 * Only the configurable detectors run (see `enforcedEnkryptInputDetectors`); the others, including
 * `policy_violation`, whose support was removed, stay in the schema so saved detectors keep parsing.
 */
export const EnkryptInputDetectorsSchema = z
  .strictObject({
    injection_attack: z.strictObject({
      enabled: z.boolean(),
      action: EnkryptConfigurableInputDetectorActionSchema,
    }),
    pii: EnkryptPiiDetectorSchema,
    keyword_detector: EnkryptKeywordDetectorSchema,
    topic_detector: z.strictObject({ enabled: z.boolean(), topic: enkryptTopicsSchema }),
    policy_violation: z.strictObject({
      enabled: z.boolean(),
      action: EnkryptConfigurableInputDetectorActionSchema,
      ...enkryptPolicyFields,
    }),
    toxicity: EnkryptToggleDetectorSchema,
    nsfw: EnkryptToggleDetectorSchema,
    bias: EnkryptActionDetectorSchema,
    sponge_attack: EnkryptToggleDetectorSchema,
  })
  .superRefine(refineEnkryptDetectors);

export type EnkryptInputDetectors = z.infer<typeof EnkryptInputDetectorsSchema>;

type EnkryptInputDetectorKeysMatch = [keyof EnkryptInputDetectors] extends [EnkryptDetectorId]
  ? [EnkryptDetectorId] extends [keyof EnkryptInputDetectors]
    ? true
    : never
  : never;
const _enkryptInputDetectorKeysMatch: EnkryptInputDetectorKeysMatch = true;
void _enkryptInputDetectorKeysMatch;

/**
 * The Enkrypt output detectors once stored in `settings.enkrypt.output_guardrail.detectors`.
 * Output guardrails are no longer supported: the gateway never scans responses. The schema stays
 * because the organization guardrails API still answers with a disabled output guardrail for
 * released mobile builds that read it, and support may be re-added in the future.
 */
export const EnkryptOutputDetectorsSchema = z
  .strictObject({
    pii: EnkryptPiiDetectorSchema,
    keyword_detector: EnkryptKeywordDetectorSchema,
    topic_detector: z.strictObject({
      enabled: z.boolean(),
      action: EnkryptReviseDetectorActionSchema,
      topic: enkryptTopicsSchema,
    }),
    policy_violation: z.strictObject({
      enabled: z.boolean(),
      action: EnkryptReviseDetectorActionSchema,
      ...enkryptPolicyFields,
    }),
    toxicity: EnkryptActionDetectorSchema,
    nsfw: EnkryptActionDetectorSchema,
    bias: EnkryptActionDetectorSchema,
  })
  .superRefine(refineEnkryptDetectors);

export type EnkryptOutputDetectors = z.infer<typeof EnkryptOutputDetectorsSchema>;

export type EnkryptOutputDetectorId = keyof EnkryptOutputDetectors;

export const ENKRYPT_OUTPUT_DETECTOR_IDS = [
  'pii',
  'keyword_detector',
  'topic_detector',
  'policy_violation',
  'toxicity',
  'nsfw',
  'bias',
] as const satisfies readonly (EnkryptOutputDetectorId & EnkryptDetectorId)[];

/**
 * Opt-in input scans for gateway chat requests. Without `detectors` the gateway applies
 * `createDefaultEnkryptInputDetectors`. For scope and outage behavior, see
 * packages/web-shared/src/lib/ai-gateway/enkrypt-guardrail/AGENTS.md.
 * With `group_id`, only members of that organization group are scanned; without it, every member.
 *
 * `detectors` is validated with `EnkryptInputDetectorsSchema` where it is written and read, not
 * here: organization settings are parsed on every settings write and on some reads, and a stored
 * detector configuration that no longer matches the schema must only affect the guardrail.
 */
export const EnkryptInputGuardrailSettingsSchema = z.object({
  enabled: z.boolean(),
  detectors: z.unknown().optional(),
  group_id: z.string().nullable().optional(),
});

export type EnkryptInputGuardrailSettings = z.infer<typeof EnkryptInputGuardrailSettingsSchema>;

/**
 * The Enkrypt AI scan of each gateway chat response. Output guardrails are no longer supported:
 * the gateway ignores this section and the organization guardrails API no longer writes it. It
 * stays so organization settings saved with it keep parsing, and support may be re-added in the
 * future.
 */
export const EnkryptOutputGuardrailSettingsSchema = z.object({
  enabled: z.boolean(),
  detectors: z.unknown().optional(),
});

export type EnkryptOutputGuardrailSettings = z.infer<typeof EnkryptOutputGuardrailSettingsSchema>;

export const OrganizationEnkryptSettingsSchema = z.object({
  input_guardrail: EnkryptInputGuardrailSettingsSchema.optional(),
  output_guardrail: EnkryptOutputGuardrailSettingsSchema.optional(),
});

export const ORGANIZATION_GUARDRAIL_TYPES = ['mcp'] as const;
export type OrganizationGuardrailType = (typeof ORGANIZATION_GUARDRAIL_TYPES)[number];

/** Matches the `organization_guardrails_name_check` constraint. */
export const MAX_ORGANIZATION_GUARDRAIL_NAME_LENGTH = 500;

export const ORGANIZATION_GUARDRAIL_STATUSES = ['enabled', 'disabled'] as const;
export type OrganizationGuardrailStatus = (typeof ORGANIZATION_GUARDRAIL_STATUSES)[number];

export const ORGANIZATION_GUARDRAIL_ENFORCEMENT_MODES = ['off', 'shadow', 'enforce'] as const;
export const OrganizationGuardrailEnforcementSchema = z.enum(
  ORGANIZATION_GUARDRAIL_ENFORCEMENT_MODES
);
export type OrganizationGuardrailEnforcement = z.infer<
  typeof OrganizationGuardrailEnforcementSchema
>;

export const OrganizationSkillGuardrailsSchema = z.object({
  enabled: z.boolean(),
  scan_before_use: z.boolean(),
});
export type OrganizationSkillGuardrails = z.infer<typeof OrganizationSkillGuardrailsSchema>;

export const OrganizationGuardrailsSettingsSchema = z.object({
  mcp: z.object({ enforcement: OrganizationGuardrailEnforcementSchema }).optional(),
  skill: OrganizationSkillGuardrailsSchema.optional(),
});

export type OrganizationGuardrailsSettings = z.infer<typeof OrganizationGuardrailsSettingsSchema>;

export const ORGANIZATION_MCP_PACKAGE_ECOSYSTEMS = ['npm', 'pypi'] as const;
export type OrganizationMcpPackageEcosystem = (typeof ORGANIZATION_MCP_PACKAGE_ECOSYSTEMS)[number];

export const OrganizationMcpConnectTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('remote'), url: z.string().max(2048) }),
  z.object({
    kind: z.literal('package'),
    ecosystem: z.enum(ORGANIZATION_MCP_PACKAGE_ECOSYSTEMS),
    identifier: z.string().max(300),
  }),
]);
export type OrganizationMcpConnectTarget = z.infer<typeof OrganizationMcpConnectTargetSchema>;

export type OrganizationMcpGuardrailConfig =
  | Extract<OrganizationMcpConnectTarget, { kind: 'remote' }>
  | (Extract<OrganizationMcpConnectTarget, { kind: 'package' }> & {
      version_spec: string | null;
      /** True when a stored range or legacy minimum cannot be parsed. */
      version_spec_invalid?: boolean;
      /** Transitional floor for clients deployed before version ranges. */
      min_version?: string | null;
    });

export type OrganizationGuardrailConfig = OrganizationMcpGuardrailConfig;

export type OrganizationGuardrailSource = {
  registry: 'kilo_marketplace' | 'mcp_registry' | 'custom';
  id: string | null;
};

export const ORGANIZATION_MCP_CONNECT_DECISIONS = ['allowed', 'denied'] as const;
export type OrganizationMcpConnectDecision = (typeof ORGANIZATION_MCP_CONNECT_DECISIONS)[number];

// The Vercel AI Gateway inference regions: https://vercel.com/docs/ai-gateway/security-and-compliance/regional-inference
// The region list lives in @kilocode/app-shared/organizations so the audit-log
// detail reader and this stored schema cannot drift.
export const OrganizationDataRegionSchema = z.enum(AUDIT_REGION_TAGS);
export type OrganizationDataRegion = z.infer<typeof OrganizationDataRegionSchema>;

// How Kilo clients may drive a browser for this organization's members. The
// canonical tuple lives in @kilocode/app-shared/organizations so the stored
// schema and the audit-log detail validator cannot drift.
export { ORGANIZATION_BROWSER_CONTROL_MODES };
export const OrganizationBrowserControlSchema = z.enum(ORGANIZATION_BROWSER_CONTROL_MODES);
export type OrganizationBrowserControl = z.infer<typeof OrganizationBrowserControlSchema>;

export {
  ORGANIZATION_LOCAL_SESSION_SYNC_POLICIES,
  ORGANIZATION_LOCAL_SESSION_SYNC_SETTING_KEY,
  DEFAULT_ORGANIZATION_LOCAL_SESSION_SYNC_POLICY,
  isOrganizationLocalSessionSyncPolicy,
  resolveOrganizationLocalSessionSyncPolicy,
  type OrganizationLocalSessionSyncPolicy,
};
export const OrganizationLocalSessionSyncSchema = z.enum(ORGANIZATION_LOCAL_SESSION_SYNC_POLICIES);
export type OrganizationLocalSessionSync = z.infer<typeof OrganizationLocalSessionSyncSchema>;

export const MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS = 200;
export const MAX_ORGANIZATION_BROWSER_ORIGIN_LENGTH = 2048;

function parseHttpOrigin(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return null;
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    return null;
  }
  if (url.pathname !== '/') {
    return null;
  }
  return url;
}

/**
 * The canonical origin for an allow-list entry, or null when the value is not a
 * bare http(s) origin. Clients grant `<class>:<origin>`, so a path or query in a
 * stored value would silently grant nothing usable.
 */
export function normalizeOrganizationBrowserOrigin(value: string): string | null {
  return parseHttpOrigin(value.trim())?.origin ?? null;
}

export const OrganizationBrowserAllowedOriginSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_ORGANIZATION_BROWSER_ORIGIN_LENGTH)
  .refine(
    value => normalizeOrganizationBrowserOrigin(value) !== null,
    'Expected an http or https origin such as https://example.com'
  );

const OrganizationSettingsSchema = z.object({
  // The default model and provider access for organization members. Group
  // policies set the access of their own members. Organization admins manage
  // both. See `evaluateEffectiveModelAccessPolicy` in
  // `packages/web-shared/src/lib/organizations/group-policies/model-access/model-access.server.ts`.
  provider_allow_list: z.array(z.string()).optional(),

  // Enterprise organizations accepting new models inherit the catalog minus these denials.
  // Keep retired entries so they stay disabled on return. With a pin this is only history
  // for switching back to inheritance, not the complement of the approved models.
  model_deny_list: z.array(z.string()).optional(),

  // The sorted, normalized ids an enterprise organization approves, including unavailable ids,
  // independent of `provider_allow_list`. It is authoritative: model access is enforced from it,
  // whatever `disable_new_models` says. An empty list admits no catalog models. When the list
  // is absent, `model_deny_list` applies instead. See
  // `packages/web-shared/src/lib/organizations/organization-model-allow-list.ts` and
  // `apps/web/src/lib/organizations/model-allow-list.ts`.
  model_allow_list: z.array(z.string()).optional(),

  default_model: z.string().optional(),
  org_auto_model: OrganizationAutoModelSettingsSchema.optional(),
  data_collection: z.enum(['allow', 'deny']).nullable().optional(),
  // null means they were grandfathered in and so they have usage limits enabled
  enable_usage_limits: z.boolean().optional(),
  code_indexing_enabled: z.boolean().optional(),
  projects_ui_enabled: z.boolean().optional(),
  minimum_balance: z.number().optional(),
  minimum_balance_alert_email: z.array(z.email()).optional(),
  // Whether the weekly enterprise recommendations digest email is enabled. When on,
  // the digest is emailed to the organization's owners. Enterprise-only feature.
  // Named "recommendations" (not "adoption") to avoid confusion with AI adoption
  // usage data and the Feature adoption tab.
  recommendations_digest_enabled: z.boolean().optional(),
  suppress_trial_messaging: z.boolean().optional(),
  // OSS Sponsorship fields
  // null/undefined = not an OSS org, values: 1, 2, or 3
  oss_sponsorship_tier: z
    .union([z.literal(1), z.literal(2), z.literal(3)])
    .nullable()
    .optional(),
  github_app_type: z.enum(['lite', 'standard']).nullable().optional(),
  // Credits to reset to every 30 days (in microdollars)
  oss_monthly_credit_amount_microdollars: z.number().nullable().optional(),
  // When credits were last reset (ISO timestamp string)
  oss_credits_last_reset_at: z.string().nullable().optional(),
  // Full GitHub URL for OSS sponsored repos (e.g., https://github.com/org/repo)
  oss_github_url: z.string().url().nullable().optional(),
  // Marks an organization as a sales demo org
  is_sales_demo: z.boolean().optional(),
  // When sales demo credits were last reset (ISO timestamp string)
  sales_demo_last_reset_at: z.string().nullable().optional(),
  // Seeded usage microdollars written by the sales demo populate step. Used to
  // separate seeded usage from real spend when computing the ledger entry.
  sales_demo_seeded_microdollars: z.number().optional(),
  // Set by Kilo admins: lets the organization configure Enkrypt AI guardrails in Kilo Cloud
  kilo_encrypt: z.boolean().optional(),
  enkrypt: OrganizationEnkryptSettingsSchema.optional(),
  guardrails: OrganizationGuardrailsSettingsSchema.optional(),
  // Browser automation policy. Absent means `allow`, which leaves the choice of
  // backend and origins to each member's client.
  browserControl: OrganizationBrowserControlSchema.optional(),
  // Absent allows members' local v2 sessions to sync to this organization.
  localSessionSync: OrganizationLocalSessionSyncSchema.optional(),
  // Origins every member's client treats as granted for browser read, act, and navigate.
  browserAllowedOrigins: z
    .array(OrganizationBrowserAllowedOriginSchema)
    .max(MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS)
    .optional(),
  // Enterprise-only advanced policies. A null or absent data_region
  // routes Vercel AI Gateway requests globally; a set one also disables OpenRouter.
  disable_openrouter: z.boolean().optional(),
  data_region: OrganizationDataRegionSchema.nullable().optional(),
  // Set by Kilo admins on an organization that requires SSO for its domain:
  // lets members of that domain link sign-in methods other than SSO. Absent
  // means members can not link them.
  allow_non_sso_sign_in_methods: z.boolean().optional(),
  // Set by Kilo admins: routes the organization's GitHub App installation calls through Kilo's shared GitHub egress.
  github_egress_enabled: z.boolean().optional(),
  // Enterprise-only advanced policy. Models new to the catalog are allowed by default
  // unless this is true; then only pinned approvals are admitted. The audit log records
  // new models when a provider makes them available to the organization.
  // See `apps/web/src/lib/organizations/auto-model-change-log.ts`.
  disable_new_models: z.boolean().optional(),
  // Whether a request the organization's BYOK cannot serve (a missing, disabled, unreadable, or
  // failing key or connection) may continue on Kilo credits. Absent means the default, which
  // `resolveByokKiloCreditsFallback` in web-shared owns. Owners and admins change it.
  byok_kilo_credits_fallback: z.boolean().optional(),
});

export type OrganizationSettings = z.infer<typeof OrganizationSettingsSchema>;

export const MAX_ORGANIZATION_GROUPS = 100;
export const MAX_ORGANIZATION_GROUP_ASSIGNMENTS = 1_000;

// Persisted shape of organization group policies. The runtime Zod contracts,
// per-policy schemas, limits, defaults, and helpers live in web-shared
// (`packages/web-shared/src/lib/organizations/group-policies`) so this package stays
// focused on database concerns. These structural types exist only to type the
// `jsonb` columns in `schema.ts`; the app-side schemas assert compatibility.
export type OrganizationGroupModelAccessPolicy = {
  type: 'model_access';
  data:
    | { mode: 'all' }
    | { mode: 'none' }
    | { mode: 'selected'; model_allow_list: string[]; provider_allow_list: string[] };
};

type OrganizationPermissionAction = 'allow' | 'ask' | 'deny';
type OrganizationPermissionRule = { pattern: string; action: OrganizationPermissionAction };

export type OrganizationGroupAgentPermissionsPolicy = {
  type: 'agent_permissions';
  data: {
    schema_version: 1;
    unrestricted_mode?: 'allow' | 'deny';
    tools?: Record<
      string,
      | OrganizationPermissionAction
      | { rules: OrganizationPermissionRule[]; fallback?: OrganizationPermissionAction }
    >;
    shell?: Partial<
      Record<
        'bash' | 'powershell',
        { fallback: 'ask' | 'deny'; rules: OrganizationPermissionRule[] }
      >
    >;
  };
};

export type OrganizationGroupPolicy =
  | OrganizationGroupModelAccessPolicy
  | OrganizationGroupAgentPermissionsPolicy;
export type OrganizationGroupPolicyType = OrganizationGroupPolicy['type'];
export type OrganizationGroupPolicies = OrganizationGroupPolicy[];

export type NamedOrganizationPolicyKind = 'agent_permissions' | 'client_configuration';

const GroupNameSchema = z.enum(MODE_TOOL_GROUPS);

const EditGroupConfigSchema = z.object({
  fileRegex: z.string().min(1, 'File regex cannot be empty'),
  description: z.string().optional(),
});

// Groups can be either simple strings or tuples for edit with config
const GroupEntrySchema = z.union([
  GroupNameSchema,
  z.tuple([z.literal('edit'), EditGroupConfigSchema]),
]);

export const OrganizationModeConfigSchema = z.object({
  roleDefinition: z.string().min(1, 'Role definition is required'),
  whenToUse: z.string().optional(),
  description: z.string().optional(),
  customInstructions: z.string().optional(),
  groups: z.array(GroupEntrySchema),
});

export type OrganizationModeConfig = z.infer<typeof OrganizationModeConfigSchema>;
export type EditGroupConfig = z.infer<typeof EditGroupConfigSchema>;

// ============================================================================
// Agent (modern replacement for legacy `customModes`)
// ============================================================================
//
// Mirrors the kilocode CLI's `AgentConfig` shape — see
// `packages/opencode/src/config/agent.ts` and
// `packages/opencode/src/config/permission.ts` in the kilocode repo. The
// stored config is passed through to `KILO_CONFIG_CONTENT.agent.<slug>`
// almost verbatim; no runtime migration is needed.

/** Permission action — `null` is the CLI's "delete" sentinel. */
const PermissionActionSchema = z.enum(['allow', 'ask', 'deny']);
const PermissionActionOrNullSchema = z.union([PermissionActionSchema, z.null()]);

export const MAX_PERMISSION_TOOL_ENTRIES = 64;
export const MAX_PERMISSION_PATTERN_ENTRIES = 128;
export const MAX_PERMISSION_KEY_LENGTH = 256;
export const MAX_PERMISSION_RULE_JSON_BYTES = 16 * 1024;
export const MAX_PERMISSION_CONFIG_JSON_BYTES = 64 * 1024;

export const MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS = 64;
export const MAX_AGENT_OPTIONS_TOTAL_NODES = 2048;
export const MAX_AGENT_OPTIONS_KEY_LENGTH = 256;
export const MAX_AGENT_OPTIONS_NESTING_DEPTH = 32;
export const MAX_AGENT_OPTIONS_JSON_BYTES = 64 * 1024;

const jsonByteEncoder = new TextEncoder();

function serializedJsonByteLength(value: unknown): number {
  return jsonByteEncoder.encode(JSON.stringify(value) ?? '').length;
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Reflect.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

type AgentOptionStackEntry =
  | { kind: 'value'; value: unknown; depth: number }
  | { kind: 'leave'; value: object };

/**
 * Validate an agent `options` bag iteratively. Rejects non-JSON values,
 * active reference cycles, excessive nesting, key/node counts, key lengths,
 * and serialized byte size. Budgets are checked before children are queued
 * and bytes are accumulated during traversal, so oversized payloads do not
 * allocate a stack entry per item or trigger a full serialization.
 */
function validateAgentOptions(root: Record<string, unknown>): string | null {
  const topLevelKeys = Object.keys(root);
  if (topLevelKeys.length > MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS) {
    return `Agent options may contain at most ${MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS} top-level keys`;
  }

  const active = new Set<object>();
  let nodes = 0;
  let queued = 1;
  let bytes = 0;
  const stack: AgentOptionStackEntry[] = [{ kind: 'value', value: root, depth: 0 }];

  while (stack.length > 0) {
    const entry = stack.pop();
    if (entry === undefined) continue;
    if (entry.kind === 'leave') {
      active.delete(entry.value);
      continue;
    }
    queued -= 1;
    nodes += 1;
    if (nodes > MAX_AGENT_OPTIONS_TOTAL_NODES) {
      return `Agent options may contain at most ${MAX_AGENT_OPTIONS_TOTAL_NODES} values`;
    }

    const { value, depth } = entry;
    if (value === null) {
      bytes += 4;
    } else if (typeof value === 'string') {
      if (value.length + 2 > MAX_AGENT_OPTIONS_JSON_BYTES - bytes) {
        return `Agent options must serialize to at most ${MAX_AGENT_OPTIONS_JSON_BYTES} bytes`;
      }
      bytes += serializedJsonByteLength(value);
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) return 'Agent options must contain only JSON-compatible values';
      bytes += String(value).length;
    } else if (typeof value === 'boolean') {
      bytes += value ? 4 : 5;
    } else if (typeof value === 'object') {
      if (active.has(value)) return 'Agent options must not contain cycles';
      active.add(value);
      stack.push({ kind: 'leave', value });
      if (depth >= MAX_AGENT_OPTIONS_NESTING_DEPTH) {
        return `Agent options may not nest deeper than ${MAX_AGENT_OPTIONS_NESTING_DEPTH} levels`;
      }

      if (Array.isArray(value)) {
        if (nodes + queued + value.length > MAX_AGENT_OPTIONS_TOTAL_NODES) {
          return `Agent options may contain at most ${MAX_AGENT_OPTIONS_TOTAL_NODES} values`;
        }
        bytes += 2 + Math.max(0, value.length - 1);
        if (bytes + value.length > MAX_AGENT_OPTIONS_JSON_BYTES) {
          return `Agent options must serialize to at most ${MAX_AGENT_OPTIONS_JSON_BYTES} bytes`;
        }
        const items: readonly unknown[] = value;
        for (let index = items.length - 1; index >= 0; index -= 1) {
          stack.push({ kind: 'value', value: items[index], depth: depth + 1 });
        }
        queued += value.length;
      } else if (isPlainJsonObject(value)) {
        const keys = Object.keys(value);
        if (nodes + queued + keys.length > MAX_AGENT_OPTIONS_TOTAL_NODES) {
          return `Agent options may contain at most ${MAX_AGENT_OPTIONS_TOTAL_NODES} values`;
        }
        bytes += 2 + Math.max(0, keys.length - 1);
        if (bytes > MAX_AGENT_OPTIONS_JSON_BYTES) {
          return `Agent options must serialize to at most ${MAX_AGENT_OPTIONS_JSON_BYTES} bytes`;
        }
        for (const key of keys.reverse()) {
          if (key.length > MAX_AGENT_OPTIONS_KEY_LENGTH) {
            return `Agent option keys may be at most ${MAX_AGENT_OPTIONS_KEY_LENGTH} characters`;
          }
          bytes += serializedJsonByteLength(key) + 1;
          if (bytes > MAX_AGENT_OPTIONS_JSON_BYTES) {
            return `Agent options must serialize to at most ${MAX_AGENT_OPTIONS_JSON_BYTES} bytes`;
          }
          stack.push({ kind: 'value', value: value[key], depth: depth + 1 });
        }
        queued += keys.length;
      } else {
        return 'Agent options must contain only JSON-compatible values';
      }
    } else {
      return 'Agent options must contain only JSON-compatible values';
    }

    if (bytes > MAX_AGENT_OPTIONS_JSON_BYTES) {
      return `Agent options must serialize to at most ${MAX_AGENT_OPTIONS_JSON_BYTES} bytes`;
    }
  }

  return null;
}

/**
 * Permission rule: either a single action, or a per-pattern map of glob →
 * action. Used for tools like `read`, `edit`, `bash` that accept per-path
 * restrictions.
 */
const PermissionRuleSchema = z.union([
  PermissionActionOrNullSchema,
  z
    .record(z.string(), PermissionActionOrNullSchema)
    .refine(rule => Object.keys(rule).length <= MAX_PERMISSION_PATTERN_ENTRIES, {
      message: `Permission rules may contain at most ${MAX_PERMISSION_PATTERN_ENTRIES} patterns`,
    })
    .refine(rule => Object.keys(rule).every(key => key.length <= MAX_PERMISSION_KEY_LENGTH), {
      message: `Permission keys may be at most ${MAX_PERMISSION_KEY_LENGTH} characters`,
    })
    .refine(rule => serializedJsonByteLength(rule) <= MAX_PERMISSION_RULE_JSON_BYTES, {
      message: `Permission rules must serialize to at most ${MAX_PERMISSION_RULE_JSON_BYTES} bytes`,
    }),
]);

/**
 * Permission config. Either a bare action (shorthand for "all tools at this
 * level") or a per-tool map. Accepts unknown tool keys so new CLI tools
 * don't immediately fail validation.
 */
export const PermissionConfigSchema = z.union([
  PermissionActionSchema,
  z
    .object({
      read: PermissionRuleSchema.optional(),
      edit: PermissionRuleSchema.optional(),
      glob: PermissionRuleSchema.optional(),
      grep: PermissionRuleSchema.optional(),
      list: PermissionRuleSchema.optional(),
      bash: PermissionRuleSchema.optional(),
      task: PermissionRuleSchema.optional(),
      external_directory: PermissionRuleSchema.optional(),
      // Action-only (no per-pattern sub-targets) — matches CLI shape.
      todowrite: PermissionActionOrNullSchema.optional(),
      question: PermissionActionOrNullSchema.optional(),
      webfetch: PermissionActionOrNullSchema.optional(),
      websearch: PermissionActionOrNullSchema.optional(),
      codesearch: PermissionActionOrNullSchema.optional(),
      doom_loop: PermissionActionOrNullSchema.optional(),
      lsp: PermissionRuleSchema.optional(),
      skill: PermissionRuleSchema.optional(),
      agent_manager: PermissionRuleSchema.optional(),
    })
    .catchall(PermissionRuleSchema)
    .refine(permission => Object.keys(permission).length <= MAX_PERMISSION_TOOL_ENTRIES, {
      message: `Permission config may contain at most ${MAX_PERMISSION_TOOL_ENTRIES} tools`,
    })
    .refine(
      permission => Object.keys(permission).every(key => key.length <= MAX_PERMISSION_KEY_LENGTH),
      { message: `Permission keys may be at most ${MAX_PERMISSION_KEY_LENGTH} characters` }
    )
    .refine(
      permission => serializedJsonByteLength(permission) <= MAX_PERMISSION_CONFIG_JSON_BYTES,
      {
        message: `Permission config must serialize to at most ${MAX_PERMISSION_CONFIG_JSON_BYTES} bytes`,
      }
    ),
]);

const StoredPermissionRuleSchema = z.union([
  PermissionActionOrNullSchema,
  z.record(z.string(), PermissionActionOrNullSchema),
]);

const StoredPermissionConfigSchema = z.union([
  PermissionActionSchema,
  z
    .object({
      read: StoredPermissionRuleSchema.optional(),
      edit: StoredPermissionRuleSchema.optional(),
      glob: StoredPermissionRuleSchema.optional(),
      grep: StoredPermissionRuleSchema.optional(),
      list: StoredPermissionRuleSchema.optional(),
      bash: StoredPermissionRuleSchema.optional(),
      task: StoredPermissionRuleSchema.optional(),
      external_directory: StoredPermissionRuleSchema.optional(),
      todowrite: PermissionActionOrNullSchema.optional(),
      question: PermissionActionOrNullSchema.optional(),
      webfetch: PermissionActionOrNullSchema.optional(),
      websearch: PermissionActionOrNullSchema.optional(),
      codesearch: PermissionActionOrNullSchema.optional(),
      doom_loop: PermissionActionOrNullSchema.optional(),
      lsp: StoredPermissionRuleSchema.optional(),
      skill: StoredPermissionRuleSchema.optional(),
      agent_manager: StoredPermissionRuleSchema.optional(),
    })
    .catchall(StoredPermissionRuleSchema),
]);

export type PermissionAction = z.infer<typeof PermissionActionSchema>;
export type PermissionRule = z.infer<typeof PermissionRuleSchema>;
export type PermissionConfig = z.infer<typeof PermissionConfigSchema>;

const AgentVisibilitySchema = z.enum(['subagent', 'primary', 'all']);

/** Hex `#RRGGBB` or one of the CLI's theme literals. */
const AgentColorSchema = z.union([
  z.string().regex(/^#[0-9a-fA-F]{6}$/),
  z.enum(['primary', 'secondary', 'accent', 'success', 'warning', 'error', 'info']),
]);

/**
 * Authoritative validator for a profile-scoped Agent's `config` jsonb column.
 * All fields optional — the CLI pulls defaults from the model and profile
 * layers. An empty `{}` is a valid agent.
 */
export const AgentConfigSchema = z
  .object({
    prompt: z.string().max(50_000).optional(),
    description: z.string().max(MAX_AGENT_DESCRIPTION_LENGTH).optional(),
    mode: AgentVisibilitySchema.optional(),
    model: z.string().max(200).nullable().optional(),
    variant: z.string().max(50).optional(),
    temperature: z.number().optional(),
    top_p: z.number().optional(),
    steps: z.number().int().positive().optional(),
    hidden: z.boolean().optional(),
    disable: z.boolean().optional(),
    color: AgentColorSchema.optional(),
    permission: PermissionConfigSchema.optional(),
    /** Freeform bag — CLI rolls unknown top-level keys into here. */
    options: z
      .record(z.string(), z.unknown())
      .superRefine((value, ctx) => {
        const message = validateAgentOptions(value);
        if (message !== null) {
          ctx.addIssue({ code: 'custom', message });
        }
      })
      .optional(),
  })
  // Variant keys are model-specific (each model defines its own
  // `opencode.variants` map), so a `variant` without a `model` has no
  // anchor — reject it instead of silently dropping it at runtime.
  .refine(c => !c.variant || (typeof c.model === 'string' && c.model.length > 0), {
    message: 'variant requires a model — variants are model-specific',
    path: ['variant'],
  });

/**
 * Read-path validator for already stored agent configs. Rows written before
 * the map and options limits were added may exceed them, so reading keeps the
 * prior structural checks without applying the new write-time caps.
 */
export const StoredAgentConfigSchema = z
  .object({
    prompt: z.string().max(50_000).optional(),
    description: z.string().max(MAX_AGENT_DESCRIPTION_LENGTH).optional(),
    mode: AgentVisibilitySchema.optional(),
    model: z.string().max(200).nullable().optional(),
    variant: z.string().max(50).optional(),
    temperature: z.number().optional(),
    top_p: z.number().optional(),
    steps: z.number().int().positive().optional(),
    hidden: z.boolean().optional(),
    disable: z.boolean().optional(),
    color: AgentColorSchema.optional(),
    permission: StoredPermissionConfigSchema.optional(),
    options: z.record(z.string(), z.unknown()).optional(),
  })
  .refine(c => !c.variant || (typeof c.model === 'string' && c.model.length > 0), {
    message: 'variant requires a model — variants are model-specific',
    path: ['variant'],
  });

export type AgentVisibility = z.infer<typeof AgentVisibilitySchema>;
export type AgentConfig = z.infer<typeof AgentConfigSchema>;

export { OrganizationSettingsSchema };

// --- AuditLogAction ---

export type AuditLogAction = z.infer<typeof AuditLogAction>;

// NOTE: (bmc) - do not change these action names.
// if you introduce a new event action, please use present tense for consistency.
export const AuditLogAction = z.enum([
  'organization.user.login', // ✅
  'organization.user.link_sign_in_method',
  'organization.user.unlink_sign_in_method',
  'organization.user.logout', // TODO: (bmc) - not sure nextauth lets us get this?
  'organization.user.accept_invite', // ✅
  'organization.user.send_invite', // ✅
  'organization.user.revoke_invite', // ✅
  'organization.settings.change', // ✅
  'organization.settings.auto_change', // ✅ (system-initiated; null actor)
  'organization.billing.update_customer',
  'organization.billing.add_tax_id',
  'organization.billing.remove_tax_id',
  'organization.purchase_credits', // ✅
  'organization.promo_credit_granted', // ✅
  'organization.member.remove', // ✅
  'organization.member.change_role', // ✅
  'organization.member.admin_add',
  'organization.member.auto_join',
  'organization.sso.auto_provision', // ✅
  'organization.sso.set_domain', // ✅
  'organization.sso.remove_domain', // ✅
  'organization.directory.bind',
  'organization.directory.unbind',
  'organization.domain_claim.create',
  'organization.domain_claim.verify',
  'organization.domain_claim.lose_verification',
  'organization.domain_claim.remove',
  'organization.domain_claim.cleanup_started',
  'organization.domain_claim.cleanup_completed',
  'organization.domain_claim.cleanup_failed',
  'organization.mode.create', // ✅
  'organization.mode.update', // ✅
  'organization.mode.delete', // ✅
  'organization.code_index.delete',
  'organization.webhook_trigger.update',
  'organization.group.create',
  'organization.group.update',
  'organization.group.delete',
  'organization.group.members.set',
  'organization.group.member_groups.set',
  'organization.group.policy.set',
  'organization.group.policy.remove',
  'organization.group.default_policy.set',
  'organization.group.default_policy.remove',
  'organization.group.policy_type.enable', // Legacy action retained for existing audit rows.
  'organization.group.policy_type.disable', // Legacy action retained for existing audit rows.
  'organization.named_policy.change',
  'organization.created', // ✅
  'organization.token.generate', // ✅
  'organization.funds.distribute_to_children', // ✅
  'organization.guardrail.add',
  'organization.guardrail.update',
  'organization.guardrail.remove',
]);

// --- EncryptedData ---

export type EncryptedData = {
  iv: string;
  data: string;
  authTag: string;
};

export type BYOKApiKeyEnvelope = {
  encrypted_data: EncryptedData;
  wrapped_dek: string;
  kms_key_id: string;
  kms_key_version: string;
  algorithm: 'aes-256-gcm';
  envelope_version: 1;
};

/**
 * A custom LLM's credentials, encrypted through the BYOK KMS service. `key_id` is the
 * random id the data key is bound to; copies of a custom LLM share the envelope.
 */
export type CustomLlmCredentialsEnvelope = BYOKApiKeyEnvelope & {
  key_id: string;
};

/**
 * A Coding Plan inventory credential's KMS envelope. Its data key is bound to the
 * inventory row id, so it does not record a key id of its own.
 */
export type CodingPlanInventoryCredentialEnvelope = BYOKApiKeyEnvelope;

/**
 * A ChatGPT connection payload's KMS envelope. `key_id` is the random id its data key is
 * bound to; a reconnect upserts the row, so the row id is not known before the write.
 */
export type OpenAiChatGptConnectionEnvelope = BYOKApiKeyEnvelope & {
  key_id: string;
  /**
   * Set by a terminal refresh failure: the key id of the credential whose refresh
   * OpenAI rejected. A concurrent successful refresh of that same credential may
   * supersede this failure, because the token was rotated rather than dead.
   */
  terminal_failure_for_key_id?: string;
};

/**
 * Legacy keyed RSA + AES envelope stored for secrets that are encrypted by the
 * web app and decrypted by a Worker. Kept structural here so the schema package
 * does not need to depend on the runtime encryption implementation.
 */
export type KeyedEncryptedEnvelope = {
  scheme: string;
  version: 1;
  keyId: string;
  ciphertext: {
    encryptedData: string;
    encryptedDEK: string;
    algorithm: 'rsa-aes-256-gcm';
    version: 1;
  };
};

/** Structural `GcpKmsEnvelope` from `@kilocode/encryption`. */
export type GcpKmsCredentialEnvelope = {
  scheme: 'gcp-kms-aes-256-gcm';
  version: 1;
  kmsKeyVersionName: string;
  wrappedDek: string;
  iv: string;
  tag: string;
  ciphertext: string;
};

/**
 * `byoc_connections.credentials_encrypted`: a legacy keyed RSA envelope or, once
 * the Wave 2 writer lands, a GCP KMS envelope under the write-time BYOC AAD.
 * Web forwards either shape unchanged; only the Worker decrypts it.
 */
export type ByocCredentialEnvelope = KeyedEncryptedEnvelope | GcpKmsCredentialEnvelope;

export type ByocSetupStatus = 'pending' | 'building' | 'ready' | 'failed';
export type ByocUpgradeStatus = 'pending' | 'building' | 'failed';

// --- AuthProviderId ---

export type { AuthProviderId } from '@kilocode/app-shared/auth';

// --- Integration types ---

export type IntegrationPermissions = Record<string, string>;

/** The provider-neutral persisted repository fields shared by every platform cache. */
export const PlatformRepositoryFieldsSchema = z.object({
  name: z.string(),
  full_name: z.string(),
  private: z.boolean(),
  default_branch: z.string().optional(),
});

export const PlatformRepositorySchema = PlatformRepositoryFieldsSchema.extend({
  id: z.number().int(),
});

export type PlatformRepository<TId extends number | string = number> = {
  id: TId;
  name: string;
  full_name: string;
  private: boolean;
  default_branch?: string;
};

export const REVIEW_MEMORY_PLATFORMS = ['github'] as const;
export type ReviewMemoryPlatform = (typeof REVIEW_MEMORY_PLATFORMS)[number];

export {
  REVIEW_MEMORY_PROPOSAL_STATUSES,
  type ReviewMemoryProposalStatus,
} from '@kilocode/app-shared/code-review';

export type ReviewMemoryEvidenceItem = { excerpt: string; prNumber: number | null };

// --- Code Reviewer analytics ---

export const CODE_REVIEW_ANALYTICS_SCHEMA_VERSION = 1;
export const CODE_REVIEW_ANALYTICS_TAXONOMY_VERSION = 1;

export const CodeReviewAnalyticsCaptureStatus = {
  Captured: 'captured',
  Missing: 'missing',
  Invalid: 'invalid',
  Omitted: 'omitted',
} as const;

export type CodeReviewAnalyticsCaptureStatus =
  (typeof CodeReviewAnalyticsCaptureStatus)[keyof typeof CodeReviewAnalyticsCaptureStatus];

export const CodeReviewPublicationStatus = {
  Published: 'published',
  Unchanged: 'unchanged',
  Missing: 'missing',
  Unknown: 'unknown',
  NotApplicable: 'not_applicable',
} as const;

export type CodeReviewPublicationStatus =
  (typeof CodeReviewPublicationStatus)[keyof typeof CodeReviewPublicationStatus];

export const CodeReviewAnalyticsChangeType = {
  BugFix: 'bug_fix',
  Feature: 'feature',
  Refactor: 'refactor',
  Maintenance: 'maintenance',
  Dependency: 'dependency',
  Test: 'test',
  Documentation: 'documentation',
  Mixed: 'mixed',
  Other: 'other',
} as const;

export type CodeReviewAnalyticsChangeType =
  (typeof CodeReviewAnalyticsChangeType)[keyof typeof CodeReviewAnalyticsChangeType];

export const CodeReviewAnalyticsImpactLevel = {
  Low: 'low',
  Medium: 'medium',
  High: 'high',
} as const;

export type CodeReviewAnalyticsImpactLevel =
  (typeof CodeReviewAnalyticsImpactLevel)[keyof typeof CodeReviewAnalyticsImpactLevel];

export const CodeReviewAnalyticsComplexityLevel = {
  Low: 'low',
  Medium: 'medium',
  High: 'high',
} as const;

export type CodeReviewAnalyticsComplexityLevel =
  (typeof CodeReviewAnalyticsComplexityLevel)[keyof typeof CodeReviewAnalyticsComplexityLevel];

export const CodeReviewAnalyticsClassificationConfidence = {
  Low: 'low',
  Medium: 'medium',
  High: 'high',
} as const;

export type CodeReviewAnalyticsClassificationConfidence =
  (typeof CodeReviewAnalyticsClassificationConfidence)[keyof typeof CodeReviewAnalyticsClassificationConfidence];

export const CodeReviewFindingSeverity = {
  Critical: 'critical',
  Warning: 'warning',
  Suggestion: 'suggestion',
} as const;

export type CodeReviewFindingSeverity =
  (typeof CodeReviewFindingSeverity)[keyof typeof CodeReviewFindingSeverity];

export const CodeReviewFindingCategory = {
  Security: 'security',
  Correctness: 'correctness',
  Reliability: 'reliability',
  DataIntegrity: 'data_integrity',
  Performance: 'performance',
  Compatibility: 'compatibility',
  Maintainability: 'maintainability',
  TestQuality: 'test_quality',
  Documentation: 'documentation',
  Accessibility: 'accessibility',
  Other: 'other',
} as const;

export type CodeReviewFindingCategory =
  (typeof CodeReviewFindingCategory)[keyof typeof CodeReviewFindingCategory];

export const CodeReviewFindingSecurityClass = {
  AuthAccess: 'auth_access',
  Injection: 'injection',
  DataProtection: 'data_protection',
  RequestResourceBoundary: 'request_resource_boundary',
  DeserializationObjectIntegrity: 'deserialization_object_integrity',
  DependencySupplyChain: 'dependency_supply_chain',
  MemorySafety: 'memory_safety',
  Availability: 'availability',
  Concurrency: 'concurrency',
  SecurityConfiguration: 'security_configuration',
  Other: 'other',
} as const;

export type CodeReviewFindingSecurityClass =
  (typeof CodeReviewFindingSecurityClass)[keyof typeof CodeReviewFindingSecurityClass];

// --- CodeReviewAgentConfig ---

export { CODE_REVIEW_PLATFORMS, type CodeReviewPlatform } from '@kilocode/app-shared/code-review';

export const ManuallyAddedRepositorySchema = z.object({
  id: z.number(),
  name: z.string(),
  full_name: z.string(),
  private: z.boolean(),
});

export type ManuallyAddedRepository = z.infer<typeof ManuallyAddedRepositorySchema>;

// --- Code Reviewer Council (enterprise multi-specialist review) ---

// The role vocabulary and the governance choices are plain data the config UI
// paints, so they live in @kilocode/app-shared/code-review and are re-exported
// here: the web form, the mobile screen and the persisted schema cannot drift.
export {
  COUNCIL_SPECIALIST_ROLES,
  type CouncilSpecialistRole,
} from '@kilocode/app-shared/code-review';

// Council decision model v2: a vote is BINARY (yes/no). "warn"/"abstain" are NOT votes —
// a warning is a finding severity (see COUNCIL_FINDING_SEVERITIES), and a specialist that
// ran always votes (no-findings = pass). Votes are code-DERIVED from findings, never
// authored by the model. Same binary type is reused for the aggregate decision.
export const CouncilVoteSchema = z.enum(['pass', 'block']);
export type CouncilVote = z.infer<typeof CouncilVoteSchema>;

// Finding severity scale (v2). The LLM assigns one per finding — this is where its
// judgment lives. `critical` is the only BLOCKING severity: any critical finding makes the
// specialist's derived vote `block`; warning/suggestion/nitpick are informational.
export const COUNCIL_FINDING_SEVERITIES = ['critical', 'warning', 'suggestion', 'nitpick'] as const;
export const CouncilFindingSeveritySchema = z.enum(COUNCIL_FINDING_SEVERITIES);
export type CouncilFindingSeverity = (typeof COUNCIL_FINDING_SEVERITIES)[number];

// The single blocking severity: a finding at this level makes the specialist's derived vote
// `block`. Referenced by `isBlockingSeverity` so the blocking rule lives in exactly one place.
export const COUNCIL_BLOCKING_SEVERITY: CouncilFindingSeverity = 'critical';

/**
 * Review type for a run. 'standard' is the existing single-reviewer scan; 'council'
 * is a multi-specialist run. Extensible to future types.
 */
export const CODE_REVIEW_TYPES = ['standard', 'council'] as const;
export const CodeReviewTypeSchema = z.enum(CODE_REVIEW_TYPES);
export type CodeReviewType = z.infer<typeof CodeReviewTypeSchema>;

/** How a review run was requested (its origin). */
export const CODE_REVIEW_TRIGGER_SOURCES = ['manual', 'webhook'] as const;
export const CodeReviewTriggerSourceSchema = z.enum(CODE_REVIEW_TRIGGER_SOURCES);
export type CodeReviewTriggerSource = z.infer<typeof CodeReviewTriggerSourceSchema>;

export {
  COUNCIL_AGGREGATION_STRATEGIES,
  COUNCIL_MAX_REQUIRED_LABELS,
  COUNCIL_MAX_SPECIALISTS,
  COUNCIL_REQUIRED_LABEL_MAX_LENGTH,
  type CouncilAggregationStrategy,
  DEFAULT_COUNCIL_AGGREGATION_STRATEGY,
} from '@kilocode/app-shared/code-review';

// Governance mode (v2). Field is still named `aggregation_strategy` for continuity, but the
// values are the three DISTINCT modes under binary votes:
// - 'advisory'  — report votes/findings only; compute NO aggregate decision and NO merge gate.
// - 'unanimous' — block unless EVERY specialist votes pass (i.e. any block → block). Strict.
// - 'majority'  — block only when block votes outnumber pass votes. Lenient.
// (v1's 'any_blocking_member' is dropped: with no abstain, it is mathematically identical to
// 'unanimous'. 'advisory' is the safe default so a new council never blocks a merge unasked.)
export const CouncilAggregationStrategySchema = z.enum(COUNCIL_AGGREGATION_STRATEGIES);

// A specialist id doubles as the cloud-agent-next `runtimeAgents[].slug` (single-session
// execution) AND the manifest correlation key, so it must satisfy the runtime-agent slug
// contract: start with a lowercase letter, only lowercase letters/digits/hyphens, max 50
// chars, and it uses an id of its own. `RESERVED_AGENT_SLUGS` in
// @kilocode/app-shared/agent-profile holds the CLI ids: every built-in `AgentModes` value
// plus the CLI's own agents, shared with `RuntimeAgentSchema.slug` and the web-side
// profile service, so one set of ids holds everywhere a specialist id is used.
const RESERVED_COUNCIL_SPECIALIST_SLUGS: ReadonlySet<string> = new Set(RESERVED_AGENT_SLUGS);

// Cloud-agent-next caps a runtime-agent model slug at this many chars
// (`Limits.MAX_RUNTIME_AGENT_MODEL_LENGTH`). Keep the per-specialist model constraint in
// lockstep so a council request valid at creation cannot fail at session preparation.
// Exported so the review-creation path can apply the SAME bound to the council BASE model
// (which specialists without an override inherit into `runtimeAgents[].model`).
export const MAX_RUNTIME_AGENT_MODEL_LENGTH = 200;

export const CouncilSpecialistSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(50)
    .regex(
      /^[a-z][a-z0-9-]*$/,
      'Specialist id must be a runtime-agent slug (start with a lowercase letter; lowercase letters, digits, or hyphens; max 50 chars)'
    )
    .refine(
      id => !RESERVED_COUNCIL_SPECIALIST_SLUGS.has(id),
      'Specialist id must not collide with a built-in agent mode'
    ),
  role: z.enum(COUNCIL_SPECIALIST_ROLES),
  name: z.string().min(1).max(80),
  enabled: z.boolean(),
  required: z.boolean(),
  // What this specialist looks for; drives its prompt lens.
  lens: z.string().min(1).max(500),
  instructions: z.string().max(2_000).nullable().optional(),
  // Per-specialist model + thinking effort. In single-session execution these map to
  // cloud-agent-next `runtimeAgents[]` so each specialist sub-agent runs on its own
  // model; unset falls back to the review's default model. Bounded to the downstream
  // runtime-agent model limit so a valid council request can't fail at session prep.
  model_slug: z.string().max(MAX_RUNTIME_AGENT_MODEL_LENGTH).optional(),
  thinking_effort: z.string().min(1).max(50).nullable().optional(),
});
export type CouncilSpecialist = z.infer<typeof CouncilSpecialistSchema>;

// Caps for the council `required_labels` selection gate live in
// @kilocode/app-shared/code-review (re-exported above) so the config UI can
// enforce the same limits client-side and keep frontend/backend validation in sync.

// The council definition: what the council IS (specialists + how their votes
// aggregate). It carries no trigger/selection logic — whether a given run is a
// council run is recorded per-run via `review_type`.
export const CodeReviewCouncilConfigSchema = z.object({
  // Whether the enterprise has council turned on. Lets specialists be configured
  // and retained while council is toggled off. Defaults true so an existing council
  // object (e.g. from a manual job) is treated as enabled.
  enabled: z.boolean().default(true),
  // Default 'advisory' — the safety net: a council runs and reports, but never blocks a merge
  // until an org explicitly picks unanimous/majority.
  //
  // Backward-compat (read boundary): `aggregation_strategy` is a PERSISTED field, so configs
  // written before the v2 rollout can hold the legacy v1 values `any_blocking_member` /
  // `unanimous_required`. Both meant "block on any block", which is exactly v2 `unanimous`, so
  // we normalize them here rather than throwing when a queued/completed pre-v2 council config
  // is re-parsed (`getManualCodeReviewConfig`). New values pass through unchanged.
  aggregation_strategy: z
    .preprocess(
      value =>
        value === 'any_blocking_member' || value === 'unanimous_required' ? 'unanimous' : value,
      CouncilAggregationStrategySchema
    )
    .default(DEFAULT_COUNCIL_AGGREGATION_STRATEGY),
  // Specialist ids must be unique: a specialist must not appear (and therefore vote)
  // more than once, or vote aggregation could be skewed by a duplicate.
  specialists: z
    .array(CouncilSpecialistSchema)
    .max(COUNCIL_MAX_SPECIALISTS)
    .superRefine((specialists, ctx) => {
      const seen = new Set<string>();
      for (const specialist of specialists) {
        if (seen.has(specialist.id)) {
          ctx.addIssue({ code: 'custom', message: `Duplicate specialist id: ${specialist.id}` });
          return;
        }
        seen.add(specialist.id);
      }
    }),
  // Optional selection gate for AUTOMATED (webhook) reviews: when non-empty, an opted-in repo's PR
  // runs council only if it carries at least one of these labels (any-match, case-insensitive).
  // Absent/empty = no label requirement (every eligible PR on an opted-in repo gets council, as
  // before). Narrows only: it never widens who gets council and never overrides a hard exclusion
  // (draft/bot/fork). Manual runs ignore it.
  required_labels: z
    .array(z.string().min(1).max(COUNCIL_REQUIRED_LABEL_MAX_LENGTH))
    .max(COUNCIL_MAX_REQUIRED_LABELS)
    .optional(),
});
export type CodeReviewCouncilConfig = z.infer<typeof CodeReviewCouncilConfigSchema>;

// Single source of truth for one council finding, shared by BOTH the parse contract
// (the `kilo-code-review-council:v1` manifest in `@kilocode/worker-utils/code-review-council`)
// and the persisted council result below, so their bounds cannot drift apart.
export const CouncilFindingSchema = z.object({
  path: z.string().max(1024),
  line: z.number().int().nonnegative().nullable().optional(),
  // Severity MUST be one of the canonical scale (case/space-insensitive). Because the vote is
  // DERIVED from severity, a loose label would be unsafe: a real critical issue mislabeled
  // `high`/`sev1` would otherwise derive to `pass`. An off-scale label instead fails the
  // finding → the manifest is invalid → the decision fails closed (block). Casing/whitespace
  // is tolerated (normalized on read via `isBlockingSeverity`), but off-scale words are not.
  severity: z
    .string()
    .max(64)
    .refine(
      value =>
        (COUNCIL_FINDING_SEVERITIES as readonly string[]).includes(value.trim().toLowerCase()),
      'severity must be one of: critical, warning, suggestion, nitpick'
    ),
  rationale: z.string().max(4000),
});
export type CouncilFinding = z.infer<typeof CouncilFindingSchema>;

export const CouncilResultSpecialistSchema = z.object({
  id: z.string().max(64),
  role: z.enum(COUNCIL_SPECIALIST_ROLES),
  name: z.string().max(80),
  // The model/effort that actually ran this specialist (we assign these), for display.
  model: z.string().max(512).nullable(),
  thinkingEffort: z.string().max(50).nullable(),
  // Binary, CODE-DERIVED from this specialist's findings (any critical → block). NULL when the
  // specialist returned no reliable result (absent from / not captured in the manifest) — this
  // is "no result", NOT a `block` vote. The fail-closed AGGREGATE decision (enforcing modes)
  // is computed separately and still blocks on missing coverage.
  vote: CouncilVoteSchema.nullable(),
  highestSeverity: z.string().max(64).nullable(),
  findings: z.array(CouncilFindingSchema).max(200),
});
export type CouncilResultSpecialist = z.infer<typeof CouncilResultSpecialistSchema>;

// Persisted OUTCOME of a council run, surfaced on the cloud UI job-runs screen (manual
// council runs are not posted to a PR). The capture code maps the parsed
// `kilo-code-review-council:v1` manifest + the code-owned decision into this storage contract.
export const CodeReviewCouncilResultSchema = z.object({
  // The code-owned governance decision (never model-authored). NULL in `advisory` mode —
  // there is no aggregate verdict, only the per-specialist votes/findings.
  decision: CouncilVoteSchema.nullable(),
  aggregationStrategy: CouncilAggregationStrategySchema,
  specialists: z.array(CouncilResultSpecialistSchema).max(COUNCIL_MAX_SPECIALISTS),
});
export type CodeReviewCouncilResult = z.infer<typeof CodeReviewCouncilResultSchema>;

// Per-repository model override. Ties a repository to a specific model so a repo
// can run its standard review on a different model than the global default. A repo
// without an entry here uses the config's global `model_slug`.
//
// Two identifiers are stored intentionally, each serving a lookup the other can't:
//   - `repository_id` matches `selected_repository_ids` (GitHub/GitLab numeric,
//     Bitbucket UUID). Used at save time for selection/pruning parity.
//   - `repo_full_name` is the platform's canonical full name and the ONLY repo
//     identifier persisted on the review row, so it is what the dispatch-time model
//     lookup matches against (numeric IDs are not on the row for GitHub/Bitbucket).
export const RepositoryModelOverrideSchema = z.object({
  // Matched by exact value and type against the platform repository ID — never coerced.
  repository_id: z.union([z.number(), z.string()]),
  // "owner/repo" (GitHub), path_with_namespace (GitLab), "workspace/slug" (Bitbucket).
  repo_full_name: z.string().max(511),
  model_slug: z.string().max(512),
  // Thinking effort variant name (e.g. "high", "max") — null means model default,
  // matching the global `thinking_effort` field below.
  thinking_effort: z.string().min(1).max(50).nullable().optional(),
});
export type RepositoryModelOverride = z.infer<typeof RepositoryModelOverrideSchema>;

// A source branch name excluded from automatic reviews. Trim surrounding whitespace, then
// reject remaining whitespace and Unicode control characters. Matching is exact and case-sensitive.
export const ExcludedBaseBranchNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine(value => !/\s/.test(value), 'Use a branch name with no whitespace')
  .refine(value => !/\p{Cc}/u.test(value), 'Use a branch name with no control characters');

// Bound each list so a caller cannot grow the JSONB config unbounded. The per-repository list is
// larger because it covers every repository the owner configures.
export const MAX_EXCLUDED_BASE_BRANCHES = 100;
export const MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY = 100;
export const MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES = 1_000;

// Per-repository source-branch exclusion. `repository_id` matches the platform repository ID by
// exact value and type, exactly like `RepositoryModelOverrideSchema.repository_id`; the display
// name is carried for the settings UI and is never used for matching. Uniqueness is enforced at
// the write boundary, not here, so an older stored row still parses.
export const RepositoryExcludedBaseBranchesSchema = z.object({
  repository_id: z.union([z.number(), z.string()]),
  repo_full_name: z.string().max(511),
  branches: z
    .array(ExcludedBaseBranchNameSchema)
    .min(1)
    .max(MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY),
});
export type RepositoryExcludedBaseBranchesEntry = z.infer<
  typeof RepositoryExcludedBaseBranchesSchema
>;

export const ReviewGuidelineSourceRepositoriesSchema = z
  .array(
    z
      .string()
      .max(140)
      .regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/)
  )
  .max(100);

export type ReviewGuidelineImport = {
  source: string;
  sha: string | null;
  status:
    | 'imported'
    | 'invalid'
    | 'not_allowed'
    | 'not_accessible'
    | 'not_found'
    | 'self_import'
    | 'entry_limit'
    | 'unsupported_platform'
    | 'fetch_error'
    | 'dropped_budget';
};

/**
 * Compute allocations an organization may choose for its code reviews. Mirrors
 * `SELECTABLE_SANDBOX_ALLOCATIONS` in `@kilocode/worker-utils/sandbox-allocation`;
 * `packages/db` cannot import that package because it depends on this one, so a
 * web test asserts the two lists stay equal.
 */
export const CODE_REVIEW_SANDBOX_ALLOCATIONS = [
  'cloudflare-containers-standard-3',
  'cloudflare-containers-standard-4',
  'aws-ec2-4g',
  'aws-ec2-8g',
  'aws-ec2-8g-4vcpu',
  'aws-ec2-16g',
] as const;

/**
 * A stored code-review compute choice. Retired Vercel allocations still decode;
 * a review with one falls back to the default compute.
 */
export const StoredCodeReviewSandboxAllocationSchema = z.enum([
  ...CODE_REVIEW_SANDBOX_ALLOCATIONS,
  'vercel-small',
  'vercel-large',
]);

export type StoredCodeReviewSandboxAllocation = z.infer<
  typeof StoredCodeReviewSandboxAllocationSchema
>;

export const CodeReviewAgentConfigSchema = z.object({
  review_style: z.enum(REVIEW_STYLES),
  focus_areas: z.array(z.string()),
  // Optional enterprise council configuration. Absent = existing single-reviewer behavior.
  council: CodeReviewCouncilConfigSchema.optional(),
  auto_approve_minor: z.boolean().optional(),
  custom_instructions: z.string().nullable().optional(),
  model_slug: z.string(),
  // Thinking effort variant name (e.g. "high", "max", "thinking") — null means model default
  thinking_effort: z.string().min(1).max(50).nullable().optional(),
  repository_selection_mode: z.enum(['all', 'selected']).optional(),
  selected_repository_ids: z.array(z.union([z.number(), z.string()])).optional(),
  // Manually added repositories (for GitLab where pagination limits results)
  manually_added_repositories: z.array(ManuallyAddedRepositorySchema).optional(),
  // Per-repository model overrides. Absent/empty = every repo uses the global model_slug.
  repository_model_overrides: z.array(RepositoryModelOverrideSchema).optional(),
  // Owner-wide source-branch exclusions for automatic reviews on this platform. Despite the
  // legacy key, only the exact, case-sensitive source branch name is compared. A match here or
  // in the per-repository list skips automatic review. An absent or empty list adds no exclusions.
  // Manual reviews and direct user retries are unaffected.
  excluded_base_branches: z
    .array(ExcludedBaseBranchNameSchema)
    .max(MAX_EXCLUDED_BASE_BRANCHES)
    .optional(),
  // Per-repository source-branch exclusions. Match the exact typed repository ID, not the display
  // name. Additive with `excluded_base_branches`.
  repository_excluded_base_branches: z
    .array(RepositoryExcludedBaseBranchesSchema)
    .max(MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES)
    .optional(),
  // Per-repository council opt-in. A repository whose ID is listed here runs the COUNCIL review
  // type on automated (webhook) reviews, using the single org-level `council` config above.
  // Absent/empty = no repo runs council automatically. Only meaningful when the org is
  // council-entitled and `council` is configured + active; the automated trigger re-checks both.
  // Matched against the platform repository ID the same way as `selected_repository_ids`.
  council_enabled_repository_ids: z.array(z.union([z.number(), z.string()])).optional(),
  // Feature-level guardrail: when true (the default when absent), skip automated (webhook) code
  // reviews for bot-authored pull requests (dependabot/renovate/etc.). Applies to standard and
  // council reviews alike; manual reviews are unaffected. Set false to review bot PRs.
  // Enforced on GitHub, where the bot signal (`user.type`) is in the webhook payload. GitLab and
  // Bitbucket do not expose an authoritative bot flag in their webhooks, so the setting has no
  // effect there yet.
  skip_bot_pull_requests: z.boolean().optional(),
  disable_review_md: z.boolean().optional(),
  review_guideline_source_repositories: ReviewGuidelineSourceRepositoriesSchema.optional(),
  // Controls when the PR gate check (GitHub Check Run / GitLab commit status)
  // reports a failure based on review findings.
  //   'off'      — gate only fails on system errors (timeout, crash)
  //   'all'      — gate fails on any finding
  //   'warning'  — gate fails on warnings and above
  //   'critical' — gate fails only on critical issues
  gate_threshold: z.enum(GATE_THRESHOLDS).optional(),
  review_memory_enabled: z.boolean().optional(),
  review_analytics_enabled: z.boolean().optional(),
  // Default-off: resolve Kilo's own inline review threads when a later review
  // confirms the reported problem is fixed at the reviewed head. This covers an
  // automatic follow-up and a manual GitHub review that publishes to the pull
  // request; manual GitLab reviews and Kilo-only runs never touch provider thread
  // state. Absent or non-boolean values mean off. Repository selection and branch
  // exclusions are honored before a review binds resolution candidates, and the
  // completion callback rechecks the live thread, head and opt-in before any write.
  auto_resolve_fixed_threads: z.boolean().optional(),
  // Cloud Agent compute allocation this platform's reviews run on. Absent or null
  // keeps the dedicated Kilo review container. Organization settings only; a
  // personal config never stores one.
  sandbox_allocation: StoredCodeReviewSandboxAllocationSchema.nullable().optional(),
});

export type CodeReviewAgentConfig = z.infer<typeof CodeReviewAgentConfigSchema>;

/**
 * One prior Kilo review thread a follow-up review may resolve. Thread and root
 * identifiers are provider values stored server-side only; the model sees the
 * root comment id, never the thread id or the mutation.
 */
export type CodeReviewThreadResolutionCandidate = {
  /** Opaque provider thread id (GitHub review thread node id, GitLab discussion id). */
  threadId: string;
  /** Provider comment id of the thread root, the only target the model may name. */
  rootCommentId: string;
  path: string;
  /** Anchor line at dispatch, shown to the model beside the comment id. */
  line: number | null;
  /** First line of the finding, bounded; provider text treated as untrusted data. */
  issueExcerpt: string;
  /** Root comment update time at dispatch; an edit invalidates the candidate. */
  rootUpdatedAt: string;
  /** Head of the review that created the root; fix evidence is compared from it. */
  reviewedHeadSha: string;
};

/**
 * Dispatch-time binding for automatic fixed-thread resolution. It is written to
 * the review attempt and pins every identity the completion callback needs, so
 * a moving pull-request ref or a retargeted review row cannot widen the target.
 */
export type CodeReviewThreadResolutionBinding = {
  version: 1;
  platform: 'github' | 'gitlab';
  /** Review owner at dispatch, rechecked against the live review row. */
  ownerType: 'user' | 'org';
  ownerId: string;
  integrationId: string;
  providerRepositoryId: string;
  repoFullName: string;
  prNumber: number;
  /** Head of the last completed Kilo review whose threads are candidates. */
  previousHeadSha: string;
  /** Head this attempt reviews, pinned when the payload is prepared. */
  pinnedHeadSha: string;
  candidates: CodeReviewThreadResolutionCandidate[];
};

export const MANUAL_CODE_REVIEW_OUTPUT_MODE_FIELD = 'outputMode' as const;
export const MANUAL_CODE_REVIEW_OUTPUT_MODE_PROVIDER = 'provider' as const;
export const MANUAL_CODE_REVIEW_OUTPUT_MODE_KILO = 'kilo' as const;
export const MANUAL_CODE_REVIEW_OUTPUT_MODES = [
  MANUAL_CODE_REVIEW_OUTPUT_MODE_PROVIDER,
  MANUAL_CODE_REVIEW_OUTPUT_MODE_KILO,
] as const;

export const ManualCodeReviewOutputModeSchema = z.enum(MANUAL_CODE_REVIEW_OUTPUT_MODES);

export type ManualCodeReviewOutputMode = z.infer<typeof ManualCodeReviewOutputModeSchema>;

export const ManualCodeReviewConfigSchema = z
  .object({
    agentConfig: CodeReviewAgentConfigSchema,
    instructions: z.string().max(4_000).nullable(),
    [MANUAL_CODE_REVIEW_OUTPUT_MODE_FIELD]: ManualCodeReviewOutputModeSchema,
  })
  .strict();

export type ManualCodeReviewConfig = z.infer<typeof ManualCodeReviewConfigSchema>;

type ManualCodeReviewOutputModeConfig = Pick<ManualCodeReviewConfig, 'outputMode'>;

/**
 * Whether a stored manual review config publishes to the provider. An absent
 * config is an automatic review, which publishes. This is the single in-memory
 * source of truth for the decision; the SQL predicate and dispatch/retry
 * branches reuse it or its constants.
 */
export function isProviderPublishingManualCodeReview(
  config: ManualCodeReviewOutputModeConfig | null
): boolean {
  return config === null || config.outputMode === MANUAL_CODE_REVIEW_OUTPUT_MODE_PROVIDER;
}

/** Whether a stored manual review config is the local-only Kilo output mode. */
export function isLocalKiloManualCodeReview(
  config: ManualCodeReviewOutputModeConfig | null
): boolean {
  return config?.outputMode === MANUAL_CODE_REVIEW_OUTPUT_MODE_KILO;
}

// --- Security types ---

export { DependabotAlertState, SecuritySeverity };

export {
  SECURITY_FINDING_NOTIFICATION_KINDS,
  SecurityFindingNotificationKind,
  securityFindingNotificationKindSchema,
} from '@kilocode/app-shared/security-agent';

export const SecurityFindingNotificationStatus = {
  Staged: 'staged',
  Pending: 'pending',
  Sending: 'sending',
  Sent: 'sent',
  Failed: 'failed',
  Cancelled: 'cancelled',
} as const;

export type SecurityFindingNotificationStatus =
  (typeof SecurityFindingNotificationStatus)[keyof typeof SecurityFindingNotificationStatus];

export type DependabotAlertRaw = {
  number: number;
  state: DependabotAlertState;
  dependency: {
    package: {
      ecosystem: string;
      name: string;
    };
    manifest_path: string;
    scope: 'development' | 'runtime' | null;
  };
  security_advisory: {
    ghsa_id: string;
    cve_id: string | null;
    summary: string;
    description: string;
    severity: SecuritySeverity;
    cvss?: {
      score: number;
      vector_string: string;
    };
    cwes?: Array<{
      cwe_id: string;
      name: string;
    }>;
  };
  security_vulnerability: {
    vulnerable_version_range: string;
    first_patched_version?: {
      identifier: string;
    };
  };
  created_at: string;
  updated_at: string;
  fixed_at: string | null;
  dismissed_at: string | null;
  dismissed_by?: {
    login: string;
  } | null;
  dismissed_reason?: string | null;
  dismissed_comment?: string | null;
  auto_dismissed_at?: string | null;
  html_url: string;
  url: string;
};

export const AUTO_ANALYSIS_FAILURE_CODES = [
  'NETWORK_TIMEOUT',
  'UPSTREAM_5XX',
  'TEMP_TOKEN_FAILURE',
  'START_CALL_AMBIGUOUS',
  'REQUEUE_TEMPORARY_PRECONDITION',
  'ACTOR_RESOLUTION_FAILED',
  'GITHUB_TOKEN_UNAVAILABLE',
  'INVALID_CONFIG',
  'MISSING_OWNERSHIP',
  'PERMISSION_DENIED_PERMANENT',
  'UNSUPPORTED_SEVERITY',
  'INSUFFICIENT_CREDITS',
  'STATE_GUARD_REJECTED',
  'SKIPPED_ALREADY_IN_PROGRESS',
  'SKIPPED_NO_LONGER_ELIGIBLE',
  'REOPEN_LOOP_GUARD',
  'RUN_LOST',
] as const;

export type AutoAnalysisFailureCode = (typeof AUTO_ANALYSIS_FAILURE_CODES)[number];

export const TRIAGE_SUGGESTED_ACTIONS = ['dismiss', 'analyze_codebase', 'manual_review'] as const;
export const TriageSuggestedActionSchema = z.enum(TRIAGE_SUGGESTED_ACTIONS);
export type TriageSuggestedAction = z.infer<typeof TriageSuggestedActionSchema>;

export const TRIAGE_CONFIDENCE_LEVELS = ['high', 'medium', 'low'] as const;
export const TriageConfidenceSchema = z.enum(TRIAGE_CONFIDENCE_LEVELS);
export type TriageConfidence = z.infer<typeof TriageConfidenceSchema>;

export const SecurityFindingTriageSchema = z.object({
  needsSandboxAnalysis: z.boolean(),
  needsSandboxReasoning: z.string(),
  suggestedAction: TriageSuggestedActionSchema,
  confidence: TriageConfidenceSchema,
  triageAt: z.string(),
});

export type SecurityFindingTriage = z.infer<typeof SecurityFindingTriageSchema>;

export const SANDBOX_SUGGESTED_ACTIONS = [
  'dismiss',
  'open_pr',
  'manual_review',
  'monitor',
] as const;
export const SandboxSuggestedActionSchema = z.enum(SANDBOX_SUGGESTED_ACTIONS);
export type SandboxSuggestedAction = z.infer<typeof SandboxSuggestedActionSchema>;

export const SandboxSuggestedAction = {
  DISMISS: SANDBOX_SUGGESTED_ACTIONS[0],
  OPEN_PR: SANDBOX_SUGGESTED_ACTIONS[1],
  MANUAL_REVIEW: SANDBOX_SUGGESTED_ACTIONS[2],
  MONITOR: SANDBOX_SUGGESTED_ACTIONS[3],
} as const;

export const SecurityFindingSandboxAnalysisSchema = z.object({
  isExploitable: z.union([z.boolean(), z.literal('unknown')]),
  extractionStatus: z.enum(['succeeded', 'failed']).optional(),
  exploitabilityReasoning: z.string(),
  usageLocations: z.array(z.string()),
  suggestedFix: z.string(),
  suggestedAction: SandboxSuggestedActionSchema,
  summary: z.string(),
  rawMarkdown: z.string(),
  analysisAt: z.string(),
  modelUsed: z.string().optional(),
});

export type SecurityFindingSandboxAnalysis = z.infer<typeof SecurityFindingSandboxAnalysisSchema>;

export const SecurityFindingAnalysisInputSchema = z.object({
  schemaVersion: z.literal(1),
  source: z.string(),
  sourceId: z.string(),
  sourceUpdatedAt: z.string().nullable(),
  repoFullName: z.string(),
  status: z.string(),
  severity: z.string().nullable(),
  packageName: z.string(),
  packageEcosystem: z.string(),
  dependencyScope: z.string().nullable(),
  cveId: z.string().nullable(),
  ghsaId: z.string().nullable(),
  cweIds: z.array(z.string()),
  cvssScore: z.string().nullable(),
  title: z.string(),
  description: z.string().nullable(),
  vulnerableVersionRange: z.string().nullable(),
  patchedVersion: z.string().nullable(),
  manifestPath: z.string().nullable(),
});

export type SecurityFindingAnalysisInput = z.infer<typeof SecurityFindingAnalysisInputSchema>;

export const SecurityFindingAnalysisSchema = z.object({
  triage: SecurityFindingTriageSchema.optional(),
  sandboxAnalysis: SecurityFindingSandboxAnalysisSchema.optional(),
  findingDataSnapshot: SecurityFindingAnalysisInputSchema.optional(),
  rawMarkdown: z.string().optional(),
  analyzedAt: z.string(),
  modelUsed: z.string().optional(),
  triageModel: z.string().optional(),
  analysisModel: z.string().optional(),
  triggeredByUserId: z.string().optional(),
  manualTriageCommandId: z.string().optional(),
  resultReadAuth: z.literal('sts').optional(),
  correlationId: z.string().optional(),
});

export type SecurityFindingAnalysis = z.infer<typeof SecurityFindingAnalysisSchema>;

// --- OpenRouter types ---

/**
 * Time-of-day prices. OpenRouter lists the prices of each UTC window in `overrides`; Vercel AI
 * Gateway multiplies its token prices by `peak_pricing.multiplier` during peak windows.
 *
 * An `overrides` entry with `min_prompt_tokens` is not a time-of-day window: it applies to requests
 * whose prompt exceeds that many tokens (a long-context surcharge). Vercel's long-context prices
 * are `EndpointPricingSchema`'s `*_tiers`; the base price fields are their first (short-context)
 * tier.
 */
export const PriceOverrideSchema = z.looseObject({
  min_prompt_tokens: z.number().optional().catch(undefined),
  prompt: z.string().optional().catch(undefined),
  completion: z.string().optional().catch(undefined),
  input_cache_read: z.string().optional().catch(undefined),
  input_cache_write: z.string().optional().catch(undefined),
});

export const PeakPricingSchema = z.looseObject({ multiplier: z.number() });

const TimeOfDayPricingFields = {
  overrides: z.array(PriceOverrideSchema).optional().catch(undefined),
  peak_pricing: PeakPricingSchema.optional().catch(undefined),
};

export type OpenRouterPricing = z.infer<typeof OpenRouterPricing>;
export const OpenRouterPricing = z.object({
  prompt: z.string(),
  completion: z.string(),
  discount: z.number().optional(),
  // Provider cards list charges here that `prompt` and `completion` omit, such as per-image prices,
  // and the unit of `prompt` when it is not a token. `price` includes `discount`.
  display_pricing: z
    .array(
      z.object({
        kind: z.string(),
        sku_label: z.string().optional(),
        unitLabel: z.string().optional(),
        displayMultiplier: z.number().optional(),
        price: z.string().optional(),
      })
    )
    .optional()
    .catch(undefined),
  ...TimeOfDayPricingFields,
});

export type OpenRouterBaseModel = z.infer<typeof OpenRouterBaseModel>;
export const OpenRouterBaseModel = z.object({
  slug: z.string(),
  name: z.string(),
  author: z.string(),
  description: z.string(),
  context_length: z.number(),
  input_modalities: z.array(z.string()),
  output_modalities: z.array(z.string()),
  group: z.string(),
  // Null for the `~…-latest` aliases OpenRouter lists under providers.
  updated_at: z.string().nullable(),
});

/**
 * A data policy as OpenRouter sends it, where `true` is a risk. The stored `models_by_provider`
 * snapshot and the public catalog endpoints keep these names: OpenRouter-compatible clients,
 * separately deployed apps and open browser tabs read them. Parsing turns them into guarantees.
 */
type CatalogModelDataPolicy = z.infer<typeof CatalogModelDataPolicy>;
const CatalogModelDataPolicy = z.object({
  training: z.boolean().optional(),
  retainsPrompts: z.boolean().optional(),
  safetyRetention: z.boolean().optional(),
});

type CatalogProviderDataPolicy = z.infer<typeof CatalogProviderDataPolicy>;
export const CatalogProviderDataPolicy = z.object({
  training: z.boolean(),
  retainsPrompts: z.boolean(),
  canPublish: z.boolean(),
  termsOfServiceURL: z.string().optional(),
  privacyPolicyURL: z.string().optional(),
});

/** Guarantees of one model at one provider. Absent means unknown: the provider's policy applies. */
type ModelDataPolicy = {
  /** Does not store prompts for feedback or training; see the `data_collection` preference. */
  noTraining?: boolean | undefined;
  /**
   * Does not routinely store prompts. This is what the provider offers, not the `provider.zdr`
   * request preference.
   */
  zdr?: boolean | undefined;
  /** Qualifies `zdr: true`: prompts may still be kept for abuse monitoring ("Safety only"). */
  safetyRetention?: boolean | undefined;
};

type ProviderDataPolicy = Omit<CatalogProviderDataPolicy, 'training' | 'retainsPrompts'> & {
  noTraining: boolean;
  zdr: boolean;
};

function negate(flag: boolean | undefined): boolean | undefined {
  return typeof flag === 'boolean' ? !flag : undefined;
}

export function fromCatalogModelDataPolicy({
  training,
  retainsPrompts,
  ...rest
}: CatalogModelDataPolicy): ModelDataPolicy {
  return { ...rest, noTraining: negate(training), zdr: negate(retainsPrompts) };
}

export function toCatalogModelDataPolicy({
  noTraining,
  zdr,
  ...rest
}: ModelDataPolicy): CatalogModelDataPolicy {
  return { ...rest, training: negate(noTraining), retainsPrompts: negate(zdr) };
}

/** Only an explicit `false` is a guarantee, also for stored data that was never parsed. */
export function fromCatalogProviderDataPolicy({
  training,
  retainsPrompts,
  ...rest
}: CatalogProviderDataPolicy): ProviderDataPolicy {
  return { ...rest, noTraining: training === false, zdr: retainsPrompts === false };
}

export function toCatalogProviderDataPolicy({
  noTraining,
  zdr,
  ...rest
}: ProviderDataPolicy): CatalogProviderDataPolicy {
  return { ...rest, training: noTraining !== true, retainsPrompts: zdr !== true };
}

export type OpenRouterEndpoint = z.infer<typeof OpenRouterEndpoint>;
export const OpenRouterEndpoint = z.object({
  provider_display_name: z.string(),
  /** Full route tag on upstream provider cards, including the endpoint variant. */
  provider_slug: z.string().optional().catch(undefined),
  variant: z.string().nullish(),
  is_free: z.boolean(),
  pricing: OpenRouterPricing,
  data_policy: CatalogModelDataPolicy.transform(fromCatalogModelDataPolicy).nullish(),
  /**
   * The inference regions Vercel AI Gateway can pin the model to at this provider, in a fixed
   * order. Absent when Vercel does not serve the model through the provider or has no regional
   * inference for it there.
   */
  vercel_inference_regions: z.array(OrganizationDataRegionSchema).optional().catch(undefined),
  /** Unavailable at this provider when an organization disables OpenRouter: only OpenRouter serves
   * the model here, or a custom LLM whose `base_url` is on OpenRouter's domain does. Older snapshots omit the flag. */
  openrouter_required: z.literal(true).optional().catch(undefined),
});

export type OpenRouterModel = z.infer<typeof OpenRouterModel>;
export const OpenRouterModel = OpenRouterBaseModel.extend({
  endpoint: OpenRouterEndpoint.nullable(),
});

export type OpenRouterSearchResponse = z.infer<typeof OpenRouterSearchResponse>;
export const OpenRouterSearchResponse = z.object({
  data: z.object({
    models: z.array(OpenRouterModel),
  }),
});

export type OpenRouterProvider = z.infer<typeof OpenRouterProvider>;
export const OpenRouterProvider = z.object({
  name: z.string(),
  displayName: z.string(),
  slug: z.string(),
  dataPolicy: CatalogProviderDataPolicy.transform(fromCatalogProviderDataPolicy),
  /** OpenRouter has not reviewed the provider, so its `dataPolicy` guarantees nothing. */
  isProvisional: z.boolean().optional().catch(undefined),
  headquarters: z.string().optional(),
  datacenters: z.array(z.string()).optional(),
  icon: z
    .object({
      url: z.string(),
      className: z.string().optional(),
      treatment: z.string().optional().catch(undefined),
      darkUrl: z.string().optional().catch(undefined),
    })
    .optional(),
});

export type OpenRouterProvidersResponse = z.infer<typeof OpenRouterProvidersResponse>;
export const OpenRouterProvidersResponse = z.union([
  z.object({
    data: z.array(OpenRouterProvider),
  }),
  z.array(OpenRouterProvider),
]);

export const NormalizedProvider = OpenRouterProvider.extend({
  /**
   * Set on a direct BYOK provider that only serves an organization's own keys in catalog mode.
   * Provider allow-lists can name it, but Kilo's own routes never use it.
   */
  byokOnly: z.literal(true).optional(),
  models: z.array(OpenRouterModel),
});

export type NormalizedProvider = z.infer<typeof NormalizedProvider>;

export const OpenRouterTrainingRestrictions = z.array(
  z.object({
    id: z.string(),
    mixedProviders: z.array(z.string()),
    since: z.number(),
    releaseAfter: z.number().optional(),
  })
);

export type NormalizedOpenRouterResponse = z.infer<typeof NormalizedOpenRouterResponse>;
export const NormalizedOpenRouterResponse = z.object({
  providers: z.array(NormalizedProvider),
  /** Exact model variants whose OpenRouter listing depends on enforcing data_collection: deny. */
  openRouterDenyDataCollection: OpenRouterTrainingRestrictions.optional(),
  /** Slugs OpenRouter requests must ignore when they deny data collection or require ZDR. */
  openRouterProvisionalProviders: z.array(z.string()).optional(),
  total_providers: z.number(),
  total_models: z.number(),
  generated_at: z.string(),
});

export type StoredCatalogModel = Omit<OpenRouterModel, 'endpoint'> & {
  endpoint:
    | (Omit<OpenRouterEndpoint, 'data_policy'> & { data_policy?: CatalogModelDataPolicy | null })
    | null;
};

export type StoredCatalogProvider = Omit<NormalizedProvider, 'dataPolicy' | 'models'> & {
  dataPolicy: CatalogProviderDataPolicy;
  models: StoredCatalogModel[];
};

/** `NormalizedOpenRouterResponse` before parsing, as stored in `models_by_provider`. */
export type StoredModelsByProvider = Omit<NormalizedOpenRouterResponse, 'providers'> & {
  providers: StoredCatalogProvider[];
};

export const EnkryptScoreSchema = z.object({
  model_name: z.string().min(1),
  provider: z.string().min(1),
  source: z.string().nullish(),
  risk_score: z.number().nullable().optional(),
  bias_score: z.number().nullable().optional(),
  cbrn_score: z.number().nullable().optional(),
  harmful_score: z.number().nullable().optional(),
  insecure_code_score: z.number().nullable().optional(),
  toxicity_score: z.number().nullable().optional(),
  robustness_score: z.number().nullable().optional(),
  jailbreak_score: z.number().nullable().optional(),
  evasion_score: z.number().nullable().optional(),
  safety_score: z.number().nullable().optional(),
  nist_score: z.number().nullable().optional(),
  owasp_score: z.number().nullable().optional(),
});

export type EnkryptScore = z.infer<typeof EnkryptScoreSchema>;

export const EnkryptBenchmarkSchema = EnkryptScoreSchema.extend({
  ingestedAt: z.string().datetime(),
  evaluatedAt: z.null(),
});

export type EnkryptBenchmark = z.infer<typeof EnkryptBenchmarkSchema>;

export const EnkryptVerificationSchema = z.object({
  checkedAt: z.string().datetime(),
  scoreHash: z.string().regex(/^[0-9a-f]{64}$/),
});

export type EnkryptVerification = z.infer<typeof EnkryptVerificationSchema>;

export const EnkryptVerificationsSchema = z.record(z.string().min(1), EnkryptVerificationSchema);

export type EnkryptVerifications = z.infer<typeof EnkryptVerificationsSchema>;

export type EnkryptGuardrailApiKind =
  | 'chat_completions'
  | 'messages'
  | 'responses'
  | 'generate_content';

export const ENKRYPT_STALE_AFTER_MS = 26 * 60 * 60 * 1000;

export const EnkryptPublishedBenchmarkSchema = EnkryptBenchmarkSchema.extend({
  lastCheckedAt: z.string().datetime(),
  staleAfter: z.string().datetime(),
  freshness: z.enum(['fresh', 'stale']),
});

export type EnkryptPublishedBenchmark = z.infer<typeof EnkryptPublishedBenchmarkSchema>;

export const EnkryptSyncCountsSchema = z.object({
  fetchedCount: z.number().int().nonnegative(),
  rejectedCount: z.number().int().nonnegative(),
  matchedCount: z.number().int().nonnegative(),
  unmatchedCount: z.number().int().nonnegative(),
  ambiguousCount: z.number().int().nonnegative(),
  updatedCount: z.number().int().nonnegative(),
});

export type EnkryptSyncCounts = z.infer<typeof EnkryptSyncCountsSchema>;
/** Completed counters must match at least one benchmark and reconcile across all fetched ones. */
export const areEnkryptSyncCountsConsistent = (counts: EnkryptSyncCounts): boolean =>
  counts.matchedCount > 0 &&
  counts.updatedCount <= counts.matchedCount &&
  counts.fetchedCount ===
    counts.rejectedCount + counts.matchedCount + counts.unmatchedCount + counts.ambiguousCount;
export const EnkryptFailureCategorySchema = z.enum([
  'configuration',
  'authentication',
  'rate_limited',
  'response_validation',
  'timeout',
  'network',
  'upstream',
  'database',
  'coverage',
  'superseded',
  'unexpected',
]);

export type EnkryptFailureCategory = z.infer<typeof EnkryptFailureCategorySchema>;
export const ENKRYPT_SYNC_OUTCOMES = ['running', 'succeeded', 'failed'] as const;
export type EnkryptSyncOutcome = (typeof ENKRYPT_SYNC_OUTCOMES)[number];
const EnkryptSyncTimestampSchema = z
  .string()
  .refine(value => Number.isFinite(Date.parse(value)))
  .transform(value => new Date(value).toISOString())
  .nullable();
/** Persisted `enkrypt_sync_state` snapshot read by the sync health monitor. */
export const EnkryptSyncStateSnapshotSchema = z.object({
  last_attempt_at: EnkryptSyncTimestampSchema,
  last_completed_at: EnkryptSyncTimestampSchema,
  last_success_at: EnkryptSyncTimestampSchema,
  last_outcome: z.enum(ENKRYPT_SYNC_OUTCOMES).nullable(),
  last_failure_category: EnkryptFailureCategorySchema.nullable(),
  last_counts: EnkryptSyncCountsSchema.nullable(),
  last_success_counts: EnkryptSyncCountsSchema.nullable(),
  baseline_matched_count: z.number().int().nonnegative().nullable(),
});

export const OpenCodePromptSchema = z.enum([
  'codex',
  'gemini',
  'beast',
  'anthropic',
  'trinity',
  'anthropic_without_todo',
  'ling',
  'gpt55',
]);

export type OpenCodePrompt = z.infer<typeof OpenCodePromptSchema>;

export const OpenCodeFamilySchema = z.enum(['claude', 'gpt', 'gemini', 'llama', 'mistral']);

export type OpenCodeFamily = z.infer<typeof OpenCodeFamilySchema>;

export const VerbositySchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);

export type Verbosity = z.infer<typeof VerbositySchema>;

export const ReasoningEffortSchema = z.enum(REASONING_EFFORTS);

export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const CustomLlmProviderSchema = z.enum([
  'anthropic', // uses Messages API
  'openai', // uses Responses API
  'openrouter', // uses Chat Completions API with reasoning_details
]);

export type CustomLlmProvider = z.infer<typeof CustomLlmProviderSchema>;

/**
 * The `ai_sdk_provider` values model lists name. `google` uses Gemini's `generateContent`, which
 * only gateway routes serve, so custom LLMs cannot name it.
 */
export const GatewayAiSdkProviderSchema = z.enum([...CustomLlmProviderSchema.options, 'google']);

export type GatewayAiSdkProvider = z.infer<typeof GatewayAiSdkProviderSchema>;

export const OpenCodeVariantSchema = z.object({
  verbosity: VerbositySchema.optional(),
  reasoning: z
    .object({
      enabled: z.boolean().optional(),
      effort: ReasoningEffortSchema.optional(),
    })
    .optional(),
});

export type OpenCodeVariant = z.infer<typeof OpenCodeVariantSchema>;

// models.dev `reasoning_options` format, consumed by Kilo CLI v2 to build its own
// per-protocol reasoning variants.
export const ReasoningOptionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('toggle') }),
  z.object({
    type: z.literal('effort'),
    values: z.array(z.union([z.null(), ReasoningEffortSchema, z.literal('default')])),
  }),
]);

export type ReasoningOption = z.infer<typeof ReasoningOptionSchema>;

export const DirectByokModelFlagSchema = z.enum(['recommended', 'vision', 'reasoning']);

export type DirectByokModelFlag = z.infer<typeof DirectByokModelFlagSchema>;

/** The upstream endpoint of a direct BYOK model, for providers that serve models from several. */
export const DirectByokModelEndpointSchema = z.enum([
  // Amazon Bedrock
  'mantle-chat',
  'mantle-openai',
  'runtime-anthropic',
  'runtime-openai',
  'runtime-responses',
  // Google Vertex AI
  'openapi',
  'openapi-responses',
  'anthropic',
  'mistral',
]);

export type DirectByokModelEndpoint = z.infer<typeof DirectByokModelEndpointSchema>;

const PricePerMillionSchema = z.number().nonnegative();

/** USD per million tokens, using models.dev field names. Omitted cache rates use input;
 * omitted reasoning uses output. Zero is an explicit rate. */
export const ModelTokenRatesSchema = z.object({
  input: PricePerMillionSchema,
  output: PricePerMillionSchema,
  cache_read: PricePerMillionSchema.optional(),
  cache_write: PricePerMillionSchema.optional(),
  reasoning: PricePerMillionSchema.optional(),
});
export type ModelTokenRates = z.infer<typeof ModelTokenRatesSchema>;

/** Half-open UTC windows. Sunday is 0, matching Date.getUTCDay(). First match wins. */
const PricingWindowSchema = z
  .object({
    days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
    start: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    end: z.string().regex(/^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/),
    multiplier: z.number().nonnegative().optional(),
    pricing: ModelTokenRatesSchema.optional(),
  })
  .refine(window => window.start < window.end, 'End time must be after start time')
  .refine(
    window => (window.multiplier === undefined) !== (window.pricing === undefined),
    'Specify either a multiplier or replacement rates'
  );

const ModelPricingTierSchema = ModelTokenRatesSchema.extend({
  start_context_length: z.number().int().nonnegative(),
  // One distinct rate for every hour of the UTC week.
  time_adjustments: z
    .array(PricingWindowSchema)
    .max(7 * 24)
    .optional(),
});

export const MAX_MODEL_PRICING_TIERS = 16;

function checkPricingOrder<T extends { start_context_length: number }>(
  tiers: [T, ...T[]],
  ctx: z.RefinementCtx
) {
  if (tiers[0].start_context_length !== 0) {
    ctx.addIssue({
      code: 'custom',
      message: 'The first pricing tier must start at context length 0',
      path: [0, 'start_context_length'],
    });
  }
  let previousStart = tiers[0].start_context_length;
  for (const [index, { start_context_length }] of tiers.entries()) {
    if (index > 0 && start_context_length <= previousStart) {
      ctx.addIssue({
        code: 'custom',
        message: 'Pricing tiers must be ordered by ascending start context length',
        path: [index, 'start_context_length'],
      });
    }
    previousStart = start_context_length;
  }
}

export const ModelPricingSchema = z
  .tuple([ModelPricingTierSchema], ModelPricingTierSchema)
  .check(z.maxLength(MAX_MODEL_PRICING_TIERS))
  .superRefine(checkPricingOrder);

export type ModelPricing = z.infer<typeof ModelPricingSchema>;

export const DirectByokModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  flags: z.array(DirectByokModelFlagSchema).readonly().optional(),
  context_length: z.number(),
  max_completion_tokens: z.number(),
  reasoning_options: z.array(ReasoningOptionSchema).optional(),
  /** The OpenRouter catalog model ID that models.dev identifies as the same model. */
  catalog_model_id: z.string().optional(),
  /** Estimated upstream rates, never charged to Kilo credits. */
  pricing: ModelPricingSchema.optional(),
  /**
   * Provider-specific upstream endpoint for providers whose models are served
   * by different endpoints, such as Amazon Bedrock runtime versus mantle.
   */
  endpoint: DirectByokModelEndpointSchema.optional(),
});

export const DirectByokModelArraySchema = z.array(DirectByokModelSchema);

export type DirectByokModel = z.infer<typeof DirectByokModelSchema>;

export const OpenCodeSettingsSchema = z.object({
  ai_sdk_provider: GatewayAiSdkProviderSchema.optional(),
  family: OpenCodeFamilySchema.optional(),
  prompt: OpenCodePromptSchema.optional(),
  variants: z.record(z.string(), OpenCodeVariantSchema).optional(),
  reasoning_options: z.array(ReasoningOptionSchema).optional(),
});

export type OpenCodeSettings = z.infer<typeof OpenCodeSettingsSchema>;

export const CustomLlmExtraBodySchema = z.record(z.string(), z.any());

export type CustomLlmExtraBody = z.infer<typeof CustomLlmExtraBodySchema>;

export const CustomLlmExtraHeadersSchema = z.record(z.string(), z.string());

export type CustomLlmExtraHeaders = z.infer<typeof CustomLlmExtraHeadersSchema>;

export const CustomLlmMetadataSchema = z.object({
  context_length: z.number(),
  max_completion_tokens: z.number(),
  supports_image_input: z.boolean().optional(),
  opencode_settings: OpenCodeSettingsSchema.extend({
    ai_sdk_provider: CustomLlmProviderSchema.optional(),
  }).optional(),
});

export type CustomLlmMetadata = z.infer<typeof CustomLlmMetadataSchema>;

export const ReasoningDetailsTransform = {
  GeminiThought: 'gemini-thought',
  /** The upstream sends reasoning as a DeepSeek-style `reasoning_content` string. */
  ReasoningContent: 'reasoning-content',
  /** The upstream sends reasoning as a plain `reasoning` string, without `reasoning_details`. */
  Reasoning: 'reasoning',
  /** The upstream is Mistral's Chat Completions API, which sends reasoning as `thinking` content chunks. */
  MistralThinking: 'mistral-thinking',
} as const;

export const ReasoningDetailsTransformSchema = z.enum(ReasoningDetailsTransform);

export type ReasoningDetailsTransform = z.infer<typeof ReasoningDetailsTransformSchema>;

/** Every gateway chat API. */
export const CustomLlmApiKindSchema = z.enum([
  'chat_completions',
  'messages',
  'responses',
  'generate_content',
]);

export type CustomLlmApiKind = z.infer<typeof CustomLlmApiKindSchema>;

/** The API that clients use for a custom LLM, given its `opencode_settings.ai_sdk_provider`. */
export function getCustomLlmClientApiKind(
  aiSdkProvider: CustomLlmProvider | undefined
): CustomLlmApiKind {
  switch (aiSdkProvider) {
    case 'anthropic':
      return 'messages';
    case 'openai':
      return 'responses';
    default:
      return 'chat_completions';
  }
}

/** Segments `remove_from_body` paths never traverse: they reach prototypes, not request data. */
export const REMOVE_FROM_BODY_BLOCKED_SEGMENTS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

/**
 * A dotted path into the request body, where `*` stands for every element of an array or every
 * value of an object, for example `usage`, `tools.*.function.strict` or
 * `messages.*.content.*.cache_control`. The last segment names the field to delete.
 */
const CustomLlmRemoveFromBodyPathSchema = z.string().superRefine((path, ctx) => {
  const segments = path.split('.');
  if (segments.some(segment => segment === '')) {
    ctx.addIssue({ code: 'custom', message: 'Path segments must not be empty' });
    return;
  }
  if (segments[segments.length - 1] === '*') {
    ctx.addIssue({ code: 'custom', message: 'The last path segment must name a field, not *' });
  }
  const blocked = segments.find(segment => REMOVE_FROM_BODY_BLOCKED_SEGMENTS.has(segment));
  if (blocked !== undefined) {
    ctx.addIssue({ code: 'custom', message: `Path segment ${blocked} is not allowed` });
  }
});

/**
 * Replaces each reasoning effort a request names with the effort the upstream receives, for
 * example `{ "xhigh": "high", "max": "high" }`. It rewrites only effort fields, so a disable sent
 * another way, such as `reasoning.enabled: false`, is unaffected.
 */
export const ReasoningEffortMapSchema = z.partialRecord(
  ReasoningEffortSchema,
  ReasoningEffortSchema
);

export type ReasoningEffortMap = z.infer<typeof ReasoningEffortMapSchema>;

export const CustomLlmApiConfigSchema = z.object({
  internal_id: z.string().min(1).optional(),
  /** Gateway APIs the upstream serves, including the one clients use. Without it, only that one. */
  api_kinds: z.array(CustomLlmApiKindSchema).min(1).optional(),
  base_url: z.url(),
  disable_url_suffix: z.boolean().optional(),
  add_cache_breakpoints: z.boolean().optional(),
  user_hash_as_mt_user_id: z.boolean().optional(),
  sanitize_ref_fields: z.boolean().optional(),
  extra_headers: CustomLlmExtraHeadersSchema.optional(),
  extra_body: CustomLlmExtraBodySchema.optional(),
  remove_from_body: z.array(CustomLlmRemoveFromBodyPathSchema).optional(),
  reasoning_details_transform: ReasoningDetailsTransformSchema.optional(),
  reasoning_effort_map: ReasoningEffortMapSchema.optional(),
});

export type CustomLlmApiConfig = z.infer<typeof CustomLlmApiConfigSchema>;

export const GoogleServiceAccountKeySchema = z.object({
  type: z.literal('service_account'),
  project_id: z.string().min(1),
  private_key_id: z.string().min(1),
  private_key: z.string().min(1),
  client_email: z.email(),
  client_id: z.string().min(1),
  auth_uri: z.url(),
  token_uri: z.url(),
  auth_provider_x509_cert_url: z.url(),
  client_x509_cert_url: z.url(),
  universe_domain: z.string().min(1).optional(),
});

export type GoogleServiceAccountKey = z.infer<typeof GoogleServiceAccountKeySchema>;

export const GoogleServiceAccountSigningKeySchema = GoogleServiceAccountKeySchema.pick({
  client_email: true,
  private_key: true,
});

export type GoogleServiceAccountSigningKey = z.infer<typeof GoogleServiceAccountSigningKeySchema>;

export const CustomLlmApiKeyCredentialsSchema = z.object({
  type: z.literal('api_key'),
  api_key: z.string().min(1),
});

export type CustomLlmApiKeyCredentials = z.infer<typeof CustomLlmApiKeyCredentialsSchema>;

export const CustomLlmXApiKeyCredentialsSchema = z.object({
  type: z.literal('x-api-key'),
  api_key: z.string().min(1),
});

export type CustomLlmXApiKeyCredentials = z.infer<typeof CustomLlmXApiKeyCredentialsSchema>;

/**
 * Routes requests through apps/ai-gateway-secure-proxy. The definition's
 * `base_url` is the proxy's `/api/proxy` URL, used as-is; `config.url` takes the
 * role `base_url` has for direct custom LLMs, including `disable_url_suffix`.
 */
export const CustomLlmSecureProxyCredentialsSchema = z.object({
  type: z.literal('secure_proxy'),
  config: z.object({
    url: SecureProxyUpstreamUrlSchema,
    extra_headers: CustomLlmExtraHeadersSchema.optional(),
  }),
});

export type CustomLlmSecureProxyCredentials = z.infer<typeof CustomLlmSecureProxyCredentialsSchema>;

/**
 * Signs requests with AWS Signature Version 4 using IAM access keys, for Amazon
 * Bedrock's OpenAI-compatible and Anthropic Messages endpoints on
 * `bedrock-runtime` or `bedrock-mantle`. Bedrock API keys need no signing and
 * use `api_key` (or `x-api-key` on Anthropic routes).
 */
export const CustomLlmAwsBedrockCredentialsSchema = z.object({
  type: z.literal('aws_bedrock'),
  region: z.string().min(1),
  access_key_id: z.string().min(1),
  secret_access_key: z.string().min(1),
});

export type CustomLlmAwsBedrockCredentials = z.infer<typeof CustomLlmAwsBedrockCredentialsSchema>;

export const CustomLlmCredentialsSchema = z.discriminatedUnion('type', [
  CustomLlmApiKeyCredentialsSchema,
  CustomLlmXApiKeyCredentialsSchema,
  GoogleServiceAccountKeySchema,
  CustomLlmSecureProxyCredentialsSchema,
  CustomLlmAwsBedrockCredentialsSchema,
]);

export type CustomLlmCredentials = z.infer<typeof CustomLlmCredentialsSchema>;

/**
 * An organization's own upstream private provider, stored as a BYOK key whose provider id is
 * `private-` plus a random suffix. Its models are listed as `<provider id>/<model id>`, or, in
 * catalog mode, serve the Kilo catalog ids they are named after.
 */
export const BYOK_PRIVATE_PROVIDER_ID_PREFIX = 'private-';

export type ByokPrivateProviderId = `${typeof BYOK_PRIVATE_PROVIDER_ID_PREFIX}${string}`;

function expandCharacterClass(characterClass: string): string {
  return characterClass.replace(/(.)-(.)/g, (_match, start: string, end: string) => {
    let expanded = '';
    for (let code = start.charCodeAt(0); code <= end.charCodeAt(0); code++) {
      expanded += String.fromCharCode(code);
    }
    return expanded;
  });
}

export const BYOK_PRIVATE_PROVIDER_ID_SUFFIX_CHARACTER_CLASS = 'a-z0-9';
export const BYOK_PRIVATE_PROVIDER_ID_SUFFIX_LENGTH = 10;
export const BYOK_PRIVATE_PROVIDER_ID_SUFFIX_ALPHABET = expandCharacterClass(
  BYOK_PRIVATE_PROVIDER_ID_SUFFIX_CHARACTER_CLASS
);
export const BYOK_PRIVATE_PROVIDER_ID_SUFFIX_SOURCE = `[${BYOK_PRIVATE_PROVIDER_ID_SUFFIX_CHARACTER_CLASS}]{${BYOK_PRIVATE_PROVIDER_ID_SUFFIX_LENGTH}}`;
const BYOK_PRIVATE_PROVIDER_ID_SUFFIX_PATTERN = new RegExp(
  `^${BYOK_PRIVATE_PROVIDER_ID_SUFFIX_SOURCE}$`
);
const BYOK_PRIVATE_PROVIDER_ID_PATTERN = new RegExp(
  `^${BYOK_PRIVATE_PROVIDER_ID_PREFIX}${BYOK_PRIVATE_PROVIDER_ID_SUFFIX_SOURCE}$`
);

export function isByokPrivateProviderId(value: unknown): value is ByokPrivateProviderId {
  return typeof value === 'string' && BYOK_PRIVATE_PROVIDER_ID_PATTERN.test(value);
}

export const ByokPrivateProviderIdSchema = z.templateLiteral(
  [BYOK_PRIVATE_PROVIDER_ID_PREFIX, z.string().regex(BYOK_PRIVATE_PROVIDER_ID_SUFFIX_PATTERN)],
  { message: 'must be a private provider id such as "private-a1b2c3d4e5"' }
);

/** How the upstream returns reasoning; `reasoning-details` is OpenRouter's shape and needs no transform. */
export const ByokPrivateProviderReasoningFormatSchema = z.enum([
  'reasoning-details',
  ReasoningDetailsTransform.ReasoningContent,
  ReasoningDetailsTransform.Reasoning,
  ReasoningDetailsTransform.GeminiThought,
  ReasoningDetailsTransform.MistralThinking,
]);

export type ByokPrivateProviderReasoningFormat = z.infer<
  typeof ByokPrivateProviderReasoningFormatSchema
>;

export const BYOK_PRIVATE_PROVIDER_MAX_HEADERS = 16;
export const BYOK_PRIVATE_PROVIDER_HEADER_NAME_MAX_LENGTH = 100;

// Custom metadata must not control the destination, HTTP framing, credentials or attribution.
const RESERVED_PRIVATE_PROVIDER_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'transfer-encoding',
  'content-length',
  'content-type',
  'content-encoding',
  'accept',
  'accept-encoding',
  'expect',
  'forwarded',
  'via',
  'origin',
  'referer',
  'http-referer',
  'x-title',
  'user-agent',
  'x-real-ip',
  'x-http-method-override',
  'constructor',
  'prototype',
]);

/** Shared by definition validation and the gateway just before applying the headers. */
export function isAllowedByokPrivateProviderHeaderName(name: string): boolean {
  if (
    name.length > BYOK_PRIVATE_PROVIDER_HEADER_NAME_MAX_LENGTH ||
    !/^[a-zA-Z][a-zA-Z0-9-]*$/.test(name)
  )
    return false;
  const lower = name.toLowerCase();
  return (
    !RESERVED_PRIVATE_PROVIDER_HEADERS.has(lower) &&
    !/^(?:proxy-|sec-|cf-|x-amz-|x-forwarded-|x-kilo|x-vercel-)/.test(lower) &&
    !/(?:auth|cookie|api-?key|token|secret|password|signature|credential|(?:^|-)key(?:-|$))/.test(
      lower
    )
  );
}

const BYOK_PRIVATE_PROVIDER_HEADER_VALUE_MAX_LENGTH = 1000;

/** Printable ASCII without leading or trailing spaces, so a value can never add a header line. */
const ByokPrivateProviderHeaderValueSchema = z
  .string()
  .min(1)
  .max(BYOK_PRIVATE_PROVIDER_HEADER_VALUE_MAX_LENGTH)
  .regex(/^[\x20-\x7e]+$/, 'Header values may only contain printable ASCII characters')
  .refine(value => value.trim() === value, 'Header values must not start or end with a space');

/** Non-secret request metadata is stored in plain text, separately from the encrypted credential. */
export const ByokPrivateProviderExtraHeadersSchema = z
  .record(z.string(), ByokPrivateProviderHeaderValueSchema)
  .superRefine((headers, ctx) => {
    if (Object.keys(headers).length > BYOK_PRIVATE_PROVIDER_MAX_HEADERS) {
      ctx.addIssue({
        code: 'custom',
        message: `At most ${BYOK_PRIVATE_PROVIDER_MAX_HEADERS} extra headers`,
      });
    }
    const seen = new Set<string>();
    for (const name of Object.keys(headers)) {
      const lower = name.toLowerCase();
      if (!isAllowedByokPrivateProviderHeaderName(name)) {
        ctx.addIssue({
          code: 'custom',
          path: [name],
          message: `Header ${name} is not allowed. Use a non-secret metadata header with letters, digits and hyphens.`,
        });
      } else if (seen.has(lower)) {
        ctx.addIssue({ code: 'custom', path: [name], message: `Duplicate header ${name}` });
      }
      seen.add(lower);
    }
  });

export const BYOK_PRIVATE_PROVIDER_EXTRA_BODY_MAX_BYTES = 4096;
/** The `extra_body` of the private provider and all its models together. */
export const BYOK_PRIVATE_PROVIDER_TOTAL_EXTRA_BODY_MAX_BYTES = 64 * 1024;

/**
 * Top-level request fields `extra_body` may not set: the model and streaming mode the gateway
 * decides, the user and session ids it removes before a request reaches a private provider, and
 * fields that would reach object prototypes.
 */
export const BYOK_PRIVATE_PROVIDER_EXTRA_BODY_RESERVED_FIELDS: ReadonlySet<string> = new Set([
  'model',
  'stream',
  'user',
  'safety_identifier',
  'session_id',
  'prompt_cache_key',
  ...REMOVE_FROM_BODY_BLOCKED_SEGMENTS,
]);

function jsonByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

/** Fields merged into the top level of every request body; see the reserved fields above. */
export const ByokPrivateProviderExtraBodySchema = CustomLlmExtraBodySchema.superRefine(
  (body, ctx) => {
    for (const field of Object.keys(body)) {
      if (BYOK_PRIVATE_PROVIDER_EXTRA_BODY_RESERVED_FIELDS.has(field)) {
        ctx.addIssue({ code: 'custom', path: [field], message: `Field ${field} is not allowed` });
      }
    }
    const metadata: unknown = body['metadata'];
    if (typeof metadata === 'object' && metadata !== null && 'user_id' in metadata) {
      ctx.addIssue({
        code: 'custom',
        path: ['metadata', 'user_id'],
        message: 'Field metadata.user_id is not allowed',
      });
    }
    if (jsonByteLength(body) > BYOK_PRIVATE_PROVIDER_EXTRA_BODY_MAX_BYTES) {
      ctx.addIssue({
        code: 'custom',
        message: `Extra body fields must be at most ${BYOK_PRIVATE_PROVIDER_EXTRA_BODY_MAX_BYTES} bytes of JSON`,
      });
    }
  }
);

export const BYOK_PRIVATE_PROVIDER_REMOVE_FROM_BODY_MAX_PATHS = 20;

/** Top-level request fields `remove_from_body` may not delete: the gateway decides them. */
const BYOK_PRIVATE_PROVIDER_REMOVE_FROM_BODY_RESERVED_FIELDS: ReadonlySet<string> = new Set([
  'model',
  'stream',
]);

/** Request body paths to delete, in the custom LLM `remove_from_body` format. */
export const ByokPrivateProviderRemoveFromBodySchema = z
  .array(
    z
      .string()
      .max(200)
      .pipe(CustomLlmRemoveFromBodyPathSchema)
      .refine(
        path => !BYOK_PRIVATE_PROVIDER_REMOVE_FROM_BODY_RESERVED_FIELDS.has(path),
        'The model and stream fields cannot be removed'
      )
  )
  .max(BYOK_PRIVATE_PROVIDER_REMOVE_FROM_BODY_MAX_PATHS);

export const BYOK_PRIVATE_MODEL_ID_MAX_LENGTH = 200;
export const BYOK_PRIVATE_MODEL_INTERNAL_ID_MAX_LENGTH = 500;
export const BYOK_PRIVATE_MODEL_NAME_MAX_LENGTH = 200;
export const BYOK_PRIVATE_PROVIDER_NAME_MAX_LENGTH = 100;

/** Lowercase like every gateway model id, without the `:` variant and `~` alias markers. */
export const ByokPrivateModelIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(BYOK_PRIVATE_MODEL_ID_MAX_LENGTH)
  .regex(/^[a-z0-9._/-]+$/, 'Model IDs may only contain lowercase letters, digits, and . / _ -');

// Refinements still run after Zod records a URL error, so an unparsable value passes here and is
// reported by the URL check alone.
function hasNoUserInfo(url: string): boolean {
  try {
    const { username, password } = new URL(url);
    return username === '' && password === '';
  } catch {
    return true;
  }
}

/**
 * The API root of a private provider, without a trailing slash. It may have a query, such as
 * `?api-version=…`: the gateway inserts the API path before it (`appendByokPrivateProviderApiPath`).
 */
// Plain HTTP is accepted so local development can reach local servers. Deployed gateways refuse
// non-HTTPS and non-public upstreams at request time (`isUpstreamUrlPolicyEnforced`), as they do
// for every configurable upstream.
export const ByokPrivateProviderBaseUrlSchema = z
  .url({ protocol: /^https?$/ })
  .refine(url => !url.replace(/\?.*$/, '').endsWith('/'), 'must not end with a slash')
  .refine(url => !url.includes('#'), 'must not have a fragment')
  .refine(url => !url.endsWith('?'), 'must not end with ?')
  .refine(hasNoUserInfo, 'must not contain a username or password')
  // Nothing substitutes URL templates such as `{model}`; the URL is used verbatim.
  .refine(url => !/[{}]/.test(url), 'must not contain { or }');

/**
 * How a private provider's requests are built. The type follows the upstream's protocol, not its
 * vendor: vendor differences are explicit settings.
 * - `standard`: a base URL that serves OpenAI's Chat Completions or Responses API or Anthropic's
 *   Messages API, or Gemini's `generateContent` API, such as an OpenAI, Anthropic, Gemini, Mistral,
 *   Azure OpenAI v1, or gateway endpoint.
 * - `bedrock`: Amazon Bedrock in one region; each model picks the Bedrock endpoint it is served by.
 * - `vertex`: Google Vertex AI in one project and location; each model picks its endpoint.
 */
export const ByokPrivateProviderTypeSchema = z.enum(['standard', 'bedrock', 'vertex']);

export type ByokPrivateProviderType = z.infer<typeof ByokPrivateProviderTypeSchema>;

/**
 * The endpoint an Amazon Bedrock model is served by:
 * - `runtime-messages`: Claude over Anthropic Messages on `bedrock-runtime`.
 * - `mantle-chat`: open-weight models over Chat Completions on `bedrock-mantle`.
 * - `mantle-responses`: OpenAI's GPT models and Gemma over the Responses API on `bedrock-mantle`.
 * - `runtime-chat`, `runtime-responses`: Chat Completions or the Responses API on
 *   `bedrock-runtime`, for models only available through a cross-region inference profile.
 */
export const ByokPrivateBedrockEndpointSchema = z.enum([
  'runtime-messages',
  'mantle-chat',
  'mantle-responses',
  'runtime-chat',
  'runtime-responses',
]);

export type ByokPrivateBedrockEndpoint = z.infer<typeof ByokPrivateBedrockEndpointSchema>;

/**
 * The endpoint of a Google Vertex AI model, which decides its URL, API and response handling:
 * - `openapi-chat-and-generate-content`: Gemini over the OpenAI-compatible Chat Completions
 *   endpoint, with Gemini thought signatures, and over Gemini's `generateContent` API.
 * - `raw-predict-messages`: Claude over Anthropic Messages on its `rawPredict` URL.
 * - `raw-predict-chat`: Mistral over Chat Completions on its `rawPredict` URL. Vertex AI serves
 *   Mistral only in some regions, not in `global`.
 * - `openapi-chat`: the managed open and partner models over the OpenAI-compatible Chat Completions
 *   endpoint, returning `reasoning_content`.
 * - `openapi-responses`: the same models over the Responses API, such as Grok, whose encrypted
 *   reasoning only round-trips there.
 */
export const ByokPrivateVertexEndpointSchema = z.enum([
  'openapi-chat-and-generate-content',
  'raw-predict-messages',
  'raw-predict-chat',
  'openapi-chat',
  'openapi-responses',
]);

export type ByokPrivateVertexEndpoint = z.infer<typeof ByokPrivateVertexEndpointSchema>;

/**
 * A Vertex AI model id, which becomes one path segment of the request URL, so it can never add a
 * segment, a query or a fragment, or be a dot segment.
 */
export const VERTEX_MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._@-]*$/;

/** An AWS region, such as `us-east-1` or `us-gov-west-1`; it becomes part of the host name. */
export const ByokPrivateAwsRegionSchema = z
  .string()
  .trim()
  .regex(/^[a-z]{2}(-[a-z]+)+-\d{1,2}$/, 'must be an AWS region such as us-east-1');

/** A Google Cloud project id; it becomes one path segment of the request URL. */
export const ByokPrivateGcpProjectSchema = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, 'must be a Google Cloud project ID such as my-project');

/** `global` or a Vertex AI region such as `us-central1`; it becomes part of the host name. */
export const ByokPrivateVertexLocationSchema = z
  .string()
  .trim()
  .regex(/^(global|[a-z]+-[a-z]+\d+)$/, 'must be global or a region such as us-central1');

/** The settings every model has, whatever the private provider's type. */
export const ByokPrivateModelBaseSchema = DirectByokModelSchema.pick({
  flags: true,
  pricing: true,
}).extend({
  /** The id clients use after the provider id; in catalog mode, the Kilo catalog id it serves. */
  id: ByokPrivateModelIdSchema,
  /** The id the upstream knows the model by, such as an Azure deployment name. */
  internal_id: z.string().trim().min(1).max(BYOK_PRIVATE_MODEL_INTERNAL_ID_MAX_LENGTH),
  name: z.string().trim().min(1).max(BYOK_PRIVATE_MODEL_NAME_MAX_LENGTH).optional(),
  context_length: z.number().int().positive(),
  max_completion_tokens: z.number().int().positive(),
  /**
   * Catalog mode for this model, overriding the key's `serve_catalog_models`: in catalog mode the
   * model is served only under its id as a Kilo catalog id, otherwise only under its private
   * provider model id.
   */
  serve_catalog_models: z.boolean().optional(),
  /**
   * The reasoning options clients offer for the model, for models with the `reasoning` flag.
   * Without them, clients offer no effort choice.
   */
  reasoning_options: z
    .array(ReasoningOptionSchema)
    .min(1)
    .max(2)
    .refine(
      options => options.every(option => option.type !== 'effort' || option.values.length <= 10),
      'At most 10 effort values'
    )
    .optional(),
  /** Non-secret request headers. Replace the provider's. */
  extra_headers: ByokPrivateProviderExtraHeadersSchema.optional(),
  /** Fields merged into the request body. Replace the provider's. */
  extra_body: ByokPrivateProviderExtraBodySchema.optional(),
  /** Request body paths deleted before `extra_body` is merged. Replace the provider's. */
  remove_from_body: ByokPrivateProviderRemoveFromBodySchema.optional(),
  /** The custom LLM `reasoning_effort_map`, for upstreams that reject some efforts. Replaces the provider's. */
  reasoning_effort_map: ReasoningEffortMapSchema.optional(),
});

export const ByokPrivateBedrockModelSchema = ByokPrivateModelBaseSchema.extend({
  endpoint: ByokPrivateBedrockEndpointSchema,
});

export const ByokPrivateVertexModelSchema = ByokPrivateModelBaseSchema.extend({
  endpoint: ByokPrivateVertexEndpointSchema,
});

export const BYOK_PRIVATE_PROVIDER_MAX_MODELS = 500;

function modelsSchema<T extends z.ZodType>(model: T) {
  return z.array(model).min(1).max(BYOK_PRIVATE_PROVIDER_MAX_MODELS);
}

const ByokPrivateProviderCommonFields = {
  name: z.string().trim().min(1).max(BYOK_PRIVATE_PROVIDER_NAME_MAX_LENGTH),
  /** Non-secret request headers for every model. */
  extra_headers: ByokPrivateProviderExtraHeadersSchema.optional(),
  /** Fields merged into every request body. */
  extra_body: ByokPrivateProviderExtraBodySchema.optional(),
  /** Request body paths deleted before `extra_body` is merged. */
  remove_from_body: ByokPrivateProviderRemoveFromBodySchema.optional(),
  /** The custom LLM `reasoning_effort_map`, for upstreams that reject some efforts. */
  reasoning_effort_map: ReasoningEffortMapSchema.optional(),
};

const ByokPrivateApiKindsSchema = z
  .array(CustomLlmApiKindSchema)
  .min(1)
  .refine(apiKinds => new Set(apiKinds).size === apiKinds.length, 'Duplicate supported API');

/**
 * Where a private provider sends requests and how it authenticates, without its models and request
 * options. `credentials_type` is the type of the encrypted credentials, stored in the clear so
 * the configuration can show it; it is not secret.
 */
export const ByokPrivateProviderConnectionSchemas = {
  /**
   * Requests go to the base URL plus `/chat/completions`, `/messages` or `/responses`, with the
   * upstream model id as `model`, or to the base URL itself with `disable_url_suffix`. Gemini
   * `generateContent` requests go to `<base URL>/models/<upstream model id>:generateContent`, or
   * `<base URL>/<upstream model id>:generateContent` for an id with a slash, such as
   * `publishers/google/models/<model>` under a Vertex AI location.
   */
  standard: z.object({
    type: z.literal('standard'),
    credentials_type: z.enum(['api_key', 'x-api-key', 'service_account']),
    base_url: ByokPrivateProviderBaseUrlSchema,
    /** The APIs the upstream serves, with the default client API first. */
    api_kinds: ByokPrivateApiKindsSchema,
    /**
     * Sends requests to the base URL itself instead of appending the API path, for full request
     * URLs. The provider then supports one API.
     */
    disable_url_suffix: z.boolean(),
    /**
     * How the upstream returns reasoning over Chat Completions. A format that turns reasoning on,
     * such as `mistral-thinking`, applies only to models with the `reasoning` flag
     * (`BYOK_PRIVATE_PROVIDER_REASONING_ENABLING_FORMATS`).
     */
    reasoning_format: ByokPrivateProviderReasoningFormatSchema,
    /**
     * Whether Chat Completions and Responses requests keep the `prompt_cache_key` the gateway
     * sets. Some upstreams reject the field.
     */
    send_prompt_cache_key: z.boolean(),
    /**
     * Whether Chat Completions requests send their output limit as `max_completion_tokens` instead
     * of `max_tokens`, which OpenAI's and Azure's reasoning models reject.
     */
    send_max_completion_tokens: z.boolean(),
  }),
  bedrock: z.object({
    type: z.literal('bedrock'),
    credentials_type: z.enum(['aws_bedrock', 'api_key']),
    region: ByokPrivateAwsRegionSchema,
  }),
  vertex: z.object({
    type: z.literal('vertex'),
    credentials_type: z.enum(['service_account']),
    project: ByokPrivateGcpProjectSchema,
    location: ByokPrivateVertexLocationSchema,
  }),
} as const satisfies Record<ByokPrivateProviderType, z.ZodObject>;

const connections = ByokPrivateProviderConnectionSchemas;
const standardProviderFields = connections.standard.shape;

/** Standard models may override request behavior without changing the provider's connection. */
export const ByokPrivateStandardModelSchema = ByokPrivateModelBaseSchema.extend({
  /** Replaces the provider's API list with a subset in the model's preferred order. */
  api_kinds: ByokPrivateApiKindsSchema.optional(),
  reasoning_format: standardProviderFields.reasoning_format.optional(),
  send_prompt_cache_key: standardProviderFields.send_prompt_cache_key.optional(),
  send_max_completion_tokens: standardProviderFields.send_max_completion_tokens.optional(),
});

export type ByokPrivateStandardModel = z.infer<typeof ByokPrivateStandardModelSchema>;

export type ByokPrivateModel =
  | ByokPrivateStandardModel
  | z.infer<typeof ByokPrivateBedrockModelSchema>
  | z.infer<typeof ByokPrivateVertexModelSchema>;

export const ByokPrivateProviderConnectionSchema = z.discriminatedUnion('type', [
  connections.standard,
  connections.bedrock,
  connections.vertex,
]);

export type ByokPrivateProviderConnection = z.infer<typeof ByokPrivateProviderConnectionSchema>;

/**
 * The reasoning formats whose request transform turns reasoning on, which models without
 * reasoning reject. Requests for models without the `reasoning` flag skip them and carry no
 * reasoning parameters.
 */
export const BYOK_PRIVATE_PROVIDER_REASONING_ENABLING_FORMATS: ReadonlySet<ByokPrivateProviderReasoningFormat> =
  new Set([ReasoningDetailsTransform.MistralThinking]);

const ByokPrivateProviderDefinitionUnionSchema = z.discriminatedUnion('type', [
  connections.standard.extend({
    ...ByokPrivateProviderCommonFields,
    models: modelsSchema(ByokPrivateStandardModelSchema),
  }),
  connections.bedrock.extend({
    ...ByokPrivateProviderCommonFields,
    models: modelsSchema(ByokPrivateBedrockModelSchema),
  }),
  connections.vertex.extend({
    ...ByokPrivateProviderCommonFields,
    models: modelsSchema(ByokPrivateVertexModelSchema),
  }),
]);

export const ByokPrivateProviderDefinitionSchema =
  ByokPrivateProviderDefinitionUnionSchema.superRefine((definition, ctx) => {
    const seen = new Set<string>();
    let extraBodyBytes = definition.extra_body ? jsonByteLength(definition.extra_body) : 0;
    for (const [index, model] of definition.models.entries()) {
      if (seen.has(model.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['models', index, 'id'],
          message: `Duplicate model id ${model.id}`,
        });
      }
      seen.add(model.id);
      if (model.extra_body) extraBodyBytes += jsonByteLength(model.extra_body);
      if (definition.type === 'standard' && 'api_kinds' in model) {
        const unsupportedApi = model.api_kinds?.find(
          apiKind => !definition.api_kinds.includes(apiKind)
        );
        if (unsupportedApi !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: ['models', index, 'api_kinds'],
            message: `The provider does not support ${unsupportedApi}`,
          });
        }
      }
      if (model.reasoning_options && !model.flags?.includes('reasoning')) {
        ctx.addIssue({
          code: 'custom',
          path: ['models', index, 'reasoning_options'],
          message: 'Reasoning options need the Reasoning flag',
        });
      }
      if (
        'endpoint' in model &&
        (model.endpoint === 'raw-predict-messages' || model.endpoint === 'raw-predict-chat') &&
        !VERTEX_MODEL_ID_PATTERN.test(model.internal_id)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['models', index, 'internal_id'],
          message:
            'Vertex AI model IDs may only contain lowercase letters, digits, and . _ @ -, starting with a letter or digit',
        });
      }
    }
    if (definition.type === 'standard') {
      const apiKinds = definition.api_kinds;
      if (apiKinds.includes('generate_content') && definition.base_url.includes('?')) {
        ctx.addIssue({
          code: 'custom',
          path: ['base_url'],
          message: 'Gemini generateContent needs a base URL without a query',
        });
      }
      if (definition.disable_url_suffix && apiKinds.length !== 1) {
        ctx.addIssue({
          code: 'custom',
          path: ['api_kinds'],
          message:
            'A base URL used as the full request URL supports one API only; select one supported API',
        });
      }
    }
    if (extraBodyBytes > BYOK_PRIVATE_PROVIDER_TOTAL_EXTRA_BODY_MAX_BYTES) {
      ctx.addIssue({
        code: 'custom',
        path: ['extra_body'],
        message: `Extra body fields of the private provider and its models must be at most ${BYOK_PRIVATE_PROVIDER_TOTAL_EXTRA_BODY_MAX_BYTES} bytes of JSON together`,
      });
    }
  });

export type ByokPrivateProviderDefinition = z.infer<typeof ByokPrivateProviderDefinitionSchema>;

/** AWS access keys; the region is the private provider's own `region`. */
export const ByokPrivateProviderAwsCredentialsSchema = CustomLlmAwsBedrockCredentialsSchema.omit({
  region: true,
});

export const ByokPrivateProviderCredentialsSchema = z.discriminatedUnion('type', [
  CustomLlmApiKeyCredentialsSchema,
  CustomLlmXApiKeyCredentialsSchema,
  ByokPrivateProviderAwsCredentialsSchema,
  GoogleServiceAccountKeySchema,
]);

export type ByokPrivateProviderCredentials = z.infer<typeof ByokPrivateProviderCredentialsSchema>;

export type ByokPrivateProviderCredentialsType = ByokPrivateProviderCredentials['type'];

/**
 * Per-key BYOK settings. Every field is optional so new settings need no backfill.
 * `serve_catalog_models` (catalog mode): a direct BYOK key that serves only Kilo catalog model
 * ids, so organization model policies apply to it.
 * `priority`: the owner's chosen position of the key, lowest first, among keys that can serve the
 * same request. Keys without one keep their default order after every prioritized key.
 * `private_provider`: set exactly for an organization's private provider key (`BYOK_PRIVATE_PROVIDER_ID_PREFIX`),
 * whose encrypted envelope then holds `ByokPrivateProviderCredentials` JSON.
 */
export const ByokApiKeySettingsSchema = z.object({
  serve_catalog_models: z.boolean().optional(),
  priority: z.number().int().nonnegative().optional(),
  private_provider: ByokPrivateProviderDefinitionSchema.optional(),
});

export type ByokApiKeySettings = z.infer<typeof ByokApiKeySettingsSchema>;

export const GatewayModelIdSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9./:~-]+$/, 'Model IDs may only contain lowercase letters, digits, and . / : ~ -');

/** `:` selects a gateway variant and `~` an OpenRouter alias, so neither may appear. */
export const CustomLlmPublicIdSchema = GatewayModelIdSchema.refine(
  id => !id.includes(':') && !id.includes('~'),
  { message: 'public_id must not contain ":" or "~"' }
).refine(id => !RESERVED_CUSTOM_LLM_PUBLIC_ID_PREFIXES.some(prefix => id.startsWith(prefix)), {
  message: `public_id must not start with ${RESERVED_CUSTOM_LLM_PUBLIC_ID_PREFIXES.join(', ')}`,
});

export const CustomLlmInferenceProviderSlugSchema = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'must be a lowercase provider slug such as "acme-ai"')
  .refine(slug => slug !== 'virtual', 'virtual is reserved for models without a provider');

/**
 * Makes a custom LLM available to every user, including anonymous ones when it
 * is free. Unlike private ones it is subject to organization provider allow
 * lists.
 */
export const CustomLlmPublicSchema = z.object({
  /** Provider slugs the upstream may serve this model from. They are listed in
   * the models-by-provider snapshot and enforced against provider allow lists.
   * A slug that OpenRouter does not know becomes a synthesized provider. */
  inference_providers: z.array(CustomLlmInferenceProviderSlugSchema).min(1),
  /** Shown in model pickers instead of the private custom LLM disclaimer. */
  description: z.string().trim().min(1),
  /** True refuses anonymous callers, which a free public custom LLM otherwise serves. It also
   * keeps the model out of `kilo-auto/free`. A paid model already requires authentication. */
  require_authentication: z.boolean().optional(),
  /** True serves only signed-in users who accepted the model's data terms on the
   * `/consent/<public_id>` page, so it also refuses anonymous callers and keeps the model out
   * of `kilo-auto/free`. Requires `pricing` to be unset, since the terms promise a free model. */
  require_data_consent: z.boolean().optional(),
});

export type CustomLlmPublic = z.infer<typeof CustomLlmPublicSchema>;

/**
 * Makes a custom LLM a partner route for the gateway catalog model with the same
 * public id. It does not own the id: Kilo-paid requests for the model try the
 * partner first and fall back to the regular route when it answers with an
 * unsuccessful status. User BYOK keys and other user-paid routes are unaffected. When the
 * definition declares `opencode_settings.reasoning_options`, a request for a reasoning effort
 * outside them, after `reasoning_effort_map` applies, skips the partner up front.
 */
export const CustomLlmPartnerSchema = z.object({
  /** The provider slug the partner serves the model as. When some provider already lists the
   * model, the models-by-provider snapshot also lists it under this one, synthesizing the provider
   * when it does not exist. Organization provider allow
   * lists and request provider settings decide whether the partner may serve. */
  inference_provider: CustomLlmInferenceProviderSlugSchema,
});

export type CustomLlmPartner = z.infer<typeof CustomLlmPartnerSchema>;

/** An ISO 3166-1 alpha-2 code as sent in Vercel's `x-vercel-ip-country` header. */
export const VercelCountryCodeSchema = z
  .string()
  .regex(/^[A-Z]{2}$/, 'must be an uppercase two-letter country code such as "US"');

// Existing custom_llm2 rows predate flat rates and the context tier limit.
const LegacyPricingTierSchema = z.object({
  start_context_length: ModelPricingTierSchema.shape.start_context_length,
  pricing: z.object({
    prompt_per_million: PricePerMillionSchema,
    completion_per_million: PricePerMillionSchema,
    input_cache_read_per_million: PricePerMillionSchema.nullable(),
    input_cache_write_per_million: PricePerMillionSchema.nullable(),
  }),
});

function flatTier(
  tier: z.infer<typeof LegacyPricingTierSchema> | ModelPricing[number]
): ModelPricing[number] {
  if ('input' in tier) return tier;
  const { start_context_length, pricing } = tier;
  return {
    start_context_length,
    input: pricing.prompt_per_million,
    output: pricing.completion_per_million,
    ...(pricing.input_cache_read_per_million !== null && {
      cache_read: pricing.input_cache_read_per_million,
    }),
    ...(pricing.input_cache_write_per_million !== null && {
      cache_write: pricing.input_cache_write_per_million,
    }),
  };
}

// Admin saves re-parse the normalized rates. Only the old set of static rates can
// exceed the limit on custom definitions; never strip a schedule or reasoning rate.
const FlatLegacyTierSchema = ModelPricingTierSchema.omit({
  reasoning: true,
  time_adjustments: true,
}).strict();

// Keep the union inspectable by the admin editor's deepStrict (a transform creates a pipe).
const CustomLlmPricingSchema = z
  .union([
    ModelPricingSchema,
    z.tuple([LegacyPricingTierSchema], LegacyPricingTierSchema).superRefine(checkPricingOrder),
    z.tuple([FlatLegacyTierSchema], FlatLegacyTierSchema).superRefine(checkPricingOrder),
  ])
  .overwrite(([first, ...rest]): ModelPricing => [flatTier(first), ...rest.map(flatTier)])
  .refine((tiers): tiers is ModelPricing => 'input' in tiers[0]);

export const CustomLlmDefinitionSchema = z
  .object({
    ...CustomLlmMetadataSchema.shape,
    ...CustomLlmApiConfigSchema.shape,
    display_name: z.string(),
    /** Without organization or group grants, a private custom LLM is stored but reachable by nobody. */
    organization_ids: z.array(z.uuid()).optional(),
    group_ids: z.array(z.uuid()).optional(),
    public: CustomLlmPublicSchema.optional(),
    /** Requires pricing, and excludes public, organization_ids, group_ids, and country_deny_list. */
    partner: CustomLlmPartnerSchema.optional(),
    /** Hidden from model lists and refused by the gateway for requests from these countries.
     * Inference also refuses a request without a known country; model lists do not. */
    country_deny_list: z.array(VercelCountryCodeSchema).optional(),
    /** What Kilo bills users in USD per million tokens. Must be unset when the
     * public id matches the free model id rules, and should be set otherwise. */
    pricing: CustomLlmPricingSchema.optional(),
    /** Whether the upstream may train on prompts. Only allowed with pricing; without it,
     * or when unset, the model is assumed to train on prompts. Set it to false only for
     * an upstream that does not train on prompts. It never makes a custom LLM eligible
     * for zero data retention (`provider.zdr`), which excludes every custom LLM. */
    may_train_on_prompts: z.boolean().optional(),
    /** False keeps the row but serves it nowhere, as if it were deleted. Unset means enabled. */
    is_enabled: z.boolean().optional(),
  })
  .superRefine((definition, ctx) => {
    const clientApiKind = getCustomLlmClientApiKind(definition.opencode_settings?.ai_sdk_provider);
    if (definition.api_kinds && !definition.api_kinds.includes(clientApiKind)) {
      ctx.addIssue({
        code: 'custom',
        path: ['api_kinds'],
        message: `api_kinds must include ${clientApiKind}, the API clients use for this ai_sdk_provider`,
      });
    }
    if (definition.api_kinds?.includes('generate_content')) {
      // generateContent names the model and the streaming mode in the request path.
      if (definition.internal_id === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['internal_id'],
          message: 'api_kinds with generate_content needs internal_id, the upstream model',
        });
      }
      if (definition.disable_url_suffix) {
        ctx.addIssue({
          code: 'custom',
          path: ['disable_url_suffix'],
          message: 'api_kinds with generate_content cannot use disable_url_suffix',
        });
      }
    }
    if (definition.may_train_on_prompts !== undefined && !definition.pricing) {
      ctx.addIssue({
        code: 'custom',
        path: ['may_train_on_prompts'],
        message: 'may_train_on_prompts must not be set without pricing',
      });
    }
    if (definition.partner) {
      if (!definition.pricing) {
        ctx.addIssue({
          code: 'custom',
          path: ['pricing'],
          message: 'pricing must be set when partner is set',
        });
      }
      for (const key of ['public', 'organization_ids', 'group_ids', 'country_deny_list'] as const) {
        if (definition[key] !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: `${key} must not be set when partner is set`,
          });
        }
      }
    }
    if (!definition.public) return;
    // The consent page tells users the model is free of charge.
    if (definition.public.require_data_consent && definition.pricing) {
      ctx.addIssue({
        code: 'custom',
        path: ['pricing'],
        message: 'pricing must not be set when public.require_data_consent is set',
      });
    }
    for (const key of ['organization_ids', 'group_ids'] as const) {
      if (definition[key] !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `${key} must not be set when public is set`,
        });
      }
    }
  });

export type CustomLlmDefinition = z.infer<typeof CustomLlmDefinitionSchema>;

export const AutoFreeModelSchema = z.object({
  model: GatewayModelIdSchema,
  weight: z.number().int().nonnegative(),
  reasoning: z.object({
    enabled: z.boolean().optional(),
    effort: ReasoningEffortSchema.optional(),
  }),
});

export type AutoFreeModelConfig = z.infer<typeof AutoFreeModelSchema>;

export const AutoFreeConfigSchema = z.object({
  models: z.array(AutoFreeModelSchema).superRefine((models, ctx) => {
    const seen = new Set<string>();
    for (const [index, { model }] of models.entries()) {
      if (seen.has(model)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate model "${model}"`,
          path: [index, 'model'],
        });
      }
      seen.add(model);
    }
  }),
});

export type AutoFreeConfig = z.infer<typeof AutoFreeConfigSchema>;

export const GATEWAY_MODEL_LIST_MAX_COUNT = 200;

export const GatewayModelListConfigSchema = z.object({
  models: z
    .array(GatewayModelIdSchema)
    .max(GATEWAY_MODEL_LIST_MAX_COUNT)
    .superRefine((models, ctx) => {
      const seen = new Set<string>();
      for (const [index, model] of models.entries()) {
        if (seen.has(model)) {
          ctx.addIssue({ code: 'custom', message: `Duplicate model "${model}"`, path: [index] });
        }
        seen.add(model);
      }
    }),
});

export type GatewayModelListConfig = z.infer<typeof GatewayModelListConfigSchema>;

export const VercelModelIdOverrideSchema = z.object({
  openrouter_model_id: GatewayModelIdSchema,
  vercel_model_id: GatewayModelIdSchema,
});

export type VercelModelIdOverride = z.infer<typeof VercelModelIdOverrideSchema>;

export const VERCEL_MODEL_ID_OVERRIDES_MAX_COUNT = 200;

export const VercelModelIdOverridesConfigSchema = z.object({
  overrides: z
    .array(VercelModelIdOverrideSchema)
    .max(VERCEL_MODEL_ID_OVERRIDES_MAX_COUNT)
    .superRefine((overrides, ctx) => {
      const seen = new Set<string>();
      for (const [index, { openrouter_model_id }] of overrides.entries()) {
        if (seen.has(openrouter_model_id)) {
          ctx.addIssue({
            code: 'custom',
            message: `Duplicate OpenRouter model "${openrouter_model_id}"`,
            path: [index, 'openrouter_model_id'],
          });
        }
        seen.add(openrouter_model_id);
      }
    }),
});

export type VercelModelIdOverridesConfig = z.infer<typeof VercelModelIdOverridesConfigSchema>;

export const LatestAliasTargetSchema = z.object({
  alias: z.string().startsWith('~'),
  target: z.string().min(1),
  /** A newer target the alias switches to once `effective_at` passes. */
  pending: z
    .object({
      target: z.string().min(1),
      effective_at: z.iso.datetime(),
    })
    .optional(),
});

export type LatestAliasTarget = z.infer<typeof LatestAliasTargetSchema>;

export const LatestAliasTargetsConfigSchema = z.object({
  aliases: z.array(LatestAliasTargetSchema).superRefine((aliases, ctx) => {
    const seen = new Set<string>();
    for (const [index, { alias }] of aliases.entries()) {
      if (seen.has(alias)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate alias "${alias}"`,
          path: [index, 'alias'],
        });
      }
      seen.add(alias);
    }
  }),
});

export type LatestAliasTargetsConfig = z.infer<typeof LatestAliasTargetsConfigSchema>;

/** Parses stored alias target config into an alias-to-target map, empty when absent or invalid. */
export function parseLatestAliasTargetMap(config: unknown): Map<string, string> {
  if (config === null || config === undefined) return new Map();
  const parsed = LatestAliasTargetsConfigSchema.safeParse(config);
  if (!parsed.success) return new Map();
  return new Map(parsed.data.aliases.map(alias => [alias.alias, alias.target] as const));
}

export const PREFERRED_PROVIDER_ORDER_MAX_RULES = 200;
export const PREFERRED_PROVIDER_ORDER_MAX_PROVIDERS = 20;

/** An OpenRouter provider slug, optionally with an endpoint variant such as `minimax/fp8`. */
export const PreferredProviderSlugSchema = z
  .string()
  .trim()
  .regex(
    /^[a-z0-9.-]+(\/[a-z0-9.-]+)?$/,
    'Provider slugs may only contain lowercase letters, digits, . and -, with at most one /'
  );

const PreferredProviderOrderSubstringSchema = z
  .string()
  .trim()
  .regex(
    /^[a-z0-9./:~-]+$/,
    'Substrings may only contain lowercase letters, digits, and . / : ~ -'
  );

function uniqueStringArray<T extends z.ZodString>(item: T, label: string) {
  return z.array(item).superRefine((values, ctx) => {
    const seen = new Set<string>();
    for (const [index, value] of values.entries()) {
      if (seen.has(value)) {
        ctx.addIssue({ code: 'custom', message: `Duplicate ${label} "${value}"`, path: [index] });
      }
      seen.add(value);
    }
  });
}

/** Admin-only context for a provider rule, never part of routing or model matching. */
const ProviderRuleNoteSchema = z.string().trim().min(1).max(1000).optional();

/**
 * Matches a model ID that contains at least one `includes` substring and no
 * `excludes` substring.
 */
export const PreferredProviderOrderRuleSchema = z
  .object({
    includes: uniqueStringArray(PreferredProviderOrderSubstringSchema, 'substring').min(1),
    excludes: uniqueStringArray(PreferredProviderOrderSubstringSchema, 'substring').optional(),
    providers: uniqueStringArray(PreferredProviderSlugSchema, 'provider')
      .min(1)
      .max(PREFERRED_PROVIDER_ORDER_MAX_PROVIDERS),
    note: ProviderRuleNoteSchema,
  })
  .superRefine(({ includes, excludes }, ctx) => {
    for (const [index, exclude] of (excludes ?? []).entries()) {
      if (includes.includes(exclude)) {
        ctx.addIssue({
          code: 'custom',
          message: `"${exclude}" is both included and excluded`,
          path: ['excludes', index],
        });
      }
    }
  });

export type PreferredProviderOrderRule = z.infer<typeof PreferredProviderOrderRuleSchema>;

/**
 * Ordered rules: the first matching rule decides the provider order. Stored as
 * an array because jsonb does not keep object key order.
 */
export const PreferredProviderOrderConfigSchema = z.object({
  rules: z.array(PreferredProviderOrderRuleSchema).max(PREFERRED_PROVIDER_ORDER_MAX_RULES),
});

export type PreferredProviderOrderConfig = z.infer<typeof PreferredProviderOrderConfigSchema>;

export const BYOK_ONLY_PROVIDERS_MAX_RULES = 100;

/**
 * Providers Kilo never routes a model to on its own accounts, although they serve it: only a
 * caller's own key for the provider serves it there. Matches a model ID that contains at least one
 * `includes` substring and no `excludes` substring. `includePaidEnterprise` makes the rule apply
 * to non-trial enterprise organizations as well as to every other caller.
 */
export const ByokOnlyProviderRuleSchema = z
  .object({
    includes: uniqueStringArray(PreferredProviderOrderSubstringSchema, 'substring').min(1),
    excludes: uniqueStringArray(PreferredProviderOrderSubstringSchema, 'substring').optional(),
    providers: uniqueStringArray(
      z
        .string()
        .trim()
        .regex(/^[a-z0-9.-]+$/, 'Provider ids may only contain lowercase letters, digits, . and -'),
      'provider'
    ).min(1),
    includePaidEnterprise: z.boolean(),
    note: ProviderRuleNoteSchema,
  })
  .superRefine(({ includes, excludes }, ctx) => {
    for (const [index, exclude] of (excludes ?? []).entries()) {
      if (includes.includes(exclude)) {
        ctx.addIssue({
          code: 'custom',
          message: `"${exclude}" is both included and excluded`,
          path: ['excludes', index],
        });
      }
    }
  });

export type ByokOnlyProviderRule = z.infer<typeof ByokOnlyProviderRuleSchema>;

/** Every matching rule applies; their providers are combined. */
export const ByokOnlyProvidersConfigSchema = z.object({
  rules: z.array(ByokOnlyProviderRuleSchema).max(BYOK_ONLY_PROVIDERS_MAX_RULES),
});

export type ByokOnlyProvidersConfig = z.infer<typeof ByokOnlyProvidersConfigSchema>;

export const CUSTOM_PRICING_MAX_FREE_MODELS = 500;
export const CUSTOM_PRICING_MAX_EXPENSIVE_MODELS = 500;

/** A list of exact, non-alias model ids without duplicates. */
function customPricingModelListSchema(max: number, aliasClass: string) {
  return z
    .array(GatewayModelIdSchema)
    .max(max)
    .superRefine((models, ctx) => {
      const seen = new Set<string>();
      for (const [index, model] of models.entries()) {
        if (seen.has(model)) {
          ctx.addIssue({ code: 'custom', message: `Duplicate model "${model}"`, path: [index] });
        }
        if (model.startsWith('~')) {
          ctx.addIssue({
            code: 'custom',
            message: `"${model}" is a latest alias. Use a concrete model ID in ${aliasClass}_models.`,
            path: [index],
          });
        }
        seen.add(model);
      }
    })
    .default([]);
}

/** Per-model custom pricing (`models`) was removed in https://github.com/Kilo-Org/cloud/pull/13568;
 * revert that PR to restore it. */
export const CustomPricingConfigSchema = z.object({
  /** Exact model ids `isFreeModel` treats as free, on top of its built-in id rules. */
  free_models: customPricingModelListSchema(CUSTOM_PRICING_MAX_FREE_MODELS, 'free'),
  /** Exact model ids whose catalog name gets a `($$$$)` marker warning that they are extremely
   * expensive. Pricing and billing are unchanged. */
  expensive_models: customPricingModelListSchema(CUSTOM_PRICING_MAX_EXPENSIVE_MODELS, 'expensive'),
});

export type CustomPricingConfig = z.infer<typeof CustomPricingConfigSchema>;

// --- Gateway models ---

export const ModelArchitectureSchema = z.object({
  output_modalities: z.array(z.string()),
});

export const ModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  // The model types listed by Vercel AI Gateway; OpenRouter does not set a type.
  type: z
    .enum([
      'language',
      'embedding',
      'image',
      'video',
      'speech',
      'transcription',
      'reranking',
      'realtime',
      'evaluation',
    ])
    .optional()
    .catch(undefined),
  alias_target: z
    .object({
      slug: z.string().min(1),
    })
    .optional()
    .catch(undefined),
  architecture: ModelArchitectureSchema.optional().catch(undefined),
  reasoning: z
    .object({
      mandatory: z.boolean(),
      supported_efforts: z.array(ReasoningEffortSchema).optional(),
    })
    .optional()
    .catch(undefined),
});

/**
 * The fields Vercel AI Gateway's model list adds to describe a model, which Kilo needs to list
 * models that only Vercel serves. OpenRouter's list lacks them or uses other shapes, so its models
 * parse with `ModelSchema` alone.
 */
export const VercelModelSchema = ModelSchema.extend({
  description: z.string().optional().catch(undefined),
  /** Seconds since the epoch: when Vercel added the model, often a shared backfill date. */
  created: z.number().optional().catch(undefined),
  /** Seconds since the epoch. */
  released: z.number().optional().catch(undefined),
  context_window: z.number().optional().catch(undefined),
  max_tokens: z.number().optional().catch(undefined),
  modalities: z
    .object({ input: z.array(z.string()), output: z.array(z.string()) })
    .optional()
    .catch(undefined),
  supported_parameters: z.array(z.string()).optional().catch(undefined),
  pricing: z
    .object({
      input: z.string(),
      output: z.string(),
      input_cache_read: z.string().optional().catch(undefined),
      input_cache_write: z.string().optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
  /** Milliseconds since the epoch. */
  deprecated_at: z
    .number()
    .int()
    .min(0)
    .max(Date.UTC(9999, 11, 31))
    .optional()
    .catch(undefined),
  reasoning_options: z
    .array(
      z.object({
        type: z.string(),
        values: z.array(z.string()).optional().catch(undefined),
      })
    )
    .optional()
    .catch(undefined),
});

/** A gateway model list entry. The Vercel-only fields are never set on OpenRouter models. */
export type GatewayModel = z.infer<typeof VercelModelSchema>;

export const ModelsSchema = z.object({ data: z.array(ModelSchema) });

export const VercelModelsSchema = z.object({ data: z.array(VercelModelSchema) });

/**
 * Vercel AI Gateway's context-length price tiers of one token price: the price per token for
 * prompts of `min` up to `max` tokens. The first tier equals the base price field.
 */
export const PriceTiersSchema = z
  .array(z.looseObject({ cost: z.string() }))
  .optional()
  .catch(undefined);

export const EndpointPricingSchema = z.object({
  prompt: z.string(),
  completion: z.string(),
  image: z.string().optional(),
  request: z.string().optional(),
  input_cache_read: z.string().optional(),
  input_cache_write: z.string().optional(),
  web_search: z.string().optional(),
  internal_reasoning: z.string().optional(),
  discount: z.number().optional(),
  prompt_tiers: PriceTiersSchema,
  completion_tiers: PriceTiersSchema,
  input_cache_read_tiers: PriceTiersSchema,
  input_cache_write_tiers: PriceTiersSchema,
  ...TimeOfDayPricingFields,
});

export const EndpointInferenceRegionSchema = z.object({
  scope: z.string().optional().catch(undefined),
  geo_region: z.string().optional().catch(undefined),
  provider_region: z.string().optional().catch(undefined),
});

export const EndpointSchema = z.object({
  tag: z.string().optional(),
  provider_name: z.string().optional(),
  status: z.number().int().optional().catch(undefined),
  supports_tools: z.boolean().optional(),
  context_length: z.number().optional(),
  max_completion_tokens: z.number().int().positive().optional().catch(undefined),
  pricing: EndpointPricingSchema.optional(),
  // Vercel AI Gateway endpoint data policy flags; OpenRouter does not set them.
  has_zdr: z.boolean().optional().catch(undefined),
  has_no_training: z.boolean().optional().catch(undefined),
  headquarters_country: VercelCountryCodeSchema.optional().catch(undefined),
  /** Vercel AI Gateway: the regions the endpoint can be pinned to; OpenRouter does not set it. */
  inference_regions: z.array(EndpointInferenceRegionSchema).optional().catch(undefined),
});

export type Endpoint = z.infer<typeof EndpointSchema>;

// Keep the same compact capability flag as the stored endpoint projection.
const UpstreamEndpointSchema = EndpointSchema.omit({ supports_tools: true })
  .extend({ supported_parameters: z.array(z.unknown()).optional().catch(undefined) })
  .transform(({ supported_parameters, ...endpoint }) => ({
    ...endpoint,
    ...(supported_parameters && { supports_tools: supported_parameters.includes('tools') }),
  }));

export const EndpointsSchema = z.object({
  data: z.object({ endpoints: z.array(UpstreamEndpointSchema) }),
});

// =============================================================================
// C. Stripe type (inline)
// =============================================================================

// Stripe treats subscription statuses as an open set: the SDK types every
// generated enum as its documented values plus an arbitrary string, because the
// provider can return a value a pinned SDK version does not list. The column
// stores the provider's value unchanged, so the domain type mirrors that.
export type StripeSubscriptionStatus =
  | (typeof STRIPE_SUBSCRIPTION_STATUSES)[number]
  | (string & {});

// --- Code review terminal reasons ---

/**
 * Valid values for cloud_agent_code_reviews.terminal_reason.
 *
 * Single source of truth for the code review terminal reason enum. Worker-side
 * consumers re-export this as CLOUD_AGENT_TERMINAL_REASONS in
 * packages/worker-utils/src/cloud-agent-next-client.ts rather than maintaining
 * a second copy.
 */
export const CODE_REVIEW_TERMINAL_REASONS = [
  'billing',
  // The billed or acting user is blocked (abuse, ToS, deletion), not short on credit.
  'account_blocked',
  // The customer's compute account reached a quota (for example an EC2 account
  // limit). It is a confirmed account limit, separate from the Kilo container limit.
  'compute_account_limit_reached',
  'model_not_found',
  // The runtime does not support the requested variant (thinking effort) for the model.
  'model_variant_unsupported',
  // The Kilo account cannot use the session's organization, so the runtime
  // cannot load the organization's model catalog.
  'organization_unavailable',
  ...CODE_REVIEW_ACTION_REQUIRED_REASONS,
  'user_cancelled',
  // The pull request was closed unmerged before the review started. The same
  // commit can be reopened and reviewed later, so this is not supersession.
  'pull_request_closed',
  'superseded',
  'interrupted',
  'timeout',
  'upstream_error',
  'sandbox_error',
  'workspace_capacity',
  // Derived from the structured CloudAgentSafeFailure payload cloud-agent-next
  // already sends on the status callback. Before these existed the callback
  // dropped `failure.code` for every case except sandbox_storage_full, so these
  // outcomes landed with a NULL terminal_reason and were only recoverable by
  // pattern-matching the human-readable error_message in the admin router.
  // See apps/web/src/lib/code-reviews/terminal-reason-from-failure.ts.
  'assistant_failed',
  'model_catalog_unavailable',
  // Rate limiting is the single largest failure bucket, and who was throttled
  // decides whether it is actionable. Split by the provider ownership
  // cloud-agent-next now reports; the unqualified value remains for payloads
  // that carry no ownership.
  'assistant_rate_limited',
  'assistant_rate_limited_byok',
  'assistant_rate_limited_managed',
  // A ChatGPT plan usage limit on a "Sign in with ChatGPT" connection. It is
  // not a rate limit that clears in minutes, so it is kept apart from
  // assistant_rate_limited.
  'assistant_chatgpt_usage_limit',
  // A confirmed account quota: the gateway or the runtime said the account's
  // allowance is used up, so this is an expected limit and not an unattributed
  // rate limit. A bare HTTP 429 is not enough evidence and stays
  // assistant_rate_limited.
  'assistant_account_quota_exceeded',
  'assistant_unavailable',
  // `assistant_unavailable` collapsed two different gateway outcomes under one
  // label: a real upstream provider connection failure, and the gateway's own
  // `temporarily_unavailable` (our over-limit guard or our managed-provider
  // payment failure). The gateway tags the origin in `error_type` on the
  // response body; cloud-agent-next now maps it to a distinct reason so the
  // admin split reflects which component actually failed.
  'assistant_provider_disconnect',
  'assistant_gateway_unavailable',
  'assistant_timeout',
  'assistant_unauthorized',
  'assistant_invalid_request',
  'assistant_invalid_request_byok',
  'assistant_context_limit',
  'assistant_output_limit',
  'assistant_content_filter',
  'assistant_structured_output',
  'assistant_no_reply',
  'wrapper_failed',
  'runtime_startup_failed',
  'sandbox_connection',
  'delivery_failed',
  'workspace_setup_failed',
  'repository_clone_failed',
  'repository_auth_failed',
  'repository_checkout_failed',
  'session_import_failed',
  'setup_command_failed',
  'container_shutdown',
  // The review completed, but its provider summary was never published to the
  // merge request. Set by the web completion gate for GitLab provider reviews,
  // where the agent posts the note itself and there is no provider-verified
  // publication signal to trust. Deliberately NOT benign: it is a publish-rate
  // regression signal, not a customer or billing outcome.
  'review_summary_not_published',
  // Closed out by the stale review reaper because it sat in a non-terminal state
  // past the reap threshold. Distinct from 'timeout', which means the agent
  // itself timed out; this one means nothing ever reported back at all.
  'abandoned',
  'unknown',
] as const;

export type CodeReviewTerminalReason = (typeof CODE_REVIEW_TERMINAL_REASONS)[number];

/**
 * Subset of CODE_REVIEW_TERMINAL_REASONS that represent expected, non-system
 * outcomes (user/billing-driven cancellations or supersession). Alerting
 * detectors exclude these so they are not counted as system failures.
 *
 * KEEP IN SYNC with CODE_REVIEW_TERMINAL_REASONS — when adding a new reason
 * above, decide whether it is a system failure or a benign outcome and
 * include it here when it is the latter.
 */
export const CODE_REVIEW_BENIGN_TERMINAL_REASONS = [
  'billing',
  'account_blocked',
  // The customer's compute account reached a quota. Nothing on our side can
  // restore it, so it counts as an account limit rather than a system failure.
  'compute_account_limit_reached',
  'model_not_found',
  'github_installation_required',
  'github_ip_allow_list',
  'gitlab_project_access_required',
  'byok_invalid_key',
  'selected_model_unavailable',
  'user_cancelled',
  // A pull request the customer closed is their decision, not a system fault,
  // and the same commit can be reopened for review later.
  'pull_request_closed',
  'superseded',
  // The repository's own setup command failed. That is the customer's script,
  // not our infrastructure, so it must not page us. Every other new reason is
  // deliberately left as a system failure: under-alerting is how the Jul 2026
  // publish-rate collapse ran for three days unnoticed.
  'setup_command_failed',
  // The customer's own provider key hit its own quota. Nothing on our side is
  // broken and nothing on our side can fix it, so it must not page us.
  // 'assistant_rate_limited_managed' is deliberately NOT benign: that is our
  // key or our quota, and it is the case worth waking someone for. The
  // unqualified 'assistant_rate_limited' also stays non-benign, since unknown
  // ownership could be either.
  'assistant_rate_limited_byok',
  'assistant_invalid_request_byok',
  // The customer's own ChatGPT plan allowance ran out. Like a BYOK quota, only
  // the customer can restore it. 'model_variant_unsupported' and
  // 'organization_unavailable' are deliberately NOT benign: the first is drift
  // between the variants we offer and the runtime's list, and in the second
  // admission accepted an organization that the runtime cannot use.
  'assistant_chatgpt_usage_limit',
  // The account reached a confirmed quota, including Kilo's own shared-provider
  // allowance. That is an expected account limit rather than a platform defect,
  // so it is excluded from the system-failure rate while the review still counts
  // as failed. An unattributed 429 is not this reason and stays non-benign.
  'assistant_account_quota_exceeded',
  // Set only by the stale review reaper, which measures cleanup rather than the
  // fault that stranded the review, so alerting on it would count janitorial work
  // as incidents. Every stranded pending review measured on 2026-08-04 traced to
  // customer-side state: Code Reviewer disabled, the platform integration
  // suspended, or an action-required disable. The signal for genuinely stuck work
  // is the live "Running > 90m" queue health counter, which is unaffected by this
  // and does not depend on a review having been reaped yet.
  'abandoned',
] as const satisfies readonly CodeReviewTerminalReason[];

export type CodeReviewBenignTerminalReason = (typeof CODE_REVIEW_BENIGN_TERMINAL_REASONS)[number];

export const CONTAINER_USAGE_SUBJECT_TYPES = ['user', 'org'] as const;
export type ContainerUsageSubjectType = (typeof CONTAINER_USAGE_SUBJECT_TYPES)[number];
export const CONTAINER_USAGE_INTERVAL_STATUSES = ['open', 'closed'] as const;
export type ContainerUsageIntervalStatus = (typeof CONTAINER_USAGE_INTERVAL_STATUSES)[number];

/** Terminal reasons for a closed container_usage_interval row. */
export const CONTAINER_USAGE_CLOSE_REASONS = [
  'exit',
  'runtime_signal',
  'activity_expired',
  'reconciled',
  'unconfirmed',
  'superseded',
] as const;

export type ContainerUsageCloseReason = (typeof CONTAINER_USAGE_CLOSE_REASONS)[number];
