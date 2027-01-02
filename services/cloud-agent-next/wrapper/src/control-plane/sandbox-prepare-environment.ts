import type { ControlPlaneRouteSpec } from '../../../src/shared/control-plane-protocol.js';
import { SYSTEM_GIT_CONFIG_ENV } from '../../../src/shared/runtime-environment.js';
import { withGitLfsDisabledEnv } from './repository-preparation.js';
import { networkEnvironment, workloadEnvironment } from './sandbox-exec.js';
import { HARDENED_GIT_ENV } from '../hardened-git-env.js';
import { fixedHomeEnvironment } from './workspace-home.js';

export function sandboxPreparationEnvironments(
  spec: Pick<ControlPlaneRouteSpec, 'directory' | 'env'>,
  inherited: NodeJS.ProcessEnv,
  privateHome: string,
  workloadHome: string
) {
  const wrapperNetwork = networkEnvironment(inherited).wrapper;
  const workload = workloadEnvironment(spec.env, inherited, workloadHome);
  for (const key of Object.keys(workload)) {
    if (key.startsWith('GIT_CONFIG_')) delete workload[key];
  }
  return {
    cloneEnv: withGitLfsDisabledEnv({
      ...wrapperNetwork,
      PATH: inherited.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: privateHome,
      ...SYSTEM_GIT_CONFIG_ENV,
      GIT_TERMINAL_PROMPT: HARDENED_GIT_ENV.GIT_TERMINAL_PROMPT,
    }),
    setupEnv: {
      ...workload,
      ...fixedHomeEnvironment(spec.directory, workloadHome),
      GIT_CONFIG_NOSYSTEM: HARDENED_GIT_ENV.GIT_CONFIG_NOSYSTEM,
      GIT_TERMINAL_PROMPT: HARDENED_GIT_ENV.GIT_TERMINAL_PROMPT,
    },
  };
}
