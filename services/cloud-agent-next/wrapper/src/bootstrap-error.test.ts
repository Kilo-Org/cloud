import { describe, expect, it } from 'bun:test';
import { WRAPPER_BOOTSTRAP_ERROR_CODES } from '../../src/shared/wrapper-bootstrap-error-codes';
import { kiloServerStartupError, workspaceBootstrapError } from './bootstrap-error';

describe('kiloServerStartupError', () => {
  it('classifies startup failures without exposing raw secrets', () => {
    const error = kiloServerStartupError();

    expect(error).toMatchObject({
      code: 'KILO_SERVER_FAILED',
      message: 'Failed to start Kilo server',
      retryable: true,
    });
    expect(error.detail).toBeUndefined();
    expect(error.message).not.toContain('startup-secret');
  });

  it('emits only canonical bootstrap error codes', () => {
    const canonicalCodes = Object.values(WRAPPER_BOOTSTRAP_ERROR_CODES);
    const errors = [
      kiloServerStartupError(),
      workspaceBootstrapError('workspace_setup_unknown', 'setup failed'),
    ];

    for (const error of errors) {
      expect(canonicalCodes).toContain(error.code);
    }
  });
});
