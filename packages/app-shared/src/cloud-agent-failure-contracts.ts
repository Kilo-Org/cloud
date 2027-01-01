import { z } from 'zod';

/** The stable failure-responsibility taxonomy shared across services. */
export const CLOUD_AGENT_FAILURE_RESPONSIBILITIES = [
  'platform',
  'provider',
  'user',
  'unknown',
] as const;

export type CloudAgentFailureResponsibility = (typeof CLOUD_AGENT_FAILURE_RESPONSIBILITIES)[number];

export const CLOUD_AGENT_FAILURE_STAGES = [
  'pre_dispatch',
  'post_dispatch_no_activity',
  'agent_activity',
  'interruption',
  'unknown',
] as const;

export const CloudAgentFailureStageSchema = z.enum(CLOUD_AGENT_FAILURE_STAGES);
export type CloudAgentFailureStage = z.infer<typeof CloudAgentFailureStageSchema>;

export const CLOUD_AGENT_FAILURE_CODES = [
  'sandbox_connect_failed',
  'workspace_setup_failed',
  'kilo_server_failed',
  'wrapper_start_failed',
  'invalid_delivery_request',
  'session_metadata_missing',
  'model_missing',
  'delivery_failure_unknown',
  'wrapper_disconnected',
  'wrapper_no_output',
  'wrapper_ping_timeout',
  'wrapper_error_before_activity',
  'assistant_error',
  'wrapper_error_after_activity',
  'missing_assistant_reply',
  'payment_required',
  'admission_billing_unavailable',
  'container_limit_reached',
  'compute_account_limit_reached',
  'account_blocked',
  'user_interrupt',
  'container_shutdown',
  'system_interrupt',
  'unclassified',
] as const;

export const CloudAgentFailureCodeSchema = z.enum(CLOUD_AGENT_FAILURE_CODES);
export type CloudAgentFailureCode = z.infer<typeof CloudAgentFailureCodeSchema>;

export const WORKSPACE_FAILURE_SUBTYPES = [
  'git_clone_timeout',
  'git_checkout_timeout',
  'commit_read_timeout',
  'git_authentication_failed',
  'git_ip_allow_list_blocked',
  'git_rate_limited',
  'git_network_failed',
  'git_remote_server_error',
  'git_pack_corrupt',
  'git_checkout_conflict',
  'git_branch_missing',
  'base_branch_changed',
  'base_branch_missing',
  'base_branch_stale',
  'sandbox_storage_full',
  'kilo_import_timeout',
  'kilo_import_failed',
  'setup_command_timeout',
  'setup_command_failed',
  'workspace_snapshot_start_failed',
  'environment_snapshot_required',
  'workspace_setup_unknown',
] as const;

export const WorkspaceFailureSubtypeSchema = z.enum(WORKSPACE_FAILURE_SUBTYPES);
export type WorkspaceFailureSubtype = z.infer<typeof WorkspaceFailureSubtypeSchema>;

export const CLOUD_AGENT_SESSION_FAILURE_CODES = [
  'sandbox_id_derivation_failed',
  'do_registration_rejected',
  'initial_admission_rejected',
  'initial_queue_full',
  'invalid_initial_intent',
  'do_rpc_outcome_unknown',
] as const;

export const CloudAgentSessionFailureCodeSchema = z.enum(CLOUD_AGENT_SESSION_FAILURE_CODES);
export type CloudAgentSessionFailureCode = z.infer<typeof CloudAgentSessionFailureCodeSchema>;

export const CLOUD_AGENT_SESSION_FAILURE_STAGES = [
  'sandbox_identity',
  'registration',
  'initial_admission',
  'transport',
] as const;

export const CloudAgentSessionFailureStageSchema = z.enum(CLOUD_AGENT_SESSION_FAILURE_STAGES);

/**
 * Bounded admission-result codes carried across the setup failure boundary so
 * the classifier can attribute an `initial_admission` rejection. `UNKNOWN` is a
 * runtime sentinel for a code this version does not recognise.
 */
export const CLOUD_AGENT_ADMISSION_FAILURE_CODES = [
  'NOT_FOUND',
  'BAD_REQUEST',
  'INTERNAL',
  'PAYMENT_REQUIRED',
  'COMPUTE_STOPPING',
  'BILLING_UNAVAILABLE',
  'PENDING_QUEUE_FULL',
  'FORBIDDEN',
  'MODEL_VALIDATION_UNAVAILABLE',
  'SANDBOX_CONNECT_FAILED',
  'WORKSPACE_SETUP_FAILED',
  'KILO_SERVER_FAILED',
  'WRAPPER_START_FAILED',
  'WRAPPER_FINALIZING',
  'UNKNOWN',
] as const;
export const CloudAgentAdmissionFailureCodeSchema = z.enum(CLOUD_AGENT_ADMISSION_FAILURE_CODES);
export type CloudAgentAdmissionFailureCode = z.infer<typeof CloudAgentAdmissionFailureCodeSchema>;

const KNOWN_ADMISSION_FAILURE_CODES = new Set<string>(CLOUD_AGENT_ADMISSION_FAILURE_CODES);

export function toAdmissionFailureCode(code: string | undefined): CloudAgentAdmissionFailureCode {
  return code !== undefined && KNOWN_ADMISSION_FAILURE_CODES.has(code)
    ? (code as CloudAgentAdmissionFailureCode)
    : 'UNKNOWN';
}

/**
 * Canonical session-establishment failure contract shared by producers, report
 * storage, and telemetry. The stage/code pairs are closed, and an
 * `initial_admission` failure must carry the bounded admission code so the
 * classifier can attribute the rejection.
 */
export const CloudAgentSessionFailureSchema = z.discriminatedUnion('stage', [
  z.object({
    stage: z.literal('sandbox_identity'),
    code: z.literal('sandbox_id_derivation_failed'),
  }),
  z.object({ stage: z.literal('registration'), code: z.literal('do_registration_rejected') }),
  z.object({
    stage: z.literal('initial_admission'),
    code: z.enum(['initial_admission_rejected', 'initial_queue_full', 'invalid_initial_intent']),
    admissionCode: CloudAgentAdmissionFailureCodeSchema,
  }),
  z.object({ stage: z.literal('transport'), code: z.literal('do_rpc_outcome_unknown') }),
]);
export type CloudAgentSessionFailure = z.infer<typeof CloudAgentSessionFailureSchema>;

export const CloudAgentFailureResponsibilitySchema = z.enum(CLOUD_AGENT_FAILURE_RESPONSIBILITIES);

export const CLOUD_AGENT_FAILURE_REASONS = [
  'insufficient_credits',
  'rate_limited',
  'model_unavailable',
  'provider_authentication',
  'setup_command',
  'source_control_authentication',
  'source_control_configuration',
  'source_control_clone_timeout',
  'source_control_checkout_timeout',
  'source_control_repository_corrupt',
  'sandbox_capacity',
  'sandbox_connectivity',
  'runtime_startup',
  'wrapper_liveness',
  'delivery',
  'managed_provider_unavailable',
  'managed_provider_authentication',
  'managed_model_configuration',
  'model_catalog_unavailable',
  'chatgpt_usage_limit',
  'organization_unavailable',
  'variant_unsupported',
  'provider_unavailable',
  'provider_disconnect',
  'gateway_unavailable',
  'request_timeout',
  'assistant_invalid_request',
  'assistant_context_limit',
  'assistant_output_limit',
  'assistant_content_filter',
  'assistant_structured_output',
  'provider_ownership_unknown',
  'source_control_network',
  'source_control_server_error',
  'assistant_unknown',
  'wrapper_disconnected',
  'wrapper_startup',
  'wrapper_crash',
  'assistant_no_reply',
  'user_interrupt',
  'container_shutdown',
  'system_interrupt',
  'workspace_unknown',
  'session_import_timeout',
  'session_import_failed',
  'setup_command_timeout',
  'container_limit_reached',
  'compute_account_limit_reached',
  'account_blocked',
  'admission_capacity',
  'admission_not_found',
  'admission_internal',
  'admission_compute_stopping',
  'admission_billing_unavailable',
  'admission_forbidden',
  'session_coordination',
  'initial_request_invalid',
  'initial_admission_unknown',
  // Deprecated producer values: the classifier now emits the `assistant_*`
  // reasons above. Retained so historical rows in the unconstrained text column
  // still resolve to a label instead of rendering blank for the retention window.
  'invalid_request',
  'context_limit',
  'output_limit',
  'content_filter',
  'structured_output',
  'unclassified',
] as const;
export const CloudAgentFailureReasonSchema = z.enum(CLOUD_AGENT_FAILURE_REASONS);
export type CloudAgentFailureReason = z.infer<typeof CloudAgentFailureReasonSchema>;

export const CLOUD_AGENT_FAILURE_NULL_DEFAULTS = {
  setup: {
    stage: 'unknown',
    code: 'unclassified',
    responsibility: 'unknown',
    reason: 'unclassified',
  },
  run: {
    stage: 'unknown',
    code: 'unclassified',
    responsibility: 'unknown',
    reason: 'unclassified',
  },
} as const satisfies Record<
  'setup' | 'run',
  {
    stage: string;
    code: string;
    responsibility: CloudAgentFailureResponsibility;
    reason: CloudAgentFailureReason;
  }
>;

export const CLOUD_AGENT_PROVIDER_OWNERSHIPS = ['managed', 'byok', 'unknown'] as const;
export const CloudAgentProviderOwnershipSchema = z.enum(CLOUD_AGENT_PROVIDER_OWNERSHIPS);
export type CloudAgentProviderOwnership = z.infer<typeof CloudAgentProviderOwnershipSchema>;

export const CLOUD_AGENT_ASSISTANT_FAILURE_REASONS = [
  'insufficient_credits',
  'rate_limited',
  'model_unavailable',
  'provider_authentication',
  'provider_unavailable',
  'provider_disconnect',
  'gateway_unavailable',
  'timeout',
  'invalid_request',
  'context_limit',
  'output_limit',
  'content_filter',
  'structured_output',
  'model_catalog_unavailable',
  'chatgpt_usage_limit',
  'account_quota_exceeded',
  'organization_unavailable',
  'variant_unsupported',
  'unknown',
] as const;
export const CloudAgentAssistantFailureReasonSchema = z.enum(CLOUD_AGENT_ASSISTANT_FAILURE_REASONS);
export type CloudAgentAssistantFailureReason = z.infer<
  typeof CloudAgentAssistantFailureReasonSchema
>;

export const CLOUD_AGENT_SAFE_FAILURE_MESSAGE_MAX_LENGTH = 4_096;

export const CloudAgentSafeFailureSchema = z
  .object({
    stage: CloudAgentFailureStageSchema.optional(),
    code: CloudAgentFailureCodeSchema.optional(),
    subtype: WorkspaceFailureSubtypeSchema.optional(),
    attempts: z.number().int().nonnegative().optional(),
    message: z.string().min(1).max(CLOUD_AGENT_SAFE_FAILURE_MESSAGE_MAX_LENGTH).optional(),
    // `assistant_error` is a single code covering every provider-side failure,
    // so on its own it cannot tell rate limiting apart from an outage, and it
    // cannot say whose key was throttled. Both values are already computed by
    // classifyAssistantFailure and persisted on the session message state; these
    // fields carry them across the callback so receivers stop having to infer
    // the reason from the safe message text.
    //
    // Deliberately not covered by a refine. This schema is `.strict()` and
    // CloudAgentCallbackFailureSchema turns any parse failure into `undefined`,
    // which discards the WHOLE failure object (stage, code, subtype, message),
    // not just the offending field. Neither field carries an invariant worth
    // that blast radius.
    assistantReason: CloudAgentAssistantFailureReasonSchema.optional(),
    providerOwnership: CloudAgentProviderOwnershipSchema.optional(),
  })
  .strict()
  .refine(failure => failure.subtype === undefined || failure.code === 'workspace_setup_failed', {
    message: 'Workspace failure subtype requires workspace_setup_failed failure code',
    path: ['subtype'],
  });

export type CloudAgentSafeFailure = z.infer<typeof CloudAgentSafeFailureSchema>;

export const CloudAgentCallbackFailureSchema = z.preprocess(failure => {
  const parsed = CloudAgentSafeFailureSchema.safeParse(failure);
  return parsed.success ? parsed.data : undefined;
}, CloudAgentSafeFailureSchema.optional());

export function isWorkspaceFailureSubtype(value: unknown): value is WorkspaceFailureSubtype {
  return WorkspaceFailureSubtypeSchema.safeParse(value).success;
}
