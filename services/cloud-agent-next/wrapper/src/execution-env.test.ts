import { describe, expect, it } from 'bun:test';
import { EXECUTION_RESERVED_ENV_VARS } from '../../src/shared/runtime-environment.js';
import { isStrippedExecutionEnvVar } from './execution-env.js';

describe('isStrippedExecutionEnvVar', () => {
  it('strips execution-reserved names and loader prefixes while keeping platform-inherited vars', () => {
    for (const name of EXECUTION_RESERVED_ENV_VARS) {
      expect(isStrippedExecutionEnvVar(name), name).toBe(
        name !== 'PATH' && name !== 'NODE_EXTRA_CA_CERTS'
      );
    }
    for (const name of ['LD_PRELOAD', 'LD_CUSTOM', 'DYLD_INSERT_LIBRARIES', 'BASH_FUNC_read%%']) {
      expect(isStrippedExecutionEnvVar(name), name).toBe(true);
    }
    for (const name of [
      'PATH',
      'NODE_EXTRA_CA_CERTS',
      'HOME',
      'SAFE_APP_VAR',
      'KILO_SERVER_PASSWORD',
    ]) {
      expect(isStrippedExecutionEnvVar(name), name).toBe(false);
    }
  });
});
