export const SECURITY_COMMAND_TYPES = [
  'sync',
  'dismiss_finding',
  'start_analysis',
  'apply_auto_remediation',
] as const;
export type SecurityCommandType = (typeof SECURITY_COMMAND_TYPES)[number];

export const SECURITY_COMMAND_STATUSES = [
  'accepted',
  'running',
  'succeeded',
  'failed',
  'no_op',
] as const;
export type SecurityCommandStatus = (typeof SECURITY_COMMAND_STATUSES)[number];

export const SECURITY_COMMAND_ACTIVE_STATUSES = [
  'accepted',
  'running',
] as const satisfies readonly SecurityCommandStatus[];
export type SecurityCommandActiveStatus = (typeof SECURITY_COMMAND_ACTIVE_STATUSES)[number];

export const SECURITY_COMMAND_TERMINAL_STATUSES = [
  'succeeded',
  'failed',
  'no_op',
] as const satisfies readonly SecurityCommandStatus[];
export type SecurityCommandTerminalStatus = (typeof SECURITY_COMMAND_TERMINAL_STATUSES)[number];

export function isActiveSecurityCommandStatus(
  status: string
): status is SecurityCommandActiveStatus {
  return SECURITY_COMMAND_ACTIVE_STATUSES.some(active => active === status);
}

export function isTerminalSecurityCommandStatus(
  status: string
): status is SecurityCommandTerminalStatus {
  return SECURITY_COMMAND_TERMINAL_STATUSES.some(terminal => terminal === status);
}

function statusSqlList(statuses: readonly SecurityCommandStatus[]): string {
  return statuses.map(status => `'${status}'`).join(', ');
}

/** SQL list literal derived from the ordered canonical status list. */
export const SECURITY_COMMAND_STATUS_SQL = statusSqlList(SECURITY_COMMAND_STATUSES);
/** SQL list literal derived from the active status list. */
export const SECURITY_COMMAND_ACTIVE_STATUS_SQL = statusSqlList(SECURITY_COMMAND_ACTIVE_STATUSES);
/** SQL list literal derived from the terminal status list. */
export const SECURITY_COMMAND_TERMINAL_STATUS_SQL = statusSqlList(
  SECURITY_COMMAND_TERMINAL_STATUSES
);

// Maximum number of command ids accepted by securityAgent.getCommandStatuses
// in a single request (server Zod validation and client batch sizes).
export const SECURITY_COMMAND_STATUS_BATCH_LIMIT = 100;

// Web's full invalidation-scope superset (from
// apps/web/src/components/security-agent/security-agent-command-invalidation.ts:6).
// Mobile filters this down to the scopes it implements when it adopts this
// module — it has no orphaned-repository cleanup, auto-dismiss, or config
// surfaces yet, but the shared table stays authoritative for both.
export type SecurityQueryScope =
  | 'findings'
  | 'findingDetails'
  | 'analysis'
  | 'stats'
  | 'dashboardStats'
  | 'lastSyncTime'
  | 'repositories'
  | 'orphanedRepositories'
  | 'autoDismissEligible'
  | 'permissionStatus'
  | 'config';

// Ported from apps/web/src/components/security-agent/security-agent-command-invalidation.ts:19.
const syncScopes = [
  'findings',
  'findingDetails',
  'analysis',
  'stats',
  'dashboardStats',
  'lastSyncTime',
  'repositories',
  'orphanedRepositories',
  'autoDismissEligible',
  'permissionStatus',
] as const satisfies readonly SecurityQueryScope[];

const dismissalScopes = [
  'findings',
  'findingDetails',
  'stats',
  'dashboardStats',
  'autoDismissEligible',
] as const satisfies readonly SecurityQueryScope[];

const analysisScopes = [
  'findings',
  'findingDetails',
  'analysis',
  'stats',
  'dashboardStats',
  'autoDismissEligible',
] as const satisfies readonly SecurityQueryScope[];

const remediationScopes = [
  'findings',
  'findingDetails',
  'analysis',
  'stats',
  'dashboardStats',
] as const satisfies readonly SecurityQueryScope[];

export function securityCommandIdsKey(scope: string) {
  return ['security-agent-command-ids', scope] as const;
}

// Structural shape of a security command — the fields these helpers read plus
// the redacted error diagnostics surfaces render, kept permissive so both web's
// and mobile's command types satisfy it.
export type SecurityCommand = {
  status: string;
  resultCode?: string | null;
  lastErrorRedacted?: string | null;
};

export function isActiveSecurityCommand(command: SecurityCommand): boolean {
  return isActiveSecurityCommandStatus(command.status);
}

export function mergeTrackedCommandIds(
  recovered: readonly string[],
  tracked: readonly string[]
): string[] {
  return [...new Set([...recovered, ...tracked])];
}

const scopesByCommandType: Record<SecurityCommandType, readonly SecurityQueryScope[]> = {
  sync: syncScopes,
  dismiss_finding: dismissalScopes,
  start_analysis: analysisScopes,
  apply_auto_remediation: remediationScopes,
};

export function getSecurityCommandInvalidationScopes(
  commandType: SecurityCommandType
): readonly SecurityQueryScope[] {
  return scopesByCommandType[commandType];
}

// Ported from apps/web/src/components/security-agent/SecurityAgentContext.tsx:362
// (commandFailureDescription) — the user-visible failure copy per result code,
// and the fixed copy for every code this table does not name. The backend
// detail (`lastErrorRedacted`) stays diagnostics-only: it can carry raw
// backend wording (for QUEUE_ADMISSION_FAILED it stores a
// "…maximum delivery attempts" string), so it is never the text this slot
// shows. Surfaces that render the detail separately keep reading it from the
// command object itself.
//
// Each code also carries a semantic category so non-English surfaces can map
// curated codes to localized copy without duplicating this table.
export const SecurityCommandFailureResultCode = {
  OwnerCapReached: 'OWNER_CAP_REACHED',
  GithubTokenUnavailable: 'GITHUB_TOKEN_UNAVAILABLE',
  GithubAuthInvalid: 'GITHUB_AUTH_INVALID',
  FindingUnavailable: 'FINDING_UNAVAILABLE',
  RepositoryUnavailable: 'REPOSITORY_UNAVAILABLE',
  InvalidDismissTarget: 'INVALID_DISMISS_TARGET',
  CommandStalled: 'COMMAND_STALLED',
  QueueRetriesExhausted: 'QUEUE_RETRIES_EXHAUSTED',
  QueueAdmissionFailed: 'QUEUE_ADMISSION_FAILED',
  GithubDismissalPermissionRequired: 'GITHUB_DISMISSAL_PERMISSION_REQUIRED',
  GithubDismissalPermissionDenied: 'GITHUB_DISMISSAL_PERMISSION_DENIED',
  GithubAlertUnavailable: 'GITHUB_ALERT_UNAVAILABLE',
  GithubDismissalRequestRejected: 'GITHUB_DISMISSAL_REQUEST_REJECTED',
  InsufficientCredits: 'INSUFFICIENT_CREDITS',
} as const;

export type SecurityCommandFailureResultCode =
  (typeof SecurityCommandFailureResultCode)[keyof typeof SecurityCommandFailureResultCode];

const FAILURE_DESCRIPTOR_BY_RESULT_CODE = {
  [SecurityCommandFailureResultCode.OwnerCapReached]: {
    category: 'owner_cap_reached',
    message: 'Analysis capacity is full. Wait for an active analysis to finish, then retry.',
  },
  [SecurityCommandFailureResultCode.GithubTokenUnavailable]: {
    category: 'github_auth_invalid',
    message: 'GitHub authorization needs attention. Re-authorize GitHub App, then retry.',
  },
  [SecurityCommandFailureResultCode.GithubAuthInvalid]: {
    category: 'github_auth_invalid',
    message: 'GitHub authorization needs attention. Re-authorize GitHub App, then retry.',
  },
  [SecurityCommandFailureResultCode.FindingUnavailable]: {
    category: 'finding_unavailable',
    message: 'Finding is no longer available. Refresh findings and retry if it remains open.',
  },
  [SecurityCommandFailureResultCode.RepositoryUnavailable]: {
    category: 'repository_unavailable',
    message:
      'Repository is no longer available to GitHub App. Refresh repository access, then retry.',
  },
  [SecurityCommandFailureResultCode.InvalidDismissTarget]: {
    category: 'invalid_dismiss_target',
    message: 'Finding cannot be dismissed because its Dependabot target is invalid.',
  },
  [SecurityCommandFailureResultCode.CommandStalled]: {
    category: 'command_stalled',
    message: 'Queued action did not finish in time. Retry action.',
  },
  [SecurityCommandFailureResultCode.QueueRetriesExhausted]: {
    category: 'queue_retries_exhausted',
    message: 'Action could not be completed after several attempts. Retry action.',
  },
  [SecurityCommandFailureResultCode.QueueAdmissionFailed]: {
    category: 'queue_admission_failed',
    message: 'Queued action could not be admitted. Retry action.',
  },
  // Codes the security-sync and security-auto-analysis workers fail commands
  // with; each carries the same curated sentence in the worker's
  // lastErrorRedacted, so the table owns it here instead.
  [SecurityCommandFailureResultCode.GithubDismissalPermissionRequired]: {
    category: 'github_auth_invalid',
    message:
      'GitHub App needs write access to Dependabot alerts to dismiss this finding. Update its permissions, then retry.',
  },
  [SecurityCommandFailureResultCode.GithubDismissalPermissionDenied]: {
    category: 'github_auth_invalid',
    message:
      'GitHub denied permission to dismiss this Dependabot alert. Verify the GitHub App can write vulnerability alerts, then retry.',
  },
  [SecurityCommandFailureResultCode.GithubAlertUnavailable]: {
    category: 'finding_unavailable',
    message:
      'GitHub could not find this Dependabot alert, or the GitHub App cannot access it. The finding was not dismissed locally. Refresh findings and repository access, then retry.',
  },
  [SecurityCommandFailureResultCode.GithubDismissalRequestRejected]: {
    category: 'finding_unavailable',
    message: 'GitHub rejected the Dependabot dismissal request. Refresh the finding, then retry.',
  },
  [SecurityCommandFailureResultCode.InsufficientCredits]: {
    category: 'insufficient_credits',
    message: 'Not enough credits for this action. Add credits, then retry.',
  },
} as const satisfies Record<
  SecurityCommandFailureResultCode,
  { category: string; message: string }
>;

export type SecurityCommandFailureCategory =
  (typeof FAILURE_DESCRIPTOR_BY_RESULT_CODE)[SecurityCommandFailureResultCode]['category'];
export type SecurityCommandFailureDescriptor = {
  readonly category: SecurityCommandFailureCategory;
  readonly message: string;
};

const failureDescriptorByResultCode: Readonly<Record<string, SecurityCommandFailureDescriptor>> =
  FAILURE_DESCRIPTOR_BY_RESULT_CODE;

export const SECURITY_COMMAND_FAILURE_RESULT_CODES = Object.keys(
  FAILURE_DESCRIPTOR_BY_RESULT_CODE
) as readonly SecurityCommandFailureResultCode[];

function lookupFailureDescriptor(
  resultCode: string | null | undefined
): SecurityCommandFailureDescriptor | undefined {
  return resultCode && Object.hasOwn(FAILURE_DESCRIPTOR_BY_RESULT_CODE, resultCode)
    ? failureDescriptorByResultCode[resultCode]
    : undefined;
}

export function getSecurityCommandFailureCategory(
  command: SecurityCommand
): SecurityCommandFailureCategory | undefined {
  return lookupFailureDescriptor(command.resultCode)?.category;
}

export function getSecurityCommandFailureMessage(command: SecurityCommand): string {
  return (
    lookupFailureDescriptor(command.resultCode)?.message ?? 'Queued action failed. Retry action.'
  );
}
