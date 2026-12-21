// Active-state classification for environment snapshot builds, safe for client
// app bundles. Only the canonical lifecycle types come from the sandbox SDK:
// its module is outside the mobile release change detection, so a runtime
// re-export would ship app bytes without scheduling a release. The exhaustive
// map below is type-checked against the canonical state union, so adding or
// renaming a state there fails the build until this module follows.
import type {
  EnvironmentBuildActiveState,
  EnvironmentBuildState,
} from '../../sandbox-sdk/src/environment-build-status';

export type {
  EnvironmentBuildActiveState,
  EnvironmentBuildOutcome,
  EnvironmentBuildState,
} from '../../sandbox-sdk/src/environment-build-status';

const ACTIVE_STATES = {
  queued: true,
  preparing: true,
  capturing: true,
  publishing: true,
  stopping: true,
  succeeded: false,
  failed: false,
  canceled: false,
  obsolete: false,
} as const satisfies Record<EnvironmentBuildState, boolean>;

export function isEnvironmentBuildActiveState(
  state: EnvironmentBuildState
): state is EnvironmentBuildActiveState {
  return ACTIVE_STATES[state];
}
