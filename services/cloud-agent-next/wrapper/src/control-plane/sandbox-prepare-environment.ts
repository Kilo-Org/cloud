import path from 'node:path';
import type { ControlPlaneRouteSpec } from '../../../src/shared/control-plane-protocol.js';
import { SYSTEM_GIT_CONFIG_ENV } from '../../../src/shared/runtime-environment.js';
import { networkEnvironment, workloadEnvironment } from './sandbox-exec.js';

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
      ...SYSTEM_GIT_CONFIG_ENV,
      GIT_TERMINAL_PROMPT: '0',
    },
    setupEnv: {
      ...workload,
      PWD: spec.directory,
      HOME: workloadHome,
      XDG_DATA_HOME: path.join(workloadHome, '.local', 'share'),
      XDG_CONFIG_HOME: path.join(workloadHome, '.config'),
      XDG_CACHE_HOME: path.join(workloadHome, '.cache'),
      XDG_STATE_HOME: path.join(workloadHome, '.local', 'state'),
      XDG_RUNTIME_DIR: path.join(workloadHome, '.run'),
      KILO_PLATFORM: 'cloud-agent',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  };
}
