import { describe, expect, it } from 'vitest';
import { mailAddress, sendLimitAddress } from '../../src/signin/email/address';

describe('sendLimitAddress', () => {
  it.each([
    ['a+1@example.com', 'a@example.com'],
    ['+local@example.com', '+local@example.com'],
    ['a.b+1@gmail.com', 'ab@gmail.com'],
    ['ab+2@googlemail.com', 'ab@gmail.com'],
    ['a.b@example.com', 'a.b@example.com'],
    ['.@gmail.com', '.@gmail.com'],
  ])('%j -> %j', (email, expected) => {
    expect(sendLimitAddress(email)).toBe(expected);
  });
});

describe('mailAddress', () => {
  it('keeps a leading plus distinct', () => {
    expect(mailAddress(' +Local@Example.com ')).toBe('+local@example.com');
  });
});
