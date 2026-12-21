import { shellQuote } from '../kilo/utils.js';
import {
  BASE_REQUIRED_BINARIES,
  GH_STACK_INSTALL_PATH,
  RUNTIME_PROCESS_PATH,
} from './runtime-distribution.js';

/**
 * POSIX `sh` check that a base resolves every required command on the process
 * `PATH` and has the `gh-stack` extension. It runs in a subshell, so the caller's
 * `PATH` does not change, and it fails with the name of the first missing item.
 */
export function baseBinaryCheckScript(): string {
  return [
    '(',
    `PATH=${shellQuote(RUNTIME_PROCESS_PATH)}`,
    `for binary in ${BASE_REQUIRED_BINARIES.join(' ')}; do`,
    '  command -v "$binary" >/dev/null || { echo "base binary missing: $binary" >&2; exit 1; }',
    'done',
    `test -x ${shellQuote(GH_STACK_INSTALL_PATH)} || { echo "gh-stack extension missing" >&2; exit 1; }`,
    ')',
  ].join('\n');
}
