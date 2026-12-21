import {
  ENVIRONMENT_BUILD_PUBLIC_STATES,
  isEnvironmentBuildActiveState as isCanonicalActiveState,
} from '../../sandbox-sdk/src/environment-build-status';
import { isEnvironmentBuildActiveState } from './environment-build-status';

describe('isEnvironmentBuildActiveState', () => {
  it('matches the canonical sandbox-sdk classification for every lifecycle state', () => {
    for (const state of ENVIRONMENT_BUILD_PUBLIC_STATES) {
      expect(isEnvironmentBuildActiveState(state)).toBe(isCanonicalActiveState(state));
    }
  });
});
