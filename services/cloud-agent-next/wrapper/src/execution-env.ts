import {
  EXECUTION_RESERVED_ENV_VARS,
  EXECUTION_RESERVED_ENV_VAR_PREFIXES,
  isStrippedInheritedEnvVar,
} from '../../src/shared/runtime-environment.js';

const EXECUTION_RESERVED_ENV_VAR_SET: ReadonlySet<string> = new Set(EXECUTION_RESERVED_ENV_VARS);

/**
 * True when an inherited or caller-supplied environment variable must be
 * stripped before launching a privileged wrapper child. Platform-inherited
 * container variables stay available; every other execution-reserved name and
 * loader/shell prefix is stripped.
 */
export function isStrippedExecutionEnvVar(name: string): boolean {
  const reserved =
    EXECUTION_RESERVED_ENV_VAR_SET.has(name) ||
    EXECUTION_RESERVED_ENV_VAR_PREFIXES.some(prefix => name.startsWith(prefix));
  if (!reserved) return false;
  return isStrippedInheritedEnvVar(name);
}
