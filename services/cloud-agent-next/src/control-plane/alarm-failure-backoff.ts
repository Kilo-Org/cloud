/** Delay before retrying an obligation that failed. */
export const ALARM_FAILURE_BACKOFF_MS = 5_000;

/** Every obligation the sandbox alarm can run or wake for. */
export const SANDBOX_ALARM_OBLIGATIONS = {
  factoryStop: 'factory-stop',
  workspaceLeaseStop: 'workspace-lease-stop',
  reconcileProviderLaunch: 'reconcile-provider-launch',
  expireUnboundSockets: 'expire-unbound-sockets',
  redispatchWorkspaceStops: 'redispatch-workspace-stops',
  providerDeadline: 'provider-deadline',
  billingAdmissionDeadline: 'billing-admission-deadline',
  expiredRoutes: 'expired-routes',
  renewRouteGrants: 'renew-route-grants',
  routeRetry: 'route-retry',
  workspaceRestoreDeadline: 'workspace-restore-deadline',
  allocationTick: 'allocation-tick',
  readyRuntimeRefresh: 'ready-runtime-refresh',
  workspaceSnapshotCapture: 'workspace-snapshot-capture',
  retainedWorkspaceDeletion: 'retained-workspace-deletion',
  workspaceArtifactSweep: 'workspace-artifact-sweep',
  workspaceDeletion: 'workspace-deletion',
  workspacePrepareDeadline: 'workspace-prepare-deadline',
  workspaceProcessSignals: 'workspace-process-signals',
  workspacePrepareGrant: 'workspace-prepare-grant',
  workspaceScmGrant: 'workspace-scm-grant',
} as const;

export type SandboxAlarmObligation =
  (typeof SANDBOX_ALARM_OBLIGATIONS)[keyof typeof SANDBOX_ALARM_OBLIGATIONS];

/** Every obligation the session alarm can run or wake for. */
export const SESSION_ALARM_OBLIGATIONS = {
  factoryStop: 'factory-stop',
  factoryGrant: 'factory-grant',
  loadMessages: 'load-messages',
  hostedPrecreate: 'hosted-precreate',
  repairOutboxes: 'repair-outboxes',
  retireSandboxGrants: 'retire-sandbox-grants',
  messageBackstops: 'message-backstops',
  transportRecovery: 'transport-recovery',
  cloudWakeups: 'cloud-wakeups',
  backgroundActivity: 'background-activity',
  pruneEvents: 'prune-events',
} as const;

export type SessionAlarmObligation =
  (typeof SESSION_ALARM_OBLIGATIONS)[keyof typeof SESSION_ALARM_OBLIGATIONS];

/** One deadline an alarm pass would wake for, and the obligations that own it. */
export type AlarmCandidate<T extends string> = {
  readonly obligations: readonly T[];
  readonly at: number | null;
};

/**
 * Choose the next alarm instant. A failed obligation keeps its retry instant
 * until it succeeds, so a due candidate it owns is held at that instant and a
 * routine re-arm cannot shorten it. Healthy candidates only compete on their
 * own deadlines, so no obligation is delayed past its retry instant.
 */
export function nextAlarmAfterFailure<T extends string>(
  candidates: readonly AlarmCandidate<T>[],
  backoffUntil: ReadonlyMap<T, number>,
  now = Date.now()
): number | null {
  let earliest: number | null = null;
  for (const candidate of candidates) {
    if (candidate.at === null) continue;
    let at = candidate.at;
    for (const obligation of candidate.obligations) {
      const retryAt = backoffUntil.get(obligation);
      if (retryAt !== undefined && retryAt > now) at = Math.max(at, retryAt);
    }
    if (earliest === null || at < earliest) earliest = at;
  }
  return earliest;
}

/** Drops retry instants that have already elapsed. */
export function pruneExpiredBackoff<T extends string>(
  backoffUntil: Map<T, number>,
  now = Date.now()
): void {
  for (const [obligation, retryAt] of backoffUntil) {
    if (retryAt <= now) backoffUntil.delete(obligation);
  }
}
