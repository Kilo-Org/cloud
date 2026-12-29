export type SetupRunLiveState = { available: false } | { available: true; transitionKey: string };

export type SetupRunLiveSessionSnapshot = {
  activeSessionType: string | null;
  isReplayingLiveHistory: boolean;
  activity: { type: string } | null;
  agentStatus: { type: string; message?: string } | null;
  cloudStatus: { type: string; message?: string } | null;
  preparationAttempts: readonly { status: string; safeError?: string }[];
};

export const UNAVAILABLE_SETUP_RUN_LIVE_STATE: SetupRunLiveState = { available: false };

/**
 * Part of the full-query key that decides whether the full response must be
 * fetched. The compact token changes when DB/environment data changes; the live
 * transition key changes when remote state does. Without a faithful stream the
 * part is constant and the full query keeps its own five-second refetch cadence.
 */
export function setupRunFullFetchKeyPart(input: {
  live: SetupRunLiveState;
  compactToken: string | null;
}): string {
  if (!input.live.available) return 'remote';
  return `live:${input.compactToken ?? 'absent'}:${input.live.transitionKey}`;
}

export function setupRunListFetchKeyPart(compactToken: string | null): string {
  return compactToken ?? 'absent';
}

/**
 * Maps the live chat stream to the setup card's agent-state semantics. Only a
 * connected cloud-agent stream whose preparation and execution state are
 * unambiguous is reused; every other state falls back to the remote read.
 */
export function deriveSetupRunLiveState(snapshot: SetupRunLiveSessionSnapshot): SetupRunLiveState {
  const activityType = snapshot.activity?.type;
  if (
    snapshot.activeSessionType !== 'cloud-agent' ||
    snapshot.isReplayingLiveHistory ||
    !activityType ||
    activityType === 'connecting' ||
    activityType === 'retrying' ||
    !snapshot.agentStatus ||
    snapshot.agentStatus.type === 'disconnected' ||
    !snapshot.cloudStatus
  ) {
    return UNAVAILABLE_SETUP_RUN_LIVE_STATE;
  }

  const { agentStatus, cloudStatus, preparationAttempts } = snapshot;
  const attempt = preparationAttempts.at(-1);
  const preparationFailed = attempt?.status === 'failed' || cloudStatus.type === 'error';
  const executionFailed = agentStatus.type === 'error' || agentStatus.type === 'interrupted';
  const preparationRunning = attempt?.status === 'running' || cloudStatus.type === 'preparing';
  const executionWorking =
    activityType === 'busy' ||
    agentStatus.type === 'autocommit' ||
    cloudStatus.type === 'finalizing';

  if (preparationFailed) {
    const reason =
      (attempt?.status === 'failed' ? attempt.safeError : undefined) ??
      (cloudStatus.type === 'error' ? cloudStatus.message : undefined) ??
      'Session preparation failed';
    return { available: true, transitionKey: `stopped:${reason}` };
  }
  if (executionFailed) {
    const reason =
      agentStatus.type === 'interrupted' ? 'interrupted' : (agentStatus.message ?? 'failed');
    return { available: true, transitionKey: `stopped:${reason}` };
  }
  if (preparationRunning || executionWorking) {
    return { available: true, transitionKey: 'working:' };
  }
  if (
    activityType === 'idle' &&
    (agentStatus.type === 'idle' || agentStatus.type === 'scheduled')
  ) {
    return { available: true, transitionKey: 'idle:' };
  }
  return UNAVAILABLE_SETUP_RUN_LIVE_STATE;
}
