export type SecurityAgentActiveCommandState = {
  hasActiveSyncCommand: boolean;
  hasActiveDismissCommand: boolean;
  startingAnalysisIds: Set<string>;
};

export type StabilizedSecurityAgentActiveCommandState = {
  key: string;
  state: SecurityAgentActiveCommandState;
};

export function stabilizeSecurityAgentActiveCommandState(
  state: SecurityAgentActiveCommandState,
  previous: StabilizedSecurityAgentActiveCommandState | null
): StabilizedSecurityAgentActiveCommandState {
  const startingAnalysisIdsKey = [...state.startingAnalysisIds].sort().join('\0');
  const key = `${state.hasActiveSyncCommand ? '1' : '0'}:${
    state.hasActiveDismissCommand ? '1' : '0'
  }:${startingAnalysisIdsKey}`;

  if (previous?.key === key) {
    return previous;
  }

  return { key, state };
}
