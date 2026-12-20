import {
  classifyCloudAgentFailure,
  type CloudAgentAssistantFailureReason,
  type CloudAgentFailureCode,
  type CloudAgentFailureReason,
  type CloudAgentFailureResponsibility,
  type CloudAgentFailureStage,
  type CloudAgentProviderOwnership,
  type WorkspaceFailureSubtype,
} from '@kilocode/worker-utils/cloud-agent-failure';
import { PREPARATION_CANCELLED_CODE } from '@kilocode/cloud-agent-sdk/preparation-attempts';
import {
  assistantTerminalCode,
  missingAgentSlug,
  resolveAssistantProviderOwnership,
} from '../shared/assistant-failure.js';

/**
 * The accepted-vs-pre-dispatch fact is captured at the committing transition.
 * A wrapper outcome `reason` is arbitrary text, so anything unrecognized falls
 * through to `unknown`/`unclassified` rather than being forced into
 * `pre_dispatch`.
 */
export type ControlPlaneDispatchState = 'pre_dispatch' | 'accepted';

/**
 * Default-off Worker gate for emitting the dedicated compute account limit
 * failure code. Readers must be compatible before it is enabled; see
 * `docs/runtime-rollout.md`.
 */
export const CLOUD_AGENT_COMPUTE_ACCOUNT_LIMIT_CODE_ENV = 'CLOUD_AGENT_COMPUTE_ACCOUNT_LIMIT_CODE';

export function computeAccountLimitCodeEnabled(
  env: { CLOUD_AGENT_COMPUTE_ACCOUNT_LIMIT_CODE?: string } | undefined
): boolean {
  return env?.CLOUD_AGENT_COMPUTE_ACCOUNT_LIMIT_CODE === '1';
}

export type ControlPlaneFailureClassificationOptions = {
  computeAccountLimitCode?: boolean;
};

export type ControlPlaneFailureClassification = {
  stage: CloudAgentFailureStage;
  code: CloudAgentFailureCode;
};

const PRE_DISPATCH: ControlPlaneFailureClassification = {
  stage: 'pre_dispatch',
  code: 'wrapper_start_failed',
};
const POST_DISPATCH_WRAPPER_DISCONNECTED: ControlPlaneFailureClassification = {
  stage: 'post_dispatch_no_activity',
  code: 'wrapper_disconnected',
};
const PRE_DISPATCH_SANDBOX_CONNECT: ControlPlaneFailureClassification = {
  stage: 'pre_dispatch',
  code: 'sandbox_connect_failed',
};
const PRE_DISPATCH_KILO_SERVER: ControlPlaneFailureClassification = {
  stage: 'pre_dispatch',
  code: 'kilo_server_failed',
};
const POST_DISPATCH_WRAPPER_NO_OUTPUT: ControlPlaneFailureClassification = {
  stage: 'post_dispatch_no_activity',
  code: 'wrapper_no_output',
};
const POST_DISPATCH_WRAPPER_ERROR_BEFORE_ACTIVITY: ControlPlaneFailureClassification = {
  stage: 'post_dispatch_no_activity',
  code: 'wrapper_error_before_activity',
};
const POST_DISPATCH_WRAPPER_PING_TIMEOUT: ControlPlaneFailureClassification = {
  stage: 'post_dispatch_no_activity',
  code: 'wrapper_ping_timeout',
};
const INTERRUPTION_USER: ControlPlaneFailureClassification = {
  stage: 'interruption',
  code: 'user_interrupt',
};
const INTERRUPTION_SYSTEM: ControlPlaneFailureClassification = {
  stage: 'interruption',
  code: 'system_interrupt',
};
const UNKNOWN: ControlPlaneFailureClassification = {
  stage: 'unknown',
  code: 'unclassified',
};

export function classifyControlPlaneFailure(
  reason: string | undefined,
  dispatchState: ControlPlaneDispatchState,
  status: 'failed' | 'interrupted',
  workspaceSubtype?: WorkspaceFailureSubtype,
  options?: ControlPlaneFailureClassificationOptions
): ControlPlaneFailureClassification {
  if (status === 'interrupted') {
    // An interrupted lifecycle is a cancellation, never a platform failure,
    // even when a wrapper supplied arbitrary text as the reason.
    return reason === 'queued_message_cancelled' ||
      reason === 'interruption_unconfirmed' ||
      reason === 'interrupted'
      ? INTERRUPTION_USER
      : INTERRUPTION_SYSTEM;
  }
  if (workspaceSubtype !== undefined) {
    // The runtime started; a clone/checkout failure is workspace setup, not a
    // wrapper that failed to start.
    return { stage: 'pre_dispatch', code: 'workspace_setup_failed' };
  }
  switch (reason) {
    case 'missing_metadata':
      return { stage: 'pre_dispatch', code: 'session_metadata_missing' };
    case 'runtime_artifact_unauthorized':
    case 'runtime_artifact_invalid':
    case 'runtime_cli_probe_failed':
    case 'runtime_supervisor_missing':
    case 'runtime_startup_failed':
    case 'environment_restore_failed':
    case 'environment_restore_unavailable':
    case 'preparation_timeout':
    case 'attach_exhausted':
      return PRE_DISPATCH;
    // Spec §10 reasons for the new plane (the mapping's one owner).
    case 'workspace_setup_failed':
      return { stage: 'pre_dispatch', code: 'workspace_setup_failed' };
    case 'credential_upgrade_required':
    case 'factory_authorization_unavailable':
    case 'repository_access_failed':
    case 'github_repository_access_denied':
    case 'github_integration_mismatch':
    case 'github_installation_token_rejected':
    case 'github_ip_allow_list':
      return { stage: 'pre_dispatch', code: 'workspace_setup_failed' };
    case 'billing_blocked':
      return { stage: 'pre_dispatch', code: 'payment_required' };
    case 'container_limit_reached':
      return { stage: 'pre_dispatch', code: 'container_limit_reached' };
    // The customer's own EC2 account quota is a confirmed account limit, not a platform
    // fault. The dedicated code separates it from both sandbox connectivity and the Kilo
    // concurrent-container limit, but stays behind a default-off gate until every report
    // reader accepts it.
    case 'byoc_aws_quota_exceeded':
      return options?.computeAccountLimitCode === true
        ? { stage: 'pre_dispatch', code: 'compute_account_limit_reached' }
        : { stage: 'pre_dispatch', code: 'container_limit_reached' };
    case 'account_blocked':
      return { stage: 'pre_dispatch', code: 'account_blocked' };
    case 'billing_unavailable':
    case 'compute_admission_unavailable':
      return { stage: 'pre_dispatch', code: 'admission_billing_unavailable' };
    case 'invalid_configuration':
    case 'network_secret_configuration_invalid':
    case 'sandbox_create_failed':
    case 'disk_recovery_pending':
    case 'sandbox_unreachable':
      return PRE_DISPATCH_SANDBOX_CONNECT;
    case 'agent_unavailable':
      return dispatchState === 'accepted'
        ? POST_DISPATCH_WRAPPER_DISCONNECTED
        : PRE_DISPATCH_KILO_SERVER;
    // `sandbox_out_of_memory` is a hang restart after an expired memory hold:
    // still a post-dispatch wrapper-path failure, but with a reason triage can name.
    case 'connection_lost':
    case 'sandbox_lost':
    case 'agent_restarted':
    case 'sandbox_out_of_memory':
    case 'agent_unresponsive':
      return POST_DISPATCH_WRAPPER_DISCONNECTED;
    case 'no_progress':
    case 'no_outcome':
    case 'completion_unconfirmed':
    case 'completion_quiet_drain':
      return POST_DISPATCH_WRAPPER_NO_OUTPUT;
    case 'prompt_failed':
      return POST_DISPATCH_WRAPPER_ERROR_BEFORE_ACTIVITY;
    case 'sandbox_stopped':
    case 'execution_limit':
    case PREPARATION_CANCELLED_CODE:
      // Spec §10 maps both to interruption/system_interrupt. The report schema
      // permits an interruption classification only on an interrupted run, so
      // the report writer reports a run carrying this classification as
      // interrupted rather than dropping the report.
      return INTERRUPTION_SYSTEM;
    case 'prompt_exhausted':
      return dispatchState === 'accepted'
        ? POST_DISPATCH_WRAPPER_DISCONNECTED
        : { stage: 'pre_dispatch', code: 'invalid_delivery_request' };
    case 'environment_failed':
    case 'environment_stopped':
    case 'credential_containment_unavailable':
    case 'launch_failed':
    case 'network_policy_failed':
      return dispatchState === 'accepted'
        ? POST_DISPATCH_WRAPPER_DISCONNECTED
        : PRE_DISPATCH_SANDBOX_CONNECT;
    case 'provider_unknown':
      return dispatchState === 'accepted'
        ? POST_DISPATCH_WRAPPER_DISCONNECTED
        : PRE_DISPATCH_SANDBOX_CONNECT;
    case 'runtime_unhealthy':
    case 'health_unhealthy_absent':
    case 'health_unhealthy_unresponsive':
    case 'kilo_unhealthy':
    case 'control_replaced':
    case 'control_disconnected':
    case 'idle':
      return dispatchState === 'accepted' ? POST_DISPATCH_WRAPPER_DISCONNECTED : PRE_DISPATCH;
    case 'heartbeat_expired':
      return dispatchState === 'accepted' ? POST_DISPATCH_WRAPPER_PING_TIMEOUT : PRE_DISPATCH;
    case 'accepted_overdue':
      return { stage: 'post_dispatch_no_activity', code: 'wrapper_no_output' };
    case 'invalid_model':
      return { stage: 'pre_dispatch', code: 'model_missing' };
    case 'queued_message_cancelled':
    case 'interruption_unconfirmed':
    case undefined:
      return UNKNOWN;
    default:
      return UNKNOWN;
  }
}

/**
 * A reason that already names a confirmed workspace cause but carries no subtype
 * fact. The route records a provider's access refusal as a reason only, so the
 * message keeps its own copy and callback payload; the classifier still needs
 * the subtype the wrapper path produces for the same refusal, or a confirmed
 * cause counts as unknown.
 */
function classifierWorkspaceSubtype(
  reason: string | undefined
): WorkspaceFailureSubtype | undefined {
  switch (reason) {
    case 'github_ip_allow_list':
      return 'git_ip_allow_list_blocked';
    case 'github_repository_access_denied':
    case 'github_integration_mismatch':
      return 'git_authentication_failed';
    default:
      return undefined;
  }
}

export type ControlPlaneRunFailure = {
  stage: CloudAgentFailureStage;
  code: CloudAgentFailureCode;
  /**
   * The report `run.status` this classification belongs to. It lives here, the
   * one mapping owner, so the report writer never re-derives it: an interruption
   * classification is only representable on an interrupted run (spec §10, report
   * schema), so a `failed` run classified as an interruption reports as
   * `interrupted` rather than being dropped.
   */
  reportStatus: 'failed' | 'interrupted';
  responsibility?: CloudAgentFailureResponsibility;
  failureReason?: CloudAgentFailureReason;
};

function reportStatusFor(
  classification: ControlPlaneFailureClassification
): 'failed' | 'interrupted' {
  return classification.stage === 'interruption' ? 'interrupted' : 'failed';
}

/**
 * The control-plane counterpart of the legacy `emitRunStateReport` mapping.
 * Bounded assistant facts, when present, raise the run to `agent_activity` so
 * the frozen classifier can attribute the assistant failure; otherwise the
 * coordinator mapping is passed through unchanged. Responsibility and reason
 * are reported only for a `failed` run.
 */
export function classifyControlPlaneRunFailure(input: {
  reason: string | undefined;
  dispatchState: ControlPlaneDispatchState;
  status: 'failed' | 'interrupted';
  assistantReason?: CloudAgentAssistantFailureReason;
  providerOwnership?: CloudAgentProviderOwnership;
  admittedModel?: string;
  workspaceSubtype?: WorkspaceFailureSubtype;
  computeAccountLimitCode?: boolean;
}): ControlPlaneRunFailure {
  const base = classifyControlPlaneFailure(
    input.reason,
    input.dispatchState,
    input.status,
    input.workspaceSubtype,
    { computeAccountLimitCode: input.computeAccountLimitCode === true }
  );
  if (input.status !== 'failed') return { ...base, reportStatus: reportStatusFor(base) };
  if (input.assistantReason === undefined) {
    const workspaceSubtype = input.workspaceSubtype ?? classifierWorkspaceSubtype(input.reason);
    const mapped = classifyCloudAgentFailure({
      source: 'run',
      stage: base.stage,
      code: base.code,
      ...(workspaceSubtype === undefined ? {} : { workspaceSubtype }),
    });
    return {
      ...base,
      reportStatus: reportStatusFor(base),
      responsibility: mapped.responsibility,
      failureReason: mapped.reason,
    };
  }
  const stage: CloudAgentFailureStage = 'agent_activity';
  const code = assistantTerminalCode(input.assistantReason) ?? 'assistant_error';
  const providerOwnership = resolveAssistantProviderOwnership(
    input.providerOwnership,
    input.assistantReason,
    input.admittedModel
  );
  // Missing repository/profile agents are user configuration errors, not provider rejections.
  const localConfigurationFailure =
    input.assistantReason === 'invalid_request' && missingAgentSlug(input.reason) !== undefined;
  const mapped = localConfigurationFailure
    ? { responsibility: 'user' as const, reason: 'assistant_invalid_request' as const }
    : classifyCloudAgentFailure({
        source: 'run',
        stage,
        code,
        assistantReason: input.assistantReason,
        ...(providerOwnership === undefined ? {} : { providerOwnership }),
      });
  return {
    stage,
    code,
    reportStatus: 'failed',
    responsibility: mapped.responsibility,
    failureReason: mapped.reason,
  };
}
