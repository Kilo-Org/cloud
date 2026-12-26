import { describe, expect, it } from 'vitest';
import { parseEmailCodeResponse } from './auth/native-auth-contract';

describe('native auth response contracts', () => {
  it('accepts a valid email-code response', () => {
    expect(parseEmailCodeResponse({ success: true })).toEqual({ success: true });
  });

  it.each([undefined, null, {}, { success: false }, { success: 'true' }])(
    'rejects malformed email-code response %j',
    value => {
      expect(parseEmailCodeResponse(value)).toBeNull();
    }
  );
});
