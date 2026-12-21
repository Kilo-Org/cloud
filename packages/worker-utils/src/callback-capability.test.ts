import { describe, expect, it } from 'vitest';
import {
  CALLBACK_CAPABILITY_EXPIRY_HEADER,
  CALLBACK_CAPABILITY_HEADER,
  CALLBACK_CAPABILITY_PATTERN,
} from './callback-capability.js';

describe('callback capability contract', () => {
  it('keeps the sender and receiver wire headers fixed', () => {
    expect(CALLBACK_CAPABILITY_HEADER).toBe('x-webhook-callback-capability');
    expect(CALLBACK_CAPABILITY_EXPIRY_HEADER).toBe('x-webhook-callback-capability-expires-at');
  });

  it('accepts only an unpadded 43-character base64url capability', () => {
    expect(CALLBACK_CAPABILITY_PATTERN.test('c'.repeat(43))).toBe(true);
    expect(CALLBACK_CAPABILITY_PATTERN.test('A'.repeat(42))).toBe(false);
    expect(CALLBACK_CAPABILITY_PATTERN.test('A'.repeat(44))).toBe(false);
    expect(CALLBACK_CAPABILITY_PATTERN.test(`${'A'.repeat(43)}=`)).toBe(false);
    expect(CALLBACK_CAPABILITY_PATTERN.test('+'.repeat(43))).toBe(false);
  });
});
