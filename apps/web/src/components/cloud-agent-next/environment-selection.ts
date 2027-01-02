import {
  type EnvironmentSelection as SharedEnvironmentSelection,
  requestedEnvironmentForSelection as sharedRequestedEnvironmentForSelection,
} from '@kilocode/cloud-agent-sdk/environment-selection';
import type { RequestedEnvironment } from '@kilocode/worker-utils/cloud-agent-authority';
import type { EnvironmentSummary } from '@/hooks/useCloudAgentEnvironments';

/**
 * Which environment a new session in the selected repository uses. One match
 * needs no choice. Several matches need the user to choose, and the server fails
 * a start that does not name one.
 */
export type EnvironmentSelection = SharedEnvironmentSelection<EnvironmentSummary>;

export {
  selectEnvironment,
  selectedEnvironment,
  environmentBlocksStart,
  requiresEnvironmentChoice,
} from '@kilocode/cloud-agent-sdk/environment-selection';

/**
 * The `requestedEnvironment` of the create request. It names the environment
 * only when the user chose it; otherwise the server resolves the single match
 * itself.
 */
export function buildRequestedEnvironment(
  selection: EnvironmentSelection
): RequestedEnvironment | undefined {
  return sharedRequestedEnvironmentForSelection(selection);
}
