import type { ControlPlaneRouteSpec } from '../../../src/shared/control-plane-protocol.js';
import { SYSTEM_GIT_CONFIG_ENV } from '../../../src/shared/runtime-environment.js';
import { networkEnvironment, workloadEnvironment } from './sandbox-exec.js';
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
    cloneEnv: {
      ...wrapperNetwork,
      PATH: inherited.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: privateHome,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_LFS_SKIP_SMUDGE: '1',
      ...SYSTEM_GIT_CONFIG_ENV,
      GIT_CONFIG_COUNT: '6',
      GIT_CONFIG_KEY_2: 'filter.lfs.smudge',
      GIT_CONFIG_VALUE_2: '',
      GIT_CONFIG_KEY_3: 'filter.lfs.clean',
      GIT_CONFIG_VALUE_3: '',
      GIT_CONFIG_KEY_4: 'filter.lfs.process',
      GIT_CONFIG_VALUE_4: '',
      GIT_CONFIG_KEY_5: 'filter.lfs.required',
      GIT_CONFIG_VALUE_5: 'false',
      GIT_TERMINAL_PROMPT: '0',
    },
    setupEnv: {
      ...workload,
      ...fixedHomeEnvironment(spec.directory, workloadHome),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  };
}
