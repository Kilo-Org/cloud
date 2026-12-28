import { describe, expect, it } from 'vitest';

import { SSH_ERROR_CODES } from '../../../modules/kilo-ssh/src/ReactNativeSsh.types';
import { nativeErrorCode } from './native';

describe('nativeErrorCode', () => {
  it.each(SSH_ERROR_CODES)('returns the known %s code', code => {
    expect(nativeErrorCode({ code })).toBe(code);
  });

  it('returns null for an unknown code', () => {
    expect(nativeErrorCode({ code: 'Unknown' })).toBeNull();
  });

  it('returns null for a missing or malformed code', () => {
    expect(nativeErrorCode({})).toBeNull();
    expect(nativeErrorCode({ code: 42 })).toBeNull();
    expect(nativeErrorCode(null)).toBeNull();
    expect(nativeErrorCode('Timeout')).toBeNull();
  });
});
