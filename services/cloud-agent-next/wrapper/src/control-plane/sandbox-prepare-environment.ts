import path from 'node:path';
import type { ControlPlaneRouteSpec } from '../../../src/shared/control-plane-protocol.js';
import { SYSTEM_GIT_CONFIG_ENV } from '../../../src/shared/runtime-environment.js';
import { workloadEnvironment } from './sandbox-exec.js';

export function sandboxPreparationEnvironments(
  spec: Pick<ControlPlaneRouteSpec, 'directory' | 'env'>,
  inherited: NodeJS.ProcessEnv,
  privateHome: string,
  workloadHome: string
) {
  const trust: Record<string, string> = {};
  for (const key of [
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'GIT_SSL_CAINFO',
    'CURL_CA_BUNDLE',
    'REQUESTS_CA_BUNDLE',
    'NO_PROXY',
    'no_proxy',
    'NODE_USE_ENV_PROXY',
  ]) {
    const value = inherited[key];
    if (value !== undefined) trust[key] = value;
  }
  const wrapperNetwork = { ...trust };
  const workloadNetwork = { ...trust };
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) {
    const value = inherited[key];
    if (value === undefined) continue;
    wrapperNetwork[key] = value;
    const url = URL.parse(value);
    if (url !== null && url.username === '' && url.password === '') workloadNetwork[key] = value;
  }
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
      ...workloadNetwork,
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
