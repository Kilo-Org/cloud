import { SANDBOX_UNREACHABLE_MESSAGE } from '@kilocode/worker-utils/cloud-agent-failure';
import {
  CONTROL_PLANE_FAILURE_REASON_VALUES,
  type ControlPlaneFailureReason,
} from '../../shared/control-plane-protocol.js';
import {
  workspaceFailureUserMessage,
  type WorkspaceFailureSubtype,
} from '@kilocode/worker-utils/cloud-agent-failure';
import { SESSION_CREDENTIAL_UPGRADE_REQUIRED_MESSAGE } from '../../shared/credential-upgrade.js';
import {
  PREPARATION_CANCELLED_CODE,
  PREPARATION_CANCELLED_MESSAGE,
} from '@kilocode/cloud-agent-sdk/preparation-attempts';

const CONTROL_REASON_MESSAGES: Record<ControlPlaneFailureReason, string> = {
  runtime_artifact_unauthorized: 'Runtime download was not authorized',
  runtime_artifact_invalid: 'Runtime artifact verification failed',
  runtime_cli_probe_failed: 'Runtime CLI validation failed',
  runtime_supervisor_missing: 'Runtime supervisor is missing',
  runtime_startup_failed:
    'The sandbox runtime could not start after several attempts. Try again shortly.',
  environment_restore_failed:
    'Prepared environment restoration failed. Rebuild the environment and try again.',
  environment_restore_unavailable:
    'Prepared environment restoration was interrupted. Send a new message to retry. If the failure continues, contact Kilo.',
  preparation_timeout: 'Environment preparation timed out',
  [PREPARATION_CANCELLED_CODE]: PREPARATION_CANCELLED_MESSAGE,
  workspace_setup_failed: 'Workspace setup failed',
  factory_authorization_unavailable: 'Factory workflow authorization could not be verified',
  credential_upgrade_required: SESSION_CREDENTIAL_UPGRADE_REQUIRED_MESSAGE,
  repository_access_failed:
    'A workspace repository could not be accessed. Check that the integration covers every repository, then try again.',
  github_repository_access_denied:
    'The Kilo GitHub App cannot access this repository. Check the GitHub connection in Kilo, and check that the app can access this repository on GitHub. Then try again.',
  github_integration_mismatch:
    'This session can no longer use its original GitHub connection. Check that the Kilo GitHub App can access this repository on GitHub, or start a new session if you reconnected GitHub.',
  github_installation_token_rejected:
    'GitHub did not issue a repository credential. Try again shortly.',
  github_ip_allow_list:
    'The GitHub organization IP allow list blocks Kilo from getting a repository credential. Ask a GitHub organization administrator to review the allow list, then try again.',
  agent_unavailable: 'The agent became unavailable',
  billing_blocked: 'Sandbox billing requires additional credits',
  billing_unavailable:
    'Sandbox billing or capacity verification is unavailable. Try again shortly.',
  compute_admission_unavailable:
    'Sandbox compute eligibility could not be verified. Try again shortly.',
  container_limit_reached:
    'Container limit reached. Stop an existing container before starting another.',
  account_blocked: 'This account is blocked.',
  invalid_configuration: 'Sandbox configuration is invalid or unsupported',
  network_secret_configuration_invalid:
    'Network secret configuration is invalid. Check the variable names and allowed domains.',
  sandbox_create_failed: 'The sandbox could not be created',
  disk_recovery_pending:
    'The workspace disk is being released. Send a new message in a few minutes.',
  sandbox_unreachable: SANDBOX_UNREACHABLE_MESSAGE,
  connection_lost: 'The sandbox connection was lost',
  sandbox_lost: 'The sandbox was lost',
  agent_restarted: 'The agent restarted',
  sandbox_out_of_memory: 'The sandbox ran out of memory',
  agent_unresponsive: 'Kilo was not responding and was restarted',
  no_progress: 'The turn made no progress',
  no_outcome: 'The turn did not complete',
  completion_unconfirmed:
    'The assistant finished its reply, but session completion could not be confirmed. Send a new message to continue.',
  completion_quiet_drain:
    'The assistant finished its reply, but background work did not finish in time. Send a new message to continue.',
  prompt_failed: 'Prompt delivery failed',
  sandbox_stopped: 'The sandbox stopped while waiting for an answer',
  execution_limit: 'The turn exceeded its time limit',
  provider_lifetime_exhausted:
    'The sandbox reached its provider lifetime limit. Send a new message to start another sandbox.',
  provider_cleanup_required:
    'Sandbox launch status could not be recovered. Contact support to reconcile the allocation before starting another sandbox.',
  byoc_credential_missing: 'The compute connection is no longer available',
  byoc_aws_not_ready: 'AWS compute setup is not ready',
  byoc_aws_forbidden:
    'AWS rejected access to your compute account. Check the customer role and ExternalId.',
  byoc_aws_quota_exceeded:
    'The AWS account reached an EC2 quota limit (volumes, vCPU, instances, IP addresses or Spot capacity). Free unused resources or request a quota increase in the AWS account, then try again.',
  byoc_aws_stack_outdated:
    'The AWS stack needs an update before this sandbox can start. Update the existing CloudFormation stack, then try again.',
  byoc_aws_stack_unavailable:
    'The AWS stack is updating or could not be read. Try again in a few minutes.',
  byoc_aws_proxy_unavailable:
    'The AWS security proxy is unavailable. Try again. If it remains unavailable, contact Kilo.',
  byoc_aws_proxy_expired:
    'The AWS proxy certificate needs replacement. Contact Kilo to update the existing connection.',
  byoc_aws_scm_host_unsupported: 'AWS compute supports managed SCM on standard public hosts only.',
  byoc_aws_connection_changed:
    'The AWS proxy configuration changed. Contact Kilo to repair the existing connection.',
  byoc_vercel_not_ready: 'Vercel compute setup is not ready',
  byoc_vercel_forbidden: 'Vercel rejected access to your compute account',
  byoc_vercel_capacity: 'Vercel compute capacity is unavailable',
  byoc_vercel_snapshot_missing: 'The Vercel runtime snapshot is missing. Run setup again.',
  provider_identity_mismatch: 'Sandbox credential containment could not verify provider identity.',
  network_policy_failed:
    'The network allowlist could not be applied to the sandbox, so the sandbox did not start or was stopped.',
};

export function isControlPlaneFailureReason(value: string): value is ControlPlaneFailureReason {
  return (CONTROL_PLANE_FAILURE_REASON_VALUES as readonly string[]).includes(value);
}

/**
 * Reasons that must show their actionable copy before a message settles,
 * because the preparation row and live chat status show the reason directly.
 * Other reasons keep their legacy raw code until settlement, which maps it.
 */
const IMMEDIATE_FAILURE_COPY: ReadonlySet<ControlPlaneFailureReason> = new Set([
  'factory_authorization_unavailable',
  'byoc_aws_quota_exceeded',
  'byoc_aws_stack_outdated',
  'github_repository_access_denied',
  'github_integration_mismatch',
  'github_installation_token_rejected',
  'github_ip_allow_list',
  'disk_recovery_pending',
]);

export function immediateFailureText(reason: string): string {
  return isControlPlaneFailureReason(reason) && IMMEDIATE_FAILURE_COPY.has(reason)
    ? CONTROL_REASON_MESSAGES[reason]
    : reason;
}

/**
 * Reasons whose stored run diagnostic carries their actionable sentence instead
 * of the generic workspace failure. Only a reason that names a confirmed cause
 * belongs here; every other reason keeps its existing stored copy.
 */
const STORED_DIAGNOSTIC_COPY: ReadonlySet<ControlPlaneFailureReason> = new Set([
  'github_repository_access_denied',
  'github_integration_mismatch',
]);

export function storedDiagnosticText(reason: string | null): string | undefined {
  return reason !== null &&
    isControlPlaneFailureReason(reason) &&
    STORED_DIAGNOSTIC_COPY.has(reason)
    ? CONTROL_REASON_MESSAGES[reason]
    : undefined;
}

/**
 * Readable text for a settled message's reason. A message reason is either a control-plane
 * code or text Kilo or the wrapper already wrote for the user, which passes through unchanged.
 */
export function messageFailureText(reason: string): string {
  return isControlPlaneFailureReason(reason) ? CONTROL_REASON_MESSAGES[reason] : reason;
}

/**
 * The reviewed opt-in copy for the subtypes whose sentence is safe and actionable in the live
 * status. Every other subtype keeps the legacy raw reason copy, so older clients and the generic
 * path are unchanged. The sentences stay owned by the shared failure contract.
 */
const SPECIFIC_WORKSPACE_SUBTYPE_MESSAGES: ReadonlySet<WorkspaceFailureSubtype> = new Set([
  'commit_read_timeout',
  'git_ip_allow_list_blocked',
  'git_remote_server_error',
]);

export function specificWorkspaceSubtypeMessage(
  subtype: WorkspaceFailureSubtype | undefined
): string | undefined {
  return subtype !== undefined && SPECIFIC_WORKSPACE_SUBTYPE_MESSAGES.has(subtype)
    ? workspaceFailureUserMessage(subtype)
    : undefined;
}
