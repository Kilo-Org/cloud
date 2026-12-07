import { describe, expect, it } from 'bun:test';
import { CONTROL_WRAPPER_LOG_PATH } from '../../src/shared/runtime-distribution.js';
import { wrapperLogPath } from './utils.js';

describe('wrapperLogPath', () => {
  it('resolves an unset or empty WRAPPER_LOG_PATH to the sandbox control log path', () => {
    expect(wrapperLogPath({})).toBe(CONTROL_WRAPPER_LOG_PATH);
    expect(wrapperLogPath({ WRAPPER_LOG_PATH: '' })).toBe(CONTROL_WRAPPER_LOG_PATH);
  });

  it('returns a non-empty override unchanged', () => {
    expect(wrapperLogPath({ WRAPPER_LOG_PATH: '/var/tmp/wrapper-custom.log' })).toBe(
      '/var/tmp/wrapper-custom.log'
    );
  });
});
