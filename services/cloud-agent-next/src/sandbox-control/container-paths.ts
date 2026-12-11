import {
  CONTROL_PLANE_SUPERVISOR,
  runtimeInstallPath,
  wrapperBundle,
} from '../shared/runtime-distribution.js';

/**
 * Runtime paths inside the control-plane sandbox image.
 *
 * `CONTROL_SUPERVISOR_PATH` is what preinstalled startup supplies; it owns wrapper restarts
 * (spec §7). `CONTROL_WRAPPER_PATH` is the bun bundle the supervisor runs and
 * is the process the stale/probe scans look for.
 *
 * Both derive from `runtime-distribution.ts`, the single owner of install paths.
 */
export const CONTROL_SUPERVISOR_PATH = runtimeInstallPath(CONTROL_PLANE_SUPERVISOR.installName);
export const CONTROL_WRAPPER_PATH = runtimeInstallPath(
  wrapperBundle('src/control-plane/main.ts').installName
);
export { CONTROL_WRAPPER_LOG_PATH } from '../shared/runtime-distribution.js';

/**
 * The environment builder bundle. A builder container runs it as its main
 * process (`RUNTIME_BUN_PATH` + this path), never through the session supervisor.
 */
export const ENVIRONMENT_BUILDER_PATH = runtimeInstallPath(
  wrapperBundle('src/environment-builder/main.ts').installName
);

/** pgrep pattern matching the supervisor or its wrapper child. */
export const CONTROL_PROCESS_MATCH = `${CONTROL_SUPERVISOR_PATH}|${CONTROL_WRAPPER_PATH}`;
