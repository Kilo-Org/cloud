import * as z from 'zod';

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

export const ExecutionCallbackStatusSchema = z.enum(['completed', 'failed', 'interrupted']);

export type ExecutionCallbackStatus = z.infer<typeof ExecutionCallbackStatusSchema>;

export function parseExecutionCallbackStatus(status: string): ExecutionCallbackStatus {
  return status === 'completed' || status === 'interrupted' ? status : 'failed';
}

export function isWorkspaceFailureSubtype(value: unknown): value is WorkspaceFailureSubtype {
  return WorkspaceFailureSubtypeSchema.safeParse(value).success;
}
