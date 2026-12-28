import { CLOUD_AGENT_CONTROL_REASON_MESSAGES } from '@kilocode/app-shared/cloud-agent-error';
import {
  CONTROL_PLANE_FAILURE_REASON_VALUES,
  type ControlPlaneFailureReason,
} from '../../shared/control-plane-protocol.js';
import {
  workspaceFailureUserMessage,
  type WorkspaceFailureSubtype,
} from '@kilocode/worker-utils/cloud-agent-failure';

// Adding a control-plane failure reason forces its copy into the shared map.
const CONTROL_REASON_MESSAGES = CLOUD_AGENT_CONTROL_REASON_MESSAGES satisfies Record<
  ControlPlaneFailureReason,
  string
>;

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
