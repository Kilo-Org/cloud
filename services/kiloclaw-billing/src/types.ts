import type { BundleBinding } from '@kilocode/secrets-client';
import type { WebInternalAuthEnv } from '@kilocode/worker-utils/web-internal-credential';

export const BILLING_HOURLY_CRON = '0 * * * *';
export const INSTANCE_DESTRUCTION_QUARTER_HOURLY_CRON = '5,20,35,50 * * * *';

export const BILLING_SWEEP_ORDER = [
  'credit_renewal',
  'commit_retirement_guard',
  'interrupted_auto_resume',
  'trial_expiry',
  'organization_trial_expiry',
  'subscription_expiry',
  'instance_destruction',
  'past_due_cleanup',
  'intro_schedule_repair',
  'destruction_warning',
  'trial_warning',
  'earlybird_warning',
  'complementary_inference_ended',
] as const;

export const BILLING_QUEUE_MAX_RETRIES = 3;

export type BillingSweepKind = (typeof BILLING_SWEEP_ORDER)[number];
export type CreditRenewalMessageSweep =
  | 'credit_renewal_discovery'
  | 'credit_renewal_item'
  | 'credit_renewal_terminal_failure';
export type BillingMessageSweep = BillingSweepKind | CreditRenewalMessageSweep;

export type LifecycleQueueMessage = {
  kind: 'lifecycle';
  runId: string;
  sweep: BillingSweepKind;
};

export type StandaloneInstanceDestructionQueueMessage = {
  kind: 'standalone_instance_destruction';
  runId: string;
  sweep: 'instance_destruction';
};

export type CreditRenewalDiscoveryQueueMessage = {
  kind: 'credit_renewal_discovery';
  runId: string;
  sweep: 'credit_renewal_discovery';
  cutoffTime?: string;
  cursorSubscriptionId?: string;
  cursorRenewalBoundary?: string;
  pageBudget?: number;
  wallClockBudgetMs?: number;
};

export type CreditRenewalDiscoveryContinuationQueueMessage = {
  kind: 'credit_renewal_discovery_continuation';
  runId: string;
  sweep: 'credit_renewal_discovery';
  cutoffTime: string;
  cursorSubscriptionId: string;
  cursorRenewalBoundary: string;
  pageBudget?: number;
  wallClockBudgetMs?: number;
};

export type CreditRenewalItemQueueMessage = {
  kind: 'credit_renewal_item';
  runId: string;
  sweep: 'credit_renewal_item';
  subscriptionId: string;
  userId?: string;
  renewalBoundary: string;
  discoveredAt?: string;
  resolveTerminalFailureOnExpectedOutcome?: boolean;
  diagnostics?: {
    instanceId: string | null;
    plan: string;
    status: string;
  };
};

export type CreditRenewalTerminalFailureQueueMessage = {
  kind: 'credit_renewal_terminal_failure';
  runId: string;
  sweep: 'credit_renewal_terminal_failure';
  subscriptionId: string;
  renewalBoundary: string;
  attempts: number;
  failureMessage?: string;
};

export type CommitRetirementGuardPageQueueMessage = {
  kind: 'commit_retirement_guard_page';
  runId: string;
  sweep: 'commit_retirement_guard';
  cutoffTime?: string;
  cursorSubscriptionId?: string;
  cursorFinalBoundary?: string;
  pageBudget?: number;
  wallClockBudgetMs?: number;
};

export type CommitRetirementGuardContinuationQueueMessage = {
  kind: 'commit_retirement_guard_continuation';
  runId: string;
  sweep: 'commit_retirement_guard';
  cutoffTime: string;
  cursorSubscriptionId: string;
  cursorFinalBoundary: string;
  pageBudget?: number;
  wallClockBudgetMs?: number;
};

export type CommitRetirementGuardQueueMessage =
  | CommitRetirementGuardPageQueueMessage
  | CommitRetirementGuardContinuationQueueMessage;

export type CreditRenewalQueueMessage =
  | CreditRenewalDiscoveryQueueMessage
  | CreditRenewalDiscoveryContinuationQueueMessage
  | CreditRenewalItemQueueMessage
  | CreditRenewalTerminalFailureQueueMessage;

export type TrialExpiryPageQueueMessage = {
  kind: 'trial_expiry_page';
  runId: string;
  sweep: 'trial_expiry';
  cutoffTime?: string;
  cursorSubscriptionId?: string;
  cursorTrialEndsAt?: string;
  pageBudget?: number;
  wallClockBudgetMs?: number;
};

export type TrialExpiryContinuationQueueMessage = {
  kind: 'trial_expiry_continuation';
  runId: string;
  sweep: 'trial_expiry';
  cutoffTime: string;
  cursorSubscriptionId: string;
  cursorTrialEndsAt: string;
  pageBudget?: number;
  wallClockBudgetMs?: number;
};

export type TrialExpiryQueueMessage =
  | TrialExpiryPageQueueMessage
  | TrialExpiryContinuationQueueMessage;

export type OrganizationTrialExpiryPageQueueMessage = {
  kind: 'organization_trial_expiry_page';
  runId: string;
  sweep: 'organization_trial_expiry';
  cutoffTime?: string;
  cursorSubscriptionId?: string;
  cursorHardExpiryBoundary?: string;
  pageBudget?: number;
  wallClockBudgetMs?: number;
};

export type OrganizationTrialExpiryContinuationQueueMessage = {
  kind: 'organization_trial_expiry_continuation';
  runId: string;
  sweep: 'organization_trial_expiry';
  cutoffTime: string;
  cursorSubscriptionId: string;
  cursorHardExpiryBoundary: string;
  pageBudget?: number;
  wallClockBudgetMs?: number;
};

export type OrganizationTrialExpiryQueueMessage =
  | OrganizationTrialExpiryPageQueueMessage
  | OrganizationTrialExpiryContinuationQueueMessage;

export type LifecycleProducerQueueMessage =
  | LifecycleQueueMessage
  | StandaloneInstanceDestructionQueueMessage
  | CreditRenewalQueueMessage
  | CommitRetirementGuardQueueMessage
  | TrialExpiryQueueMessage
  | OrganizationTrialExpiryQueueMessage;

export type BillingQueueMessage =
  | LifecycleQueueMessage
  | StandaloneInstanceDestructionQueueMessage
  | CreditRenewalQueueMessage
  | CommitRetirementGuardQueueMessage
  | TrialExpiryQueueMessage
  | OrganizationTrialExpiryQueueMessage;

export type ServiceFetcher = {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
};

export type BillingWorkerEnv = {
  HYPERDRIVE: { connectionString: string };
  LIFECYCLE_QUEUE: Queue<LifecycleProducerQueueMessage>;
  KILOCLAW: ServiceFetcher;
  KILOCODE_BACKEND_BASE_URL: string;
  STRIPE_KILOCLAW_2026_03_19_STANDARD_INTRO_PRICE_ID: string;
  STRIPE_KILOCLAW_2026_03_19_STANDARD_PRICE_ID: string;
  STRIPE_KILOCLAW_2026_03_19_COMMIT_PRICE_ID: string;
  STRIPE_KILOCLAW_2026_05_10_STANDARD_PRICE_ID: string;
  STRIPE_KILOCLAW_2026_05_10_COMMIT_PRICE_ID: string;
  INTERNAL_API_SECRET?: string;
  WEB_CALLBACK_AUTH?: string;
  STS?: BundleBinding & NonNullable<WebInternalAuthEnv['STS']>;
  SECRETS_SOURCE?: string;
};
